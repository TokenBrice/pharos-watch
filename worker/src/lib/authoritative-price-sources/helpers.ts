import type { ChainRpcConfig } from "../chain-registry";
import { logWorkerEvent, logWorkerEventArgs } from "../structured-log";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { isReplaySafePriceSource } from "@shared/lib/pricing-source-policy";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import type { NominalPriceReference, PriceConfidence, PriceObservedAtMode } from "@shared/types/price";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { PeggedAsset } from "../pegged-asset";
import { PriceDerivationSchema, type PriceDerivation } from "@shared/types/price";
import { fetchEvmBlockNumber, fetchEvmBlockTimestamp, fetchEvmCallHexAtBlock, fetchEvmRpcBatch, isHexResult, resolveClosestBlockAtOrBeforeTimestamp, type EvmBlockSearchCache } from "../evm-rpc";
import { decodeTruncatingAddressWord } from "../evm-abi-codec";
import { encodeUint256 } from "../evm-selectors";
export { encodeAddress, encodeUint256 } from "../evm-selectors";
import { throwIfAborted } from "../abort";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { validateCompositePricingSourceFreshness } from "../pricing-source-freshness";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import type { PriceValidationReferences } from "../price-validation";
import type { PriceCacheEntry } from "../price-cache";

export const ETHEREUM_CHAIN = "ethereum";

export const PROTOCOL_REDEEM_SOURCE = "protocol-redeem";

export const CACHED_VAULT_RATE_SOURCE = "protocol-redeem-cached-rate";

/**
 * Vault share rates accrue a few bps per day, so a day-old rate misprices by
 * roughly a basis point — categorically better than a missing active price
 * while staying honest through the dedicated low-confidence source key.
 */
export const CACHED_VAULT_RATE_MAX_AGE_SEC = 24 * 60 * 60;

export const USDC_CIRCLE_ID = "usdc-circle";

export const ERC4626_NAV_MIN_RATIO = 0.5;
export const ERC4626_NAV_MAX_RATIO = 10;

export interface CachedVaultRate {
  rate: number;
  observedAt: number;
}

export type PrefetchedVaultRate =
  | { status: "ok"; rate: number; observedAt: number }
  | { status: "rejected"; observedAt: number };

export interface Erc4626NavVaultConfig {
  id: string;
  parentId: string;
  chain: string;
  vault: string;
  vaultDecimals: number;
  assetDecimals: number;
  rpcUrls?: readonly string[];
  allowFreshNonReplaySafeParent?: boolean;
  allowFreshReplaySafeSingleSourceParent?: boolean;
}

export function defineRegistryErc4626NavVault(input: {
  id: string;
  parentId: string;
  chain: string;
  rpcUrls?: readonly string[];
  allowFreshNonReplaySafeParent?: boolean;
  allowFreshReplaySafeSingleSourceParent?: boolean;
}): Erc4626NavVaultConfig {
  const vaultDeployment = WORKER_TRACKED_META_BY_ID.get(input.id)?.contracts?.find(
    (deployment) => deployment.chain === input.chain,
  );
  const assetDeployment = WORKER_TRACKED_META_BY_ID.get(input.parentId)?.contracts?.find(
    (deployment) => deployment.chain === input.chain,
  );
  if (!vaultDeployment || !assetDeployment || !isFixedDecimalDeployment(vaultDeployment) || !isFixedDecimalDeployment(assetDeployment)) {
    throw new Error(
      `[authoritative-price-sources] ${input.id}: missing ${input.chain} vault or parent deployment in the stablecoin registry`,
    );
  }

  return {
    id: input.id,
    parentId: input.parentId,
    chain: input.chain,
    vault: vaultDeployment.address,
    vaultDecimals: vaultDeployment.decimals,
    assetDecimals: assetDeployment.decimals,
    ...(input.rpcUrls && input.rpcUrls.length > 0 ? { rpcUrls: input.rpcUrls } : {}),
    ...(input.allowFreshNonReplaySafeParent === true ? { allowFreshNonReplaySafeParent: true } : {}),
    ...(input.allowFreshReplaySafeSingleSourceParent === true ? { allowFreshReplaySafeSingleSourceParent: true } : {}),
  };
}

interface BoundedVaultQuoteConfig {
  id: string;
  chain: string;
  target: string;
  rpcUrls?: readonly string[];
}

