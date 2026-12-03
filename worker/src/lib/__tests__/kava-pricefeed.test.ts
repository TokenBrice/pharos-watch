import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeggedAsset } from "../../cron/sync-stablecoins/enrich-prices-shared";
import fixture from "./fixtures/kava-pricefeed-usdx.json";
import { fetchKavaUsdxPrice, kavaUsdxPricefeedProvider } from "../authoritative-price-sources/kava-pricefeed";
import { fetchAuthoritativeLivePriceOverrides } from "../authoritative-price-sources";
import { validatePrimaryPriceCandidate } from "../price-publish-policy";
import { buildPriceValidationContext } from "../price-validation";
import solayerFixture from "./fixtures/susd-solayer-mint-slot-450811104.json";
import {
  computeToken2022InterestBearingExchangeRate,
  fetchSusdSolayerNavPrice,
  parseSusdSolayerMintState,
  susdSolayerNavProvider,
} from "../authoritative-price-sources/susd-solayer";
import type { LivePriceContext } from "../authoritative-price-sources/helpers";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import quoteFixture from "./fixtures/usdv-jupiter-quotes.json";
import { fetchUsdvJupiterPrice, validateUsdvPoolState } from "../authoritative-price-sources/usdv-jupiter";

vi.mock("../fetch-retry", () => ({
  DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES: 16 * 1024 * 1024,
  fetchJsonWithRetry: (...args: unknown[]) => fetchJsonWithRetryMock(...args),
}));

const fetchJsonWithRetryMock = vi.fn();

const NOW = new Date("2026-07-16T06:22:00.000Z");

const PRUNING_URLS = [
  "https://rpc.kava.io/header",
  "https://api.kava.io/kava/pricefeed/v1beta1/markets",
  "https://api.kava.io/kava/pricefeed/v1beta1/prices/usdx:usd",
  "https://api.kava.io/kava/pricefeed/v1beta1/rawprices/usdx:usd",
] as const;

const ARCHIVE_URLS = [
  "https://rpc.data.kava.io/header",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/markets",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/prices/usdx:usd",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/rawprices/usdx:usd",
] as const;

interface FixtureOverrides {
  block?: unknown;
  markets?: unknown;
  aggregate?: unknown;
  raw?: unknown;
}

function ok(body: unknown): { response: Response; body: unknown } {
  return { response: new Response(null, { status: 200 }), body };
}

function fail(status: number): { response: Response; body: null } {
  return { response: new Response(null, { status }), body: null };
}

function responseForFamily(url: string, overrides: FixtureOverrides): { response: Response; body: unknown } {
  if (url.endsWith("/header")) return ok(overrides.block ?? { result: structuredClone(fixture.block.block) });
  if (url.endsWith("/markets")) return ok(overrides.markets ?? structuredClone(fixture.markets));
  if (url.endsWith("/prices/usdx:usd")) return ok(overrides.aggregate ?? structuredClone(fixture.aggregate));
  if (url.endsWith("/rawprices/usdx:usd")) return ok(overrides.raw ?? structuredClone(fixture.raw));
  throw new Error(`unexpected Kava URL: ${url}`);
}

function isPruningUrl(url: string): boolean {
  return url.startsWith("https://rpc.kava.io/") || url.startsWith("https://api.kava.io/");
}

function isArchiveUrl(url: string): boolean {
  return url.startsWith("https://rpc.data.kava.io/") || url.startsWith("https://api.data.kava.io/");
}

function installFixtureResponses(
  overrides: FixtureOverrides = {},
  perFamily?: {
    pruning?: FixtureOverrides;
    archive?: FixtureOverrides;
  },
): void {
  fetchJsonWithRetryMock.mockImplementation(async (url: string) => {
    if (isPruningUrl(url)) return responseForFamily(url, perFamily?.pruning ?? overrides);
    if (isArchiveUrl(url)) return responseForFamily(url, perFamily?.archive ?? overrides);
    throw new Error(`unexpected Kava URL: ${url}`);
  });
}

