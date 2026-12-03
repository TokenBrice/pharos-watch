import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters } from "viem/utils";
import { sha256Hex } from "@shared/lib/sha256";
import { loadFreshFxRates } from "../../cron/sync-stablecoins/shared";
import { MENTO_POOL_EXCHANGE_ABI_PARAMETERS, MENTO_POOL_SPREAD_FIXIDITY_SCALE } from "@shared/lib/mento-contracts";
import type { PeggedAsset } from "../../cron/sync-stablecoins/enrich-prices-shared";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { buildChainRpcs } from "../chain-registry";
import { fetchMentoBrokerPrice as fetchPrice, mentoBrokerProvider } from "../authoritative-price-sources/mento-broker";
import { fetchAuthoritativeLivePriceOverrides } from "../authoritative-price-sources";
import { classifyPrimaryDepegTrust } from "../depeg-trust-policy";
import { evaluateStablecoinActivePriceCoverage } from "../stablecoin-publication-coverage";
import { applyProtocolPriceOverrides, createValidationContextResolver, settleNominalPriceReferences } from "../../cron/sync-stablecoins/pricing";
import { fetchMentoFpmmPrice, mentoFpmmProvider } from "../authoritative-price-sources/mento-fpmm";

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

const nowSec = () => Math.floor(Date.now() / 1000);
const head = (offset = -2) => ({ number: 100, timestamp: nowSec() + offset, hash: `0x${"ab".repeat(32)}` });
const UNIT = 10n ** 18n;
const BROKER = "0x777a8255ca72412f0d706dc03c9d1987306b4cad", USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const routes: Record<string, [`0x${string}`, `0x${string}`, bigint, bigint]> = {
  "cadm-mento": ["0xff4ab19391af240c311c54200a492233052b6325", "0x20869cf54ead821c45dfb2ab0c23d2e10fbb65a4", 720_000n, 1_000n],
  "audm-mento": ["0x7175504c455076f15c04a2f90a8e352281f492f9", "0x646bd504c3864ea5b8a6b6d25743721f61864a07", 720_000n, 1_000n],
  "copm-mento": ["0x8a567e2ae79ca692bd748ab832081c45de4041ea", "0x0196d1f4fda21fa442e53eaf18bf31282f6139f1", 320n, 1_000_000n],
  "xofm-mento": ["0x73f93dcc49cb8a239e2032663e9475dd5ef29a08", "0x43620310c2feadbfecfd71b5a93e6e28946d64a5", 1_700n, 1_000_000n],
  "zarm-mento": ["0x4c35853a3b4e647fd266f4de678dcc8fec410bf6", "0x17ef04af0c52465694a841552fc2415169b1114c", 60_000n, 1_000n],
};
const encode = (types: string, values: readonly unknown[]) => encodeAbiParameters(parseAbiParameters(types), values);
const uint = (x: bigint) => encode("uint256", [x]);
const address = (x: string) => encode("address", [x]);
const config = (limit = 10_000, flags = 4) => encode("uint32,uint32,int48,int48,int48,uint8", [0, 0, 0, 0, limit, flags]);
function context() { return { assetsById: new Map([["cusd-celo", { id: "cusd-celo", price: 1.01, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: nowSec() - 20, priceObservedAtMode: "upstream" } as PeggedAsset]]) }; }
function fixture(overrides: Record<string, `0x${string}`> = {}, spread = 0n, id = "cadm-mento") {
  const [token, feed, rate, depth] = routes[id];
  const quote = rate * UNIT / 1_000_000n;
  const values: Record<string, `0x${string}`> = {
    reserve: address("0x9380fa34fd9e4fd14c06305fd7b6199089ed4eb9"), managerBroker: address(BROKER), inputBroker: address(BROKER),
    oracle: address("0xefb84935239dacdecf7c5ba76d8de40b077b7b33"), breaker: address("0x303ed1df62fa067659b586ebee8de0ece824ab39"),
    provider: encode("bool", [true]), outputMinter: encode("bool", [true]), inputStable: encode("bool", [true]), outputStable: encode("bool", [true]),
    inputDecimals: uint(18n), outputDecimals: uint(18n),
    inputImplementation: address("0x434563b0604be100f04b7ae485bcafe3c9d8850e"), outputImplementation: address("0x815795c30d0758a297b08cd4e0643620c974c318"),
    brokerImplementation: address("0x1b78f6acd05e7bcb00f74863bfd8a7c264143e37"), managerImplementation: address("0xc016174b60519bdc24433d4ed2cff6c1efac7881"),
    pool: encodeAbiParameters(MENTO_POOL_EXCHANGE_ABI_PARAMETERS, [{ asset0: USDM, asset1: token, pricingModule: USDM, bucket0: 100_000n * UNIT, bucket1: 100_000n * UNIT, lastBucketUpdate: 1n, config: { spread, referenceRateFeedID: feed, referenceRateResetFrequency: 360n, minimumReports: 1n, stablePoolResetSize: 100_000n * UNIT } }]),
    mode: uint(0n), oracleTime: uint(BigInt(nowSec() - 60)), oracleCount: uint(1n), expired: encode("bool,address", [false, USDM]),
    small: uint(quote), depth: uint(quote * depth), inputLimits: config(depth > 10_000n ? 2_000_000 : 10_000), outputLimits: config(),
    inputState: encode("uint32,uint32,int48,int48,int48", [0, 0, 0, 0, 0]), outputState: encode("uint32,uint32,int48,int48,int48", [0, 0, 0, 0, 0]), ...overrides,
  };
  multicall.mockImplementation(async (_chain, calls) => calls.map(({ label }: { label: string }) => ({ label, success: true, returnData: values[label] })));
  return values;
}
describe("Mento V2 Broker guarded prices", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  beforeEach(() => { vi.clearAllMocks(); vi.spyOn(Date, "now").mockReturnValue(1_789_480_000_000); latestHeader.mockReset().mockResolvedValue(head()); blockHeader.mockReset().mockResolvedValue(head()); fixture(); });
  it.each<Record<string, `0x${string}`>>([
    { mode: uint(1n) }, { brokerImplementation: address(USDM) }, { oracleTime: uint(1n) }, { inputLimits: config(999) },
  ])("validates each route in a reused context: %j", async (bad) => {
    latestHeader.mockResolvedValue(head(60));
    blockHeader.mockResolvedValue(head(60));
    for (const success of [false, true]) {
      const shared = context(); latestHeader.mockClear();
      fixture(success ? {} : bad);
      expect(await fetchPrice("cadm-mento", shared) !== null).toBe(success);
      fixture(success ? bad : {}, 0n, "audm-mento");
      expect(await fetchPrice("audm-mento", shared) !== null).toBe(!success);
      expect(latestHeader).toHaveBeenCalledTimes(2);
      expect(multicall.mock.calls.slice(-2).map((c) => [c[2], c[1].length])).toEqual([[100, 26], [100, 26]]);
    }
  });
  it("rejects a closing-header reorg and reads a fresh header on retry", async () => {
    const shared = context();
    expect(await fetchPrice("cadm-mento", shared)).not.toBeNull();
    fixture({}, 0n, "audm-mento");
    blockHeader.mockResolvedValueOnce({ ...head(), hash: "0xbb" });
    expect(await fetchPrice("audm-mento", shared)).toBeNull();
    expect(await fetchPrice("audm-mento", shared)).not.toBeNull();
    expect(latestHeader).toHaveBeenCalledTimes(3);
  });
  it("pins once per candidate and rechecks the numbered block within the candidate budget", async () => {
    const shared = context();
    expect(await fetchPrice("cadm-mento", shared)).not.toBeNull();
    const later = Date.now() + 298_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    shared.assetsById.get("cusd-celo")!.priceObservedAt = Math.floor(later / 1000) - 20;
    latestHeader.mockResolvedValue(head());
    blockHeader.mockResolvedValue(head());
    fixture({}, 0n, "audm-mento");
    expect(await fetchPrice("audm-mento", shared)).not.toBeNull();
    const rpcOptions = expect.objectContaining({ timeoutMs: 1_000, maxRetries: 0, extraRpcUrls: ["https://forno.celo.org"] });
    expect(latestHeader).toHaveBeenCalledTimes(2);
    expect(latestHeader).toHaveBeenLastCalledWith("celo", "latest", rpcOptions);
    expect(blockHeader).toHaveBeenCalledTimes(2);
    expect(blockHeader).toHaveBeenLastCalledWith("celo", 100, rpcOptions);
    expect(multicall).toHaveBeenLastCalledWith("celo", expect.any(Array), 100, expect.objectContaining({ stateBlockHash: head().hash }));
  });
  it("completes the Broker candidate through PublicNode when dRPC and Forno stall", async () => {
    const rpc = await vi.importActual<typeof import("../evm-rpc")>("../evm-rpc");
    const chainRpcs = buildChainRpcs(undefined, "test-key");
    const [drpc, forno, publicNode] = chainRpcs.get("celo")!.endpoints.map(({ url }) => url);
    const values = fixture();
    const block = head();
    const header = { number: `0x${block.number.toString(16)}`, timestamp: `0x${block.timestamp.toString(16)}`, hash: block.hash };
    let aggregate: `0x${string}`;
    latestHeader.mockImplementationOnce(rpc.fetchEvmBlockHeaderAtTag);
    blockHeader.mockImplementationOnce(rpc.fetchEvmBlockHeader);
    multicall.mockImplementationOnce((chain, calls: Parameters<typeof rpc.fetchEvmMulticall3Aggregate3AtBlock>[1], height, options) => {
      aggregate = encode("(bool,bytes)[]", [calls.map(({ label }) => [true, values[label]])]);
      return rpc.fetchEvmMulticall3Aggregate3AtBlock(chain, calls, height, options);
    });
    const transport = mockFetch([
      { match: drpc, respond: () => ({ stall: true }) },
      { match: forno, respond: () => ({ stall: true }) },
      { match: publicNode, matchBody: "eth_getBlockByNumber", body: { id: 1, result: header } },
      { match: publicNode, respond: () => ({ body: { id: 1, result: aggregate } }) },
    ]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 6_000);
    const result = expect(fetchPrice("cadm-mento", { ...context(), chainRpcs }, deadline.signal))
      .resolves.toMatchObject({ source: "mento-broker", price: 0.7272 });
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(transport.getHistory().map(({ url }) => new URL(url).hostname))
      .toEqual([drpc, forno, publicNode, publicNode, publicNode].map((url) => new URL(url).hostname));
  });
  it("rechecks parent and cancellation", async () => {
    const shared = context();
    expect(await fetchPrice("cadm-mento", shared)).not.toBeNull();
    shared.assetsById.get("cusd-celo")!.priceObservedAt = nowSec() - 300;
    expect(await fetchPrice("audm-mento", shared)).toBeNull();
    shared.assetsById.get("cusd-celo")!.priceObservedAt = nowSec();
    await expect(fetchPrice("audm-mento", shared, AbortSignal.abort())).rejects.toThrow();
    expect(multicall).toHaveBeenCalledTimes(1);
  });
  it.each([["unavailable", null], [null, 1], [null, 60], ["future", 61], ["stale", -300]] as const)("reports block-age-%s at offset %s", async (reason, offset) => {
    const ctx = { ...context(), lastRejectionReason: null as string | null };
    latestHeader.mockResolvedValue(offset == null ? null : head(offset));
    const result = await fetchPrice("cadm-mento", ctx);
    expect(ctx.lastRejectionReason).toBe(reason && `mento-broker:block-age-${reason}`);
    expect(result?.observedAt ?? null).toBe(reason ? null : nowSec() - 60);
  });
  it.each([
    ["cadm-mento", "peggedCAD", 0.73, 0.7272],
    ["audm-mento", "peggedAUD", 0.73, 0.7272],
    ["copm-mento", "peggedCOP", 0.00032, 0.0003232],
  ])("guards %s publication", async (id, pegType, reference, expected) => {
    fixture({}, 0n, id);
    expect(mentoBrokerProvider.matches(id)).toBe(true);
    expect(await mentoBrokerProvider.fetchLivePrice!({ ...context().assetsById.get("cusd-celo")!, id }, context())).toBeNull();
    const override = await fetchPrice(id, context());
    expect(override!.price).toBeCloseTo(expected, 12);
    expect(override!.observedAt).toBe(nowSec() - 60);
    for (const severe of [false, true]) {
      const asset = { id, name: id, symbol: id, pegType, price: null } as PeggedAsset;
      const applied = applyProtocolPriceOverrides({
        assets: [asset], overrides: new Map([[id, { ...override!, ...(severe ? { price: reference / 5 } : {}) }]]),
        validationContexts: createValidationContextResolver(),
        validationReferences: { rates: { [pegType]: reference }, type: "fresh", updatedAt: nowSec() },
        syncStartSec: nowSec(),
      });
      expect(applied).toBe(severe ? 0 : 1);
      if (severe) expect(asset.price).toBeNull();
      else expect(asset.price).toBeCloseTo(expected, 12);
    }
  });
  const int48Limit = (1n << 47n) - 1n;
  const overflowingOutput = (int48Limit + 2n) * UNIT;
  it.each([
    ["unknown limit mode", { inputLimits: config(10_000, 1) }],
    ["global input exhausted", { inputLimits: config(999) }],
    ["global output exhausted", { outputLimits: config(719) }],
    ["breaker open", { mode: uint(1n) }],
    ["stale oracle", { oracleTime: uint(1n) }],
    ["insufficient reports", { oracleCount: uint(0n) }],
    ["expired reports", { expired: encode("bool,address", [true, USDM]) }],
    ["mint permission removed", { outputMinter: encode("bool", [false]) }],
    ["unreviewed input implementation", { inputImplementation: address(USDM) }],
    ["unreviewed broker implementation", { brokerImplementation: address(USDM) }],
    ["wrong decimals", { outputDecimals: uint(6n) }],
    ["over five percent impact", { depth: uint(680n * UNIT) }],
    ["malformed", { small: "0x" as const }],
    ["int48 delta overflow", {
      small: uint(overflowingOutput / 1_000n), depth: uint(overflowingOutput), outputLimits: config(Number(int48Limit)),
      outputState: encode("uint32,uint32,int48,int48,int48", [0, 0, 0, 0, Number(int48Limit)]),
    }],
    ["fractional output rounds away from zero", {
      outputLimits: config(1), outputState: encode("uint32,uint32,int48,int48,int48", [0, 0, 0, 0, -1]),
    }],
  ])("withholds %s", async (_name, overrides) => { fixture(overrides); expect(await fetchPrice("cadm-mento", context())).toBeNull(); });
  it.each([
    ["xofm-mento", "peggedXOF", 0.0017 * 1.01 / 0.98, MENTO_POOL_SPREAD_FIXIDITY_SCALE / 50n],
    ["zarm-mento", "peggedZAR", 0.06, 0n],
  ] as const)("%s prefers the verified Broker exit, failing closed", async (id, pegType, par, spread) => {
    const now = nowSec();
    const rates = JSON.stringify({ [pegType]: par });
    const meta = { usableSyncAt: now, mode: "live", ratesSha256: sha256Hex(rates),
      sourceUpdatedAtByPeg: { [pegType]: now - 60 }, sourceModeByPeg: { [pegType]: "live" },
      sourceCadenceByPeg: { [pegType]: "intraday" }, sourceDateByPeg: { [pegType]: new Date(Date.now()).toISOString().slice(0, 10) } };
    const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [
      { key: "fx-rates", value: rates, updated_at: now },
      { key: "fx-rates-meta", value: JSON.stringify(meta), updated_at: now },
    ] }) }) }) } as unknown as D1Database;
    const refs = (await loadFreshFxRates(db)).validationReferences!;
    expect(refs).toMatchObject({ sourceModeByPeg: meta.sourceModeByPeg, sourceCadenceByPeg: meta.sourceCadenceByPeg,
      sourceDateByPeg: meta.sourceDateByPeg, maxAgeSec: 21600 });
    const asset = { id, name: id, symbol: id, pegType, circulating: { [pegType]: 1e6 }, price: par,
      priceSource: "protocol-par", priceObservedAtMode: "nominal_reference", priceSyncedAt: now } as PeggedAsset;
    fixture({}, spread, id);
    const overrides = await fetchAuthoritativeLivePriceOverrides([asset, ...context().assetsById.values()], undefined, refs);
    expect(overrides.get(id)?.source).toBe("mento-broker");
    const apply = (quotes = overrides) => applyProtocolPriceOverrides({ assets: [asset], overrides: quotes,
      validationContexts: createValidationContextResolver(), validationReferences: refs, syncStartSec: now });
    apply();
    settleNominalPriceReferences([asset], now, refs);
    expect(asset.priceSource).toBe("mento-broker");
    expect(asset.priceDerivation).toMatchObject({
      inheritedFrom: "cusd-celo", parentSource: "coingecko", parentObservedAt: now - 20, parentReplaySafe: true,
    });
    if (id === "xofm-mento") expect(asset.price).toBeCloseTo(par * 0.98, 12);
    expect(await mentoBrokerProvider.fetchLivePrice!({ ...asset, priceSource: "binance", priceConfidence: "single-source", agreeSources: ["binance"] }, context())).toBeNull();
    expect(classifyPrimaryDepegTrust(asset, now)).toBe("confirm_required");
    expect(evaluateStablecoinActivePriceCoverage([asset], [id]).nominalReferenceIds).toEqual([]);
    for (const state of [{ price: NaN }, { price: 0 }, { priceObservedAt: now - 300 }, { priceObservedAt: now + 1 }, { priceObservedAtMode: "local_fetch" as const }]) {
      apply(); Object.assign(asset, state); settleNominalPriceReferences([asset], now, refs);
      expect(asset.priceSource).toBe("protocol-par");
    }
    fixture({ oracleTime: uint(BigInt(now - 240)) }, 0n, id);
    const acquired = await fetchPrice(id, { ...context(), validationReferences: refs });
    expect(acquired).not.toBeNull();
    for (const delay of [0, 80]) {
      vi.spyOn(Date, "now").mockReturnValue((now + delay) * 1000);
      const quote = delay ? acquired! : { ...overrides.get(id)!, observedAt: now - 1 };
      applyProtocolPriceOverrides({ assets: [asset], overrides: new Map([[id, quote]]),
        validationContexts: createValidationContextResolver(), validationReferences: refs, syncStartSec: now - 100 });
      settleNominalPriceReferences([asset], now - 100, refs);
      expect(asset.priceSource).toBe(delay ? "protocol-par" : "mento-broker");
      expect(asset.priceSyncedAt).toBe(now - 100);
    }
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    apply(new Map([[id, { ...overrides.get(id)!, price: par / 5 }]]));
    expect(asset.priceSource).toBe("protocol-par");
    apply(new Map());
    expect(asset.priceObservedAtMode).toBe("nominal_reference");
    expect(evaluateStablecoinActivePriceCoverage([asset], [id]).nominalReferenceIds).toEqual([id]);
    apply(); delete asset.nominalPriceReference;
    settleNominalPriceReferences([asset], now);
    expect(asset.price).toBeNull();
    fixture({ mode: uint(1n) }, 0n, id);
    expect(await fetchPrice(id, { ...context(), validationReferences: refs })).toBeNull();
    fixture({}, 0n, id);
    for (const type of ["none", "static", "stale"] as const) {
      expect(await fetchPrice(id, { ...context(), validationReferences: { ...refs, typeByPeg: { [pegType]: type } } })).toBeNull();
    }
  });
  it("rejects unknown IDs and spread", async () => {
    expect(mentoBrokerProvider.matches("toString")).toBe(false);
    expect(await fetchPrice("toString", context())).toBeNull();
    fixture({}, 21n * 10n ** 21n);
    expect(await fetchPrice("cadm-mento", context())).toBeNull();
  });

});

