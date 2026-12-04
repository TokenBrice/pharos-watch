import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { ReserveObservationEnvelopeSchema } from "@shared/types/safety-score-v9-reserve-scope";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockHeaderAtTag,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmStorageAtBlock,
  type EvmBlockHeader,
  type RecentFinalizedRpcPin,
} from "../../lib/evm-rpc";
import { encodeAddressCallData, encodeUint256, BALANCE_OF_SELECTOR, DECIMALS_SELECTOR } from "../../lib/evm-selectors";
import { decodeStrictAddressWord } from "../../lib/evm-abi-codec";
import { runAdapterIo } from "./concurrency";
import {
  addressObservation,
  boolObservation,
  executeEvmObservationPlan,
  rawObservation,
  uint256Observation,
  type EvmObservationTransportCall,
} from "./evm-observation-plan";
import { compositionPctFromRaw, normalizeSlices, decimalNumberFromBigInt } from "./slice-math";
import { reserveDegradedWarning, reserveInfoWarning } from "./warnings";
import type { AdapterContext, AdapterResult } from "./types";

const ADAPTER_KEY = "xdai-bridge";
const ETHEREUM_CHAIN = "ethereum";
const GNOSIS_CHAIN = "gnosis";
const RATIO_SCALE = 1_000_000_000_000n;

const DEFAULTS = {
  maxBlockAgeSec: 1_800,
  maxFutureBlockSkewSec: 60,
  crossChainSkewWarningSec: 30,
  maxCrossChainSkewSec: 60,
  coverageShortfallWarningRatio: 0.995,
  surplusWarningRatio: 1.05,
  maxSurplusRatio: 1.2,
  legacyWarningPct: 0.01,
  legacyMaterialityPct: 0.1,
  maxWithdrawDivergencePct: 1,
  rpcTimeoutMs: 3_000,
  attemptBudgetMs: 19_000,
} as const;

// Reviewed average block times (Ethereum 12 s, Gnosis 5 s) used to estimate the
// aligned historical block when the finalized anchors skew. The estimate is
// verified on-chain and stepped once, so jitter is corrected rather than trusted.
const AVG_BLOCK_TIME_SEC = {
  [ETHEREUM_CHAIN]: 12,
  [GNOSIS_CHAIN]: 5,
} as const;

const SELECTORS = {
  daiToken: "0xbe22f546",
  sDaiToken: "0x3853b7a1",
  erc20token: "0x1dcea427",
  isInterestEnabled: "0xd2ef8660",
  investedAmount: "0xcff77444",
  balanceOf: BALANCE_OF_SELECTOR,
  asset: "0x38d52e0f",
  convertToAssets: "0x07a2d13a",
  maxWithdraw: "0xce96cb77",
  decimals: DECIMALS_SELECTOR,
  mintedTotallyByBridge: "0xb4a523e8",
  totalBurntCoins: "0x0e8162ba",
  blockRewardContract: "0x56b54bae",
  usdsDepositContract: "0xd7ef34bc",
  getBridgeMode: "0x437764df",
} as const;

// keccak256(abi.encode(bytes32("bridgeOnOtherSide"), uint256(2))) for the
// EternalStorage addressStorage mapping (slot 2).
const FOREIGN_BRIDGE_OTHER_SIDE_STORAGE_SLOT =
  "0x21ffdf150a5d180f96d98d16f50e7b4dd63e2a067adc8386cf5af55dcecd8dd9";

export type XdaiBridgeParams = LiveReserveAdapterParamsByKey["xdai-bridge"];

export interface XdaiBridgeBlock extends EvmBlockHeader {
  finalityTag: "safe" | "finalized";
}

export interface XdaiBridgeObservation {
  ethereumBlock: XdaiBridgeBlock;
  gnosisBlock: XdaiBridgeBlock;
  liquidUsds: bigint;
  susdsShares: bigint;
  susdsAssets: bigint;
  susdsMaxWithdraw: bigint;
  investedUsds: bigint;
  interestEnabled: boolean;
  legacyDai: bigint;
  legacySdai: bigint;
  outstanding: bigint;
  minted: bigint;
  burnt: bigint;
}

