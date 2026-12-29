import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RequestFailure,
  RequestSequence,
  requestJson,
  requestJsonWithResponse,
  requestResponse,
} from "@/lib/request";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { z } from "zod";
import { apiFetch, apiFetchWithMeta } from "../api";
import { postMiniAppJson } from "@/app/pharoswatchbot/app/mini-app-api";
import { CancelledError } from "@tanstack/query-core";
import { buildQueryFreshnessGroup, refetchQueryGroup } from "@/lib/query-refetch-group";
import { resolveQueryViewState } from "@/lib/query-view-state";



const expectViewState = (supported: boolean, enabled: boolean) => expect(
  resolveQueryViewState({
    supported,
    enabled,
    hasData: true,
    isLoading: true,
    error: new Error("offline"),
  }),
);

describe("request lifecycle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([200, 503])("keeps the timeout active while the status %i body is being consumed", async (status) => {
    vi.useFakeTimers();
    mockFetch([{
      match: "/slow-body",
      respond: (request) => new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener("abort", () => controller.error(request.signal.reason), { once: true });
            },
          }),
          { status, headers: { "Content-Type": "application/json" } },
        ),
    }], { requireMatch: true });

    const pending = requestJson("/slow-body", { timeoutMs: 50 }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(51);

    await expect(pending).resolves.toMatchObject({ kind: "timeout" });
  });

  it("classifies parent cancellation after a delayed response callback crosses the deadline", async () => {
    vi.useFakeTimers();
    mockFetch([{ match: "/cancelled-callback", body: "ok" }], { requireMatch: true });
    const parent = new AbortController();
    const reason = new DOMException("caller cancelled", "AbortError");
    const pending = requestResponse("/cancelled-callback", { signal: parent.signal, timeoutMs: 10 }, async () => {
      parent.abort(reason);
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 25);
      await promise;
      return "late body";
    });
    const assertion = expect(pending).rejects.toMatchObject({ kind: "aborted", cause: reason });
    await vi.advanceTimersByTimeAsync(30);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("classifies HTTP failures and preserves the error body (unreadable: %s)", async (unreadable) => {
    const response = new Response('{"error":"nope"}', { status: 503 });
    if (unreadable) vi.spyOn(response, "text").mockRejectedValue(new TypeError("unreadable body"));
    mockFetch([{ match: "/unavailable", respond: () => response }], { requireMatch: true });

    await expect(requestJson("/unavailable")).rejects.toMatchObject({
      kind: "http",
      status: 503,
      bodyText: unreadable ? null : '{"error":"nope"}',
    });
  });

  it("validates JSON with a schema-like contract", async () => {
    mockFetch([{ match: "/schema", body: '{"ok":"no"}' }], { requireMatch: true });
    const schema = {
      safeParse: () => ({
        success: false as const,
        error: { issues: [{ path: ["ok"], message: "Expected boolean" }] },
      }),
    };

    await expect(requestJsonWithResponse("/schema", { schema })).rejects.toMatchObject({
      kind: "schema",
      message: "Response schema validation failed: ok: Expected boolean",
    });
  });

  it.each(["init", "explicit"] as const)("composes the %s abort signal", async (source) => {
    mockFetch([{
      match: "/composed-signal",
      outcomes: [{ stall: true }],
    }], { requireMatch: true });
    const initController = new AbortController();
    const explicitController = new AbortController();
    const pending = requestJson("/composed-signal", {
      init: { signal: initController.signal },
      signal: explicitController.signal,
      timeoutMs: null,
    });

    const controller = source === "init" ? initController : explicitController;
    controller.abort(new DOMException(`${source} aborted`, "AbortError"));

    await expect(pending).rejects.toMatchObject({ kind: "aborted", message: "Request was aborted" });
  });

  it("normalizes non-finite timeouts to 10 seconds", async () => {
    vi.useFakeTimers();
    mockFetch([{
      match: "/default-timeout",
      outcomes: [{ stall: true }],
    }], { requireMatch: true });

    const pending = requestJson("/default-timeout", { timeoutMs: Number.POSITIVE_INFINITY });
    const rejection = expect(pending).rejects.toMatchObject({
      kind: "timeout",
      message: "Request timed out after 10000ms",
    });
    await vi.advanceTimersByTimeAsync(10_000);

    await rejection;
  });

  it.each(["resolve", "reject"] as const)("rejects a late %s when a newer request supersedes it", async (settle) => {
    const sequence = new RequestSequence();
    const deferred = Promise.withResolvers<string>();
    const first = sequence.run(() => deferred.promise);
    const second = sequence.run(async () => "second");

    deferred[settle]("first");

    await expect(second).resolves.toBe("second");
    await expect(first).rejects.toBeInstanceOf(RequestFailure);
    await expect(first).rejects.toMatchObject({ kind: "superseded" });
    if (settle === "reject") await expect(first).rejects.toHaveProperty("cause", "first");
  });

  it("preserves a current request's rejection", async () => {
    const error = new Error("current failure");
    await expect(new RequestSequence().run(async () => { throw error; })).rejects.toBe(error);
  });
});

const abortSignalAnyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;

function delayedBody(status = 200, delayMs = 80) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const signal = init?.signal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const abort = () => {
          clearTimeout(timer);
          controller.error(signal?.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        }, delayMs);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      },
    }), { status });
  });
}

describe("body-scoped frontend requests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(AbortSignal, "any", abortSignalAnyDescriptor);
  });

  it.each([200, 503])("keeps the API timeout active while reading status %i bodies", async (status) => {
    vi.useFakeTimers();
    delayedBody(status);
    const pending = apiFetch("/api/test", undefined, undefined, undefined, { timeoutMs: 10 });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "TimeoutError", message: "API request timed out after 10ms",
    });
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
  });

  it("covers metadata response bodies with the same budget", async () => {
    vi.useFakeTimers();
    delayedBody();
    const rejection = expect(apiFetchWithMeta("/api/test", undefined, undefined, undefined, {
      timeoutMs: 10,
    })).rejects.toBeInstanceOf(DOMException);
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
  });

  it.each(["native", "fallback"])("propagates parent cancellation after headers using %s signal merging", async (merger) => {
    vi.useFakeTimers();
    if (merger === "fallback") Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
    delayedBody();
    const parent = new AbortController();
    const reason = new DOMException("query cancelled", "AbortError");
    const pending = apiFetch("/api/test", undefined, undefined, undefined, { signal: parent.signal });
    const rejection = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(1);
    parent.abort(reason);
    await rejection;
  });

  it.each([
    ["init", 200], ["explicit", 200], ["init", 503], ["explicit", 503],
  ] as const)("keeps bespoke requests composed with the %s signal after status %i headers", async (source, status) => {
    vi.useFakeTimers();
    delayedBody(status);
    const init = new AbortController();
    const explicit = new AbortController();
    const rejection = expect(requestJson("/api/test", {
      init: { signal: init.signal }, signal: explicit.signal,
    })).rejects.toMatchObject({ kind: "aborted" });
    await vi.advanceTimersByTimeAsync(1);
    (source === "init" ? init : explicit).abort();
    await rejection;
  });

  it.each([200, 503])("keeps Mini App status %i body reads inside the API deadline", async (status) => {
    vi.useFakeTimers();
    delayedBody(status, 20_000);
    const rejection = expect(postMiniAppJson("/api/telegram-mini-app/session", {}, z.object({
      ok: z.boolean(),
    }))).rejects.toMatchObject({ name: "TimeoutError", message: "API request timed out after 10000ms" });
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
  });

  it("preserves ordinary API and Mini App JSON", async () => {
    vi.useFakeTimers();
    delayedBody();
    const schema = z.object({ ok: z.boolean() });
    const api = apiFetch("/api/test", schema);
    await vi.advanceTimersByTimeAsync(80);
    expect(await api).toEqual({ ok: true });
    const miniApp = postMiniAppJson("/api/telegram-mini-app/session", {}, schema);
    await vi.advanceTimersByTimeAsync(80);
    expect(await miniApp).toEqual({ ok: true });
  });
});

describe("refetchQueryGroup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["returns no failures when every refetch succeeds", () => Promise.resolve({ status: "success", error: null }), () => ({ data: { ok: true } })],
    ["ignores cancelled or aborted refetch failures", () => Promise.reject(new CancelledError()), () => ({ status: "error", error: new DOMException("Aborted", "AbortError") })],
  ] as const)("%s", async (_title, refetch, refetchResult) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await refetchQueryGroup(
      [() => refetch(), () => Promise.resolve(refetchResult())],
      {
        warnLabel: "[refetch] failed",
      },
    );

    expect(result.failures).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("counts fulfilled error-state refetch results as failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error("query failed");

    const result = await refetchQueryGroup([() => Promise.resolve({ status: "error", error: failure })], {
      warnLabel: "[refetch] failed",
    });

    expect(result.failures).toEqual([failure]);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith("[refetch] failed", [failure]);
  });

  it("synthesizes an Error for a fulfilled refetch reporting an error state without a cause", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await refetchQueryGroup([() => Promise.resolve({ status: "error" })], {
      warnLabel: "[refetch] failed",
    });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toBeInstanceOf(Error);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

});

