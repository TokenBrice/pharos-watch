#!/usr/bin/env node
/**
 * Pack every cemetery logo into one WebP atlas plus a JSON manifest.
 *
 * Each `CEMETERY_ENTRIES` row resolves its logo exactly as the cemetery UI
 * does (`resolveCemeteryLogoUrl`). Every distinct source image becomes two
 * square cells side by side in the same atlas row: full colour, then a
 * grayscale copy computed with the CSS `grayscale(1)` matrix so the atlas
 * matches the look of today's `filter: grayscale()` logos. Rows that share
 * identical source bytes share cells. Rows without a logo are listed in the
 * manifest `missing` list; the UI renders an initial for them.
 *
 * Outputs (registered as the `cemetery-logo-atlas` generated artifact):
 * - public/logos/atlas/cemetery-atlas.webp
 * - src/lib/cemetery-logo-atlas.generated.json (manifest consumed by src/)
 * - scripts/maintenance/state/cemetery-logo-atlas-signature.json
 *
 * The packing, rendering and freshness logic is the scene kit's
 * (`scripts/lib/scene-atlas.ts`); this script is its cemetery configuration.
 *
 * libvips WebP bytes differ across platforms, so freshness is judged on an
 * INPUT signature (generator version, cell/encoder params, resolved source
 * bytes), never by re-encoding. `--check` recomputes that signature and the
 * manifest, and verifies the committed WebP still hashes to the value
 * recorded when it was written. Default mode is a no-op when the check
 * passes, avoiding WebP churn on another OS;
 * `--force` re-renders anyway.
 *
 *   npm run logos:cemetery-atlas
 *   npm run logos:cemetery-atlas -- --check
 *   npm run check:generated-artifacts -- --only=cemetery-logo-atlas
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CEMETERY_ENTRIES, resolveCemeteryLogoUrl } from "@shared/lib/cemetery-merged";
import {
  buildSceneAtlas,
  checkSceneAtlas,
  planSceneAtlas,
  readSceneAtlasInputs,
  type AtlasInputRow,
  type AtlasPaths,
  type AtlasPlan,
  type AtlasProblem,
  type BuildSceneAtlasResult,
  type SceneAtlasParams,
} from "../lib/scene-atlas";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const GENERATED_BY = "scripts/maintenance/build-cemetery-logo-atlas.ts";
const REFRESH_COMMAND = "npm run logos:cemetery-atlas";

/** Bump when rendering or layout logic changes so the signature rotates. */
export const ATLAS_GENERATOR_VERSION = 3;

/**
 * Cell edge in device pixels. The atlas serves logos drawn at ~12-40 CSS px
 * on 2x screens (24-80 device px). 48 px is native 2x for 24 CSS px and
 * sits at the median source resolution (50 px), so it keeps nearly all the
 * detail the sources have; the 40 CSS px upper end upsamples 1.67x, the same
 * factor today's 28 px logos apply to 50 px sources on 2x screens. 64 px cells
 * encode to 185-225 KB, over the 150 KB budget, for detail the sources mostly
 * do not contain.
 */
export const ATLAS_CELL_SIZE = 48;

/**
 * Transparent pixels between cells. Bilinear sampling at a cropped cell edge
 * and 4:2:0 chroma in lossy WebP both reach ~1-2 px across a boundary; the
 * gutter keeps a neighbour's colour out of every cell.
 */
export const ATLAS_CELL_GUTTER = 2;

/**
 * Measured at 48 px: q75/a100 142 KB, q70/a80 129 KB in the original cohort.
 * The 2026-10-31 freeze batch took the atlas to 153.7 KB at q70, so q66 held
 * the 125-row atlas at 148.7 KB. The 2026-11-02 freeze batch needs q64 to
 * keep the 127-row atlas under the 150 KB budget. FXD takes q64 to 150.6 KB;
 * q63 keeps the expanded atlas within that unchanged budget. The 2026-11-18
 * logo-resolution pass gives ten frozen rows sharper sources, which take q63
 * to 150.2 KB; q62 keeps them within the same budget. The listing-policy 2.0
 * freeze of FPI takes q62 (and q61) to 151.3 KB; q60 keeps it within the same budget.
 * Freezing pmUSD takes q60 to 150.5 KB; q59 keeps it within the same budget.
 * Freezing USDz takes q59 to 150.65 KB; q58 keeps it within the same budget.
 * The 2026-12-25 DEC-20261225-6 freeze batch (8 coins, 145 deaths) takes q58
 * to 159.4 KB (q52 153.4 KB); q49 keeps the expanded atlas within the 150 KB budget.
 */
export const ATLAS_WEBP_OPTIONS = {
  quality: 49,
  alphaQuality: 80,
  effort: 6,
} as const;

/** Plan §8 budget: one atlas, at most 150 KB. */
export const ATLAS_BYTE_BUDGET = 150_000;

export const ATLAS_IMAGE_PUBLIC_PATH = "/logos/atlas/cemetery-atlas.webp";

/**
 * Pixel-art sources keep hard pixel edges (nearest-neighbour) instead of
 * being smoothed by lanczos3. Keyed by resolved logo URL; a stale entry
 * fails the build so the list cannot silently drift.
 */
