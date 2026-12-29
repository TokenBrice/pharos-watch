// Nightly tier: PR coverage retained by scripts/__tests__/check-worker-migrations.test.ts
// (tiny-fixture annotation/DML cases and `npm run check:migrations` run on worker-changing PRs).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDataMigrationManifestRows, validateWorkerMigrations } from "../ci/check-worker-migrations";

describe("worker migrations data replay (nightly)", () => {
  it("replays every active reviewed data migration against the repository fixtures", { tags: ["nightly"], timeout: 60_000 }, async () => {
    // Replays every migration against its row fixtures; the budget covers the
    // replay, not assertions, and stays above the default under shard load.
    const result = await validateWorkerMigrations();
    expect(result.dataMigrationFixtureCheckedCount).toBe(
      parseDataMigrationManifestRows(readFileSync("worker/migrations/MANIFEST.md", "utf8")).length,
    );
  });
});
