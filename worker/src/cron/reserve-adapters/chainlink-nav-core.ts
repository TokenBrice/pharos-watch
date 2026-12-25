import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import {
  DECIMALS_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
  encodeBalanceOfCallData,
} from "../../lib/evm-selectors";
import type { AdapterFn, AdapterResult } from "./types";
import { chainlinkFeedCalls, parseChainlinkFeed } from "./chainlink-feed";
import {
  decimalStringFromBigInt,
  fetchOnchainMulticall3,
  freshnessMetadataFromTimestamp,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
} from "./helpers";
import { buildDocumentedRedemptionTelemetry } from "./redemption";
import { decodeUint256Word } from "../../lib/evm-abi-codec";
import { multicallResultOrNull } from "./erc4626";
import { compositionPctFromRaw, validateDecimals } from "./slice-math";
import { chainlinkNavMaxOracleAgeSec } from "../../lib/chainlink-nav-freshness";

export type ChainlinkNavParams = LiveReserveAdapterParamsByKey["chainlink-nav"];

export interface ChainlinkNavData {
  navPerToken: bigint;
  navDecimals: number;
  totalSupply: bigint;
  tokenDecimals: number;
  roundId: bigint;
  updatedAt: number;
  oracleTimestampSource?: "oracle-round" | "unavailable";
  /** Deployment whose contract supply is read; the datum is chain-scoped. */
  chain?: string;
  tokenAddress?: string;
  /** Raw token total per `params.declaredHoldings` row, in the same order. */
  declaredHoldingsRaw?: readonly bigint[];
}

function decodeDecimalsResult(raw: bigint | null, source: string): number {
  if (raw == null) {
    throw new Error(`chainlink-nav: ${source} decimals() call failed`);
  }
  try {
    return validateDecimals(raw, `chainlink-nav: ${source} decimals`);
  } catch {
    throw new Error(`chainlink-nav: ${source} decimals out of range (${raw})`);
  }
}

/** NAV portfolio with each declared stablecoin holding split out at par. */
function navSlices(data: ChainlinkNavData, params: ChainlinkNavParams): AdapterResult["slices"] {
  const navSlice = {
    ...(params.sourceKey ? { sourceKey: params.sourceKey } : {}),
    name: params.assetLabel,
    pct: 100,
    risk: params.assetRisk,
  };
  if (!params.declaredHoldings) return [navSlice];
  const scale = 10n ** 18n;
  const total = data.navPerToken * data.totalSupply * scale / 10n ** BigInt(data.navDecimals + data.tokenDecimals);
  const holdings = params.declaredHoldings.map((holding, index) => {
    const raw = data.declaredHoldingsRaw?.[index];
    if (raw == null) throw new Error(`chainlink-nav: ${holding.sourceKey} balance is unavailable`);
    return { holding, value: raw * scale / 10n ** BigInt(holding.decimals) };
  });
  const remainder = holdings.reduce((left, { value }) => left - value, total);
  if (remainder <= 0n) throw new Error("chainlink-nav: declared holdings are not below the NAV portfolio value");
  return [
    { ...navSlice, pct: compositionPctFromRaw(remainder, total, "chainlink-nav remainder") },
    // An observed zero balance has no slice; the wallets are still listed in metadata.
    ...holdings.filter(({ value }) => value > 0n).map(({ holding, value }) => ({
      sourceKey: holding.sourceKey,
      name: holding.label,
      pct: compositionPctFromRaw(value, total, holding.sourceKey),
      risk: holding.risk,
      coinId: holding.coinId,
      depType: holding.depType,
    })),
  ];
}

/** Pure transformation from decoded NAV oracle data + params -> AdapterResult. Exported for testing. */
export function adaptChainlinkNavResponse(data: ChainlinkNavData, params: ChainlinkNavParams): AdapterResult {
  if (data.navPerToken <= 0n) {
    throw new Error("chainlink-nav: oracle reported zero or negative NAV per token");
  }

  const oracleTimestampSource = data.oracleTimestampSource ?? (data.roundId === 0n ? "unavailable" : "oracle-round");

  return {
    slices: navSlices(data, params),
    ...(params.navScope === "portfolio"
      ? {
        warnings: [reserveDegradedWarning(
          "nav-portfolio-composition-unverified",
          "NAV values the portfolio but does not verify its composition; dated holdings are required for scoring",
        )],
      }
      : {}),
    metadata: {
      navPerToken: decimalStringFromBigInt(data.navPerToken, data.navDecimals),
      totalSupplyFormatted: decimalStringFromBigInt(data.totalSupply, data.tokenDecimals),
      totalSupplyRaw: data.totalSupply.toString(),
      // The contract read is one deployment, never the token's cross-chain total.
      ...(data.chain ? { totalSupplyChain: data.chain } : {}),
      ...(data.tokenAddress ? { totalSupplyTokenAddress: data.tokenAddress } : {}),
      ...(params.declaredHoldings ? {
        declaredHoldings: params.declaredHoldings.map(({ sourceKey, tokenAddress, decimals, wallets }, index) => ({
          sourceKey, tokenAddress, wallets, amount: decimalStringFromBigInt(data.declaredHoldingsRaw![index]!, decimals),
        })),
      } : {}),
      navDecimals: data.navDecimals,
      tokenDecimals: data.tokenDecimals,
      oracleRoundId: data.roundId.toString(),
      oracleUpdatedAt: data.updatedAt,
      oracleTimestampSource,
      ...freshnessMetadataFromTimestamp(
        data.updatedAt > 0 ? data.updatedAt : null,
        "onchain-oracle-round",
        "chainlink-nav oracle did not expose an update timestamp",
      ),
      redemption: buildDocumentedRedemptionTelemetry(data.updatedAt > 0 ? data.updatedAt : null),
    },
  };
}

