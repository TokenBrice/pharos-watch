import { readGzipJsonFixture, readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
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
  adapterFixture,
  brokerGuardFixture,
  brokerInventoryCalls,
  BROKER,
  BROKER_FEED,
  BROKER_ORACLE,
  BROKER_PRICING_MODULE,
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

function fixtureNetwork(
  rejectedIdentities: string[],
  identities?: Array<{ url: string; identity: string; referer: string | null }>,
) {
  const respond = <T>(url: string, ok: T) =>
    (request: Request): T | { status: number; body: string } => {
      const identity = request.headers.get("origin") !== null ? "browser" : "neutral";
      identities?.push({ url, identity, referer: request.headers.get("referer") });
      if (rejectedIdentities.includes(`${url}:${identity}`)) {
        return { status: identity === "browser" ? 401 : 403, body: "denied" };
      }
      return ok;
    };
  const fpmm = "celo:0x462fe04b4fd719cbd04c0310365d421d02aaa19e";
  const usdm = "celo:0x765de816845861e75a25fca122bb6898b8b1282a";
  const usdc = "celo:0xceba9300f2b948710d2653dd7b07f33a8b32118c";
  return {
    rpc: Object.fromEntries([
      ...["0x0902f1ac", "0x0dfe1681", "0x6391f7db", "0x704ce43e", "0xb0e21e8a", "0xd21220a7", "0xf140a35a"].map((s) => [`${fpmm}:${s}`, null]),
      ...[usdm, usdc].flatMap((t) => ["0x313ce567", "0x70a08231"].map((s) => [`${t}:${s}`, null])),
    ]),
    json: { [RESERVE_URL]: respond(RESERVE_URL, samplePayload()) },
    html: { [DASHBOARD_URL]: respond(DASHBOARD_URL, FRAGMENT_HTML) },
  };
}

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

const samplePayload = () => ({
  ...structuredClone(RAW_SAMPLE_PAYLOAD),
  collateral: {
    assets: RAW_SAMPLE_PAYLOAD.collateral.assets.map((asset) => ({
      ...asset,
      ...(asset.symbol === "USDT0" ? { chain: "monad" } : {}),
      ...(["axlUSDC", "axlEUROC"].includes(asset.symbol) ? { chain: "celo" } : {}),
    })),
  },
});

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const CURRENT_DASHBOARD_HTML = readGzipTextFixture(new URL("./fixtures/mento-reserve-composition.html.gz", import.meta.url));
// Refreshes move the capture clock and payload together.
const CAPTURED_AT =
  /<!--\s*captured-at:\s*(\d{4}-\d{2}-\d{2}T[\d:]+Z)\s*-->/.exec(CURRENT_DASHBOARD_HTML)?.[1] ?? "";
const CAPTURE_NOW =
  Math.floor(Date.parse(CAPTURED_AT) / 1000) + 5 * 60 * 60;
/** A dashboard payload more than 3 days behind its own capture is a stale-upstream regression. */
const MAX_LAG_SEC = 3 * 24 * 60 * 60;

// Real catalog endpoints for the mento adapter's two HTTP sources.
const RESERVE_URL = "https://mento-analytics-api-12390052758.us-central1.run.app/api/v2/reserve";
const DASHBOARD_URL = "https://reserve.mento.org/";

const USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const USDC = "0xceba9300f2b948710d2653dd7b07f33a8b32118c";
const USDT = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const BRLM = "0xe8537a3d056da446677b9e9d6c5db704eaab4787";
const POOL_A = `0x${"11".repeat(32)}`;
const POOL_B = `0x${"22".repeat(32)}`;
const POOL_C = `0x${"33".repeat(32)}`;
// The Mento fork's Liquity v2 selectors (see mento-redemption.ts).
const LIQUITY_V2_DEBT_SELECTOR = "0x45507998"; // getBoldDebt()
const LIQUITY_V2_SHUTDOWN_SELECTOR = "0x58569081"; // shutdownTime()
const LIQUITY_V2_REDEMPTION_RATE_SELECTOR = "0xc52861f2"; // getRedemptionRateWithDecay()
const BLOCK_12345_HASH = `0x${"3039".padStart(64, "0")}`;

function encodeExchangeIds(ids: string[]): `0x${string}` {
  return encodeAbiParameters([{ type: "bytes32[]" }], [ids as `0x${string}`[]]) as `0x${string}`;
}

// Whole-token buckets and basis points on the 1e24 Fixidity scale.
function pool(asset0: string, asset1: string, bucket0: bigint, bucket1: bigint, bps = 5n) {
  return encodeAbiParameters(MENTO_POOL_EXCHANGE_ABI_PARAMETERS, [{
    asset0: asset0 as `0x${string}`,
    asset1: asset1 as `0x${string}`,
    pricingModule: BROKER_PRICING_MODULE,
    bucket0: bucket0 * 10n ** 18n,
    bucket1: bucket1 * 10n ** 18n,
    lastBucketUpdate: 0n,
    config: { spread: bps * 10n ** 20n, referenceRateFeedID: BROKER_FEED, referenceRateResetFrequency: 360n, minimumReports: 1n, stablePoolResetSize: 100n * 10n ** 18n },
  }]) as `0x${string}`;
}

const BIPOOL_MANAGER = MENTO_BIPOOL_MANAGER_ADDRESS.toLowerCase();
const rpcKey = (calldata: string) => `celo:${BIPOOL_MANAGER}:${calldata}`;
const exchangeIdsKey = rpcKey(MENTO_GET_EXCHANGE_IDS_SELECTOR);
const poolCall = (id: string) => `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${id.slice(2)}`;
const poolKey = (id: string) => rpcKey(poolCall(id));

// The historical header-fallback cases use this fragment for their verified clock.
const FRAGMENT_HTML = String.raw`troves\":[{}],\"timestamp\":\"2026-05-11T23:21:16.007Z\"},\"dataUpdateCount\":1`;
const FRAGMENT_TS = Math.floor(Date.parse("2026-05-11T23:21:16.007Z") / 1000);

// Escaped cdp_backings with the 2026-05-17T13:46:16.506Z replay clock.
function cdpHtml(backings: Array<Record<string, unknown>>): string {
  const backingsJson = JSON.stringify(backings).replaceAll('"', '\\"');
  return `cdp_backings\\":${backingsJson},\\"dataUpdateCount\\":1,\\"dataUpdatedAt\\":1779025576506`;
}
const CDP_TS = 1_779_025_576;
const CDP_NOW = CDP_TS + 120;

// Dashboard totals matching the analytics troves for the coherence gate.
const CDP_TOTALS: Record<string, { collateral_usd: number; debt_usd: number }> = {
  GBPm: { collateral_usd: 213_427.5, debt_usd: 102_821.25 },
  JPYm: { collateral_usd: 171_960.48, debt_usd: 105_336.2 },
  CHFm: { collateral_usd: 143_361.85, debt_usd: 90_307.02 },
};

function matchingHtml(stablecoin: keyof typeof CDP_TOTALS): string {
  return cdpHtml([{ stablecoin, collateral_token: "USDm",...CDP_TOTALS[stablecoin], status: "active" }]);
}

function mentoNetwork({
  reserveJson = samplePayload(), dashboardHtml = CURRENT_DASHBOARD_HTML, ...options
}: Pick<AdapterNetworkSpec, "rpc" | "block"> & { reserveJson?: unknown; dashboardHtml?: string } = {}): AdapterNetworkSpec {
  return { json: { [RESERVE_URL]: reserveJson }, html: { [DASHBOARD_URL]: dashboardHtml }, ...options };
}

function brokerConfig(id = "cusd-celo", address = USDC): LiveReservesConfig {
  const { config } = resolveAdapterCoin("mento", id);
  const pools = [{ selfTokenAddress: USDM, counterAsset: { address } }];
  return { ...config, params: { redemption: { kind: "broker-pool", pools } } };
}

function brokerReader(network: AdapterNetwork) {
  const ctx = { chainRpcs: network.chainRpcs, requestCache: new Map() };
  const config = brokerConfig();
  return (id = "cusd-celo") => fetchMentoReserves({ id } as never, config, new AbortController().signal, ctx);
}

function fragmentNetwork(options: AdapterNetworkSpec = {}) {
  return installAdapterNetwork({ ...mentoNetwork({ dashboardHtml: FRAGMENT_HTML }), ...options });
}

function publicNodeFallback(spec: AdapterNetworkSpec) {
  const chainRpcs = buildChainRpcs(undefined, "test-key");
  const [drpc, forno, publicNode] = chainRpcs.get("celo")!.endpoints.map(({ url }) => url);
  const network = installAdapterNetwork({ ...spec, chains: { celo: publicNode } });
  const transport = mockFetch([
    { match: drpc, respond: () => ({ stall: true }) },
    { match: forno, respond: () => ({ stall: true }) },
    { match: () => true, respond: (request) => network.fetchSpy(request) },
  ]);
  return { chainRpcs, drpc, forno, publicNode, network, transport };
}

function runCdp(coinId: string, dashboardHtml: string, params: Record<string, unknown> = { redemption: undefined, cdpSystem: undefined }) {
  return runAdapter("mento", coinId, { network: mentoNetwork({ dashboardHtml }), params, nowSec: CDP_NOW });
}

function runJpyRow(row: Record<string, unknown>) {
  return runCdp("jpym-mento", cdpHtml([{ stablecoin: "JPYm", ...CDP_TOTALS.JPYm }, row]), { redemption: undefined });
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
  const asset = (symbol: string, chain: string | undefined, percentage: number, address?: string) =>
    ({ symbol, chain, ...(address ? { address } : {}), percentage });
  const compose = (...assets: ReturnType<typeof asset>[]) => adaptMentoReserveComposition({ collateral: { assets } });

  it("retains measured bridge shares separately from native issuer holdings", () => {
    const captured = readGzipJsonFixture<{ payload: unknown }>(join(FIXTURES_DIR, "mento-reserve-2026-09-30.json.gz"));
    const result = adaptMentoReserveComposition(captured.payload);
    const bridged = result.slices.filter((slice) => slice.intermediary);
    expect(bridged.map((s) => [s.coinId, s.pct])).toEqual([["eurc-circle", 1.373366633011464], ["usdt-tether", 1.111004752080174], ["usdc-circle", 1.1069622264377186]]);
    expect(bridged.every((s) => s.depType === "collateral")).toBe(true);
    expect(result.slices.find((s) => s.coinId === "usdc-circle" && !s.intermediary)!.pct).toBeCloseTo(2.692386446060812, 12);
  });

  it.each([undefined])("withholds USDT0 without a reviewed chain (%s)", (chain) => {
    const result = compose(asset("USDT0", chain, 10), asset("USDT0", "monad", 10), asset("USDC", "ethereum", 80));
    expect(result.slices.filter((s) => s.coinId === "usdt-tether").reduce((sum, s) => sum + s.pct, 0)).toBe(10);
    expect(result.slices.find((s) => s.name === "USDT0")?.coinId).toBeUndefined();
    expect(result.warnings?.some((w) => w.code === "unverified-mento-representation")).toBe(true);
  });

  it("maps Celo and Ethereum sfrxUSD separately and withholds unverified representations", () => {
    const result = compose(
      asset("AUSD", "ethereum", 60), asset("sfrxUSD", "celo", 20), asset("sfrxUSD", "ethereum", 6),
      asset("sfrxUSD", "ethereum", 4, "0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6"),
      asset("sfrxUSD", "base", 5), asset("sfrxUSD", "ethereum", 5, "0x00000000fD8C4B8A413A06821456801295921a71"),
    );
    expect(result.slices.find((s) => s.sourceKey === "mento:reserve:sfrxusd")).toMatchObject({
      pct: 20, risk: "medium", coinId: "sfrxusd-frax", depType: "collateral",
      intermediary: { kind: "bridge", chain: "celo", contract: "0x00000000fD8C4B8A413A06821456801295921a71", verified: true },
    });
    const native = result.slices.find((s) => s.sourceKey === "mento:reserve:sfrxusd-ethereum");
    expect(native).toMatchObject({ pct: 4, risk: "medium", coinId: "sfrxusd-frax", depType: "collateral" });
    expect(native?.intermediary).toBeUndefined();
    const unverified = result.slices.filter((s) => s.name === "sfrxUSD");
    expect(unverified).toMatchObject([{ pct: 11 }, { pct: 5 }]);
    expect(unverified.every((s) => !s.coinId)).toBe(true);
    expect(result.warnings?.filter((w) => w.code === "unverified-mento-representation")).toHaveLength(3);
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
      json: { [RESERVE_URL]: { collateral: { assets: [
        asset("USDC", "ethereum", 70), asset("CELO", "celo", 29),
        { ...asset("sfrxUSD", "ethereum", 1), balance: "3.17815096513e-7", sources: [{ type: "wallet", identifier: wallet }] },
      ] } } },
      html: { [DASHBOARD_URL]: FRAGMENT_HTML },
      rpc: { [`ethereum:${token}:${encodeBalanceOfCallData(wallet)}`]: onchain },
    });
    const ctx = { chainRpcs: network.chainRpcs, requestCache: new Map<string, Promise<unknown>>() };
    const signal = new AbortController().signal;
    const results = await Promise.all(["cusd-celo", "ceur-celo"].map((id) => {
      const { coin, config } = resolveAdapterCoin("mento", id);
      return fetchMentoReserves(coin, { ...config, params: { ...config.params, redemption: undefined } }, signal, ctx);
    }));
    for (const result of results) {
      if (linked) {
        expect(result.slices).toContainEqual(expect.objectContaining({ sourceKey: "mento:reserve:sfrxusd-ethereum", coinId: "sfrxusd-frax", pct: 1 }));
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
    expect(extractMentoDashboardTimestamp(FRAGMENT_HTML)).toBe(FRAGMENT_TS);
  });

  it("extracts the current cdp_backings dashboard timestamp with deeper escaped quotes", () => {
    expect(Number.isNaN(Date.parse(CAPTURED_AT))).toBe(false);
    const capturedAtSec = Math.floor(Date.parse(CAPTURED_AT) / 1000);
    const ts = extractMentoDashboardTimestamp(CURRENT_DASHBOARD_HTML);
    expect(ts).toEqual(expect.any(Number));
    expect(Number.isSafeInteger(ts)).toBe(true);
    expect(ts).toBeLessThanOrEqual(capturedAtSec + 3_600);
    expect(ts).toBeGreaterThan(capturedAtSec - MAX_LAG_SEC);
  });

  it("ignores unrelated timestamps that appear outside the troves/dataUpdateCount anchor window", () => {
    const html = `${String.raw`buildManifest\":{\"timestamp\":\"2099-01-01T00:00:00.000Z\"},\"polyfillFiles\":[]`}${"x".repeat(1024)}${FRAGMENT_HTML}`;
    expect(extractMentoDashboardTimestamp(html)).toBe(FRAGMENT_TS);
  });

  it("returns null when only a bare timestamp appears without troves/dataUpdateCount anchors", () => {
    expect(extractMentoDashboardTimestamp('<script>window.__data={\\"timestamp\\":\\"2026-05-01T12:00:00.000Z\\",\\"foo\\":1}</script>')).toBeNull();
  });

  const reserveMix = (percentages: Record<string, number>) =>
    adaptMentoReserveComposition({ collateral: { assets: Object.entries(percentages).map(([symbol, percentage]) => ({ symbol, percentage })) } });

  it("emits a structural integrity warning when fewer than 3 reserve entries are parsed", () => {
    expect(reserveMix({ USDC: 80, WETH: 20 }).warnings!.some((w) => w.code === "mento-low-entry-count")).toBe(true);
  });

  it("rejects reserve payloads whose percentages do not cover the full reserve mix", () => {
    expect(() => reserveMix({ USDC: 10, WETH: 5, CELO: 3 })).toThrow("sum to 18.0%");
  });

  it.each([
    ["throws on missing collateral assets", () => ({})],
    ["throws when collateral assets contain no usable entries", () => ({ collateral: { assets: [{ symbol: 123, percentage: "40" }] } })],
  ] as const)("%s", (_, payload) => { expect(() => parseMentoReserveComposition(payload())).toThrow("layout-changed"); });

  it("parses active CDP troves for a requested Mento stablecoin", () => {
    const gbp = { stablecoin: "GBPm", collateralToken: "USDm" };
    expect(parseMentoCdpComposition(samplePayload(), "GBPm")).toEqual([
      { ...gbp, collateralUsd: 173_427.5, debtUsd: 82_821.25, ratio: 2.09 },
      { ...gbp, collateralUsd: 40_000, debtUsd: 20_000, ratio: 2 },
    ]);
  });

  const jpyTrove = () => ({ stablecoin: "JPYm", status: "active", collateral_token: "USDm", collateral_usd: 200, debt_usd: 100 });

  it.each([
    { collateral_usd: undefined }, { collateral_usd: -1 }, { collateral_usd: 0 },
    { debt_usd: "900" }, { debt_usd: null }, { collateral_token: undefined },
    { collateral_token: "" }, { status: undefined }, { status: 1 },
  ])("rejects malformed relevant CDP rows rather than publishing a readable subset: %j", (invalid) => {
    const valid = jpyTrove();
    expect(() => adaptMentoCdpComposition({ cdp_troves: { troves: [valid, { ...valid, collateral_usd: 800, debt_usd: 900, ...invalid }] } }, "JPYm")).toThrow(/mento: invalid/);
  });

  it("ignores malformed amounts in explicitly inactive and unrelated-currency CDP rows", () => {
    const result = adaptMentoCdpComposition({ cdp_troves: { troves: [
      jpyTrove(),
      { stablecoin: "JPYm", status: "closed", collateral_usd: "unavailable" },
      { stablecoin: "CHFm", status: null, debt_usd: "unavailable" },
    ] } }, "JPYm");
    expect(result.slices).toMatchObject([{ coinId: "cusd-celo", pct: 100 }]);
    expect(result.metadata).toMatchObject({ cdpActiveTroves: 1, totalCollateralUsd: 200, totalDebtUsd: 100, collateralizationRatio: 2 });
  });

  it.each([{ collateral_usd: "800" }, { debt_usd: undefined }, { collateral_usd: -1 }])(
    "rejects malformed relevant dashboard backing rows even beside valid totals: %j",
    async (invalid) => {
      await expect(runJpyRow({ stablecoin: "JPYm", collateral_usd: 800, debt_usd: 900, ...invalid })).rejects.toThrow("dashboard CDP backing amounts");
    },
  );

  it("ignores malformed dashboard rows outside the requested currency", async () => {
    const { result } = await runJpyRow({ stablecoin: "CHFm", collateral_usd: "unavailable" });
    expect(result.metadata?.totalCollateralUsd).toBe(171_960.48);
    expectWarnings(result, []);
  });

  it("maps CDP troves into USDm reserve slices and collateralization metadata", () => {
    const result = adaptMentoCdpComposition(samplePayload(), "GBPm");
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      cdpStablecoin: "GBPm", cdpActiveTroves: 2, totalCollateralUsd: 213_427.5,
      totalDebtUsd: 102_821.25, collateralizationRatio: 213_427.5 / 102_821.25, freshnessMode: "unverified",
    });
  });

  it("stamps CDP composition with verified dashboard freshness when available", () => {
    expect(adaptMentoCdpComposition(samplePayload(), "GBPm", FRAGMENT_TS).metadata).toMatchObject({
      freshnessMode: "verified", sourceTimestamp: FRAGMENT_TS, details: { freshnessSource: "same-run-render-clock" },
    });
  });

  it("annotates freshness as explicitly unverified with reason metadata", () => {
    expect(adaptMentoReserveComposition(samplePayload()).metadata).toMatchObject({
      freshnessMode: "unverified", details: { freshnessSource: "mento-analytics-api" }, stableReservePct: 81,
    });
  });

  it("emits an unknown-asset warning for symbols not in TOKEN_CONFIG", () => {
    expect(reserveMix({ USDC: 50, WETH: 30, NEW_TOKEN: 10, CELO: 10 }).warnings!.some((w) => w.code === "unknown-asset" && w.message.includes("NEW_TOKEN"))).toBe(true);
  });

  it("retains a raw percentage census deviation without changing unrounded positive dust", () => {
    const result = compose(asset("USDC", "ethereum", 99.49), asset("CELO", "celo", 0.01));
    expect(result.metadata?.diag?.rawSumDeviation).toBeCloseTo(0.5, 12);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBe(99.5);
    expect(result.slices.some((slice) => slice.pct === 0.01)).toBe(true);
  });

  const runCusd = adapterFixture("mento", "cusd-celo");

  it("fetches the catalog-bound reserve composition and dashboard clock through the harness", async () => {
    const { result } = await runCusd(mentoNetwork(), { params: { redemption: undefined }, nowSec: CAPTURE_NOW });
    expect(result.metadata).toMatchObject({ freshnessMode: "verified", details: { freshnessSource: "same-run-render-clock" }, stableReservePct: 81 });
    expect(result.metadata?.sourceTimestamp).toEqual(expect.any(Number));
    expectWarnings(result, []);
  });

  it.each([
    { reserveFails: false, dashboardFails: false },
    { reserveFails: true, dashboardFails: false },
    { reserveFails: false, dashboardFails: true },
  ])("uses observed HTTP header fallback: $reserveFails / $dashboardFails", async ({ reserveFails, dashboardFails }) => {
    const rejectedIdentities = [...(reserveFails ? [`${RESERVE_URL}:browser`] : []), ...(dashboardFails ? [`${DASHBOARD_URL}:browser`] : [])];
    const identities: Array<{ url: string; identity: string; referer: string | null }> = [];
    const { result } = await runCusd(fixtureNetwork(rejectedIdentities, identities), { nowSec: FRAGMENT_TS + 120 });
    expect(result.metadata).toMatchObject({ freshnessMode: "verified", sourceTimestamp: FRAGMENT_TS });
    for (const [url, fallback] of [[RESERVE_URL, reserveFails], [DASHBOARD_URL, dashboardFails]] as const) {
      expect(identities.filter((r) => r.url === url).map(({ identity }) => identity)).toEqual(fallback ? ["browser", "neutral"] : ["browser"]);
    }
    expect(identities.filter(({ identity }) => identity === "browser").map(({ referer }) => referer)).toEqual([DASHBOARD_URL, DASHBOARD_URL]);
  });

  it("retains both failed HTTP causes for reserve JSON", async () => {
    const caught = await runCusd(fixtureNetwork([`${RESERVE_URL}:browser`, `${RESERVE_URL}:neutral`]), { nowSec: FRAGMENT_TS + 120 }).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(Error);
    for (const cause of ["HTTP 401", "HTTP 403", RESERVE_URL]) expect((caught as Error).message).toContain(cause);
  });

  it("degrades freshness when both dashboard identities fail", async () => {
    const { result } = await runCusd(fixtureNetwork([`${DASHBOARD_URL}:browser`, `${DASHBOARD_URL}:neutral`]), { params: { redemption: undefined }, nowSec: FRAGMENT_TS + 120 });
    expect(result.metadata).toMatchObject({ freshnessMode: "unverified", details: { freshnessSource: "mento-analytics-api" } });
    expectWarnings(result, ["mento-dashboard-timestamp-failed"]);
  });

  it("publishes the analytics-API composition degraded when dashboard and API CDP totals diverge", async () => {
    const { result } = await runCdp("gbpm-mento", cdpHtml([
      { stablecoin: "GBPm", collateral_token: "USDm", collateral_usd: 774_785.9598798637, debt_usd: 315_700.2296351052, status: "active" },
    ]));
    expectWarningEffect(result, "mento-cdp-coherence-diverged", "degraded");
    expectWarnings(result, ["mento-cdp-coherence-diverged"]);
    expect(result.metadata).toMatchObject({
      cdpStablecoin: "GBPm", totalCollateralUsd: CDP_TOTALS.GBPm.collateral_usd, totalDebtUsd: CDP_TOTALS.GBPm.debt_usd,
      details: { cdpCoherenceDivergence: { dashboardCollateralUsd: 774_785.9598798637, dashboardDebtUsd: 315_700.2296351052, apiCollateralUsd: CDP_TOTALS.GBPm.collateral_usd, apiDebtUsd: CDP_TOTALS.GBPm.debt_usd } },
    });
    expect(result.slices.length).toBeGreaterThan(0);
  });

  it.each([{ stablecoin: "JPYm", coinId: "jpym-mento" }, { stablecoin: "CHFm", coinId: "chfm-mento" }] as const)(
    "accepts $stablecoin when dashboard and API CDP totals agree to 8 decimals", async ({ stablecoin, coinId }) => {
    const { result } = await runCdp(coinId, matchingHtml(stablecoin));
    const { collateral_usd: collateralUsd, debt_usd: debtUsd } = CDP_TOTALS[stablecoin];
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified", details: { freshnessSource: "same-run-render-clock" },
      cdpStablecoin: stablecoin, totalCollateralUsd: collateralUsd, totalDebtUsd: debtUsd, collateralizationRatio: collateralUsd / debtUsd,
    });
    expectWarnings(result, []);
  });

  it("degrades when the dashboard renames cdp_backings and the coherence gate cannot run", async () => {
    const { result } = await runCdp("gbpm-mento", matchingHtml("GBPm").replace("cdp_backings", "cdp_backing_rows"));
    expectWarningEffect(result, "mento-cdp-coherence-unavailable", "degraded");
    expect(result.metadata).toMatchObject({ cdpStablecoin: "GBPm", totalCollateralUsd: CDP_TOTALS.GBPm.collateral_usd });
  });
});

