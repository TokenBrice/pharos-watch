import { z } from "zod";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import {
  MONTHLY_EPOCH_MAX_SPACING_SEC,
  MONTHLY_EPOCH_MIN_SPACING_SEC,
  OPTIONAL_YIELD_SOURCES,
} from "@shared/lib/yield-source-cadence";
import { throwIfAborted } from "../../lib/abort";
import { type ChainRpcConfig, getChainRpc, hasRegistryRpc } from "../../lib/chain-registry";
import { cgHeaders, cgSimplePricePath, cgUrl } from "../../lib/coingecko";
import { USER_AGENT } from "../../lib/constants";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import {
  fetchEvmBlockHeaderAtTag,
  fetchEvmRpcBatch,
  fetchEvmUint256AtBlock,
  toBlockTag,
} from "../../lib/evm-rpc";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEvent } from "../../lib/structured-log";
import { meetsYieldSafetyFloor } from "../../lib/yield-config/policy";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import {
  getComparisonAnchorStaleThresholdMs,
  SLOW_NAV_SOURCE_STALE_THRESHOLD_MS,
  STALE_THRESHOLD_MS,
} from "../../lib/yield-ranking-helpers";
import { buildOnChainSourceKey } from "../../lib/yield-utils";
import { resolveRpcUrls, yieldTokenTvlUsd, type YieldPriceMap } from "./optional-source-runtime";
import { deriveOnChainRateObservation } from "./resolve-returns";
import type { ResolvedYield } from "./types";
import { encodeAddress, encodeUint256, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";

const LIQUITY_STABILITY_POOL_TOTAL_LQTY_REWARD = 32_000_000;
const LIQUITY_DAILY_LQTY_ISSUANCE_FACTOR = 1 - Math.pow(0.5, 1 / 365);
const LIQUITY_COMMUNITY_ISSUANCE = "0xD8c9D9071123a059C6E0A945cF0e0c82b508d816";
const LIQUITY_STABILITY_POOL = "0x66017D22b0f8556afDd19FC67041899Eb65a21bb";
const LIQUITY_TOTAL_LQTY_ISSUED_SELECTOR = "0xb140384b";
const LIQUITY_TOTAL_LUSD_DEPOSITS_SELECTOR = "0x9bf2f1ac";
const LIQUITY_LQTY_GECKO_ID = "liquity";
const LIQUITY_V2_TOTAL_COLLATERALS_SELECTOR = "0x30504b6f";
const LIQUITY_V2_AGG_WEIGHTED_DEBT_SUM_SELECTOR = "0x42635a95";
const LIQUITY_V2_SHUTDOWN_TIME_SELECTOR = "0x58569081";
const LIQUITY_V2_TOTAL_BOLD_DEPOSITS_SELECTOR = "0xf71c6940";
const LIQUITY_V2_SP_YIELD_SPLIT_PERCENT = 75n;

export interface LiquityV2SpSourceConfig {
  stablecoinId: string;
  chain: string;
  /** Log-event prefix so each deployment keeps its own operator-visible events. */
  eventPrefix: string;
  sourceLabel: string;
  yieldType: NonNullable<ResolvedYield["yieldType"]>;
  collateralRegistry: string;
  branches: readonly { activePool: string; stabilityPool: string }[];
  /** Reviewed keyless latest-state RPCs for chains intentionally kept out of PUBLIC_RPC_URLS. */
  extraRpcUrls?: readonly string[];
}

// Liquity V2 mainnet: the three immutable collateral branches (wstETH, WETH,
// rETH). ActivePool/StabilityPool addresses mirror the reviewed branch table in
// shared/data/stablecoins/coins/bold-liquity.json.
export const LIQUITY_V2_SP_CONFIG: LiquityV2SpSourceConfig = {
  stablecoinId: OPTIONAL_YIELD_SOURCES.bold.stablecoinId,
  chain: "ethereum",
  eventPrefix: "liquity-v2",
  sourceLabel: OPTIONAL_YIELD_SOURCES.bold.yieldSource,
  yieldType: OPTIONAL_YIELD_SOURCES.bold.yieldType,
  collateralRegistry: "0xf949982b91c8c61e952b3ba942cbbfaef5386684",
  branches: [
    {
      activePool: "0x531a8f99c70d6a56a7cee02d6b4281650d7919a0",
      stabilityPool: "0x9502b7c397e9aa22fe9db7ef7daf21cd2aebe56b",
    },
    {
      activePool: "0xeb5a8c825582965f1d84606e078620a84ab16afe",
      stabilityPool: "0x5721cbbd64fc7ae3ef44a0a3f9a790a9264cf9bf",
    },
    {
      activePool: "0x9074d72cc82dad1e13e454755aa8f144c479532f",
      stabilityPool: "0xd442e41019b7f5c4dd78f50dc03726c446148695",
    },
  ],
};

// Flare 77154141: all four ActivePools returned the tracked CDP, a
// 75% SP_YIELD_SPLIT and these stabilityPool() addresses.
// Flare's public endpoint is pruned latest-state only (kept out of PUBLIC_RPC_URLS);
// this reader issues latest-block eth_call batches only.
export const ENOSYS_SP_CONFIG: LiquityV2SpSourceConfig = {
  stablecoinId: OPTIONAL_YIELD_SOURCES.enosys.stablecoinId,
  chain: "flare",
  eventPrefix: "enosys",
  sourceLabel: OPTIONAL_YIELD_SOURCES.enosys.yieldSource,
  yieldType: OPTIONAL_YIELD_SOURCES.enosys.yieldType,
  collateralRegistry: "0x9474206bc035d03d142264fd9913d1d51246d3ac",
  extraRpcUrls: [SUPPLY_RPC_DEFAULTS.flare.rpcUrl],
  branches: [
    { activePool: "0x65c378bf4a68491436c84d8da020b14fefe03d17", stabilityPool: "0x2c817f7159c08d94f09764086330c96bb3265a2f" },
    { activePool: "0xe4fc0543990128612d8112c90cdecc252165d255", stabilityPool: "0x0dd6daab4cb9a0ba6707cf59dbfbc28cc33ca24a" },
    { activePool: "0x6988515b4e69ab8afa56e6079a1787f5a0a71be7", stabilityPool: "0x3faec256dcfdb9eba882b5f71e020fa128081f56" },
    { activePool: "0x8fc9996d9b7c88f84e21fccf46397ce534a2b17b", stabilityPool: "0xe6b23b97a9058b88e6d068d57d8a69fb07ab2a61" },
  ],
};

const SCRVUSD_VAULT = "0x0655977FEb2f289A4aB78af67BAB0d17aAb84367";
const SCRVUSD_SOURCE_POOL = "5fd328af-4203-471b-bd16-1705c726d926";
const SCRVUSD_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
const SCRVUSD_PROFIT_UNLOCKING_RATE_SELECTOR = "0x5141eebb";
const SCRVUSD_FULL_PROFIT_UNLOCK_DATE_SELECTOR = "0x2d632692";
const YEARN_V3_MAX_BPS_EXTENDED = 1_000_000_000_000;
const SCRVUSD_DAYS_PER_YEAR = 365;
const SCRVUSD_SECONDS_PER_YEAR = SCRVUSD_DAYS_PER_YEAR * DAY_SECONDS;
const CoinGeckoSimplePriceSchema = z.record(z.string(), z.object({ usd: z.number().optional() }));

async function fetchEthCallUint256(
  rpcUrl: string,
  to: string,
  data: string,
  signal?: AbortSignal,
): Promise<bigint | null> {
  try {
    return await fetchEvmUint256AtBlock("ethereum", to, data, "latest", {
      extraRpcUrls: [rpcUrl],
      signal,
      timeoutMs: 10_000,
    });
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "eth-call-failed",
      message: "eth_call failed",
      metadata: { chain: "ethereum", to, data },
      error,
    });
    return null;
  }
}

