// The wall-time ledger: one line per run of anything slow.
//
//   <ISO time> TAB <label> TAB <input key> TAB <seconds> TAB <exit code>
//
// The input key identifies what the run was given. Two runs with the same
// label and the same key did the same work; the second one is a repeat.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fmtDur, one, parseArgs, UsageError } from "./util.js";

export interface Run {
  at: number; // epoch ms
  label: string;
  key: string;
  seconds: number;
  rc: number;
}

export const DEFAULT_LEDGER = join(".htim", "ledger.tsv");
const HEADER = "# time\tlabel\tinput-key\tseconds\texit-code\n";

export function parseLedger(text: string): Run[] {
  const runs: Run[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 5) continue;
    const at = Date.parse(f[0]!);
    const seconds = Number(f[3]);
    const rc = Number(f[4]);
    if (!Number.isFinite(at) || !Number.isFinite(seconds) || !Number.isInteger(rc)) continue;
    runs.push({ at, label: f[1]!, key: f[2]!, seconds, rc });
  }
  return runs.sort((a, b) => a.at - b.at);
}

export function readLedger(path: string): Run[] {
  return parseLedger(readFileSync(path, "utf8"));
}

export function appendRun(path: string, run: Run): void {
  mkdirSync(dirname(path) || ".", { recursive: true });
  const clean = (s: string): string => s.replace(/[\t\n\r]/g, " ");
  const line = `${new Date(run.at).toISOString()}\t${clean(run.label)}\t${clean(run.key)}\t${run.seconds.toFixed(1)}\t${run.rc}\n`;
  // One append call per line: concurrent writers do not interleave within a line.
  appendFileSync(path, existsSync(path) ? line : HEADER + line);
}

/**
 * The default input key: the git tree id when the work tree is clean. Two
 * commits with the same tree (a rebase, an amend of the message) share it.
 * A dirty tree gets "dirty", an unknown one "-"; neither is ever counted as a repeat.
 */
export function gitInputKey(cwd: string = process.cwd()): string {
  try {
    const opt = { cwd, encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"] };
    const dirty = execFileSync("git", ["status", "--porcelain", "--", ".", ":(exclude).htim"], opt).trim().length > 0;
    if (dirty) return "dirty";
    return "tree:" + execFileSync("git", ["rev-parse", "HEAD^{tree}"], opt).trim().slice(0, 16);
  } catch {
    return "-";
  }
}

export const isComparableKey = (key: string): boolean => key !== "-" && key !== "dirty" && key !== "";

export const TIME_HELP = `Usage: holy-time-is-money time --label <name> [options] -- <command> [args...]

Run a command and append one line to the wall-time ledger:
  time, label, input key, seconds, exit code

Options:
  --label <name>   what this run is (required): "unit-tests", "ios-build"
  --key <text>     what the run was given. Default: the git tree id when the
                   work tree is clean, "dirty" otherwise. Runs with the same
                   label and key are counted as repeats by \`audit\`.
  --ledger <file>  default .htim/ledger.tsv (or $HTIM_LEDGER)
  --quiet          send the command's output to a log file and print one line:
                     OK <label> rc=0 wall=41s log=<file>
                   on failure the last lines of the log follow
  --log <file>     log file for --quiet (default .htim/logs/<label>-<time>.log)
  --tail <n>       lines shown after a failed --quiet run (default 8)

Exit code: the command's own.`;

function lastLines(file: string, n: number): string[] {
  try {
    const text = readFileSync(file, "utf8");
    const lines = text.replace(/\n$/, "").split("\n");
    return lines.slice(-n).map((l) => (l.length > 200 ? l.slice(0, 200) + "…" : l));
  } catch {
    return [];
  }
}

export async function timeCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--quiet"], values: ["--label", "--key", "--ledger", "--log", "--tail"] });
  if (p.command.length === 0) throw new UsageError("no command given (put it after --)");
  const label = one(p, "--label");
  if (!label) throw new UsageError("--label is required");
  const ledger = one(p, "--ledger") ?? process.env["HTIM_LEDGER"] ?? DEFAULT_LEDGER;
  const key = one(p, "--key") ?? gitInputKey();
  const quiet = p.flags.has("--quiet");
  const tail = Number(one(p, "--tail") ?? "8");
  const at = Date.now();

  let logFile: string | undefined;
  let fd: number | undefined;
  if (quiet) {
    const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
    logFile = one(p, "--log") ?? join(".htim", "logs", `${label.replace(/[^A-Za-z0-9_.-]/g, "_")}-${stamp}.log`);
    mkdirSync(dirname(logFile) || ".", { recursive: true });
    fd = openSync(logFile, "w");
  }

  const rc = await new Promise<number>((resolve) => {
    const child = spawn(p.command[0]!, p.command.slice(1), { stdio: fd === undefined ? "inherit" : ["ignore", fd, fd] });
    child.on("error", (e: NodeJS.ErrnoException) => {
      process.stderr.write(`time: cannot start ${p.command[0]}: ${e.code ?? e.message}\n`);
      resolve(127);
    });
    child.on("exit", (code, sig) => resolve(code ?? (sig ? 128 + 15 : 1)));
  });
  if (fd !== undefined) closeSync(fd);

  const seconds = (Date.now() - at) / 1000;
  appendRun(ledger, { at, label, key, seconds, rc });
  if (quiet && logFile) {
    process.stdout.write(`${rc === 0 ? "OK" : "NOT OK"} ${label} rc=${rc} wall=${fmtDur(seconds)} log=${logFile}\n`);
    if (rc !== 0) for (const l of lastLines(logFile, Number.isFinite(tail) ? tail : 8)) process.stdout.write(`  ${l}\n`);
  }
  return rc;
}