/**
 * Shared NAV-read core. Fetches standard AggregatorV3Interface oracle + token
 * data in one Multicall3 batch, validates freshness, and produces an
 * AdapterResult. Used by the `chainlink-nav` and `superstate-liquidity`
 * registry-bound adapters.
 */
export const fetchChainlinkNavCore: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, "chainlink-nav");
  const params = parseLiveReserveAdapterParams("chainlink-nav", config.params);
  const warnings = [];

  // Standard AggregatorV3Interface: decimals() + latestRoundData()
  const feedReads = await fetchOnchainMulticall3({
    calls: [
      { label: "token-decimals", contract: params.tokenAddress, data: DECIMALS_SELECTOR },
      { label: "token-total-supply", contract: params.tokenAddress, data: TOTAL_SUPPLY_SELECTOR },
      ...chainlinkFeedCalls(params.oracleAddress),
      ...(params.declaredHoldings ?? []).flatMap(({ tokenAddress, wallets }, row) => wallets.map((wallet, index) => ({
        label: `holding-${row}-${index}`, contract: tokenAddress, data: encodeBalanceOfCallData(wallet),
      }))),
    ],
    chain: input.chain,
    signal,
    ctx,
    rpcUrl: params.rpcUrl,
    fallbackRpcUrl: params.fallbackRpcUrl,
  });
  const { decimals: navDecimals, answer: navPerToken, roundId, updatedAt } = parseChainlinkFeed(
    feedReads, "chainlink-nav", ctx?.nowSec ?? Math.floor(Date.now() / 1000), chainlinkNavMaxOracleAgeSec(params),
  );
  const rawTokenDecimals = decodeUint256Word(multicallResultOrNull(feedReads, "token-decimals"));
  const rawTotalSupply = decodeUint256Word(multicallResultOrNull(feedReads, "token-total-supply"));
  const tokenDecimals = decodeDecimalsResult(rawTokenDecimals, "token");
  if (rawTotalSupply == null) {
    throw new Error("chainlink-nav: token totalSupply() call failed");
  }

  const declaredHoldingsRaw = params.declaredHoldings?.map(({ sourceKey, wallets }, row) => wallets.reduce((sum, _, index) => {
    const balance = decodeUint256Word(multicallResultOrNull(feedReads, `holding-${row}-${index}`));
    if (balance == null) throw new Error(`chainlink-nav: ${sourceKey} balance call failed`);
    return sum + balance;
  }, 0n));

  const adapted = adaptChainlinkNavResponse(
    {
      navPerToken,
      navDecimals,
      totalSupply: rawTotalSupply,
      tokenDecimals,
      roundId,
      updatedAt,
      oracleTimestampSource: "oracle-round",
      chain: input.chain,
      tokenAddress: params.tokenAddress,
      ...(declaredHoldingsRaw ? { declaredHoldingsRaw } : {}),
    },
    params,
  );
  // The contract supply read is one deployment, never the token's cross-chain
  // total. When the catalog lists other deployments, say the supply perimeter
  // is incomplete instead of publishing the single-chain number as complete.
  const omittedDeploymentChains = Array.from(new Set(
    (coin.contracts ?? [])
      .filter((contract) => contract.chain !== input.chain)
      .map((contract) => contract.chain),
  )).sort();
  if (omittedDeploymentChains.length > 0) {
    adapted.metadata = {
      ...adapted.metadata,
      supplyReadComplete: true,
      supplyCoverageComplete: false,
    };
    warnings.push(reserveInfoWarning(
      "por-supply-chain-omitted",
      `Supply is read from ${input.chain} only; catalog deployments omitted: ${omittedDeploymentChains.join(", ")}`,
    ));
  }
  return warnings.length > 0 ? { ...adapted, warnings: [...(adapted.warnings ?? []), ...warnings] } : adapted;
};
