#!/usr/bin/env node
// @ts-check
// Plain-Node PreToolUse / PermissionRequest direct 5-footgun guard.
// Runtime deps stay limited to Node builtins + ../lib/cli-args.mjs.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const REAL_REPO_ROOT = (() => { try { return realpathSync(REPO_ROOT); } catch { return REPO_ROOT; } })();

/** @typedef {import("../lib/change-contract-hooks.ts").UnknownRecord} UnknownRecord */
/** @typedef {import("../lib/change-contract-hooks.ts").HookViolation} HookViolation */
/** @typedef {import("../lib/change-contract-hooks.ts").HookRuleId} HookRuleId */
/** @typedef {import("../lib/change-contract-hooks.ts").HookInputResult} HookInputResult */
/** @typedef {import("../lib/change-contract-hooks.ts").HookInputDeps} HookInputDeps */
/** @typedef {import("../lib/change-contract-hooks.ts").HookMode} HookMode */
/** @typedef {{ value: string; quoted: boolean; single: boolean }} ShellToken */

const CTRL = new Set([";", "&&", "||", "|", "&", "\n", "(", ")", "{", "}"]);
const PREFIX = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const PKGS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_EXEC = new Set(["exec", "dlx", "x"]);
const WRAPPER_OPTS = new Set(["-C", "--chdir", "-S", "--split-string", "-u", "--unset", "-n", "--adjustment", "-f", "--format", "-o", "--output", "-p", "--package", "-c", "--call", "--cache", "--shell", "--userconfig", "-w", "--prefix", "--workspace"]);
const GIT_OPTS = new Set(["-C", "-c", "--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree"]);
const WRANGLER_OPTS = new Set(["-c", "--config", "-e", "--env", "--cwd"]);
const REDIRS = new Set([">", ">>", ">|", ">&", "&>", "&>>"]);
const SECRET_READERS = new Set(["cat", "head", "tail", "less", "more", "cp", "scp"]);
const CRITICAL_DIRS = new Set(["", ".", "src", "worker", "shared", "functions", "docs", "scripts", "data", "public", ".github", ".agents", ".git", "worker/migrations", "worker/src", "shared/data", "shared/lib"]);
const MIGRATION_RE = /^worker\/migrations\/.*\.sql$/i;
const APPLIED_MIGRATION_RE = /^worker\/migrations\/(?!0000_baseline\.sql)\d{4}_.+\.sql$/i;
const UNSAFE_MIGRATION_RE = /\b(drop\s+table|drop\s+column|alter\s+table[\s\S]{0,160}\bdrop\b|truncate\b|pragma\s+writable_schema|rename\s+(?:table|column))\b/i;
const SQL_MUTATING = new Set(["alter", "create", "delete", "drop", "insert", "replace", "truncate", "update"]);
const SECRET_FILE_RE = /(^|\/)\.env(?!\.example$)[^/]*(?:\/|$)|^(?:worker\/)?\.dev\.vars$/;
const PROTECTED_WRITES = [
  { label: "secret/environment files", test: (/** @type {string} */ f) => SECRET_FILE_RE.test(f) },
  { label: "Git internals", test: (/** @type {string} */ f) => /(^|\/)\.git(?:\/|$)/.test(f) },
  { label: "build or generated outputs", test: (/** @type {string} */ f) => /^(?:out|\.next|build|coverage|dist|src\/generated|worker\/(?:\.next|dist|build|coverage))(?:\/|$)/.test(f) || /\.generated\.(?:json|ts|mjs|js)$/.test(f) },
];

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObj = (v) => v != null && Object.getPrototypeOf(v) === Object.prototype;
/** @param {HookRuleId} rule @param {string} reason */
export const withHookRule = (rule, reason) => `[rule:${rule}] ${reason}`;
const cmdName = (/** @type {unknown} */ t) => String(t ?? "").replace(/\\/g, "/").split("/").pop()?.replace(/\.(?:cmd|exe)$/i, "") ?? "";
const isRawPatch = (/** @type {unknown} */ s) => String(s ?? "").trimStart().startsWith("*** Begin Patch");
const patchPaths = (/** @type {unknown} */ s) => [...String(s ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1]);

