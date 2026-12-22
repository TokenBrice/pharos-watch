import { afterEach, describe, expect, it, vi } from "vitest";
import { CURVE_NATIVE_DISCOVERY_CHAINS } from "@shared/lib/dex-deployment-coverage";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { fetchJsonWithRetry } from "../../../lib/fetch-retry";
import { crawlCurvePoolsStage } from "../crawl-curve-pools";
import { createCrawlStageContext } from "../staged-pool";
import { DEX_LIQUIDITY_POOL_MIN_TVL_USD } from "../../dex-liquidity/constants";

vi.mock("../../../lib/fetch-retry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/fetch-retry")>()),
  fetchJsonWithRetry: vi.fn(),
}));

function target(chain: string, index: number): ContractDeployment {
  return { chain, address: `0x${index.toString(16).padStart(40, "0")}`, decimals: 18 };
}

describe("Curve discovery pool fetching", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("serializes larger census responses while preserving chain order", async () => {
    const chains = [...CURVE_NATIVE_DISCOVERY_CHAINS].slice(0, 4).concat("monad", "plasma");
    let activeRequests = 0;
    let maxActiveRequests = 0;
    const requestOrder: string[] = [];

    vi.mocked(fetchJsonWithRetry).mockImplementation(async (url) => {
      const chain = String(url).split("/").pop()!;
      requestOrder.push(chain);
      activeRequests++;
      maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, chain === chains[0] ? 5 : 1));
      activeRequests--;
      return {
        response: new Response(null, { status: 200 }),
        body: { data: { poolData: [] } },
      } as never;
    });

    const result = await crawlCurvePoolsStage({
      coinTargets: chains.map((chain, index) => target(chain, index + 1)),
      context: createCrawlStageContext({
        stablecoinId: "test-coin",
        knownPoolIds: new Set(),
        nowSec: 1_800_000_000,
        pools: [],
      }),
    });

    expect(vi.mocked(fetchJsonWithRetry).mock.calls.map(([url]) => String(url))).toContain("https://api-core.curve.finance/v1/getPools/all/monad");
    expect(maxActiveRequests).toBe(1);
    expect(requestOrder.slice(0, 2)).toEqual(chains.slice(0, 2));
    expect(result.providerChecks.map((check) => check.chain)).toEqual(chains);
    expect(vi.mocked(fetchJsonWithRetry).mock.calls[0]?.[3]).toEqual({
      timeoutMs: 8_000,
      maxResponseBytes: 8 * 1024 * 1024,
      returnFinalResponse: true,
    });
  });

  it.each(["gnosis", "monad"])("counts eligible pools and preserves incomplete Lite valuation on %s", async (chain) => {
    const first = target(chain, 10);
    const second = target(chain, 11);
    const unpriced = target(chain, 13);
    const floor = DEX_LIQUIDITY_POOL_MIN_TVL_USD;
    vi.mocked(fetchJsonWithRetry).mockClear();
    vi.mocked(fetchJsonWithRetry).mockResolvedValue({
      response: new Response(null, { status: 200 }),
      body: { data: { poolData: [
        { usdTotal: floor, coins: [{ address: first.address.toUpperCase().replace("0X", "0x") }] },
        { usdTotal: floor + 1, coins: [{ address: first.address }, { address: second.address }] },
        { usdTotal: floor + 1, coins: [{ address: target(chain, 12).address }] },
        { usdTotal: floor + 1, isBroken: true, coins: [{ address: first.address }] },
        { usdTotal: floor + 1, isBroken: true, coins: [{ address: null }] },
        { usdTotal: floor - 1, coins: [{ address: second.address }] },
        { usdTotal: 0, coins: [{ address: unpriced.address }] },
      ] } },
    } as never);
    const censusCache = new Map();
    const crawl = (coinTargets: ContractDeployment[]) => crawlCurvePoolsStage({
      coinTargets, censusCache,
      context: createCrawlStageContext({
        stablecoinId: "test", knownPoolIds: new Set(), nowSec: 1_800_000_000, pools: [],
      }),
    });
    const result = await crawl([first, second, unpriced]);
    expect((await crawl([second])).providerChecks).toEqual([result.providerChecks[1]]);
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetchJsonWithRetry).mock.calls[0]?.[0])).toContain(chain === "gnosis" ? "/xdai" : "/monad");
    const status = chain === "monad" ? "degraded" : "success";
    expect(result.providerChecks).toEqual([
      { chain, address: first.address, provider: "curve", status: "success", observedPoolCount: 2 },
      { chain, address: second.address, provider: "curve", status, observedPoolCount: 1 },
      { chain, address: unpriced.address, provider: "curve", status, ...(chain === "gnosis" ? { observedPoolCount: 0 } : {}) },
    ]);
  });

  it.each([
    ["malformed response", async () => ({ response: new Response(null, { status: 200 }), body: {} })],
    ["transport failure", async () => { throw new Error("timeout"); }],
  ])("keeps a %s retryable instead of recording a provider outage", async (_label, fetchResult) => {
    const deployment = target("ethereum", 1);
    vi.mocked(fetchJsonWithRetry).mockReset().mockImplementationOnce(fetchResult as never)
      .mockResolvedValue({ response: new Response(), body: { data: { poolData: [] } } } as never);
    const censusCache = new Map();
    const crawl = () => crawlCurvePoolsStage({
      coinTargets: [deployment], censusCache,
      context: createCrawlStageContext({
        stablecoinId: "test",
        knownPoolIds: new Set(),
        nowSec: 1_800_000_000,
        pools: [],
      }),
    });

    const result = await crawl();
    // The failed census is not cached: the next coin re-reads it.
    expect((await crawl()).providerChecks[0]).toMatchObject({ status: "success", observedPoolCount: 0 });
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(2);
    expect(result.providerChecks).toEqual([{
      chain: deployment.chain,
      address: deployment.address,
      provider: "curve",
      status: "failure",
      retryable: true,
    }]);
  });

  it("reads an Ethereum census larger than the former 4 MiB ceiling", async () => {
    const address = "0x1111111111111111111111111111111111111111";
    const payload = JSON.stringify({
      data: { poolData: [{ usdTotal: 100_000, coins: [{ address }] }] },
      padding: "x".repeat(4 * 1024 * 1024),
    });
    const actualFetchRetry = await vi.importActual<typeof import("../../../lib/fetch-retry")>(
      "../../../lib/fetch-retry",
    );
    vi.mocked(fetchJsonWithRetry).mockImplementation(actualFetchRetry.fetchJsonWithRetry);
    const fetchMock = vi.fn(async () => new Response(payload));
    vi.stubGlobal("fetch", fetchMock);

    const result = await crawlCurvePoolsStage({
      coinTargets: [{ chain: "ethereum", address, decimals: 18 }],
      context: createCrawlStageContext({
        stablecoinId: "test", knownPoolIds: new Set(), nowSec: 1_800_000_000, pools: [],
      }),
    });

    expect(result.providerChecks).toEqual([
      { chain: "ethereum", address, provider: "curve", status: "success", observedPoolCount: 1 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
