/*
 * Ownership registry
 *
 * `docs/doc-ownership.json` stores only:
 *   - `runbooks`: curated labels and applicability for docs/README.md#runbook-index
 *   - `testOwnership`: non-import-graph source -> invariant test suites for PR selection
 *   - `mappings`: check families and their optional contract document for focused check planning
 *
 * No mandatory reading lists, requiredRefSets, rules, or ADR enforcement indexes live here.
 */
import { readFileSync } from "node:fs";
import { dirname, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cachedGlobMatcher } from "./glob-matcher.mts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DOC_OWNERSHIP_PATH = resolve(REPO_ROOT, "docs/doc-ownership.json");

export interface RunbookEntry {
  anchor?: string;
  sources?: string[];
  kind: "symptom" | "reference" | "procedure";
  label: string;
  path: string;
}

export interface DeclaredTestOwnership {
  sources: string[];
  tests: string[];
}

interface RawMapping {
  checks?: string[];
  doc?: string;
  id: string;
  label: string;
  risk: "low" | "medium" | "high";
  sources: string[];
  tier?: "specific" | "fallback";
}

export interface DocOwnershipRegistry {
  version?: number;
  purpose?: string;
  runbooks?: RunbookEntry[];
  testOwnership?: DeclaredTestOwnership[];
  mappings?: RawMapping[];
}

export interface PathFamily {
  checks: string[];
  doc?: string;
  id: string;
  label: string;
  risk: "low" | "medium" | "high";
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

function normalizeMapping(mapping: RawMapping): PathFamily {
  return {
    checks: mapping.checks ?? [],
    doc: mapping.doc,
    id: mapping.id,
    label: mapping.label,
    risk: mapping.risk,
    sourceGlobs: mapping.sources,
    tier: mapping.tier ?? "specific",
  };
}

export function matchesOwnershipGlob(file: string, pattern: string): boolean {
  return createOwnershipGlobMatcher(pattern)(file);
}

export function unmatchedOwnershipGlobs(db: DocOwnershipRegistry, tracked: readonly string[]): string[] {
  const failures: string[] = [];
  function check(label: string, sources: readonly string[]) {
    for (const glob of sources) {
      if (!tracked.some(createOwnershipGlobMatcher(glob))) failures.push(`${label}: ${glob}`);
    }
  }
  for (const mapping of db.mappings ?? []) check(mapping.id, mapping.sources);
  for (const runbook of db.runbooks ?? []) check(runbook.path, runbook.sources ?? []);
  for (const [index, entry] of (db.testOwnership ?? []).entries()) check(`testOwnership[${index}]`, entry.sources);
  return failures;
}

const registry = readDocOwnership();

export const PATH_FAMILIES: PathFamily[] = (registry.mappings ?? []).map(normalizeMapping);
export const DECLARED_TEST_OWNERSHIP: DeclaredTestOwnership[] = registry.testOwnership ?? [];
export const RUNBOOK_INDEX: RunbookEntry[] = registry.runbooks ?? [];
