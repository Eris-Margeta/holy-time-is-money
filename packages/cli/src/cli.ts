#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { AUDIT_HELP, auditCommand } from "./audit.js";
import { CACHE_HELP, cacheDoctorCommand } from "./cacheDoctor.js";
import { INIT_HELP, initCommand } from "./init.js";
import { TIME_HELP, timeCommand } from "./ledger.js";
import { UsageError } from "./util.js";
import { WAIT_HELP, waitActiveCommand } from "./waitActive.js";
import { WAIT_FILE_HELP, waitFileCommand } from "./waitFile.js";

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

const HELP = `holy-time-is-money: stop paying wall time for waiting and redoing

Usage: holy-time-is-money <command> [options]      (short name: htim)

Measure
  audit [path]              scan CI configs, scripts, logs and the ledger for
                            waste; ranked report
  time --label L -- <cmd>   run a command and record its wall time in the ledger
  cache-doctor <logs>       find caches with 0 hits or 0 stores
  cache-doctor --twice -- <cmd>
                            run twice, check that the second run hits

Fix
  wait-active --limit D -- <cmd>
                            a time limit that extends while the command is
                            working and stops it when idle or at a hard cap
  wait-file <path>...       return when a state file changes, instead of sleeping

Set up
  init [path]               install the agent skill and the AGENTS.md section

Options
  -h, --help                help (also: <command> --help)
  -v, --version             version

Docs: https://github.com/Eris-Margeta/holy-time-is-money`;

const COMMANDS: Record<string, { help: string; run: (argv: string[]) => number | Promise<number> }> = {
  audit: { help: AUDIT_HELP, run: auditCommand },
  time: { help: TIME_HELP, run: timeCommand },
  "cache-doctor": { help: CACHE_HELP, run: cacheDoctorCommand },
  "wait-active": { help: WAIT_HELP, run: waitActiveCommand },
  "wait-file": { help: WAIT_FILE_HELP, run: waitFileCommand },
  init: { help: INIT_HELP, run: initCommand },
};

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help" || name === "help") {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  if (name === "-v" || name === "--version") {
    process.stdout.write(version() + "\n");
    return 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    process.stderr.write(`holy-time-is-money: unknown command "${name}"\n\n${HELP}\n`);
    return 125;
  }
  // Only look for --help before "--": after it the arguments belong to the wrapped command.
  const cut = rest.indexOf("--");
  const own = cut < 0 ? rest : rest.slice(0, cut);
  if (own.includes("--help") || own.includes("-h")) {
    process.stdout.write(command.help + "\n");
    return 0;
  }
  try {
    return await command.run(rest);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`holy-time-is-money ${name}: ${e.message}\nTry: holy-time-is-money ${name} --help\n`);
      return 125;
    }
    throw e;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`holy-time-is-money: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
