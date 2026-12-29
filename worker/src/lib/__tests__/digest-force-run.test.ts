import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  DIGEST_FORCE_RUN_CACHE_KEY,
  enqueueDigestForceRun,
  type DigestForceRunRequest,
} from "../digest-force-run";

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
});
