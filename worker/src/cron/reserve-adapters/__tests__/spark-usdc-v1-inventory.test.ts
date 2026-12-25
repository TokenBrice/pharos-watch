import { afterEach, describe, expect, it, vi } from "vitest";
import { TRACKED_SOURCE_COINS, ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { computeLiveReserveConfigFingerprint, LiveReservesConfigSchema, parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { buildReviewedReserveClassifications } from "../../../lib/safety-score-v9/extension";
import { fetchSparkUsdcV1InventoryReserves } from "../spark-usdc-v1-inventory";
import type { AdapterContext } from "../types";
import {
  adapterFixture,
  expectedSlice,
  expectAdapterWarning,
  installAdapterNetwork,
  type AdapterRpcValue,
  evaluateAdapterSnapshotAdmission,
  runAdapter,
  expectWarnings,
  type AdapterNetworkSpec,
} from "./reserve-adapter.test-support";
import { SPARK_INVENTORY_NETWORK, SPARK_L2_ZERO_RPC } from "./fixtures/identity-bound-reserve-readers";
import {
  MONOLITH_LENDER_COIN,
  MONOLITH_LENDER_NOW_SEC,
  MONOLITH_LENDER_PIN,
  collateralPriceWord,
  pinnedNetwork,
} from "./fixtures/numeric-corpus-fixtures";
import { adaptIdleCdoEpochVariantSnapshot, type IdleCdoEpochVariantSnapshot } from "../idle-cdo-epoch-variant";
import { getReserveAdapter } from "../index";
import { validateAdapterOutput } from "../validate";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

const VAULT = "0xbc65ad17c5c0a2a4d159fa5a503f4992c7b545fe";
const SUSDS = "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const PSM = "0xa188eec8f81263234da3622a406892f3d630f98c";
const DAI_PSM = "0xf6e72db5454dd049d0788e411b06cfaf16853042";
const SUPPLY = 160355449716788777022751169n;
const RECEIPT_VALUE = 178319360712216484513248851n;
const NAV = 178319360712216n;
const WAD = 10n ** 18n;
const FLOOR = 10n ** 12n;
const BALANCE = `0x70a08231${VAULT.slice(2).padStart(64, "0")}`;
const conversion = (value: bigint) => `0x07a2d13a${value.toString(16).padStart(64, "0")}`;
const coin = { id: "susdc-spark-v1", contracts: [
  { chain: "ethereum", address: VAULT, decimals: 18 },
  { chain: "arbitrum", address: "0x940098b108fb7d0a7e374f6eded7760787464609", decimals: 18 },
  { chain: "base", address: "0x3128a0f7f0ea68e7b7c9b00afa7e41045828e858", decimals: 18 },
  { chain: "optimism", address: "0xcf9326e24ebffbef22ce1050007a43a3c0b6db55", decimals: 18 },
  { chain: "unichain", address: "0x14d9143becc348920b68d123687045db49a016c6", decimals: 18 },
] };
const config = { inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } } } as const;

// Embedded historical raw eth_call captures:
// 2026-10-07T21:13:46Z..21:15:17Z via https://api-ethereum-mainnet-erigon.n.dwellir.com.
// All state reads: block 26143056, hash 0x89f40231094f9e32ac24584fe0e0410dadfa93508d21d99b3397a9fcfca72b39.
const RAW_PIN: Record<string, AdapterRpcValue> = {
  [`${VAULT}:0x38d52e0f`]: "0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  [`${VAULT}:0x01e1d114`]: "0x0000000000000000000000000000000000000000000000000000a22e3626de18",
  [`${VAULT}:0x18160ddd`]: "0x00000000000000000000000000000000000000000084a49658ff0a993fb181c1",
  [`${VAULT}:0x58b8f19c`]: "0x000000000000000000000000a3931d71877c0e7a3148cb7eb4463524fec27fbd",
  [`${VAULT}:0x04bda262`]: "0x000000000000000000000000a188eec8f81263234da3622a406892f3d630f98c",
  [`${VAULT}:0xaaf10f42`]: "0x000000000000000000000000f943cb8d5f06f2bbf352878ebef3ec5c537a20ba",
  [`${VAULT}:0x3e413bee`]: "0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  [`${SUSDS}:0x4cf282fb`]: "0x000000000000000000000000dc035d45d973e3ec169d2276ddab16f1e407384f",
  [`${PSM}:0xcccef9e2`]: "0x00000000000000000000000037305b1cd40574e4c5ce33f8e8306be057fd7341",
  [`${PSM}:0x04bda262`]: "0x000000000000000000000000f6e72db5454dd049d0788e411b06cfaf16853042",
  [`${SUSDS}:${BALANCE}`]: "0x00000000000000000000000000000000000000000084a49658ff0a993fb181c1",
  [`${SUSDS}:${conversion(SUPPLY)}`]: "0x000000000000000000000000000000000000000000938097e9fd408c4296f653",
  [`${VAULT}:${conversion(SUPPLY)}`]: "0x0000000000000000000000000000000000000000000000000000a22e3626de18",
  [`${USDC}:${BALANCE}`]: "0x00000000000000000000000000000000000000000000000000000000000f55a1",
  [`${USDS}:${BALANCE}`]: "0x00000000000000000000000000000000000000000000000000098fdde03c5548",
  [`${DAI_PSM}:0xf4b9fa75`]: "0x0000000000000000000000006b175474e89094c44da98b954eedeac495271d0f",
  [`${DAI}:${BALANCE}`]: "0x0000000000000000000000000000000000000000000000000000000000000000",
};

function read(
  overrides: Record<string, AdapterRpcValue> = {},
  observedBlock?: AdapterContext["observedBlock"],
) {
  const network = installAdapterNetwork({
    chains: SPARK_INVENTORY_NETWORK.chains,
    rpc: { ...RAW_PIN, ...SPARK_L2_ZERO_RPC, ...overrides },
    block: {
      number: 26143056,
      timestamp: 1791406775,
      hash: "0x89f40231094f9e32ac24584fe0e0410dadfa93508d21d99b3397a9fcfca72b39",
    },
  });
  return {
    network,
    result: fetchSparkUsdcV1InventoryReserves(coin, config, new AbortController().signal, {
      chainRpcs: network.chainRpcs,
      nowSec: 1791407717,
      observedBlock,
    }),
  };
}


