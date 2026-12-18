// Idle resources are waste: declare the resources (CI runners, build hosts,
// worker pools), probe them, and make every idle one either used or explained.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { IDLE_RULE, pathsFor } from "./hookRuntime.js";
import { fmtDur, one, parseArgs, parseDuration, UsageError } from "./util.js";

export type IdleState = "busy" | "idle" | "asleep" | "unknown";

export interface Resource {
  name: string;
  kind: string;
  probe: string;
  costPerHour?: number;
  graceMin?: number;
}

export interface Sample {
  at: number;
  resource: string;
  state: IdleState;
  detail: string;
  reason: string;
}

export interface Reason {
  at: number;
  resource: string;
  until: number;
  reason: string;
}

export interface IdlePaths {
  resources: string;
  samples: string;
  reasons: string;
  lastHandover: string;
}

/** The idle files live next to steps.tsv (normally <project>/.htim/). */
export function idlePaths(project: string): IdlePaths {
  const dir = dirname(pathsFor(project).steps);
  return {
    resources: join(dir, "resources.tsv"),
    samples: join(dir, "idle.tsv"),
    reasons: join(dir, "idle-reasons.tsv"),
    lastHandover: join(dir, "idle-handover"),
  };
}

export const RESOURCES_HEADER = `# Resources that cost money while they sit idle (holy-time-is-money: htim idle --help).
# Rule: every resource is used unless it is not needed; not needed requires a reason
# (htim idle reason <name> "<why>" --until <dur>). htim idle check --strict fails otherwise.
# One resource per line, tab-separated:
#   name           letters, digits, . _ -
#   kind           free text: runner, build-host, worker-pool, gpu, ...
#   probe          shell command (sh -c, run in the project dir, env HTIM_RESOURCE=<name>);
#                  exits 0 and prints "busy", "idle" or "asleep", optionally followed by a detail.
#                  "asleep" = no work is expected on this resource right now: explained, never
#                  alarms, and the idle grace starts again when the probe prints "idle" (wake).
#                  Anything else (other exit code, other output, timeout) = unknown, never busy.
#   cost_per_hour  optional number: report prices unexplained idle with it
#   grace_min      optional minutes idle before strict check fails (default: --grace, 15)
# name\tkind\tprobe\tcost_per_hour\tgrace_min
`;
const SAMPLES_HEADER = "# time\tresource\tstate\tdetail\treason\n";
const REASONS_HEADER = "# time\tresource\tuntil\treason\n";

export const DEFAULT_GRACE_MIN = 15;
export const DEFAULT_REASON_SEC = 2 * 3600;
export const MAX_REASON_SEC = 7 * 86400;
export const MIN_REASON_CHARS = 10;

const oneLine = (t: string): string => t.replace(/[\t\r\n]+/g, " ").trim();

function dataLines(path: string): { n: number; f: string[] }[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((l, i) => ({ n: i + 1, l }))
    .filter(({ l }) => l.trim().length > 0 && !l.startsWith("#"))
    .map(({ n, l }) => ({ n, f: l.split("\t") }));
}

export function readResources(path: string): Resource[] {
  const out: Resource[] = [];
  const num = (v: string | undefined, what: string, n: number): number | undefined => {
    if (v === undefined || v.trim() === "") return undefined;
    const x = Number(v);
    if (!Number.isFinite(x) || x < 0) throw new UsageError(`${path}:${n}: ${what} must be a number >= 0, got "${v}"`);
    return x;
  };
  for (const { n, f } of dataLines(path)) {
    const [name = "", kind = "", probe = "", cost, grace] = f.map((x) => x.trim());
    if (!/^[\w.-]+$/.test(name)) throw new UsageError(`${path}:${n}: resource name "${name}" (use letters, digits, . _ -; columns are tab-separated)`);
    if (!probe) throw new UsageError(`${path}:${n}: resource ${name} has no probe command (columns: name, kind, probe, cost_per_hour, grace_min; tab-separated)`);
    if (out.some((r) => r.name === name)) throw new UsageError(`${path}:${n}: resource ${name} is declared twice`);
    out.push({ name, kind, probe, costPerHour: num(cost, "cost_per_hour", n), graceMin: num(grace, "grace_min", n) });
  }
  return out;
}

