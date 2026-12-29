import { canonicalTonAddress } from "./ton-address";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { QUOTER_V2_REVIEWED_SHADOW_POOLS } from "@shared/lib/measured-execution-deployment-policies";
import { isRecord } from "@shared/lib/type-guards";
import {
  canonicalExitRouteChain,
  canonicalExitRouteScopedId,
  canonicalExitRouteScopedKey,
} from "@shared/types/exit-route-identity";
import { normalizeProtocol } from "./normalize-protocol";
import { suiClmmFamily, suiCoinType, suiObjectId } from "./sui-identity";
import type { LlamaPool } from "../dex-market-primitives/types";

/** Exact reviewed provider alias only; token fingerprints never select a pool. */
export function getReviewedQuoterV2SourcePoolPolicy(
  pool: Partial<Pick<LlamaPool, "pool" | "chain" | "project" | "underlyingTokens">>,
) {
  // These provider fields are optional evidence for this alias, not a reason
  // to discard an otherwise usable yield observation.
  const { pool: poolId, chain, project, underlyingTokens } = pool;
  if (
    typeof poolId !== "string" ||
    typeof chain !== "string" ||
    typeof project !== "string" ||
    !Array.isArray(underlyingTokens)
  ) return undefined;
  return QUOTER_V2_REVIEWED_SHADOW_POOLS.find((policy) =>
    canonicalExitRouteChain(chain) === policy.chain &&
    normalizeProtocol(project) === policy.protocol &&
    (poolId.toLowerCase() === policy.poolAddress || poolId === policy.defillamaPoolId) &&
    underlyingTokens.length === policy.poolTokens.length &&
    policy.poolTokens.every((token) =>
      underlyingTokens.some((address) => canonicalEvmAddress(address) === token.address)));
}

/** Resolve the physical key before admission without changing the Yield cache's provider UUID. */
export function withReviewedQuoterV2SourcePoolIdentity(pool: LlamaPool): LlamaPool {
  const policy = getReviewedQuoterV2SourcePoolPolicy(pool);
  return policy ? { ...pool, pool: policy.poolAddress } : pool;
}

/** Provider identity is not physical identity; pair fingerprints never own TVL. */
export function buildPrimaryPoolKey(chain: string, poolId: string, protocol: string, physicalPoolId?: string): string {
  const exact = buildPoolIdentity({
    chain, protocol, poolAddressOrId: physicalPoolId ?? poolId, tokenAddresses: [],
  }).exactPoolKey;
  return exact ?? `${canonicalExitRouteChain(chain)}:defillama:${poolId.trim()}`;
}

/** Compare observations, not provider aliases or JSON property insertion order. */
export function samePrimaryPoolObservation(left: LlamaPool, right: LlamaPool): boolean {
  const observation = (pool: LlamaPool) => [
    normalizeProtocol(pool.project), pool.symbol, pool.poolMeta ?? null,
    pool.tvlUsd, pool.volumeUsd1d, pool.volumeUsd7d, pool.stablecoin,
    pool.underlyingTokens?.map((token) => canonicalExitRouteScopedId(pool.chain, token)).sort() ?? null,
    pool.apyBase, pool.apyReward, pool.apy, pool.apyMean30d ?? null,
    pool.sigma, pool.exposure, pool.count,
  ];
  return JSON.stringify(observation(left)) === JSON.stringify(observation(right));
}

function primaryObservationKeys(pool: LlamaPool, physicalPoolId?: string) {
  return {
    key: buildPrimaryPoolKey(pool.chain, pool.pool, pool.project, physicalPoolId),
    providerKey: `${canonicalExitRouteChain(pool.chain)}:defillama:${pool.pool.trim()}`,
  };
}

