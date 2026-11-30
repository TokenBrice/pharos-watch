import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, toFunctionSelector } from "viem/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MENTO_BIPOOL_MANAGER_ADDRESS,
  MENTO_GET_EXCHANGE_IDS_SELECTOR,
  MENTO_GET_POOL_EXCHANGE_SELECTOR,
  MENTO_POOL_EXCHANGE_ABI_PARAMETERS,
} from "@shared/lib/mento-contracts";
import gbpmSource from "@shared/data/stablecoins/coins/gbpm-mento.json";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  adaptMentoCdpComposition,
  adaptMentoReserveComposition,
  extractMentoDashboardTimestamp,
  fetchMentoReserves,
  parseMentoCdpComposition,
  parseMentoReserveComposition,
} from "../mento";
import type { AdapterContext } from "../types";
import { MentoFxMarketClosedError } from "../mento-redemption";
import {
  expectWarningEffect,
  expectWarnings,
  installAdapterNetwork,
  resolveAdapterCoin,
  runAdapter,
  type AdapterNetwork,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";
import { MENTO_RESERVE_COMPOSITION_PAYLOAD as RAW_SAMPLE_PAYLOAD } from "./reserve-adapter-payloads.test-support";
import { encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import { buildChainRpcs } from "../../../lib/chain-registry";
import { brokerGuardFixture, brokerInventoryCalls, BROKER_FEED, BROKER_PRICING_MODULE, BROKER, BROKER_ORACLE } from "./mento-broker.test-support";

const redemptionOverride = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("../mento-redemption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mento-redemption")>();
  return {
    ...actual,
    fetchMentoRedemptionMetadata: (...args: Parameters<typeof actual.fetchMentoRedemptionMetadata>) =>
      redemptionOverride.error
        ? Promise.reject(redemptionOverride.error)
        : actual.fetchMentoRedemptionMetadata(...args),
  };
});

const SAMPLE_PAYLOAD = {
  ...RAW_SAMPLE_PAYLOAD,
  collateral: {
    assets: RAW_SAMPLE_PAYLOAD.collateral.assets.map((asset) => ({
      ...asset,
      ...(asset.symbol === "USDT0" ? { chain: "monad" } : {}),
      ...(["axlUSDC", "axlEUROC"].includes(asset.symbol) ? { chain: "celo" } : {}),
    })),
  },
};

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const CURRENT_DASHBOARD_HTML = readFileSync(join(FIXTURES_DIR, "mento-reserve-composition.html"), "utf8");
// `refresh:html-fixtures` prepends this header; it is the fixture's own notion
// of "now", so dashboard-timestamp expectations and replay clocks ride it
// instead of a pinned second.
const CURRENT_DASHBOARD_CAPTURED_AT =
  /<!--\s*captured-at:\s*(\d{4}-\d{2}-\d{2}T[\d:]+Z)\s*-->/.exec(CURRENT_DASHBOARD_HTML)?.[1] ?? "";
const CURRENT_DASHBOARD_NOW_SEC =
  Math.floor(Date.parse(CURRENT_DASHBOARD_CAPTURED_AT) / 1000) + 5 * 60 * 60;
/** A dashboard payload more than 3 days behind its own capture is a stale-upstream regression. */
const CURRENT_DASHBOARD_MAX_PAYLOAD_LAG_SEC = 3 * 24 * 60 * 60;

// Real catalog endpoints for the mento adapter's two HTTP sources.
const CATALOG_RESERVE_URL = "https://mento-analytics-api-12390052758.us-central1.run.app/api/v2/reserve";
const MENTO_DASHBOARD_URL = "https://reserve.mento.org/";

const USDM_ADDRESS = "0x765de816845861e75a25fca122bb6898b8b1282a";
const USDC_ADDRESS = "0xceba9300f2b948710d2653dd7b07f33a8b32118c";
const USDT_ADDRESS = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const BRLM_TOKEN_ADDRESS = "0xe8537a3d056da446677b9e9d6c5db704eaab4787";
const EXCHANGE_ID_1 = `0x${"11".repeat(32)}`;
const EXCHANGE_ID_2 = `0x${"22".repeat(32)}`;
const EXCHANGE_ID_3 = `0x${"33".repeat(32)}`;
// The Mento fork's Liquity v2 selectors (see mento-redemption.ts).
const LIQUITY_V2_DEBT_SELECTOR = "0x45507998"; // getBoldDebt()
const LIQUITY_V2_SHUTDOWN_SELECTOR = "0x58569081"; // shutdownTime()
const LIQUITY_V2_REDEMPTION_RATE_SELECTOR = "0xc52861f2"; // getRedemptionRateWithDecay()
const BLOCK_12345_HASH = `0x${"3039".padStart(64, "0")}`;

function encodeExchangeIds(ids: string[]): `0x${string}` {
  return encodeAbiParameters([{ type: "bytes32[]" }], [ids as `0x${string}`[]]) as `0x${string}`;
}

function encodePoolExchange(overrides: {
  asset0: string;
  asset1: string;
  bucket0: bigint;
  bucket1: bigint;
  spread: bigint;
}): `0x${string}` {
  return encodeAbiParameters(MENTO_POOL_EXCHANGE_ABI_PARAMETERS, [{
    asset0: overrides.asset0 as `0x${string}`,
    asset1: overrides.asset1 as `0x${string}`,
    pricingModule: BROKER_PRICING_MODULE,
    bucket0: overrides.bucket0,
    bucket1: overrides.bucket1,
    lastBucketUpdate: 0n,
    config: {
      spread: overrides.spread,
      referenceRateFeedID: BROKER_FEED,
      referenceRateResetFrequency: 360n,
      minimumReports: 1n,
      stablePoolResetSize: 100n * 10n ** 18n,
    },
  }]) as `0x${string}`;
}

const BIPOOL_MANAGER = MENTO_BIPOOL_MANAGER_ADDRESS.toLowerCase();
const rpcKey = (calldata: string) => `celo:${BIPOOL_MANAGER}:${calldata}`;
const exchangeIdsKey = rpcKey(MENTO_GET_EXCHANGE_IDS_SELECTOR);
const poolExchangeKey = (exchangeId: string) =>
  rpcKey(`${MENTO_GET_POOL_EXCHANGE_SELECTOR}${exchangeId.slice(2)}`);

// The historical hand-built dashboard fragment used by the header-fallback
// cases; its embedded timestamp is the verified-freshness clock those runs
// publish.
const MENTO_DASHBOARD_HTML_FIXTURE = String.raw`troves\":[{}],\"timestamp\":\"2026-05-11T23:21:16.007Z\"},\"dataUpdateCount\":1`;
const DASHBOARD_FRAGMENT_TS_SEC = Math.floor(Date.parse("2026-05-11T23:21:16.007Z") / 1000);

/**
 * Builds a minimal dashboard payload carrying the given escaped `cdp_backings`
 * rows. `dataUpdatedAt` (2026-05-17T13:46:16.506Z) is the replay clock for
 * runs that consume it.
 */
function dashboardHtmlWithCdpBackings(backings: Array<Record<string, unknown>>): string {
  const backingsJson = JSON.stringify(backings).replaceAll('"', '\\"');
  return `cdp_backings\\":${backingsJson},\\"dataUpdateCount\\":1,\\"dataUpdatedAt\\":1779025576506`;
}
const OVERRIDE_DASHBOARD_TS_SEC = 1_779_025_576;
const OVERRIDE_DASHBOARD_NOW_SEC = OVERRIDE_DASHBOARD_TS_SEC + 120;

// Per-stablecoin cdp_backings rows whose totals match the SAMPLE_PAYLOAD
// analytics trove sums exactly, so CDP-coin replays pass the dashboard-vs-API
// coherence gate.
const SAMPLE_CDP_TOTALS: Record<string, { collateral_usd: number; debt_usd: number }> = {
  GBPm: { collateral_usd: 213_427.5, debt_usd: 102_821.25 },
  JPYm: { collateral_usd: 171_960.48, debt_usd: 105_336.2 },
  CHFm: { collateral_usd: 143_361.85, debt_usd: 90_307.02 },
};