describe("Kava USDX pricefeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fetchJsonWithRetryMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("accepts the exact USDX market from the pruning host family first", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    await expect(fetchKavaUsdxPrice()).resolves.toEqual({
      price: 0.66,
      observedAt: Math.floor(Date.parse(fixture.block.block.header.time) / 1_000),
      blockHeight: 21658182,
      activeOracleCount: 1,
      newestExpiry: Math.floor(Date.parse(fixture.raw.raw_prices[0]!.expiry) / 1_000),
      dispersionBps: 0,
    });

    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([...PRUNING_URLS]);
    for (const [, , retries, options] of fetchJsonWithRetryMock.mock.calls) {
      expect(retries).toBe(0);
      expect(options).toMatchObject({ timeoutMs: 2_200, maxResponseBytes: 256 * 1024 });
    }
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "kava_pricefeed_served",
      metadata: { hostFamily: "pruning", blockHeight: 21658182 },
    });
  });

  it("returns a high-confidence upstream authoritative override for USDX", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    const override = await kavaUsdxPricefeedProvider.fetchLivePrice?.(
      { id: "usdx-kava", name: "Kava USDX", symbol: "USDX" } as PeggedAsset,
      { assetsById: new Map() },
    );

    expect(kavaUsdxPricefeedProvider).toMatchObject({
      source: "kava-pricefeed",
      liveCircuitSource: "kava-pricefeed",
      recordNullLiveResultAsCircuitFailure: true,
    });
    expect(override).toMatchObject({
      price: 0.66,
      source: "kava-pricefeed",
      confidence: "high",
      observedAt: Math.floor(Date.parse(fixture.block.block.header.time) / 1_000),
      observedAtMode: "upstream",
      metadata: {
        kavaPricefeed: {
          marketId: "usdx:usd",
          blockHeight: 21658182,
          activeOracleCount: 1,
          dispersionBps: 0,
        },
      },
    });
    expect(kavaUsdxPricefeedProvider.matches("usdx-kava")).toBe(true);
    expect(kavaUsdxPricefeedProvider.matches("usdx-hex-trust")).toBe(false);
  });

  it("is wired into the authoritative provider registry for USDX", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    const overrides = await fetchAuthoritativeLivePriceOverrides([
      {
        id: "usdx-kava",
        name: "Kava USDX",
        symbol: "USDX",
        price: null,
      },
    ]);

    expect(overrides.get("usdx-kava")).toMatchObject({
      price: 0.66,
      source: "kava-pricefeed",
      confidence: "high",
    });
  });

  it("admits the current USDX downside through normal fixed-peg publication policy", () => {
    expect(
      validatePrimaryPriceCandidate({
        price: 0.66,
        source: "kava-pricefeed",
        confidence: "high",
        agreeSources: ["kava-pricefeed"],
        validationContext: buildPriceValidationContext({
          stablecoinId: "usdx-kava",
          pegType: "peggedUSD",
        }),
      }),
    ).toMatchObject({ accepted: true });
  });

  it("fails closed for a wrong aggregate or raw market identity", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses({
      aggregate: {
        price: { market_id: "usdt:usd", price: "0.660000000000000000" },
      },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();

    fetchJsonWithRetryMock.mockReset();
    installFixtureResponses({
      raw: {
        raw_prices: [{ ...fixture.raw.raw_prices[0], market_id: "usdt:usd" }],
      },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("fails closed when the Kava block is stale, from another chain, or malformed on every family", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const block of [
      { result: { header: { ...fixture.block.block.header, time: "2026-07-16T06:10:00Z" } } },
      { result: { header: { ...fixture.block.block.header, chain_id: "not-kava" } } },
      { result: { header: { ...fixture.block.block.header, time: "2026-07-16T07:22:00Z" } } },
      { result: { header: { ...fixture.block.block.header, height: "height-unknown" } } },
      { result: { header: { chain_id: "kava_2222-10" } } },
    ]) {
      fetchJsonWithRetryMock.mockReset();
      installFixtureResponses({ block });
      await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
      expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
        "https://rpc.kava.io/header",
        "https://rpc.data.kava.io/header",
      ]);
    }
  });

  it("requires one raw observation from the active market's authorized oracle set", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses({
      raw: {
        raw_prices: [
          {
            ...fixture.raw.raw_prices[0],
            oracle_address: "kava1unauthorized",
          },
        ],
      },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();

    fetchJsonWithRetryMock.mockReset();
    installFixtureResponses({
      markets: {
        markets: [{ ...fixture.markets.markets[0], active: false }],
      },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("rejects raw observations that expire before the replay-safe cache window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses({
      raw: {
        raw_prices: [
          {
            ...fixture.raw.raw_prices[0],
            expiry: "2026-07-16T06:30:00Z",
          },
        ],
      },
    });

    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("rejects excessive active-oracle dispersion and aggregate disagreement", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const secondOracle = fixture.markets.markets[0]!.oracles[1]!;
    installFixtureResponses({
      raw: {
        raw_prices: [
          fixture.raw.raw_prices[0],
          {
            ...fixture.raw.raw_prices[0],
            oracle_address: secondOracle,
            price: "1.100000000000000000",
          },
        ],
      },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();

    fetchJsonWithRetryMock.mockReset();
    installFixtureResponses({
      aggregate: { price: { market_id: "usdx:usd", price: "0.800000000000000000" } },
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("fails closed on endpoint schema drift and HTTP failure across every family", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses({ aggregate: { price: { market_id: "usdx:usd", price: 0.66 } } });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();

    fetchJsonWithRetryMock.mockReset();
    fetchJsonWithRetryMock.mockResolvedValue(fail(503));
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
      "https://rpc.kava.io/header",
      "https://rpc.data.kava.io/header",
    ]);
  });

  it.each(PRUNING_URLS.map((url, index) => [url, index] as const))(
    "fails over cleanly to the archive host family from /header when pruning %s returns HTTP 502 without mixing families",
    async (failedUrl, failIndex) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const archiveBlock = {
        result: { header: { ...fixture.block.block.header, height: "21658999" } },
      };
      const archiveAggregate = { price: { market_id: "usdx:usd", price: "0.670000000000000000" } };
      const archiveRaw = {
        raw_prices: [{ ...fixture.raw.raw_prices[0], price: "0.670000000000000000" }],
      };
      installFixtureResponses({}, {
        pruning: {},
        archive: { block: archiveBlock, aggregate: archiveAggregate, raw: archiveRaw },
      });
      const baseImpl = fetchJsonWithRetryMock.getMockImplementation()!;
      fetchJsonWithRetryMock.mockImplementation(async (url: string) =>
        url === failedUrl ? fail(502) : baseImpl(url),
      );

      await expect(fetchKavaUsdxPrice()).resolves.toMatchObject({
        price: 0.67,
        blockHeight: 21658999,
      });

      expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
        ...PRUNING_URLS.slice(0, failIndex + 1),
        ...ARCHIVE_URLS,
      ]);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
        event: "kava_pricefeed_served",
        metadata: { hostFamily: "archive", blockHeight: 21658999 },
      });
    },
  );

  it("fails over to archive when pruning serves a stale block header and never mixes hosts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses({}, {
      pruning: {
        block: { result: { header: { ...fixture.block.block.header, time: "2026-07-16T06:10:00Z" } } },
      },
      archive: {},
    });

    await expect(fetchKavaUsdxPrice()).resolves.toMatchObject({
      price: 0.66,
      blockHeight: 21658182,
    });
    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
      "https://rpc.kava.io/header",
      ...ARCHIVE_URLS,
    ]);
    expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "kava_pricefeed_served",
      metadata: { hostFamily: "archive" },
    });
  });

  it("fails closed returning null when both pruning and archive families return HTTP 502", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetchJsonWithRetryMock.mockResolvedValue(fail(502));

    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
      "https://rpc.kava.io/header",
      "https://rpc.data.kava.io/header",
    ]);
  });
});