describe("Spark V1 local receipt inventory", () => {
  afterEach(() => vi.restoreAllMocks());

  it("invalidates retained Ethereum-only snapshots with the version-two catalog binding", () => {
    const authored = TRACKED_SOURCE_COINS.find((entry) => entry.id === coin.id)?.liveReservesConfig;
    if (!authored) throw new Error("Missing Spark live reserve binding");
    expect(authored.version).toBe(2);
    expect(LiveReservesConfigSchema.safeParse(authored).success).toBe(true);
    const previous = { ...authored, version: 1 };
    expect(LiveReservesConfigSchema.safeParse(previous).success).toBe(false);
    expect(computeLiveReserveConfigFingerprint(authored)).not.toBe(computeLiveReserveConfigFingerprint(previous));
  });

  it("uses each chain's own numbered state and the oldest pin, even with a primary anchor", async () => {
    // Deliberately different synthetic headers expose accidental Ethereum-anchor reuse.
    const anchors = coin.contracts.map(({ chain }, index) => ({
      chain,
      number: 30_000_000 + index,
      timestamp: 1791406775 - index * 60,
    }));
    const overrides: Record<string, AdapterRpcValue> = {};
    for (const anchor of anchors.slice(1)) {
      overrides[`${anchor.chain}:eth_getBlockByNumber`] = anchor;
    }
    const { result, network } = read(overrides, anchors[0]);
    const observed = await result;
    expect(observed.metadata?.sourceTimestamp).toBe(anchors[4].timestamp);
    expect(observed.metadata?.details?.observedBlocks).toEqual(anchors);
    for (const anchor of anchors) {
      const calls = network.rpcCalls.filter((call) => call.method === "eth_call" && call.chain === anchor.chain);
      expect(new Set(calls.map((call) => call.block))).toEqual(new Set([`0x${anchor.number.toString(16)}`]));
    }
  });

  it.each(coin.contracts)("rejects a missing $chain deployment before reading any partial book", async ({ chain }) => {
    const network = installAdapterNetwork({});
    await expect(fetchSparkUsdcV1InventoryReserves({
      ...coin,
      contracts: coin.contracts.filter((entry) => entry.chain !== chain),
    }, config, new AbortController().signal, { chainRpcs: network.chainRpcs })).rejects.toThrow(/deployment roster/);
  });

  it.each(coin.contracts.slice(1))("withholds the entire book for missing $chain receipt custody", async ({ address }) => {
    const susds = SPARK_L2_ZERO_RPC[`${address}:0x58b8f19c`];
    if (typeof susds !== "string") throw new Error("Missing reviewed L2 receipt");
    const token = `0x${susds.slice(-40)}`;
    const balance = `0x70a08231${address.slice(2).padStart(64, "0")}`;
    await expect(read({ [`${token}:${balance}`]: null }).result).rejects.toThrow();
  });

  it.each(coin.contracts.slice(1))("withholds mismatched $chain implementation or NAV", async ({ address }) => {
    await expect(read({ [`${address}:0xaaf10f42`]: "0x1111111111111111111111111111111111111111" }).result).rejects.toThrow();
    await expect(read({ [`${address}:0x01e1d114`]: 1n }).result).rejects.toThrow();
    await expect(read({ [`${address}:0x18160ddd`]: null }).result).rejects.toThrow();
  });

  it("values a positive L2 position through local USDC conversion rather than Ethereum sUSDS arithmetic", async () => {
    const address = "0x3128a0f7f0ea68e7b7c9b00afa7e41045828e858";
    const receipt = "0x5875eee11cf8398102fdad704c9e96607675467a";
    const shares = 10n * WAD;
    const balance = `0x70a08231${address.slice(2).padStart(64, "0")}`;
    const { result } = read({
      [`${address}:0x18160ddd`]: shares,
      [`${address}:0x01e1d114`]: 11_128_860n,
      [`${address}:${conversion(shares)}`]: 11_128_860n,
      [`${receipt}:${balance}`]: shares,
    });
    const observed = await result;
    expect(observed.slices.find((row) => row.sourceKey === "spark-usdc-v1:base:susds")?.pct).toBeGreaterThan(0);
    expect(observed.metadata?.navUsd).toBeCloseTo(178319360.712216 + 11.12886, 6);
  });

  it.each(coin.contracts.slice(1))("retains $chain idle cash and independently converts surplus receipts", async ({ chain, address }) => {
    const receipt = SPARK_L2_ZERO_RPC[`${address}:0x58b8f19c`];
    const usdc = SPARK_L2_ZERO_RPC[`${address}:0x3e413bee`];
    if (typeof receipt !== "string" || typeof usdc !== "string") throw new Error("Missing L2 identities");
    const balance = `0x70a08231${address.slice(2).padStart(64, "0")}`;
    const shares = 10n * WAD;
    const held = shares + WAD;
    const { result } = read({
      [`${address}:0x18160ddd`]: shares,
      [`${address}:0x01e1d114`]: 11_000_000n,
      [`${address}:${conversion(shares)}`]: 11_000_000n,
      [`${address}:${conversion(held)}`]: 12_100_000n,
      [`${receipt}:${balance}`]: held,
      [`${usdc}:${balance}`]: 2_000_000n,
    });
    const observed = await result;
    expect(observed.metadata?.navUsd).toBeCloseTo(178319360.712216 + 11, 6);
    expect(observed.metadata?.totalReserveUsd).toBeCloseTo(178319361.71986894 + 14.1, 6);
    expect(observed.slices.find((row) => row.sourceKey === `spark-usdc-v1:${chain}:usdc`)?.pct).toBeGreaterThan(0);
  });

  it("withholds an L2 receipt deficit despite excess idle cash and rejects missing surplus conversion", async () => {
    const address = coin.contracts[2].address;
    const receipt = "0x5875eee11cf8398102fdad704c9e96607675467a";
    const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const balance = `0x70a08231${address.slice(2).padStart(64, "0")}`;
    const shares = WAD;
    const base = {
      [`${address}:0x18160ddd`]: shares,
      [`${address}:0x01e1d114`]: 1_100_000n,
      [`${address}:${conversion(shares)}`]: 1_100_000n,
    };
    await expect(read({
      ...base,
      [`${receipt}:${balance}`]: shares - 1n,
      [`${usdc}:${balance}`]: 1_000_000_000_000n,
    }).result).rejects.toThrow(/receipt\/NAV mismatch/);
    await expect(read({
      ...base,
      [`${receipt}:${balance}`]: shares + 1n,
      [`${address}:${conversion(shares + 1n)}`]: null,
    }).result).rejects.toThrow();
  });

  it("replays the exact raw pin, retains dust, and values the receipt once rather than as USDC custody", async () => {
    const { result: pending, network } = read();
    const result = await pending;
    expect(result.slices).toHaveLength(3);
    expect(result.slices.map(({ sourceKey, coinId, assetClass }) => ({ sourceKey, coinId, assetClass }))).toEqual([
      { sourceKey: "spark-usdc-v1:ethereum:susds", coinId: "susds-sky", assetClass: "protocol-position" },
      { sourceKey: "spark-usdc-v1:ethereum:usdc", coinId: "usdc-circle", assetClass: "stablecoin" },
      { sourceKey: "spark-usdc-v1:ethereum:usds", coinId: "usds-sky", assetClass: "stablecoin" },
    ]);
    const gross = 178319361.71986894;
    expect(result.slices[0].pct).toBeCloseTo(178319360.71221648 / gross * 100, 12);
    expect(result.slices[1].pct).toBeCloseTo(1.004961 / gross * 100, 15);
    expect(result.slices[2].pct).toBeCloseTo(0.002691457902990664 / gross * 100, 18);
    expect(result.slices.reduce((sum, row) => sum + row.pct, 0)).toBeCloseTo(100, 12);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1791406775,
      observedBlock: { chain: "ethereum", number: 26143056, timestamp: 1791406775 },
      navUsd: 178319360.712216,
      totalReserveUsd: gross,
      details: {
        receiptBalanceRaw: SUPPLY.toString(),
        receiptAssetsRaw: RECEIPT_VALUE.toString(),
        idleUsdcRaw: "1004961",
        idleUsdsRaw: "2691457902990664",
        idleDaiRaw: "0",
        grossLocalValueRaw: "178319361719868942416239515",
        localSurplusRaw: "1007652942416239515",
        receiptSurplusRaw: "0",
        navFloorRemainderRaw: "484513248851",
      },
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
    expect(network.unmatched).toEqual([]);
    const reads = network.rpcCalls.filter((call) => call.method === "eth_call");
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads.map((call) => call.block))).toEqual(new Set(["0x18ee950"]));
    expect(reads.filter((call) => call.contract === USDC)).toHaveLength(1);
    expect(reads.some((call) => call.contract === "0x37305b1cd40574e4c5ce33f8e8306be057fd7341")).toBe(false);
  });

  it("keeps local accounting NAV distinct from an independently measured USD liability", async () => {
    const { result } = read();
    const observed = await result;
    expect(observed.metadata).toMatchObject({
      navUsd: 178319360.712216,
      totalAssetsUsd: 178319360.712216,
      details: { totalSupply: SUPPLY.toString(), obligationAssetsRaw: RECEIPT_VALUE.toString() },
    });
    expect(observed.metadata).not.toHaveProperty("supplyUsd");
    expect(observed.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it("drops successfully measured zero idle rows, without dropping the receipt identity", async () => {
    const { result } = read({ [`${USDC}:${BALANCE}`]: 0n, [`${USDS}:${BALANCE}`]: 0n });
    expect((await result).slices).toMatchObject([{ coinId: "susds-sky", pct: 100 }]);
  });

  it("recognizes a positive DAI balance and normalizes USDC6 and all three 18-decimal tokens", async () => {
    const { result } = read({
      [`${USDC}:${BALANCE}`]: 3_000_000n,
      [`${USDS}:${BALANCE}`]: 2n * WAD,
      [`${DAI}:${BALANCE}`]: 4n * WAD,
    });
    const observed = await result;
    const denominator = Number(RECEIPT_VALUE) / 1e18 + 9;
    for (const [key, value, coinId] of [["usdc", 3, "usdc-circle"], ["usds", 2, "usds-sky"], ["dai", 4, "dai-makerdao"]] as const) {
      const row = observed.slices.find((slice) => slice.sourceKey === `spark-usdc-v1:ethereum:${key}`);
      expect(row?.coinId).toBe(coinId);
      expect(row?.pct).toBeCloseTo(value / denominator * 100, 14);
    }
    expect(observed.slices).toHaveLength(4);
  });

  it("joins positive measured DAI to the actual zero-weight reviewed category without borrowing its weight", async () => {
    const { result } = read({ [`${DAI}:${BALANCE}`]: 4n * WAD });
    const observed = await result;
    const liveDai = observed.slices.find((row) => row.coinId === "dai-makerdao");
    const meta = TRACKED_SOURCE_COINS.find((entry) => entry.id === coin.id);
    if (!meta?.reserveReview || !liveDai) throw new Error("Missing Spark catalog review or measured DAI");
    const reviewedDai = meta.reserves?.find((row) => row.sourceKey === liveDai.sourceKey);
    expect(reviewedDai?.pct).toBe(0);
    expect(liveDai.pct).toBeGreaterThan(0);
    const measured = { ...liveDai, name: "Measured implementation-linked DAI" };
    // Historical RPC replay predates the current authored review: evaluate the
    // category join only after that review, without changing the measured weight.
    const reviewClock = Date.parse(`${meta.reserveReview.reviewedAt}T00:00:00Z`) / 1000 + 86400;
    const [classification] = buildReviewedReserveClassifications([measured], meta, reviewClock);
    expect(classification).toMatchObject({
      trackedAssetId: "dai-makerdao",
      assetClass: "stablecoin",
      liquidityHorizon: "unknown",
    });
    expect(classification.classificationKey).toMatch(/^registry-reviewed:/);
    expect(measured.pct).toBe(liveDai.pct);
    const [unmatched] = buildReviewedReserveClassifications(
      [{ ...measured, sourceKey: "spark-usdc-v1:ethereum:unreviewed-dai" }],
      meta,
      reviewClock,
    );
    expect(unmatched.classificationKey).toMatch(/^source-native:/);
    expect(unmatched.liquidityHorizon).toBeNull();
  });

  it.each([USDC, USDS, DAI, SUSDS])("withholds the entire result when %s balance is unavailable", async (token) => {
    await expect(read({ [`${token}:${BALANCE}`]: null }).result).rejects.toThrow();
  });

  it.each([`0x${"0".repeat(65)}`, `0x${"0".repeat(128)}`, `0x${"z".repeat(64)}`])("rejects malformed balance payload %s instead of a measured zero", async (raw) => {
    await expect(read({ [`${DAI}:${BALANCE}`]: raw }).result).rejects.toThrow();
  });

  it.each([
    `${VAULT}:0xaaf10f42`,
    `${SUSDS}:0x4cf282fb`,
    `${DAI_PSM}:0xf4b9fa75`,
    `${VAULT}:0x18160ddd`,
    `${VAULT}:0x01e1d114`,
    `${VAULT}:${conversion(SUPPLY)}`,
    `${SUSDS}:${conversion(SUPPLY)}`,
  ])("withholds unavailable identity, obligation, and conversion read %s", async (key) => {
    await expect(read({ [key]: null }).result).rejects.toThrow();
  });

  it.each([
    [VAULT, "0xaaf10f42"], [VAULT, "0x38d52e0f"], [VAULT, "0x3e413bee"],
    [VAULT, "0x58b8f19c"], [VAULT, "0x04bda262"], [SUSDS, "0x4cf282fb"],
    [PSM, "0x04bda262"], [PSM, "0xcccef9e2"], [DAI_PSM, "0xf4b9fa75"],
  ])("withholds independent inventory when %s/%s identity drifts", async (contract, selector) => {
    await expect(read({ [`${contract}:${selector}`]: "0x1111111111111111111111111111111111111111" }).result).rejects.toThrow();
  });

  it("rejects even a one-share-unit receipt deficit despite abundant idle USDC", async () => {
    await expect(read({
      [`${SUSDS}:${BALANCE}`]: SUPPLY - 1n,
      [`${USDC}:${BALANCE}`]: 1_000_000_000_000_000n,
    }).result).rejects.toThrow();
  });

  it("values independently held excess receipts using their own conversion and preserves genuine surplus", async () => {
    const excess = SUPPLY + WAD;
    const extraValue = 1_112_025_000_000_000_000n;
    const { result: pending, network } = read({
      [`${SUSDS}:${BALANCE}`]: excess,
      [`${SUSDS}:${conversion(excess)}`]: RECEIPT_VALUE + extraValue,
    });
    const result = await pending;
    expect(result.metadata?.details).toMatchObject({
      receiptBalanceRaw: excess.toString(),
      receiptAssetsRaw: (RECEIPT_VALUE + extraValue).toString(),
      receiptSurplusRaw: WAD.toString(),
      localSurplusRaw: (1_007_652_942_416_239_515n + extraValue).toString(),
    });
    const navUsd = result.metadata?.navUsd;
    if (typeof navUsd !== "number") throw new Error("Missing numeric accounting NAV");
    expect(result.metadata?.totalReserveUsd).toBeGreaterThan(navUsd);
    expect(network.rpcCalls.some((call) => call.contract === SUSDS && call.data === conversion(excess))).toBe(true);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("rejects a missing or regressive actual-receipt conversion", async () => {
    const excess = SUPPLY + WAD;
    await expect(read({
      [`${SUSDS}:${BALANCE}`]: excess,
      [`${SUSDS}:${conversion(excess)}`]: null,
    }).result).rejects.toThrow();
    await expect(read({
      [`${SUSDS}:${BALANCE}`]: excess,
      [`${SUSDS}:${conversion(excess)}`]: RECEIPT_VALUE - 1n,
    }).result).rejects.toThrow();
  });

  it.each([0n, FLOOR - 1n])("accepts exact NAV flooring with remainder %s", async (remainder) => {
    const { result } = read({ [`${SUSDS}:${conversion(SUPPLY)}`]: NAV * FLOOR + remainder });
    expect((await result).metadata?.details?.navFloorRemainderRaw).toBe(remainder.toString());
  });

  const inconsistentAccountingCases: Record<string, AdapterRpcValue>[] = [
    { [`${VAULT}:0x01e1d114`]: NAV + 1n },
    { [`${VAULT}:${conversion(SUPPLY)}`]: NAV + 1n },
    { [`${SUSDS}:${conversion(SUPPLY)}`]: (NAV + 1n) * FLOOR },
    { [`${SUSDS}:${conversion(SUPPLY)}`]: NAV * FLOOR - 1n },
    { [`${VAULT}:0x18160ddd`]: 0n },
  ];
  it.each(inconsistentAccountingCases)("withholds inconsistent supply/NAV accounting %#", async (overrides) => {
    await expect(read(overrides).result).rejects.toThrow();
  });

  it("rejects another vault, V2 instrument, chain, or mixed-chain observation anchor", async () => {
    const signal = new AbortController().signal;
    await expect(fetchSparkUsdcV1InventoryReserves({ ...coin, id: "susdc-spark" }, config, signal)).rejects.toThrow();
    await expect(fetchSparkUsdcV1InventoryReserves({ ...coin, contracts: [{ chain: "ethereum", address: USDC, decimals: 18 }] }, config, signal)).rejects.toThrow();
    await expect(fetchSparkUsdcV1InventoryReserves(coin, { inputs: { primary: { ...config.inputs.primary, chain: "base" } } }, signal)).rejects.toThrow();
    await expect(fetchSparkUsdcV1InventoryReserves(coin, config, signal, { observedBlock: { chain: "base", number: 26143056, timestamp: 1791406775 } })).rejects.toThrow();
  });

  it("rejects unsupported parameters instead of ignoring a proposed alternate identity", async () => {
    await expect(fetchSparkUsdcV1InventoryReserves(coin, { ...config, params: { vault: USDC } }, new AbortController().signal)).rejects.toThrow();
  });
});

const ADAPTER_KEY = "monolith-lender";
const PIN = MONOLITH_LENDER_PIN;
const NOW_SEC = MONOLITH_LENDER_NOW_SEC;

describe("monolith-lender adapter", () => {
  const runMonolith = adapterFixture(ADAPTER_KEY, MONOLITH_LENDER_COIN, NOW_SEC);

  it("reads the pinned swanUSD Lender in one block-pinned Multicall and publishes debt-based cover", async () => {
    const { result, network, report } = await runMonolith(pinnedNetwork());

    expect(report.warnings).toEqual([]);
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toHaveLength(2);
    expect(result.slices[0]).toMatchObject({
      sourceKey: `monolith-lender:ethereum:${PIN.collateral}`,
      name: "wstETH collateral (Monolith Lender)",
      risk: "low",
    });
    expect(result.slices[0]!.pct).toBeCloseTo(90.30498446704837, 8);
    expect(result.slices[1]).toMatchObject({
      sourceKey: `monolith-lender:ethereum:${PIN.psmVault}`,
      name: "sUSDS PSM reserve (Monolith Lender)",
      risk: "low",
      coinId: "susds-sky",
      depType: "collateral",
    });
    expect(result.slices[1]!.pct).toBeCloseTo(9.695015532951636, 8);

    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      supplyTokens: expect.closeTo(420092.200246431, 5),
      unknownExposurePct: 0,
      redemption: {
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus: "open",
        routeStatusSource: "onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        feeBps: 0,
        blockNumber: PIN.blockNumber,
        outputAssetKeys: ["usds-sky"],
      },
      details: {
        proofKind: "monolith-lender-cdp-accounting",
        capacityBindingSource: "lender-free-psm-assets",
        capacityRatioDenominator: "coin.totalSupply()",
        collateralPriceUsd: expect.closeTo(2933.7350950331315, 6),
        collateralPriceReduceOnly: false,
        collateralAllowLiquidations: true,
        collateralFeedUpdatedAt: PIN.feedUpdatedAt,
        collateralFeedAgeSec: 44_892,
        collateralStalenessThresholdSec: 108_000,
        ratioBasis: "collateral-value-over-cdp-debt",
        freePsmAssetsRaw: PIN.freePsmAssets.toString(),
        psmVaultMaxWithdrawRaw: PIN.psmVaultMaxWithdraw.toString(),
        // The pinned book reconciles to the wei: supply is exactly recognised
        // debt plus the free PSM assets.
        supplyBackingRaw: PIN.totalSupply.toString(),
        supplyShortfallRaw: "0",
        supplyShortfallTokens: 0,
        supplyShortfallToleranceRaw: (PIN.totalSupply / 10_000n).toString(),
      },
    });
    // Ratio and totals are the pinned values: wstETH value over recognised CDP debt.
    // The shared price helper rounds the oracle to micro-dollars before valuing.
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(662_249.514, 2);
    expect(result.metadata?.totalDebtUsd).toBeCloseTo(355_887.0069934302, 6);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.68043314, 8);
    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo(64_205.19325300078, 6);
    expect(result.metadata?.redemption?.capacityRatioOfSupply).toBeCloseTo(0.1528359565, 10);
    expect(result.metadata?.redemption?.routeStatusReason).toContain(
      `freePsmAssets() is ${PIN.freePsmAssets}`,
    );

    // Exactly one Multicall3 batch, pinned to the captured block.
    const blocks = new Set(network.rpcCalls.map((call) => call.block));
    expect(blocks).toEqual(new Set([`0x${PIN.blockNumber.toString(16)}`]));
    expect(network.rpcCalls.every((call) => call.viaMulticall)).toBe(true);
    expect(network.rpcCalls).toHaveLength(20);
    expect(network.unmatched).toEqual([]);
  });

  it("admits the emitted snapshot as independent collateral evidence for the catalog coin", async () => {
    const run = await runMonolith(pinnedNetwork());
    const admission = evaluateAdapterSnapshotAdmission(run, NOW_SEC);
    expect(admission.eligible, JSON.stringify(admission.reasons)).toBe(true);
    expect(admission.freshness).toMatchObject({ stale: false });
  });

  it("publishes a reduce-only protocol oracle as degradation without closing the PSM rail", async () => {
    const { result } = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:getCollateralPrice()`]: collateralPriceWord(PIN.collateralPrice, true, true),
      }));

    expectAdapterWarning(result, "monolith-lender-oracle-degraded", "degraded");
    // The PSM sell never reads the collateral oracle, so the route stays open.
    expect(result.metadata?.redemption).toMatchObject({ routeStatus: "open", feeBps: 0 });
  });

  it.each([
    ["fails closed when the protocol oracle cannot value the collateral",
      `ethereum:${PIN.lender}:getCollateralPrice()`, collateralPriceWord(0n, true, false), /collateral oracle is unusable/],
    ["fails closed when Lender.coin() no longer resolves to the tracked contract",
      `ethereum:${PIN.lender}:coin()`, "0x0000000000000000000000000000000000000001", /coin\(\) mismatch/],
    ["fails closed when the PSM vault no longer holds the configured PSM asset",
      `ethereum:${PIN.psmVault}:asset()`, PIN.collateral, /psmVault\.asset\(\) mismatch/],
    ["fails closed rather than assuming 1:1 when the PSM sell conversion changes",
      `ethereum:${PIN.lender}:getSellAmountOut(uint256)`, 990_000_000_000_000_000n, /1:1 conversion/],
    ["fails closed when a required state read is unanswered",
      `ethereum:${PIN.lender}:freePsmAssets()`, null, /free-psm-assets/],
  ] as const)("%s", async (_name, call, reply, message) => {
    await expect(runMonolith(pinnedNetwork({ [call]: reply }), { validate: false })).rejects.toThrow(message);
  });

  it("binds capacity to the sUSDS payout ceiling when the vault pays less than the accounting", async () => {
    const ceiling = 60_000_000_000_000_000_000_000n;
    const { result } = await runMonolith(pinnedNetwork({ [`ethereum:${PIN.psmVault}:maxWithdraw(address)`]: ceiling }));

    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo(60_000, 6);
    expect(result.metadata?.details).toMatchObject({ capacityBindingSource: "psm-vault-max-withdraw" });
    expectAdapterWarning(result, "monolith-lender-psm-vault-ceiling-binds", "info");
    // Reserve composition still reports the full Lender-held PSM reserve.
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(662_249.514, 2);
  });

  it("withholds capacity and route status when the sUSDS payout ceiling is unreadable", async () => {
    const { result } = await runMonolith(pinnedNetwork({ [`ethereum:${PIN.psmVault}:maxWithdraw(address)`]: null }));

    // freePsmAssets() is the Lender's accounting limit, not proof the same-tx
    // sUSDS redemption can pay: without the payout bound neither a positive
    // capacity nor an open route may be claimed.
    const redemption = result.metadata?.redemption as Record<string, unknown> | undefined;
    expect(redemption).toBeDefined();
    expect(redemption).not.toHaveProperty("capacityUsd");
    expect(redemption).not.toHaveProperty("capacityRatioOfSupply");
    expect(redemption).not.toHaveProperty("capacityKind");
    expect(redemption).toMatchObject({
      freshnessKind: "same-run-onchain",
      routeStatus: "unknown",
      routeStatusSource: "static-config",
      feeBps: 0,
      holderEligibility: "any-holder",
    });
    expect(String(redemption?.routeStatusReason)).toMatch(/maxWithdraw\(\) .*was unreadable/);
    expect(result.metadata?.details).toMatchObject({
      capacityBindingSource: null,
      psmVaultMaxWithdrawRaw: null,
      freePsmAssetsRaw: PIN.freePsmAssets.toString(),
    });
    expectAdapterWarning(result, "monolith-lender-psm-vault-ceiling-unobserved", "info");
    // Reserve composition keeps its own successful reads.
    expect(result.slices).toHaveLength(2);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(662_249.514, 2);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.68043314, 8);
  });

  it("admits a solvent PSM-only book: measured zero debt and collateral withhold the ratio, not the reserve", async () => {
    const run = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:totalPaidDebt()`]: 0n,
        [`ethereum:${PIN.lender}:totalFreeDebt()`]: 0n,
        [`ethereum:${PIN.collateral}:balanceOf(address)`]: 0n,
        // Every coin in circulation was PSM-issued, so the PSM reserve covers it.
        [`ethereum:${PIN.coin}:totalSupply()`]: PIN.freePsmAssets,
      }));
    const { result } = run;

    expect(result.warnings).toBeUndefined();
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]).toMatchObject({
      sourceKey: `monolith-lender:ethereum:${PIN.psmVault}`,
      name: "sUSDS PSM reserve (Monolith Lender)",
      coinId: "susds-sky",
      pct: 100,
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(64_205.19325300078, 6);
    // Zero recognised debt is a measured state, not a failed read: the ratio and
    // its denominator are withheld together and the reason is machine-readable.
    expect(result.metadata?.totalDebtUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.ratioUnavailableReason).toBe("zero-liability-denominator");
    expect(result.metadata?.details).toMatchObject({
      collateralUnitsRaw: "0",
      totalPaidDebtRaw: "0",
      totalFreeDebtRaw: "0",
      debtShareOfSupply: 0,
      supplyBackingRaw: PIN.freePsmAssets.toString(),
      supplyShortfallRaw: "0",
    });
    expect(result.metadata?.details).not.toHaveProperty("ratioBasis");
    // The PSM rail and its telemetry survive the empty CDP book.
    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo(64_205.19325300078, 6);
    expect(result.metadata?.redemption).toMatchObject({
      capacityRatioOfSupply: 1,
      routeStatus: "open",
      routeStatusSource: "onchain",
    });
    // Supply never exceeds its PSM backing, so the snapshot stays clean evidence.
    expect(evaluateAdapterSnapshotAdmission(run, NOW_SEC).eligible).toBe(true);
  });

  it("marks a last-borrower write-off book as unbacked supply instead of clean PSM cover", async () => {
    // writeOff() deletes the last borrower's debt without burning its coin, so a
    // zero-debt book can still carry 420,092.20 supply while only the 64,205.19
    // PSM reserve backs it.
    const run = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:totalPaidDebt()`]: 0n,
        [`ethereum:${PIN.lender}:totalFreeDebt()`]: 0n,
        [`ethereum:${PIN.collateral}:balanceOf(address)`]: 0n,
      }));
    const { result } = run;

    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: "reserve-undercollateralized",
        severity: "warning",
        effect: "degraded",
        message: expect.stringContaining("355887.006993430199851968 tokens"),
      }),
    ]);
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]!.pct).toBe(100);
    expect(result.metadata?.details).toMatchObject({
      supplyBackingRaw: PIN.freePsmAssets.toString(),
      supplyShortfallRaw: (PIN.totalSupply - PIN.freePsmAssets).toString(),
    });
    // The measured zero debt still withholds the CDP ratio, and the PSM bound is
    // the real executable capacity: the shortfall does not alter either.
    expect(result.metadata?.ratioUnavailableReason).toBe("zero-liability-denominator");
    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo(64_205.19325300078, 6);
    expect(result.metadata?.redemption).toMatchObject({ routeStatus: "open", routeStatusSource: "onchain" });
    // Adverse evidence, never clean backing: the snapshot is stored (the warning
    // is not fatal) but stays out of independent reserve scoring.
    const admission = evaluateAdapterSnapshotAdmission(run, NOW_SEC);
    expect(admission.eligible).toBe(false);
    expect(admission.reasons).toContain("degraded-snapshot");
  });

  it("warns when recognised debt plus PSM assets no longer cover supply", async () => {
    const run = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:totalPaidDebt()`]: 100_000n * 10n ** 18n,
        [`ethereum:${PIN.lender}:totalFreeDebt()`]: 0n,
      }));
    const { result } = run;

    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }),
    ]);
    expect(result.metadata?.details).toMatchObject({
      supplyBackingRaw: (100_000n * 10n ** 18n + PIN.freePsmAssets).toString(),
      supplyShortfallRaw: (PIN.totalSupply - 100_000n * 10n ** 18n - PIN.freePsmAssets).toString(),
    });
    // This warning is about supply cover, not the CDP ratio: the ratio keeps its
    // measured denominator.
    expect(result.metadata?.totalDebtUsd).toBeCloseTo(100_000, 6);
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1);
    expect(result.metadata?.ratioUnavailableReason).toBeUndefined();
    expect(evaluateAdapterSnapshotAdmission(run, NOW_SEC).reasons).toContain("degraded-snapshot");
  });

  it("keeps a sub-tolerance shortfall visible without degrading the snapshot", async () => {
    // One token of drift sits inside the max(1 token, 1 bp of supply) tolerance,
    // so it is published in details but is not adverse evidence.
    const { result } = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:totalPaidDebt()`]: PIN.totalPaidDebt - 10n ** 18n,
      }));

    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.details).toMatchObject({
      supplyShortfallRaw: (10n ** 18n).toString(),
      supplyShortfallTokens: 1,
    });
  });

  it("values a zero collateral balance as zero instead of failing the whole snapshot", async () => {
    const { result } = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.collateral}:balanceOf(address)`]: 0n,
        // The Lender prices redemptions off the same read: with debt standing and
        // no collateral it reports reduce-only, which stays adverse evidence.
        [`ethereum:${PIN.lender}:getCollateralPrice()`]: collateralPriceWord(PIN.collateralPrice, true, true),
      }));

    expectAdapterWarning(result, "monolith-lender-oracle-degraded", "degraded");
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]!.sourceKey).toBe(`monolith-lender:ethereum:${PIN.psmVault}`);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(64_205.19325300078, 6);
    // Debt is still measured, so the ratio keeps a denominator and reports 0.
    expect(result.metadata?.totalDebtUsd).toBeCloseTo(355_887.0069934302, 6);
    expect(result.metadata?.collateralizationRatio).toBe(0);
    expect(result.metadata?.ratioUnavailableReason).toBeUndefined();
  });

  it("fails closed when every reserve bucket is measured zero", async () => {
    await expect(runMonolith(pinnedNetwork({
        [`ethereum:${PIN.psmVault}:balanceOf(address)`]: 0n,
        [`ethereum:${PIN.lender}:freePsmAssets()`]: 0n,
        [`ethereum:${PIN.collateral}:balanceOf(address)`]: 0n,
      }), { validate: false })).rejects.toThrow(/both measured zero/);
  });

  it("publishes a measured zero PSM reserve as a degraded route, never as missing capacity", async () => {
    const { result } = await runMonolith(pinnedNetwork({
        [`ethereum:${PIN.lender}:freePsmAssets()`]: 0n,
        [`ethereum:${PIN.psmVault}:balanceOf(address)`]: 0n,
        [`ethereum:${PIN.psmVault}:maxWithdraw(address)`]: 0n,
      }));

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0,
      capacityRatioOfSupply: 0,
      routeStatus: "degraded",
      routeStatusSource: "onchain",
    });
    expect(result.metadata?.redemption?.routeStatusReason).toContain("freePsmAssets() is zero");
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]!.pct).toBe(100);
  });

  it("rejects an unreadable collateral scale instead of rescaling a price by guesswork", async () => {
    await expect(runMonolith(pinnedNetwork({ [`ethereum:${PIN.collateral}:decimals()`]: 6n }), { validate: false })).rejects.toThrow(/collateral decimals drifted/);
  });

  it("keeps the catalog params pinned to the reviewed swanUSD instance", () => {
    const params = MONOLITH_LENDER_COIN.liveReservesConfig?.params as Record<string, unknown>;
    expect(params).toMatchObject({
      lenderAddress: PIN.lender,
      psmAssetUnitValueUsd: 1,
      redemptionOutputAssetKey: "usds-sky",
      collateral: { address: PIN.collateral, decimals: 18 },
      psmAsset: { address: PIN.psmAsset, decimals: 18 },
      psmVault: { address: PIN.psmVault, coinId: "susds-sky" },
    });
  });
});