export async function fetchBoundedVaultQuote(
  config: BoundedVaultQuoteConfig,
  calldata: string,
  label: string,
  blockNumberOrTag: number | "latest",
  decodeAssetsPerShare: (outputAmount: bigint) => number,
  signal?: AbortSignal,
  options?: { throwOnNullQuote?: boolean; chainRpcs?: Map<string, ChainRpcConfig> },
): Promise<number | null> {
  const quoteHex = await fetchEvmCallHexAtBlock(config.chain, config.target, calldata, blockNumberOrTag, {
    signal,
    extraRpcUrls: [...(config.rpcUrls ?? getPublicFallbackRpcUrls(config.chain))],
    chainRpcs: config.rpcUrls ? undefined : options?.chainRpcs,
  });
  if (!quoteHex) {
    const message = `[authoritative-price-sources] ${config.id}: ${label}() returned null`;
    logWorkerEventArgs("lib", "warn", message);
    if (options?.throwOnNullQuote) {
      throw new Error(message);
    }
    return null;
  }

  const outputAmount = decodeUint256WordBigInt(quoteHex, 0);
  // An undecodable word is a failed read, not a measured zero.
  if (outputAmount == null && options?.throwOnNullQuote) throw new Error(`[authoritative-price-sources] ${config.id}: ${label}() returned an undecodable word`);
  if (outputAmount == null || outputAmount <= 0n) {
    logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] ${config.id}: ${label}() returned zero or invalid output`);
    return null;
  }

  const assetsPerShare = decodeAssetsPerShare(outputAmount);
  if (!Number.isFinite(assetsPerShare) || assetsPerShare <= 0) return null;
  if (assetsPerShare < ERC4626_NAV_MIN_RATIO || assetsPerShare > ERC4626_NAV_MAX_RATIO) {
    logWorkerEventArgs("lib", "warn",
      `[authoritative-price-sources] ${config.id}: ${label}() ratio ${assetsPerShare} outside trusted bounds`,
    );
    return null;
  }

  return assetsPerShare;
}

export async function fetchVaultAssetsPerShareViaSelector(
  config: Erc4626NavVaultConfig,
  selector: string,
  label: string,
  blockNumberOrTag: number | "latest",
  signal?: AbortSignal,
  options?: { throwOnNullQuote?: boolean; chainRpcs?: Map<string, ChainRpcConfig> },
): Promise<number | null> {
  const oneShareRaw = 10n ** BigInt(config.vaultDecimals);
  const calldata = `${selector}${encodeUint256(oneShareRaw)}`;
  return fetchBoundedVaultQuote(
    { id: config.id, chain: config.chain, target: config.vault, rpcUrls: config.rpcUrls },
    calldata,
    label,
    blockNumberOrTag,
    (outputAmount) => ratioToNumber(outputAmount, config.assetDecimals, oneShareRaw, config.vaultDecimals),
    signal,
    options,
  );
}


const CAP_HISTORICAL_MIN_COVERAGE = 0.8;

/** FX provenance copied verbatim onto a published non-USD `nominalPriceReference`. */
export type NominalFxProvenance = Required<Pick<NominalPriceReference, "fxReferenceType" | "fxObservedAt">>;

export interface CurrentPriceOverride {
  price: number;
  source: string;
  /** Null only for nominal references, which carry no observed-price confidence. */
  confidence: PriceConfidence | null;
  observedAt?: number | null;
  observedAtMode?: PriceObservedAtMode | null;
  /** Nominal non-USD par only: the FX reference that converted par to USD (CR-43 / m8). */
  nominalFx?: NominalFxProvenance;
  metadata?: {
    inheritedFrom?: string;
    parentSource?: string | null;
    parentConfidence?: PriceConfidence | null;
    parentObservedAt?: number | null;
    parentObservedAtMode?: PriceObservedAtMode | null;
    parentReplaySafe?: boolean;
    /** Successful live vault read only; cached-rate results omit it. */
    navMethod?: "convertToAssets" | "previewRedeem";
    cachedVaultRate?: {
      rate: number;
      rateObservedAt: number;
    };
    kavaPricefeed?: {
      marketId: string;
      blockHeight: number;
      activeOracleCount: number;
      newestExpiry: number;
      dispersionBps: number;
    };
  };
}

/**
 * Selects the oldest observation timestamp together with its provenance mode.
 * On timestamp ties, any non-upstream mode wins conservatively so a parent's
 * `local_fetch` clock is never promoted to `upstream` (ADR-33).
 */
export function selectOldestObservedClock(
  contributors: readonly [{ observedAt: number; observedAtMode?: PriceObservedAtMode | null }, ...{ observedAt: number; observedAtMode?: PriceObservedAtMode | null }[]],
): { observedAt: number; observedAtMode: PriceObservedAtMode } {
  let observedAt = contributors[0].observedAt;
  let observedAtMode: PriceObservedAtMode = contributors[0].observedAtMode ?? "upstream";
  for (let i = 1; i < contributors.length; i += 1) {
    const contributor = contributors[i];
    const mode: PriceObservedAtMode = contributor.observedAtMode ?? "upstream";
    if (
      contributor.observedAt < observedAt ||
      (contributor.observedAt === observedAt && observedAtMode === "upstream" && mode !== "upstream")
    ) {
      observedAt = contributor.observedAt;
      observedAtMode = mode;
    }
  }
  return { observedAt, observedAtMode };
}

/** Public parent attribution from override metadata; provider diagnostics are never projected. */
export function projectPriceDerivation(metadata: CurrentPriceOverride["metadata"]): PriceDerivation | undefined {
  if (!metadata?.inheritedFrom) return undefined;
  const parsed = PriceDerivationSchema.safeParse({
    inheritedFrom: metadata.inheritedFrom,
    parentSource: metadata.parentSource ?? null,
    parentConfidence: metadata.parentConfidence ?? null,
    parentObservedAt: metadata.parentObservedAt ?? null,
    parentObservedAtMode: metadata.parentObservedAtMode ?? null,
    parentReplaySafe: metadata.parentReplaySafe === true,
    ...(metadata.navMethod ? { navMethod: metadata.navMethod } : {}),
    ...(metadata.cachedVaultRate ? { cachedVaultRate: metadata.cachedVaultRate } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

export interface HistoricalPricePoint {
  timestamp: number;
  price: number;
}

export interface HistoricalSupplySnapshot {
  ts: number;
  supply: number;
}

export interface HistoricalPriceContext {
  candidateTimestamps: number[];
  supplySnapshots?: HistoricalSupplySnapshot[];
  signal?: AbortSignal;
  coingeckoApiKey?: string | null;
}

export interface HistoricalPriceResolution {
  matched: boolean;
  source: string | null;
  prices: HistoricalPricePoint[] | null;
}

export interface LivePriceContext {
  /** Supply-only read of the previous publication; never set by live overrides. */
  supplyPreviousPayloadParent?: boolean;
  chainRpcs?: Map<string, ChainRpcConfig>;
  assetsById: Map<string, PeggedAsset>;
  validationReferences?: PriceValidationReferences;
  /**
   * Transient per-candidate diagnostic slot: set by parent-trust resolution when
   * a parent is rejected, cleared by the override scheduler before each
   * candidate, and read after a null result so the attempt ledger can name the
   * rejected parent instead of reporting an opaque missing quote.
   */
  lastUntrustedParent?: { parentId: string; reason: string } | null;
  /** Fixed provider-owned rejection code for the current attempt; never upstream error text. */
  lastRejectionReason?: string | null;
  /** True only when a completed live vault read measured and rejected an invalid/zero rate (distinct from RPC error + cached tombstone). */
  vaultRateLiveRejected?: boolean;
  /** An empty map confirms absence. Null means D1 could not verify rejection tombstones. */
  vaultRateCache?: ReadonlyMap<string, CachedVaultRate> | null;
  /** Fresh live vault rates collected during the stage for one durable post-loop write. */
  vaultRateWrites?: Map<string, CachedVaultRate>;
  /** Primary Multicall3-batched vault rates prefetched for this run; absent vaults fall back to single-call reads. */
  prefetchedVaultRates?: ReadonlyMap<string, PrefetchedVaultRate>;
  /** Circuit admission skipped live vault I/O; the bounded offline rate lane remains eligible. */
  vaultRateCacheOnly?: boolean;
}

/** Original-clock references for routes with an asset-specific reference policy. */
export interface LivePriceReferenceContext extends LivePriceContext {
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>;
  priceCache?: ReadonlyMap<string, PriceCacheEntry>;
}

export interface LivePriceDiagnosticTarget {
  chain: string;
  target: string;
}

export function getRegistryLivePriceDiagnosticTarget(stablecoinId: string): LivePriceDiagnosticTarget | null {
  const deployment = WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.contracts?.[0];
  if (!deployment) return null;
  return { chain: deployment.chain, target: deployment.address };
}

export interface PriceSourceProvider {
  source: string;
  /**
   * Lower values run earlier in the live override budget. Use this for local
   * or cache-only providers so slow RPC probes cannot starve cheap repairs.
   */
  livePriority?: number;
  /** This provider can repair dependencies without live I/O after fallback. */
  supportsLocalRepair?: boolean;
  /**
   * Optional per-candidate wall-clock cap inside the shared live override
   * budget. Use this for heavier audited routes that need more than the
   * default fairness slice.
   */
  liveTimeoutMs?: number;
  /** Run this fallback only when the asset entered the authoritative stage without a usable price. */
  liveMissingOnly?: boolean;
  liveCircuitSource?: string;
  /** This provider resolves through the bounded durable vault-rate lane even when live I/O is blocked. */
  supportsCachedVaultRate?: boolean;
  recordNullLiveResultAsCircuitFailure?: boolean;
  /** Do not let optional refresh failures poison a recovery circuit while the input price remains usable. */
  recordLiveCircuitFailuresOnlyWhenMissing?: boolean;
  /**
   * Tracked parent asset per child id, for routes that read the parent's row
   * from the same live context instead of protocol-internal or FX references.
   * When a declared parent is also a candidate in the same pass, the scheduler
   * runs the child only after that parent attempt settles, so a same-run rescue
   * chain (for example `wm-m0` -> `m-m0` -> `usdn-noble`) still resolves under
   * parallel lanes instead of reading a parent row that has no price yet.
   */
  liveParentByAssetId?: Readonly<Record<string, string>>;
  matches(stablecoinId: string): boolean;
  matchesHistoricalPrices?(stablecoinId: string): boolean;
  fetchLivePrice?(
    asset: PeggedAsset,
    context: LivePriceContext,
    signal?: AbortSignal,
  ): Promise<LivePriceFetchResult>;
  fetchHistoricalPrices?(meta: WorkerStablecoinMetaView, context: HistoricalPriceContext): Promise<HistoricalPricePoint[] | null>;
}

export interface ValidatedLivePriceNoQuote {
  kind: "validated-no-quote";
  circuitOutcome: "success";
}

export type LivePriceFetchResult = CurrentPriceOverride | ValidatedLivePriceNoQuote | null;

export const VALIDATED_LIVE_PRICE_NO_QUOTE: ValidatedLivePriceNoQuote = {
  kind: "validated-no-quote",
  circuitOutcome: "success",
};

export function isValidatedLivePriceNoQuote(
  result: LivePriceFetchResult,
): result is ValidatedLivePriceNoQuote {
  return result != null && "kind" in result && result.kind === "validated-no-quote";
}

export type HistoricalBlockPriceResolver = (
  blockNumber: number,
  timestamp: number,
  signal?: AbortSignal,
) => Promise<number | null>;

export function decimalFromRaw(value: bigint, decimals: number): number {
  const scale = 10n ** BigInt(decimals);
  return Number(value / scale) + Number(value % scale) / Number(scale);
}

export function encodeIndexedCall(selector: string, index: number): string {
  return `${selector}${encodeUint256(index)}`;
}

const USDC_QUOTE_DECIMALS = 6;

/** Per-token price of a pool quote paid out in USDC; null unless finite and positive. */
export function quoteUsdcPrice(outputRaw: bigint | null, inputTokens: number): number | null {
  if (outputRaw == null || outputRaw <= 0n) return null;
  const output = decimalFromRaw(outputRaw, USDC_QUOTE_DECIMALS);
  const price = output / inputTokens;
  return Number.isFinite(price) && price > 0 ? price : null;
}

interface GuardedCurvePoolToken {
  address: string;
  index: number;
  decimals: number;
  minBalance: number;
}

interface GuardedCurvePoolConfig {
  assetId: string;
  source: string;
  chain: string;
  pool: string;
  tokens: readonly [GuardedCurvePoolToken, GuardedCurvePoolToken];
  coinsSelector: string;
  balancesSelector: string;
  quoteSelector: string;
  quoteInputIndex: number;
  quoteOutputIndex: number;
  quoteInputDecimals: number;
  smallQuoteTokens: number;
  impactQuoteTokens: number;
  maxQuoteImpactRatio: number;
  maxBlockAgeSec: number;
}

/** Guarded direct pool reads; underlying quote indices may differ from pool-token indices. */
export async function fetchGuardedCurvePoolPrice(
  config: GuardedCurvePoolConfig,
  context: LivePriceContext,
  signal?: AbortSignal,
): Promise<CurrentPriceOverride | null> {
  const reject = (reason: string): null => {
    context.lastRejectionReason = `${config.source}:${reason}`;
    return null;
  };
  const quoteParent = resolveTrustedOverrideParent(
    context,
    USDC_CIRCLE_ID,
    () => `[authoritative-price-sources] ${config.assetId}: trusted USDC quote dependency unavailable`,
    {
      allowFreshNonReplaySafeParent: true,
      allowFreshReplaySafeSingleSourceParent: true,
    },
  );
  if (!quoteParent) return reject("parent-unavailable");
  const maxObservationAgeSec = getPricingSourceRegistryEntry(config.source)?.maxTrustedAgeSec;
  if (maxObservationAgeSec == null || Math.floor(Date.now() / 1000) - quoteParent.trustedParent.observedAt > maxObservationAgeSec) {
    return reject("parent-age");
  }

  // Configured Worker RPCs first; public endpoints are only the fallback tail.
  const rpcOptions = { signal, chainRpcs: context.chainRpcs, extraRpcUrls: getPublicFallbackRpcUrls(config.chain) };
  const blockNumber = await fetchEvmBlockNumber(config.chain, rpcOptions);
  if (blockNumber == null) return reject("block-unavailable");
  const blockTimestamp = await fetchEvmBlockTimestamp(config.chain, blockNumber, rpcOptions);
  const nowSec = Math.floor(Date.now() / 1000);
  if (blockTimestamp == null) return reject("block-age-unavailable");
  if (blockTimestamp > nowSec + 60) return reject("block-age-future");
  if (nowSec - blockTimestamp > config.maxBlockAgeSec) return reject("block-age-stale");

  const encodeQuote = (inputTokens: number): string => {
    const inputRaw = BigInt(inputTokens) * 10n ** BigInt(config.quoteInputDecimals);
    return `${config.quoteSelector}${encodeUint256(config.quoteInputIndex)}${encodeUint256(config.quoteOutputIndex)}${encodeUint256(inputRaw)}`;
  };
  // Six direct eth_call envelopes retain caller semantics and one pinned block.
  const results = await fetchEvmRpcBatch(config.chain, [
    ...config.tokens.map((token) => encodeIndexedCall(config.coinsSelector, token.index)),
    ...config.tokens.map((token) => encodeIndexedCall(config.balancesSelector, token.index)),
    encodeQuote(config.smallQuoteTokens),
    encodeQuote(config.impactQuoteTokens),
  ].map((data) => ({
    method: "eth_call",
    params: [{ to: config.pool, data }, `0x${blockNumber.toString(16)}`],
  })), rpcOptions);
  if (!results || results.length !== 6) return reject("state-unavailable");
  const [coin0Raw, coin1Raw, balance0Raw, balance1Raw, smallQuoteRaw, impactQuoteRaw] = results.map(
    (value) => typeof value === "string" && isHexResult(value) ? value : null,
  );
  if (
    coin0Raw == null || coin1Raw == null ||
    balance0Raw == null || balance1Raw == null ||
    smallQuoteRaw == null || impactQuoteRaw == null
  ) {
    return reject("state-unavailable");
  }

  const coin0 = decodeTruncatingAddressWord(coin0Raw);
  const coin1 = decodeTruncatingAddressWord(coin1Raw);
  if (coin0 == null || coin1 == null) return reject("state-malformed");
  if (coin0 !== config.tokens[0].address || coin1 !== config.tokens[1].address) return reject("identity");
  const balance0 = decodeUint256WordBigInt(balance0Raw);
  const balance1 = decodeUint256WordBigInt(balance1Raw);
  if (balance0 == null || balance1 == null) return reject("state-malformed");
  if (
    decimalFromRaw(balance0, config.tokens[0].decimals) < config.tokens[0].minBalance ||
    decimalFromRaw(balance1, config.tokens[1].decimals) < config.tokens[1].minBalance
  ) {
    return reject("inventory");
  }

  const smallPrice = quoteUsdcPrice(
    decodeUint256WordBigInt(smallQuoteRaw),
    config.smallQuoteTokens,
  );
  const impactPrice = quoteUsdcPrice(
    decodeUint256WordBigInt(impactQuoteRaw),
    config.impactQuoteTokens,
  );
  if (smallPrice == null || impactPrice == null) return reject("quote-invalid");
  if (Math.abs(impactPrice - smallPrice) / smallPrice > config.maxQuoteImpactRatio) return reject("quote-depth");

  // Multiplication must preserve the older dependency clock under this route's budget.
  const { observedAt, observedAtMode } = selectOldestObservedClock([
    quoteParent.trustedParent, { observedAt: blockTimestamp, observedAtMode: "upstream" },
  ]);
  if (Math.floor(Date.now() / 1000) - observedAt > maxObservationAgeSec) return reject("dependency-age");
  return {
    price: smallPrice * quoteParent.trustedParent.price,
    source: config.source,
    confidence: "fallback",
    observedAt,
    observedAtMode,
  };
}

export interface GuardedCurvePoolProviderConfig
  extends Omit<
    GuardedCurvePoolConfig,
    "source" | "chain" | "coinsSelector" | "balancesSelector" | "maxQuoteImpactRatio" | "maxBlockAgeSec"
  > {
  liveCircuitSource: string;
  source?: string;
  chain?: string;
  coinsSelector?: string;
  balancesSelector?: string;
  maxQuoteImpactRatio?: number;
  maxBlockAgeSec?: number;
}

export function defineGuardedCurvePoolProvider(config: GuardedCurvePoolProviderConfig): {
  fetchPrice: (context: LivePriceContext, signal?: AbortSignal) => Promise<CurrentPriceOverride | null>;
  provider: PriceSourceProvider;
} {
  const source = config.source ?? "curve-thin-onchain";
  const resolved: GuardedCurvePoolConfig = {
    source,
    chain: config.chain ?? ETHEREUM_CHAIN,
    coinsSelector: config.coinsSelector ?? "0xc6610657",
    balancesSelector: config.balancesSelector ?? "0x4903b0d1",
    maxQuoteImpactRatio: config.maxQuoteImpactRatio ?? 0.05,
    maxBlockAgeSec: config.maxBlockAgeSec ?? 5 * 60,
    assetId: config.assetId,
    pool: config.pool,
    tokens: config.tokens,
    quoteSelector: config.quoteSelector,
    quoteInputIndex: config.quoteInputIndex,
    quoteOutputIndex: config.quoteOutputIndex,
    quoteInputDecimals: config.quoteInputDecimals,
    smallQuoteTokens: config.smallQuoteTokens,
    impactQuoteTokens: config.impactQuoteTokens,
  };
  const fetchPrice = (context: LivePriceContext, signal?: AbortSignal): Promise<CurrentPriceOverride | null> =>
    fetchGuardedCurvePoolPrice(resolved, context, signal);
  const provider: PriceSourceProvider = {
    source,
    liveMissingOnly: true,
    liveCircuitSource: config.liveCircuitSource,
    livePriority: 1,
    liveTimeoutMs: 6_000,
    liveParentByAssetId: { [config.assetId]: USDC_CIRCLE_ID },
    matches: (stablecoinId: string) => stablecoinId === config.assetId,
    async fetchLivePrice(
      asset: PeggedAsset,
      context: LivePriceContext,
      signal?: AbortSignal,
    ): Promise<CurrentPriceOverride | null> {
      return hasPublishableCurrentPrice(asset) ? null : fetchPrice(context, signal);
    },
  };
  return { fetchPrice, provider };
}

export function decodeUint256WordBigInt(result: `0x${string}`, wordIndex = 0): bigint | null {
  const start = 2 + wordIndex * 64;
  const end = start + 64;
  if (result.length < end) return null;

  try {
    return BigInt(`0x${result.slice(start, end)}`);
  } catch (err) {
    logWorkerEventArgs("lib", "warn", "[price-sources] hex parse ignored:", err);
    return null;
  }
}

export function ratioToNumber(
  outputAmount: bigint,
  outputDecimals: number,
  inputAmount: bigint,
  inputDecimals: number,
  precision = 8,
): number {
  if (inputAmount <= 0n) return Number.NaN;

  const scale = 10n ** BigInt(precision);
  const numerator = outputAmount * 10n ** BigInt(inputDecimals) * scale;
  const denominator = inputAmount * 10n ** BigInt(outputDecimals);
  if (denominator <= 0n) return Number.NaN;

  return Number(numerator / denominator) / 10 ** precision;
}

function getFinitePositivePrice(asset: Pick<PeggedAsset, "price"> | undefined): number | null {
  const price = asset?.price;
  return typeof price === "number" && Number.isFinite(price) && price > 0 ? price : null;
}

function isExplicitAuthoritativeParent(asset: PeggedAsset): boolean {
  return (
    asset.priceSource === PROTOCOL_REDEEM_SOURCE &&
    asset.priceConfidence !== "fallback" &&
    asset.priceConfidence !== "low" &&
    asset.priceConfidence != null
  );
}


interface LiveParentTrustOptions {
  allowFreshNonReplaySafeParent?: boolean;
  allowFreshReplaySafeSingleSourceParent?: boolean;
  requireReportedSingleSourceConfidence?: boolean;
}

interface TrustedInheritedParentResult {
  parent: {
    price: number;
    observedAt: number;
    observedAtMode: PriceObservedAtMode | null;
    replaySafe: boolean;
    source: string;
    confidence: PriceConfidence;
  } | null;
  untrustedReason: string | null;
}

function resolveTrustedInheritedParent(
  asset: PeggedAsset,
  nowSec: number,
  options?: LiveParentTrustOptions,
  maxAgeSec?: number,
): TrustedInheritedParentResult {
  const price = getFinitePositivePrice(asset);
  if (price == null) return { parent: null, untrustedReason: "parent-price-missing" };

  const parentSource = asset.priceSource ?? null;
  const parentConfidence = asset.priceConfidence ?? null;
  if (!parentSource) return { parent: null, untrustedReason: "parent-source-missing" };

  const sourceParts = splitCompositePriceSource(parentSource);
  // Trust monotonicity: replay-safety is judged on the composite's replay-safe
  // core, as if agreeing soft corroborators (e.g. exact-address augmentation
  // lanes) were absent. A weight-1 non-replay-safe member joining the winning
  // cluster must never downgrade a parent the core trusts on its own — and the
  // padded cluster must never upgrade a core the gate would otherwise reject.
  const replaySafeCoreParts = sourceParts.filter((part) => isReplaySafePriceSource(part));
  const cachedSource = sourceParts.includes("cached");

  let trustedConfidence: PriceConfidence | null = null;
  let replaySafe = false;
  if (isExplicitAuthoritativeParent(asset) && parentConfidence != null) {
    trustedConfidence = parentConfidence;
    replaySafe = isReplaySafePriceSource(parentSource);
  } else if (parentConfidence === "high" && replaySafeCoreParts.length >= 2 && !cachedSource) {
    trustedConfidence = parentConfidence;
    replaySafe = true;
  } else if (
    options?.allowFreshNonReplaySafeParent === true &&
    parentConfidence === "high" &&
    !cachedSource
  ) {
    trustedConfidence = parentConfidence;
    replaySafe = false;
  } else if (
    options?.allowFreshReplaySafeSingleSourceParent === true &&
    replaySafeCoreParts.length === 1 &&
    (parentConfidence === "single-source" || parentConfidence === "high") &&
    (options.requireReportedSingleSourceConfidence !== true || parentConfidence === "single-source") &&
    !cachedSource
  ) {
    // A single replay-safe core member is admitted under single-source
    // semantics even when soft corroborators padded the cluster to "high".
    trustedConfidence = "single-source";
    replaySafe = true;
  }
  if (trustedConfidence == null) {
    const untrustedReason =
      parentConfidence !== "high" && parentConfidence !== "single-source"
        ? `confidence-${parentConfidence ?? "none"}`
        : cachedSource
          ? "cached-source"
          : replaySafeCoreParts.length === 0
            ? "non-replay-safe-source"
            : "thin-replay-safe-core";
    return { parent: null, untrustedReason };
  }

  const observedAt = asset.priceObservedAt ?? asset.priceUpdatedAt ?? null;
  const observedAtMode = asset.priceObservedAtMode ?? null;
  const freshness = validateCompositePricingSourceFreshness({
    source: parentSource,
    observedAt,
    observedAtMode,
    nowSec,
    requireObservedAt: true,
    maxAgeSec,
  });
  if (!freshness.accepted || freshness.observedAt == null) {
    return {
      parent: null,
      untrustedReason: `freshness-${freshness.accepted === false ? freshness.reason : "missing-observed-at"}`,
    };
  }

  return {
    parent: {
      price,
      observedAt: freshness.observedAt,
      observedAtMode: freshness.observedAtMode,
      replaySafe,
      source: parentSource,
      confidence: trustedConfidence,
    },
    untrustedReason: null,
  };
}

export interface TrustedOverrideParent {
  parentId: string;
  parentAsset: PeggedAsset;
  trustedParent: {
    price: number;
    observedAt: number;
    observedAtMode: PriceObservedAtMode | null;
    replaySafe: boolean;
    source: string;
    confidence: PriceConfidence;
  };
}

export function resolveTrustedOverrideParent(
  context: LivePriceContext,
  parentId: string,
  untrustedParentMessage: () => string,
  options?: LiveParentTrustOptions,
): TrustedOverrideParent | null {
  const parentAsset = context.assetsById.get(parentId);
  if (!parentAsset) {
    context.lastUntrustedParent = { parentId, reason: "parent-asset-missing" };
    return null;
  }

  const maxAgeSec = context.supplyPreviousPayloadParent
    ? 2 * CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec : undefined;
  const { parent: trustedParent, untrustedReason } = resolveTrustedInheritedParent(
    parentAsset,
    Math.floor(Date.now() / 1000),
    options,
    maxAgeSec,
  );
  if (maxAgeSec != null) {
    logWorkerEvent({
      scope: "lib", level: "info", event: "supply-nav-parent-trust",
      message: "Previous-payload NAV supply parent trust verdict",
      metadata: {
        parentId, accepted: trustedParent != null, reason: untrustedReason,
        budget: "sync-stablecoins-previous-payload-supply-parent", maxAgeSec,
        generation: "previous-payload", parentPriceSyncedAt: parentAsset.priceSyncedAt ?? null,
        observedAt: parentAsset.priceObservedAt ?? parentAsset.priceUpdatedAt ?? null,
      },
    });
  }
  if (!trustedParent) {
    context.lastUntrustedParent = { parentId, reason: untrustedReason ?? "untrusted" };
    logWorkerEventArgs("lib", "warn", untrustedParentMessage());
    return null;
  }

  return {
    parentId,
    parentAsset,
    trustedParent,
  };
}

export function buildParentDerivedLiveOverride(
  parent: TrustedOverrideParent,
  parentPriceMultiplier: number,
  vaultObservedAt?: number | null,
): CurrentPriceOverride | null {
  const price = parent.trustedParent.price * parentPriceMultiplier;
  if (!Number.isFinite(price) || price <= 0) return null;

  const parentObservedAt = parent.parentAsset.priceObservedAt ?? parent.parentAsset.priceUpdatedAt ?? null;
  const inheritsSingleSourceSoftParent =
    parent.trustedParent.confidence === "single-source" && parent.trustedParent.source !== PROTOCOL_REDEEM_SOURCE;
  const clock =
    vaultObservedAt != null
      ? selectOldestObservedClock([
          { observedAt: parent.trustedParent.observedAt, observedAtMode: parent.trustedParent.observedAtMode },
          { observedAt: vaultObservedAt, observedAtMode: "upstream" },
        ])
      : { observedAt: parent.trustedParent.observedAt, observedAtMode: parent.trustedParent.observedAtMode };

  return {
    price,
    source: inheritsSingleSourceSoftParent ? parent.trustedParent.source : PROTOCOL_REDEEM_SOURCE,
    confidence: inheritsSingleSourceSoftParent ? "single-source" : "high",
    observedAt: clock.observedAt,
    observedAtMode: clock.observedAtMode,
    metadata: {
      inheritedFrom: parent.parentId,
      parentSource: parent.parentAsset.priceSource ?? null,
      parentConfidence: parent.parentAsset.priceConfidence ?? null,
      parentObservedAt,
      parentObservedAtMode: parent.parentAsset.priceObservedAtMode ?? null,
      parentReplaySafe: parent.trustedParent.replaySafe,
    },
  };
}

function isTrustedCachedVaultRate(entry: CachedVaultRate | undefined, nowSec: number): entry is CachedVaultRate {
  if (!entry) return false;
  if (!Number.isFinite(entry.rate) || entry.rate < ERC4626_NAV_MIN_RATIO || entry.rate > ERC4626_NAV_MAX_RATIO) {
    return false;
  }
  if (!Number.isFinite(entry.observedAt) || entry.observedAt <= 0 || entry.observedAt > nowSec + 60) return false;
  return nowSec - entry.observedAt <= CACHED_VAULT_RATE_MAX_AGE_SEC;
}

export const VAULT_RATE_LEDGER_UNREADABLE = "vault-rate-ledger-unreadable";

export function isFreshVaultRateTombstone(entry: CachedVaultRate | undefined, nowSec: number): boolean {
  return (
    entry != null &&
    entry.rate === 0 &&
    Number.isFinite(entry.observedAt) &&
    entry.observedAt > 0 &&
    entry.observedAt <= nowSec + 60 &&
    nowSec - entry.observedAt <= CACHED_VAULT_RATE_MAX_AGE_SEC
  );
}

/**
 * Resolve a vault assets-per-share rate live, falling back to the durable
 * last-good rate when the live read fails. A fresh live rate is recorded for
 * the post-loop durable write. The cached lane is missing-only: it never
 * replaces a publishable incumbent price, and callers still require a trusted
 * parent before consulting it.
 */
export async function resolveVaultAssetsPerShareWithCache(
  asset: Pick<PeggedAsset, "id" | "price" | "priceSource" | "priceObservedAt" | "priceUpdatedAt" | "priceSyncedAt">,
  context: LivePriceContext,
  fetchLiveRate: () => Promise<number | { rate: number | null; observedAt?: number } | null>,
): Promise<{ rate: number; observedAt: number | null; cachedObservedAt: number | null } | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  let liveRate: number | null = null;
  let liveObservedAt = nowSec;
  let upstreamObservedAt: number | null = null;
  let liveError: unknown = null;
  try {
    if (!context.vaultRateCacheOnly) {
      const raw = await fetchLiveRate();
      if (typeof raw === "number") {
        liveRate = raw;
      } else if (raw != null) {
        liveRate = raw.rate;
        if (raw.observedAt != null) {
          liveObservedAt = raw.observedAt;
          upstreamObservedAt = raw.observedAt;
        }
      }
    }
  } catch (error) {
    // Timeout/RPC failures fall through to the cached rate: the lookup is
    // synchronous, so serving it under an aborted candidate budget costs
    // nothing and rescues the asset from a missing generation.
    liveError = error;
    logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] ${asset.id}: live vault rate failed; consulting cached rate:`, error);
  }
  const cached = context.vaultRateWrites?.get(asset.id) ?? context.vaultRateCache?.get(asset.id);
  const freshTombstone = isFreshVaultRateTombstone(cached, nowSec) ? cached : null;
  if (liveRate != null) {
    // A positive observation cannot supersede a rejection whose clock we could not read.
    if (context.vaultRateCache === null) {
      context.lastRejectionReason = VAULT_RATE_LEDGER_UNREADABLE;
      return null;
    }
    // A lagging positive RPC read (older than or equal to a fresh zero tombstone)
    // must never clear a rejection or resurrect a pre-rejection NAV.
    if (freshTombstone && liveObservedAt <= freshTombstone.observedAt) {
      context.lastRejectionReason = "vault-rate-rejected";
      return null;
    }
    context.vaultRateWrites?.set(asset.id, { rate: liveRate, observedAt: liveObservedAt });
    return { rate: liveRate, observedAt: upstreamObservedAt, cachedObservedAt: null };
  }
  // A completed read that rejected its rate (zero or outside the vault bounds)
  // contradicts the last-good rate: tombstone it (rate 0) so no later
  // stage or run rescues with it (R2). An exploited vault keeps no pre-exploit price.
  if (liveError == null && !context.vaultRateCacheOnly) {
    context.vaultRateWrites?.set(asset.id, { rate: 0, observedAt: liveObservedAt });
    context.lastRejectionReason = "vault-rate-rejected";
    context.vaultRateLiveRejected = true;
    return null;
  }

  if (freshTombstone) {
    context.lastRejectionReason = "vault-rate-rejected";
    // Preserve RPC failure propagation so a cached tombstone never heals or masks
    // an outage on the shared circuit breaker, while still fencing generic replay.
    if (liveError != null) throw liveError;
    return null;
  }
  if (!hasPublishableCurrentPrice(asset) && isTrustedCachedVaultRate(cached, nowSec)) {
    return { rate: cached.rate, observedAt: null, cachedObservedAt: cached.observedAt };
  }

  // No rescue happened: preserve the pre-cache failure contract so aborts
  // propagate and RPC failures still count against the grouped circuit.
  if (liveError != null) throw liveError;
  return null;
}

