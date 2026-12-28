#!/usr/bin/env node
/**
 * Generate 32px/100px WebP stablecoin logos and 56px/100px WebP chain icons.
 *
 * Stablecoin sources must exceed 64px and 2500 bytes; chain rasters are
 * converted regardless of source dimensions, without enlargement.
 * The generated map records each canonical source's available pixel sizes.
 *
 * Registered as the `compact-logos` generated artifact in
 * scripts/lib/automation-registry.mjs. Both the WebP outputs under
 * `public/{logos,chains}/compact/` and `src/lib/logo-variants.generated.json`
 * are gitignored build outputs: `--map-only` writes or checks only the
 * variant map (used during `npm run bootstrap:generated`), while default mode
 * regenerates every WebP and map output, prunes compact assets whose source
 * logo is gone, and refuses basename collisions (two source logos compacting
 * to the same .webp name). `--check` verifies the outputs on disk without
 * writing (`--check --map-only` verifies only the variant map).
 *
 * Manual invocation:  npm run logos:compact
 * Map-only bootstrap: npm run logos:compact -- --map-only
 * Full local check:   npm run logos:compact -- --check
 */
import sharp from "sharp";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

const SIZE_THRESHOLD = 64;   // px — either dimension exceeding this triggers generation
const BYTES_THRESHOLD = 2500; // bytes — file must also exceed this
const ALLOWED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const RENDER_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const run = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

export interface CompactLogoPaths {
  logosDir: string;
  compactDir: string;
  mapPath: string;
  chainsDir?: string;
  compactChainsDir?: string;
}

export type CompactLogoProblemKind =
  | "collision"
  | "missing-output"
  | "stale-output"
  | "orphan-output"
  | "stale-map";

export interface CompactLogoProblem {
  kind: CompactLogoProblemKind;
  message: string;
}

export interface PlannedVariant {
  sourceName: string;
  outName: string;
  canonicalSrc: string;
  compactSrc: string;
  size: number;
  sourcePath: string;
  outputDir: string;
}

interface CompactLogoPlan {
  variants: PlannedVariant[];
  collisions: string[];
  outputDirs: string[];
}

export interface GenerateCompactLogosResult {
  ok: boolean;
  problems: CompactLogoProblem[];
  generated: number;
  pruned: string[];
  bytesOriginal: number;
  bytesCompact: number;
}

export interface CheckCompactLogosResult {
  ok: boolean;
  problems: CompactLogoProblem[];
  variantCount: number;
}

export function defaultCompactLogoPaths(): CompactLogoPaths {
  return {
    logosDir: resolve(REPO_ROOT, "public/logos"),
    compactDir: resolve(REPO_ROOT, "public/logos/compact"),
    mapPath: resolve(REPO_ROOT, "src/lib/logo-variants.generated.json"),
    chainsDir: resolve(REPO_ROOT, "public/chains"),
    compactChainsDir: resolve(REPO_ROOT, "public/chains/compact"),
  };
}

