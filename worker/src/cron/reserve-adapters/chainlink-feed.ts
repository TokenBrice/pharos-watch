import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { requireChainlinkLatestRoundData } from "../../lib/chainlink-round-data";
import { decodeUint256Word } from "../../lib/evm-abi-codec";
import type { EvmMulticall3Result } from "../../lib/evm-rpc";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR } from "../../lib/evm-selectors";
import { multicallResultOrNull } from "./erc4626";
import { validateDecimals } from "./slice-math";

export function chainlinkFeedCalls(contract: string) {
  return [
    { label: "feed-decimals", contract, data: DECIMALS_SELECTOR },
    { label: "feed-latest-round-data", contract, data: LATEST_ROUND_DATA_SELECTOR },
  ];
}

export function parseChainlinkFeed(
  results: EvmMulticall3Result[] | null,
  adapter: "chainlink-nav" | "chainlink-por",
  now: number,
  maxOracleAgeSec: number,
) {
  const source = adapter === "chainlink-nav" ? "oracle" : "feed";
  const raw = decodeUint256Word(multicallResultOrNull(results, "feed-decimals"));
  if (raw == null) {
    throw new Error(`${adapter}: ${source === "oracle" ? "oracle " : ""}decimals() call failed`);
  }
  const decimals = validateDecimals(raw, `${adapter}: ${source} decimals`);
  const round = multicallResultOrNull(results, "feed-latest-round-data");
  if (round == null) throw new Error(`${adapter}: latestRoundData() call failed`);
  const { roundId, answer, updatedAt } = requireChainlinkLatestRoundData(round, adapter);
  if (updatedAt > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    throw new Error(`${adapter}: ${source} data timestamp is in the future (${updatedAt - now}s)`);
  }
  const ageSec = now - updatedAt;
  if (ageSec > maxOracleAgeSec) {
    throw new Error(`${adapter}: ${source} data is stale (${ageSec}s > ${maxOracleAgeSec}s)`);
  }
  return { decimals, roundId, answer, updatedAt };
}
