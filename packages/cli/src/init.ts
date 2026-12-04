// init: put the agent skill and the AGENTS.md section into a repository.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installHooks } from "./hooks.js";
import { one, parseArgs, UsageError } from "./util.js";

const START = "<!-- holy-time-is-money:start -->";
const END = "<!-- holy-time-is-money:end -->";

function template(name: string): string {
  const dir = fileURLToPath(new URL("../../templates/", import.meta.url));
  return readFileSync(join(dir, name), "utf8");
}

/** Insert or replace the marked section. Running it twice changes nothing. */
export function upsertSection(existing: string, section: string): string {
  const block = `${START}\n${section.trim()}\n${END}`;
  const a = existing.indexOf(START);
  const b = existing.indexOf(END);
  if (a >= 0 && b > a) return existing.slice(0, a) + block + existing.slice(b + END.length);
  const sep = existing.length === 0 ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return existing + sep + block + "\n";
}

function ensureIgnored(dir: string): boolean {
  const path = join(dir, ".gitignore");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (/^\.htim\/?$/m.test(text)) return false;
  writeFileSync(path, text + (text.length === 0 || text.endsWith("\n") ? "" : "\n") + ".htim/\n");
  return true;
}

export interface InitResult {
  written: string[];
  unchanged: string[];
}

export function init(dir: string, opts: { agentsFile?: string; skillDir?: string; noAgents?: boolean; noHooks?: boolean } = {}): InitResult {
  const written: string[] = [];
  const unchanged: string[] = [];
  const put = (path: string, content: string): void => {
    if (existsSync(path) && readFileSync(path, "utf8") === content) {
      unchanged.push(path);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    written.push(path);
  };
  const skillDir = opts.skillDir ?? join(".claude", "skills", "holy-time-is-money");
  put(join(dir, skillDir, "SKILL.md"), template("SKILL.md"));
  if (!opts.noAgents) {
    const agents = join(dir, opts.agentsFile ?? "AGENTS.md");
    const before = existsSync(agents) ? readFileSync(agents, "utf8") : "";
    put(agents, upsertSection(before, template("AGENTS-section.md")));
  }
  if (!opts.noHooks) {
    const h = installHooks(dir, "claude", "project");
    written.push(...h.written);
    unchanged.push(...h.unchanged);
  }
  if (ensureIgnored(dir)) written.push(join(dir, ".gitignore"));
  else unchanged.push(join(dir, ".gitignore"));
  return { written, unchanged };
}

export const INIT_HELP = `Usage: holy-time-is-money init [path] [options]

Set a repository up for the method:
  - writes the agent skill to .claude/skills/holy-time-is-money/SKILL.md
  - adds a short, marked section to AGENTS.md (created if missing)
  - installs the enforcement hooks: .claude/hooks/holy-time-is-money.mjs and
    our entries merged into .claude/settings.json (existing hooks are kept);
    see \`holy-time-is-money hooks --help\`
  - adds .htim/ (ledger, steps and logs) to .gitignore

Commit .claude/settings.json and .claude/hooks/: then every session in every
clone, and every handover successor, starts with the hooks on.

Running it again updates the files in place and changes nothing else.

Options:
  --skill-dir <dir>     where SKILL.md goes (default .claude/skills/holy-time-is-money)
  --agents-file <file>  default AGENTS.md
  --no-agents           do not touch AGENTS.md
  --no-hooks            do not install the hooks (advice only: not recommended)
  --print-prompt        print a prompt you can paste into any coding agent, and exit`;

export function initCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--no-agents", "--no-hooks", "--print-prompt"], values: ["--skill-dir", "--agents-file"] });
  if (p.flags.has("--print-prompt")) {
    process.stdout.write(template("PROMPT.md"));
    return 0;
  }
  if (p.positionals.length > 1) throw new UsageError("give at most one path");
  const dir = resolve(p.positionals[0] ?? ".");
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  const r = init(dir, { agentsFile: one(p, "--agents-file"), skillDir: one(p, "--skill-dir"), noAgents: p.flags.has("--no-agents"), noHooks: p.flags.has("--no-hooks") });
  for (const f of r.written) process.stdout.write(`wrote      ${f}\n`);
  for (const f of r.unchanged) process.stdout.write(`unchanged  ${f}\n`);
  process.stdout.write("\nCheck that enforcement is on: npx holy-time-is-money doctor --no-activity\n");
  process.stdout.write("\nNext: measure before you change anything.\n  npx holy-time-is-money audit\n  npx holy-time-is-money time --label <name> -- <your slow command>\n");
  return 0;
}
