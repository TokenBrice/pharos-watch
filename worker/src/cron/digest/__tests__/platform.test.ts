import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyDigestChannelStatus,
  didDigestChannelDeliver,
  insertDigestRecord,
  markDigestMetaBlocked,
  runDigestChannelDelivery,
} from "../platform";
import { requestDigestCopy, resolveDigestLlmConfig } from "../llm-request";
import { readTwitterDigestDeliveryStatus } from "../../../lib/twitter-digest-ledger";
import { publishDigestEdition } from "../publish";
import { mapTelegramDigestPermittedDelivery, runTelegramDigestDeliveryWithPermit } from "../telegram-transport";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { makeNoopD1, makeRunCountingNoopD1 } from "../../../test-helpers/noop-d1";
import {
  buildTelegramCreds,
  buildTelegramOperatorCreds,
  buildTwitterCreds,
  missingTelegramCredentialNames,
  missingTwitterCredentialNames,
} from "../../../lib/runtime-credentials";

vi.mock("../../../lib/circuit-breaker", () => ({
  shouldAttemptFetch: vi.fn(async () => true),
  recordOutcomeSafe: vi.fn(async () => null),
}));

vi.mock("../../../lib/fetch-retry", () => ({
  fetchWithRetry: vi.fn(),
}));

import { recordOutcomeSafe, shouldAttemptFetch } from "../../../lib/circuit-breaker";
import { fetchWithRetry } from "../../../lib/fetch-retry";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { DIGEST_MAX_EDITION_OUTPUT_TOKENS, WEEKLY_RECAP_LLM_CONFIG } from "../llm-config";

const requestWeeklyCopy = (db: Parameters<typeof requestDigestCopy>[0]["db"]) => requestDigestCopy({
  db, anthropicApiKey: "key", systemPrompt: "system", userPrompt: "user",
  llmConfig: WEEKLY_RECAP_LLM_CONFIG, logPrefix: "test",
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function anthropicSseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const encoded = events
    .map((event) => `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`)
    .join("");
  return new Response(encoded, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function droppedStreamResponse(): Response {
  // Connection lost mid-generation: no final message_delta, no message_stop.
  return anthropicSseResponse([
    { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 100 } } } },
    { event: "content_block_delta", data: { type: "content_block_delta", delta: { type: "text_delta", text: "{\"title\":\"Cut" } } },
  ]);
}