function ratioFromBigInts(numerator: bigint, denominator: bigint, label: string): number {
  if (denominator <= 0n) throw new Error(`${ADAPTER_KEY}: ${label} denominator must be positive`);
  const scaled = (numerator * RATIO_SCALE) / denominator;
  const ratio = Number(scaled) / Number(RATIO_SCALE);
  if (!Number.isFinite(ratio) || ratio < 0) throw new Error(`${ADAPTER_KEY}: ${label} is not finite`);
  return ratio;
}

function percentageFromBigInts(numerator: bigint, denominator: bigint, label: string): number {
  return ratioFromBigInts(numerator, denominator, label) * 100;
}

function relativeDifferencePct(left: bigint, right: bigint, label: string): number {
  if (right <= 0n) throw new Error(`${ADAPTER_KEY}: ${label} reference must be positive`);
  const difference = left >= right ? left - right : right - left;
  return percentageFromBigInts(difference, right, label);
}

function blockFromHeader(header: EvmBlockHeader, finalityTag: XdaiBridgeBlock["finalityTag"]): XdaiBridgeBlock {
  if (
    !Number.isSafeInteger(header.number) ||
    header.number < 0 ||
    !Number.isSafeInteger(header.timestamp) ||
    header.timestamp <= 0 ||
    !/^0x[0-9a-f]{64}$/.test(header.hash)
  ) {
    throw new Error(`${ADAPTER_KEY}: finalized block header was malformed`);
  }
  return { ...header, finalityTag };
}

function addressRpcOptions(
  chain: string,
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
  recentStatePin?: RecentFinalizedRpcPin,
) {
  const isEthereum = chain === ETHEREUM_CHAIN;
  const rpcUrl = isEthereum ? params.ethereumRpcUrl : params.gnosisRpcUrl;
  const fallbackRpcUrl = isEthereum ? params.ethereumFallbackRpcUrl : params.gnosisFallbackRpcUrl;
  return {
    extraRpcUrls: [rpcUrl, fallbackRpcUrl].filter((value): value is string => value != null),
    signal,
    timeoutMs: DEFAULTS.rpcTimeoutMs,
    maxRetries: 0,
    deadlineMs,
    chainRpcs: ctx?.chainRpcs,
    recentStatePin,
    observedHeadBlock: recentStatePin?.finalized.number,
  };
}

async function readFinalizedBlock(
  chain: string,
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
  nowSec: number,
): Promise<XdaiBridgeBlock> {
  const header = await runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:${chain}:finalized-header`,
    () => fetchEvmBlockHeaderAtTag(
      chain,
      params.finalityTag ?? "finalized",
      addressRpcOptions(chain, params, signal, ctx, deadlineMs),
    ),
    { signal },
  );
  if (header == null) throw new Error(`${ADAPTER_KEY}: ${chain} finalized block header unavailable`);
  const block = blockFromHeader(header, params.finalityTag ?? "finalized");
  const maxAgeSec = params.maxBlockAgeSec ?? DEFAULTS.maxBlockAgeSec;
  const futureSkewSec = params.maxFutureBlockSkewSec ?? DEFAULTS.maxFutureBlockSkewSec;
  if (block.timestamp > nowSec + futureSkewSec) {
    throw new Error(`${ADAPTER_KEY}: ${chain} finalized block timestamp is in the future`);
  }
  if (nowSec - block.timestamp > maxAgeSec) {
    throw new Error(`${ADAPTER_KEY}: ${chain} finalized block is stale`);
  }
  return block;
}

async function recheckBlockHash(
  chain: string,
  block: XdaiBridgeBlock,
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
): Promise<void> {
  const header = await runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:${chain}:reorg-check`,
    () => fetchEvmBlockHeader(chain, block.number, addressRpcOptions(chain, params, signal, ctx, deadlineMs)),
    { signal },
  );
  if (
    header == null ||
    header.number !== block.number ||
    header.timestamp !== block.timestamp ||
    header.hash.toLowerCase() !== block.hash.toLowerCase()
  ) {
    throw new Error(`${ADAPTER_KEY}: ${chain} finalized block changed during the read`);
  }
}

