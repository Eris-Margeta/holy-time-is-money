// Bundled CI: one full run per bundle of landed changes, not one per change.
//
// The ledger (TSV, one row per landed change on the integration branch):
//
//   # card TAB merge_sha TAB tree TAB smoke TAB time
//
// smoke is green, red or skip (the per-change smoke run), or "avoided" for a
// full run that was skipped because the tree was already green (card "-").
// time is ISO-8601 with an offset.
//
// Markers next to the ledger (ledger path minus .tsv, plus .green / .red), one
// line each: <sha> <tree> [<jobs, comma-separated>]. .green is the last green
// full run; .red is the last red one and stays until a green full run.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { one, parseArgs, UsageError } from "./util.js";

export const BUNDLE_HEADER = "# card\tmerge_sha\ttree\tsmoke\ttime\n";
const SMOKE = new Set(["green", "red", "skip"]);

export interface BundleRow {
  card: string;
  sha: string;
  tree: string;
  smoke: string;
  time: string;
}

export interface Marker {
  sha: string;
  tree: string;
  jobs: string[];
}

/** <ledger minus .tsv>.green / .red */
export function markerPath(ledger: string, kind: "green" | "red"): string {
  return (ledger.endsWith(".tsv") ? ledger.slice(0, -4) : ledger) + "." + kind;
}

export function readMarker(path: string): Marker | undefined {
  if (!existsSync(path)) return undefined;
  const [sha, tree, jobs] = readFileSync(path, "utf8").trim().split(/\s+/);
  if (!sha) return undefined;
  return { sha, tree: tree ?? "-", jobs: jobs ? jobs.split(",").filter(Boolean) : [] };
}

function writeMarker(path: string, m: Marker): void {
  mkdirSync(dirname(path) || ".", { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, [m.sha, m.tree, ...(m.jobs.length ? [m.jobs.join(",")] : [])].join(" ") + "\n");
  renameSync(tmp, path); // readers never see half a marker
}

export function parseBundleLedger(text: string): BundleRow[] {
  const rows: BundleRow[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 5) continue;
    rows.push({ card: f[0]!, sha: f[1]!, tree: f[2]!, smoke: f[3]!, time: f[4]! });
  }
  return rows;
}

function readRows(ledger: string): BundleRow[] {
  return existsSync(ledger) ? parseBundleLedger(readFileSync(ledger, "utf8")) : [];
}