/** Register the entire batch before consulting either identity. A later conflict retracts earlier rows. */
export function createPrimaryPoolObservationIndex() {
  const firstByKey = new Map<string, LlamaPool>();
  const conflictingKeys = new Set<string>();
  return {
    invalidate(pool: LlamaPool, physicalPoolId?: string) {
      const { key, providerKey } = primaryObservationKeys(pool, physicalPoolId);
      conflictingKeys.add(key);
      conflictingKeys.add(providerKey);
    },
    invalidateRaw(pool: unknown) {
      if (!isRecord(pool)) return;
      const chain = typeof pool.chain === "string" ? pool.chain.trim() : "";
      const poolId = typeof pool.pool === "string" ? pool.pool.trim() : "";
      if (!chain || !poolId) return;
      const providerKey = `${canonicalExitRouteChain(chain)}:defillama:${poolId}`;
      conflictingKeys.add(providerKey);
      const project = typeof pool.project === "string" ? pool.project.trim() : "";
      if (project) {
        const policy = getReviewedQuoterV2SourcePoolPolicy({
          chain,
          pool: poolId,
          project,
          underlyingTokens: Array.isArray(pool.underlyingTokens) ? pool.underlyingTokens : undefined,
        });
        conflictingKeys.add(buildPrimaryPoolKey(chain, poolId, project, policy?.poolAddress));
        if (policy?.poolAddress) {
          conflictingKeys.add(buildPrimaryPoolKey(chain, poolId, project));
        }
      } else {
        const exact = buildPoolIdentity({
          chain,
          protocol: "",
          poolAddressOrId: poolId,
          tokenAddresses: [],
        }).exactPoolKey;
        if (exact) conflictingKeys.add(exact);
      }
    },
    observe(pool: LlamaPool, physicalPoolId?: string) {
      const { key, providerKey } = primaryObservationKeys(pool, physicalPoolId);
      for (const observationKey of key === providerKey ? [key] : [key, providerKey]) {
        const previous = firstByKey.get(observationKey);
        if (!previous) firstByKey.set(observationKey, pool);
        else if (!samePrimaryPoolObservation(previous, pool)) conflictingKeys.add(observationKey);
      }
      return { key, providerKey };
    },
    conflicts({ key, providerKey }: { key: string; providerKey: string }) {
      return conflictingKeys.has(key) || conflictingKeys.has(providerKey);
    },
  };
}

export type PoolIdentitySource = "address" | "native-id" | "token-shape-heuristic" | "none";
export type PoolDedupReason = "exact" | "derived_unique" | "derived_optional_wildcard";

export interface PoolIdentityKeyCounts {
  derived: Map<string, number>;
  wildcard: Map<string, number>;
}

export interface PoolIdentity {
  exactPoolKey: string | null;
  derivedMatchKey: string | null;
  optionalWildcardKey: string | null;
  hasMissingOptionalIdentityFields: boolean;
  identitySource: PoolIdentitySource;
}

export type DexPriceObservationIdentity =
  | { poolKey: string; identityConfidence: "exact" }
  | { derivedMatchKey: string; identityConfidence: "derived_unique" }
  | { identityConfidence: "none" };

export function buildDexPriceObservationIdentity(identity: PoolIdentity): DexPriceObservationIdentity {
  if (identity.exactPoolKey) {
    return { poolKey: identity.exactPoolKey, identityConfidence: "exact" };
  }
  if (identity.derivedMatchKey) {
    return { derivedMatchKey: identity.derivedMatchKey, identityConfidence: "derived_unique" };
  }
  return { identityConfidence: "none" };
}

export interface KnownPoolIdentityIndex {
  exactKeys: Set<string>;
  exactStablecoinIdsByKey: Map<string, Set<string>>;
  derivedKeyCounts: Map<string, number>;
  derivedToExactKeys: Map<string, Set<string>>;
  wildcardKeyCounts: Map<string, number>;
  wildcardToExactKeys: Map<string, Set<string>>;
  concreteFeeVariantKeys: Map<string, Set<string>>;
}

export function createKnownPoolIdentityIndex(): KnownPoolIdentityIndex {
  return {
    exactKeys: new Set<string>(),
    exactStablecoinIdsByKey: new Map<string, Set<string>>(),
    derivedKeyCounts: new Map<string, number>(),
    derivedToExactKeys: new Map<string, Set<string>>(),
    wildcardKeyCounts: new Map<string, number>(),
    wildcardToExactKeys: new Map<string, Set<string>>(),
    concreteFeeVariantKeys: new Map<string, Set<string>>(),
  };
}

export function clearKnownPoolIdentityIndex(known: KnownPoolIdentityIndex): void {
  known.exactKeys.clear();
  known.exactStablecoinIdsByKey.clear();
  known.derivedKeyCounts.clear();
  known.derivedToExactKeys.clear();
  known.wildcardKeyCounts.clear();
  known.wildcardToExactKeys.clear();
  known.concreteFeeVariantKeys.clear();
}

