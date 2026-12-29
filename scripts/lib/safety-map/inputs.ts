import { readEnvKey } from "../env-local";
import { fetchMaintenanceJson } from "../maintenance-api";
import { type MapSupplyFreshness, type MapTransportFreshness, assessMapSupplyFreshness, readMapTransportFreshness } from "../maintenance-api-freshness";
import { fitLayout } from "./composition";
import { type BandLayout, type Bubble, GRAVEL_FLOORS, type MapCoin, TIER_ORDER, type Tier } from "./layout";
import { type LogoRenderData, loadLogoDataUri } from "./logo-plate";
import { type SubgradeLaneSummary, type TierSummary, summarizeMapCoins, summarizeSubgradeLanes } from "./summary";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { type ConditionBand, PSI_HEX_COLORS } from "@shared/lib/classification";
import { getDisplayedPsi, getDisplayedPsiBasis } from "@shared/lib/psi-view-model";
import { admitSupplyBuckets, getCirculatingRawOrNull } from "@shared/lib/supply";
import type { ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import { ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { type StabilityIndexCurrent, StabilityIndexResponseSchema } from "@shared/types/stability";
import { type StablecoinListResponse, StablecoinListResponseSchema } from "@shared/types/supply";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ZodType } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LOGOS_JSON = resolve(REPO_ROOT, "data/logos.json");

// Below this share of graded cards joining a list row with real supply, the
// map is drawing floors instead of data.
const MIN_JOIN_COVERAGE = 0.95;

type MapReportCard = Pick<ReportCardsV9CurrentResponse["cards"][number], "id" | "score"> & {
  grade: NonNullable<ReportCardsV9CurrentResponse["cards"][number]["grade"]>;
};
type MapStablecoin = Pick<StablecoinListResponse["peggedAssets"][number], "id" | "symbol" | "circulating">;
type MapPsiCurrent = Pick<StabilityIndexCurrent, "score" | "band" | "avg24h" | "avg24hBand" | "computedAt">;

export type MapPsiBasis = "24H AVG" | "RAW";

export interface MapPsi {
  score: number;
  band: ConditionBand;
  basis: MapPsiBasis;
  computedAt: number;
}

interface FetchJsonResult {
  body: unknown;
  publicationStatus: string | null;
  transportFreshness: MapTransportFreshness;
}

export type Edition = "daily" | "monthly";

export function projectSafetyMapCoin(
  card: { id: string; grade: string; score: number },
  row: { symbol: string; circulating?: Record<string, number> } | undefined,
): MapCoin {
  const admission = admitSupplyBuckets(row?.circulating);
  const mcap = getCirculatingRawOrNull(row);
  const supplyUnavailableReason = mcap !== null ? null : !row ? "missing-list-row"
    : admission.status === "invalid" ? admission.reason : "absent";
  return { ...card, symbol: row?.symbol ?? card.id.toUpperCase(), tier: card.grade.charAt(0) as Tier,
    mcap, supplyUnavailableReason };
}

export function loadApiKey(): string {
  const key = readEnvKey("PHAROS_API_KEY");
  if (!key) throw new Error("PHAROS_API_KEY not found in env or .env.local");
  return key;
}

async function fetchJson(apiPath: string, apiKey: string, baseUrl: string): Promise<FetchJsonResult> {
  const { body, headers } = await fetchMaintenanceJson(apiPath, apiKey, { baseUrl, allowLocalFixture: true });
  return {
    body,
    publicationStatus: headers.get("X-Safety-Score-Status")?.trim().toLowerCase() ?? null,
    transportFreshness: readMapTransportFreshness(headers),
  };
}

function parseCanonicalPayload<T>(label: string, schema: ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (parsed.success) return parsed.data;
  throw new Error(formatCanonicalSchemaError(label, parsed.error));
}

function formatCanonicalSchemaError(label: string, error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  const path = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
  return `${label} response is malformed${path} — ${issue?.message ?? "canonical schema rejected it"}`;
}

export function parseMapReportCards(payload: unknown): {
  cards: MapReportCard[];
  methodologyVersion: string;
  asOfSec: number;
  updatedAt: number;
  publicationHealth: ReportCardsV9CurrentResponse["publicationHealth"];
} {
  const response = parseCanonicalPayload("Report-card", ReportCardsV9ReaderResponseSchema, payload);
  const cards = response.cards.map((card) => {
    // Technical gaps have no grade; they cannot enter any rendered grade band.
    if (card.ratingStatus === "pipeline-gap") return null;
    return { id: card.id, score: card.score, grade: card.grade! };
  }).filter((card): card is MapReportCard => card !== null);

  return {
    cards,
    methodologyVersion: response.methodology.version,
    asOfSec: response.asOfSec,
    updatedAt: response.updatedAt,
    publicationHealth: response.publicationHealth,
  };
}

export function parseMapStablecoins(payload: unknown): { peggedAssets: MapStablecoin[] } {
  const response = parseCanonicalPayload("Stablecoin", StablecoinListResponseSchema, payload);
  const ids = new Set<string>();
  const peggedAssets = response.peggedAssets.map((asset, index) => {
    if (asset.id.length === 0 || asset.symbol.length === 0) {
      throw new Error(`Stablecoin response is malformed — peggedAssets[${index}] needs id and symbol`);
    }
    if (ids.has(asset.id)) throw new Error(`Duplicate stablecoin id "${asset.id}" — refusing to build an ambiguous supply join`);
    ids.add(asset.id);
    // No per-bucket numeric revalidation here: StablecoinListResponseSchema's
    // SupplyBucketsSchema (z.record(z.string(), z.number().finite().nonnegative()))
    // already rejects negative and non-finite buckets before parseCanonicalPayload
    // returns, so the former Number.isFinite/value < 0 checks were unreachable.
    return { id: asset.id, symbol: asset.symbol, circulating: asset.circulating };
  });
  return { peggedAssets };
}

export function parseMapPsi(payload: unknown): MapPsiCurrent {
  const response = parseCanonicalPayload("PSI", StabilityIndexResponseSchema, payload);
  if (response.current === null) {
    throw new Error("PSI response is malformed — expected a current reading");
  }
  const { current } = response;
  const validateScore = (value: number, field: string): void => {
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error(`PSI response is malformed — ${field} must be finite and in the 0-100 range`);
    }
  };
  const validateBand = (value: string, field: string): void => {
    if (!Object.hasOwn(PSI_HEX_COLORS, value)) {
      throw new Error(`PSI response is malformed — ${field} is not a recognized condition band`);
    }
  };

  validateScore(current.score, "current.score");
  validateBand(current.band, "current.band");
  if (!Number.isFinite(current.computedAt) || !Number.isInteger(current.computedAt)) {
    throw new Error("PSI response is malformed — current.computedAt must be a finite integer");
  }
  if ((current.avg24h === undefined) !== (current.avg24hBand === undefined)) {
    throw new Error("PSI response is malformed — current.avg24h and current.avg24hBand must appear together");
  }
  if (current.avg24h !== undefined && current.avg24hBand !== undefined) {
    validateScore(current.avg24h, "current.avg24h");
    validateBand(current.avg24hBand, "current.avg24hBand");
  }
  return {
    score: current.score,
    band: current.band,
    ...(current.avg24h !== undefined ? { avg24h: current.avg24h } : {}),
    ...(current.avg24hBand !== undefined ? { avg24hBand: current.avg24hBand } : {}),
    computedAt: current.computedAt,
  };
}

