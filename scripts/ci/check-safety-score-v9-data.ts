import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { V1005ExecutionCertificatesSchema } from "@shared/types/safety-score-v9-control-scope";
import { buildRegistries, V9_ROOT } from "../build-data/build-safety-score-v9-sharded-registries";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { driftedArtifactPaths } from "../lib/generated-artifacts";
import { reportViolations, sourceViolation } from "../lib/report-violations.mts";

const USAGE = "Usage: node --import tsx scripts/ci/check-safety-score-v9-data.ts [--json]";

export function checkSafetyScoreData(root = V9_ROOT): number {
  const artifacts = buildRegistries(root);
  const stale = driftedArtifactPaths(artifacts);
  if (stale.length) throw new Error(`Rebuild stale Safety Score registries: ${stale.join(", ")}`);

  // sourceLocation is authored on execution certificates, outside the three
  // registries. Read those directly so this check needs no generated catalog.
  const mint = join(root, "../stablecoins/domains/mint-authority");
  for (const file of readdirSync(mint).filter((file) => file.endsWith(".json"))) {
    const book = JSON.parse(readFileSync(join(mint, file), "utf8")).mintAuthority?.executionCertificates;
    if (book === undefined) continue;
    const result = V1005ExecutionCertificatesSchema.safeParse(book);
    if (!result.success) throw new Error(`${file}: ${result.error.message}`);
  }
  return artifacts.reduce((sum, item) => sum + item.shards, 0);
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const guard = "safety-score-v9-data";
  const violations = [];
  let summary;
  try {
    summary = `Safety Score data OK (${checkSafetyScoreData()} shards)`;
  } catch (error) {
    violations.push(sourceViolation(guard, error instanceof Error ? error.message : String(error), V9_ROOT));
  }
  process.exitCode = reportViolations({ guard, violations, summary, json: values.json === true });
}, { label: "check:safety-score-v9-data", usage: USAGE });
