import { describe, expect, it } from "vitest";
import { accumulateAnthropicStream, AnthropicStreamFailure } from "../anthropic-stream";

interface SseEvent { event: string; data: unknown }

const ev = (event: string, data: unknown): SseEvent => ({ event, data });
const msgStart = (message: Record<string, unknown> = { id: "msg_test", role: "assistant", content: [] }) => ev("message_start", { type: "message_start", message });
const txtDelta = (text: string, index = 0) => ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text } });
const msgDelta = (delta: Record<string, unknown>, usage?: Record<string, unknown>) => ev("message_delta", { type: "message_delta", delta, ...(usage ? { usage } : {}) });
const STOP = ev("message_stop", { type: "message_stop" });

function sseResponse(events: SseEvent[], opts?: { chunkSplitPattern?: number[] }): Response {
  const encoded = new TextEncoder().encode(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""));
  const chunks: Uint8Array[] = [];
  if (opts?.chunkSplitPattern?.length) {
    let cursor = 0;
    for (const len of opts.chunkSplitPattern) { chunks.push(encoded.slice(cursor, cursor + len)); cursor += len; }
    if (cursor < encoded.length) chunks.push(encoded.slice(cursor));
  } else chunks.push(encoded);
  return new Response(new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function rawChunkedSseResponse(encoded: string, chunkSize = encoded.length || 1): Response {
  const bytes = new TextEncoder().encode(encoded);
  return new Response(new ReadableStream<Uint8Array>({
    start(c) { for (let o = 0; o < bytes.length; o += chunkSize) c.enqueue(bytes.slice(o, o + chunkSize)); c.close(); },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const happyPathEvents = (chunks: string[]): SseEvent[] => [
  msgStart(),
  ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  ...chunks.map((text) => txtDelta(text)),
  ev("content_block_stop", { type: "content_block_stop", index: 0 }),
  msgDelta({ stop_reason: "end_turn", stop_sequence: null }),
  STOP,
];

describe("accumulateAnthropicStream", () => {
  it("concatenates text_delta chunks, handles split UTF-8 bytes, and parses LF/CRLF/CR framing", async () => {
    expect((await accumulateAnthropicStream(sseResponse(happyPathEvents(["Hello, ", "world", "!"])))).text).toBe("Hello, world!");
    expect((await accumulateAnthropicStream(sseResponse(happyPathEvents(["café ", "東京"]), { chunkSplitPattern: Array(1000).fill(1) }))).text).toBe("café 東京");
    const events = happyPathEvents(["Hello, ", "world"]);
    const lf = await accumulateAnthropicStream(sseResponse(events));
    for (const [lb, term] of [["\r\n", "\r\n\r\n"], ["\r", "\r\r"]] as const) {
      const framed = events.map((e) => `event: ${e.event}${lb}data: ${JSON.stringify(e.data)}${term}`).join("");
      expect(await accumulateAnthropicStream(rawChunkedSseResponse(framed))).toEqual(lf);
    }
    const crlf = events.map((e) => `event: ${e.event}\r\ndata: ${JSON.stringify(e.data)}\r\n\r\n`).join("");
    expect(await accumulateAnthropicStream(rawChunkedSseResponse(crlf, 5))).toMatchObject({ text: "Hello, world", stopReason: "end_turn" });
  });

  it("ignores malformed, non-object, and thinking frames, and joins multi-line data", async () => {
    const valid = await sseResponse(happyPathEvents(["retained"])).text();
    expect((await accumulateAnthropicStream(rawChunkedSseResponse(`event: content_block_delta\ndata: {broken\n\n${valid}`))).text).toBe("retained");
    const nonObj = rawChunkedSseResponse(["event: message_start", "data: null", "", "event: content_block_delta", "data: 5", "", "event: content_block_delta", 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"retained"}}', "", "event: message_delta", 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}', "", "event: message_stop", 'data: {"type":"message_stop"}', "", ""].join("\n"));
    expect(await accumulateAnthropicStream(nonObj)).toMatchObject({ text: "retained", servedModel: null });
    const multi = rawChunkedSseResponse(["event: content_block_delta", 'data: {"type":"content_block_delta","index":0,', 'data: "delta":{"type":"text_delta","text":"split payload"}}', "", "event: message_stop", 'data: {"type":"message_stop"}', "", ""].join("\n"));
    expect((await accumulateAnthropicStream(multi)).text).toBe("split payload");
    const thinking = sseResponse([
      msgStart({ id: "msg_t" }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "internal" } }),
      txtDelta("final answer", 1),
      msgDelta({ stop_reason: "end_turn" }),
      STOP,
    ]);
    expect((await accumulateAnthropicStream(thinking)).text).toBe("final answer");
  });

  it("throws on SSE error events and cancels the body before EOF", async () => {
    const errRes = sseResponse([
      msgStart({ model: "claude-opus-5", usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } }),
      msgDelta({ stop_reason: "end_turn" }, { output_tokens: 7 }),
      ev("error", { type: "error", error: { type: "overloaded_error", message: "Anthropic is over capacity" } }),
    ]);
    const failure = await accumulateAnthropicStream(errRes).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AnthropicStreamFailure);
    expect((failure as AnthropicStreamFailure).result).toEqual({
      text: "", servedModel: "claude-opus-5", inputTokens: 100, cacheWriteTokens: 20, cacheReadTokens: 30,
      outputTokens: 7, stopReason: "end_turn", refusalCategory: null, fallbacks: [], iterations: null,
    });

    let canceled = false;
    const openErr = new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"over capacity"}}\n\n')); },
      cancel() { canceled = true; },
    }), { status: 200 });
    await expect(accumulateAnthropicStream(openErr)).rejects.toThrow(/overloaded_error|over capacity/);
    expect(canceled).toBe(true);
  });

  it("handles pre-output and mid-stream refusals (including null iterations)", async () => {
    const pre = sseResponse([
      msgStart({ model: "claude-opus-5", usage: { input_tokens: 13069, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
      msgDelta({ stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms" } }, { output_tokens: 18 }),
      STOP,
    ]);
    await expect(accumulateAnthropicStream(pre)).resolves.toMatchObject({
      text: "", servedModel: "claude-opus-5", inputTokens: 13069, cacheWriteTokens: 0, cacheReadTokens: 0,
      outputTokens: 18, stopReason: "refusal", refusalCategory: "general_harms",
    });
    const mid = sseResponse([
      msgStart({ model: "claude-opus-5", usage: { input_tokens: 42 } }),
      txtDelta("partial unsafe output"),
      msgDelta({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } }, { output_tokens: 9, iterations: null }),
      STOP,
    ]);
    await expect(accumulateAnthropicStream(mid)).resolves.toMatchObject({ text: "", stopReason: "refusal", refusalCategory: "cyber", outputTokens: 9, iterations: null });
  });

  it("classifies max_tokens truncation, empty streams, missing body, and mid-stream drops", async () => {
    const runaway = sseResponse([
      msgStart({ model: "claude-opus-5", usage: { input_tokens: 12 } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "..." } }),
      msgDelta({ stop_reason: "max_tokens" }, { output_tokens: 15999, iterations: null }),
      STOP,
    ]);
    const truncErr = await accumulateAnthropicStream(runaway).catch((e: unknown) => e);
    expect(truncErr).toBeInstanceOf(AnthropicStreamFailure);
    expect((truncErr as AnthropicStreamFailure)).toMatchObject({ kind: "max-tokens", result: { text: "", servedModel: "claude-opus-5", inputTokens: 12, stopReason: "max_tokens", outputTokens: 15999, iterations: null } });

    const empty = sseResponse([msgStart({ id: "msg_empty" }), msgDelta({ stop_reason: "end_turn" }, { output_tokens: 42 }), STOP]);
    const emptyErr = await accumulateAnthropicStream(empty).catch((e: unknown) => e);
    expect(emptyErr).toBeInstanceOf(AnthropicStreamFailure);
    expect((emptyErr as AnthropicStreamFailure)).toMatchObject({ kind: "empty", result: { text: "", stopReason: "end_turn", outputTokens: 42 } });

    await expect(accumulateAnthropicStream(new Response(null, { status: 200 }))).rejects.toThrow(/body/i);

    const dropped = sseResponse([msgStart({ model: "claude-opus-5-5", usage: { input_tokens: 14667 } }), txtDelta('{"title":"Cut')]);
    const dropErr = await accumulateAnthropicStream(dropped).catch((e: unknown) => e);
    expect(dropErr).toBeInstanceOf(AnthropicStreamFailure);
    expect(dropErr).toMatchObject({ kind: "incomplete", result: { inputTokens: 14667, outputTokens: null, stopReason: null } });
  });

  it("attributes a mid-output server-side fallback to the model that finished the message", async () => {
    const res = sseResponse([
      msgStart({ model: "claude-opus-5-5", usage: { input_tokens: 900 } }),
      txtDelta("Partial "),
      ev("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } } }),
      txtDelta("continuation", 2),
      msgDelta({ stop_reason: "end_turn" }, {
        output_tokens: 60,
        iterations: [
          { type: "message", model: "claude-opus-5-5", input_tokens: 900, output_tokens: 3000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 910, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      }),
      STOP,
    ]);
    const result = await accumulateAnthropicStream(res);
    expect(result).toMatchObject({
      text: "Partial continuation", servedModel: "claude-opus-4-8", fallbacks: [{ from: "claude-opus-5-5", to: "claude-opus-4-8" }],
      iterations: [
        { type: "message", model: "claude-opus-5-5", inputTokens: 900, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 3000 },
        { type: "fallback_message", model: "claude-opus-4-8", inputTokens: 910, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 60 },
      ],
    });
  });

  it("hardens abort cancellation, message_stop enforcement, malformed iterations, and invalid token counts", async () => {
    let canceled = false;
    const ac = new AbortController();
    const hanging = new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() { canceled = true; } }), { status: 200 });
    const pending = accumulateAnthropicStream(hanging, ac.signal);
    ac.abort(new Error("stop-now"));
    await expect(pending).rejects.toThrow("stop-now");
    expect(canceled).toBe(true);

    const noStop = sseResponse([msgStart({ model: "claude-opus-5", usage: { input_tokens: 10 } }), txtDelta("ok"), msgDelta({ stop_reason: "end_turn" }, { output_tokens: 5 })]);
    await expect(accumulateAnthropicStream(noStop)).rejects.toMatchObject({ kind: "incomplete" });

    const corrupt = sseResponse([
      msgStart({ model: "claude-opus-5", usage: { input_tokens: -5, cache_read_input_tokens: 1.5 } }),
      msgDelta({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } }, { output_tokens: 9, iterations: "bad" }),
      STOP,
    ]);
    await expect(accumulateAnthropicStream(corrupt)).resolves.toMatchObject({
      text: "", stopReason: "refusal", refusalCategory: "cyber", inputTokens: null, cacheReadTokens: null, outputTokens: 9, iterations: null,
    });
  });
});
