import { afterEach, describe, it, expect, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { adaptChainlinkPorResponse, type ChainlinkPorParams } from "../chainlink-por";
import {
  expectWarnings,
  expectWarningEffect,
  makePorCoin,
  makePorSupply,
  resolveAdapterCoin,
  runAdapter,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";
import { decodeAbiParameters, encodeAbiParameters, toFunctionSelector } from "viem/utils";
import usd1MetaSource from "@shared/data/stablecoins/coins/usd1-world-liberty-financial.json";
import type { IssuerNativeLiabilityScope } from "@shared/types/live-reserve-adapter-declarations";
import { adaptUsd1BundleOracle } from "../usd1-bundle-oracle";
import type { MultichainSupplyContribution, ScopedLiabilitySupply } from "../multichain-supply";
import { tronBase58ToHex } from "../../../lib/tron-address";

const TRON_SUPPLY_ENDPOINT = "https://api.trongrid.io/wallet/triggerconstantcontract";

afterEach(() => vi.restoreAllMocks());

function encodeLatestRoundData(answer: bigint, updatedAt: number): `0x${string}` {
  const word = (value: bigint) => value.toString(16).padStart(64, "0");
  return `0x${word(42n)}${word(answer)}${word(0n)}${word(BigInt(updatedAt))}${word(42n)}`;
}

interface PorNetworkOptions {
  feedAddress?: string;
  feedDecimals?: AdapterRpcValue;
  reserves?: bigint;
  updatedAt: number;
  evmSupply?: Record<string, bigint | null>;
  tokenDecimals?: Record<string, bigint>;
  tronSupply?: bigint | null;
  block?: { number?: number; timestamp?: number };
}

function porNetwork(options: PorNetworkOptions): AdapterNetworkSpec {
  const feed = options.feedAddress ?? "0xBE456fd14720C3aCCc30A2013Bffd782c9Cb75D5";
  const supply = Object.fromEntries(
    Object.entries(options.evmSupply ?? {}).map(([address, value]) => [address.toLowerCase(), value]),
  );
  const rpc: Record<string, AdapterRpcValue> = {
    [`${feed}:0x313ce567`]: options.feedDecimals ?? 8n,
    [`${feed}:0xfeaf968c`]: encodeLatestRoundData(options.reserves ?? 1_010_00000000n, options.updatedAt),
    ...Object.fromEntries(
      Object.entries(options.tokenDecimals ?? {}).map(([address, value]) => [`${address}:0x313ce567`, value]),
    ),
    "0x18160ddd": (call: { contract: string }) => Object.prototype.hasOwnProperty.call(supply, call.contract)
      ? supply[call.contract]
      : null,
  };
  const json: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(options, "tronSupply")) {
    json[TRON_SUPPLY_ENDPOINT] = options.tronSupply == null
      ? { result: { result: false } }
      : {
          result: { result: true },
          constant_result: [options.tronSupply.toString(16)],
        };
  }
  return { rpc, ...(Object.keys(json).length > 0 ? { json } : {}), ...(options.block ? { block: options.block } : {}) };
}

function runPor(
  coin: StablecoinMeta,
  config: LiveReservesConfig,
  network: AdapterNetworkSpec,
  nowSec: number,
) {
  vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
  return runAdapter("chainlink-por", { ...coin, liveReservesConfig: config }, {
    network,
    nowSec,
  });
}



const expectNoCollateralizationRatio = (result: { metadata?: { collateralizationRatio?: unknown } | null }) => expect(result.metadata?.collateralizationRatio).toBeUndefined();

describe("adaptChainlinkPorResponse", () => {
  const params: ChainlinkPorParams = {
    porFeedAddress: "0xBE456fd14720C3aCCc30A2013Bffd782c9Cb75D5",
    assetLabel: "USD Cash Reserves",
    assetRisk: "very-low",
  };

  it("returns single 100% slice with configured label and risk", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 145_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
    );
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]).toEqual({
      sourceKey: "chainlink-por:feed:0xbe456fd14720c3accc30a2013bffd782c9cb75d5",
      name: "USD Cash Reserves",
      pct: 100,
      risk: "very-low",
    });
  });

  it("includes metadata with reserves and feed info", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 145_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
      makePorSupply({
        contributions: [
          {
            chain: "ethereum",
            tokenAddress: "0x0000000000000000000000000000000000000001",
            raw: 144_000_000_000_000_000_000_000_000n,
            decimals: 18,
          },
        ],
      }),
    );
    expect(result.metadata?.totalReservesRaw).toBe("145000000000");
    expect(result.metadata?.feedDecimals).toBe(8);
    expect(result.metadata?.feedRoundId).toBe("42");
    expect(result.metadata?.feedUpdatedAt).toBe(1710000000);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 1450,
      supplyUsd: 144_000_000,
      supplyReadComplete: true,
      supplyCoverageComplete: true,
    });
  });

  it.each([
    ["XAU", "troy ounces of gold"],
    ["XAG", "troy ounces of silver"],
    ["XAU_G", "grams of fine gold"],
    ["XAG_G", "grams of fine silver"],
  ] as const)("labels %s reserves as commodity quantities instead of USD", (reserveUnit, reserveUnitLabel) => {
    const result = adaptChainlinkPorResponse(
      { reserves: 145_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      { ...params, reserveUnit },
    );

    expect(result.metadata).toMatchObject({
      reserveUnit,
      reserveUnitLabel,
      totalReserveQuantity: 1450,
      totalReservesRaw: "145000000000",
      feedDecimals: 8,
      feedRoundId: "42",
      feedUpdatedAt: 1710000000,
    });
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
  });

  it("does not emit USD supply or collateralization ratio for commodity reserves", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 99_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      { ...params, reserveUnit: "XAU" },
      makePorSupply(),
    );

    expect(result.metadata).toMatchObject({
      reserveUnit: "XAU",
      totalReserveQuantity: 990,
    });
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expectNoCollateralizationRatio(result);
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).not.toBe(true);
    expect(result.warnings?.some((w) => w.code === "por-reserve-over-supply")).not.toBe(true);
  });

  it("compares gram-denominated reserves 1:1 against token supply for gram-pegged tokens", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 99_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      { ...params, reserveUnit: "XAU_G" },
      makePorSupply(),
    );

    // 990 g of fine gold vs 1000 gram-pegged tokens (1 token = 1 g) -> 0.99
    expect(result.metadata).toMatchObject({
      reserveUnit: "XAU_G",
      reserveUnitLabel: "grams of fine gold",
      totalReserveQuantity: 990,
      supplyTokens: 1000,
      collateralizationRatio: 0.99,
    });
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).toBe(true);
    expect(result.warnings?.find((w) => w.code === "por-reserve-under-supply")?.effect).toBe("degraded");
  });

  it("degrades when reserves do not cover multichain token supply", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 99_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
      makePorSupply(),
    );

    expect(result.metadata?.collateralizationRatio).toBe(0.99);
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).toBe(true);
    expect(result.warnings?.find((w) => w.code === "por-reserve-under-supply")?.effect).toBe("degraded");
  });

  it("emits over-collateralization warning when ratio exceeds 1.1", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 160_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
      makePorSupply(),
    );

    // reserves = 1600 USD / supply = 1000 tokens -> ratio = 1.6
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.6, 5);
    expect(result.warnings?.some((w) => w.code === "por-reserve-over-supply")).toBe(true);
    expect(result.warnings?.find((w) => w.code === "por-reserve-over-supply")?.effect).toBe("degraded");
  });

  it("withholds the coverage ratio with a not-comparable scope and publishes the declared basis", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 2_567_133_466_000_000_000_000_000n, decimals: 18, roundId: 200n, updatedAt: 1710000000 },
      {
        ...params,
        reserveUnit: "XAU_G",
        liabilityScope: {
          basis: "not-comparable",
          canonicalChain: "kinesis",
          reason: "the Ethereum ERC-20 is a KMS Labs representation of Kinesis-native KAU",
        },
      },
      makePorSupply({
        contributions: [
          {
            chain: "ethereum",
            tokenAddress: "0x14dab79fd7b7b3f748d434812fd6a9aac460ea52",
            raw: 1_640_000_000_000_000_000_000_000n,
            decimals: 18,
          },
        ],
      }),
    );

    // 2,567,133.466 g of feed reserves against the 1,640,000-token readable
    // wrapper: the aggregate is a subset of the feed's reserve scope, so the
    // snapshot keeps the quantities and withholds any coverage verdict.
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(2_567_133.466, 3);
    expect(result.metadata?.supplyTokens).toBeCloseTo(1_640_000, 3);
    expectNoCollateralizationRatio(result);
    expect(result.metadata).toMatchObject({
      supplyReadComplete: true,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "not-comparable",
      liabilityScope: {
        basis: "not-comparable",
        canonicalChain: "kinesis",
        reason: "the Ethereum ERC-20 is a KMS Labs representation of Kinesis-native KAU",
      },
    });
    expectWarnings(result, ["por-supply-scope-incomplete"]);
    expectWarningEffect(result, "por-supply-scope-incomplete", "info");
    expect(result.warnings?.some((w) => w.code === "por-reserve-over-supply")).not.toBe(true);
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).not.toBe(true);
  });

  it("withholds the ratio when an unscoped roster omits a non-EVM chain", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 100_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
      makePorSupply({ omittedNonEvmChains: ["solana"] }),
    );

    const omitted = result.warnings?.find((w) => w.code === "por-supply-chain-omitted");
    expect(omitted?.severity).toBe("info");
    expect(omitted?.message).toContain("solana");
    // Every attempted read succeeded, but the readable subset is not the
    // liability: no ratio is published from it.
    expect(result.metadata).toMatchObject({
      supplyUsd: 1000,
      supplyReadComplete: true,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "liability-scope-unclassified-chain",
    });
    expectNoCollateralizationRatio(result);
  });

  it("withholds coverage when any EVM supply source fails", () => {
    const result = adaptChainlinkPorResponse(
      { reserves: 100_000_000_000n, decimals: 8, roundId: 42n, updatedAt: 1710000000 },
      params,
      makePorSupply({ omittedReadFailureChains: ["bsc"] }),
    );

    expect(result.metadata).toMatchObject({
      supplyUsd: 1000,
      supplyReadComplete: false,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "included-supply-read-failed",
    });
    expectNoCollateralizationRatio(result);
    const warning = result.warnings?.find((w) => w.code === "partial-supply-read-failure");
    expect(warning).toBeDefined();
    expect(warning?.effect).toBe("degraded");
    expect(warning?.message).toContain("bsc");
  });

  it("throws on zero reserves", () => {
    expect(() =>
      adaptChainlinkPorResponse({ reserves: 0n, decimals: 8, roundId: 1n, updatedAt: 1710000000 }, params),
    ).toThrow();
  });
});

