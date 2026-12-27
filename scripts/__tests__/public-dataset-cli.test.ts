import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { copyDatasetWorkspace, datasetBytes } from "./generate-public-datasets.test-support";
import { createTempRepoTracker } from "./helpers/test-state";

const { makeRoot, cleanup, writeJson } = createTempRepoTracker("dataset-cli");
afterEach(cleanup);

it("checks mirror integrity offline and rejects invalid CLI inputs without writing", async () => {
  const cwd = makeRoot();
  await copyDatasetWorkspace(cwd);
  const before = await datasetBytes(cwd);
  writeJson(cwd, "bad.json", {
    snapshotDate: "2026-05-15", generatedAt: 1, stablecoins: [], reportCards: null, dews: [], liquidity: [],
  });
  const run = (args: readonly string[], env = {}) => promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/maintenance/generate-public-datasets.ts", ...args,
  ], { cwd, timeout: 15_000, env: { NODE_ENV: "test", PATH: process.env.PATH, PUBLIC_DATASETS_DATE: "2026-05-16", ...env } });

  const checked = await run(["--check", "--integrity-only"]);
  expect(checked.stdout).toContain("integrity passed");
  expect(checked.stdout).not.toContain("are current");
  expect(await datasetBytes(cwd)).toEqual(before);
  for (const [args, env, reason] of [
    [["--integrity-only"], {}, "requires --check"],
    [["--check", "--snapshot-file", "bad.json"], {}, "cannot be used together"],
    [["--snapshot-file", "bad.json"], { PAGES_RELEASE_ALLOW_EXISTING_DATA_ON_FETCH_FAILURE: "1" }, "expected 2026-05-16"],
    [[], { PUBLIC_DATASETS_REQUIRE_API: "1" }, "No public dataset API source configured"],
  ] as const) {
    await expect(run(args, env)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(reason) });
    expect(await datasetBytes(cwd)).toEqual(before);
  }
});