async function fetchCoinGeckoUsdPrice(
  geckoId: string,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
): Promise<number | null> {
  try {
    const result = await fetchJsonWithRetry<unknown>(
      cgUrl(cgSimplePricePath(`ids=${encodeURIComponent(geckoId)}&vs_currencies=usd`), coingeckoApiKey ?? null),
      {
        headers: cgHeaders({ Accept: "application/json", "User-Agent": USER_AGENT }, coingeckoApiKey ?? null),
        signal,
      },
      1,
    );
    if (!result?.response.ok) return null;

    const payload = CoinGeckoSimplePriceSchema.safeParse(result.body);
    if (!payload.success) return null;
    const price = payload.data[geckoId]?.usd;
    return typeof price === "number" && price > 0 ? price : null;
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "coingecko-price-fetch-failed",
      message: "CoinGecko price fetch failed",
      provider: "coingecko",
      metadata: { geckoId },
      error,
    });
    return null;
  }
}

function compoundDailyAprToApy(aprPercent: number): number {
  const aprFraction = aprPercent / 100;
  return (Math.pow(1 + aprFraction / SCRVUSD_DAYS_PER_YEAR, SCRVUSD_DAYS_PER_YEAR) - 1) * 100;
}

function ethereumReaderUrls(chainRpcs: Map<string, ChainRpcConfig> | undefined, prefix: string, label: string) {
  const rpc = chainRpcs && getChainRpc(chainRpcs, "ethereum");
  if (!hasRegistryRpc(rpc)) {
    logWorkerEvent({
      scope: "lib", job: "sync-yield-data", level: "warn",
      event: chainRpcs ? `${prefix}-ethereum-rpc-missing` : `${prefix}-rpcs-missing`,
      message: chainRpcs ? `No Ethereum RPC configured for ${label}` : `No chain RPCs provided for ${label}`,
    });
    return [];
  }
  return resolveRpcUrls(rpc, { order: "primary-first" });
}

