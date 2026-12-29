import { getPriceCacheMaxAgeSec, isReplaySafePriceSource } from "@shared/lib/pricing-source-policy";
import { HOUR_SECONDS } from "@shared/lib/time-constants";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isContractNavOnlyPrice, isContractNavSource } from "../authoritative-price-sources/route-capabilities";
import { protocolParProvider } from "../authoritative-price-sources/protocol-par";
import { priceCacheObservationClock, type PriceCacheEntry } from "../price-cache";

export const REPLAY_PRICE_CACHE_TTL_SEC = 6 * HOUR_SECONDS;

type ReplayPolicy = { consumer: "psi" } | {
  consumer: "publication";
  retired: boolean;
  chainlinkNavFresh?: boolean;
};

/** Compare cache eligibility only. In-run vetoes and price validation are publication-only inputs. */
export function assessReplayPrice(assetId: string, cached: PriceCacheEntry, now: number, policy: ReplayPolicy) {
  if (!Number.isFinite(cached.price) || cached.price <= 0) return "invalid-price";
  if (policy.consumer === "psi") {
    // The cache lacks parity-unit proof for these two assets. Legacy protocol par rows have no mode.
    if (assetId === "xofm-mento" || assetId === "susd-solayer") return "missing-parity-unit";
    if (!isReplaySafePriceSource(cached.source) || cached.observedAtMode === "nominal_reference" ||
      (cached.source === "protocol-redeem" && protocolParProvider.matches(assetId))) return "unsafe-source";
    return Number.isFinite(cached.updatedAt) && cached.updatedAt <= now && now - cached.updatedAt < REPLAY_PRICE_CACHE_TTL_SEC
      ? null : "psi-clock";
  }
  if (policy.retired) return "retired-quote";
  const observedAt = priceCacheObservationClock(cached);
  const nav = isContractNavOnlyPrice(assetId);
  const maxAge = getPriceCacheMaxAgeSec(cached.source, REPLAY_PRICE_CACHE_TTL_SEC);
  if (nav) {
    const validSource = (source: string | null | undefined) => isContractNavSource(source) && isReplaySafePriceSource(source);
    if (!validSource(cached.source) || cached.hasExplicitClocks === false || cached.observedAtMode === "nominal_reference" ||
      cached.observedAt == null || !Number.isFinite(cached.observedAt) || cached.observedAt <= 0 ||
      cached.observedAt > now || now - cached.observedAt >= maxAge ||
      !cached.agreeSources?.length || !cached.agreeSources.every(validSource) ||
      !cached.consensusSources?.length || !cached.consensusSources.every(validSource)) return "nav-evidence";
  }
  if (["defillama", "defillama-list", "defillama-contract"].includes(cached.source ?? "") &&
    (cached.observedAtMode !== "upstream" || cached.hasExplicitClocks === false || observedAt == null)) return "missing-upstream";
  if (cached.source === "chainlink-nav" && WORKER_ACTIVE_META_BY_ID.get(assetId)?.flags.pegCurrency === "USD" &&
    policy.chainlinkNavFresh !== undefined) {
    return observedAt != null && observedAt <= now && cached.hasExplicitClocks !== false && policy.chainlinkNavFresh
      ? null : "nav-clock";
  }
  const clock = cached.source === "defillama-contract" || nav ? observedAt : cached.updatedAt;
  return clock != null && Number.isFinite(clock) && clock <= now && now - clock < maxAge ? null : "source-clock";
}
