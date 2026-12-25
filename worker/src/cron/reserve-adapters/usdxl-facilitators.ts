import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { TOTAL_SUPPLY_SELECTOR, encodeAddress } from "../../lib/evm-selectors";
import { decodeAbiWordAt, decodeAddressArrayWord, decodeStrictAddressWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import type { AdapterFn } from "./types";
import {
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  slicesFromValues,
} from "./helpers";
import { multicallResultOrNull } from "./erc4626";

const ADAPTER = "usdxl-facilitators";
const GET_FACILITATORS_LIST_SELECTOR = "0x1ec90f2e";
const GET_FACILITATOR_BUCKET_SELECTOR = "0xaa02f94a";
const UNDERLYING_ASSET_SELECTOR = "0xe6025393";
const GET_AVAILABLE_LIQUIDITY_SELECTOR = "0x9b745aec";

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
  const unknownExposurePct = (toUsd(unknownRaw) / toUsd(supply)) * 100;
  const known = new Set(roster.map((address) => address.toLowerCase()));

  return {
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
    ...(listed.length !== known.size || listed.some((address) => !known.has(address.toLowerCase()))
      ? { warnings: [reserveDegradedWarning("facilitator-roster-changed", "The registered facilitators differ from the reviewed list")] }
      : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "usdxl-onchain-facilitators" }),
      facilitatorCount: listed.length,
      supplyUsd: toUsd(supply),
      totalReserveUsd: toUsd(supply),
      unknownExposurePct,
      observedBlock: plan.observedBlock,
    },
  };
};