export async function fetchBprotocolLqtyOnlySource(
  startSec: number,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  coingeckoApiKey?: string | null,
  prices?: YieldPriceMap,
): Promise<ResolvedYield | null> {
  const rpcUrls = ethereumReaderUrls(chainRpcs, "bprotocol", "B.Protocol LQTY-only source");
  if (!rpcUrls.length) return null;

  const lqtyPriceUsd = await fetchCoinGeckoUsdPrice(LIQUITY_LQTY_GECKO_ID, signal, coingeckoApiKey);
  if (lqtyPriceUsd == null) return null;

  let totalLusdDepositsRaw: bigint | null = null;
  let totalLqtyIssuedRaw: bigint | null = null;

  for (const rpcUrl of rpcUrls) {
    throwIfAborted(signal);
    const lusdDeposits = await fetchEthCallUint256(rpcUrl, LIQUITY_STABILITY_POOL, LIQUITY_TOTAL_LUSD_DEPOSITS_SELECTOR, signal);
    const lqtyIssued = await fetchEthCallUint256(rpcUrl, LIQUITY_COMMUNITY_ISSUANCE, LIQUITY_TOTAL_LQTY_ISSUED_SELECTOR, signal);
    if (lusdDeposits != null && lqtyIssued != null) {
      totalLusdDepositsRaw = lusdDeposits;
      totalLqtyIssuedRaw = lqtyIssued;
      break;
    }
  }

  if (totalLusdDepositsRaw == null || totalLqtyIssuedRaw == null) return null;

  const sourceTvlUsd = yieldTokenTvlUsd(totalLusdDepositsRaw, 18, prices?.get(OPTIONAL_YIELD_SOURCES.lusd.stablecoinId));
  const totalLqtyIssued = Number(totalLqtyIssuedRaw) / 1e18;
  if (sourceTvlUsd == null) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "lusd-price-unavailable",
      message: "Skipping B.Protocol LUSD stability pool row: fresh admitted USD price unavailable",
      metadata: {
        stablecoinId: OPTIONAL_YIELD_SOURCES.lusd.stablecoinId,
        hasPriceEvidence: Boolean(prices?.has(OPTIONAL_YIELD_SOURCES.lusd.stablecoinId)),
      },
    });
    return null;
  }
  if (!Number.isFinite(totalLqtyIssued) || totalLqtyIssued < 0) return null;

  const remainingLqtyRewards = Math.max(
    0,
    LIQUITY_STABILITY_POOL_TOTAL_LQTY_REWARD - totalLqtyIssued,
  );
  if (remainingLqtyRewards <= 0) return null;

  const apr =
    (remainingLqtyRewards * LIQUITY_DAILY_LQTY_ISSUANCE_FACTOR * lqtyPriceUsd * 365 * 100)
    / sourceTvlUsd;
  if (!Number.isFinite(apr) || apr <= 0) return null;

  return {
    currentApy: apr,
    apyBase: null,
    apyReward: apr,
    sourcePool: null,
    sourceTvlUsd,
    dataSource: "onchain",
    exchangeRate: null,
    sourceKey: buildOnChainSourceKey(OPTIONAL_YIELD_SOURCES.lusd.stablecoinId),
    yieldSource: OPTIONAL_YIELD_SOURCES.lusd.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.lusd.yieldType,
    // B11 — without an observation timestamp the row classifies
    // `source-freshness-unknown`, is rejected, and the coin can never score.
    sourceObservedAt: startSec,
    comparisonAnchorObservedAt: null,
  };
}

