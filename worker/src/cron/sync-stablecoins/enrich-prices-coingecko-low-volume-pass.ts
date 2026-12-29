import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { isLowVolumeReviewExpired } from "./price-metadata";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { evaluateCoingeckoMicroVolumeOutlier, fetchCoingeckoSimplePrices } from "../../lib/coingecko-simple-price";
import { isProviderCircuitAllowed, recordProviderOutcomeSafe } from "../../lib/pricing-provider-lifecycle";
import { isSuccessfulOutcome } from "../../lib/fetcher-result";
import { buildPriceValidationContext, type PriceValidationReferences } from "../../lib/price-validation";
import { logWorkerEventArgs } from "../../lib/structured-log";
import {
  applyResolvedPrice,
  hasMissingPrice,
  type PeggedAsset,
} from "./enrich-prices-shared";
import {
  type EnrichPassResult,
  isFreshFallbackObservedAt,
  isUsableFallbackPrice,
} from "./enrich-prices-pass-common";

const COINGECKO_LOW_VOLUME_SOURCE = "coingecko-low-volume";

// Explicitly scoped to assets identified by reviewed missing-price audits,
// including CG-only rows whose fresh price outlives supplemental supply admission.
// This avoids turning every stale CoinGecko row into a fallback price.
// Membership is guarded by enrich-prices-coingecko-low-volume-pass.test.ts, which
// fails if any ID here is no longer present in the active registry (WORKER_ACTIVE_META_BY_ID).
export const LOW_VOLUME_CG_FALLBACK_IDS = new Set([
  "deuro-deuro",
  "usdn-smardex",
  "cadm-mento",
  "tryb-bilira",
  "btcusd-btcfi",
  "dllr-sovryn",
  "gbpm-mento",
  "audm-mento",
  "copm-mento",
  "chfm-mento",
  // 2026-09-30: HBD's low-volume quote remains inside the existing seven-day
  // budget, but CG-only intake rejects its stale market cap and carries supply.
  "hbd-hive",
  // 2026-10-06: observed CG quotes remain within the seven-day budget,
  // while strict primary freshness rejects these low-volume tickers.
  "fusd-freedom-dollar",
  "chfau-allunity",
  // 2026-10-12: these observed quotes are hours old, inside the unchanged
  // seven-day budget, while primary consensus requires 15-minute freshness.
  "nxusd-nereus",
  "usdh-hermetica",
  // 2026-10-13: BRLV's CG-only intake drops its stale market cap and its three
  // deployments block single-contract supply, so the carried row loses its
  // native-implied price minutes after each sparse CoinGecko update.
  "brlv-crown",
  // 2026-10-15: exact-contract CG identities retain observed low-volume quotes
  // inside seven days; wM/MXNe carried supply and cgUSD lose strict freshness.
  "cgusd-cygnus-finance",
  "wm-m0",
  "mxne-real-mxn",
  // 2026-10-15: exact Filecoin identity retains an observed sparse-trading quote
  // inside the existing seven-day budget; strict primary freshness rejects it.
  "usdfc-secured-finance",
  // 2026-10-29: swanUSD trades only on one thin Curve pool (~$36k/day, ~$81k
  // TVL), so its single CoinGecko market can age past primary freshness while
  // staying inside the seven-day fallback budget. Recovery keeps the original
  // clock and fallback confidence and never touches supply.
  "swanusd-swan",
  // 2026-12-16: reviewed low-volume CoinGecko quotes remain inside the 7-day
  // fallback budget and <500 bps of peg (USDX $0.998376 on $70.51 vol Dec 13;
  // FRNT $0.999097 on $2.06 vol Dec 16, Kraken spread $0.92851/$1.58). Keeps
  // original clock and fallback confidence without touching supply.
  "usdx-hex-trust",
  "frnt-wyoming",
  // DEC-20261226-9: $43 at 2026-12-25 18:35:43 UTC, $10.32 volume.
  "stt-silvertimes",
]);