describe("fetchChainlinkPorReserves", () => {
  const baseParams = {
    porFeedAddress: "0xBE456fd14720C3aCCc30A2013Bffd782c9Cb75D5",
    assetLabel: "USD Cash Reserves",
    assetRisk: "very-low" as const,
  };

  const config: LiveReservesConfig = {
    adapter: "chainlink-por",
    version: 3,
    semantics: "attestation-mix",
    inputs: {
      primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" },
    },
    params: baseParams,
  };

  it.each([37n, encodeLatestRoundData(8n, 1)])("rejects out-of-range or multiword feed decimals", async (feedDecimals) => {
    const now = 1_700_000_000;
    await expect(runPor(makePorCoin({ contracts: [] }), config, porNetwork({ updatedAt: now, feedDecimals }), now))
      .rejects.toThrow(/decimals/);
  });

  it("withholds the ratio when an unscoped roster has an unreadable non-EVM deployment", async () => {
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "tron", address: "TUpMhErZL2fhh4sVNULAbNKLokS4GjC1F4", decimals: 18 },
        { chain: "avalanche", address: "0x1c20e891bab6b1727d14da358fae2984ed9b59eb", decimals: 18 },
        { chain: "bsc", address: "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9", decimals: 18 },
        { chain: "solana", address: "5Wb2QwGNH5MQdBjrpqSCJk8QgKzhkjaEqE9BUmQqYuTM", decimals: 6 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 1010_00000000n,
      evmSupply: {
        "0x0000000000085d4780b73119b644ae5ecd22b376": 200_000000000000000000n,
        "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": 200_000000000000000000n,
        "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9": 200_000000000000000000n,
      },
      tronSupply: 400_000000000000000000n,
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(3);
    expect(network.requests.some((request) => request.url === TRON_SUPPLY_ENDPOINT)).toBe(true);
    // The readable EVM+Tron subset is published as a diagnostic, but without a
    // reviewed scope proving Solana is outside the liability it is not a ratio.
    expect(result.metadata?.supplyUsd).toBeCloseTo(1000, 5);
    expect(result.metadata).toMatchObject({
      supplyReadComplete: true,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "liability-scope-unclassified-chain",
    });
    expectNoCollateralizationRatio(result);
    const contributions = result.metadata?.supplyContributions as Array<{ chain: string }> | undefined;
    expect(contributions?.some((contribution) => contribution.chain === "tron")).toBe(true);
    expectWarnings(result, ["por-supply-chain-omitted"]);
    expect(result.warnings?.find((warning) => warning.code === "por-supply-chain-omitted")?.message).toContain("solana");
  });

  it("degrades and withholds coverage when the Tron totalSupply() read fails", async () => {
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "tron", address: "TUpMhErZL2fhh4sVNULAbNKLokS4GjC1F4", decimals: 18 },
        { chain: "avalanche", address: "0x1c20e891bab6b1727d14da358fae2984ed9b59eb", decimals: 18 },
        { chain: "bsc", address: "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 1010_00000000n,
      evmSupply: {
        "0x0000000000085d4780b73119b644ae5ecd22b376": 200_000000000000000000n,
        "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": 200_000000000000000000n,
        "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9": 200_000000000000000000n,
      },
      tronSupply: null,
    }), now);

    expect(network.requests.some((request) => request.url === TRON_SUPPLY_ENDPOINT)).toBe(true);
    expect(result.metadata?.supplyReadComplete).toBe(false);
    const warning = result.warnings?.find((w) => w.code === "partial-supply-read-failure");
    expect(warning).toBeDefined();
    expect(warning?.effect).toBe("degraded");
    expect(warning?.message).toContain("tron");
    expect(result.metadata?.supplyUsd).toBeCloseTo(600, 5);
    expectNoCollateralizationRatio(result);
  });

  it("does not call the Tron reader or change behavior for coins without a tron contract", async () => {
    const coin = makePorCoin({
      id: "bib01-test",
      name: "BIB01 Test",
      symbol: "BIB01T",
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "base", address: "0x1c20e891bab6b1727d14da358fae2984ed9b59eb", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 300_00000000n,
      evmSupply: {
        "0x0000000000085d4780b73119b644ae5ecd22b376": 150_000000000000000000n,
        "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": 150_000000000000000000n,
      },
    }), now);

    expect(network.requests.some((request) => request.url === TRON_SUPPLY_ENDPOINT)).toBe(false);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.0, 5);
    expect(result.warnings?.some((w) => w.code === "por-supply-chain-omitted")).not.toBe(true);
    expect(result.warnings?.some((w) => w.code === "partial-supply-read-failure")).not.toBe(true);
  });

  it("skips a contract supply probe when catalog decimals are missing", async () => {
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376" } as unknown as NonNullable<StablecoinMeta["contracts"]>[number],
        { chain: "base", address: "0x1c20e891bab6b1727d14da358fae2984ed9b59eb", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 300_00000000n,
      evmSupply: { "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": 150_000000000000000000n },
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(1);
    expect(network.rpcCalls.find((call) => call.selector === "0x18160ddd")?.contract).toBe(
      "0x1c20e891bab6b1727d14da358fae2984ed9b59eb",
    );
    expect(result.metadata?.supplyUsd).toBe(150);
    expect(result.warnings?.find((warning) => warning.code === "partial-supply-read-failure")?.message).toContain("ethereum");
  });

  it("throws when all EVM chain supply reads return null", async () => {
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "avalanche", address: "0x1c20e891bab6b1727d14da358fae2984ed9b59eb", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    await expect(runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 100_00000000n,
      evmSupply: {
        "0x0000000000085d4780b73119b644ae5ecd22b376": null,
        "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": null,
      },
    }), now)).rejects.toThrow(/chainlink-por/);
  });

  it("does not require token contracts when a commodity reserve unit is configured", async () => {
    const coin = {
      id: "kau-kinesis",
      name: "Kinesis Gold",
      symbol: "KAU",
      flags: {
        backing: "rwa-backed",
        pegCurrency: "GOLD",
        governance: "centralized",
        yieldBearing: false,
        rwa: true,
        navToken: false,
      },
    } as StablecoinMeta;
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, {
      ...config,
      params: {
        ...baseParams,
        assetLabel: "Physical gold bullion",
        reserveUnit: "XAU",
      },
    }, porNetwork({
      updatedAt: now - 60,
      reserves: 1_234_500_000_000n,
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(0);
    expect(result.metadata).toMatchObject({
      reserveUnit: "XAU",
      reserveUnitLabel: "troy ounces of gold",
      totalReserveQuantity: 12_345,
    });
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expectNoCollateralizationRatio(result);
  });

  it("compares gram feed answers against token supply for gram-pegged commodity units", async () => {
    const tokenAddress = "0x14dab79fd7b7b3f748d434812fd6a9aac460ea52";
    const coin = {
      id: "kau-kinesis",
      name: "Kinesis Gold",
      symbol: "KAU",
      flags: {
        backing: "rwa-backed",
        pegCurrency: "GOLD",
        governance: "centralized",
        yieldBearing: false,
        rwa: true,
        navToken: false,
      },
      contracts: [{ chain: "ethereum", address: tokenAddress, decimals: 18 }],
    } as StablecoinMeta;
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, {
      ...config,
      params: {
        ...baseParams,
        assetLabel: "Physical gold reserves (grams)",
        reserveUnit: "XAU_G",
      },
    }, porNetwork({
      updatedAt: now - 60,
      reserves: 256_713_346_600_000n,
      evmSupply: { [tokenAddress]: 2_386_227_834_200000000000000n },
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(1);
    expect(result.metadata).toMatchObject({
      reserveUnit: "XAU_G",
      reserveUnitLabel: "grams of fine gold",
    });
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(2_567_133.466, 3);
    expect(result.metadata?.supplyTokens).toBeCloseTo(2_386_227.8342, 3);
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(2_567_133.466 / 2_386_227.8342, 5);
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).not.toBe(true);
    expect(result.warnings?.some((w) => w.code === "por-reserve-over-supply")).not.toBe(true);
  });

  it("publishes KAU's declared not-comparable scope instead of a scope-mismatch degradation", async () => {
    // Real catalog config for kau-kinesis: the feed answers the audited Kinesis
    // Cayman fine-gold balance (2,567,133.466 g), while the only readable
    // deployment is the Ethereum representation wrapper (1,640,000 totalSupply).
    const tokenAddress = "0x14dab79fd7b7b3f748d434812fd6a9aac460ea52";
    const now = 1_700_000_000;
    const { result, network } = await runAdapter("chainlink-por", "kau-kinesis", {
      nowSec: now,
      network: porNetwork({
        feedAddress: "0xaB5Dd7DD7669072a1Ef27c0ba241120A27A1aeC3",
        feedDecimals: 18n,
        updatedAt: now - 60,
        reserves: 2_567_133_466_000_000_000_000_000n,
        evmSupply: { [tokenAddress]: 1_640_000_000_000_000_000_000_000n },
      }),
    });

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(1);
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(2_567_133.466, 3);
    expect(result.metadata?.supplyTokens).toBeCloseTo(1_640_000, 3);
    expectNoCollateralizationRatio(result);
    expect(result.metadata).toMatchObject({
      supplyCoverageComplete: false,
      ratioUnavailableReason: "not-comparable",
      liabilityScope: { basis: "not-comparable", canonicalChain: "kinesis" },
    });
    expectWarningEffect(result, "por-supply-scope-incomplete", "info");
    expect(result.warnings?.some((w) => w.code === "por-reserve-over-supply")).not.toBe(true);
    expect(result.warnings?.some((w) => w.code === "por-reserve-under-supply")).not.toBe(true);
  });

  it("omits registry-typed non-EVM chains like NEAR instead of firing EVM reads at them", async () => {
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "near", address: "tusd.near", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 150_00000000n,
      evmSupply: { "0x0000000000085d4780b73119b644ae5ecd22b376": 150_000000000000000000n },
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(1);
    const omitted = result.warnings?.find((w) => w.code === "por-supply-chain-omitted");
    expect(omitted?.severity).toBe("info");
    expect(omitted?.message).toContain("near");
    expect(result.warnings?.some((w) => w.code === "partial-supply-read-failure")).not.toBe(true);
    expect(result.metadata?.supplyReadComplete).toBe(true);
    expect(result.metadata?.supplyCoverageComplete).toBe(false);
    expectNoCollateralizationRatio(result);
  });

  it("treats a zero totalSupply read as a valid empty deployment, not a read failure", async () => {
    const coin = makePorCoin({
      id: "bib01-test",
      name: "BIB01 Test",
      symbol: "BIB01T",
      contracts: [
        { chain: "ethereum", address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
        { chain: "bsc", address: "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9", decimals: 18 },
      ],
    });
    const now = 1_700_000_000;
    const { result, network } = await runPor(coin, config, porNetwork({
      updatedAt: now - 60,
      reserves: 150_00000000n,
      evmSupply: {
        "0x0000000000085d4780b73119b644ae5ecd22b376": 150_000000000000000000n,
        "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9": 0n,
      },
    }), now);

    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd")).toHaveLength(2);
    expect(result.warnings?.some((w) => w.code === "partial-supply-read-failure")).not.toBe(true);
    expect(result.metadata?.supplyReadComplete).toBe(true);
    expect(result.metadata?.supplyUsd).toBe(150);
  });
});

// TUSD reviewed liability scope, raw values read 2026-09-27 (Moore report as of
// 08:30:30Z; Chainlink TUSD Reserves feed updatedAt 04:00:47Z; supply reads
// around 20:43:47Z). Moore attests 501,928,900.88 reserves against exactly
// 494,515,082.75 issued TUSD on Ethereum, Tron, BNB Chain and Avalanche.
describe("fetchChainlinkPorReserves with TUSD's reviewed liability scope", () => {
  const TUSD_FEED = "0xBE456fd14720C3aCCc30A2013Bffd782c9Cb75D5";
  const FEED_UPDATED_AT = 1_790_481_647;
  const SUPPLY_READ_AT = 1_790_541_827;
  const RESERVES = 501_928_900_880_000_000_000_000_000n;
  const NATIVE_SUPPLY = {
    "0x0000000000085d4780b73119b644ae5ecd22b376": 315_125_540_952_349_698_425_178_789n,
    "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9": 10_030_363_880_000_000_000_000_000n,
    "0x1c20e891bab6b1727d14da358fae2984ed9b59eb": 845_723_780_000_000_000_000_000n,
  } as const;
  const TRON_SUPPLY = 168_513_454_137_650_301_574_821_211n;
  const BRIDGED_SUPPLY = {
    "0x2e1ad108ff1d8c782fcbbb89aad783ac49586756": 183_788_690_903_223_656_091_095n,
    "0x4d15a3a2286d883af0aa1b3f21367843fac63e07": 164_752_318_710_295_684_303_626n,
    "0xcb59a0a753fdb7491d5f3d794316f1ade197b21e": 4_874_232_760_387_043_201_513n,
    "0x9879abdea01a879644185341f7af7d8343556b7a": 466_468_532_660_924_841_124_161n,
  } as const;
  const EXPECTED_SUPPLY = 494_515_082.75;
  const EXPECTED_RATIO = 501_928_900.88 / 494_515_082.75;

  function tusdNetwork(options: { tronSupply?: bigint | null; withBridgedReads?: boolean } = {}) {
    vi.spyOn(Date, "now").mockReturnValue(SUPPLY_READ_AT * 1000);
    const evmSupply: Record<string, bigint> = {
      ...NATIVE_SUPPLY,
      ...(options.withBridgedReads ? BRIDGED_SUPPLY : {}),
    };
    return porNetwork({
      feedAddress: TUSD_FEED,
      feedDecimals: 18n,
      updatedAt: FEED_UPDATED_AT,
      reserves: RESERVES,
      evmSupply,
      tokenDecimals: Object.fromEntries(Object.keys(evmSupply).map((address) => [address, 18n])),
      tronSupply: options.tronSupply === undefined ? TRON_SUPPLY : options.tronSupply,
      block: { number: 26_071_248, timestamp: SUPPLY_READ_AT },
    });
  }

  it.each([false, true])("divides Moore's reserves by native-chain supply only (bridged reads answered=%s)", async (withBridgedReads) => {
    const { result, network } = await runAdapter("chainlink-por", "tusd-trueusd", {
      nowSec: SUPPLY_READ_AT,
      network: tusdNetwork({ withBridgedReads }),
    });

    expect(result.metadata?.supplyUsd).toBeCloseTo(EXPECTED_SUPPLY, 2);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(EXPECTED_RATIO, 7);
    // Regression guard: adding the 819,883.78 bridged TUSD gave 1.0133121.
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1.0149);
    expect(result.metadata).toMatchObject({
      supplyReadComplete: true,
      supplyCoverageComplete: true,
      reserveObservedAt: FEED_UPDATED_AT,
      supplyObservedAt: { min: SUPPLY_READ_AT, max: SUPPLY_READ_AT },
      ratioSkewSec: SUPPLY_READ_AT - FEED_UPDATED_AT,
      liabilityScope: {
        basis: "issuer-native-supply",
        includedChains: ["ethereum", "tron", "bsc", "avalanche"],
        unclassifiedChains: [],
        failedChains: [],
        maxReserveSupplySkewSec: 172_800,
      },
    });
    const scope = result.metadata?.liabilityScope as { excludedChains: Array<{ chain: string }> };
    expect(scope.excludedChains.map((entry) => entry.chain)).toEqual(["polygon", "arbitrum", "optimism", "fantom", "near"]);
    expect(result.metadata?.ratioUnavailableReason).toBeUndefined();
    expect(result.warnings).toBeUndefined();
    const supplyReads = network.rpcCalls.filter((call) => call.selector === "0x18160ddd").map((call) => call.contract).sort();
    expect(supplyReads).toEqual(Object.keys(NATIVE_SUPPLY).sort());
  });

  it("withholds the ratio, never zero-filling, when an included Tron read fails", async () => {
    const { result } = await runAdapter("chainlink-por", "tusd-trueusd", {
      nowSec: SUPPLY_READ_AT,
      network: tusdNetwork({ tronSupply: null }),
    });

    expectNoCollateralizationRatio(result);
    expect(result.metadata).toMatchObject({
      supplyReadComplete: false,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "included-supply-read-failed",
      liabilityScope: { failedChains: [{ chain: "tron", reason: "totalSupply() read failed" }] },
    });
    expect((result.metadata?.supplyContributions as Array<{ chain: string }>).map((entry) => entry.chain).sort())
      .toEqual(["avalanche", "bsc", "ethereum"]);
    expectWarningEffect(result, "partial-supply-read-failure", "degraded");
  });

  it("withholds the ratio when the catalog gains a chain the scope does not classify", async () => {
    const { result, network, coin } = await runAdapter("chainlink-por", "tusd-trueusd", {
      nowSec: SUPPLY_READ_AT,
      network: tusdNetwork(),
      coin: {
        contracts: [
          ...(resolveAdapterCoin("chainlink-por", "tusd-trueusd").coin.contracts ?? []),
          { chain: "base", address: "0x00000000000000000000000000000000000000b5", decimals: 18 },
        ],
      },
    });

    expect(coin.contracts?.some((contract) => contract.chain === "base")).toBe(true);
    expectNoCollateralizationRatio(result);
    expect(result.metadata?.supplyUsd).toBeCloseTo(EXPECTED_SUPPLY, 2);
    expect(result.metadata).toMatchObject({
      supplyCoverageComplete: false,
      ratioUnavailableReason: "liability-scope-unclassified-chain",
      liabilityScope: { unclassifiedChains: ["base"] },
    });
    expectWarningEffect(result, "por-liability-scope-unclassified", "degraded");
    expect(network.rpcCalls.some((call) => call.contract === "0x00000000000000000000000000000000000000b5")).toBe(false);
  });
});

// Raw values read 2026-09-27 (docs/live-reserves.md "Reviewed liability
// scopes"): the latest bundle (2026-09-25T17:31:07Z) and the six issuer-native
// supplies read around 2026-09-27T20:43:47Z, 51 h 12 m 40 s later.
const BUNDLE_TIMESTAMP = 1_790_357_467;
const RESERVES_RAW = 4_416_592_902_739_999_770_000_000_000n;
const LATE_SUPPLY_READ_AT = 1_790_541_827;
const IN_BOUND_SUPPLY_READ_AT = BUNDLE_TIMESTAMP + 3_600;
const ETHEREUM_SUPPLY = 1_603_126_802_599_636_457_747_129_499n;
const BSC_SUPPLY = 1_392_331_528_621_688_358_307_763_324n;
const TRON_SUPPLY = 10_062_604_900_000_000_000_000_000n;
const SOLANA_SUPPLY = 1_390_641_181_372_169n;
const APTOS_SUPPLY = 20_017_233_381_117n;
const TEMPO_SUPPLY = 1_119_862_264n;
const EXPECTED_SUPPLY = 4_416_180_470.736875;
const EXPECTED_RESERVES = 4_416_592_902.74;

const USD1_ORACLE = "0x691b74146cdba162449012aa32d3cbf5df77d4c4";
const USD1_TOKEN = "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d";
const TEMPO_TOKEN = "0x20c000000000000000000000111111111e910f0f";
const BRIDGE_TOKEN = "0x111111d2bf19e43c34263401e0cad979ed1cdb61";
// Read the public Tron contract from the catalog rather than a literal so the
// secret scanner does not mistake the base58 address for a credential.
const TRON_TOKEN = usd1MetaSource.contracts.find((contract) => contract.chain === "tron")!.address;
const SOLANA_MINT = "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB";
const APTOS_METADATA = "0x05fabd1b12e39967a3c24e91b7b8f67719a6dacee74f3c8b9fb7d93e855437d2";
const TRON_SOLIDITY = "https://api.trongrid.io/walletsolidity/triggerconstantcontract";
const TRON_MULTICALL3 = "0x32a4f47a74a6810bd0bf861cabab99656a75de9e";
const SOLANA_RPC_URLS = [
  "https://api.mainnet-beta.solana.com",
  "https://api.mainnet.solana.com",
  "https://solana-rpc.publicnode.com",
];
const APTOS_REST = "https://api.mainnet.aptoslabs.com/v1";
const APTOS_LEDGER = "7386894871";


const SCOPE: IssuerNativeLiabilityScope = {
  basis: "issuer-native-supply",
  reviewedAt: "2026-09-27",
  evidenceRef: "KPMG July 2026 USD1 examination Note A",
  included: [
    { chain: "ethereum", reader: "evm-erc20" },
    { chain: "bsc", reader: "evm-erc20" },
    { chain: "tron", reader: "tron-trc20" },
    { chain: "solana", reader: "solana-spl-mint" },
    { chain: "aptos", reader: "aptos-fungible-asset" },
    { chain: "tempo", reader: "evm-erc20" },
  ],
  excluded: ["plume", "monad", "mantle", "morph-l2", "abcore", "xlayer"].map((chain) => ({
    chain,
    relation: "lock-mint-representation" as const,
    backedBy: "ethereum",
    reason: "CCIP representation backed by the Ethereum pool lock",
  })),
};

function encodeBundle(timestamp: number, reservesRaw: bigint): `0x${string}` {
  return encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(timestamp), reservesRaw]);
}