function sampleMatchingDashboardHtml(stablecoin: keyof typeof SAMPLE_CDP_TOTALS): string {
  return dashboardHtmlWithCdpBackings([{
    stablecoin,
    collateral_token: "USDm",
    ...SAMPLE_CDP_TOTALS[stablecoin],
    status: "active",
  }]);
}

interface MentoNetworkOptions {
  reserveJson?: unknown;
  dashboardHtml?: string;
  rpc?: Record<string, AdapterRpcValue>;
  block?: AdapterNetworkSpec["block"];
}

function mentoNetwork(options: MentoNetworkOptions = {}): AdapterNetworkSpec {
  return {
    json: { [CATALOG_RESERVE_URL]: options.reserveJson ?? SAMPLE_PAYLOAD },
    html: { [MENTO_DASHBOARD_URL]: options.dashboardHtml ?? CURRENT_DASHBOARD_HTML },
    ...(options.rpc ? { rpc: options.rpc } : {}),
    ...(options.block ? { block: options.block } : {}),
  };
}

function catalogConfig(coinId: string, params?: Record<string, unknown>): LiveReservesConfig {
  const { config } = resolveAdapterCoin("mento", coinId);
  return params ? { ...config, params: params as LiveReservesConfig["params"] } : config;
}

function brokerPoolConfig(coinId: string, pools: Array<{
  selfTokenAddress: string;
  counterAssetAddress: string;
  counterAssetLabel?: string;
  sourceUrls?: string[];
}>): LiveReservesConfig {
  return catalogConfig(coinId, {
    redemption: {
      kind: "broker-pool",
      pools: pools.map((pool) => ({
        selfTokenAddress: pool.selfTokenAddress,
        counterAsset: {
          address: pool.counterAssetAddress,
          ...(pool.counterAssetLabel ? { label: pool.counterAssetLabel } : {}),
        },
      })),
      ...(pools[0]?.sourceUrls ? { sourceUrls: pools[0]!.sourceUrls } : {}),
    },
  });
}

function directCtx(network: AdapterNetwork, requestCache: Map<string, Promise<unknown>>): AdapterContext {
  return { chainRpcs: network.chainRpcs, requestCache };
}