export function readSamples(path: string): Sample[] {
  const out: Sample[] = [];
  for (const { f } of dataLines(path)) {
    const at = Date.parse(f[0] ?? "");
    const state = f[2] === "busy" || f[2] === "idle" || f[2] === "asleep" ? f[2] : "unknown";
    if (!Number.isFinite(at) || !f[1]) continue;
    out.push({ at, resource: f[1], state, detail: f[3] ?? "", reason: f[4] ?? "" });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function readReasons(path: string): Reason[] {
  const out: Reason[] = [];
  for (const { f } of dataLines(path)) {
    const at = Date.parse(f[0] ?? "");
    const until = Date.parse(f[2] ?? "");
    if (!Number.isFinite(at) || !Number.isFinite(until) || !f[1]) continue;
    out.push({ at, resource: f[1], until, reason: f.slice(3).join(" ") });
  }
  return out;
}

/** The newest reason for the resource that has not expired at `now`. */
export function activeReason(reasons: Reason[], resource: string, now: number): Reason | undefined {
  let best: Reason | undefined;
  for (const r of reasons) if (r.resource === resource && r.at <= now && r.until > now && (!best || r.at >= best.at)) best = r;
  return best;
}

function append(path: string, header: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, existsSync(path) ? line : header + line);
}

// ---------------------------------------------------------------- probes

export interface ProbeResult {
  state: IdleState;
  detail: string;
}

/** Run one probe with a hard timeout (the whole process group is killed). */
export function runProbe(probe: string, opts: { cwd: string; timeoutSec: number; resource: string }): Promise<ProbeResult> {
  return new Promise((res) => {
    let out = "";
    let err = "";
    let timedOut = false;
    let done = false;
    const finish = (r: ProbeResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res(r);
    };
    const child = spawn("sh", ["-c", probe], {
      cwd: opts.cwd,
      env: { ...process.env, HTIM_RESOURCE: opts.resource },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.on("data", (d: Buffer) => void (out.length < 4096 && (out += d.toString())));
    child.stderr.on("data", (d: Buffer) => void (err.length < 4096 && (err += d.toString())));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // A grandchild may hold the pipes open: do not wait for them.
      finish({ state: "unknown", detail: `timeout after ${fmtDur(opts.timeoutSec)}` });
    }, opts.timeoutSec * 1000);
    child.on("error", (e) => finish({ state: "unknown", detail: `probe failed: ${e.message}` }));
    child.on("close", (code, sig) => {
      if (timedOut) return;
      const first = out.trim().split("\n")[0] ?? "";
      const m = /^(busy|idle|asleep)\b\s*(.*)$/.exec(first.trim());
      if (code === 0 && m) return finish({ state: m[1] as IdleState, detail: oneLine(m[2] ?? "") });
      const why = code !== 0 ? `exit ${code ?? sig}` : `output not busy/idle/asleep`;
      const shown = oneLine(first || err).slice(0, 120);
      finish({ state: "unknown", detail: shown ? `${why}: ${shown}` : why });
    });
  });
}

// ---------------------------------------------------------------- check

export interface CheckRow {
  resource: Resource;
  state: IdleState;
  detail: string;
  /** Seconds idle in the current streak (since the first idle sample after the last busy or asleep one). */
  idleSec: number;
  graceSec: number;
  reason?: Reason;
  /** Idle past grace without a reason. */
  noReason: boolean;
}

/** Seconds the resource has been idle, counting the sample at `now`; busy and asleep end a streak, unknown does not. */
export function idleStreak(samples: Sample[], resource: string, now: number): number {
  let start = now;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (s.resource !== resource || s.at > now) continue;
    if (s.state === "busy" || s.state === "asleep") break;
    if (s.state === "idle") start = s.at;
  }
  return Math.max(0, (now - start) / 1000);
}