export async function fetchLiquityV2StabilityPoolSource(
  startSec: number,
  config: LiquityV2SpSourceConfig,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  prices?: YieldPriceMap,
): Promise<ResolvedYield | null> {
  const extraRpcUrls = config.extraRpcUrls?.length ? [...config.extraRpcUrls] : undefined;
  if (!extraRpcUrls) {
    if (!chainRpcs) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: `${config.eventPrefix}-rpcs-missing`,
        message: `No chain RPCs provided for ${config.sourceLabel}`,
      });
      return null;
    }
    const rpc = getChainRpc(chainRpcs, config.chain);
    if (!hasRegistryRpc(rpc)) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: `${config.eventPrefix}-${config.chain}-rpc-missing`,
        message: `No ${config.chain} RPC configured for ${config.sourceLabel}`,
      });
      return null;
    }
  }

  // One JSON-RPC batch keeps every read on a single provider snapshot: the
  // registry branch count plus the three per-branch reads. The count guard
  // fails closed if the collateral governor registers a branch this adapter
  // does not yet aggregate, so a partial sum can never publish as a
  // "complete" APR.
  const calls = [
    {
      method: "eth_call",
      params: [{ to: config.collateralRegistry, data: LIQUITY_V2_TOTAL_COLLATERALS_SELECTOR }, "latest"],
    },
    ...config.branches.flatMap((branch) => [
      { method: "eth_call", params: [{ to: branch.activePool, data: LIQUITY_V2_AGG_WEIGHTED_DEBT_SUM_SELECTOR }, "latest"] },
      { method: "eth_call", params: [{ to: branch.activePool, data: LIQUITY_V2_SHUTDOWN_TIME_SELECTOR }, "latest"] },
      { method: "eth_call", params: [{ to: branch.stabilityPool, data: LIQUITY_V2_TOTAL_BOLD_DEPOSITS_SELECTOR }, "latest"] },
    ]),
  ];

  throwIfAborted(signal);
  const results = await fetchEvmRpcBatch(config.chain, calls, {
    chainRpcs,
    ...(extraRpcUrls ? { extraRpcUrls } : {}),
    signal,
  });
  if (!results || results.length !== calls.length) return null;

  const values: bigint[] = [];
  for (const result of results) {
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result)) return null;
    values.push(BigInt(result));
  }

  const totalCollaterals = values[0]!;
  if (totalCollaterals !== BigInt(config.branches.length)) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: `${config.eventPrefix}-branch-count-mismatch`,
      message:
        `${config.sourceLabel}: CollateralRegistry reports ${totalCollaterals} branches but the adapter `
        + `aggregates ${config.branches.length}; failing closed until the branch table is re-reviewed`,
    });
    return null;
  }

  let totalAggWeightedDebtSumRaw = 0n;
  let totalDepositsRaw = 0n;
  for (let index = 0; index < config.branches.length; index += 1) {
    const aggWeightedDebtSumRaw = values[1 + index * 3]!;
    const shutdownTimeRaw = values[2 + index * 3]!;
    const depositsRaw = values[3 + index * 3]!;
    // A shut-down branch accrues no interest; its deposits stay in the denominator.
    if (shutdownTimeRaw === 0n) {
      totalAggWeightedDebtSumRaw += aggWeightedDebtSumRaw;
    }
    totalDepositsRaw += depositsRaw;
  }

  if (totalDepositsRaw <= 0n) return null;

  // APR% = 75 * sum(aggWeightedDebtSum) / (sum(SP deposits) * 1e18).
  // This is interest-only: upfront borrowing fees and liquidation collateral gains are excluded.
  const apr =
    Number(LIQUITY_V2_SP_YIELD_SPLIT_PERCENT * totalAggWeightedDebtSumRaw)
    / Number(totalDepositsRaw * 10n ** 18n);
  // Both interest and principal use the same debt token. The documented conservative return
  // assumes no reinvestment, so the one-year yield equals the simple APR.
  if (!Number.isFinite(apr) || apr <= 0) return null;

  return {
    currentApy: apr,
    apyBase: apr,
    apyReward: null,
    sourcePool: null,
    sourceTvlUsd: yieldTokenTvlUsd(totalDepositsRaw, 18, prices?.get(config.stablecoinId)),
    dataSource: "onchain",
    exchangeRate: null,
    sourceKey: buildOnChainSourceKey(config.stablecoinId),
    yieldSource: config.sourceLabel,
    yieldType: config.yieldType,
    ...(config.yieldType === "lending-opportunity" ? { chain: config.chain } : {}),
    // B11 — see fetchBprotocolLqtyOnlySource: the missing stamp made
    // lusd-liquity, bold-liquity and bd-basedollar permanently unscored.
    sourceObservedAt: startSec,
    comparisonAnchorObservedAt: null,
  };
}

export async function fetchCurveScrvusdCurrentRateSource(
  startSec: number,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  prices?: YieldPriceMap,
): Promise<ResolvedYield | null> {
  const rpcUrls = ethereumReaderUrls(chainRpcs, "scrvusd", "Curve scrvUSD current-rate source");

  for (const rpcUrl of rpcUrls) {
    throwIfAborted(signal);
    const totalAssetsRaw = await fetchEthCallUint256(rpcUrl, SCRVUSD_VAULT, SCRVUSD_TOTAL_ASSETS_SELECTOR, signal);
    const totalSupplyRaw = await fetchEthCallUint256(rpcUrl, SCRVUSD_VAULT, TOTAL_SUPPLY_SELECTOR, signal);
    const profitUnlockingRateRaw = await fetchEthCallUint256(rpcUrl, SCRVUSD_VAULT, SCRVUSD_PROFIT_UNLOCKING_RATE_SELECTOR, signal);
    const fullProfitUnlockDateRaw = await fetchEthCallUint256(rpcUrl, SCRVUSD_VAULT, SCRVUSD_FULL_PROFIT_UNLOCK_DATE_SELECTOR, signal);

    if (
      totalAssetsRaw == null ||
      totalSupplyRaw == null ||
      profitUnlockingRateRaw == null ||
      fullProfitUnlockDateRaw == null
    ) {
      continue;
    }

    const sourceTvlUsd = yieldTokenTvlUsd(totalAssetsRaw, 18, prices?.get("crvusd-curve"));
    const totalSupply = Number(totalSupplyRaw) / 1e18;
    if (totalAssetsRaw <= 0n) return null;
    if (!Number.isFinite(totalSupply) || totalSupply <= 0) return null;

    const fullProfitUnlockDate = Number(fullProfitUnlockDateRaw);
    const profitUnlockingSharesPerSecond =
      Number(profitUnlockingRateRaw) / YEARN_V3_MAX_BPS_EXTENDED / 1e18;
    const currentApy =
      fullProfitUnlockDate > startSec && profitUnlockingSharesPerSecond > 0
        ? compoundDailyAprToApy(
          (profitUnlockingSharesPerSecond * SCRVUSD_SECONDS_PER_YEAR * 100) / totalSupply,
        )
        : 0;
    if (!Number.isFinite(currentApy) || currentApy < 0) return null;

    return {
      currentApy,
      apyBase: currentApy,
      apyReward: null,
      sourcePool: SCRVUSD_SOURCE_POOL,
      sourceTvlUsd,
      dataSource: "onchain",
      exchangeRate: null,
      sourceKey: OPTIONAL_YIELD_SOURCES.scrvusd.sourceKey,
      sourceObservedAt: startSec,
      comparisonAnchorObservedAt: null,
      yieldSource: OPTIONAL_YIELD_SOURCES.scrvusd.yieldSource,
      yieldType: OPTIONAL_YIELD_SOURCES.scrvusd.yieldType,
    };
  }

  return null;
}

