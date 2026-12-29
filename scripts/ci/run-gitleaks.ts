#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

export const GITLEAKS_VERSION = "8.30.0";
const GITLEAKS_PINS = {
  "linux-x64": {
    assetSuffix: "linux_x64.tar.gz",
    sha256: "79a3ab579b53f71efd634f3aaf7e04a0fa0cf206b7ed434638d1547a2470a66e",
  },
  "linux-arm64": {
    assetSuffix: "linux_arm64.tar.gz",
    sha256: "b4cbbb6ddf7d1b2a603088cd03a4e3f7ce48ee7fd449b51f7de6ee2906f5fa2f",
  },
  "darwin-arm64": {
    assetSuffix: "darwin_arm64.tar.gz",
    sha256: "b251ab2bcd4cd8ba9e56ff37698c033ebf38582b477d21ebd86586d927cf87e7",
  },
  "darwin-x64": {
    assetSuffix: "darwin_x64.tar.gz",
    sha256: "ca221d012d247080c2f6f61f4b7a83bffa2453806b0c195c795bbe9a8c775ed5",
  },
} as const;
const ZERO_SHA = /^0+$/;
const FALCON_SELF_TEST_PATH =
  "shared/data/safety-score-v9/mechanism-measurements/usdf-falcon/2099-01-01T00-00-00.000Z-a1b2c3d4e5f6-protocol-api.json";

interface GitleaksRunResult {
  status?: number | null;
  error?: unknown;
}

type GitleaksRunner = (binary: string, args: string[], options: Record<string, unknown>) => GitleaksRunResult;

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

interface GitleaksOptions {
  baseRef: string;
  fullHistory: boolean;
  headRef: string;
  lenientPlatform: boolean;
  mode: "tree" | "worktree" | "range" | "range-tree";
  snapshotTrusted?: string;
  policyRoot?: string;
  trustedRoot?: string;
  candidatePolicy: boolean;
  localTrusted: boolean;
  help: boolean;
}

function parseOptions(argv: readonly string[], env: NodeJS.ProcessEnv): GitleaksOptions {
  const { values, tokens } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      range: { type: "boolean" },
      tree: { type: "boolean" },
      worktree: { type: "boolean" },
      "local-trusted": { type: "boolean" },
      base: { type: "string" },
      head: { type: "string" },
      "lenient-platform": { type: "boolean" },
      "snapshot-trusted": { type: "string" },
      "policy-root": { type: "string" },
      "trusted-root": { type: "string" },
      "candidate-policy": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} may only be specified once`);
    seen.add(token.name);
  }
  const modes = ["range", "tree", "worktree", "local-trusted", "snapshot-trusted"].filter((name) => seen.has(name));
  if (modes.length > 1 && !(modes.length === 2 && values.range && values.tree)) {
    throw new Error("Select only one Gitleaks mode (or combine --range --tree)");
  }
  if (!values["local-trusted"] && (seen.has("base") || seen.has("head"))) {
    throw new Error("--base and --head require --local-trusted");
  }
  if (values["local-trusted"] && !values.help) {
    validateLocalTrustedRefs(values.base ?? "", values.head ?? "");
    if (["lenient-platform", "policy-root", "trusted-root", "candidate-policy"].some((name) => seen.has(name))) {
      throw new Error("--local-trusted cannot override or skip trusted policy");
    }
  }
  const mode = values.range && values.tree ? "range-tree" : values.worktree ? "worktree" : values.tree ? "tree" : "range";
  const baseRef = values.base ?? env.GITLEAKS_BASE_REF ?? "origin/main";
  const headRef = values.head ?? env.GITLEAKS_HEAD_REF ?? "HEAD";
  const directory = (value: string | undefined) => {
    if (value === undefined) return undefined;
    if (!value.trim()) throw new Error("Gitleaks directory options require a non-empty directory");
    return resolve(value);
  };
  return {
    baseRef,
    fullHistory: env.GITLEAKS_FULL_HISTORY === "1" || ZERO_SHA.test(baseRef),
    headRef,
    lenientPlatform: values["lenient-platform"] ?? false,
    mode,
    snapshotTrusted: directory(values["snapshot-trusted"]),
    policyRoot: directory(values["policy-root"]),
    trustedRoot: directory(values["trusted-root"]),
    candidatePolicy: values["candidate-policy"] ?? false,
    localTrusted: values["local-trusted"] ?? false,
    help: values.help ?? false,
  };
}

const SCANNER_PATH = "scripts/ci/run-gitleaks.ts";
const POLICY_FILES = [".gitleaks.toml", ".gitleaksignore"];

/**
 * A dependency-free lexical pass over import/re-export statements. Comments and
 * string contents are tokens, never executable syntax. Computed imports and
 * package dependencies fail closed: a trusted snapshot must run without npm.
 */
function localImportSpecifiers(source: string): string[] {
  const tokens: string[] = [];
  let offset = source.startsWith("#!") ? source.indexOf("\n") : 0;
  if (offset === -1) offset = source.length;
  while (offset < source.length) {
    if (/\s/.test(source[offset])) {
      offset += 1;
      continue;
    }
    const start = offset;
    const character = source[offset];
    if (source.startsWith("//", offset)) {
      const end = source.indexOf("\n", offset + 2);
      offset = end === -1 ? source.length : end;
      continue;
    }
    if (source.startsWith("/*", offset)) {
      const end = source.indexOf("*/", offset + 2);
      if (end === -1) throw new Error("Unterminated trusted scanner comment");
      offset = end + 2;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      offset += 1;
      let closed = false;
      while (offset < source.length) {
        if (source[offset] === "\\") {
          offset += 2;
        } else if (source[offset++] === character) {
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error("Unterminated trusted scanner string");
      const token = source.slice(start, offset);
      if (character === "`" && token.includes("${") && /\b(?:import|require)\s*\(/.test(token)) {
        throw new Error("Cannot snapshot imports inside template expressions");
      }
      tokens.push(token);
      continue;
    }
    // Regex literals must not be mistaken for quoted strings or import syntax.
    // At expression-start positions "/" is a regex; otherwise it is division.
    const previous = tokens.at(-1);
    if (character === "/" &&
      (!previous || ["(", "[", "{", "=", ":", ",", ";", "!", "?", "&", "|", "return", "=>"].includes(previous))) {
      offset += 1;
      let inCharacterClass = false;
      let closed = false;
      while (offset < source.length) {
        const next = source[offset++];
        if (next === "\n" || next === "\r") throw new Error("Unterminated trusted scanner regex literal");
        if (next === "\\") {
          offset += 1;
        } else if (next === "[") {
          inCharacterClass = true;
        } else if (next === "]") {
          inCharacterClass = false;
        } else if (next === "/" && !inCharacterClass) {
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error("Unterminated trusted scanner regex literal");
      while (offset < source.length && /[a-z]/.test(source[offset])) offset += 1;
    } else if (/[A-Za-z_$0-9]/.test(character)) {
      offset += 1;
      while (offset < source.length && /[\w$]/.test(source[offset])) offset += 1;
    } else {
      offset += source.startsWith("=>", offset) ? 2 : 1;
    }
    tokens.push(source.slice(start, offset));
  }
  const specifiers: string[] = [];
  const literal = (token: string | undefined) => {
    if (!token || !/^["']/.test(token) || token.includes("\\")) {
      throw new Error("Trusted scanner imports must use unescaped literal specifiers");
    }
    return token.slice(1, -1);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "require" && tokens[index + 1] === "(") {
      if (tokens[index + 3] !== ")") throw new Error("Cannot snapshot computed scanner require");
      specifiers.push(literal(tokens[index + 2]));
    } else if (token === "import" && tokens[index - 1] !== ".") {
      if (tokens[index + 1] === ".") continue; // import.meta
      if (tokens[index + 1] === "(") {
        if (tokens[index + 3] !== ")" && tokens[index + 3] !== ",") {
          throw new Error("Cannot snapshot computed scanner import");
        }
        specifiers.push(literal(tokens[index + 2]));
      } else if (/^["']/.test(tokens[index + 1] ?? "")) {
        specifiers.push(literal(tokens[index + 1]));
      } else {
        while (++index < tokens.length && tokens[index] !== "from" && tokens[index] !== ";") {}
        if (tokens[index] !== "from") throw new Error("Cannot resolve trusted scanner import");
        specifiers.push(literal(tokens[index + 1]));
      }
    } else if (token === "export" && ["*", "{"].includes(tokens[index + 1])) {
      while (++index < tokens.length && tokens[index] !== "from" && tokens[index] !== ";") {}
      if (tokens[index] === "from") specifiers.push(literal(tokens[index + 1]));
    }
  }
  return specifiers;
}

export function collectGitleaksTrustedFiles(repoRoot: string): string[] {
  const root = realpathSync(repoRoot);
  const files = new Set<string>();
  const visit = (path: string) => {
    const absolute = realpathSync(path);
    const name = relative(root, absolute);
    if (isAbsolute(name) || name === ".." || name.startsWith("../")) {
      throw new Error(`Trusted scanner dependency escapes repository: ${path}`);
    }
    if (resolve(path) !== absolute) throw new Error(`Cannot snapshot symlinked scanner dependency: ${path}`);
    if (files.has(name)) return;
    if (!statSync(absolute).isFile()) throw new Error(`Not a scanner file: ${path}`);
    files.add(name);
    for (const specifier of localImportSpecifiers(readFileSync(absolute, "utf8"))) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith(".")) {
        throw new Error(`Cannot snapshot non-local scanner import: ${specifier}`);
      }
      // Node's ESM resolver requires the exact filename, including its extension.
      visit(resolve(dirname(absolute), specifier));
    }
  };
  visit(resolve(root, SCANNER_PATH));
  for (const path of POLICY_FILES) {
    const absolute = resolve(root, path);
    if (!statSync(absolute).isFile()) throw new Error(`Not a policy file: ${path}`);
    files.add(path);
  }
  // Self-test fixture bytes are generated inline, not read from repository files.
  return [...files].sort();
}