/** Only V4 pools have a 32-byte id; DexScreener labels them plain `uniswap`. */
function isUniswapV4PoolId(poolId: string, protocol?: string | null): boolean {
  return normalizeProtocol(protocol ?? "").startsWith("uniswap-") && /^0x[a-f0-9]{64}$/i.test(poolId);
}

/** Exact non-EVM-address ids, in the one spelling every source is compared in. */
export function canonicalNativePoolId(chain: string, protocol: string, poolId: string): string | null {
  if (chain === "sui") return /^0x[a-f0-9]{64}$/i.test(poolId) ? suiObjectId(poolId) : null;
  // DefiLlama publishes TON addresses lowercased.
  if (chain === "ton") {
    const friendly = canonicalTonAddress(poolId) ?? poolId;
    return /^[\w-]{48}$/.test(friendly) ? friendly.toLowerCase() : null;
  }
  if (chain === "near") return /^refv1-\d+$/.test(poolId) ? poolId : null;
  if (normalizeProtocol(protocol) === "ekubo") return /^0x[a-f0-9]{40}-0x[a-f0-9]{64}$/i.test(poolId) ? poolId.toLowerCase() : null;
  return null;
}

/**
 * DexScreener lists a multi-token pool once per token pair (`0xPOOL-0xA-0xB`)
 * and Ref Finance pools appear as `refv1-N:k`. Returns the physical pool id,
 * or null unless both suffixes are the row's own two tokens: Ekubo
 * (`core-poolId`) and Carbon (`controller-pairId`) ids are distinct pools.
 */
export function resolvePairViewPoolId(
  chain: string,
  poolId: string,
  baseToken: string | null | undefined,
  quoteToken: string | null | undefined,
): string | null {
  const id = canonicalizeExactPoolId(poolId, chain);
  if (canonicalExitRouteChain(chain) === "near") return /^(refv1-\d+):\d+$/.exec(id)?.[1] ?? null;
  const parts = id.split("-").map((part) => canonicalEvmAddress(part));
  const [pool, ...suffixes] = parts;
  const tokens = [canonicalEvmAddress(baseToken), canonicalEvmAddress(quoteToken)];
  return parts.length === 3 && pool && !parts.includes(null) && suffixes[0] !== suffixes[1] &&
    suffixes.every((token) => tokens.includes(token))
    ? pool
    : null;
}

function isTrustworthyOrderbookPoolId(poolId: string): boolean {
  if (poolId.startsWith("orderbook:")) {
    const [, exchangeId, stablecoinId] = poolId.split(":");
    return Boolean(exchangeId && stablecoinId);
  }
  return poolId.startsWith("orderbook-");
}

function canonicalizeExactPoolId(poolId: string, chain: string): string {
  const trimmed = poolId.trim();
  if (canonicalExitRouteChain(chain) === "orderbook") return trimmed;
  const separatorIndex = trimmed.indexOf(":");
  return separatorIndex >= 0 &&
    canonicalExitRouteChain(trimmed.slice(0, separatorIndex)) === canonicalExitRouteChain(chain)
    ? trimmed.slice(separatorIndex + 1)
    : trimmed;
}

export function isTrustworthyExactPoolId(poolId: string | null | undefined, protocol?: string | null): boolean {
  if (!poolId) return false;
  const trimmed = poolId.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("orderbook-") || trimmed.startsWith("orderbook:"))
    return isTrustworthyOrderbookPoolId(trimmed);
  if (canonicalEvmAddress(trimmed)) return true;
  if (isUniswapV4PoolId(trimmed, protocol)) return true;
  return /^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(trimmed);
}