async function buildCompactLogoPlan(paths: CompactLogoPaths): Promise<CompactLogoPlan> {
  const collections = [
    { sourceDir: paths.logosDir, outputDir: paths.compactDir, prefix: "/logos", sizes: [32, 100], gated: true },
    ...(paths.chainsDir && paths.compactChainsDir
      ? [{ sourceDir: paths.chainsDir, outputDir: paths.compactChainsDir, prefix: "/chains", sizes: [56, 100], gated: false }]
      : []),
  ];

  const variants: PlannedVariant[] = [];
  const sourceNamesByOutName = new Map<string, string[]>();

  for (const collection of collections) {
    const entries = readdirSync(collection.sourceDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ALLOWED_EXTS.has(extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort();
    const qualifies = await mapWithConcurrency(entries, RENDER_CONCURRENCY, async (name) => {
      const sourcePath = resolve(collection.sourceDir, name);
      if (!collection.gated) return true;
      if (statSync(sourcePath).size <= BYTES_THRESHOLD) return false;
      const { width = 0, height = 0 } = await sharp(sourcePath).metadata();
      return width > SIZE_THRESHOLD || height > SIZE_THRESHOLD;
    });
    for (let index = 0; index < entries.length; index += 1) {
      if (!qualifies[index]) continue;
      const name = entries[index]!;
      const sourcePath = resolve(collection.sourceDir, name);
      const baseName = basename(name, extname(name));
      for (const size of collection.sizes) {
        const outName = `${baseName}${size === 100 ? "-100" : ""}.webp`;
        variants.push({
          sourceName: name,
          sourcePath,
          outputDir: collection.outputDir,
          size,
          outName,
          canonicalSrc: `${collection.prefix}/${name}`,
          compactSrc: `${collection.prefix}/compact/${outName}`,
        });
        const outputPath = resolve(collection.outputDir, outName);
        const sources = sourceNamesByOutName.get(outputPath) ?? [];
        sources.push(name);
        sourceNamesByOutName.set(outputPath, sources);
      }
    }
  }

  const collisions = [...sourceNamesByOutName.entries()]
    .filter(([, sourceNames]) => sourceNames.length > 1)
    .map(([outName, sourceNames]) => sourceNames.sort().join(" + ") + ` both produce ${outName}`)
    .sort();

  return { variants, collisions, outputDirs: collections.map((collection) => collection.outputDir) };
}

function renderCompactVariant(srcPath: string, size: number): Promise<Buffer> {
  return sharp(srcPath)
    .resize(size, size, { fit: "contain", withoutEnlargement: true, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 82 })
    .toBuffer();
}

/**
 * Per collection, its sizes and the source names that have variants. The client derives each
 * path from the naming above (src/lib/logo-variants.ts), so the eagerly bundled map stays small.
 */
function renderVariantMap(variants: readonly PlannedVariant[]): string {
  const map: Record<string, { sizes: Set<number>; sources: Set<string> }> = {};
  for (const variant of variants) {
    const prefix = variant.canonicalSrc.slice(0, variant.canonicalSrc.lastIndexOf("/"));
    const collection = (map[prefix] ??= { sizes: new Set(), sources: new Set() });
    collection.sizes.add(variant.size);
    collection.sources.add(variant.sourceName);
  }
  const sortedMap = Object.fromEntries(Object.entries(map).sort(([left], [right]) => left.localeCompare(right))
    .map(([prefix, { sizes, sources }]) => [prefix, {
      sizes: [...sizes].sort((left, right) => left - right),
      sources: [...sources].sort((left, right) => left.localeCompare(right)),
    }]));
  return `${JSON.stringify(sortedMap, null, 2)}\n`;
}

/** Compact-dir entries that no planned variant claims. Sorted for reports. */
function findOrphanOutputs(compactDir: string, expectedNames: ReadonlySet<string>): string[] {
  if (!existsSync(compactDir)) return [];
  return readdirSync(compactDir)
    .filter((name) => !expectedNames.has(name))
    .sort();
}

export async function generateCompactLogos(
  paths: CompactLogoPaths = defaultCompactLogoPaths(),
  options: { mapOnly?: boolean } = {},
): Promise<GenerateCompactLogosResult> {
  const plan = await buildCompactLogoPlan(paths);
  const collisionProblems: CompactLogoProblem[] = plan.collisions.map((message) => ({
    kind: "collision" as const,
    message: `${message}; rename one source logo so each gets its own compact variant`,
  }));

  if (collisionProblems.length > 0) {
    return {
      ok: false,
      problems: collisionProblems,
      generated: 0,
      pruned: [],
      bytesOriginal: 0,
      bytesCompact: 0,
    };
  }

  if (options.mapOnly) {
    writeFileSync(paths.mapPath, renderVariantMap(plan.variants));
    return { ok: true, problems: [], generated: 0, pruned: [], bytesOriginal: 0, bytesCompact: 0 };
  }

  for (const outputDir of plan.outputDirs) mkdirSync(outputDir, { recursive: true });

  const renderedSizes = await mapWithConcurrency(plan.variants, RENDER_CONCURRENCY, async (variant) => {
    const outPath = resolve(variant.outputDir, variant.outName);
    const buffer = await renderCompactVariant(variant.sourcePath, variant.size);
    writeFileSync(outPath, buffer);
    return buffer.length;
  });

  let bytesOriginal = 0;
  let bytesCompact = 0;
  const countedSources = new Set<string>();
  for (let index = 0; index < plan.variants.length; index += 1) {
    const srcPath = plan.variants[index]!.sourcePath;
    if (!countedSources.has(srcPath)) {
      bytesOriginal += statSync(srcPath).size;
      countedSources.add(srcPath);
    }
    bytesCompact += renderedSizes[index]!;
  }

  writeFileSync(paths.mapPath, renderVariantMap(plan.variants));

  const pruned: string[] = [];
  for (const outputDir of plan.outputDirs) {
    const expectedNames = new Set(plan.variants.filter((variant) => variant.outputDir === outputDir).map((variant) => variant.outName));
    for (const orphan of findOrphanOutputs(outputDir, expectedNames)) {
      rmSync(resolve(outputDir, orphan), { recursive: true });
      pruned.push(resolve(outputDir, orphan));
    }
  }

  return { ok: true, problems: [], generated: plan.variants.length, pruned, bytesOriginal, bytesCompact };
}

export async function checkCompactLogos(
  paths: CompactLogoPaths = defaultCompactLogoPaths(),
  options: { mapOnly?: boolean } = {},
): Promise<CheckCompactLogosResult> {
  const plan = await buildCompactLogoPlan(paths);
  const collisionProblems: CompactLogoProblem[] = plan.collisions.map((message) => ({
    kind: "collision" as const,
    message,
  }));

  // A colliding plan makes the expected output set ambiguous; freshness of
  // individual outputs is meaningless until the source logos are renamed.
  if (collisionProblems.length > 0) {
    return { ok: false, problems: collisionProblems, variantCount: plan.variants.length };
  }

  const problems: CompactLogoProblem[] = [];
  if (!options.mapOnly) {
    for (const outputDir of plan.outputDirs) {
      const expectedNames = new Set(plan.variants.filter((variant) => variant.outputDir === outputDir).map((variant) => variant.outName));
      for (const orphan of findOrphanOutputs(outputDir, expectedNames)) {
        problems.push({
          kind: "orphan-output",
          message: `${resolve(outputDir, orphan)} has no qualifying source logo`,
        });
      }
    }

    const variantProblems = await mapWithConcurrency(plan.variants, RENDER_CONCURRENCY, async (variant): Promise<CompactLogoProblem | null> => {
      const outPath = resolve(variant.outputDir, variant.outName);
      if (!existsSync(outPath)) {
        return { kind: "missing-output", message: `${variant.outName} is missing` };
      }
      const expected = await renderCompactVariant(variant.sourcePath, variant.size);
      if (!readFileSync(outPath).equals(expected)) {
        return {
          kind: "stale-output",
          message: `${variant.outName} does not match a fresh render of ${variant.sourceName}`,
        };
      }
      return null;
    });
    for (const problem of variantProblems) {
      if (problem) problems.push(problem);
    }
  }

  const expectedMap = renderVariantMap(plan.variants);
  if (!existsSync(paths.mapPath) || readFileSync(paths.mapPath, "utf8") !== expectedMap) {
    problems.push({
      kind: "stale-map",
      message: `${paths.mapPath} does not match the rendered variant map`,
    });
  }

  return { ok: problems.length === 0, problems, variantCount: plan.variants.length };
}

async function main(): Promise<void> {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { check: { type: "boolean" }, "map-only": { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, "Usage: npm run logos:compact -- [--check] [--map-only]")) return;
  const paths = defaultCompactLogoPaths();
  const mapOnly = values["map-only"] === true;

  if (values.check) {
    const result = await checkCompactLogos(paths, { mapOnly });
    if (!result.ok) {
      for (const problem of result.problems) {
        console.error(`[compact-logos] ${problem.kind}: ${problem.message}`);
      }
      const repair = mapOnly ? "npm run logos:compact -- --map-only" : "npm run logos:compact";
      console.error(
        `Compact logos are stale (${result.problems.length} problem(s)). Run \`${repair}\`.`,
      );
      process.exit(1);
    }
    console.log(
      mapOnly
        ? `Compact logo map is current (${result.variantCount} planned variants).`
        : `Compact logos are current (${result.variantCount} variants).`,
    );
    return;
  }

  const result = await generateCompactLogos(paths, { mapOnly });
  if (!result.ok) {
    for (const problem of result.problems) {
      console.error(`[compact-logos] ${problem.kind}: ${problem.message}`);
    }
    process.exit(1);
  }

  if (mapOnly) {
    console.log(`Map written to: ${paths.mapPath}`);
    return;
  }

  const savedKB = ((result.bytesOriginal - result.bytesCompact) / 1024).toFixed(1);
  console.log(`Generated ${result.generated} compact variants.`);
  if (result.pruned.length > 0) {
    console.log(`Pruned ${result.pruned.length} orphaned compact asset(s): ${result.pruned.join(", ")}`);
  }
  console.log(`Total original size: ${(result.bytesOriginal / 1024).toFixed(1)} KB`);
  console.log(`Total compact size:  ${(result.bytesCompact / 1024).toFixed(1)} KB`);
  console.log(`Saved: ${savedKB} KB`);
  console.log(`Map written to: ${paths.mapPath}`);
}

runDirectCli(import.meta.url, main);
