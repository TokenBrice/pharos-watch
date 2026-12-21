import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as fetchRetry from "../../../lib/fetch-retry";

import { fetchSubgraphEntities, mergeDexPriceObservationMap } from "../subgraph-helpers";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { SUBGRAPH_PER_CHAIN_TIMEOUT_MS } from "../constants";

describe("subgraph helpers", () => {
  let fetchJsonWithRetryMock: MockInstance<typeof fetchRetry.fetchJsonWithRetry>;

  beforeEach(() => {
    // Fail closed: an unmocked page request must never reach a real subgraph.
    fetchJsonWithRetryMock = vi.spyOn(fetchRetry, "fetchJsonWithRetry").mockImplementation(() => {
      throw new Error("unmocked fetchJsonWithRetry call");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([null, {}, { rows: null }, { rows: {} }, { rows: [] }])(
    "distinguishes malformed collections from a healthy empty source: %j", async (data) => {
      fetchJsonWithRetryMock.mockResolvedValueOnce({ response: new Response(""), body: { data } });
      const result = await fetchSubgraphEntities({
        subgraphUrl: "https://subgraph.example", sourceLabel: "test", chain: "ethereum",
        buildQuery: () => "{ rows { id } }",
        extractEntities: (value) => (value as { rows?: unknown[] } | null)?.rows,
        mapEntity: () => [],
      });
      const healthy = data != null && "rows" in data && Array.isArray(data.rows);
      expect(result.failed).toBe(!healthy);
      expect(result.shouldLogIndex).toBe(healthy);
      expect(result.failureReason).toBe(healthy ? undefined : "malformed-response");
      expect(result.entityCount).toBe(0);
    },
  );

  it("merges price observations without replacing existing rows", () => {
    const target = new Map([["usdc-circle", [{ price: 1, tvl: 100, chain: "ethereum", protocol: "curve" }]]]);
    const source = new Map([
      ["usdc-circle", [{ price: 1.001, tvl: 200, chain: "base", protocol: "aerodrome" }]],
      ["usdt-tether", [{ price: 0.999, tvl: 300, chain: "ethereum", protocol: "curve" }]],
    ]);

    mergeDexPriceObservationMap(target, source);

    expect([...target]).toEqual([
      ["usdc-circle", [
        { price: 1, tvl: 100, chain: "ethereum", protocol: "curve" },
        { price: 1.001, tvl: 200, chain: "base", protocol: "aerodrome" },
      ]],
      ["usdt-tether", [{ price: 0.999, tvl: 300, chain: "ethereum", protocol: "curve" }]],
    ]);
  });

  it("returns an empty result on non-OK subgraph responses", async () => {
    fetchJsonWithRetryMock.mockResolvedValueOnce({
      response: new Response("down", { status: 500 }),
      body: {},
    });

    const result = await fetchSubgraphEntities({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "ethereum",
      buildQuery: () => "{ pools { id } }",
      extractEntities: () => [],
      mapEntity: () => [],
      errorHandling: { warnOnFetchFailure: false },
    });

    expect(result).toEqual({
      entityCount: 0,
      observationCount: 0,
      observations: new Map(),
      shouldLogIndex: false,
      failed: true,
      failureReason: "http",
    });
  });

  it("flags a GraphQL error that produced no entities as a source failure", async () => {
    fetchJsonWithRetryMock.mockResolvedValueOnce({
      response: new Response("", { status: 200 }),
      body: { errors: [{ message: "Type 'Query' has no field 'pairs'" }] },
    });

    const result = await fetchSubgraphEntities({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "base",
      buildQuery: () => "{ pairs { id } }",
      extractEntities: () => [],
      mapEntity: () => [],
      errorHandling: { warnOnGraphQlErrors: false },
    });

    expect(result.failed).toBe(true);
    expect(result.shouldLogIndex).toBe(false);
  });

  it.each([true, false])("logs sanitized errors-only GraphQL diagnostics when enabled=%s", async (warnOnGraphQlErrors) => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fetchJsonWithRetryMock.mockResolvedValueOnce({
        response: new Response(""),
        body: { errors: [{ message: "Exact lookup unavailable at https://gateway.thegraph.com/api/private-token/subgraphs/id/example; api_key=private-token; " + "x".repeat(1_000) }] },
      });
      const result = await fetchSubgraphEntities({
        subgraphUrl: "https://subgraph.example", sourceLabel: "test subgraph", chain: "arbitrum",
        buildQuery: () => "{ pools { id } }",
        extractEntities: (data) => (data as { pools?: unknown[] } | undefined)?.pools,
        mapEntity: () => [],
        errorHandling: { warnOnGraphQlErrors },
      });

      expect(result).toMatchObject({ failed: true, failureReason: "graphql", shouldLogIndex: false, entityCount: 0 });
      expect(warnings).toHaveBeenCalledTimes(warnOnGraphQlErrors ? 1 : 0);
      if (warnOnGraphQlErrors) {
        const diagnostic = JSON.parse(String(warnings.mock.calls[0][0]));
        expect(diagnostic.message).toContain("GraphQL errors for arbitrum");
        expect(diagnostic.metadata.arguments[0]).toContain("Exact lookup unavailable");
        expect(diagnostic.metadata.arguments[0].length).toBeLessThanOrEqual(503);
        expect(JSON.stringify(diagnostic)).not.toContain("private-token");
        expect(JSON.stringify(diagnostic)).not.toContain("https://");
      }
    } finally {
      warnings.mockRestore();
    }
  });

  it.each(["short-page", "http-failure", "graphql-partial"] as const)(
    "retains ordered observations across pagination: %s", async (ending) => {
      fetchJsonWithRetryMock.mockResolvedValueOnce({
        response: new Response(""), body: { data: { rows: [{ id: "a", price: 1 }, { id: "b", price: 2 }] } },
      }).mockResolvedValueOnce(ending === "http-failure"
        ? { response: new Response("", { status: 500 }), body: {} }
        : { response: new Response(""), body: {
          data: { rows: [{ id: "c", price: 3 }] },
          ...(ending === "graphql-partial" ? { errors: [{ message: "other field failed" }] } : {}),
        } });
      const result = await fetchSubgraphEntities<{ id: string; price: number }>({
        subgraphUrl: "https://subgraph.example", sourceLabel: "test", chain: "ethereum",
        pageSize: 2, maxPages: 3,
        buildQuery: (skip) => `{ rows(skip: ${skip}) { id price } }`,
        extractEntities: (data) => (data as { rows: Array<{ id: string; price: number }> }).rows,
        mapEntity: ({ id, price }) => [{
          stablecoinId: "usdc-circle", obs: { price, tvl: 100, chain: "ethereum", protocol: id },
        }],
      });
      expect(fetchJsonWithRetryMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).query))
        .toEqual(["{ rows(skip: 0) { id price } }", "{ rows(skip: 2) { id price } }"]);
      const expected = [
        { price: 1, tvl: 100, chain: "ethereum", protocol: "a" },
        { price: 2, tvl: 100, chain: "ethereum", protocol: "b" },
        ...(ending === "http-failure" ? [] : [{ price: 3, tvl: 100, chain: "ethereum", protocol: "c" }]),
      ];
      expect(result.observations).toEqual(new Map([["usdc-circle", expected]]));
      expect(result.entityCount).toBe(ending === "http-failure" ? 2 : 3);
      expect(result.observationCount).toBe(ending === "http-failure" ? 2 : 3);
      expect(result.failed).toBe(ending === "http-failure");
    },
  );

  it("checks for aborts between paginated subgraph fetches", async () => {
    const controller = new AbortController();
    fetchJsonWithRetryMock.mockImplementationOnce(async () => {
      controller.abort(new Error("stop paging"));
      return {
        response: new Response("", { status: 200 }),
        body: {
          data: {
            rows: [{ id: "pool-a" }],
          },
        },
      };
    });

    await expect(fetchSubgraphEntities<{ id: string }>({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "ethereum",
      pageSize: 1,
      maxPages: 2,
      signal: controller.signal,
      buildQuery: (skip) => `{ rows(skip: ${skip}) { id } }`,
      extractEntities: (data) => (data as { rows?: Array<{ id: string }> } | undefined)?.rows,
      mapEntity: () => [{
        stablecoinId: "usdc-circle",
        obs: { price: 1, tvl: 100_000, chain: "ethereum", protocol: "test" },
      }],
    })).rejects.toThrow("stop paging");

    expect(fetchJsonWithRetryMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * A page whose body streams past the cap while its declared length stays
 * unknown. The capped reader must abort it instead of buffering and parsing it.
 */
function oversizedJsonResponse(padBytes: number): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      // A syntactically valid prefix would parse into rows if the cap were not
      // enforced; the page must never contribute any of them.
      controller.enqueue(encoder.encode('{"data":{"pools":[{"id":"0xpool-affordable"}]},"pad":"'));
      controller.enqueue(encoder.encode("x".repeat(padBytes)));
      controller.enqueue(encoder.encode('"}'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("subgraph page body cap", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails the source as body-over-cap without emitting partial rows", async () => {
    mockFetch(
      [{ match: "subgraph.example", respond: () => oversizedJsonResponse(4096) }],
      { requireMatch: true },
    );

    const result = await fetchSubgraphEntities({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "ethereum",
      buildQuery: () => "{ pools { id } }",
      extractEntities: (data) => (data as { pools?: { id: string }[] } | undefined)?.pools,
      mapEntity: (entity) => [{ stablecoinId: entity.id, obs: { price: 1, tvl: 1, chain: "ethereum", protocol: "uniswap-v3" } }],
      maxResponseBytes: 1024,
      errorHandling: { warnOnFetchFailure: false, warnOnGraphQlErrors: false },
    });

    expect(result.failed).toBe(true);
    expect(result.failureReason).toBe("body-over-cap");
    expect(result.entityCount).toBe(0);
    expect(result.observationCount).toBe(0);
    expect(result.observations.size).toBe(0);
    expect(result.shouldLogIndex).toBe(false);
  });

  it("keeps an in-cap page working under the same options", async () => {
    mockFetch(
      [{
        match: "subgraph.example",
        respond: () => new Response(JSON.stringify({ data: { pools: [{ id: "usdc-circle" }] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      }],
      { requireMatch: true },
    );

    const result = await fetchSubgraphEntities({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "ethereum",
      buildQuery: () => "{ pools { id } }",
      extractEntities: (data) => (data as { pools?: { id: string }[] } | undefined)?.pools,
      mapEntity: (entity) => [{ stablecoinId: entity.id, obs: { price: 1, tvl: 1, chain: "ethereum", protocol: "uniswap-v3" } }],
      maxResponseBytes: 1024,
      errorHandling: { warnOnFetchFailure: false, warnOnGraphQlErrors: false },
    });

    expect(result.failed).toBe(false);
    expect(result.failureReason).toBeUndefined();
    expect(result.entityCount).toBe(1);
    expect([...result.observations.keys()]).toEqual(["usdc-circle"]);
  });
});

describe("subgraph request deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const signal = init.signal!;
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve(Response.json({ data: { pools: [{ id: "pool" }] } }));
      }, 20_000);
      signal.addEventListener("abort", abort, { once: true });
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function fetchPages(maxPages: number) {
    const timeout = createTimeoutSignal({
      timeoutMs: SUBGRAPH_PER_CHAIN_TIMEOUT_MS,
      timeoutReason: new DOMException("chain deadline", "TimeoutError"),
    });
    return fetchSubgraphEntities<{ id: string }>({
      subgraphUrl: "https://subgraph.example",
      sourceLabel: "test subgraph",
      chain: "ethereum",
      signal: timeout.signal,
      pageSize: 1,
      maxPages,
      buildQuery: (skip) => `{ pools(first: 1, skip: ${skip}) { id } }`,
      extractEntities: (data) => (data as { pools: { id: string }[] }).pools,
      mapEntity: () => [],
    }).finally(() => timeout.dispose());
  }

  it("admits a response after 15 seconds within the configured chain deadline", async () => {
    const result = fetchPages(1);
    const assertion = expect(result).resolves.toMatchObject({ entityCount: 1, failed: false });
    await vi.advanceTimersByTimeAsync(SUBGRAPH_PER_CHAIN_TIMEOUT_MS);
    await assertion;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the original chain deadline across later pages", async () => {
    const result = fetchPages(2);
    const assertion = expect(result).rejects.toThrow("chain deadline");
    await vi.advanceTimersByTimeAsync(SUBGRAPH_PER_CHAIN_TIMEOUT_MS);
    await assertion;
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
