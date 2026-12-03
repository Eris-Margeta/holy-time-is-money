// A per-item test cache keyed by CONTENT. A hit is safe only if the key
// covers everything that can change the verdict: the item's bytes, the code
// of the check, and the versions of the tools the check uses.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex").slice(0, 32);
};

export function makeCache(dir, { checkCode, toolVersions }) {
  mkdirSync(dir, { recursive: true });
  // Changes when the check itself changes: a new rule invalidates every entry.
  const salt = sha(checkCode, JSON.stringify(toolVersions));
  const stats = { hits: 0, misses: 0, stored: 0 };
  const file = (itemPath) => join(dir, sha(salt, readFileSync(itemPath)) + ".json");
  return {
    stats,
    get(itemPath) {
      const f = file(itemPath);
      if (existsSync(f)) {
        stats.hits++;
        return JSON.parse(readFileSync(f, "utf8"));
      }
      stats.misses++;
      return null;
    },
    put(itemPath, verdict) {
      if (!verdict.ok) return; // red is never cached: a failure must be seen again
      if (process.env.BROKEN_WRITE) return; // the bug this example is about (see check.sh)
      const f = file(itemPath);
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(verdict));
      renameSync(tmp, f); // atomic: parallel shards never read a half-written entry
      stats.stored++;
    },
    // Print this on EVERY run. It is the only place a dead cache shows.
    report: (name) => `${name} hits=${stats.hits} misses=${stats.misses} stored=${stats.stored}`,
  };
}