describe("Solayer sUSD Token-2022 NAV", () => {
  // Fixture capture instant: block time of Solana slot 450811104.
  const NOW = new Date("2026-09-26T22:38:14.000Z");
  const BLOCK_TIME_SEC = 1790462294;
  // Canonical SPL segment product at the captured block (365.24-day year).
  const EXPECTED_EXCHANGE_RATE = 1.1554302715936464;

  function ok(body: unknown): { response: Response; body: unknown } {
    return { response: new Response(null, { status: 200 }), body };
  }

  function installFixtureResponses(overrides: { account?: unknown; blockTime?: unknown } = {}): void {
    fetchJsonWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "getAccountInfo") {
        return ok({ result: overrides.account ?? structuredClone(solayerFixture.account.result) });
      }
      if (body.method === "getBlockTime") {
        return ok({ result: (overrides.blockTime as number | undefined) ?? solayerFixture.blockTime.result });
      }
      throw new Error(`unexpected Solana RPC call: ${body.method} at ${url}`);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fetchJsonWithRetryMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("replicates the SPL interest-bearing exchange rate from the captured mint state", () => {
    const state = parseSusdSolayerMintState(solayerFixture.account.result);
    expect(state).toEqual({
      slot: solayerFixture.account.result.context.slot,
      interest: {
        currentRateBps: 3091,
        initializationTimestampSec: 1727476198,
        lastUpdateTimestampSec: 1789420162,
        preUpdateAverageRateBps: 684,
      },
    });
    expect(computeToken2022InterestBearingExchangeRate(state!.interest, BLOCK_TIME_SEC)).toBeCloseTo(
      EXPECTED_EXCHANGE_RATE,
      10,
    );
  });

  it.each([
    { preRate: 500, rate: 500, preSeconds: 0, postSeconds: 31_556_736, expected: 1.0512710963760241 },
    { preRate: 400, rate: 401, preSeconds: 15_778_368, postSeconds: 15_778_368, expected: 1.040862816032133 },
    { preRate: 500, rate: 500, preSeconds: 0, postSeconds: 0, expected: 1 },
    // A stored pre-update average already incorporates prior rate changes.
    { preRate: 450, rate: 600, preSeconds: 31_556_736, postSeconds: 15_778_368, expected: Math.exp(0.075) },
  ])("matches canonical SPL UI conversion vector $preRate/$rate at $postSeconds seconds", (vector) => {
    const initializationTimestampSec = 1_700_000_000;
    const lastUpdateTimestampSec = initializationTimestampSec + vector.preSeconds;
    expect(computeToken2022InterestBearingExchangeRate({
      initializationTimestampSec, lastUpdateTimestampSec,
      preUpdateAverageRateBps: vector.preRate, currentRateBps: vector.rate,
    }, lastUpdateTimestampSec + vector.postSeconds)).toBeCloseTo(vector.expected, 14);
  });

  it("rejects accrual inputs that the on-chain formula cannot evaluate", () => {
    const interest = {
      currentRateBps: 3091,
      initializationTimestampSec: 1727476198,
      lastUpdateTimestampSec: 1789420162,
      preUpdateAverageRateBps: 684,
    };
    expect(computeToken2022InterestBearingExchangeRate(interest, interest.lastUpdateTimestampSec - 1)).toBeNull();
    expect(
      computeToken2022InterestBearingExchangeRate(
        { ...interest, lastUpdateTimestampSec: interest.initializationTimestampSec - 1 },
        BLOCK_TIME_SEC,
      ),
    ).toBeNull();
    expect(computeToken2022InterestBearingExchangeRate({ ...interest, currentRateBps: 3091.5 }, BLOCK_TIME_SEC)).toBeNull();
    expect(computeToken2022InterestBearingExchangeRate({ ...interest, preUpdateAverageRateBps: -1 }, BLOCK_TIME_SEC)).toBeNull();
  });
  it("fails closed for a non-Token-2022 owner, wrong decimals, or a missing interest config", () => {
    const base = solayerFixture.account.result;
    expect(parseSusdSolayerMintState({ ...base, value: { ...base.value, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } })).toBeNull();
    const decimalsPatch = structuredClone(base);
    decimalsPatch.value.data.parsed.info.decimals = 9;
    expect(parseSusdSolayerMintState(decimalsPatch)).toBeNull();
    const noInterest = structuredClone(base);
    noInterest.value.data.parsed.info.extensions = noInterest.value.data.parsed.info.extensions.filter(
      (entry: { extension: string }) => entry.extension !== "interestBearingConfig",
    );
    expect(parseSusdSolayerMintState(noInterest)).toBeNull();
  });

  it("returns a high-confidence protocol-redeem override pinned to the observed block time", async () => {
    installFixtureResponses();
    const context: LivePriceContext = { assetsById: new Map() };
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toEqual({
      price: EXPECTED_EXCHANGE_RATE,
      source: "protocol-redeem",
      confidence: "high",
      observedAt: BLOCK_TIME_SEC,
      observedAtMode: "upstream",
    });

    const calls = fetchJsonWithRetryMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: JSON.parse(String((init as RequestInit).body)).method,
    }));
    expect(calls[0]).toMatchObject({ url: "https://api.mainnet-beta.solana.com", method: "getAccountInfo" });
    expect(calls[1]).toMatchObject({ url: "https://api.mainnet-beta.solana.com", method: "getBlockTime" });
    for (const [, , retries, options] of fetchJsonWithRetryMock.mock.calls) {
      expect(retries).toBe(0);
      expect(options).toMatchObject({ timeoutMs: 2_500 });
    }
  });

  it("fails closed when the observed block or the rate update is not fresh", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const staleContext = (): LivePriceContext => ({ assetsById: new Map() });
    let context = staleContext();
    installFixtureResponses();
    vi.setSystemTime(new Date("2026-09-26T22:50:00.000Z"));
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("susd-nav:stale-block");

    context = staleContext();
    vi.setSystemTime(NOW);
    installFixtureResponses({ blockTime: solayerFixture.blockTime.result + 3_600 });
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("susd-nav:future-block");

    context = staleContext();
    const futureRateUpdate = structuredClone(solayerFixture.account.result);
    const futureRateInterest = futureRateUpdate.value.data.parsed.info.extensions.find(
      (entry: { extension: string }) => entry.extension === "interestBearingConfig",
    )!;
    futureRateInterest.state.lastUpdateTimestamp = BLOCK_TIME_SEC + 3_600;
    installFixtureResponses({ account: futureRateUpdate });
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("susd-nav:rate-timestamp");
  });

  it("fails closed when the accrued exchange rate leaves the NAV band", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runaway = structuredClone(solayerFixture.account.result);
    const interest = runaway.value.data.parsed.info.extensions.find(
      (entry: { extension: string }) => entry.extension === "interestBearingConfig",
    )!;
    // 32768 bps sustained since initialization compounds far past the 10x NAV cap.
    interest.state.currentRate = 32_768;
    interest.state.preUpdateAverageRate = 32_768;
    interest.state.lastUpdateTimestamp = 1727476198;
    installFixtureResponses({ account: runaway });

    const context: LivePriceContext = { assetsById: new Map() };
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("susd-nav:rate-band");
  });

  it("is wired into the authoritative provider registry for susd-solayer", async () => {
    installFixtureResponses();

    const overrides = await fetchAuthoritativeLivePriceOverrides([
      {
        id: "susd-solayer",
        name: "Solayer USD",
        symbol: "sUSD",
        price: null,
      } as PeggedAsset,
    ]);

    expect(overrides.get("susd-solayer")).toMatchObject({
      price: EXPECTED_EXCHANGE_RATE,
      source: "protocol-redeem",
      confidence: "high",
      observedAt: BLOCK_TIME_SEC,
    });
    expect(susdSolayerNavProvider.matches("susd-solayer")).toBe(true);
    expect(susdSolayerNavProvider.matches("susd-synthetix")).toBe(false);
  });

  it("admits the accrued NAV through normal fixed-peg publication policy", () => {
    expect(
      validatePrimaryPriceCandidate({
        price: EXPECTED_EXCHANGE_RATE,
        source: "protocol-redeem",
        confidence: "high",
        agreeSources: ["protocol-redeem"],
        validationContext: buildPriceValidationContext({
          stablecoinId: "susd-solayer",
          pegType: "peggedUSD",
        }),
      }),
    ).toMatchObject({ accepted: true });
  });
});

