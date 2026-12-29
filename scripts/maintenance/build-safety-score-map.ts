/** Build the daily or monthly Safety Score Map and its publication sidecars. */
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { DEFAULT_MAINTENANCE_API_BASE_URL } from "../lib/maintenance-api";
import { type Edition, type SafetyScoreMapCliIo, fetchAndValidateMapData, loadApiKey } from "../lib/safety-map/inputs";
import { unsupportedGlyphs } from "../lib/safety-map/layout";
import { buildMapSidecars } from "../lib/safety-map/summary";
import { composeMap, renderMap } from "../lib/safety-map/svg";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const OUT_DIR = resolve(import.meta.dirname, "../../agents/safety-score-map");

function parseCliArgs(argv: readonly string[]): {
  out: string | null;
  edition: Edition;
  issue: number | null;
  help: boolean;
} {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      out: { type: "string" },
      edition: { type: "string" },
      issue: { type: "string" },
    },
  });
  if (values.help === true) return { out: null, edition: "daily", issue: null, help: true };
  if (values.out != null && (typeof values.out !== "string" || !/\.png$/.test(values.out))) {
    throw new CliUsageError("--out must name a file ending in lowercase .png");
  }
  const edition = values.edition ?? "daily";
  if (edition !== "daily" && edition !== "monthly") {
    throw new CliUsageError(`--edition must be "daily" or "monthly" (got "${edition}")`);
  }
  let issue: number | null = null;
  if (values.issue != null) {
    issue = Number(values.issue);
    if (!Number.isInteger(issue) || issue < 1) throw new CliUsageError(`--issue must be a positive integer (got "${values.issue}")`);
  }
  return { out: typeof values.out === "string" ? values.out : null, edition, issue, help: false };
}

async function buildMap(options: {
  argv: readonly string[];
  apiKey?: string;
  baseUrl?: string;
  io: SafetyScoreMapCliIo;
}): Promise<void> {
  const { argv, apiKey: apiKeyOverride, baseUrl: baseUrlOverride, io } = options;
  const { out, edition, issue, help } = parseCliArgs(argv);
  if (help) {
    io.log("Usage: build-safety-score-map [--out file.png] [--edition daily|monthly] [--issue number]");
    return;
  }
  unsupportedGlyphs.clear();
  const apiKey = apiKeyOverride ?? loadApiKey();
  const baseUrl = baseUrlOverride?.trim() || process.env.PHAROS_API_BASE?.trim() || DEFAULT_MAINTENANCE_API_BASE_URL;

  const prepared = await fetchAndValidateMapData(apiKey, baseUrl, io);
  const { graded } = prepared;
  const scene = composeMap(prepared, edition, issue);
  const { svg, altText } = scene;

  // Archive naming uses the run date (UTC); the visible stamp uses asOfSec. A
  // Sep 1 run on Aug 31 data must not overwrite the August archive.
  //
  // One clock read feeds both, so `date` is always the UTC date of
  // `renderedAtSec` by construction — reading the clock again after the
  // screenshot would let a run straddle UTC midnight emit a mismatched pair,
  // and consumers key the dated archive off `date` (plan §11.2b rule 7).
  const renderedAtSec = Math.floor(Date.now() / 1000);
  const runDate = new Date(renderedAtSec * 1000).toISOString().slice(0, 10);
  const baseName = edition === "monthly" ? `safety-score-map-${runDate.slice(0, 7)}` : "safety-score-map-latest";
  const pngPath = out ? resolve(out) : resolve(OUT_DIR, `${baseName}.png`);
  const sidecar = (suffix: string) => pngPath.replace(/\.png$/, suffix);
  const svgPath = sidecar(".svg");
  const htmlPath = sidecar(".html");
  const manifestPath = sidecar(".manifest.json");

  // Refuse to publish backwards: a re-run of an old commit, or a delayed cron
  // racing a manual dispatch, must not overwrite a newer render.
  if (existsSync(manifestPath)) {
    const previous = JSON.parse(readFileSync(manifestPath, "utf8")) as { renderedAt?: string };
    if (previous.renderedAt && Date.parse(previous.renderedAt) > Date.now()) {
      throw new Error(`Existing manifest at ${manifestPath} was rendered in the future (${previous.renderedAt}) — refusing to publish backwards`);
    }
  }

  mkdirSync(dirname(pngPath), { recursive: true });
  writeFileSync(svgPath, svg);
  const rendered = await renderMap(scene, htmlPath, pngPath);

  const { table, alt, manifest } = buildMapSidecars(prepared, scene, edition, runDate, renderedAtSec, statSync(pngPath).size);
  writeFileSync(sidecar(".alt.json"), `${JSON.stringify(alt, null, 2)}\n`);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  io.log(`[safety-score-map] Wrote ${pngPath} (${rendered.width}x${rendered.height}, ${graded.length} graded coins)`);
  io.log(`\n--- alt text ---\n${altText}\n`);
  io.log(`--- per-tier table ---\n${table}\n`);
}

/**
 * In-process entrypoint with the CLI's process semantics: a guard failure
 * surfaces through `io.error` with the `[safety-score-map]` prefix and
 * reports exit code 1 (invalid output filenames report usage code 2), success reports 0. `apiKey`/`baseUrl` override the
 * environment so tests can drive a fixture API without spawning a child
 * process or loading `.env.local`; the direct-run block below stays the
 * real-process owner of the exit contract.
 */
export async function runSafetyScoreMapCli(
  options: {
    argv?: readonly string[];
    apiKey?: string;
    baseUrl?: string;
    io?: SafetyScoreMapCliIo;
  } = {},
): Promise<number> {
  const io: SafetyScoreMapCliIo = options.io ?? {
    log: (message) => process.stdout.write(`${message}\n`),
    warn: (message) => process.stderr.write(`${message}\n`),
    error: (message) => process.stderr.write(`${message}\n`),
  };
  try {
    await buildMap({
      argv: options.argv ?? process.argv.slice(2),
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      io,
    });
    return 0;
  } catch (error) {
    io.error(`[safety-score-map] ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof CliUsageError ? 2 : 1;
  }
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runSafetyScoreMapCli();
});