/** @param {string} abs */
function realPathSafe(abs) {
  let a = abs;
  while (!existsSync(a) && dirname(a) !== a) a = dirname(a);
  try { return resolve(realpathSync(a), relative(a, abs)); } catch { return abs; }
}
/** @param {string} abs */
function insideRepo(abs) {
  return [...new Set([REPO_ROOT, REAL_REPO_ROOT])].some((r) => {
    const rel = relative(r, abs);
    return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  });
}
/** @param {unknown} value */
function normLocal(value) {
  const raw = String(value ?? "").trim().replaceAll("\\", "/").replace(/^file:\/\//, "");
  if (!raw) return "";
  for (const r of new Set([REPO_ROOT.replaceAll("\\", "/"), REAL_REPO_ROOT.replaceAll("\\", "/")])) {
    if (raw === r) return ".";
    if (raw.startsWith(`${r}/`)) return raw.slice(r.length + 1);
  }
  return raw.replace(/^\.\//, "");
}
/** @param {unknown} value @param {string} cwd @returns {string[]} */
function policyPaths(value, cwd) {
  const raw = String(value ?? "").trim().replace(/^file:\/\//, "");
  if (!raw) return [];
  const abs = resolve(cwd, raw);
  return [...new Set([normLocal(abs), normLocal(realPathSafe(abs))])];
}
/** @param {UnknownRecord} [hi] @returns {UnknownRecord} */
const toolInput = (hi = {}) => { const c = hi.tool_input ?? hi.toolInput ?? hi.input ?? hi.arguments; return isObj(c) ? c : {}; };
const hookCmd = (/** @type {UnknownRecord} */ hi = {}) => { const ti = toolInput(hi); return String(ti.command ?? ti.cmd ?? hi.command ?? hi.cmd ?? ""); };
/** @param {UnknownRecord} hi */
function hookCwd(hi) {
  const ti = toolInput(hi);
  const base = typeof hi.cwd === "string" ? resolve(REPO_ROOT, hi.cwd) : REPO_ROOT;
  return typeof (ti.workdir ?? ti.cwd) === "string" ? resolve(base, String(ti.workdir ?? ti.cwd)) : base;
}

/** @param {string} cmd */
function stripHereDocs(cmd) {
  /** @type {string[]} */ const kept = [], shellBodies = [];
  /** @type {{ marker: string; isShell: boolean; body: string[] } | null} */ let active = null;
  for (const line of cmd.split(/\r?\n/)) {
    if (active) {
      if (line.replace(/^\t+/, "") === active.marker) { if (active.isShell) shellBodies.push(active.body.join("\n")); active = null; }
      else active.body.push(line);
      continue;
    }
    kept.push(line);
    const m = /(?:^|[\s;|&(])0?<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\1(?=$|[\s;|&>#])/.exec(line);
    if (m && !line.slice(0, m.index).includes("#")) {
      const first = cmdName(line.slice(0, m.index).trim().split(/\s+/).find((w) => !w.includes("=") && !PREFIX.has(w) && w !== "env" && w !== "command"));
      active = { marker: m[2], isShell: SHELLS.has(first), body: [] };
    }
  }
  if (active?.isShell) shellBodies.push(active.body.join("\n"));
  return { text: kept.join("\n"), shellBodies };
}

/** @param {string} text @returns {ShellToken[]} */
function tokenize(text) {
  /** @type {ShellToken[]} */ const out = [];
  let cur = "", q = "", quoted = false, single = false;
  const flush = () => { if (cur || quoted) { out.push({ value: cur, quoted, single }); cur = ""; quoted = false; single = false; } };
  const emit = (/** @type {string} */ value) => { flush(); out.push({ value, quoted: false, single: false }); };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && q !== "'") { if (text[i + 1] === "\n") i += 1; else if (i + 1 < text.length) { cur += text[++i]; quoted = true; } continue; }
    if (q) { if (ch === q) q = ""; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; quoted = true; if (ch === "'") single = true; continue; }
    if (ch === "#" && !cur && !quoted) { while (i < text.length && text[i] !== "\n") i += 1; emit("\n"); continue; }
    if (ch === "\n") { emit("\n"); continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    if (text.slice(i, i + 3) === "&>>") { emit("&>>"); i += 2; continue; }
    if (["&&", "||", ">>", ">|", ">&", "&>"].includes(text.slice(i, i + 2))) { emit(text.slice(i, i + 2)); i += 1; continue; }
    if (";|&(){}>".includes(ch)) { emit(ch); continue; }
    cur += ch;
  }
  flush();
  return out;
}

/** @param {string} text @param {string} baseCwd */
function splitSegments(text, baseCwd) {
  /** @type {Array<{ tokens: ShellToken[]; cwd: string | null; prevSep: string }>} */ const segs = [];
  /** @type {ShellToken[]} */ let cur = [];
  let cwd = /** @type {string | null} */ (baseCwd), prevSep = "", dirtyCwd = false;
  const push = () => {
    if (!cur.length) return;
    const seg = cur; cur = [];
    segs.push({ tokens: seg, cwd: dirtyCwd ? null : cwd, prevSep });
    if (cmdName(seg[0]?.value) === "cd") {
      const d = seg[1]?.value ?? "";
      const next = seg.length === 2 && d && !d.startsWith("-") && !/[$~`]/.test(d) && cwd !== null ? resolve(cwd, d) : null;
      cwd = next && existsSync(next) ? next : null;
    }
  };
  for (const t of tokenize(text)) {
    if (!t.quoted && CTRL.has(t.value)) {
      push();
      if ("|()&".includes(t.value) && segs.some((s) => cmdName(s.tokens[0]?.value) === "cd")) dirtyCwd = true;
      prevSep = t.value;
    } else cur.push(t);
  }
  push();
  return segs;
}

/** @param {readonly { value: string }[]} arr @param {number} start @param {ReadonlySet<string>} valOpts */
function skipOpts(arr, start, valOpts) {
  let i = start;
  while (i < arr.length && arr[i].value.startsWith("-")) i += (!arr[i].value.includes("=") && valOpts.has(arr[i].value.split("=")[0])) ? 2 : 1;
  return i;
}

/** @param {ShellToken[]} rawTokens */
function unwrap(rawTokens) {
  let i = 0, envChdir = false;
  while (i < rawTokens.length) {
    const t = rawTokens[i];
    if (!t.quoted && (PREFIX.has(t.value) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.value))) { i += 1; continue; }
    const n = cmdName(t.value);
    if (["env", "sudo", "command", "exec", "nice", "nohup", "time", "npx", "bunx"].includes(n)) {
      const next = skipOpts(rawTokens, i + 1, WRAPPER_OPTS);
      if (n === "env" && rawTokens.slice(i + 1, next).some((x) => x.value.startsWith("-C") || x.value.startsWith("--chdir"))) envChdir = true;
      i = next; continue;
    }
    if (PKGS.has(n)) {
      const sub = skipOpts(rawTokens, i + 1, WRAPPER_OPTS);
      if (PKG_EXEC.has(rawTokens[sub]?.value ?? "")) { i = skipOpts(rawTokens, sub + 1, WRAPPER_OPTS); continue; }
    }
    break;
  }
  const slice = rawTokens.slice(i), rawName = cmdName(slice[0]?.value);
  return { name: rawName.replace(/^([^@][^@]*)@[^@]*$/, "$1"), rawName, tokens: slice.map((t) => t.value), rawTokens: slice, envChdir };
}

/** @param {readonly string[]} tokens @param {string} flag */
function findOpt(tokens, flag) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === flag) return { found: true, value: tokens[i + 1] ?? null };
    if (tokens[i]?.startsWith(`${flag}=`)) return { found: true, value: tokens[i].slice(flag.length + 1) };
  }
  return { found: false, value: null };
}

/** @param {readonly string[]} tokens @param {ReadonlySet<string>} [valOpts] */
function operands(tokens, valOpts = new Set()) {
  /** @type {string[]} */ const out = [];
  for (let i = 1, end = false; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (REDIRS.has(t)) { i += 1; continue; }
    if (!end && t === "--") { end = true; continue; }
    if (!end && t.startsWith("-")) { if (!t.includes("=") && valOpts.has(t.split("=")[0])) i += 1; continue; }
    out.push(t);
  }
  return out;
}

/** @param {string} sql */
function inspectSql(sql) {
  let reviewed = false;
  const sanitized = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`/g, (m) => {
    if (m.startsWith("--") && /^-- pharos:reviewed-dml #[1-9]\d*$/.test(m.trim())) reviewed = true;
    return m.replace(/[^\n]/g, " ");
  });
  return { sanitized, reviewed };
}

/** @param {string} sql @returns {boolean} */
function isReadOnlySql(sql) {
  const stmts = inspectSql(sql).sanitized.split(";").map((s) => s.trim()).filter(Boolean);
  return stmts.length > 0 && stmts.every((stmt) => {
    const kw = stmt.match(/^([A-Za-z]+)/)?.[1]?.toLowerCase();
    if (!kw || SQL_MUTATING.has(kw)) return false;
    if (kw === "select" || kw === "explain") return true;
    if (kw === "pragma") return (/^pragma\s+table_info\b/i.test(stmt) || /^pragma\s+[A-Za-z_]\w*\.table_info\b/i.test(stmt)) && !stmt.includes("=");
    if (kw === "with") {
      const words = /** @type {string[]} */ (stmt.toLowerCase().match(/\b[a-z]+\b/g) ?? []);
      return !words.some((x) => SQL_MUTATING.has(x)) && words.includes("select");
    }
    return false;
  });
}

// Guard 1: destructive git, push to main, --no-verify, non-merge PR merge
/** @param {string} name @param {readonly string[]} tokens @returns {HookViolation | null} */
function checkGit(name, tokens) {
  if (tokens.includes("--help") || tokens.includes("-h")) return null;
  const deny = (/** @type {string} */ msg) => ({ rule: /** @type {const} */ ("git-destructive"), reason: withHookRule("git-destructive", msg) });
  if (name === "gh") {
    const a = operands(tokens, new Set(["-R", "--repo"]));
    if (a[0] === "pr" && a[1] === "merge" && tokens.slice(1).some((t) => /^--(?:squash|rebase)(?:=(?:true|t|1))?$/i.test(t) || /^-(?!R)[a-zA-Z]*[sr]/.test(t))) {
      return deny("Use `gh pr merge --merge` to retain release history.");
    }
    return null;
  }
  if (name !== "git") return null;
  const i = skipOpts(tokens.map((value) => ({ value })), 1, GIT_OPTS);
  const sub = tokens[i], args = tokens.slice(i + 1);
  if (sub === "reset" && args.includes("--hard")) return deny("Destructive `git reset --hard` is blocked.");
  if (sub === "clean" && !args.some((a) => a === "--dry-run" || /^-[^-]*n/.test(a)) && args.some((a) => a === "--force" || /^-[^-]*f/.test(a))) return deny("Destructive `git clean -f` is blocked.");
  if (sub === "checkout" && args.some((a) => a === "." || a === "./")) return deny("Broad `git checkout .` is blocked.");
  if (sub === "restore" && args.some((a) => a === "." || a === "./") && (!args.some((a) => a === "--staged" || /^-[^-]*S/.test(a)) || args.some((a) => a === "--worktree" || /^-[^-]*W/.test(a)))) return deny("Broad `git restore .` is blocked.");
  if ((sub === "commit" || sub === "push") && args.some((a) => a === "--no-verify" || (sub === "commit" && /^-[^-]*n/.test(a)))) return deny("Bypassing git hooks with `--no-verify` is blocked.");
  if (sub === "push" && !args.includes("--dry-run")) {
    if (args.some((a) => ["--force", "--force-with-lease", "--force-if-includes"].includes(a.split("=")[0]) || /^-[^-]*f/.test(a) || a.startsWith("+"))) return deny("Forced `git push` is blocked.");
    const pos = operands(["push", ...args], new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]));
    if (pos.slice(pos.length > 1 ? 1 : 0).some((r) => (r.split(":").pop() ?? "").replace(/^refs\/heads\//, "") === "main")) return deny("Direct push to `main` is blocked; use a feature branch and PR.");
  }
  return null;
}

// Guard 2: rm -rf of repo root or critical directories
/** @param {string} name @param {readonly string[]} tokens @param {string | null} cwd @returns {HookViolation | null} */
function checkRm(name, tokens, cwd) {
  if (name !== "rm" || !tokens.slice(1).some((t) => t === "--recursive" || (/^-[^-]+$/.test(t) && /[rR]/.test(t)))) return null;
  for (const target of operands(tokens)) {
    if (target === "/" || target === "~" || target === "$HOME") return { rule: "rm-critical", reason: withHookRule("rm-critical", `Destructive \`rm -rf ${target}\` is blocked.`) };
    if (cwd === null && !isAbsolute(target)) return { rule: "rm-critical", reason: withHookRule("rm-critical", "Recursive `rm` with ambiguous working directory is blocked.") };
    for (const norm of policyPaths(target, cwd ?? REPO_ROOT)) {
      const clean = norm.replace(/\/+$/, "");
      if (CRITICAL_DIRS.has(clean)) return { rule: "rm-critical", reason: withHookRule("rm-critical", `Recursive \`rm\` of critical path \`${clean || "."}\` is blocked.`) };
    }
  }
  return null;
}

// Guard 3: raw production deploy & remote D1 mutation
/** @param {string} name @param {string} rawName @param {readonly string[]} tokens @param {string | null} cwd @param {boolean} perm @returns {HookViolation | null} */
function checkWrangler(name, rawName, tokens, cwd, perm) {
  if (tokens.includes("--help") || tokens.includes("-h")) return null;
  const denyDeploy = () => ({ rule: /** @type {const} */ ("deploy"), reason: withHookRule("deploy", perm ? "Production deploy permission is denied by the Pharos hook. Use the documented release workflow." : "Raw production deploy commands are blocked. Use the documented Pharos release flow instead.") });
  if (PKGS.has(name)) {
    const a = operands(tokens, WRAPPER_OPTS);
    if ((a[0] === "run" ? a[1] : a[0] === "workspace" ? (a[2] === "run" ? a[3] : a[2]) : a[0]) === "deploy") return denyDeploy();
  }
  if (name !== "wrangler" && !/(?:^|@)(?:npm|git|github|file|https?):/.test(rawName)) return null;
  const a = tokens.slice(skipOpts(tokens.map((value) => ({ value })), 1, WRANGLER_OPTS));
  if (!tokens.includes("--dry-run") && (a[0] === "deploy" || (a[0] === "versions" && a[1] === "deploy") || (a[0] === "pages" && a[1] === "deploy"))) return denyDeploy();
  if (a[0] === "d1" && tokens.some((t) => t === "--remote" || t.startsWith("--remote="))) {
    const denyD1 = () => ({ rule: /** @type {const} */ ("d1-remote-mutation"), reason: withHookRule("d1-remote-mutation", perm ? "Remote D1 mutation permission is denied by the Pharos hook. Use a dry-run or coordinated runbook." : "Remote D1 mutation commands are blocked by default. Use read-only SELECTs or the coordinated runbook.") });
    if (a[1] === "migrations" && a[2] === "apply") return denyD1();
    if (a[1] === "execute") {
      const wCwd = findOpt(tokens, "--cwd");
      const dir = wCwd.found ? (cwd && wCwd.value && !/[$~`]/.test(wCwd.value) ? resolve(cwd, wCwd.value) : null) : cwd;
      const fOpt = findOpt(tokens, "--file");
      if (fOpt.found) {
        if (dir === null || !fOpt.value) return denyD1();
        try { return isReadOnlySql(readFileSync(resolve(dir, fOpt.value.replace(/^file:\/\//, "")), "utf8")) ? null : denyD1(); } catch { return denyD1(); }
      }
      const cOpt = findOpt(tokens, "--command");
      if (!cOpt.found || !cOpt.value || !isReadOnlySql(cOpt.value)) return denyD1();
    }
  }
  return null;
}

// Guards 4 & 5: protected writes, credential exposure, and applied D1 migrations
/** @param {readonly string[]} paths @returns {HookViolation | null} */
function findProtectedWrite(paths) {
  for (const file of paths) {
    const rule = PROTECTED_WRITES.find((r) => r.test(file));
    if (rule) return { file, rule: "protected-write", reason: withHookRule("protected-write", `Direct writes to ${rule.label} are blocked: ${file}.`) };
  }
  return null;
}

/** @param {string} command @param {string} cwd @param {boolean} [perm] @param {number} [depth] @returns {HookViolation | null} */
function checkShell(command, cwd, perm = false, depth = 0) {
  if (!command || isRawPatch(command)) return null;
  const { text, shellBodies } = stripHereDocs(command);
  const segs = splitSegments(text, cwd);
  for (let idx = 0; idx < segs.length; idx += 1) {
    const seg = segs[idx];
    const { name, rawName, tokens, rawTokens, envChdir } = unwrap(seg.tokens);
    if (!name) continue;
    const segCwd = envChdir ? null : seg.cwd;
    const err = checkGit(name, tokens) ?? checkRm(name, tokens, segCwd) ?? checkWrangler(name, rawName, tokens, segCwd, perm);
    if (err) return err;

    /** @type {string[]} */ const writes = [];
    for (let i = 0; i < rawTokens.length; i += 1) {
      if (rawTokens[i].quoted || !REDIRS.has(rawTokens[i].value)) continue;
      const t = rawTokens[i + 1]?.value ?? "";
      if (t && t !== "/dev/null" && !(rawTokens[i].value === ">&" && /^(?:\d+|-)$/.test(t))) writes.push(t);
    }
    if (name === "tee") writes.push(...operands(tokens).filter((t) => t !== "/dev/null"));
    else if (name === "rm" || name === "mv" || name === "touch") {
      for (const p of operands(tokens)) {
        if (name === "rm" && tokens[1] === "-rf" && segCwd === REPO_ROOT && /^(?:\.\/)?(?:out|\.next)\/?$/.test(p) && policyPaths(p, REPO_ROOT).length === 1) continue;
        writes.push(p);
      }
    } else if (name === "cp") { const ops = operands(tokens); if (ops.length) writes.push(ops[ops.length - 1]); }
    else if ((name === "sed" || name === "perl") && tokens.slice(1).some((t) => t === "--in-place" || t.startsWith("--in-place=") || /^-[^-]*i/.test(t))) writes.push(...operands(tokens));
    else if (name === "truncate") writes.push(...operands(tokens, new Set(["-s", "--size"])));
    else if (["node", "python", "python3"].includes(name) && tokens.slice(1).some((t) => ["-c", "--command", "-e", "--eval"].includes(t))) {
      for (const m of tokens.slice(1).join(" ").matchAll(/\b(writeFile(?:Sync)?|open)\s*\(\s*(["'`])([^"'`]+)\2\s*,([^)]*)\)/g)) {
        if (m[1] !== "open" || /["'][^"']*[wa+][^"']*["']/.test(m[4])) writes.push(m[3]);
      }
    }
    for (const target of writes) {
      if (isAbsolute(target)) { if (!insideRepo(resolve(target)) && !insideRepo(realPathSafe(resolve(target)))) continue; }
      else if (segCwd === null) return { rule: "protected-write", reason: withHookRule("protected-write", "Cannot resolve shell write directory; use an explicit working directory.") };
      const wErr = findProtectedWrite(policyPaths(target, segCwd ?? cwd));
      if (wErr) return wErr;
    }
    if (SECRET_READERS.has(name)) {
      for (const target of operands(tokens)) {
        if (segCwd === null && !isAbsolute(target)) continue;
        const secret = policyPaths(target, segCwd ?? cwd).find((f) => SECRET_FILE_RE.test(f));
        if (secret) return { rule: "protected-write", reason: withHookRule("protected-write", `Reading or copying secret file \`${secret}\` is blocked; check variable names only.`) };
      }
    }
    if (depth < 2) {
      for (const tok of rawTokens) if (!tok.single) for (const m of tok.value.matchAll(/\$\(([^()]+)\)/g)) { const n = checkShell(m[1], segCwd ?? cwd, perm, depth + 1); if (n) return n; }
      if (SHELLS.has(name)) {
        const cIdx = tokens.findIndex((t, k) => k > 0 && (t === "-c" || t === "--command" || /^-[A-Za-z]*c[A-Za-z]*$/.test(t)));
        if (cIdx > 0 && tokens[cIdx + 1]) { const n = checkShell(tokens[cIdx + 1], segCwd ?? cwd, perm, depth + 1); if (n) return n; }
        if (seg.prevSep === "|" && idx > 0) { const prev = unwrap(segs[idx - 1].tokens); if (prev.name === "echo" || prev.name === "printf") { const n = checkShell(operands(prev.tokens).join(" "), segCwd ?? cwd, perm, depth + 1); if (n) return n; } }
      } else if (name === "eval") { const n = checkShell(tokens.slice(1).filter((t) => t !== "--").join(" "), segCwd ?? cwd, perm, depth + 1); if (n) return n; }
    }
  }
  if (depth < 2) for (const body of shellBodies) { const n = checkShell(body, cwd, perm, depth + 1); if (n) return n; }
  return null;
}

/** @param {UnknownRecord} hi @param {string} cwd @returns {string[]} */
function collectFilePaths(hi, cwd) {
  const ti = toolInput(hi), cmd = hookCmd(hi);
  const arr = (/** @type {unknown} */ v) => Array.isArray(v)
    ? v.flatMap((x) => typeof x === "string" ? [x] : isObj(x) ? [x.file_path, x.filePath, x.path, x.filename].filter(Boolean) : []) : [];
  return [...new Set([ti.file_path, ti.filePath, ti.path, ti.filename, ...arr(ti.files), ...arr(ti.edits),
    ...patchPaths(ti.patch), ...patchPaths(ti.input), ...(isRawPatch(cmd) || cmd.includes("apply_patch") ? patchPaths(cmd) : [])]
    .filter(Boolean).flatMap((p) => policyPaths(p, cwd)))].sort();
}

/** @param {readonly string[]} paths @param {UnknownRecord} hi @param {string} cwd @returns {HookViolation | null} */
function findMigrationViolation(paths, hi, cwd) {
  const migs = paths.filter((p) => MIGRATION_RE.test(p));
  if (!migs.length) return null;
  for (const f of migs) {
    if (APPLIED_MIGRATION_RE.test(f) && existsSync(resolve(REPO_ROOT, f))) {
      return { file: f, rule: "migration-sql", reason: withHookRule("migration-sql", `Editing applied D1 migration \`${f}\` is blocked; add a new forward migration instead.`) };
    }
  }
  const ti = toolInput(hi), patch = String(ti.patch ?? ti.input ?? hookCmd(hi));
  /** @type {string[]} */ const chunks = [];
  if (patch.includes("*** Begin Patch")) {
    let inMig = false; /** @type {string[]} */ let cur = [];
    for (const line of patch.split(/\r?\n/)) {
      const hdr = /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
      if (hdr) { if (cur.length) { chunks.push(cur.join("\n")); cur = []; } inMig = policyPaths(hdr[2], cwd).some((p) => MIGRATION_RE.test(p)); }
      else if (line === "*** End Patch") { if (cur.length) { chunks.push(cur.join("\n")); cur = []; } inMig = false; }
      else if (inMig && line.startsWith("+")) cur.push(line.slice(1));
    }
    if (cur.length) chunks.push(cur.join("\n"));
  } else {
    const edits = Array.isArray(ti.edits) ? ti.edits.map((e) => isObj(e) ? String(e.new_string ?? e.newString ?? "") : "") : [];
    chunks.push([ti.content, ti.new_string, ti.newString, ...edits].filter((x) => typeof x === "string").join("\n"));
  }
  const unsafe = chunks.some((t) => { const { reviewed, sanitized } = inspectSql(t); return [t, sanitized].some((sql) => UNSAFE_MIGRATION_RE.test(sql) || (!reviewed && /\bdelete\s+from\b/i.test(sql))); });
  return unsafe ? { rule: "migration-sql", reason: withHookRule("migration-sql", "Destructive migration SQL is blocked. D1 cleanup requires a separate coordinated rollout.") } : null;
}

/** @param {UnknownRecord} hi @param {boolean} perm @returns {HookViolation | null} */
function evaluateHook(hi, perm) {
  const cwd = hookCwd(hi);
  const cmdErr = checkShell(hookCmd(hi), cwd, perm);
  if (cmdErr) return cmdErr;
  const paths = collectFilePaths(hi, cwd);
  return findProtectedWrite(paths) ?? findMigrationViolation(paths, hi, cwd);
}

/** @param {string | { command: string; cwd?: string }} input @param {string} [cwd] */
export const findShellCommandViolation = (input, cwd = REPO_ROOT) => checkShell(typeof input === "string" ? input : input.command, typeof input === "string" ? cwd : (input.cwd ?? cwd), false);
export const findPreToolUseViolation = (/** @type {UnknownRecord} */ hi = {}) => evaluateHook(hi, false);
export const findPermissionRequestViolation = (/** @type {UnknownRecord} */ hi = {}) => evaluateHook(hi, true);
/** @param {HookMode} mode @returns {"PreToolUse" | "PermissionRequest" | "SessionStart"} */
export const hookEventName = (mode) => mode === "pre-tool-use" ? "PreToolUse" : mode === "permission-request" ? "PermissionRequest" : "SessionStart";
/** @param {UnknownRecord} hi @returns {"claude" | "codex" | "unknown"} */
export function getHookHarness(hi) {
  if ("model" in hi || "turn_id" in hi) return "codex";
  if (typeof hi.hook_event_name === "string" && /^[A-Z][A-Za-z0-9]*$/.test(hi.hook_event_name) && typeof hi.tool_name === "string") return "claude";
  return ["hookEventName", "toolName", "toolInput", "sessionId", "source", "permission_mode", "event", "tool", "arguments"].some((k) => Object.prototype.hasOwnProperty.call(hi, k)) ? "codex" : "unknown";
}

/** @param {HookMode} mode @param {UnknownRecord} hi @param {HookViolation | null} violation @param {boolean} malformed */
export function appendHookDiagnostic(mode, hi, violation, malformed) {
  try {
    const cfg = process.env.PHAROS_HOOK_DIAGNOSTICS_FILE || "agents/hook-diagnostics.jsonl";
    const dest = isAbsolute(cfg) ? cfg : resolve(REPO_ROOT, cfg);
    if (policyPaths(dest, REPO_ROOT).some((p) => PROTECTED_WRITES.some((r) => r.test(p)) || MIGRATION_RE.test(p))) return;
    const record = {
      ts: new Date().toISOString(), harness: getHookHarness(hi), event: hookEventName(mode),
      tool: typeof (hi.tool_name ?? hi.toolName) === "string" ? (hi.tool_name ?? hi.toolName) : null,
      decision: mode === "session-start" ? "none" : malformed || violation ? "deny" : "allow",
      rule: violation?.rule ?? null,
      commandDigest: createHash("sha256").update(hookCmd(hi)).digest("hex").slice(0, 12),
      pathsProtected: collectFilePaths(hi, hookCwd(hi)).filter((p) => PROTECTED_WRITES.some((r) => r.test(p)) || MIGRATION_RE.test(p)).length,
    };
    mkdirSync(dirname(dest), { recursive: true });
    const fd = openSync(dest, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { const s = fstatSync(fd); if (s.isFile() && s.nlink === 1) appendFileSync(fd, `${JSON.stringify(record)}\n`, "utf8"); } finally { closeSync(fd); }
  } catch { /* best-effort */ }
}

/** @param {HookInputDeps} [deps] @returns {HookInputResult} */
export function readHookInput({ readStdin = () => readFileSync(0, "utf8") } = {}) {
  try {
    const raw = readStdin().trim();
    if (!raw) return { input: {}, malformed: true };
    /** @type {unknown} */ const parsed = JSON.parse(raw);
    return isObj(parsed) ? { input: parsed, malformed: false } : { input: {}, malformed: true };
  } catch { return { input: {}, malformed: true }; }
}

export const buildToolDenyOutput = (/** @type {string} */ reason, eventName = "PreToolUse") => ({ decision: "block", hookSpecificOutput: { hookEventName: eventName, permissionDecision: "deny", permissionDecisionReason: reason }, reason });
export const buildPermissionRequestDenyOutput = (/** @type {string} */ reason) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: reason } } });
export const buildPreToolUseHookOutput = (/** @type {UnknownRecord} */ hi = {}) => { const v = findPreToolUseViolation(hi); return v ? buildToolDenyOutput(v.reason, "PreToolUse") : {}; };
export const buildPermissionRequestHookOutput = (/** @type {UnknownRecord} */ hi = {}) => { const v = findPermissionRequestViolation(hi); return v ? buildPermissionRequestDenyOutput(v.reason) : {}; };

const USAGE = "Usage: node scripts/ci/pharos-hook-fast.mjs --hook=pre-tool-use|permission-request [--diagnostics] [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { hook: { type: "string" }, diagnostics: { type: "boolean" }, json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const mode = values.hook === "PreToolUse" ? "pre-tool-use" : values.hook === "PermissionRequest" ? "permission-request" : values.hook;
  assertCliUsage(mode === "pre-tool-use" || mode === "permission-request", "Expected a tool enforcement hook");
  const { input, malformed } = readHookInput(), perm = mode === "permission-request";
  /** @type {HookViolation | null} */
  const violation = malformed
    ? { rule: "malformed-hook-input", reason: withHookRule("malformed-hook-input", "Hook payload was empty or malformed, so no policy could be applied. Enforcement modes deny by default; retry with a well-formed payload.") }
    : evaluateHook(input, perm);
  if (values.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") appendHookDiagnostic(mode, input, violation, malformed);
  if (malformed) {
    console.error(`pharos-change-contract: ${violation?.reason}`);
    console.log(JSON.stringify(perm ? buildPermissionRequestDenyOutput(violation?.reason ?? "") : buildToolDenyOutput(violation?.reason ?? "", "PreToolUse")));
    process.exitCode = 2;
    return;
  }
  console.log(JSON.stringify(violation ? (perm ? buildPermissionRequestDenyOutput(violation.reason) : buildToolDenyOutput(violation.reason, "PreToolUse")) : {}));
}, { label: "pharos-hook-fast", usage: USAGE });
