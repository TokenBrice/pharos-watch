import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { expect, it, vi } from "vitest";
import { runReservePostSyncWatchdog } from "../reserve-post-sync-watchdog";

it("reads reserve_sync_state once across drift, age, overview and alerts", async () => {
  const { db, sqlite } = createLatestSchemaSqlite();
  try {
    const prepare = vi.spyOn(db, "prepare");
    const result = await runReservePostSyncWatchdog(db);
    const reads = prepare.mock.calls.filter(([sql]) => /\bFROM\s+reserve_sync_state\b/i.test(sql));
    expect(reads).toHaveLength(1);
    expect(reads[0][0]).not.toMatch(/WHERE/i);
    expect(JSON.parse(result.metadata!).degradedReasons).not.toContain("reserve-sync-state-read-failed");
  } finally {
    sqlite.close();
  }
});
