import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import type { PeggedAsset } from "../pegged-asset";
import type { ChainRpcConfig } from "../chain-registry";
import { logWorkerEventArgs } from "../structured-log";
import { recordOutcomeSafe, shouldAttemptFetch } from "../circuit-breaker";
import { mapWithConcurrency } from "../concurrency";
import { fetchEvmMulticall3Aggregate3AtBlock, forkChainRpcs, MULTICALL3_ADDRESS, type EvmMulticall3Call } from "../evm-rpc";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { readVaultRateCache, writeVaultRateCache } from "./rate-cache";
import { CIRCUIT_SOURCE } from "../constants";
import { idleCdoTrancheProvider } from "./idle-cdo-tranche";
import { m0ExtensionProvider } from "./m0-extension";
import {
  buildCachedRateLiveOverride,
  buildParentDerivedLiveOverride,
  CACHED_VAULT_RATE_SOURCE,
  decodeUint256WordBigInt,
  defineRegistryErc4626NavVault,
  encodeUint256,
  ERC4626_NAV_MAX_RATIO,
  ERC4626_NAV_MIN_RATIO,
  ETHEREUM_CHAIN,
  fetchVaultAssetsPerShareViaSelector,
  isValidatedLivePriceNoQuote,
  PROTOCOL_REDEEM_SOURCE,
  ratioToNumber,
  resolveTrustedOverrideParent,
  resolveVaultAssetsPerShareWithCache,
  USDC_CIRCLE_ID,
  VALIDATED_LIVE_PRICE_NO_QUOTE,
  type CachedVaultRate,
  type CurrentPriceOverride,
  type Erc4626NavVaultConfig,
  type LivePriceContext,
  type LivePriceFetchResult,
  type PrefetchedVaultRate,
  type PriceSourceProvider,
} from "./helpers";

const ERC4626_CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a"; // convertToAssets(uint256)
const PREVIEW_REDEEM_SELECTOR = "0x4cdad506"; // previewRedeem(uint256)

const USDT_TETHER_ID = "usdt-tether";
const USDS_SKY_ID = "usds-sky";
const USDE_ETHENA_ID = "usde-ethena";
const AVUSD_AVANT_ID = "avusd-avant";
const GHO_AAVE_ID = "gho-aave";
const USN_NOON_ID = "usn-noon";
const YZUSD_YUZU_ID = "yzusd-yuzu";
const YUSD_AEGIS_ID = "yusd-aegis";
const AID_GAIB_ID = "aid-gaib";