function mentoStateSelectors(network: AdapterNetwork): unknown[] {
  return network.fetchSpy.getHistory().flatMap(({ body }) => {
    if (body == null) return [];
    const payload = JSON.parse(body) as { method: string; params: unknown[] };
    return payload.method === "eth_call" ? [payload.params[1]] : [];
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  redemptionOverride.error = null;
});

describe("mento adapter", () => {
  it("retains measured bridge shares separately from native issuer holdings", () => {
    const captured = JSON.parse(readFileSync(join(FIXTURES_DIR, "mento-reserve-2026-09-30.json"), "utf8"));
    const result = adaptMentoReserveComposition(captured.payload);
    const bridged = result.slices.filter((slice) => slice.intermediary);
    expect(bridged.map((slice) => [slice.coinId, slice.pct])).toEqual([
      ["eurc-circle", 1.373366633011464],
      ["usdt-tether", 1.111004752080174],
      ["usdc-circle", 1.1069622264377186],
    ]);
    expect(bridged.every((slice) => slice.depType === "collateral")).toBe(true);
    const nativeUsdc = result.slices.find((slice) => slice.coinId === "usdc-circle" && !slice.intermediary)!;
    expect(nativeUsdc.pct).toBeCloseTo(2.692386446060812, 12);
  });

  it.each([undefined])("withholds USDT0 without a reviewed chain (%s)", (chain) => {
    const result = adaptMentoReserveComposition({ collateral: { assets: [
      { symbol: "USDT0", chain, percentage: 10 },
      { symbol: "USDT0", chain: "monad", percentage: 10 },
      { symbol: "USDC", chain: "ethereum", percentage: 80 },
    ] } });
    expect(result.slices.filter((slice) => slice.coinId === "usdt-tether").reduce((sum, slice) => sum + slice.pct, 0)).toBe(10);
    expect(result.slices.find((slice) => slice.name === "USDT0")?.coinId).toBeUndefined();
    expect(result.warnings?.some((warning) => warning.code === "unverified-mento-representation")).toBe(true);
  });

  it("maps Celo and Ethereum sfrxUSD separately and withholds unverified representations", () => {
    const result = adaptMentoReserveComposition({ collateral: { assets: [
      { symbol: "AUSD", chain: "ethereum", percentage: 60 },
      { symbol: "sfrxUSD", chain: "celo", percentage: 20 },
      { symbol: "sfrxUSD", chain: "ethereum", percentage: 6 },
      { symbol: "sfrxUSD", chain: "ethereum", address: "0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6", percentage: 4 },
      { symbol: "sfrxUSD", chain: "base", percentage: 5 },
      { symbol: "sfrxUSD", chain: "ethereum", address: "0x00000000fD8C4B8A413A06821456801295921a71", percentage: 5 },
    ] } });
    expect(result.slices.find((slice) => slice.sourceKey === "mento:reserve:sfrxusd")).toMatchObject({
      pct: 20, risk: "medium", coinId: "sfrxusd-frax", depType: "collateral",
      intermediary: {
        kind: "bridge", chain: "celo", contract: "0x00000000fD8C4B8A413A06821456801295921a71", verified: true,
      },
    });
    const native = result.slices.find((slice) => slice.sourceKey === "mento:reserve:sfrxusd-ethereum");
    expect(native).toMatchObject({ pct: 4, risk: "medium", coinId: "sfrxusd-frax", depType: "collateral" });
    expect(native?.intermediary).toBeUndefined();
    expect(result.slices.filter((slice) => slice.name === "sfrxUSD")).toMatchObject([
      { pct: 11 }, { pct: 5 },
    ]);
    expect(result.slices.filter((slice) => slice.name === "sfrxUSD").every((slice) => !slice.coinId)).toBe(true);
    expect(result.warnings?.filter((warning) => warning.code === "unverified-mento-representation")).toHaveLength(3);
  });

  it.each([
    { onchain: 317_815_096_513n, linked: true },
    { onchain: 200_000_000_000n, linked: false },
    { onchain: null, linked: false },
  ])("corroborates addressless Ethereum sfrxUSD once per cohort with balance $onchain", async ({ onchain, linked }) => {
    const token = "0xcf62f905562626cfcdd2261162a51fd02fc9c5b6";
    const wallet = "0xD3D2e5c5Af667DA817b2D752d86c8f40c22137E1";
    const rpcUrl = "https://mento-ethereum.test/";
    const network = installAdapterNetwork({
      chains: { ethereum: rpcUrl },
      json: { [CATALOG_RESERVE_URL]: { collateral: { assets: [
        { symbol: "USDC", chain: "ethereum", percentage: 70 },
        { symbol: "CELO", chain: "celo", percentage: 29 },
        { symbol: "sfrxUSD", chain: "ethereum", percentage: 1, balance: "3.17815096513e-7",
          sources: [{ type: "wallet", identifier: wallet }] },
      ] } } },
      html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
      rpc: { [`ethereum:${token}:${encodeBalanceOfCallData(wallet)}`]: onchain },
    });
    const ctx = directCtx(network, new Map<string, Promise<unknown>>());
    const signal = new AbortController().signal;
    const results = await Promise.all(["cusd-celo", "ceur-celo"].map((id) => {
      const { coin, config } = resolveAdapterCoin("mento", id);
      return fetchMentoReserves(coin, { ...config, params: { ...config.params, redemption: undefined } }, signal, ctx);
    }));
    for (const result of results) {
      if (linked) {
        expect(result.slices).toContainEqual(expect.objectContaining({
          sourceKey: "mento:reserve:sfrxusd-ethereum", coinId: "sfrxusd-frax", pct: 1,
        }));
        expectWarnings(result, []);
      } else {
        expect(result.slices.find(({ name }) => name === "sfrxUSD")?.coinId).toBeUndefined();
        expectWarningEffect(result, "unverified-mento-representation", "info");
        expectWarningEffect(result, "unknown-asset", "degraded");
      }
    }
    expect(network.requests.filter(({ url }) => url === rpcUrl)).toHaveLength(1);
  });

  it("extracts the historical dashboard reserve payload timestamp", () => {
    expect(extractMentoDashboardTimestamp(MENTO_DASHBOARD_HTML_FIXTURE)).toBe(DASHBOARD_FRAGMENT_TS_SEC);
  });

  it("extracts the current cdp_backings dashboard timestamp with deeper escaped quotes", () => {
    // Asserted against the fixture's own `captured-at` header rather than a
    // pinned second: the payload timestamp moves with every
    // `refresh:html-fixtures` run, so an exact pin re-reds on each refresh
    // while proving nothing extra. The window still fails on the real
    // regressions — the extractor returning null (anchor/escape-depth drift),
    // a value that is not a sane epoch-second integer, or a payload that lags
    // its own capture by days.
    expect(Number.isNaN(Date.parse(CURRENT_DASHBOARD_CAPTURED_AT))).toBe(false);
    const capturedAtSec = Math.floor(Date.parse(CURRENT_DASHBOARD_CAPTURED_AT) / 1000);
    const timestamp = extractMentoDashboardTimestamp(CURRENT_DASHBOARD_HTML);

    expect(timestamp).toEqual(expect.any(Number));
    expect(Number.isSafeInteger(timestamp)).toBe(true);
    // The dashboard payload is rendered just before the capture, never after it
    // (one hour of slack absorbs upstream clock skew).
    expect(timestamp).toBeLessThanOrEqual(capturedAtSec + 3_600);
    expect(timestamp).toBeGreaterThan(capturedAtSec - CURRENT_DASHBOARD_MAX_PAYLOAD_LAG_SEC);
  });

  it("ignores unrelated timestamps that appear outside the troves/dataUpdateCount anchor window", () => {
    const buildManifest =
      String.raw`buildManifest\":{\"timestamp\":\"2099-01-01T00:00:00.000Z\"},\"polyfillFiles\":[]`;
    const html = `${buildManifest}${"x".repeat(1024)}${MENTO_DASHBOARD_HTML_FIXTURE}`;

    expect(extractMentoDashboardTimestamp(html)).toBe(DASHBOARD_FRAGMENT_TS_SEC);
  });

  it("returns null when only a bare timestamp appears without troves/dataUpdateCount anchors", () => {
    const html =
      '<script>window.__data={\\"timestamp\\":\\"2026-05-01T12:00:00.000Z\\",\\"foo\\":1}</script>';

    expect(extractMentoDashboardTimestamp(html)).toBeNull();
  });

  it("emits a structural integrity warning when fewer than 3 reserve entries are parsed", () => {
    const twoEntryPayload = {
      collateral: {
        assets: [
          { symbol: "USDC", percentage: 80 },
          { symbol: "WETH", percentage: 20 },
        ],
      },
    };

    const result = adaptMentoReserveComposition(twoEntryPayload);
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some((warning) => warning.code === "mento-low-entry-count")).toBe(true);
  });

  it("rejects reserve payloads whose percentages do not cover the full reserve mix", () => {
    const lowPctPayload = {
      collateral: {
        assets: [
          { symbol: "USDC", percentage: 10 },
          { symbol: "WETH", percentage: 5 },
          { symbol: "CELO", percentage: 3 },
        ],
      },
    };

    expect(() => adaptMentoReserveComposition(lowPctPayload)).toThrow("sum to 18.0%");
  });

  it("throws on missing collateral assets", () => {
    expect(() => parseMentoReserveComposition({})).toThrow("layout-changed");
  });

  it("throws when collateral assets contain no usable entries", () => {
    expect(() => parseMentoReserveComposition({
      collateral: {
        assets: [{ symbol: 123, percentage: "40" }],
      },
    })).toThrow("layout-changed");
  });

  it("parses active CDP troves for a requested Mento stablecoin", () => {
    const entries = parseMentoCdpComposition(SAMPLE_PAYLOAD, "GBPm");
    expect(entries).toEqual([
      {
        stablecoin: "GBPm",
        collateralToken: "USDm",
        collateralUsd: 173_427.5,
        debtUsd: 82_821.25,
        ratio: 2.09,
      },
      {
        stablecoin: "GBPm",
        collateralToken: "USDm",
        collateralUsd: 40_000,
        debtUsd: 20_000,
        ratio: 2,
      },
    ]);
  });

  it.each([
    { collateral_usd: undefined }, { collateral_usd: -1 }, { collateral_usd: 0 },
    { debt_usd: "900" }, { debt_usd: null }, { collateral_token: undefined },
    { collateral_token: "" }, { status: undefined }, { status: 1 },
  ])("rejects malformed relevant CDP rows rather than publishing a readable subset: %j", (invalid) => {
    const valid = { stablecoin: "JPYm", status: "active", collateral_token: "USDm", collateral_usd: 200, debt_usd: 100 };
    const payload = { cdp_troves: { troves: [valid, { ...valid, collateral_usd: 800, debt_usd: 900, ...invalid }] } };
    expect(() => adaptMentoCdpComposition(payload, "JPYm")).toThrow(/mento: invalid/);
  });

  it("ignores malformed amounts in explicitly inactive and unrelated-currency CDP rows", () => {
    const result = adaptMentoCdpComposition({ cdp_troves: { troves: [
      { stablecoin: "JPYm", status: "active", collateral_token: "USDm", collateral_usd: 200, debt_usd: 100 },
      { stablecoin: "JPYm", status: "closed", collateral_usd: "unavailable" },
      { stablecoin: "CHFm", status: null, debt_usd: "unavailable" },
    ] } }, "JPYm");
    expect(result.slices).toMatchObject([{ coinId: "cusd-celo", pct: 100 }]);
    expect(result.metadata).toMatchObject({ cdpActiveTroves: 1, totalCollateralUsd: 200, totalDebtUsd: 100, collateralizationRatio: 2 });
  });

  it.each([{ collateral_usd: "800" }, { debt_usd: undefined }, { collateral_usd: -1 }])(
    "rejects malformed relevant dashboard backing rows even beside valid totals: %j",
    async (invalid) => {
      await expect(runAdapter("mento", "jpym-mento", {
        network: mentoNetwork({ dashboardHtml: dashboardHtmlWithCdpBackings([
          { stablecoin: "JPYm", ...SAMPLE_CDP_TOTALS.JPYm },
          { stablecoin: "JPYm", collateral_usd: 800, debt_usd: 900, ...invalid },
        ]) }),
        params: { redemption: undefined },
        nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
      })).rejects.toThrow("dashboard CDP backing amounts");
    },
  );

  it("ignores malformed dashboard rows outside the requested currency", async () => {
    const { result } = await runAdapter("mento", "jpym-mento", {
      network: mentoNetwork({ dashboardHtml: dashboardHtmlWithCdpBackings([
        { stablecoin: "JPYm", ...SAMPLE_CDP_TOTALS.JPYm },
        { stablecoin: "CHFm", collateral_usd: "unavailable" },
      ]) }),
      params: { redemption: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });
    expect(result.metadata?.totalCollateralUsd).toBe(171_960.48);
    expectWarnings(result, []);
  });

  it("maps CDP troves into USDm reserve slices and collateralization metadata", () => {
    const result = adaptMentoCdpComposition(SAMPLE_PAYLOAD, "GBPm");
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      cdpStablecoin: "GBPm",
      cdpActiveTroves: 2,
      totalCollateralUsd: 213_427.5,
      totalDebtUsd: 102_821.25,
      collateralizationRatio: 213_427.5 / 102_821.25,
      freshnessMode: "unverified",
    });
  });

  it("stamps CDP composition with verified dashboard freshness when available", () => {
    const result = adaptMentoCdpComposition(SAMPLE_PAYLOAD, "GBPm", DASHBOARD_FRAGMENT_TS_SEC);

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: DASHBOARD_FRAGMENT_TS_SEC,
      details: { freshnessSource: "same-run-render-clock" },
    });
  });

  it("annotates freshness as explicitly unverified with reason metadata", () => {
    const result = adaptMentoReserveComposition(SAMPLE_PAYLOAD);
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        freshnessSource: "mento-analytics-api",
      },
      stableReservePct: 81,
    });
  });

  it("emits an unknown-asset warning for symbols not in TOKEN_CONFIG", () => {
    const unknownTokenPayload = {
      collateral: {
        assets: [
          { symbol: "USDC", percentage: 50 },
          { symbol: "WETH", percentage: 30 },
          { symbol: "NEW_TOKEN", percentage: 10 },
          { symbol: "CELO", percentage: 10 },
        ],
      },
    };
    const result = adaptMentoReserveComposition(unknownTokenPayload);
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some((warning) => warning.code === "unknown-asset" && warning.message.includes("NEW_TOKEN"))).toBe(true);
  });

  it("retains a raw percentage census deviation without changing unrounded positive dust", () => {
    const result = adaptMentoReserveComposition({ collateral: { assets: [
      { symbol: "USDC", chain: "ethereum", percentage: 99.49 },
      { symbol: "CELO", chain: "celo", percentage: 0.01 },
    ] } });
    expect(result.metadata?.diag?.rawSumDeviation).toBeCloseTo(0.5, 12);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBe(99.5);
    expect(result.slices.some((slice) => slice.pct === 0.01)).toBe(true);
  });

  it("fetches the catalog-bound reserve composition and dashboard clock through the harness", async () => {
    const { result } = await runAdapter("mento", "cusd-celo", {
      params: { redemption: undefined },
      network: mentoNetwork(),
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      details: { freshnessSource: "same-run-render-clock" },
      stableReservePct: 81,
    });
    expect(result.metadata?.sourceTimestamp).toEqual(expect.any(Number));
    expectWarnings(result, []);
  });

  it.each([
    { reserveFails: false, dashboardFails: false },
    { reserveFails: true, dashboardFails: false },
    { reserveFails: false, dashboardFails: true },
  ])("uses observed HTTP header fallback: $reserveFails / $dashboardFails", async ({ reserveFails, dashboardFails }) => {
    const rejectedIdentities = [
      ...(reserveFails ? [`${CATALOG_RESERVE_URL}:browser`] : []),
      ...(dashboardFails ? [`${MENTO_DASHBOARD_URL}:browser`] : []),
    ];
    const identities: Array<{ url: string; identity: string; referer: string | null }> = [];
    const respond = <T>(url: string, ok: T) =>
      (request: Request): T | { status: number; body: string } => {
        const identity = request.headers.get("origin") !== null ? "browser" : "neutral";
        identities.push({ url, identity, referer: request.headers.get("referer") });
        if (rejectedIdentities.includes(`${url}:${identity}`)) {
          return { status: identity === "browser" ? 401 : 403, body: "denied" };
        }
        return ok;
      };

    const { result } = await runAdapter("mento", "cusd-celo", {
      network: {
        json: { [CATALOG_RESERVE_URL]: respond(CATALOG_RESERVE_URL, SAMPLE_PAYLOAD) },
        html: { [MENTO_DASHBOARD_URL]: respond(MENTO_DASHBOARD_URL, MENTO_DASHBOARD_HTML_FIXTURE) },
      },
      nowSec: DASHBOARD_FRAGMENT_TS_SEC + 120,
    });

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: DASHBOARD_FRAGMENT_TS_SEC,
    });
    for (const [url, fallback] of [[CATALOG_RESERVE_URL, reserveFails], [MENTO_DASHBOARD_URL, dashboardFails]] as const) {
      expect(identities.filter((request) => request.url === url).map(({ identity }) => identity))
        .toEqual(fallback ? ["browser", "neutral"] : ["browser"]);
    }
    expect(identities.filter(({ identity }) => identity === "browser").map(({ referer }) => referer))
      .toEqual([MENTO_DASHBOARD_URL, MENTO_DASHBOARD_URL]);
  });

  it("retains both failed HTTP causes for reserve JSON", async () => {
    const rejectedIdentities = [`${CATALOG_RESERVE_URL}:browser`, `${CATALOG_RESERVE_URL}:neutral`];
    const respond = <T>(url: string, ok: T) =>
      (request: Request): T | { status: number; body: string } => {
        const identity = request.headers.get("origin") !== null ? "browser" : "neutral";
        if (rejectedIdentities.includes(`${url}:${identity}`)) {
          return { status: identity === "browser" ? 401 : 403, body: "denied" };
        }
        return ok;
      };

    const caught = await runAdapter("mento", "cusd-celo", {
      network: {
        json: { [CATALOG_RESERVE_URL]: respond(CATALOG_RESERVE_URL, SAMPLE_PAYLOAD) },
        html: { [MENTO_DASHBOARD_URL]: respond(MENTO_DASHBOARD_URL, MENTO_DASHBOARD_HTML_FIXTURE) },
      },
      nowSec: DASHBOARD_FRAGMENT_TS_SEC + 120,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    for (const cause of ["HTTP 401", "HTTP 403", CATALOG_RESERVE_URL]) {
      expect((caught as Error).message).toContain(cause);
    }
  });

  it("degrades freshness when both dashboard identities fail", async () => {
    const rejectedIdentities = [`${MENTO_DASHBOARD_URL}:browser`, `${MENTO_DASHBOARD_URL}:neutral`];
    const respond = <T>(url: string, ok: T) =>
      (request: Request): T | { status: number; body: string } => {
        const identity = request.headers.get("origin") !== null ? "browser" : "neutral";
        if (rejectedIdentities.includes(`${url}:${identity}`)) {
          return { status: identity === "browser" ? 401 : 403, body: "denied" };
        }
        return ok;
      };

    const { result } = await runAdapter("mento", "cusd-celo", {
      params: { redemption: undefined },
      network: {
        json: { [CATALOG_RESERVE_URL]: respond(CATALOG_RESERVE_URL, SAMPLE_PAYLOAD) },
        html: { [MENTO_DASHBOARD_URL]: respond(MENTO_DASHBOARD_URL, MENTO_DASHBOARD_HTML_FIXTURE) },
      },
      nowSec: DASHBOARD_FRAGMENT_TS_SEC + 120,
    });

    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata).toMatchObject({ details: { freshnessSource: "mento-analytics-api" } });
    expectWarnings(result, ["mento-dashboard-timestamp-failed"]);
  });

  it("publishes the analytics-API composition degraded when dashboard and API CDP totals diverge", async () => {
    // Live 2026-09-09 discrepancy shape: the dashboard reports materially
    // different GBPm totals than the analytics API troves sum to.
    const { result } = await runAdapter("mento", "gbpm-mento", {
      network: mentoNetwork({
        dashboardHtml: dashboardHtmlWithCdpBackings([
          { stablecoin: "GBPm", collateral_token: "USDm", collateral_usd: 774_785.9598798637, debt_usd: 315_700.2296351052, status: "active" },
        ]),
      }),
      // The subject is the dashboard-vs-API gate, not the optional on-chain
      // redemption telemetry.
      params: { redemption: undefined, cdpSystem: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });

    // Policy E4: both sources were readable, so the analytics-API composition
    // still publishes — degraded, carrying both sides' totals and the pct.
    expectWarningEffect(result, "mento-cdp-coherence-diverged", "degraded");
    expectWarnings(result, ["mento-cdp-coherence-diverged"]);
    expect(result.metadata).toMatchObject({
      cdpStablecoin: "GBPm",
      totalCollateralUsd: SAMPLE_CDP_TOTALS.GBPm.collateral_usd,
      totalDebtUsd: SAMPLE_CDP_TOTALS.GBPm.debt_usd,
      details: {
        cdpCoherenceDivergence: {
          dashboardCollateralUsd: 774_785.9598798637,
          dashboardDebtUsd: 315_700.2296351052,
          apiCollateralUsd: SAMPLE_CDP_TOTALS.GBPm.collateral_usd,
          apiDebtUsd: SAMPLE_CDP_TOTALS.GBPm.debt_usd,
        },
      },
    });
    expect(result.slices.length).toBeGreaterThan(0);
  });

  it.each([
    { stablecoin: "JPYm", coinId: "jpym-mento" },
    { stablecoin: "CHFm", coinId: "chfm-mento" },
  ] as const)("accepts $stablecoin when dashboard and API CDP totals agree to 8 decimals", async ({ stablecoin, coinId }) => {
    const { result } = await runAdapter("mento", coinId, {
      network: mentoNetwork({ dashboardHtml: sampleMatchingDashboardHtml(stablecoin) }),
      params: { redemption: undefined, cdpSystem: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });

    const { collateral_usd: collateralUsd, debt_usd: debtUsd } = SAMPLE_CDP_TOTALS[stablecoin];
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      details: { freshnessSource: "same-run-render-clock" },
      cdpStablecoin: stablecoin,
      totalCollateralUsd: collateralUsd,
      totalDebtUsd: debtUsd,
      collateralizationRatio: collateralUsd / debtUsd,
    });
    expectWarnings(result, []);
  });

  it("degrades when the dashboard renames cdp_backings and the coherence gate cannot run", async () => {
    const renamedDashboard = sampleMatchingDashboardHtml("GBPm").replace("cdp_backings", "cdp_backing_rows");

    const { result } = await runAdapter("mento", "gbpm-mento", {
      network: mentoNetwork({ dashboardHtml: renamedDashboard }),
      params: { redemption: undefined, cdpSystem: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });

    // The CDP composition still publishes, but the lost cross-check must be
    // surfaced as degraded — never silently skipped.
    expectWarningEffect(result, "mento-cdp-coherence-unavailable", "degraded");
    expect(result.metadata).toMatchObject({
      cdpStablecoin: "GBPm",
      totalCollateralUsd: SAMPLE_CDP_TOTALS.GBPm.collateral_usd,
    });
  });
});

