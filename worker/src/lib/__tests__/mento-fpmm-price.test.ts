import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters } from "viem/utils";
import type { PeggedAsset } from "../../cron/sync-stablecoins/enrich-prices-shared";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { buildChainRpcs } from "../chain-registry";
const latestHeader = vi.fn();
const blockHeader = vi.fn();
const multicall = vi.fn();
const storage = vi.fn();
vi.mock("../evm-rpc", () => ({
  fetchEvmBlockHeaderAtTag: (...args: unknown[]) => latestHeader(...args),
  fetchEvmBlockHeader: (...args: unknown[]) => blockHeader(...args),
  fetchEvmMulticall3Aggregate3AtBlock: (...args: unknown[]) => multicall(...args),
  fetchEvmStorageAtBlock: (...args: unknown[]) => storage(...args),
}));
import { fetchMentoFpmmPrice as fetchPrice, mentoFpmmProvider } from "../authoritative-price-sources/mento-fpmm";
import { applyProtocolPriceOverrides, createValidationContextResolver } from "../../cron/sync-stablecoins/pricing";
const CHFM = "0xb55a79f398e759e43c95b979163f30ec87ee131d";
const USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const nowSec = () => Math.floor(Date.now() / 1000);
const head = (offset = -3) => ({ number: 77580896, timestamp: nowSec() + offset, hash: `0x${"ab".repeat(32)}` });
const UNIT = 10n ** 18n;
const encode = (types: string, values: readonly unknown[]) => encodeAbiParameters(parseAbiParameters(types), values);
const uint = (value: bigint) => encode("uint256", [value]);
const limits = (limit = 100_000n * 10n ** 15n, flow = 0n) =>
  encode("int120,int120,uint8,uint32,uint32,int96,int96", [limit, limit * 5n, 18, 0, 0, flow, flow]);