export function snapshotGitleaksTrustedInputs(repoRoot: string, destination: string): void {
  const files = collectGitleaksTrustedFiles(repoRoot);
  mkdirSync(destination, { recursive: true });
  for (const path of files) {
    const target = resolve(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(resolve(repoRoot, path), target);
  }
  // Explicit ESM resolution avoids relying on the checkout's package.json.
  writeFileSync(resolve(destination, "package.json"), '{"private":true,"type":"module"}\n');
}

export function gitleaksCandidateMatchesTrusted(repoRoot: string, trustedRoot: string): boolean {
  const candidate = collectGitleaksTrustedFiles(repoRoot);
  const trusted = collectGitleaksTrustedFiles(trustedRoot);
  return candidate.length === trusted.length && candidate.every((path, index) =>
    path === trusted[index] &&
    readFileSync(resolve(repoRoot, path)).equals(readFileSync(resolve(trustedRoot, path))));
}

function validateLocalTrustedRefs(baseSha: string, headSha: string): void {
  if (![baseSha, headSha].every((sha) => /^[0-9a-f]{40}$/.test(sha) && !ZERO_SHA.test(sha))) {
    throw new Error("--local-trusted requires --base and --head as full, non-zero commit SHAs");
  }
}

/** Materialize only the scanner's committed import closure and policy. */
function materializeGitleaksRevision(repoRoot: string, sha: string, destination: string): void {
  const visited = new Set<string>();
  const visit = (path: string, scanner: boolean) => {
    const target = resolve(destination, path);
    const name = relative(destination, target);
    if (isAbsolute(name) || name === ".." || name.startsWith("../")) {
      throw new Error("Scanner dependency escapes its revision snapshot");
    }
    if (visited.has(name)) return;
    visited.add(name);
    const entry = execFileSync("git", ["ls-tree", sha, "--", name], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error("Missing or non-regular scanner input");
    const bytes = execFileSync("git", ["show", `${sha}:${name}`], { cwd: repoRoot, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    if (!scanner) return;
    for (const specifier of localImportSpecifiers(bytes.toString("utf8"))) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith(".")) throw new Error("Scanner snapshot requires dependency-free local imports");
      visit(relative(destination, resolve(dirname(target), specifier)), true);
    }
  };
  visit(SCANNER_PATH, true);
  for (const path of POLICY_FILES) visit(path, false);
  writeFileSync(resolve(destination, "package.json"), '{"private":true,"type":"module"}\n');
}

interface LocalTrustedGitleaksOptions {
  baseSha: string;
  headSha: string;
  mergeSha?: string;
  repoRoot: string;
}

const runGitleaksMode: GitleaksRunner = (binary, args, options) => spawnSync(binary, [
  args[0], "--input-type=module", "--eval",
  // Older trusted CLIs used exit 1 for both setup errors and findings. Calling
  // their existing mode function preserves scans while distinguishing throws.
  // Frozen CLI guards call realpathSync on argv[1]. Node's executable exists
  // and is distinct from the scanner, so only the explicit call runs.
  "import(process.argv[2]).then(({runGitleaks}) => runGitleaks({argv:process.argv.slice(3)}))" +
    ".then(({status}) => { process.exitCode = status; }).catch(() => { process.exitCode = 2; });",
  binary, pathToFileURL(args[1]).href, ...args.slice(2),
], options);

/**
 * CI's security sequence on frozen local commits. The temporary detached scan
 * repository borrows objects read-only (no clone, branch, or worktree creation).
 * Its HEAD is the requested head unless a parity caller supplies mergeSha.
 * The latter additionally includes synthetic merge-resolution lines; range
 * selection and candidate inputs remain frozen to the branch headSha.
 * Each pass runs the revision's own scanner, never the candidate for trusted
 * passes. Scanner output retains the existing --redact contract.
 */
export async function runLocalTrustedGitleaks(
  { baseSha, headSha, mergeSha, repoRoot }: LocalTrustedGitleaksOptions,
  { runScanner = runGitleaksMode }: { runScanner?: GitleaksRunner } = {},
): Promise<{ ok: boolean; exitCode: number; summary: string }> {
  try {
    validateLocalTrustedRefs(baseSha, headSha);
    if (mergeSha !== undefined) validateLocalTrustedRefs(baseSha, mergeSha);
  } catch {
    return { ok: false, exitCode: 2, summary: "Trusted secret scan requires full, non-zero base/head and optional merge commit SHAs." };
  }
  let temporaryRoot: string | undefined;
  let stage = "setup";
  const result = (exitCode: number, summary: string) => ({ ok: exitCode === 0, exitCode, summary });
  try {
    const root = realpathSync(repoRoot);
    for (const sha of [baseSha, headSha, ...(mergeSha ? [mergeSha] : [])]) {
      execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root, stdio: "pipe" });
    }
    temporaryRoot = mkdtempSync(join(tmpdir(), "pharos-trusted-gitleaks-"));
    const baseRoot = join(temporaryRoot, "base");
    const candidateRoot = join(temporaryRoot, "candidate");
    const trustedRoot = join(temporaryRoot, "trusted");
    materializeGitleaksRevision(root, baseSha, baseRoot);
    // Private HEAD/index/refs; read-only alternates avoid copying full history.
    execFileSync("git", ["init", "--quiet", "--bare", join(candidateRoot, ".git")], { stdio: "pipe" });
    execFileSync("git", ["--git-dir", join(candidateRoot, ".git"), "config", "core.bare", "false"], { stdio: "pipe" });
    writeFileSync(join(candidateRoot, ".git/HEAD"), `${mergeSha ?? headSha}\n`);
    const objects = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], {
      cwd: root, encoding: "utf8", stdio: "pipe",
    }).trim();
    writeFileSync(join(candidateRoot, ".git/objects/info/alternates"), `${objects}\n`);
    const env = { ...process.env, GITLEAKS_BASE_REF: baseSha, GITLEAKS_HEAD_REF: headSha, GITLEAKS_FULL_HISTORY: "0" };
    const scan = (scannerRoot: string, args: string[]) => {
      const outcome = runScanner(process.execPath, [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(scannerRoot, SCANNER_PATH), ...args,
      ], { cwd: candidateRoot, env, stdio: "inherit" });
      if (outcome.error || outcome.status == null) return 2;
      return outcome.status === 0 ? 0 : outcome.status === 1 ? 1 : 2;
    };
    stage = "snapshot";
    let status = scan(baseRoot, [`--snapshot-trusted=${trustedRoot}`]);
    if (status !== 0) return result(2, "Trusted secret scan could not snapshot base inputs.");
    stage = "trusted range";
    status = scan(trustedRoot, ["--range", `--policy-root=${trustedRoot}`]);
    if (status !== 0) return result(status, `Trusted secret scan failed at ${stage}.`);
    stage = "trusted merge resolutions";
    status = scan(trustedRoot, ["--tree", `--policy-root=${trustedRoot}`]);
    if (status !== 0) return result(status, `Trusted secret scan failed at ${stage}.`);
    stage = "candidate policy";
    materializeGitleaksRevision(root, headSha, candidateRoot);
    status = scan(candidateRoot, ["--range", "--candidate-policy", `--trusted-root=${trustedRoot}`]);
    return result(status, status === 0 ? "Trusted secret scans and candidate policy check passed." : `Trusted secret scan failed at ${stage}.`);
  } catch {
    // Git errors can include blob contents; never echo raw setup exceptions.
    return result(2, `Trusted secret scan setup failed at ${stage}; verify full local commit history and scanner inputs.`);
  } finally {
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

export function resolveGitleaksPin(platformKey: string): (typeof GITLEAKS_PINS)[keyof typeof GITLEAKS_PINS] | undefined {
  return GITLEAKS_PINS[platformKey as keyof typeof GITLEAKS_PINS];
}

function addedHunkLines(diff: string, combined: boolean): string[] {
  const added: string[] = [];
  let prefixLength = 0;
  for (const line of diff.split(/\r?\n/g)) {
    if (line.startsWith("diff ")) {
      prefixLength = 0;
      continue;
    }
    const hunk = /^(@{2,}) /.exec(line);
    if (hunk) {
      prefixLength = combined ? hunk[1].length - 1 : 1;
      continue;
    }
    if (prefixLength > 0 && line.startsWith("+".repeat(prefixLength))) {
      added.push(line.slice(prefixLength));
    }
  }
  return added;
}

export function buildGitleaksWorktreeInput({
  execFile = execFileSync,
}: { execFile?: (file: string, args: string[], options: { encoding: "utf8" }) => string } = {}): Buffer {
  // Deleted files contribute no added bytes; avoid buffering their full old bodies.
  const diff = execFile("git", ["diff", "--no-ext-diff", "--diff-filter=d", "--unified=0", "HEAD", "--"], { encoding: "utf8" });
  const addedLines = addedHunkLines(diff, false);
  const untracked = execFile("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split(/\r?\n/g)
    .map((line) => line.trim())
    .filter(Boolean);
  const chunks = [Buffer.from(`${addedLines.join("\n")}\n`)];
  for (const path of untracked) {
    try {
      chunks.push(Buffer.from(`\nFILE:${path}\n`), readFileSync(resolve(process.cwd(), path)), Buffer.from("\n"));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return Buffer.concat(chunks);
}

interface MergeResolution { path: string; lines: string[] }

// All merges in history print 17 MB. Larger output throws, so an unread merge fails the scan.
const MAX_MERGE_BYTES = 256 * 1024 * 1024;

/**
 * Lines merge commits introduce relative to *both* parents — i.e. content that
 * came from the conflict resolution rather than from either side's
 * already-scanned history. Combined diff prefixes those lines with `++`. The
 * checked-out HEAD contributes its own resolution lines, and every merge
 * commit inside the requested range is enumerated the same way: the range scan
 * uses `--no-merges`, and a resolution-only line from an earlier merge is
 * already present in the PR-head parent by the time the checked-out merge is
 * diffed, so HEAD alone cannot see it. A file Git calls binary has no lines in
 * a combined diff, so its whole result is returned.
 */
export function collectGitleaksMergeResolutions({
  baseRef = "origin/main",
  execFile = execFileSync,
  fullHistory = false,
  headRef = "HEAD",
}: {
  baseRef?: string;
  execFile?: (file: string, args: string[], options: { encoding: "utf8"; input?: string; maxBuffer?: number }) => string;
  fullHistory?: boolean;
  headRef?: string;
} = {}): MergeResolution[] {
  const parents = execFile("git", ["rev-list", "--parents", "-n", "1", "HEAD"], { encoding: "utf8" }).trim().split(/\s+/g);
  const merges = execFile("git", ["rev-list", "--merges", fullHistory ? "--all" : `${baseRef}..${headRef}`], { encoding: "utf8" });
  const commits = new Set([...(parents.length >= 3 ? [parents[0]] : []), ...merges.trim().split(/\n+/g).filter(Boolean)]);
  if (commits.size === 0) return [];
  const combined = execFile("git", ["diff-tree", "--stdin", "--cc", "--full-index", "--no-color", "-r"], {
    encoding: "utf8", input: `${[...commits].join("\n")}\n`, maxBuffer: MAX_MERGE_BYTES,
  });
  return combined.split(/^(?=diff )/m).flatMap((diff) => {
    const binary = /^Binary files differ$/m.test(diff) ? /^index .*\.\.([0-9a-f]+)$/m.exec(diff)![1] : null;
    const lines = binary && !ZERO_SHA.test(binary)
      // Without NUL bytes, UTF-16 text reads as plain text too.
      ? execFile("git", ["cat-file", "blob", binary], { encoding: "utf8", maxBuffer: MAX_MERGE_BYTES }).replaceAll("\0", "").split("\n")
      : addedHunkLines(diff, true);
    // Git quotes unusual paths. Such a path stays as printed, matches no allowance and is scanned without one.
    return lines.length > 0 ? [{ path: /^diff --(?:cc|combined) (.*)$/m.exec(diff)?.[1] ?? "", lines }] : [];
  });
}

/**
 * Scans each resolution under its repository path, so the reviewed path allowances apply as in the range scan.
 * A synthetic key on the last line proves that Gitleaks read the file to its end. Files without that proof (paths
 * the default rules skip, or an unreadable report) are returned, and the caller scans them without a path, after an
 * empty line, because Gitleaks skips input that starts like a PDF or archive.
 */
function scanNamedMergeResolutions(
  binaryPath: string,
  resolutions: readonly MergeResolution[],
  policyRoot: string | undefined,
  runBinary: GitleaksRunner,
): { status: number; unproven: MergeResolution[] } {
  if (resolutions.length === 0) return { status: 0, unproven: [] };
  const scanRoot = realpathSync(mkdtempSync(join(tmpdir(), "pharos-gitleaks-merge-")));
  try {
    // One directory per resolution: two merges can resolve the same path.
    const files = resolutions.map(({ path, lines }, index) => {
      const file = resolve(scanRoot, "files", String(index), path);
      if (relative(resolve(scanRoot, "files", String(index)), file) !== path || path === "") return null;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${lines.join("\n")}\naws_access_key_id = "${["AKIA", "Q7M2V3N4P6R2S3T5"].join("")}"\n`);
      return file;
    });
    const report = resolve(scanRoot, "report.json");
    const result = runBinary(binaryPath, [
      // The synthetic keys are findings too, so its own "leaks found" line would mislead.
      "detect", "--no-git", "--no-banner", "--redact", "--log-level=error", "--exit-code", "1",
      `--config=${resolve(policyRoot ?? process.cwd(), ".gitleaks.toml")}`, "--gitleaks-ignore-path=/dev/null",
      "--report-format=json", `--report-path=${report}`, `--source=${resolve(scanRoot, "files")}`,
    ], { stdio: "inherit" });
    if (result.error || result.status !== 1 || !existsSync(report)) return { status: 0, unproven: [...resolutions] };
    const findings: { File: string; StartLine: number; RuleID: string }[] = JSON.parse(readFileSync(report, "utf8")) ?? [];
    let status = 0;
    const proven = new Set<string>();
    const indexes = new Map(files.map((file, index) => [file, index]));
    for (const { File, StartLine, RuleID } of findings) {
      const index = indexes.get(resolve(scanRoot, "files", File)) ?? -1;
      if (StartLine === (resolutions[index]?.lines.length ?? NaN) + 1) {
        if (RuleID === "aws-access-token") proven.add(files[index]!);
        continue;
      }
      status = 1;
      console.error(`[gitleaks] merge resolution finding: ${resolutions[index]?.path ?? File} line ${StartLine} (${RuleID})`);
    }
    return { status, unproven: resolutions.filter((_, index) => !files[index] || !proven.has(files[index])) };
  } finally {
    rmSync(scanRoot, { recursive: true, force: true });
  }
}

const GZIP_PATHS = [":(glob)**/*.gz"];
const MAX_GZIP_SCAN_BYTES = 64 * 1024 * 1024;

function scanDecodedGzipChanges(
  binaryPath: string,
  mode: "range" | "tree" | "worktree",
  { baseRef, headRef, fullHistory, policyRoot }: GitleaksOptions,
  runBinary: GitleaksRunner,
): number {
  const cwd = realpathSync(process.cwd());
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, stdio: "pipe", maxBuffer: MAX_GZIP_SCAN_BYTES,
  });
  const blobs = new Map<string, { path: string; oid?: string }>();
  if (mode === "worktree") {
    const paths = [
      ...git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=AMT", "HEAD", "--", ...GZIP_PATHS).toString().split("\0"),
      ...git("ls-files", "--others", "--exclude-standard", "-z", "--", ...GZIP_PATHS).toString().split("\0"),
    ];
    for (const path of paths) if (path) blobs.set(path, { path });
  } else {
    const log = (...refs: string[]) => git(
      "log", "--format=", "--raw", "-z", "--root", "--no-renames", "--no-abbrev", "--full-history",
      ...refs, "--", ...GZIP_PATHS,
    ).toString();
    const range = `${baseRef}..${headRef}`;
    const changes = fullHistory
      ? log("--diff-merges=combined", "--all", "HEAD")
      : mode === "tree"
        ? log("--merges", "--diff-merges=combined", "--end-of-options", range)
          + log("--merges", "--diff-merges=combined", "HEAD^!")
        : log("--no-merges", "--end-of-options", range);
    const records = changes.split("\0");
    for (let index = 0; index < records.length - 1; index += 2) {
      // Raw Git records end in the result object ID and status, including merges.
      const oid = records[index].split(" ").at(-2);
      const path = records[index + 1];
      if (!oid || !/^[0-9a-f]+$/.test(oid) || !path) throw new Error("Invalid gzip Git change record");
      if (!ZERO_SHA.test(oid)) blobs.set(`${oid}:${path}`, { path, oid });
    }
  }
  if (blobs.size === 0) return 0;

  // Group blobs with distinct logical paths into one scan root per batch so
  // `.gitleaks.toml` path allowlists match exact repo-relative paths while
  // avoiding one Gitleaks subprocess per archive.
  const batches: Array<Map<string, { path: string; oid?: string }>> = [];
  for (const blob of blobs.values()) {
    let batch = batches.find((candidate) => !candidate.has(blob.path));
    if (!batch) {
      batch = new Map();
      batches.push(batch);
    }
    batch.set(blob.path, blob);
  }

  const config = resolve(policyRoot ?? cwd, ".gitleaks.toml");
  for (const batch of batches) {
    const scanRoot = mkdtempSync(join(tmpdir(), "pharos-gitleaks-gzip-"));
    try {
      for (const { path, oid } of batch.values()) {
        const logicalPath = path.slice(0, -3);
        const decodedPath = resolve(scanRoot, logicalPath);
        if (!logicalPath || logicalPath.endsWith("/") || relative(scanRoot, decodedPath) !== logicalPath) {
          throw new Error("Invalid gzip fixture path");
        }
        const sourcePath = resolve(cwd, path);
        let bytes: Buffer;
        try {
          if (!oid && (realpathSync(sourcePath) !== sourcePath || !statSync(sourcePath).isFile())) {
            throw new Error("Non-regular gzip fixture");
          }
          bytes = gunzipSync(oid ? git("cat-file", "blob", oid) : readFileSync(sourcePath), {
            maxOutputLength: MAX_GZIP_SCAN_BYTES,
          });
        } catch {
          throw new Error(`Could not decode gzip fixture: ${path}`);
        }
        mkdirSync(dirname(decodedPath), { recursive: true });
        writeFileSync(decodedPath, bytes);
      }
      const result = runBinary(binaryPath, [
        "detect", "--no-git", "--no-banner", "--redact", "--verbose", "--exit-code", "1",
        `--config=${config}`, "--gitleaks-ignore-path=/dev/null", `--source=${scanRoot}`,
      ], { stdio: "inherit" });
      if (result.error || result.status !== 0) return result.status || 1;
    } finally {
      rmSync(scanRoot, { recursive: true, force: true });
    }
  }
  return 0;
}

export async function ensurePinnedGitleaks({
  cacheRoot = resolve(process.cwd(), ".cache/gitleaks"),
  fetchImpl = fetch,
  execFile = execFileSync,
  platformKey = `${platform()}-${arch()}`,
}: {
  cacheRoot?: string;
  fetchImpl?: typeof fetch;
  execFile?: (file: string, args: string[], options: { stdio: "ignore" }) => unknown;
  platformKey?: string;
} = {}): Promise<string> {
  const pin = resolveGitleaksPin(platformKey);
  if (!pin) throw new Error(`No pinned Gitleaks binary for ${platformKey.replace("-", "/")}`);

  const versionDir = resolve(cacheRoot, `${GITLEAKS_VERSION}-${platformKey}`);
  const binaryPath = resolve(versionDir, "gitleaks");
  const markerPath = resolve(versionDir, "verified.json");
  if (existsSync(binaryPath) && existsSync(markerPath)) {
    try {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      if (
        marker.tarballSha256 === pin.sha256 &&
        marker.binarySha256 === sha256File(binaryPath)
      ) {
        return binaryPath;
      }
    } catch {
    }
  }

  mkdirSync(versionDir, { recursive: true });
  const tempDir = resolve(versionDir, `.install-${process.pid}-${Date.now()}`);
  const tarballPath = resolve(tempDir, "gitleaks.tar.gz");
  mkdirSync(tempDir, { recursive: true });
  try {
    const url = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${pin.assetSuffix}`;
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`download returned HTTP ${response.status}`);
    writeFileSync(tarballPath, Buffer.from(await response.arrayBuffer()));
    const actualSha = sha256File(tarballPath);
    if (actualSha !== pin.sha256) {
      throw new Error(`tarball checksum mismatch: expected ${pin.sha256}, received ${actualSha}`);
    }

    execFile("tar", ["-xzf", tarballPath, "-C", tempDir, "gitleaks"], { stdio: "ignore" });
    const extractedBinary = resolve(tempDir, "gitleaks");
    chmodSync(extractedBinary, 0o755);
    renameSync(extractedBinary, binaryPath);
    writeFileSync(
      markerPath,
      `${JSON.stringify(
        {
          binarySha256: sha256File(binaryPath),
          tarballSha256: pin.sha256,
          version: GITLEAKS_VERSION,
        },
        null,
        2,
      )}\n`,
    );
    return binaryPath;
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
}

export function runGitleaksConfigSelfTest(
  binaryPath: string,
  { runBinary = spawnSync, policyRoot = process.cwd() }: { runBinary?: GitleaksRunner; policyRoot?: string } = {},
): void {
  const root = mkdtempSync(join(tmpdir(), "pharos-gitleaks-self-test-"));
  const configPath = resolve(policyRoot, ".gitleaks.toml");

  try {
    const falconLabel = ["ARIA", "B71VABWJ", "T8GB"].join("_");
    const credential = ["A1b2C3d4E5f6G7h8", "I9j0K1l2M3n4O5p6"].join("");
    const syntheticApiKey = ["ph_live_0123456789abcdef_", "abcdefghijklmnopqrstuvwxyzABCDEF"].join("");
    // Not an alphabet run: Gitleaks' default stopwords include "abcdefghijklmnopqrstuvwxyz",
    // which would silently allowlist a token whose body spells the alphabet.
    const unreviewedApiKey = ["ph_live_9f8e7d6c5b4a3210_", "Q7mK2xR9pL4vN8tB3wZ6yH1cJ5dF0gSe"].join("");
    const solanaMint = ["Cfuy5T6osdazUeLego5LF", "ycBQebm9PP3H7VNdCndXXEN"].join("");
    const gitbookUuid = ["54e9714e-c65f-4b0c", "-8bcf-c7869956dd20"].join("");
    const legacyUsdvPool = ["DmXXwEcK2c7fuVoW6TBzF5", "UDByhuQBHZS1qHnwprvHFH"].join("");
    const spikoAuthority = ["GhRFGntEPkDi3ass8HYPqd", "qWMZQ4F4hs8a3QfNtT622h"].join("");
    const midasProspectusUuid = ["d80ceabb-07a6-4dc4", "-9020-70ec86b4f42f"].join("");
    const midasMtbillFinalTermsUuid = ["bf215cdc-f549-474d", "-8ca9-5a1810fabeb8"].join("");
    const ondoUsdyDailyArchiveRlkey = ["nik1v5slekrzx5", "fbi0zan5sk3"].join("");
    const apyxAttestationUuid = ["0386fd1d-2316-4320", "-b799-96ec6c4e827e"].join("");
    const matrixdockUuids = [
      ["3cad87ae-7846-4bfe", "-ba2e-411fbf166f60"].join(""),
      ["cad709b6-47f1-427d", "-ad14-443fa5cd76e1"].join(""),
      ["d5a97752-ca3b-46d3", "-9077-16ac2bc11ee8"].join(""),
    ];
    const gldtLeg = ["gldt-reverse", "swap-to-specific-gld-nft"].join("-");
    const evidenceGapPath = "shared/data/safety-score-v9/evidence-gap-classifications-v1.json";
    const researchUuids = [
      ["34ae6ee1-5f94-4ce9", "-87e8-c98bcec11762"].join(""),
      ["19d915b4-356f-4abd", "-a4b2-d331515adc22"].join(""),
      ["79d5fd49-deae-41b4", "-a809-9e1afaa02f32"].join(""),
      ["7a7a500e-1321-4e9d", "-8046-46ae8199e244"].join(""),
      ["9bfe7105-c648-406b", "-b51c-b9c4431bc335"].join(""),
    ];
    const researchGldtMatches = [
      ["gldt-gold-dao", "df16e419ba0"].join("-"),
      ["gldt-gold-dao", "8e6db88665b"].join("-"),
      ["gldt-gold-dao", "4d85e1c0e1b"].join("-"),
      ["gldt-gold-dao", "3892111dfe4"].join("-"),
      ["gldt-launches", "as-the-worl"].join("-"),
      ["gldt-gold-dao", "exit-capaci"].join("-"),
      ["gldt-gold-dao", "exit-access"].join("-"),
      ["gldt-gold-dao", "exit-holder"].join("-"),
    ];
    const chfsafoContract = ["CAJD2IBSP7VO2VYJQUYJSOGP", "JINTUYV7MQITINXVPTIH3CCLCUENNMW4"].join("");
    const usdaCardanoIdentifier = ["fe7c786ab321f41c654ef6c1af7b3250", "a613c24e4213e0425a7ae45655534441"].join("");
    const usdmCardanoIdentifier = ["c48cbb3d5e57ed56e276bc45f99ab39abe94", "e6cd7ac39fb402da47ad0014df105553444d"].join("");
    const auddStellarIssuer = ["AUDD-GDC7X2MXTYSAKUUGAIQ7J7RPEIM7G", "XSAIWFYWWH4GLNFECQVJJLB2EEU"].join("");
    const djedCardanoIdentifier = ["8db269c3ec630e06ae29f74bc39edd1f87c819f1", "056206e879a1cd61446a65644d6963726f555344"].join("");
    // Dual-pathed during the pre-sharding transition: every legacy monolith entry
    // stays verified on transfer-review-overlays-v1.json AND on its own shard.
    const transferMonolithAndShardIdentifiers: readonly (readonly [string, string])[] = [
      ["usda-anzens", usdaCardanoIdentifier],
      ["usdm-moneta", usdmCardanoIdentifier],
      ["chfsafo-spiko", ["0x06723dcb428eddb160c5adfc2d0a5e5", "adc184bf6a7298780c3cbf3fa764f709b"].join("")],
      ["chfsafo-spiko", chfsafoContract],
      ["kgst-kyrgyz-som", ["TN3cfcFhLrdNZhMdHZ", "VZ4z2XFWb7uB9CXg"].join("")],
      ["wsrusd-reservoir", ["7bxM8cRFZpzonzZtzmrcW", "HNX1dijrEVU4VkjjtVyBmqE"].join("")],
      ["audd-novatti", auddStellarIssuer],
      ["dusd-standx", ["DUSDt4AeLZHWYmcXnVGYdg", "AzjtzU5mXUVnTMdnSzAttM"].join("")],
    ];
    const transferShardOnlyIdentifiers: readonly (readonly [string, string])[] = [
      ["brsrv-blackrock", ["9rX4yuAirQkm5JC26v3oSf", "GencsxwjB8kkmgf2dwWe9N"].join("")],
      ["chfsafo-spiko", ["6Gst8o3L5uNtkUvhEg23Hp", "DLpYRdNQTgdn1Bc7jnCM5c"].join("")],
      ["djed-coti", djedCardanoIdentifier],
      ["fusd-freedom-dollar", ["86143388bd056a8f0bab669f78f14873", "fac8e2dd8d57898cdb725a2d5e2e4f8f"].join("")],
      ["gldon-ondo", ["hWfiw4mcxT8rnNFkk6fsC", "QSxoxgZ9yVhB6tyeVcondo"].join("")],
      ["hyusd-hylo", ["5YMkXAYccHSGnHn9nob9xE", "vv6Pvka9DZWH7nTbotTu9E"].join("")],
      ["iusd-indigo-protocol", ["f66d78b4a3cb3d37afa0ec36461e51ec", "bde00f26c8f0a68f94b6988069555344"].join("")],
      ["iusd-initia", ["0x6c69733a9e722f3660afb524f89fce9", "57801fa7e4408b8ef8fe89db9627b570e"].join("")],
      ["jupusd-jupiter", ["JuprjznTrTSp2UFa3ZBUF", "gwdAmtZCq4MQCwysN55USD"].join("")],
      ["silk-shade-protocol", "secret1fl449muk5yq8dlad7a22nje4p5d2pnsgymhjfd"],
      ["uscc-superstate", ["BTRR3sj1Bn2ZjuemgbeQ6S", "Ctf84iXS81CS7UDTSxUCaK"].join("")],
      ["usdcx-movement", ["0xba11833544a2f99eec743f41a228ca6", "ffa7f13c3b6b04681d5a79a8b75ff225e"].join("")],
      ["usdd-tron-dao-reserve", ["TXDk8mbtRbXeYuMNS", "83CfKPaYYT8XWv9Hz"].join("")],
      ["usde-ethena", ["DEkqHyPN7GMRJ5cArtQFAW", "efqbZb33Hyf6s5iCwjEonT"].join("")],
      ["usdh-hubble", ["USDH1SM1ojwWUga67PGrg", "FWUHibbjqMvuMaDkRJTgkX"].join("")],
      ["usdu-unitas", ["9ckR7pPPvyPadACDTzLwK2", "ZAEeUJ3qGSnzPs8bVaHrSy"].join("")],
      ["usdv-solomon", ["Ex5DaKYMCN6QWFA4n67TmM", "wsH8MJV68RX6YXTmVM532C"].join("")],
      ["usdxl-last", ["0xf448c3cad413cdf", "0feb1746d7b057967"].join("")],
      ["weusd-picwe", ["0xad8a8c8c15e11ea5ccefae1808d4c37", "dd3888e3545febf5a928215b73bf3c4b0"].join("")],
      ["weusd-picwe", ["0xf39c2674014dc3b3af9fd77f31ac69a", "a9398d8031f2c13a73fccbaca65641ff6"].join("")],
      ["zarsc-supercoin", ["5ekaHEqpRUXH4RoZVRMErd", "JE74bibWAzihMtPcjKyceQ"].join("")],
      ["zaru-blocktower", ["2WvREMqcoxtGuKTyyuzVMH", "7xDkeH8mY6phduvUofPRXN"].join("")],
    ];
    const fraxUsdbSolanaMint = ["ENL66PGy8d8j5KNqLtCcg4", "uidDUac5ibt45wbjH9REzB"].join("");
    const corpusInitiaKeyBytes = [
      ["gHjPn+5Q4VBpQC6dHZ23Cy", "j8DVGX156KK0HireQy7+8="].join(""),
      ["7Urt5EvXANbWFDogOy6S4I", "detpSZmZJ8tERdrfuVAqY="].join(""),
    ];
    const corpusAptosEncryptionKey = [
      "608ed036c81c8b1d6fc2f1a7caaeaa15cc85e2b4ea66895963093a82e14db329",
      "1bc38864d75dfc2f8c4446105827b7b8f610b7d97992a2a3180ad6d46cc575e6",
      "5c66aa1b9702f50ac6c754b8b948721ebbff4098d8318eb2a80a1f1dd00091aa",
      "4f60a89a160bf8a10a609037f0329c2aeaed1f7ddaff845a524c62113aa1e49c",
      "376b6a5a6326e6f589bcd2a2384b938a160f186835068839d4d041edd7a8df1c",
      "400b6f506f2f07b27f387353de651b87e6f990afb9c2cfc5ba41affb5cef9e8d113b",
    ].join("");
    const corpusTezosUusdPrefix = ["KT1XRPEPXbZK", "25r3Htzp2o1x7"].join("");
    const laneId = ["uniswap-v4", "onchain"].join("-");
    const solanaUsdcInputMint = ["EPjFWdd5AufqSSqeM2qN1", "xzybapC8G4wEGGkZwyTDt1v"].join("");
    const uniXautPair = [
      "UNI0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      "XAUT0x68749665ff8d2d112fa859aa293f07a622782f38",
    ].join("/");
    const supplyAttributionSlotKey = ["v9Supply", "AttributionOffset"].join("");
    const incidentPaths = [
      "shared/data/safety-score-v9/incident-reviews-v1.json",
      "shared/data/safety-score-v9/incident-reviews/gldt-gold-dao.json",
      "shared/data/safety-score-v9/incident-runtime-v1.generated.json",
    ];
    const incidentGldtReviewIds = [
      ["gldt-gold-dao", "7f0731318938db09dc91"],
      ["gldt-gold-dao", "db9cc9d0b6d77024b415"],
      ["gldt-gold-dao", "fe4353c1cde590220a54"],
    ].map((parts) => `i18uktblb-${parts.join("-")}-20261011`);
    const incidentControlKeys = [
      `bridge-meta:eurot-token-teknoloji:${["c4d94e69af", "7b57c052ce"].join("")}`,
      `bridge-meta:tgbp-tokenised:${["8564a2ec79", "9484aab123"].join("")}`,
    ];
    // The legacy single-file ledger (both locations), compacted base 0000, and append segments share every ledger allowlist.
    const ledgerPaths = [
      ".github/artifacts/safety-score-missing-data-reviewed-ledger.json",
      ".github/workflows/artifacts/safety-score-missing-data-reviewed-ledger.json",
      ".github/artifacts/safety-score-missing-data-reviewed-ledger/0000.json",
      ".github/artifacts/safety-score-missing-data-reviewed-ledger/0001.json",
    ];
    const publicControls = [
      {
        path: "scripts/lib/script-catalog-manifest.mjs",
        value: { "check:cloudflare-account-state": ["CLOUDFLARE_ACCOUNT", "STATE_DRIFT_API_TOKEN"].join("_") },
      },
      {
        path: "shared/data/safety-score-v9/mechanism-review-overlays/susdat-saturn.json",
        value: { url: `https://3131394583-files.gitbook.io/a.pdf?alt=media&token=${["1249bd80-ea7f-4447", "-a7f3-ba2b5e21fd9d"].join("")}` },
      },
      // Keep unrelated credentials detectable in every scheduleKey owner.
      ...[
        "shared/lib/cron-jobs.ts",
        "shared/lib/__tests__/cron-jobs.test.ts",
        "scripts/ci/check-cron-connection-budget.test.ts",
      ].map((path) => ({ path, value: { scheduleKey: "quarterHourly" } })),
      {
        path: "src/lib/case-studies/buidl-tokenized-tbill-2025.json",
        value: { metaDescription: [
          "BUIDL is the tokenized T-bill survivor",
          ": BlackRock/Securitize fund structure, $1 NAV discipline, controlled access, and collateral that stayed boring.",
        ].join("") },
      },
      {
        path: "worker/src/cron/mint-burn/retention.ts",
        value: { query: ["WHERE state.config_key = ", "frontier.column3"].join("") },
      },
      {
        path: "worker/src/cron/mint-burn/retention.ts",
        value: { query: ["LEFT JOIN mint_burn_sync_state state ON state.config_key = ", "frontier.column3"].join("") },
      },
      {
        path: "scripts/maintenance/run-worker-smoke.mjs",
        // SAFETY: The scanner control interpolates a fixed slot-key literal, not external input; preserve its fixture value.
        value: { query: `SELECT state FROM cron_slot_executions WHERE slot_key = '${supplyAttributionSlotKey}'` },
      },
      {
        path: "worker/src/lib/__tests__/v9-slot-window.test.ts",
        value: { currentSlotKey: supplyAttributionSlotKey },
      },
      {
        path: "worker/src/lib/__tests__/fixtures/usdv-jupiter-quotes.json",
        value: { ammKey: legacyUsdvPool },
      },
      {
        path: "shared/data/stablecoins/domains/risk-review/usdh-hubble.json",
        value: { key: `kamino-ktoken:${solanaMint}` },
      },
      {
        path: "shared/data/stablecoins/coins/xaum-matrixdock.json",
        value: { url: `https://2505056629-files.gitbook.io/a.pdf?alt=media&token=${gitbookUuid}` },
      },
      ...["safo-spiko-usd", "ustbl-spiko", "eursafo-spiko"].map((id) => ({
        path: `shared/data/stablecoins/domains/mint-authority/${id}.json`,
        value: { key: `solana:key:${spikoAuthority}` },
      })),
      ...[
        "shared/data/stablecoins/coins/mhyper-midas.json",
        "shared/data/stablecoins/domains/compliance/mtbill-midas.json",
        evidenceGapPath,
        ...ledgerPaths,
      ].map((path) => ({
        path,
        value: { url: `https://3475141875-files.gitbook.io/a.pdf?alt=media&token=${midasProspectusUuid}` },
      })),
      ...[evidenceGapPath, ...ledgerPaths].map((path) => ({
        path,
        value: { url: `https://3475141875-files.gitbook.io/a.pdf?alt=media&token=${midasMtbillFinalTermsUuid}` },
      })),
      ...[
        "shared/data/safety-score-v9/reserve-bound-facts-v1.json",
        "shared/data/safety-score-v9/reserve-bound-facts/usdy-ondo-finance.json",
        ...ledgerPaths,
      ].map((path) => ({
        path,
        value: { url: `https://www.dropbox.com/scl/fo/a/b?rlkey=${ondoUsdyDailyArchiveRlkey}` },
      })),
      ...[
        "shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json",
        "shared/data/safety-score-v9/incident-runtime-v1.generated.json",
        "shared/data/safety-score-v9/incident-review-key-migration-v1.generated.json",
      ].map((path) => ({
        path,
        value: { routeIds: ["susds-base-l1-token-bridge", "susds-base-l2-governance-relay"] },
      })),
      {
        path: "shared/data/safety-score-v9/incident-review-key-migration-v1.generated.json",
        value: {
          controlKeys: [
            ["gldt", "gold", "dao", "0123456789a"].join("-"),
            ["mint", "token"].join("-") + ":" + ["0123456789", "abcdef0123"].join(""),
          ],
        },
      },
      {
        path: "shared/data/stablecoins/domains/reserves/apyusd-apyx.json",
        value: { url: `https://1731598137-files.gitbook.io/a.pdf?alt=media&token=${apyxAttestationUuid}` },
      },
      ...matrixdockUuids.map((uuid) => ({
        path: "shared/lib/redemption-backstop-configs/offchain-issuer/commodity.ts",
        value: { url: `https://2505056629-files.gitbook.io/a.pdf?alt=media&token=${uuid}` },
      })),
      {
        path: "shared/lib/redemption-backstop-configs/offchain-issuer/commodity.ts",
        value: { leg: gldtLeg },
      },
      ...ledgerPaths.map((path) => ({
        path,
        value: { evidence: `token0/token1 -> ${uniXautPair}; getReserves0x0902f1ac` },
      })),
      ...researchUuids.map((uuid) => ({
        path: evidenceGapPath,
        value: { url: `https://files.gitbook.com/a.pdf?alt=media&token=${uuid}` },
      })),
      {
        path: evidenceGapPath,
        value: { url: `https://files.gitbook.com/a.pdf?alt=media&token=${["168abe3d-0650-454c", "-bfa5-592b7c08ad83"].join("")}` },
      },
      {
        path: evidenceGapPath,
        value: { componentKey: `control:mint-meta:krusdc-keyrock:${["fe24dc6831", "77afe51d19"].join("")}` },
      },
      ...["raydium-wave4-simulation", "solana-clmm-wave4-pinned"].map((fixture) => ({
        path: `worker/src/cron/dex-liquidity/__tests__/fixtures/${fixture}.json`,
        value: { tokenMintIn: solanaUsdcInputMint },
      })),
      {
        path: "shared/data/stablecoins/domains/risk-review/feusd-felix.json",
        value: { coreTokenId: ["0x88102bea0bbad5f3", "01f6e9e4dacdf979"].join("") },
      },
      {
        path: "shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json",
        value: { description: `Token runtime keccak256=${["0x511f4a291580f38c1482a112c65ac6fcc", "455169f9739e90e68713b41958e5d22"].join("")}; wrapper runtime unchanged.` },
      },
      ...researchGldtMatches.map((match) => ({
        path: evidenceGapPath,
        value: { id: `uw-${match}` },
      })),
      ...[
        "shared/data/stablecoins/domains/reserves/stbt-matrixdock.json",
        "shared/data/safety-score-v9/transfer-review-overlays/stbt-matrixdock.json",
      ].map((path) => ({
        path,
        value: { url: `https://2505056629-files.gitbook.io/a.pdf?alt=media&token=${researchUuids[2]}` },
      })),
      ...transferMonolithAndShardIdentifiers.flatMap(([id, identifier]) => [
        {
          path: "shared/data/safety-score-v9/transfer-review-overlays-v1.json",
          value: { contractOrTokenId: identifier },
        },
        {
          path: `shared/data/safety-score-v9/transfer-review-overlays/${id}.json`,
          value: { contractOrTokenId: identifier },
        },
      ]),
      ...transferShardOnlyIdentifiers.map(([id, identifier]) => ({
        path: `shared/data/safety-score-v9/transfer-review-overlays/${id}.json`,
        value: { contractOrTokenId: identifier },
      })),
      ...incidentPaths.flatMap((path) => [
        ...incidentGldtReviewIds.map((reviewId) => ({ path, value: { reviewId } })),
        ...incidentControlKeys.map((controlKey) => ({ path, value: { controlKey } })),
      ]),
      ...[
        ["no exact USDX ICS20 control incident. Osmosis AMM/Levana,Axelar Sec", "ret,Nomic/Gravity and USDX peg issues"],
        ["Official guide names exact EURC.e tok", "en, StargateOFT7753 and TokenMessaging19ff."],
        ["systemf1 calls transfer on linked FEUSD tok", "en, releasing154.05452047 feUSD to recipient."],
      ].map((parts) => ({ path: incidentPaths[0], value: { finding: parts.join("") } })),
      ...ledgerPaths.flatMap((path) => [
        { path, value: { url: `https://2505056629-files.gitbook.io/a.pdf?alt=media&token=${gitbookUuid}` } },
        { path, value: { url: `https://3131394583-files.gitbook.io/a.pdf?alt=media&token=${researchUuids[1]}` } },
        { path, value: { rationale: ["Token ", "Terms: funding/basis/leverage"].join("") } },
        { path, value: { rationale: `Residual keys: bridge-meta:idrt-rupiah-token:${["f8213d7cc2", "61751b055f"].join("")}. Proposed fragment only.` } },
        { path, value: { rationale: `Residual U keys: ${["1ef645130f", "da84cf9841"].join("")}; no confirmed incident.` } },
        ...["senpyusdprimev2-sentora", "senrlusdv2-sentora"].map((id) => ({ path, value: { claimGroupId: `ACCESS_REVIEW:${id}` } })),
      ]),
      {
        path: "worker/src/cron/dex-discovery/__tests__/crawl-soroban-pools.test.ts",
        value: { CHFSAFO_TOKEN: chfsafoContract },
      },
      {
        path: "worker/src/cron/reserve-adapters/__tests__/fixtures/frax-balance-sheet.json",
        value: { tokenAddress: fraxUsdbSolanaMint },
      },
      ...corpusInitiaKeyBytes.map((keyBytes) => ({
        path: "worker/src/cron/reserve-adapters/__tests__/fixtures/corpus-wire-captures.json",
        value: { key_bytes: keyBytes },
      })),
      {
        path: "worker/src/cron/reserve-adapters/__tests__/fixtures/corpus-wire-captures.json",
        value: { encryption_key: corpusAptosEncryptionKey },
      },
      {
        path: "worker/src/cron/reserve-adapters/__tests__/fixtures/corpus-wire-captures.json",
        value: { token_contract: corpusTezosUusdPrefix },
      },
      {
        path: "shared/lib/pricing-source-registry-market-feeds.ts",
        value: { key: laneId },
      },
      {
        path: "worker/src/api/__tests__/api-keys.test.ts",
        value: { token: syntheticApiKey },
      },
    ];
    // Reviewed values stay detectable off their pinned paths: the historical
    // workflows/ location admits only the legacy single file, never a segment,
    // and transfer-review shard exceptions never cross into sibling or unlisted shards.
    const unpinnedControls = new Set<{ path: string; value: Record<string, unknown> }>([
      {
        path: ".github/workflows/artifacts/safety-score-missing-data-reviewed-ledger/0001.json",
        value: { url: `https://2505056629-files.gitbook.io/a.pdf?alt=media&token=${gitbookUuid}` },
      },
      {
        path: "shared/data/safety-score-v9/transfer-review-overlays/brsrv-blackrock.json",
        value: { contractOrTokenId: djedCardanoIdentifier },
      },
      {
        path: "shared/data/safety-score-v9/transfer-review-overlays/usdm-moneta.json",
        value: { contractOrTokenId: usdaCardanoIdentifier },
      },
      {
        path: "shared/data/safety-score-v9/transfer-review-overlays/usdt-tether.json",
        value: { contractOrTokenId: auddStellarIssuer },
      },
    ]);
    const awsKey = ["AKIA", "Q7M2V3N4P6R2S3T5"].join("");
    // Multiple controls share a path. Keep each on its own line so report
    // assertions address every original fixture, not merely the file as a whole.
    const falconControl = { path: FALCON_SELF_TEST_PATH, value: { key: falconLabel } };
    for (const group of ["public", "aws", "generic", "pharos"] as const) {
      const controls = [...(group === "aws" ? publicControls : [falconControl, ...publicControls]), ...unpinnedControls];
      const scanRoot = resolve(root, group);
      const linesByPath = new Map<string, string[]>();
      const assertions: { path: string; line: number; leaks: boolean }[] = [];
      for (const control of controls) {
        const lines = linesByPath.get(control.path) ?? [];
        const value = group === "aws"
          ? { ...control.value, aws_access_key_id: awsKey }
          : group === "generic"
            ? control.path === FALCON_SELF_TEST_PATH ? { api_key: credential } : { ...control.value, api_key: credential }
            : group === "pharos"
              ? { ...control.value, pharos_api_key: unreviewedApiKey }
              : control.value;
        lines.push(JSON.stringify(value));
        linesByPath.set(control.path, lines);
        assertions.push({ path: control.path, line: lines.length, leaks: group !== "public" || unpinnedControls.has(control) });
      }
      for (const [path, lines] of linesByPath) {
        const fixture = resolve(scanRoot, path);
        mkdirSync(dirname(fixture), { recursive: true });
        writeFileSync(fixture, `${lines.join("\n")}\n`);
      }
      const report = resolve(root, `${group}-report.json`);
      const result = runBinary(binaryPath, [
        "dir", "--no-banner", "--redact", "--exit-code", "1",
        `--config=${configPath}`, "--gitleaks-ignore-path=/dev/null",
        "--report-format=json", `--report-path=${report}`, scanRoot,
      ], { encoding: "utf8", stdio: "pipe" });
      // Every group, public included, carries an unpinned control that must leak.
      if (result.error || result.status !== 1) {
        throw new Error(`Gitleaks ${group} self-test failed with status ${result.status ?? "unknown"}`);
      }
      // Go's JSON encoder can represent an empty findings slice as null.
      const findings: { File: string; StartLine: number; RuleID: string }[] = JSON.parse(readFileSync(report, "utf8")) ?? [];
      if (!Array.isArray(findings) || findings.some((finding) =>
        finding == null || typeof finding.File !== "string" || !Number.isInteger(finding.StartLine) || typeof finding.RuleID !== "string")) {
        throw new Error(`Invalid Gitleaks ${group} self-test report`);
      }
      const at = (finding: { File: string; StartLine: number }, path: string, line: number) =>
        resolve(scanRoot, finding.File) === resolve(scanRoot, path) && finding.StartLine === line;
      for (const { path, line, leaks } of assertions) {
        const matches = findings.filter((finding) => at(finding, path, line));
        const expectedRule = group === "aws"
          ? "aws-access-token"
          : group === "pharos" ? "pharos-api-key" : "generic-api-key";
        if (leaks ? !matches.some((finding) => finding.RuleID === expectedRule) : matches.length !== 0) {
          throw new Error(`Gitleaks ${group} control failed: ${path}:${line} (${expectedRule})`);
        }
      }
      if (group === "public" && findings.some((finding) =>
        !assertions.some(({ path, line, leaks }) => leaks && at(finding, path, line)))) {
        throw new Error("Unexpected finding in public Gitleaks controls");
      }
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

export async function runGitleaks({
  argv = process.argv.slice(2),
  collectMergeResolutions = collectGitleaksMergeResolutions,
  buildWorktreeInput = buildGitleaksWorktreeInput,
  env = process.env,
  ensureBinary = ensurePinnedGitleaks,
  platformKey = `${platform()}-${arch()}`,
  runBinary = spawnSync,
  scanDecodedGzip = scanDecodedGzipChanges,
}: {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  ensureBinary?: (options?: { cacheRoot?: string; platformKey?: string }) => Promise<string>;
  collectMergeResolutions?: (refs: { baseRef: string; fullHistory: boolean; headRef: string }) => MergeResolution[];
  buildWorktreeInput?: () => Buffer;
  platformKey?: string;
  runBinary?: GitleaksRunner;
  scanDecodedGzip?: typeof scanDecodedGzipChanges;
} = {}): Promise<{ status: number }> {
  const options = parseOptions(argv, env);
  if (options.help) {
    console.log("Usage: run-gitleaks.ts --local-trusted --base=<sha> --head=<sha>\n" +
      "Or: --range [--tree] | --tree | --worktree [--policy-root=<dir>]\n" +
      "Snapshot: --snapshot-trusted=<dir>; candidate: --range --candidate-policy --trusted-root=<dir>\n" +
      "Local trusted exits: 0 clean, 1 findings, 2 usage/setup error. CI additionally scans its synthetic PR merge.");
    return { status: 0 };
  }
  if (options.localTrusted) {
    const result = await runLocalTrustedGitleaks({
      baseSha: options.baseRef, headSha: options.headRef, repoRoot: process.cwd(),
    });
    console.log(`[gitleaks] ${result.summary}`);
    return { status: result.exitCode };
  }
  if (options.snapshotTrusted) {
    snapshotGitleaksTrustedInputs(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), options.snapshotTrusted);
    return { status: 0 };
  }
  if (options.candidatePolicy) {
    if (!options.trustedRoot) throw new Error("--candidate-policy requires --trusted-root");
    if (options.policyRoot || options.mode !== "range") throw new Error("--candidate-policy requires the cwd range policy");
    if (gitleaksCandidateMatchesTrusted(process.cwd(), options.trustedRoot)) {
      console.log("[gitleaks] candidate policy identical to trusted base; skipping");
      return { status: 0 };
    }
  }
  if (!resolveGitleaksPin(platformKey)) {
    const displayPlatform = platformKey.replace("-", "/");
    if (options.lenientPlatform) {
      console.warn(`[gitleaks] SKIPPED: no pinned binary for ${displayPlatform}`);
      return { status: 0 };
    }
    throw new Error(`No pinned Gitleaks binary for ${displayPlatform}`);
  }
  const binaryPath = await ensureBinary({
    ...(options.policyRoot ? { cacheRoot: resolve(options.policyRoot, ".cache/gitleaks") } : {}),
    platformKey,
  });
  runGitleaksConfigSelfTest(binaryPath, { runBinary, policyRoot: options.policyRoot });
  // `.gitleaksignore` fingerprints are commit-pinned, which only a history scan can honour, so both
  // stdin lanes carry exactly the bytes the range scan cannot see: uncommitted edits (worktree) or
  // the lines a merge resolution introduced in neither parent's history (tree). Anything flagged in
  // those bytes is new and has no fingerprint to hide behind.
  let status = 0;
  // The history scan reads no merge, so a full-history run also needs the merge pass.
  const modes = options.mode === "range-tree" || (options.mode === "range" && options.fullHistory)
    ? ["range", "tree"] as const : [options.mode];
  for (const mode of modes) {
    const stdinMode = mode === "worktree" || mode === "tree";
    const args = stdinMode
      ? [
          "stdin", "--no-banner", "--redact", "--exit-code", "1",
          "--config=.gitleaks.toml", "--gitleaks-ignore-path=.gitleaksignore",
        ]
      : [
          "git", "--no-banner", "--redact", "--verbose", "--exit-code", "1",
          // Path allowances end at a rename, and Git shows no lines for a pure rename or a file it calls binary.
          `--log-opts=--no-renames --text ${options.fullHistory
            ? "--full-history --all --diff-filter=d" : `--no-merges ${options.baseRef}..${options.headRef}`}`, ".",
        ];
    if (options.policyRoot) {
      // Never let the candidate checkout influence either trusted scan's policy.
      const policyArgs = [
        `--config=${resolve(options.policyRoot, ".gitleaks.toml")}`,
        `--gitleaks-ignore-path=${resolve(options.policyRoot, ".gitleaksignore")}`,
      ];
      if (stdinMode) args.splice(5, 2, ...policyArgs);
      else args.splice(args.length - 1, 0, ...policyArgs);
    }
    const named = mode === "tree"
      ? scanNamedMergeResolutions(binaryPath, collectMergeResolutions(options), options.policyRoot, runBinary)
      : { status: 0, unproven: [] };
    status ||= named.status;
    const result = runBinary(binaryPath, args, {
      ...(mode === "worktree" ? { input: buildWorktreeInput() } : {}),
      ...(mode === "tree" ? { input: Buffer.from(`\n${named.unproven.flatMap(({ lines }) => lines).join("\n")}\n`) } : {}),
      stdio: stdinMode ? ["pipe", "inherit", "inherit"] : "inherit",
    });
    status ||= result.error ? 1 : result.status ?? 1;
    if (!(options.fullHistory && mode === "tree" && modes.includes("range"))) {
      status ||= scanDecodedGzip(binaryPath, mode, options, runBinary);
    }
  }
  return { status };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  void runGitleaks()
    .then((result) => {
      process.exitCode = result.status;
    })
    .catch((error) => {
      console.error(`[gitleaks] FAILED: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
    });
}