function resolvePoolShapeFamily(poolType?: string | null, protocol?: string | null, isStable?: boolean | null): string {
  const normalized = (poolType ?? "").toLowerCase();
  const normalizedProtocol = normalizeProtocol(protocol ?? "");
  if (normalizedProtocol === "uniswap-v3" || normalizedProtocol === "uniswap-v4") {
    return "concentrated";
  }
  if (suiClmmFamily(normalizedProtocol)) return "concentrated";
  if (!normalized) return "generic";
  // DefiLlama `aero-basic` (classified `aero-volatile`) and DexScreener `aero`
  // (`ds-amm`) rows carry no stable/volatile subtype while the direct source
  // knows it from the factory. Keep direct stable pools in the same generic
  // family so one physical pool dedupes across all three (unique match only).
  if (normalized === "aero-stable") return "generic";
  // Aero Slipstream rows (direct `aero-slipstream-<fee>`, DefiLlama
  // `aero-slipstream`) are concentrated liquidity, never the basic family.
  if (normalized.startsWith("aero-slipstream") || normalized.startsWith("aerodrome-slipstream")) return "concentrated";
  if (normalized.includes("orderbook")) return "orderbook";
  if (normalized.includes("weighted")) {
    // DL Balancer V3 rows often omit the stable subtype in `project`, so the
    // stablecoin flag is the only clue that the pool should align with the
    // direct Balancer stable pool identity rather than a weighted fallback.
    if (normalizeProtocol(protocol ?? "") === "balancer" && isStable === true) {
      return "stable";
    }
    return "weighted";
  }
  if (normalized.includes("clmm") || normalized.includes("whirlpool") || normalized.includes("concentrated")) {
    return "concentrated";
  }
  if (
    normalized.includes("cg-cl") ||
    normalized.includes("ds-concentrated") ||
    normalized.includes("gt-concentrated") ||
    normalized.includes("v3") ||
    normalized.includes("v4")
  ) {
    return "concentrated";
  }
  if (
    normalized.includes("stable") ||
    normalized.includes("stableswap") ||
    normalized.includes("curve-stableswap") ||
    normalized.includes("fluid-dex")
  ) {
    return "stable";
  }
  return "generic";
}

function resolveFeeTierBucket(feeTierBps?: number | null): string {
  if (feeTierBps == null || !Number.isFinite(feeTierBps) || feeTierBps <= 0) return "na";
  if (feeTierBps <= 1) return "1";
  if (feeTierBps <= 5) return "5";
  if (feeTierBps <= 30) return "30";
  if (feeTierBps <= 100) return "100";
  return "wide";
}

export function buildPoolIdentity(input: {
  chain: string;
  protocol: string;
  poolAddressOrId?: string | null;
  tokenAddresses: string[];
  poolType?: string | null;
  feeTierBps?: number | null;
  isStable?: boolean | null;
  isStableHint?: boolean;
}): PoolIdentity {
  const chain = canonicalExitRouteChain(input.chain);
  const sourcePoolId = input.poolAddressOrId ? canonicalizeExactPoolId(input.poolAddressOrId, chain) : "";
  const suiFamily = chain === "sui" ? suiClmmFamily(normalizeProtocol(input.protocol)) : null;
  const nativePoolId = canonicalNativePoolId(chain, input.protocol, sourcePoolId);
  const exactPoolId = nativePoolId ?? sourcePoolId;
  const exactPoolKey = nativePoolId != null || isTrustworthyExactPoolId(exactPoolId, input.protocol)
    ? canonicalExitRouteScopedKey(chain, exactPoolId)
    : null;

  const effectiveIsStable: boolean | null =
    input.isStable === true || (input.isStable == null && input.isStableHint === true)
      ? true
      : (input.isStable ?? null);

  const normalizedTokens = input.tokenAddresses
    .map((token) => suiFamily ? suiCoinType(token) ?? "" : canonicalExitRouteScopedId(chain, token))
    .filter(Boolean)
    .sort();
  const poolShapeFamily = resolvePoolShapeFamily(input.poolType, input.protocol, effectiveIsStable);
  const feeTierBucket = resolveFeeTierBucket(input.feeTierBps);
  const stabilityBucket = effectiveIsStable == null ? "na" : effectiveIsStable ? "stable" : "volatile";
  const hasMissingOptionalIdentityFields = feeTierBucket === "na" || effectiveIsStable == null;

  const derivedMatchKey =
    normalizedTokens.length >= 2
      ? [
          chain,
          normalizeProtocol(input.protocol),
          normalizedTokens.join(":"),
          poolShapeFamily,
          feeTierBucket,
          stabilityBucket,
        ].join("|")
      : null;
  const optionalWildcardKey =
    normalizedTokens.length >= 2
      ? [chain, normalizeProtocol(input.protocol), normalizedTokens.join(":"), poolShapeFamily].join("|")
      : null;

  return {
    exactPoolKey,
    derivedMatchKey,
    optionalWildcardKey,
    hasMissingOptionalIdentityFields,
    identitySource: exactPoolKey
      ? exactPoolId.startsWith("orderbook") || isUniswapV4PoolId(exactPoolId, input.protocol)
        ? "native-id"
        : "address"
      : derivedMatchKey || optionalWildcardKey
        ? "token-shape-heuristic"
        : "none",
  };
}

