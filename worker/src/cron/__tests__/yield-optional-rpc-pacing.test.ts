import { jsonResponse } from "@shared/test-utils/mock-fetch";
/**
 * B-lane pacing regression coverage: a hot or stalled endpoint must fail over to
 * the alternate URL before any endpoint is retried, and a stalled target may
 * only spend its fair share of the family budget so the remaining inventory is
 * still probed (2026-09-23 incident: Compound's first target consumed the whole
 * 30s family budget on the stalled ethereum endpoint and its keyed alternate was
 * never reached).
 */
import { readFileSync } from "node:fs";
import { URL as NodeUrl } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { evmRpcUrlsForCalls } from "../../lib/evm-rpc";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { COMPOUND_V3_COMETS, HYPERLEND_POOL } from "../../lib/yield-config/family-registry";
import { fetchHiveHbdSavingsSource } from "../yield-sync/sources-optional-hbd";
import { fetchJpmorganJltxxSource } from "../yield-sync/sources-optional-nav";
import { deploymentFor } from "../yield-sync/optional-source-runtime";
import { fetchAaveV3SupplyRates, type AaveV3RateTarget } from "../yield-sync/sources-aave-v3";
import { fetchCompoundV3SupplyRates } from "../yield-sync/sources-compound-v3";

const COMPOUND_GET_UTILIZATION = "0x7eb71131";
const COMPOUND_GET_SUPPLY_RATE = "0xd955759d";
const COMPOUND_BASE_TOKEN = "0xc55dae63";
const ERC20_TOTAL_SUPPLY = "0x18160ddd";
const AAVE_GET_RESERVE_DATA = "0x35ea6a75";
const SECONDS_PER_YEAR = 31_536_000;
const FAMILY_BUDGET_MS = 30_000;

const COMET_BASE_TOKEN_BY_ADDRESS = new Map<string, string>(
  COMPOUND_V3_COMETS.map((comet) => [
    comet.comet.toLowerCase(),
    deploymentFor(comet.stablecoinId, comet.chain)!.address.toLowerCase(),
  ]),
);

const ATOKEN_ADDRESS = "0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c";
const RAY_FIVE_PERCENT = 50_000_000_000_000_000_000_000_000n;

function uint256Word(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function rpcResultHex(value: bigint): string {
  return `0x${uint256Word(value)}`;
}

function buildAaveReserveDataHex(): string {
  const words = Array.from({ length: 9 }, () => "0".repeat(64));
  words[0] = uint256Word(1n << 56n);
  words[2] = uint256Word(RAY_FIVE_PERCENT);
  words[8] = ATOKEN_ADDRESS.slice(2).padStart(64, "0");
  return `0x${words.join("")}`;
}

function decodeAggregate3Calls(hex: string): Array<{ target: string; callData: string }> {
  const body = hex.slice(10); // strip 0x82ad56cb
  const arrayStart = parseInt(body.slice(0, 64), 16) * 2;
  const count = parseInt(body.slice(arrayStart, arrayStart + 64), 16);
  const itemsBase = arrayStart + 64;
  const out: Array<{ target: string; callData: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const relOffset = parseInt(body.slice(itemsBase + i * 64, itemsBase + (i + 1) * 64), 16) * 2;
    const elemStart = itemsBase + relOffset;
    const target = `0x${body.slice(elemStart + 24, elemStart + 64).toLowerCase()}`;
    const dataOffset = parseInt(body.slice(elemStart + 128, elemStart + 192), 16) * 2;
    const dataLen = parseInt(body.slice(elemStart + dataOffset, elemStart + dataOffset + 64), 16);
    const dataHex = body.slice(elemStart + dataOffset + 64, elemStart + dataOffset + 64 + dataLen * 2);
    out.push({ target, callData: `0x${dataHex}` });
  }
  return out;
}

function encodeAggregate3Return(returnDatas: readonly string[]): string {
  const count = returnDatas.length;
  let offsetBytes = count * 32;
  const offsets: string[] = [];
  const tuples: string[] = [];
  for (const raw of returnDatas) {
    offsets.push(uint256Word(BigInt(offsetBytes)));
    const stripped = raw.startsWith("0x") ? raw.slice(2) : raw;
    const byteLen = stripped.length / 2;
    const padded = stripped.padEnd(Math.ceil(stripped.length / 64) * 64, "0");
    const tuple = uint256Word(1n) + uint256Word(64n) + uint256Word(BigInt(byteLen)) + padded;
    tuples.push(tuple);
    offsetBytes += tuple.length / 2;
  }
  return `0x${uint256Word(32n)}${uint256Word(BigInt(count))}${offsets.join("")}${tuples.join("")}`;
}

const headTime = Math.floor(Date.now() / 1000) - 12;
function rpcResponse(
  init: RequestInit | undefined,
  resolve: (callData: string, target?: string) => string,
  timestamp = headTime,
) {
  const { method, params } = JSON.parse(String(init?.body));
  const callData: string | undefined = params?.[0]?.data;
  const target: string | undefined = typeof params?.[0]?.to === "string" ? params[0].to.toLowerCase() : undefined;
  const result = method === "eth_getBlockByNumber"
    ? { number: "0x2a", timestamp: "0x" + timestamp.toString(16), hash: "0x" + "ab".repeat(32) }
    : params[1] === "0x2a" && callData
      ? (callData.startsWith("0x82ad56cb")
        ? encodeAggregate3Return(decodeAggregate3Calls(callData).map((call) => resolve(call.callData, call.target)))
        : resolve(callData, target))
      : null;
  return jsonResponse({ jsonrpc: "2.0", id: 1, result });
}

function installRpcFetchStub(params: {
  hangUrls: readonly string[];
  resolveResult: (callData: string, target?: string) => string;
}): { calls: string[]; callsByUrl: Map<string, number> } {
  const calls: string[] = [];
  const callsByUrl = new Map<string, number>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
    if (params.hangUrls.includes(url)) {
      // A hot endpoint that never answers: only the attempt timeout ends it.
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason ?? new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      });
    }
    return rpcResponse(init, params.resolveResult);
  });
  return { calls, callsByUrl };
}