/** ISO-8601 local time with its offset, seconds precision: 2026-12-18T19:14:05+01:00. */
export function isoLocal(d: Date = new Date()): string {
  const p = (n: number): string => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(off / 60)}:${p(off % 60)}`;
}

export function appendBundleRow(ledger: string, row: BundleRow): void {
  mkdirSync(dirname(ledger) || ".", { recursive: true });
  const clean = (s: string): string => s.replace(/[\t\n\r]/g, " ");
  const line = [row.card, row.sha, row.tree, row.smoke, row.time].map(clean).join("\t") + "\n";
  const fresh = !existsSync(ledger) || statSync(ledger).size === 0;
  // One append call per line: concurrent writers do not interleave within a line.
  appendFileSync(ledger, fresh ? BUNDLE_HEADER + line : line);
}

function gitOut(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function resolveRev(repo: string, rev: string): { sha: string; tree: string } {
  try {
    return { sha: gitOut(repo, ["rev-parse", "--verify", `${rev}^{commit}`]), tree: gitOut(repo, ["rev-parse", "--verify", `${rev}^{tree}`]) };
  } catch {
    throw new UsageError(`cannot resolve "${rev}" in ${repo}`);
  }
}

function isAncestor(repo: string, a: string, b: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const sameSha = (a: string, b: string): boolean => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** Runs a command; resolves with its exit code (127 when it cannot start, 128+n on a signal). */
function runCmd(cmd: string[], cwd: string, stdio: "inherit" | "to-stderr"): Promise<number> {
  return new Promise((done) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: stdio === "inherit" ? "inherit" : ["ignore", 2, 2] });
    child.on("error", (e: NodeJS.ErrnoException) => {
      process.stderr.write(`bundle: cannot start ${cmd[0]}: ${e.code ?? e.message}\n`);
      done(127);
    });
    child.on("exit", (code, sig) => done(code ?? (sig ? 128 + signalNumber(sig) : 1)));
  });
}

function signalNumber(sig: NodeJS.Signals): number {
  const n: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return n[sig] ?? 15;
}

function need(p: ReturnType<typeof parseArgs>, name: string): string {
  const v = one(p, name);
  if (v === undefined || v === "") throw new UsageError(`${name} is required`);
  return v;
}

function addCommand(argv: string[]): number {
  const p = parseArgs(argv, { values: ["--ledger", "--card", "--sha", "--tree", "--smoke", "--repo"] });
  const ledger = need(p, "--ledger");
  const card = need(p, "--card");
  const sha = need(p, "--sha");
  const smoke = need(p, "--smoke");
  if (!SMOKE.has(smoke)) throw new UsageError(`--smoke must be green, red or skip (got "${smoke}")`);
  if (/[\s]/.test(card) || card === "-") throw new UsageError(`--card must be one word other than "-"`);
  const tree = one(p, "--tree") ?? resolveRev(resolve(one(p, "--repo") ?? "."), sha).tree;
  appendBundleRow(ledger, { card, sha, tree, smoke, time: isoLocal() });
  return 0;
}

/** Rows of landed changes not yet covered by the green full run. */
export function cardsSinceGreen(rows: BundleRow[], green: Marker | undefined, repo: string | undefined): BundleRow[] {
  const cards = rows.filter((r) => r.card !== "-" && r.smoke !== "avoided");
  if (!green) return cards;
  if (repo) return cards.filter((r) => !isAncestor(repo, r.sha, green.sha));
  // Without a repo: the rows after the green sha's own row (all of them when it has none).
  const at = cards.map((r) => sameSha(r.sha, green.sha)).lastIndexOf(true);
  return at < 0 ? cards : cards.slice(at + 1);
}

function statusCommand(argv: string[]): number {
  const p = parseArgs(argv, { values: ["--ledger", "--repo"] });
  const ledger = need(p, "--ledger");
  const repoArg = one(p, "--repo");
  const repo = repoArg === undefined ? undefined : resolve(repoArg);
  const rows = readRows(ledger);
  const green = readMarker(markerPath(ledger, "green"));
  const red = readMarker(markerPath(ledger, "red"));
  const since = cardsSinceGreen(rows, green, repo);
  const out = [
    `green ${green ? `${green.sha} ${green.tree}` : "none"}`,
    `cards ${since.length}${since.length ? " " + since.map((r) => r.card).join(",") : ""}`,
    `red ${red ? `${red.sha} ${red.tree}${red.jobs.length ? " " + red.jobs.join(",") : ""}` : "none"}`,
    `avoided ${rows.filter((r) => r.smoke === "avoided").length}`,
  ];
  process.stdout.write(out.join("\n") + "\n");
  return 0;
}

async function runCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { values: ["--ledger", "--repo", "--rev"] });
  const ledger = need(p, "--ledger");
  const repo = resolve(need(p, "--repo"));
  if (p.command.length === 0) throw new UsageError("no command given after --");
  const { sha, tree } = resolveRev(repo, one(p, "--rev") ?? "HEAD");
  const green = readMarker(markerPath(ledger, "green"));
  if (green && green.tree === tree) {
    appendBundleRow(ledger, { card: "-", sha, tree, smoke: "avoided", time: isoLocal() });
    process.stdout.write(`BUNDLE-SKIP same tree ${tree} green at ${green.sha}\n`);
    return 0;
  }
  // REF checked out in DIR: run there; any other REF runs in a temporary worktree.
  const head = resolveRev(repo, "HEAD").sha;
  const rc = sha === head ? await runCmd(p.command, repo, "inherit") : await runAt(repo, sha, p.command, "inherit");
  if (rc === 0) {
    writeMarker(markerPath(ledger, "green"), { sha, tree, jobs: [] });
    rmSync(markerPath(ledger, "red"), { force: true });
  } else {
    writeMarker(markerPath(ledger, "red"), { sha, tree, jobs: [] });
  }
  process.stderr.write(`bundle run: ${rc === 0 ? "green" : `red (rc ${rc})`} ${sha} ${tree}\n`);
  return rc;
}

/** Runs cmd in a fresh detached worktree at sha; the worktree is always removed. */
async function runAt(repo: string, sha: string, cmd: string[], stdio: "inherit" | "to-stderr"): Promise<number> {
  const parent = mkdtempSync(join(tmpdir(), "htim-bisect-"));
  const wt = join(parent, "wt");
  try {
    gitOut(repo, ["worktree", "add", "--detach", "--quiet", wt, sha]);
    return await runCmd(cmd, wt, stdio);
  } finally {
    try {
      gitOut(repo, ["worktree", "remove", "--force", wt]);
    } catch {
      /* removed below; prune drops the registration */
    }
    rmSync(parent, { recursive: true, force: true });
    try {
      gitOut(repo, ["worktree", "prune"]);
    } catch {
      /* nothing to prune */
    }
  }
}

async function bisectCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { values: ["--ledger", "--repo", "--good", "--bad"] });
  const ledger = need(p, "--ledger");
  const repo = resolve(need(p, "--repo"));
  if (p.command.length === 0) throw new UsageError("no command given after --");
  const good = resolveRev(repo, need(p, "--good")).sha;
  const bad = resolveRev(repo, one(p, "--bad") ?? "HEAD").sha;
  if (!isAncestor(repo, good, bad)) throw new UsageError(`--good ${good} is not an ancestor of ${bad}`);
  const merges = gitOut(repo, ["rev-list", "--first-parent", "--merges", "--reverse", `${good}..${bad}`]).split("\n").filter(Boolean);
  let count = 0;
  const test = async (sha: string): Promise<boolean> => {
    count++;
    const rc = await runAt(repo, sha, p.command, "to-stderr");
    process.stderr.write(`bundle bisect: ${sha} ${rc === 0 ? "green" : `red (rc ${rc})`}\n`);
    return rc === 0;
  };
  // Confirm the bad end first: a green bad has nothing to find.
  if (await test(bad)) {
    process.stderr.write(`bundle bisect: ${count} run(s)\n`);
    process.stdout.write("BUNDLE-NOCULPRIT\n");
    return 3;
  }
  // Invariant: index lo is green (-1 = good), index hi is red (merges.length = bad itself).
  let lo = -1;
  let hi = merges.length > 0 && merges[merges.length - 1] === bad ? merges.length - 1 : merges.length;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await test(merges[mid]!)) lo = mid;
    else hi = mid;
  }
  const culprit = hi < merges.length ? merges[hi]! : bad;
  const row = readRows(ledger)
    .filter((r) => r.card !== "-" && sameSha(r.sha, culprit))
    .pop();
  process.stderr.write(`bundle bisect: ${count} run(s) over ${merges.length} merge(s)\n`);
  process.stdout.write(`BUNDLE-CULPRIT ${culprit} ${row?.card ?? "-"}\n`);
  return 0;
}

export const BUNDLE_HELP = `Usage: holy-time-is-money bundle <add|status|run|bisect> [options]