async function readExplicitBlock(
  chain: string,
  blockNumber: number,
  finalityTag: XdaiBridgeBlock["finalityTag"],
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
): Promise<XdaiBridgeBlock> {
  const header = await runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:${chain}:alignment-header:${blockNumber}`,
    () => fetchEvmBlockHeader(chain, blockNumber, addressRpcOptions(chain, params, signal, ctx, deadlineMs)),
    { signal },
  );
  if (header == null) throw new Error(`${ADAPTER_KEY}: ${chain} alignment block header unavailable`);
  return blockFromHeader(header, finalityTag);
}

/**
 * Finalized tags do not represent a common cross-chain instant. When the
 * finalized anchors differ materially, estimate the aligned block on the newer
 * chain from the reviewed average block time, then verify and step once.
 * Every candidate is at or below the finalized anchor, so the aligned block
 * remains finality-bounded without using a latest-state read for balances.
 */
async function alignFinalizedBlocks(
  ethereumAnchor: XdaiBridgeBlock,
  gnosisAnchor: XdaiBridgeBlock,
  maxCrossChainSkewSec: number,
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
): Promise<[XdaiBridgeBlock, XdaiBridgeBlock]> {
  const skewSec = ethereumAnchor.timestamp - gnosisAnchor.timestamp;
  if (Math.abs(skewSec) <= maxCrossChainSkewSec) {
    return [ethereumAnchor, gnosisAnchor];
  }

  const ethereumIsNewer = skewSec > 0;
  const newerChain = ethereumIsNewer ? ETHEREUM_CHAIN : GNOSIS_CHAIN;
  const newerAnchor = ethereumIsNewer ? ethereumAnchor : gnosisAnchor;
  const olderTimestamp = ethereumIsNewer ? gnosisAnchor.timestamp : ethereumAnchor.timestamp;
  const blockTimeSec = AVG_BLOCK_TIME_SEC[newerChain];
  const blocksBehind = Math.max(1, Math.ceil(Math.abs(skewSec) / blockTimeSec));

  let candidate = await readExplicitBlock(
    newerChain,
    newerAnchor.number - blocksBehind,
    newerAnchor.finalityTag,
    params,
    signal,
    ctx,
    deadlineMs,
  );
  if (candidate.timestamp > olderTimestamp) {
    // Verify-and-step once: block-time jitter can leave the estimate newer than
    // the older anchor, so step back past the measured residual plus a margin.
    const residualBlocks = Math.ceil((candidate.timestamp - olderTimestamp) / blockTimeSec) + 1;
    candidate = await readExplicitBlock(
      newerChain,
      Math.max(0, candidate.number - residualBlocks),
      newerAnchor.finalityTag,
      params,
      signal,
      ctx,
      deadlineMs,
    );
    if (candidate.timestamp > olderTimestamp) {
      throw new Error(`${ADAPTER_KEY}: could not align finalized blocks within the estimated window`);
    }
  }

  return ethereumIsNewer ? [candidate, gnosisAnchor] : [ethereumAnchor, candidate];
}

function pinnedMulticallReader(
  chain: string,
  block: XdaiBridgeBlock,
  params: XdaiBridgeParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
  recentStatePin: RecentFinalizedRpcPin | undefined,
): (calls: readonly EvmObservationTransportCall[]) => ReturnType<typeof fetchEvmMulticall3Aggregate3AtBlock> {
  return (calls) => runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:${chain}:multicall:${calls.length}`,
    () => fetchEvmMulticall3Aggregate3AtBlock(
      chain,
      calls.map((entry) => ({
        label: entry.label,
        target: entry.contract,
        callData: entry.data,
        allowFailure: entry.allowFailure,
      })),
      block.number,
      addressRpcOptions(chain, params, signal, ctx, deadlineMs, recentStatePin),
    ),
    { signal },
  );
}