function nativeContributions(observedAt: number): MultichainSupplyContribution[] {
  return [
    { chain: "ethereum", tokenAddress: USD1_TOKEN, raw: ETHEREUM_SUPPLY, decimals: 18, observedAt },
    { chain: "bsc", tokenAddress: USD1_TOKEN, raw: BSC_SUPPLY, decimals: 18, observedAt },
    { chain: "tron", tokenAddress: TRON_TOKEN, raw: TRON_SUPPLY, decimals: 18, observedAt },
    { chain: "solana", tokenAddress: SOLANA_MINT, raw: SOLANA_SUPPLY, decimals: 6, observedAt },
    { chain: "aptos", tokenAddress: APTOS_METADATA, raw: APTOS_SUPPLY, decimals: 6, observedAt },
    { chain: "tempo", tokenAddress: TEMPO_TOKEN, raw: TEMPO_SUPPLY, decimals: 6, observedAt },
  ];
}

function scopedSupply(overrides: Partial<ScopedLiabilitySupply> = {}): ScopedLiabilitySupply {
  return {
    scope: SCOPE,
    unclassifiedChains: [],
    failedChains: [],
    contributions: nativeContributions(IN_BOUND_SUPPLY_READ_AT),
    omittedNonEvmChains: [],
    omittedNoRpcChains: [],
    omittedReadFailureChains: [],
    ...overrides,
  };
}