Bundled CI: smoke-test each landed change, run the full suite once per bundle
of changes (on ship, daily, or when the runner is idle), and bisect only when
a full run is red.

  bundle add --ledger F --card ID --sha S [--tree T] [--repo DIR] --smoke green|red|skip
        append one landed change to the ledger (tree defaults to the tree of S)
  bundle status --ledger F [--repo DIR]
        one line each: green <sha> <tree>|none, cards <n> <ids> (landed since
        the green full run; ancestry from --repo when given), red <sha> <tree>
        [<jobs>]|none, avoided <n>
  bundle run --ledger F --repo DIR [--rev REF] -- <cmd...>
        full run of REF (default HEAD) in DIR (another REF than the checked-out
        one runs in a temporary worktree). When its tree is the green tree:
        prints "BUNDLE-SKIP same tree", appends an avoided row, exits 0.
        Else runs <cmd> once; exit 0 writes .green and removes .red, any other
        exit writes .red. Exits with the command's code.
  bundle bisect --ledger F --repo DIR --good SHA [--bad REF] -- <cmd...>
        binary search over the first-parent merges in good..bad (default HEAD),
        each run in a temporary worktree that is removed afterwards. Prints
        "BUNDLE-CULPRIT <merge sha> <card or ->" (exit 0), or "BUNDLE-NOCULPRIT"
        (exit 3) when bad is green. The command's output goes to stderr.

Ledger F (TSV): "# card<TAB>merge_sha<TAB>tree<TAB>smoke<TAB>time", one row per
landed change; smoke green|red|skip, or "avoided" (card "-") for a skipped full
run; time ISO-8601 with offset. Markers F minus .tsv + .green / .red, one line:
<sha> <tree> [<jobs,comma-separated>].`;

export async function bundleCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "add":
      return addCommand(rest);
    case "status":
      return statusCommand(rest);
    case "run":
      return runCommand(rest);
    case "bisect":
      return bisectCommand(rest);
    default:
      throw new UsageError(sub === undefined ? "missing subcommand (add, status, run, bisect)" : `unknown subcommand "${sub}"`);
  }
}