export async function checkIdle(project: string, opts: { graceMin?: number; timeoutSec?: number; now?: () => number } = {}): Promise<CheckRow[]> {
  const ip = idlePaths(project);
  const resources = readResources(ip.resources);
  const prior = readSamples(ip.samples);
  const clock = opts.now ?? Date.now;
  const probed = await Promise.all(resources.map((r) => runProbe(r.probe, { cwd: project, timeoutSec: opts.timeoutSec ?? 20, resource: r.name })));
  const now = clock();
  const reasons = readReasons(ip.reasons);
  const rows: CheckRow[] = [];
  resources.forEach((r, i) => {
    const p = probed[i]!;
    const reason = p.state === "idle" ? activeReason(reasons, r.name, now) : undefined;
    const idleSec = p.state === "idle" ? idleStreak(prior, r.name, now) : 0;
    const graceSec = (r.graceMin ?? opts.graceMin ?? DEFAULT_GRACE_MIN) * 60;
    rows.push({ resource: r, state: p.state, detail: p.detail, idleSec, graceSec, reason, noReason: p.state === "idle" && !reason && idleSec >= graceSec });
    append(ip.samples, SAMPLES_HEADER, `${new Date(now).toISOString()}\t${r.name}\t${p.state}\t${oneLine(p.detail)}\t${reason ? oneLine(reason.reason) : ""}\n`);
  });
  return rows;
}

export const noReasonLine = (r: CheckRow): string =>
  `IDLE-NO-REASON ${r.resource.name} ${Math.floor(r.idleSec / 60)}m -> use it or: htim idle reason ${r.resource.name} "<why not needed>" --until <dur>`;

// ---------------------------------------------------------------- reasons

export function addReason(project: string, resource: string, text: string, untilSec = DEFAULT_REASON_SEC, now = Date.now()): Reason {
  const ip = idlePaths(project);
  const declared = readResources(ip.resources);
  if (!declared.some((r) => r.name === resource)) {
    throw new UsageError(`no resource "${resource}" in ${ip.resources}${declared.length ? ` (declared: ${declared.map((r) => r.name).join(", ")})` : ""}`);
  }
  const reason = oneLine(text);
  if (reason.length < MIN_REASON_CHARS) throw new UsageError(`give the reason the resource is not needed (at least ${MIN_REASON_CHARS} characters): htim idle reason ${resource} "<why not needed>"`);
  if (!(untilSec > 0)) throw new UsageError("--until must be more than 0");
  if (untilSec > MAX_REASON_SEC) throw new UsageError(`--until is at most 7d; a resource not needed for longer belongs out of ${ip.resources}`);
  const r: Reason = { at: now, resource, until: now + untilSec * 1000, reason };
  append(ip.reasons, REASONS_HEADER, `${new Date(r.at).toISOString()}\t${resource}\t${new Date(r.until).toISOString()}\t${reason}\n`);
  return r;
}

// ---------------------------------------------------------------- report

export interface ReportRow {
  resource: string;
  costPerHour?: number;
  busySec: number;
  idleExplainedSec: number;
  asleepSec: number;
  idleUnexplainedSec: number;
  unknownSec: number;
}

/**
 * Time per state from the samples: each sample stands for the time until the
 * next sample of the same resource (the last one until now), at most `maxGapSec`,
 * clipped to [since, now].
 */
export function idleReport(project: string, opts: { sinceSec?: number; sinceAt?: number; maxGapSec?: number; now?: number } = {}): ReportRow[] {
  const ip = idlePaths(project);
  const now = opts.now ?? Date.now();
  const since = opts.sinceAt ?? now - (opts.sinceSec ?? 86400) * 1000;
  const maxGap = (opts.maxGapSec ?? 3600) * 1000;
  const resources = existsSync(ip.resources) ? readResources(ip.resources) : [];
  const samples = readSamples(ip.samples);
  const names = [...resources.map((r) => r.name), ...new Set(samples.map((s) => s.resource).filter((n) => !resources.some((r) => r.name === n)))];
  return names.map((name) => {
    const row: ReportRow = { resource: name, costPerHour: resources.find((r) => r.name === name)?.costPerHour, busySec: 0, idleExplainedSec: 0, asleepSec: 0, idleUnexplainedSec: 0, unknownSec: 0 };
    const mine = samples.filter((s) => s.resource === name && s.at <= now);
    mine.forEach((s, i) => {
      const end = Math.min(i + 1 < mine.length ? mine[i + 1]!.at : now, s.at + maxGap);
      const sec = (Math.min(end, now) - Math.max(s.at, since)) / 1000;
      if (sec <= 0) return;
      if (s.state === "busy") row.busySec += sec;
      else if (s.state === "asleep") row.asleepSec += sec;
      else if (s.state === "unknown") row.unknownSec += sec;
      else if (s.reason) row.idleExplainedSec += sec;
      else row.idleUnexplainedSec += sec;
    });
    return row;
  });
}