const CDO = "0x433d5b175148da32ffe1e1a37a939e1b7e79be4d";
const AA_TRANCHE = "0xc26a6fa2c37b38e549a4a1807543801db684f99c";

/**
 * Live read of the FalconX credit vault at finalized Ethereum block 25882423
 * (Ethereum PublicNode, 2026-09-01). `getContractValue()` and `lastNAVAA()` are
 * both 168,514,335.693873 USDC, `lastNAVBB()` is zero, the BB tranche has zero
 * supply, and `USDC.balanceOf(cdo)` is zero — the credit cycle is fully drawn,
 * so the composition is 100% borrower receivable with no cash-equivalent slice.
 */
const LIVE_BLOCK_25882423: IdleCdoEpochVariantSnapshot = {
  cdoAddress: CDO,
  trancheAddress: AA_TRANCHE,
  tranche: "AA",
  underlyingAddress: USDC,
  underlyingDecimals: 6,
  contractValueRaw: 168_514_335_693_873n,
  unlentRaw: 0n,
  navAaRaw: 168_514_335_693_873n,
  navBbRaw: 0n,
  unclaimedFeesRaw: 0n,
  trancheSupplyRaw: 152_904_200_253_644_349_146_720n,
  epochDurationSec: 2_820_960n,
  epochEndDateSec: 1_787_567_255n,
  defaulted: false,
  epochRunning: true,
};

