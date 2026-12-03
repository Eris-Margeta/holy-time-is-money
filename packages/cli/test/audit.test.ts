import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { audit, formatReport, ledgerFindings, oneLine, rank, type Finding } from "../src/audit.js";
import { parseLedger, type Run } from "../src/ledger.js";
import { fixedTimeoutSeconds, scanLines, scanWorkflow, sleepSeconds } from "../src/rules.js";
import { cli, put, tmp } from "./helpers.js";

const rules = (hits: { rule: string }[]): string[] => hits.map((h) => h.rule).sort();

test("fixed timeout: literal durations around a command", () => {
  assert.equal(fixedTimeoutSeconds("timeout 1500 ./deep-check"), 1500);
  assert.equal(fixedTimeoutSeconds("  if ! timeout 25m make test; then"), 1500);
  assert.equal(fixedTimeoutSeconds("timeout -k 10 900 npm test"), 900);
  assert.equal(fixedTimeoutSeconds("timeout --signal=KILL 2h ./soak.sh"), 7200);
  assert.equal(fixedTimeoutSeconds("out=$(gtimeout 600 xcodebuild test)"), 600);
  // Not a wrapped command:
  assert.equal(fixedTimeoutSeconds("timeout: 30"), null);
  assert.equal(fixedTimeoutSeconds("timeout-minutes: 20"), null);
  assert.equal(fixedTimeoutSeconds('curl --connect-timeout 5 "$url"'), null);
  assert.equal(fixedTimeoutSeconds('timeout "$LIMIT" make'), null, "a variable is not judged");
  assert.equal(fixedTimeoutSeconds("timeout 30"), null, "no command follows");
});

test("sleep: literal durations", () => {
  assert.equal(sleepSeconds("sleep 120"), 120);
  assert.equal(sleepSeconds("do_thing; sleep 2m; other"), 120);
  assert.equal(sleepSeconds("sleep 0.5"), 0.5);
  assert.equal(sleepSeconds('sleep "$n"'), 0);
  assert.equal(sleepSeconds("nosleep 100"), 0);
});

test("line rules: thresholds, loops, comments, clean builds, retries", () => {
  const script = [
    "#!/usr/bin/env bash",
    "# timeout 1500 ./old-check   (a comment, ignored)",
    "timeout 1500 ./deep-check",
    "timeout 5 curl -fsS http://localhost:8080/health",
    "sleep 45",
    "while ! test -f state/done; do",
    "  sleep 120",
    "done",
    "sleep 2",
    "cargo clean && cargo build --release",
    "rm -rf node_modules && npm ci",
    "rm -rf dist",
    "pytest --reruns 3 tests/",
  ].join("\n");
  const hits = scanLines("ci/gate.sh", script);
  assert.deepEqual(rules(hits), ["blanket-retry", "clean-build", "clean-build", "fixed-timeout", "long-sleep", "sleep-in-loop"]);
  assert.equal(hits.find((h) => h.rule === "fixed-timeout")!.line, 3);
  assert.equal(hits.find((h) => h.rule === "sleep-in-loop")!.line, 7);
  assert.equal(hits.find((h) => h.rule === "long-sleep")!.line, 5);
});

test("a container health check with --retries is not a blanket retry", () => {
  assert.deepEqual(scanLines("Dockerfile", "HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1/"), []);
});

const WASTEFUL_WORKFLOW = `name: ci
on:
  push:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci
      - run: timeout 1200 npm test -- --shard=\${{ matrix.shard }}/4
  rust:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cargo test --workspace
`;

const CAREFUL_WORKFLOW = `name: ci
on:
  push:
    paths:
      - "src/**"
      - "package-lock.json"
  pull_request:
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - run: npm ci
      - run: npm test
`;

test("workflow rules: a wasteful workflow is flagged, a careful one is clean", () => {
  const bad = scanWorkflow(".github/workflows/ci.yml", WASTEFUL_WORKFLOW);
  assert.deepEqual(rules(bad), [
    "gha-fail-fast-off",
    "gha-no-concurrency",
    "gha-no-dependency-cache",
    "gha-no-path-filter",
    "gha-no-timeout",
    "gha-rust-no-cache",
  ]);
  assert.equal(bad.find((h) => h.rule === "gha-no-dependency-cache")!.line, 14);
  assert.deepEqual(scanWorkflow(".github/workflows/ci.yml", CAREFUL_WORKFLOW), []);
});