const ETHEREUM_USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ONCHAIN_FUTURE_SKEW_SEC = 5 * 60;

// Lido earnUSD (Mellow modular vault on Ethereum) — verified at block 26,735,549 (2026-12-29).
// Mellow Oracle getReport(USDC) returns (uint224 priceD18, uint32 timestamp, bool isSuspicious),
// where priceD18 = (shares_1e18 / usdc_1e6) * 1e18 = (1 / usdcPerShare) * 10^30 (decreases as NAV grows).
const LIDO_EARNUSD_ORACLE = "0x827044735c9708a2cf850e7ea37eba43bc786028";
const LIDO_EARNUSD_VAULT = "0x014e6da8f283c4af65b2aa0f201438680a004452";
const LIDO_EARNUSD_SHARES = "0x4ce1ac8f43e0e5bd7a346a98af777bf8fbea1981";
const LIDO_ORACLE_VAULT_SELECTOR = "0xfbfa77cf";
const LIDO_ORACLE_GET_REPORT_SELECTOR = "0xa3bdae3e";

// IdleCDO FalconX AA tranche on Ethereum — verified live 2026-12-29.
// virtualPrice(AA) returns 6-decimal USDC per AA share; moves on ~28.5d monthly epochs.
const IDLE_CDO_FALCONX_ADDRESS = "0x433d5b175148da32ffe1e1a37a939e1b7e79be4d";
const IDLE_CDO_FALCONX_AA_TRANCHE = "0xc26a6fa2c37b38e549a4a1807543801db684f99c";
const IDLE_CDO_VIRTUAL_PRICE_SELECTOR = "0x9290d427";
const IDLE_CDO_TOKEN_SELECTOR = "0xfc0c546a";
const IDLE_CDO_AA_TRANCHE_SELECTOR = "0x44966ba0";
const IDLE_CDO_DEFAULTED_SELECTOR = "0x69e25ec1";
const IDLE_CDO_CONTRACT_VALUE_SELECTOR = "0xdc82697c";
const IDLE_CDO_EPOCH_DURATION_SELECTOR = "0x4ff0876a";
const IDLE_CDO_EPOCH_END_DATE_SELECTOR = "0x75d1497b";
const IDLE_CDO_IS_EPOCH_RUNNING_SELECTOR = "0xc5c75098";

// Monetrix sUSDM ERC-4626 staking vault on HyperEVM — verified live 2026-12-29.
// decimals()=12 (6 asset + 6 offset), asset()=USDM (6 dec), convertToAssets(1e12)=1047360.
const MONETRIX_SUSDM_VAULT = "0x5f1ab62c3159ebe04aff14beef84b0b60de63ddf";
const MONETRIX_USDM_ADDRESS = "0xe2d2959f89b6389deb624bf076fe7d9e5401f377";
const ERC4626_ASSET_SELECTOR = "0x38d52e0f";
const ERC4626_CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a";
const ERC4626_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
const ONE_SUSDM_SHARE_INPUT = encodeUint256(1_000_000_000_000n);

function parseAddressWord(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  return `0x${raw.slice(26).toLowerCase()}`;
}

function parseUintWord(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  return BigInt(raw);
}

function validateAnchorRow(
  row: { exchange_rate: number; observed_at: number | null } | null,
  minObservedAt: number,
  maxObservedAt: number,
): { exchangeRate: number; recordedAt: number } | undefined {
  if (!row || row.observed_at == null) return undefined;
  if (
    !Number.isFinite(row.exchange_rate)
    || row.exchange_rate <= 0
    || !Number.isSafeInteger(row.observed_at)
    || row.observed_at < minObservedAt
    || row.observed_at > maxObservedAt
  ) {
    return undefined;
  }
  return { exchangeRate: row.exchange_rate, recordedAt: row.observed_at };
}