function adapt(supply: ScopedLiabilitySupply) {
  return adaptUsd1BundleOracle({
    bundle: encodeBundle(BUNDLE_TIMESTAMP, RESERVES_RAW),
    latestBundleTimestamp: BigInt(BUNDLE_TIMESTAMP),
    bundleDecimals: [18],
    supply,
  });
}

describe("adaptUsd1BundleOracle", () => {
  it("publishes BitGo USD1 redemption assets against issuer-native supply inside the skew bound", () => {
    const result = adapt(scopedSupply());

    expect(result.slices).toEqual([
      {
        sourceKey: "usd1-bundle-oracle:0x691b74146cdba162449012aa32d3cbf5df77d4c4",
        name: "U.S. Treasury Bills, Money Market Funds & Cash",
        pct: 100,
        risk: "very-low",
      },
    ]);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(EXPECTED_RESERVES, 2);
    // Solana and Aptos 6-decimal supplies are scaled by their own decimals.
    expect(result.metadata?.supplyUsd).toBeCloseTo(EXPECTED_SUPPLY, 2);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(EXPECTED_RESERVES / EXPECTED_SUPPLY, 9);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: BUNDLE_TIMESTAMP,
      supplyReadComplete: true,
      supplyCoverageComplete: true,
      reserveObservedAt: BUNDLE_TIMESTAMP,
      supplyObservedAt: { min: IN_BOUND_SUPPLY_READ_AT, max: IN_BOUND_SUPPLY_READ_AT },
      ratioSkewSec: 3_600,
      liabilityScope: {
        basis: "issuer-native-supply",
        includedChains: ["ethereum", "bsc", "tron", "solana", "aptos", "tempo"],
        unclassifiedChains: [],
        failedChains: [],
        maxReserveSupplySkewSec: 14_400,
      },
      redemption: { holderEligibility: "verified-customer", sourceTimestamp: BUNDLE_TIMESTAMP },
    });
    expect((result.metadata?.details as Record<string, unknown>).reserveScope).toContain("USD1 BitGo Reported Reserves");
    expect(result.metadata).not.toHaveProperty("fundBackingTotalRatio");
    expect(result.metadata?.ratioUnavailableReason).toBeUndefined();
    expect(result.warnings).toBeUndefined();
  });

  it.each([
    [14_400, true],
    [14_401, false],
  ])("publishes the ratio only while reserve/supply skew stays within the bound (skew %is)", (skew, published) => {
    const result = adapt(scopedSupply({ contributions: nativeContributions(BUNDLE_TIMESTAMP + skew) }));

    expect(result.metadata?.ratioSkewSec).toBe(skew);
    expect(result.metadata?.collateralizationRatio != null).toBe(published);
    expect(result.metadata?.ratioUnavailableReason).toBe(published ? undefined : "reserve-supply-time-skew");
  });

  it("rejects an empty supply denominator instead of publishing an unbounded ratio", () => {
    expect(() => adapt(scopedSupply({ contributions: [] }))).toThrow("zero USD1 supply");
  });

  it("rejects mismatched bundle timestamps", () => {
    expect(() =>
      adaptUsd1BundleOracle({
        bundle: encodeBundle(BUNDLE_TIMESTAMP, RESERVES_RAW),
        latestBundleTimestamp: BigInt(BUNDLE_TIMESTAMP - 391),
        bundleDecimals: [18],
        supply: scopedSupply(),
      }),
    ).toThrow("timestamp mismatch");
  });
});