// ERC-4626 vaults that should be priced from `convertToAssets(1 share)` * parent.price.
// Each entry must have a single tracked parent that already prices through normal consensus.
const ERC4626_NAV_VAULTS: readonly Erc4626NavVaultConfig[] = [
  defineRegistryErc4626NavVault({ id: "said-gaib", parentId: AID_GAIB_ID, chain: ETHEREUM_CHAIN, allowFreshNonReplaySafeParent: true, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "susdt-spark", parentId: USDT_TETHER_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "susdc-spark", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "steakusdt-steakhouse", parentId: USDT_TETHER_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "steakusdc-steakhouse", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "bbqusdc-steakhouse", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "susds-sky", parentId: USDS_SKY_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "susde-ethena", parentId: USDE_ETHENA_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "srusde-strata", parentId: USDE_ETHENA_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "gtusdc-gauntlet", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "gtusdcp-gauntlet", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "yvusdc-yearn", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "autousd-auto-finance", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  // Missing own-market quotes: admit fresh direct USDC with its single-source confidence.
  defineRegistryErc4626NavVault({ id: "eearn-ember", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN, allowFreshReplaySafeSingleSourceParent: true }),
  // Missing own-market quote: inherit fresh direct avUSD without upgrading its confidence.
  defineRegistryErc4626NavVault({ id: "savusd-avant", parentId: AVUSD_AVANT_ID, chain: "avalanche", allowFreshReplaySafeSingleSourceParent: true }),
  // USN prices single-source from CoinGecko. Inherit that fresh replay-safe
  // quote and its confidence instead of the sUSN last trade.
  defineRegistryErc4626NavVault({ id: "susn-noon", parentId: USN_NOON_ID, chain: ETHEREUM_CHAIN, allowFreshReplaySafeSingleSourceParent: true }),
  // RPC resolved via public-rpc-registry ("plasma" entry) — no inline override needed
  defineRegistryErc4626NavVault({ id: "syzusd-yuzu", parentId: YZUSD_YUZU_ID, chain: "plasma", allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "stkgho-umbrella-aave", parentId: GHO_AAVE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "syusd-aegis", parentId: YUSD_AEGIS_ID, chain: ETHEREUM_CHAIN, allowFreshNonReplaySafeParent: true, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "sbold-k3-capital", parentId: "bold-liquity", chain: ETHEREUM_CHAIN, allowFreshNonReplaySafeParent: true, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "ybold-yearn", parentId: "bold-liquity", chain: ETHEREUM_CHAIN, allowFreshNonReplaySafeParent: true, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "sirloinusdc-steakhouse", parentId: USDC_CIRCLE_ID, chain: "base" }),
  defineRegistryErc4626NavVault({ id: "susdf-falcon", parentId: "usdf-falcon", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "sreusd-resupply", parentId: "reusd-resupply", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "sfrax-frax", parentId: "frax-frax", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "sparkusdtbc-spark", parentId: USDT_TETHER_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "pendleusdc-pendle", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "skymoneyusdsflagship-sky", parentId: USDS_SKY_ID, chain: ETHEREUM_CHAIN }),
  // Fresh pathUSD currently has one replay-safe market leg. Inherit that
  // leg's source, single-source confidence and clock instead of upgrading it.
  defineRegistryErc4626NavVault({ id: "senpathusd-sentora", parentId: "pathusd-bridge", chain: "tempo", allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "skymoneyusdtsavings-sky", parentId: USDT_TETHER_ID, chain: ETHEREUM_CHAIN }),
  // Same direct USDC single-source admission as eearn-ember.
  defineRegistryErc4626NavVault({ id: "krusdc-keyrock", parentId: USDC_CIRCLE_ID, chain: "arc", allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "senpyusdpst-sentora", parentId: "pyusd-paypal", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "senpyusdmwin-sentora", parentId: "pyusd-paypal", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "senrlusdv2-sentora", parentId: "rlusd-ripple", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "steakeurcv-steakhouse", parentId: "eurcv-societe-generale-forge", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "senpyusdmain-sentora", parentId: "pyusd-paypal", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "sparkusdc-spark", parentId: USDC_CIRCLE_ID, chain: "base" }),
  defineRegistryErc4626NavVault({ id: "steakusdg-steakhouse", parentId: "usdg-paxos", chain: "robinhood" }),
  defineRegistryErc4626NavVault({ id: "sxsrlusd-sentora", parentId: "rlusd-ripple", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "senpyusdprimev2-sentora", parentId: "pyusd-paypal", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "armusdcs-wintermute", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "arcusdc-galaxy", parentId: USDC_CIRCLE_ID, chain: "arc", allowFreshReplaySafeSingleSourceParent: true }),
  // DefiLlama coins dropped the coingecko:spark-usdc mirror on 2026-10-31 and
  // the CG ticker is months stale, so sUSDC-v1's only supply valuation is this
  // NAV (same flag rationale as eearn-ember).
  defineRegistryErc4626NavVault({ id: "susdc-spark-v1", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "cscbusdc-clearstar", parentId: USDC_CIRCLE_ID, chain: "base" }),
  defineRegistryErc4626NavVault({ id: "bbqusdc-steakhouse-v2", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "hyperusdca-hyperithm", parentId: USDC_CIRCLE_ID, chain: "monad" }),
  defineRegistryErc4626NavVault({ id: "ethenausdc-steakhouse", parentId: USDC_CIRCLE_ID, chain: "base" }),
  defineRegistryErc4626NavVault({ id: "stusds-sky", parentId: USDS_SKY_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "siusd-infinifi", parentId: "iusd-infinifi", chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "fliteusd-fluid", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "svzchf-frankencoin", parentId: "zchf-frankencoin", chain: ETHEREUM_CHAIN, allowFreshReplaySafeSingleSourceParent: true }),
  defineRegistryErc4626NavVault({ id: "steakusdc-steakhouse-base", parentId: USDC_CIRCLE_ID, chain: "base" }),
  defineRegistryErc4626NavVault({
    id: "gpyusdse-galaxy",
    parentId: "pyusd-paypal",
    chain: "stable",
    allowFreshReplaySafeSingleSourceParent: true,
    rpcUrls: [SUPPLY_RPC_DEFAULTS.stable.rpcUrl, SUPPLY_RPC_DEFAULTS.stable.fallbackRpcUrl],
  }),
  defineRegistryErc4626NavVault({ id: "yvusd-yearn", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
  defineRegistryErc4626NavVault({ id: "roxusdcy-rockawayx", parentId: USDC_CIRCLE_ID, chain: ETHEREUM_CHAIN }),
];

const ERC4626_NAV_VAULTS_BY_ID = new Map<string, Erc4626NavVaultConfig>(
  ERC4626_NAV_VAULTS.map((entry) => [entry.id, entry]),
);

const PREVIEW_REDEEM_VAULTS_BY_ID = new Map<string, Erc4626NavVaultConfig>([
  defineRegistryErc4626NavVault({
    id: "sgho-aave",
    parentId: GHO_AAVE_ID,
    chain: ETHEREUM_CHAIN,
  }),
].map((entry) => [entry.id, entry]));

function createVaultNavProvider(input: {
  vaultsById: ReadonlyMap<string, Erc4626NavVaultConfig>;
  selector: string;
  methodLabel: "convertToAssets" | "previewRedeem";
  logLabel: string;
  livePriority?: number;
}): PriceSourceProvider {
  return {
    source: PROTOCOL_REDEEM_SOURCE,
    liveCircuitSource: CIRCUIT_SOURCE.PROTOCOL_REDEEM,
    supportsCachedVaultRate: true,
    ...(input.livePriority != null ? { livePriority: input.livePriority } : {}),
    liveParentByAssetId: Object.fromEntries([...input.vaultsById].map(([stablecoinId, config]) => [stablecoinId, config.parentId])),
    matches(stablecoinId: string): boolean {
      return input.vaultsById.has(stablecoinId);
    },
    async fetchLivePrice(
      asset: PeggedAsset,
      context: LivePriceContext,
      signal?: AbortSignal,
    ): Promise<LivePriceFetchResult> {
      const config = input.vaultsById.get(asset.id);
      if (!config) return null;
      const parent = resolveTrustedOverrideParent(
        context,
        config.parentId,
        () =>
          `[authoritative-price-sources] ${asset.id}: skipped ${input.logLabel} price because parent ${config.parentId} provenance is not trusted`,
        {
          allowFreshNonReplaySafeParent: config.allowFreshNonReplaySafeParent,
          allowFreshReplaySafeSingleSourceParent: config.allowFreshReplaySafeSingleSourceParent,
        },
      );
      if (!parent) return null;
      const prefetched = context.prefetchedVaultRates?.get(asset.id);
      const resolved = await resolveVaultAssetsPerShareWithCache(asset, context, () => {
        if (prefetched) {
          return Promise.resolve(
            prefetched.status === "ok"
              ? { rate: prefetched.rate, observedAt: prefetched.observedAt }
              : { rate: null, observedAt: prefetched.observedAt },
          );
        }
        return fetchVaultAssetsPerShareViaSelector(
          config,
          input.selector,
          input.methodLabel,
          "latest",
          signal,
          { throwOnNullQuote: true, chainRpcs: context.chainRpcs },
        );
      });
      if (!resolved) {
        return context.lastRejectionReason === "vault-rate-rejected" ? VALIDATED_LIVE_PRICE_NO_QUOTE : null;
      }
      if (resolved.cachedObservedAt != null) return buildCachedRateLiveOverride(parent, resolved.rate, resolved.cachedObservedAt);
      const override = buildParentDerivedLiveOverride(parent, resolved.rate, resolved.observedAt);
      // Name the vault method only for this successful live read; cached rates keep their own clock.
      return override && { ...override, metadata: { ...override.metadata, navMethod: input.methodLabel } };
    },
  };
}

export const erc4626NavProvider = createVaultNavProvider({
  vaultsById: ERC4626_NAV_VAULTS_BY_ID,
  selector: ERC4626_CONVERT_TO_ASSETS_SELECTOR,
  methodLabel: "convertToAssets",
  logLabel: "ERC-4626 NAV",
  livePriority: 1,
});

export const previewRedeemProvider = createVaultNavProvider({
  vaultsById: PREVIEW_REDEEM_VAULTS_BY_ID,
  selector: PREVIEW_REDEEM_SELECTOR,
  methodLabel: "previewRedeem",
  logLabel: "previewRedeem",
});

const VAULT_BATCH_SHADOW = {
  budgetMs: 2_000,
  requestTimeoutMs: 1_000,
  // The authoritative stage's own lanes have drained, so this stays inside its declared peak.
  maxConcurrency: 4,
  // Both block-metadata reads count toward this ceiling. "latest" is atomic only inside one aggregate.
  maxCallsPerAggregate: 100,
  futureToleranceSec: 60,
  maxBlockAgeSec: 5 * 60,
  matchToleranceBps: 0.1,
} as const;
const VAULT_BATCH_PRIMARY_BUDGET_MS = 3_500;
const VAULT_BATCH_PRIMARY_REQUEST_TIMEOUT_MS = 1_800;
const GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR = "0x0f28c97d";
const GET_BLOCK_NUMBER_SELECTOR = "0x42cbb15c";
const SINGLE_ABI_WORD = /^0x[0-9a-fA-F]{64}$/;

type VaultBatchIndeterminateReason =
  | "budget-exhausted" | "batch-unavailable" | "identity-mismatch" | "metadata-missing" | "metadata-malformed" | "metadata-impossible" | "timestamp-future";

/** Telemetry only: these reads never price, cache, move a circuit, or demote a live RPC. */
export interface VaultNavBatchShadowStats {
  vaults: number;
  aggregates: number;
  /** Batched outcomes compared with this run's direct reads, which can sit on a different block. */
  matched: number;
  mismatched: number;
  /** No completed direct read this run, for example behind an untrusted parent. */
  unpaired: number;
  successfulZero: number;
  outOfBounds: number;
  failedCalls: number;
  /** Vaults in aggregates that support no claim, and one reason per chain however many aggregates failed. */
  indeterminateVaults: number;
  indeterminateChains: Record<string, VaultBatchIndeterminateReason>;
  maxDeltaBps: number | null;
  maxBatchAgeSec: number | null;
  durationMs: number;
}

function planVaultBatchAggregates(stablecoinIds: readonly string[]) {
  const groups = new Map<string, Array<{ config: Erc4626NavVaultConfig; selector: string }>>();
  for (const id of stablecoinIds) {
    const navConfig = ERC4626_NAV_VAULTS_BY_ID.get(id);
    const config = navConfig ?? PREVIEW_REDEEM_VAULTS_BY_ID.get(id);
    if (!config) continue;
    const key = JSON.stringify([config.chain, config.rpcUrls ?? null]);
    const group = groups.get(key) ?? [];
    group.push({ config, selector: navConfig ? ERC4626_CONVERT_TO_ASSETS_SELECTOR : PREVIEW_REDEEM_SELECTOR });
    groups.set(key, group);
  }
  const vaultsPerAggregate = VAULT_BATCH_SHADOW.maxCallsPerAggregate - 2;
  return [...groups.values()].sort((a, b) => b.length - a.length).flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / vaultsPerAggregate) }, (_, index) =>
      group.slice(index * vaultsPerAggregate, (index + 1) * vaultsPerAggregate)));
}

