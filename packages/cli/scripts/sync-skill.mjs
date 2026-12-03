// Copies the skill files from the repository root into templates/ so the
// published package carries them. The root skill/ directory is the source of truth.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "..", "..", "skill");
const dst = join(here, "..", "templates");
if (existsSync(src)) {
  mkdirSync(dst, { recursive: true });
  for (const f of ["SKILL.md", "AGENTS-section.md", "PROMPT.md"]) copyFileSync(join(src, f), join(dst, f));
}
