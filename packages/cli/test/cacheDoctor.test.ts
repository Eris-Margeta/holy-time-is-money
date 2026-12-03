import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { diagnose, isSick, parseLog, twice } from "../src/cacheDoctor.js";
import { cli, put, tmp } from "./helpers.js";

test("generic counters: the cache that never stores", () => {
  const log = "2026-12-01T10:00:00Z [gate] overflow cache hits=0 misses=728 stored=0\n[gate] regress cache hits=0 misses=3121 stored=0\n";
  const obs = parseLog(log);
  assert.deepEqual(obs.map((o) => o.cache).sort(), ["overflow cache", "regress cache"]);
  const ds = diagnose([obs, parseLog(log)]);
  assert.equal(ds.length, 2);
  for (const d of ds) {
    assert.equal(d.verdict, "NEVER STORES");
    assert.ok(isSick(d));
  }
  assert.equal(ds[0]!.cache, "regress cache", "most misses first");
});

test("generic counters: a healthy cache across a cold and a warm run", () => {
  const cold = parseLog("page cache hits=0 misses=40 stored=40");
  const warm = parseLog("page cache hits=40 misses=0 stored=0");
  const [d] = diagnose([cold, warm]);
  assert.equal(d!.verdict, "OK");
  assert.equal(d!.hits, 40);
  assert.match(d!.why, /hit rate 50%/);
});

test("one cold run alone is COLD, not sick", () => {
  const [d] = diagnose([parseLog("deps cache: hits: 0, misses: 12, stored: 12")]);
  assert.equal(d!.verdict, "COLD");
  assert.equal(isSick(d!), false);
});

test("stores every run but never hits: the key is unstable", () => {
  const run = (): ReturnType<typeof parseLog> => parseLog("build cache hits=0 misses=9 stored=9");
  const [d] = diagnose([run(), run(), run()]);
  assert.equal(d!.verdict, "NEVER HITS");
  assert.match(d!.why, /key changes between runs/);
});

test("lines that only look like counters are ignored", () => {
  assert.deepEqual(parseLog("the top 10 hits of 1994\nhits=3\nno misses here"), []);
});

test("GitHub Actions cache lines", () => {
  const miss = [
    "Cache not found for input keys: node-cache-Linux-x64-npm-0f3a9c2e7b1d4a55, node-cache-Linux-x64-npm-",
    "Cache saved with key: node-cache-Linux-x64-npm-0f3a9c2e7b1d4a55",
  ].join("\n");
  const hit = "Cache restored from key: node-cache-Linux-x64-npm-0f3a9c2e7b1d4a55\nCache hit occurred on the primary key node-cache-Linux-x64-npm-0f3a9c2e7b1d4a55, not saving cache.";
  const [healthy] = diagnose([parseLog(miss), parseLog(hit)]);
  assert.equal(healthy!.cache, "actions/cache node-cache-Linux-x64-npm-*");
  assert.equal(healthy!.verdict, "OK");
  assert.equal(healthy!.stored, 1);

  // A key that embeds the commit id never matches again: saved every run, never restored.
  const churn = (sha: string): string => `Cache not found for input keys: build-${sha}\nCache saved with key: build-${sha}`;
  const [sick] = diagnose([parseLog(churn("a1b2c3d4e5f60718")), parseLog(churn("0918273645abcdef"))]);
  assert.equal(sick!.verdict, "NEVER HITS");
});

test("build tool summaries: turbo, nx, gradle, bazel, ccache, sccache", () => {
  const by = (text: string): Record<string, { hits: number; misses: number }> =>
    Object.fromEntries(parseLog(text).map((o) => [o.cache, { hits: o.hits, misses: o.misses }]));
  assert.deepEqual(by(" Tasks:    5 successful, 5 total\nCached:    3 cached, 5 total\n  Time:    1.2s"), { "turbo tasks": { hits: 3, misses: 2 } });
  assert.deepEqual(by("Nx read the output from the cache instead of running the command for 4 out of 6 tasks."), { "nx tasks": { hits: 4, misses: 2 } });
  assert.deepEqual(by("BUILD SUCCESSFUL in 12s\n27 actionable tasks: 5 executed, 2 from cache, 20 up-to-date"), { "gradle tasks": { hits: 22, misses: 5 } });
  assert.deepEqual(by("31 actionable tasks: 31 executed"), { "gradle tasks": { hits: 0, misses: 31 } });
  assert.deepEqual(by("INFO: 120 processes: 80 remote cache hit, 30 internal, 10 linux-sandbox."), { "bazel actions": { hits: 80, misses: 10 } });
  const ccache = "Cacheable calls:   10 /  12 (83.33%)\n  Hits:             4 /  10 (40.00%)\n    Direct:         4 /   4\n  Misses:           6 /  10 (60.00%)\nLocal storage:\n  Hits:             4 /  10\n";
  assert.deepEqual(by(ccache), { ccache: { hits: 4, misses: 6 } });
  const sccache = "Compile requests                     40\nCache hits                           12\nCache hits (Rust)                    12\nCache misses                         28\nCache misses (Rust)                  28\n";
  assert.deepEqual(by(sccache), { sccache: { hits: 12, misses: 28 } });
});