const PARAMS: Parameters<typeof adaptIdleCdoEpochVariantSnapshot>[1] = {
  expectJuniorTranche: true,
  creditSlice: {
    sourceKey: "idle-cdo:falconx-credit-facility",
    name: "FalconX single-obligor credit facility",
    risk: "high",
    assetClass: "private-credit",
    issuerOrObligor: "FalconX",
    riskFactors: ["credit", "counterparty", "concentration", "liquidity", "legal"],
  },
  unlentSlice: {
    sourceKey: "idle-cdo:unlent-usdc",
    name: "Unlent USDC held by the credit vault",
    risk: "medium",
    coinId: "usdc-circle",
    depType: "collateral",
    assetClass: "stablecoin",
    riskFactors: ["counterparty", "custody", "smart-contract"],
    blacklistable: true,
  },
};

function adapt(
  overrides: Partial<IdleCdoEpochVariantSnapshot> = {},
  params: Partial<Parameters<typeof adaptIdleCdoEpochVariantSnapshot>[1]> = {},
) {
  return adaptIdleCdoEpochVariantSnapshot(
    { ...LIVE_BLOCK_25882423, ...overrides },
    { ...PARAMS, ...params },
  );
}

describe("adaptIdleCdoEpochVariantSnapshot", () => {
  it("publishes the fully drawn credit cycle as one coinId-less private-credit slice", () => {
    const result = adapt();

    expect(result.slices).toEqual([
      {
        sourceKey: "idle-cdo:falconx-credit-facility",
        name: "FalconX single-obligor credit facility",
        pct: 100,
        risk: "high",
        assetClass: "private-credit",
        issuerOrObligor: "FalconX",
        riskFactors: ["credit", "counterparty", "concentration", "liquidity", "legal"],
        liquidityHorizon: "over-seven-days",
      },
    ]);
    // The whole point of the adapter: nothing links the reserve to the parent
    // stablecoin, so backing inheritance from usdc-circle cannot fire.
    expect(result.slices.every((slice) => slice.coinId === undefined)).toBe(true);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      supplyUsd: 168_514_335.693873,
      totalReserveUsd: 168_514_335.693873,
      details: {
        proofKind: "idle-cdo-epoch-variant-onchain-accounting",
        cdoAddress: CDO,
        tranche: "AA",
        unlentRaw: "0",
        receivableRaw: "168514335693873",
        juniorSubordinationUsd: 0,
      },
    });
    expect(
      validateAdapterOutput(result, {
        adapter: getReserveAdapter("idle-cdo-epoch-variant") ?? undefined,
        subjectId: "aa-falconx-mev-capital",
      }).valid,
    ).toBe(true);
  });

  it("records the missing junior first-loss buffer instead of re-rating the senior tranche", () => {
    const result = adapt();
    expectAdapterWarning(result, "idle-cdo-no-junior-subordination", "degraded");
    expect(result.slices[0]!.risk).toBe("high");
    expect(result.slices[0]!.assetClass).toBe("private-credit");
  });

  it("records a declared single-tranche vault's missing junior as info without degrading the snapshot", () => {
    const result = adapt({}, { expectJuniorTranche: false });
    expectAdapterWarning(result, "idle-cdo-no-junior-subordination", "info");
    expect(result.warnings).not.toContainEqual(
      expect.objectContaining({ effect: "degraded" }),
    );
    expect(result.slices[0]!.risk).toBe("high");
    expect(result.slices[0]!.assetClass).toBe("private-credit");
    expect(result.metadata).toMatchObject({
      supplyUsd: 168_514_335.693873,
      totalReserveUsd: 168_514_335.693873,
    });
    expect(
      validateAdapterOutput(result, {
        adapter: getReserveAdapter("idle-cdo-epoch-variant") ?? undefined,
        subjectId: "aa-falconx-mev-capital",
      }).valid,
    ).toBe(true);
  });

  it("splits an unlent underlying balance into its own tracked cash slice when one exists", () => {
    const result = adapt({ unlentRaw: 16_851_433_569_387n });

    expect(result.slices).toEqual([
      expect.objectContaining({ name: "FalconX single-obligor credit facility", pct: expect.closeTo(90, 10) }),
      expect.objectContaining({
        name: "Unlent USDC held by the credit vault",
        pct: expect.closeTo(10, 10),
        coinId: "usdc-circle",
        depType: "collateral",
        liquidityHorizon: "immediate",
      }),
    ]);
    expect(result.slices[0]).not.toHaveProperty("coinId");
    expect(result.warnings ?? []).not.toContainEqual(
      expect.objectContaining({ code: "idle-cdo-no-unlent-underlying" }),
    );
  });

  it("drops the credit liquidity horizon to unknown once the facility defaults", () => {
    const result = adapt({ defaulted: true });
    expect(result.slices[0]!.liquidityHorizon).toBe("unknown");
    expectAdapterWarning(result, "idle-cdo-defaulted");
  });

  it.each([0n, 20_000_000n])("keeps whole-vault coverage on the fee-net contract value with junior NAV %s", (navBbRaw) => {
    const basis = { navAaRaw: 100_000_000n - navBbRaw, navBbRaw, contractValueRaw: 100_000_000n };
    const baseline = adapt(basis);
    const result = adapt({ ...basis, contractValueRaw: 110_000_000n, unclaimedFeesRaw: 10_000_000n });
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 110,
      supplyUsd: 100,
      collateralizationRatio: 1.1,
      details: {
        coverageScope: "whole-vault-tranche-nav",
        compositionScope: "whole-vault-assets",
        contractValueUsd: 110,
        unclaimedFeesUsd: 10,
        holderBackingUsd: 110,
        holderLiabilitiesUsd: 100,
      },
    });
    // getContractValue() is already fee-net, so the fee balance is provenance,
    // never a second deduction; a gap against the tranche NAVs is real drift.
    expectAdapterWarning(result, "idle-cdo-nav-reconciliation-drift", "degraded");
    expect(result.metadata?.collateralizationRatio).toBe(
      result.metadata!.totalReserveUsd! / result.metadata!.supplyUsd!,
    );
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(baseline.metadata!.collateralizationRatio!);
  });

  it("replays the 2026-10-30 live read without deducting unclaimedFees twice", () => {
    // FalconX credit vault: contractValueRaw == lastNAVAA to the wei while
    // 19,742.726333 USDC of unclaimed fees are outstanding.
    const result = adapt({
      contractValueRaw: 131_977_942_544_654n,
      navAaRaw: 131_977_942_544_654n,
      navBbRaw: 0n,
      unclaimedFeesRaw: 19_742_726_333n,
    });

    expect(result.metadata).toMatchObject({
      totalReserveUsd: 131_977_942.544654,
      supplyUsd: 131_977_942.544654,
      collateralizationRatio: 1,
      details: {
        contractValueRaw: "131977942544654",
        unclaimedFeesRaw: "19742726333",
        unclaimedFeesUsd: 19_742.726333,
        holderBackingUsd: 131_977_942.544654,
        holderLiabilitiesUsd: 131_977_942.544654,
      },
    });
    expect(result.warnings ?? []).not.toContainEqual(
      expect.objectContaining({ code: "idle-cdo-nav-reconciliation-drift" }),
    );
  });

  it("fails closed on unusable vault state rather than publishing a partial composition", () => {
    expect(() => adapt({ contractValueRaw: 0n })).toThrow(/zero contract value/);
    expect(() => adapt({ trancheSupplyRaw: 0n })).toThrow(/zero AA tranche supply/);
    expect(() => adapt({ navAaRaw: 0n })).toThrow(/zero NAV for the AA tranche/);
    expect(() => adapt({ unlentRaw: 999_999_999_999_999n })).toThrow(/exceeds total contract value/);
  });
});