function context(overrides: Partial<PeggedAsset> = {}) {
  return { lastRejectionReason: null as string | null, assetsById: new Map([["cusd-celo", {
    id: "cusd-celo", name: "USDm", symbol: "USDm", price: 1.01,
    priceSource: "coingecko", priceConfidence: "single-source",
    priceObservedAt: nowSec() - 30, priceObservedAtMode: "upstream",
    ...overrides,
  } as PeggedAsset]]) };
}
function pool(overrides: Record<string, `0x${string}`> = {}) {
  const values = {
    token0: encode("address", [USDM]), token1: encode("address", [CHFM]),
    inputDecimals: uint(18n), outputDecimals: uint(18n),
    inputImplementation: encode("address", ["0x815795c30d0758a297b08cd4e0643620c974c318"]),
    outputImplementation: encode("address", ["0x815795c30d0758a297b08cd4e0643620c974c318"]),
    reserves: encode("uint256,uint256,uint256", [30_000n * UNIT, 25_000n * UNIT, 1n]),
    inputBalance: uint(25_000n * UNIT), outputBalance: uint(30_000n * UNIT),
    lpFee: uint(20n), protocolFee: uint(10n), feeRecipient: encode("address", [USDM]),
    inputLimits: limits(), outputLimits: limits(),
    smallQuote: uint(UNIT * 6n * 9970n / 50_000n), impactQuote: uint(100n * UNIT * 6n * 9970n / 50_000n),
    rate: encode("uint256,uint256,uint256,uint256,bool,uint16,uint256", [5n, 6n, 1n, 1n, false, 100, 1n]),
    ...overrides,
  };
  multicall.mockImplementation(async (_chain, calls) => calls.map(({ label }: { label: string }) => ({ label, returnData: values[label as keyof typeof values], success: true })));
  return values;
}
describe("CHFm guarded FPMM price", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    latestHeader.mockReset().mockResolvedValue(head());
    storage.mockResolvedValue("0x0000000000000000000000008cb0518a0510ab62450f79f3cd9ee0cbddb77f30");
    blockHeader.mockReset().mockResolvedValue(head());
    pool();
  });
  it.each([["unavailable", null], [null, 1], [null, 60], ["future", 61], ["stale", -300]] as const)("reports block-age-%s at offset %s", async (reason, offset) => {
    const ctx = context();
    latestHeader.mockResolvedValue(offset == null ? null : head(offset));
    const result = await fetchPrice("chfm-mento", ctx);
    expect(ctx.lastRejectionReason).toBe(reason && `mento-fpmm:block-age-${reason}`);
    expect(result?.observedAt ?? null).toBe(reason ? null : nowSec() - 30);
  });
  it("prices a bounded executable quote using the actual fresh USDm mark and oldest dependency time", async () => {
    const ctx = context();
    const result = await fetchPrice("chfm-mento", ctx);
    expect(result).toMatchObject({ price: 1.208364, source: "mento-fpmm", confidence: "fallback",
      observedAt: ctx.assetsById.get("cusd-celo")!.priceObservedAt, observedAtMode: "upstream" });
    const rpcOptions = expect.objectContaining({ timeoutMs: 1_000, maxRetries: 0, extraRpcUrls: ["https://forno.celo.org"] });
    expect(latestHeader).toHaveBeenCalledExactlyOnceWith("celo", "latest", rpcOptions);
    const stateOptions = expect.objectContaining({ stateBlockHash: head().hash });
    expect(storage).toHaveBeenCalledWith("celo", expect.any(String), expect.any(String), 77580896, stateOptions);
    expect(blockHeader).toHaveBeenCalledExactlyOnceWith("celo", 77580896, rpcOptions);
    expect(multicall).toHaveBeenCalledExactlyOnceWith("celo", expect.any(Array), 77580896, stateOptions);
    expect(multicall.mock.calls[0][1]).toHaveLength(17);
  });
  it("completes the FPMM candidate through PublicNode when dRPC and Forno stall", async () => {
    const rpc = await vi.importActual<typeof import("../evm-rpc")>("../evm-rpc");
    const chainRpcs = buildChainRpcs(undefined, "test-key");
    const [drpc, forno, publicNode] = chainRpcs.get("celo")!.endpoints.map(({ url }) => url);
    const values: Record<string, `0x${string}`> = pool();
    const block = head();
    const header = { number: `0x${block.number.toString(16)}`, timestamp: `0x${block.timestamp.toString(16)}`, hash: block.hash };
    let aggregate: `0x${string}`;
    latestHeader.mockImplementationOnce(rpc.fetchEvmBlockHeaderAtTag);
    blockHeader.mockImplementationOnce(rpc.fetchEvmBlockHeader);
    storage.mockImplementationOnce(rpc.fetchEvmStorageAtBlock);
    multicall.mockImplementationOnce((chain, calls: Parameters<typeof rpc.fetchEvmMulticall3Aggregate3AtBlock>[1], height, options) => {
      aggregate = encode("(bool,bytes)[]", [calls.map(({ label }) => [true, values[label]])]);
      return rpc.fetchEvmMulticall3Aggregate3AtBlock(chain, calls, height, options);
    });
    const transport = mockFetch([
      { match: drpc, respond: () => ({ stall: true }) },
      { match: forno, respond: () => ({ stall: true }) },
      { match: publicNode, matchBody: "eth_getBlockByNumber", body: { id: 1, result: header } },
      { match: publicNode, matchBody: "eth_getStorageAt", body: { id: 1, result: "0x0000000000000000000000008cb0518a0510ab62450f79f3cd9ee0cbddb77f30" } },
      { match: publicNode, respond: () => ({ body: { id: 1, result: aggregate } }) },
    ]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 6_000);
    const result = expect(fetchPrice("chfm-mento", { ...context(), chainRpcs }, deadline.signal))
      .resolves.toMatchObject({ source: "mento-fpmm", price: 1.208364 });
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(transport.getHistory().map(({ url }) => new URL(url).hostname))
      .toEqual([drpc, forno, publicNode, publicNode, publicNode, publicNode].map((url) => new URL(url).hostname));
  });
  it("survives shared publication validation near the CHF reference, while severe downside remains guarded", async () => {
    const override = await fetchPrice("chfm-mento", context());
    expect(override).not.toBeNull();
    for (const severe of [false, true]) {
      const asset = { id: "chfm-mento", name: "CHFm", symbol: "CHFm", pegType: "peggedCHF", price: null } as PeggedAsset;
      const applied = applyProtocolPriceOverrides({
        assets: [asset], overrides: new Map([[asset.id, { ...override!, ...(severe ? { price: 0.2 } : {}) }]]),
        validationContexts: createValidationContextResolver(),
        validationReferences: { rates: { peggedCHF: 1.21 }, type: "fresh", updatedAt: nowSec() },
        syncStartSec: nowSec(),
      });
      expect(applied).toBe(severe ? 0 : 1);
      expect(asset.price).toBe(severe ? null : override!.price);
    }
  });
  it.each([
    ["wrong pair", { token0: encode("address", [CHFM]) }],
    ["wrong decimals", { inputDecimals: uint(6n) }],
    ["unreviewed token upgrade", { inputImplementation: encode("address", [CHFM]) }],
    ["unsynchronized inventory", { outputBalance: uint(29_999n * UNIT) }],
    ["empty inventory", { reserves: encode("uint256,uint256,uint256", [0n, 25_000n * UNIT, 1n]), outputBalance: uint(0n) }],
    ["excess fee", { lpFee: uint(201n) }],
    ["missing fee recipient", { feeRecipient: encode("address", ["0x0000000000000000000000000000000000000000"]) }],
    ["zero quote", { smallQuote: uint(0n) }],
    ["quote disagrees with guarded rate", { impactQuote: uint(121n * UNIT) }],
    ["exhausted input limit", { inputLimits: limits(100n * 10n ** 15n, 1n) }],
    ["exhausted output limit", { outputLimits: limits(100n * 10n ** 15n) }],
    ["negative limit", { inputLimits: limits(-1n) }],
    ["malformed limits", { outputLimits: "0x" }],
    ["int96 flow overflow even under a larger configured limit", { inputLimits: limits(1n << 100n, (1n << 95n) - 1n) }],
  ] as Array<[string, Record<string, `0x${string}`>]>) ("fails closed on %s", async (_name, overrides) => {
    pool(overrides);
    expect(await fetchPrice("chfm-mento", context())).toBeNull();
  });
  it("records a null RPC result with the pinned block", async () => {
    multicall.mockResolvedValue(null);
    const ctx = context();
    expect(await fetchPrice("chfm-mento", ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe("mento-fpmm:state-rpc-null:block-77580896");
  });
  it.each(["short", "wrong-label", "failed-call"])("records bounded %s diagnostics without RPC data", async (kind) => {
    multicall.mockImplementation(async (_chain, calls) => {
      const rows = calls.map(({ label }: { label: string }) => ({ label, success: true, returnData: uint(1n) }));
      if (kind === "short") rows.pop();
      else if (kind === "wrong-label") rows[0].label = "https://rpc.invalid/secret";
      else rows[14] = { ...rows[14], success: false, returnData: "secret-upstream-payload" };
      return rows;
    });
    const ctx = context();
    expect(await fetchPrice("chfm-mento", ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe(kind === "failed-call"
      ? "mento-fpmm:state-subcall-smallQuote:block-77580896"
      : "mento-fpmm:state-batch-shape:block-77580896");
    expect(ctx.lastRejectionReason).not.toContain("secret");
  });
  it("rejects a reorg between the pinned read and closing header", async () => {
    blockHeader.mockResolvedValueOnce({ ...head(0), hash: `0x${"cd".repeat(32)}` });
    expect(await fetchPrice("chfm-mento", context())).toBeNull();
  });
  it("rejects an unreviewed pool implementation before any quote", async () => {
    storage.mockResolvedValue(uint(1n));
    expect(await fetchPrice("chfm-mento", context())).toBeNull();
    expect(multicall).not.toHaveBeenCalled();
  });
  it("rejects duplicate/missing multicall labels and propagates cancellation", async () => {
    multicall.mockResolvedValue(Array.from({ length: 17 }, () => ({ label: "token0", success: true, returnData: uint(1n) })));
    expect(await fetchPrice("chfm-mento", context())).toBeNull();
    const controller = new AbortController();
    multicall.mockImplementation(async () => { controller.abort(); return null; });
    await expect(fetchPrice("chfm-mento", context(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
  it("rejects a trusted parent already too old for the five-minute derived source", async () => {
    expect(await fetchPrice("chfm-mento", context({ priceObservedAt: nowSec() - 300 }))).toBeNull();
    expect(latestHeader).not.toHaveBeenCalled();
  });
  it.each(["stale", "future"])("rejects a %s block before reading pool state", async (kind) => {
    latestHeader.mockResolvedValue(head(kind === "stale" ? -301 : 61));
    expect(await fetchPrice("chfm-mento", context())).toBeNull();
    expect(multicall).not.toHaveBeenCalled();
  });
  it.each([{ priceSource: "cached" }, { priceObservedAt: 1 }, { price: null }])("requires a fresh trusted USDm parent: %j", async (overrides) => {
    expect(await fetchPrice("chfm-mento", context(overrides))).toBeNull();
    expect(latestHeader).not.toHaveBeenCalled();
  });
  it("only targets missing reviewed FPMM routes and preserves a published market price", async () => {
    expect(mentoFpmmProvider.matches("copm-mento")).toBe(false);
    expect(mentoFpmmProvider.matches("chfm-mento")).toBe(true);
    expect(mentoFpmmProvider.matches("jpym-mento")).toBe(true);
    const priced = context().assetsById.get("cusd-celo")!;
    expect(await mentoFpmmProvider.fetchLivePrice!(priced, context())).toBeNull();
    expect(latestHeader).not.toHaveBeenCalled();
  });
  describe("JPYm route", () => {
    const JPYM = "0xc45ecf20f3cd864b32d9794d6f76814ae8892e20";
    const JPYM_POOL = "0x9861f6d2fe392b934c86ec89d2886ceb772b2b41";
    const RATE_DENOMINATOR = 6_353_070_000_000_000n; // getRebalancingState() on 2026-09-28: 1 JPYm = 0.00635307 USDm
    const quote = (amount: bigint) => uint(amount * RATE_DENOMINATOR * 9970n / (UNIT * 10_000n));
    function jpymPool(inputReserve = 5_724_423n * UNIT, overrides: Record<string, `0x${string}`> = {}) {
      pool({
        token1: encode("address", [JPYM]),
        reserves: encode("uint256,uint256,uint256", [24_576n * UNIT, inputReserve, 1n]),
        inputBalance: uint(inputReserve), outputBalance: uint(24_576n * UNIT),
        rate: encode("uint256,uint256,uint256,uint256,bool,uint16,uint256", [UNIT, RATE_DENOMINATOR, 1n, 1n, false, 100, 1n]),
        smallQuote: quote(UNIT), impactQuote: quote(20_000n * UNIT),
        ...overrides,
      });
    }
    it("prices JPYm through its own pool with a JPY-scaled impact quote and publishes near the JPY reference", async () => {
      jpymPool();
      const override = await fetchPrice("jpym-mento", context());
      expect(override).toMatchObject({ source: "mento-fpmm", confidence: "fallback", observedAtMode: "upstream" });
      expect(override!.price).toBeCloseTo(0.00633401079 * 1.01, 12);
      expect(storage.mock.calls[0][1]).toBe(JPYM_POOL);
      const calls = multicall.mock.calls[0][1] as Array<{ label: string; target: string; callData: string }>;
      expect(calls.find((call) => call.label === "impactQuote")).toEqual({ label: "impactQuote", target: JPYM_POOL,
        callData: `0xf140a35a${(20_000n * UNIT).toString(16).padStart(64, "0")}${JPYM.slice(2).padStart(64, "0")}` });
      for (const severe of [false, true]) {
        const asset = { id: "jpym-mento", name: "JPYm", symbol: "JPYm", pegType: "peggedJPY", price: null } as PeggedAsset;
        const applied = applyProtocolPriceOverrides({
          assets: [asset], overrides: new Map([[asset.id, { ...override!, ...(severe ? { price: 0.001 } : {}) }]]),
          validationContexts: createValidationContextResolver(),
          validationReferences: { rates: { peggedJPY: 0.00636 }, type: "fresh", updatedAt: nowSec() },
          syncStartSec: nowSec(),
        });
        expect(applied).toBe(severe ? 0 : 1);
        expect(asset.price).toBe(severe ? null : override!.price);
      }
    });
    it("fails closed below the JPY-scaled inventory floor that CHFm's 1,000-unit floor would pass", async () => {
      jpymPool(199_999n * UNIT);
      const ctx = context();
      expect(await fetchPrice("jpym-mento", ctx)).toBeNull();
      expect(ctx.lastRejectionReason).toBe("mento-fpmm:inventory");
    });
    it("rejects the CHFm pair when read through the JPYm route", async () => {
      pool();
      expect(await fetchPrice("jpym-mento", context())).toBeNull();
    });
  });
});