describe("CHFm guarded FPMM price", () => {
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
    const result = await fetchMentoFpmmPrice("chfm-mento", ctx);
    expect(ctx.lastRejectionReason).toBe(reason && `mento-fpmm:block-age-${reason}`);
    expect(result?.observedAt ?? null).toBe(reason ? null : nowSec() - 30);
  });
  it("prices a bounded executable quote using the actual fresh USDm mark and oldest dependency time", async () => {
    const ctx = context();
    const result = await fetchMentoFpmmPrice("chfm-mento", ctx);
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
    const result = expect(fetchMentoFpmmPrice("chfm-mento", { ...context(), chainRpcs }, deadline.signal))
      .resolves.toMatchObject({ source: "mento-fpmm", price: 1.208364 });
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(transport.getHistory().map(({ url }) => new URL(url).hostname))
      .toEqual([drpc, forno, publicNode, publicNode, publicNode, publicNode].map((url) => new URL(url).hostname));
  });
  it("survives shared publication validation near the CHF reference, while severe downside remains guarded", async () => {
    const override = await fetchMentoFpmmPrice("chfm-mento", context());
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
    expect(await fetchMentoFpmmPrice("chfm-mento", context())).toBeNull();
  });
  it("records a null RPC result with the pinned block", async () => {
    multicall.mockResolvedValue(null);
    const ctx = context();
    expect(await fetchMentoFpmmPrice("chfm-mento", ctx)).toBeNull();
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
    expect(await fetchMentoFpmmPrice("chfm-mento", ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe(kind === "failed-call"
      ? "mento-fpmm:state-subcall-smallQuote:block-77580896"
      : "mento-fpmm:state-batch-shape:block-77580896");
    expect(ctx.lastRejectionReason).not.toContain("secret");
  });
  it("rejects a reorg between the pinned read and closing header", async () => {
    blockHeader.mockResolvedValueOnce({ ...head(0), hash: `0x${"cd".repeat(32)}` });
    expect(await fetchMentoFpmmPrice("chfm-mento", context())).toBeNull();
  });
  it("rejects an unreviewed pool implementation before any quote", async () => {
    storage.mockResolvedValue(uint(1n));
    expect(await fetchMentoFpmmPrice("chfm-mento", context())).toBeNull();
    expect(multicall).not.toHaveBeenCalled();
  });
  it("rejects duplicate/missing multicall labels and propagates cancellation", async () => {
    multicall.mockResolvedValue(Array.from({ length: 17 }, () => ({ label: "token0", success: true, returnData: uint(1n) })));
    expect(await fetchMentoFpmmPrice("chfm-mento", context())).toBeNull();
    const controller = new AbortController();
    multicall.mockImplementation(async () => { controller.abort(); return null; });
    await expect(fetchMentoFpmmPrice("chfm-mento", context(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
  it("rejects a trusted parent already too old for the five-minute derived source", async () => {
    expect(await fetchMentoFpmmPrice("chfm-mento", context({ priceObservedAt: nowSec() - 300 }))).toBeNull();
    expect(latestHeader).not.toHaveBeenCalled();
  });
  it.each(["stale", "future"])("rejects a %s block before reading pool state", async (kind) => {
    latestHeader.mockResolvedValue(head(kind === "stale" ? -301 : 61));
    expect(await fetchMentoFpmmPrice("chfm-mento", context())).toBeNull();
    expect(multicall).not.toHaveBeenCalled();
  });
  it.each([{ priceSource: "cached" }, { priceObservedAt: 1 }, { price: null }])("requires a fresh trusted USDm parent: %j", async (overrides) => {
    expect(await fetchMentoFpmmPrice("chfm-mento", context(overrides))).toBeNull();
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
      const override = await fetchMentoFpmmPrice("jpym-mento", context());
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
      expect(await fetchMentoFpmmPrice("jpym-mento", ctx)).toBeNull();
      expect(ctx.lastRejectionReason).toBe("mento-fpmm:inventory");
    });
    it("rejects the CHFm pair when read through the JPYm route", async () => {
      pool();
      expect(await fetchMentoFpmmPrice("jpym-mento", context())).toBeNull();
    });
  });
});
