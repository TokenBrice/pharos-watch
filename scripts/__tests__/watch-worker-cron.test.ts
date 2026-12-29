import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { D1_QUERIES, selectD1 } from "../maintenance/ops-d1";
import { compareSchema } from "../ci/check-remote-d1-schema";
import {
  classifyArtifactFailure,
  collectWorkerCronSnapshot,
  parseWorkerWatchArgs,
  WORKER_WATCH_DEFAULTS,
} from "../maintenance/watch-worker-cron.mjs";
import { optionalTables, snapshotSelector as fixture } from "./watch-worker-cron.test-support";

function snapshotSelector(options?: Parameters<typeof fixture>[0]) {
  const { select, queried } = fixture(options);
  return { queried, select: (args: unknown, sql: string) => sql.includes("reserve_continuation_executions") ? [] : select(args, sql) };
}

describe("watch-worker-cron artifact gap classification", () => {
  it.each([
    ["--unknown"], ["--database"], ["--limit=2x"], ["--limit=0"],
    ["--database=one", "--database=two"], ["extra"],
  ])("rejects invalid watcher usage %j", (...argv) => {
    expect(() => parseWorkerWatchArgs(argv)).toThrow(expect.objectContaining({ exitCode: 2 }));
  });

  it("discloses overflow and failed probes", async () => {
    const base = snapshotSelector();
    const report = await collectWorkerCronSnapshot(parseWorkerWatchArgs(["--local", "--limit=1"]), {
      select: async (args: unknown, sql: string) => sql.includes("LIMIT 2\n") ? [{ status: "ok" }, { status: "error" }] : base.select(args, sql),
      probeCollector: async () => ({ health: { status: 503, ok: false, url: "http://localhost", latencyMs: 1 } }),
    });
    expect(report).toMatchObject({ complete: false, truncated: ["recentRuns"], runStatusCounts: { ok: 1 }, queueBacklog: [] });
  });

  it("keeps strict equals-form watcher options and local defaults", () => {
    expect(parseWorkerWatchArgs(["--local", "--since-minutes=30", "--limit=10"]))
      .toMatchObject({ remote: false, sinceMinutes: 30, limit: 10, metadataBytes: 800 });
  });

  it("keeps established publication ledger failures warning-level", () => {
    expect(classifyArtifactFailure(
      {
        artifact: "dexPublicationGenerations",
        table: "dex_liquidity_publication_generations",
        optionalMissing: false,
      },
      "D1_ERROR: no such column: current_row_count",
    )).toMatchObject({
      artifact: "dexPublicationGenerations",
      code: "query_failed",
      severity: "warning",
      optional: false,
    });
  });

  it("collects a typed local/status-history snapshot without exposing credentials", async () => {
    const args = parseWorkerWatchArgs([
      "--local",
      "--include-status-history",
      "--cf-access-client-id",
      "client",
      "--cf-access-client-secret",
      "secret",
    ]);
    const { select } = snapshotSelector();
    let optionSecretSeen = false;
    const report = await collectWorkerCronSnapshot(args, {
      select,
      probeCollector: async (options: typeof args) => {
        optionSecretSeen = Boolean(options.cfAccessClientSecret);
        return {
          statusHistory: { url: "http://127.0.0.1/api/status/history", status: 200, ok: true, latencyMs: 1 },
        };
      },
      now: () => new Date("2026-08-28T00:00:00.000Z"),
    });

    expect(report.probeErrors).toHaveLength(1);
    expect(optionSecretSeen).toBe(true);

    expect(report).toMatchObject({
      complete: false,
      generatedAt: "2026-08-28T00:00:00.000Z",
      scope: "local",
      database: WORKER_WATCH_DEFAULTS.database,
      runStatusCounts: { ok: 1 },
      probes: { statusHistory: { status: 200, ok: true } },
    });
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(JSON.stringify(report)).not.toContain("client");
    expect(report).not.toHaveProperty("jobAttempts");
  });

  it("returns an informational gap without querying an undiscovered optional table", async () => {
    const { select, queried } = snapshotSelector({ omitted: "surface_publication_generations" });
    const report = await collectWorkerCronSnapshot(parseWorkerWatchArgs(["--local"]), {
      select, probeCollector: async () => ({}),
    });
    expect(queried).not.toContain("surface_publication_generations");
    expect(report.publicationGenerations.surface).toEqual([]);
    expect(report.artifactGaps).toEqual([expect.objectContaining({
      artifact: "surfacePublicationGenerations", table: "surface_publication_generations",
      code: "missing_table", severity: "info", optional: true,
    })]);
    expect(report.artifactErrors).toEqual({});
  });

  it("retains discovery errors while collecting established publication ledgers", async () => {
    const { select, queried } = snapshotSelector({ discoveryError: "discovery unavailable" });
    const report = await collectWorkerCronSnapshot(parseWorkerWatchArgs(["--local"]), {
      select, probeCollector: async () => ({}),
    });
    for (const table of optionalTables) expect(queried).not.toContain(table);
    expect(report.publicationGenerations).toEqual({
      dexLiquidity: [{ generation_id: "dex-retained", state: "published" }],
      yieldRankings: [{ generation_id: "yield-retained", state: "published" }],
      surface: [],
    });
    expect([report.repairTasks, report.canaryRuns]).toEqual([[], []]);
    expect(report).not.toHaveProperty("jobAttempts");
    expect(report.artifactErrors).toEqual({
      repairTasks: "discovery unavailable",
      canaryRuns: "discovery unavailable", surfacePublicationGenerations: "discovery unavailable",
    });
    expect(report.artifactGaps).toEqual(
      ["repairTasks", "canaryRuns", "surfacePublicationGenerations"].map((artifact) =>
        expect.objectContaining({
          artifact, code: "query_failed", severity: "warning", optional: true, message: "discovery unavailable",
        })),
    );
  });

  it("downgrades optional selection races but retains required-ledger failures", async () => {
    const optionalError = "D1_ERROR: no such table: surface_publication_generations";
    const requiredError = "D1_ERROR: no such table: dex_liquidity_publication_generations";
    const { select, queried } = snapshotSelector({
      failures: {
        surface_publication_generations: optionalError,
        dex_liquidity_publication_generations: requiredError,
      },
    });
    const report = await collectWorkerCronSnapshot(parseWorkerWatchArgs(["--local"]), {
      select, probeCollector: async () => ({}),
    });
    expect(queried).toContain("surface_publication_generations");
    expect(report.publicationGenerations).toEqual({
      dexLiquidity: [], surface: [],
      yieldRankings: [{ generation_id: "yield-retained", state: "published" }],
    });
    expect(report.artifactErrors).toEqual({ dexPublicationGenerations: requiredError });
    expect(report.artifactGaps).toEqual([
      expect.objectContaining({
        artifact: "dexPublicationGenerations", code: "missing_table", severity: "warning", optional: false,
      }),
      expect.objectContaining({
        artifact: "surfacePublicationGenerations", code: "missing_table", severity: "info", optional: true,
      }),
    ]);
  });

  it.each([
    ["overloaded", "D1 DB is overloaded. Requests queued for too long."],
    ["missing-schema", "D1_ERROR: no such table: cron_runs"],
    ["unclassified", "opaque failure"],
  ])("classifies a required-ledger failure as %s without printing provider text", async (label, detail) => {
    const cause = Object.assign(new Error("Command failed: npx wrangler"), { stderr: Buffer.from(`account-private ${detail}`) });
    const error = await collectWorkerCronSnapshot(parseWorkerWatchArgs(["--local"]), {
      select: () => { throw cause; }, probeCollector: async () => ({}),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: `D1 read unavailable for cron_runs (${label})`, cause });
  });
});

