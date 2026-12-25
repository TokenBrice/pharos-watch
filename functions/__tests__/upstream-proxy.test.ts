import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchUpstreamProxy,
  MAX_PROXY_RESPONSE_BODY_BYTES,
} from "../lib/upstream-proxy";

const PROXY_OPTIONS = {
  upstreamUrl: "https://upstream.example.test/api/resource",
  method: "POST",
  headers: new Headers({ "X-Proxy-Test": "yes" }),
  body: "request-body",
  timeoutReason: new DOMException("proxy timed out", "TimeoutError"),
  logPrefix: "test-proxy",
  timeoutMessage: "upstream timed out",
  fetchFailedMessage: "upstream fetch failed",
};

const run = (overrides: Partial<Parameters<typeof fetchUpstreamProxy>[1]> = {}, request = new Request("https://pharos.watch/proxy")) =>
  fetchUpstreamProxy(request, { ...PROXY_OPTIONS, ...overrides });

describe("fetchUpstreamProxy", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("matches the 24 MiB ADR-26 V9 public representation ceiling", () => {
    expect(MAX_PROXY_RESPONSE_BODY_BYTES).toBe(24 * 1024 * 1024);
  });

  it.each([true, false])("rejects a declared overflow despite a stalled cancel (streaming %s)", async (streamBody) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Length": String(MAX_PROXY_RESPONSE_BODY_BYTES + 1) },
    }));
    const result = await run({ streamBody });
    expect(result.response.status).toBe(502);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("buffers the response while preserving its status, status text, and headers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("response-body", {
      status: 206,
      statusText: "Partial Content",
      headers: {
        "Content-Type": "text/plain",
        "X-Upstream-Trace": "trace-123",
      },
    }));

    const result = await run();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.status).toBe(206);
    expect(result.response.statusText).toBe("Partial Content");
    expect(result.response.headers.get("X-Upstream-Trace")).toBe("trace-123");
    await expect(result.response.text()).resolves.toBe("response-body");

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(PROXY_OPTIONS.upstreamUrl);
    expect(init?.method).toBe("POST");
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ "x-proxy-test": "yes" });
    expect(init?.body).toBe("request-body");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("normalizes an upstream fetch error to a 502 response", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));

    const result = await run();

    expect(result).toMatchObject({ ok: false, errorKind: "fetch-error" });
    expect(warnSpy).toHaveBeenCalledOnce();
    if (result.ok) return;
    expect(result.response.status).toBe(502);
    await expect(result.response.json()).resolves.toEqual({ error: "upstream fetch failed" });
  });

  it.each([
    ["an unsafe declared length over the network", "network", "declared", "9007199254740992"],
    ["a streamed overflow over the network", "network", "streamed", null],
    ["a cap-plus-one declared length over a binding", "binding", "declared", String(MAX_PROXY_RESPONSE_BODY_BYTES + 1)],
    ["a streamed overflow over a binding", "binding", "streamed", null],
  ] as const)("rejects %s before buffering with a 502 and cancels upstream", async (_case, transport, lengthKind, declaredLength) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const networkFetch = vi.spyOn(globalThis, "fetch");
    const cancel = vi.fn();
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (lengthKind === "streamed") {
          controller.enqueue(new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES));
          controller.enqueue(new Uint8Array([1]));
        }
      },
      cancel,
    }), {
      headers: declaredLength === null ? {} : { "Content-Length": declaredLength },
    });
    const bindingFetch = transport === "binding" ? vi.fn(async (_request: Request) => upstream) : null;
    if (transport === "network") networkFetch.mockResolvedValue(upstream);

    const result = await run({ serviceBinding: bindingFetch ? { fetch: bindingFetch } : undefined });

    expect(result).toMatchObject({ ok: false, errorKind: "fetch-error" });
    expect(result.response.status).toBe(502);
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ name: "ProxyResponseTooLargeError" }));
    expect(bindingFetch ?? networkFetch).toHaveBeenCalledOnce();
    if (bindingFetch) expect(networkFetch).not.toHaveBeenCalled();
  });

  it("retains a bodyless conditional response over a binding", async () => {
    const binding = { fetch: vi.fn(async (_request: Request) => new Response(null, {
      status: 304,
      headers: { ETag: '"generation-1"', Age: "59" },
    })) };
    const result = await run({ serviceBinding: binding });
    expect(result.ok).toBe(true);
    expect(result.response.status).toBe(304);
    expect(result.response.body).toBeNull();
    expect(result.response.headers.get("Age")).toBe("59");
    expect(result.response.headers.get("ETag")).toBe('"generation-1"');
  });

  it("propagates the deadline to a pending binding fetch without a network retry", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const networkFetch = vi.spyOn(globalThis, "fetch");
    const binding = {
      fetch: vi.fn((request: Request) => new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      })),
    };
    let settled = false;
    const pending = run({ serviceBinding: binding, timeoutMs: 100 }).then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    expect(binding.fetch.mock.calls[0][0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(result.response.status).toBe(504);
    expect(binding.fetch.mock.calls[0][0].signal.aborted).toBe(true);
    expect(networkFetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["fetch", "body"] as const)("classifies the deadline during %s without firing early", async (phase) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cancel = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      if (phase === "body") {
        return Promise.resolve(new Response(new ReadableStream({ cancel })));
      }
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      });
    });
    let settled = false;
    const pending = run({ timeoutMs: 100 }).then((result) => {
      settled = true;
      return result;
    });

    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(result.response.status).toBe(504);
    await expect(result.response.json()).resolves.toEqual({ error: "upstream timed out" });
    if (phase === "body") expect(cancel).toHaveBeenCalledWith(PROXY_OPTIONS.timeoutReason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a closed stream exactly at the byte cap", async () => {
    const bytes = new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES);
    bytes[0] = 17;
    bytes[bytes.length - 1] = 29;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    })));
    const result = await run();
    expect(result.ok).toBe(true);
    const buffered = await result.response.arrayBuffer();
    expect(buffered.byteLength).toBe(MAX_PROXY_RESPONSE_BODY_BYTES);
    expect(Buffer.from(buffered).equals(Buffer.from(bytes.buffer))).toBe(true);
  });

  it.each([false, true])("rejects a safe declared cap-plus-one pre-header without pulling content (streamBody=%s)", async (streamBody) => {
    const pull = vi.fn();
    const cancel = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({
      pull,
      cancel,
    }, { highWaterMark: 0 }), {
      headers: { "Content-Length": String(MAX_PROXY_RESPONSE_BODY_BYTES + 1) },
    }));
    const result = await run({ streamBody });
    expect(result).toMatchObject({ ok: false, errorKind: "fetch-error" });
    expect(result.response.status).toBe(502);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ name: "ProxyResponseTooLargeError" }));
  });

  it("preserves a bodyless 204 response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const result = await run();
    expect(result.ok).toBe(true);
    expect(result.response.status).toBe(204);
    expect(result.response.body).toBeNull();
  });

  it("propagates a caller abort to a pending upstream body read", async () => {
    vi.useFakeTimers();
    let started!: () => void;
    const readStarted = new Promise<void>((r) => { started = r; });
    let cancelReason: unknown;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode("partial")); },
      pull() { started(); return new Promise<void>(() => {}); },
      cancel(r) { cancelReason = r; },
    })));
    const ac = new AbortController(), reason = new DOMException("client disconnected", "AbortError");
    const pending = run({ timeoutMs: 100 }, new Request("https://pharos.watch/proxy", { signal: ac.signal }));
    await readStarted;
    await vi.advanceTimersByTimeAsync(99);
    ac.abort(reason);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "fetch-error", response: { status: 502 } });
    const sig = fetchSpy.mock.calls[0]?.[1]?.signal;
    expect([cancelReason, sig?.aborted, sig?.reason]).toEqual([reason, true, reason]);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  describe("streamBody", () => {
    const STREAM = { streamBody: true, timeoutMs: 100 };

    it("passes the body through with Retry-After and releases the deadline at EOF or for a bodyless 304", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "45" } }))
        .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"g1"' } }));
      const streamed = await run(STREAM);
      expect([streamed.ok, streamed.response.status, streamed.response.headers.get("Retry-After"), vi.getTimerCount()]).toEqual([true, 503, "45", 1]);
      expect([await streamed.response.text(), vi.getTimerCount()]).toEqual(["busy", 0]);
      const notMod = await run(STREAM);
      expect([notMod.response.status, notMod.response.body, vi.getTimerCount()]).toEqual([304, null, 0]);
    });

    it("lets slow active streams finish past timeoutMs and aborts on client disconnect", async () => {
      vi.useFakeTimers();
      let n = 0;
      const cancel = vi.fn(), ac = new AbortController();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(new ReadableStream({ pull: (c) => new Promise((r) => { setTimeout(() => { if (n++ < 2) c.enqueue(new Uint8Array([97])); else c.close(); r(); }, 60); }) })))
        .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
      const slow = await run(STREAM), text = slow.response.text();
      await vi.advanceTimersByTimeAsync(180);
      expect([slow.ok, await text, vi.getTimerCount()]).toEqual([true, "aa", 0]);
      const aborted = await run(STREAM, new Request("https://pharos.watch/proxy", { signal: ac.signal }));
      const err = expect(aborted.response.text()).rejects.toMatchObject({ name: "AbortError" });
      ac.abort(new DOMException("x", "AbortError"));
      await err;
      expect([cancel.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
    });

    it.each(["overflow", "deadline"] as const)("errors the committed body stream on %s and cancels upstream", async (failure) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          if (failure === "overflow") {
            controller.enqueue(new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES));
            controller.enqueue(new Uint8Array([1]));
          }
        },
        cancel,
      })));
      const result = await run(STREAM);
      expect(result).toMatchObject({ ok: true, response: { status: 200 } });
      const body = result.response.arrayBuffer();
      const settled = expect(body).rejects.toMatchObject({
        name: failure === "overflow" ? "ProxyResponseTooLargeError" : "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(100);
      await settled;
      expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