export function registerKnownPoolIdentity(known: KnownPoolIdentityIndex, identity: PoolIdentity): void {
  if (identity.exactPoolKey) {
    known.exactKeys.add(identity.exactPoolKey);
  }
  if (!identity.derivedMatchKey) return;
  const previousDerivedCount = known.derivedKeyCounts.get(identity.derivedMatchKey) ?? 0;
  known.derivedKeyCounts.set(identity.derivedMatchKey, previousDerivedCount + 1);
  updateConcreteFeeVariantIndex(known, identity.derivedMatchKey);
  if (identity.exactPoolKey) {
    const existing = known.derivedToExactKeys.get(identity.derivedMatchKey) ?? new Set<string>();
    existing.add(identity.exactPoolKey);
    known.derivedToExactKeys.set(identity.derivedMatchKey, existing);
  }
  if (!identity.optionalWildcardKey) return;
  known.wildcardKeyCounts.set(
    identity.optionalWildcardKey,
    (known.wildcardKeyCounts.get(identity.optionalWildcardKey) ?? 0) + 1,
  );
  if (identity.exactPoolKey) {
    const existing = known.wildcardToExactKeys.get(identity.optionalWildcardKey) ?? new Set<string>();
    existing.add(identity.exactPoolKey);
    known.wildcardToExactKeys.set(identity.optionalWildcardKey, existing);
  }
}

export function registerKnownPoolExactStablecoin(
  known: KnownPoolIdentityIndex,
  identity: PoolIdentity,
  stablecoinId: string,
): void {
  if (!identity.exactPoolKey || !stablecoinId) return;
  const stablecoinIds = known.exactStablecoinIdsByKey.get(identity.exactPoolKey) ?? new Set<string>();
  stablecoinIds.add(stablecoinId);
  known.exactStablecoinIdsByKey.set(identity.exactPoolKey, stablecoinIds);
}

function buildConcreteFeeVariantKey(derivedKey: string): string | null {
  const parts = derivedKey.split("|");
  if (parts.length !== 6 || parts[4] === "na") return null;
  return [...parts.slice(0, 4), parts[5]].join("|");
}

function updateConcreteFeeVariantIndex(
  known: KnownPoolIdentityIndex,
  derivedKey: string,
): void {
  const variantKey = buildConcreteFeeVariantKey(derivedKey);
  if (!variantKey) return;

  const existing = known.concreteFeeVariantKeys.get(variantKey) ?? new Set<string>();
  existing.add(derivedKey);
  known.concreteFeeVariantKeys.set(variantKey, existing);
}

export function countPoolIdentityKeys(identities: PoolIdentity[]): PoolIdentityKeyCounts {
  const derived = new Map<string, number>();
  const wildcard = new Map<string, number>();
  for (const identity of identities) {
    if (identity.derivedMatchKey) {
      derived.set(identity.derivedMatchKey, (derived.get(identity.derivedMatchKey) ?? 0) + 1);
    }
    if (identity.optionalWildcardKey) {
      wildcard.set(identity.optionalWildcardKey, (wildcard.get(identity.optionalWildcardKey) ?? 0) + 1);
    }
  }
  return { derived, wildcard };
}