test("workflow rules: release workflows are not told to cancel in progress; scheduled ones have no push trigger", () => {
  const release = "on:\n  push:\n    tags: ['v*']\njobs:\n  publish:\n    timeout-minutes: 10\n    steps:\n      - run: npm publish\n";
  assert.ok(!rules(scanWorkflow(".github/workflows/release.yml", release)).includes("gha-no-concurrency"));
  const nightly = "on:\n  schedule:\n    - cron: '0 3 * * *'\njobs:\n  soak:\n    timeout-minutes: 90\n    steps:\n      - run: ./soak.sh\n";
  assert.deepEqual(scanWorkflow(".github/workflows/nightly.yml", nightly), []);
});

const HOUR = 3600 * 1000;
const run = (hoursIn: number, label: string, key: string, seconds: number, rc: number): Run => ({
  at: Date.parse("2026-12-01T00:00:00Z") + hoursIn * HOUR,
  label,
  key,
  seconds,
  rc,
});

test("ledger: repeats after a green on identical input are measured", () => {
  const runs = [
    run(0, "ci-full", "tree:aaa", 1200, 0),
    run(1, "ci-full", "tree:aaa", 1180, 0), // repeat
    run(2, "ci-full", "tree:aaa", 1210, 0), // repeat
    run(3, "ci-full", "tree:bbb", 1190, 0), // new input: not a repeat
    run(4, "ci-full", "dirty", 1000, 0), // never comparable
    run(5, "ci-full", "dirty", 1000, 0),
    run(6, "lint", "tree:aaa", 30, 0), // other label: not a repeat
  ];
  const f = ledgerFindings(runs).find((x) => x.rule === "repeat-on-identical-input");
  assert.ok(f);
  assert.equal(f.count, 2);
  assert.equal(f.seconds, 2390);
  assert.equal(f.measured, true);
  assert.match(f.locations[0]!, /ci-full: 2 repeats/);
});

test("ledger: a rerun after red on the same input is not a repeat, it is flaky evidence when it passes", () => {
  const runs = [run(0, "e2e", "tree:ccc", 600, 1), run(1, "e2e", "tree:ccc", 620, 0)];
  const found = ledgerFindings(runs);
  assert.equal(found.find((x) => x.rule === "repeat-on-identical-input"), undefined);
  const flaky = found.find((x) => x.rule === "flaky-evidence");
  assert.ok(flaky);
  assert.match(flaky.locations[0]!, /e2e: 1 pass, 1 fail on identical input/);
  const red = found.find((x) => x.rule === "red-run-time");
  assert.equal(red!.seconds, 600);
});

test("ledger: kills by a time limit are counted with the work they threw away", () => {
  const runs = [run(0, "ios-build", "tree:ddd", 1500, 124), run(2, "ios-build", "tree:ddd", 1500, 124), run(4, "ios-build", "tree:ddd", 1620, 0)];
  const kill = ledgerFindings(runs).find((x) => x.rule === "timeout-kill");
  assert.equal(kill!.count, 2);
  assert.equal(kill!.seconds, 3000);
  // A killed run is neither a red test result nor flaky evidence.
  assert.equal(ledgerFindings(runs).find((x) => x.rule === "flaky-evidence"), undefined);
});

test("ledger parsing skips comments and broken lines", () => {
  const text = "# time\tlabel\tinput-key\tseconds\texit-code\n2026-12-01T10:00:00.000Z\tunit\ttree:abc\t41.5\t0\nnot a line\n2026-12-01T09:00:00.000Z\tunit\ttree:abc\t40.0\t1\n";
  const runs = parseLedger(text);
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.rc, 1, "sorted by time");
});

test("ranking: measured before unmeasured, by seconds, then by severity", () => {
  const f = (rule: string, measured: boolean, seconds: number | null, severity: Finding["severity"]): Finding => ({
    rule, title: rule, severity, measured, seconds, count: 1, detail: "", locations: [], why: "", fix: "", doc: "",
  });
  const order = rank([f("static-high", false, null, "high"), f("small", true, 10, "low"), f("big", true, 9000, "medium"), f("static-low", false, null, "low"), f("counted", true, null, "high")]).map((x) => x.rule);
  assert.deepEqual(order, ["big", "small", "counted", "static-high", "static-low"]);
});