test("gradle that executes everything on every run is flagged after two runs", () => {
  const run = parseLog("31 actionable tasks: 31 executed");
  assert.equal(diagnose([run])[0]!.verdict, "COLD");
  assert.equal(diagnose([run, run])[0]!.verdict, "NEVER HITS");
});

// A tiny real cache, used to test --twice end to end. With BROKEN=1 its write
// path is disabled, which is exactly the bug the tool exists to catch.
const CACHE_SCRIPT = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
let hits = 0, misses = 0, stored = 0;
for (const input of ["alpha", "beta", "gamma"]) {
  const salt = process.env.UNSTABLE ? String(process.hrtime.bigint()) : "";
  const f = path.join(dir, crypto.createHash("sha256").update(input + salt).digest("hex"));
  if (fs.existsSync(f)) { hits++; continue; }
  misses++;
  if (!process.env.BROKEN) { fs.writeFileSync(f, "ok"); stored++; }
}
console.log("demo cache hits=" + hits + " misses=" + misses + " stored=" + stored);
`;

test("--twice: a working cache passes", async () => {
  const dir = tmp();
  const script = put(dir, "cache.cjs", CACHE_SCRIPT);
  const r = await twice([process.execPath, script, join(dir, "store")]);
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.match(r.lines.join("\n"), /OK\s+demo cache\s+run 2: hits=3 misses=0 stored=0/);
});

test("--twice: a cache that never stores fails (CLI exit code 1)", () => {
  const dir = tmp();
  const script = put(dir, "cache.cjs", CACHE_SCRIPT);
  const r = cli(["cache-doctor", "--twice", "--", process.execPath, script, join(dir, "store")], { env: { BROKEN: "1" } });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /NOT OK\s+demo cache\s+run 2: hits=0 misses=3 stored=0/);
  assert.match(r.stdout, /run 1: .* run 2: /);
});

test("--twice: an unstable key fails", () => {
  const dir = tmp();
  const script = put(dir, "cache.cjs", CACHE_SCRIPT);
  const r = cli(["cache-doctor", "--twice", "--", process.execPath, script, join(dir, "store")], { env: { UNSTABLE: "1" } });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /no hits/);
});

test("--twice: no statistics is exit 2, a failing command is exit 3", () => {
  const silent = cli(["cache-doctor", "--twice", "--", process.execPath, "-e", "console.log('done')"]);
  assert.equal(silent.code, 2);
  assert.match(silent.stdout, /no cache statistics recognised/);
  const failing = cli(["cache-doctor", "--twice", "--", process.execPath, "-e", "process.exit(4)"]);
  assert.equal(failing.code, 3);
});

test("CLI: a directory of logs, one run per file; stdin; --json", () => {
  const dir = tmp();
  put(dir, "logs/run-1.log", "squeeze cache hits=0 misses=2450 stored=0\nroutes cache hits=0 misses=185 stored=185\n");
  put(dir, "logs/run-2.log", "squeeze cache hits=0 misses=2450 stored=0\nroutes cache hits=185 misses=0 stored=0\n");
  put(dir, "logs/notes.md", "ignored cache hits=0 misses=9 stored=0\n");
  const r = cli(["cache-doctor", join(dir, "logs")]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /NEVER STORES\s+squeeze cache\s+hits=0 misses=4900 stored=0/);
  assert.match(r.stdout, /OK\s+routes cache/);
  assert.doesNotMatch(r.stdout, /ignored/);

  const json = JSON.parse(cli(["cache-doctor", "--json", join(dir, "logs")]).stdout) as { caches: { cache: string; verdict: string }[] };
  assert.equal(json.caches[0]!.verdict, "NEVER STORES");

  const piped = cli(["cache-doctor", "-"], { input: "x cache hits=5 misses=1 stored=1\n" });
  assert.equal(piped.code, 0);
  const none = cli(["cache-doctor", "-"], { input: "nothing here\n" });
  assert.equal(none.code, 2);
});