async function readForeignBridgeOtherSide(
  params: XdaiBridgeParams,
  block: XdaiBridgeBlock,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  deadlineMs: number,
  recentStatePin: RecentFinalizedRpcPin | undefined,
): Promise<string> {
  const raw = await runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:${ETHEREUM_CHAIN}:foreign-bridge-wiring`,
    () => fetchEvmStorageAtBlock(
      ETHEREUM_CHAIN,
      params.foreignBridgeAddress,
      FOREIGN_BRIDGE_OTHER_SIDE_STORAGE_SLOT,
      block.number,
      addressRpcOptions(ETHEREUM_CHAIN, params, signal, ctx, deadlineMs, recentStatePin),
    ),
    { signal },
  );
  const address = decodeStrictAddressWord(raw);
  if (address == null) throw new Error(`${ADAPTER_KEY}: foreign bridge wiring storage was malformed`);
  return address.toLowerCase();
}

function expectedAddress(actual: string, expected: string, label: string): string | null {
  return actual === expected.toLowerCase() ? null : `${label} identity mismatch (${actual} != ${expected})`;
}

function bridgeModeObservation<const Label extends string>(label: Label, contract: string) {
  return rawObservation({
    label,
    contract,
    data: SELECTORS.getBridgeMode,
    allowFailure: true,
    verify: (raw) => /^0x[0-9a-fA-F]{64}$/.test(raw) && raw.slice(2, 10).toLowerCase() === "18762d46"
      ? null
      : "bridge mode identity mismatch",
  });
}

function decimalsObservation<const Label extends string>(label: Label, contract: string) {
  return uint256Observation({
    label,
    contract,
    data: SELECTORS.decimals,
    allowFailure: true,
    verify: (value) => value === 18n ? null : "decimals drifted from reviewed 18 decimals",
  });
}

function ethereumFields(params: XdaiBridgeParams) {
  const bridge = params.foreignBridgeAddress;
  const usds = params.usdsAddress;
  const susds = params.susdsAddress;
  return [
    addressObservation({ label: "foreign-daiToken", contract: bridge, data: SELECTORS.daiToken, allowFailure: true,
      verify: (value) => expectedAddress(value, usds, "foreign.daiToken()") }),
    addressObservation({ label: "foreign-sDaiToken", contract: bridge, data: SELECTORS.sDaiToken, allowFailure: true,
      verify: (value) => expectedAddress(value, susds, "foreign.sDaiToken()") }),
    addressObservation({ label: "foreign-erc20token", contract: bridge, data: SELECTORS.erc20token, allowFailure: true,
      verify: (value) => expectedAddress(value, usds, "foreign.erc20token()") }),
    boolObservation({ label: "foreign-interestEnabled", contract: bridge,
      data: encodeAddressCallData(SELECTORS.isInterestEnabled, usds), allowFailure: true,
      verify: (value) => value ? null : "foreign bridge interest wiring is disabled for USDS" }),
    uint256Observation({ label: "foreign-investedAmount", contract: bridge,
      data: encodeAddressCallData(SELECTORS.investedAmount, usds), allowFailure: true }),
    bridgeModeObservation("foreign-bridgeMode", bridge),
    uint256Observation({ label: "usds-balance", contract: usds,
      data: encodeAddressCallData(SELECTORS.balanceOf, bridge), allowFailure: true }),
    decimalsObservation("usds-decimals", usds),
    uint256Observation({ label: "susds-balance", contract: susds,
      data: encodeAddressCallData(SELECTORS.balanceOf, bridge), allowFailure: true }),
    addressObservation({ label: "susds-asset", contract: susds, data: SELECTORS.asset, allowFailure: true,
      verify: (value) => expectedAddress(value, usds, "sUSDS.asset()") }),
    decimalsObservation("susds-decimals", susds),
    uint256Observation({ label: "susds-maxWithdraw", contract: susds,
      data: encodeAddressCallData(SELECTORS.maxWithdraw, bridge), allowFailure: true }),
    uint256Observation({ label: "dai-balance", contract: params.daiAddress,
      data: encodeAddressCallData(SELECTORS.balanceOf, bridge), allowFailure: true }),
    decimalsObservation("dai-decimals", params.daiAddress),
    uint256Observation({ label: "sdai-balance", contract: params.sdaiAddress,
      data: encodeAddressCallData(SELECTORS.balanceOf, bridge), allowFailure: true }),
    decimalsObservation("sdai-decimals", params.sdaiAddress),
  ] as const;
}

function gnosisFields(params: XdaiBridgeParams) {
  const home = params.homeBridgeAddress;
  return [
    addressObservation({ label: "home-blockReward", contract: home, data: SELECTORS.blockRewardContract,
      allowFailure: true, verify: (value) => expectedAddress(value, params.blockRewardAddress, "home block-reward wiring") }),
    addressObservation({ label: "home-usdsDeposit", contract: home, data: SELECTORS.usdsDepositContract,
      allowFailure: true, verify: (value) => expectedAddress(value, params.usdsDepositContractAddress, "home USDS deposit wiring") }),
    bridgeModeObservation("home-bridgeMode", home),
    uint256Observation({ label: "mintedTotallyByBridge", contract: params.blockRewardAddress,
      data: encodeAddressCallData(SELECTORS.mintedTotallyByBridge, home), allowFailure: true }),
    uint256Observation({ label: "totalBurntCoins", contract: home, data: SELECTORS.totalBurntCoins, allowFailure: true }),
  ] as const;
}

function adaptXdaiBridgeResponse(
  observation: XdaiBridgeObservation,
  params: XdaiBridgeParams,
): AdapterResult {
  const collateral = observation.liquidUsds + observation.susdsAssets;
  if (collateral <= 0n) throw new Error(`${ADAPTER_KEY}: measured collateral is zero`);
  if (observation.outstanding <= 0n) throw new Error(`${ADAPTER_KEY}: outstanding xDAI liability is not positive`);

  const coverageRatio = ratioFromBigInts(collateral, observation.outstanding, "coverage ratio");
  const legacy = observation.legacyDai + observation.legacySdai;
  const legacyDenominator = collateral + legacy;
  const legacyPct = percentageFromBigInts(legacy, legacyDenominator, "legacy exposure");
  const maxWithdrawDivergencePct = observation.susdsAssets > 0n
    ? relativeDifferencePct(observation.susdsMaxWithdraw, observation.susdsAssets, "sUSDS maxWithdraw diagnostic")
    : 0;
  const timestampSkewSec = Math.abs(observation.ethereumBlock.timestamp - observation.gnosisBlock.timestamp);
  const slices: ReserveSlice[] = normalizeSlices([
    {
      name: "sUSDS held by the Ethereum xDAI Foreign Bridge",
      pct: compositionPctFromRaw(observation.susdsAssets, collateral, `${ADAPTER_KEY}: sUSDS collateral share`),
      risk: "low",
      coinId: "susds-sky",
      depType: "collateral",
    },
    {
      name: "Liquid USDS held by the Ethereum xDAI Foreign Bridge",
      pct: compositionPctFromRaw(observation.liquidUsds, collateral, `${ADAPTER_KEY}: liquid USDS collateral share`),
      risk: "low",
      coinId: "usds-sky",
      depType: "collateral",
    },
  ]);
  if (slices.length === 0) throw new Error(`${ADAPTER_KEY}: reserve slices are empty`);

  const warnings: LiveReserveWarning[] = [];
  const crossChainSkewWarningSec = params.crossChainSkewWarningSec ?? DEFAULTS.crossChainSkewWarningSec;
  if (timestampSkewSec > crossChainSkewWarningSec) {
    warnings.push(reserveInfoWarning(
      "xdai-cross-chain-timestamp-skew",
      `Ethereum/Gnosis finalized block timestamps differ by ${timestampSkewSec}s`,
    ));
  }
  const shortfallThreshold = params.coverageShortfallWarningRatio ?? DEFAULTS.coverageShortfallWarningRatio;
  if (coverageRatio < shortfallThreshold) {
    warnings.push(reserveDegradedWarning(
      "xdai-reserve-undercollateralized",
      `Measured USDS collateral covers ${(coverageRatio * 100).toFixed(2)}% of bridge-minted xDAI liability`,
    ));
  } else if (coverageRatio < 1) {
    warnings.push(reserveInfoWarning(
      "xdai-coverage-near-shortfall",
      `Measured USDS collateral covers ${(coverageRatio * 100).toFixed(2)}% of bridge-minted xDAI liability`,
    ));
  }
  const surplusWarningRatio = params.surplusWarningRatio ?? DEFAULTS.surplusWarningRatio;
  const maxSurplusRatio = params.maxSurplusRatio ?? DEFAULTS.maxSurplusRatio;
  if (coverageRatio > maxSurplusRatio) {
    warnings.push(reserveDegradedWarning(
      "xdai-implausible-surplus",
      `Measured collateralization is ${(coverageRatio * 100).toFixed(2)}%, above the reviewed ${maxSurplusRatio * 100}% surplus bound`,
    ));
  } else if (coverageRatio > surplusWarningRatio) {
    warnings.push(reserveInfoWarning(
      "xdai-large-surplus",
      `Measured collateralization is ${(coverageRatio * 100).toFixed(2)}%`,
    ));
  }
  const legacyWarningPct = params.legacyWarningPct ?? DEFAULTS.legacyWarningPct;
  const legacyMaterialityPct = params.legacyMaterialityPct ?? DEFAULTS.legacyMaterialityPct;
  if (legacyPct >= legacyMaterialityPct) {
    throw new Error(`${ADAPTER_KEY}: material legacy DAI/sDAI balance (${legacyPct.toFixed(4)}%) requires reviewed mapping`);
  }
  if (legacyPct >= legacyWarningPct) {
    warnings.push(reserveInfoWarning(
      "xdai-legacy-balance",
      `Legacy DAI/sDAI balances are ${legacyPct.toFixed(4)}% of measured bridge-held assets`,
    ));
  }
  const maxWithdrawDivergenceLimit = params.maxWithdrawDivergencePct ?? DEFAULTS.maxWithdrawDivergencePct;
  if (maxWithdrawDivergencePct > maxWithdrawDivergenceLimit) {
    warnings.push(reserveDegradedWarning(
      "xdai-susds-withdraw-diagnostic-divergence",
      `sUSDS maxWithdraw differs from convertToAssets value by ${maxWithdrawDivergencePct.toFixed(2)}%`,
    ));
  }

  const collateralUsd = decimalNumberFromBigInt(collateral, 18);
  const outstandingUsd = decimalNumberFromBigInt(observation.outstanding, 18);
  const observedAtSec = Math.min(observation.ethereumBlock.timestamp, observation.gnosisBlock.timestamp);
  const reviewedAtSec = Math.floor(Date.now() / 1000);
  const sourceSha256 = sha256Hex(stableJsonStringifyV1({
    ...observation,
    ...Object.fromEntries(Object.entries(observation).filter(([, value]) => typeof value === "bigint").map(([key, value]) => [key, String(value)])),
  }));
  const foreignRef = `ethereum:${params.foreignBridgeAddress.toLowerCase()}`;
  const homeRef = `gnosis:${params.homeBridgeAddress.toLowerCase()}`;
  const usdsRef = `ethereum:${params.usdsAddress.toLowerCase()}`;
  const susdsRef = `ethereum:${params.susdsAddress.toLowerCase()}`;
  const rewardRef = `gnosis:${params.blockRewardAddress.toLowerCase()}`;
  const reserveObservation = ReserveObservationEnvelopeSchema.parse({
    kind: "onchain-observation", scopeId: "xdai-bridge-accounting", liabilityBookKey: "gnosis-native-bridge-issued",
    deploymentRefs: [foreignRef, homeRef, usdsRef, susdsRef, rewardRef], reviewer: "xdai-bridge-producer", confidence: "verified",
    sources: [foreignRef, homeRef, usdsRef, susdsRef, rewardRef].map(ref => ({
      url: `https://${ref.startsWith("ethereum:") ? "etherscan.io" : "gnosisscan.io"}/address/${ref.split(":")[1]}`,
      accessedAtSec: reviewedAtSec, sha256: sourceSha256,
    })),
    reviewedAtSec, observedAtSec,
    expiresAtSec: reviewedAtSec + V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.onchainObservationMaxAgeSec,
    sourceGeneration: `xdai-bridge:${observation.ethereumBlock.hash}:${observation.gnosisBlock.hash}`,
    sourceSha256, completeness: "partial",
    obligations: [
      { key: "bridge-minted-minus-burnt", disposition: "included", reason: "Pinned Home Bridge counters" },
      ...["pending-burns", "pending-mints", "non-bridge-native-issuance", "fees", "interest"].map(key => ({
        key, disposition: "unresolved", reason: "Not a complete economic liability census",
      })),
    ],
    blocks: [[ETHEREUM_CHAIN, observation.ethereumBlock], [GNOSIS_CHAIN, observation.gnosisBlock]].map(([chain, block]) => {
      const header = block as XdaiBridgeBlock;
      return { chain, number: header.number, hash: header.hash, timestamp: header.timestamp, finality: header.finalityTag };
    }),
    quantities: [
      { key: "liquid-usds", deploymentRef: usdsRef, selector: encodeAddressCallData(SELECTORS.balanceOf, params.foreignBridgeAddress), rawAmount: observation.liquidUsds.toString(), decimals: 18 },
      { key: "susds-shares", deploymentRef: susdsRef, selector: encodeAddressCallData(SELECTORS.balanceOf, params.foreignBridgeAddress), rawAmount: observation.susdsShares.toString(), decimals: 18 },
      { key: "susds-assets", deploymentRef: susdsRef, selector: `${SELECTORS.convertToAssets}${encodeUint256(observation.susdsShares)}`, rawAmount: observation.susdsAssets.toString(), decimals: 18 },
      { key: "bridge-minted", deploymentRef: rewardRef, selector: encodeAddressCallData(SELECTORS.mintedTotallyByBridge, params.homeBridgeAddress), rawAmount: observation.minted.toString(), decimals: 18 },
      { key: "bridge-burnt", deploymentRef: homeRef, selector: SELECTORS.totalBurntCoins, rawAmount: observation.burnt.toString(), decimals: 18 },
    ],
    ratio: { numerator: collateral.toString(), denominator: observation.outstanding.toString(), unitBasis: "raw-18-decimal-bridge-token-units" },
  });
  return {
    slices,
    warnings,
    metadata: {
      freshnessMode: "not-applicable",
      totalReserveUsd: collateralUsd,
      supplyUsd: outstandingUsd,
      collateralizationRatio: coverageRatio,
      reserveObservation,
      details: {
        finalityTag: observation.ethereumBlock.finalityTag,
        ethereumBlock: observation.ethereumBlock,
        gnosisBlock: observation.gnosisBlock,
        crossChainTimestampSkewSec: timestampSkewSec,
        liquidUsdsRaw: observation.liquidUsds.toString(),
        susdsSharesRaw: observation.susdsShares.toString(),
        susdsAssetsRaw: observation.susdsAssets.toString(),
        susdsMaxWithdrawRaw: observation.susdsMaxWithdraw.toString(),
        investedUsdsRaw: observation.investedUsds.toString(),
        interestEnabled: observation.interestEnabled,
        legacyDaiRaw: observation.legacyDai.toString(),
        legacySdaiRaw: observation.legacySdai.toString(),
        legacyExposurePct: legacyPct,
        bridgeMintedMinusBurntRaw: observation.outstanding.toString(),
        collateralRaw: collateral.toString(),
        collateralUsd,
        outstandingUsd,
        maxWithdrawDivergencePct,
        redemptionTelemetry: "omitted-v1",
      },
    },
  };
}