describe("mento redemption telemetry", () => {
  it("computes broker-pool capacity from the catalog-bound pool and converts a 5 bps spread", async () => {
    const { result, network } = await runAdapter("mento", "brlm-mento", {
      network: mentoNetwork({
        block: { number: 12345, timestamp: CURRENT_DASHBOARD_NOW_SEC - 60 },
        rpc: {
          ...brokerGuardFixture(EXCHANGE_ID_1, BRLM_TOKEN_ADDRESS, USDM_ADDRESS, 1000, CURRENT_DASHBOARD_NOW_SEC - 60),
          [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1, EXCHANGE_ID_2]),
          [poolExchangeKey(EXCHANGE_ID_1)]: encodePoolExchange({
            asset0: BRLM_TOKEN_ADDRESS,
            asset1: USDM_ADDRESS,
            bucket0: 0n,
            bucket1: 1_000n * 10n ** 18n,
            // 5e20 of the 1e24 Fixidity scale = 5 bps.
            spread: 5n * 10n ** 20n,
          }),
          // A pool that matches no configured counter asset is skipped.
          [poolExchangeKey(EXCHANGE_ID_2)]: encodePoolExchange({
            asset0: USDT_ADDRESS,
            asset1: USDC_ADDRESS,
            bucket0: 5_000n * 10n ** 18n,
            bucket1: 0n,
            spread: 10n ** 22n,
          }),
        },
      }),
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });

    const { coin } = resolveAdapterCoin("mento", "brlm-mento");
    const redemption = coin.liveReservesConfig!.params!.redemption! as { sourceUrls: string[] };
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 1_000,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      holderEligibility: "any-holder",
      settlementDelaySec: 0,
      feeBps: 5,
      sourceUrls: redemption.sourceUrls,
    });
    expectWarnings(result, []);
    expect(brokerInventoryCalls(network.rpcCalls)).toEqual([
      MENTO_GET_EXCHANGE_IDS_SELECTOR,
      `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_1.slice(2)}`,
      `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_2.slice(2)}`,
    ]);
    expect(network.rpcCalls.filter(({ selector }) => selector === MENTO_GET_POOL_EXCHANGE_SELECTOR)).toMatchObject([
      { viaMulticall: true },
      { viaMulticall: true },
    ]);
    for (const selector of mentoStateSelectors(network)) {
      expect(selector).toEqual({ blockHash: BLOCK_12345_HASH, requireCanonical: true });
    }
  });

  it.each([
    [BROKER_ORACLE, "medianTimestamp(address)"],
    [BROKER, "getAmountOut(address,bytes32,address,address,uint256)"],
  ])("omits Broker telemetry without erasing composition when %s %s fails", async (contract, signature) => {
    const guards = brokerGuardFixture(EXCHANGE_ID_1, BRLM_TOKEN_ADDRESS, USDM_ADDRESS, 1000, CURRENT_DASHBOARD_NOW_SEC - 60);
    guards[`celo:${contract}:${toFunctionSelector(signature)}`] = null;
    const { result } = await runAdapter("mento", "brlm-mento", {
      network: mentoNetwork({
        block: { number: 12345, timestamp: CURRENT_DASHBOARD_NOW_SEC - 60 },
        rpc: {
          ...guards,
          [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1]),
          [poolExchangeKey(EXCHANGE_ID_1)]: encodePoolExchange({
            asset0: BRLM_TOKEN_ADDRESS, asset1: USDM_ADDRESS,
            bucket0: 1000n * 10n ** 18n, bucket1: 1000n * 10n ** 18n, spread: 5n * 10n ** 20n,
          }),
        },
      }),
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });
    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarningEffect(result, "mento-redemption-telemetry-failed", "degraded");
  });

  it("sums matched counter-asset buckets and takes the max spread as the fee", async () => {
    const { result } = await runAdapter("mento", "brlm-mento", {
      network: mentoNetwork({
        block: { number: 12345, timestamp: CURRENT_DASHBOARD_NOW_SEC - 60 },
        rpc: {
          ...brokerGuardFixture(EXCHANGE_ID_1, BRLM_TOKEN_ADDRESS, USDC_ADDRESS, 1000, CURRENT_DASHBOARD_NOW_SEC - 60),
          ...brokerGuardFixture(EXCHANGE_ID_2, BRLM_TOKEN_ADDRESS, USDT_ADDRESS, 2500, CURRENT_DASHBOARD_NOW_SEC - 60),
          [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1, EXCHANGE_ID_2]),
          [poolExchangeKey(EXCHANGE_ID_1)]: encodePoolExchange({
            asset0: BRLM_TOKEN_ADDRESS,
            asset1: USDC_ADDRESS,
            bucket0: 0n,
            bucket1: 1_000n * 10n ** 18n,
            spread: 5n * 10n ** 20n,
          }),
          [poolExchangeKey(EXCHANGE_ID_2)]: encodePoolExchange({
            asset0: USDT_ADDRESS,
            asset1: BRLM_TOKEN_ADDRESS,
            bucket0: 2_500n * 10n ** 18n,
            bucket1: 0n,
            // 1e22 of the 1e24 Fixidity scale = 100 bps (1%).
            spread: 10n ** 22n,
          }),
        },
      }),
      params: {
        redemption: {
          kind: "broker-pool",
          pools: [
            { selfTokenAddress: BRLM_TOKEN_ADDRESS, counterAsset: { address: USDC_ADDRESS, label: "USDC" } },
            { selfTokenAddress: BRLM_TOKEN_ADDRESS, counterAsset: { address: USDT_ADDRESS, label: "USDT" } },
          ],
          sourceUrls: ["https://docs.mento.org/mento/build-on-mento/smart-contracts/bipoolmanager"],
        },
      },
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 3_500,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      holderEligibility: "any-holder",
      settlementDelaySec: 0,
      feeBps: 100,
      sourceUrls: ["https://docs.mento.org/mento/build-on-mento/smart-contracts/bipoolmanager"],
    });
    expectWarnings(result, []);
  });

  it("completes Broker redemption through PublicNode and discards a reorged shared census", async () => {
    vi.useFakeTimers();
    const startedAt = DASHBOARD_FRAGMENT_TS_SEC * 1000;
    vi.setSystemTime(startedAt - startedAt % 15_000);
    const chainRpcs = buildChainRpcs(undefined, "test-key");
    const [drpc, forno, publicNode] = chainRpcs.get("celo")!.endpoints.map(({ url }) => url);
    let hash = `0x${"11".repeat(32)}`;
    const discoveryCall = `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_1.slice(2)}`;
    const rpc: Record<string, AdapterRpcValue> = {
      ...brokerGuardFixture(EXCHANGE_ID_1, USDM_ADDRESS, USDC_ADDRESS, 1, DASHBOARD_FRAGMENT_TS_SEC),
      ...brokerGuardFixture(EXCHANGE_ID_3, USDM_ADDRESS, USDT_ADDRESS, 2, DASHBOARD_FRAGMENT_TS_SEC),
      [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1, EXCHANGE_ID_2, EXCHANGE_ID_3]),
      [poolExchangeKey(EXCHANGE_ID_1)]: encodePoolExchange({
        asset0: USDM_ADDRESS, asset1: USDC_ADDRESS,
        bucket0: 0n, bucket1: 10n ** 18n, spread: 5n * 10n ** 20n,
      }),
      [poolExchangeKey(EXCHANGE_ID_2)]: null,
      [poolExchangeKey(EXCHANGE_ID_3)]: () => encodePoolExchange({
        asset0: USDT_ADDRESS,
        asset1: USDM_ADDRESS,
        bucket0: 2n * 10n ** 18n,
        bucket1: 0n,
        spread: (hash.startsWith("0x11") ? 1n : 2n) * 10n ** 22n,
      }),
    };
    const network = installAdapterNetwork({
      chains: { celo: publicNode },
      json: { [CATALOG_RESERVE_URL]: SAMPLE_PAYLOAD },
      html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
      block: { number: 12345, timestamp: DASHBOARD_FRAGMENT_TS_SEC },
      rpc: {
        ...rpc,
        "eth_getBlockByNumber:latest": () => ({ hash }),
        "eth_getBlockByNumber:0x3039": () => ({ hash }),
      },
    });
    const ctx: AdapterContext = { chainRpcs, requestCache: new Map() };
    const transport = mockFetch([
      { match: drpc, respond: () => ({ stall: true }) },
      { match: forno, respond: () => ({ stall: true }) },
      { match: () => true, respond: (request) => network.fetchSpy(request) },
    ]);
    const observe = async (id: string, counterAssetAddress: string) => {
      const result = fetchMentoReserves(
        { id } as never,
        brokerPoolConfig(id, [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress }]),
        new AbortController().signal,
        ctx,
      );
      await vi.advanceTimersByTimeAsync(1_500);
      return result;
    };
    const usdc = await observe("cusd-celo", USDC_ADDRESS);
    expect(usdc.metadata?.redemption).toMatchObject({ capacityUsd: 1, feeBps: 5, freshnessKind: "same-run-onchain" });
    const hosts = transport.getHistory().filter(({ method }) => method === "POST").map(({ url }) => new URL(url).hostname);
    expect(hosts.slice(0, 2)).toEqual([new URL(drpc).hostname, new URL(forno).hostname]);
    expect(hosts.slice(2)).toEqual(Array<string>(8).fill(new URL(publicNode).hostname));
    expect(network.rpcCalls.find(({ data }) => data === discoveryCall)).toMatchObject({ viaMulticall: true });
    for (const selector of mentoStateSelectors(network)) {
      expect(selector).toEqual({ blockHash: hash, requireCanonical: true });
    }

    hash = `0x${"22".repeat(32)}`;
    const reorged = await observe("ceur-celo", USDT_ADDRESS);
    expect(reorged.metadata?.redemption).toBeUndefined();
    expect(reorged.warnings).toContainEqual(expect.objectContaining({
      code: "mento-redemption-telemetry-failed", message: expect.stringContaining("observation block hash changed"),
    }));
    expect(brokerInventoryCalls(network.rpcCalls).filter((data) => data === MENTO_GET_EXCHANGE_IDS_SELECTOR)).toHaveLength(1);
    expect([...ctx.requestCache!.keys()].some((key) => key.startsWith("mento-bipool"))).toBe(false);

    const recovered = await observe("ceur-celo", USDT_ADDRESS);
    expect(recovered.metadata?.redemption).toMatchObject({ capacityUsd: 2, feeBps: 200, freshnessKind: "same-run-onchain" });
    expect(brokerInventoryCalls(network.rpcCalls).filter((data) => data === MENTO_GET_EXCHANGE_IDS_SELECTOR)).toHaveLength(2);
  });

  it("withholds Broker capacity when only a different fork can serve the pool census at the same height", async () => {
    const primaryUrl = "https://primary.example/", forkUrl = "https://fork.example/";
    const discoveryData = `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_1.slice(2)}`.slice(2);
    const block = { number: 123, timestamp: DASHBOARD_FRAGMENT_TS_SEC, hash: `0x${"aa".repeat(32)}` };
    const primary = installAdapterNetwork({
      ...mentoNetwork({ dashboardHtml: MENTO_DASHBOARD_HTML_FIXTURE }),
      chains: { celo: primaryUrl }, block,
      rpc: {
        ...brokerGuardFixture(EXCHANGE_ID_1, USDM_ADDRESS, USDC_ADDRESS, 1, DASHBOARD_FRAGMENT_TS_SEC),
        [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1]),
      },
    });
    const fork = installAdapterNetwork({
      chains: { celo: forkUrl }, block: { ...block, hash: `0x${"bb".repeat(32)}` },
      rpc: {
        [poolExchangeKey(EXCHANGE_ID_1)]: encodePoolExchange({
          asset0: USDM_ADDRESS, asset1: USDC_ADDRESS, bucket0: 0n, bucket1: 10n ** 18n, spread: 5n * 10n ** 20n,
        }),
      },
    });
    const primaryRpc = primary.chainRpcs.get("celo")!;
    primaryRpc.endpoints = [primaryRpc.endpoints[0]!, fork.chainRpcs.get("celo")!.endpoints[0]!];
    const unavailable = { id: 1, error: { code: -32001, message: "canonical state unavailable" } };
    const transport = mockFetch([
      { match: primaryUrl, matchBody: discoveryData, body: unavailable },
      { match: forkUrl, matchBody: '"blockHash"', body: unavailable },
      { match: forkUrl, matchBody: discoveryData, respond: (request) => fork.fetchSpy(request) },
      { match: forkUrl, body: unavailable },
      { match: () => true, respond: (request) => primary.fetchSpy(request) },
    ]);
    const result = await fetchMentoReserves({ id: "cusd-celo" } as never,
      brokerPoolConfig("cusd-celo", [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress: USDC_ADDRESS }]),
      new AbortController().signal,
      directCtx(primary, new Map()),
    );
    expect(result.metadata?.redemption).toBeUndefined();
    const discovery = transport.getHistory().filter(({ body }) => body?.includes(discoveryData));
    expect(discovery.map(({ url }) => url)).toEqual([primaryUrl, forkUrl]);
    expect(discovery.every(({ body }) => body?.includes(JSON.stringify({ blockHash: block.hash, requireCanonical: true })))).toBe(true);
  });

  it("retries discovery after a timed-out batch and names the failed phase", async () => {
    vi.useFakeTimers();
    try {
      let exchangeTwoAttempts = 0;
      const network = installAdapterNetwork({
        json: { [CATALOG_RESERVE_URL]: SAMPLE_PAYLOAD },
        html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
        block: { number: 12345, timestamp: DASHBOARD_FRAGMENT_TS_SEC },
        rpc: {
          ...brokerGuardFixture(EXCHANGE_ID_3, USDM_ADDRESS, USDC_ADDRESS, 1, DASHBOARD_FRAGMENT_TS_SEC),
          [exchangeIdsKey]: encodeExchangeIds([EXCHANGE_ID_1, EXCHANGE_ID_2, EXCHANGE_ID_3]),
          [poolExchangeKey(EXCHANGE_ID_1)]: null,
          [poolExchangeKey(EXCHANGE_ID_2)]: () => {
            exchangeTwoAttempts += 1;
            if (exchangeTwoAttempts === 1) {
              return new Promise<never>((_resolve, reject) => {
                setTimeout(() => reject(new Error("broker read stalled")), 8_500);
              });
            }
            return null;
          },
          [poolExchangeKey(EXCHANGE_ID_3)]: encodePoolExchange({
            asset0: USDM_ADDRESS,
            asset1: USDC_ADDRESS,
            bucket0: 0n,
            bucket1: 10n ** 18n,
            spread: 5n * 10n ** 20n,
          }),
        },
      });
      const requestCache = new Map<string, Promise<unknown>>();
      const ctx = directCtx(network, requestCache);
      const config = brokerPoolConfig("cusd-celo", [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress: USDC_ADDRESS }]);

      const firstPromise = fetchMentoReserves(
        { id: "cusd-celo" } as never,
        config,
        new AbortController().signal,
        ctx,
      );
      await vi.advanceTimersByTimeAsync(8_000); // the redemption deadline fires
      await vi.advanceTimersByTimeAsync(1_000); // the stalled RPC read gives up
      const firstResult = await firstPromise;
      const secondResult = await fetchMentoReserves(
        { id: "ceur-celo" } as never,
        config,
        new AbortController().signal,
        ctx,
      );

      expect(firstResult.metadata?.redemption).toBeUndefined();
      expect(firstResult.warnings).toContainEqual(expect.objectContaining({
        code: "mento-redemption-telemetry-failed",
        message: expect.stringContaining("mento-redemption-timeout during broker-pool exchange discovery"),
      }));
      expect(secondResult.metadata?.redemption).toMatchObject({ capacityUsd: 1 });
      expect(brokerInventoryCalls(network.rpcCalls)).toEqual([
        MENTO_GET_EXCHANGE_IDS_SELECTOR,
        `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_1.slice(2)}`,
        `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_2.slice(2)}`,
        `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_1.slice(2)}`,
        `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_2.slice(2)}`,
        `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${EXCHANGE_ID_3.slice(2)}`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails broker-pool telemetry closed when the RPC returns too many exchange ids", async () => {
    const oversizedExchangeIds = Array.from(
      { length: 65 },
      (_, index) => `0x${index.toString(16).padStart(64, "0")}`,
    );
    const { result, network } = await runAdapter("mento", "brlm-mento", {
      network: mentoNetwork({
        rpc: { [exchangeIdsKey]: encodeExchangeIds(oversizedExchangeIds) },
      }),
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });

    expect(result.slices.find((slice) => slice.sourceKey === "mento:reserve:axlusdc"))
      .toMatchObject({ pct: 1, coinId: "usdc-circle", depType: "collateral" });
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    // The cap short-circuits before any per-pool reads.
    expect(network.rpcCalls).toHaveLength(1);
  });

  it("reports a closed FX market as informational, not a degraded reserve read", async () => {
    redemptionOverride.error = new MentoFxMarketClosedError();
    const network = installAdapterNetwork({
      json: { [CATALOG_RESERVE_URL]: SAMPLE_PAYLOAD },
      html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
    });
    const config = brokerPoolConfig("cusd-celo", [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress: USDC_ADDRESS }]);

    const result = await fetchMentoReserves(
      { id: "cusd-celo" } as never,
      config,
      new AbortController().signal,
      directCtx(network, new Map()),
    );

    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-fx-market-closed"]);
    expectWarningEffect(result, "mento-redemption-fx-market-closed", "info");
  });

  it("does not retain a failed exchange-id promise as a successful cache entry", async () => {
    const network = installAdapterNetwork({
      json: { [CATALOG_RESERVE_URL]: SAMPLE_PAYLOAD },
      html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
      rpc: {
        [exchangeIdsKey]: () => {
          throw new Error("rpc down");
        },
      },
    });
    const requestCache = new Map<string, Promise<unknown>>();
    const ctx = directCtx(network, requestCache);
    const config = brokerPoolConfig("cusd-celo", [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress: USDC_ADDRESS }]);

    const first = await fetchMentoReserves(
      { id: "cusd-celo" } as never,
      config,
      new AbortController().signal,
      ctx,
    );
    const callsAfterFirstCoin = network.rpcCalls.length;
    const second = await fetchMentoReserves(
      { id: "ceur-celo" } as never,
      config,
      new AbortController().signal,
      ctx,
    );

    expectWarnings(first, ["mento-redemption-telemetry-failed"]);
    expectWarnings(second, ["mento-redemption-telemetry-failed"]);
    // A rejected load releases single-flight admission; the second coin may retry.
    expect(network.rpcCalls).toHaveLength(callsAfterFirstCoin * 2);
  });

  it("bounds optional redemption telemetry without discarding reserve composition", async () => {
    vi.useFakeTimers();
    try {
      const network = installAdapterNetwork({
        json: { [CATALOG_RESERVE_URL]: SAMPLE_PAYLOAD },
        html: { [MENTO_DASHBOARD_URL]: MENTO_DASHBOARD_HTML_FIXTURE },
        rpc: {
          [exchangeIdsKey]: () => new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error("broker scan stalled")), 8_500);
          }),
        },
      });
      const resultPromise = fetchMentoReserves(
        { id: "cusd-celo" } as never,
        brokerPoolConfig("cusd-celo", [{ selfTokenAddress: USDM_ADDRESS, counterAssetAddress: USDC_ADDRESS }]),
        new AbortController().signal,
        directCtx(network, new Map()),
      );

      await vi.advanceTimersByTimeAsync(8_000); // the redemption deadline fires
      await vi.advanceTimersByTimeAsync(1_000); // the stalled RPC read gives up
      const result = await resultPromise;

      expect(result.metadata?.redemption).toBeUndefined();
      expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when the broker-pool onchain read fails, leaving reserve slices unaffected", async () => {
    const { result, network } = await runAdapter("mento", "brlm-mento", {
      network: mentoNetwork({
        rpc: {
          [exchangeIdsKey]: () => {
            throw new Error("rpc down");
          },
        },
      }),
      nowSec: CURRENT_DASHBOARD_NOW_SEC,
    });

    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    // Fails closed at the census read; no per-pool reads are attempted.
    expect(network.rpcCalls.some(({ data }) => data.startsWith(MENTO_GET_POOL_EXCHANGE_SELECTOR))).toBe(false);
  });

  it("computes GBPm capacity and fee through PublicNode within the redemption deadline", async () => {
    vi.useFakeTimers();
    const { coin } = resolveAdapterCoin("mento", "gbpm-mento");
    const liquity = coin.liveReservesConfig!.params!.redemption! as {
      collateralRegistryAddress: string;
      troveManagerAddress: string;
      activePoolAddress: string;
      tokenAddress: string;
      sourceUrls: string[];
    };

    const chainRpcs = buildChainRpcs(undefined, "test-key");
    const [drpc, forno, publicNode] = chainRpcs.get("celo")!.endpoints.map(({ url }) => url);
    const network = installAdapterNetwork({
      ...mentoNetwork({
        block: { number: 12345, timestamp: OVERRIDE_DASHBOARD_NOW_SEC - 60 },
        dashboardHtml: sampleMatchingDashboardHtml("GBPm"),
        rpc: {
          [`celo:${liquity.activePoolAddress.toLowerCase()}:${LIQUITY_V2_DEBT_SELECTOR}`]: 500n * 10n ** 18n,
          [`celo:${liquity.troveManagerAddress.toLowerCase()}:${LIQUITY_V2_SHUTDOWN_SELECTOR}`]: `0x${"0".repeat(64)}`,
          // 5e15 of the 18-decimal rate scale = 50 bps.
          [`celo:${liquity.collateralRegistryAddress.toLowerCase()}:${LIQUITY_V2_REDEMPTION_RATE_SELECTOR}`]: 5n * 10n ** 15n,
          [`celo:${liquity.tokenAddress.toLowerCase()}:totalSupply()`]: 1_000n * 10n ** 18n,
        },
      }),
      chains: { celo: publicNode },
    });
    const transport = mockFetch([
      { match: drpc, respond: () => ({ stall: true }) },
      { match: forno, respond: () => ({ stall: true }) },
      { match: () => true, respond: (request) => network.fetchSpy(request) },
    ]);
    const pending = runAdapter("mento", "gbpm-mento", {
      network,
      ctx: { chainRpcs },
      params: { cdpSystem: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });
    await vi.advanceTimersByTimeAsync(8_000);
    const { result } = await pending;

    expect(result.metadata?.redemption).toMatchObject({
      capacityRatioOfSupply: 0.5,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      feeBps: 50,
      sourceUrls: liquity.sourceUrls,
    });
    expect(result.slices).toHaveLength(1);
    expectWarnings(result, []);
    const posts = transport.getHistory().filter(({ method }) => method === "POST");
    expect(posts.map(({ url }) => new URL(url).hostname))
      .toEqual([drpc, forno, publicNode, publicNode, publicNode, publicNode, publicNode].map((url) => new URL(url).hostname));
    expect(mentoStateSelectors(network)).toEqual(Array(4).fill({ blockHash: BLOCK_12345_HASH, requireCanonical: true }));
  });

  it("fails closed when the liquity-v2-cr onchain read fails, leaving reserve slices unaffected", async () => {
    const liquity = resolveAdapterCoin("mento", "gbpm-mento").coin.liveReservesConfig!.params!.redemption! as {
      collateralRegistryAddress: string;
      troveManagerAddress: string;
      activePoolAddress: string;
      tokenAddress: string;
    };

    const { result } = await runAdapter("mento", "gbpm-mento", {
      network: mentoNetwork({
        dashboardHtml: sampleMatchingDashboardHtml("GBPm"),
        rpc: {
          [`celo:${liquity.activePoolAddress.toLowerCase()}:${LIQUITY_V2_DEBT_SELECTOR}`]: null,
          [`celo:${liquity.troveManagerAddress.toLowerCase()}:${LIQUITY_V2_SHUTDOWN_SELECTOR}`]: null,
          [`celo:${liquity.collateralRegistryAddress.toLowerCase()}:${LIQUITY_V2_REDEMPTION_RATE_SELECTOR}`]: null,
          [`celo:${liquity.tokenAddress.toLowerCase()}:totalSupply()`]: null,
        },
      }),
      params: { cdpSystem: undefined },
      nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });

    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
  });

});


