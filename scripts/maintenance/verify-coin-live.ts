import { existsSync } from "node:fs";
import { API_FRESHNESS_MAX_AGE_SEC, DETAIL_HISTORY_FALLBACK_REASON } from "@shared/lib/api-freshness";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { STATUS_SYSTEM_FRESHNESS_SEC } from "@shared/lib/public-health";
import { ReportCardsV9DetailResponseSchema } from "@shared/types/report-cards-v9-projections";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { StablecoinDetailResponseSchema } from "@shared/types/supply";
import { HealthResponseSchema } from "@shared/types/status/public-health";
import { DEFAULT_MAINTENANCE_API_BASE_URL, buildMaintenanceApiRequest } from "../lib/maintenance-api";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export function evaluateLiveCoin(coin: string, data: { detail: unknown; card: unknown; health: unknown }, nowSec = Math.floor(Date.now() / 1000)) {
  const detail = StablecoinDetailResponseSchema.safeParse(data.detail).data;
  const health = HealthResponseSchema.pick({ status: true, timestamp: true, assessedAt: true }).safeParse(data.health).data;
  const card = ReportCardsV9DetailResponseSchema.safeParse(data.card).data;
  const { reportCards } = API_FRESHNESS_MAX_AGE_SEC;
  // Observation clocks pass the 600 s endpoint budget between two normal syncs, so allow one missed run.
  const stablecoins = 2 * DATA_SURFACE_DESCRIPTORS.stablecoins.producerIntervalSec;
  const fresh = (timestamp: number | undefined | null, maxAgeSec: number) => {
    const age = assessFreshnessTimestamp(nowSec, timestamp);
    return age.reason === null && age.ageSeconds <= maxAgeSec;
  };
  const supply = getCirculatingRawOrNull({ circulating: detail?.currentCirculatingUSD });
  const checks = {
    detail: Boolean(detail && (detail.tokens || detail.currentCirculatingUSD || detail.currentSupplyUnavailableReason)),
    price: Boolean(detail?.price && detail.price > 0 && isObservedPrice(detail)),
    supply:
      supply != null &&
      supply > 0 &&
      !detail?.currentSupplyUnavailableReason &&
      !detail?.currentSupplyRestored &&
      !detail?.currentSupplyExcludedChains,
    priceFresh: fresh(detail?.priceObservedAt, stablecoins) && fresh(detail?.priceUpdatedAt, stablecoins),
    supplyFresh: fresh(detail?.currentSupplyObservedAt, stablecoins),
    reportCard: card?.coinId === coin && card.lifecycle === "active" && card.publicationHealth.status === "current" &&
      card.publicationHealth.acceptedPublicationGenerationId === card.safetyScoreIdentity.publicationGenerationId &&
      card.publicationHealth.acceptedAtSec === card.updatedAt,
    rating: card?.cards[0]?.ratingStatus === "rated",
    reportCardFresh: fresh(card?.asOfSec, reportCards) && fresh(card?.updatedAt, reportCards),
    status: health?.status === "healthy",
    healthFresh: fresh(health?.timestamp, STATUS_SYSTEM_FRESHNESS_SEC) &&
      fresh(health?.assessedAt ?? health?.timestamp, STATUS_SYSTEM_FRESHNESS_SEC),
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
    status: health?.status ?? null,
    ratingStatus: card?.cards[0]?.ratingStatus ?? null,
    generation: card?.safetyScoreIdentity.publicationGenerationId ?? null,
    freshnessBudgetsSec: { stablecoins, reportCards, health: STATUS_SYSTEM_FRESHNESS_SEC },
    price: detail?.price ?? null,
    supply,
  };
}

export async function runLive(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      coin: { type: "string" },
      "api-origin": { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help)
    return console.log(
      "verify:coin-live --coin <id> [--api-origin <url>] [--dry-run] [--json]\nPHAROS_API_KEY is sent only to the production origin.",
    );
  const coin = requireCliString(values.coin, "--coin");
  assertCliUsage(isCanonicalStablecoinId(coin), "Invalid --coin");
  const origin = String(values["api-origin"] ?? DEFAULT_MAINTENANCE_API_BASE_URL);
  assertCliUsage(
    URL.canParse(origin) && /^https?:\/\//.test(origin) && new URL(origin).origin === origin.replace(/\/$/, ""),
    "Invalid --api-origin",
  );
  const urls = {
    detail: new URL(API_PATHS.stablecoinDetail(coin), origin).href,
    card: new URL(API_PATHS.reportCardsV9Detail(coin), origin).href,
    health: new URL(API_PATHS.health(), origin).href,
  };
  if (values["dry-run"])
    return console.log(values.json ? JSON.stringify({ coin, urls }) : Object.values(urls).join("\n"));
  const headers: Record<string, string> = {};
  if (new URL(origin).origin === DEFAULT_MAINTENANCE_API_BASE_URL) {
    if (existsSync(".env.local")) process.loadEnvFile(".env.local");
    Object.assign(
      headers,
      buildMaintenanceApiRequest(API_PATHS.stablecoinDetail(coin), process.env.PHAROS_API_KEY).headers,
    );
  }
  const errors: Record<string, string> = {};
  async function read(key: keyof typeof urls) {
    try {
      const response = await fetch(urls[key], { headers, redirect: "error", signal: AbortSignal.timeout(20000) });
      const body = await response.text();
      // A coin without provider ids is always served from retained history; evaluateLiveCoin ages its price and supply.
      const historyFallback = key === "detail" &&
        response.headers.get("X-Data-Freshness-Reason") === DETAIL_HISTORY_FALLBACK_REASON;
      if (!response.ok || (response.headers.has("Warning") && !historyFallback))
        throw new Error("Unavailable or stale HTTP " + response.status);
      return JSON.parse(body) as unknown;
    } catch (error) {
      errors[key] = error instanceof Error ? error.message : String(error);
      return null;
    }
  }
  const [detail, card, health] = await Promise.all([read("detail"), read("card"), read("health")]);
  const report = evaluateLiveCoin(coin, { detail, card, health });
  if (values.json) console.log(JSON.stringify({ coin, urls, ...report, errors }));
  else {
    console.table(report.checks);
    if (!report.ok) console.error(errors);
  }
  if (!report.ok) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runLive(process.argv.slice(2)));
