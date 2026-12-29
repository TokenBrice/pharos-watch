import type { YieldType } from "@shared/types/yield-vocabulary";
import type {
  YieldAdapterLifecycle,
  YieldAdapterLifecycleReason,
  YieldBenchmarkKey,
} from "@shared/types/yield";
import { buildOnChainSourceKey } from "../yield-utils";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS } from "@shared/lib/yield-source-cadence";
import { findReviewedYieldSourceExclusion } from "./yield-opportunity-exclusions";

// These share prices move only when a monthly epoch settles, so a 7-45d price
// window can miss a settlement and publish a return near zero, or catch one and
// overstate it. Derive directly from the monthly-epoch source registry so every
// monthly-epoch asset (`aa-falconx`, `mglo`, `mglobal`, etc.) is excluded.
const EPOCH_SETTLED_NAV_IDS: ReadonlySet<string> = new Set(
  [...CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS]
    .filter((sourceKey) => sourceKey.startsWith("onchain:"))
    .map((sourceKey) => sourceKey.slice("onchain:".length)),
);

/**
 * USD NAV/lending-vault tokens whose `price-derived` lane is eligible without
 * DeFiLlama (e.g. Operator-approved #2936 disposition for `onyc-onre`, plus
 * `earnusd-lido` fallback during on-chain anchor maturation).
 */
export function isPriceDerivedYieldEligible(stablecoinId: string, intentionalGapReason?: string): boolean {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const yieldType = meta?.yieldConfig?.yieldType;
  const referenceCurrency = meta?.pegReferenceId
    ? WORKER_TRACKED_META_BY_ID.get(meta.pegReferenceId)?.flags.pegCurrency
    : meta?.flags.pegCurrency;
  return (yieldType === "nav-appreciation" || yieldType === "lending-vault")
    && referenceCurrency === "USD"
    && !EPOCH_SETTLED_NAV_IDS.has(stablecoinId)
    && !intentionalGapReason;
}

export type { YieldAdapterLifecycle, YieldAdapterLifecycleReason };

export interface YieldAdapterLifecycleEntry {
  lifecycle: YieldAdapterLifecycle;
  reason?: YieldAdapterLifecycleReason;
}

export interface YieldVariant {
  variantSymbol: string;
  variantAddress?: string;
  variantChain?: string;
  variantProject?: string;
  yieldSource?: string;
  yieldType?: YieldType;
}

export interface OnChainRateConfig {
  stablecoinId: string;
  returnDenomination?: string;
  /** Reviewed staking receipt quoted against a separately tracked base token. */
  wrapper?: { yieldSource: string; venueProtocol: string };
  chain: string;
  contract: string;
  selector: string;
  decimals: number;
  inputAmount: string;
  /**
   * Optional measured venue-TVL read. It takes precedence over the pinned
   * DeFiLlama pool's TVL. Requires observed USD pricing of the underlying.
   * Fail open to null (then the pinned pool) on any read error.
   */
  tvlRead?: {
    kind: "erc4626-total-assets" | "astherus-net-usdf";
    decimals: number;
    /** Reviewed underlying asset for vaults whose reserve adapter is not `erc4626-single-asset`. */
    assetCoinId?: string;
    expectedAssetAddress?: string;
  };
}

export interface RateDerivedConfig {
  stablecoinId: string;
  spreadBps: number;
  label: string;
  benchmarkCurrency?: YieldBenchmarkKey;
  benchmarkOverrideKey?: YieldBenchmarkKey;
}

export interface ChainlinkNavYieldConfig {
  stablecoinId: string;
  /**
   * `business-day` feeds compare with the stored rate at least 7 days old.
   * `monthly-epoch` feeds move about once a month, so a 7-day window would read
   * 0% for three weeks and then a month's income in one; they compare the
   * latest settled round with the one before it.
   */
  cadence: "business-day" | "monthly-epoch";
  returnDenomination?: string;
  venueProtocol: string;
}


export type YieldStrategyKind =
  | "native-pool"
  | "variant-pool"
  | "deterministic-onchain"
  | "protocol-api"
  | "price-derived"
  | "rate-derived"
  | "auto-discovery-override"
  | "intentional-gap";