describe("aa-falconx-mev-capital liveReservesConfig", () => {
  const meta = ACTIVE_META_BY_ID.get("aa-falconx-mev-capital");

  it("binds the registered adapter with reviewed, on-chain-verifiable identities", () => {
    expect(meta?.liveReservesConfig?.adapter).toBe("idle-cdo-epoch-variant");
    const params = parseLiveReserveAdapterParams("idle-cdo-epoch-variant", meta?.liveReservesConfig?.params);
    expect(params.cdoAddress.toLowerCase()).toBe(CDO);
    expect(params.underlyingAddress.toLowerCase()).toBe(USDC);
    expect(params.tranche).toBe("AA");
    // The reviewed vault is single-tranche, so the missing junior is a
    // permanent structural fact (info), not a data-quality degrade.
    expect(params.expectJuniorTranche).toBe(false);
    // The credit slice must never gain a coinId: that is what routes the asset
    // onto the generic reserves path instead of inheriting Circle's reserves.
    expect(params.creditSlice).not.toHaveProperty("coinId");
    expect(params.creditSlice.assetClass).toBe("private-credit");
  });

  it("keeps the declared variant relation and its serial USDC dependency edge", () => {
    expect(meta?.variantOf).toBe("usdc-circle");
    expect(meta?.variantKind).toBe("strategy-vault");
    expect(meta?.pegReferenceId).toBe("usdc-circle");
  });
});

const ORIGIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const OUSD = "0x2a8e1e676ec238d8a992307b495b45b3feaa5e86";
const CHECK_BALANCE_SELECTOR = "0x5f515226";
const BALANCE_OF_SELECTOR = "0x70a08231";
const TOTAL_VALUE_SELECTOR = "0xd4c3eea0";
const DECIMALS_SELECTOR = "0x313ce567";
const BLOCK_NUMBER = 12345;
const BLOCK_TIMESTAMP = 1776154391;

interface OriginAssetValues {
  reserve: bigint;
  idle: bigint;
}

const ORIGIN_AMO = "0x26a02ec47acc2a3442b757f45e0a82b8e993ce11";
const ORIGIN_VAULT = "0xe75d77b1865ae93c7eaa3040b038d7aa7bc02f70";
const ORIGIN_POOL = "0x6d18e1a7faeb1f0467a77c0d293872ab685426dc";
const ORIGIN_GAUGE = "0x1ef8b6ea6434e722c916314caf8bf16c81caf2f9";
const padAddr = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

interface OriginNetworkOptions {
  reserve?: bigint;
  idle?: bigint;
  total?: bigint;
  decimals?: bigint | null;
  failed?: string;
  assets?: Record<string, OriginAssetValues>;
  amo?: { check?: bigint; gaugeLp?: bigint; lpSupply?: bigint; poolOusd?: bigint; poolUsdc?: bigint; oToken?: string };
}

