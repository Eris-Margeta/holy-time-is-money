// cache-doctor: find caches that never hit or never store.
//
// A cache that does nothing fails silently: every run is green, only slower.
// The only way to see it is to read the cache's own counters. cache-doctor
// reads them from logs, or runs a command twice and checks that run 2 hits.
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { fmtDur, parseArgs, UsageError, walk } from "./util.js";

export interface Observation {
  /** A stable name for the cache, e.g. "page cache" or "actions/cache node-*". */
  cache: string;
  hits: number;
  misses: number;
  /** Entries written. null when the tool does not report it. */
  stored: number | null;
}

export type Verdict = "NEVER STORES" | "NEVER HITS" | "COLD" | "OK";

export interface Diagnosis {
  cache: string;
  observations: number;
  hits: number;
  misses: number;
  stored: number | null;
  verdict: Verdict;
  why: string;
}

const KV = /\b(hits?|misses|miss|stored|stores|saved|writes|written)\s*[=:]\s*(\d+)/gi;

function kvName(prefix: string): string {
  const cleaned = prefix
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]?[\d:.,Z+-]*/g, " ")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?\b/g, " ")
    .replace(/[^A-Za-z0-9_./ -]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .slice(-4)
    .join(" ")
    .toLowerCase();
  return cleaned.length > 0 ? cleaned : "cache";
}

function keyFamily(key: string): string {
  // Drop the volatile parts of a cache key (hashes, run numbers) so runs group together.
  return key.trim().replace(/[0-9a-f]{7,}/gi, "*").replace(/\d{3,}/g, "*").slice(0, 60);
}