// Only standalone opportunities dispatch outside the holder cohort. A coin
// can own a rate reader without granting it a DeFiLlama symbol fallback.
export const NON_HOLDER_YIELD_SOURCES = {
  "deterministic-onchain:thusd-theo": "standalone-opportunity",
  "variant-pool:thusd-theo": "standalone-opportunity",
  "variant-pool:usdh-hermetica": "standalone-opportunity",
  "deterministic-onchain:satusd-river": "standalone-opportunity",
  "deterministic-onchain:tbrl-tenbin": "standalone-opportunity",
  "deterministic-onchain:usg-tangent": "standalone-opportunity",
  "deterministic-onchain:deuro-deuro": "standalone-opportunity",
  "deterministic-onchain:usdu-unitas": "standalone-opportunity",
  "deterministic-onchain:usdp-parallel": "standalone-opportunity",
  "deterministic-onchain:invusd-inverse-finance": "standalone-opportunity",
  "deterministic-onchain:xaut-tether": "standalone-opportunity",
} as const satisfies Record<`${YieldStrategyKind}:${string}`, "standalone-opportunity">;

export function isStandaloneYieldOpportunity(id: string, kind: "deterministic-onchain" | "variant-pool"): boolean {
  const owners: Readonly<Record<string, string>> = NON_HOLDER_YIELD_SOURCES;
  return owners[`${kind}:${id}`] === "standalone-opportunity";
}

export interface YieldStrategyDescriptor {
  kind: YieldStrategyKind;
  label: string;
  sourceKey?: string | null;
  sourceKeyPattern?: string | null;
  rationale?: string;
  lifecycle?: YieldAdapterLifecycle;
  lifecycleReason?: YieldAdapterLifecycleReason;
  priority: number;
}

export interface YieldAdapterManifestEntry {
  stablecoinId: string;
  status: "covered" | "intentional-gap";
  strategies: YieldStrategyDescriptor[];
  variant?: YieldVariant;
  nativePoolId?: string;
  onChainRate?: OnChainRateConfig;
  chainlinkNav?: {
    cadence: "business-day" | "monthly-epoch";
    venueProtocol: string;
    chain: string | null;
  };
  priceDerivedFallback?: boolean;
  rateDerived?: RateDerivedConfig;
  autoLendingPoolId?: string;
}

