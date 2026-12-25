import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchUpstreamProxy, MAX_PROXY_RESPONSE_BODY_BYTES } from "../lib/upstream-proxy";

const OPTS = {
  upstreamUrl: "https://upstream.example.test/api/resource", method: "POST",
  headers: new Headers({ "X-Proxy-Test": "yes" }), body: "request-body",
  timeoutReason: new DOMException("proxy timed out", "TimeoutError"),
  logPrefix: "test-proxy", timeoutMessage: "upstream timed out", fetchFailedMessage: "upstream fetch failed",
};
const run = (overrides: Partial<Parameters<typeof fetchUpstreamProxy>[1]> = {}, req = new Request("https://pharos.watch/proxy")) =>
  fetchUpstreamProxy(req, { ...OPTS, ...overrides });

describe("fetchUpstreamProxy", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("matches the 24 MiB ADR-26 V9 public representation ceiling", () => {
    expect(MAX_PROXY_RESPONSE_BODY_BYTES).toBe(24 * 1024 * 1024);
  });

  it.each([true, false])("rejects a declared overflow despite a stalled cancel (streaming %s)", async (streamBody) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Length": String(MAX_PROXY_RESPONSE_BODY_BYTES + 1) },
    }));
    expect([(await run({ streamBody })).response.status, cancel.mock.calls.length]).toEqual([502, 1]);
  });

  it("buffers the response while preserving status, headers, and upstream request options", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("response-body", {
      status: 206, statusText: "Partial Content", headers: { "Content-Type": "text/plain", "X-Upstream-Trace": "trace-123" },
    }));
    const res = await run();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect([res.response.status, res.response.statusText, res.response.headers.get("X-Upstream-Trace"), await res.response.text()])
      .toEqual([206, "Partial Content", "trace-123", "response-body"]);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect([url, init?.method, Object.fromEntries(new Headers(init?.headers)), init?.body, init?.redirect, init?.signal instanceof AbortSignal])
      .toEqual([OPTS.upstreamUrl, "POST", { "x-proxy-test": "yes" }, "request-body", "manual", true]);
  });

  it("normalizes an upstream fetch error to a 502 response", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    const res = await run();
    expect(res).toMatchObject({ ok: false, errorKind: "fetch-error" });
    expect([warn.mock.calls.length, res.response.status, await res.response.json()]).toEqual([1, 502, { error: "upstream fetch failed" }]);
  });

  it.each([
    ["network", "declared", "9007199254740992"], ["network", "streamed", null],
    ["binding", "declared", String(MAX_PROXY_RESPONSE_BODY_BYTES + 1)], ["binding", "streamed", null],
  ] as const)("rejects %s %s overflow before buffering with 502 and cancels upstream", async (transport, kind, len) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const net = vi.spyOn(globalThis, "fetch"), cancel = vi.fn();
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(c) { if (kind === "streamed") { c.enqueue(new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES)); c.enqueue(new Uint8Array([1])); } },
      cancel,
    }), { headers: len === null ? {} : { "Content-Length": len } });
    const bind = transport === "binding" ? vi.fn(async (_r: Request) => upstream) : null;
    if (transport === "network") net.mockResolvedValue(upstream);
    const res = await run({ serviceBinding: bind ? { fetch: bind } : undefined });
    expect(res).toMatchObject({ ok: false, errorKind: "fetch-error", response: { status: 502 } });
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ name: "ProxyResponseTooLargeError" }));
    expect(bind ?? net).toHaveBeenCalledOnce();
    if (bind) expect(net).not.toHaveBeenCalled();
  });

  it("retains bodyless 304 over a binding and 204 over fetch", async () => {
    const bind = { fetch: vi.fn(async () => new Response(null, { status: 304, headers: { ETag: '"g1"', Age: "59" } })) };
    const r304 = await run({ serviceBinding: bind });
    expect([r304.ok, r304.response.status, r304.response.body, r304.response.headers.get("Age"), r304.response.headers.get("ETag")])
      .toEqual([true, 304, null, "59", '"g1"']);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const r204 = await run();
    expect([r204.ok, r204.response.status, r204.response.body]).toEqual([true, 204, null]);
  });

  it.each(["binding", "fetch", "body"] as const)("classifies deadline during %s without firing early", async (phase) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cancel = vi.fn(), net = vi.spyOn(globalThis, "fetch");
    const hang = (sig: AbortSignal) => new Promise<Response>((_r, rej) => sig.addEventListener("abort", () => rej(sig.reason), { once: true }));
    const bind = phase === "binding" ? { fetch: vi.fn((r: Request) => hang(r.signal)) } : undefined;
    if (phase !== "binding") net.mockImplementation((_u, i) => phase === "body" ? Promise.resolve(new Response(new ReadableStream({ cancel }))) : hang(i!.signal!));
    let settled = false;
    const pending = run({ serviceBinding: bind, timeoutMs: 100 }).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(99);
    const sig = bind ? bind.fetch.mock.calls[0][0].signal : net.mock.calls[0]?.[1]?.signal;
    expect([settled, sig?.aborted]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res).toMatchObject({ ok: false, errorKind: "timeout", response: { status: 504 } });
    if (phase === "binding") expect([sig?.aborted, net.mock.calls.length]).toEqual([true, 0]);
    else expect(await res.response.json()).toEqual({ error: "upstream timed out" });
    if (phase === "body") expect(cancel).toHaveBeenCalledWith(OPTS.timeoutReason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a closed stream at the byte cap and rejects declared cap+1 without pulling", async () => {
    const bytes = new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES); bytes[0] = 17; bytes[bytes.length - 1] = 29;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } })));
    const ok = await run(), buf = await ok.response.arrayBuffer();
    expect([ok.ok, buf.byteLength, Buffer.from(buf).equals(Buffer.from(bytes.buffer))]).toEqual([true, MAX_PROXY_RESPONSE_BODY_BYTES, true]);
    for (const streamBody of [false, true]) {
      const pull = vi.fn(), cancel = vi.fn();
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
        headers: { "Content-Length": String(MAX_PROXY_RESPONSE_BODY_BYTES + 1) },
      }));
      const res = await run({ streamBody });
      expect([res.ok, res.response.status, pull.mock.calls.length]).toEqual([false, 502, 0]);
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ name: "ProxyResponseTooLargeError" }));
    }
  });

  it("propagates a caller abort to a pending upstream body read", async () => {
    vi.useFakeTimers();
    let started!: () => void, cancelReason: unknown;
    const ready = new Promise<void>((r) => { started = r; });
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode("partial")); },
      pull() { started(); return new Promise<void>(() => {}); },
      cancel(r) { cancelReason = r; },
    })));
    const ac = new AbortController(), reason = new DOMException("client disconnected", "AbortError");
    const pending = run({ timeoutMs: 100 }, new Request("https://pharos.watch/proxy", { signal: ac.signal }));
    await ready;
    await vi.advanceTimersByTimeAsync(99);
    ac.abort(reason);
    const res = await pending, sig = spy.mock.calls[0]?.[1]?.signal;
    expect(res).toMatchObject({ ok: false, errorKind: "fetch-error", response: { status: 502 } });
    expect([cancelReason, sig?.aborted, sig?.reason]).toEqual([reason, true, reason]);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("streamBody", () => {
    const STREAM = { streamBody: true, timeoutMs: 100 };

    it("passes through Retry-After, releases timer on EOF/304, allows slow active streams, and aborts on disconnect", async () => {
      vi.useFakeTimers();
      let n = 0; const cancel = vi.fn(), ac = new AbortController();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "45" } }))
        .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"g1"' } }))
        .mockImplementationOnce(async () => new Response(new ReadableStream({ pull: (c) => new Promise((r) => { setTimeout(() => { if (n++ < 2) c.enqueue(new Uint8Array([97])); else c.close(); r(); }, 60); }) })))
        .mockImplementationOnce(async () => new Response(new ReadableStream({ cancel })));
      const s = await run(STREAM);
      expect([s.ok, s.response.status, s.response.headers.get("Retry-After"), vi.getTimerCount()]).toEqual([true, 503, "45", 1]);
      expect([await s.response.text(), vi.getTimerCount()]).toEqual(["busy", 0]);
      const nm = await run(STREAM);
      expect([nm.response.status, nm.response.body, vi.getTimerCount()]).toEqual([304, null, 0]);
      const slow = await run(STREAM), text = slow.response.text();
      await vi.advanceTimersByTimeAsync(180);
      expect([slow.ok, await text, vi.getTimerCount()]).toEqual([true, "aa", 0]);
      const aborted = await run(STREAM, new Request("https://pharos.watch/proxy", { signal: ac.signal }));
      const err = expect(aborted.response.text()).rejects.toMatchObject({ name: "AbortError" });
      ac.abort(new DOMException("x", "AbortError"));
      await err;
      expect([cancel.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
    });

    it.each(["overflow", "deadline"] as const)("errors committed body stream on %s and cancels upstream", async (failure) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        start(c) { if (failure === "overflow") { c.enqueue(new Uint8Array(MAX_PROXY_RESPONSE_BODY_BYTES)); c.enqueue(new Uint8Array([1])); } },
        cancel,
      })));
      const res = await run(STREAM);
      expect(res).toMatchObject({ ok: true, response: { status: 200 } });
      const settled = expect(res.response.arrayBuffer()).rejects.toMatchObject({
        name: failure === "overflow" ? "ProxyResponseTooLargeError" : "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(100);
      await settled;
      expect([cancel.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
    });
  });
});
