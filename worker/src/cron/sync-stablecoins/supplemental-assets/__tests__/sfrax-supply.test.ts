import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { deriveSfraxStockPerimeter } from "@shared/lib/sfrax-supply";
import { SFRAX_STOCK_PERIMETER } from "@shared/lib/onchain-supply-probe";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import { bytesToBase64, base64ToBytes } from "@shared/lib/base64";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import * as evmRpc from "../../../../lib/evm-rpc";
import { getCache } from "../../../../lib/db-cache";
import { fetchSfraxStockSupply } from "../sfrax-supply";
import { fetchCuratedAggregateOnChainMcap, prefersOnChainSupplyMcap, toPublicChainCirculating } from "../onchain-supply";
import { buildSupplementalAsset } from "../shared";
import { normalizeStablecoinsPayload } from "../../payload-normalize";
import { mergeSupplementalLastKnownGood } from "../../supply-restore";
import { validateAndWriteStablecoinsCache } from "../../cache-publication";
import { MIN_VALID_ASSET_COUNT } from "../../../../lib/stablecoin-intake-policy";
import { overlayFallbackCuratedAggregateSupply } from "../../fallback-intake";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";

type EvmCapture = {
  block: evmRpc.EvmBlockHeader;
  requests: { id: number; params: [{ to: string; data: string }, unknown] }[];
  responses: { id: number; result: string }[];
};
type SolanaCapture = {
  block: { timestamp: number };
  request: { params: unknown[] };
  response: { result: { value: { owner: string; data: string[] }[] } };
};
const capture = readGzipJsonFixture<{
  readStartedAt: number;
  readCompletedAt: number;
  expectedFloatRaw18: string;
  expectedChainRaw18: Record<string, string>;
  chains: Record<string, EvmCapture | SolanaCapture> & { solana: SolanaCapture };
}>(new URL("./fixtures/sfrax-stock-2026-10-21.json.gz", import.meta.url));

const SHIFT = 61 * 86400, NOW = capture.readCompletedAt + SHIFT, START = capture.readStartedAt + SHIFT;
const BURNS = 1_819_065_666_000_000_000_000n, PRICE = 1.25;
const meta = TRACKED_META_BY_ID.get("sfrax-frax")!;
const evmCaptures = Object.fromEntries(Object.entries(capture.chains).filter(([chain]) => chain !== "solana")) as Record<string, EvmCapture>;
const databases = createLatestSchemaFixtureTracker();
let missingChain: string | undefined;
let changedHeader: string | undefined;
let wrongIdentity: boolean;
let excessiveInventory: boolean;
let solanaFault: string | undefined;
let solanaValue: typeof capture.chains.solana.response;

function capturedWord(packet: EvmCapture, target: string, data: string): string | null {
  const request = packet.requests.find((request) => {
    const call = request.params[0];
    return call.to.toLowerCase() === target.toLowerCase() && call.data === data;
  });
  return request ? packet.responses.find((response) => response.id === request.id)?.result ?? null : null;
}

beforeEach(() => {
  missingChain = undefined; changedHeader = undefined; solanaFault = undefined;
  wrongIdentity = false; excessiveInventory = false;
  solanaValue = structuredClone(capture.chains.solana.response);
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockImplementation(async (chain) => evmCaptures[chain]?.block.number ?? null);
  const headersSeen = new Map<string, number>();
  vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockImplementation(async (chain, number) => {
    const packet = evmCaptures[chain];
    if (!packet) return null;
    expect(number).toBe(packet.block.number);
    const seen = headersSeen.get(chain) ?? 0;
    headersSeen.set(chain, seen + 1);
    return { ...packet.block, timestamp: packet.block.timestamp + SHIFT, hash: (changedHeader === chain && seen % 2 === 1 ? `0x${"f".repeat(64)}` : packet.block.hash) as `0x${string}` };
  });
  vi.spyOn(evmRpc, "fetchEvmRpcBatch").mockImplementation(async (chain, calls, options) => {
    const packet = chain ? evmCaptures[chain] : undefined;
    if (!packet || missingChain === chain) return null;
    expect(calls.length).toBeLessThanOrEqual(10);
    expect(options?.stateBlockHash).toBe(packet.block.hash);
    expect(options?.requireNonNullResults).toBe(true);
    return calls.map((call) => {
      expect(call.method).toBe("eth_call");
      expect(call.params[1]).toEqual({ blockHash: packet.block.hash, requireCanonical: true });
      const request = call.params[0] as { to: string; data: string };
      if (wrongIdentity && chain === "arbitrum" && request.data === "0xfc0c546a") return `0x${"0".repeat(64)}`;
      if (excessiveInventory && chain === "arbitrum" && request.data.startsWith("0x70a08231")) return `0x${(1_000_000n * 10n ** 18n).toString(16).padStart(64, "0")}`;
      return capturedWord(packet, request.to, request.data);
    });
  });
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    if (request.method === "getBlockTime") return Response.json({ jsonrpc: "2.0", id: 2, result: solanaFault === "stale" ? NOW - 301 : solanaFault === "future" ? NOW + 1 : capture.chains.solana.block.timestamp + SHIFT });
    expect(request.method).toBe("getMultipleAccounts");
    expect(request.params).toEqual(capture.chains.solana.request.params);
    return Response.json(solanaValue);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); databases.closeAll(); });

