import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import {
  crawlHorizonPoolsStage,
  resetHorizonDiscoveryStateForTests,
} from "../crawl-horizon-pools";
import { discoveryContext } from "./discovery.test-support";
import { mockFetch } from "@shared/test-utils/mock-fetch";

const EURC_ADDRESS = "EURC-GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
const USDC_ADDRESS = "USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const POOL_ID = "328306d8d623aa358415f29fca051afbbe8f0c591c28bbcb78e80907deffb2a7";

function target(chain = "stellar", address = EURC_ADDRESS): ContractDeployment {
  return { chain, address, decimals: 7 };
}

function payload(records: unknown[]) {
  return { _embedded: { records } };
}

function poolRow() {
  return {
    id: POOL_ID,
    fee_bp: 30,
    type: "constant_product",
    reserves: [
      {
        asset: "EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2",
        amount: "100.0000000",
      },
      {
        asset: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
        amount: "110.0000000",
      },
    ],
  };
}

function poolRows(count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) => ({
    ...poolRow(),
    id: (index + offset + 1).toString(16).padStart(64, "0"),
  }));
}

function context(options?: { deadlineMs?: number; stablecoinId?: string }) {
  return discoveryContext(options?.stablecoinId ?? "eurc-circle", {
    deadlineMs: options?.deadlineMs,
    references: { rates: { peggedEUR: 1.1 }, type: "fresh", updatedAt: 1_800_000_000 },
  });
}