/** Read every cache statistic we recognise out of one log. One log = one run. */
export function parseLog(text: string): Observation[] {
  const byName = new Map<string, Observation>();
  const add = (cache: string, hits: number, misses: number, stored: number | null): void => {
    const o = byName.get(cache);
    if (!o) {
      byName.set(cache, { cache, hits, misses, stored });
      return;
    }
    o.hits += hits;
    o.misses += misses;
    if (stored !== null) o.stored = (o.stored ?? 0) + stored;
  };

  let ccacheBlock = 0;
  let ccacheHits = -1;
  let sccacheHits = -1;
  let sccacheMisses = -1;

  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");

    // 1. Generic counters: "page cache hits=0 misses=728 stored=0"
    if (/\bhits?\s*[=:]\s*\d/i.test(line)) {
      let hits = -1;
      let misses = -1;
      let stored = -1;
      let first = -1;
      for (const m of line.matchAll(KV)) {
        if (first < 0) first = m.index ?? 0;
        const k = m[1]!.toLowerCase();
        const v = Number(m[2]);
        if (k.startsWith("hit")) hits = v;
        else if (k.startsWith("miss")) misses = v;
        else stored = v;
      }
      if (hits >= 0 && (misses >= 0 || stored >= 0)) {
        add(kvName(line.slice(0, Math.max(0, first))), hits, Math.max(0, misses), stored >= 0 ? stored : null);
        continue;
      }
    }

    // 2. GitHub Actions cache (actions/cache and the setup-* actions)
    let m = /Cache restored from key:\s*(\S+)/.exec(line);
    if (m) { add(`actions/cache ${keyFamily(m[1]!)}`, 1, 0, 0); continue; }
    m = /Cache not found for input keys:\s*([^,\s]+)/.exec(line);
    if (m) { add(`actions/cache ${keyFamily(m[1]!)}`, 0, 1, 0); continue; }
    m = /Cache saved with key:\s*(\S+)/.exec(line);
    if (m) { add(`actions/cache ${keyFamily(m[1]!)}`, 0, 0, 1); continue; }

    // 3. Turborepo run summary: " Cached:    3 cached, 5 total"
    m = /\bCached:\s+(\d+) cached, (\d+) total/.exec(line);
    if (m) { add("turbo tasks", Number(m[1]), Number(m[2]) - Number(m[1]), null); continue; }

    // 4. Nx: "Nx read the output from the cache instead of running the command for 3 out of 5 tasks."
    m = /read the output from the cache instead of running the command for (\d+) out of (\d+) tasks/.exec(line);
    if (m) { add("nx tasks", Number(m[1]), Number(m[2]) - Number(m[1]), null); continue; }

    // 5. Gradle: "27 actionable tasks: 5 executed, 2 from cache, 20 up-to-date"
    m = /(\d+) actionable tasks?:(.*)$/.exec(line);
    if (m) {
      const part = (word: string): number => Number(new RegExp(`(\\d+) ${word}`).exec(m![2]!)?.[1] ?? 0);
      add("gradle tasks", part("from cache") + part("up-to-date"), part("executed"), null);
      continue;
    }

    // 6. Bazel: "INFO: 120 processes: 80 remote cache hit, 30 internal, 10 linux-sandbox."
    m = /(\d+) process(?:es)?:(.*)$/.exec(line);
    if (m && /INFO|processes:/.test(line)) {
      const tail = m[2]!;
      const hit = [...tail.matchAll(/(\d+) (?:remote|disk) cache hit/g)].reduce((a, x) => a + Number(x[1]), 0);
      const internal = Number(/(\d+) internal/.exec(tail)?.[1] ?? 0);
      add("bazel actions", hit, Math.max(0, Number(m[1]) - hit - internal), null);
      continue;
    }

    // 7. ccache -s (4.x): "Cacheable calls: 10 / 12" then "  Hits: 4 / 10" and "  Misses: 6 / 10"
    if (/^\s*Cacheable calls:/.test(line)) { ccacheBlock = 2; ccacheHits = -1; continue; }
    if (ccacheBlock > 0) {
      m = /^\s*Hits:\s+(\d+)\s*\/\s*(\d+)/.exec(line);
      if (m && ccacheHits < 0) { ccacheHits = Number(m[1]); ccacheBlock--; continue; }
      m = /^\s*Misses:\s+(\d+)\s*\/\s*(\d+)/.exec(line);
      if (m) { add("ccache", Math.max(0, ccacheHits), Number(m[1]), null); ccacheBlock = 0; continue; }
    }

    // 8. sccache --show-stats: "Cache hits   12" / "Cache misses   30" (totals, not the per-language rows)
    m = /^\s*Cache hits\s+(\d+)\s*$/.exec(line);
    if (m) { sccacheHits = Number(m[1]); continue; }
    m = /^\s*Cache misses\s+(\d+)\s*$/.exec(line);
    if (m) { sccacheMisses = Number(m[1]); continue; }
  }
  if (sccacheHits >= 0 && sccacheMisses >= 0) add("sccache", sccacheHits, sccacheMisses, null);
  return [...byName.values()];
}

/** Judge each cache across runs. `runs` holds the observations of one run each. */
export function diagnose(runs: Observation[][]): Diagnosis[] {
  const groups = new Map<string, Observation[]>();
  for (const run of runs) for (const o of run) groups.set(o.cache, [...(groups.get(o.cache) ?? []), o]);
  const out: Diagnosis[] = [];
  for (const [cache, obs] of groups) {
    const hits = obs.reduce((a, o) => a + o.hits, 0);
    const misses = obs.reduce((a, o) => a + o.misses, 0);
    const known = obs.filter((o) => o.stored !== null);
    const stored = known.length > 0 ? known.reduce((a, o) => a + (o.stored ?? 0), 0) : null;
    let verdict: Verdict = "OK";
    let why = `hit rate ${hits + misses > 0 ? Math.round((100 * hits) / (hits + misses)) : 0}% over ${obs.length} run(s)`;
    if (hits === 0 && misses > 0) {
      if (stored === 0) {
        verdict = "NEVER STORES";
        why = `${misses} misses, 0 hits and 0 entries stored over ${obs.length} run(s): the write path is not working`;
      } else if (obs.length >= 2) {
        verdict = "NEVER HITS";
        why =
          stored === null
            ? `${misses} misses and 0 hits over ${obs.length} runs`
            : `${stored} entries stored but 0 hits over ${obs.length} runs: the key changes between runs`;
      } else {
        verdict = "COLD";
        why = "one run, all misses: cannot tell a cold cache from a broken one. Check a second run, or use --twice";
      }
    }
    out.push({ cache, observations: obs.length, hits, misses, stored, verdict, why });
  }
  const order: Record<Verdict, number> = { "NEVER STORES": 0, "NEVER HITS": 1, COLD: 2, OK: 3 };
  return out.sort((a, b) => order[a.verdict] - order[b.verdict] || b.misses - a.misses);
}

