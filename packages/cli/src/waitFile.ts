// wait-file: return the moment a state file changes, instead of sleeping.
import { statSync } from "node:fs";
import { fmtDur, one, parseArgs, parseDuration, UsageError } from "./util.js";

function signature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}:${st.ino}`;
  } catch {
    return "absent";
  }
}

export interface WaitFileResult {
  changed: string | null;
  elapsed: number;
}

/**
 * Resolve as soon as one of `paths` differs from how it looked at the start
 * (created, removed, grown, rewritten), or after `timeout` seconds.
 * With `exists`, a path that is already there counts immediately.
 */
export function waitFile(paths: string[], timeout: number, poll: number, exists = false): Promise<WaitFileResult> {
  const t0 = Date.now();
  const before = paths.map(signature);
  return new Promise((resolve) => {
    const check = (): boolean => {
      for (let i = 0; i < paths.length; i++) {
        const now = signature(paths[i]!);
        if (exists ? now !== "absent" : now !== before[i]) {
          resolve({ changed: paths[i]!, elapsed: (Date.now() - t0) / 1000 });
          return true;
        }
      }
      if ((Date.now() - t0) / 1000 >= timeout) {
        resolve({ changed: null, elapsed: (Date.now() - t0) / 1000 });
        return true;
      }
      return false;
    };
    if (check()) return;
    const timer = setInterval(() => {
      if (check()) clearInterval(timer);
    }, poll * 1000);
  });
}

export const WAIT_FILE_HELP = `Usage: holy-time-is-money wait-file <path>... [--timeout <dur>] [--poll <dur>] [--exists]

Block until one of the files changes (created, removed, grown, rewritten),
then print one line and exit 0. Use it where a script would \`sleep 120\` and
look again: the old sleep becomes the timeout, the wait ends when the state
actually changes.

Options:
  --timeout <dur>  give up after this long (default 2m); exit code 124
  --poll <dur>     how often to stat the files (default 1s)
  --exists         return as soon as a path exists, even if it already does`;

export async function waitFileCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--exists"], values: ["--timeout", "--poll"] });
  if (p.positionals.length === 0) throw new UsageError("give at least one path to watch");
  const timeout = parseDuration(one(p, "--timeout") ?? "2m");
  const poll = parseDuration(one(p, "--poll") ?? "1s");
  if (poll <= 0) throw new UsageError("--poll must be greater than 0");
  const r = await waitFile(p.positionals, timeout, poll, p.flags.has("--exists"));
  if (r.changed === null) {
    process.stdout.write(`timeout after ${fmtDur(r.elapsed)}: no change\n`);
    return 124;
  }
  process.stdout.write(`changed ${r.changed} after ${fmtDur(r.elapsed)}\n`);
  return 0;
}