type ChainOutcome = "ok" | "fail";

function usd1Network(options: {
  readAt: number;
  ethereumSupply?: bigint | null;
  tronClock?: number | null;
  tronRevert?: boolean;
  solanaClock?: number | null;
  solana?: ChainOutcome;
  aptos?: ChainOutcome;
  bundle?: string;
}): AdapterNetworkSpec {
  vi.spyOn(Date, "now").mockReturnValue(options.readAt * 1000);
  const solanaAccount = options.solana === "fail"
    ? { jsonrpc: "2.0", id: 1, result: { context: { slot: 451_107_855 }, value: null } }
    : {
        jsonrpc: "2.0",
        id: 1,
        result: {
          context: { slot: 451_107_855 },
          value: {
            owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            data: { parsed: { type: "mint", info: { supply: SOLANA_SUPPLY.toString(), decimals: 6 } } },
          },
        },
      };
  const aptosResource = (type: string) =>
    `${APTOS_REST}/accounts/${APTOS_METADATA}/resource/${type}?ledger_version=${APTOS_LEDGER}`;
  return {
    block: { number: 26_071_248, timestamp: options.readAt },
    rpc: {
      [`${USD1_ORACLE}:latestBundle()`]: options.bundle ?? encodeAbiParameters(
        [{ type: "bytes" }],
        [encodeBundle(BUNDLE_TIMESTAMP, RESERVES_RAW)],
      ),
      [`${USD1_ORACLE}:latestBundleTimestamp()`]: BigInt(BUNDLE_TIMESTAMP),
      [`${USD1_ORACLE}:bundleDecimals()`]: encodeAbiParameters([{ type: "uint8[]" }], [[18]]),
      [`ethereum:${USD1_TOKEN}:totalSupply()`]: options.ethereumSupply === undefined ? ETHEREUM_SUPPLY : options.ethereumSupply,
      [`ethereum:${USD1_TOKEN}:decimals()`]: 18n,
      [`bsc:${USD1_TOKEN}:totalSupply()`]: BSC_SUPPLY,
      [`bsc:${USD1_TOKEN}:decimals()`]: 18n,
      [`tempo:${TEMPO_TOKEN}:totalSupply()`]: TEMPO_SUPPLY,
      [`tempo:${TEMPO_TOKEN}:decimals()`]: 6n,
      // CCIP bridge-only representations answer too; the scope must not read them.
      [`monad:${BRIDGE_TOKEN}:totalSupply()`]: 35_342_469_612n,
      [`abcore:${BRIDGE_TOKEN}:totalSupply()`]: 18_577_754_321_283_103_067_398_222n,
    },
    json: {
      [TRON_SOLIDITY]: async (request: Request) => {
        const body = await request.json() as { contract_address: string; function_selector: string; parameter: string };
        const token = await tronBase58ToHex(TRON_TOKEN);
        expect(body.contract_address).toBe(`41${TRON_MULTICALL3.slice(2)}`);
        expect(body.function_selector).toBe("aggregate((address,bytes)[])");
        const [calls] = decodeAbiParameters([{
          type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "callData", type: "bytes" }],
        }], `0x${body.parameter}`);
        expect(calls.map(({ target, callData }) => [target.toLowerCase(), callData])).toEqual([
          [token, toFunctionSelector("totalSupply()")],
          [token, toFunctionSelector("decimals()")],
          [TRON_MULTICALL3, toFunctionSelector("getCurrentBlockTimestamp()")],
        ]);
        const uint256 = (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value]);
        const returned = [uint256(TRON_SUPPLY), uint256(18n)];
        if (options.tronClock !== null) returned.push(uint256(BigInt(options.tronClock ?? options.readAt)));
        const raw = encodeAbiParameters(
          [{ type: "uint256" }, { type: "bytes[]" }], [95_000_000n, returned],
        );
        return {
          result: { result: true }, constant_result: [raw.slice(2)],
          ...(options.tronRevert ? { transaction: { ret: [{ ret: "FAILED" }] } } : {}),
        };
      },
      ...Object.fromEntries(SOLANA_RPC_URLS.map((url) => [url, async (request: Request) => {
        const body = await request.json() as { method: string; params: unknown[] };
        if (body.method === "getAccountInfo") {
          expect(body.params).toEqual([SOLANA_MINT, { encoding: "jsonParsed", commitment: "finalized" }]);
          return solanaAccount;
        }
        expect(body).toMatchObject({ method: "getBlockTime", params: [451_107_855] });
        return { jsonrpc: "2.0", id: 1, result: options.solanaClock === null ? null : (options.solanaClock ?? options.readAt) };
      }])),
      [APTOS_REST]: options.aptos === "fail"
        ? {}
        : { ledger_version: APTOS_LEDGER, ledger_timestamp: String(options.readAt * 1_000_000) },
      [aptosResource("0x1::fungible_asset::ConcurrentSupply")]: {
        type: "0x1::fungible_asset::ConcurrentSupply",
        data: { current: { value: APTOS_SUPPLY.toString() } },
      },
      [aptosResource("0x1::fungible_asset::Metadata")]: {
        type: "0x1::fungible_asset::Metadata",
        data: { decimals: 6 },
      },
    },
  };
}