function wastefulRepo(): string {
  const dir = tmp();
  put(dir, ".github/workflows/ci.yml", WASTEFUL_WORKFLOW);
  put(dir, "scripts/gate.sh", "#!/usr/bin/env bash\ntimeout 1500 ./deep-check\nwhile true; do\n  sleep 120\ndone\n");
  put(dir, "package.json", JSON.stringify({ scripts: { "test:ci": "timeout 600 jest", build: "tsc" } }));
  put(dir, "node_modules/dep/run.sh", "timeout 9999 ./never-scanned\n");
  put(dir, "ci-logs/run-1.log", "overflow cache hits=0 misses=728 stored=0\nstep deep-check rc=124\n");
  put(dir, "ci-logs/run-2.log", "overflow cache hits=0 misses=728 stored=0\n");
  const day = (d: number, h: number): string => new Date(Date.parse("2026-12-01T00:00:00Z") + d * 24 * HOUR + h * HOUR).toISOString();
  put(
    dir,
    ".htim/ledger.tsv",
    [
      "# time\tlabel\tinput-key\tseconds\texit-code",
      `${day(0, 1)}\tci-full\ttree:aaa\t1200.0\t0`,
      `${day(0, 2)}\tci-full\ttree:aaa\t1200.0\t0`,
      `${day(1, 1)}\tci-full\ttree:bbb\t1200.0\t1`,
      `${day(2, 1)}\tdeep-check\ttree:bbb\t1500.0\t124`,
      `${day(3, 12)}\tci-full\ttree:ccc\t1200.0\t0`,
    ].join("\n") + "\n",
  );
  return dir;
}

test("audit: a whole repository, ranked, measured first", () => {
  const dir = wastefulRepo();
  const report = audit(dir, { logs: [join(dir, "ci-logs")] });
  assert.equal(report.scanned.logs, 2);
  assert.equal(report.scanned.ledgerRuns, 5);
  const ids = report.findings.map((f) => f.rule);
  // Measured, by seconds: the kill (1500 s), then the repeat and the red run (1200 s each), then the counted ones.
  assert.equal(ids[0], "timeout-kill");
  const firstStatic = report.findings.findIndex((f) => !f.measured);
  assert.ok(report.findings.slice(0, firstStatic).every((f) => f.measured));
  assert.ok(report.findings.slice(firstStatic).every((f) => !f.measured));
  for (const id of ["repeat-on-identical-input", "red-run-time", "cache-does-nothing", "timeout-kill-in-logs", "fixed-timeout", "sleep-in-loop", "gha-no-concurrency"]) {
    assert.ok(ids.includes(id), `expected ${id} in ${ids.join(", ")}`);
  }
  const fixed = report.findings.find((f) => f.rule === "fixed-timeout")!;
  assert.equal(fixed.count, 3, "gate.sh, the workflow run line, and the package.json script");
  assert.ok(fixed.locations.some((l) => l.startsWith("package.json (scripts.test:ci)")));
  assert.ok(!JSON.stringify(report).includes("never-scanned"), "node_modules is not scanned");

  const text = formatReport(report);
  assert.match(text, /MEASURED: from your ledger and logs/);
  assert.match(text, /NOT MEASURED: patterns in configuration/);
  assert.match(text, /per week at this rate/);
  assert.match(text, /scripts\/gate\.sh:2 {2}timeout 1500 \.\/deep-check/);
  assert.match(oneLine(report), /^NOT OK audit findings=\d+ measured=5 top=timeout-kill/);
});

test("audit: less than a day of ledger is not extrapolated to a week", () => {
  const dir = tmp();
  put(dir, ".htim/ledger.tsv", "2026-12-01T10:00:00.000Z\tunit\ttree:a\t60.0\t0\n2026-12-01T11:00:00.000Z\tunit\ttree:a\t60.0\t0\n");
  const text = formatReport(audit(dir));
  assert.match(text, /repeat-on-identical-input/);
  assert.doesNotMatch(text, /per week/);
});

test("audit: a clean repository says so without claiming there is no waste", () => {
  const dir = tmp();
  put(dir, ".github/workflows/ci.yml", CAREFUL_WORKFLOW);
  put(dir, "build.sh", "#!/bin/sh\nsleep 1\nnpm run build\n");
  const report = audit(dir);
  assert.deepEqual(report.findings, []);
  assert.match(formatReport(report), /not proof there is none/);
  assert.equal(oneLine(report), "OK audit findings=0");
});

test("CLI: audit output modes and --fail-on", () => {
  const dir = wastefulRepo();
  const plain = cli(["audit", dir, "--logs", join(dir, "ci-logs")]);
  assert.equal(plain.code, 0, "a report is not a failure unless asked");
  assert.match(plain.stdout, /holy-time-is-money audit: /);
  const json = JSON.parse(cli(["audit", dir, "--json"]).stdout) as { findings: Finding[] };
  assert.ok(json.findings.length >= 5);
  const line = cli(["audit", dir, "--one-line"]);
  assert.equal(line.stdout.trim().split("\n").length, 1);
  assert.equal(cli(["audit", dir, "--fail-on", "measured"]).code, 1);
  assert.equal(cli(["audit", dir, "--fail-on", "high"]).code, 1);
  const clean = tmp();
  assert.equal(cli(["audit", clean, "--fail-on", "any"]).code, 0);
  assert.equal(cli(["audit", join(dir, "missing")]).code, 125);
  assert.equal(cli(["audit", dir, "--fail-on", "sometimes"]).code, 125);
});
