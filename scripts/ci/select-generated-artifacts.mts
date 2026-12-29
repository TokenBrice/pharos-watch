#!/usr/bin/env node

import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { collectChangedFiles, collectStagedFiles, parseChangedFileArgs } from "../lib/changed-files.mts";
import { runDirectCli } from "../lib/cli-args.mjs";
import { cachedGlobMatcher } from "../lib/glob-matcher.mts";

interface GeneratedArtifactDefinition {
  id: string;
  sourcePaths: readonly string[];
  outputPaths?: readonly string[];
  dependsOn?: readonly string[];
}

interface CompiledRegistryIndex {
  /** Exact literal pattern -> matching artifact IDs (`O(1)` Set/Map lookup). */
  literalToIds: Map<string, string[]>;
  /** Literal directory prefix (without trailing slash) -> matching artifact IDs (`path.startsWith(pattern + "/")`). */
  dirPrefixToIds: Map<string, string[]>;
  /** Non-literal glob matchers compiled once via `cachedGlobMatcher`. */
  globEntries: Array<{ matcher: (file: string) => boolean; id: string }>;
  /** Dependency -> direct dependent artifact IDs for `O(V + E)` closure expansion. */
  dependentsById: Map<string, string[]>;
}

const GLOB_META_RE = /[*?[{]/;
const compiledRegistryCache = new WeakMap<readonly GeneratedArtifactDefinition[], CompiledRegistryIndex>();

function pushMapped(map: Map<string, string[]>, key: string, id: string): void {
  let bucket = map.get(key);
  if (!bucket) map.set(key, bucket = []);
  if (!bucket.includes(id)) bucket.push(id);
}

function compileRegistryIndex(registry: readonly GeneratedArtifactDefinition[]): CompiledRegistryIndex {
  const cached = compiledRegistryCache.get(registry);
  if (cached) return cached;

  const literalToIds = new Map<string, string[]>();
  const dirPrefixToIds = new Map<string, string[]>();
  const globEntries: Array<{ matcher: (file: string) => boolean; id: string }> = [];
  const dependentsById = new Map<string, string[]>();

  for (const artifact of registry) {
    const seenPatterns = new Set<string>();
    for (const pattern of [...artifact.sourcePaths, ...(artifact.outputPaths ?? [])]) {
      if (seenPatterns.has(pattern)) continue;
      seenPatterns.add(pattern);
      if (GLOB_META_RE.test(pattern)) {
        globEntries.push({ matcher: cachedGlobMatcher(pattern), id: artifact.id });
      } else {
        pushMapped(literalToIds, pattern, artifact.id);
        const dirPrefix = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
        if (dirPrefix.length > 0) pushMapped(dirPrefixToIds, dirPrefix, artifact.id);
      }
    }
    for (const dependency of artifact.dependsOn ?? []) {
      pushMapped(dependentsById, dependency, artifact.id);
    }
  }

  const compiled: CompiledRegistryIndex = { literalToIds, dirPrefixToIds, globEntries, dependentsById };
  compiledRegistryCache.set(registry, compiled);
  return compiled;
}

export function selectChangedGeneratedArtifactIds(
  changedFiles: readonly string[],
  registry: readonly GeneratedArtifactDefinition[] = GENERATED_ARTIFACT_REGISTRY,
): string[] {
  if (changedFiles.length === 0) return [];
  const index = compileRegistryIndex(registry);
  const selected = new Set<string>();

  for (const file of changedFiles) {
    // 1. O(1) exact literal match
    const exactIds = index.literalToIds.get(file);
    if (exactIds) {
      for (const id of exactIds) selected.add(id);
    }
    // 2. O(path depth) directory-prefix match (`file.startsWith(pattern + "/")`, e.g. `coins.client.detail/*`)
    if (index.dirPrefixToIds.size > 0) {
      for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
        const dirIds = index.dirPrefixToIds.get(file.slice(0, slash));
        if (dirIds) {
          for (const id of dirIds) selected.add(id);
        }
      }
    }
    // 3. Precompiled glob matchers (skip artifacts already selected)
    for (const { matcher, id } of index.globEntries) {
      if (!selected.has(id) && matcher(file)) selected.add(id);
    }
  }

  // O(V + E) transitive dependent propagation
  const queue = [...selected];
  while (queue.length > 0) {
    const id = queue.pop()!;
    for (const dependent of index.dependentsById.get(id) ?? []) {
      if (!selected.has(dependent)) {
        selected.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return registry.filter((artifact) => selected.has(artifact.id)).map((artifact) => artifact.id);
}

export function runSelector(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env) {
  const { base, head, rest, staged } = parseChangedFileArgs(argv, env);
  if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(", ")}`);
  return selectChangedGeneratedArtifactIds(staged ? collectStagedFiles() : collectChangedFiles({ base, head }));
}

runDirectCli(import.meta.url, () => {
  process.stdout.write(`${runSelector().join(",")}\n`);
});