describe("fetchUsd1BundleOracleReserves", () => {
  it.each([false, true])("reads the six issuer-native chains and none of the CCIP representations (inherited Ethereum pin=%s)", async (inheritedPin) => {
    const { result, network } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
      ...(inheritedPin
        ? { ctx: { observedBlock: { chain: "ethereum", number: 26_071_248, timestamp: IN_BOUND_SUPPLY_READ_AT } } }
        : {}),
    });

    expect(result.metadata?.observedBlock).toEqual({ chain: "ethereum", number: 26_071_248, timestamp: IN_BOUND_SUPPLY_READ_AT });
    expect(result.metadata?.supplyUsd).toBeCloseTo(EXPECTED_SUPPLY, 2);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(EXPECTED_RESERVES / EXPECTED_SUPPLY, 9);
    expect(result.metadata).toMatchObject({ supplyCoverageComplete: true, ratioSkewSec: 3_600 });
    expect(result.metadata?.supplyContributions).toEqual(expect.arrayContaining([
      { chain: "aptos", tokenAddress: APTOS_METADATA, supplyRaw: "20017233381117", decimals: 6, observedAt: IN_BOUND_SUPPLY_READ_AT },
      { chain: "tempo", tokenAddress: TEMPO_TOKEN, supplyRaw: "1119862264", decimals: 6, observedAt: IN_BOUND_SUPPLY_READ_AT },
      { chain: "solana", tokenAddress: SOLANA_MINT, supplyRaw: SOLANA_SUPPLY.toString(), decimals: 6, observedAt: IN_BOUND_SUPPLY_READ_AT },
      { chain: "tron", tokenAddress: TRON_TOKEN, supplyRaw: TRON_SUPPLY.toString(), decimals: 18, observedAt: IN_BOUND_SUPPLY_READ_AT },
    ]));
    expect(result.warnings).toBeUndefined();
    expect(network.rpcCalls.filter((call) => call.selector === "0x18160ddd").map((call) => call.chain).sort())
      .toEqual(["bsc", "ethereum", "tempo"]);
    expect(network.rpcCalls.some((call) => call.contract === BRIDGE_TOKEN)).toBe(false);
  });

  it("withholds the ratio when supply is read 51 hours after the bundle", async () => {
    const { result } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      network: usd1Network({ readAt: LATE_SUPPLY_READ_AT }),
      nowSec: LATE_SUPPLY_READ_AT,
    });

    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBeCloseTo(EXPECTED_SUPPLY, 2);
    expect(result.metadata).toMatchObject({
      ratioSkewSec: LATE_SUPPLY_READ_AT - BUNDLE_TIMESTAMP,
      ratioUnavailableReason: "reserve-supply-time-skew",
    });
  });

  it.each([
    ["solana", "SPL mint account read failed"],
    ["aptos", "fungible-asset ledger read failed"],
  ] as const)("withholds the ratio, never counting %s as zero, when its native read fails", async (chain, reason) => {
    const { result } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT, [chain]: "fail" }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
    });

    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata).toMatchObject({
      supplyReadComplete: false,
      supplyCoverageComplete: false,
      ratioUnavailableReason: "included-supply-read-failed",
      liabilityScope: { failedChains: [{ chain, reason }] },
    });
    expect((result.metadata?.supplyContributions as Array<{ chain: string }>).some((entry) => entry.chain === chain)).toBe(false);
    expectWarningEffect(result, "partial-supply-read-failure", "degraded");
  });

  it.each(["tron", "solana"] as const)("withholds the ratio when the %s state clock is unavailable or six hours out of bound", async (chain) => {
    const staleClock = BUNDLE_TIMESTAMP - 6 * 3_600;
    for (const clock of [null, staleClock]) {
      const { result } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
        network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT, [`${chain}Clock`]: clock }),
        nowSec: IN_BOUND_SUPPLY_READ_AT,
      });
      expect(result.metadata?.collateralizationRatio).toBeUndefined();
      const contributions = result.metadata?.supplyContributions as Array<{ chain: string; observedAt: number }>;
      if (clock === null) {
        expect(result.metadata?.ratioUnavailableReason).toBe("included-supply-read-failed");
        expect(contributions.find((entry) => entry.chain === chain)).toBeUndefined();
      } else {
        expect(result.metadata).toMatchObject({ ratioUnavailableReason: "reserve-supply-time-skew", ratioSkewSec: 6 * 3_600 });
        expect(contributions.find((entry) => entry.chain === chain)?.observedAt).toBe(staleClock);
      }
    }
  });

  it("withholds the ratio when a Tron simulation reverts despite an RPC success flag", async () => {
    const { result } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT, tronRevert: true }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
    });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.ratioUnavailableReason).toBe("included-supply-read-failed");
  });

  it("fails the Tempo read closed when catalog decimals disagree with the chain", async () => {
    const { coin: catalogCoin } = resolveAdapterCoin("usd1-bundle-oracle", "usd1-world-liberty-financial");
    const { result } = await runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      coin: {
        contracts: (catalogCoin.contracts ?? []).map((contract) =>
          contract.chain === "tempo" ? { ...contract, decimals: 18 } : contract),
      },
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
    });

    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.liabilityScope).toMatchObject({
      failedChains: [{ chain: "tempo", reason: "on-chain decimals 6 differ from catalog decimals 18" }],
    });
    expect((result.metadata?.supplyContributions as Array<{ chain: string }>).some((entry) => entry.chain === "tempo")).toBe(false);
  });

  it("fails closed when the oracle bundle payload drops a required word", async () => {
    await expect(runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT, bundle: "0x1234" }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
      validate: false,
      allowUnmatched: true,
    })).rejects.toThrow();
  });

  it("fails when no included supply read succeeds", async () => {
    await expect(runAdapter("usd1-bundle-oracle", "usd1-world-liberty-financial", {
      coin: { contracts: [{ chain: "ethereum", address: USD1_TOKEN, decimals: 18 }] },
      network: usd1Network({ readAt: IN_BOUND_SUPPLY_READ_AT, ethereumSupply: null }),
      nowSec: IN_BOUND_SUPPLY_READ_AT,
      validate: false,
    })).rejects.toThrow(/usd1-bundle-oracle/);
  });
});
