import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import {
  encodeBalanceOfCallData,
  encodeUint256,
  PAUSED_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
} from "../../lib/evm-selectors";
import {
  decodeAbiWordAt,
  decodeStrictAddressWord,
  decodeStrictBoolWord,
  decodeUint256Word,
} from "../../lib/evm-abi-codec";
import type { AdapterContext } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  requireOnchainInput,
  reserveInfoWarning,
} from "./helpers";
import type { RedemptionCapacityObservation } from "./honey-factory";

type EvmInput = ReturnType<typeof requireOnchainInput>;
type BranchRedemptionCapacity = NonNullable<
  LiveReserveAdapterParamsByKey["evm-branch-balances"]["redemptionCapacity"]
>;
type NexusPoolRedemptionParams = Extract<BranchRedemptionCapacity, { kind: "nexus-pool-one-token" }>;
type UsdnHeadroomRedemptionParams = Extract<BranchRedemptionCapacity, { kind: "usdn-imbalance-headroom" }>;

const SWAP_STORAGE_SELECTOR = "0x5fd65f0f";
const GET_TOKEN_SELECTOR = "0x82b86600";
const GET_TOKEN_BALANCE_SELECTOR = "0x91ceb3eb";
const CALC_REMOVE_LIQUIDITY_ONE_TOKEN_SELECTOR = "0x342a87a1";

const USDN_GET_ASSET_SELECTOR = "0x5c222bad";
const USDN_GET_VAULT_FEE_BPS_SELECTOR = "0x1bd9cc3b";
const USDN_GET_BALANCE_VAULT_SELECTOR = "0xc49afb1b";
const USDN_GET_PENDING_BALANCE_VAULT_SELECTOR = "0xd0970c76";
const USDN_GET_BALANCE_LONG_SELECTOR = "0x6766735e";
const USDN_GET_TOTAL_EXPO_SELECTOR = "0x5d183d90";
const USDN_GET_WITHDRAWAL_IMBALANCE_LIMIT_BPS_SELECTOR = "0xeaa7bbce";

const SEARCH_SEGMENTS = 8n;
const REFINEMENT_ROUNDS = 2;
const BPS_DIVISOR = 10_000n;

function decodeInt256Word(raw: string | null | undefined): bigint | null {
  const unsigned = decodeUint256Word(raw);
  if (unsigned == null) return null;
  return unsigned >= 1n << 255n ? unsigned - (1n << 256n) : unsigned;
}

function roundBps(value: number): number {
  return Math.round(value * 100) / 100;
}

type QuoteEval =
  | { kind: "admissible"; lpIn: bigint; outRaw: bigint; costBps: number }
  | { kind: "over-cost"; outRaw: bigint; costBps: number }
  | { kind: "revert" }
  | { kind: "ineligible" }
  | { kind: "malformed" };

function evaluateNexusQuote(
  lpIn: bigint,
  result: { success: boolean; returnData: string } | undefined,
  effectivePoolOutput: bigint,
  scaleUp: bigint,
  maxCostBps: number,
): QuoteEval {
  if (!result) return { kind: "malformed" };
  if (!result.success) return { kind: "revert" };
  const outRaw = decodeUint256Word(result.returnData);
  if (outRaw == null) return { kind: "malformed" };
  if (outRaw === 0n || outRaw > effectivePoolOutput) return { kind: "ineligible" };
  const outScaled = outRaw * scaleUp;
  const costBps = outScaled >= lpIn
    ? 0
    : Number(((lpIn - outScaled) * 1_000_000n) / lpIn) / 100;
  if (!Number.isFinite(costBps)) return { kind: "malformed" };
  // Stay strictly below the V9 maxCostBps sentinel so measured quotes are never
  // confused with unknown-cost upper bounds at the exact ceiling.
  if (costBps >= maxCostBps) return { kind: "over-cost", outRaw, costBps };
  return { kind: "admissible", lpIn, outRaw, costBps };
}