export async function runCoingeckoLowVolumePass(
  assets: PeggedAsset[],
  coingeckoApiKey: string | null | undefined,
  fxRates: Record<string, number> | undefined,
  db?: D1Database,
  signal?: AbortSignal,
): Promise<EnrichPassResult> {
  let resolved = 0;
  const failures: string[] = [];

  const nowSec = Math.floor(Date.now() / 1000);
  const candidates = assets
    .map((asset, index) => ({ asset, index }))
    .filter(({ asset }) => {
      if (!hasMissingPrice(asset)) return false;
      if (!LOW_VOLUME_CG_FALLBACK_IDS.has(asset.id) || isLowVolumeReviewExpired(asset.id, nowSec)) return false;
      const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
      return typeof meta?.geckoId === "string" && meta.geckoId.length > 0;
    });

  if (candidates.length === 0) {
    return { resolved, failures };
  }

  const allowed = await isProviderCircuitAllowed({
    db,
    circuitSource: CIRCUIT_SOURCE.CG_PRICES,
    diagnostic: {
      source: "coingecko",
      stage: "fallback",
      endpoint: COINGECKO_LOW_VOLUME_SOURCE,
      candidateCount: candidates.length,
    },
    errorMessage: "CoinGecko prices circuit open",
  });
  if (!allowed) {
    return { resolved, failures };
  }

  const geckoIds = [...new Set(candidates.map(({ asset }) => WORKER_ACTIVE_META_BY_ID.get(asset.id)!.geckoId!))];
  const outcome = await fetchCoingeckoSimplePrices(
    geckoIds,
    coingeckoApiKey ?? null,
    signal,
    nowSec,
    { sourceKey: COINGECKO_LOW_VOLUME_SOURCE },
  );

  await recordProviderOutcomeSafe({
    db,
    circuitSource: CIRCUIT_SOURCE.CG_PRICES,
    attempted: 1,
    successful: isSuccessfulOutcome(outcome) ? 1 : 0,
  });
  if (outcome.kind === "upstream-error") {
    failures.push(COINGECKO_LOW_VOLUME_SOURCE);
  }

  const references: PriceValidationReferences | undefined = fxRates
    ? {
        rates: fxRates,
        type: "fresh",
        updatedAt: null,
        updatedAtByPeg: Object.fromEntries(Object.keys(fxRates).map((pegKey) => [pegKey, null])),
        typeByPeg: Object.fromEntries(Object.keys(fxRates).map((pegKey) => [pegKey, "fresh" as const])),
      }
    : undefined;

  const applyNowSec = Math.floor(Date.now() / 1000);
  for (const { asset, index } of candidates) {
    if (isLowVolumeReviewExpired(asset.id, applyNowSec)) continue;
    const geckoId = WORKER_ACTIVE_META_BY_ID.get(asset.id)?.geckoId;
    const quote = geckoId ? outcome.value.get(geckoId) : undefined;
    if (!quote) continue;
    if (!isUsableFallbackPrice(asset, quote.price, fxRates)) continue;
    const microVolCheck = evaluateCoingeckoMicroVolumeOutlier({
      price: quote.price,
      volume24hUsd: quote.volume24hUsd,
      context: buildPriceValidationContext({
        stablecoinId: asset.id,
        pegType: asset.pegType,
        navToken: asset.navToken,
        commodityOunces: asset.commodityOunces,
      }),
      references,
    });
    if (microVolCheck.status === "rejected") {
      logWorkerEventArgs("handler", "warn",
        `[enrich-prices] Rejected coingecko-low-volume quote for ${asset.symbol} (id=${asset.id}): ${microVolCheck.reason} ` +
        `(vol=$${microVolCheck.volume24hUsd.toFixed(2)}, dev=${Math.round(microVolCheck.deviationBps)}bps)`,
      );
      continue;
    }
    if (
      quote.observedAt == null ||
      quote.observedAt <= 0 ||
      !isFreshFallbackObservedAt(
        quote.observedAt,
        getPricingSourceRegistryEntry(COINGECKO_LOW_VOLUME_SOURCE)!.maxTrustedAgeSec!,
        applyNowSec,
      )
    ) continue;

    applyResolvedPrice(
      assets[index],
      quote.price,
      COINGECKO_LOW_VOLUME_SOURCE,
      "fallback",
      quote.observedAt,
      quote.observedAtMode ?? "unknown",
    );
    assets[index].priceSyncedAt = nowSec;
    resolved++;
  }

  return { resolved, failures };
}