describe("mento redemption telemetry", () => {
  const blockTime = CAPTURE_NOW - 60;
  const brlGuard = (id: string, counter: string, amount: number) =>
    brokerGuardFixture(id, BRLM, counter, amount, blockTime);
  const runBrlPools = (rpc: Record<string, AdapterRpcValue>, params?: Record<string, unknown>) =>
    runAdapter("mento", "brlm-mento", { network: mentoNetwork({ block: { number: 12345, timestamp: blockTime }, rpc }), params, nowSec: CAPTURE_NOW });
  const runBrlCensus = (ids: AdapterRpcValue) => runAdapter("mento", "brlm-mento", { network: mentoNetwork({ rpc: { [exchangeIdsKey]: ids } }), nowSec: CAPTURE_NOW });
  const stall = (message: string) => new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(message)), 8_500);
  });
  async function expireRead() {
    await vi.advanceTimersByTimeAsync(8_000); // redemption deadline
    await vi.advanceTimersByTimeAsync(1_000); // stalled RPC gives up
  }
  const rpcDown = () => { throw new Error("rpc down"); };
  const openBroker = (capacityUsd: number, feeBps: number, sourceUrls: string[]) => ({
    capacityUsd, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain",
    routeStatus: "open", routeStatusSource: "onchain", holderEligibility: "any-holder",
    settlementDelaySec: 0, feeBps, sourceUrls,
  });

  it("computes broker-pool capacity from the catalog-bound pool and converts a 5 bps spread", async () => {
    const { result, network } = await runBrlPools({
      ...brlGuard(POOL_A, USDM, 1000),
      [exchangeIdsKey]: encodeExchangeIds([POOL_A, POOL_B]),
      [poolKey(POOL_A)]: pool(BRLM, USDM, 0n, 1000n),
      // A pool that matches no configured counter asset is skipped.
      [poolKey(POOL_B)]: pool(USDT, USDC, 5000n, 0n, 100n),
    });

    const { coin } = resolveAdapterCoin("mento", "brlm-mento");
    const redemption = coin.liveReservesConfig!.params!.redemption! as { sourceUrls: string[] };
    expect(result.metadata?.redemption).toMatchObject(openBroker(1_000, 5, redemption.sourceUrls));
    expectWarnings(result, []);
    expect(brokerInventoryCalls(network.rpcCalls)).toEqual([MENTO_GET_EXCHANGE_IDS_SELECTOR, poolCall(POOL_A), poolCall(POOL_B)]);
    expect(network.rpcCalls.filter(({ selector }) => selector === MENTO_GET_POOL_EXCHANGE_SELECTOR)).toMatchObject([{ viaMulticall: true }, { viaMulticall: true }]);
    for (const selector of mentoStateSelectors(network)) {
      expect(selector).toEqual({ blockHash: BLOCK_12345_HASH, requireCanonical: true });
    }
  });

  it.each([
    [BROKER_ORACLE, "medianTimestamp(address)"],
    [BROKER, "getAmountOut(address,bytes32,address,address,uint256)"],
  ])("omits Broker telemetry without erasing composition when %s %s fails", async (contract, signature) => {
    const { result } = await runBrlPools({
      ...brlGuard(POOL_A, USDM, 1000),
      [`celo:${contract}:${toFunctionSelector(signature)}`]: null,
      [exchangeIdsKey]: encodeExchangeIds([POOL_A]),
      [poolKey(POOL_A)]: pool(BRLM, USDM, 1000n, 1000n),
    });
    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarningEffect(result, "mento-redemption-telemetry-failed", "degraded");
  });

  it("vetoes a hold on a foreign Broker", async () => {
    const { result } = await runBrlPools({
      ...brlGuard(POOL_A, USDM, 1000), [exchangeIdsKey]: encodeExchangeIds([POOL_A]),
      [poolKey(POOL_A)]: pool(BRLM, USDM, 1000n, 1000n),
      [`celo:${BRLM}:${toFunctionSelector("broker()")}`]: `0x${"0".repeat(64)}`,
    });
    expect(result.redemptionHoldBlocked).toBe(true);
    expectWarningEffect(result, "mento-redemption-route-blocked", "degraded");
  });

  it("sums matched counter-asset buckets and takes the max spread as the fee", async () => {
    const { result } = await runBrlPools({
      ...brlGuard(POOL_A, USDC, 1000),
      ...brlGuard(POOL_B, USDT, 2500),
      [exchangeIdsKey]: encodeExchangeIds([POOL_A, POOL_B]),
      [poolKey(POOL_A)]: pool(BRLM, USDC, 0n, 1000n),
      [poolKey(POOL_B)]: pool(USDT, BRLM, 2500n, 0n, 100n),
    }, {
      redemption: {
        kind: "broker-pool",
        pools: [{ selfTokenAddress: BRLM, counterAsset: { address: USDC, label: "USDC" } }, { selfTokenAddress: BRLM, counterAsset: { address: USDT, label: "USDT" } }],
        sourceUrls: ["https://docs.mento.org/mento/build-on-mento/smart-contracts/bipoolmanager"],
      },
    });

    expect(result.metadata?.redemption).toMatchObject(openBroker(3_500, 100, [
      "https://docs.mento.org/mento/build-on-mento/smart-contracts/bipoolmanager",
    ]));
    expectWarnings(result, []);
  });

  it("completes Broker redemption through PublicNode and discards a reorged shared census", async () => {
    vi.useFakeTimers();
    const startedAt = FRAGMENT_TS * 1000;
    vi.setSystemTime(startedAt - startedAt % 15_000);
    let hash = `0x${"11".repeat(32)}`;
    const discoveryCall = poolCall(POOL_A);
    const rpc: Record<string, AdapterRpcValue> = {
      ...brokerGuardFixture(POOL_A, USDM, USDC, 1, FRAGMENT_TS),
      ...brokerGuardFixture(POOL_C, USDM, USDT, 2, FRAGMENT_TS),
      [exchangeIdsKey]: encodeExchangeIds([POOL_A, POOL_B, POOL_C]),
      [poolKey(POOL_A)]: pool(USDM, USDC, 0n, 1n),
      [poolKey(POOL_B)]: null,
      [poolKey(POOL_C)]: () => pool(USDT, USDM, 2n, 0n, hash.startsWith("0x11") ? 100n : 200n),
    };
    const { network, chainRpcs, transport, drpc, forno, publicNode } = publicNodeFallback({
      ...mentoNetwork({ dashboardHtml: FRAGMENT_HTML }),
      block: { number: 12345, timestamp: FRAGMENT_TS },
      rpc: {...rpc, "eth_getBlockByNumber:latest": () => ({ hash }), "eth_getBlockByNumber:0x3039": () => ({ hash }) },
    });
    const ctx: AdapterContext = { chainRpcs, requestCache: new Map() };
    const observe = async (id: string, counterAssetAddress: string) => {
      const result = fetchMentoReserves({ id } as never, brokerConfig(id, counterAssetAddress), new AbortController().signal, ctx);
      await vi.advanceTimersByTimeAsync(1_500);
      return result;
    };
    const usdc = await observe("cusd-celo", USDC);
    expect(usdc.metadata?.redemption).toMatchObject({ capacityUsd: 1, feeBps: 5, freshnessKind: "same-run-onchain" });
    const hosts = transport.getHistory().filter(({ method }) => method === "POST").map(({ url }) => new URL(url).hostname);
    expect(hosts.slice(0, 2)).toEqual([new URL(drpc).hostname, new URL(forno).hostname]);
    expect(hosts.slice(2)).toEqual(Array<string>(8).fill(new URL(publicNode).hostname));
    expect(network.rpcCalls.find(({ data }) => data === discoveryCall)).toMatchObject({ viaMulticall: true });
    for (const selector of mentoStateSelectors(network)) {
      expect(selector).toEqual({ blockHash: hash, requireCanonical: true });
    }

    hash = `0x${"22".repeat(32)}`;
    const reorged = await observe("ceur-celo", USDT);
    expect(reorged.metadata?.redemption).toBeUndefined();
    expect(reorged.warnings).toContainEqual(expect.objectContaining({
      code: "mento-redemption-telemetry-failed", message: expect.stringContaining("observation block hash changed"),
    }));
    expect(brokerInventoryCalls(network.rpcCalls).filter((data) => data === MENTO_GET_EXCHANGE_IDS_SELECTOR)).toHaveLength(1);
    expect([...ctx.requestCache!.keys()].some((key) => key.startsWith("mento-bipool"))).toBe(false);

    const recovered = await observe("ceur-celo", USDT);
    expect(recovered.metadata?.redemption).toMatchObject({ capacityUsd: 2, feeBps: 200, freshnessKind: "same-run-onchain" });
    expect(brokerInventoryCalls(network.rpcCalls).filter((data) => data === MENTO_GET_EXCHANGE_IDS_SELECTOR)).toHaveLength(2);
  });

  it("withholds Broker capacity when only a different fork can serve the pool census at the same height", async () => {
    const primaryUrl = "https://primary.example/", forkUrl = "https://fork.example/";
    const discoveryData = poolCall(POOL_A).slice(2);
    const block = { number: 123, timestamp: FRAGMENT_TS, hash: `0x${"aa".repeat(32)}` };
    const primary = fragmentNetwork({
      chains: { celo: primaryUrl }, block,
      rpc: {...brokerGuardFixture(POOL_A, USDM, USDC, 1, FRAGMENT_TS), [exchangeIdsKey]: encodeExchangeIds([POOL_A]) },
    });
    const fork = installAdapterNetwork({ chains: { celo: forkUrl }, block: { ...block, hash: `0x${"bb".repeat(32)}` }, rpc: { [poolKey(POOL_A)]: pool(USDM, USDC, 0n, 1n) } });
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
    const result = await brokerReader(primary)();
    expect(result.metadata?.redemption).toBeUndefined();
    const discovery = transport.getHistory().filter(({ body }) => body?.includes(discoveryData));
    expect(discovery.map(({ url }) => url)).toEqual([primaryUrl, forkUrl]);
    expect(discovery.every(({ body }) => body?.includes(JSON.stringify({ blockHash: block.hash, requireCanonical: true })))).toBe(true);
  });

  it("retries discovery after a timed-out batch and names the failed phase", async () => {
    vi.useFakeTimers();
    try {
      let exchangeTwoAttempts = 0;
      const network = fragmentNetwork({
        block: { number: 12345, timestamp: FRAGMENT_TS },
        rpc: {
          ...brokerGuardFixture(POOL_C, USDM, USDC, 1, FRAGMENT_TS),
          [exchangeIdsKey]: encodeExchangeIds([POOL_A, POOL_B, POOL_C]),
          [poolKey(POOL_A)]: null,
          [poolKey(POOL_B)]: () => {
            return ++exchangeTwoAttempts === 1 ? stall("broker read stalled") : null;
          },
          [poolKey(POOL_C)]: pool(USDM, USDC, 0n, 1n),
        },
      });
      const read = brokerReader(network);
      const firstPromise = read();
      await expireRead();
      const firstResult = await firstPromise;
      const secondResult = await read("ceur-celo");

      expect(firstResult.metadata?.redemption).toBeUndefined();
      expect(firstResult.warnings).toContainEqual(expect.objectContaining({
        code: "mento-redemption-telemetry-failed",
        message: expect.stringContaining("mento-redemption-timeout during broker-pool exchange discovery"),
      }));
      expect(secondResult.metadata?.redemption).toMatchObject({ capacityUsd: 1 });
      expect(brokerInventoryCalls(network.rpcCalls)).toEqual([
        MENTO_GET_EXCHANGE_IDS_SELECTOR,
        poolCall(POOL_A),
        poolCall(POOL_B),
        poolCall(POOL_A),
        poolCall(POOL_B),
        poolCall(POOL_C),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails broker-pool telemetry closed when the RPC returns too many exchange ids", async () => {
    const oversizedExchangeIds = Array.from({ length: 65 }, (_, index) => `0x${index.toString(16).padStart(64, "0")}`);
    const { result, network } = await runBrlCensus(encodeExchangeIds(oversizedExchangeIds));

    expect(result.slices.find((slice) => slice.sourceKey === "mento:reserve:axlusdc")).toMatchObject({ pct: 1, coinId: "usdc-circle", depType: "collateral" });
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    // The cap short-circuits before any per-pool reads.
    expect(network.rpcCalls).toHaveLength(1);
  });

  it("reports a closed FX market as informational, not a degraded reserve read", async () => {
    redemptionOverride.error = new MentoFxMarketClosedError();
    const result = await brokerReader(fragmentNetwork())();

    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-fx-market-closed"]);
    expectWarningEffect(result, "mento-redemption-fx-market-closed", "info");
  });

  it("does not retain a failed exchange-id promise as a successful cache entry", async () => {
    const network = fragmentNetwork({ rpc: { [exchangeIdsKey]: rpcDown } });
    const read = brokerReader(network);
    const first = await read();
    const callsAfterFirstCoin = network.rpcCalls.length;
    const second = await read("ceur-celo");

    expectWarnings(first, ["mento-redemption-telemetry-failed"]);
    expectWarnings(second, ["mento-redemption-telemetry-failed"]);
    // A rejected load releases single-flight admission; the second coin may retry.
    expect(network.rpcCalls).toHaveLength(callsAfterFirstCoin * 2);
  });

  it("bounds optional redemption telemetry without discarding reserve composition", async () => {
    vi.useFakeTimers();
    try {
      const network = fragmentNetwork({ rpc: { [exchangeIdsKey]: () => stall("broker scan stalled") } });
      const resultPromise = brokerReader(network)();

      await expireRead();
      const result = await resultPromise;

      expect(result.metadata?.redemption).toBeUndefined();
      expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when the broker-pool onchain read fails, leaving reserve slices unaffected", async () => {
    const { result, network } = await runBrlCensus(rpcDown);

    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
    // Fails closed at the census read; no per-pool reads are attempted.
    expect(network.rpcCalls.some(({ data }) => data.startsWith(MENTO_GET_POOL_EXCHANGE_SELECTOR))).toBe(false);
  });

  function liquityNetwork(available: boolean) {
    const { coin } = resolveAdapterCoin("mento", "gbpm-mento");
    const liquity = coin.liveReservesConfig!.params!.redemption! as {
      collateralRegistryAddress: string;
      troveManagerAddress: string;
      activePoolAddress: string;
      tokenAddress: string;
      sourceUrls: string[];
    };
    const network = mentoNetwork({
      dashboardHtml: matchingHtml("GBPm"),
      ...(available ? { block: { number: 12345, timestamp: CDP_NOW - 60 } } : {}),
      rpc: {
        [`celo:${liquity.activePoolAddress.toLowerCase()}:${LIQUITY_V2_DEBT_SELECTOR}`]: available ? 500n * 10n ** 18n : null,
        [`celo:${liquity.troveManagerAddress.toLowerCase()}:${LIQUITY_V2_SHUTDOWN_SELECTOR}`]: available ? `0x${"0".repeat(64)}` : null,
        [`celo:${liquity.troveManagerAddress.toLowerCase()}:0x4ea15f37`]: available ? `0x${"0".repeat(191)}1` : null,
        // 5e15 of the 18-decimal rate scale = 50 bps.
        [`celo:${liquity.collateralRegistryAddress.toLowerCase()}:${LIQUITY_V2_REDEMPTION_RATE_SELECTOR}`]: available ? 5n * 10n ** 15n : null,
        [`celo:${liquity.tokenAddress.toLowerCase()}:totalSupply()`]: available ? 1_000n * 10n ** 18n : null,
      },
    });
    return { network, liquity };
  }

  it("computes GBPm capacity and fee through PublicNode within the redemption deadline", async () => {
    vi.useFakeTimers();
    const { network: spec, liquity } = liquityNetwork(true);
    const { network, chainRpcs, transport, drpc, forno, publicNode } = publicNodeFallback(spec);
    const pending = runAdapter("mento", "gbpm-mento", { network, ctx: { chainRpcs }, params: { cdpSystem: undefined }, nowSec: CDP_NOW });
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
      .toEqual([drpc, forno, publicNode, publicNode, publicNode, publicNode, publicNode, publicNode].map((url) => new URL(url).hostname));
    expect(mentoStateSelectors(network)).toEqual(Array(5).fill({ blockHash: BLOCK_12345_HASH, requireCanonical: true }));
  });

  it("fails closed when the liquity-v2-cr onchain read fails, leaving reserve slices unaffected", async () => {
    const { result } = await runAdapter("mento", "gbpm-mento", { network: liquityNetwork(false).network, params: { cdpSystem: undefined }, nowSec: CDP_NOW });

    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarnings(result, ["mento-redemption-telemetry-failed"]);
  });

});


describe("GBPm whole-system accounting", () => {
  const system = gbpmSource.liveReservesConfig.params.cdpSystem;
  const WAD = 10n ** 18n;
  const ID_SEL = toFunctionSelector("getTroveFromTroveIdsArray(uint256)");
  const DATA_SEL = toFunctionSelector("getLatestTroveData(uint256)");
  const encodeTroveData = (debt: bigint, coll: bigint) => encodeAbiParameters(
    Array.from({ length: 10 }, () => ({ type: "uint256" as const })),
    [debt, coll, 0n, 0n, 0n, debt, 0n, 0n, 0n, 0n],
  );
  const troveRpc = (rows: Array<[bigint, bigint, bigint]>): Record<string, AdapterRpcValue> => Object.fromEntries([
    [`${system.troveManagerAddress}:activePool()`, `0x${"0".repeat(24)}${system.activePoolAddress.slice(2)}`],
    [`${system.troveManagerAddress}:getTroveIdsCount()`, BigInt(rows.length)],
    ...rows.flatMap(([id, debt, coll], i) => [
      [`${system.troveManagerAddress}:${ID_SEL}${BigInt(i).toString(16).padStart(64, "0")}`, id],
      [`${system.troveManagerAddress}:${DATA_SEL}${id.toString(16).padStart(64, "0")}`, encodeTroveData(debt, coll)],
    ]),
  ]);
  const trove = (collateral: number, debt: number, debt_usd: number | null) => ({
    stablecoin: "GBPm", status: "active", collateral_token: "USDm",
    collateral_amount: String(collateral), collateral_usd: collateral, debt_amount: String(debt), debt_usd,
  });
  const troves = (debtUsd: number | null = 13.5) => ({ cdp_troves: { troves: [trove(100, 20, 27), trove(50, 10, debtUsd)] } });
  const gbpHtml = (collateral_usd: number, debt_usd: number) =>
    cdpHtml([{ stablecoin: "GBPm", collateral_usd, debt_usd }]);
  function network(rpc: Record<string, AdapterRpcValue> = {}, rows: Array<[bigint, bigint, bigint]> = [[1n, 200n * WAD, 500n * WAD], [2n, 50n * WAD, 300n * WAD]]): AdapterNetworkSpec {
    return {
      ...mentoNetwork({ reserveJson: troves(), dashboardHtml: gbpHtml(800, 337.5) }),
      block: { number: 12345, timestamp: CDP_TS + 10 },
      rpc: {
        [`${system.activePoolAddress}:getCollBalance()`]: 700n * WAD,
        [`${system.defaultPoolAddress}:getCollBalance()`]: 100n * WAD,
        [`${system.activePoolAddress}:getBoldDebt()`]: 200n * WAD,
        [`${system.defaultPoolAddress}:getBoldDebt()`]: 50n * WAD,
        "collToken()": `0x${"0".repeat(24)}${USDM.slice(2)}`,
        ...troveRpc(rows),
        ...rpc,
      },
    };
  }
  const runSystem = (input = network()) => runAdapter("mento", "gbpm-mento", {
    network: input, nowSec: CDP_NOW,
    params: { cdpStablecoin: "GBPm", cdpSystem: { ...system }, redemption: undefined },
  });

  it("uses both pools at one block and preserves GBP/USD conversion instead of treasury totals", async () => {
    const observed = await runSystem();
    expectWarnings(observed.result, []);
    expect(observed.result.metadata).toMatchObject({
      totalCollateralUsd: 800, totalDebtUsd: 337.5, collateralizationRatio: 800 / 337.5,
      sourceTimestamp: CDP_TS,
      details: { totalDebtNative: 250, debtFxUsd: 1.35, cdpScope: "active-pool-plus-default-pool", treasuryTroveCount: 2, zeroDebtTroveCount: 0 },
    });
    expect(observed.result.metadata?.cdpActiveTroves).toBeUndefined();
    expect(observed.result.slices).toMatchObject([{ pct: 100, coinId: "cusd-celo" }]);
    const reads = observed.network.rpcCalls.filter((call) => call.method === "eth_call");
    expect(reads.length).toBeGreaterThanOrEqual(8);
    expect(mentoStateSelectors(observed.network)).toEqual(Array(3).fill({ blockHash: BLOCK_12345_HASH, requireCanonical: true }));
  });

  it("excludes zero-debt zombie troves from GBPm CR while preserving pool-level dashboard coherence", async () => {
    const input = network(
      { [`${system.activePoolAddress}:getCollBalance()`]: 1300n * WAD },
      [[1n, 200n * WAD, 500n * WAD], [2n, 50n * WAD, 300n * WAD], [3n, 0n, 600n * WAD]],
    );
    input.html = { [DASHBOARD_URL]: gbpHtml(1400, 337.5) };
    const { result } = await runSystem(input);
    expectWarnings(result, ["mento-cdp-zero-debt-troves-excluded"]);
    expectWarningEffect(result, "mento-cdp-zero-debt-troves-excluded", "info");
    expect(result.metadata).toMatchObject({
      totalCollateralUsd: 800, totalDebtUsd: 337.5, collateralizationRatio: 800 / 337.5,
      details: { poolTotalCollateralUsd: 1400, debtBearingCollateralUsd: 800, zeroDebtCollateralUsd: 600, zeroDebtTroveCount: 1 },
    });
  });

  it("excludes zero-debt API troves from adaptMentoCdpComposition collateralization ratio", () => {
    const res = adaptMentoCdpComposition({ cdp_troves: { troves: [trove(220, 70, 90), trove(160, 0, 0)] } }, "GBPm", CDP_TS);
    expect(res.metadata).toMatchObject({ totalCollateralUsd: 220, totalDebtUsd: 90, collateralizationRatio: 220 / 90 });
    expectWarningEffect(res, "mento-cdp-zero-debt-troves-excluded", "info");
  });

  it("accepts an empty DefaultPool and retains the older chain observation clock", async () => {
    const input = network({ [`${system.defaultPoolAddress}:getCollBalance()`]: 0n, [`${system.defaultPoolAddress}:getBoldDebt()`]: 0n }, [[1n, 200n * WAD, 700n * WAD]]);
    input.block = { number: 12345, timestamp: CDP_TS - 30 };
    input.html = { [DASHBOARD_URL]: gbpHtml(700, 270) };
    const { result } = await runSystem(input);
    expectWarnings(result, []);
    expect(result.metadata).toMatchObject({ totalCollateralUsd: 700, totalDebtUsd: 270, sourceTimestamp: CDP_TS - 30 });
  });

  it("fails closed when the FX source clock is unavailable", async () => {
    const input = network();
    input.html = { [DASHBOARD_URL]: "<html>No reserve clock</html>" };
    await expect(runSystem(input)).rejects.toThrow("missing CDP FX source timestamp");
  });

  it.each([
    ["default pool read fails", { [`${system.defaultPoolAddress}:getBoldDebt()`]: null }],
    ["collateral identity changes", { "collToken()": `0x${"0".repeat(24)}${USDC.slice(2)}` }],
  ])("fails closed when %s", async (_label, rpc) => {
    await expect(runSystem(network(rpc))).rejects.toThrow("accounting or collateral identity mismatch");
  });

  it.each([0, -1, 30, null])("rejects invalid or inconsistent FX conversion %s", async (debtUsd) => {
    const input = network();
    input.json = { [RESERVE_URL]: troves(debtUsd) };
    await expect(runSystem(input)).rejects.toThrow(/conversion/);
  });

  it("still degrades a material disagreement with whole-system dashboard totals", async () => {
    const input = network();
    input.html = { [DASHBOARD_URL]: gbpHtml(1600, 337.5) };
    const { result } = await runSystem(input);
    expectWarningEffect(result, "mento-cdp-coherence-diverged", "degraded");
    expect(result.metadata?.totalCollateralUsd).toBe(800);
  });
});