function originNetwork(options: OriginNetworkOptions = {}): AdapterNetworkSpec {
  const assets = Object.fromEntries(
    Object.entries(options.assets ?? {
      [ORIGIN_USDC.toLowerCase()]: {
        reserve: options.reserve ?? 5_000_000n * 10n ** 6n,
        idle: options.idle ?? 1_250_000n * 10n ** 6n,
      },
    }).map(([address, values]) => [address.toLowerCase(), values]),
  );
  const defaultValues = assets[ORIGIN_USDC.toLowerCase()] ?? {
    reserve: options.reserve ?? 5_000_000n * 10n ** 6n,
    idle: options.idle ?? 1_250_000n * 10n ** 6n,
  };
  const amo = options.amo;
  return {
    block: { number: BLOCK_NUMBER, timestamp: BLOCK_TIMESTAMP },
    rpc: {
      [CHECK_BALANCE_SELECTOR]: ({ contract, data }) => {
        if (options.failed && data.startsWith(options.failed)) return null;
        if (contract === ORIGIN_AMO) return amo?.check ?? 0n;
        const asset = `0x${data.slice(-40)}`.toLowerCase();
        return assets[asset]?.reserve ?? defaultValues.reserve;
      },
      [BALANCE_OF_SELECTOR]: ({ contract, data }) => {
        if (options.failed && data.startsWith(options.failed)) return null;
        if (contract === ORIGIN_GAUGE) return amo?.gaugeLp ?? 0n;
        if (data.toLowerCase().endsWith(ORIGIN_AMO.slice(2))) return 0n;
        return assets[contract]?.idle ?? defaultValues.idle;
      },
      [`${ORIGIN_AMO}:0x430bf08a`]: padAddr(ORIGIN_VAULT),
      [`${ORIGIN_AMO}:0x1a32aad6`]: padAddr(amo?.oToken ?? OUSD),
      [`${ORIGIN_AMO}:0x9642913c`]: padAddr(ORIGIN_USDC),
      [`${ORIGIN_AMO}:0x218751b2`]: padAddr(ORIGIN_POOL),
      [`${ORIGIN_AMO}:0xa6f19c84`]: padAddr(ORIGIN_GAUGE),
      [`${ORIGIN_AMO}:0x47de4b7d`]: 0n,
      [`${ORIGIN_AMO}:0xb60ce400`]: 1n,
      [`${ORIGIN_POOL}:0x18160ddd`]: amo?.lpSupply ?? 1n,
      [`${ORIGIN_POOL}:0x4903b0d1`]: ({ data }) => data.endsWith("0") ? (amo?.poolOusd ?? 0n) : (amo?.poolUsdc ?? 0n),
      [TOTAL_VALUE_SELECTOR]: ({ data }) => {
        if (options.failed && data.startsWith(options.failed)) return null;
        return options.total ?? 5_000_000n * 10n ** 18n;
      },
      [`${OUSD}:${DECIMALS_SELECTOR}`]: options.decimals === undefined ? 18n : options.decimals,
    },
  };
}