function completedStreamResponse(usage: Record<string, unknown>, model = "claude-opus-5-5"): Response {
  return anthropicSseResponse([
    { event: "message_start", data: { type: "message_start", message: { model, usage: { input_tokens: 100 } } } },
    {
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        delta: { type: "text_delta", text: JSON.stringify({ title: "Title", text: "Text", extended: "Extended", meta: {} }) },
      },
    },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

describe("digest LLM configuration", () => {
  it("accepts bounded supported weekly overrides and rejects invalid values", () => {
    expect(resolveDigestLlmConfig(WEEKLY_RECAP_LLM_CONFIG, {
      model: "claude-sonnet-5",
      effort: "medium",
      maxTokens: "12000",
    })).toEqual({ model: "claude-sonnet-5", effort: "medium", maxTokens: 12000 });

    expect(resolveDigestLlmConfig(WEEKLY_RECAP_LLM_CONFIG, {
      model: "unpriced-model",
      effort: "turbo",
      maxTokens: "64000",
    })).toEqual(WEEKLY_RECAP_LLM_CONFIG);
  });
});

describe("requestDigestCopy refusals", () => {
  const db = {} as D1Database;

  beforeEach(() => {
    vi.mocked(fetchWithRetry).mockReset();
    vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true);
    vi.mocked(recordOutcomeSafe).mockReset().mockResolvedValue(null);
  });

  it.each([
    ["before output", []],
    ["after partial output", [{
      event: "content_block_delta",
      data: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } },
    }]],
  ])("returns a refusal %s without recording a circuit outcome", async (_label, textEvents) => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(anthropicSseResponse([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            model: "claude-opus-5",
            usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        },
      },
      ...textEvents,
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "general_harms" },
          },
          usage: { output_tokens: 5 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]));

    const result = await requestWeeklyCopy(db);

    expect(result.kind).toBe("refusal");
    expect(result.digestText).toBe("");
    expect(result.refusalCategory).toBe("general_harms");
    expect(result.llmAttempts).toMatchObject([{
      stopReason: "refusal",
      refusalCategory: "general_harms",
      inputTokens: 100,
      outputTokens: 5,
    }]);
    expect(recordOutcomeSafe).not.toHaveBeenCalled();
  });

  it("captures each HTTP attempt before a successful retry", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(new Response("overloaded", { status: 529 }))
      .mockResolvedValueOnce(anthropicSseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              model: "claude-opus-5",
              usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            delta: {
              type: "text_delta",
              text: JSON.stringify({ title: "Title", text: "Text", extended: "Extended", meta: {} }),
            },
          },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 50 },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]));

    const pending = requestWeeklyCopy(db);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.kind).toBe("ok");
    expect(result.llmAttempts).toMatchObject([
      { attemptNumber: 1, requestKind: "original", httpAttempt: 1, httpStatus: 529, costUsd: null },
      {
        attemptNumber: 2,
        requestKind: "original",
        httpAttempt: 2,
        httpStatus: 200,
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.00175,
      },
    ]);
    vi.useRealTimers();
  });

  it("stops retrying once unbilled post-submit failures exhaust the edition output budget", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, "random").mockReturnValue(0);
      // `null` is the fetch-level timeout: the request reached Anthropic and may
      // have been billed for a full generation, but no usage ever came back. The
      // budget must charge it conservatively rather than treating it as free.
      vi.mocked(fetchWithRetry).mockResolvedValue(null);

      const pending = requestWeeklyCopy(db);
      // Attach the rejection handler before advancing timers, otherwise the
      // promise rejects while unobserved and Vitest reports it as unhandled.
      const rejects = expect(pending).rejects.toThrow(/Claude API error/);
      await vi.runAllTimersAsync();
      await rejects;

      // Each request reserves its full `max_tokens` against the edition budget
      // of two full requests. Charging each unknown outcome the full ceiling
      // stops the loop after two attempts even though DIGEST_FETCH_MAX_RETRIES
      // would allow a third.
      expect(DIGEST_MAX_EDITION_OUTPUT_TOKENS / WEEKLY_RECAP_LLM_CONFIG.maxTokens).toBe(2);
      expect(vi.mocked(fetchWithRetry)).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps retrying server rejections, which are never billed for output", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, "random").mockReturnValue(0);
      // A 529 is rejected before generation, so it must not consume the budget:
      // charging it would disable overload retries after a single blip. A fresh
      // Response per call keeps each error body readable.
      vi.mocked(fetchWithRetry).mockImplementation(async () => new Response("overloaded", { status: 529 }));

      const pending = requestWeeklyCopy(db);
      const rejects = expect(pending).rejects.toThrow(/Claude API error 529/);
      await vi.runAllTimersAsync();
      await rejects;

      expect(vi.mocked(fetchWithRetry)).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accounts the attempt and circuit outcome when the error body stalls", async () => {
    vi.useFakeTimers();
    try {
      let bodyCancelled = false;
      const stalledBody = new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          bodyCancelled = true;
        },
      });
      vi.mocked(fetchWithRetry).mockResolvedValueOnce(new Response(stalledBody, { status: 400 }));
      const reportAttempt = vi.fn(async (_attempts: unknown[]) => {});

      const pending = requestDigestCopy({
        db,
        anthropicApiKey: "key",
        systemPrompt: "system",
        userPrompt: "user",
        llmConfig: WEEKLY_RECAP_LLM_CONFIG,
        logPrefix: "test",
        reportAttempt,
      });
      const rejects = expect(pending).rejects.toThrow(
        /Claude API error 400: error body read failed \(TimeoutError\)/,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      await rejects;

      expect(bodyCancelled).toBe(true);
      expect(recordOutcomeSafe).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.ANTHROPIC, false);
      expect(reportAttempt).toHaveBeenCalledTimes(1);
      expect(reportAttempt.mock.calls[0]![0]).toMatchObject([{ httpAttempt: 1, httpStatus: 400 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a dropped stream and keeps the completed retry", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, "random").mockReturnValue(0);
      vi.mocked(fetchWithRetry)
        .mockResolvedValueOnce(droppedStreamResponse())
        .mockResolvedValueOnce(completedStreamResponse({ output_tokens: 50 }));

      const pending = requestWeeklyCopy(db);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result).toMatchObject({ kind: "ok", digestText: "Text" });
      expect(result.llmAttempts).toMatchObject([
        { httpAttempt: 1, httpStatus: 200, outputTokens: null, stopReason: null, costUsd: null },
        { httpAttempt: 2, httpStatus: 200, outputTokens: 50, stopReason: "end_turn" },
      ]);
      expect(recordOutcomeSafe).toHaveBeenCalledTimes(1);
      expect(recordOutcomeSafe).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.ANTHROPIC, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges a dropped stream the full ceiling, so repeated drops stop at the edition budget", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, "random").mockReturnValue(0);
      // A dropped 200 stream never reports usage and may have been billed for
      // a complete generation. Charging it nothing would let every HTTP retry
      // run; charging the full max_tokens stops once the budget is spent.
      vi.mocked(fetchWithRetry).mockImplementation(async () => droppedStreamResponse());

      const pending = requestWeeklyCopy(db);
      const rejects = expect(pending).rejects.toThrow(/ended before message_stop/);
      await vi.advanceTimersByTimeAsync(60_000);
      await rejects;

      // Two full-ceiling charges spend the two-request edition budget, so the
      // third HTTP attempt DIGEST_FETCH_MAX_RETRIES allows never starts.
      expect(vi.mocked(fetchWithRetry)).toHaveBeenCalledTimes(2);
      expect(recordOutcomeSafe).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.ANTHROPIC, false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prices and attributes a server-side fallback across every billed model attempt", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(completedStreamResponse({
      output_tokens: 50,
      iterations: [
        { type: "message", model: "claude-opus-5-5", input_tokens: 100, output_tokens: 1000 },
        { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 120, output_tokens: 50 },
      ],
    }));

    const result = await requestWeeklyCopy(db);

    // Opus 5.5 declined after 1,000 billed output tokens (4/20 per MTok);
    // Opus 4.8 served the message (5/25 per MTok). The top-level usage alone
    // (50 output tokens) would miss the declined attempt entirely.
    expect(result.llmAttempts).toMatchObject([{
      requestedModel: WEEKLY_RECAP_LLM_CONFIG.model,
      servedModel: "claude-opus-4-8",
      outputTokens: 50,
      costUsd: (100 * 4 + 1000 * 20 + 120 * 5 + 50 * 25) / 1_000_000,
    }]);
  });

  it("prices an Opus 5.5 attempt at Opus 5.5 rates from the usage shape the API returns", async () => {
    // Every stream carries one `message` iteration whose model is null when no
    // fallback ran, and `claude-opus-5-5` also matches the Opus 5 price prefix.
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(completedStreamResponse({
      output_tokens: 3000,
      iterations: [{ type: "message", model: null, input_tokens: 100, output_tokens: 3000 }],
    }));

    const result = await requestDigestCopy({
      db,
      anthropicApiKey: "key",
      systemPrompt: "system",
      userPrompt: "user",
      llmConfig: { ...WEEKLY_RECAP_LLM_CONFIG, model: "claude-opus-5-5" },
      logPrefix: "test",
    });

    expect(result.llmAttempts).toMatchObject([{
      servedModel: "claude-opus-5-5",
      costUsd: (100 * 4 + 3000 * 20) / 1_000_000,
    }]);
  });
});