describe("GBPm whole-system accounting", () => {
  const system = gbpmSource.liveReservesConfig.params.cdpSystem;
  const gbpmTroves = [
    { stablecoin: "GBPm", status: "active", collateral_token: "USDm", collateral_amount: "100", collateral_usd: 100, debt_amount: "20", debt_usd: 27 },
    { stablecoin: "GBPm", status: "active", collateral_token: "USDm", collateral_amount: "50", collateral_usd: 50, debt_amount: "10", debt_usd: 13.5 },
  ];
  function network(rpc: Record<string, AdapterRpcValue> = {}): AdapterNetworkSpec {
    return {
      ...mentoNetwork({
        reserveJson: { cdp_troves: { troves: gbpmTroves } },
        dashboardHtml: dashboardHtmlWithCdpBackings([{ stablecoin: "GBPm", collateral_usd: 800, debt_usd: 337.5 }]),
      }),
      block: { number: 12345, timestamp: OVERRIDE_DASHBOARD_TS_SEC + 10 },
      rpc: {
        [`${system.activePoolAddress}:getCollBalance()`]: 700n * 10n ** 18n,
        [`${system.defaultPoolAddress}:getCollBalance()`]: 100n * 10n ** 18n,
        [`${system.activePoolAddress}:getBoldDebt()`]: 200n * 10n ** 18n,
        [`${system.defaultPoolAddress}:getBoldDebt()`]: 50n * 10n ** 18n,
        "collToken()": `0x${"0".repeat(24)}${USDM_ADDRESS.slice(2)}`,
        ...rpc,
      },
    };
  }
  const params = { cdpStablecoin: "GBPm", cdpSystem: system, redemption: undefined };

  it("uses both pools at one block and preserves GBP/USD conversion instead of treasury totals", async () => {
    const observed = await runAdapter("mento", "gbpm-mento", {
      network: network(), params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    });
    expectWarnings(observed.result, []);
    expect(observed.result.metadata).toMatchObject({
      totalCollateralUsd: 800, totalDebtUsd: 337.5, collateralizationRatio: 800 / 337.5,
      sourceTimestamp: OVERRIDE_DASHBOARD_TS_SEC,
      details: { totalDebtNative: 250, debtFxUsd: 1.35, cdpScope: "active-pool-plus-default-pool", treasuryTroveCount: 2 },
    });
    expect(observed.result.metadata?.cdpActiveTroves).toBeUndefined();
    expect(observed.result.slices).toMatchObject([{ pct: 100, coinId: "cusd-celo" }]);
    const reads = observed.network.rpcCalls.filter((call) => call.method === "eth_call");
    expect(reads.length).toBeGreaterThanOrEqual(6);
    expect(mentoStateSelectors(observed.network)).toEqual([{ blockHash: BLOCK_12345_HASH, requireCanonical: true }]);
  });

  it("accepts an empty DefaultPool and retains the older chain observation clock", async () => {
    const input = network({
      [`${system.defaultPoolAddress}:getCollBalance()`]: 0n,
      [`${system.defaultPoolAddress}:getBoldDebt()`]: 0n,
    });
    input.block = { number: 12345, timestamp: OVERRIDE_DASHBOARD_TS_SEC - 30 };
    input.html = { [MENTO_DASHBOARD_URL]: dashboardHtmlWithCdpBackings([{ stablecoin: "GBPm", collateral_usd: 700, debt_usd: 270 }]) };
    const { result } = await runAdapter("mento", "gbpm-mento", { network: input, params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC });
    expectWarnings(result, []);
    expect(result.metadata).toMatchObject({ totalCollateralUsd: 700, totalDebtUsd: 270, sourceTimestamp: OVERRIDE_DASHBOARD_TS_SEC - 30 });
  });

  it("fails closed when the FX source clock is unavailable", async () => {
    const input = network();
    input.html = { [MENTO_DASHBOARD_URL]: "<html>No reserve clock</html>" };
    await expect(runAdapter("mento", "gbpm-mento", { network: input, params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC }))
      .rejects.toThrow("missing CDP FX source timestamp");
  });

  it.each([
    ["default pool read fails", { [`${system.defaultPoolAddress}:getBoldDebt()`]: null }],
    ["collateral identity changes", { "collToken()": `0x${"0".repeat(24)}${USDC_ADDRESS.slice(2)}` }],
  ])("fails closed when %s", async (_label, rpc) => {
    await expect(runAdapter("mento", "gbpm-mento", {
      network: network(rpc), params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    })).rejects.toThrow("accounting or collateral identity mismatch");
  });

  it.each([0, -1, 30, null])("rejects invalid or inconsistent FX conversion %s", async (debtUsd) => {
    const input = network();
    input.json = { [CATALOG_RESERVE_URL]: { cdp_troves: { troves: [gbpmTroves[0], { ...gbpmTroves[1], debt_usd: debtUsd }] } } };
    await expect(runAdapter("mento", "gbpm-mento", {
      network: input, params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC,
    })).rejects.toThrow(/conversion/);
  });

  it("still degrades a material disagreement with whole-system dashboard totals", async () => {
    const input = network();
    input.html = { [MENTO_DASHBOARD_URL]: dashboardHtmlWithCdpBackings([{ stablecoin: "GBPm", collateral_usd: 1600, debt_usd: 337.5 }]) };
    const { result } = await runAdapter("mento", "gbpm-mento", { network: input, params, nowSec: OVERRIDE_DASHBOARD_NOW_SEC });
    expectWarningEffect(result, "mento-cdp-coherence-diverged", "degraded");
    expect(result.metadata?.totalCollateralUsd).toBe(800);
  });
});