export function buildYieldAdapterManifest(args: {
  yieldBearingIds: string[];
  navTokenIds: Set<string>;
  variantMap: Record<string, YieldVariant>;
  poolMap: Record<string, string>;
  onChainRateConfigs: OnChainRateConfig[];
  chainlinkNavConfigs?: readonly ChainlinkNavYieldConfig[];
  chainlinkNavEnabledIds?: ReadonlySet<string>;
  directProtocolApiStrategies: Record<string, { label: string; sourceKey: string }>;
  priceDerivedFallbackIds: Set<string>;
  rateDerivedConfigs: RateDerivedConfig[];
  autoLendingPoolMap: Record<string, string>;
  intentionalGapReasons: Record<string, string>;
  /**
   * Typed lifecycle state per stablecoin ID. Unlisted IDs default to
   * `{ lifecycle: "active" }`. Quarantines and intentional gaps carry a
   * structured reason for intentional gaps; the string map retains manifest copy.
   */
  adapterLifecycle: Record<string, YieldAdapterLifecycleEntry>;
}): YieldAdapterManifestEntry[] {
  const enabledChainlinkNavById = new Map(
    (args.chainlinkNavConfigs ?? [])
      .filter((config) => args.chainlinkNavEnabledIds?.has(config.stablecoinId))
      .map((config) => [config.stablecoinId, config] as const),
  );
  return args.yieldBearingIds
    .map((stablecoinId) => {
      const variant = args.variantMap[stablecoinId];
      const nativePoolId = args.poolMap[stablecoinId];
      const onChainRate = args.onChainRateConfigs.find((config) => config.stablecoinId === stablecoinId);
      const chainlinkNavConfig = !onChainRate ? enabledChainlinkNavById.get(stablecoinId) : undefined;
      const primaryReserveInput = WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.liveReservesConfig?.inputs.primary;
      const chainlinkNav = chainlinkNavConfig
        ? {
            cadence: chainlinkNavConfig.cadence,
            venueProtocol: chainlinkNavConfig.venueProtocol,
            chain: primaryReserveInput?.kind === "onchain-evm" ? primaryReserveInput.chain : null,
          }
        : undefined;
      const directProtocolApi = args.directProtocolApiStrategies[stablecoinId];
      const rateDerived = args.rateDerivedConfigs.find((config) => config.stablecoinId === stablecoinId);
      const autoLendingPoolId = args.autoLendingPoolMap[stablecoinId];
      const intentionalGapReason = args.intentionalGapReasons[stablecoinId];
      const strategies: YieldStrategyDescriptor[] = [];
      const priceDerivedEligible = (args.navTokenIds.has(stablecoinId) || args.priceDerivedFallbackIds.has(stablecoinId))
        && isPriceDerivedYieldEligible(stablecoinId, intentionalGapReason);

      if (nativePoolId) {
        strategies.push({
          kind: "native-pool",
          label: "Curated DeFiLlama pool UUID",
          sourceKey: nativePoolId,
          priority: 10,
        });
      }
      if (variant) {
        strategies.push({
          kind: "variant-pool",
          label: variant.variantSymbol,
          sourceKey: null,
          sourceKeyPattern: "defillama:<runtime-pool-uuid>",
          priority: 20,
        });
      }
      if (onChainRate) {
        strategies.push({
          kind: "deterministic-onchain",
          label: "On-chain exchange-rate reader",
          sourceKey: buildOnChainSourceKey(stablecoinId),
          priority: 30,
        });
      } else if (chainlinkNav) {
        strategies.push({
          kind: "deterministic-onchain",
          label: chainlinkNav.cadence === "monthly-epoch"
            ? "Chainlink NAV oracle (monthly epoch)"
            : "Chainlink NAV oracle (business-day)",
          sourceKey: buildOnChainSourceKey(stablecoinId),
          priority: 30,
        });
      }
      if (directProtocolApi) {
        strategies.push({
          kind: "protocol-api",
          label: directProtocolApi.label,
          sourceKey: directProtocolApi.sourceKey,
          priority: 40,
        });
      }
      if (rateDerived) {
        strategies.push({
          kind: "rate-derived",
          label: "Benchmark-linked rate fallback",
          sourceKey: "rate-derived",
          priority: 50,
        });
      }
      if (priceDerivedEligible) {
        strategies.push({
          kind: "price-derived",
          label: "USD price-appreciation fallback (NAV or vault receipt)",
          sourceKey: "price-derived",
          priority: 60,
        });
      }
      if (autoLendingPoolId) {
        strategies.push({
          kind: "auto-discovery-override",
          label: "Explicit lending override pool",
          sourceKey: autoLendingPoolId,
          priority: 70,
        });
      }
      if (intentionalGapReason) {
        const lifecycleEntry = args.adapterLifecycle[stablecoinId] ?? { lifecycle: "active" };
        strategies.push({
          kind: "intentional-gap",
          label: "Intentional coverage gap",
          sourceKey: null,
          rationale: intentionalGapReason,
          lifecycle: "intentional-gap",
          lifecycleReason: lifecycleEntry.lifecycle === "intentional-gap" ? lifecycleEntry.reason : undefined,
          priority: 90,
        });
      }

      for (const strategy of strategies) {
        const hold = findReviewedYieldSourceExclusion({ stablecoinId, sourceKey: strategy.sourceKey });
        if (!hold) continue;
        strategy.lifecycle = "quarantined";
        strategy.lifecycleReason = {
          code: "reviewed-source-hold", since: hold.since, nextReviewAt: hold.nextReviewAt, note: hold.reason,
        };
      }
      const allStrategiesHeld = strategies.length > 0 && strategies.every(({ lifecycle }) => lifecycle === "quarantined");

      return {
        stablecoinId,
        status: intentionalGapReason || allStrategiesHeld ? "intentional-gap" as const : "covered" as const,
        strategies: strategies.sort((a, b) => a.priority - b.priority),
        variant,
        nativePoolId,
        onChainRate,
        chainlinkNav,
        priceDerivedFallback: priceDerivedEligible || undefined,
        rateDerived,
        autoLendingPoolId,
      };
    })
    .sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));
}