function makeChainRpcs(chains: readonly string[]): Map<string, ChainRpcConfig> {
  return new Map(chains.map((chain): [string, ChainRpcConfig] => [
    chain,
    makeChainRpcConfig({
      chainId: chain,
      rpcUrls: [`https://rpc.${chain}.example.com`, `https://fallback.${chain}.example.com`],
      explorerUrl: `https://explorer.${chain}.example.com`,
    }),
  ]));
}

/**
 * Drives fake timers until the operation settles, so a test can assert how much
 * of the family budget the family actually spent.
 */
async function settleWithinBudget<T>(
  operation: Promise<T>,
  capMs: number,
): Promise<{ value: T; elapsedMs: number }> {
  const startedAt = Date.now();
  let settled = false;
  const tracked = operation.finally(() => {
    settled = true;
  });
  while (!settled && Date.now() - startedAt < capMs) {
    await vi.advanceTimersByTimeAsync(250);
  }
  return { value: await tracked, elapsedMs: Date.now() - startedAt };
}

function resolveCompoundResult(callData: string, target?: string): string {
  if (callData.startsWith(COMPOUND_GET_UTILIZATION)) return rpcResultHex(100_000_000_000_000_000n);
  if (callData.startsWith(COMPOUND_GET_SUPPLY_RATE)) return rpcResultHex(10_000_000_000n);
  if (callData.startsWith(COMPOUND_BASE_TOKEN)) {
    const baseToken = target ? COMET_BASE_TOKEN_BY_ADDRESS.get(target.toLowerCase()) : undefined;
    return baseToken ? `0x${baseToken.replace(/^0x/, "").padStart(64, "0")}` : rpcResultHex(0n);
  }
  return rpcResultHex(1_000_000_000_000n);
}

function resolveAaveResult(callData: string): string {
  if (callData.startsWith(AAVE_GET_RESERVE_DATA)) return buildAaveReserveDataHex();
  if (callData.startsWith(ERC20_TOTAL_SUPPLY)) return rpcResultHex(1_000_000_000_000n);
  return rpcResultHex(0n);
}

