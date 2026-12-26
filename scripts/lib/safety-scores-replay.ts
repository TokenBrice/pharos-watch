import { readFile } from "node:fs/promises";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { toSiteDataPath } from "@shared/lib/site-data-lane";
import { SAFETY_MAP_TEASER_MOBILE_WIDTH } from "@shared/lib/safety-map-artifacts";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import type { ReportCardsV9TableResponse } from "@shared/types/report-cards-v9-projections";
import type { StablecoinData } from "@shared/types/supply";

export const MAP_IMAGE = "/safety-scores/map.webp";
export const MOBILE_MAP_IMAGE = `${MAP_IMAGE}?w=${SAFETY_MAP_TEASER_MOBILE_WIDTH}`;
export const V9_TABLE_PATH = API_PATHS.reportCardsV9Table();
const REPLAY_FIXTURES = new URL("../maintenance/lighthouse-replay/safety-scores/", import.meta.url);

export async function loadSafetyScoresReplay() {
  const fixtures = new Map([
    [MOBILE_MAP_IMAGE, "map-400.webp"],
    [MAP_IMAGE, "map.webp"],
    [V9_TABLE_PATH, "v9-table.json"],
    [API_PATHS.stablecoins(), "stablecoins.json"],
    [API_PATHS.homepageSnapshot(), "homepage-snapshot.json"],
  ]);
  const replay = new Map<string, { file: Buffer; filePath: string }>();
  await Promise.all([...fixtures].map(async ([url, filePath]) => {
    let file = await readFile(new URL(filePath, REPLAY_FIXTURES));
    if (url === V9_TABLE_PATH) {
      // The synthetic publication must outrank any older preview embedded by the build.
      const table = JSON.parse(file.toString("utf8")) as ReportCardsV9TableResponse;
      const now = Math.floor(Date.now() / 1000);
      table.asOfSec = now - 60;
      table.updatedAt = now;
      table.publicationHealth.acceptedAtSec = now;
      table.publicationHealth.attemptedAtSec = now;
      file = Buffer.from(JSON.stringify(table));
    }
    const fixture = { file, filePath };
    replay.set(url, fixture);
    if (url.startsWith("/api/")) replay.set(toSiteDataPath(url), fixture);
    if (url === API_PATHS.stablecoins()) {
      const parsed = JSON.parse(file.toString("utf8")) as { peggedAssets?: StablecoinData[] };
      const mcaps: Record<string, number | null> = {};
      for (const asset of parsed.peggedAssets ?? []) mcaps[asset.id] = getCirculatingRawOrNull(asset);
      const mcapsFixture = {
        file: Buffer.from(JSON.stringify({ mcaps, updatedAt: Math.floor(Date.now() / 1000) })),
        filePath,
      };
      replay.set(API_PATHS.stablecoinMcaps(), mcapsFixture);
      replay.set(toSiteDataPath(API_PATHS.stablecoinMcaps()), mcapsFixture);
    }
  }));
  return replay;
}