const hours = (sec: number): string => `${(sec / 3600).toFixed(1)} h`;
const cost = (row: ReportRow): string => (row.costPerHour !== undefined ? ` (cost ${((row.idleUnexplainedSec / 3600) * row.costPerHour).toFixed(2)})` : "");

export function fmtReportRow(r: ReportRow, width: number): string {
  const total = r.busySec + r.idleExplainedSec + r.idleUnexplainedSec + r.unknownSec;
  const busy = total > 0 ? `${Math.round((r.busySec / total) * 100)}%` : "-";
  const c = r.costPerHour !== undefined ? `  cost ${((r.idleUnexplainedSec / 3600) * r.costPerHour).toFixed(2)}` : "";
  const asleep = r.asleepSec > 0 ? `  asleep ${hours(r.asleepSec)}` : "";
  return `${r.resource.padEnd(width)}  busy ${busy}  idle explained ${hours(r.idleExplainedSec)}  unexplained ${hours(r.idleUnexplainedSec)}  unknown ${hours(r.unknownSec)}${asleep}${c}`;
}

// ---------------------------------------------------------------- handover

/** Lines for the handover block: unexplained idle per resource since the last handover (default: 24 h). */
export function handoverIdleLines(project: string, now = Date.now()): string[] {
  const ip = idlePaths(project);
  try {
    if (!existsSync(ip.resources) || readResources(ip.resources).length === 0) return [`- no resources declared (.htim/resources.tsv; htim idle --help)`];
  } catch (e) {
    return [`- ${(e as Error).message}`];
  }
  let last = NaN;
  try {
    last = Date.parse(readFileSync(ip.lastHandover, "utf8").trim());
  } catch {
    /* first handover */
  }
  const since = Number.isFinite(last) && last < now ? last : now - 86400_000;
  const rows = idleReport(project, { sinceAt: since, now }).filter((r) => r.idleUnexplainedSec >= 180);
  const label = `since ${Number.isFinite(last) ? "the last handover" : "24 h"}`;
  if (rows.length === 0) return [`- none unexplained ${label}`];
  return [`- unexplained idle ${label} (htim idle report):`, ...rows.map((r) => `- ${r.resource}: ${hours(r.idleUnexplainedSec)} unexplained idle${cost(r)}`)];
}

export function markHandover(project: string, now = Date.now()): void {
  const p = idlePaths(project).lastHandover;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, new Date(now).toISOString() + "\n");
}

// ---------------------------------------------------------------- command

export const IDLE_HELP = `Usage: holy-time-is-money idle <check|reason|reasons|report> [options]

Idle resources are waste. ${IDLE_RULE}
Declare the resources in .htim/resources.tsv (created with a documented header
on the first check): name, kind, probe, optional cost_per_hour, optional
grace_min, tab-separated. A probe exits 0 and prints "busy", "idle" or "asleep"
(+ an optional detail); anything else is "unknown": counted, never taken as busy.
"asleep" means no work is expected on the resource: it never alarms, --strict
passes, and the idle grace starts again when the probe prints "idle" (wake).

  idle check [--strict] [--grace <min>] [--timeout <dur>]
        run every probe (in parallel, each bounded by --timeout, default 20s),
        append .htim/idle.tsv. --strict exits 1 when a resource is idle longer
        than its grace (grace_min, else --grace, else ${DEFAULT_GRACE_MIN}) without a reason:
        IDLE-NO-REASON <resource> <minutes> -> use it or: htim idle reason ...
  idle reason <resource> "<why not needed>" [--until <dur>]
        explain an idle resource (at least ${MIN_REASON_CHARS} characters; default 2h,
        at most 7d). Expired reasons stop counting.
  idle reasons      list the reasons, expired ones marked
  idle report [--since <dur>] [--max-gap <dur>]
        per resource: busy %, idle hours explained / unexplained, unknown hours,
        cost of unexplained idle (cost_per_hour). Default --since 24h; each
        sample counts until the next one, at most --max-gap (default 1h).

  --dir <path>      project directory (default: current)

Run the check on a schedule (cron, systemd timer, CI) with --strict, so idle
capacity fails loudly. \`htim handover\` carries unexplained idle since the last
handover.`;