export function getIdentityDedupReason(
  identity: PoolIdentity,
  known: KnownPoolIdentityIndex,
  incomingCounts: { derived: number; wildcard: number },
  options?: { allowOptionalWildcard?: boolean; stablecoinId?: string },
): PoolDedupReason | null {
  if (identity.exactPoolKey && known.exactKeys.has(identity.exactPoolKey)) {
    const stablecoinIds = known.exactStablecoinIdsByKey.get(identity.exactPoolKey);
    if (!options?.stablecoinId || stablecoinIds?.has(options.stablecoinId)) {
      return "exact";
    }
  }
  if (identity.derivedMatchKey && incomingCounts.derived === 1) {
    const knownCount = known.derivedKeyCounts.get(identity.derivedMatchKey) ?? 0;
    if (knownCount === 1) {
      const knownExactCount = known.derivedToExactKeys.get(identity.derivedMatchKey)?.size ?? 0;
      if (!(identity.exactPoolKey && knownExactCount > 0)) {
        return "derived_unique";
      }
    }

    // Secondary: try matching with fee bucket coerced to "na" (or from "na" to
    // a concrete bucket). DL rows often lack feeTierBps, producing feeBucket="na",
    // while direct-API rows have a concrete bucket. Without this, the primary
    // derived-unique check never matches across sources.
    // Format: chain|protocol|tokens|shape|feeBucket|stability
    const parts = identity.derivedMatchKey.split("|");
    if (parts.length === 6 && parts[4] !== "na") {
      const naVariant = [...parts.slice(0, 4), "na", parts[5]].join("|");
      const knownNaCount = known.derivedKeyCounts.get(naVariant) ?? 0;
      if (knownNaCount === 1) {
        const knownExactCount = known.derivedToExactKeys.get(naVariant)?.size ?? 0;
        if (!(identity.exactPoolKey && knownExactCount > 0)) {
          return "derived_unique";
        }
      }
    }
    if (parts.length === 6 && parts[4] === "na") {
      // Incoming has fee=na; use the maintained concrete-fee index to find a
      // matching variant. Only match if exactly one candidate exists.
      const variantKey = [...parts.slice(0, 4), parts[5]].join("|");
      const candidateKeys = known.concreteFeeVariantKeys?.get(variantKey);
      if (candidateKeys?.size === 1) {
        const matchKey = candidateKeys.values().next().value;
        if (!matchKey || known.derivedKeyCounts.get(matchKey) !== 1) return null;
        const knownExactCount = known.derivedToExactKeys.get(matchKey)?.size ?? 0;
        if (!(identity.exactPoolKey && knownExactCount > 0)) {
          return "derived_unique";
        }
      }
    }
  }

  if (!options?.allowOptionalWildcard) return null;
  if (!identity.optionalWildcardKey || !identity.hasMissingOptionalIdentityFields || incomingCounts.wildcard !== 1) {
    return null;
  }

  const knownWildcardCount = known.wildcardKeyCounts.get(identity.optionalWildcardKey) ?? 0;
  if (knownWildcardCount !== 1) return null;

  const knownExactCount = known.wildcardToExactKeys.get(identity.optionalWildcardKey)?.size ?? 0;
  if (identity.exactPoolKey && knownExactCount > 0) {
    return null;
  }

  return "derived_optional_wildcard";
}

/**
 * Staged-pool dedupe only. Canonical Uniswap v3 slugs, matched exactly (the
 * DefiLlama project plus the CoinGecko/GeckoTerminal dex ids in the registry):
 * one factory per chain with fixed fee tiers, so (chain, pair, exact fee)
 * names one pool. Forks, Uniswap v4 (hooks, tick spacing) and Aero Slipstream
 * (several CL factories) never qualify.
 */
const CANONICAL_UNISWAP_V3_SLUGS: ReadonlySet<string> = new Set([
  "uniswap-v3", "uniswap_v3", "uniswap_v3_arbitrum", "uniswap_v3_celo", "uniswap_v3_optimism", "uniswap_v3_polygon_pos",
  "uniswap-v3-arc", "uniswap-v3-avalanche", "uniswap-v3-base", "uniswap-v3-monad",
  "uniswap-v3-robinhood", "uniswap-v3-stable", "uniswap-v3-unichain", "uniswap-v3-world-chain", "uniswap-v3-x-layer",
  "uniswap-v3-zksync",
]);
/** Coin | pair key -> exact fee pips -> exact pool key of each admitted primary row (null: opaque provider id). */
export interface ConcentratedFeeTierIndex {
  byCoinPair: Map<string, Map<number, (string | null)[]>>;
  indexedPairs: Set<string>;
}

export function createConcentratedFeeTierIndex(): ConcentratedFeeTierIndex {
  return { byCoinPair: new Map(), indexedPairs: new Set() };
}

/** Exact pips from a standalone trailing percentage ("EUROC / EURCV 0.01%", poolMeta "0.05%"); no float rounding. */
export function parseTrailingFeePips(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith("%")) return null;
  const body = trimmed.slice(0, -1);
  let start = body.length;
  while (start > 0 && !/\s/.test(body[start - 1]!)) start--;
  const parts = body.slice(start).split(".");
  if (parts.length > 2) return null;
  const [whole = "", fraction = ""] = parts;
  if (!/^\d+$/.test(whole) || (parts.length === 2 && !/^\d+$/.test(fraction))) return null;
  let fracEnd = fraction.length;
  while (fracEnd > 0 && fraction[fracEnd - 1] === "0") fracEnd--;
  const exactFraction = fraction.slice(0, fracEnd);
  if (exactFraction.length > 4) return null;
  const pips = Number(whole) * 10_000 + Number(exactFraction.padEnd(4, "0"));
  return pips >= 1 && pips <= 100_000 ? pips : null;
}