function readParams(config: LiveReservesConfig): XdaiBridgeParams {
  return parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
}

export async function fetchXdaiBridgeReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  if (config.inputs.primary.kind !== "onchain-evm") {
    throw new Error(`${ADAPTER_KEY} adapter requires an onchain-evm primary input`);
  }
  const params = readParams(config);
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const deadlineMs = Date.now() + DEFAULTS.attemptBudgetMs;
  const [ethereumAnchor, gnosisAnchor] = await Promise.all([
    readFinalizedBlock(ETHEREUM_CHAIN, params, signal, ctx, deadlineMs, nowSec),
    readFinalizedBlock(GNOSIS_CHAIN, params, signal, ctx, deadlineMs, nowSec),
  ]);
  const maxCrossChainSkewSec = Math.min(
    params.maxCrossChainSkewSec ?? DEFAULTS.maxCrossChainSkewSec,
    V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserveScope.crossChainObservationMaxSkewSec,
  );
  const [ethereumBlock, gnosisBlock] = await alignFinalizedBlocks(
    ethereumAnchor,
    gnosisAnchor,
    maxCrossChainSkewSec,
    params,
    signal,
    ctx,
    deadlineMs,
  );
  const timestampSkewSec = Math.abs(ethereumBlock.timestamp - gnosisBlock.timestamp);
  if (timestampSkewSec > maxCrossChainSkewSec) {
    throw new Error(`${ADAPTER_KEY}: cross-chain finalized block timestamp skew ${timestampSkewSec}s exceeds ${maxCrossChainSkewSec}s`);
  }
  const recentPin = (chainId: string, header: XdaiBridgeBlock, finalized: XdaiBridgeBlock): RecentFinalizedRpcPin | undefined =>
    finalized.finalityTag === "finalized" ? { chainId, header, finalized,
      observedAtSec: nowSec, maxAgeSec: params.maxBlockAgeSec ?? DEFAULTS.maxBlockAgeSec,
    } : undefined;
  const ethereumPin = recentPin(ETHEREUM_CHAIN, ethereumBlock, ethereumAnchor);
  const gnosisPin = recentPin(GNOSIS_CHAIN, gnosisBlock, gnosisAnchor);

  const [ethereum, gnosis] = await Promise.all([
    executeEvmObservationPlan({
      adapterKey: `${ADAPTER_KEY}:${ETHEREUM_CHAIN}`,
      fields: ethereumFields(params),
      anchor: {
        observe: async () => ethereumBlock,
        metadata: (block) => ({ ethereumBlock: block }),
      },
      read: (calls, block) => pinnedMulticallReader(
        ETHEREUM_CHAIN, block, params, signal, ctx, deadlineMs, ethereumPin,
      )(calls),
    }),
    executeEvmObservationPlan({
      adapterKey: `${ADAPTER_KEY}:${GNOSIS_CHAIN}`,
      fields: gnosisFields(params),
      anchor: {
        observe: async () => gnosisBlock,
        metadata: (block) => ({ gnosisBlock: block }),
      },
      read: (calls, block) => pinnedMulticallReader(
        GNOSIS_CHAIN, block, params, signal, ctx, deadlineMs, gnosisPin,
      )(calls),
    }),
  ]);
  const foreignBridgeOtherSide = await readForeignBridgeOtherSide(params, ethereumBlock, signal, ctx, deadlineMs, ethereumPin);
  const storageIdentityError = expectedAddress(
    foreignBridgeOtherSide,
    params.homeBridgeAddress,
    "foreign bridge storage wiring",
  );
  if (storageIdentityError) throw new Error(`${ADAPTER_KEY}: ${storageIdentityError}`);

  // ERC-4626 conversion must use the exact shares read in the same pinned
  // Ethereum snapshot. A second tiny multicall keeps the argument dynamic
  // without falling back to a latest-state call.
  const susdsShares = ethereum.values["susds-balance"];
  const conversion = await executeEvmObservationPlan({
    adapterKey: `${ADAPTER_KEY}:${ETHEREUM_CHAIN}:susds-conversion`,
    fields: [uint256Observation({
      label: "susds-convertToAssets",
      contract: params.susdsAddress,
      data: `${SELECTORS.convertToAssets}${encodeUint256(susdsShares)}`,
      allowFailure: true,
      verify: (value) => susdsShares > 0n && value === 0n
        ? "sUSDS convertToAssets() returned zero for nonzero shares"
        : null,
    })] as const,
    anchor: { observe: async () => ethereumBlock },
    read: (calls, block) => pinnedMulticallReader(
      ETHEREUM_CHAIN, block, params, signal, ctx, deadlineMs, ethereumPin,
    )(calls),
  });

  const minted = gnosis.values.mintedTotallyByBridge;
  const burnt = gnosis.values.totalBurntCoins;
  if (burnt > minted) throw new Error(`${ADAPTER_KEY}: burnt xDAI exceeds minted xDAI`);
  const observation: XdaiBridgeObservation = {
    ethereumBlock,
    gnosisBlock,
    liquidUsds: ethereum.values["usds-balance"],
    susdsShares,
    susdsAssets: conversion.values["susds-convertToAssets"],
    susdsMaxWithdraw: ethereum.values["susds-maxWithdraw"],
    investedUsds: ethereum.values["foreign-investedAmount"],
    interestEnabled: ethereum.values["foreign-interestEnabled"],
    legacyDai: ethereum.values["dai-balance"],
    legacySdai: ethereum.values["sdai-balance"],
    outstanding: minted - burnt,
    minted,
    burnt,
  };
  await Promise.all([
    recheckBlockHash(ETHEREUM_CHAIN, ethereumBlock, params, signal, ctx, deadlineMs),
    recheckBlockHash(GNOSIS_CHAIN, gnosisBlock, params, signal, ctx, deadlineMs),
  ]);
  return adaptXdaiBridgeResponse(observation, params);
}