export const PIXEL_ART_LOGO_URLS: readonly string[] = ["/logos/mim-abracadabra.png"];

function atlasParams(image = ATLAS_IMAGE_PUBLIC_PATH, cellSize = ATLAS_CELL_SIZE, gutter = ATLAS_CELL_GUTTER): SceneAtlasParams {
  return { generatedBy: GENERATED_BY, generatorVersion: ATLAS_GENERATOR_VERSION, cellSize, gutter, webp: ATLAS_WEBP_OPTIONS, byteBudget: ATLAS_BYTE_BUDGET, image };
}

/** The kit's deterministic layout (`planSceneAtlas`) with the cemetery's cell size, gutter and pixel-art overrides. */
export function planCemeteryLogoAtlas(
  rows: readonly AtlasInputRow[],
  {
    cellSize = ATLAS_CELL_SIZE,
    gutter = ATLAS_CELL_GUTTER,
    pixelArtLogoUrls = PIXEL_ART_LOGO_URLS,
  }: { cellSize?: number; gutter?: number; pixelArtLogoUrls?: readonly string[] } = {},
): AtlasPlan {
  return planSceneAtlas(rows, atlasParams(ATLAS_IMAGE_PUBLIC_PATH, cellSize, gutter), pixelArtLogoUrls);
}

/** Read and hash each row's logo, resolved exactly as the cemetery UI does (`resolveCemeteryLogoUrl`). */
export function readAtlasInputs(
  rows: readonly { id: string; logo?: string }[],
  publicDir: string,
): { inputs: AtlasInputRow[]; bytesByUrl: Map<string, Buffer> } {
  return readSceneAtlasInputs(rows.map((row) => ({ id: row.id, logoUrl: resolveCemeteryLogoUrl(row.logo) })), publicDir);
}

/** Platform-stable freshness check (`checkSceneAtlas`): input signatures and the committed image hash. */
export async function checkCemeteryLogoAtlas(plan: AtlasPlan, paths: AtlasPaths, image = ATLAS_IMAGE_PUBLIC_PATH): Promise<AtlasProblem[]> {
  return checkSceneAtlas(plan, paths, atlasParams(image));
}

export async function buildCemeteryLogoAtlas({
  rows,
  paths,
  force = false,
  pixelArtLogoUrls = PIXEL_ART_LOGO_URLS,
  image = ATLAS_IMAGE_PUBLIC_PATH,
}: {
  rows: readonly { id: string; logo?: string }[];
  paths: AtlasPaths;
  force?: boolean;
  pixelArtLogoUrls?: readonly string[];
  image?: string;
}): Promise<BuildSceneAtlasResult> {
  const { inputs, bytesByUrl } = readAtlasInputs(rows, paths.publicDir);
  const plan = planCemeteryLogoAtlas(inputs, { pixelArtLogoUrls });
  return buildSceneAtlas({ plan, bytesByUrl, paths, params: atlasParams(image), force });
}

export function defaultAtlasPaths(): AtlasPaths {
  const publicDir = resolve(REPO_ROOT, "public");
  return {
    publicDir,
    imagePath: resolve(publicDir, `.${ATLAS_IMAGE_PUBLIC_PATH}`),
    manifestPath: resolve(REPO_ROOT, "src/lib/cemetery-logo-atlas.generated.json"),
    signaturePath: resolve(REPO_ROOT, "scripts/maintenance/state/cemetery-logo-atlas-signature.json"),
  };
}

const USAGE = `Usage: node --import tsx scripts/maintenance/build-cemetery-logo-atlas.ts [--check | --force]

  --check  Verify the committed atlas, manifest and signature against current inputs (no writes).
  --force  Re-render even when the committed outputs are current.`;

async function main(): Promise<void> {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { check: { type: "boolean" }, force: { type: "boolean" } },
    conflicts: [["check", "force"]],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const paths = defaultAtlasPaths();

  if (values.check === true) {
    const { inputs } = readAtlasInputs(CEMETERY_ENTRIES, paths.publicDir);
    const plan = planCemeteryLogoAtlas(inputs);
    const problems = await checkCemeteryLogoAtlas(plan, paths);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`[cemetery-logo-atlas] ${problem.kind}: ${problem.message}`);
      throw new Error(`Cemetery logo atlas is stale (${problems.length} problem(s)). Run \`${REFRESH_COMMAND}\`.`);
    }
    console.log(`Cemetery logo atlas is current (${plan.entries.length} rows, ${plan.sources.length} distinct logos, ${plan.missing.length} missing).`);
    return;
  }

  const result = await buildCemeteryLogoAtlas({ rows: CEMETERY_ENTRIES, paths, force: values.force === true });
  const { plan } = result;
  console.log(
    `${result.status === "current" ? "Cemetery logo atlas already current" : "Wrote cemetery logo atlas"}: `
      + `${plan.width}x${plan.height} (${plan.columns}x${plan.rows} cells of ${plan.cellSize} px), `
      + `${result.imageBytes} B, ${plan.entries.length} rows, ${plan.sources.length} distinct logos, `
      + `missing: ${plan.missing.join(", ") || "none"}`,
  );
}

runDirectCli(import.meta.url, main, { label: "build-cemetery-logo-atlas", usage: USAGE });
