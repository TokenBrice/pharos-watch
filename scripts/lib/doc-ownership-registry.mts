/*
 * Routing schema design
 *
 * `docs/doc-ownership.json#mappings` is the only hand-maintained routing model.
 * Each mapping owns identity, risk, source globs, exact docs (optionally with a
 * heading anchor), focused checks, short hard rules, and scoped context.
 * This module validates nothing policy-specific; it normalizes those records,
 * exposes their source globs through one matcher, and derives the family-shaped
 * projection used by the change contract. That keeps matching and output compatibility centralized
 * without reintroducing a second authored family inventory.
 * Optional `testOwnership` declarations bind inspected source globs to invariant
 * tests that Vitest cannot discover through imports. PR selection consumes all
 * declarations independently of focused-check tier precedence.
 * Optional `reading` selectors replace default docs per matching input file;
 * contract refs augment local refs, while `required` refs bypass display caps.
 * Enumerate authored references before display normalization so coverage and
 * generators retain all modes and curated metadata.
 *
 * Document references stay structured through the runtime boundary so text and
 * JSON formatters can render `path#anchor` while still exposing `{path, anchor}`.
 * Optional `runbook` metadata on existing references curates navigation labels
 * and applicability; it is not part of runtime routing or rendered guidance.
 * Exclusions document implementation areas that intentionally inherit a parent
 * contract rather than owning documentation; runtime routing uses mappings only.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, matchesGlob, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { parse } from "@babel/parser";
import { require as tsxRequire } from "tsx/cjs/api";
import { parseArchitectureAdrs } from "./architecture-adrs.mts";
import { parseMarkdownSections } from "./doc-markdown.mts";
import { cachedGlobMatcher } from "./glob-matcher.mts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DOC_OWNERSHIP_PATH = resolve(REPO_ROOT, "docs/doc-ownership.json");

export interface DocReference {
  anchor?: string;
  path: string;
  runbook?: {
    label: string;
    kind: "symptom" | "reference" | "procedure";
  };
}

type RawDocReference = string | DocReference;

export interface DeclaredTestOwnership {
  sources: string[];
  tests: string[];
}

export interface ReadingSelector {
  sources: string[];
  local?: DocReference[];
  contract?: DocReference[];
  required?: DocReference[];
}

interface RawMapping {
  requiredRefSets?: string[];
  alsoRead?: string[];
  background?: RawDocReference[];
  checks?: string[];
  docs: RawDocReference[];
  reading?: ReadingSelector[];
  required?: DocReference[];
  id: string;
  label: string;
  risk: "low" | "medium" | "high";
  rules?: string[];
  sources: string[];
  tier?: "specific" | "fallback";
  testOwnership?: DeclaredTestOwnership[];
}

/** A repo skill worth reading before recurring work on the matched paths. */
export interface SkillHint {
  skill: string;
  sources: string[];
}

export interface DocOwnershipRegistry {
  refSets?: Record<string, DocReference[]>;
  mappings?: RawMapping[];
  skills?: SkillHint[];
}

export interface PathFamily {
  background: DocReference[];
  checks: string[];
  docs: DocReference[];
  reading?: ReadingSelector[];
  required?: DocReference[];
  hardRules: string[];
  id: string;
  label: string;
  risk: "low" | "medium" | "high";
  scopedContext: string[];
  sourceGlobs: string[];
  tier: "specific" | "fallback";
}

type OwnershipGlobMatcher = (file: string) => boolean;

const ownershipGlobMatchers = new Map<string, OwnershipGlobMatcher>();