export const isSick = (d: Diagnosis): boolean => d.verdict === "NEVER STORES" || d.verdict === "NEVER HITS";

export function collectLogFiles(paths: string[]): string[] {
  const files: string[] = [];
  for (const p of paths) {
    let st;
    try {
      st = statSync(p);
    } catch {
      throw new UsageError(`no such file or directory: ${p}`);
    }
    if (st.isDirectory()) {
      files.push(...walk(p, { skipDirs: false }).filter((f) => /\.(log|txt|out)$/i.test(f)));
    } else {
      files.push(p);
    }
  }
  return files;
}

const MAX_LOG_BYTES = 64 * 1024 * 1024;

export function readRuns(files: string[]): { runs: Observation[][]; skipped: string[] } {
  const runs: Observation[][] = [];
  const skipped: string[] = [];
  for (const f of files) {
    try {
      if (statSync(f).size > MAX_LOG_BYTES) {
        skipped.push(f);
        continue;
      }
      runs.push(parseLog(readFileSync(f, "utf8")));
    } catch {
      skipped.push(f);
    }
  }
  return { runs, skipped };
}

export function formatDiagnoses(ds: Diagnosis[]): string {
  const lines: string[] = [];
  for (const d of ds) {
    const stored = d.stored === null ? "stored=?" : `stored=${d.stored}`;
    lines.push(`${d.verdict.padEnd(12)}  ${d.cache}  hits=${d.hits} misses=${d.misses} ${stored}`);
    lines.push(`              ${d.why}`);
  }
  return lines.join("\n");
}

function runCaptured(cmd: string[]): Promise<{ code: number; output: string; seconds: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const chunks: Buffer[] = [];
    let size = 0;
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const take = (b: Buffer): void => {
      if (size < MAX_LOG_BYTES) chunks.push(b);
      size += b.length;
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => resolve({ code: 127, output: String(e.message), seconds: (Date.now() - t0) / 1000 }));
    child.on("close", (code) =>
      resolve({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8"), seconds: (Date.now() - t0) / 1000 }),
    );
  });
}

export interface TwiceResult {
  ok: boolean;
  /** 0 healthy, 1 sick cache, 2 nothing to judge, 3 the command itself failed. */
  code: number;
  lines: string[];
}

/** Run a command twice on unchanged inputs. A working cache hits on run 2 and stores nothing new. */
export async function twice(cmd: string[]): Promise<TwiceResult> {
  const lines: string[] = [];
  const r1 = await runCaptured(cmd);
  if (r1.code !== 0) return { ok: false, code: 3, lines: [`run 1 failed (rc=${r1.code}); a red run stores nothing, so there is nothing to check`] };
  const r2 = await runCaptured(cmd);
  lines.push(`run 1: ${fmtDur(r1.seconds)}   run 2: ${fmtDur(r2.seconds)}`);
  if (r2.code !== 0) return { ok: false, code: 3, lines: [...lines, `run 2 failed (rc=${r2.code}) although run 1 passed: the command is not repeatable`] };
  const second = parseLog(r2.output);
  if (second.length === 0) {
    lines.push("no cache statistics recognised in the output of run 2.");
    lines.push("Make the cache print one line per run, e.g. `mycache hits=12 misses=3 stored=3`, then try again.");
    return { ok: false, code: 2, lines };
  }
  let bad = 0;
  for (const o of second) {
    const stored = o.stored === null ? "stored=?" : `stored=${o.stored}`;
    let verdict = "OK";
    let why = "run 2 was served from the cache";
    if (o.hits === 0) {
      verdict = "NOT OK";
      why = "run 2 had no hits: nothing run 1 did was reused";
      bad++;
    } else if (o.stored !== null && o.stored > 0) {
      verdict = "NOT OK";
      why = `run 2 stored ${o.stored} new entries on unchanged inputs: part of the key changes between runs`;
      bad++;
    } else if (o.misses > 0) {
      why = `run 2 hit ${o.hits} and missed ${o.misses}; misses on unchanged inputs are fine only for results you never cache (failures)`;
    }
    lines.push(`${verdict.padEnd(6)}  ${o.cache}  run 2: hits=${o.hits} misses=${o.misses} ${stored}`);
    lines.push(`        ${why}`);
  }
  return { ok: bad === 0, code: bad === 0 ? 0 : 1, lines };
}