describe("reviewed USDv direct Jupiter route", () => {
  const accountFixture = readGzipJsonFixture<{
    result: { context: { slot: number }; value: { data: [string, string]; executable: boolean; owner: string }[] };
  }>(new URL("./fixtures/usdv-jupiter-accounts.json.gz", import.meta.url));
  const NOW = 1790102400;
  const context = () => ({ lastRejectionReason: null as string | null, assetsById: new Map([["usdc-circle", { id: "usdc-circle", price: 1, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: NOW - 20, priceObservedAtMode: "upstream" } as PeggedAsset]]) });
  function state() { return structuredClone(accountFixture.result); }
  function mutate(index: number, offset: number, value: number) {
    const result = state(); const data = Buffer.from(result.value[index].data[0], "base64"); data[offset] = value;
    result.value[index].data[0] = data.toString("base64"); return result;
  }
  function laggingState() { const s = state(); s.context.slot -= 45; return s; }
  function setup(options: { pool?: unknown; timestamp?: number | null; quoteChange?: (q: (typeof quoteFixture)[number]) => void; stateBody?: (read: number) => unknown } = {}) {
    let reads = 0;
    fetchJsonWithRetryMock.mockImplementation(async (url: string, init: RequestInit) => {
      let body: unknown;
      if (url.includes("jup.ag")) {
        const depth = new URL(url).searchParams.get("amount") === "1000000000000";
        const q = structuredClone(quoteFixture[depth ? 1 : 0]); q.contextSlot = state().context.slot - 30;
        q.routePlan[0].swapInfo.updateContextSlot = String(state().context.slot - 60); options.quoteChange?.(q); body = q;
      } else {
        const request = JSON.parse(init.body as string);
        if (request.method === "getMultipleAccounts") {
          reads += 1;
          body = options.stateBody ? options.stateBody(reads) : { result: options.pool ?? state() };
        } else {
          body = { result: options.timestamp === undefined ? NOW - 30 : options.timestamp };
        }
      }
      return { response: { ok: true }, body };
    });
    return () => reads;
  }
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW * 1000); setup(); });
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

  it("validates independently captured pool and active bin state", () => {
    expect(validateUsdvPoolState(state())).toMatchObject({ activeOutput: 76318595787n });
  });
  it("admits a fresh exact sell quote with oldest dependency provenance", async () => {
    expect(await fetchUsdvJupiterPrice(context())).toEqual({ price: .998882, source: "jupiter-exact", confidence: "fallback", observedAt: NOW - 30, observedAtMode: "upstream" });
  });
  it("recovers a lagging confirmed-state read once a rotated retry catches up", async () => {
    const reads = setup({ stateBody: (read) => (read > 2 ? { result: state() } : { result: laggingState() }) });
    const promise = fetchUsdvJupiterPrice(context());
    await vi.runAllTimersAsync();
    expect(reads()).toBe(3);
    expect(await promise).toEqual({ price: .998882, source: "jupiter-exact", confidence: "fallback", observedAt: NOW - 30, observedAtMode: "upstream" });
  });
  it("treats an RPC min-context-slot error as retryable endpoint lag", async () => {
    const reads = setup({ stateBody: (read) => (read <= 2 ? { error: { code: -32016 } } : { result: state() }) });
    const promise = fetchUsdvJupiterPrice(context());
    await vi.runAllTimersAsync();
    expect(reads()).toBe(3);
    expect(await promise).toEqual({ price: .998882, source: "jupiter-exact", confidence: "fallback", observedAt: NOW - 30, observedAtMode: "upstream" });
  });
  it("does not retry an unrelated RPC error as minimum-context-slot lag", async () => {
    const ctx = context();
    const reads = setup({ stateBody: () => ({ error: { code: -32010 } }) });
    expect(await fetchUsdvJupiterPrice(ctx)).toBeNull();
    expect(reads()).toBe(2);
    expect(ctx.lastRejectionReason).toBe("jupiter-exact:pool-state");
  });
  it("still rejects pool-state when every bounded attempt returns minimum-context-slot lag", async () => {
    const ctx = context();
    const reads = setup({ stateBody: () => ({ error: { code: -32016 } }) });
    const promise = fetchUsdvJupiterPrice(ctx);
    await vi.runAllTimersAsync();
    expect(await promise).toBeNull();
    expect(reads()).toBe(6);
    expect(ctx.lastRejectionReason).toBe("jupiter-exact:pool-state");
  });
  it("still rejects pool-state when every bounded catch-up attempt stays behind the quotes", async () => {
    const ctx = context();
    const reads = setup({ stateBody: () => ({ result: laggingState() }) });
    const promise = fetchUsdvJupiterPrice(ctx);
    await vi.runAllTimersAsync();
    expect(await promise).toBeNull();
    expect(reads()).toBe(6);
    expect(ctx.lastRejectionReason).toBe("jupiter-exact:pool-state");
  });
  it("does not retry the state read once the candidate deadline aborts", async () => {
    const controller = new AbortController();
    const reads = setup({ stateBody: () => ({ result: laggingState() }) });
    const promise = fetchUsdvJupiterPrice(context(), controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await promise.then(() => "resolved", () => "rejected")).toBe("rejected");
    expect(reads()).toBe(2);
  });
  it.each([[0,82,1],[0,75,0],[0,816,1],[0,880,1],[0,88,0],[1,24,0],[1,16,0],[2,108,2],[3,108,2],[4,44,6],[5,45,0]])("rejects disabled, unreviewed, wrong-identity or frozen state %s %s", async (i,offset,value) => {
    setup({ pool: mutate(i,offset,value) }); expect(await fetchUsdvJupiterPrice(context())).toBeNull();
  });
  it.each([NOW-300, NOW+1, null])("rejects stale, future or missing slot timestamp %s", async (timestamp) => {
    setup({timestamp}); expect(await fetchUsdvJupiterPrice(context())).toBeNull();
  });
  it("rejects an API quote from another pool", async () => {
    setup({quoteChange: (q) => { q.routePlan[0].swapInfo.ammKey = "other"; }}); expect(await fetchUsdvJupiterPrice(context())).toBeNull();
  });
  it("rejects malformed quotes and inadequate active-bin output inventory", async () => {
    setup({ quoteChange: (q) => { q.outAmount = "NaN"; }}); expect(await fetchUsdvJupiterPrice(context())).toBeNull();
    const s = state(), b = Buffer.from(s.value[1].data[0], "base64"); b.writeBigUInt64LE(0n,56+39*144+8); s.value[1].data[0]=b.toString("base64");
    setup({pool:s}); expect(await fetchUsdvJupiterPrice(context())).toBeNull();
  });
});