describe("Horizon pool discovery", () => {
  beforeEach(() => {
    resetHorizonDiscoveryStateForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("queries the canonical CODE:ISSUER filter and preserves Stellar identities", async () => {
    const expectedUrl = "https://horizon.stellar.org/liquidity_pools?reserves=EURC%3AGDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2&limit=200";
    const fetchMock = mockFetch([{
      match: expectedUrl,
      body: payload([poolRow()]),
    }], { requireMatch: true, strictUrl: true });
    const stageContext = context();

    const result = await crawlHorizonPoolsStage({
      coinTargets: [target()],
      context: stageContext.value,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.getHistory()[0]?.url).toBe(expectedUrl);
    expect(result).toEqual({
      providerChecks: [
        {
          chain: "stellar",
          address: EURC_ADDRESS,
          provider: "horizon",
          status: "success",
          observedPoolCount: 1,
          paginationComplete: true,
        },
      ],
    });
    expect(stageContext.pools).toHaveLength(1);
    expect(stageContext.pools[0]).toMatchObject({
      poolId: `stellar:${POOL_ID}`,
      stablecoinId: "eurc-circle",
      source: "horizon",
      chain: "stellar",
      protocol: "stellar-sdex",
      dexId: "stellar-sdex",
      symbol: "EURC / USDC",
      tvlUsd: null,
      priceUsd: null,
      poolType: "stellar-constant-product",
      feeTier: 30,
      baseToken: EURC_ADDRESS,
      quoteToken: USDC_ADDRESS,
      quoteSymbol: "USDC",
    });
    expect(JSON.parse(stageContext.pools[0]!.rawJson!).valuation).toEqual({
      kind: "estimated", tvlUsd: 220, reason: "counterparty-market-mark-unavailable",
    });
  });

  it.each(["missing", "stale", "market"])("values a Stellar USDC/EURC pool using %s quote evidence", async (mode) => {
    const row = poolRow();
    row.reserves[0]!.amount = "100000.0000000";
    row.reserves[1]!.amount = "110000.0000000";
    mockFetch([{ match: "reserves=USDC%3AGA5Z", body: payload([row]) }], { requireMatch: true });
    const stageContext = context({ stablecoinId: "usdc-circle" });
    const mark = { priceUsd: 1.122, source: "kraken+coinbase",
      observedAtSec: stageContext.value.nowSec - (mode === "stale" ? 1_801 : 300) };
    const trackedStablecoinPrices = Object.assign(new Map([["eurc-circle", mark.priceUsd]]), {
      marketMarks: new Map(mode === "missing" ? [] : [["eurc-circle", mark]]),
    });
    await crawlHorizonPoolsStage({
      coinTargets: [target("stellar", USDC_ADDRESS)], context: stageContext.value, trackedStablecoinPrices,
    });
    const pool = stageContext.pools[0]!;
    const valuation = JSON.parse(pool.rawJson!).valuation;
    if (mode === "market") {
      expect(pool.priceUsd).toBeCloseTo(1.02);
      expect(pool.tvlUsd).toBeCloseTo(224_400);
      expect(valuation).toMatchObject({
        kind: "market", observedAtSec: mark.observedAtSec, counterparty: { ...mark, stablecoinId: "eurc-circle" },
      });
    } else {
      expect(pool).toMatchObject({ priceUsd: null, tvlUsd: null });
      expect(valuation).toMatchObject({ kind: "estimated", reason: "counterparty-market-mark-unavailable" });
      expect(valuation.tvlUsd).toBeCloseTo(220_000);
    }
  });

  it("withholds the tracked leg's price when the counter-leg is a NAV token", async () => {
    // USDY is USD-pegged but a NAV token: its USD value comes only from a
    // guarded NAV reference, never a nominal $1 peg print.
    const USDY_ASSET = "USDY:GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6";
    const USDC_HORIZON_ASSET = `USDC:${USDC_ADDRESS.slice(USDC_ADDRESS.indexOf("-") + 1)}`;
    const fetchMock = mockFetch([{
      match: "reserves=USDC%3AGA5Z",
      body: payload([{
        id: POOL_ID,
        fee_bp: 10,
        type: "constant_product",
        reserves: [
          { asset: USDC_HORIZON_ASSET, amount: "100000.0000000" },
          { asset: USDY_ASSET, amount: "90909.0909090" },
        ],
      }]),
    }], { requireMatch: true });
    const stageContext = discoveryContext("usdc-circle", {
      references: { rates: { peggedEUR: 1.08 }, type: "fresh", updatedAt: 1_800_000_000 },
    });

    const result = await crawlHorizonPoolsStage({
      coinTargets: [{ chain: "stellar", address: USDC_ADDRESS, decimals: 7 }],
      context: stageContext.value,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.providerChecks[0]?.status).toBe("success");
    expect(stageContext.pools).toEqual([
      expect.objectContaining({ poolId: `stellar:${POOL_ID}`, stablecoinId: "usdc-circle", priceUsd: null, tvlUsd: null }),
    ]);
  });

  it("follows the Horizon cursor until a short page proves the query ended", async () => {
    // Drive pacing locally so shared-process RPC retries cannot enter this mock.
    vi.useFakeTimers();
    const nextHref = "https://horizon.stellar.org/liquidity_pools?cursor=page2&limit=200";
    const fetchMock = mockFetch([
      {
        match: "reserves=EURC%3AGDHU",
        body: { ...payload(poolRows(200)), _links: { next: { href: nextHref } } },
      },
      { match: "cursor=page2", body: payload(poolRows(5, 200)) },
    ], { requireMatch: true });
    const stageContext = context();

    const pending = crawlHorizonPoolsStage({
      coinTargets: [target()],
      context: stageContext.value,
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.providerChecks).toEqual([
      {
        chain: "stellar",
        address: EURC_ADDRESS,
        provider: "horizon",
        status: "success",
        observedPoolCount: 205,
        paginationComplete: true,
      },
    ]);
    expect(stageContext.pools).toHaveLength(205);
  });

  it("reports a full page without a usable cursor as partial, never a completed query", async () => {
    const fetchMock = mockFetch([{
      match: "reserves=EURC%3AGDHU",
      body: { ...payload(poolRows(200)), _links: { next: { href: "https://evil.example/liquidity_pools" } } },
    }], { requireMatch: true });
    const stageContext = context();

    const result = await crawlHorizonPoolsStage({
      coinTargets: [target()],
      context: stageContext.value,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.providerChecks).toEqual([
      {
        chain: "stellar",
        address: EURC_ADDRESS,
        provider: "horizon",
        status: "degraded",
        observedPoolCount: 200,
        paginationComplete: false,
      },
    ]);
    expect(stageContext.pools).toHaveLength(200);
  });

  it("fails every queried target closed when Horizon returns a malformed payload", async () => {
    mockFetch([{
      match: "horizon.stellar.org/liquidity_pools",
      body: { _embedded: { records: null } },
    }], { requireMatch: true });
    const stageContext = context();

    const result = await crawlHorizonPoolsStage({
      coinTargets: [target()],
      context: stageContext.value,
    });

    expect(result.providerChecks).toEqual([
      {
        chain: "stellar",
        address: EURC_ADDRESS,
        provider: "horizon",
        status: "failure",
        retryable: true,
      },
    ]);
    expect(stageContext.pools).toEqual([]);
  });

  it("quarantines a malformed record, keeps healthy pools and counts only identifiable ones", async () => {
    mockFetch([{
      match: "horizon.stellar.org/liquidity_pools",
      body: payload([poolRow(), { ...poolRow(), id: "not-a-pool-id" }, null]),
    }], { requireMatch: true });
    const stageContext = context();
    const result = await crawlHorizonPoolsStage({ coinTargets: [target()], context: stageContext.value });
    expect(result.providerChecks).toEqual([{
      chain: "stellar", address: EURC_ADDRESS, provider: "horizon", status: "degraded",
      observedPoolCount: 1, paginationComplete: true,
    }]);
    expect(stageContext.pools.map((pool) => pool.poolId)).toEqual([`stellar:${POOL_ID}`]);

    // Unidentifiable counterparties or bad StrKey checksums are quarantined before counting.
    resetHorizonDiscoveryStateForTests();
    vi.unstubAllGlobals();
    const unknown = poolRow();
    unknown.reserves[1]!.asset = "?";
    const badChecksum = poolRow();
    badChecksum.reserves[1]!.asset = badChecksum.reserves[1]!.asset.slice(0, -1) + "A";
    mockFetch([{ match: "horizon.stellar.org/liquidity_pools", body: payload([unknown, badChecksum]) }], { requireMatch: true });
    const malformedOnly = context();
    const degraded = await crawlHorizonPoolsStage({ coinTargets: [target()], context: malformedOnly.value });
    expect(degraded.providerChecks[0]).toMatchObject({ status: "degraded", observedPoolCount: 0, paginationComplete: true });
    expect(malformedOnly.pools).toEqual([]);
  });

  it("contains the stage timeout as a provider failure", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const fetchMock = mockFetch([{ match: "horizon.stellar.org/liquidity_pools", outcomes: [{ stall: true }] }], { requireMatch: true });
    const stageContext = context({ deadlineMs: 1_800_000_000_010 });
    const result = await crawlHorizonPoolsStage({ coinTargets: [target()], context: stageContext.value });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.providerChecks).toEqual([{
      chain: "stellar", address: EURC_ADDRESS, provider: "horizon", status: "failure", retryable: true,
    }]);
  });

  it("keeps Soroban contract-token ids outside Horizon's registered crawl scope", async () => {
    const fetchMock = mockFetch([], { requireMatch: true });
    const stageContext = context();
    const contractToken = "CDWOB6T7SVSMMQN5V3P2OPTBAXOP7DAZHGVW3PYTZIKHVFKN6TBSXR6A";
    const codeContractToken = "EUTBL-CBGV2QFQBBGEQRUKUMCPO3SZOHDDYO6SCP5CH6TW7EALKVHCXTMWDDOF";

    const result = await crawlHorizonPoolsStage({
      coinTargets: [
        target("stellar", contractToken),
        target("stellar", codeContractToken),
        target("ethereum", "0xabc"),
      ],
      context: stageContext.value,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.providerChecks).toEqual([]);
  });

  it("combines a bare issuer deployment with the tracked Stellar asset symbol", async () => {
    const stageContext = context({ stablecoinId: "eurcv-societe-generale-forge" });
    const issuer = "GCEYGIVOLAVBF2TG2RUSGTUJCIN75KEX3NGLMY4VPL4GFE5L355AXW3G";
    const fetchMock = mockFetch([{
      match: `reserves=EURCV%3A${issuer}`,
      body: payload([]),
    }], { requireMatch: true });

    const result = await crawlHorizonPoolsStage({
      coinTargets: [target("stellar", issuer)],
      context: stageContext.value,
    });

    expect(fetchMock.getHistory()[0]?.url).toContain(
      "reserves=EURCV%3AGCEYGIVOLAVBF2TG2RUSGTUJCIN75KEX3NGLMY4VPL4GFE5L355AXW3G",
    );
    expect(result.providerChecks).toEqual([
      {
        chain: "stellar",
        address: issuer,
        provider: "horizon",
        status: "success",
        observedPoolCount: 0,
        paginationComplete: true,
      },
    ]);
  });
});
