import { afterEach, describe, expect, it, vi } from "vitest";
import { runIdempotentAction } from "../idempotency";
import { DEFAULT_ADMIN_REQUEST_JSON_MAX_BYTES } from "../api-json-body";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

interface TestIdempotencyRecord {
  request_hash: string;
  response_status: number;
  response_body: string;
  created_at: number;
  reservation_owner: string | null;
  reservation_generation: number;
  execution_started_at: number | null;
}

interface TestDbOptions {
  failBeginOnce?: boolean;
  failTerminalUpdates?: boolean;
  ambiguousTerminalCommitOnce?: boolean;
  beforeTerminalUpdate?: (record: TestIdempotencyRecord) => void;
  beforePreExecutionRelease?: (record: TestIdempotencyRecord) => void;
  beforeStartedUnknownUpdate?: (record: TestIdempotencyRecord) => void;
}

const ok = (changes: number) => ({ success: true, meta: { changes } });

function matchesOwner(
  record: TestIdempotencyRecord | undefined,
  requestHash: string,
  expectedStatus: number,
  owner: string,
  generation: number,
  started: boolean,
): record is TestIdempotencyRecord {
  return !!record
    && record.request_hash === requestHash
    && record.response_status === expectedStatus
    && (started ? record.execution_started_at != null : record.execution_started_at == null)
    && record.reservation_owner === owner
    && record.reservation_generation === generation;
}

