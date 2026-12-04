#!/usr/bin/env node
// Tarball smoke: the package as users get it, under npm (npx) and under bun (bunx).
// 1. `npm pack` and `bun pm pack` must ship the same files.
// 2. Install the npm tarball with npm, run it with npx.
// 3. Install the same tarball with bun, run it with `bunx --bun` (really on the bun runtime)
//    and with plain `bunx`.
// 4. A bad subcommand must exit non-zero under both.
// Needs: npm, bun on PATH; run `npm run build` first. Usage: node scripts/smoke-pack.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const smoke = pkg.smoke ?? {};
const bin = pkg.name in pkg.bin ? pkg.name : Object.keys(pkg.bin)[0];
const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "smoke-pack-"));
let failed = 0;

function run(cmd, args, cwd, { expectFail = false, quiet = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", shell: false, env: { ...process.env, npm_config_update_notifier: "false" } });
  const ok = expectFail ? r.status !== 0 && r.status !== null : r.status === 0;
  const line = `${ok ? "ok  " : "FAIL"} ${cmd} ${args.join(" ")} (exit ${r.status})`;
  console.log(line);
  if (!ok) {
    failed++;
    process.stdout.write((r.stdout || "").split("\n").slice(-15).join("\n") + "\n" + (r.stderr || "").split("\n").slice(-15).join("\n") + "\n");
  } else if (!quiet && r.stdout) {
    console.log("     " + r.stdout.trim().split("\n")[0]);
  }
  return r;
}

function files(tgz) {
  const r = spawnSync("tar", ["tzf", tgz], { encoding: "utf8" });
  return r.stdout.split("\n").filter((f) => f && !f.endsWith("/")).sort();
}

try {
  const bunOut = join(work, "bun");
  run("npm", ["pack", "--silent", "--pack-destination", work], pkgDir, { quiet: true });
  const npmTgz = join(work, readdirSync(work).find((f) => f.endsWith(".tgz")));
  run("bun", ["pm", "pack", "--quiet", "--destination", bunOut], pkgDir, { quiet: true });
  const bunTgz = join(bunOut, readdirSync(bunOut).find((f) => f.endsWith(".tgz")));
  const a = files(npmTgz), b = files(bunTgz);
  const only = (x, y) => x.filter((f) => !y.includes(f));
  if (a.length && JSON.stringify(a) === JSON.stringify(b)) {
    console.log(`ok   npm pack == bun pm pack (${a.length} files)`);
  } else {
    failed++;
    console.log(`FAIL npm pack != bun pm pack; only npm: ${only(a, b).join(" ") || "-"}; only bun: ${only(b, a).join(" ") || "-"}`);
  }

  const cases = [
    { name: "npm", install: ["npm", ["install", "--no-audit", "--no-fund", "--silent", npmTgz]], exec: ["npx", ["--no", "--"]] },
    { name: "bun", install: ["bun", ["add", "--silent", npmTgz]], exec: ["bunx", ["--bun"]] },
    // Plain bunx honours the `#!/usr/bin/env node` shebang (node when installed, else bun's node shim).
    { name: "bunx", install: ["bun", ["add", "--silent", npmTgz]], exec: ["bunx", []] },
  ];
  for (const c of cases) {
    const dir = join(work, `clean-${c.name}`);
    spawnSync("mkdir", ["-p", dir]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `smoke-${c.name}`, private: true }));
    spawnSync("git", ["init", "-q", "."], { cwd: dir });
    run(c.install[0], c.install[1], dir, { quiet: true });
    const x = (args, opts) => run(c.exec[0], [...c.exec[1], bin, ...args], dir, opts);
    const v = x(["--version"]);
    if (v.status === 0 && !v.stdout.includes(pkg.version)) {
      failed++;
      console.log(`FAIL ${c.name}: --version printed ${v.stdout.trim()}, want ${pkg.version}`);
    }
    x(["--help"], { quiet: true });
    for (const args of smoke.run ?? []) x(args.map((s) => s.replace("{dir}", dir)));
    x(["no-such-subcommand-xyz"], { expectFail: true });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `smoke-pack: ${failed} FAILED` : "smoke-pack: OK (npx + bunx)");
process.exit(failed ? 1 : 0);
