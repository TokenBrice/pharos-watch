#!/usr/bin/env tsx

import { TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { buildBridgeRouteCoverageAudit } from "../lib/bridge-route-coverage-audit";

import { parseStrictCliArgs, runDirectCli, CliUsageError, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { "generated-at": { type: "string" }, json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: generate-bridge-route-coverage-audit [--generated-at ISO_TIMESTAMP] [--json]")) return;
  const generatedAt = values["generated-at"];
  if (generatedAt !== undefined && (typeof generatedAt !== "string" || !Number.isFinite(parseIsoDateOrUtcInstantSec(generatedAt)))) {
    throw new CliUsageError("--generated-at requires an ISO timestamp");
  }
  const audit = buildBridgeRouteCoverageAudit(TRACKED_STABLECOINS, generatedAt);
  process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
});