export const CACHE_HELP = `Usage: holy-time-is-money cache-doctor <log file or directory>...
       holy-time-is-money cache-doctor --twice -- <command> [args...]
       <command> | holy-time-is-money cache-doctor -

Find caches that never hit or never store. Each log file counts as one run.

Verdicts:
  NEVER STORES   misses, no hits, and the cache reports 0 entries written
  NEVER HITS     no hits across two or more runs (the key is unstable, or
                 nothing is restored)
  COLD           one run with only misses: not enough to judge
  OK             the cache hits

--twice runs the command two times on unchanged inputs and checks that the
second run has hits and stores nothing new. That is the test every cache
should have.

Recognised statistics:
  - any line with hits=N and misses=N and/or stored=N (also "hit:", "saved=", "writes=")
  - GitHub Actions cache: "Cache restored from key", "Cache not found for
    input keys", "Cache saved with key"
  - Turborepo "Cached: N cached, M total", Nx "N out of M tasks", Gradle
    "N actionable tasks: ...", Bazel "N processes: ... cache hit",
    ccache -s (4.x), sccache --show-stats

Options:
  --json     machine-readable output
  --twice    run the command after -- twice and compare

Exit code: 0 healthy, 1 a cache is sick, 2 no statistics found, 3 the command
given to --twice failed, 125 usage error.`;

export async function cacheDoctorCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--json", "--twice"] });
  if (p.flags.has("--twice")) {
    if (p.command.length === 0) throw new UsageError("--twice needs a command after --");
    const r = await twice(p.command);
    if (p.flags.has("--json")) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    else process.stdout.write(r.lines.join("\n") + "\n");
    return r.code;
  }
  if (p.positionals.length === 0) throw new UsageError("give at least one log file or directory, - for stdin, or use --twice -- <command>");
  let runs: Observation[][];
  let skipped: string[] = [];
  let sources: string;
  if (p.positionals.length === 1 && p.positionals[0] === "-") {
    runs = [parseLog(readFileSync(0, "utf8"))];
    sources = "stdin";
  } else {
    const files = collectLogFiles(p.positionals);
    ({ runs, skipped } = readRuns(files));
    sources = files.length === 1 ? basename(files[0]!) : `${files.length} logs`;
  }
  const ds = diagnose(runs);
  if (p.flags.has("--json")) {
    process.stdout.write(JSON.stringify({ sources, skipped, caches: ds }, null, 2) + "\n");
  } else if (ds.length === 0) {
    process.stdout.write(`cache-doctor: no cache statistics recognised in ${sources}.\nA cache that prints nothing cannot be checked. Make it print hits/misses/stored every run.\n`);
  } else {
    process.stdout.write(`cache-doctor: ${ds.length} cache(s) in ${sources}\n${formatDiagnoses(ds)}\n`);
    if (skipped.length > 0) process.stdout.write(`skipped ${skipped.length} unreadable or oversized file(s)\n`);
  }
  if (ds.length === 0) return 2;
  return ds.some(isSick) ? 1 : 0;
}
