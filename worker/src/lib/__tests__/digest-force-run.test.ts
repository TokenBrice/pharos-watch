import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  DIGEST_FORCE_RUN_CACHE_KEY,
  enqueueDigestForceRun,
  type DigestForceRunRequest,
} from "../digest-force-run";
import { handleTriggerDigest } from "../../api/admin-actions";
import { processDigestForceRun } from "../../cron/digest/force-run-state";
import type { ScheduledRuntimeContext } from "../../handlers/scheduled/context";

const fixtures = createLatestSchemaFixtureTracker();

afterEach(() => {
  fixtures.closeAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function readStored(sqlite: ReturnType<typeof fixtures.open>["sqlite"]): DigestForceRunRequest | null {
  const row = sqlite
    .prepare("SELECT value FROM cache WHERE key = ?")
    .get(DIGEST_FORCE_RUN_CACHE_KEY) as { value?: string } | undefined;
  return row?.value ? (JSON.parse(row.value) as DigestForceRunRequest) : null;
}

describe("enqueueDigestForceRun", () => {
  it("retries definite pre-execution D1 refusals and confirms once stored", async () => {
    vi.useFakeTimers();
    const { db, sqlite } = fixtures.open();
    const origPrepare = db.prepare.bind(db);
    let writeCalls = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("INSERT INTO cache")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          writeCalls += 1;
          if (writeCalls === 1) throw new Error("D1 DB is overloaded");
          return origRun();
        };
        return bound;
      };
      return stmt;
    });

    const pending = enqueueDigestForceRun(db, "daily", 1_700_000_000);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.status).toBe("confirmed");
    expect(writeCalls).toBe(2);
    expect(readStored(sqlite)?.requestId).toBe(result.requestId);
  });

  it("does not overwrite a newer interleaved enqueue when the first write ends ambiguously", async () => {
    const { db, sqlite } = fixtures.open();
    const newerRequest: DigestForceRunRequest = {
      kind: "weekly",
      requestedAt: 1_700_000_010,
      requestId: "manual-digest-newer",
      attempts: 0,
      nextAttemptAt: 1_700_000_010,
      state: "pending",
      lastError: null,
    };
    const origPrepare = db.prepare.bind(db);
    let writeCalls = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("INSERT INTO cache")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          writeCalls += 1;
          // First write commits, a newer request immediately supersedes it, then the first caller sees a lost ack.
          await origRun();
          sqlite
            .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
            .run(JSON.stringify(newerRequest), 1_700_000_010, DIGEST_FORCE_RUN_CACHE_KEY);
          throw new Error("Network connection lost");
        };
        return bound;
      };
      return stmt;
    });

    const result = await enqueueDigestForceRun(db, "daily", 1_700_000_000);
    expect(result.status).toBe("unconfirmed");
    expect(writeCalls).toBe(1);
    expect(readStored(sqlite)).toEqual(newerRequest);
  });

  it("confirms and preserves an already-claimed poller state after an ambiguous commit", async () => {
    const { db, sqlite } = fixtures.open();
    const origPrepare = db.prepare.bind(db);
    let writeCalls = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("INSERT INTO cache")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          writeCalls += 1;
          await origRun();
          // Poller claims our newly written row before our ack returns.
          const current = readStored(sqlite)!;
          sqlite
            .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
            .run(JSON.stringify({ ...current, state: "running", attempts: 1 }), 1_700_000_001, DIGEST_FORCE_RUN_CACHE_KEY);
          throw new Error("Network connection lost");
        };
        return bound;
      };
      return stmt;
    });

    const result = await enqueueDigestForceRun(db, "daily", 1_700_000_000);
    expect(result.status).toBe("confirmed");
    expect(writeCalls).toBe(1);
    expect(readStored(sqlite)).toMatchObject({
      requestId: result.requestId,
      state: "running",
      attempts: 1,
    });
  });

  it("does not overwrite a newer weekly intent that commits during an older daily refusal backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const { db, sqlite } = fixtures.open();
    const origPrepare = db.prepare.bind(db);
    let dailyInjected = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("INSERT INTO cache")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          const rawValue = String(args[1] ?? "");
          if (!dailyInjected && rawValue.includes('"kind":"daily"')) {
            dailyInjected = true;
            throw new Error("D1 DB is overloaded");
          }
          return origRun();
        };
        return bound;
      };
      return stmt;
    });

    const dailyPending = enqueueDigestForceRun(db, "daily", 1_700_000_000);
    // While the older daily request sleeps in refusal backoff, a newer weekly intent commits.
    vi.setSystemTime(1_700_000_005_000);
    const weeklyResult = await enqueueDigestForceRun(db, "weekly", 1_700_000_005);
    expect(weeklyResult.status).toBe("confirmed");

    await vi.runAllTimersAsync();
    const dailyResult = await dailyPending;
    expect(dailyResult.status).toBe("superseded");
    expect(readStored(sqlite)).toMatchObject({
      kind: "weekly",
      requestId: weeklyResult.requestId,
      requestedAt: 1_700_000_005,
    });
  });

  it("preserves requestedAtMs across poller claim so a same-second refused daily retry cannot overwrite a running weekly request", async () => {
    vi.useFakeTimers();
    // Monday 2026-10-12 09:00:00 UTC (+100 ms vs +130 ms in the same Unix second).
    const baseSec = Date.UTC(2026, 9, 12, 9, 0, 0) / 1000;
    const baseMs = baseSec * 1000;
    vi.setSystemTime(baseMs + 100);
    const { db, sqlite } = fixtures.open();
    const origPrepare = db.prepare.bind(db);
    let dailyInjected = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("INSERT INTO cache")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          if (!dailyInjected && String(args[1] ?? "").includes('"kind":"daily"')) {
            dailyInjected = true;
            throw new Error("D1 DB is overloaded");
          }
          return origRun();
        };
        return bound;
      };
      return stmt;
    });

    const dailyPending = enqueueDigestForceRun(db, "daily", baseSec, { requestedAtMs: baseMs + 100 });
    vi.setSystemTime(baseMs + 130);
    const weeklyResult = await enqueueDigestForceRun(db, "weekly", baseSec, { requestedAtMs: baseMs + 130 });
    expect(weeklyResult.status).toBe("confirmed");

    // Poller claims the weekly intent (transitions to running) while daily is still in refusal backoff.
    let markPollerClaimed!: () => void;
    const pollerClaimed = new Promise<void>((resolve) => { markPollerClaimed = resolve; });
    let releasePoller!: () => void;
    const pollerBlocked = new Promise<void>((resolve) => { releasePoller = resolve; });
    const pollerPromise = processDigestForceRun(
      {
        db,
        slotStartedAt: baseSec,
        runLeasedCron: async (_job: string, fn: (signal: AbortSignal) => Promise<unknown>) =>
          fn(new AbortController().signal),
      } as unknown as ScheduledRuntimeContext,
      async () => {
        markPollerClaimed();
        await pollerBlocked;
        return { status: "ok", itemCount: 1 };
      },
    );
    await pollerClaimed;
    expect(readStored(sqlite)).toMatchObject({
      kind: "weekly",
      requestId: weeklyResult.requestId,
      requestedAtMs: baseMs + 130,
      state: "running",
    });

    // Now the older +100ms daily refusal retry fires — must see requestedAtMs=+130ms and return superseded.
    await vi.runAllTimersAsync();
    const dailyResult = await dailyPending;
    expect(dailyResult.status).toBe("superseded");
    expect(readStored(sqlite)).toMatchObject({
      kind: "weekly",
      requestId: weeklyResult.requestId,
      requestedAtMs: baseMs + 130,
      state: "running",
    });
    releasePoller();
    await pollerPromise;
  });

  it("captures requestedAtMs once in handleTriggerDigest before async style reads so crossing a second boundary does not backdate a newer request", async () => {
    vi.useFakeTimers();
    // Monday 2026-10-12 09:00:00.900 UTC
    const baseSec = Date.UTC(2026, 9, 12, 9, 0, 0) / 1000;
    const baseMs = baseSec * 1000;
    const { db, sqlite } = fixtures.open();
    vi.setSystemTime(baseMs + 900);
    const firstRes = await handleTriggerDigest({
      db,
      request: new Request("https://ops-api.pharos.watch/api/trigger-digest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "daily" }),
      }),
      trustedAdmin: true,
    });
    expect(firstRes.status).toBe(202);
    expect(readStored(sqlite)?.requestedAtMs).toBe(baseMs + 900);

    // Second request arrives at +975ms; advance clock past the second boundary (+1010ms) during the async style read.
    vi.setSystemTime(baseMs + 975);
    const origPrepare = db.prepare.bind(db);
    let advancedDuringStyleRead = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM cache WHERE key = ?")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          const bound = origBind(...args);
          const key = String(args[0] ?? "");
          if (!advancedDuringStyleRead && key.startsWith("digest:style-gate-mode:")) {
            const origFirst = bound.first.bind(bound);
            bound.first = async <T = Record<string, unknown>>(colName?: string) => {
              advancedDuringStyleRead = true;
              vi.setSystemTime(baseMs + 1_010);
              return colName !== undefined ? origFirst<T>(colName) : origFirst<T>();
            };
          }
          return bound;
        };
      }
      return stmt;
    });

    const secondRes = await handleTriggerDigest({
      db,
      request: new Request("https://ops-api.pharos.watch/api/trigger-digest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "weekly" }),
      }),
      trustedAdmin: true,
    });
    expect(advancedDuringStyleRead).toBe(true);
    expect(secondRes.status).toBe(202);
    expect(readStored(sqlite)).toMatchObject({
      kind: "weekly",
      requestedAt: baseSec,
      requestedAtMs: baseMs + 975,
    });
  });

  it("preserves same-second Date.now() ordering when requestedAtMs is omitted and uses requestedAt * 1000 for other seconds", async () => {
    vi.useFakeTimers();
    const baseSec = 1_700_000_000;
    const baseMs = baseSec * 1000;
    const { db, sqlite } = fixtures.open();

    vi.setSystemTime(baseMs + 900);
    const first = await enqueueDigestForceRun(db, "daily", baseSec);
    expect(first.status).toBe("confirmed");
    expect(readStored(sqlite)?.requestedAtMs).toBe(baseMs + 900);

    vi.setSystemTime(baseMs + 975);
    const second = await enqueueDigestForceRun(db, "weekly", baseSec);
    expect(second.status).toBe("confirmed");
    expect(readStored(sqlite)?.requestedAtMs).toBe(baseMs + 975);

    const nextSec = baseSec + 1;
    const third = await enqueueDigestForceRun(db, "daily", nextSec);
    expect(third.status).toBe("confirmed");
    expect(readStored(sqlite)?.requestedAtMs).toBe(nextSec * 1000);
  });

  it("rejects invalid or inconsistent timestamps on enqueue and quarantines/replaces corrupt stored requestedAtMs", async () => {
    vi.useFakeTimers();
    const baseSec = 1_700_000_000;
    vi.setSystemTime((baseSec + 10) * 1000);
    const { db, sqlite } = fixtures.open();

    await expect(enqueueDigestForceRun(db, "daily", -1)).rejects.toThrow(RangeError);
    await expect(enqueueDigestForceRun(db, "daily", baseSec + 0.5)).rejects.toThrow(RangeError);
    await expect(enqueueDigestForceRun(db, "daily", baseSec, { requestedAtMs: Number.NaN })).rejects.toThrow(RangeError);
    await expect(enqueueDigestForceRun(db, "daily", baseSec, { requestedAtMs: -5 })).rejects.toThrow(RangeError);
    await expect(enqueueDigestForceRun(db, "daily", baseSec, { requestedAtMs: baseSec * 1000 + 0.5 })).rejects.toThrow(RangeError);
    await expect(
      enqueueDigestForceRun(db, "daily", baseSec, { requestedAtMs: (baseSec + 86_400) * 1000 }),
    ).rejects.toThrow(RangeError);

    // Seed an inconsistent row (today's requestedAt with tomorrow's requestedAtMs).
    const corruptRow = {
      kind: "daily",
      requestedAt: baseSec,
      requestedAtMs: (baseSec + 86_400) * 1000,
      requestId: "corrupt-future-ms",
      attempts: 0,
      nextAttemptAt: baseSec,
      state: "pending",
      lastError: null,
    };
    sqlite
      .prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(DIGEST_FORCE_RUN_CACHE_KEY, JSON.stringify(corruptRow), baseSec);

    // Poller must quarantine via the malformed path rather than preserving the future requestedAtMs.
    const pollResult = await processDigestForceRun(
      {
        db,
        slotStartedAt: baseSec + 10,
        runLeasedCron: async (_job: string, fn: (signal: AbortSignal) => Promise<unknown>) =>
          fn(new AbortController().signal),
      } as unknown as ScheduledRuntimeContext,
      async () => ({ status: "ok", itemCount: 1 }),
    );
    expect(pollResult).toEqual({ kind: "malformed" });
    const quarantined = readStored(sqlite);
    expect(quarantined).toMatchObject({
      requestId: "malformed-digest-request",
      state: "dead_letter",
      lastError: "malformed-payload",
    });
    expect(quarantined?.requestedAtMs).toBeUndefined();

    // A valid trigger after quarantine succeeds instead of hitting 409.
    vi.setSystemTime((baseSec + 15) * 1000 + 50);
    const afterQuarantine = await enqueueDigestForceRun(db, "daily", baseSec + 15, {
      requestedAtMs: (baseSec + 15) * 1000 + 50,
    });
    expect(afterQuarantine.status).toBe("confirmed");

    // Even before poller cleanup, an inconsistent stored row must not block a valid trigger with superseded/409.
    sqlite
      .prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(DIGEST_FORCE_RUN_CACHE_KEY, JSON.stringify(corruptRow), baseSec);
    vi.setSystemTime((baseSec + 20) * 1000 + 123);
    const recovery = await enqueueDigestForceRun(db, "daily", baseSec + 20, {
      requestedAtMs: (baseSec + 20) * 1000 + 123,
    });
    expect(recovery.status).toBe("confirmed");
    expect(readStored(sqlite)).toMatchObject({
      requestId: recovery.requestId,
      requestedAt: baseSec + 20,
      requestedAtMs: (baseSec + 20) * 1000 + 123,
    });

    // Empty object {} and rows with only a future requestedAtMs (missing requestedAt) must be directly replaceable.
    for (const malformedJson of [
      "{}",
      JSON.stringify({ requestedAtMs: (baseSec + 86_400) * 1000 }),
    ]) {
      sqlite
        .prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run(DIGEST_FORCE_RUN_CACHE_KEY, malformedJson, baseSec);
      const replaced = await enqueueDigestForceRun(db, "daily", baseSec + 25, {
        requestedAtMs: (baseSec + 25) * 1000 + 50,
      });
      expect(replaced.status).toBe("confirmed");
      expect(readStored(sqlite)).toMatchObject({
        requestId: replaced.requestId,
        requestedAt: baseSec + 25,
        requestedAtMs: (baseSec + 25) * 1000 + 50,
      });
    }

    // A newer valid legacy seconds-only row (without requestedAtMs) must still fence older enqueues.
    const newerLegacyRow = {
      kind: "weekly",
      requestedAt: baseSec + 40,
      requestId: "legacy-newer-seconds-only",
      attempts: 0,
      nextAttemptAt: baseSec + 40,
      state: "pending",
      lastError: null,
    };
    sqlite
      .prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(DIGEST_FORCE_RUN_CACHE_KEY, JSON.stringify(newerLegacyRow), baseSec + 40);
    const fenced = await enqueueDigestForceRun(db, "daily", baseSec + 30, {
      requestedAtMs: (baseSec + 30) * 1000 + 999,
    });
    expect(fenced.status).toBe("superseded");
    expect(readStored(sqlite)).toEqual(newerLegacyRow);
  });
});