async function observedAsset() {
  const result = await fetchSfraxStockSupply(meta, PRICE);
  expect(result).not.toBeNull();
  return buildSupplementalAsset({
    meta, priceResolution: null, mcap: result!.mcap, supplySource: result!.supplySource,
    supplyObservedAt: result!.observedAt, chainCirculating: toPublicChainCirculating(result!.chainCirculating), supplyPerimeter: result!.supplyPerimeter,
  });
}

describe("sFRAX current-token-stock perimeter", () => {
  it("dispatches the ordinary aggregate entry point to the complete stock reader, preferred over CG cap", async () => {
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    const chainRpcs = new Map(), result = await fetchCuratedAggregateOnChainMcap(meta, PRICE, chainRpcs);
    expect(evmRpc.fetchEvmBlockNumber).toHaveBeenCalledWith("metis", expect.objectContaining({ chainRpcs, extraRpcUrls: expect.arrayContaining(["https://metis-rpc.publicnode.com"]) }));
    expect(result?.supplySource).toBe("onchain-circulating-supply");
    const derived = deriveSfraxStockPerimeter(result?.supplyPerimeter)!;
    expect(derived.totalSupplyRaw + BURNS).toBe(BigInt(capture.expectedFloatRaw18));
    expect(derived.observation.grossSupplyRaw.blast).toBe("862314578000000000000");
    expect(derived.observation.blocks.blast).toEqual({ frozen: true, haltedAt: "2026-11-04", sourceBlock: 26292757, timestamp: 1793208875 });
    expect(derived.observedAt).toBe(evmCaptures.ethereum.block.timestamp + SHIFT);
    for (const rpc of [evmRpc.fetchEvmBlockNumber, evmRpc.fetchEvmBlockHeader, evmRpc.fetchEvmRpcBatch]) expect(vi.mocked(rpc).mock.calls.map(([c]) => c)).not.toContain("blast");
    derived.observation.grossSupplyRaw.blast = "0";
    expect(deriveSfraxStockPerimeter(derived.observation)).toBeNull();
  });
  it("replays every actual pinned stock and custody component, preserving one-raw Solana seed and including Compound", async () => {
    const asset = await observedAsset();
    const derived = deriveSfraxStockPerimeter({
      ...asset.supplyPerimeter, readStartedAt: capture.readStartedAt, readCompletedAt: capture.readCompletedAt,
      grossSupplyRaw: { ...asset.supplyPerimeter!.grossSupplyRaw, blast: BigInt(capturedWord(evmCaptures.blast, SFRAX_STOCK_PERIMETER.oftAdapter, "0x18160ddd")!).toString() },
      blocks: Object.fromEntries(Object.entries(capture.chains).map(([chain, packet]) => [chain, packet.block])),
    })!;
    expect(derived.totalSupplyRaw.toString()).toBe(capture.expectedFloatRaw18);
    expect(Object.fromEntries(Object.entries(derived.chainSupplyRaw).map(([chain, raw]) => [chain, raw.toString()])))
      .toEqual(capture.expectedChainRaw18);
    expect(derived.observation.grossSupplyRaw.solana).toBe("117001");
    expect(derived.observation.nativeCustodyRaw.retiredZkevmFerry).toBe("20000000000000000000");
    expect(derived.observation.compoundHolderBalanceRaw).toBe("32550977989188964083475517");
    expect(derived.chainSupplyRaw.ethereum).toBeGreaterThan(BigInt(derived.observation.compoundHolderBalanceRaw));
    expect(derived.mcap / PRICE).toBeCloseTo(32_780_401.111922745, 7);
    expect(derived.observedAt).toBe(Math.min(...Object.values(capture.chains).map((packet) => packet.block.timestamp)));
    expect(asset.supplyPerimeter).not.toHaveProperty("pendingRaw");
    const normalized = normalizeStablecoinsPayload({ peggedAssets: [asset] }, START);
    const published = StablecoinListResponseSchema.parse(normalized).peggedAssets[0]!;
    expect(published.supplyUnavailableReason).toBeUndefined();
    expect(published.supplySource).toBe("onchain-circulating-supply");
    expect(getCirculatingRawOrNull(published)).toBe(asset.circulating!.peggedUSD);
    expect(published.chainCirculating.Avalanche.current).toBe(0); // Measured zero, not a failed leg.
    expect(evmRpc.fetchEvmBlockHeader).toHaveBeenCalledTimes(16);
  });

  it.each(Object.keys(evmCaptures).filter((chain) => chain !== "blast"))(
    "withholds the entire generation when %s cannot be read", async (chain) => {
      missingChain = chain;
      await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
    },
  );
  it("rejects stale, future or substituted live blocks and changed headers", async () => {
    const p = (await observedAsset()).supplyPerimeter!;
    for (const [c, b] of Object.entries(p.blocks)) {
      if (!("frozen" in b)) for (const bad of [p.blocks.blast, { ...b, timestamp: NOW - 301 }, { ...b, timestamp: NOW + 1 }]) expect(deriveSfraxStockPerimeter({ ...p, blocks: { ...p.blocks, [c]: bad } })).toBeNull();
    }
    changedHeader = "fraxtal";
    await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
    changedHeader = undefined;
    vi.mocked(Date.now).mockReturnValue((NOW + 86400) * 1000);
    await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
  });
  it("refuses unbound ferry identities and prefunded stock above issued supply", async () => {
    wrongIdentity = true;
    await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
    wrongIdentity = false; excessiveInventory = true;
    await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
  });
  it.each(["stale", "future", "mint", "adapter-kind", "owner"])("withholds an unusable Solana %s observation", async (fault) => {
    solanaFault = fault;
    if (fault === "owner") solanaValue.result.value[1].owner = "11111111111111111111111111111111";
    if (fault === "mint" || fault === "adapter-kind") {
      const bytes = base64ToBytes(solanaValue.result.value[1].data[0]);
      if (fault === "mint") bytes[16] ^= 1;
      else bytes[145] = 1;
      solanaValue.result.value[1].data[0] = bytesToBase64(bytes);
    }
    await expect(fetchSfraxStockSupply(meta, PRICE)).resolves.toBeNull();
  });
  it("rejects missing, extra or substituted catalog legs rather than reading a subtotal", async () => {
    for (const contract of meta.contracts!) {
      await expect(fetchSfraxStockSupply({ ...meta, contracts: meta.contracts!.filter((entry) => entry !== contract) }, PRICE)).resolves.toBeNull();
    }
    await expect(fetchSfraxStockSupply({ ...meta, contracts: [...meta.contracts!, meta.contracts![0]!] }, PRICE)).resolves.toBeNull();
    expect(evmRpc.fetchEvmRpcBatch).not.toHaveBeenCalled();
  });
  it("refuses unequal migrated ledger/custody and negative native float without clamping", async () => {
    const asset = await observedAsset();
    const observation = structuredClone(asset.supplyPerimeter!);
    observation.migratedDepositsRaw = "1";
    expect(deriveSfraxStockPerimeter(observation)).toBeNull();
    observation.migratedDepositsRaw = observation.nativeCustodyRaw.migratedStandardBridge;
    observation.nativeCustodyRaw.oftAdapter = observation.grossSupplyRaw.ethereum;
    expect(deriveSfraxStockPerimeter(observation)).toBeNull();
  });

  it("replaces fallback carry with this run's complete stock packet without mixing historical perimeters", async () => {
    const asset = buildSupplementalAsset({
      meta, mcap: 1_000_000, supplySource: "coingecko-fallback",
      supplyObservedAt: START, nowSec: START,
      priceResolution: { price: PRICE, source: "coingecko", observedAt: START, observedAtMode: "upstream" },
    });
    Object.assign(asset, {
      supplyUnavailableReason: "economic-float-unreconciled",
      supplyRestored: true,
      circulatingPrevDay: { peggedUSD: 900_000 },
      circulatingPrevWeek: { peggedUSD: 800_000 },
      circulatingPrevMonth: { peggedUSD: 700_000 },
      chainCirculating: { Ethereum: { current: null } },
      supplyChainGuard: { reason: "supply-chain-dropout", status: "unavailable", chains: [] },
      supplyGapFill: {
        method: "coingecko-single-missing-chain", admission: "retained", missingChainId: "ethereum",
        canonicalSource: "defillama", canonicalCurrentUsd: 900_000,
        supplementalSource: "coingecko", supplementalCurrentUsd: 1_000_000,
        ratio: 1.1, maxRatio: 2, observedAt: START - 60,
      },
    });

    await overlayFallbackCuratedAggregateSupply([asset]);

    const derived = deriveSfraxStockPerimeter(asset.supplyPerimeter)!;
    expect(derived.totalSupplyRaw + BURNS).toBe(BigInt(capture.expectedFloatRaw18));
    expect(asset.circulating).toEqual({ peggedUSD: derived.mcap });
    expect(asset.supplyObservedAt).toBe(derived.observedAt);
    expect(asset.supplySource).toBe("onchain-circulating-supply");
    expect(asset.chainCirculating?.Avalanche).toEqual({ chainId: "avalanche", current: 0 });
    expect(asset.chains).toEqual(Object.keys(asset.chainCirculating!));
    for (const field of ["circulatingPrevDay", "circulatingPrevWeek", "circulatingPrevMonth"] as const) {
      expect(asset[field]).toBeNull();
    }
    for (const field of ["supplyUnavailableReason", "supplyRestored", "supplyGapFill", "supplyChainGuard"] as const) {
      expect(asset).not.toHaveProperty(field);
    }
    const published = normalizeStablecoinsPayload({ peggedAssets: [asset] }, START).peggedAssets[0]!;
    expect(getCirculatingRawOrNull(published)).toBe(derived.mcap);
    expect(published.supplyUnavailableReason).toBeUndefined();
  });

  it.each(["main", "fallback"] as const)("admits only this run's complete packet at %s publication", async (validationContext) => {
    const asset = await observedAsset();
    const assets = [asset, ...Array.from({ length: MIN_VALID_ASSET_COUNT }, (_, i) => ({
      id: `peer-${i}`, name: "Peer", symbol: "USD", price: 1, priceSource: "coingecko", priceObservedAt: NOW, pegType: "peggedUSD",
      pegMechanism: "fiat-backed", circulating: { peggedUSD: 1 }, chainCirculating: {}, chains: [],
    }))];
    const db = databases.open().db;
    const outcome = await validateAndWriteStablecoinsCache({ assets, db, syncStartSec: START, validationContext }, () => ({ metadata: "blocked" }));
    expect(outcome).toMatchObject({ written: true });
    const published = StablecoinListResponseSchema.parse(JSON.parse((await getCache(db, "stablecoins"))!.value)).peggedAssets[0]!;
    expect(published.supplyUnavailableReason).toBeUndefined();
    expect(published.supplyPerimeter?.method).toBe("sfrax-current-token-stock-v1");
    expect(getCirculatingRawOrNull(published)).toBe(asset.circulating!.peggedUSD);
    const nextRun = NOW + 1;
    vi.spyOn(Date, "now").mockReturnValue(nextRun * 1000);
    const carried = mergeSupplementalLastKnownGood([asset], new Map(), new Set(), nextRun).assets[0]!;
    expect(carried.supplyUnavailableReason).toBe("economic-float-unreconciled");
    expect(getCirculatingRawOrNull(carried)).toBeNull();
  });
  it("rejects tampered public quantities and a CG row reusing the valid packet", async () => {
    const asset = await observedAsset();
    for (const invalid of [
      { ...asset, supplySource: "coingecko-fallback" },
      { ...asset, circulating: { peggedUSD: asset.circulating!.peggedUSD + 1 } },
      { ...asset, supplyRestored: true },
    ]) {
      const published = normalizeStablecoinsPayload({ peggedAssets: [invalid] }, START).peggedAssets[0]!;
      expect(published.supplyUnavailableReason).toBe("economic-float-unreconciled");
      expect(getCirculatingRawOrNull(published)).toBeNull();
    }
  });
  it("keeps every reviewed native custody identity distinct", () => {
    const p = SFRAX_STOCK_PERIMETER;
    const custody = [p.migratedStandardBridge, p.oftAdapter, ...p.ferries.map((entry) => entry.native), ...p.historicalNativeFerries.map((entry) => entry.native)];
    expect(new Set(custody).size).toBe(custody.length);
  });
});
