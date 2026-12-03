import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** A mistake in how the command was called. Exit code 125, like timeout(1). */
export class UsageError extends Error {}

/** "90", "90s", "15m", "1.5h", "2d", "500ms" -> seconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(text.trim());
  if (!m) throw new UsageError(`not a duration: "${text}" (use 90, 90s, 15m, 1.5h)`);
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  const mult = unit === "ms" ? 0.001 : unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  return n * mult;
}

/** Seconds -> a short human string: 0.4s, 12.3s, 4m 05s, 2.3 h. */
export function fmtDur(sec: number): string {
  if (!Number.isFinite(sec)) return "?";
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec - m * 60);
    return s === 60 ? `${m + 1}m 00s` : `${m}m ${String(s).padStart(2, "0")}s`;
  }
  return `${(sec / 3600).toFixed(1)} h`;
}

export interface Parsed {
  flags: Set<string>;
  values: Map<string, string[]>;
  positionals: string[];
  /** Everything after a literal "--": the command to run. */
  command: string[];
}

/**
 * A small argument parser. `flags` take no value, `values` take one
 * (repeatable; `--name value` or `--name=value`). Parsing stops at "--".
 */
export function parseArgs(argv: string[], spec: { flags?: string[]; values?: string[] }): Parsed {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  let command: string[] = [];
  const isFlag = new Set(spec.flags ?? []);
  const isValue = new Set(spec.values ?? []);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      command = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (isFlag.has(name) && eq < 0) {
        flags.add(name);
      } else if (isValue.has(name)) {
        const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
        if (v === undefined) throw new UsageError(`${name} needs a value`);
        values.set(name, [...(values.get(name) ?? []), v]);
      } else {
        throw new UsageError(`unknown option ${name}`);
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, values, positionals, command };
}

export function one(p: Parsed, name: string): string | undefined {
  const v = p.values.get(name);
  return v ? v[v.length - 1] : undefined;
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "target", "vendor", ".venv", "venv", "__pycache__",
  ".next", ".cache", "out", "coverage", "Pods", "DerivedData", ".gradle", ".terraform", ".tox",
]);

/** Recursive file listing that stays out of dependency and build directories. */
export function walk(root: string, opts: { maxDepth?: number; maxFiles?: number; skipDirs?: boolean } = {}): string[] {
  const maxDepth = opts.maxDepth ?? 8;
  const maxFiles = opts.maxFiles ?? 20000;
  const skip = opts.skipDirs ?? true;
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (found.length >= maxFiles) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (skip && SKIP_DIRS.has(name)) continue;
        if (depth < maxDepth) visit(full, depth + 1);
      } else if (st.isFile()) {
        found.push(full);
        if (found.length >= maxFiles) return;
      }
    }
  };
  visit(root, 0);
  return found;
}

export const DOCS = "https://github.com/Eris-Margeta/holy-time-is-money/blob/main/docs";
