import { describe, expect, it } from "vitest";
import { accumulateAnthropicStream, AnthropicStreamFailure } from "../anthropic-stream";

interface SseEvent {
  event: string;
  data: unknown;
}

function sseResponse(events: SseEvent[], opts?: { chunkSplitPattern?: number[] }): Response {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(events
    .map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
    .join(""));
  const chunks: Uint8Array[] = [];
  if (opts?.chunkSplitPattern?.length) {
    let cursor = 0;
    for (const len of opts.chunkSplitPattern) {
      chunks.push(encoded.slice(cursor, cursor + len));
      cursor += len;
    }
    if (cursor < encoded.length) {
      chunks.push(encoded.slice(cursor));
    }
  } else {
    chunks.push(encoded);
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function rawSseResponse(encoded: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(encoded));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function rawChunkedSseResponse(encoded: string, chunkSize: number): Response {
  const bytes = new TextEncoder().encode(encoded);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, offset + chunkSize));
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function happyPathEvents(textChunks: string[]): SseEvent[] {
  return [
    { event: "message_start", data: { type: "message_start", message: { id: "msg_test", role: "assistant", content: [] } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    ...textChunks.map((text) => ({
      event: "content_block_delta",
      data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    })),
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
}

describe("accumulateAnthropicStream", () => {
  it("concatenates text_delta chunks into the final string", async () => {
    const response = sseResponse(happyPathEvents(["Hello, ", "world", "!"]));
    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("Hello, world!");
  });

  it("handles SSE frames split mid-event across chunks", async () => {
    const events = happyPathEvents(["café ", "東京"]);
    // One byte per read necessarily bisects both two- and three-byte characters.
    const response = sseResponse(events, { chunkSplitPattern: Array(1000).fill(1) });
    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("café 東京");
  });

  it("parses CRLF and CR framing identically to LF framing", async () => {
    const events = happyPathEvents(["Hello, ", "world"]);
    const lf = await accumulateAnthropicStream(sseResponse(events));

    for (const [lineBreak, terminator] of [["\r\n", "\r\n\r\n"], ["\r", "\r\r"]] as const) {
      const framed = events
        .map((ev) => `event: ${ev.event}${lineBreak}data: ${JSON.stringify(ev.data)}${terminator}`)
        .join("");
      const result = await accumulateAnthropicStream(rawSseResponse(framed));
      expect(result).toEqual(lf);
    }

    expect(lf.text).toBe("Hello, world");
  });

  it("parses CRLF framing split mid-terminator across chunks", async () => {
    const encoded = happyPathEvents(["Hello, ", "world"])
      .map((ev) => `event: ${ev.event}\r\ndata: ${JSON.stringify(ev.data)}\r\n\r\n`)
      .join("");

    const result = await accumulateAnthropicStream(rawChunkedSseResponse(encoded, 5));

    expect(result).toMatchObject({ text: "Hello, world", stopReason: "end_turn" });
  });

  it("ignores malformed frames before valid output", async () => {
    const valid = await sseResponse(happyPathEvents(["retained"])).text();
    const response = rawSseResponse(`event: content_block_delta\ndata: {broken\n\n${valid}`);
    expect((await accumulateAnthropicStream(response)).text).toBe("retained");
  });

  it("ignores a non-object data payload like an unparseable one instead of throwing", async () => {
    const response = rawSseResponse(
      [
        "event: message_start",
        "data: null",
        "",
        "event: content_block_delta",
        "data: 5",
        "",
        "event: content_block_delta",
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"retained"}}',
        "",
        "event: message_delta",
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
        "",
        "event: message_stop",
        'data: {"type":"message_stop"}',
        "",
        "",
      ].join("\n"),
    );
    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("retained");
    expect(result.servedModel).toBeNull();
  });

  it("joins multiple data lines in one SSE frame with newlines", async () => {
    const response = rawSseResponse(
      [
        "event: content_block_delta",
        "data: {\"type\":\"content_block_delta\",\"index\":0,",
        "data: \"delta\":{\"type\":\"text_delta\",\"text\":\"split payload\"}}",
        "",
        "event: message_stop",
        "data: {\"type\":\"message_stop\"}",
        "",
        "",
      ].join("\n"),
    );

    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("split payload");
  });

  it("ignores thinking_delta events (extended thinking)", async () => {
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { id: "msg_t" } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "internal reasoning" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "final answer" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("final answer");
  });

  it("throws when the stream emits an SSE error event", async () => {
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5", usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } } },
      { event: "error", data: { type: "error", error: { type: "overloaded_error", message: "Anthropic is over capacity" } } },
    ]);
    const failure = await accumulateAnthropicStream(response).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AnthropicStreamFailure);
    expect((failure as AnthropicStreamFailure).result).toEqual({
      text: "", servedModel: "claude-opus-5", inputTokens: 100, cacheWriteTokens: 20,
      cacheReadTokens: 30, outputTokens: 7, stopReason: "end_turn", refusalCategory: null,
      fallbacks: [], iterations: null,
    });
  });

  it("cancels the response body when an SSE error exits before EOF", async () => {
    const encoder = new TextEncoder();
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              "event: error",
              "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Anthropic is over capacity\"}}",
              "",
              "",
            ].join("\n"),
          ),
        );
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });

    await expect(accumulateAnthropicStream(response)).rejects.toThrow(/overloaded_error|over capacity/);
    expect(canceled).toBe(true);
  });

  it("returns a pre-output refusal with structured category and usage", async () => {
    const response = sseResponse([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            model: "claude-opus-5",
            usage: {
              input_tokens: 13069,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "general_harms" },
          },
          usage: { output_tokens: 18 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);

    await expect(accumulateAnthropicStream(response)).resolves.toMatchObject({
      text: "",
      servedModel: "claude-opus-5",
      inputTokens: 13069,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 18,
      stopReason: "refusal",
      refusalCategory: "general_harms",
    });
  });

  it("discards partial text when a refusal arrives mid-stream", async () => {
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5", usage: { input_tokens: 42 } } } },
      { event: "content_block_delta", data: { type: "content_block_delta", delta: { type: "text_delta", text: "partial unsafe output" } } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber" },
          },
          usage: { output_tokens: 9 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);

    const result = await accumulateAnthropicStream(response);
    expect(result.text).toBe("");
    expect(result.stopReason).toBe("refusal");
    expect(result.refusalCategory).toBe("cyber");
  });

  it("reports a runaway-thinking max_tokens stop as truncation with token diagnostics", async () => {
    // Runaway thinking consuming the whole budget (stop_reason=max_tokens with
    // no text) now fails via the dedicated truncation guard rather than the
    // generic empty-text error; the stop reason and token count stay visible.
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5", usage: { input_tokens: 12 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "reasoning..." } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 15999 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
    const err = await accumulateAnthropicStream(response).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnthropicStreamFailure);
    expect((err as AnthropicStreamFailure).result).toMatchObject({
      text: "", servedModel: "claude-opus-5", inputTokens: 12, stopReason: "max_tokens", outputTokens: 15999,
    });
  });

  it("retains structured usage for a non-truncated empty stream", async () => {
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { id: "msg_empty2" } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "reasoning..." } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
    const err = await accumulateAnthropicStream(response).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnthropicStreamFailure);
    expect((err as AnthropicStreamFailure).result).toMatchObject({
      text: "", stopReason: "end_turn", outputTokens: 42,
    });
  });

  it("throws when the response has no body", async () => {
    const bodiless = new Response(null, { status: 200 });
    await expect(accumulateAnthropicStream(bodiless)).rejects.toThrow(/body/i);
  });

  it("fails a stream that ends before message_stop instead of returning its fragment", async () => {
    // A dropped connection mid-generation: text arrived, but neither the final
    // message_delta (stop_reason, usage) nor message_stop ever did.
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 14667 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"title":"Cut' } } },
    ]);
    const err = await accumulateAnthropicStream(response).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnthropicStreamFailure);
    expect((err as AnthropicStreamFailure).kind).toBe("incomplete");
    expect((err as AnthropicStreamFailure).result).toMatchObject({ inputTokens: 14667, outputTokens: null, stopReason: null });
  });

  it("attributes a mid-output server-side fallback to the model that finished the message", async () => {
    // After a mid-output decline, message_start still names the requested
    // model; the handoff block and usage.iterations name the serving model.
    const response = sseResponse([
      { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 900 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial " } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "content_block_start",
        data: { type: "content_block_start", index: 1, content_block: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "continuation" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: {
            output_tokens: 60,
            iterations: [
              { type: "message", model: "claude-opus-5-5", input_tokens: 900, output_tokens: 3000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 910, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            ],
          },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);

    const result = await accumulateAnthropicStream(response);

    expect(result.text).toBe("Partial continuation");
    expect(result.servedModel).toBe("claude-opus-4-8");
    expect(result.fallbacks).toEqual([{ from: "claude-opus-5-5", to: "claude-opus-4-8" }]);
    expect(result.iterations).toEqual([
      { type: "message", model: "claude-opus-5-5", inputTokens: 900, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 3000 },
      { type: "fallback_message", model: "claude-opus-4-8", inputTokens: 910, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 60 },
    ]);
  });
});

describe("max_tokens truncation", () => {
  it("throws when the stream stops at max_tokens instead of returning truncated text", async () => {
    const events: SseEvent[] = [
      { event: "message_start", data: { type: "message_start", message: { id: "msg_test", role: "assistant", content: [] } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"title":"Truncated mid' } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    await expect(accumulateAnthropicStream(sseResponse(events))).rejects.toThrow(/max_tokens/);
  });

  it("preserves max_tokens failure and output_tokens when usage.iterations is null", async () => {
    const events: SseEvent[] = [
      { event: "message_start", data: { type: "message_start", message: { id: "msg_test", role: "assistant", content: [] } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"title":"Truncated' } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "message_delta",
        data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 35, iterations: null } },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    const err = await accumulateAnthropicStream(sseResponse(events)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnthropicStreamFailure);
    expect((err as AnthropicStreamFailure).kind).toBe("max-tokens");
    expect((err as AnthropicStreamFailure).result).toMatchObject({ stopReason: "max_tokens", outputTokens: 35, iterations: null });
  });

  it("discards partial text on refusal when usage.iterations is null", async () => {
    const events: SseEvent[] = [
      { event: "message_start", data: { type: "message_start", message: { id: "msg_test", role: "assistant", content: [] } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial before refusal" } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms" } },
          usage: { output_tokens: 12, iterations: null },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    const result = await accumulateAnthropicStream(sseResponse(events));
    expect(result).toMatchObject({
      text: "",
      stopReason: "refusal",
      refusalCategory: "general_harms",
      outputTokens: 12,
      iterations: null,
    });
  });
});