/**
 * Primary Multicall3 vault NAV batch prefetch. Groups ERC-4626 and previewRedeem
 * vaults by (chain, rpcUrls) and reads atomic block metadata (`getCurrentBlockTimestamp`,
 * `getBlockNumber`) beside vault quotes. Validated rejections become `{ status: "rejected" }`
 * so callers preserve tombstone semantics (`rate: 0`); indeterminate aggregates or failed
 * subcalls are omitted so those vaults seamlessly fall back to single-call reads.
 */
export async function prefetchVaultNavRatesBatch(input: {
  stablecoinIds: readonly string[];
  stageDeadlineMs: number;
  chainRpcs?: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
}): Promise<Map<string, PrefetchedVaultRate>> {
  const prefetched = new Map<string, PrefetchedVaultRate>();
  const aggregates = planVaultBatchAggregates(input.stablecoinIds);
  if (aggregates.length === 0) return prefetched;

  const startedAtMs = Date.now();
  const deadlineMs = Math.min(startedAtMs + VAULT_BATCH_PRIMARY_BUDGET_MS, input.stageDeadlineMs);

  const runAggregate = async (vaults: (typeof aggregates)[number]): Promise<void> => {
    const { chain, rpcUrls } = vaults[0]!.config;
    if (Date.now() >= deadlineMs || input.signal?.aborted) return;
    const calls: EvmMulticall3Call[] = [
      { label: "block-timestamp", target: MULTICALL3_ADDRESS, callData: GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR },
      { label: "block-number", target: MULTICALL3_ADDRESS, callData: GET_BLOCK_NUMBER_SELECTOR },
      ...vaults.map(({ config, selector }) => ({
        label: config.id,
        target: config.vault,
        callData: `${selector}${encodeUint256(10n ** BigInt(config.vaultDecimals))}`,
      })),
    ];
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, "latest", {
      signal: input.signal,
      deadlineMs,
      timeoutMs: VAULT_BATCH_PRIMARY_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      multicallBatchSize: calls.length,
      extraRpcUrls: [...(rpcUrls ?? getPublicFallbackRpcUrls(chain))],
      chainRpcs: rpcUrls ? undefined : input.chainRpcs,
    });
    if (!results) return;
    if (results.length !== calls.length || results.some((row, index) => row.label !== calls[index]!.label)) return;
    const metadata = results.slice(0, 2);
    if (metadata.some((row) => !row.success || !SINGLE_ABI_WORD.test(row.returnData))) return;
    const [timestamp, blockNumber] = metadata.map((row) => BigInt(row.returnData)) as [bigint, bigint];
    if ([timestamp, blockNumber].some((value) => value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER))) return;
    const blockTimestamp = Number(timestamp);
    const ageSec = Math.floor(Date.now() / 1000) - blockTimestamp;
    // Reject future-skewed or stale blocks atomically so vaults fall back to single-call reads.
    if (ageSec < -VAULT_BATCH_SHADOW.futureToleranceSec || ageSec > VAULT_BATCH_SHADOW.maxBlockAgeSec) return;

    for (const [index, { config }] of vaults.entries()) {
      const row = results[index + 2]!;
      const output = row.success ? decodeUint256WordBigInt(row.returnData) : null;
      if (output == null) continue;
      const ratio = ratioToNumber(output, config.assetDecimals, 10n ** BigInt(config.vaultDecimals), config.vaultDecimals);
      const bounded = Number.isFinite(ratio) && ratio >= ERC4626_NAV_MIN_RATIO && ratio <= ERC4626_NAV_MAX_RATIO;
      if (output === 0n || !bounded) {
        prefetched.set(config.id, { status: "rejected", observedAt: blockTimestamp });
      } else {
        prefetched.set(config.id, { status: "ok", rate: ratio, observedAt: blockTimestamp });
      }
    }
  };

  await mapWithConcurrency(aggregates, VAULT_BATCH_SHADOW.maxConcurrency, async (vaults) => {
    try {
      await runAggregate(vaults);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] Multicall3 vault batch failed on ${vaults[0]!.config.chain}:`, error);
    }
  });
  return prefetched;
}

/**
 * Measure whether one aggregate per (chain, RPC set) reproduces the direct vault reads.
 * Runs after pricing, so the parent trust gate and every published price are already settled.
 */
export async function observeVaultNavBatchShadow(input: {
  stablecoinIds: readonly string[];
  /** This run's completed direct reads; rate 0 is a completed read that rejected its value. */
  directRates: ReadonlyMap<string, CachedVaultRate>;
  /** The enclosing stage's own deadline. */
  stageDeadlineMs: number;
  chainRpcs?: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
}): Promise<VaultNavBatchShadowStats> {
  const startedAtMs = Date.now();
  const deadlineMs = Math.min(startedAtMs + VAULT_BATCH_SHADOW.budgetMs, input.stageDeadlineMs);
  const aggregates = planVaultBatchAggregates(input.stablecoinIds);
  const shadowChainRpcs = input.chainRpcs && forkChainRpcs(input.chainRpcs);
  const stats: VaultNavBatchShadowStats = {
    vaults: aggregates.reduce((sum, vaults) => sum + vaults.length, 0),
    aggregates: aggregates.length,
    matched: 0, mismatched: 0, unpaired: 0,
    successfulZero: 0, outOfBounds: 0, failedCalls: 0,
    indeterminateVaults: 0, indeterminateChains: {},
    maxDeltaBps: null, maxBatchAgeSec: null, durationMs: 0,
  };

  const observe = async (vaults: (typeof aggregates)[number]): Promise<VaultBatchIndeterminateReason | null> => {
    const { chain, rpcUrls } = vaults[0]!.config;
    if (Date.now() >= deadlineMs || input.signal?.aborted) return "budget-exhausted";
    const calls: EvmMulticall3Call[] = [
      { label: "block-timestamp", target: MULTICALL3_ADDRESS, callData: GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR },
      { label: "block-number", target: MULTICALL3_ADDRESS, callData: GET_BLOCK_NUMBER_SELECTOR },
      ...vaults.map(({ config, selector }) => ({
        label: config.id, target: config.vault,
        callData: `${selector}${encodeUint256(10n ** BigInt(config.vaultDecimals))}`,
      })),
    ];
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, "latest", {
      signal: input.signal, deadlineMs, timeoutMs: VAULT_BATCH_SHADOW.requestTimeoutMs, maxRetries: 0,
      // Explicitly unsplit: chunks of a "latest" read could come from different blocks.
      multicallBatchSize: calls.length,
      extraRpcUrls: [...(rpcUrls ?? getPublicFallbackRpcUrls(chain))],
      chainRpcs: rpcUrls ? undefined : shadowChainRpcs,
    });
    if (!results) return "batch-unavailable";
    if (results.length !== calls.length || results.some((row, index) => row.label !== calls[index]!.label)) return "identity-mismatch";
    const metadata = results.slice(0, 2);
    if (metadata.some((row) => !row.success)) return "metadata-missing";
    // Each getter returns exactly one word; extra or missing bytes are not a clock.
    if (metadata.some((row) => !SINGLE_ABI_WORD.test(row.returnData))) return "metadata-malformed";
    const [timestamp, blockNumber] = metadata.map((row) => BigInt(row.returnData)) as [bigint, bigint];
    if ([timestamp, blockNumber].some((value) => value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER))) return "metadata-impossible";
    const ageSec = Math.floor(Date.now() / 1000) - Number(timestamp);
    if (ageSec < -VAULT_BATCH_SHADOW.futureToleranceSec) return "timestamp-future";
    stats.maxBatchAgeSec = Math.max(stats.maxBatchAgeSec ?? 0, ageSec);

    for (const [index, { config }] of vaults.entries()) {
      const row = results[index + 2]!;
      const output = row.success ? decodeUint256WordBigInt(row.returnData) : null;
      if (output == null) {
        stats.failedCalls++;
        continue;
      }
      const ratio = ratioToNumber(output, config.assetDecimals, 10n ** BigInt(config.vaultDecimals), config.vaultDecimals);
      const bounded = ratio >= ERC4626_NAV_MIN_RATIO && ratio <= ERC4626_NAV_MAX_RATIO;
      if (output === 0n) stats.successfulZero++;
      else if (!bounded) stats.outOfBounds++;
      // A rejected read is recorded as rate 0 on both sides.
      const batchRate = bounded ? ratio : 0;
      const directRate = input.directRates.get(config.id)?.rate;
      if (directRate === undefined) {
        stats.unpaired++;
      } else if (directRate === 0 || batchRate === 0) {
        stats[directRate === batchRate ? "matched" : "mismatched"]++;
      } else {
        const deltaBps = Math.abs(batchRate / directRate - 1) * 10_000;
        stats.maxDeltaBps = Math.max(stats.maxDeltaBps ?? 0, deltaBps);
        stats[deltaBps <= VAULT_BATCH_SHADOW.matchToleranceBps ? "matched" : "mismatched"]++;
      }
    }
    return null;
  };

  // Every aggregate settles before its lane takes another, so aborted requests drain first.
  await mapWithConcurrency(aggregates, VAULT_BATCH_SHADOW.maxConcurrency, async (vaults) => {
    const reason = await observe(vaults).catch((): VaultBatchIndeterminateReason => "batch-unavailable");
    if (!reason) return;
    stats.indeterminateVaults += vaults.length;
    stats.indeterminateChains[vaults[0]!.config.chain] ??= reason;
  });
  stats.durationMs = Date.now() - startedAtMs;
  return stats;
}

/**
 * Parent of a registered ERC-4626 vault whose existing trust options admit one
 * fresh replay-safe single-source parent. Intake may request that parent's
 * CoinGecko quote in its existing batch; the trust gate itself is unchanged.
 */
export function getFreshSingleSourceNavParentId(stablecoinId: string): string | null {
  const config = ERC4626_NAV_VAULTS_BY_ID.get(stablecoinId);
  return config?.allowFreshReplaySafeSingleSourceParent ? config.parentId : null;
}

/**
 * Pre-intake supply-valuation NAV price for a tracked supplemental vault token
 * whose market price sources are gone (e.g. a CoinGecko delisting). The fiat-cg
 * supply lane needs an observed price to admit on-chain supply, but intake runs
 * before this run's enrichment prices exist, so the parent row comes from the
 * caller's run-local map: an admitted same-run parent observation or the
 * previous published payload. This reuses the exact protocol-redeem route —
 * parent-trust gate (a cadence budget only for a previous-payload supply read), live
 * registered ERC-4626 convertToAssets, Idle CDO virtualPrice or M0 1:1 extension read, and the bounded cached-rate degradation lane — so no
 * freshness policy is bypassed. The result values supply only; the live
 * override stage re-prices the published row in the same run.
 */
export async function resolveVaultNavSupplyPrice(
  stablecoinId: string,
  parentAssetsById: ReadonlyMap<string, PeggedAsset>,
  db?: D1Database,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>,
): Promise<CurrentPriceOverride | null> {
  const config = ERC4626_NAV_VAULTS_BY_ID.get(stablecoinId);
  const provider = config ? erc4626NavProvider
    : PREVIEW_REDEEM_VAULTS_BY_ID.has(stablecoinId) ? previewRedeemProvider
    : [idleCdoTrancheProvider, m0ExtensionProvider].find((route) => route.matches(stablecoinId)) ?? null;
  const parentId = config?.parentId ?? provider?.liveParentByAssetId?.[stablecoinId];
  const circuitSource = provider?.liveCircuitSource;
  if (!provider || !circuitSource || !parentId) return null;
  const parentAsset = parentAssetsById.get(parentId);
  if (!parentAsset) return null;
  const liveAllowed = !db || await shouldAttemptFetch(db, circuitSource);
  if (!liveAllowed && !provider.supportsCachedVaultRate) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const context: LivePriceContext = {
    supplyPreviousPayloadParent: previousAssetsById?.get(parentId) === parentAsset,
    assetsById: new Map([[parentId, { ...parentAsset }]]),
    chainRpcs,
    vaultRateCache: db ? await readVaultRateCache(db, nowSec) : undefined,
    vaultRateWrites: new Map(),
    vaultRateCacheOnly: !liveAllowed,
  };
  const stub: PeggedAsset = { id: stablecoinId, name: stablecoinId, symbol: stablecoinId };
  try {
    const override = await provider.fetchLivePrice!(stub, context, signal);
    if (db) {
      if (liveAllowed && override) {
        await recordOutcomeSafe(
          db,
          circuitSource,
          isValidatedLivePriceNoQuote(override) || ("source" in override && override.source !== CACHED_VAULT_RATE_SOURCE),
        );
      }
      if (context.vaultRateWrites!.size > 0) {
        await writeVaultRateCache(db, context.vaultRateWrites!, nowSec);
      }
    }
    return override && "price" in override ? override : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (db && liveAllowed) await recordOutcomeSafe(db, circuitSource, false);
    logWorkerEventArgs(
      "lib",
      "warn",
      `[authoritative-price-sources] ${stablecoinId} NAV supply-price fallback failed:`,
      error,
    );
    return null;
  }
}