function escapeRegexCharacter(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function compileSimpleOwnershipGlob(pattern: string): RegExp | null {
  if (!/^[\w./*-]+$/.test(pattern) || pattern.includes("**/")) return null;

  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (index === 0 || pattern[index - 1] === "/") source += "(?!\\.)";
      if (pattern[index + 1] === "*") {
        source += "(?!.*\\/\\.)";
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else {
      source += escapeRegexCharacter(character);
    }
  }
  // eslint-disable-next-line security/detect-non-literal-regexp -- the source is built from a restricted glob alphabet
  return new RegExp(`${source}$`);
}

export function createOwnershipGlobMatcher(pattern: string): OwnershipGlobMatcher {
  const cached = ownershipGlobMatchers.get(pattern);
  if (cached) return cached;

  const compiled = compileSimpleOwnershipGlob(pattern);
  const fallback = cachedGlobMatcher(pattern);
  const matcher = compiled
    ? (file: string) => compiled.test(file)
    : (file: string) => file.includes("/.") || file.startsWith(".") ? matchesGlob(file, pattern) : fallback(file);
  ownershipGlobMatchers.set(pattern, matcher);
  return matcher;
}

function readDocOwnership(path: string = DOC_OWNERSHIP_PATH): DocOwnershipRegistry {
  return JSON.parse(readFileSync(path, "utf8")) as DocOwnershipRegistry;
}

/** Enumerate authored references without stripping curated runbook metadata. */
export function enumerateDocReferences(
  mapping: {
    requiredRefSets?: string[];
    docs: RawDocReference[];
    background?: RawDocReference[];
    reading?: ReadingSelector[];
    required?: DocReference[];
  },
  { includeBackground = true }: { includeBackground?: boolean } = {},
): DocReference[] {
  return [
    ...mapping.docs,
    ...expandRequired(mapping),
    ...(mapping.reading ?? []).flatMap((selector) => [
      ...(selector.local ?? []), ...(selector.contract ?? []), ...(selector.required ?? []),
    ]),
    ...(includeBackground ? mapping.background ?? [] : []),
  ].map((reference) => typeof reference === "string" ? { path: reference } : reference);
}

export function normalizeDocReference(reference: RawDocReference): DocReference {
  if (typeof reference === "string") return { path: reference };
  if (!reference.runbook) return reference;
  return reference.anchor ? { path: reference.path, anchor: reference.anchor } : { path: reference.path };
}

function expandRequired(mapping: Pick<RawMapping, "required" | "requiredRefSets">): DocReference[] {
  const refs = (mapping.requiredRefSets ?? []).flatMap((name) => {
    const set = registry.refSets?.[name];
    if (!Array.isArray(set)) throw new Error("Unknown requiredRefSet: " + name);
    return set;
  });
  return [...refs, ...mapping.required ?? []];
}

function normalizeMapping(mapping: RawMapping): PathFamily {
  return {
    background: enumerateDocReferences({ docs: mapping.background ?? [] }),
    checks: mapping.checks ?? [],
    docs: enumerateDocReferences({ docs: mapping.docs }),
    reading: mapping.id === "worker-api-auth" ? [...mapping.reading ?? [], ...endpointReading()] : mapping.reading,
    required: expandRequired(mapping),
    hardRules: mapping.rules ?? [],
    id: mapping.id,
    label: mapping.label,
    risk: mapping.risk,
    scopedContext: mapping.alsoRead ?? [],
    sourceGlobs: mapping.sources,
    tier: mapping.tier ?? "specific",
  };
}

export function matchesOwnershipGlob(file: string, pattern: string): boolean {
  return createOwnershipGlobMatcher(pattern)(file);
}

// Join the shared method/path catalog to the Worker's lazy handler imports.
// Only methods with a published section have an endpoint reading obligation.
function endpointReading(): ReadingSelector[] {
  // Native Node consumers also load this .mts registry. Worker dependencies
  // use extensionless imports, so resolve them through the scoped TS loader.
  const { ENDPOINT_DEFINITIONS, DYNAMIC_ENDPOINT_DESCRIPTORS } =
    tsxRequire("../../shared/lib/api-endpoints/index.ts", import.meta.url) as typeof import("../../shared/lib/api-endpoints/index.ts");
  const { DYNAMIC_API_PATHS } =
    tsxRequire("../../shared/lib/api-endpoints/paths.ts", import.meta.url) as typeof import("../../shared/lib/api-endpoints/paths.ts");
  const routes = new Map<string, string>();
  const root = resolve(REPO_ROOT, "worker/src/routes");
  for (const file of readdirSync(root).filter((name) => name.endsWith("-routes.ts")).sort()) {
    const source = readFileSync(resolve(root, file), "utf8");
    for (const block of source.split(/(?=\bdefine\w+\(\s*["'])/)) {
      const key = /^define\w+\(\s*["']([^"']+)["']/.exec(block)?.[1];
      const handler = /import\(["']\.\.\/((?:api|telegram|handlers)\/[^"']+|lib\/blacklist-summary-service)["']\)/.exec(block)?.[1];
      if (key && handler) routes.set(key, "worker/src/" + handler);
    }
  }
  const sections = new Map<string, DocReference>();
  for (const path of ["docs/api-reference.md", "docs/api-reference-admin.md"]) {
    const document = parseMarkdownSections(readFileSync(resolve(REPO_ROOT, path), "utf8"));
    for (const [anchor, range] of document.sections) {
      const title = /`((?:GET|POST|HEAD) \/api\/[^\x60?]+)`/.exec(document.lines[range.startLine])?.[1];
      if (title) sections.set(title, { path, anchor });
    }
  }
  const handlers = new Map<string, DocReference[]>();
  function bind(key: string, path: string, methods: readonly string[]) {
    const refs = methods.flatMap((method) => sections.get(method + " " + path) ?? []);
    if (!refs.length) return;
    const handler = routes.get(key);
    if (!handler) throw new Error("No Worker handler for documented endpoint " + key);
    handlers.set(handler, [...handlers.get(handler) ?? [], ...refs]);
  }
  for (const endpoint of ENDPOINT_DEFINITIONS) bind(endpoint.key, endpoint.path, endpoint.methods);
  for (const endpoint of DYNAMIC_ENDPOINT_DESCRIPTORS) {
    if (ENDPOINT_DEFINITIONS.some(({ key }) => key === endpoint.key)) continue;
    const path = endpoint.requestAttribution?.routePath ??
      Object.values(DYNAMIC_API_PATHS).find(({ pattern }) => pattern.source === endpoint.pattern.source)?.template;
    if (path) bind(endpoint.key, path, endpoint.methods);
  }

  // Shared implementations and test suites whose names differ from their handler.
  const companions: Record<string, string[]> = {
    "api/cache-handlers": ["api/__tests__/cache-passthrough.test.ts"],
    "api/og": ["api/og-legacy-redirects.json"],
    "api/mint-burn-flows": ["lib/mint-burn-pipeline/flow-aggregate.ts"],
    "api/safety-score-history-v2": ["api/__tests__/safety-score-history.test.ts"],
    "telegram/admin/admin-telegram-broadcast": ["telegram/admin/**"],
  };
  const api = "worker/src/api/";
  // The rankings endpoint reads through a shared handler and a dedicated cache.
  const rankings = handlers.get(api + "cache-handlers")?.find(({ anchor }) => anchor === "get-apiyield-rankings");
  if (rankings) handlers.set(api + "yield-rankings", [rankings]);
  const modules = [...handlers.keys()].filter((path) => path.startsWith(api)).sort((a, b) => b.length - a.length);
  const tests = readdirSync(resolve(REPO_ROOT, api, "__tests__")).sort();
  return [...handlers].map(([base, required]) => {
    const sources = [base + (existsSync(resolve(REPO_ROOT, base + ".tsx")) ? ".tsx" : ".ts")];
    if (base === api + "yield-rankings") sources[0] = base + "*.ts";
    if (existsSync(resolve(REPO_ROOT, base))) sources.push(base + "/**");
    for (const companion of companions[base.slice("worker/src/".length)] ?? []) sources.push("worker/src/" + companion);
    if (base.startsWith(api)) {
      for (const test of tests) {
        if (modules.find((path) => (api + test).startsWith(path)) === base) sources.push(api + "__tests__/" + test);
      }
    }
    return { sources, required };
  });
}

function enforcementIndex() {
  const byFile = new Map<string, DocReference[]>();
  const path = "docs/architecture.md";
  for (const adr of parseArchitectureAdrs(readFileSync(resolve(REPO_ROOT, path), "utf8"))) {
    if (adr.tombstone) continue;
    const enforcement = adr.segments.find(({ key }) => key === "Enforcement")?.value ?? "";
    for (const [, file] of enforcement.matchAll(/`([\w./-]+\.[\w]+)`/g)) {
      // A suite is not a production dependency. Bind a helper only when the
      // decision also names it as the implementation of an enforced lint rule.
      const implementation = file.replace("/__tests__/", "/").replace(/\.test\./, ".");
      const helper = enforcement.includes("`pharos/") && adr.body.some((line) =>
        !line.fenced && line.text.includes("`" + implementation + "`"));
      for (const target of new Set(helper ? [file, implementation] : [file])) {
        if (!existsSync(resolve(REPO_ROOT, target))) continue;
        byFile.set(target, [...byFile.get(target) ?? [], { path, anchor: "adr-" + adr.id }]);
      }
    }
  }
  return byFile;
}

const enforcement = enforcementIndex();
const require = createRequire(import.meta.url);
// Enforcement fixtures own their own ADRs. Importing a shared test harness
// is not a production enforcement edge.
const productionTargets = [...enforcement.keys()].filter((path) => !/\/(?:test-utils|__tests__)\//.test(path));
const enforcedNames = new Set(productionTargets.map((file) => basename(file, extname(file))));
const enforcedImports = new Map(productionTargets.flatMap((path) => [
  [path, path] as const, [path.slice(0, -extname(path).length), path] as const,
]));

function directImports(file: string): string[] {
  if (!/\.[cm]?[jt]sx?$/.test(file) || isAbsolute(file)) return [];
  const absolute = resolve(REPO_ROOT, file);
  if (!absolute.startsWith(REPO_ROOT + sep) || !existsSync(absolute) || !statSync(absolute).isFile()
    || !realpathSync(absolute).startsWith(REPO_ROOT + sep)) return [];
  const source = readFileSync(absolute, "utf8");
  // Avoid parsing unrelated files during a registry-wide signature audit.
  if (![...source.matchAll(/\/([\w.-]+)["']/g)].some(([, leaf]) =>
    enforcedNames.has(leaf.replace(/\.[cm]?[jt]sx?$/, "")))) return [];
  try {
    const { program } = parse(source, {
      sourceType: "unambiguous", plugins: file.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
    });
    return program.body.flatMap((node) => {
      if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") {
        return node.source ? [node.source.value] : [];
      }
      return [];
    });
  } catch {
    // Keep literal import evidence even in an incomplete worktree file.
    const { preProcessFile } = require("typescript") as typeof import("typescript");
    return preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName);
  }
}

export function deriveRequiredAdrs(file: string) {
  const targets = new Set([file]);
  for (const specifier of directImports(file)) {
    const path = specifier.startsWith(".") ? relative(REPO_ROOT, resolve(REPO_ROOT, dirname(file), specifier))
      : specifier.replace(/^@shared\//, "shared/").replace(/^@\//, "src/");
    const target = enforcedImports.get(path);
    if (target) targets.add(target);
  }
  return [...targets].flatMap((target) => (enforcement.get(target) ?? []).map((doc) => ({ doc, target })));
}

export function unmatchedOwnershipGlobs(db: DocOwnershipRegistry, tracked: readonly string[]): string[] {
  const failures: string[] = [];
  for (const m of db.mappings ?? []) {
    const owners = m.sources.map(createOwnershipGlobMatcher);
    for (const group of [m, ...m.reading ?? [], ...m.testOwnership ?? []]) {
      for (const glob of group.sources) {
        const match = createOwnershipGlobMatcher(glob);
        const selector = m.reading?.includes(group as ReadingSelector);
        if (!tracked.some((file) => match(file) && (!selector || owners.some((owner) => owner(file))))) {
          failures.push(m.id + ": " + glob);
        }
      }
    }
  }
  return failures;
}

const registry = readDocOwnership();

export const PATH_FAMILIES: PathFamily[] = (registry.mappings ?? []).map(normalizeMapping);
export const SKILL_HINTS: SkillHint[] = registry.skills ?? [];
export const DECLARED_TEST_OWNERSHIP: DeclaredTestOwnership[] = (registry.mappings ?? [])
  .flatMap((mapping) => mapping.testOwnership ?? []);
