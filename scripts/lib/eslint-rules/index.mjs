import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { architectureBoundaryRules, moduleRules } from "./architecture.mjs";
import { frontendRules } from "./frontend.mjs";
import { supplyRules } from "./supply.mjs";
import { helperRules } from "./local-helpers.mjs";
import { readRules } from "./fail-open.mjs";
import { freshnessClockRules } from "./freshness-clock.mjs";
import { hardRules } from "./hard-rules.mjs";
import { escapeCommentProcessors, escapeCommentRules } from "./escape-comments.mjs";

// ESLint's content cache cannot see plugin implementation or allowlist edits.
const version = createHash("sha256");
for (const file of readdirSync(import.meta.dirname).filter((file) => file.endsWith(".mjs")).sort()) {
  version.update(readFileSync(resolve(import.meta.dirname, file)));
}
export const pharos = {
  meta: { name: "pharos", version: version.digest("hex").slice(0, 16) },
  processors: { ...escapeCommentProcessors },
  rules: { ...architectureBoundaryRules, ...moduleRules, ...frontendRules, ...supplyRules, ...helperRules, ...readRules, ...freshnessClockRules, ...hardRules, ...escapeCommentRules },
};