it("uses read-only SQLite and rejects multiple statements", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-d1-"));
  try {
    const path = join(dir, "db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE cache(key,updated_at); INSERT INTO cache VALUES('coins',unixepoch())");
    db.close();
    expect(await selectD1(D1_QUERIES["cache-freshness"], path)).toMatchObject([{ key: "coins" }]);
    for (const sql of ["DELETE FROM cache", "SELECT 1; DELETE FROM cache"]) await expect(selectD1(sql, path)).rejects.toThrow("SELECT");
    expect(compareSchema(["index\tx"], [{ type: "table", name: "cache" }])).toEqual({ ok: false, missing: ["index\tx"], unexpected: ["table\tcache"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("rejects a failed D1 envelope without leaking provider details", async () => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a".repeat(32));
  vi.stubEnv("CLOUDFLARE_D1_DATABASE_ID", "01234567-89ab-cdef-0123-456789abcdef");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "private");
  vi.stubGlobal("fetch", async () => Response.json({ success: true, result: [{ success: false, error: "private" }] }));
  try {
    await expect(selectD1(D1_QUERIES["queue-backlog"])).rejects.toThrow(/^D1 query failed \(HTTP 200\)$/);
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});

it("resolves D1 database_id from worker/wrangler.toml when CLOUDFLARE_D1_DATABASE_ID is unset", async () => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a".repeat(32));
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok-123");
  vi.stubEnv("CLOUDFLARE_D1_DATABASE_ID", "");
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL) => {
    urls.push(String(url));
    return Response.json({ success: true, result: [{ success: true, results: [{ ok: 1 }] }] });
  });
  try {
    await expect(selectD1(D1_QUERIES["queue-backlog"])).resolves.toEqual([{ ok: 1 }]);
    expect(urls[0]).toMatch(/\/accounts\/a{32}\/d1\/database\/[0-9a-f-]{36}\/query$/i);
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});
