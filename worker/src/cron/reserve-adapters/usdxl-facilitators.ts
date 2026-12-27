import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeUint256 } from "../../lib/evm-selectors";
import { decodeAbiWordAt, decodeAddressArrayWord, decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import type { AdapterFn } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
} from "./helpers";
import { multicallResultOrNull } from "./erc4626";

const ADAPTER = "usdxl-facilitators";
const GET_FACILITATORS_LIST_SELECTOR = "0x1ec90f2e";
const GET_FACILITATOR_BUCKET_SELECTOR = "0xaa02f94a";
const UNDERLYING_ASSET_SELECTOR = "0xe6025393";
const GET_AVAILABLE_LIQUIDITY_SELECTOR = "0x9b745aec";
const CAN_SWAP_SELECTOR = "0x10ce0516";
const GET_IS_FROZEN_SELECTOR = "0x236fc8ad";
const GET_IS_SEIZED_SELECTOR = "0x80bc659a";
const GET_GHO_AMOUNT_FOR_BUY_ASSET_SELECTOR = "0xcea46213";
const GSM_QUOTE_UNITS = 1_000n;
const GSM_VERIFIED_SOURCE_URL =
  "https://sourcify.dev/server/v2/contract/999/0xdc6ed7834f8693fc2691e1b70ea0ccec557c8f26?fields=sources,abi,compilation";

function decodeGsmBuyFeeBps(raw: string | null): number | null {
  const exactAsset = decodeUint256Word(decodeAbiWordAt(raw, 0));
  const totalGho = decodeUint256Word(decodeAbiWordAt(raw, 1));
  const grossGho = decodeUint256Word(decodeAbiWordAt(raw, 2));
  const feeGho = decodeUint256Word(decodeAbiWordAt(raw, 3));
  if (
    exactAsset == null || exactAsset === 0n ||
    totalGho == null || grossGho == null || grossGho === 0n ||
    feeGho == null || totalGho < grossGho || totalGho - grossGho !== feeGho
  ) {
    return null;
  }
  const feeBps = Number((feeGho * 1_000_000n) / grossGho) / 100;
  return Number.isFinite(feeBps) && feeBps >= 0 && feeBps <= 10_000 ? feeBps : null;
}

/**
 * USDXL is minted only by registered facilitators, so their bucket levels are
 * the whole supply. The lending bucket is owed by pool borrowers; the module
 * bucket is backed by the USDT0 the module reports it can pay out.
 */
export const fetchUsdxlFacilitatorsReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const { chain } = requireOnchainInput(config.inputs.primary, ADAPTER);
  const params = parseLiveReserveAdapterParams(ADAPTER, config.params);
  const { stabilityModule, loans, rpcUrl, fallbackRpcUrl, tokenAddress } = params;
  const rpc = { chain, signal, rpcUrl, fallbackRpcUrl };
  const roster = [loans.facilitatorAddress, stabilityModule.address, ...params.otherFacilitators];
  const quoteAssetAmount = GSM_QUOTE_UNITS * 10n ** BigInt(stabilityModule.underlyingDecimals);
  const plan = await pinnedBlockPlan({ ...rpc, ctx });
  // One aggregate call, so every value shares a state even on nodes that only serve the head.
  const results = await fetchOnchainMulticall3({
    ...rpc,
    ctx: plan.ctx,
    calls: [
      { label: "supply", contract: tokenAddress, data: TOTAL_SUPPLY_SELECTOR },
      { label: "roster", contract: tokenAddress, data: GET_FACILITATORS_LIST_SELECTOR },
      { label: "underlying", contract: stabilityModule.address, data: UNDERLYING_ASSET_SELECTOR },
      { label: "liquidity", contract: stabilityModule.address, data: GET_AVAILABLE_LIQUIDITY_SELECTOR },
      { label: "canSwap", contract: stabilityModule.address, data: CAN_SWAP_SELECTOR, allowFailure: true },
      { label: "isFrozen", contract: stabilityModule.address, data: GET_IS_FROZEN_SELECTOR, allowFailure: true },
      { label: "isSeized", contract: stabilityModule.address, data: GET_IS_SEIZED_SELECTOR, allowFailure: true },
      {
        label: "buyQuote",
        contract: stabilityModule.address,
        data: `${GET_GHO_AMOUNT_FOR_BUY_ASSET_SELECTOR}${encodeUint256(quoteAssetAmount)}`,
        allowFailure: true,
      },
      ...roster.map((facilitator, index) => ({
        label: `bucket:${index}`,
        contract: tokenAddress,
        data: `${GET_FACILITATOR_BUCKET_SELECTOR}${encodeAddress(facilitator)}`,
      })),
    ],
  });
  const word = (label: string) => multicallResultOrNull(results, label);
  const supply = decodeUint256Word(word("supply"));
  const liquidity = decodeUint256Word(word("liquidity"));
  // getFacilitatorBucket returns (capacity, level).
  const levels = roster.map((_, index) => decodeUint256Word(decodeAbiWordAt(word(`bucket:${index}`), 1)));
  const listed = decodeAddressArrayWord(word("roster"));
  if (!supply || liquidity == null || !listed || levels.some((level) => level == null)) {
    throw new Error(`${ADAPTER}: supply, facilitator or stability module read failed`);
  }
  if (decodeStrictAddressWord(word("underlying")) !== stabilityModule.underlyingAddress.toLowerCase()) {
    throw new Error(`${ADAPTER}: stability module underlying mismatch`);
  }
  // Minting and burning move supply and one bucket together, so buckets above supply contradict it.
  if (levels.reduce<bigint>((sum, level) => sum + level!, 0n) > supply) {
    throw new Error(`${ADAPTER}: facilitator buckets exceed the token supply`);
  }
  const [loansRaw, moduleRaw] = levels as bigint[];
  const liquidityRaw = liquidity * 10n ** BigInt(18 - stabilityModule.underlyingDecimals);
  const coveredRaw = liquidityRaw < moduleRaw! ? liquidityRaw : moduleRaw!;
  const explainedRaw = loansRaw! + coveredRaw;
  const unknownRaw = supply > explainedRaw ? supply - explainedRaw : 0n;
  const toUsd = (raw: bigint) => decimalNumberFromBigInt(raw, 18);
  const supplyUsd = toUsd(supply);
  const liquidityUsd = toUsd(liquidityRaw);
  const unknownExposurePct = (toUsd(unknownRaw) / supplyUsd) * 100;
  const known = new Set(roster.map((address) => address.toLowerCase()));

  const warnings = [];
  if (listed.length !== known.size || listed.some((address) => !known.has(address.toLowerCase()))) {
    warnings.push(reserveDegradedWarning("facilitator-roster-changed", "The registered facilitators differ from the reviewed list"));
  }

  const canSwap = decodeStrictBoolWord(word("canSwap"));
  const isFrozen = decodeStrictBoolWord(word("isFrozen"));
  const isSeized = decodeStrictBoolWord(word("isSeized"));
  const quotedFeeBps = decodeGsmBuyFeeBps(word("buyQuote"));
  let redemptionMetadata: Record<string, unknown> = {};
  if (canSwap != null && isFrozen != null && isSeized != null) {
    const closed = !canSwap || isFrozen || isSeized;
    const routeStatusReason = isSeized
      ? "USDXL stability module is seized on-chain"
      : isFrozen
        ? "USDXL stability module is frozen on-chain"
        : !canSwap
          ? "USDXL stability module canSwap() returned false"
          : undefined;
    redemptionMetadata = buildRedemptionSnapshotMetadata({
      capacityUsd: closed ? 0 : liquidityUsd,
      capacityRatioOfSupply: closed ? 0 : supplyUsd > 0 ? liquidityUsd / supplyUsd : undefined,
      capacityKind: "live-direct",
      freshnessKind: "same-run-onchain",
      sourceTimestamp: plan.observedBlock.timestamp,
      blockNumber: plan.observedBlock.number,
      routeStatus: closed ? "paused" : "open",
      routeStatusSource: "onchain",
      routeObserved: true,
      ...(routeStatusReason ? { routeStatusReason } : {}),
      holderEligibility: "any-holder",
      settlementDelaySec: 0,
      ...(quotedFeeBps != null ? { feeBps: quotedFeeBps } : {}),
      outputAssetKeys: [stabilityModule.coinId],
      sourceUrls: [GSM_VERIFIED_SOURCE_URL],
    });
  } else {
    warnings.push(
      reserveInfoWarning(
        "usdxl-redemption-status-unavailable",
        "USDXL stability module canSwap/frozen/seized reads were unavailable; redemption telemetry omitted",
      ),
    );
  }

  return {
    ...(canSwap === false || isFrozen || isSeized || liquidity === 0n ? { redemptionHoldBlocked: true } : {}),
    slices: slicesFromValues([
      {
        sourceKey: `${ADAPTER}:stability-module`, name: stabilityModule.name, value: toUsd(coveredRaw), risk: stabilityModule.risk,
        coinId: stabilityModule.coinId, depType: stabilityModule.depType, assetClass: "protocol-position" as const,
        issuerOrObligor: stabilityModule.issuerOrObligor,
      },
      {
        sourceKey: `${ADAPTER}:loans`, name: loans.name, value: toUsd(loansRaw!), risk: loans.risk,
        assetClass: "protocol-position" as const, issuerOrObligor: loans.issuerOrObligor,
      },
      ...(unknownRaw > 0n ? [{
        sourceKey: `${ADAPTER}:unknown`, name: "Supply without a matched facilitator", value: toUsd(unknownRaw), risk: "very-high" as const,
      }] : []),
    ].filter(({ value }) => value > 0)),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "usdxl-onchain-facilitators" }),
      facilitatorCount: listed.length,
      supplyUsd,
      totalReserveUsd: supplyUsd,
      unknownExposurePct,
      observedBlock: plan.observedBlock,
      ...redemptionMetadata,
    },
  };
};