async function loadOnchainAnchorRow(
  db: D1Database,
  params: {
    stablecoinId: string;
    sourceKey: string;
    minObservedAt: number;
    maxObservedAt: number;
    fallbackToDaily?: boolean;
  },
  signal?: AbortSignal,
): Promise<{ exchangeRate: number; recordedAt: number } | undefined> {
  // Bound the indexed `recorded_at` / `snapshot_date` columns ahead of the
  // explicit `source_observed_at` predicate so D1 seeks within the coin+source
  // index and never substitutes ingestion time (`recorded_at`) for a missing
  // source observation clock.
  const minRecordedAt = Math.max(0, params.minObservedAt - ONCHAIN_FUTURE_SKEW_SEC);
  const row = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT /* pharos:yield-sync:optional-onchain-anchor */
             exchange_rate, source_observed_at AS observed_at
           FROM yield_history
           WHERE stablecoin_id = ?
             AND source_key = ?
             AND data_source = 'onchain'
             AND (publication_generation_id IS NULL OR publication_state = 'published')
             AND exchange_rate > 0
             AND recorded_at >= ?
             AND source_observed_at IS NOT NULL
             AND source_observed_at BETWEEN ? AND ?
           ORDER BY source_observed_at DESC, recorded_at DESC, rowid DESC
           LIMIT 1`,
        )
        .bind(params.stablecoinId, params.sourceKey, minRecordedAt, params.minObservedAt, params.maxObservedAt)
        .first<{ exchange_rate: number; observed_at: number | null }>(),
    3,
    signal,
  );
  signal?.throwIfAborted();
  const validated = validateAnchorRow(row, params.minObservedAt, params.maxObservedAt);
  if (validated || !params.fallbackToDaily) return validated;

  // Raw yield_history prunes after 30 days once rows materialize into yield_history_daily;
  // monthly-epoch feeds need prior-epoch anchors up to 45d before the latest settlement.
  const minSnapshotDate = Math.floor(minRecordedAt / DAY_SECONDS) * DAY_SECONDS;
  const dailyRow = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT /* pharos:yield-sync:optional-onchain-anchor-daily */
             exchange_rate, source_observed_at AS observed_at
           FROM yield_history_daily
           WHERE stablecoin_id = ?
             AND source_key = ?
             AND data_source = 'onchain'
             AND (publication_generation_id IS NULL OR publication_state = 'published')
             AND exchange_rate > 0
             AND snapshot_date >= ?
             AND recorded_at >= ?
             AND source_observed_at IS NOT NULL
             AND source_observed_at BETWEEN ? AND ?
           ORDER BY source_observed_at DESC, recorded_at DESC, snapshot_date DESC
           LIMIT 1`,
        )
        .bind(
          params.stablecoinId,
          params.sourceKey,
          minSnapshotDate,
          minRecordedAt,
          params.minObservedAt,
          params.maxObservedAt,
        )
        .first<{ exchange_rate: number; observed_at: number | null }>(),
    3,
    signal,
  );
  signal?.throwIfAborted();
  return validateAnchorRow(dailyRow, params.minObservedAt, params.maxObservedAt);
}

export async function fetchLidoEarnUsdSource(
  startSec: number,
  signal: AbortSignal | undefined,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  prices: YieldPriceMap | undefined,
  db: D1Database,
): Promise<ResolvedYield | null> {
  const rpcUrls = ethereumReaderUrls(chainRpcs, "lido-earnusd", "Lido earnUSD Mellow Oracle");
  if (!rpcUrls.length) return null;

  const calls = [
    { method: "eth_call", params: [{ to: LIDO_EARNUSD_ORACLE, data: LIDO_ORACLE_VAULT_SELECTOR }, "latest"] },
    {
      method: "eth_call",
      params: [{ to: LIDO_EARNUSD_ORACLE, data: LIDO_ORACLE_GET_REPORT_SELECTOR + encodeAddress(ETHEREUM_USDC_ADDRESS) }, "latest"],
    },
    { method: "eth_call", params: [{ to: LIDO_EARNUSD_SHARES, data: TOTAL_SUPPLY_SELECTOR }, "latest"] },
  ];

  throwIfAborted(signal);
  const results = await fetchEvmRpcBatch("ethereum", calls, { chainRpcs, signal });
  if (!results || results.length !== calls.length) return null;

  const vaultAddress = parseAddressWord(results[0]);
  if (vaultAddress !== LIDO_EARNUSD_VAULT) return null;

  const reportHex = results[1];
  if (typeof reportHex !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(reportHex)) return null;
  const priceD18 = BigInt(`0x${reportHex.slice(2, 66)}`);
  const reportTimestamp = Number(BigInt(`0x${reportHex.slice(66, 130)}`));
  const isSuspicious = BigInt(`0x${reportHex.slice(130, 194)}`) !== 0n;

  // Fail closed whenever the Mellow oracle flags a suspicious report or an invalid/stale clock.
  if (
    isSuspicious
    || priceD18 <= 0n
    || !Number.isSafeInteger(reportTimestamp)
    || reportTimestamp <= 0
    || reportTimestamp > startSec + ONCHAIN_FUTURE_SKEW_SEC
    || (startSec - reportTimestamp) * 1000 > SLOW_NAV_SOURCE_STALE_THRESHOLD_MS
  ) {
    return null;
  }

  // priceD18 = (shares_1e18 / usdc_1e6) * 1e18 = (1 / usdcPerShare) * 10^30.
  const rateScaled = (10n ** 48n) / priceD18;
  const rate = Number(rateScaled) / 1e18;
  if (!Number.isFinite(rate) || rate <= 0) return null;

  const totalSupplyRaw = parseUintWord(results[2]);
  const usdcTvlRaw = totalSupplyRaw != null && totalSupplyRaw > 0n
    ? (totalSupplyRaw * rateScaled) / (10n ** 30n)
    : null;
  const sourceTvlUsd = usdcTvlRaw != null && usdcTvlRaw > 0n
    ? yieldTokenTvlUsd(usdcTvlRaw, 6, prices?.get("usdc-circle"))
    : null;

  const id = OPTIONAL_YIELD_SOURCES.earnusd.stablecoinId;
  const sourceKey = OPTIONAL_YIELD_SOURCES.earnusd.sourceKey;
  const maxAgeSec = getComparisonAnchorStaleThresholdMs("onchain", sourceKey) / 1000;
  const previousRate = await loadOnchainAnchorRow(
    db,
    {
      stablecoinId: id,
      sourceKey,
      minObservedAt: startSec - maxAgeSec,
      maxObservedAt: reportTimestamp - 7 * DAY_SECONDS,
    },
    signal,
  );

  const { source } = deriveOnChainRateObservation({
    id,
    symbol: "earnUSD",
    rate,
    previousRate,
    sourceObservedAt: reportTimestamp,
    nativePoolId: YIELD_POOL_MAP[id] ?? null,
    sourceTvlUsd,
  });
  if (!source) return null;

  return {
    ...source,
    yieldSource: OPTIONAL_YIELD_SOURCES.earnusd.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.earnusd.yieldType,
    venueProtocol: OPTIONAL_YIELD_SOURCES.earnusd.venueProtocol,
  };
}