function textStreamResponse(text: string, outputTokens = 500): Response {
  return anthropicSseResponse([
    { event: "message_start", data: { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 100 } } } },
    { event: "content_block_delta", data: { type: "content_block_delta", delta: { type: "text_delta", text } } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: outputTokens } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

describe("requestDigestCopy heavy profile", () => {
  const db = {} as D1Database;
  const draft = JSON.stringify({ title: "Draft title", text: "Draft text", extended: "Draft extended copy.", meta: { lead: "depeg" } });
  const revised = JSON.stringify({ title: "Revised title", text: "Revised text", extended: "Revised extended copy.", meta: { lead: "depeg" } });
  const audit = JSON.stringify({
    claims: [
      { claim: "USDC burned $455M", verdict: "misleading", evidence: "supply fell; no mint/burn data", fix: "say supply fell" },
      { claim: "PSI is 91", verdict: "supported", evidence: "PSI 91" },
    ],
    editorial: [],
  });

  beforeEach(() => {
    vi.mocked(fetchWithRetry).mockReset();
    vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true);
    vi.mocked(recordOutcomeSafe).mockReset().mockResolvedValue(null);
  });

  it("audits the draft, publishes the revision, and keeps the draft for review", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(textStreamResponse(draft))
      .mockResolvedValueOnce(textStreamResponse(`Audit:\n${audit}`))
      .mockResolvedValueOnce(textStreamResponse(revised));

    const result = await requestDigestCopy({
      db,
      anthropicApiKey: "key",
      systemPrompt: "writer system",
      userPrompt: "evidence packet",
      llmConfig: WEEKLY_RECAP_LLM_CONFIG,
      llmProfile: "heavy",
      logPrefix: "test",
    });

    expect(result).toMatchObject({ kind: "ok", digestTitle: "Revised title", llmProfile: "heavy", copyServedModel: "claude-opus-5-5" });
    expect(result.llmAttempts.map((attempt) => attempt.requestKind)).toEqual(["original", "audit", "revise"]);
    expect(result.heavy).toMatchObject({
      outcome: "revised",
      audit: { claimCount: 2, verdicts: { misleading: 1, supported: 1 }, findings: [{ verdict: "misleading", claim: "USDC burned $455M" }] },
      draft: { title: "Draft title", extended: "Draft extended copy." },
    });
    const auditBody = JSON.parse(vi.mocked(fetchWithRetry).mock.calls[1]![1]!.body as string) as { system: string; messages: { content: string }[] };
    expect(auditBody.system).toContain("fact-check desk");
    expect(auditBody.messages[0]!.content).toContain("evidence packet");
    expect(auditBody.messages[0]!.content).toContain("Draft extended copy.");
    const reviseBody = JSON.parse(vi.mocked(fetchWithRetry).mock.calls[2]![1]!.body as string) as { system: string; messages: { content: string }[] };
    expect(reviseBody.system).toBe("writer system");
    expect(reviseBody.messages[0]!.content).toContain("USDC burned $455M");
    // Only the writer leg reports a provider outcome to the circuit breaker.
    expect(vi.mocked(recordOutcomeSafe)).toHaveBeenCalledTimes(1);
    const meta = JSON.parse(result.digestMeta!) as { llm: { profile: string; copyServedModel: string }; heavy: { outcome: string } };
    expect(meta.llm).toMatchObject({ profile: "heavy", copyServedModel: "claude-opus-5-5" });
    expect(meta.heavy.outcome).toBe("revised");
  });

  it("keeps the draft when the audit fails, without tripping the circuit breaker", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(textStreamResponse(draft))
      .mockResolvedValue(new Response("bad request", { status: 400 }));

    const result = await requestDigestCopy({
      db,
      anthropicApiKey: "key",
      systemPrompt: "writer system",
      userPrompt: "evidence packet",
      llmConfig: WEEKLY_RECAP_LLM_CONFIG,
      llmProfile: "heavy",
      logPrefix: "test",
    });

    expect(result).toMatchObject({ kind: "ok", digestTitle: "Draft title", heavy: { outcome: "audit-failed", draft: null } });
    expect(vi.mocked(recordOutcomeSafe)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordOutcomeSafe)).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.ANTHROPIC, true);
  });

  it("discards a revision that carries more hard validator issues than the draft", async () => {
    const overlong = JSON.stringify({ title: "Revised title", text: "x".repeat(300), extended: "Revised extended copy.", meta: {} });
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(textStreamResponse(draft))
      // The draft's hard word-count issue earns one corrective; it returns the same draft.
      .mockResolvedValueOnce(textStreamResponse(draft))
      .mockResolvedValueOnce(textStreamResponse(audit))
      .mockResolvedValueOnce(textStreamResponse(overlong));

    const result = await requestDigestCopy({
      db,
      anthropicApiKey: "key",
      systemPrompt: "writer system",
      userPrompt: "evidence packet",
      llmConfig: WEEKLY_RECAP_LLM_CONFIG,
      llmProfile: "heavy",
      validationProfile: { kind: "weekly" },
      logPrefix: "test",
    });

    expect(result.llmAttempts.map((attempt) => attempt.requestKind)).toEqual(["original", "corrective", "audit", "revise"]);
    expect(result).toMatchObject({ digestTitle: "Draft title", heavy: { outcome: "draft-kept-revision-worse" } });
    expect(result.qualityIssues.some((issue) => issue.code === "tweet-too-long")).toBe(false);
  });

  it("makes no heavy requests under the standard profile", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(textStreamResponse(draft));
    const result = await requestDigestCopy({
      db,
      anthropicApiKey: "key",
      systemPrompt: "writer system",
      userPrompt: "evidence packet",
      llmConfig: WEEKLY_RECAP_LLM_CONFIG,
      logPrefix: "test",
    });
    expect(vi.mocked(fetchWithRetry)).toHaveBeenCalledTimes(1);
    expect(result.heavy).toBeUndefined();
    expect(JSON.parse(result.digestMeta!)).toMatchObject({ llm: { profile: "standard" } });
  });
});