function makeIdempotencyDb(options: TestDbOptions = {}): D1Database & {
  getHistory(): Array<{ sql: string; binds: unknown[] }>;
  getRecord(action: string, key: string): TestIdempotencyRecord | undefined;
} {
  const store = new Map<string, TestIdempotencyRecord>();
  const history: Array<{ sql: string; binds: unknown[] }> = [];
  let failBeginOnce = options.failBeginOnce ?? false;
  let ambiguousTerminalCommitOnce = options.ambiguousTerminalCommitOnce ?? false;

  const stmt = (sql: string) => ({
    bind: (...args: unknown[]) => ({
      first: async <T>() => {
        history.push({ sql, binds: [...args] });
        return (sql.includes("FROM admin_idempotency_keys") ? store.get(`${args[0]}:${args[1]}`) ?? null : null) as T | null;
      },
      run: async () => {
        history.push({ sql, binds: [...args] });
        if (sql.includes("INSERT OR IGNORE INTO admin_idempotency_keys")) {
          const [action, idempotencyKey, request_hash, response_status, response_body, created_at, reservation_owner] =
            args as [string, string, string, number, string, number, string];
          const mapKey = `${action}:${idempotencyKey}`;
          if (store.has(mapKey)) return ok(0);
          store.set(mapKey, { request_hash, response_status, response_body, created_at, reservation_owner, reservation_generation: 1, execution_started_at: null });
          return ok(1);
        }
        if (sql.includes("reservation_generation = reservation_generation + 1")) {
          const [owner, createdAt, action, idempotencyKey, requestHash, expectedStatus, expectedGen, cutoff] =
            args as [string, number, string, string, string, number, number, number];
          const record = store.get(`${action}:${idempotencyKey}`);
          if (!record || record.request_hash !== requestHash || record.response_status !== expectedStatus
            || record.execution_started_at != null || record.reservation_generation !== expectedGen || record.created_at >= cutoff) {
            return ok(0);
          }
          Object.assign(record, { reservation_owner: owner, reservation_generation: expectedGen + 1, response_body: "", created_at: createdAt });
          return ok(1);
        }
        if (sql.includes("SET execution_started_at = ?")) {
          if (failBeginOnce) { failBeginOnce = false; return ok(0); }
          const [startedAt, action, idempotencyKey, requestHash, expectedStatus, owner, generation] =
            args as [number, string, string, string, number, string, number];
          const record = store.get(`${action}:${idempotencyKey}`);
          if (!matchesOwner(record, requestHash, expectedStatus, owner, generation, false)) return ok(0);
          record.execution_started_at = startedAt;
          return ok(1);
        }
        if (sql.includes("SET response_status = ?") && sql.includes("AND execution_started_at < ?")) {
          const [status, body, createdAt, action, idempotencyKey, requestHash, expectedStatus, expectedStartedAt, expectedGen, cutoff] =
            args as [number, string, number, string, string, string, number, number, number, number];
          const record = store.get(`${action}:${idempotencyKey}`);
          if (record) options.beforeStartedUnknownUpdate?.(record);
          if (!record || record.request_hash !== requestHash || record.response_status !== expectedStatus
            || record.execution_started_at !== expectedStartedAt || record.reservation_generation !== expectedGen
            || record.execution_started_at >= cutoff) {
            return ok(0);
          }
          Object.assign(record, { response_status: status, response_body: body, created_at: createdAt });
          return ok(1);
        }
        if (sql.includes("SET response_status = ?")) {
          const [status, body, createdAt, action, idempotencyKey, requestHash, expectedStatus, owner, generation] =
            args as [number, string, number, string, string, string, number, string, number];
          const record = store.get(`${action}:${idempotencyKey}`);
          if (record) options.beforeTerminalUpdate?.(record);
          if (options.failTerminalUpdates) throw new Error("terminal persistence unavailable");
          if (!matchesOwner(record, requestHash, expectedStatus, owner, generation, true)) return ok(0);
          Object.assign(record, { response_status: status, response_body: body, created_at: createdAt });
          if (ambiguousTerminalCommitOnce) {
            ambiguousTerminalCommitOnce = false;
            throw new Error("D1 DB storage operation exceeded timeout");
          }
          return ok(1);
        }
        if (sql.includes("DELETE FROM admin_idempotency_keys") && sql.includes("reservation_owner = ?")) {
          const [action, idempotencyKey, requestHash, expectedStatus, owner, generation] =
            args as [string, string, string, number, string, number];
          const mapKey = `${action}:${idempotencyKey}`;
          const record = store.get(mapKey);
          if (record) options.beforePreExecutionRelease?.(record);
          if (!matchesOwner(record, requestHash, expectedStatus, owner, generation, true)) return ok(0);
          store.delete(mapKey);
          return ok(1);
        }
        if (sql.includes("DELETE FROM admin_idempotency_keys")) {
          const [cutoff, pendingStatus, unknownStatus] = args as [number, number, number];
          let changes = 0;
          for (const [key, record] of store) {
            if (record.created_at < cutoff && record.response_status !== pendingStatus && record.response_status !== unknownStatus) {
              store.delete(key);
              changes++;
            }
          }
          return ok(changes);
        }
        return ok(0);
      },
    }),
  });

  return makeNoopD1({
    prepare: (sql: string) => stmt(sql),
    batch: async () => [],
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
    getHistory: () => history.map((entry) => ({ sql: entry.sql, binds: [...entry.binds] })),
    getRecord: (action: string, key: string) => store.get(`${action}:${key}`),
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function request(key: string, query = "batch=1"): Request {
  return new Request(`https://x/api/backfill-dews?${query}`, {
    method: "POST", headers: { "Idempotency-Key": key }, body: JSON.stringify({ batch: 1 }),
  });
}

function streamedRequest(key: string, chunks: string[]): Request {
  const encoder = new TextEncoder();
  return new Request("https://x/api/backfill-dews?batch=1", {
    method: "POST", headers: { "Idempotency-Key": key },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}

const runAction = (
  db: D1Database,
  keyOrReq: string | Request,
  execute: () => Promise<Response>,
  opts?: Parameters<typeof runIdempotentAction>[4] & { action?: string },
) => {
  const { action = "backfill-depegs", ...actionOpts } = opts ?? {};
  return runIdempotentAction(db, action, typeof keyOrReq === "string" ? request(keyOrReq) : keyOrReq, execute, actionOpts);
};

describe("runIdempotentAction", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("releases an explicitly retryable pre-execution result for the same-key retry", async () => {
    const db = makeIdempotencyDb();
    let calls = 0;
    const opts = { action: "feedback-submit", isPreExecutionRetryable: (response: Response) => response.status === 429 };
    const execute = async () => ++calls === 1 ? Response.json({ error: "try later" }, { status: 429 }) : Response.json({ ok: true });
    const first = await runAction(db, "pre-execution", execute, opts);
    const retry = await runAction(db, "pre-execution", execute, opts);
    expect(first.status).toBe(429);
    expect(first.headers.get("X-Idempotent-Replay")).toBe("false");
    expect(retry.status).toBe(200);
    expect(retry.headers.get("X-Idempotent-Replay")).toBe("false");
    expect(calls).toBe(2);
  });

  it("blocks a concurrent duplicate until the retryable pre-execution owner releases", async () => {
    const db = makeIdempotencyDb();
    const started = deferred(), gate = deferred<Response>();
    let calls = 0;
    const execute = async () => ++calls === 1 ? (started.resolve(), gate.promise) : Response.json({ ok: true });
    const opts = { action: "feedback-submit", isPreExecutionRetryable: (response: Response) => response.status === 429 };

    const firstPromise = runAction(db, "pre-execution-concurrent", execute, opts);
    await started.promise;
    const concurrent = await runAction(db, "pre-execution-concurrent", execute, opts);
    gate.resolve(Response.json({ error: "try later" }, { status: 429 }));
    const first = await firstPromise;
    const retry = await runAction(db, "pre-execution-concurrent", execute, opts);

    expect(concurrent.status).toBe(503);
    expect(concurrent.headers.get("X-Execution-Certainty")).toBe("unknown");
    expect(first.status).toBe(429);
    expect(retry.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("does not release a pre-execution reservation after its ownership changes", async () => {
    const db = makeIdempotencyDb({
      beforePreExecutionRelease: (record) => { record.reservation_owner = "new-owner"; record.reservation_generation += 1; },
    });
    const response = await runAction(db, "pre-execution-owner-change", async () => Response.json({ error: "try later" }, { status: 503 }),
      { action: "feedback-submit", isPreExecutionRetryable: () => true });
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Execution-Certainty")).toBe("unknown");
    expect(db.getRecord("feedback-submit", "pre-execution-owner-change")).toMatchObject({
      response_status: -1, reservation_owner: "new-owner", reservation_generation: 2,
    });
  });

  it("allows a generic caller to persist a confirmed 5xx response", async () => {
    const db = makeIdempotencyDb();
    let calls = 0;
    const execute = async () => { calls++; return Response.json({ error: "confirmed rejection" }, { status: 500 }); };
    const opts = { action: "feedback-submit", isExecutionOutcomeUnknown: () => false };
    const first = await runAction(db, "confirmed-5xx", execute, opts);
    const replay = await runAction(db, "confirmed-5xx", execute, opts);
    expect(first.status).toBe(500);
    expect(replay.status).toBe(500);
    expect(replay.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(calls).toBe(1);
  });

  it("rejects an oversized fingerprint before reserving or executing", async () => {
    const db = makeIdempotencyDb();
    const execute = vi.fn(async () => Response.json({ impossible: true }));
    const response = await runAction(db, streamedRequest("oversized", ['{"pad":"', "x".repeat(DEFAULT_ADMIN_REQUEST_JSON_MAX_BYTES), '"}']), execute);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "Request body too large" });
    expect(db.getHistory()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("replays a stored terminal response", async () => {
    const db = makeIdempotencyDb();
    let calls = 0;
    const execute = async () => Response.json({ ok: true, calls: ++calls });
    const first = await runAction(db, "replay", execute);
    const second = await runAction(db, "replay", execute);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(calls).toBe(1);
  });

  it("keeps one-time secrets out of stored and replayed sensitive responses", async () => {
    const db = makeIdempotencyDb();
    const plaintextToken = "ph_live_secret_that_must_not_be_persisted";
    let calls = 0;
    const execute = async () => { calls++; return Response.json({ key: { id: 7, name: "Ops Key" }, token: plaintextToken }, { status: 201 }); };
    const opts = {
      action: "api-key-create",
      sensitiveReplayBody: (body: string) => JSON.stringify({
        key: (JSON.parse(body) as { key: unknown }).key, tokenUnavailableOnReplay: true, recovery: "Rotate the identified API key.",
      }),
    };
    const first = await runAction(db, "sensitive", execute, opts);
    const replay = await runAction(db, "sensitive", execute, opts);
    const storedBody = db.getRecord("api-key-create", "sensitive")?.response_body ?? "";
    expect(await first.json()).toMatchObject({ token: plaintextToken });
    expect(storedBody).not.toContain(plaintextToken);
    expect(JSON.parse(storedBody)).toMatchObject({ tokenUnavailableOnReplay: true, key: { id: 7 } });
    await expect(replay.json()).resolves.toMatchObject({ tokenUnavailableOnReplay: true, key: { id: 7, name: "Ops Key" } });
    expect(calls).toBe(1);
  });

  it("fails closed when sensitive replay redaction throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = makeIdempotencyDb();
    const plaintextToken = "ph_live_secret_that_must_never_escape_redaction_failure";
    let calls = 0;
    const execute = async () => { calls++; return Response.json({ key: { id: 9 }, token: plaintextToken }, { status: 201 }); };
    const opts = { action: "api-key-rotate", sensitiveReplayBody: () => { throw new Error("redactor failed"); } };
    const first = await runAction(db, "redactor-failure", execute, opts);
    const replay = await runAction(db, "redactor-failure", execute, opts);
    const stored = db.getRecord("api-key-rotate", "redactor-failure");
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ error: "execution_unknown" });
    expect(stored?.response_status).toBe(-2);
    expect(stored?.response_body).not.toContain(plaintextToken);
    expect(replay.status).toBe(503);
    expect(replay.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(await replay.text()).not.toContain(plaintextToken);
    expect(calls).toBe(1);
  });

  it("does not replay while an execution is in flight", async () => {
    const db = makeIdempotencyDb();
    const started = deferred(), gate = deferred<Response>();
    let calls = 0;
    const execute = async () => { calls++; started.resolve(); return gate.promise; };
    const firstPromise = runAction(db, "in-flight", execute);
    await started.promise;
    const duplicate = await runAction(db, "in-flight", execute);
    expect(duplicate.status).toBe(503);
    expect(await duplicate.json()).toMatchObject({ error: "execution_unknown" });
    expect(calls).toBe(1);
    gate.resolve(Response.json({ ok: true }));
    await expect(firstPromise).resolves.toHaveProperty("status", 200);
  });

  it.each([
    { label: "abandoned reservation before execution starts", action: "backfill-depegs", key: "unstarted", legacy: false, expectedGen: 2 },
    { label: "stranded legacy generation-zero reservation", action: "reset-blacklist-sync", key: "legacy-generation-zero", legacy: true, expectedGen: 1 },
  ])("recovers a $label", async ({ action, key, legacy, expectedGen }) => {
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const db = makeIdempotencyDb({ failBeginOnce: true });
    const first = await runAction(db, key, async () => Response.json({ impossible: true }), { action });
    if (!legacy) expect(first.status).toBe(409);
    const pending = db.getRecord(action, key)!;
    if (legacy) { pending.reservation_generation = 0; pending.reservation_owner = null; }
    pending.created_at = now - 20 * 60 - 1;

    let calls = 0;
    const recovered = await runAction(db, key, async () => Response.json({ calls: ++calls }, { status: 202 }), { action });
    expect(recovered.status).toBe(202);
    expect(calls).toBe(1);
    expect(pending.reservation_generation).toBe(expectedGen);
    expect(pending.response_status).toBe(202);
  });

  it.each(["success", "no-op", "throw", "competing-owner"])(
    "never re-executes a started attempt whose outcome is unknown, however stale (CAS %s)", async (outcome) => {
      const now = 1_800_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now * 1000);
      const db = makeIdempotencyDb({
        beforeStartedUnknownUpdate: (record) => {
          if (outcome === "throw") throw new Error("unknown persistence unavailable");
          if (outcome === "no-op") record.execution_started_at = now;
          if (outcome === "competing-owner") { record.reservation_owner = "new-owner"; record.reservation_generation += 1; }
        },
      });
      const started = deferred();
      void runAction(db, "stale-started", async () => { started.resolve(); return new Promise<Response>(() => {}); });
      await started.promise;
      db.getRecord("backfill-depegs", "stale-started")!.execution_started_at = now - 25 * 60 * 60;

      let retryCalls = 0;
      const execute = async () => Response.json({ calls: ++retryCalls }, { status: 202 });
      const replay = await runAction(db, "stale-started", execute);
      const secondReplay = await runAction(db, "stale-started", execute);
      expect(replay.status).toBe(503);
      const body = await replay.json();
      expect(body).toMatchObject({ error: "execution_unknown" });
      expect(secondReplay.status).toBe(503);
      expect(secondReplay.headers.get("X-Idempotent-Replay")).toBe("true");
      expect(replay.headers.get("Idempotency-Key")).toBe("stale-started");
      expect(replay.headers.get("X-Idempotent-Replay")).toBe("true");
      expect(replay.headers.get("X-Execution-Certainty")).toBe("unknown");
      expect(secondReplay.headers.get("X-Execution-Certainty")).toBe("unknown");
      expect(await secondReplay.json()).toEqual(body);
      expect(retryCalls).toBe(0);
      expect(db.getRecord("backfill-depegs", "stale-started")?.response_status).toBe(outcome === "success" ? -2 : -1);
      if (outcome === "competing-owner") {
        expect(db.getRecord("backfill-depegs", "stale-started")?.reservation_owner).toBe("new-owner");
        expect(db.getRecord("backfill-depegs", "stale-started")?.reservation_generation).toBe(3);
      }
    },
  );

  it("keeps execution_unknown rows out of the terminal TTL so their key can never re-run", async () => {
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const db = makeIdempotencyDb();
    let unknownCalls = 0;
    const unknown = await runAction(db, "old-execution-unknown", async () => { unknownCalls++; throw new Error("effect may have happened"); });
    expect(unknown.status).toBe(503);
    expect((await runAction(db, "old-terminal-ok", async () => Response.json({ ok: true }))).status).toBe(200);

    db.getRecord("backfill-depegs", "old-execution-unknown")!.created_at = now - 8 * 24 * 60 * 60;
    db.getRecord("backfill-depegs", "old-terminal-ok")!.created_at = now - 8 * 24 * 60 * 60;
    await runAction(db, "trigger-prune", async () => Response.json({ ok: true }));
    expect(db.getRecord("backfill-depegs", "old-terminal-ok")).toBeUndefined();

    const replay = await runAction(db, "old-execution-unknown", async () => Response.json({ impossible: ++unknownCalls }));
    expect(replay.status).toBe(503);
    expect(replay.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(db.getRecord("backfill-depegs", "old-execution-unknown")?.response_status).toBe(-2);
    expect(unknownCalls).toBe(1);
  });

  it.each([
    ["execution throws", "throws", true],
    ["handler returns 5xx", "handler-5xx", false],
  ])("stores and replays execution_unknown when %s", async (_label, key, throws) => {
    const db = makeIdempotencyDb();
    let calls = 0;
    const execute = async (): Promise<Response> => {
      calls++;
      if (throws) throw new Error("effect may have happened");
      return Response.json({ error: "partial_failure", detail: "effect may have completed" }, { status: 500 });
    };
    const first = await runAction(db, key, execute);
    const second = await runAction(db, key, execute);
    const stored = db.getRecord("backfill-depegs", key);
    expect(first.status).toBe(503);
    expect(first.headers.get("X-Execution-Certainty")).toBe("unknown");
    expect(second.status).toBe(503);
    expect(second.headers.get("X-Execution-Certainty")).toBe("unknown");
    expect(second.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(stored?.response_status).toBe(-2);
    if (!throws) expect(stored?.response_body).not.toContain("partial_failure");
    expect(calls).toBe(1);
  });

  it("does not replay a successful side effect when terminal persistence fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = makeIdempotencyDb({ failTerminalUpdates: true });
    let effects = 0;
    const execute = async () => Response.json({ effects: ++effects });
    const first = await runAction(db, "persist-fail", execute);
    const retry = await runAction(db, "persist-fail", execute);
    expect(first.status).toBe(503);
    expect(retry.status).toBe(503);
    expect(effects).toBe(1);
    expect(db.getRecord("backfill-depegs", "persist-fail")).toMatchObject({ response_status: -1, execution_started_at: expect.any(Number) });
  });

  it("confirms an ambiguous terminal commit without replaying execution", async () => {
    const db = makeIdempotencyDb({ ambiguousTerminalCommitOnce: true });
    let effects = 0;
    const response = await runAction(db, "ambiguous-commit", async () => Response.json({ effects: ++effects }));
    expect(response.status).toBe(200);
    expect(effects).toBe(1);
    expect(db.getRecord("backfill-depegs", "ambiguous-commit")?.response_status).toBe(200);
  });

  it("fences a late original terminal write after ownership changes", async () => {
    const db = makeIdempotencyDb({
      beforeTerminalUpdate: (record) => { record.reservation_owner = "new-owner"; record.reservation_generation += 1; },
    });
    const response = await runAction(db, "late-owner", async () => Response.json({ ok: true }));
    expect(response.status).toBe(503);
    expect(db.getRecord("backfill-depegs", "late-owner")).toMatchObject({ response_status: -1, reservation_owner: "new-owner", reservation_generation: 2 });
  });

  it("rejects key reuse with a different request fingerprint", async () => {
    const db = makeIdempotencyDb();
    const first = await runAction(db, request("conflict", "batch=1"), async () => Response.json({ ok: true }));
    const second = await runAction(db, request("conflict", "batch=2"), async () => Response.json({ impossible: true }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(second.headers.get("X-Idempotency-Conflict")).toBe("request-mismatch");
  });

  it.each([
    ["body", "POST", "/api/backfill-dews", '{"batch":2}'],
    ["method", "PUT", "/api/backfill-dews", '{"batch":1}'],
    ["pathname", "POST", "/api/other-action", '{"batch":1}'],
  ])("rejects reuse after changing only the %s", async (_component, method, pathname, body) => {
    const db = makeIdempotencyDb();
    let effects = 0;
    const execute = async () => Response.json({ effects: ++effects });
    const first = await runAction(db, "component", execute);
    const changed = new Request(`https://x${pathname}?batch=1`, { method, body, headers: { "Idempotency-Key": "component" } });
    const second = await runAction(db, changed, execute);
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.headers.get("X-Idempotency-Conflict")).toBe("request-mismatch");
    expect(effects).toBe(1);
  });

  it("leaves the original request body readable by execution after fingerprinting", async () => {
    const db = makeIdempotencyDb();
    const original = request("read-body");
    const response = await runAction(db, original, async () => Response.json({ received: await original.json() }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: { batch: 1 } });
  });

  it("canonicalizes query ordering in the request fingerprint", async () => {
    const db = makeIdempotencyDb();
    let calls = 0;
    const execute = async () => Response.json({ calls: ++calls });
    await runAction(db, request("ordered", "batch=1&dryRun=false"), execute);
    const replay = await runAction(db, request("ordered", "dryRun=false&batch=1"), execute);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(calls).toBe(1);
  });
});
