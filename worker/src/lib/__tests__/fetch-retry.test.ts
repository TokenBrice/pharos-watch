import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, jsonResponse } from "@shared/test-utils/mock-fetch";
import type * as AbortModule from "../abort";
import { FetchRequestNotStartedError } from "../abort";

const {
  sleepWithSignalMock,
  throwIfAbortedMock,
} = vi.hoisted(() => ({
  sleepWithSignalMock: vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => undefined),
  throwIfAbortedMock: vi.fn(),
}));

vi.mock("../abort", async (importOriginal) => ({
  ...(await importOriginal<typeof AbortModule>()),
  sleepWithSignal: sleepWithSignalMock,
  throwIfAborted: throwIfAbortedMock,
}));

import {
  fetchBinaryWithRetry,
  fetchJsonWithRetry,
  fetchTextWithRetry,
  fetchWithRetry,
} from "../fetch-retry";

function neverEndingResponse(prefix = ""): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (prefix) {
        controller.enqueue(encoder.encode(prefix));
      }
    },
  }));
}

function streamedResponse(
  chunks: Uint8Array[],
  headers?: HeadersInit,
): { response: Response; cancel: ReturnType<typeof vi.fn> } {
  let index = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk) {
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
    cancel,
  }, { highWaterMark: 0 });
  return { response: new Response(body, { headers }), cancel };
}

const encode = (value: string) => new TextEncoder().encode(value);