/** Publish a cached-rate degradation price: explicit low-confidence provenance, never depeg-authoritative. */
export function buildCachedRateLiveOverride(
  parent: TrustedOverrideParent,
  rate: number,
  rateObservedAt: number,
): CurrentPriceOverride | null {
  const price = parent.trustedParent.price * rate;
  if (!Number.isFinite(price) || price <= 0) return null;

  return {
    price,
    source: CACHED_VAULT_RATE_SOURCE,
    confidence: "low",
    // A cached-rate rescue stays local even when its parent supplied the older upstream clock.
    observedAt: selectOldestObservedClock([parent.trustedParent, { observedAt: rateObservedAt, observedAtMode: "local_fetch" }]).observedAt,
    observedAtMode: "local_fetch",
    metadata: {
      inheritedFrom: parent.parentId,
      parentSource: parent.parentAsset.priceSource ?? null,
      parentConfidence: parent.parentAsset.priceConfidence ?? null,
      parentObservedAt: parent.parentAsset.priceObservedAt ?? parent.parentAsset.priceUpdatedAt ?? null,
      parentObservedAtMode: parent.parentAsset.priceObservedAtMode ?? null,
      parentReplaySafe: parent.trustedParent.replaySafe,
      cachedVaultRate: { rate, rateObservedAt },
    },
  };
}