describe("insertDigestRecord", () => {
  function makeOptions(db: D1Database, signal?: AbortSignal) {
    return {
      db,
      generatedAt: 1_710_000_000,
      digestText: "Digest body",
      digestTitle: "Digest title",
      inputData: { ok: true },
      digestExtended: "Extended body",
      digestMeta: JSON.stringify({ type: "daily" }),
      signal,
    };
  }

  function setupDigestSqlite(): DatabaseSync {
    const sqlite = createLatestSchemaSqlite().sqlite;
    return sqlite;
  }

  function sqliteD1(
    sqlite: DatabaseSync,
    throwAfterRun?: (runCount: number) => Error | null,
  ): D1Database & { getRunCount: () => number } {
    let runCount = 0;

    return {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => ({
          run: async () => {
            runCount++;
            const result = sqlite.prepare(sql).run(...(binds as never[]));
            const error = throwAfterRun?.(runCount);
            if (error) throw error;
            return { success: true, meta: { changes: Number(result.changes) } };
          },
        }),
      }),
      getRunCount: () => runCount,
    } as D1Database & {
      getRunCount: () => number;
    };
  }

  it("retries transient D1 overloads", async () => {
    vi.useFakeTimers();
    const db = makeRunCountingNoopD1((attempt) =>
      attempt === 1 ? new Error("D1 DB is overloaded") : null,
    );

    const pending = expect(insertDigestRecord(makeOptions(db))).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    await pending;

    expect(db.getRunCount()).toBe(2);
  });

  it("does not duplicate the digest row when a retried D1 write already committed", async () => {
    vi.useFakeTimers();
    const sqlite = setupDigestSqlite();
    const db = sqliteD1(sqlite, (runCount) =>
      runCount === 1 ? new Error("D1 DB storage operation exceeded timeout") : null,
    );

    try {
      const pending = expect(insertDigestRecord(makeOptions(db))).resolves.toBeUndefined();
      await vi.runAllTimersAsync();
      await pending;

      const rows = sqlite
        .prepare("SELECT generated_at, digest_text, digest_title, input_data, digest_extended, digest_meta FROM daily_digest")
        .all();
      expect(db.getRunCount()).toBe(2);
      expect(rows).toEqual([{
        generated_at: 1_710_000_000,
        digest_text: "Digest body",
        digest_title: "Digest title",
        input_data: '{"ok":true}',
        digest_extended: "Extended body",
        digest_meta: '{"type":"daily"}',
      }]);
    } finally {
      sqlite.close();
    }
  });

  it("honors an already-aborted signal before preparing the insert", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop-digest"));
    const prepare = vi.fn();
    const db = makeNoopD1({
      prepare,
    });

    await expect(insertDigestRecord(makeOptions(db, controller.signal))).rejects.toThrow("stop-digest");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("honors an abort that fires while the D1 insert is in flight", async () => {
    const controller = new AbortController();
    const prepare = vi.fn(() => ({
      bind: () => ({
        run: async () => {
          controller.abort(new Error("stop-after-insert"));
          return { success: true, meta: { changes: 1 } };
        },
      }),
    }));
    const db = makeNoopD1({
      prepare,
    });

    await expect(insertDigestRecord(makeOptions(db, controller.signal))).rejects.toThrow("stop-after-insert");
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

describe("markDigestMetaBlocked", () => {
  it("preserves existing meta fields and adds the blocked flag", () => {
    const marked = JSON.parse(
      markDigestMetaBlocked(JSON.stringify({ type: "weekly", leadSignalId: "depeg:x:active" })),
    ) as Record<string, unknown>;
    expect(marked.qualityGate).toBe("blocked");
    expect(marked.type).toBe("weekly");
    expect(marked.leadSignalId).toBe("depeg:x:active");
  });

  it("wraps null and unparseable meta in a valid blocked payload", () => {
    expect(JSON.parse(markDigestMetaBlocked(null))).toEqual({ qualityGate: "blocked" });
    expect(JSON.parse(markDigestMetaBlocked("not-json{"))).toEqual({ qualityGate: "blocked" });
  });
});

describe("digest channel status", () => {
  it.each([
    ["ok", "delivered"],
    ["ok+appendix(cemetery=1)", "delivered"],
    ["skipped: already-sent", "delivered"],
    ["failed: Twitter API 503", "retryable"],
    ["pending", "retryable"],
    ["skipped: circuit-open", "retryable"],
    ["skipped: in-flight", "retryable"],
    ["skipped: stale-safety-identity", "retryable"],
    ["skipped: safety-identity-unavailable", "retryable"],
    ["queued: pending", "retryable"],
    ["queued: sending", "retryable"],
    ["queued: transport-circuit-open", "retryable"],
    ["outbox-pending", "retryable"],
    ["outbox-sending", "retryable"],
    ["skipped: execution-unknown", "terminal-unsent"],
    ["skipped: attempt-limit", "terminal-unsent"],
    ["skipped: quality-gate", "terminal-unsent"],
    ["queued: execution_unknown", "terminal-unsent"],
    ["queued: failed_permanent", "terminal-unsent"],
    ["outbox-execution_unknown", "terminal-unsent"],
    ["outbox-failed_permanent", "terminal-unsent"],
    ["outbox-sent", "delivered"],
    ["skipped: no-creds", "not-configured"],
    ["no-creds", "not-configured"],
  ] as const)("classifies %s as %s", (status, disposition) => {
    expect(classifyDigestChannelStatus(status)).toBe(disposition);
  });

  it("defaults unknown statuses to terminal-unsent", () => {
    expect(classifyDigestChannelStatus("queued: a-new-state")).toBe("terminal-unsent");
    expect(classifyDigestChannelStatus("something-unrecognized")).toBe("terminal-unsent");
  });

  it("treats already-sent as delivered for lifecycle metadata", () => {
    expect(didDigestChannelDeliver("skipped: already-sent")).toBe(true);
    expect(didDigestChannelDeliver("skipped: execution-unknown")).toBe(false);
  });
});

describe("runDigestChannelDelivery", () => {
  const db = {} as D1Database;

  beforeEach(() => {
    vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true);
    vi.mocked(recordOutcomeSafe).mockReset().mockResolvedValue(null);
  });

  function options(deliver: (creds: string) => Promise<string | void>, creds: string | null = "creds") {
    return {
      db,
      circuitSource: "twitter-api",
      creds,
      logPrefix: "test-digest",
      channelLabel: "Twitter",
      deliver,
    };
  }

  it("uses the shared skipped grammar when credentials are absent", async () => {
    const deliver = vi.fn(async () => "ok");

    await expect(runDigestChannelDelivery(options(deliver, null))).resolves.toBe("skipped: no-creds");
    expect(deliver).not.toHaveBeenCalled();
    expect(shouldAttemptFetch).not.toHaveBeenCalled();
    expect(recordOutcomeSafe).not.toHaveBeenCalled();
  });

  it.each(["skipped: already-sent", "skipped: in-flight", "skipped: safety-identity-unavailable"])(
    "does not heal the circuit for a non-throwing %s skip",
    async (status) => {
      const deliver = vi.fn(async () => status);

      await expect(runDigestChannelDelivery(options(deliver))).resolves.toBe(status);
      expect(recordOutcomeSafe).not.toHaveBeenCalled();
    },
  );

  it("records circuit success only for an explicit delivered status", async () => {
    const deliver = vi.fn(async () => "ok+appendix(cemetery=1)");

    await expect(runDigestChannelDelivery(options(deliver))).resolves.toBe("ok+appendix(cemetery=1)");
    expect(recordOutcomeSafe).toHaveBeenCalledWith(db, "twitter-api", true);
  });
});

describe("runtime digest credentials", () => {
  const twitter = {
    TWITTER_API_KEY: " key ",
    TWITTER_API_SECRET: " secret ",
    TWITTER_ACCESS_TOKEN: " token ",
    TWITTER_ACCESS_TOKEN_SECRET: " token-secret ",
  };

  it("trims credential values and treats whitespace-only values as absent", () => {
    expect(buildTwitterCreds(twitter as Parameters<typeof buildTwitterCreds>[0])).toEqual({
      apiKey: "key",
      apiSecret: "secret",
      accessToken: "token",
      accessTokenSecret: "token-secret",
    });
    expect(
      buildTwitterCreds({ ...twitter, TWITTER_API_SECRET: "   " } as Parameters<typeof buildTwitterCreds>[0]),
    ).toBeNull();
    expect(
      buildTelegramCreds({ TELEGRAM_BOT_TOKEN: " bot ", TELEGRAM_CHAT_ID: "  " } as Parameters<typeof buildTelegramCreds>[0]),
    ).toBeNull();
    expect(
      buildTelegramOperatorCreds({ TELEGRAM_BOT_TOKEN: "bot\n", TELEGRAM_OPERATOR_CHAT_ID: " -100123" }),
    ).toEqual({ botToken: "bot", chatId: "-100123" });
    expect(
      buildTelegramOperatorCreds({ TELEGRAM_BOT_TOKEN: "bot", TELEGRAM_OPERATOR_CHAT_ID: "   " }),
    ).toBeNull();
  });

  it("returns only missing Twitter and Telegram environment variable names", () => {
    expect(missingTwitterCredentialNames({ ...twitter, TWITTER_ACCESS_TOKEN: "" })).toEqual([
      "TWITTER_ACCESS_TOKEN",
    ]);
    expect(missingTelegramCredentialNames({ TELEGRAM_BOT_TOKEN: "  ", TELEGRAM_CHAT_ID: " chat " })).toEqual([
      "TELEGRAM_BOT_TOKEN",
    ]);
    expect(missingTelegramCredentialNames({ TELEGRAM_BOT_TOKEN: "bot", TELEGRAM_CHAT_ID: "chat" })).toEqual([]);
  });
});

const GENERATED_AT = 1_710_000_000;

/**
 * D1 can report a retriable overload error after the statement already
 * committed (the platform suite pins that "commit, then throw" shape for
 * insertDigestRecord). Here the first INSERT persists and loses its response;
 * the retry then dedupes against the row this same run just wrote.
 */
function makeCommitThenTimeoutDb(db: D1Database): {
  db: D1Database;
  getInsertAttempts: () => number;
} {
  let insertAttempts = 0;
  const retrying = {
    prepare: (query: string) => {
      const statement = db.prepare(query);
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              const result = await bound.run();
              if (query.includes("INSERT INTO daily_digest")) {
                insertAttempts += 1;
                if (insertAttempts === 1) {
                  throw new Error("D1 DB storage operation exceeded timeout");
                }
              }
              return result;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db: retrying, getInsertAttempts: () => insertAttempts };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("publishDigestEdition after a commit-then-timeout D1 retry", () => {
  it("leaves a retryable X ledger entry when the circuit holds a new edition", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      vi.mocked(shouldAttemptFetch).mockResolvedValueOnce(false);
      const creds = { apiKey: "k", apiSecret: "s", accessToken: "a", accessTokenSecret: "t" };
      const outcome = await publishDigestEdition({
        db, kind: "weekly", generatedAt: GENERATED_AT, digestDate: "2024-03-09", editionNumber: null,
        copy: { title: "Yields hold steady", text: "Digest body.", extended: "Digest body.", meta: null },
        inputData: {}, safetyContext: null, qualityGateStatus: null, degradedReasons: [], safetyMap: null,
        twitter: { creds, markerKey: "held" }, telegram: null,
      });
      expect(outcome.tweetStatus).toBe("skipped: circuit-open");
      expect(await readTwitterDigestDeliveryStatus(db, "held")).toBeNull();
    } finally { sqlite.close(); }
  });

  it("reports the durably stored edition on the confirmed output clock", async () => {
    vi.useFakeTimers();
    const { sqlite, db: sqliteDb } = createLatestSchemaSqlite();
    try {
      const { db, getInsertAttempts } = makeCommitThenTimeoutDb(sqliteDb);

      const pending = publishDigestEdition({
        db,
        kind: "weekly",
        generatedAt: GENERATED_AT,
        digestDate: "2024-03-09",
        editionNumber: null,
        copy: {
          title: "Treasury yields hold steady",
          text: "Digest body for the week.",
          extended: "Extended digest body for the week.",
          meta: JSON.stringify({ type: "weekly" }),
        },
        inputData: { activeDepegCount: 2 },
        safetyContext: null,
        qualityGateStatus: null,
        degradedReasons: [],
        safetyMap: null,
        // Optional channels without credentials are a terminal-unsent delivery
        // outcome, not a persistence failure; neither touches D1.
        twitter: {
          creds: null,
          markerKey: "digest:2024-03-09",
          required: true,
          missingCredentialNames: [],
        },
        telegram: {
          creds: null,
          editionKey: "weekly:2024-03-09",
          required: true,
          missingCredentialNames: [],
        },
      });
      await vi.runAllTimersAsync();
      const outcome = await pending;

      expect(getInsertAttempts()).toBe(2);
      expect(
        sqlite
          .prepare("SELECT generated_at, digest_title FROM daily_digest")
          .all(),
      ).toEqual([{ generated_at: GENERATED_AT, digest_title: "Treasury yields hold steady" }]);

      // The row is stored and served by the public digest endpoints, so this
      // run published its output; a later attempt must not inherit an older
      // confirmed-output clock.
      expect(outcome.outputPublishedAt).toBe(GENERATED_AT);
    } finally {
      sqlite.close();
    }
  });
});

describe("runTelegramDigestDeliveryWithPermit", () => {
  const creds = { botToken: "bot", chatId: "chat" };
  const db = {} as D1Database;

  beforeEach(() => {
    vi.mocked(shouldAttemptFetch).mockReset();
  });

  it("stays queued without crossing the send boundary while the Telegram circuit is open", async () => {
    vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
    const deliver = vi.fn();

    const status = await runTelegramDigestDeliveryWithPermit({
      db, creds, owner: "daily-digest", editionKey: "daily:2026-08-16", deliver,
    });

    expect(status).toBe("queued: transport-circuit-open");
    expect(deliver).not.toHaveBeenCalled();
    expect(vi.mocked(shouldAttemptFetch)).toHaveBeenCalledWith(db, "telegram-api");
  });

  it("delivers while the circuit is closed", async () => {
    vi.mocked(shouldAttemptFetch).mockResolvedValue(true);
    expect(await runTelegramDigestDeliveryWithPermit({
      db, creds, owner: "weekly-recap", editionKey: "weekly:2026-08-16", deliver: async () => "ok",
    })).toBe("ok");
  });

  it("queues without delivery when the circuit cannot be read", async () => {
    vi.mocked(shouldAttemptFetch).mockRejectedValue(new Error("circuit unavailable"));
    const deliver = vi.fn();
    expect(await runTelegramDigestDeliveryWithPermit({
      db, creds, owner: "daily-digest", editionKey: "daily:test", deliver,
    })).toBe("queued: transport-control-unavailable");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("does not send after an abort during the circuit read", async () => {
    const controller = new AbortController();
    vi.mocked(shouldAttemptFetch).mockImplementation(async () => {
      controller.abort(new Error("stopped during admission"));
      return true;
    });
    const deliver = vi.fn();
    expect(await runTelegramDigestDeliveryWithPermit({
      db, creds, owner: "daily-digest", editionKey: "daily:test", deliver, signal: controller.signal,
    })).toBe("failed: Error: stopped during admission");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("reports a delivery failure", async () => {
    vi.mocked(shouldAttemptFetch).mockResolvedValue(true);
    expect(await runTelegramDigestDeliveryWithPermit({
      db, creds, owner: "daily-digest", editionKey: "daily:test",
      deliver: vi.fn().mockRejectedValue(new Error("delivery unavailable")),
    })).toBe("failed: Error: delivery unavailable");
  });
});

describe("mapTelegramDigestPermittedDelivery", () => {
  const labels = { success: "ok", alreadySent: "skipped: already-sent" };

  it.each([
    [{ outcome: "sent", state: "sent", errorClass: null }, "ok"],
    [{ outcome: "skipped", state: "sent", errorClass: null }, "skipped: already-sent"],
    [{ outcome: "skipped", state: "sending", errorClass: null }, "queued: sending"],
    [{ outcome: "pending", state: "pending", errorClass: "rate_limit" }, "failed: Telegram digest pending: rate_limit"],
  ] as const)("maps %o to %s", (delivery, expected) => {
    expect(mapTelegramDigestPermittedDelivery(delivery, labels)).toBe(expected);
  });
});