function warnRecords(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap((call: unknown[]) => {
    try {
      return [JSON.parse(String(call[0])) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

const silenceWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

describe("fetchWithRetry", () => {
  beforeEach(() => {
    sleepWithSignalMock.mockClear();
    throwIfAbortedMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([fetchWithRetry, fetchJsonWithRetry, fetchTextWithRetry, fetchBinaryWithRetry])(
    "distinguishes a denied first request from a transport failure",
    async (fetchBody) => {
      const fetchSpy = mockFetch([], { requireMatch: true });
      const pending = fetchBody("https://example.com", undefined, 0, { beforeRequest: () => false });
      await expect(pending).rejects.toBeInstanceOf(FetchRequestNotStartedError);
      await expect(pending).rejects.toMatchObject({ reason: "admission-denied", attemptsStarted: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("distinguishes an expired deadline before any request", async () => {
    const fetchSpy = mockFetch([], { requireMatch: true });
    const beforeRequest = vi.fn(() => true);
    const pending = fetchJsonWithRetry("https://example.com", undefined, 0, {
      deadlineMs: Date.now() - 1, beforeRequest,
    });
    await expect(pending).rejects.toBeInstanceOf(FetchRequestNotStartedError);
    await expect(pending).rejects.toMatchObject({ reason: "deadline-exceeded", attemptsStarted: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beforeRequest).not.toHaveBeenCalled();
  });

  it("aborts without starting fetch when onAttemptStart returns false or deadline expires during async beforeRequest", async () => {
    const fetchSpy = mockFetch([], { requireMatch: true });
    const pendingDenied = fetchJsonWithRetry("https://example.com", undefined, 0, {
      onAttemptStart: () => false,
    });
    await expect(pendingDenied).rejects.toBeInstanceOf(FetchRequestNotStartedError);
    await expect(pendingDenied).rejects.toMatchObject({ reason: "admission-denied", attemptsStarted: 0 });

    let nowMs = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const onAttemptStart = vi.fn(() => true);
    try {
      const pendingExpired = fetchJsonWithRetry("https://example.com", undefined, 0, {
        deadlineMs: nowMs + 2_500,
        beforeRequest: async () => {
          nowMs += 5_000;
          return true;
        },
        onAttemptStart,
      });
      await expect(pendingExpired).rejects.toBeInstanceOf(FetchRequestNotStartedError);
      await expect(pendingExpired).rejects.toMatchObject({ reason: "deadline-exceeded", attemptsStarted: 0 });
      expect(onAttemptStart).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves genuine failed attempts when a retry is denied", async () => {
    const fetchSpy = mockFetch([{ match: () => true, outcomes: [new TypeError("connection reset")] }]);
    const beforeRequest = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const warnSpy = silenceWarn();
    try {
      const pending = fetchJsonWithRetry("https://example.com", undefined, 1, { beforeRequest });
      await expect(pending).rejects.toMatchObject({ reason: "admission-denied", attemptsStarted: 1 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(beforeRequest).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports rejected intake once without retrying oversized bodies", async () => {
    const onBodyRead = vi.fn();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("12345"))
      .mockResolvedValueOnce(new Response("{}")));
    const result = await fetchJsonWithRetry("https://example.test", undefined, 1, { maxResponseBytes: 4, onBodyRead });
    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(onBodyRead.mock.calls.map(([value]) => value)).toEqual([
      { intakeBytes: 5, declaredBytes: null, limitBytes: 4, outcome: "rejected" },
    ]);
  });

  it("caps raw 429 passthrough before rebuilding a Response", async () => {
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encode("12345")); }, cancel,
    }), { status: 429 })));
    await expect(fetchWithRetry("https://example.test", undefined, 0, {
      passthroughStatuses: [429], maxResponseBytes: 4, throwOnFinalNetworkError: true,
    })).rejects.toMatchObject({ code: "resource-budget-exceeded" });
    expect(cancel).toHaveBeenCalledOnce();
  });


  it.each([200, 429])("cancels the body when validateResponse rejects a %s before retrying", async (status) => {
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ cancel }), {
      status, headers: { "Retry-After": "1" },
    })));
    const validateResponse = () => { throw new Error("bad content-type"); };
    await expect(fetchJsonWithRetry("https://example.test", undefined, 1, {
      passthroughStatuses: [429], validateResponse, throwOnFinalNetworkError: true,
    })).rejects.toThrow("bad content-type");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("passes through configured non-ok statuses", async () => {
    const fetchMock = mockFetch([{ match: () => true, body: { error: "unprocessable" }, status: 422 }]);

    const res = await fetchWithRetry(
      "https://example.com/token",
      undefined,
      1,
      { passthroughStatuses: [404, 422] },
    );

    expect(res?.status).toBe(422);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepWithSignalMock).not.toHaveBeenCalled();
  });

  it("retains passthrough404 compatibility", async () => {
    const fetchMock = mockFetch([{ match: () => true, body: { error: "not found" }, status: 404 }]);

    const res = await fetchWithRetry(
      "https://example.com/token",
      undefined,
      1,
      { passthrough404: true },
    );

    expect(res?.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-passthrough 404 responses", async () => {
    const fetchMock = mockFetch([{ match: () => true, body: { error: "not found" }, status: 404 }]);

    const res = await fetchWithRetry("https://example.com/token", undefined, 2);

    expect(res).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepWithSignalMock).not.toHaveBeenCalled();
  });

  it("returns and consumes the first HTTP response in network-only retry mode", async () => {
    const first = new Response("upstream down", { status: 503 });
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [{ response: first }, { body: "should not be requested" }],
    }]);

    const result = await fetchTextWithRetry(
      "https://example.com/provider",
      undefined,
      2,
      { retryMode: "network-only", returnFinalResponse: true },
    );

    expect(result).toMatchObject({ response: first, body: "upstream down" });
    expect(first.bodyUsed).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepWithSignalMock).not.toHaveBeenCalled();
  });

  it("retries thrown transport failures and can preserve the final error", async () => {
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [new TypeError("network unavailable"), new TypeError("network unavailable")],
    }]);
    const warnSpy = silenceWarn();

    try {
      await expect(fetchTextWithRetry(
        "https://example.com/provider",
        undefined,
        1,
        { retryMode: "network-only", throwOnFinalNetworkError: true },
      )).rejects.toThrow("network unavailable");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([
    ["retries 429 responses before succeeding", 1000, () => fetchWithRetry("https://example.com/token", undefined, 1), 429, "1", "slow down"],
    ["caps provider-controlled retry delays when configured", 5000, () => fetchWithRetry(
      "https://example.com/token",
      undefined,
      1,
      { maxRetryDelayMs: 5000 },
    ), 429, "120", "slow down"],
    ["honors Retry-After on 503 responses before succeeding", 3000, () => fetchWithRetry("https://example.com/token", undefined, 1), 503, "3", "unavailable"],
  ] as const)("%s", async (_title, delayMs, request, status, retryAfter, error) => {
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [
        { body: { error }, status, headers: { "Retry-After": retryAfter } },
        { body: { ok: true } },
      ],
    }]);

    const res = await request();

    expect(res?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepWithSignalMock).toHaveBeenCalledWith(delayMs, undefined);
  });

  it("clamps an HTTP retry wait to the deadline budget", async () => {
    mockFetch([{
      match: () => true,
      outcomes: [
        { body: { error: "slow down" }, status: 429, headers: { "Retry-After": "60" } },
        { body: { ok: true } },
      ],
    }]);

    const result = await fetchJsonWithRetry("https://example.com/token", undefined, 1, {
      deadlineMs: Date.now() + 5_000,
    });

    expect(result?.body).toEqual({ ok: true });
    expect(sleepWithSignalMock).toHaveBeenCalledTimes(1);
    const [delay] = sleepWithSignalMock.mock.calls[0];
    expect(delay).toBeLessThanOrEqual(5_000);
  });

  it("handles a Response-like 429 without headers", async () => {
    const rateLimitedResponse = new Response("rate limited", { status: 429 });
    const cancel = vi.spyOn(rateLimitedResponse.body!, "cancel");
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [{ response: rateLimitedResponse }, { body: { ok: true } }],
    }]);

    const res = await fetchWithRetry("https://example.com/token", undefined, 1);

    expect(res?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(sleepWithSignalMock).toHaveBeenCalledWith(5000, undefined);
  });

  it("preserves fallback backoff for a malformed Retry-After header", async () => {
    mockFetch([{
      match: () => true,
      outcomes: [
        { body: "rate limited", status: 429, headers: { "Retry-After": "later-ish" } },
        { body: { ok: true } },
      ],
    }]);

    await fetchWithRetry("https://example.com/token", undefined, 1);

    expect(sleepWithSignalMock).toHaveBeenCalledWith(5000, undefined);
  });

  it("waits on Retry-After before returning passthrough 429 responses", async () => {
    const rateLimitedResponse = jsonResponse({ error: "slow down" }, 429, { "Retry-After": "2" });
    sleepWithSignalMock.mockImplementationOnce(async () => {
      expect(rateLimitedResponse.bodyUsed).toBe(true);
    });
    const fetchMock = mockFetch([{ match: () => true, respond: () => rateLimitedResponse }]);

    const res = await fetchWithRetry(
      "https://example.com/token",
      undefined,
      0,
      { passthroughStatuses: [429] },
    );

    expect(res).not.toBe(rateLimitedResponse);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepWithSignalMock).toHaveBeenCalledWith(2000, undefined);
    await expect(res?.json()).resolves.toEqual({ error: "slow down" });
  });

  it("uses an explicit safe URL in retry logs without changing the fetched URL", async () => {
    const fetchMock = mockFetch([{ match: () => true, body: "bad gateway", status: 520 }]);
    const warnSpy = silenceWarn();

    await fetchWithRetry(
      "https://example.com/secret-token/resource",
      undefined,
      0,
      { logUrl: "https://example.com/<redacted>/resource" },
    );

    expect(fetchMock).toHaveBeenCalledWith("https://example.com/secret-token/resource", expect.any(Object));
    expect(warnRecords(warnSpy)).toContainEqual(expect.objectContaining({
      event: "fetch_retry_http_error",
      status: 520,
      metadata: expect.objectContaining({ url: "[url]" }),
    }));
    expect(warnSpy.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain("secret-token");
    warnSpy.mockRestore();
  });

  it("redacts known provider URLs in retry logs by default", async () => {
    mockFetch([{ match: () => true, body: "bad gateway", status: 520 }]);
    const warnSpy = silenceWarn();

    await fetchWithRetry(
      "https://eth-mainnet.g.alchemy.com/v2/real-secret-key",
      undefined,
      0,
    );

    expect(warnRecords(warnSpy)).toContainEqual(expect.objectContaining({
      event: "fetch_retry_http_error",
      metadata: expect.objectContaining({ url: "[url]" }),
    }));
    expect(warnSpy.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain("real-secret-key");
    warnSpy.mockRestore();
  });

  it("backs off on 529 overload responses before succeeding", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    try {
      const fetchMock = mockFetch([{
        match: () => true,
        outcomes: [
          { body: { error: "overloaded" }, status: 529 },
          { body: { error: "still overloaded" }, status: 529 },
          { body: { ok: true } },
        ],
      }]);

      const res = await fetchWithRetry("https://example.com/token", undefined, 2);

      expect(res?.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(sleepWithSignalMock).toHaveBeenNthCalledWith(1, 5000, undefined);
      expect(sleepWithSignalMock).toHaveBeenNthCalledWith(2, 10000, undefined);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it.each([[0, undefined, 500, 1000], [0.99, 1500, 995, 1500]] as const)("jitters and caps HTTP and timeout sleeps (%s)", async (random, maxRetryDelayMs, first, second) => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(random);
    try {
      const fetchSpy = mockFetch([{
        match: "https://example.com/token",
        outcomes: [
          { body: "service unavailable", status: 503 },
          new DOMException("timeout", "TimeoutError"),
          { body: { ok: true } },
        ],
      }], { requireMatch: true });

      const res = await fetchWithRetry("https://example.com/token", undefined, 2, { maxRetryDelayMs });

      expect(res?.ok).toBe(true);
      expect(fetchSpy.getHistory()).toEqual([
        { url: "https://example.com/token", method: "GET", headers: {}, body: null },
        { url: "https://example.com/token", method: "GET", headers: {}, body: null },
        { url: "https://example.com/token", method: "GET", headers: {}, body: null },
      ]);
      expect(sleepWithSignalMock).toHaveBeenNthCalledWith(1, first, undefined);
      expect(sleepWithSignalMock).toHaveBeenNthCalledWith(2, second, undefined);
      expect(() => fetchSpy.assertAllOutcomesUsed()).not.toThrow();
    } finally {
      randomSpy.mockRestore();
    }
  });

  it("keeps the per-attempt timeout active while reading text bodies", async () => {
    vi.useFakeTimers();
    const warnSpy = silenceWarn();
    try {
      const fetchMock = mockFetch([{ match: () => true, respond: () => neverEndingResponse("partial") }]);

      const resultPromise = fetchTextWithRetry(
        "https://example.com/slow.txt",
        undefined,
        0,
        { timeoutMs: 5 },
      );

      const expectation = expect(resultPromise).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(5);
      await expectation;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnRecords(warnSpy)).toContainEqual(expect.objectContaining({
        event: "fetch_retry_attempt_failed",
        errorName: "TimeoutError",
      }));
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves raw response behavior when a body exceeds the configured wrapper limit", async () => {
    const response = new Response("raw response", { headers: { "Content-Length": "12" } });
    mockFetch([{ match: () => true, respond: () => response }]);

    const result = await fetchWithRetry(
      "https://example.com/raw",
      undefined,
      0,
      { maxResponseBytes: -1 },
    );

    expect(result).toBe(response);
    await expect(result?.text()).resolves.toBe("raw response");
  });

  it.each([
    ["JSON", fetchJsonWithRetry],
    ["text", fetchTextWithRetry],
  ])("stops after the first oversized %s response", async (_label, fetchBody) => {
    const warnSpy = silenceWarn();
    try {
      for (const declared of [true, false]) {
        const { response, cancel } = declared
          ? streamedResponse([encode("{}")], { "Content-Length": "6" })
          : streamedResponse([encode('{"a":'), encode("1"), encode("}")]);
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
        expect(await fetchBody("https://example.com", undefined, 2, { maxResponseBytes: 5 })).toBeNull();
        expect(fetch).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledOnce();
        expect(warnRecords(warnSpy)).toEqual([expect.objectContaining({
          event: "fetch_retry_attempt_failed", errorName: "ResponseBodyTooLargeError",
          metadata: expect.objectContaining({ maxBytes: 5, observedBytes: 6 }),
        })]);
        warnSpy.mockClear();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("retries a 200 response whose body is not JSON, then gives up with null", async () => {
    const fetchMock = mockFetch([{
      match: () => true,
      respond: () => new Response("not json"),
    }]);
    const warnSpy = silenceWarn();

    try {
      const result = await fetchJsonWithRetry(
        "https://example.com/not-json.json",
        undefined,
        2,
      );

      expect(result).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(warnRecords(warnSpy).filter((record) =>
        record.event === "fetch_retry_attempt_failed"
      )).toEqual([
        expect.objectContaining({ errorName: "SyntaxError" }),
        expect.objectContaining({ errorName: "SyntaxError" }),
        expect.objectContaining({ errorName: "SyntaxError" }),
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("parses a JSON body regardless of content type", async () => {
    mockFetch([{
      match: () => true,
      respond: () => new Response('{"ok":true}', { headers: { "Content-Type": "text/plain" } }),
    }]);

    const result = await fetchJsonWithRetry<{ ok: boolean }>(
      "https://example.com/wrong-content-type",
      undefined,
      0,
    );

    expect(result?.body).toEqual({ ok: true });
  });

  it("counts UTF-8 bytes while preserving an under-limit multibyte body", async () => {
    const bytes = encode("€🙂");
    const attempt = streamedResponse([bytes.slice(0, 2), bytes.slice(2)]);
    mockFetch([{ match: () => true, respond: () => attempt.response }]);

    const result = await fetchTextWithRetry(
      "https://example.com/multibyte.txt",
      undefined,
      0,
      { maxResponseBytes: bytes.byteLength },
    );

    expect(bytes.byteLength).toBe(7);
    expect(result?.body).toBe("€🙂");
    expect(attempt.cancel).not.toHaveBeenCalled();
  });

  it("reads JSON from a genuine Response byte stream", async () => {
    const response = new Response('{"price":1}');
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    const result = await fetchJsonWithRetry<{ price: number }>(
      "https://example.com/mock.json",
      undefined,
      0,
    );

    expect(result).toEqual({ response, body: { price: 1 } });
    expect(response.bodyUsed).toBe(true);
  });

  it("enforces the limit after reading a genuine Response byte stream", async () => {
    const response = new Response("oversized");
    const warnSpy = silenceWarn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    try {
      const result = await fetchTextWithRetry(
        "https://example.com/mock.txt",
        undefined,
        0,
        { maxResponseBytes: 5 },
      );

      expect(result).toBeNull();
      expect(warnRecords(warnSpy)).toContainEqual(expect.objectContaining({
        event: "fetch_retry_attempt_failed",
        errorName: "ResponseBodyTooLargeError",
        metadata: expect.objectContaining({ maxBytes: 5, observedBytes: 9 }),
      }));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("preserves null-body observation through JSON retry attempts", async () => {
    const observe = vi.fn();
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [{ response: new Response(null, { status: 204 }) }, { body: { ok: true } }],
    }]);
    const warnSpy = silenceWarn();
    try {
      const result = await fetchJsonWithRetry("https://example.com/empty", undefined, 1, { onBodyRead: observe });
      expect(result?.body).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(observe.mock.calls.map(([evidence]) => evidence)).toEqual([
        { intakeBytes: null, declaredBytes: null, limitBytes: 16 * 1024 * 1024, outcome: "rejected" },
        { intakeBytes: 11, declaredBytes: null, limitBytes: 16 * 1024 * 1024, outcome: "accepted" },
      ]);
      expect(warnRecords(warnSpy)).toContainEqual(expect.objectContaining({ errorName: "SyntaxError" }));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("fetch caller cancellation", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    const abort = await vi.importActual<typeof AbortModule>("../abort");
    sleepWithSignalMock.mockImplementation(abort.sleepWithSignal);
    throwIfAbortedMock.mockImplementation(abort.throwIfAborted);
  });

  afterEach(() => {
    sleepWithSignalMock.mockImplementation(async () => undefined);
    throwIfAbortedMock.mockImplementation(() => undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects an already-aborted caller before fetching", async () => {
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);
    const fetchSpy = mockFetch([], { requireMatch: true });
    await expect(fetchJsonWithRetry("https://example.com", { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cancels retry sleep without sending the next request", async () => {
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const fetchSpy = mockFetch([{ match: () => true, status: 503, body: "" }]);
    const pending = fetchJsonWithRetry("https://example.com", { signal: controller.signal });
    const rejected = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await rejected;
    await vi.runAllTimersAsync();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects caller cancellation while consuming a body without retrying", async () => {
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const fetchSpy = mockFetch([{ match: () => true, respond: () => neverEndingResponse("{") }]);
    const pending = fetchJsonWithRetry("https://example.com", { signal: controller.signal });
    const rejected = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await rejected;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([fetchJsonWithRetry, fetchTextWithRetry])("rejects invalid consumed-body limits before fetching", async (fetchBody) => {
    const fetchSpy = mockFetch([], { requireMatch: true });
    for (const maxResponseBytes of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(fetchBody("https://example.com", undefined, 0, { maxResponseBytes })).rejects.toBeInstanceOf(RangeError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