export async function idleCommand(argv: string[]): Promise<number> {
  // `htim idle` and `htim idle --strict` mean check.
  const [sub, ...rest] = argv[0] === undefined || argv[0].startsWith("-") ? ["check", ...argv] : argv;
  const p = parseArgs(rest, { flags: ["--strict"], values: ["--dir", "--grace", "--timeout", "--until", "--since", "--max-gap"] });
  const project = resolve(one(p, "--dir") ?? ".");
  const ip = idlePaths(project);
  const out = (s: string): void => void process.stdout.write(s + "\n");

  if (sub === "check") {
    if (p.positionals.length) throw new UsageError(`unexpected argument "${p.positionals[0]}"`);
    const g = one(p, "--grace");
    const graceMin = g === undefined ? undefined : Number(g);
    if (graceMin !== undefined && !(Number.isFinite(graceMin) && graceMin >= 0)) throw new UsageError(`--grace takes minutes (a number >= 0), got "${g}"`);
    const t = one(p, "--timeout");
    const timeoutSec = t === undefined ? 20 : parseDuration(t);
    if (!existsSync(ip.resources)) {
      mkdirSync(dirname(ip.resources), { recursive: true });
      writeFileSync(ip.resources, RESOURCES_HEADER);
    }
    const rows = await checkIdle(project, { graceMin, timeoutSec });
    if (rows.length === 0) {
      out(`no resources declared in ${ip.resources}: add one per line (the header there documents the format)`);
      return 0;
    }
    const w = Math.max(...rows.map((r) => r.resource.name.length));
    for (const r of rows) {
      const extra =
        r.state !== "idle" ? "" : r.reason ? `  idle ${fmtDur(r.idleSec)}, reason until ${new Date(r.reason.until).toISOString()}: ${r.reason.reason}` : `  idle ${fmtDur(r.idleSec)}, no reason (grace ${fmtDur(r.graceSec)})`;
      out(`${r.state.padEnd(7)} ${r.resource.name.padEnd(w)}  ${r.detail}${extra}`.trimEnd());
    }
    const bad = rows.filter((r) => r.noReason);
    for (const r of bad) out(noReasonLine(r));
    const unknown = rows.filter((r) => r.state === "unknown").length;
    out(`idle check: ${rows.filter((r) => r.state === "busy").length} busy, ${rows.filter((r) => r.state === "idle").length} idle, ${rows.filter((r) => r.state === "asleep").length} asleep (${bad.length} without reason past grace), ${unknown} unknown`);
    return p.flags.has("--strict") && bad.length > 0 ? 1 : 0;
  }

  if (sub === "reason") {
    const [resource, ...words] = p.positionals;
    if (!resource) throw new UsageError('give the resource and the reason: htim idle reason <resource> "<why not needed>"');
    const u = one(p, "--until");
    const r = addReason(project, resource, words.join(" "), u === undefined ? DEFAULT_REASON_SEC : parseDuration(u));
    out(`reason for ${resource} until ${new Date(r.until).toISOString()}: ${r.reason}`);
    return 0;
  }

  if (sub === "reasons") {
    const now = Date.now();
    const all = readReasons(ip.reasons);
    if (all.length === 0) out("no reasons recorded");
    for (const r of all) out(`${r.until > now ? "active " : "expired"}  ${r.resource}  until ${new Date(r.until).toISOString()}  ${r.reason}`);
    return 0;
  }

  if (sub === "report") {
    const s = one(p, "--since");
    const g = one(p, "--max-gap");
    const rows = idleReport(project, { sinceSec: s === undefined ? 86400 : parseDuration(s), maxGapSec: g === undefined ? undefined : parseDuration(g) });
    if (rows.length === 0) {
      out(`no resources declared in ${ip.resources} and no samples in ${ip.samples}`);
      return 0;
    }
    out(`idle report, last ${fmtDur(s === undefined ? 86400 : parseDuration(s))} (${ip.samples}):`);
    const w = Math.max(...rows.map((r) => r.resource.length));
    for (const r of rows) out(fmtReportRow(r, w));
    return 0;
  }

  throw new UsageError(`unknown idle subcommand "${sub}" (check, reason, reasons, report)`);
}
