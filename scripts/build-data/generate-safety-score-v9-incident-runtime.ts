#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIncidentRuntime, renderIncidentRuntime } from "../lib/safety-score-v9-incident-runtime";
import { compileRegistry, loadShards } from "./build-safety-score-v9-sharded-registries";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function runCli(argv = process.argv.slice(2)): void {
  const { values } = parseStrictCliArgs(argv, { options: { check: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/build-data/generate-safety-score-v9-incident-runtime.ts [--check]")) return;
  const v9Root = resolve(ROOT, "shared/data/safety-score-v9");
  const value = compileRegistry("incident-reviews", loadShards("incident-reviews", v9Root));
  syncGeneratedArtifacts({ artifacts: [{ path: resolve(v9Root, "incident-runtime-v1.generated.json"), contents: renderIncidentRuntime(buildIncidentRuntime(value)) }],
    check: values.check === true, staleMessage: "Safety Score incident runtime projection is stale.",
    currentMessage: "Safety Score incident runtime projection is current", writtenMessage: "Generated Safety Score incident runtime projection" });
}
runDirectCli(import.meta.url, runCli);
