import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectEndpointProbes, ENDPOINT_GROUPS, ENDPOINT_PROBE_CONCURRENCY } from "../use-endpoint-probes";
import { getProbePaths } from "@shared/lib/api-endpoints/selectors";

const mockResponse = (body: BodyInit, init?: ResponseInit) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, init));

describe("collectEndpointProbes", () => {
  it("leaves keyed-only DEX history to the server probe cohort", () => {
    const path = "/api/dex-liquidity-history?stablecoin=usdt-tether";
    expect(getProbePaths("public")).toContain(path);
    expect(ENDPOINT_GROUPS.public).not.toContain(path);
    expect(ENDPOINT_GROUPS.public).toContain("/api/supply-history?stablecoin=usdt-tether");
  });
  it("uses the published blacklist component while raw gap counts include queued proofs", async () => {
    mockResponse(JSON.stringify({
      status: "healthy", warnings: [],
      blacklist: { missingAmounts: 5, missingRatio: 0.05, recentMissingAmounts: 0 },
      components: [{ id: "blacklist", state: "operational" }],
    }));
    const [probe] = await collectEndpointProbes(["/api/health"]);
    expect(probe).toMatchObject({ semanticStatus: "healthy" });
    expect(probe.semanticDetail).toBeNull();
  });

  it("admits explicit unavailable blacklist evidence as a degraded observation, not invalid JSON", async () => {
    mockResponse(JSON.stringify({
      status: "degraded", warnings: [], blacklist: { missingAmounts: null, missingRatio: null,
        recentMissingAmounts: null, unavailableReason: "blacklist-read-failed" },
    }));
    const [probe] = await collectEndpointProbes(["/api/health"]);
    expect(probe).toMatchObject({ semanticStatus: "degraded", semanticDetail: "Blacklist health evidence unavailable." });
    expect(probe.error).toBeUndefined();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels unread bodies for non-semantic probe routes", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const json = vi.fn();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel },
      json,
    } as unknown as Response);

    const result = await collectEndpointProbes(["/api/chains"]);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(json).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(result).toEqual([
      expect.objectContaining({
        path: "/api/chains",
        status: 200,
      }),
    ]);
    expect(result[0]).not.toHaveProperty("semanticStatus");
  });

  it.each([
    ["parses semantic probe routes via endpoint metadata", { status: 200 }, "degraded", "health", "Health cache is delayed.", "degraded", ["Health cache is delayed."]],
    ["lets stale freshness Warning severity override healthy parsed semantics", { status: 200, headers: { Warning: '110 - "Response is stale (7200s old, max 900s)"' } }, "stale", "freshness", '110 - "Response is stale (7200s old, max 900s)"', "healthy", []],
  ] as const)("%s", async (_title, init, semanticStatus, semanticScope, semanticDetail, status, warnings) => {
    mockResponse(JSON.stringify({
      status,
      warnings,
      blacklist: { missingAmounts: 0, missingRatio: 0, recentMissingAmounts: 0 },
    }), init);

    const result = await collectEndpointProbes(["/api/health"]);

    expect(result[0]).toEqual(
      expect.objectContaining({
        path: "/api/health",
        status: 200,
        semanticStatus,
        semanticScope,
        semanticDetail,
      }),
    );
  });

  it.each<[string, string, ResponseInit, string, string?]>([
    ["marks malformed semantic probe JSON as stale instead of transport-healthy", "not-json", { status: 200, headers: { "Content-Type": "application/json" } }, "Invalid JSON from health probe"],
    ["refuses a healthy verdict from a health body with no gap evidence", JSON.stringify({ status: "healthy", warnings: [] }), { status: 200 }, "Invalid health probe response"],
    ["marks semantic probe contract mismatches as stale", JSON.stringify({ status: "ok" }), { status: 200 }, "Invalid health probe response", "Response did not match the health probe contract."],
  ])("%s", async (_title, body, init, error, semanticDetail) => {
    mockResponse(body, init);

    const result = await collectEndpointProbes(["/api/health"]);

    expect(result[0]).toEqual(
      expect.objectContaining({
        path: "/api/health",
        status: 200,
        semanticStatus: "stale",
        semanticScope: "health",
        ...(semanticDetail ? { semanticDetail } : {}),
        error,
      }),
    );
  });

  it.each([
    ["routes admin probe paths through the same-origin proxy", ENDPOINT_GROUPS.admin[0]!],
    ["preserves admin probe query strings when using the same-origin proxy", "/api/status-history?limit=10"],
  ])("%s", async (_title, adminPath) => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel },
    } as unknown as Response);

    const result = await collectEndpointProbes([adminPath]);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/admin${adminPath.slice("/api".length)}`);
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ headers: undefined }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(result[0]).toEqual(expect.objectContaining({ path: adminPath, status: 200 }));
  });

  it.each<[string, string, string, string | null, string | null]>([
    ["classifies a stale Warning header as a data-health signal", "/api/stress-signals", '110 - "Response is stale (7200s old, max 900s)"', null, "stale"],
    ["treats a newly scheduled stablecoin-detail refresh as expected stale-while-revalidate", "/api/stablecoin/pyusd-paypal", '110 - "Stablecoin detail cache is stale; refresh scheduled"', "301", null],
    ["classifies a persistently aging scheduled detail refresh as stale", "/api/stablecoin/pyusd-paypal", '110 - "Stablecoin detail cache is stale; refresh scheduled"', "601", "stale"],
    ["keeps a failed scheduled-refresh warning stale inside the grace window", "/api/stablecoin/pyusd-paypal", '110 - "Stablecoin detail cache is stale; refresh failed"', "301", "stale"],
    ["preserves degraded freshness Warning severity on 200 responses", "/api/chains", '110 - "Response is degraded (3600s old, max 1800s)"', null, "degraded"],
  ])("%s", async (_title, path, warning, ageSeconds, semanticStatus) => {
    mockResponse("{}", {
      status: 200,
      headers: {
        Warning: warning,
        ...(ageSeconds === null ? {} : { "X-Data-Age": ageSeconds }),
      },
    });

    const [probe] = await collectEndpointProbes([path]);

    if (semanticStatus === null) {
      // Inside the scheduled-refresh grace the warning is expected, not a
      // data-health signal: no freshness semantics may surface.
      expect(probe).toEqual(expect.objectContaining({ path, status: 200 }));
      expect(probe).not.toHaveProperty("semanticStatus");
      expect(probe).not.toHaveProperty("semanticScope");
      return;
    }
    expect(probe).toEqual(
      expect.objectContaining({
        path,
        status: 200,
        semanticStatus,
        semanticScope: "freshness",
        semanticDetail: warning,
      }),
    );
  });

  it("associates each probe result with its request path when responses settle out of order", async () => {
    const paths = ["/api/probe-first", "/api/probe-second", "/api/probe-third"];
    const statuses = [200, 404, 202];
    const deferreds = paths.map(() => Promise.withResolvers<Response>());
    let started = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => deferreds[started++]!.promise);

    const probePromise = collectEndpointProbes(paths);
    await Promise.resolve();
    expect(started).toBe(paths.length);

    // Settle in reverse order; results must still line up with request order.
    for (let index = paths.length - 1; index >= 0; index -= 1) {
      deferreds[index]!.resolve(new Response("", { status: statuses[index]! }));
    }

    await expect(probePromise).resolves.toEqual(
      paths.map((path, index) => expect.objectContaining({ path, status: statuses[index] })),
    );
  });

  it("rejects the fan-out when aborted and never starts queued probes", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    const preAborted = new AbortController();
    preAborted.abort();
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    await expect(collectEndpointProbes(["/api/chains"], preAborted.signal)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();

    // Aborted mid-flight: in-flight probes settle, then the queue halts.
    const paths = Array.from({ length: ENDPOINT_PROBE_CONCURRENCY + 2 }, (_value, index) => `/api/abort-${index}`);
    const deferreds = paths.map(() => Promise.withResolvers<Response>());
    let started = 0;
    fetchMock.mockImplementation(() => deferreds[started++]!.promise);

    const controller = new AbortController();
    const probePromise = collectEndpointProbes(paths, controller.signal);
    await Promise.resolve();
    expect(started).toBe(ENDPOINT_PROBE_CONCURRENCY);

    controller.abort();
    for (const deferred of deferreds.slice(0, ENDPOINT_PROBE_CONCURRENCY)) {
      deferred.resolve(new Response("", { status: 200 }));
    }

    await expect(probePromise).rejects.toThrow();
    expect(started).toBe(ENDPOINT_PROBE_CONCURRENCY);
  });

  it("returns an error result for one failed fetch while sibling paths complete", async () => {
    const paths = ["/api/probe-ok-a", "/api/probe-fails", "/api/probe-ok-b"];
    const deferreds = paths.map(() => Promise.withResolvers<Response>());
    let started = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => deferreds[started++]!.promise);

    const probePromise = collectEndpointProbes(paths);
    await Promise.resolve();

    deferreds[0]!.resolve(new Response("", { status: 200 }));
    deferreds[1]!.reject(new Error("boom"));
    deferreds[2]!.resolve(new Response("", { status: 200 }));

    await expect(probePromise).resolves.toEqual([
      expect.objectContaining({ path: paths[0], status: 200 }),
      expect.objectContaining({ path: paths[1], status: null, error: "Network request failed" }),
      expect.objectContaining({ path: paths[2], status: 200 }),
    ]);
  });

  it("returns the existing timeout error shape", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
          });
        }),
    );

    const resultPromise = collectEndpointProbes(["/api/chains"]);

    await vi.advanceTimersByTimeAsync(5_000);

    await expect(resultPromise).resolves.toEqual([
      expect.objectContaining({
        path: "/api/chains",
        status: null,
        error: "Browser probe timed out",
      }),
    ]);
  });

  it("limits concurrent browser probes to avoid transport saturation", async () => {
    const paths = Array.from({ length: ENDPOINT_PROBE_CONCURRENCY + 2 }, (_value, index) => `/api/test-${index}`);
    const deferreds = paths.map(() => Promise.withResolvers<Response>());
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const deferred = deferreds[started.length]!;
      started.push(String(input));
      active += 1;
      maxActive = Math.max(maxActive, active);
      return deferred.promise.finally(() => {
        active -= 1;
      });
    });

    const probePromise = collectEndpointProbes(paths);
    await Promise.resolve();

    expect(started).toHaveLength(ENDPOINT_PROBE_CONCURRENCY);

    deferreds[0]!.resolve(new Response(""));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(started).toHaveLength(ENDPOINT_PROBE_CONCURRENCY + 1);

    for (const deferred of deferreds.slice(1)) {
      deferred.resolve(new Response(""));
    }

    await probePromise;

    expect(maxActive).toBe(ENDPOINT_PROBE_CONCURRENCY);
  });
});
