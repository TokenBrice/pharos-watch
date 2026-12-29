import { expect, it } from "vitest";
import { createPrTestPlan, partitionTestFilesByDuration } from "../lib/pr-test-plan.mts";

it("floors small and missing wall samples for scheduling only", () => {
  const files = Array.from({ length: 92 }, (_, index) => `src/${index}.test.ts`);
  const wallFiles = Object.freeze({ [files[0]]: 0, [files[1]]: 1, [files[2]]: 50 });
  const timings = { files: {}, wallFiles, generatedAt: "2026-12-01T00:00:00Z" };
  const { shards } = createPrTestPlan("base", files, { timings });
  const weights = new Map(files.map((file) => [file, file === files[2] ? 50 : 25]));
  expect(shards).toEqual(partitionTestFilesByDuration(files, 2, weights, 0));
  expect(shards.flat().sort()).toEqual([...files].sort());
  expect(wallFiles[files[0]]).toBe(0);
});

it("keeps explicit non-wall scheduling weights unchanged", () => {
  const weights = new Map([["a", 0], ["b", 1], ["c", 2]]);
  expect(partitionTestFilesByDuration([...weights.keys()], 2, weights, 0)).toEqual([["c"], ["a", "b"]]);
});