/**
 * Resolve the Ethereum contract/decimals for a stablecoin together with the
 * quote-token contract/decimals used to interpret a protocol-redeem output.
 *
 * The redeem output is assumed to settle in USDC: the quote contract/decimals
 * are always resolved from {@link USDC_CIRCLE_ID}. Callers feed `quoteDecimals`
 * straight into `ratioToNumber`, so a non-USDC settlement asset would be
 * silently mis-scaled. The `quoteDecimals === 6` guard makes a future
 * USDC-metadata change fail loudly (returns null) instead of producing a wrong
 * price.
 */
export function getUsdcQuotedRedeemConfig(stablecoinId: string): {
  contract: string;
  contractDecimals: number;
  quoteContract: string;
  quoteDecimals: number;
} | null {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  const quoteMeta = WORKER_TRACKED_META_BY_ID.get(USDC_CIRCLE_ID);
  if (!meta || !quoteMeta) return null;

  const contract = meta.contracts?.find((entry) => entry.chain === ETHEREUM_CHAIN);
  const quoteContract = quoteMeta.contracts?.find((entry) => entry.chain === ETHEREUM_CHAIN);
  if (!contract || !quoteContract || !isFixedDecimalDeployment(contract) || !isFixedDecimalDeployment(quoteContract)) return null;

  if (quoteContract.decimals !== 6) {
    logWorkerEventArgs("lib", "warn",
      `[authoritative-price-sources] getUsdcQuotedRedeemConfig: expected 6-decimal USDC quote, got ${quoteContract.decimals}`,
    );
    return null;
  }

  return {
    contract: contract.address,
    contractDecimals: contract.decimals,
    quoteContract: quoteContract.address,
    quoteDecimals: quoteContract.decimals,
  };
}

