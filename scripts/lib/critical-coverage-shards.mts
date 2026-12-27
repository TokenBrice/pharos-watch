import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { CRITICAL_FILES } from "./critical-coverage.mjs";
import { criticalCoverageShards } from "./critical-test-files.mts";

const reportSchema = z.object({
  success: z.literal(true),
  testResults: z.array(z.object({ name: z.string(), status: z.literal("passed") })),
  coverageMap: z.record(z.string(), z.looseObject({ path: z.string() })),
});

// Require the actual suites, including multiplicity, before accepting any counters.
// Absolute paths must share the merge checkout's root or Istanbul would split hits.
export function readCriticalCoverageMaps(
  tests?: readonly string[],
  sources: readonly string[] = CRITICAL_FILES,
  read = (path: string) => readFileSync(path, "utf8"),
) {
  return criticalCoverageShards(tests).map(({ files, report }) => {
    return readCriticalCoverageReport(report, files, sources, process.cwd(), read);
  });
}

export function readCriticalCoverageReport(
  report: string,
  files: readonly string[],
  sources: readonly string[],
  cwd: string,
  read = (path: string) => readFileSync(path, "utf8"),
) {
  const parsed = reportSchema.safeParse(JSON.parse(read(report)));
  if (!parsed.success) throw new Error(`Invalid critical coverage report: ${report}`, { cause: parsed.error });
  const { testResults, coverageMap } = parsed.data;
  const actual = testResults.map(({ name }) => name).sort();
  if (!files.length || actual.length !== files.length || files.some((file, i) => resolve(cwd, file) !== actual[i])) {
    throw new Error(`Critical coverage suite mismatch in ${report}`);
  }
  for (const file of sources) {
    if (coverageMap[resolve(cwd, file)]?.path !== resolve(cwd, file)) throw new Error(`Missing ${file} in ${report}`);
  }
  return coverageMap;
}

export async function mergeCriticalCoverage(maps: ReturnType<typeof readCriticalCoverageMaps>) {
  const { createVitest } = await import("vitest/node");
  const { default: v8 } = await import("@vitest/coverage-v8");
  const ctx = await createVitest("test", {
    watch: false, coverage: { enabled: true, provider: "v8", reporter: ["lcovonly", "json-summary"] },
  });
  try {
    // Same Istanbul counter merge and LCOV writer as Vitest --merge-reports,
    // without replaying test events or transporting the Vite module graph.
    const provider = await v8.getProvider();
    await provider.initialize(ctx);
    if (!provider.mergeReports) throw new Error("Vitest V8 coverage merge unavailable");
    rmSync("coverage/lcov.info", { force: true });
    await provider.mergeReports(maps);
  } finally {
    await ctx.close();
  }
}