const AAVE_TARGETS: AaveV3RateTarget[] = [
  { stablecoinId: "usdc-circle", symbol: "USDC", chain: "ethereum", assetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", assetDecimals: 6 },
  { stablecoinId: "usdc-circle", symbol: "USDC", chain: "base", assetAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", assetDecimals: 6 },
  { stablecoinId: "usdt-tether", symbol: "USDT", chain: "ethereum", assetAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7", assetDecimals: 6 },
  { stablecoinId: "usdt-tether", symbol: "USDT", chain: "arbitrum", assetAddress: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", assetDecimals: 6 },
  { stablecoinId: "dai-makerdao", symbol: "DAI", chain: "ethereum", assetAddress: "0x6b175474e89094c44da98b954eedeac495271d0f", assetDecimals: 18 },
  { stablecoinId: "pyusd-paypal", symbol: "PYUSD", chain: "ethereum", assetAddress: "0x6c3ea9036406852006290770bedfcaba0e23a0e8", assetDecimals: 6 },
];

describe("optional RPC family endpoint pacing", () => {
  const priceEvidence = () => ({
    price: 1, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000),
    priceUpdatedAt: Math.floor(Date.now() / 1000), priceObservedAtMode: "upstream" as const,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    for (const target of AAVE_TARGETS) target.usdPriceEvidence = priceEvidence();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("annualizes dated JLTXX single- and multi-day distributions and rejects incoherent evidence", async () => {
    const body = readFileSync(new NodeUrl("../reserve-adapters/__tests__/fixtures/jpmorgan-nav.html", import.meta.url), "utf8");
    const read = (text: string) => {
      vi.stubGlobal("fetch", async () => new Response(text));
      return fetchJpmorganJltxxSource({ sourceKey: "protocol-api:jltxx", yieldSource: "JLTXX", yieldType: "rebase" });
    };
    vi.setSystemTime(new Date("2026-10-02T02:00Z"));
    expect(await read(body)).toMatchObject({
      currentApy: expect.closeTo(((1 + 0.000101703) ** 365 - 1) * 100, 9),
      sourceObservedAt: Date.parse("2026-10-01") / 1000, exchangeRate: null,
    });
    // Friday 3-day weekend accrual (0.000331554 / 3 vs 4.03% Daily Yield) and 4-day holiday weekend.
    const friday = body.replace("3.71%", "4.03%").replace("0.000101703", "0.000331554");
    expect(await read(friday)).toMatchObject({
      currentApy: expect.closeTo(((1 + 0.000331554 / 3) ** 365 - 1) * 100, 9),
    });
    const holiday = body.replace("3.71%", "4.03%").replace("0.000101703", "0.000442072");
    expect(await read(holiday)).toMatchObject({
      currentApy: expect.closeTo(((1 + 0.000442072 / 4) ** 365 - 1) * 100, 9),
    });
    expect(await read(body.replace("3.71%", "0.00%").replace("0.000101703", "0.000000000"))).toMatchObject({ currentApy: 0 });
    for (const value of ["", "0.000101703%", "0.000101703\n- **Daily Distribution Rate", "0.000250000"]) {
      expect(await read(body.replace("0.000101703", value))).toBeNull();
    }
    expect(await read(body.replace("Rate As of 10/01", "Rate As of 10/02"))).toBeNull();
    expect(await read(body.replace("Daily Yield As of 10/01", "Daily Yield As of 10/02"))).toBeNull();
    expect(await read(body.replace("- **Daily Yield As of 10/01/2026**: 3.71%\n", ""))).toBeNull();
    vi.setSystemTime(new Date("2026-10-09"));
    await expect(read(body)).rejects.toThrow(/stale/);
  });

  it("requires two fresh, consistent Hive heads and drains the first before the second", async () => {
    vi.setSystemTime(new Date("2026-12-18T17:50:45Z"));
    const head = { head_block_number: 112637999, head_block_id: "06b6b82fbc844777ceccd445e17db08bdbe2e703",
      time: "2026-12-18T17:50:39", hbd_interest_rate: 800 };
    const rpc = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    const read = (second: Response) => {
      const first = rpc(head);
      vi.stubGlobal("fetch", async (url: string) => url === "https://api.hive.blog" ? first :
        url === "https://api.openhive.network" && first.bodyUsed ? second : Response.error());
      return fetchHiveHbdSavingsSource({ sourceKey: "onchain:hbd-hive", yieldSource: "APR", yieldType: "governance-set" });
    };
    expect(await read(rpc({ ...head, head_block_number: 112638000, head_block_id: "06b6b830cdfecb226f269e68ce2ed20cb4ccec31",
      time: "2026-12-18T17:50:42" }))).toMatchObject({ currentApy: 8, sourceObservedAt: Date.parse(head.time + "Z") / 1000 });
    for (const change of [{ hbd_interest_rate: 799 }, { hbd_interest_rate: "800" }, { hbd_interest_rate: null },
      { head_block_id: head.head_block_id.slice(0, -1) + "4" },
      { head_block_number: 112638002, head_block_id: "06b6b832" + "0".repeat(32), time: "2026-12-18T17:50:48" }]) {
      expect(await read(rpc({ ...head, ...change }))).toBeNull();
    }
    expect(await read(new Response(null, { status: 503 }))).toBeNull();
    head.hbd_interest_rate = 0;
    expect(await read(rpc(head))).toMatchObject({ currentApy: 0, apyReward: null });
    vi.advanceTimersByTime(61_000);
    expect(await read(rpc(head))).toBeNull();
  });

  it.each([0, 1, -86400])("rejects a future head and checks the alternate clock (%is)", async offset => {
    const now = Math.floor(Date.now() / 1000);
    let first: string | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      first ??= url;
      return rpcResponse(init, resolveAaveResult, now + (url === first ? 1 : offset));
    });
    const { results, telemetry } = await fetchAaveV3SupplyRates([AAVE_TARGETS[0]], undefined, makeChainRpcs(["ethereum"]));
    expect(results.map(r => r.sourceObservedAt)).toEqual(offset ? [] : [now]);
    expect(telemetry.missingReasonCounts["block-header-unavailable"] ?? 0).toBe(offset ? 1 : 0);
  });

  it("bounds delayed Aave header waits at three and completes six targets inside the deadline", async () => {
    let active = 0;
    let peak = 0;
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      active -= 1;
      return rpcResponse(init, resolveAaveResult);
    });
    const { value, elapsedMs } = await settleWithinBudget(
      fetchAaveV3SupplyRates(AAVE_TARGETS, undefined, makeChainRpcs(["ethereum", "base", "arbitrum"])),
      28_000,
    );
    expect(peak).toBe(3);
    expect(value.results.every(row => row.sourceObservedAt === headTime)).toBe(true);
    expect(active).toBe(0);
    expect(value.results.map((row) => `${row.chain}:${row.symbol}`).sort()).toEqual(
      AAVE_TARGETS.map((row) => `${row.chain}:${row.symbol}`).sort(),
    );
    expect(value.telemetry.budgetExhausted).toBe(false);
    expect(elapsedMs).toBeLessThan(28_000);
  });

  it("fails over to the alternate endpoint when the first endpoint stalls, and still probes every other target", async () => {
    const chains = ["ethereum", "base", "arbitrum", "optimism"];
    const { calls, callsByUrl } = installRpcFetchStub({
      // Chain 0 (ethereum, even rotation seed) tries the fallback URL first.
      hangUrls: ["https://fallback.ethereum.example.com"],
      resolveResult: resolveCompoundResult,
    });
    const { value: { results, telemetry }, elapsedMs } = await settleWithinBudget(
      fetchCompoundV3SupplyRates(
        [...COMPOUND_V3_COMETS], undefined, makeChainRpcs(chains),
        new Map(COMPOUND_V3_COMETS.map(({ stablecoinId }) => [stablecoinId, priceEvidence()])),
      ),
      FAMILY_BUDGET_MS,
    );

    expect(results).toHaveLength(COMPOUND_V3_COMETS.length);
    expect(telemetry.attemptedCount).toBe(COMPOUND_V3_COMETS.length);
    expect(telemetry.resolvedTargetCount).toBe(COMPOUND_V3_COMETS.length);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(telemetry.budgetExhausted).toBe(false);
    // Failover precedes any retry: the stalled endpoint is followed by the
    // alternate URL, and the alternate answered at least as often.
    const ethereumCalls = calls.filter((url) => url.includes(".ethereum.example.com"));
    expect(ethereumCalls[0]).toBe("https://fallback.ethereum.example.com");
    expect(ethereumCalls[1]).toBe("https://rpc.ethereum.example.com");
    expect((callsByUrl.get("https://rpc.ethereum.example.com") ?? 0))
      .toBeGreaterThanOrEqual(callsByUrl.get("https://fallback.ethereum.example.com") ?? 0);
    expect(callsByUrl.has("https://rpc.base.example.com")).toBe(true);
    expect(callsByUrl.has("https://fallback.arbitrum.example.com")).toBe(true);
    expect(elapsedMs).toBeLessThan(FAMILY_BUDGET_MS);
  });

  it("caps a stalled target at its share of the family budget so the remaining targets are still attempted", async () => {
    const chains = ["ethereum", "base", "arbitrum", "optimism"];
    const { callsByUrl } = installRpcFetchStub({
      hangUrls: chains.flatMap((chain) => [
        `https://rpc.${chain}.example.com`,
        `https://fallback.${chain}.example.com`,
      ]),
      resolveResult: resolveCompoundResult,
    });
    const { value: { results, telemetry }, elapsedMs } = await settleWithinBudget(
      fetchCompoundV3SupplyRates([...COMPOUND_V3_COMETS], undefined, makeChainRpcs(chains)),
      FAMILY_BUDGET_MS * 2,
    );

    expect(results).toEqual([]);
    // Every target was probed; no single stalled chain consumed the budget.
    expect(telemetry.attemptedCount).toBe(COMPOUND_V3_COMETS.length);
    expect(telemetry.missingTargetCount).toBe(COMPOUND_V3_COMETS.length);
    const stallMisses =
      (telemetry.missingReasonCounts["block-header-unavailable"] ?? 0)
      + (telemetry.missingReasonCounts["budget-exhausted"] ?? 0);
    expect(stallMisses).toBe(COMPOUND_V3_COMETS.length);
    expect(elapsedMs).toBeLessThanOrEqual(FAMILY_BUDGET_MS + 1_000);
    for (const calls of callsByUrl.values()) {
      expect(calls).toBeGreaterThan(0);
    }
  });

  it("fails an Aave batch probe over to the alternate endpoint without dropping the window", async () => {
    const { callsByUrl } = installRpcFetchStub({
      hangUrls: ["https://fallback.ethereum.example.com"],
      resolveResult: resolveAaveResult,
    });

    const { value: { results, telemetry } } = await settleWithinBudget(
      fetchAaveV3SupplyRates(AAVE_TARGETS, undefined, makeChainRpcs(["ethereum", "base", "arbitrum"])),
      FAMILY_BUDGET_MS,
    );

    expect(telemetry.attemptedCount).toBe(6);
    expect(telemetry.resolvedTargetCount).toBe(6);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(telemetry.budgetExhausted).toBe(false);
    expect(results).toHaveLength(6);
    // The ethereum probes that start on the stalled fallback URL fail over.
    expect(callsByUrl.get("https://fallback.ethereum.example.com")).toBeGreaterThan(0);
    expect(callsByUrl.has("https://rpc.ethereum.example.com")).toBe(true);
  });

  it("keeps the Aave rate math intact across the failover path", async () => {
    // A 5% RAY liquidity rate compounds to just over 5% APY; the failover must not
    // disturb the decode of the reserve struct or the aToken TVL read.
    installRpcFetchStub({
      hangUrls: ["https://fallback.ethereum.example.com"],
      resolveResult: resolveAaveResult,
    });

    const { value: { results } } = await settleWithinBudget(
      fetchAaveV3SupplyRates([AAVE_TARGETS[0]!], undefined, makeChainRpcs(["ethereum"])),
      FAMILY_BUDGET_MS,
    );

    const nominalRate = Number(RAY_FIVE_PERCENT) / 1e27;
    const expectedApy = ((1 + nominalRate / SECONDS_PER_YEAR) ** SECONDS_PER_YEAR - 1) * 100;
    expect(results).toHaveLength(1);
    expect(results[0]!.apy).toBeCloseTo(expectedApy, 6);
    expect(results[0]!.sourceTvlUsd).toBe(1_000_000);
  });

  it("routes HyperLend numbered-block Multicall3 calls over pin-capable HYPEREVM_HISTORY_RPC_URL (unmocked evm-rpc)", async () => {
    const eligibleUrls = evmRpcUrlsForCalls(
      HYPERLEND_POOL.chain,
      [{ method: "eth_call", params: [{ to: HYPERLEND_POOL.poolAddress, data: AAVE_GET_RESERVE_DATA }, "0x2a"] }],
      { extraRpcUrls: [...HYPERLEND_POOL.extraRpcUrls], observedHeadBlock: 42 },
    );
    expect(eligibleUrls).toEqual([HYPEREVM_HISTORY_RPC_URL]);

    const seen: Array<{ url: string; method: string; blockTag: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const { method, params } = JSON.parse(String(init?.body));
      seen.push({ url, method, blockTag: method === "eth_call" ? params[1] : params[0] });
      return rpcResponse(init, resolveAaveResult);
    });

    const hyperTarget: AaveV3RateTarget = {
      stablecoinId: "usde-ethena",
      symbol: "USDe",
      chain: "hyperevm",
      assetAddress: "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
      assetDecimals: 18,
      poolVenue: HYPERLEND_POOL,
      usdPriceEvidence: priceEvidence(),
    };
    const { value: { results, telemetry } } = await settleWithinBudget(
      fetchAaveV3SupplyRates([hyperTarget], undefined, new Map()),
      FAMILY_BUDGET_MS,
    );

    expect(telemetry.missingTargetCount).toBe(0);
    expect(telemetry.failedChains).toEqual([]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      stablecoinId: "usde-ethena",
      chain: "hyperevm",
      poolVenue: HYPERLEND_POOL,
      sourceObservedAt: headTime,
    });
    expect(seen.every((req) => req.url === HYPEREVM_HISTORY_RPC_URL)).toBe(true);
    expect(seen.filter((req) => req.method === "eth_call").map((req) => req.blockTag)).toEqual(["0x2a", "0x2a"]);
  });
});