export function selectMapPsi(current: MapPsiCurrent): MapPsi {
  const displayed = getDisplayedPsi(current);
  return {
    score: displayed.score,
    band: displayed.band as ConditionBand,
    basis: getDisplayedPsiBasis(current) === "rolling 24h avg" ? "24H AVG" : "RAW",
    computedAt: current.computedAt,
  };
}

export interface PreparedMapData {
  reportCardsResult: FetchJsonResult;
  reportCards: ReturnType<typeof parseMapReportCards>;
  psi: MapPsi;
  supplyFreshness: MapSupplyFreshness;
  graded: MapCoin[];
  unjoined: string[];
  notRatedCount: number;
  tiers: TierSummary[];
  lanes: SubgradeLaneSummary;
  bands: BandLayout[];
  k: number;
  gravelFloor: number;
  logos: Map<string, LogoRenderData | null>;
  missingLogos: Bubble[];
}

export async function fetchAndValidateMapData(
  apiKey: string,
  baseUrl: string,
  io: SafetyScoreMapCliIo,
): Promise<PreparedMapData> {
  io.log(`[safety-score-map] Fetching canonical data from ${baseUrl}`);
  const [reportCardsResult, listResult, psiResult] = await Promise.all([
    fetchJson(API_PATHS.reportCardsV9(), apiKey, baseUrl),
    fetchJson(API_PATHS.stablecoins(), apiKey, baseUrl),
    fetchJson(API_PATHS.stabilityIndex(), apiKey, baseUrl),
  ]);
  const reportCards = parseMapReportCards(reportCardsResult.body);
  const list = parseMapStablecoins(listResult.body);
  const psi = selectMapPsi(parseMapPsi(psiResult.body));
  const nowSec = Math.floor(Date.now() / 1000);
  const psiAgeSec = nowSec - psi.computedAt;
  if (psiAgeSec < 0) throw new Error(`PSI reading is ${(psiAgeSec / 60).toFixed(1)}m old — refusing to render a future-dated level`);
  if (psiAgeSec >= API_FRESHNESS_MAX_AGE_SEC.stabilityIndex) throw new Error(`PSI reading is ${(psiAgeSec / 60).toFixed(1)}m old (must be under ${API_FRESHNESS_MAX_AGE_SEC.stabilityIndex / 60}m) — refusing to render a stale level`);
  const supplyFreshness = assessMapSupplyFreshness(listResult.transportFreshness, nowSec);
  if (supplyFreshness.status !== "fresh") {
    throw new Error(`Stablecoin supply freshness ${supplyFreshness.status}: ${supplyFreshness.reason} (maxAgeSec=${supplyFreshness.maxAgeSec}, sourceUpdatedAtSec=${supplyFreshness.sourceUpdatedAtSec}) — refusing to render unadmitted supply`);
  }

  const listById = new Map(list.peggedAssets.map((asset) => [asset.id, asset]));
  const graded: MapCoin[] = [];
  const unjoined: string[] = [];
  let notRatedCount = 0;
  for (const card of reportCards.cards) {
    const tier = card.grade.charAt(0) as Tier;
    if (card.grade === "NR") {
      notRatedCount += 1;
      continue;
    }
    if (!TIER_ORDER.includes(tier)) throw new Error(`Unknown grade "${card.grade}" for ${card.id} — the tier map (${TIER_ORDER.join("/")}) is out of date`);
    const row = listById.get(card.id);
    const coin = projectSafetyMapCoin({ id: card.id, grade: card.grade, score: card.score as number }, row);
    if (coin.mcap === null) {
      unjoined.push(card.id);
      io.warn(`[safety-score-map] ${card.id}: ${!row ? "no list row" : "unavailable circulating supply"} — drawn at the size floor`);
    }
    graded.push(coin);
  }
  if (graded.length === 0) throw new Error("No graded coins returned — refusing to render an empty map");
  const joinCoverage = 1 - unjoined.length / graded.length;
  if (joinCoverage < MIN_JOIN_COVERAGE) throw new Error(`Supply join coverage ${(joinCoverage * 100).toFixed(1)}% is below ${(MIN_JOIN_COVERAGE * 100).toFixed(0)}% (${unjoined.length}/${graded.length} unjoined) — the map would be drawing floors, not data`);

  const tiers = summarizeMapCoins(graded);
  const lanes = summarizeSubgradeLanes(graded);

  const { bands, k, gravelFloor } = fitLayout(graded);
  if (gravelFloor !== GRAVEL_FLOORS[0]) {
    io.warn(`[safety-score-map] Census outgrew the ${GRAVEL_FLOORS[0]}px marker floor; rendered at the ${gravelFloor}px fallback`);
  }
  const logos = new Map<string, LogoRenderData | null>();
  const logosById = JSON.parse(readFileSync(LOGOS_JSON, "utf8")) as Record<string, string>;
  const allBubbles = bands.flatMap((band) => band.bubbles);
  await Promise.all(allBubbles.map(async (bubble) => {
    const path = logosById[bubble.coin.id];
    logos.set(bubble.coin.id, path ? await loadLogoDataUri(path, Math.ceil(bubble.r * 2)) : null);
  }));
  const missingLogos = allBubbles.filter((bubble) => !logos.get(bubble.coin.id));
  if (missingLogos.length > 0) io.warn(`[safety-score-map] No logo for ${missingLogos.length} coins: ${missingLogos.slice(0, 12).map((b) => b.coin.id).join(", ")}${missingLogos.length > 12 ? ", …" : ""}`);

  io.log(`[safety-score-map] Render input graded=${graded.length} notRated=${notRatedCount} missingLogos=${missingLogos.length}`);
  return { reportCardsResult, reportCards, psi, supplyFreshness, graded, unjoined, notRatedCount, tiers, lanes, bands, k, gravelFloor, logos, missingLogos };
}

export interface SafetyScoreMapCliIo {
  log: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}
