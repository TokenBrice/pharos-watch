import { fetchSingleAssetReserves } from "../single-asset";
import { fetchM0WrapperUnderlyingReserves } from "../m0-wrapper-underlying";
import { fetchInitiaWrapperVaultReserves } from "../initia-wrapper-vault";
import { describe, expect, it } from "vitest";
import {
  adapterDefinition,
  abiWord,
  addressWord,
  expectAdapterWarning,
  expectedSlice,
  loadAdapterCoinFixture,
  installAdapterNetwork,
  runAdapterFn,
  evaluateAdapterSnapshotAdmission,
  expectWarningEffect,
  expectWarnings,
  type AdapterNetworkSpec,
  expectValidAdapterOutput,
} from "./adapter-network.test-support";
import qcadSnapshot from "./fixtures/qcad-balances-2026-10-07.json";
import { computeLiveReserveConfigFingerprint, LiveReservesConfigSchema } from "@shared/lib/live-reserve-adapters";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import { toErrorMessage } from "@shared/lib/error-utils";
import { RESERVE_FEED_REVIEWS } from "../../../lib/reserve-feed-reviews";
import { buildReserveAdapterAttemptChainError, classifyFailure } from "../../sync-live-reserves-shared";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { getErc4626Network, installErc4626Network } from "./erc4626-single-asset.test-support";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { adaptSuperstateLiquidity } from "../superstate-liquidity";

const TGBP_URL = "https://api.tgbp.io/api/v1/public/data/tgbp";
const QCAD_URL = "https://api.sdc.stablecorp.ca/reports/balances?type=unformatted_json";
const NOW = Date.parse("2026-03-20T12:01:00Z") / 1000;

function runJson(
  coinId: "tgbp-tokenised" | "qcad-stablecorp",
  payload: unknown,
  params: Record<string, unknown> = {},
  nowSec = NOW,
) {
  const url = coinId === "tgbp-tokenised" ? TGBP_URL : QCAD_URL;
  return runAdapterFn(fetchSingleAssetReserves, "single-asset", coinId, {
    network: installAdapterNetwork({ json: { [url]: payload } }),
    params,
    nowSec,
  });
}

function runOnchain(network = installAdapterNetwork({
  chains: { ethereum: "https://rpc.example" },
  rpc: { "ethereum:0x18160ddd": 1_000_000n },
})) {
  return runAdapterFn(fetchSingleAssetReserves, "single-asset", "axcnh-anchorx", { network });
}