function normalizeHistoricalTimestamps(candidateTimestamps: number[]): number[] {
  return Array.from(
    new Set(candidateTimestamps.filter((timestamp) => Number.isFinite(timestamp) && timestamp > 0)),
  ).sort((a, b) => a - b);
}

export async function collectHistoricalBlockPrices(
  context: HistoricalPriceContext,
  resolvePrice: HistoricalBlockPriceResolver,
  /** Convert a cached block quote per requested timestamp (e.g. quote-token units to USD). */
  convertQuoteToUsd?: (quote: number, timestamp: number) => number | null,
): Promise<HistoricalPricePoint[] | null> {
  const requestedTimestamps = normalizeHistoricalTimestamps(context.candidateTimestamps);
  if (requestedTimestamps.length === 0) return null;

  const blockSearchCache: EvmBlockSearchCache = {
    blockTimestampByNumber: new Map(),
  };
  const quoteByBlock = new Map<number, number>();
  const prices: HistoricalPricePoint[] = [];

  for (const timestamp of requestedTimestamps) {
    throwIfAborted(context.signal);
    const blockNumber = await resolveClosestBlockAtOrBeforeTimestamp(ETHEREUM_CHAIN, timestamp, blockSearchCache, {
      signal: context.signal,
      extraRpcUrls: getPublicFallbackRpcUrls(ETHEREUM_CHAIN),
      timeoutMs: 15_000,
    });
    if (blockNumber == null) continue;

    let price = quoteByBlock.get(blockNumber) ?? null;
    if (price == null) {
      price = await resolvePrice(blockNumber, timestamp, context.signal);
      if (price == null) continue;
      quoteByBlock.set(blockNumber, price);
    }

    const usdPrice = convertQuoteToUsd ? convertQuoteToUsd(price, timestamp) : price;
    if (usdPrice == null) continue;
    prices.push({ timestamp, price: usdPrice });
  }

  if (prices.length === 0) return null;
  if (prices.length / requestedTimestamps.length < CAP_HISTORICAL_MIN_COVERAGE) {
    return null;
  }

  return prices;
}