export async function fetchIdleCdoFalconxSource(
  startSec: number,
  signal: AbortSignal | undefined,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  prices: YieldPriceMap | undefined,
  db: D1Database,
): Promise<ResolvedYield | null> {
  const rpcUrls = ethereumReaderUrls(chainRpcs, "falconx", "IdleCDO FalconX AA tranche");
  if (!rpcUrls.length) return null;

  const calls = [
    {
      method: "eth_call",
      params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_VIRTUAL_PRICE_SELECTOR + encodeAddress(IDLE_CDO_FALCONX_AA_TRANCHE) }, "latest"],
    },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_TOKEN_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_AA_TRANCHE_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_DEFAULTED_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_CONTRACT_VALUE_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_EPOCH_DURATION_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_EPOCH_END_DATE_SELECTOR }, "latest"] },
    { method: "eth_call", params: [{ to: IDLE_CDO_FALCONX_ADDRESS, data: IDLE_CDO_IS_EPOCH_RUNNING_SELECTOR }, "latest"] },
  ];

  throwIfAborted(signal);
  const results = await fetchEvmRpcBatch("ethereum", calls, { chainRpcs, signal });
  if (!results || results.length !== calls.length) return null;

  const virtualPriceRaw = parseUintWord(results[0]);
  const tokenAddress = parseAddressWord(results[1]);
  const aaTrancheAddress = parseAddressWord(results[2]);
  const defaultedRaw = parseUintWord(results[3]);
  const contractValueRaw = parseUintWord(results[4]);
  const epochDurationRaw = parseUintWord(results[5]);
  const epochEndDateRaw = parseUintWord(results[6]);
  const isEpochRunningRaw = parseUintWord(results[7]);

  if (
    virtualPriceRaw == null
    || virtualPriceRaw <= 0n
    || tokenAddress !== ETHEREUM_USDC_ADDRESS
    || aaTrancheAddress !== IDLE_CDO_FALCONX_AA_TRANCHE
    || defaultedRaw == null
    || defaultedRaw !== 0n
    || contractValueRaw == null
    || epochDurationRaw == null
    || epochEndDateRaw == null
    || isEpochRunningRaw == null
  ) {
    return null;
  }

  const rate = Number(virtualPriceRaw) / 1e6;
  if (!Number.isFinite(rate) || rate <= 0) return null;

  // Fail closed when epoch clocks are zero, out of the 15-45d monthly cadence, or
  // inconsistent (`!isEpochRunning && epochEnd > startSec`). Never substitute wall-clock
  // `startSec` and never advance `settledAt` to `epochEnd` while `isEpochRunning` is still
  // true (no on-chain settlement has completed until `stopEpoch()` clears `isEpochRunning`).
  if (epochEndDateRaw === 0n || epochDurationRaw === 0n) return null;
  const epochEnd = Number(epochEndDateRaw);
  const epochDuration = Number(epochDurationRaw);
  if (
    !Number.isSafeInteger(epochEnd)
    || epochEnd <= 0
    || !Number.isSafeInteger(epochDuration)
    || epochDuration < MONTHLY_EPOCH_MIN_SPACING_SEC
    || epochDuration > MONTHLY_EPOCH_MAX_SPACING_SEC
  ) {
    return null;
  }
  if (isEpochRunningRaw !== 0n && isEpochRunningRaw !== 1n) return null;
  const isEpochRunning = isEpochRunningRaw === 1n;
  if (!isEpochRunning && epochEnd > startSec) return null;
  const settledAt = isEpochRunning ? epochEnd - epochDuration : epochEnd;
  if (
    !Number.isSafeInteger(settledAt)
    || settledAt <= 0
    || settledAt > startSec + ONCHAIN_FUTURE_SKEW_SEC
    || startSec - settledAt > MONTHLY_EPOCH_MAX_SPACING_SEC
  ) {
    return null;
  }

  const sourceTvlUsd = contractValueRaw > 0n
    ? yieldTokenTvlUsd(contractValueRaw, 6, prices?.get("usdc-circle"))
    : null;

  const id = OPTIONAL_YIELD_SOURCES.falconx.stablecoinId;
  const sourceKey = OPTIONAL_YIELD_SOURCES.falconx.sourceKey;
  const previousRate = await loadOnchainAnchorRow(
    db,
    {
      stablecoinId: id,
      sourceKey,
      minObservedAt: settledAt - MONTHLY_EPOCH_MAX_SPACING_SEC,
      maxObservedAt: settledAt - MONTHLY_EPOCH_MIN_SPACING_SEC,
      fallbackToDaily: true,
    },
    signal,
  );

  const { source } = deriveOnChainRateObservation({
    id,
    symbol: "AA_falconxUSDC",
    rate,
    previousRate,
    sourceObservedAt: settledAt,
    nativePoolId: YIELD_POOL_MAP[id] ?? null,
    sourceTvlUsd,
  });
  if (!source) return null;

  const returnWindowDays = source.observationKind !== "anchor-only" && previousRate != null
    ? Math.round((settledAt - previousRate.recordedAt) / DAY_SECONDS)
    : undefined;

  return {
    ...source,
    ...(returnWindowDays != null ? { returnWindowDays } : {}),
    yieldSource: OPTIONAL_YIELD_SOURCES.falconx.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.falconx.yieldType,
    venueProtocol: OPTIONAL_YIELD_SOURCES.falconx.venueProtocol,
  };
}

