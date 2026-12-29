import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { formatUtcDateOnly } from "@shared/lib/format";
import { copyDatasetWorkspace, datasetBytes } from "./generate-public-datasets.test-support";
import { createTempRepoTracker } from "./helpers/test-state";

const { makeRoot, cleanup, writeJson } = createTempRepoTracker("dataset-cli");
afterEach(cleanup);

function runDatasetCli(cwd: string, args: readonly string[], env: Record<string, string | undefined> = {}) {
  return promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/maintenance/generate-public-datasets.ts", ...args,
  ], {
    cwd,
    timeout: 15_000,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      API_BASE_URL: "",
      SMOKE_API_BASE: "",
      PUBLIC_DATASETS_API_URL: "",
      PUBLIC_DATASETS_DATE: "2026-05-16",
      ...env,
    },
  });
}

it("checks mirror integrity offline and rejects invalid CLI inputs without writing", async () => {
  const cwd = makeRoot();
  await copyDatasetWorkspace(cwd);
  const before = await datasetBytes(cwd);
  writeJson(cwd, "bad.json", {
    snapshotDate: "2026-05-15", generatedAt: 1, stablecoins: [], reportCards: null, dews: [], liquidity: [],
  });
  const run = (args: readonly string[], env = {}) => runDatasetCli(cwd, args, env);

  const defaultChecked = await run(["--check"]);
  expect(defaultChecked.stdout).toContain("integrity passed");
  expect(defaultChecked.stdout).not.toContain("are current");
  const checked = await run(["--check", "--integrity-only"]);
  expect(checked.stdout).toContain("integrity passed");
  expect(checked.stdout).not.toContain("are current");
  expect(await datasetBytes(cwd)).toEqual(before);
  for (const [args, env, reason, code] of [
    [["--integrity-only"], {}, "requires --check", 2],
    [["--require-fresh"], {}, "requires --check", 2],
    [["--check", "--integrity-only", "--require-fresh"], {}, "cannot be used together", 2],
    [["--check", "--require-fresh"], {}, "no more than 2 days old", 1],
    [["--check", "--snapshot-file", "bad.json"], {}, "cannot be used together", 2],
    [["--snapshot-file", "bad.json"], { PAGES_RELEASE_ALLOW_EXISTING_DATA_ON_FETCH_FAILURE: "1" }, "expected 2026-05-16", 1],
    [[], { PUBLIC_DATASETS_REQUIRE_API: "1" }, "No public dataset API source configured", 1],
  ] as const) {
    await expect(run(args, env)).rejects.toMatchObject({ code, stderr: expect.stringContaining(reason) });
    expect(await datasetBytes(cwd)).toEqual(before);
  }
});

it("leaves the current edition intact on historical runs without --repoint-current and prunes stale editions on current refreshes", async () => {
  const cwd = makeRoot();
  await copyDatasetWorkspace(cwd);
  const topicDir = path.join(cwd, "public/datasets/top-stablecoins");
  const initialFiles = (await readdir(topicDir)).sort();
  expect(initialFiles).toEqual(["2026-11-07.csv", "2026-11-07.json", "2026-11-07.ndjson"]);

  const historicalRun = await runDatasetCli(cwd, ["--allow-stub"], { PUBLIC_DATASETS_DATE: "2026-05-16" });
  expect(historicalRun.stdout).toContain("pruned 0");
  expect((await readdir(topicDir)).sort()).toEqual([
    "2026-05-16.csv", "2026-05-16.json", "2026-05-16.ndjson",
    "2026-11-07.csv", "2026-11-07.json", "2026-11-07.ndjson",
  ]);

  const today = formatUtcDateOnly(new Date());
  const currentRun = await runDatasetCli(cwd, ["--allow-stub"], { PUBLIC_DATASETS_DATE: "" });
  expect(currentRun.stdout).toContain(`snapshotDate=${today}`);
  expect((await readdir(topicDir)).sort()).toEqual([
    `${today}.csv`, `${today}.json`, `${today}.ndjson`,
  ]);
});
