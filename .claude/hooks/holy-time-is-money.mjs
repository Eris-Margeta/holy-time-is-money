// holy-time-is-money 0.2.2 hook runtime. Generated: do not edit.
// Update with: npx holy-time-is-money hooks install    Check with: npx holy-time-is-money doctor
// The hook runtime: the code an agent's hooks run on every tool call, every
// session start and every prompt. It is copied verbatim into a project
// (.claude/hooks/holy-time-is-money.mjs) by `holy-time-is-money hooks install`,
// so it imports node built-ins only. The CLI imports it for the same logic.
//
//   PreToolUse   time every tool call; block a slow foreground shell step and
//                an agent launch whose prompt lacks the handover block
//   PostToolUse  record the step in .htim/steps.tsv; feedback when a step is
//                slow for its own history or held the session too long
//   SessionStart rules + measured top wastes + open speedups, on startup,
//                resume, clear and compact (every new session and successor)
//   UserPromptSubmit  one short line
//
// A hook must never break the agent: any internal error exits 0 and is
// written to .htim/hook-errors.log, which `doctor` reports.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
export const HOOK_VERSION = "0.2.2";
export const HANDOVER_START = "<!-- htim:handover:start -->";
export const HANDOVER_END = "<!-- htim:handover:end -->";
export const HANDOVER_HEADINGS = ["### Rules", "### Measured top wastes", "### Open speedups"];
export const DEFAULT_CONFIG = {
    slowSeconds: 60,
    factor: 3,
    minFeedbackSeconds: 10,
    foregroundSeconds: 120,
    slow: [],
    allow: [],
    backgroundWrappers: [],
    handoverGate: true,
    handoverAgentTool: false,
    block: true,
};
export function loadConfig(projectDir) {
    const path = join(projectDir, ".htim.json");
    if (!existsSync(path))
        return { ...DEFAULT_CONFIG };
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return { ...DEFAULT_CONFIG, ...raw };
}
export const STEPS_HEADER = "# time\tsession\ttool\tlabel\tseconds\tmode\tstatus\n";
export function parseSteps(text) {
    const out = [];
    for (const line of text.split("\n")) {
        if (line.length === 0 || line.startsWith("#"))
            continue;
        const f = line.split("\t");
        if (f.length < 7)
            continue;
        const at = Date.parse(f[0]);
        const seconds = Number(f[4]);
        if (!Number.isFinite(at) || !Number.isFinite(seconds))
            continue;
        out.push({ at, session: f[1], tool: f[2], label: f[3], seconds, mode: f[5], status: f[6] });
    }
    return out;
}
export function readSteps(path) {
    try {
        return parseSteps(readFileSync(path, "utf8"));
    }
    catch {
        return [];
    }
}
export function appendStep(path, s) {
    mkdirSync(dirname(path), { recursive: true });
    const c = (x) => x.replace(/[\t\n\r]/g, " ");
    const line = `${new Date(s.at).toISOString()}\t${c(s.session)}\t${c(s.tool)}\t${c(s.label)}\t${s.seconds.toFixed(2)}\t${s.mode}\t${c(s.status)}\n`;
    appendFileSync(path, existsSync(path) ? line : STEPS_HEADER + line);
}
export function median(xs) {
    if (xs.length === 0)
        return NaN;
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** Runs that measure how long a label takes: real executions, not background launches or blocks. */
const isMeasured = (s) => (s.mode === "fg" || s.mode === "wrapped" || s.mode === "tool") && (s.status === "ok" || s.status === "fail");
export function history(steps, label, last = 20) {
    return steps.filter((s) => s.label === label && isMeasured(s)).slice(-last).map((s) => s.seconds);
}
export function fmt(sec) {
    if (!Number.isFinite(sec))
        return "?";
    if (sec < 10)
        return `${sec.toFixed(1)}s`;
    if (sec < 60)
        return `${Math.round(sec)}s`;
    if (sec < 3600) {
        const m = Math.floor(sec / 60);
        const s = Math.round(sec - m * 60);
        return s === 60 ? `${m + 1}m 00s` : `${m}m ${String(s).padStart(2, "0")}s`;
    }
    return `${(sec / 3600).toFixed(1)} h`;
}
// ---------------------------------------------------------------- shell commands
function words(segment) {
    const out = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(segment)) !== null)
        out.push(m[1] ?? m[2] ?? m[3]);
    return out;
}
const WRAPPERS = new Set(["sudo", "env", "time", "nice", "ionice", "command", "exec", "npx", "bunx", "pnpx", "stdbuf", "caffeinate", "timeout", "gtimeout"]);
/** Wrapper options that take the next word as their value, and operands before the command (`timeout 600 make`). */
const WRAPPER_ARGS = {
    timeout: { opts: new Set(["-s", "--signal", "-k", "--kill-after"]), operands: 1 },
    gtimeout: { opts: new Set(["-s", "--signal", "-k", "--kill-after"]), operands: 1 },
    nice: { opts: new Set(["-n", "--adjustment"]), operands: 0 },
    ionice: { opts: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]), operands: 0 },
    sudo: { opts: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-D", "--chdir"]), operands: 0 },
    env: { opts: new Set(["-u", "--unset", "-C", "--chdir"]), operands: 0 },
    stdbuf: { opts: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]), operands: 0 },
};
const SETUP = new Set(["cd", "pushd", "popd", "export", "source", ".", "set", "echo", "printf", "true", "mkdir", "unset", "ulimit", "trap"]);
/** Shell keywords in front of a command (`do make`, `then npm test`). */
const LEAD_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "time"]);
/** Lines of shell structure that are not commands themselves. */
const STRUCTURE = new Set(["for", "select", "case", "done", "fi", "esac", "}", ")", "function"]);
/** Drop env assignments and wrappers: `FOO=1 sudo npx jest -w 2` -> [jest, -w, 2]. */
function core(tokens) {
    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || LEAD_KEYWORDS.has(t))
            i++;
        else if (WRAPPERS.has(t)) {
            const spec = WRAPPER_ARGS[t];
            i++;
            while (i < tokens.length && tokens[i].startsWith("-")) {
                const o = tokens[i];
                i++;
                if (o === "--")
                    break;
                if (spec?.opts.has(o))
                    i++;
            }
            i += Math.min(spec?.operands ?? 0, Math.max(0, tokens.length - i - 1));
        }
        else
            break;
    }
    return tokens.slice(i);
}
/** The command string of `sh|bash|zsh|dash|ksh [-flags] -c '<str>'` (also `-lc`, `-ec`), if `tokens` is one. */
function shellString(tokens) {
    if (tokens.length < 3 || !/^(ba|z|da|k)?sh$/.test(basename(tokens[0])))
        return undefined;
    for (let j = 1; j < tokens.length - 1 && tokens[j].startsWith("-"); j++) {
        if (/^-[a-z]*c[a-z]*$/.test(tokens[j]))
            return tokens[j + 1];
    }
    return undefined;
}
/** Every `sh -c '<str>'` string anywhere in a command line, wrappers and compound lines included. */
function nestedShellStrings(command) {
    const out = [];
    const re = /(?:^|[\s;&|(])(?:\S*\/)?(?:ba|z|da|k)?sh((?:\s+-[A-Za-z]+)*)\s+('([^']*)'|"([^"]*)")/g;
    let m;
    while ((m = re.exec(command)) !== null)
        if (/\s-[a-z]*c[a-z]*\b/.test(m[1]))
            out.push(m[3] ?? m[4]);
    return out;
}
/** A fixed `timeout N` / `gtimeout N` around a command anywhere in the line. */
const FIXED_TIMEOUT = /(^|[\s;&|(])g?timeout((?:\s+-(?:s|k|-signal|-kill-after)(?:=|\s+)\S+|\s+-[-\w]+)*)\s+[0-9.]+[smhd]?\s+/g;
export function hasFixedTimeout(command) {
    return new RegExp(FIXED_TIMEOUT.source).test(stripHeredocs(command));
}
/** The command line without its fixed timeouts: what to put under wait-active instead. */
export function stripFixedTimeout(command) {
    return command.replace(FIXED_TIMEOUT, "$1").trim();
}
/** Drop here-document bodies: their lines are data, not commands. */
export function stripHeredocs(command) {
    return command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n[^]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_m, _q, _tag, rest) => rest);
}
/** Split a command line into simple commands at && || ; | and newlines. */
export function segments(command) {
    return stripHeredocs(command)
        .split(/&&|\|\||[;\n|]/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
}
/** The inner command of `... wait-active [opts] -- <cmd>`, if any. */
export function wrappedInner(command) {
    // `npx holy-time-is-money`, `htim`, or the CLI by path (node_modules/holy-time-is-money/dist/src/cli.js).
    const m = /(?:\b(?:holy-time-is-money|htim)(?:\.m?js)?|holy-time-is-money\/\S*\/cli\.js)\s+wait-active\b[^]*?\s--\s+([^]*)$/.exec(command);
    return m ? m[1].trim() : undefined;
}
/** `tail -f`, `-F`, `--follow[=...]` (also inside a short-flag cluster): it waits, unlike a plain read. */
function isTailFollow(t) {
    if (basename(t[0] ?? "") !== "tail")
        return false;
    for (const w of t.slice(1)) {
        if (w === "--")
            break;
        if (/^--follow(=.*)?$/.test(w))
            return true;
        if (/^-[A-Za-z]*[fF]/.test(w))
            return true;
    }
    return false;
}
function segmentLabel(seg) {
    const t = core(words(seg));
    if (t.length === 0)
        return "";
    if (isTailFollow(t))
        return "tail -f";
    const parts = [basename(t[0]).replace(/^(\.\/)/, "")];
    for (let i = 1; i < t.length && parts.length < 3; i++) {
        const w = t[i];
        if (w === "-m" && t[i + 1]) {
            parts.push(`-m ${t[i + 1]}`);
            break;
        }
        // Subcommands are bare words; a dot or slash means a file or path argument.
        if (!/^[A-Za-z][\w:-]*$/.test(w))
            break;
        parts.push(w);
    }
    return parts.join(" ");
}
/** Programs that only read or print: never the step a compound command is about. */
const CHEAP = new Set(["tail", "head", "grep", "egrep", "fgrep", "rg", "cat", "wc", "sed", "awk", "sort", "uniq", "tee", "less", "ls", "pwd", "which", "date", "jq", "cut", "tr", "basename", "dirname", "readlink", "realpath", "test", "[", "stat", "file", "du", "df", "column"]);
/**
 * A stable label for a shell command: program plus subcommand words of each
 * step that does work. `cd app && npm test 2>&1 | tail -5` is "npm test";
 * `npm ci && npm run build` is "npm ci && npm run build", so the time of a
 * compound line is never charged to one of its parts.
 */
export function labelFor(command) {
    const inner = wrappedInner(command);
    if (inner !== undefined)
        return labelFor(inner);
    const t = core(words(command.trim()));
    const nested = shellString(t);
    if (nested !== undefined)
        return labelFor(nested);
    const labels = [];
    let first = "";
    for (const seq of stripHeredocs(command).split(/&&|\|\||[;\n]/)) {
        const head = seq.split("|")[0].trim();
        const w = core(words(head));
        if (w.length === 0)
            continue;
        const l = segmentLabel(head);
        if (STRUCTURE.has(w[0]))
            continue;
        if (!first)
            first = l;
        if (SETUP.has(w[0]) || (CHEAP.has(basename(w[0])) && l !== "tail -f"))
            continue;
        if (!labels.includes(l))
            labels.push(l);
    }
    const label = labels.length > 0 ? labels.join(" && ") : first;
    return label.length > 0 ? label.slice(0, 120) : "shell";
}
/** Known-slow steps by default. Measured history overrides these in both directions. */
export const DEFAULT_SLOW = [
    { kind: "test suite", re: /^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/ },
    { kind: "test suite", re: /^(pytest|jest|vitest|mocha|rspec|phpunit|tox|nox|ctest|playwright\s+test|cypress\s+run)\b/ },
    { kind: "test suite", re: /^python3?\s+-m\s+(pytest|unittest)\b/ },
    { kind: "test suite", re: /^(cargo|go|swift|dotnet|mix|deno|flutter|dart)\s+test\b/ },
    { kind: "test suite", re: /^xcodebuild\b.*\btest\b/ },
    { kind: "build", re: /^(npm|pnpm|yarn|bun)\s+(run\s+)?build\b/ },
    { kind: "build", re: /^(cargo|go|swift|dotnet)\s+build\b/ },
    { kind: "build", re: /^(\.\/)?(gradlew|gradle|mvn|mvnw)\b/ },
    { kind: "build", re: /^xcodebuild\b/ },
    { kind: "build", re: /^docker\s+(build|buildx\s+build|compose\s+build)\b/ },
    { kind: "build", re: /^(bazel|bazelisk)\s+(build|test)\b/ },
    { kind: "build", re: /^(flutter\s+build|eas\s+build|expo\s+run)\b/ },
    { kind: "build", re: /^make\b/ },
    { kind: "clone", re: /^git\s+clone\b/ },
    { kind: "clone", re: /^gh\s+repo\s+clone\b/ },
    { kind: "worktree", re: /^git\s+worktree\s+add\b/ },
    { kind: "deploy", re: /^(kubectl\s+(apply|rollout)|helm\s+(install|upgrade)|terraform\s+apply|pulumi\s+up|cdk\s+deploy)\b/ },
    { kind: "deploy", re: /^(fly|flyctl|netlify|wrangler|firebase|serverless|sls)\s+deploy\b/ },
    { kind: "deploy", re: /^(vercel|fastlane|ansible-playbook)\b/ },
    { kind: "deploy", re: /^docker\s+push\b/ },
];
/** Which default rule a command hits, checked per simple command. */
export function defaultSlowKind(command, cfg) {
    for (const seg of segments(command)) {
        const norm = core(words(seg)).join(" ").replace(/^\.\//, "");
        for (const r of DEFAULT_SLOW)
            if (r.re.test(norm))
                return r.kind;
    }
    for (const inner of nestedShellStrings(stripHeredocs(command))) {
        const k = defaultSlowKind(inner, { ...cfg, slow: [] });
        if (k !== undefined)
            return k;
    }
    for (const p of cfg.slow)
        if (new RegExp(p).test(command))
            return "configured slow";
    return undefined;
}
/** Started detached from the session: the session does not wait for it. */
function isWrapperSegment(seg, wrappers) {
    const w = core(words(seg))[0];
    if (w === undefined)
        return false;
    const word = w.replace(/^\.\//, "");
    return wrappers.some((e) => {
        const x = e.replace(/^\.\//, "");
        return word === x || word.endsWith("/" + x);
    });
}
export function isBackground(command, input, cfg) {
    if (input["run_in_background"] === true || input["is_background"] === true)
        return true;
    const c = command.trim();
    const wr = cfg?.backgroundWrappers ?? [];
    if (wr.length > 0) {
        const segs = segments(command);
        const wrapped = segs.filter((sg) => isWrapperSegment(sg, wr));
        // A wrapper returns at once; any other slow step chained next to it is still foreground.
        if (wrapped.length > 0 && defaultSlowKind(segs.filter((sg) => !wrapped.includes(sg)).join(" ; "), { ...DEFAULT_CONFIG, slow: [] }) === undefined)
            return true;
    }
    if (/(^|[^&])&\s*(disown\s*)?$/.test(c))
        return true;
    if (/(^|[;&|]\s*)(nohup|setsid|systemd-run|disown)\b/.test(c))
        return true;
    if (/\b(tmux\s+new(-session)?\s+[^;|&]*-d|screen\s+-d?m)/.test(c))
        return true;
    return false;
}
export const isWrapped = (command) => wrappedInner(command) !== undefined;
const AGENT_LAUNCH = /(^|[\s;&|(])(claude\s+[^;&|]*(-p|--print)\b|codex\s+exec\b|gemini\s+[^;&|]*(-p|--prompt)\b)/;
export function isAgentLaunch(command) {
    return AGENT_LAUNCH.test(stripHeredocs(command));
}
function suggestLimit(medianSec) {
    const s = Number.isFinite(medianSec) ? Math.max(600, medianSec * 3) : 1800;
    return `${Math.ceil(s / 60)}m`;
}
function shellQuote(s) {
    return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
/** How to put a command line under wait-active: compound lines go through sh -c. */
export function wrapCommand(command, limit) {
    const c = command.trim();
    const simple = segments(c).length === 1 && !/[<>`$(){}*?~&'"\\]/.test(c) && !/^[A-Za-z_]\w*=/.test(c);
    return `npx holy-time-is-money wait-active --limit ${limit} --summary -- ${simple ? c : `sh -c ${shellQuote(c)}`}`;
}
/** `$VAR` and `${VAR}` from the hook's environment (the agent's), `~` as HOME. */
function expandVars(s) {
    return s
        .replace(/^~(?=\/|$)/, process.env["HOME"] ?? "~")
        .replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => process.env[(a ?? b)] ?? m);
}
/**
 * Files a command line points at (arguments, `< file`, `$(cat file)`),
 * relative to cwd and to every `cd <dir>` in the line.
 */
export function referencedFiles(command, cwd) {
    const bases = [cwd];
    for (const seg of segments(command)) {
        const w = words(seg);
        if (w[0] === "cd" && w[1])
            bases.push(resolve(bases[bases.length - 1], expandVars(w[1])));
    }
    const cands = new Set();
    const raw = expandVars(command.replace(/\$\(\s*cat\s+/g, " ")).replace(/[()<>`"';|&]/g, " ");
    for (const w of raw.split(/\s+/)) {
        const v = w.replace(/^@/, "").replace(/^--?[\w-]+=/, "");
        if (v.length > 0 && v.length < 512 && /[\w.]/.test(v))
            cands.add(v);
    }
    const found = new Set();
    for (const c of cands) {
        for (const base of isAbsolute(c) ? [""] : bases) {
            const p = isAbsolute(c) ? c : resolve(base, c);
            try {
                if (statSync(p).isFile())
                    found.add(p);
            }
            catch {
                /* not a file */
            }
        }
    }
    return [...found];
}
export function hasHandoverBlock(text) {
    return verifyHandoverText(text).ok;
}
export function verifyHandoverText(text) {
    const missing = [];
    const a = text.indexOf(HANDOVER_START);
    const b = text.indexOf(HANDOVER_END);
    if (a < 0)
        missing.push(HANDOVER_START);
    if (b < 0)
        missing.push(HANDOVER_END);
    if (a >= 0 && b >= 0 && b < a)
        missing.push("end marker after start marker");
    const inner = a >= 0 && b > a ? text.slice(a, b) : "";
    for (const h of HANDOVER_HEADINGS)
        if (!inner.includes(h))
            missing.push(h);
    if (inner.length > 0 && !/^- \S/m.test(inner))
        missing.push("at least one rule line");
    return { ok: missing.length === 0, missing };
}
const HANDOVER_FIX = `Put the wall-time block into the successor's prompt. Generate it with
  npx holy-time-is-money handover            (prints the block)
  npx holy-time-is-money handover >> brief.md  (append to a prompt file)
and pass the prompt (or the file) that contains it. Check a prompt file with
  npx holy-time-is-money verify-handover brief.md`;
/** PreToolUse policy for one shell command. */
export function decideShell(command, input, steps, cfg, cwd) {
    const label = labelFor(command);
    const bg = isBackground(command, input, cfg);
    const wrapped = isWrapped(command);
    const mode = bg ? "bg" : wrapped ? "wrapped" : "fg";
    if (cfg.handoverGate && isAgentLaunch(command)) {
        const inline = hasHandoverBlock(command) || /\b(holy-time-is-money|htim)\s+handover\b/.test(command);
        const viaFile = !inline && referencedFiles(command, cwd).some((f) => {
            try {
                return hasHandoverBlock(readFileSync(f, "utf8"));
            }
            catch {
                return false;
            }
        });
        if (!inline && !viaFile) {
            return {
                allow: false,
                label,
                mode,
                message: `holy-time-is-money: blocked an agent launch without the handover block.\nA successor session that does not get the wall-time rules and the measured wastes starts from zero and repeats them.\n${HANDOVER_FIX}`,
            };
        }
    }
    if (!cfg.block || mode !== "fg")
        return { allow: true, label, mode };
    for (const p of cfg.allow)
        if (new RegExp(p).test(command))
            return { allow: true, label, mode };
    const h = history(steps, label);
    const med = median(h);
    const kind = defaultSlowKind(command, cfg);
    let why;
    if (h.length >= 1 && med >= cfg.slowSeconds)
        why = `measured median ${fmt(med)} over ${h.length} run${h.length === 1 ? "" : "s"} in .htim/steps.tsv`;
    else if (kind !== undefined && !(h.length >= 3 && med < cfg.slowSeconds))
        why = `on the default slow list (${kind}); no fast measured runs yet`;
    if (why === undefined)
        return { allow: true, label, mode };
    const timed = hasFixedTimeout(command);
    const inner = timed ? stripFixedTimeout(command) : command.trim();
    const head = timed
        ? `holy-time-is-money: blocked a slow step under a fixed timeout: "${label}" (${why}).
A fixed timeout kills the step at N seconds whether it is still working or not, and until then it holds this whole session in the foreground. Drop the timeout and rerun it one of these ways:`
        : `holy-time-is-money: blocked a slow step in the foreground: "${label}" (${why}).
A foreground run holds this whole session until the step ends, and a fixed timeout around it kills work that is still going. Rerun it one of these ways:`;
    return {
        allow: false,
        label,
        mode,
        message: `${head}
  1. the same command with run_in_background: true (Claude Code Bash) or is_background (Gemini), then read its result file when it ends;
  2. ${inner.length > 400 ? `npx holy-time-is-money wait-active --limit ${suggestLimit(med)} --summary -- sh -c '<the same command>'` : wrapCommand(inner, suggestLimit(med))}
     (keeps going while it works, stops it when idle or at the hard cap, one result line).
Three measured runs under ${fmt(cfg.slowSeconds)} (for example under wait-active) and this label is allowed in the foreground again. Project exceptions: "allow" in .htim.json.`,
    };
}
/** PreToolUse policy for a subagent (Agent / Task tool) prompt. */
export function decideAgentTool(input, cfg) {
    const prompt = typeof input["prompt"] === "string" ? input["prompt"] : "";
    if (!cfg.handoverAgentTool || hasHandoverBlock(prompt))
        return { allow: true, label: "Agent", mode: "fg" };
    return { allow: false, label: "Agent", mode: "fg", message: `holy-time-is-money: blocked a subagent prompt without the handover block (handoverAgentTool is on in .htim.json).\n${HANDOVER_FIX}` };
}
/** PostToolUse: is this step worth telling the agent about? */
export function feedbackFor(label, mode, seconds, prior, cfg) {
    if (mode === "bg" || mode === "meta")
        return undefined;
    const med = median(prior);
    if (prior.length >= 3 && seconds >= cfg.minFeedbackSeconds && seconds > cfg.factor * med) {
        return {
            message: `holy-time-is-money: "${label}" took ${fmt(seconds)}, ${(seconds / med).toFixed(1)}x its median ${fmt(med)} over ${prior.length} runs. Before running it again, find what changed: a cache that missed (look for hits=/misses=), a full rebuild where an incremental one would do, a whole suite where one test would do, or a lock/queue wait. Fix it or report it as SPEEDUP: ${label} ${fmt(seconds)} -> <fix>.`,
            speedup: `${label}: ${fmt(seconds)} vs median ${fmt(med)} (n=${prior.length}) -> find what changed, fix, record before/after`,
        };
    }
    if (mode === "fg" && seconds >= cfg.foregroundSeconds) {
        return {
            message: `holy-time-is-money: "${label}" held this session in the foreground for ${fmt(seconds)}. Run it in the background (run_in_background: true) or under \`npx holy-time-is-money wait-active --limit <dur> --summary -- <cmd>\`; from now on the PreToolUse hook blocks it in the foreground.`,
            speedup: `${label}: held the session ${fmt(seconds)} in the foreground -> background or wait-active; then make it faster`,
        };
    }
    return undefined;
}
/** Labels ranked by wall time spent on them (excluding `excludeSession`), last `days` days. */
export function topWastes(steps, opts = {}) {
    const since = (opts.now ?? Date.now()) - (opts.days ?? 14) * 86400_000;
    const by = new Map();
    for (const s of steps) {
        if (s.at < since || (opts.excludeSession && s.session === opts.excludeSession))
            continue;
        const e = by.get(s.label) ?? { xs: [], fg: 0, blocked: 0 };
        if (s.status === "blocked")
            e.blocked++;
        else if (isMeasured(s) && s.seconds >= 5) {
            e.xs.push(s.seconds);
            if (s.mode === "fg")
                e.fg++;
        }
        else
            continue;
        by.set(s.label, e);
    }
    const out = [];
    for (const [label, e] of by) {
        const total = e.xs.reduce((a, b) => a + b, 0);
        if (total === 0 && e.blocked === 0)
            continue;
        out.push({ label, runs: e.xs.length, total, median: median(e.xs), foreground: e.fg, blocked: e.blocked });
    }
    return out.sort((a, b) => b.total - a.total || b.blocked - a.blocked).slice(0, opts.limit ?? 3);
}
export function fmtWaste(w, i) {
    const parts = [w.runs > 0 ? `${i + 1}. ${w.label}: ${w.runs} run${w.runs === 1 ? "" : "s"}, ${fmt(w.total)} total, median ${fmt(w.median)}` : `${i + 1}. ${w.label}: no measured run yet`];
    if (w.foreground > 0)
        parts.push(`${w.foreground} in the foreground (run in background / wait-active)`);
    if (w.blocked > 0)
        parts.push(`${w.blocked} blocked`);
    return parts.join(", ");
}
export function readSpeedups(path) {
    let text = "";
    try {
        text = readFileSync(path, "utf8");
    }
    catch {
        return [];
    }
    const out = [];
    for (const line of text.split("\n")) {
        if (line.length === 0 || line.startsWith("#"))
            continue;
        const f = line.split("\t");
        if (f.length < 4)
            continue;
        out.push({ id: Number(f[0]), at: Date.parse(f[1]), status: f[2], text: f.slice(3).join(" ") });
    }
    // Later lines for the same id (status changes) win.
    const by = new Map();
    for (const s of out)
        by.set(s.id, { ...(by.get(s.id) ?? s), status: s.status, text: s.text || (by.get(s.id)?.text ?? "") });
    return [...by.values()].sort((a, b) => a.id - b.id);
}
export function addSpeedup(path, text, now = Date.now()) {
    const all = readSpeedups(path);
    const clean = text.replace(/[\t\n\r]+/g, " ").trim();
    const dup = all.find((s) => s.status === "open" && s.text === clean);
    if (dup)
        return dup;
    const id = all.reduce((m, s) => Math.max(m, s.id), 0) + 1;
    mkdirSync(dirname(path), { recursive: true });
    const line = `${id}\t${new Date(now).toISOString()}\topen\t${clean}\n`;
    appendFileSync(path, existsSync(path) ? line : "# id\ttime\tstatus\ttext\n" + line);
    return { id, at: now, status: "open", text: clean };
}
export function closeSpeedup(path, id, note = "", now = Date.now()) {
    const s = readSpeedups(path).find((x) => x.id === id);
    if (!s)
        return false;
    appendFileSync(path, `${id}\t${new Date(now).toISOString()}\tdone\t${s.text}${note ? ` [done: ${note.replace(/[\t\n\r]+/g, " ")}]` : ""}\n`);
    return true;
}
/** The idle-resources rule: in the session-start rules and the handover block. */
export const IDLE_RULE = "Every resource is used unless not needed; not needed requires `htim idle reason`.";
export const RULES = [
    "Slow steps (builds, test suites, clones, worktree add, deploys, anything measured slow) never run in the foreground: run_in_background, or `npx holy-time-is-money wait-active --limit <dur> --summary -- <cmd>`. A hook blocks them otherwise.",
    "Before rerunning anything long, say what changed since its last result. Nothing changed: reuse the result.",
    "One failing test first, with the single-test filter, until green. Then the full suite once.",
    "No fixed timeouts and no blind sleeps around long work; wait on the process or a state file (`wait-file`).",
    "Logs go to files; read the exit code and the last lines, not the whole log.",
    "A step that is still running is not a failure: keep waiting while it is active, report its real result.",
    "Report a slow loop as `SPEEDUP: <where> <cost now> -> <fix>`; record it with `npx holy-time-is-money speedup add \"...\"`.",
    "Every handover prompt carries the block from `npx holy-time-is-money handover`; agent launches without it are blocked.",
    IDLE_RULE,
];
export function pathsFor(project) {
    const steps = process.env["HTIM_STEPS"] ?? join(project, ".htim", "steps.tsv");
    return {
        project,
        steps,
        speedups: process.env["HTIM_SPEEDUPS"] ?? join(project, ".htim", "speedups.tsv"),
        runDir: join(dirname(steps), "run"),
        errors: join(dirname(steps), "hook-errors.log"),
    };
}
/** The session-start block: rules, measured top wastes, open speedups. */
export function sessionBlock(p, excludeSession) {
    const wastes = topWastes(readSteps(p.steps), { excludeSession });
    const open = readSpeedups(p.speedups).filter((s) => s.status === "open");
    const lines = ["## Wall time (holy-time-is-money, enforced by hooks)", "", ...RULES.map((r) => `- ${r}`), "", "Measured top wastes (.htim/steps.tsv, last 14 days, earlier sessions):"];
    if (wastes.length === 0)
        lines.push("- none measured yet");
    else
        lines.push(...wastes.map(fmtWaste));
    lines.push("", `Open speedups (.htim/speedups.tsv): ${open.length}`);
    for (const s of open.slice(0, 3))
        lines.push(`- #${s.id} ${s.text}`);
    return lines.join("\n");
}
/** Short rules for the handover block (full list: RULES, shown at session start). */
export const HANDOVER_RULES = [
    "Slow steps (build, tests, clone, deploy) never run in the foreground: run_in_background or `htim wait-active --limit <dur> --summary -- <cmd>`; a hook blocks them.",
    "Nothing changed since the last result: reuse it. One failing test first (filter), then the full suite once.",
    "No fixed timeouts or blind sleeps: wait on the process or `wait-file`. A running step is not a failure.",
    "Logs to files; read exit code and last lines. Report slow loops as `SPEEDUP: <where> <cost> -> <fix>`.",
    "Every handover prompt carries the block from `htim handover`.",
];
const clip = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
/**
 * The block a handover prompt must contain (compact, about 1.5 KB: top 3 wastes, open speedups count + top 3,
 * idle resources). `idle`: the lines on unexplained idle since the last handover (computed by the CLI).
 */
export function handoverBlock(p, idle = []) {
    const wastes = topWastes(readSteps(p.steps), { days: 14 }).slice(0, 3);
    const open = readSpeedups(p.speedups).filter((s) => s.status === "open");
    const lines = [
        HANDOVER_START,
        "## Wall time: carried over (holy-time-is-money)",
        "",
        "### Rules",
        ...HANDOVER_RULES.map((r) => `- ${r}`),
        "",
        "### Measured top wastes",
        ...(wastes.length === 0 ? ["- none measured yet"] : wastes.map((w, i) => clip(fmtWaste(w, i), 110))),
        "",
        "### Open speedups",
        ...(open.length === 0 ? ["- none open"] : [`- ${open.length} open (htim speedup list); newest 3:`, ...open.slice(-3).map((s) => `- #${s.id} ${clip(s.text, 80)}`)]),
        "",
        "### Idle resources",
        `- ${IDLE_RULE}`,
        ...idle.map((l) => clip(l, 110)),
        HANDOVER_END,
    ];
    return lines.join("\n") + "\n";
}
export function normalizeEvent(name) {
    switch ((name ?? "").toLowerCase().replace(/[-_]/g, "")) {
        case "pretooluse":
        case "beforetool":
        case "pre":
            return "pre";
        case "posttooluse":
        case "aftertool":
        case "post":
            return "post";
        case "posttoolusefailure":
        case "postfailure":
            return "post-failure";
        case "sessionstart":
            return "session-start";
        case "userpromptsubmit":
        case "beforeagent":
        case "prompt":
            return "prompt";
        default:
            return undefined;
    }
}
const SHELL_TOOLS = new Set(["Bash", "run_shell_command", "shell", "exec_command"]);
function projectDir(input) {
    return process.env["CLAUDE_PROJECT_DIR"] ?? process.env["GEMINI_PROJECT_DIR"] ?? (typeof input["cwd"] === "string" ? input["cwd"] : process.cwd());
}
function eventName(ev, input) {
    if (typeof input["hook_event_name"] === "string")
        return input["hook_event_name"];
    return { pre: "PreToolUse", post: "PostToolUse", "post-failure": "PostToolUseFailure", "session-start": "SessionStart", prompt: "UserPromptSubmit" }[ev];
}
function context(ev, input, text) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName(ev, input), additionalContext: text } });
}
function startFile(p, id) {
    return join(p.runDir, id.replace(/[^\w.-]/g, "_"));
}
/** Run one hook event. Pure apart from the files under .htim/. */
export function runHook(ev, input, now = Date.now()) {
    const p = pathsFor(projectDir(input));
    const cfg = loadConfig(p.project);
    const session = typeof input["session_id"] === "string" ? input["session_id"] : "-";
    const tool = typeof input["tool_name"] === "string" ? input["tool_name"] : "-";
    const ti = (input["tool_input"] ?? {});
    const toolUseId = typeof input["tool_use_id"] === "string" ? input["tool_use_id"] : "";
    const command = typeof ti["command"] === "string" ? ti["command"] : "";
    const cwd = typeof input["cwd"] === "string" ? input["cwd"] : p.project;
    const ok = { code: 0, stdout: "", stderr: "" };
    if (ev === "pre") {
        let d;
        if (SHELL_TOOLS.has(tool) && command)
            d = decideShell(command, ti, readSteps(p.steps), cfg, cwd);
        else if (tool === "Agent" || tool === "Task")
            d = decideAgentTool(ti, cfg);
        if (d && !d.allow) {
            appendStep(p.steps, { at: now, session, tool, label: d.label, seconds: 0, mode: d.mode, status: "blocked" });
            return { code: 2, stdout: "", stderr: d.message ?? "blocked" };
        }
        if (toolUseId) {
            mkdirSync(p.runDir, { recursive: true });
            writeFileSync(startFile(p, toolUseId), String(now));
        }
        return ok;
    }
    if (ev === "post" || ev === "post-failure") {
        let seconds;
        if (typeof input["duration_ms"] === "number")
            seconds = input["duration_ms"] / 1000;
        if (toolUseId) {
            const f = startFile(p, toolUseId);
            try {
                if (seconds === undefined)
                    seconds = (now - Number(readFileSync(f, "utf8"))) / 1000;
                unlinkSync(f);
            }
            catch {
                /* no start file */
            }
        }
        if (seconds === undefined || !Number.isFinite(seconds))
            return ok;
        const isShell = SHELL_TOOLS.has(tool) && command.length > 0;
        const label = isShell ? labelFor(command) : tool;
        const mode = isShell ? (isBackground(command, ti, cfg) ? "bg" : isWrapped(command) ? "wrapped" : "fg") : "tool";
        const steps = readSteps(p.steps);
        const prior = history(steps, label);
        appendStep(p.steps, { at: now, session, tool, label, seconds, mode, status: ev === "post" ? "ok" : "fail" });
        const allowed = isShell && cfg.allow.some((a) => new RegExp(a).test(command));
        const fb = feedbackFor(label, allowed && mode === "fg" ? "allowed" : mode, seconds, prior, cfg);
        if (!fb)
            return ok;
        addSpeedup(p.speedups, fb.speedup, now);
        const evName = eventName(ev, input);
        return { code: 0, stdout: JSON.stringify({ decision: "block", reason: fb.message, hookSpecificOutput: { hookEventName: evName, additionalContext: fb.message } }), stderr: "" };
    }
    if (ev === "session-start") {
        // Start files older than a day belong to calls that never finished.
        try {
            for (const f of readdirSync(p.runDir)) {
                const full = join(p.runDir, f);
                if (now - statSync(full).mtimeMs > 86400_000)
                    unlinkSync(full);
            }
        }
        catch {
            /* no run dir */
        }
        const source = typeof input["source"] === "string" ? input["source"] : "startup";
        const block = sessionBlock(p, session);
        appendStep(p.steps, { at: now, session, tool: "-", label: "session-start", seconds: 0, mode: "meta", status: source });
        return { code: 0, stdout: context(ev, input, block), stderr: "" };
    }
    // prompt: one line, cheap.
    const w = topWastes(readSteps(p.steps), { limit: 1 })[0];
    const line = `[holy-time-is-money] slow steps run in background or under wait-active (foreground is blocked); handover prompts carry \`npx holy-time-is-money handover\`.${w ? ` Top waste: ${w.label} ${fmt(w.total)}.` : ""}`;
    return { code: 0, stdout: context(ev, input, line), stderr: "" };
}
export function readStdin() {
    try {
        return readFileSync(0, "utf8");
    }
    catch {
        return "";
    }
}
/** Entry used by the copied hook script and by `holy-time-is-money hook <event>`. */
export function hookMain(argv, stdin) {
    let input = {};
    try {
        input = stdin.trim().length > 0 ? JSON.parse(stdin) : {};
    }
    catch {
        input = {};
    }
    const ev = normalizeEvent(argv[0]) ?? normalizeEvent(typeof input["hook_event_name"] === "string" ? input["hook_event_name"] : undefined);
    if (!ev)
        return { code: 0, stdout: "", stderr: "" };
    try {
        return runHook(ev, input);
    }
    catch (e) {
        try {
            const p = pathsFor(projectDir(input));
            mkdirSync(dirname(p.errors), { recursive: true });
            appendFileSync(p.errors, `${new Date().toISOString()}\t${ev}\t${e instanceof Error ? e.message : String(e)}\n`);
        }
        catch {
            /* nothing more to do */
        }
        return { code: 0, stdout: "", stderr: "" };
    }
}
function isMain() {
    try {
        return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
}
if (isMain()) {
    const r = hookMain(process.argv.slice(2), readStdin());
    if (r.stdout)
        process.stdout.write(r.stdout + "\n");
    if (r.stderr)
        process.stderr.write(r.stderr + "\n");
    process.exitCode = r.code;
}