export async function fetchMonetrixSusdmSource(
  startSec: number,
  signal: AbortSignal | undefined,
  prices: YieldPriceMap | undefined,
  safetyScore: number | undefined,
  db: D1Database,
): Promise<ResolvedYield | null> {
  if (!meetsYieldSafetyFloor(safetyScore)) return null;

  // Pin every HyperEVM read to a validated fresh block header via the block-selector-capable
  // endpoint so stale nodes fail closed and `sourceObservedAt` carries real block time.
  const extraRpcUrls = [HYPEREVM_HISTORY_RPC_URL];
  throwIfAborted(signal);
  const head = await fetchEvmBlockHeaderAtTag("hyperevm", "latest", {
    extraRpcUrls,
    signal,
    minTimestampSec: startSec - STALE_THRESHOLD_MS / 1000,
  });
  if (
    !head
    || !Number.isSafeInteger(head.number)
    || head.number <= 0
    || !Number.isSafeInteger(head.timestamp)
    || head.timestamp <= 0
    || head.timestamp > startSec + ONCHAIN_FUTURE_SKEW_SEC
    || (startSec - head.timestamp) * 1000 > STALE_THRESHOLD_MS
  ) {
    return null;
  }

  const blockTag = toBlockTag(head.number);
  const calls = [
    { method: "eth_call", params: [{ to: MONETRIX_SUSDM_VAULT, data: ERC4626_ASSET_SELECTOR }, blockTag] },
    {
      method: "eth_call",
      params: [{ to: MONETRIX_SUSDM_VAULT, data: ERC4626_CONVERT_TO_ASSETS_SELECTOR + ONE_SUSDM_SHARE_INPUT }, blockTag],
    },
    { method: "eth_call", params: [{ to: MONETRIX_SUSDM_VAULT, data: ERC4626_TOTAL_ASSETS_SELECTOR }, blockTag] },
  ];

  throwIfAborted(signal);
  const results = await fetchEvmRpcBatch("hyperevm", calls, {
    extraRpcUrls,
    observedHeadBlock: head.number,
    signal,
  });
  if (!results || results.length !== calls.length) return null;

  const assetAddress = parseAddressWord(results[0]);
  const assetsPerShareRaw = parseUintWord(results[1]);
  const totalAssetsRaw = parseUintWord(results[2]);
  if (
    assetAddress !== MONETRIX_USDM_ADDRESS
    || assetsPerShareRaw == null
    || assetsPerShareRaw <= 0n
    || totalAssetsRaw == null
    || totalAssetsRaw <= 0n
  ) {
    return null;
  }

  const rate = Number(assetsPerShareRaw) / 1e6;
  if (!Number.isFinite(rate) || rate <= 0) return null;

  const id = OPTIONAL_YIELD_SOURCES.monetrix.stablecoinId;
  const sourceKey = OPTIONAL_YIELD_SOURCES.monetrix.sourceKey;
  const sourceTvlUsd = yieldTokenTvlUsd(totalAssetsRaw, 6, prices?.get(id));
  const maxAgeSec = getComparisonAnchorStaleThresholdMs("onchain", sourceKey) / 1000;
  const previousRate = await loadOnchainAnchorRow(
    db,
    {
      stablecoinId: id,
      sourceKey,
      minObservedAt: startSec - maxAgeSec,
      maxObservedAt: head.timestamp - 7 * DAY_SECONDS,
    },
    signal,
  );

  const { source } = deriveOnChainRateObservation({
    id,
    symbol: "USDM",
    rate,
    previousRate,
    sourceObservedAt: head.timestamp,
    nativePoolId: null,
    sourceTvlUsd,
  });
  if (!source) return null;
  if (source.observationKind !== "anchor-only" && sourceTvlUsd == null) return null;

  return {
    ...source,
    chain: "hyperevm",
    yieldSource: OPTIONAL_YIELD_SOURCES.monetrix.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.monetrix.yieldType,
    venueProtocol: OPTIONAL_YIELD_SOURCES.monetrix.venueProtocol,
    sourceRisk: { deploymentPlace: "native-wrapper" },
  };
}
