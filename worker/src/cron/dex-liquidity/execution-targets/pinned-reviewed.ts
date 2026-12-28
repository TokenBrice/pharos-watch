import { QUOTER_V2_REVIEWED_RETAINED_POOLS } from "@shared/lib/measured-execution-deployment-policies";
import type { PriceValidationReferences } from "../../../lib/price-validation";
import { getMeasuredTokenReferenceUsdPrice, type DexValuationPrices } from "../../../lib/dex-api-token-pricing";
import type { SourcePoolGraph } from "../types";
import { buildMeasuredExecutionTargetValue } from "../../measured-execution/inventory";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible } from "../../measured-execution/registry";

const EMPTY_SYMBOL_MAP = new Map<string, Map<string, string[]>>();

// Static identity recovery only. Quote-time factory membership, bytecode,
// ordered tokens, decimals and fees remain mandatory; prices are run-local.
const PINNED_REVIEWED_POOLS = [
  ...QUOTER_V2_REVIEWED_RETAINED_POOLS.flatMap((policy) => {
    const deployment = getDexMeasuredExecutionDeployment(policy.adapterProfileId, policy.chain);
    if (deployment?.factoryAddress !== policy.factoryAddress ||
        !isDexMeasuredExecutionDeploymentScoreEligible(policy.adapterProfileId, policy.chain)) return [];
    return policy.inputAssetIds.map((stablecoinId) => {
      const inputIndex = policy.poolTokens.findIndex((token) => token.trackedAssetId === stablecoinId);
      return { ...policy, stablecoinId, inputIndex, outputIndex: inputIndex === 0 ? 1 : 0 };
    });
  }),
  {
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "xlayer",
    stablecoinId: "satusd-river", poolAddress: "0x849aea45a38e0ee2459be4cec52cb5d73bfc5761", feePips: 3000,
    poolTokens: [
      { address: "0x779ded0c9e1022225f8e0630b35a9b54be713736", symbol: "USDT", decimals: 6, trackedAssetId: "usdt-tether" },
      { address: "0xcef6c74ce218c0e1f48ca2430635d0a65cd3737a", symbol: "SATUSD", decimals: 18, trackedAssetId: "satusd-river" },
    ], inputIndex: 1, outputIndex: 0,
  },
] as const;

export function attachPinnedReviewedExecutionTargets(input: {
  metrics: Map<string, SourcePoolGraph>;
  stablecoinPriceById: DexValuationPrices;
  chainAddressToId: Map<string, string>;
  validationReferences?: PriceValidationReferences;
  capturedAt: number;
}): void {
  for (const policy of PINNED_REVIEWED_POOLS) {
    const poolId = `${policy.chain}:${policy.poolAddress}`;
    const pool = input.metrics.get(policy.stablecoinId)?.pools.find((row) =>
      row.poolId.toLowerCase() === poolId && row.chain.toLowerCase() === policy.chain && row.project === policy.protocol);
    if (!pool || pool.extra?.measuredExecutionTarget) continue;
    if (!Number.isFinite(pool.tvlUsd) || pool.tvlUsd <= 0 ||
        pool.extra?.measurement?.synthetic || pool.extra?.measurement?.decayed) continue;
    if (policy.poolTokens.some((token) => input.chainAddressToId.get(`${policy.chain}:${token.address}`) !== token.trackedAssetId)) continue;
    const tokenIn = policy.poolTokens[policy.inputIndex]!;
    const tokenOut = policy.poolTokens[policy.outputIndex]!;
    const inputPrice = getMeasuredTokenReferenceUsdPrice(
      input.capturedAt, tokenIn, policy.chain, input.chainAddressToId, EMPTY_SYMBOL_MAP, input.validationReferences, input.stablecoinPriceById,
    );
    const outputPrice = getMeasuredTokenReferenceUsdPrice(
      input.capturedAt, tokenOut, policy.chain, input.chainAddressToId, EMPTY_SYMBOL_MAP, input.validationReferences, input.stablecoinPriceById,
    );
    if (!inputPrice || !outputPrice || !Number.isFinite(inputPrice) || !Number.isFinite(outputPrice) || inputPrice <= 0 || outputPrice <= 0) continue;
    const target = buildMeasuredExecutionTargetValue({
      adapterProfileId: policy.adapterProfileId, stablecoinId: policy.stablecoinId,
      chain: policy.chain, protocol: policy.protocol, poolId,
      poolTokenAddresses: policy.poolTokens.map((token) => token.address),
      ...(policy.feePips != null ? { feePips: policy.feePips } : {}),
      tokenIn: { ...tokenIn, referencePriceUsd: inputPrice },
      tokenOut: { ...tokenOut, referencePriceUsd: outputPrice },
      retainedTvlUsd: pool.tvlUsd, retainedPoolPriceUsd: inputPrice, capturedAt: input.capturedAt,
    }, { tokenIn: input.stablecoinPriceById, tokenOut: input.stablecoinPriceById });
    pool.extra = { ...pool.extra, measuredExecutionTarget: target, measuredExecutionPhysicalPoolId: poolId };
  }
}
