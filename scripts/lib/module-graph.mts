/** Shared by pre-install Vitest configuration and the PR planner. Keep the
 * import closure builtin-only and supply generated output policy at the edge. */
import { hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import { resolveLocalPackageImport } from "./package-imports.mts";
import { cachedGlobMatcher } from "./glob-matcher.mts";

export function normalizeOwnershipPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function compilePathSet(patterns: readonly string[]): (file: string) => boolean {
  const exact = new Set<string>();
  const globs: ((file: string) => boolean)[] = [];
  for (const pattern of patterns) {
    if (/[*?[{\\]|[+!@]\(/.test(pattern)) globs.push(cachedGlobMatcher(pattern));
    else exact.add(pattern);
  }
  return file => exact.has(file) || globs.some(match => match(file));
}

const projectsCache = new WeakMap<object, ((file: string) => boolean)[]>();
export function compileTestProjects(projects: readonly { include: readonly string[]; exclude: readonly string[] }[]) {
  const cached = projectsCache.get(projects);
  if (cached) return cached;
  const matchers = projects.map(project => {
    const include = compilePathSet(project.include);
    const exclude = compilePathSet(project.exclude);
    return (file: string) => include(file) && !exclude(file);
  });
  projectsCache.set(projects, matchers);
  return matchers;
}

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Vitest's `resolve.extensions` order: the first existing candidate wins. */
export const MODULE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"] as const;
const OWNERSHIP_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
export const PARSE_EXTENSIONS = new Set(OWNERSHIP_EXTENSIONS);
export const TEST_SCAN_ROOTS = ["src", "shared", "worker", "functions", "scripts"] as const;
/**
 * `vitest.config.ts` aliases, most specific first, plus the `tsconfig.json`
 * path prefixes. `vitest.config.ts`, `tsconfig*.json` and `package*.json` are
 * force-rerun inputs in pr-import-graph, so an alias change at any of those sources cannot
 * silently narrow this table.
 */
const LOCAL_ALIASES: readonly (readonly [string, string])[] = [
  ["server-only", "node_modules/next/dist/compiled/server-only/empty.js"],
  ["@shared/data/stablecoins/coins.worker-full.generated.json", "shared/data/stablecoins/coins.worker-full.generated.json"],
  ["@", "src"],
  ["@shared", "shared"],
  ["@data", "data"],
  ["satori/standalone", "worker/src/__mocks__/satori-stub.ts"],
  ["satori/yoga.wasm", "worker/src/__mocks__/wasm-module-stub.ts"],
  ["@cf-wasm/resvg/workerd", "worker/src/__mocks__/resvg-stub.ts"],
];

/** Repository-root specifiers some suites use in place of the aliases. */
const ROOT_SPECIFIER_PREFIXES = ["src/", "shared/", "worker/", "functions/", "scripts/", "data/", "public/", ".codex/"] as const;

const ADAPTER_ROOT = "worker/src/cron/reserve-adapters";
const ADAPTER_INDEX = `${ADAPTER_ROOT}/index.ts`;
/** Directories never scanned while expanding import.meta.glob patterns. */
const PATTERN_SCAN_EXCLUDED_DIRS = new Set([
  "node_modules", "dist", ".git", ".next", "out", "coverage", ".cache", "agents", ".worktrees", "worktrees",
]);

/**
 * Generated barrel modules whose runtime import edges are deterministic from
 * tracked source files. When absent on an unbootstrapped checkout, the planner
 * synthesizes the exact tracked edges rather than losing dependencies or
 * falling back to the full test universe.
 */
const SYNTHETIC_GENERATED_BARRELS: ReadonlyMap<string, { directory: string; entryPattern: RegExp }> = new Map([
  ["src/data/changelogs/index.ts", { directory: "src/data/changelogs", entryPattern: /^\d{4}-\d{2}-\d{2}\.json$/ }],
]);

/**
 * Expand a missing generated barrel whose runtime edges come directly from
 * tracked source files. Returns `null` when `file` is not a registered barrel.
 */
function expandSyntheticGeneratedBarrel(
  file: string,
  { cwd = process.cwd(), fs = defaultFs }: { cwd?: string; fs?: PrImportGraphFs } = {},
): string[] | null {
  const syntheticBarrel = SYNTHETIC_GENERATED_BARRELS.get(file);
  if (!syntheticBarrel) return null;
  return listFilesUnderPatternDirectory(syntheticBarrel.directory, cwd, fs)
    .filter((entry) => dirname(entry) === syntheticBarrel.directory && syntheticBarrel.entryPattern.test(basename(entry)))
    .sort();
}

export interface PrImportGraphFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  statSync?(path: string): { isFile(): boolean };
  realpathSync?(path: string): string;
  readdirSync?(path: string, options: { withFileTypes: true }): Array<{ isDirectory(): boolean; isFile(): boolean; name: string }>;
}

export const defaultFs: PrImportGraphFs = { existsSync, readFileSync, readdirSync, realpathSync, statSync };

interface TokenSpecifiers {
  specifiers: string[];
  lazyAdapters?: Map<string, string>;
  adapterKeys?: Set<string>;
  /** Template-literal imports and `import.meta.glob` patterns, resolved separately. */
  patterns: ModulePattern[];
  /** Set when EOF arrives inside a literal, hiding any later imports. */
  unterminated?: string;
}

export interface ModulePattern {
  kind: "template" | "glob";
  /** Template body (with `${...}` placeholders) or glob pattern text. */
  value: string;
}

const IDENTIFIER_CHAR = new Uint8Array(128);
const IDENTIFIER_START = new Uint8Array(128);
for (let code = 0; code < 128; code++) {
  const character = String.fromCharCode(code);
  IDENTIFIER_CHAR[code] = /[\w$]/.test(character) ? 1 : 0;
  IDENTIFIER_START[code] = /[A-Za-z_$]/.test(character) ? 1 : 0;
}
/** Tokens after which a `/` opens a regular expression rather than division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  "await", "case", "default", "delete", "do", "else", "in", "instanceof", "new",
  "of", "return", "throw", "typeof", "void", "yield",
]);

function isIdentifierCode(code: number, start = false): boolean {
  if (code >= 128) return false;
  return (start ? IDENTIFIER_START : IDENTIFIER_CHAR)[code] === 1;
}

/** Skip a quoted string at `index` (the opening quote) without crossing an unescaped newline. */
function scanQuotedString(source: string, index: number): number {
  const quote = source.charCodeAt(index);
  index++;
  while (index < source.length) {
    const current = source.charCodeAt(index);
    if (current === quote) return index + 1;
    if (current === 10) return index;
    if (current === 92) index++;
    index++;
  }
  return index;
}

/** Skip a regular-expression literal at `index` (the opening slash). */
function scanRegexLiteral(source: string, index: number): number {
  index++;
  let inCharacterClass = false;
  while (index < source.length) {
    const current = source[index];
    if (current === "\\") { index += 2; continue; }
    if (current === "\n") return index;
    if (current === "[") inCharacterClass = true;
    else if (current === "]") inCharacterClass = false;
    else if (current === "/" && !inCharacterClass) {
      index++;
      while (index < source.length && isIdentifierCode(source.charCodeAt(index))) index++;
      return index;
    }
    index++;
  }
  return index;
}

/**
 * Skip `${ ... }` in a template literal, including nested strings, templates,
 * regular expressions and braces, so a nested template (`` `${sqlString(`…`)}` ``)
 * or a regex quantifier cannot end the outer literal early.
 */
function scanTemplateExpression(source: string, index: number): number {
  let depth = 1;
  let allowRegex = true;
  while (index < source.length) {
    const current = source[index];
    if (current === " " || current === "\t" || current === "\n" || current === "\r") { index++; continue; }
    if (current === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (current === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (current === "/" && allowRegex) {
      index = scanRegexLiteral(source, index);
      allowRegex = false;
      continue;
    }
    if (current === "'" || current === "\"") { index = scanQuotedString(source, index); allowRegex = false; continue; }
    if (current === "`") { index = scanTemplateLiteral(source, index).end; allowRegex = false; continue; }
    if (isIdentifierCode(source.charCodeAt(index), true)) {
      const start = index;
      index++;
      while (index < source.length && isIdentifierCode(source.charCodeAt(index))) index++;
      allowRegex = REGEX_PRECEDING_KEYWORDS.has(source.slice(start, index));
      continue;
    }
    if (current === "{") { depth++; index++; allowRegex = true; continue; }
    if (current === "}") {
      depth--;
      index++;
      if (depth === 0) return index;
      allowRegex = false;
      continue;
    }
    // `!` is a prefix operator only when nothing loadable precedes it; after
    // an identifier it is a non-null assertion, so the next `/` divides.
    allowRegex = current === "!" ? false : /[[({,;:=&|?+\-*%<>~^]/.test(current);
    index++;
  }
  return index;
}

/** Skip a template literal at `index` (the opening backtick). */
function scanTemplateLiteral(source: string, index: number, expressions?: string[]): { end: number; closed: boolean } {
  index++;
  while (index < source.length) {
    const current = source[index];
    if (current === "\\") { index += 2; continue; }
    if (current === "`") return { end: index + 1, closed: true };
    if (current === "$" && source[index + 1] === "{") {
      const start = index + 2;
      index = scanTemplateExpression(source, start);
      expressions?.push(source.slice(start, index - 1));
      continue;
    }
    index++;
  }
  return { end: index, closed: false };
}

/**
 * Split source into lexical tokens: comments and regular-expression literals
 * are consumed whole, string literals stop at an unescaped newline (so JSX
 * text such as `Don't` cannot swallow later declarations), and every other
 * non-space character is a token. Dependency-free so planning has no parse
 * cost beyond the source scan.
 */
export function tokenizeSource(source: string, expressions?: string[]): { tokens: string[]; unterminated?: string } {
  const tokens: string[] = [];
  const length = source.length;
  let index = 0;
  let allowRegex = true;
  let unterminated: string | undefined;
  while (index < length) {
    const code = source.charCodeAt(index);
    const next = source.charCodeAt(index + 1);
    if (code === 32 || code === 10 || code === 9 || code === 13) {
      index++;
      continue;
    }
    if (code === 47 /* / */ && next === 47) {
      while (index < length && source.charCodeAt(index) !== 10) index++;
      continue;
    }
    if (code === 47 && next === 42 /* * */) {
      index += 2;
      while (index < length && !(source.charCodeAt(index) === 42 && source.charCodeAt(index + 1) === 47)) index++;
      index += 2;
      continue;
    }
    if (code === 47 && allowRegex) {
      index++;
      let inCharacterClass = false;
      let closed = false;
      while (index < length) {
        const current = source.charCodeAt(index);
        if (current === 92 /* \ */) { index += 2; continue; }
        if (current === 10) break;
        if (current === 91 /* [ */) inCharacterClass = true;
        else if (current === 93 /* ] */) inCharacterClass = false;
        else if (current === 47 && !inCharacterClass) { index++; closed = true; break; }
        index++;
      }
      if (!closed && index >= length) unterminated ??= "unterminated regular expression";
      while (index < length && isIdentifierCode(source.charCodeAt(index))) index++;
      tokens.push("/regex/");
      allowRegex = false;
      continue;
    }
    if (code === 34 /* " */ || code === 39 /* ' */) {
      const start = index;
      let closed = false;
      index++;
      while (index < length) {
        const current = source.charCodeAt(index);
        if (current === code) { closed = true; index++; break; }
        // An unescaped newline ends the token so JSX text such as `Don't`
        // cannot swallow later declarations; only EOF is a hidden import risk.
        if (current === 10) break;
        if (current === 92) index++;
        index++;
      }
      if (!closed && index >= length) unterminated ??= "unterminated string literal";
      tokens.push(source.slice(start, index));
      allowRegex = false;
      continue;
    }
    if (code === 96 /* ` */) {
      const start = index;
      const scanned = scanTemplateLiteral(source, index, expressions);
      index = scanned.end;
      if (!scanned.closed) unterminated ??= "unterminated template literal";
      tokens.push(source.slice(start, index));
      allowRegex = false;
      continue;
    }
    if (isIdentifierCode(code, true)) {
      const start = index;
      index++;
      while (index < length && isIdentifierCode(source.charCodeAt(index))) index++;
      const word = source.slice(start, index);
      tokens.push(word);
      allowRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    tokens.push(source[index]);
    if (code === 33 /* ! */) {
      // A non-null assertion after an operand is not a prefix negation, so a
      // following `/` divides instead of opening a regex that hides imports.
      const previous = tokens[tokens.length - 2] ?? "";
      allowRegex = !(/[\w$)\]]$/.test(previous));
    } else {
      allowRegex = !(code === 41 /* ) */ || code === 93 /* ] */ || code === 125 /* } */ || isIdentifierCode(code));
    }
    index++;
  }
  return { tokens, ...(unterminated ? { unterminated } : {}) };
}

/** Legacy test harness calls and unmocked registry callers dispatch adapters by key. */
function collectAdapterKeys(tokens: string[], isTest: boolean): Set<string> {
  const keys = new Set<string>();
  const constants = new Map<string, string>();
  const literal = (token: string) => /^["'`]/.test(token) && !token.includes("${") ? token.slice(1, -1) : undefined;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "const" || tokens[i + 2] !== "=") continue;
    const value = literal(tokens[i + 3]);
    if (value) constants.set(tokens[i + 1], value);
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "getReserveAdapter" && tokens[i + 1] === "(") {
      const argument = tokens[i + 2];
      const key = literal(argument) ?? constants.get(argument);
      if (key && tokens[i + 3] === ")") keys.add(key);
      else if (isTest) keys.add("*");
      continue;
    }
    if (tokens[i] === "importActual" && isTest) {
      let angleDepth = 0;
      for (let cursor = i + 1; cursor < tokens.length && tokens[cursor] !== ";"; cursor++) {
        if (tokens[cursor] === "<") { angleDepth++; continue; }
        if (tokens[cursor] === ">") { angleDepth = Math.max(0, angleDepth - 1); continue; }
        if (angleDepth === 0 && tokens[cursor] === "(") {
          const specifier = literal(tokens[cursor + 1]);
          if (specifier && /(?:^|\/)reserve-adapters(?:\/index)?(?:\.ts)?$/.test(specifier)) keys.add("*");
          break;
        }
      }
      continue;
    }
    if (tokens[i] !== "runAdapter" && tokens[i] !== "adapterFixture") continue;
    if (tokens[i + 1] !== "(") continue;
    const argument = tokens[i + 2];
    const key = literal(argument) ?? constants.get(argument);
    if (key && tokens[i + 3] === ",") keys.add(key);
    // Only a suite chooses the dispatch key. Generic support functions forward it.
    else if (isTest) keys.add("*");
  }
  return keys;
}

/**
 * Read `import`, literal `import(...)` and `export ... from` declarations.
 * Type-only imports (`import type`, all-`type` bindings) are erased before the
 * runtime module graph exists, so they are not edges; `vi.mock(...)` is not an
 * import declaration and is not an edge either.
 */
export function collectModuleSpecifiers(source: string, file = "", scan = tokenizeSource(source), importsOnly = false): TokenSpecifiers {
  const lazyAdapters = file === ADAPTER_INDEX ? new Map<string, string>() : undefined;
  const { tokens, unterminated } = scan;
  const specifiers = new Set<string>();
  const patterns: ModulePattern[] = [];
  const quoted = (token: string | undefined): token is string => token !== undefined && /^["']/.test(token);
  const templated = (token: string | undefined): token is string => token !== undefined && token.startsWith("`") && token.endsWith("`");
  // A few suites escape the leading `@` of a specifier (`"\@shared/..."`); the
  // string value is the unescaped text, so decode the same way.
  const push = (token: string) => { specifiers.add(token.slice(1, -1).replaceAll(/\\(.)/g, "$1")); };
  const templateBody = (token: string) => token.slice(1, -1).replaceAll(/\\(.)/g, "$1");
  const pushTemplate = (token: string) => {
    const body = templateBody(token);
    if (body.includes("${")) patterns.push({ kind: "template", value: body });
    else specifiers.add(body);
  };
  const allTypeBindings = (open: number): boolean => {
    const end = tokens.indexOf("}", open + 1);
    const bindings = tokens.slice(open + 1, end).join(" ").split(",").map((binding) => binding.trim()).filter(Boolean);
    return end >= 0 && bindings.length > 0 && bindings.every((binding) => /^type\s+\w/.test(binding));
  };
  const declarationSource = (start: number): void => {
    for (let cursor = start + 1; cursor < tokens.length && tokens[cursor] !== ";"; cursor++) {
      if (tokens[cursor] === "from" && quoted(tokens[cursor + 1])) {
        push(tokens[cursor + 1]);
        return;
      }
    }
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "import") {
      // `import.meta.glob("…")` / `import.meta.glob(["…"])`: every pattern is
      // an edge to the files it matches, even when no test imports them.
      if (tokens[index + 1] === "." && tokens[index + 2] === "meta" && tokens[index + 3] === "."
        && /^glob(?:Eager)?$/.test(tokens[index + 4] ?? "") && tokens[index + 5] === "(") {
        for (let cursor = index + 6; cursor < tokens.length && tokens[cursor] !== ")"; cursor++) {
          if (quoted(tokens[cursor])) patterns.push({ kind: "glob", value: tokens[cursor].slice(1, -1).replaceAll(/\\(.)/g, "$1") });
          else if (templated(tokens[cursor])) patterns.push({ kind: "glob", value: templateBody(tokens[cursor]) });
        }
        continue;
      }
      if (tokens[index - 1] === ".") continue;
      if (tokens[index + 1] === "type" && tokens[index + 2] !== "from") continue;
      if (tokens[index + 1] === "{" && allTypeBindings(index + 1)) continue;
      if (tokens[index + 1] === "(") {
        // Only the registry's exact `key: lazyAdapter(() => import("./module"))`
        // shape is a dispatch edge. Unknown shapes keep the full closure.
        if (lazyAdapters && quoted(tokens[index + 2]) && tokens[index + 3] === ")"
          && tokens.slice(index - 7, index).join("") === ":lazyAdapter(()=>") {
          const key = tokens[index - 8];
          lazyAdapters.set(quoted(key) ? key.slice(1, -1) : key, tokens[index + 2].slice(1, -1));
        } else if (quoted(tokens[index + 2]) && [")", ","].includes(tokens[index + 3])) push(tokens[index + 2]);
        else if (templated(tokens[index + 2]) && [")", ","].includes(tokens[index + 3])) pushTemplate(tokens[index + 2]);
      } else if (quoted(tokens[index + 1])) push(tokens[index + 1]);
      else if (templated(tokens[index + 1])) pushTemplate(tokens[index + 1]);
      else declarationSource(index);
      continue;
    }
    if (!importsOnly && token === "export") {
      if (tokens[index + 1] === "type" && tokens[index + 2] !== "{") continue;
      if (tokens[index + 1] === "{") {
        if (allTypeBindings(index + 1)) continue;
        declarationSource(index);
      } else if (tokens[index + 1] === "*") declarationSource(index);
    }
  }
  const isTestOrSupport = TEST_FILE_PATTERN.test(file) || file.endsWith(".test-support.ts");
  const adapterKeys = isTestOrSupport
    ? collectAdapterKeys(tokens, TEST_FILE_PATTERN.test(file)) : undefined;
  return {
    specifiers: [...specifiers], patterns,
    ...(unterminated ? { unterminated } : {}),
    ...(lazyAdapters ? { lazyAdapters } : {}),
    ...(adapterKeys?.size ? { adapterKeys } : {}),
  };
}

function stripQuery(specifier: string): string {
  const query = specifier.indexOf("?");
  const hash = specifier.indexOf("#");
  const cutoff = [query, hash].filter((index) => index > 0).sort((left, right) => left - right)[0];
  return cutoff === undefined ? specifier : specifier.slice(0, cutoff);
}

type Resolution = { kind: "external" } | { kind: "unresolved"; reason: string } | { kind: "file"; file: string };

const installedPackageCache = new WeakMap<PrImportGraphFs, Map<string, boolean>>();

/**
 * A bare or `@scope/name` specifier is external only when Node can actually
 * load it: an installed manifest must exist from the importer upwards. An
 * unknown alias or a package that is merely expected to exist is unresolved so
 * the caller falls back to `vitest list`.
 */
function isInstalledPackage(specifier: string, importer: string, cwd: string, fs: PrImportGraphFs): boolean {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  if (!name) return false;
  let cache = installedPackageCache.get(fs);
  if (!cache) installedPackageCache.set(fs, cache = new Map());
  const key = `${cwd}\0${dirname(importer)}\0${name}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const root = resolve(cwd);
  let directory = resolve(cwd, dirname(importer));
  let installed = false;
  while (true) {
    if (fs.existsSync(join(directory, "node_modules", name, "package.json"))) {
      installed = true;
      break;
    }
    if (directory === root) break;
    const parent = dirname(directory);
    if (parent === directory || !directory.startsWith(`${root}/`)) break;
    directory = parent;
  }
  cache.set(key, installed);
  return installed;
}

export interface ModuleOptions {
  cwd?: string;
  fs?: PrImportGraphFs;
  leaves?: ReadonlySet<string>;
  directories?: ReadonlySet<string>;
  ownership?: boolean;
}

/**
 * Resolve one specifier exactly like the Vitest runtime, or say why it cannot.
 * `#`-prefixed specifiers keep their leading hash (package imports), so only a
 * later `#` is treated as a URL fragment.
 */
export function resolveModuleSpecifier(
  rawSpecifier: string,
  importer: string,
  { cwd = process.cwd(), fs = defaultFs, leaves, ownership }: ModuleOptions = {},
): Resolution {
  const specifier = stripQuery(rawSpecifier);
  if (!specifier) return { kind: "unresolved", reason: `${importer} imports an empty specifier` };

  let base: string;
  if (ownership && ROOT_SPECIFIER_PREFIXES.some(prefix => specifier.startsWith(prefix))) {
    base = specifier;
  } else if (specifier.startsWith(".")) {
    base = normalizeOwnershipPath(join(dirname(importer), specifier));
  } else {
    const alias = LOCAL_ALIASES.find(([find]) => specifier === find || specifier.startsWith(`${find}/`));
    if (alias) {
      base = normalizeOwnershipPath(`${alias[1]}${specifier.slice(alias[0].length)}`);
    } else {
      let target: string | null = null;
      if (specifier.startsWith("#") || specifier.startsWith("@") || !specifier.includes(":")) {
        try {
          target = resolveLocalPackageImport(specifier, cwd, fs);
        } catch (error) {
          if (ownership) throw error;
          return { kind: "unresolved", reason: `${importer} imports ${specifier}: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (target) {
        base = normalizeOwnershipPath(relative(cwd, target));
      } else if (specifier.startsWith("#") || ROOT_SPECIFIER_PREFIXES.some((prefix) => specifier.startsWith(prefix))) {
        return { kind: "unresolved", reason: `${importer} imports ${specifier}: no package import or repository module` };
      } else if (specifier.includes(":") || isBuiltin(specifier)) {
        // Protocol specifiers and Node builtins are runtime-provided.
        return { kind: "external" };
      } else if (isInstalledPackage(specifier, importer, cwd, fs)) {
        return { kind: "external" };
      } else {
        return { kind: "unresolved", reason: `${importer} imports ${specifier}: no configured alias, workspace export or installed package` };
      }
    }
  }

  base = normalizeOwnershipPath(join(base));
  if (base === ".." || base.startsWith("../") || isAbsolute(base)) {
    return { kind: "unresolved", reason: `${importer} imports ${rawSpecifier}, which escapes the checkout` };
  }
  const absolute = resolve(cwd, base);
  const extensions = ownership ? OWNERSHIP_EXTENSIONS : MODULE_EXTENSIONS;
  const suffix = extname(absolute);
  const stem = ownership && PARSE_EXTENSIONS.has(suffix) ? absolute.slice(0, -suffix.length) : absolute;
  const candidates = [
    absolute,
    ...extensions.map((extension) => `${stem}${extension}`),
    ...extensions.map((extension) => join(absolute, `index${extension}`)),
  ];
  for (const candidate of new Set(candidates)) {
    if (fs.existsSync(candidate) && (!fs.statSync || fs.statSync(candidate).isFile())) {
      return { kind: "file", file: normalizeOwnershipPath(relative(cwd, candidate)) };
    }
  }
  const leafCandidates = [
    base,
    ...MODULE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...MODULE_EXTENSIONS.map((extension) => normalizeOwnershipPath(join(base, `index${extension}`))),
  ];
  for (const candidate of new Set(leafCandidates)) {
    if (!ownership && (leaves?.has(candidate) || SYNTHETIC_GENERATED_BARRELS.has(candidate))) {
      return { kind: "file", file: candidate };
    }
  }
  return { kind: "unresolved", reason: `${importer} imports ${rawSpecifier}, which does not resolve to a file` };
}

/** Map a pattern's static directory (not a file) to a repository-relative path. */
function resolvePatternDirectory(directory: string, importer: string): string | null {
  const normalized = normalizeOwnershipPath(directory);
  if (!normalized) return null;
  let resolved: string;
  if (normalized.startsWith(".")) {
    resolved = normalizeOwnershipPath(join(dirname(importer), normalized));
  } else {
    const alias = LOCAL_ALIASES.find(([find]) => normalized === find || normalized.startsWith(`${find}/`));
    if (alias) resolved = normalizeOwnershipPath(`${alias[1]}${normalized.slice(alias[0].length)}`);
    else if (ROOT_SPECIFIER_PREFIXES.some((prefix) => normalized.startsWith(prefix))) resolved = normalized;
    else return null;
  }
  if (resolved === ".." || resolved.startsWith("../") || isAbsolute(resolved)) return null;
  return resolved;
}

function listFilesUnderPatternDirectory(directory: string, cwd: string, fs: PrImportGraphFs): string[] {
  if (!fs.readdirSync) return [];
  const files: string[] = [];
  const visit = (relativeDirectory: string): void => {
    let entries: Array<{ isDirectory(): boolean; isFile(): boolean; name: string }>;
    try {
      entries = fs.readdirSync!(resolve(cwd, relativeDirectory), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!PATTERN_SCAN_EXCLUDED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          visit(entryPath);
        }
        continue;
      }
      // Parity trees symlink ignored generated inputs, and a Dirent for a
      // symlink is neither isFile() nor isDirectory(); follow it.
      if (entry.isFile()) files.push(entryPath);
      else if (fs.existsSync(resolve(cwd, entryPath)) && (!fs.statSync || fs.statSync(resolve(cwd, entryPath)).isFile())) files.push(entryPath);
    }
  };
  visit(directory);
  return files;
}

export interface ModulePatternResolution {
  files: string[];
  unresolved?: string;
}

/**
 * Expand a template-literal import or `import.meta.glob` pattern to the
 * repository files it can load. A pattern without a usable static directory
 * prefix, or one that matches nothing, is unresolved so the caller falls back
 * to Vitest rather than silently dropping the edge.
 */
export function resolveModulePattern(
  pattern: ModulePattern,
  importer: string,
  { cwd = process.cwd(), fs = defaultFs, directories }: ModuleOptions = {},
): ModulePatternResolution {
  if (pattern.kind === "template") {
    const expression = pattern.value.indexOf("${");
    const prefix = pattern.value.slice(0, expression);
    // Find the true end of the last `${...}` expression rather than trusting
    // any literal `}` in the static text; a missed suffix would drop edges.
    let suffixStart = expression;
    while (suffixStart < pattern.value.length) {
      suffixStart = scanTemplateExpression(pattern.value, suffixStart + 2);
      const next = pattern.value.indexOf("${", suffixStart);
      if (next < 0) break;
      suffixStart = next;
    }
    const suffix = pattern.value.slice(suffixStart);
    const slash = prefix.lastIndexOf("/");
    if (slash < 0) {
      return { files: [], unresolved: `${importer} imports template ${pattern.value} without a static directory prefix` };
    }
    const directory = resolvePatternDirectory(prefix.slice(0, slash), importer);
    if (!directory) {
      return { files: [], unresolved: `${importer} imports template ${pattern.value} with an unresolvable static directory` };
    }
    const repositoryPrefix = `${directory}/${prefix.slice(slash + 1)}`;
    const files = listFilesUnderPatternDirectory(directory, cwd, fs)
      .filter((file) => file.startsWith(repositoryPrefix) && file.endsWith(suffix))
      .sort();
    if (files.length === 0) {
      if (directories?.has(directory) && MODULE_EXTENSIONS.some(extension => extension === extname(suffix))) {
        return { files: [directory] };
      }
      return { files, unresolved: `${importer} imports template ${pattern.value} that matches no repository file` };
    }
    return { files };
  }

  const magic = pattern.value.search(/[*?[{]/);
  const staticPrefix = magic < 0 ? pattern.value : pattern.value.slice(0, magic);
  const slash = staticPrefix.lastIndexOf("/");
  if (slash < 0) {
    return { files: [], unresolved: `${importer} globs ${pattern.value} without a static directory prefix` };
  }
  const directory = resolvePatternDirectory(staticPrefix.slice(0, slash), importer);
  if (!directory) {
    return { files: [], unresolved: `${importer} globs ${pattern.value} with an unresolvable static directory` };
  }
  const repositoryPattern = `${directory}${pattern.value.slice(slash)}`;
  const files = listFilesUnderPatternDirectory(directory, cwd, fs)
    .filter((file) => matchesGlob(file, repositoryPattern))
    .sort();
  if (files.length === 0) {
    return { files, unresolved: `${importer} globs ${pattern.value} that matches no repository file` };
  }
  return { files };
}

export function buildReverseIndex(dependencies: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
  const importers = new Map<string, string[]>();
  for (const [file, imported] of dependencies) {
    for (const dependency of imported) {
      const owners = importers.get(dependency) ?? [];
      owners.push(file);
      importers.set(dependency, owners);
    }
  }
  return importers;
}

// Scope caches to the reader (including injected base trees) and check source
// digests so same-process edits invalidate edges without retaining entire inputs.
const scans = new WeakMap<PrImportGraphFs, Map<string, { digest: string; result: TokenSpecifiers }>>();
function scanFile(fs: PrImportGraphFs, path: string, file: string) {
  let cache = scans.get(fs);
  if (!cache) scans.set(fs, cache = new Map());
  const source = fs.readFileSync(path, "utf8");
  const digest = hash("sha256", source);
  const key = `${path}\0${file}`;
  const cached = cache.get(key);
  if (cached?.digest === digest) return cached.result;
  const result = collectModuleSpecifiers(source, file);
  cache.set(key, { digest, result });
  return result;
}

/** Walk either adjacency index, retaining test endpoints but stopping there. */
export function reachable(
  roots: Iterable<string>,
  edges: ReadonlyMap<string, readonly string[]>,
  terminals?: ReadonlySet<string>,
  maxHops = Infinity,
): Set<string> {
  const seen = new Set(roots);
  let frontier = [...seen];
  for (let hop = 0; frontier.length && hop < maxHops; hop++) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const edge of edges.get(file) ?? []) {
        if (seen.has(edge)) continue;
        seen.add(edge);
        if (!terminals?.has(edge)) next.push(edge);
      }
    }
    frontier = next;
  }
  return seen;
}

export function traceModules(roots: readonly string[], options: ModuleOptions, registrySuites?: ReadonlySet<string>) {
  const { cwd = process.cwd(), fs = defaultFs, leaves } = options;
  const dependencies = new Map<string, string[]>();
  const unresolved = new Map<string, string>();
  const pending = new Set(roots);
  const lazyAdapters = new Map<string, string>();
  const adapterKeys = new Map<string, Set<string>>();

  for (const file of pending) {
    const path = resolve(cwd, file);
    const present = fs.existsSync(path);
    const entries = present ? null : expandSyntheticGeneratedBarrel(file, options);
    if (entries) {
      if (entries.length === 0) {
        unresolved.set(file, `${file} is missing and synthetic barrel matched no entries`);
        dependencies.set(file, []);
      } else {
        dependencies.set(file, entries);
        for (const entry of entries) pending.add(entry);
      }
      continue;
    }
    if (!PARSE_EXTENSIONS.has(extname(file)) || (leaves?.has(file) && !present)) {
      dependencies.set(file, []);
      continue;
    }
    let collected: TokenSpecifiers;
    try {
      collected = scanFile(fs, path, file);
    } catch (error) {
      unresolved.set(file, `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      dependencies.set(file, []);
      continue;
    }
    if (collected.adapterKeys) adapterKeys.set(file, collected.adapterKeys);
    if (collected.lazyAdapters) {
      for (const [key, specifier] of collected.lazyAdapters) {
        const resolved = resolveModuleSpecifier(specifier, file, options);
        if (resolved.kind !== "file") {
          unresolved.set(key, `${file} cannot resolve lazy adapter ${key}: ${specifier}`);
          continue;
        }
        lazyAdapters.set(key, resolved.file);
        pending.add(resolved.file);
      }
    }
    if (collected.unterminated) {
      unresolved.set(`${file}\u0000tokenizer`, `${file} has an ${collected.unterminated}; later imports may be hidden`);
    }
    const direct: string[] = !registrySuites && collected.lazyAdapters ? [...lazyAdapters.values()] : [];
    for (const specifier of collected.specifiers) {
      const resolution = resolveModuleSpecifier(specifier, file, options);
      if (resolution.kind === "external") continue;
      if (resolution.kind === "unresolved") {
        unresolved.set(`${file}\u0000${specifier}`, resolution.reason);
        continue;
      }
      direct.push(resolution.file);
      pending.add(resolution.file);
    }
    for (const pattern of collected.patterns) {
      const expansion = resolveModulePattern(pattern, file, options);
      if (expansion.unresolved) {
        unresolved.set(`${file}\u0000${pattern.value}`, expansion.unresolved);
        continue;
      }
      for (const matched of expansion.files) {
        direct.push(matched);
        pending.add(matched);
      }
    }
    dependencies.set(file, direct);
  }

  // Registry inspection never executes a lazy fetcher. Route fetcher changes
  // to the registry contracts and keyed callers, retaining ordinary imports.
  for (const [file, direct] of dependencies) {
    const keys = adapterKeys.get(file);
    const all = registrySuites?.has(file) || keys?.has("*");
    if (!keys && !all) continue;
    for (const [key, fetcher] of lazyAdapters) {
      if ((all || keys?.has(key)) && !direct.includes(fetcher)) direct.push(fetcher);
    }
  }

  return { dependencies, unresolved: [...unresolved.values()].sort() };
}