describe("fetchSingleAssetReserves", () => {
  const jsonProbe = {
    label: "USDC backing", risk: "very-low", coinId: "usdc-circle", depType: "wrapper",
    reserveProbe: { kind: "json-path", path: ["value"] }, supplyProbe: undefined, timestampProbe: undefined,
    reserveSourceLabel: "USDC backing",
  };

  it("returns one linked 100% slice in http-json mode when probe returns non-zero", async () => {
    const { result } = await runJson("tgbp-tokenised", { value: "42" }, jsonProbe);
    expect(result.slices).toEqual([
      { name: "USDC backing", pct: 100, risk: "very-low", coinId: "usdc-circle", depType: "wrapper" },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: { proofKind: "single-asset-liveness-probe", reserveSourceLabel: "USDC backing" },
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBeUndefined();
  });

  it.each([
    ["a zero probe value", { value: "0" }, jsonProbe, "zero/empty"],
    ["no probe configured", { value: "100" }, { reserveProbe: undefined, supplyProbe: undefined }, "params.reserveProbe or params.supplyProbe"],
  ])("throws in http-json mode on %s", async (_case, body, params, error) => {
    await expect(runJson("tgbp-tokenised", body, params)).rejects.toThrow(error);
  });

  it("returns 100% slice in onchain mode when probe succeeds", async () => {
    const { result } = await runOnchain();
    expect(result.slices).toEqual([
      { name: "CNH cash reserves", pct: 100, risk: "very-low" },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        proofKind: "erc20-total-supply-liveness",
        compositionMeasured: false,
        observationScope: "configured-chain-token-liveness",
        tokenFreshnessMode: "not-applicable",
        scopedTokenChain: "ethereum",
        scopedTokenQuantityRaw: "1000000",
      },
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
  });

  it("keeps the pinned CAD book native and diagnoses missing Solana without a reserve clock", async () => {
    const { result } = await runJson("qcad-stablecorp", qcadSnapshot);
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        reserveUnit: "CAD",
        nativeReserveQuantity: 2474672.34,
        nativeSupplyQuantity: 2474672.34,
        reportedNativeReserveToSupplyRatio: 1,
        liabilitySourceTimestamp: Math.floor(Date.parse(qcadSnapshot.chains[0].lastSyncedAt) / 1000),
        liabilityScopeComplete: false,
        missingLiabilityChains: ["solana"],
        unreviewedLiabilityChains: [],
      },
    });
    for (const field of ["totalReserveUsd", "supplyUsd", "collateralizationRatio", "sourceTimestamp", "redemption"]) {
      expect(result.metadata).not.toHaveProperty(field);
    }
    expect(result.metadata?.details?.liabilityComponents).toEqual(expect.arrayContaining([
      expect.objectContaining({ chain: "base", quantity: 0 }),
    ]));
  });

  function completeNativePayload() {
    return {
      totalFiatReserves: "100",
      totalSupply: "100",
      chains: [
        { chain: "ETH", totalSupply: "60", lastSyncedAt: "2026-10-07T21:00:00Z" },
        { chain: "BASE", totalSupply: "40", lastSyncedAt: "2026-10-07T19:00:00Z" },
        { chain: "SOLANA", totalSupply: "0", lastSyncedAt: "2026-10-07T20:00:00Z" },
        { chain: "ARC", totalSupply: "0", lastSyncedAt: "2026-10-07T20:00:00Z" },
      ],
    };
  }

  it("uses the oldest contributing liability clock independent of order, never as a fiat reserve clock", async () => {
    const payload = completeNativePayload();
    const first = (await runJson("qcad-stablecorp", payload)).result;
    const reordered = (await runJson("qcad-stablecorp", { ...payload, chains: [...payload.chains].reverse() })).result;
    expect(first.metadata?.details?.liabilitySourceTimestamp).toBe(Date.parse("2026-10-07T19:00:00Z") / 1000);
    expect(reordered.metadata?.details?.liabilitySourceTimestamp).toBe(first.metadata?.details?.liabilitySourceTimestamp);
    expect(first.metadata?.details?.liabilityScopeComplete).toBe(true);
    expect(first.metadata?.freshnessMode).toBe("unverified");
    expect(first.metadata).not.toHaveProperty("sourceTimestamp");
    expect(first.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it.each([undefined, "bad-clock"])("rejects a missing/malformed clock on a positive liability contributor: %s", async (lastSyncedAt) => {
    const payload = completeNativePayload();
    await expect(runJson("qcad-stablecorp", {
      ...payload, chains: [{ ...payload.chains[0], lastSyncedAt }, ...payload.chains.slice(1)],
    })).rejects.toThrow();
  });

  it.each([undefined, null, "-1", "NaN", "0x10"])("rejects missing or invalid native component quantities: %s", async (totalSupply) => {
    const payload = completeNativePayload();
    await expect(runJson("qcad-stablecorp", {
      ...payload, chains: [{ ...payload.chains[0], totalSupply }, ...payload.chains.slice(1)],
    })).rejects.toThrow();
  });

  it.each([-1, "-0.01", null, "NaN", "0x10"])("rejects invalid native reserve quantities independently of liability reconciliation: %s", async (totalFiatReserves) => {
    await expect(runJson("qcad-stablecorp", { ...completeNativePayload(), totalFiatReserves })).rejects.toThrow();
  });

  it("rejects a balanced aggregate containing a negative liability component", async () => {
    const payload = completeNativePayload();
    await expect(runJson("qcad-stablecorp", {
      ...payload,
      chains: [
        { ...payload.chains[0], totalSupply: "101" },
        { ...payload.chains[1], totalSupply: "-1" },
        payload.chains[2],
      ],
    })).rejects.toThrow();
  });

  it("preserves an observed zero reserve quantity without inventing USD coverage", async () => {
    const { result } = await runJson("qcad-stablecorp", { ...completeNativePayload(), totalFiatReserves: "0" });
    expect(result.metadata?.details?.nativeReserveQuantity).toBe(0);
    expect(result.metadata?.details?.reportedNativeReserveToSupplyRatio).toBe(0);
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it("rejects duplicate identities including observed zero rows before aggregate admission", async () => {
    const payload = completeNativePayload();
    await expect(runJson("qcad-stablecorp", {
      ...payload, chains: [...payload.chains, { ...payload.chains[2], chain: "solana" }],
    })).rejects.toThrow();
  });

  it("rejects incompatible aggregate amounts and missing component identities", async () => {
    const payload = completeNativePayload();
    await expect(runJson("qcad-stablecorp", { ...payload, totalSupply: "101" })).rejects.toThrow();
    await expect(runJson("qcad-stablecorp", {
      ...payload, chains: [{ ...payload.chains[0], chain: "" }, ...payload.chains.slice(1)],
    })).rejects.toThrow();
  });

  it("retains a measured native shortfall as diagnostics rather than USD coverage or capacity", async () => {
    const { result } = await runJson("qcad-stablecorp", { ...completeNativePayload(), totalFiatReserves: "99" });
    expect(result.metadata?.details?.reportedNativeReserveToSupplyRatio).toBe(0.99);
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it("keeps a chain timestamp diagnostic instead of certifying whole-reserve freshness", async () => {
    const { result } = await runJson("tgbp-tokenised", {
      data: {
        price: "1.120735576038699094",
        timestamp: "1774874195",
      },
    }, {
      label: "Treasury reserve",
      risk: "very-low",
      reserveProbe: { kind: "json-path", path: ["data", "price"] },
      supplyProbe: undefined,
      timestampProbe: { kind: "json-path", path: ["data", "timestamp"] },
      reserveSourceLabel: "Treasury reserve",
    }, 1_774_874_255);
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        proofKind: "single-asset-liveness-probe",
        reserveSourceLabel: "Treasury reserve",
        chainSupplyObservedAt: 1_774_874_195,
      },
    });
  });

  it.each([undefined, {
    reserveUnit: { kind: "token", unit: "ETH" },
    supplyToken: "unrelated",
    nominalValuePerToken: 1,
    reviewedAt: "2026-03-19",
    evidenceRef: "https://example.com/units",
  }])("withholds a ratio without a supported matching native relation", async (nativeQuantityBasis) => {
    const { result } = await runJson("tgbp-tokenised", {
      result: { collateral: "105", total_supply: "100" },
    }, { nativeQuantityBasis });
    expect(result.metadata?.totalReserveQuantity).toBe(105);
    expect(result.metadata?.supplyTokens).toBe(100);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("retains reviewed GBP-native quantities while the binding remains suspended", async () => {
    const { result } = await runJson("tgbp-tokenised", {
      result: { collateral: "101", total_supply: "100" },
    });
    expect(result.metadata).toMatchObject({
      totalReserveQuantity: 101,
      supplyTokens: 100,
      nativeQuantityBasis: { reserveUnit: { kind: "currency", unit: "GBP" } },
      collateralizationRatio: 1.01,
      freshnessMode: "unverified",
    });
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it.each([null, "unreadable", "0"])("rejects a malformed configured chain clock: %j", async (lastSyncedAt) => {
    await expect(runJson("tgbp-tokenised", {
      result: { collateral: "100", total_supply: "100" }, lastSyncedAt,
    }, { timestampProbe: { kind: "json-path", path: ["lastSyncedAt"] } })).rejects.toThrow("unreadable timestamp");
  });

  it.each([0n, null])("fails closed on missing/nonpositive scoped token reads: %s", async (quantity) => {
    await expect(runOnchain(installAdapterNetwork({
      chains: { ethereum: "https://rpc.example" }, rpc: { "ethereum:0x18160ddd": quantity },
    }))).rejects.toThrow();
  });

  it("never fetches the display page or turns a multi-contract roster into global reserves/supply", async () => {
    const network = installAdapterNetwork({
      chains: { ethereum: "https://rpc.example" }, rpc: { "ethereum:0x18160ddd": 123n },
    });
    const { result } = await runOnchain(network);
    expect(network.requests.every((request) => request.url === "https://rpc.example/")).toBe(true);
    expect(result.metadata?.details?.scopedTokenQuantityRaw).toBe("123");
    expect(result.metadata).not.toHaveProperty("supplyUsd");
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it.each(["onchain", "native-json"])("keeps a successful %s weak probe out of score-grade admission", async (mode) => {
    const { result, coin, config } = mode === "onchain"
      ? await runOnchain()
      : await runJson("qcad-stablecorp", qcadSnapshot);
    const now = Date.parse("2026-10-07T21:06:00Z") / 1000;
    const descriptor = adapterDefinition("single-asset");
    const snapshot = {
      stablecoinId: coin.id, slices: result.slices,
      fetchedAt: now, attemptId: "weak-probe-success", source: config.adapter,
      metadata: result.metadata ?? {}, warnings: result.warnings ?? [],
      warningCount: result.warnings?.length ?? 0,
      adapterSourceModel: descriptor.sourceModel, adapterEvidenceClass: descriptor.evidenceClass,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
    };
    const admission = evaluateLiveReserveAdmission(snapshot, {
      lastSuccessAt: now, lastSuccessAttemptId: snapshot.attemptId,
    }, { liveReservesConfig: config }, now);
    expect(admission.eligible).toBe(false);
    expect(admission.reasons).toContain("non-independent");
  });

  it("propagates a failed on-chain supply probe", async () => {
    const error = new Error("RPC unavailable");
    const network = installAdapterNetwork({
      chains: { ethereum: "https://rpc.example" },
      rpc: { "ethereum:0x18160ddd": () => { throw error; } },
    });
    await expect(runOnchain(network)).rejects.toThrow("single-asset totalSupply probe failed");
  });
});

const EARN_ADDRESS = "0xdb57a53c428a9fafcbfeffb6dd80d0f427543695";
const UNDERLYING_ADDRESS = "0x5a110fc00474038f6c02e89c707d638602ea44b5";
const SHARE_ADDRESS = "0x917af46b3c3c6e1bb7286b9f59637fb7c65851fb";
const EARN_BALANCE_CALL_DATA = `0x70a08231${EARN_ADDRESS.slice(2).padStart(64, "0")}`;
const UNDERLYING_BALANCE = 3_006_484_174_203_159_992_078_097n;
const UNVESTED_AMOUNT = 55_099_977_083_333_333_333n;
const TOTAL_SUPPLY = 2_820_142_388_657_760_830_716_610n;
const EXCHANGE_PRICE = 1_066_055_773_040_941_551n;
const NET_BACKING = UNDERLYING_BALANCE - UNVESTED_AMOUNT;

function uint256Result(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function addressResult(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

const config = {
  adapter: "astherus-earn-wrapper",
  version: 1,
  semantics: "single-asset",
  inputs: {
    primary: { kind: "onchain-evm", chain: "bsc", rpcMode: "public-rpc" },
  },
  params: {
    earnAddress: EARN_ADDRESS,
    expectedUnderlyingAddress: UNDERLYING_ADDRESS,
    expectedShareAddress: SHARE_ADDRESS,
    underlyingDecimals: 18,
    shareDecimals: 18,
    slice: {
      name: "USDF staking wrapper shares",
      risk: "medium",
      coinId: "usdf-astherus",
      depType: "wrapper",
    },
  },
} as unknown as LiveReservesConfig;

const coin = { id: "asusdf-astherus", symbol: "asUSDF" } as StablecoinMeta;

function mockEarnState(overrides: {
  underlyingAddress?: string;
  shareAddress?: string;
  balance?: bigint;
  unvested?: bigint;
  supply?: bigint;
  price?: bigint;
  paused?: bigint | null;
  failedSelector?: string;
} = {}): void {
  installErc4626Network({
    chain: "bsc",
    extraHandlers: [({ call }) => {
      if (!call?.data) return undefined;
      const to = call.to?.toLowerCase();
      const data = call.data.toLowerCase();
      if (data === overrides.failedSelector) return jsonResponse({ result: "0x" });
      if (to === EARN_ADDRESS && data === "0xb249b35d") {
        return jsonResponse({ result: addressResult(overrides.underlyingAddress ?? UNDERLYING_ADDRESS) });
      }
      if (to === EARN_ADDRESS && data === "0x1d30e266") {
        return jsonResponse({ result: addressResult(overrides.shareAddress ?? SHARE_ADDRESS) });
      }
      if (to === UNDERLYING_ADDRESS && data === EARN_BALANCE_CALL_DATA) {
        return jsonResponse({ result: uint256Result(overrides.balance ?? UNDERLYING_BALANCE) });
      }
      if (to === SHARE_ADDRESS && data === "0x18160ddd") {
        return jsonResponse({ result: uint256Result(overrides.supply ?? TOTAL_SUPPLY) });
      }
      if (to === EARN_ADDRESS && data === "0x9e65741e") {
        return jsonResponse({ result: uint256Result(overrides.price ?? EXCHANGE_PRICE) });
      }
      if (to === EARN_ADDRESS && data === "0xe7c2a608") {
        return jsonResponse({ result: uint256Result(overrides.unvested ?? UNVESTED_AMOUNT) });
      }
      if (to === EARN_ADDRESS && data === "0x5c975abb") {
        return jsonResponse({ result: overrides.paused === null ? "0x" : uint256Result(overrides.paused ?? 0n) });
      }
      return undefined;
    }],
  });
}

async function runTracked() {
  const { fetchAstherusEarnWrapperReserves } = await import("../astherus-earn-wrapper");
  const network = getErc4626Network();
  if (!network) throw new Error("missing astherus network");
  return fetchAstherusEarnWrapperReserves(
    coin,
    config,
    new AbortController().signal,
    { chainRpcs: network.chainRpcs },
  );
}

function assertSingleAggregate3Batch(): void {
  const calls = getErc4626Network()!.fetchSpy.getHistory()
    .filter(({ method }) => method === "POST").flatMap(({ body }) => JSON.parse(body!)) as {
      method: string; params: { data: string }[];
    }[];
  expect(calls.filter((call) => call.method === "eth_call").map((call) => call.params[0]!.data.slice(0, 10)))
    .toEqual(["0x82ad56cb"]);
}

describe("fetchAstherusEarnWrapperReserves", () => {

  it("returns one 100% USDF slice from net asUSDFEarn backing", async () => {
    mockEarnState();

    const result = await runTracked();

    expect(result.slices).toEqual([
      expectedSlice("astherus-earn-wrapper:usdf", "USDF staking wrapper shares", 100, "medium", "usdf-astherus", "wrapper"),
    ]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      chain: "bsc",
      contractAddress: EARN_ADDRESS,
      underlyingAmount: 3_006_429.0742260767,
      supplyTokens: 2_820_142.388657761,
      details: {
        proofKind: "astherus-earn-wrapper-net-usdf-balance",
        underlyingBalanceRaw: UNDERLYING_BALANCE.toString(),
        unvestedAmountRaw: UNVESTED_AMOUNT.toString(),
        netBackingRaw: NET_BACKING.toString(),
        totalSupplyRaw: TOTAL_SUPPLY.toString(),
        exchangePriceRaw: EXCHANGE_PRICE.toString(),
        sharePrice: 1.0660557730409417,
      },
      redemption: {
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "static-config",
      },
    });
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 10);
    assertSingleAggregate3Batch();
  });

  it("throws and withholds the slice when USDF identity drifts", async () => {
    mockEarnState({ underlyingAddress: "0x1111111111111111111111111111111111111111" });

    await expect(runTracked()).rejects.toThrow(/underlying-address identity drifted/);
    assertSingleAggregate3Batch();
  });

  it("distinguishes paused from unavailable route telemetry", async () => {
    mockEarnState({ paused: 1n });
    const paused = await runTracked();
    expect(paused.metadata?.redemption?.routeStatus).toBe("paused");
    expect(paused.metadata?.redemption?.routeStatusSource).toBe("onchain");
    expect(paused.warnings).toBeUndefined();
    mockEarnState({ paused: null });
    const unavailable = await runTracked();
    expect(unavailable.metadata?.redemption?.routeStatus).toBe("unknown");
    expect(unavailable.metadata?.redemption?.routeStatusSource).toBeUndefined();
    expectAdapterWarning(unavailable, "astherus-earn-wrapper-pause-unavailable");
  });

  it("keeps malformed optional pause data unavailable without changing net backing", async () => {
    mockEarnState({ paused: null });
    const unavailable = await runTracked();
    mockEarnState({ paused: 2n });
    const malformed = await runTracked();
    expect(malformed).toEqual(unavailable);
    assertSingleAggregate3Batch();
  });

  it("rejects zero and negative net backing", async () => {
    for (const unvested of [UNDERLYING_BALANCE, UNDERLYING_BALANCE + 1n]) {
      mockEarnState({ unvested });
      await expect(runTracked()).rejects.toThrow(/net USDF backing is non-positive/);
    }
  });

  it("degrades NAV only beyond the ten-basis-point boundary", async () => {
    for (const [balance, divergent] of [[1001n * 10n ** 18n, false], [1001n * 10n ** 18n + 1n, true]] as const) {
      mockEarnState({ balance, unvested: 0n, supply: 1000n * 10n ** 18n, price: 10n ** 18n });
      const result = await runTracked();
      expect(result.warnings?.some((warning) => warning.code === "erc4626-nav-divergence") ?? false).toBe(divergent);
    }
  });

  it("rejects share identity drift independently of required numeric read failure", async () => {
    mockEarnState({ shareAddress: "0x1111111111111111111111111111111111111111" });
    await expect(runTracked()).rejects.toThrow(/share-address identity drifted/);
    mockEarnState({ failedSelector: "0x9e65741e" });
    await expect(runTracked()).rejects.toThrow(/exchange-price/);
  });
});

const BASE_URL = "https://rest.initia.xyz";
const ALT_URL = "https://initia-alt.example";
const INITIA_NOW = 1_800_000_000;
const CHAIN_ID = "interwoven-1";
const BLOCK_TIME_SEC = INITIA_NOW - 5;
const START_HEIGHT = 21_500_000;
const END_HEIGHT = START_HEIGHT + 1;
const IUSD_DENOM = "move/6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e";
const IUSD_METADATA = "0x6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e";
const VAULT_OWNER = "0xfd6a07594842ac5d7501ff55243aff06e4f991f320828be05a4590970145e90a";
const AUSD0_METADATA = "0x8078cf9fee50e15069402e9d1d9db70b28fc0d5197d79e8a2b41e2ade432efef";
const USDC_INJ_METADATA = "0xed4aede44bd700d6d6143a203b2e92e0875eb6949999927cb4445dadfb9502a6";
const USDC_INJ_DENOM = "ibc/A64E1233F240D4B886413A12CF0300D6EC6FA0554DBD176119C399D0E2CA8048";
const VAULT_MODULE = "0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6";
const MODULE_STORE_TYPE = `${VAULT_MODULE}::vault::ModuleStore`;
const TABLE = "0xa13cdd04f2345ceb36ad726d85ee944d418e591896c7047ff7c54e638e0572dd";
const WRONG_OWNER = "0x1111111111111111111111111111111111111111111111111111111111111111";
const MOVE_METADATA_TYPE = "0x1::fungible_asset::Metadata";
const MOVE_OBJECT_CORE_TYPE = "0x1::object::ObjectCore";
const IUSD_SUPPLY = "2519552759503";
const RETRY_SUPPLY = "2519553759503";
const REVIEWED_TRANSPORT = { lcdUrls: [BASE_URL, ALT_URL], chainId: CHAIN_ID };
const DEFAULT_COLLATERAL_METADATA = {
  name: `${USDC_INJ_DENOM} Coin`,
  symbol: USDC_INJ_DENOM,
  decimals: 0,
  project_uri: "",
};

interface ProviderFixture {
  balance?: string;
  secondaryBalance?: string;
  rosterLength?: string;
  rosterKeys?: string[];
  supply?: string;
  chainId?: string;
  owner?: string;
  collateralMetadata?: Record<string, unknown>;
  /** Heights answered by successive `blocks/latest` reads. */
  blockHeights?: number[];
  blockTimeSec?: number;
  /** Route the first read (node info) to HTTP 502, as an unreachable provider. */
  transportFailure?: boolean;
}

function resource(address: string, structTag: string, data: Record<string, unknown>) {
  return {
    resource: {
      address,
      struct_tag: structTag,
      move_resource: JSON.stringify({ type: structTag, data }),
    },
  };
}

function blockResponse(height: number, timeSec: number) {
  return {
    block: {
      header: {
        chain_id: CHAIN_ID,
        height: String(height),
        time: new Date(timeSec * 1_000).toISOString(),
      },
    },
  };
}

function providerRoutes(baseUrl: string, fixture: ProviderFixture = {}): Record<string, unknown> {
  const heights = fixture.blockHeights ?? [START_HEIGHT, END_HEIGHT];
  const blockTimeSec = fixture.blockTimeSec ?? BLOCK_TIME_SEC;
  let blockReads = 0;
  const routes: Record<string, unknown> = {
    [`${baseUrl}/cosmos/base/tendermint/v1beta1/node_info`]: {
      default_node_info: { network: fixture.chainId ?? CHAIN_ID },
    },
    [`${baseUrl}/cosmos/base/tendermint/v1beta1/blocks/latest`]: () => {
      const height = heights[Math.min(blockReads, heights.length - 1)]!;
      blockReads += 1;
      return blockResponse(height, blockTimeSec);
    },
    [`${baseUrl}/initia/move/v1/view/json`]: async (request: Request) => {
      const { args } = await request.json() as { args: string[] };
      expect(args[0]).toBe(JSON.stringify(VAULT_OWNER));
      if (args[1] === JSON.stringify(AUSD0_METADATA)) {
        return { data: JSON.stringify(fixture.secondaryBalance ?? "0") };
      }
      expect(args[1]).toBe(JSON.stringify(USDC_INJ_METADATA));
      return { data: JSON.stringify(fixture.balance ?? IUSD_SUPPLY) };
    },
    [`${baseUrl}/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(IUSD_DENOM)}`]: {
      amount: { denom: IUSD_DENOM, amount: fixture.supply ?? IUSD_SUPPLY },
    },
    [`${baseUrl}/initia/move/v1/accounts/${IUSD_METADATA}/resources/by_struct_tag?struct_tag=${encodeURIComponent(MOVE_OBJECT_CORE_TYPE)}`]:
      resource(IUSD_METADATA, MOVE_OBJECT_CORE_TYPE, { owner: fixture.owner ?? VAULT_OWNER }),
    [`${baseUrl}/initia/move/v1/accounts/${USDC_INJ_METADATA}/resources/by_struct_tag?struct_tag=${encodeURIComponent(MOVE_METADATA_TYPE)}`]:
      resource(USDC_INJ_METADATA, MOVE_METADATA_TYPE, fixture.collateralMetadata ?? DEFAULT_COLLATERAL_METADATA),
    [`${baseUrl}/initia/move/v1/accounts/${VAULT_MODULE}/resources/by_struct_tag?struct_tag=${encodeURIComponent(MODULE_STORE_TYPE)}`]:
      resource(VAULT_MODULE, MODULE_STORE_TYPE, { base_tokens: { length: fixture.rosterLength ?? "2", handle: TABLE } }),
    [`${baseUrl}/initia/move/v1/tables/${TABLE}/entries?pagination.limit=3`]: {
      table_entries: (fixture.rosterKeys ?? [AUSD0_METADATA, USDC_INJ_METADATA]).map((inner) => ({
        address: TABLE, key: JSON.stringify({ inner }),
      })),
      pagination: { next_key: null },
    },
  };
  if (fixture.transportFailure) {
    routes[`${baseUrl}/cosmos/base/tendermint/v1beta1/node_info`] = { status: 502, body: "bad gateway" };
  }
  return routes;
}

function singleProvider(fixture: ProviderFixture = {}): AdapterNetworkSpec {
  return { json: providerRoutes(BASE_URL, fixture) };
}

function twoProviders(
  primary: ProviderFixture = {},
  alt: ProviderFixture = {},
): AdapterNetworkSpec {
  return { json: { ...providerRoutes(BASE_URL, primary), ...providerRoutes(ALT_URL, alt) } };
}

function runInitia(network: AdapterNetworkSpec, params?: Record<string, unknown>) {
  return runAdapterFn(fetchInitiaWrapperVaultReserves, "initia-wrapper-vault", "iusd-initia", {
    network,
    nowSec: INITIA_NOW,
    ...(params === undefined ? {} : { params }),
  });
}

describe("fetchInitiaWrapperVaultReserves", () => {
  it("publishes one raw unit of underbacking as degraded", async () => {
    const { result } = await runInitia(singleProvider({ balance: (BigInt(IUSD_SUPPLY) - 1n).toString() }));
    expect(result.metadata?.collateralizationRatio).toBeLessThan(1);
    expect(result.slices[0].pct).toBe(100);
    expectWarningEffect(result, "reserve-undercollateralized", "degraded");
  });

  it.each([4_999_999n, 5_000_000n])("preserves a tolerated %s raw-unit surplus", async (surplus) => {
    const balance = BigInt(IUSD_SUPPLY) + surplus;
    const { result } = await runInitia(singleProvider({ balance: balance.toString() }));
    expect(result.metadata?.collateralizationRatio).toBe(Number(balance) / 2519552759503);
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1);
    expectWarnings(result, ["reserve-overcollateralized-dust", "single-node-observation"]);
    expectWarningEffect(result, "reserve-overcollateralized-dust", "info");
  });

  it("publishes a six-USDC.inj surplus without degrading", async () => {
    const { result } = await runInitia(singleProvider({ balance: (BigInt(IUSD_SUPPLY) + 6_000_000n).toString() }));
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1);
    expect(result.warnings?.every((warning) => warning.effect === "info")).toBe(true);
  });

  it.each([["0", IUSD_SUPPLY], [IUSD_SUPPLY, "0"]])("publishes observed balance %s and supply %s", async (balance, supply) => {
    const { result } = await runInitia(singleProvider({ balance, supply }));
    expect(result.metadata?.collateralizationRatio).toBe(supply === "0" ? undefined : 0);
    expect(result.warnings).toContainEqual(expect.objectContaining({ effect: "degraded" }));
  });

  it("rejects malformed balance data", async () => {
    await expect(runInitia(singleProvider({ balance: "not-an-amount" }))).rejects.toThrow();
  });

  it("rejects a schema-malformed view response", async () => {
    const routes = providerRoutes(BASE_URL);
    routes[`${BASE_URL}/initia/move/v1/view/json`] = { data: 123 };
    await expect(runInitia({ json: routes })).rejects.toThrow("failed schema validation");
  });

  it("reads the recorded Initia responses and emits one 100% parent slice with its block clock", async () => {
    const { result } = await runInitia(singleProvider());

    expect(result.slices).toEqual([
      expectedSlice(
        "initia-wrapper-vault:usdc-inj", "Circle USDC bridged from Injective via IBC (USDC.inj)",
        100, "low", "usdc-circle", "wrapper",
      ),
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      supplyTokens: 2_519_552.759503,
      totalReserveQuantity: 2_519_552.759503,
      collateralizationRatio: 1,
      details: {
        proofKind: "initia-wrapper-vault-balance-vs-bank-supply",
        chainId: CHAIN_ID,
        lcdProvider: BASE_URL,
        lcdProviders: [BASE_URL],
        corroboratingLcdProviders: [],
        providerTransportFailures: [],
        batchStartHeight: START_HEIGHT,
        latestStateHeight: END_HEIGHT,
        latestStateBlockTimeSec: BLOCK_TIME_SEC,
        latestStateBlockTime: new Date(BLOCK_TIME_SEC * 1_000).toISOString(),
        heightDriftBlocks: 1,
        iusdSupplyAgreement: { observedEndpoints: 1, agreement: "unavailable" },
        vaultBalanceRaw: IUSD_SUPPLY,
        iusdSupplyRaw: IUSD_SUPPLY,
        collateralMetadataAddress: USDC_INJ_METADATA,
        collateralDenom: USDC_INJ_DENOM,
        collateralMetadata: { decimals: 0, projectUri: "" },
        baseTokensLength: 2,
        secondaryCollateralBalancesRaw: { [AUSD0_METADATA]: "0" },
      },
    });
    expectWarningEffect(result, "single-node-observation", "info");
  });

  it("fails closed when the iUSD ObjectCore is no longer owned by the vault", async () => {
    await expect(runInitia(singleProvider({ owner: WRONG_OWNER })))
      .rejects.toThrow("iUSD metadata owner mismatch");
  });

  it.each([
    [{ rosterLength: "3" }, "unexpected-base-token-count"],
    [{ rosterKeys: [WRONG_OWNER, USDC_INJ_METADATA] }, "unexpected-base-token-roster"],
    [{ secondaryBalance: "1" }, "unexpected-secondary-collateral-balance"],
    [{ collateralMetadata: { ...DEFAULT_COLLATERAL_METADATA, symbol: "USDC.inj" } }, "metadata symbol/name mismatch"],
    [{ collateralMetadata: { ...DEFAULT_COLLATERAL_METADATA, decimals: 6 } }, "metadata decimals mismatch"],
    [{ collateralMetadata: { ...DEFAULT_COLLATERAL_METADATA, project_uri: "https://example.invalid" } }, "metadata project_uri mismatch"],
  ])("rejects a changed vault roster, secondary balance or metadata (%j)", async (fixture, error) => {
    await expect(runInitia(singleProvider(fixture))).rejects.toThrow(error);
  });

  it("fails over a transport failure to the next reviewed provider", async () => {
    const { result } = await runInitia(twoProviders({ transportFailure: true }), REVIEWED_TRANSPORT);
    expect(result.metadata?.collateralizationRatio).toBe(1);
    expect(result.metadata?.supplyTokens).toBe(2_519_552.759503);
    expect(result.metadata?.details).toMatchObject({
      lcdProvider: ALT_URL,
      lcdProviders: [BASE_URL, ALT_URL],
      corroboratingLcdProviders: [],
      providerTransportFailures: [{ provider: BASE_URL, reason: "http-502" }],
      latestStateHeight: END_HEIGHT,
      latestStateBlockTimeSec: BLOCK_TIME_SEC,
      iusdSupplyAgreement: { observedEndpoints: 1, agreement: "unavailable" },
    });
    expectWarningEffect(result, "single-node-observation", "info");
  });

  it("fails the snapshot when reviewed providers disagree on iusdSupply", async () => {
    const network = twoProviders({}, { supply: (BigInt(IUSD_SUPPLY) + 1n).toString() });
    await expect(runInitia(network, REVIEWED_TRANSPORT)).rejects.toThrow(/disagree on iusdSupply/);
  });

  it("suspends live admission whenever the binding carries a suspension marker", async () => {
    const run = await runInitia(twoProviders(), REVIEWED_TRANSPORT);
    // Synthetic marker: the durable contract is the admission verdict, not the
    // catalog's current suspension window.
    const suspended = {
      ...run,
      config: {
        ...run.config,
        suspended: { reason: "initia chain halted", since: "2026-01-01", reviewBy: "2026-12-31" },
      },
    };
    const admission = evaluateAdapterSnapshotAdmission(suspended, INITIA_NOW);
    expect(admission.eligible).toBe(false);
    expect(admission.reasons).toContain("suspended");
  });

  it("publishes exact multi-provider agreement with the agreeing providers and block clock", async () => {
    const run = await runInitia(twoProviders(), REVIEWED_TRANSPORT);
    const { result } = run;
    expect(evaluateAdapterSnapshotAdmission(run, INITIA_NOW).eligible).toBe(true);
    const legacyConfig = { ...run.config, version: 1 };
    expect(LiveReservesConfigSchema.safeParse(legacyConfig).success).toBe(false);
    const warnings = result.warnings ?? [];
    expect(evaluateLiveReserveAdmission({
      stablecoinId: run.coin.id, source: run.config.adapter, slices: result.slices,
      fetchedAt: INITIA_NOW, metadata: result.metadata ?? {}, warnings, warningCount: warnings.length,
      adapterSourceModel: "single-bucket", adapterEvidenceClass: "independent",
      configFingerprint: computeLiveReserveConfigFingerprint(legacyConfig),
    }, { lastSuccessAt: INITIA_NOW, lastSuccessAttemptId: null }, { liveReservesConfig: run.config }, INITIA_NOW).reasons)
      .toEqual(["config-mismatch"]);
    expect(result.metadata?.collateralizationRatio).toBe(1);
    expect(result.metadata?.details).toMatchObject({
      lcdProvider: BASE_URL,
      corroboratingLcdProviders: [ALT_URL],
      providerTransportFailures: [],
      latestStateHeight: END_HEIGHT,
      latestStateBlockTimeSec: BLOCK_TIME_SEC,
      iusdSupplyAgreement: { observedEndpoints: 2, agreement: "exact" },
    });
    expect(result.warnings?.some((warning) => warning.code === "single-node-observation") ?? false).toBe(false);
  });

  it.each([
    ["owner", { owner: WRONG_OWNER }, /iUSD metadata owner mismatch/],
    ["chain id", { chainId: "interwoven-test" }, /chain id does not match/],
  ] as const)("does not fail over a primary %s corroboration failure", async (_label, primary, pattern) => {
    await expect(runInitia(twoProviders(primary), REVIEWED_TRANSPORT)).rejects.toThrow(pattern);
  });

  it("retries a drifting batch once and publishes a degraded latest-state-height-drift", async () => {
    const { result } = await runInitia(singleProvider({ blockHeights: [100, 200, 300, 401] }));
    expect(result.metadata?.details).toMatchObject({
      heightDriftBlocks: 101,
      heightDriftRetried: true,
      batchStartHeight: 300,
      latestStateHeight: 401,
    });
    expectWarningEffect(result, "latest-state-height-drift", "degraded");
  });

  it("keeps a drift-free retry quiet", async () => {
    const { result } = await runInitia(singleProvider({ blockHeights: [100, 200, 300, 301] }));
    expect(result.metadata?.details).toMatchObject({
      heightDriftBlocks: 1,
      heightDriftRetried: true,
      batchStartHeight: 300,
      latestStateHeight: 301,
    });
    expect(result.warnings?.some((warning) => warning.code === "latest-state-height-drift") ?? false).toBe(false);
  });

  it("re-reads the batch instead of replaying the request cache on a drift retry", async () => {
    const routes = providerRoutes(BASE_URL, { blockHeights: [100, 200, 300, 301] });
    let supplyReads = 0;
    routes[`${BASE_URL}/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(IUSD_DENOM)}`] = () => {
      supplyReads += 1;
      return { amount: { denom: IUSD_DENOM, amount: supplyReads === 1 ? IUSD_SUPPLY : RETRY_SUPPLY } };
    };
    const { result } = await runInitia({ json: routes });
    expect(result.metadata?.details?.iusdSupplyRaw).toBe(RETRY_SUPPLY);
  });

  it.each([1, 3600])("keeps the same failure message %is past the latest-state budget", async (excess) => {
    const ageSec = LIVE_RESERVE_FRESHNESS_SEC + excess;
    const error = await runInitia(singleProvider({ blockTimeSec: INITIA_NOW - ageSec, blockHeights: [24_692_814] })).catch((e: unknown) => e);
    expect(toErrorMessage(error)).toBe("initia-wrapper-vault: latest block clock exceeds the latest-state budget at height 24692814");
    const { config } = loadAdapterCoinFixture("initia-wrapper-vault", "iusd-initia");
    const lastError = toErrorMessage(buildReserveAdapterAttemptChainError(config, error, []));
    expect(RESERVE_FEED_REVIEWS.find((r) => r.stablecoinId === "iusd-initia"))
      .toMatchObject({ errorPrefix: lastError, failureCategory: classifyFailure("adapter-exception", lastError) });
  });

  it.each([[24_692_815, 24_692_814], [24_692_813, 24_692_814]] as const)("does not match the DEC-20261226-7 height review on conflicting stale heights %j", async (a, b) => {
    const error = await runInitia(singleProvider({ blockTimeSec: INITIA_NOW - LIVE_RESERVE_FRESHNESS_SEC - 60, blockHeights: [a, b] })).catch((e: unknown) => e);
    const { config } = loadAdapterCoinFixture("initia-wrapper-vault", "iusd-initia");
    const lastError = toErrorMessage(buildReserveAdapterAttemptChainError(config, error, []));
    expect(lastError).toContain(`conflicting heights ${a} and ${b}`);
    expect(RESERVE_FEED_REVIEWS.find((r) => r.stablecoinId === "iusd-initia")?.errorPrefix).not.toBe(lastError);
  });

  it.each([
    [
      "more than three providers",
      { lcdUrls: [BASE_URL, ALT_URL, "https://third.example", "https://fourth.example"], chainId: CHAIN_ID },
      /1-3 reviewed LCD endpoints/,
    ],
    ["a duplicate provider", { lcdUrls: [BASE_URL, BASE_URL], chainId: CHAIN_ID }, /duplicate endpoint/],
    ["a first provider that is not the primary input", { lcdUrls: [ALT_URL, BASE_URL], chainId: CHAIN_ID }, /lcdUrls\[0\] must equal/],
    ["a missing reviewed chain id", { lcdUrls: [BASE_URL, ALT_URL] }, /chainId is required/],
    ["an unreviewed chain id", { lcdUrls: [BASE_URL], chainId: "interwoven-test" }, /chainId must be the reviewed/],
    ["a non-https provider", { lcdUrls: ["http://rest.initia.xyz"], chainId: CHAIN_ID }, /must be an absolute https URL/],
  ] as const)("rejects a transport list with %s", async (_label, params, pattern) => {
    await expect(runInitia(singleProvider(), params)).rejects.toThrow(pattern);
  });
});

const WRAPPER = "0x437cc33344a0b27a429f795ff6b469c72698b291";
const M_TOKEN = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
const SWAP_FACILITY = "0xb6807116b3b1b321a390594e31ecd6e0076f6278";
const SWAPPER = "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd";

function balanceOf(owner: string): `0x${string}` {
  return `0x70a08231${owner.slice(2).toLowerCase().padStart(64, "0")}`;
}

function canSwapViaPath(swapper: string, fromToken: string, toToken: string): `0x${string}` {
  return `0xd8e21132${swapper.slice(2).toLowerCase().padStart(64, "0")}${fromToken.slice(2).toLowerCase().padStart(64, "0")}${toToken.slice(2).toLowerCase().padStart(64, "0")}`;
}

function baseConfig(overrides: Partial<LiveReservesConfig["params"]> = {}): LiveReservesConfig {
  return {
    adapter: "m0-wrapper-underlying",
    version: 1,
    semantics: "single-asset",
    inputs: {
      primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" },
    },
    params: {
      mode: "wrapped-m-token",
      wrapperAddress: WRAPPER,
      expectedMTokenAddress: M_TOKEN,
      slice: {
        name: "M token held by wrapper",
        risk: "very-low",
        coinId: "m-m0",
        depType: "wrapper",
      },
      ...overrides,
    },
  };
}

function wrapperNetwork(
  deployments: Record<string, { supply: bigint; balance: bigint; unavailable?: boolean }>,
  extension = false,
  routeUnavailable = false,
): AdapterNetworkSpec {
  const rpc: Record<string, `0x${string}` | null> = {};
  for (const [chain, deployment] of Object.entries(deployments)) {
    const chainId = chain === "https://rpc.example"
      ? "ethereum"
      : chain === "https://rpc.fluent.xyz"
        ? "fluent"
        : chain;
    const answer = <T extends `0x${string}`>(value: T): T | null => deployment.unavailable ? null : value;
    rpc[`${chainId}:${WRAPPER}:0xc3b6f939`] = answer(addressWord(M_TOKEN));
    rpc[`${chainId}:${WRAPPER}:0x18160ddd`] = answer(abiWord(deployment.supply));
    rpc[`${chainId}:${WRAPPER}:0x313ce567`] = answer(abiWord(6));
    rpc[`${chainId}:${M_TOKEN}:${balanceOf(WRAPPER)}`] = answer(abiWord(deployment.balance));
    rpc[`${chainId}:${M_TOKEN}:0x313ce567`] = answer(abiWord(6));
    if (extension) {
      rpc[`${chainId}:${WRAPPER}:0xae06b7e4`] = answer(addressWord(SWAP_FACILITY));
      rpc[`${chainId}:${SWAP_FACILITY}:0x5c975abb`] = routeUnavailable ? null : answer(abiWord(0));
      rpc[`${chainId}:${SWAP_FACILITY}:${canSwapViaPath(SWAPPER, WRAPPER, M_TOKEN)}`] =
        routeUnavailable ? null : answer(abiWord(1));
    }
  }
  return {
    chains: {
      ethereum: "https://rpc.example",
      fluent: "https://rpc.fluent.xyz",
    },
    rpc,
  };
}

function wrapperCoin(id: string, config: LiveReservesConfig): StablecoinMeta {
  return {
    id,
    contracts: [{ chain: "ethereum", address: WRAPPER, decimals: 6 }],
    liveReservesConfig: config,
  } as StablecoinMeta;
}

function runWrapper(
  id: string,
  config: LiveReservesConfig,
  network: AdapterNetworkSpec,
) {
  return runAdapterFn(fetchM0WrapperUnderlyingReserves, "m0-wrapper-underlying", wrapperCoin(id, config), { network });
}

describe("fetchM0WrapperUnderlyingReserves", () => {
  it("names catalog deployments omitted from the measured supply perimeter", async () => {
    const coin = {
      ...wrapperCoin("wm-m0", baseConfig()),
      contracts: [
        { chain: "ethereum", address: WRAPPER, decimals: 6 },
        { chain: "solana", address: "mzeroXDoBpRVhnEXBra27qzAMdxgpWVY3DzQW7xMVJp", decimals: 6 },
      ],
    } as StablecoinMeta;
    const { result } = await runAdapterFn(fetchM0WrapperUnderlyingReserves, "m0-wrapper-underlying", coin, {
      network: wrapperNetwork({ "https://rpc.example": { supply: 80_000_000_000000n, balance: 81_000_000_000000n } }),
    });

    expect(result.metadata?.supplyCoverageComplete).toBe(false);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "m0-wrapper-deployments-omitted", effect: "info", message: expect.stringContaining("solana") }),
    ]);
  });

  it("reads direct WrappedMToken M balance as live redemption capacity", async () => {
    const { result, network } = await runWrapper(
      "wm-m0",
      baseConfig(),
      wrapperNetwork({ "https://rpc.example": { supply: 80_000_000_000000n, balance: 81_000_000_000000n } }),
    );

    expect(network.fetchSpy).toHaveBeenCalledTimes(2);
    expect(network.rpcCalls).toHaveLength(5);
    expect(network.rpcCalls.every(c => c.viaMulticall && c.block !== "latest")).toBe(true);
    expect(result.slices).toEqual([
      expectedSlice("m0-wrapper-underlying:m", "M token held by wrapper", 100, "very-low", "m-m0", "wrapper"),
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      wrapperAddress: WRAPPER,
      mTokenAddress: M_TOKEN,
      totalSupplyRaw: "80000000000000",
      underlyingBalanceRaw: "81000000000000",
      collateralizationRatio: 1.0125,
      redemption: {
        capacityUsd: 81_000_000,
        capacityRatioOfSupply: 1,
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "static-config",
        holderEligibility: "whitelisted-primary",
        settlementDelaySec: 0,
      },
    });
    expect(result.metadata?.deployments).toBeUndefined();
  });

  it("replays unavailable aggregates at the same block and rejects oversized words", async () => {
    const spec = wrapperNetwork({ ethereum: { supply: 10n, balance: 10n } });
    const { network } = await runWrapper("wm-m0", baseConfig(), { ...spec, multicall: false, rpc: { ...spec.rpc, "ethereum:0xca11bde05977b3631167028862be2a173976ca11:0x82ad56cb": null } });
    expect(new Set(network.rpcCalls.map(c => c.block)).size).toBe(1);
    expect(network.rpcCalls[0].block).not.toBe("latest");
    spec.rpc![`ethereum:${WRAPPER}:0x18160ddd`] = `${abiWord(10)}${abiWord(0).slice(2)}`;
    await expect(runWrapper("wm-m0", baseConfig(), spec)).rejects.toThrow(/totalSupply/);
  });

  it.each([
    [false, { swapFacilityAddress: SWAP_FACILITY, swapFacilityPaused: false, swapperCanRedeem: true }, "open", undefined],
    [true, {}, "unknown", "Could not verify M0 SwapFacility redemption path status"],
  ])("reports an M extension route through SwapFacility (probes unavailable=%s)", async (unavailable, gate, routeStatus, routeStatusReason) => {
    const { result } = await runWrapper(
      "usdsc-startale",
      baseConfig({ mode: "m-extension", expectedSwapFacilityAddress: SWAP_FACILITY, swapperAddress: SWAPPER }),
      wrapperNetwork({ "https://rpc.example": { supply: 4_000_000_000000n, balance: 4_000_000_000000n } }, true, unavailable),
    );
    expect(result.metadata).toMatchObject({
      ...gate,
      redemption: { capacityUsd: 4_000_000, routeStatus, routeStatusSource: "onchain", holderEligibility: "whitelisted-primary" },
    });
    expect((result.metadata?.redemption as { routeStatusReason?: string }).routeStatusReason).toBe(routeStatusReason);
    expectWarnings(result, unavailable ? ["m0-extension-route-unverified"] : []);
  });

  it("degrades under-backed wrappers instead of publishing score-grade coverage", async () => {
    const { result } = await runWrapper(
      "wm-m0",
      baseConfig(),
      wrapperNetwork({ "https://rpc.example": { supply: 100_000_000_000000n, balance: 92_000_000_000000n } }),
    );

    expect(result.metadata).toMatchObject({
      totalSupplyRaw: "100000000000000",
      underlyingBalanceRaw: "92000000000000",
      collateralizationRatio: 0.92,
      redemption: {
        capacityUsd: 92_000_000,
        capacityRatioOfSupply: 0.92,
      },
    });
    expectWarnings(result, ["reserve-undercollateralized"]);
  });

  it("aggregates supply and underlying balance across the primary chain and additionalDeployments", async () => {
    const { result } = await runWrapper(
      "usdnr-nerona",
      baseConfig({ additionalDeployments: [{ chain: "fluent" }] }),
      wrapperNetwork({
        "https://rpc.example": { supply: 130_407_000000n, balance: 130_470_000000n },
        "https://rpc.fluent.xyz": { supply: 2_925_967_000000n, balance: 2_929_656_000000n },
      }),
    );
    expect(result.metadata).toMatchObject({
      totalSupplyRaw: "3056374000000",
      underlyingBalanceRaw: "3060126000000",
      deployments: [
        { chain: "ethereum", totalSupplyRaw: "130407000000", underlyingBalanceRaw: "130470000000" },
        { chain: "fluent", totalSupplyRaw: "2925967000000", underlyingBalanceRaw: "2929656000000" },
      ],
    });
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(3_060_126 / 3_056_374, 6);
    expectWarnings(result, []);
  });

  it("measures the any-holder exit on every deployment and counts reviewed stablecoin backing", async () => {
    const EXIT = "0x1111111111111111111111111111111111111111";
    const config = baseConfig({
      mode: "m-extension", expectedSwapFacilityAddress: SWAP_FACILITY, swapperAddress: SWAPPER,
      additionalDeployments: [{ chain: "fluent" }], holderExit: { tokenAddress: EXIT, outputCoinId: "wm-m0" },
      stableBacking: { tokenAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", name: "USDC", risk: "low", coinId: "usdc-circle", depType: "wrapper" },
    });
    const base = wrapperNetwork({
      "https://rpc.example": { supply: 100_000000n, balance: 75_000000n },
      "https://rpc.fluent.xyz": { supply: 900_000000n, balance: 901_000000n },
    }, true);
    const run = async (extra: AdapterNetworkSpec["rpc"]) => (await runWrapper("usdnr-nerona", config, { ...base, rpc: {
      ...base.rpc,
      [`${SWAP_FACILITY}:${canSwapViaPath(SWAPPER, WRAPPER, EXIT)}`]: 1n,
      "assetBalanceOf(address)": 24_000000n, "ethereum:totalAssets()": 24_000000n, "fluent:totalAssets()": 0n,
      ...extra,
    } })).result;

    const open = await run({});
    expect(open.metadata?.redemption).toMatchObject({
      capacityUsd: 975, routeStatus: "open", holderEligibility: "any-holder", outputAssetKeys: ["wm-m0"],
    });
    expect(open.metadata?.collateralizationRatio).toBe(1);
    expect(open.slices.map(({ coinId, pct }) => [coinId, pct])).toEqual([["m-m0", 97.6], ["usdc-circle", 2.4]]);
    expectWarnings(open, []);
    // A pause on one chain removes that chain's M only.
    expect((await run({ [`fluent:${SWAP_FACILITY}:0x5c975abb`]: 1n })).metadata?.redemption).toMatchObject({ capacityUsd: 75, routeStatus: "open" });
    // Ethereum denies holders and Fluent is paused: neither deployment can execute the swap.
    const split = { [`fluent:${SWAP_FACILITY}:0x5c975abb`]: 1n, [`ethereum:${SWAP_FACILITY}:${canSwapViaPath(SWAPPER, WRAPPER, EXIT)}`]: 0n };
    expect((await run(split)).metadata).toMatchObject({ swapperCanRedeem: false, redemption: { capacityUsd: 0, routeStatus: "cohort-limited" } });
    expectWarnings(await run({ ...split, [`ethereum:${SWAP_FACILITY}:0x5c975abb`]: null }), ["m0-extension-route-unverified"]);
    expectWarnings(await run({ [`fluent:${SWAP_FACILITY}:0x5c975abb`]: null }), ["m0-extension-route-unverified"]);
    expectWarnings(await run({ "fluent:totalAssets()": 5_000000n }), ["m0-extension-unreviewed-backing"]);
  });

  it("fails closed when an additional deployment's reads fail, refusing to aggregate fewer chains", async () => {
    await expect(runWrapper(
      "usdnr-nerona",
      baseConfig({ additionalDeployments: [{ chain: "fluent" }] }),
      wrapperNetwork({
        "https://rpc.example": { supply: 130_407_000000n, balance: 130_470_000000n },
        "https://rpc.fluent.xyz": { supply: 0n, balance: 0n, unavailable: true },
      }),
    )).rejects.toThrow(/additional deployment fluent .*refusing partial aggregate/);
  });
});

describe("adaptSuperstateLiquidity", () => {
  const navResult = {
    slices: [{ name: "Short-duration U.S. government securities", pct: 100, risk: "very-low" as const }],
    metadata: {
      navPerToken: "10.15",
      totalSupplyFormatted: "1000000",
      sourceTimestamp: 1_776_000_000,
      freshnessMode: "verified" as const,
    },
  };

  it("preserves NAV reserve slices and emits the on-chain RedemptionIdle balance as direct capacity", () => {
    const result = adaptSuperstateLiquidity(
      navResult,
      {
        USTB: {
          circle_usd_available_amount: "2696887.17",
          usdc_redemption_idle_balance: "3412248.944618",
        },
      },
      "USTB",
      9_310_000,
    );

    expect(result.slices).toEqual(navResult.slices);
    expect(result.metadata).toMatchObject({
      navPerToken: "10.15",
      freshnessMode: "verified",
      superstateLiquidityTicker: "USTB",
      circleUsdAvailable: 2_696_887.17,
      usdcRedemptionIdle: 3_412_248.944618,
      apiLiquidityUsd: 6_109_136.114618,
      redemption: {
        capacityUsd: 9_310_000,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "static-config",
      },
      liquidityFreshnessSource: "same-run-onchain",
      details: {
        apiLiquidityUsd: 6_109_136.114618,
        liquidityFreshnessSource: "same-run-onchain",
      },
    });
    expect(result.metadata?.sourceTimestamp).toBe(1_776_000_000);
    expect(result.metadata?.redemption?.sourceTimestamp).toBeUndefined();

    expectValidAdapterOutput("superstate-liquidity", result);
  });

  it.each([
    ["a zero RedemptionIdle balance", "0", 0, []],
    ["malformed liquidity amounts", "not-a-number", 9_310_000, [{ code: "superstate-liquidity-unavailable", effect: "info" }]],
    ["no optional liquidity body", null, 9_310_000, []],
  ] as const)("keeps NAV slices and on-chain capacity with %s", (_case, circle, capacityUsd, warnings) => {
    const body = circle === null ? null : { USTB: { circle_usd_available_amount: circle, usdc_redemption_idle_balance: "0" } };
    const result = adaptSuperstateLiquidity(navResult, body, "USTB", capacityUsd);
    expect(result.slices).toEqual(navResult.slices);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd, capacityKind: "live-direct-bounded", routeStatus: "unknown" });
    expect("circleUsdAvailable" in result.metadata!).toBe(circle === "0");
    if (circle === null) expect(result.metadata).not.toHaveProperty("apiLiquidityUsd");
    expect(result.warnings ?? []).toMatchObject(warnings);
  });
});