describe("buildQueryFreshnessGroup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds freshness notices, global error, and data presence from query-like entries", async () => {
    const failure = new Error("peg summary failed");
    const refetchStablecoins = vi.fn().mockResolvedValue({ status: "success" });
    const refetchPeg = vi.fn().mockRejectedValue(failure);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const group = buildQueryFreshnessGroup(
      [
        {
          preset: "stablecoins",
          data: { peggedAssets: [] },
          dataUpdatedAt: 100,
          error: null,
          refetch: refetchStablecoins,
        },
        {
          preset: "pegSummary",
          data: undefined,
          dataUpdatedAt: 0,
          error: failure,
          refetch: refetchPeg,
        },
      ],
      {
        warnLabel: "[query-group] refetch failed",
      },
    );

    expect(group.globalError).toBe(failure);
    expect(group.hasAnyData).toBe(true);
    expect(group.queries.map((query) => [query.preset, query.dataUpdatedAt, query.hasData, query.error])).toEqual([
      ["stablecoins", 100, true, null],
      ["pegSummary", 0, false, failure],
    ]);

    const result = await group.refetchAll();
    expect(refetchStablecoins).toHaveBeenCalledOnce();
    expect(refetchPeg).toHaveBeenCalledOnce();
    expect(result.failures).toEqual([failure]);
    expect(warnSpy).toHaveBeenCalledWith("[query-group] refetch failed", [failure]);
  });

  it("honors explicit hasData for falsey-but-valid payloads", () => {
    const group = buildQueryFreshnessGroup([
      {
        label: "Count",
        data: 0,
        dataUpdatedAt: 1,
        error: null,
      },
      {
        label: "Disabled detail",
        data: false,
        dataUpdatedAt: 2,
        hasData: false,
        error: null,
      },
    ]);

    expect(group.hasAnyData).toBe(true);
    expect(group.queries.map((query) => query.hasData)).toEqual([true, false]);
  });

  it("forwards isLoading, awaitingLiveRead, and catchUp into stale queries", () => {
    const catchUp = { observedAt: 1_790_000_000, sources: [{ label: "Source A", lastSucceededAt: 1_789_999_000 }] };
    const group = buildQueryFreshnessGroup([
      {
        preset: "stablecoins",
        data: { peggedAssets: [] },
        dataUpdatedAt: 123,
        isLoading: true,
        awaitingLiveRead: true,
        catchUp,
      },
    ]);

    expect(group.queries[0]).toMatchObject({
      isLoading: true,
      awaitingLiveRead: true,
      catchUp,
    });
  });

});

describe("resolveQueryViewState", () => {
  it("keeps retained data visible with an explicit stale state", () => {
    expect(resolveQueryViewState({ hasData: true, isLoading: false, error: new Error("offline") })).toBe(
      "stale-with-data",
    );
  });

  it("does not translate a failed empty request into an empty state", () => {
    expect(
      resolveQueryViewState({ hasData: false, isLoading: false, error: new Error("offline"), isEmpty: true }),
    ).toBe("unavailable");
  });

  it("distinguishes initial loading, valid empty, and ready data", () => {
    expect(resolveQueryViewState({ hasData: false, isLoading: true, error: null })).toBe("loading");
    expect(resolveQueryViewState({ hasData: true, isLoading: false, error: null, isEmpty: true })).toBe("empty");
    expect(resolveQueryViewState({ hasData: true, isLoading: false, error: null })).toBe("ready");
  });

  describe("gates", () => {
    it("ranks unsupported above deferred above every transport state", () => {
      expectViewState(false, false).toBe("unsupported");
      expectViewState(true, false).toBe("deferred");
    });

    it("keeps error-with-data above loading once the gates pass", () => {
      expectViewState(true, true).toBe("stale-with-data");
    });

    it("lets a surface declare that 'no row' means non-applicable rather than empty", () => {
      expect(
        resolveQueryViewState({ hasData: true, isLoading: false, error: null, isEmpty: true, emptyState: "unsupported" }),
      ).toBe("unsupported");
      expect(
        resolveQueryViewState({ hasData: false, isLoading: false, error: null, emptyState: "unsupported" }),
      ).toBe("unsupported");
      expect(resolveQueryViewState({ hasData: false, isLoading: false, error: null, emptyState: "empty" })).toBe(
        "empty",
      );
    });
  });
});