/** Null unless the raw protocol slug is a canonical Uniswap v3 deployment. */
export function buildConcentratedFeeTierPairKey(chain: string, protocol: string, tokenAddresses: readonly string[]): string | null {
  if (!CANONICAL_UNISWAP_V3_SLUGS.has(protocol.trim().toLowerCase())) return null;
  const chainNorm = canonicalExitRouteChain(chain);
  const tokens = tokenAddresses.map((token) => canonicalExitRouteScopedId(chainNorm, token)).filter(Boolean).sort();
  return tokens.length === 2 && tokens[0] !== tokens[1] ? [chainNorm, "uniswap-v3", tokens.join(":")].join("|") : null;
}

/** Records one scoring-admitted primary row under the coin it is credited to. */
export function registerConcentratedFeeTier(
  index: ConcentratedFeeTierIndex,
  stablecoinId: string,
  pool: Pick<LlamaPool, "chain" | "project" | "pool" | "poolMeta" | "underlyingTokens"> & { feePips?: number | null },
): void {
  const pairKey = buildConcentratedFeeTierPairKey(pool.chain, pool.project, pool.underlyingTokens ?? []);
  const feePips =
    typeof pool.feePips === "number" && Number.isInteger(pool.feePips) && pool.feePips >= 1 && pool.feePips <= 100_000
      ? pool.feePips
      : parseTrailingFeePips(pool.poolMeta);
  if (pairKey == null || feePips == null) return;
  const { exactPoolKey } = buildPoolIdentity({ chain: pool.chain, protocol: pool.project, poolAddressOrId: pool.pool, tokenAddresses: [] });
  const tiers = index.byCoinPair.get(`${stablecoinId}|${pairKey}`) ?? new Map<number, (string | null)[]>();
  tiers.set(feePips, [...(tiers.get(feePips) ?? []), exactPoolKey]);
  index.byCoinPair.set(`${stablecoinId}|${pairKey}`, tiers);
  index.indexedPairs.add(pairKey);
}

/**
 * "match": exactly one admitted primary row of this coin has the pair and
 * exact fee, without a different exact pool address. "veto": another coin
 * credited the pair, the staged row lacks an exact fee suffix, the coin's known
 * primary fees for the pair all differ, the tier is ambiguous, or both sides
 * name different exact addresses, so no fee-blind derived match may pair them.
 * Null: no tier evidence; ordinary identity rules apply.
 */
export function matchConcentratedFeeTier(
  index: ConcentratedFeeTierIndex | undefined,
  stablecoinId: string,
  pairKey: string | null,
  feePips: number | null,
  exactPoolKey: string | null,
): "match" | "veto" | null {
  if (!index || pairKey == null) return null;
  const tiers = index.byCoinPair.get(`${stablecoinId}|${pairKey}`);
  if (!tiers) return index.indexedPairs.has(pairKey) ? "veto" : null;
  if (feePips == null) return "veto";
  const primaryKeys = tiers.get(feePips) ?? [];
  const [primaryKey] = primaryKeys;
  return primaryKeys.length === 1 && !(primaryKey && exactPoolKey && primaryKey !== exactPoolKey) ? "match" : "veto";
}

export function partitionByKnownIdentity<T>(
  entries: readonly T[],
  identityFor: (entry: T, index: number) => PoolIdentity,
  known: KnownPoolIdentityIndex,
  counts: PoolIdentityKeyCounts,
  handlers: Record<PoolDedupReason, (entry: T) => void>,
  options?: { allowOptionalWildcard?: boolean; stablecoinId?: string },
): T[] {
  const retained: T[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const identity = identityFor(entry, index);
    const reason = getIdentityDedupReason(
      identity,
      known,
      {
        derived: identity.derivedMatchKey ? (counts.derived.get(identity.derivedMatchKey) ?? 0) : 0,
        wildcard: identity.optionalWildcardKey ? (counts.wildcard.get(identity.optionalWildcardKey) ?? 0) : 0,
      },
      options,
    );
    if (reason) {
      handlers[reason](entry);
    } else {
      retained.push(entry);
    }
  }
  return retained;
}