function buildSortedUniqueAmounts(candidates: readonly bigint[]): bigint[] {
  const unique = new Set<bigint>();
  for (const amount of candidates) {
    if (amount > 0n) unique.add(amount);
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function nexusUnavailable(message: string): RedemptionCapacityObservation {
  return { warnings: [reserveInfoWarning("nexus-pool-redemption-unavailable", message)] };
}

/**
 * Fail-closed live quote observer for Ethereum NexusPool single-token USDC exits.
 * Probes `calculateRemoveLiquidityOneToken(amount, outputTokenIndex)` at the
 * adapter's pinned block via bounded Multicall3 k-ary search so pool-wide
 * balances across other assets are never credited to the configured USDC route.
 */
export async function observeNexusPoolOneTokenRedemption(
  input: EvmInput,
  params: NexusPoolRedemptionParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  rpcUrl: string | undefined,
  fallbackRpcUrl: string | undefined,
): Promise<RedemptionCapacityObservation & { redemptionHoldBlocked?: boolean }> {
  const {
    poolAddress,
    lpTokenAddress,
    lpDecimals,
    outputTokenIndex,
    outputTokenAddress,
    outputDecimals,
    outputAssetId,
    maxCostBps,
    minProbeTokens,
    sourceUrls,
  } = params;
  const rpc = { chain: input.chain, signal, ctx, rpcUrl, fallbackRpcUrl };
  const stateResults = await fetchOnchainMulticall3({
    ...rpc,
    calls: [
      { label: "paused", contract: poolAddress, data: PAUSED_SELECTOR, allowFailure: true },
      { label: "swapStorage", contract: poolAddress, data: SWAP_STORAGE_SELECTOR, allowFailure: true },
      { label: "token", contract: poolAddress, data: `${GET_TOKEN_SELECTOR}${encodeUint256(outputTokenIndex)}`, allowFailure: true },
      { label: "tokenBalance", contract: poolAddress, data: `${GET_TOKEN_BALANCE_SELECTOR}${encodeUint256(outputTokenIndex)}`, allowFailure: true },
      { label: "erc20Balance", contract: outputTokenAddress, data: encodeBalanceOfCallData(poolAddress), allowFailure: true },
      { label: "outputPaused", contract: outputTokenAddress, data: PAUSED_SELECTOR, allowFailure: true },
      { label: "lpSupply", contract: lpTokenAddress, data: TOTAL_SUPPLY_SELECTOR, allowFailure: true },
    ],
  });
  if (!stateResults) {
    return nexusUnavailable("NexusPool Multicall3 state read failed; USDC redemption telemetry omitted");
  }
  const byLabel = new Map(stateResults.map((entry) => [entry.label, entry.success ? entry.returnData : null]));
  const poolPaused = decodeStrictBoolWord(byLabel.get("paused"));
  const outputPaused = decodeStrictBoolWord(byLabel.get("outputPaused"));
  const swapStorageRaw = byLabel.get("swapStorage");
  const lpToken = decodeStrictAddressWord(decodeAbiWordAt(swapStorageRaw, 6));
  const swapFeeRaw = decodeUint256Word(decodeAbiWordAt(swapStorageRaw, 4));
  const token = decodeStrictAddressWord(byLabel.get("token"));
  const tokenBalance = decodeUint256Word(byLabel.get("tokenBalance"));
  const erc20Balance = decodeUint256Word(byLabel.get("erc20Balance"));
  const lpSupply = decodeUint256Word(byLabel.get("lpSupply"));

  if (
    poolPaused == null || outputPaused == null ||
    lpToken !== lpTokenAddress.toLowerCase() ||
    token !== outputTokenAddress.toLowerCase() ||
    tokenBalance == null || erc20Balance == null || lpSupply == null
  ) {
    return {
      ...nexusUnavailable("NexusPool state or token identity checks failed; USDC redemption telemetry omitted"),
      redemptionHoldBlocked: poolPaused === true || outputPaused === true || tokenBalance === 0n || erc20Balance === 0n ||
        lpSupply === 0n || (lpToken != null && lpToken !== lpTokenAddress.toLowerCase()) ||
        (token != null && token !== outputTokenAddress.toLowerCase()),
    };
  }

  const swapFeeBps = swapFeeRaw != null && swapFeeRaw <= 100_000_000_000n
    ? roundBps(Number(swapFeeRaw) / 1_000_000)
    : undefined;
  const commonBase = {
    capacityKind: "live-direct-bounded" as const,
    freshnessKind: "same-run-onchain" as const,
    ...(ctx?.observedBlock?.timestamp != null ? { sourceTimestamp: ctx.observedBlock.timestamp } : {}),
    ...(ctx?.observedBlock?.number != null ? { blockNumber: ctx.observedBlock.number } : {}),
    routeStatusSource: "onchain" as const,
    routeObserved: true as const,
    holderEligibility: "any-holder" as const,
    settlementDelaySec: 0,
    outputAssetKeys: [outputAssetId],
    sourceUrls: [...sourceUrls],
  };

  if (poolPaused || outputPaused) {
    return {
      warnings: [],
      metadata: buildRedemptionSnapshotMetadata({
        ...commonBase,
        capacityUsd: 0,
        capacityRatioOfSupply: 0,
        routeStatus: "paused",
        routeStatusReason: poolPaused
          ? "NexusPool single-token withdrawals are paused on-chain"
          : "NexusPool output token transfers are paused on-chain",
        ...(swapFeeBps != null ? { feeBps: swapFeeBps } : {}),
      }),
    };
  }

  const effectivePoolOutput = erc20Balance < tokenBalance ? erc20Balance : tokenBalance;
  if (effectivePoolOutput === 0n || lpSupply === 0n) {
    return {
      warnings: [],
      metadata: buildRedemptionSnapshotMetadata({
        ...commonBase,
        capacityUsd: 0,
        capacityRatioOfSupply: 0,
        routeStatus: "open",
        ...(swapFeeBps != null ? { feeBps: swapFeeBps } : {}),
      }),
    };
  }

  const scaleUp = 10n ** BigInt(lpDecimals - outputDecimals);
  const maxLpFromOutput = (effectivePoolOutput * scaleUp * 102n) / 100n;
  const maxProbeLp = lpSupply < maxLpFromOutput ? lpSupply : maxLpFromOutput;
  const minProbeRaw = BigInt(minProbeTokens) * 10n ** BigInt(lpDecimals);
  const minProbeLp = maxProbeLp < minProbeRaw ? maxProbeLp : minProbeRaw;
  const unitLp = 10n ** BigInt(lpDecimals);

  const probeBatch = async (amounts: readonly bigint[]): Promise<QuoteEval[] | null> => {
    const results = await fetchOnchainMulticall3({
      ...rpc,
      calls: amounts.map((amount, index) => ({
        label: `quote:${index}`,
        contract: poolAddress,
        data: `${CALC_REMOVE_LIQUIDITY_ONE_TOKEN_SELECTOR}${encodeUint256(amount)}${encodeUint256(outputTokenIndex)}`,
        allowFailure: true,
      })),
    });
    if (!results || results.length !== amounts.length) return null;
    return amounts.map((amount, index) =>
      evaluateNexusQuote(amount, results[index], effectivePoolOutput, scaleUp, maxCostBps),
    );
  };

  const ladderCandidates: bigint[] = [minProbeLp];
  for (let i = 1n; i <= SEARCH_SEGMENTS; i += 1n) {
    const point = (maxProbeLp * i) / SEARCH_SEGMENTS;
    if (point >= minProbeLp) ladderCandidates.push(point);
  }
  const ladderAmounts = buildSortedUniqueAmounts(ladderCandidates);
  const ladderEvals = await probeBatch(ladderAmounts);
  const minimum = ladderEvals?.[0];
  if (minimum?.kind === "revert" || minimum?.kind === "ineligible") {
    return {
      ...nexusUnavailable(`NexusPool minimum withdrawal quote is unusable (${minimum.kind}) while the pool holds output; USDC redemption telemetry omitted`),
      redemptionHoldBlocked: true,
    };
  }
  if (!ladderEvals || (minimum?.kind !== "over-cost" && ladderEvals.some((entry) => entry.kind === "malformed"))) {
    return nexusUnavailable("NexusPool quote probe failed or returned malformed data; USDC redemption telemetry omitted");
  }

  const minEval = ladderEvals[0]!;
  if (minEval.kind === "over-cost") {
    const exhaustedFeeBps = minEval.costBps <= 10_000
      ? roundBps(minEval.costBps)
      : swapFeeBps;
    return {
      warnings: [],
      metadata: buildRedemptionSnapshotMetadata({
        ...commonBase,
        capacityUsd: 0,
        capacityRatioOfSupply: 0,
        routeStatus: "open",
        ...(exhaustedFeeBps != null ? { feeBps: exhaustedFeeBps } : {}),
      }),
    };
  }

  let bestIdx = 0;
  while (bestIdx + 1 < ladderEvals.length && ladderEvals[bestIdx + 1]!.kind === "admissible") {
    bestIdx += 1;
  }
  let best = ladderEvals[bestIdx] as Extract<QuoteEval, { kind: "admissible" }>;
  let lo = ladderAmounts[bestIdx]!;
  let hi = bestIdx + 1 < ladderAmounts.length ? ladderAmounts[bestIdx + 1]! : null;

  for (let round = 0; round < REFINEMENT_ROUNDS && hi != null && hi - lo > unitLp; round += 1) {
    const interior: bigint[] = [];
    for (let i = 1n; i < SEARCH_SEGMENTS; i += 1n) {
      const point = lo + ((hi - lo) * i) / SEARCH_SEGMENTS;
      if (point > lo && point < hi) interior.push(point);
    }
    const points = buildSortedUniqueAmounts(interior);
    if (points.length === 0) break;
    const evals = await probeBatch(points);
    if (!evals || evals.some((entry) => entry.kind === "malformed")) {
      return nexusUnavailable("NexusPool quote refinement probe failed; USDC redemption telemetry omitted");
    }
    let lastPass = -1;
    while (lastPass + 1 < evals.length && evals[lastPass + 1]!.kind === "admissible") {
      lastPass += 1;
    }
    if (lastPass >= 0) {
      best = evals[lastPass] as Extract<QuoteEval, { kind: "admissible" }>;
      lo = points[lastPass]!;
    }
    if (lastPass + 1 < points.length) {
      hi = points[lastPass + 1]!;
    }
  }

  const capacityUsd = decimalNumberFromBigInt(best.outRaw, outputDecimals);
  const supplyUsd = decimalNumberFromBigInt(lpSupply, lpDecimals);
  return {
    warnings: [],
    metadata: buildRedemptionSnapshotMetadata({
      ...commonBase,
      capacityUsd,
      ...(supplyUsd > 0 ? { capacityRatioOfSupply: capacityUsd / supplyUsd } : {}),
      routeStatus: "open",
      feeBps: roundBps(best.costBps),
    }),
  };
}

export interface UsdnHeadroomState {
  paused: boolean;
  vaultFeeBps: number;
  headroomRaw: bigint;
  assetDecimals: number;
  outputAssetId: string;
  sourceUrls: readonly string[];
  sourceTimestamp?: number;
  blockNumber?: number;
}

/**
 * Exact Solidity `_checkImbalanceLimitWithdrawal` headroom for SMARDEX USDN:
 * `(totalExpo - balanceLong - newVaultExpo) * 10_000 / newVaultExpo <= limitBps`
 * => `newVaultExpo >= ceil((totalExpo - balanceLong) * 10_000 / (10_000 + limitBps))`.
 */
function computeUsdnWithdrawalHeadroomRaw(input: {
  paused: boolean;
  balanceVault: bigint;
  pendingBalanceVault: bigint;
  balanceLong: bigint;
  totalExpo: bigint;
  imbalanceLimitBps: bigint;
  assetBalanceCap?: bigint | null;
}): bigint {
  if (input.paused) return 0n;
  const effectiveVaultExpo = input.balanceVault + input.pendingBalanceVault;
  if (effectiveVaultExpo <= 0n) return 0n;
  const longTradingExpo = input.totalExpo > input.balanceLong ? input.totalExpo - input.balanceLong : 0n;
  let headroom: bigint;
  // `_checkImbalanceLimitWithdrawal` returns early on a zero limit: no imbalance bound applies.
  if (input.imbalanceLimitBps === 0n || longTradingExpo === 0n) {
    headroom = effectiveVaultExpo;
  } else {
    const denom = BPS_DIVISOR + input.imbalanceLimitBps;
    if (denom <= 0n) return 0n;
    const minVaultExpo = (longTradingExpo * BPS_DIVISOR + denom - 1n) / denom;
    headroom = effectiveVaultExpo > minVaultExpo ? effectiveVaultExpo - minVaultExpo : 0n;
  }
  if (input.assetBalanceCap != null && headroom > input.assetBalanceCap) {
    headroom = input.assetBalanceCap;
  }
  return headroom;
}

export async function readUsdnImbalanceHeadroomState(
  input: EvmInput,
  params: UsdnHeadroomRedemptionParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  rpcUrl: string | undefined,
  fallbackRpcUrl: string | undefined,
): Promise<{ state?: UsdnHeadroomState; warning?: ReturnType<typeof reserveInfoWarning>; redemptionHoldBlocked?: boolean }> {
  const { protocolAddress, expectedAssetAddress, assetDecimals, outputAssetId, sourceUrls } = params;
  const results = await fetchOnchainMulticall3({
    chain: input.chain,
    signal,
    ctx,
    rpcUrl,
    fallbackRpcUrl,
    calls: [
      { label: "asset", contract: protocolAddress, data: USDN_GET_ASSET_SELECTOR, allowFailure: true },
      { label: "paused", contract: protocolAddress, data: PAUSED_SELECTOR, allowFailure: true },
      { label: "vaultFeeBps", contract: protocolAddress, data: USDN_GET_VAULT_FEE_BPS_SELECTOR, allowFailure: true },
      { label: "balanceVault", contract: protocolAddress, data: USDN_GET_BALANCE_VAULT_SELECTOR, allowFailure: true },
      { label: "pendingBalanceVault", contract: protocolAddress, data: USDN_GET_PENDING_BALANCE_VAULT_SELECTOR, allowFailure: true },
      { label: "balanceLong", contract: protocolAddress, data: USDN_GET_BALANCE_LONG_SELECTOR, allowFailure: true },
      { label: "totalExpo", contract: protocolAddress, data: USDN_GET_TOTAL_EXPO_SELECTOR, allowFailure: true },
      { label: "imbalanceLimitBps", contract: protocolAddress, data: USDN_GET_WITHDRAWAL_IMBALANCE_LIMIT_BPS_SELECTOR, allowFailure: true },
    ],
  });
  if (!results) {
    return {
      warning: reserveInfoWarning(
        "usdn-redemption-unavailable",
        "UsdnProtocol Multicall3 headroom read failed; USDN redemption telemetry omitted",
      ),
    };
  }
  const byLabel = new Map(results.map((entry) => [entry.label, entry.success ? entry.returnData : null]));
  const asset = decodeStrictAddressWord(byLabel.get("asset"));
  const paused = decodeStrictBoolWord(byLabel.get("paused"));
  const vaultFeeRaw = decodeUint256Word(byLabel.get("vaultFeeBps"));
  const balanceVault = decodeUint256Word(byLabel.get("balanceVault"));
  const pendingBalanceVault = decodeInt256Word(byLabel.get("pendingBalanceVault"));
  const balanceLong = decodeUint256Word(byLabel.get("balanceLong"));
  const totalExpo = decodeUint256Word(byLabel.get("totalExpo"));
  const imbalanceLimitBps = decodeInt256Word(byLabel.get("imbalanceLimitBps"));

  if (
    asset !== expectedAssetAddress.toLowerCase() ||
    paused == null || vaultFeeRaw == null || vaultFeeRaw > BPS_DIVISOR ||
    balanceVault == null || pendingBalanceVault == null ||
    balanceLong == null || totalExpo == null || imbalanceLimitBps == null
  ) {
    return {
      redemptionHoldBlocked: paused === true || (asset != null && asset !== expectedAssetAddress.toLowerCase()) ||
        (balanceVault != null && pendingBalanceVault != null && balanceVault + pendingBalanceVault <= 0n) ||
        (vaultFeeRaw != null && vaultFeeRaw > BPS_DIVISOR),
      warning: reserveInfoWarning(
        "usdn-redemption-unavailable",
        "UsdnProtocol imbalance-headroom state or asset identity check failed; USDN redemption telemetry omitted",
      ),
    };
  }

  return {
    state: {
      paused,
      vaultFeeBps: Number(vaultFeeRaw),
      headroomRaw: computeUsdnWithdrawalHeadroomRaw({
        paused,
        balanceVault,
        pendingBalanceVault,
        balanceLong,
        totalExpo,
        imbalanceLimitBps,
      }),
      assetDecimals,
      outputAssetId,
      sourceUrls,
      sourceTimestamp: ctx?.observedBlock?.timestamp,
      blockNumber: ctx?.observedBlock?.number,
    },
  };
}

export function buildUsdnImbalanceRedemptionObservation(
  state: UsdnHeadroomState,
  assetPriceUsd: number | undefined,
  assetBalanceCap: bigint | null,
  totalDebtUsd: number | undefined,
): RedemptionCapacityObservation {
  const cappedHeadroomRaw = assetBalanceCap != null && state.headroomRaw > assetBalanceCap
    ? assetBalanceCap
    : state.headroomRaw;

  let capacityUsd: number;
  if (cappedHeadroomRaw === 0n) {
    // Publish 0 headroom honestly as measured zero, never missing/unavailable (ADR-28).
    capacityUsd = 0;
  } else {
    if (assetPriceUsd == null || !Number.isFinite(assetPriceUsd) || assetPriceUsd <= 0) {
      return {
        warnings: [
          reserveInfoWarning(
            "usdn-redemption-price-unavailable",
            "wstETH USD price unavailable; positive USDN imbalance headroom omitted rather than coerced to zero",
          ),
        ],
      };
    }
    capacityUsd = decimalNumberFromBigInt(cappedHeadroomRaw, state.assetDecimals) * assetPriceUsd;
  }

  return {
    warnings: [],
    metadata: buildRedemptionSnapshotMetadata({
      capacityUsd,
      ...(capacityUsd === 0
        ? { capacityRatioOfSupply: 0 }
        : totalDebtUsd != null && totalDebtUsd > 0
          ? { capacityRatioOfSupply: capacityUsd / totalDebtUsd }
          : {}),
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      ...(state.sourceTimestamp != null ? { sourceTimestamp: state.sourceTimestamp } : {}),
      ...(state.blockNumber != null ? { blockNumber: state.blockNumber } : {}),
      routeStatus: state.paused ? "paused" : "open",
      routeStatusSource: "onchain",
      routeObserved: true,
      ...(state.paused ? { routeStatusReason: "UsdnProtocol withdrawals are paused on-chain" } : {}),
      holderEligibility: "any-holder",
      feeBps: state.vaultFeeBps,
      outputAssetKeys: [state.outputAssetId],
      sourceUrls: [...state.sourceUrls],
    }),
  };
}
