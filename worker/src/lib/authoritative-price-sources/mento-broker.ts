import { decodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, type ParseAbi } from "viem/utils";
import { decodeMentoPoolExchange, MENTO_POOL_SPREAD_FIXIDITY_SCALE } from "@shared/lib/mento-contracts";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { isMentoMarketClosed, resolveMentoFxMarketReopen } from "@shared/lib/reference-market-hours";
import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "@shared/lib/status-thresholds";
import type { PeggedAsset } from "../pegged-asset";
import { CIRCUIT_SOURCE } from "../constants";
import { fetchEvmBlockHeaderAtTag, fetchEvmBlockHeader, fetchEvmMulticall3Aggregate3AtBlock } from "../evm-rpc";
import { throwIfAborted } from "../abort";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import { buildPriceValidationContext, getFreshReferencePriceForContext } from "../price-validation";
import { protocolParProvider } from "./protocol-par";
import { classifyPrimaryDepegTrust } from "../depeg-trust-policy";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { resolveTrustedOverrideParent, selectOldestObservedClock, type CurrentPriceOverride, type LivePriceContext, type PriceSourceProvider } from "./helpers";

const BROKER = "0x777a8255ca72412f0d706dc03c9d1987306b4cad";
const MANAGER = "0x22d9db95e6ae61c104a7b6f6c78d7993b94ec901";
const USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const RESERVE = "0x9380fa34fd9e4fd14c06305fd7b6199089ed4eb9";
const ORACLE = "0xefb84935239dacdecf7c5ba76d8de40b077b7b33";
const BREAKER = "0x303ed1df62fa067659b586ebee8de0ece824ab39";
const UNIT = 10n ** 18n;
const MAX_BLOCK_AGE_SEC = 5 * 60;
const MENTO_REOPEN_PROBE_WINDOW_SEC = 20 * 60;
const ROUTES: Record<string, { token: string; exchange: string; feed: string; depth: bigint }> = {
  "audm-mento": { token: "0x7175504c455076f15c04a2f90a8e352281f492f9", exchange: "0xd580d237231109e6a96d67d82450611c610a805a26660c90281bdc0cd04a95c7", feed: "0x646bd504c3864ea5b8a6b6d25743721f61864a07", depth: 1_000n * UNIT },
  "cadm-mento": { token: "0xff4ab19391af240c311c54200a492233052b6325", exchange: "0x517ccc3bcab9f35e2e24143a0c1809068efc649f740846cfb6a1c5703735c1ee", feed: "0x20869cf54ead821c45dfb2ab0c23d2e10fbb65a4", depth: 1_000n * UNIT },
  "copm-mento": { token: "0x8a567e2ae79ca692bd748ab832081c45de4041ea", exchange: "0x1c9378bd0973ff313a599d3effc654ba759f8ccca655ab6d6ce5bd39a212943b", feed: "0x0196d1f4fda21fa442e53eaf18bf31282f6139f1", depth: 1_000_000n * UNIT },
  "xofm-mento": { token: "0x73f93dcc49cb8a239e2032663e9475dd5ef29a08", exchange: "0xc9664df358594c5eaf2f410ab371e2deb8b532ca26162d2bc36d99b8d174567b", feed: "0x43620310c2feadbfecfd71b5a93e6e28946d64a5", depth: 1_000_000n * UNIT },
  "zarm-mento": { token: "0x4c35853a3b4e647fd266f4de678dcc8fec410bf6", exchange: "0x4206e101b13bf29e40b2bfed4cf167271c41677720f2ee786ac1bf5efac101cb", feed: "0x17ef04af0c52465694a841552fc2415169b1114c", depth: 1_000n * UNIT },
};
const CONFIG = parseAbiParameters("uint32,uint32,int48,int48,int48,uint8");
/** Celo USDm row this route multiplies its sell quote by. */
const MENTO_BROKER_PARENT_ID = "cusd-celo";
const STATE = parseAbiParameters("uint32,uint32,int48,int48,int48");
export async function fetchMentoBrokerPrice(id: string, context: LivePriceContext, signal?: AbortSignal): Promise<CurrentPriceOverride | null> {
  const reject = (reason: string): null => { context.lastRejectionReason = `mento-broker:${reason}`; return null; };
  const route = Object.prototype.hasOwnProperty.call(ROUTES, id) ? ROUTES[id] : undefined;
  if (!route) return reject("unsupported-asset");
  const marketNow = Math.floor(Date.now() / 1000);
  if (isMentoMarketClosed(marketNow)) {
    const reopenAt = resolveMentoFxMarketReopen(marketNow);
    // Skip doomed Celo RPCs during MarketHoursBreaker closures, preserving reopen probing.
    if (reopenAt == null || reopenAt - marketNow > MENTO_REOPEN_PROBE_WINDOW_SEC) {
      return reject("market-closed");
    }
  }
  if (protocolParProvider.matches(id) && getFreshReferencePriceForContext(
    buildPriceValidationContext({ stablecoinId: id }), context.validationReferences, marketNow,
  ) == null) return reject("fx-unavailable");
  const parent = resolveTrustedOverrideParent(context, MENTO_BROKER_PARENT_ID, () => "Mento Broker: trusted USDm unavailable", { allowFreshReplaySafeSingleSourceParent: true });
  if (!parent) return reject("parent-unavailable");
  const parentAge = Math.floor(Date.now() / 1000) - parent.trustedParent.observedAt;
  const maxObservationAgeSec = getPricingSourceRegistryEntry("mento-broker")?.maxTrustedAgeSec;
  if (parentAge < 0 || maxObservationAgeSec == null || parentAge >= maxObservationAgeSec) return reject("parent-age");
  // Leave room for the public fallback inside the candidate deadline.
  const options = { signal, chainRpcs: context.chainRpcs, extraRpcUrls: getPublicFallbackRpcUrls("celo"), timeoutMs: 1_000, maxRetries: 0, rpcAffinity: {} };
  throwIfAborted(signal);
  const head = await fetchEvmBlockHeaderAtTag("celo", "latest", options);
  throwIfAborted(signal);
  const now = Math.floor(Date.now() / 1000);
  if (!head) return reject("block-age-unavailable");
  const block = head.number;
  if (head.timestamp > now + STATUS_ALLOWED_FUTURE_SKEW_SEC) return reject("block-age-future");
  if (now - head.timestamp >= MAX_BLOCK_AGE_SEC) return reject("block-age-stale");
  const call = (label: string, target: string, signature: string, args: readonly unknown[] = []) => ({ label, target,
    callData: encodeFunctionData({ abi: parseAbi([signature]) as ParseAbi<readonly string[]>, functionName: signature.match(/function (\w+)/)![1], args }) });
  const calls = [
    call("provider", BROKER, "function isExchangeProvider(address) view returns(bool)", [MANAGER]),
    call("reserve", BROKER, "function reserve() view returns(address)"),
    call("managerBroker", MANAGER, "function broker() view returns(address)"),
    call("oracle", MANAGER, "function sortedOracles() view returns(address)"),
    call("breaker", MANAGER, "function breakerBox() view returns(address)"),
    call("pool", MANAGER, "function getPoolExchange(bytes32) view returns(bytes)", [route.exchange]),
    call("mode", BREAKER, "function getRateFeedTradingMode(address) view returns(uint8)", [route.feed]),
    call("oracleTime", ORACLE, "function medianTimestamp(address) view returns(uint256)", [route.feed]),
    call("oracleCount", ORACLE, "function numRates(address) view returns(uint256)", [route.feed]),
    call("expired", ORACLE, "function isOldestReportExpired(address) view returns(bool,address)", [route.feed]),
    call("inputBroker", route.token, "function broker() view returns(address)"),
    call("outputMinter", USDM, "function isMinter(address) view returns(bool)", [BROKER]),
  ];
  for (const [label, target] of [["input", route.token], ["output", USDM], ["broker", BROKER], ["manager", MANAGER]]) {
    calls.push(call(`${label}Implementation`, target, "function _getImplementation() view returns(address)"));
  }
  for (const [label, token] of [["input", route.token], ["output", USDM]]) {
    const limitId = `0x${(BigInt(route.exchange) ^ BigInt(token)).toString(16).padStart(64, "0")}`;
    calls.push(call(`${label}Stable`, RESERVE, "function isStableAsset(address) view returns(bool)", [token]),
      call(`${label}Decimals`, token, "function decimals() view returns(uint8)"),
      call(`${label}Limits`, BROKER, "function tradingLimitsConfig(bytes32) view returns(uint32,uint32,int48,int48,int48,uint8)", [limitId]),
      call(`${label}State`, BROKER, "function tradingLimitsState(bytes32) view returns(uint32,uint32,int48,int48,int48)", [limitId]));
  }
  for (const [label, amount] of [["small", UNIT], ["depth", route.depth]] as const) calls.push(call(label, BROKER,
    "function getAmountOut(address,bytes32,address,address,uint256) view returns(uint256)", [MANAGER, route.exchange, route.token, USDM, amount]));
  const rows = await fetchEvmMulticall3Aggregate3AtBlock("celo", calls, block, { ...options, stateBlockHash: head.hash });
  throwIfAborted(signal);
  if (!rows) return reject(`state-rpc-null:block-${block}`);
  if (rows.length !== calls.length || rows.some((r, i) => r.label !== calls[i].label)) {
    return reject(`state-batch-shape:block-${block}`);
  }
  const failedCall = rows.findIndex((r) => !r.success);
  if (failedCall >= 0) return reject(`state-subcall-${calls[failedCall].label}:block-${block}`);
  const closing = await fetchEvmBlockHeader("celo", block, options);
  throwIfAborted(signal);
  if (closing?.hash !== head.hash) return reject("canonical-check");
  const values = new Map(rows.map((r) => [r.label, r.returnData]));
  const raw = (label: string) => values.get(label)!;
  try {
    const uint = (label: string) => decodeAbiParameters(parseAbiParameters("uint256"), raw(label))[0];
    const address = (label: string) => decodeAbiParameters(parseAbiParameters("address"), raw(label))[0].toLowerCase();
    const bool = (label: string) => decodeAbiParameters(parseAbiParameters("bool"), raw(label))[0];
    if (address("reserve") !== RESERVE || address("managerBroker") !== BROKER || address("inputBroker") !== BROKER ||
      address("oracle") !== ORACLE || address("breaker") !== BREAKER || !bool("provider") || !bool("outputMinter") ||
      !bool("inputStable") || !bool("outputStable") || uint("inputDecimals") !== 18n || uint("outputDecimals") !== 18n) return reject("identity-permissions");
    // Reviewed V2 input burn role and standard V3 USDm mint/transfer semantics; upgrades require review.
    if (address("inputImplementation") !== "0x434563b0604be100f04b7ae485bcafe3c9d8850e" ||
      address("outputImplementation") !== "0x815795c30d0758a297b08cd4e0643620c974c318" ||
      address("brokerImplementation") !== "0x1b78f6acd05e7bcb00f74863bfd8a7c264143e37" ||
      address("managerImplementation") !== "0xc016174b60519bdc24433d4ed2cff6c1efac7881") return reject("implementation");
    const pool = decodeMentoPoolExchange(raw("pool"));
    const oracleTime = Number(uint("oracleTime"));
    if (pool.config.spread * 10_000n > 200n * MENTO_POOL_SPREAD_FIXIDITY_SCALE) return reject("spread");
    if (pool.asset0.toLowerCase() !== USDM || pool.asset1.toLowerCase() !== route.token || pool.config.referenceRateFeedID.toLowerCase() !== route.feed ||
      pool.config.referenceRateResetFrequency !== 360n || pool.config.minimumReports < 1n || uint("oracleCount") < pool.config.minimumReports ||
      uint("mode") !== 0n || decodeAbiParameters(parseAbiParameters("bool,address"), raw("expired"))[0] ||
      oracleTime > head.timestamp || head.timestamp - oracleTime >= 360) return reject("oracle-state");
    const small = uint("small"), depth = uint("depth");
    if (small <= 0n || depth <= 0n || depth * UNIT * 100n < small * route.depth * 95n || depth * UNIT * 100n > small * route.depth * 105n) return reject("quote-depth");
    for (const [label, amounts] of [["input", [UNIT, route.depth]], ["output", [-small, -depth]]] as const) {
      const config = decodeAbiParameters(CONFIG, raw(`${label}Limits`));
      const state = decodeAbiParameters(STATE, raw(`${label}State`));
      // MGP-18 reviewed global-only configuration. Other configurations fail closed.
      if (config[5] !== 4 || config[0] !== 0 || config[1] !== 0 || config[2] !== 0 || config[3] !== 0 || config[4] <= 0) return reject("limit-config");
      for (const amount of amounts) {
        const delta = amount / UNIT || (amount > 0n ? 1n : -1n);
        if (delta < -(1n << 47n) || delta > (1n << 47n) - 1n) return reject("trading-limits");
        const flow = BigInt(state[4]) + delta;
        if (flow > BigInt(config[4]) || flow < -BigInt(config[4]) || flow < -(1n << 47n) || flow > (1n << 47n) - 1n) return reject("trading-limits");
      }
    }
    const { observedAt, observedAtMode } = selectOldestObservedClock([
      { observedAt: head.timestamp, observedAtMode: "upstream" },
      { observedAt: oracleTime, observedAtMode: "upstream" },
      parent.trustedParent,
    ]);
    const age = Math.floor(Date.now() / 1000) - observedAt;
    if (age < 0 || age >= maxObservationAgeSec) return reject("dependency-age");
    const exitPriceUsd = Number(small) / Number(UNIT) * parent.trustedParent.price;
    if (!Number.isFinite(exitPriceUsd) || exitPriceUsd <= 0) return reject("price-invalid");
    return {
      price: exitPriceUsd, source: "mento-broker", confidence: "fallback", observedAt, observedAtMode,
      metadata: {
        inheritedFrom: parent.parentId,
        parentSource: parent.trustedParent.source,
        parentConfidence: parent.trustedParent.confidence,
        parentObservedAt: parent.trustedParent.observedAt,
        parentObservedAtMode: parent.trustedParent.observedAtMode,
        parentReplaySafe: parent.trustedParent.replaySafe,
      },
    };
  } catch { return reject("state-malformed"); }
}
export const mentoBrokerProvider: PriceSourceProvider = {
  source: "mento-broker", liveMissingOnly: true, liveCircuitSource: CIRCUIT_SOURCE.MENTO_BROKER,
  livePriority: 1, liveTimeoutMs: 6_000, matches: (id) => Object.prototype.hasOwnProperty.call(ROUTES, id),
  matchesHistoricalPrices: () => false,
  liveParentByAssetId: Object.fromEntries(Object.keys(ROUTES).map((id) => [id, MENTO_BROKER_PARENT_ID])),
  async fetchLivePrice(asset: PeggedAsset, context: LivePriceContext, signal?: AbortSignal) {
    if (hasPublishableCurrentPrice(asset) && (!protocolParProvider.matches(asset.id) ||
      classifyPrimaryDepegTrust(asset, Math.floor(Date.now() / 1000)) === "authoritative")) return null;
    return fetchMentoBrokerPrice(asset.id, context, signal);
  },
};