function runOrigin(
  network: AdapterNetworkSpec,
  params?: Record<string, unknown>,
  validate = true,
  coin?: Partial<StablecoinMeta>,
) {
  return runAdapter("origin-vault-balances", "ousd-origin-protocol", {
    network: installAdapterNetwork(network),
    nowSec: BLOCK_TIMESTAMP,
    ...(params ? { params } : {}),
    ...(coin ? { coin } : {}),
    ...(validate ? {} : { validate: false as const }),
  });
}

describe("fetchOriginVaultBalancesReserves", () => {
  it("uses OUSD vault checkBalance and reconciles against totalValue", async () => {
    const { result, network } = await runOrigin(originNetwork());
    expect(result.metadata?.observedBlock).toEqual({ chain: "ethereum", number: BLOCK_NUMBER, timestamp: BLOCK_TIMESTAMP });
    expect(network.rpcCalls.every((call) => call.block === `0x${BLOCK_NUMBER.toString(16)}`)).toBe(true);

    const bound = result.slices[0]!.boundedFacts?.[0];
    expect(bound).toMatchObject({
      kind: "currently-liquid-fraction",
      scope: { kind: "exposure", exposureKey: result.slices[0]!.sourceKey },
      asOfSec: BLOCK_TIMESTAMP,
      currentlyWithdrawable: 1_250_000,
      totalHeld: 5_000_000,
      snapshotAtSec: BLOCK_TIMESTAMP,
      provenance: { kind: "producer-observation", sourceGenerationId: `ethereum:${BLOCK_NUMBER}` },
    });
    expect(result.slices[0]!.liquidityHorizon).toBeUndefined();
    expectWarnings(result, []);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      totalReserveUsd: 5_000_000,
      totalValueUsd: 5_000_000,
      assetCoverageRatio: 1,
      idleVaultBalances: [
        {
          name: "USDC deployed through Origin OUSD strategies",
          value: 1_250_000,
          raw: (1_250_000n * 10n ** 6n).toString(),
          coinId: "usdc-circle",
        },
      ],
      redemption: {
        capacityUsd: 1_250_000,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        sourceUrls: ["https://analytics.originprotocol.com/"],
      },
      details: {
        proofKind: "origin-vault-check-balance",
        totalValueDecimals: 18,
      },
    });
    const idleCall = network.rpcCalls.find(
      (call) => call.selector === BALANCE_OF_SELECTOR && call.contract === ORIGIN_USDC.toLowerCase(),
    );
    expect(idleCall).toMatchObject({
      contract: ORIGIN_USDC.toLowerCase(),
      data: "0x70a08231000000000000000000000000e75d77b1865ae93c7eaa3040b038d7aa7bc02f70",
    });
    expect(network.rpcCalls.filter((call) => call.selector === DECIMALS_SELECTOR).map((call) => call.contract))
      .toEqual([OUSD]);
  });

  it("scales totalValue by the decimals read at the pinned block instead of an assumed 18", async () => {
    const { result } = await runOrigin(
      originNetwork({ decimals: 6n, total: 5_000_000n * 10n ** 6n }),
      undefined,
      true,
      { contracts: [{ chain: "ethereum", address: OUSD, decimals: 6 }] },
    );

    expect(result.metadata).toMatchObject({
      totalValueUsd: 5_000_000,
      assetCoverageRatio: 1,
      unknownExposurePct: 0,
      details: { totalValueDecimals: 6 },
    });
    expect(result.slices).toHaveLength(1);
    expectWarnings(result, []);
  });

  it("fails closed when the decimals read disagrees with the reviewed deployment or fails", async () => {
    await expect(runOrigin(originNetwork({ decimals: 6n }), undefined, false))
      .rejects.toThrow(/totalValue scale drifted \(decimals\(\) 6, reviewed 18\)/);
    await expect(runOrigin(originNetwork({ decimals: null }), undefined, false))
      .rejects.toThrow(/decimals\(\) probe failed/);
  });

  it("distinguishes failed invested, idle and total-value probes", async () => {
    for (const [failed, message] of [
      [CHECK_BALANCE_SELECTOR, /checkBalance failed/],
      [BALANCE_OF_SELECTOR, /idle balance probe failed/],
      [TOTAL_VALUE_SELECTOR, /totalValue probe failed/],
    ] as const) {
      await expect(runOrigin(originNetwork({ failed }), undefined, false)).rejects.toThrow(message);
    }
  });

  it("rejects zero total value and zero aggregate reserves independently", async () => {
    await expect(runOrigin(originNetwork({ reserve: 100n * 10n ** 6n, total: 0n }), undefined, false))
      .rejects.toThrow(/totalValue probe failed/);
    await expect(runOrigin(originNetwork({ reserve: 0n, total: 100n * 10n ** 18n }), undefined, false))
      .rejects.toThrow(/zero reserve value/);
  });

  it("degrades incomplete asset coverage without confusing idle liquidity with backing", async () => {
    const { result } = await runOrigin(originNetwork({
      reserve: 80n * 10n ** 6n,
      idle: 20n * 10n ** 6n,
      total: 100n * 10n ** 18n,
    }));
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 80, totalValueUsd: 100, assetCoverageRatio: 0.8,
      redemption: { capacityUsd: 20 },
    });
    expectWarnings(result, ["origin-vault-coverage-gap"]);
  });

  it("normalizes mixed asset decimals and sums idle capacity separately", async () => {
    const assets = [
      { address: "0x1111111111111111111111111111111111111111", decimals: 6, name: "USDC", risk: "low" },
      { address: "0x2222222222222222222222222222222222222222", decimals: 18, name: "DAI", risk: "low" },
    ];
    const { result } = await runOrigin(
      originNetwork({
        assets: {
          [assets[0]!.address]: { reserve: 40n * 10n ** 6n, idle: 7n * 10n ** 6n },
          [assets[1]!.address]: { reserve: 60n * 10n ** 18n, idle: 11n * 10n ** 18n },
        },
        total: 100n * 10n ** 18n,
      }),
      { assets, curveAmoStrategies: undefined },
    );
    expect(result.slices).toEqual([
      expectedSlice("origin-vault-balances:0x2222222222222222222222222222222222222222", "DAI", 60, "low"),
      expectedSlice("origin-vault-balances:0x1111111111111111111111111111111111111111", "USDC", 40, "low"),
    ]);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 100, assetCoverageRatio: 1, redemption: { capacityUsd: 18 } });
    expectWarnings(result, []);
  });

  it("deducts self-held Curve AMO OUSD into a selfReferential slice and fails closed on identity drift", async () => {
    const { result } = await runOrigin(originNetwork({
      reserve: 5_667_748_000_000n, idle: 14_000_000n, total: 5_667_748n * 10n ** 18n,
      amo: { check: 698_020_000_000n, gaugeLp: 100n, lpSupply: 100n, poolOusd: 415_000n * 10n ** 18n, poolUsdc: 283_029_000_000n },
    }));
    expect(result.slices).toMatchObject([
      { sourceKey: `origin-vault-balances:${ORIGIN_USDC.toLowerCase()}`, coinId: "usdc-circle" },
      { sourceKey: `origin-vault-balances:self-held:${ORIGIN_AMO}`, risk: "very-high", selfReferential: true },
    ]);
    expect(result.slices[1]!.pct).toBeCloseTo(415_000 / 5_667_748 * 100, 3);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 5_252_748, assetCoverageRatio: 1, details: { selfReferentialValueUsd: 415_000 } });
    expectWarnings(result, []);
    await expect(runOrigin(originNetwork({ amo: { oToken: ORIGIN_USDC } }), undefined, false)).rejects.toThrow(/oToken mismatch/);
  });

});
