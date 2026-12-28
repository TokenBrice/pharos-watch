import { relative } from "node:path";
import { repoRoot } from "./architecture.mjs";

export const CANONICAL_FRESHNESS_AUTHORITY_FILES = new Set([
  "shared/lib/api-freshness-age.ts",
  "worker/src/lib/api-freshness-age.ts",
  "worker/src/lib/status/freshness-oracle.ts",
  "shared/lib/relative-time.ts",
]);

// Pinned in shared/data/safety-score-v9/evaluation-build-manifest-v1.ts;
// defer migration to the next planned evaluator release (zero digest churn).
export const PINNED_EVALUATOR_DEFERRED_FILES = new Set([
  "worker/src/lib/safety-score-v9/fact-set-exit.ts",
  "shared/lib/p4-exit-route-observation-assembly.ts",
]);

export const CANONICAL_STALE_HEADER_FILES = new Set([
  "worker/src/lib/api-freshness.ts",
  "worker/src/lib/api-freshness-headers.ts",
  "worker/src/lib/safety-score-v9/http-response.ts",
]);

// Kept in sync with REVIEWED_TIGHTER_ADVISORY_BUDGETS in scripts/ci/check-cron-schedule-sync.ts
// (verified by scripts/__tests__/eslint-config-ratchet.test.ts).
export const TIGHTER_ADVISORY_API_KEYS = new Set([
  "stablecoins",
  "mintBurnEvents",
]);

const ALLOW_FRESHNESS_CLAMP_PATTERN = /^\s*pharos-allow-freshness-clamp:\s*(\S[\s\S]*)/;
const MIN_FRESHNESS_ESCAPE_REASON_LEN = 8;

const CURRENT_CLOCK_IDENTIFIERS = new Set([
  "now",
  "nowSec",
  "nowSeconds",
  "nowMs",
  "clockSec",
  "assessedAt",
  "assessedAtSec",
  "readClock",
  "currentSec",
  "currentTs",
  "currentTimeSec",
  "currentTimeMs",
]);

const STORED_TIMESTAMP_NAME_PATTERN =
  /(?:updatedAt|updated_at|publishedAt|published_at|acceptedAt|computedAt|computed_at|observedAt|observed_at|fetchedAt|fetched_at|recordedAt|recorded_at|reviewedAt|reviewed_at|generatedAt|generated_at|lastSuccessAt|lastSyncedAt|lastUpdated|lastSeenAt|timestamp|sourceTimestamp|cachedAt|snapshotAt|syncedAt|capturedAt|createdAt|created_at|pendingSince|lastPublish|blockTimestamp|lastCheckedAt|lastRunAt)(?:Sec|Ms)?$/i;

function unwrap(node) {
  let cur = node;
  while (cur && (
    cur.type === "TSAsExpression"
    || cur.type === "TSSatisfiesExpression"
    || cur.type === "TSNonNullExpression"
    || cur.type === "TSTypeAssertion"
    || cur.type === "ChainExpression"
  )) {
    cur = cur.expression;
  }
  return cur;
}

function isZeroLiteral(node) {
  const cur = unwrap(node);
  return cur?.type === "Literal" && cur.value === 0;
}

function isDateNowCall(node) {
  const cur = unwrap(node);
  return cur?.type === "CallExpression"
    && cur.callee?.type === "MemberExpression"
    && !cur.callee.computed
    && cur.callee.object?.type === "Identifier"
    && cur.callee.object.name === "Date"
    && cur.callee.property?.type === "Identifier"
    && cur.callee.property.name === "now";
}

function isMathRoundCall(node) {
  return node?.type === "CallExpression"
    && node.callee?.type === "MemberExpression"
    && !node.callee.computed
    && node.callee.object?.type === "Identifier"
    && node.callee.object.name === "Math"
    && node.callee.property?.type === "Identifier"
    && (node.callee.property.name === "floor"
      || node.callee.property.name === "round"
      || node.callee.property.name === "trunc")
    && node.arguments.length === 1;
}

function isCurrentClockExpr(node) {
  const cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === "Identifier") {
    return CURRENT_CLOCK_IDENTIFIERS.has(cur.name);
  }
  if (cur.type === "MemberExpression" && !cur.computed && cur.property?.type === "Identifier") {
    return CURRENT_CLOCK_IDENTIFIERS.has(cur.property.name);
  }
  if (isDateNowCall(cur)) return true;
  if (isMathRoundCall(cur)) {
    const inner = unwrap(cur.arguments[0]);
    if (inner?.type === "BinaryExpression" && inner.operator === "/") {
      return isDateNowCall(inner.left);
    }
  }
  return false;
}

function isStoredTimestampExpr(node) {
  let cur = unwrap(node);
  if (!cur) return false;
  if (cur.type === "CallExpression"
    && cur.callee?.type === "Identifier"
    && cur.callee.name === "Number"
    && cur.arguments.length === 1) {
    cur = unwrap(cur.arguments[0]);
  } else if (isMathRoundCall(cur)) {
    const inner = unwrap(cur.arguments[0]);
    if (inner?.type === "BinaryExpression" && inner.operator === "/") {
      cur = unwrap(inner.left);
    }
  }
  if (!cur) return false;
  if (cur.type === "Identifier") {
    return STORED_TIMESTAMP_NAME_PATTERN.test(cur.name);
  }
  if (cur.type === "MemberExpression" && !cur.computed && cur.property?.type === "Identifier") {
    return STORED_TIMESTAMP_NAME_PATTERN.test(cur.property.name);
  }
  return false;
}

function extractClockSubtraction(node) {
  let cur = unwrap(node);
  if (isMathRoundCall(cur)) {
    cur = unwrap(cur.arguments[0]);
  }
  if (cur?.type === "BinaryExpression" && cur.operator === "/") {
    cur = unwrap(cur.left);
  }
  if (cur?.type === "BinaryExpression" && cur.operator === "-") {
    return cur;
  }
  return null;
}

function isStatementNode(node) {
  return Boolean(node && (
    node.type.endsWith("Statement")
    || node.type === "VariableDeclaration"
    || node.type === "ExportNamedDeclaration"
    || node.type === "ExportDefaultDeclaration"
  ));
}

function hasFreshnessClampAllowComment(target, sourceCode) {
  let cur = target;
  while (cur && cur.type !== "BlockStatement" && cur.type !== "Program") {
    for (const comment of sourceCode.getCommentsBefore(cur)) {
      if (comment.type !== "Line") continue;
      // Exclude trailing comments on the preceding statement's line so they
      // cannot silently waive the next statement.
      const prevToken = sourceCode.getTokenBefore(comment);
      if (prevToken && prevToken.loc.end.line === comment.loc.start.line) continue;
      const match = ALLOW_FRESHNESS_CLAMP_PATTERN.exec(comment.value);
      if (match && match[1].trim().length >= MIN_FRESHNESS_ESCAPE_REASON_LEN) {
        return true;
      }
    }
    if (cur.type === "ExportNamedDeclaration" || cur.type === "ExportDefaultDeclaration") break;
    if (isStatementNode(cur)) {
      if (cur.parent?.type === "ExportNamedDeclaration" || cur.parent?.type === "ExportDefaultDeclaration") {
        cur = cur.parent;
        continue;
      }
      break;
    }
    cur = cur.parent;
  }
  return false;
}

export const freshnessClockRules = {
  "freshness-clock-hygiene": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        adhocAgeClamp:
          "Ad-hoc Math.max(0, now - ts) hides future clocks; use assessFreshnessTimestamp or classifyFreshness.",
        advisoryBudgetAsAdmission:
          "Advisory budget API_FRESHNESS_MAX_AGE_SEC.{{key}} is tighter than producer cadence; use the consumer admission constant.",
        hardcodedStaleHeader:
          "Hardcoded X-Data-Freshness: stale outside canonical freshness header authority; use buildFreshnessMeta instead.",
      },
    },
    create(context) {
      const relPath = relative(repoRoot, context.filename).replaceAll("\\", "/");
      const checkAgeClamp = !CANONICAL_FRESHNESS_AUTHORITY_FILES.has(relPath)
        && !PINNED_EVALUATOR_DEFERRED_FILES.has(relPath);
      const checkAdvisoryAdmission = !relPath.startsWith("worker/src/api/")
        && !relPath.startsWith("src/")
        && relPath !== "shared/lib/api-freshness.ts"
        && relPath !== "shared/lib/data-surface-descriptors.ts";
      const checkStaleHeader = !CANONICAL_STALE_HEADER_FILES.has(relPath);
      const sourceCode = context.sourceCode;

      return {
        CallExpression(node) {
          if (checkAgeClamp
            && node.callee?.type === "MemberExpression"
            && !node.callee.computed
            && node.callee.object?.type === "Identifier"
            && node.callee.object.name === "Math"
            && node.callee.property?.type === "Identifier"
            && node.callee.property.name === "max"
            && node.arguments.length === 2
            && node.arguments[0].type !== "SpreadElement"
            && node.arguments[1].type !== "SpreadElement") {
            const [arg0, arg1] = node.arguments;
            const candidate = isZeroLiteral(arg0) ? arg1 : isZeroLiteral(arg1) ? arg0 : null;
            if (candidate) {
              const sub = extractClockSubtraction(candidate);
              if (sub && isCurrentClockExpr(sub.left) && isStoredTimestampExpr(sub.right)
                && !hasFreshnessClampAllowComment(node, sourceCode)) {
                context.report({ node, messageId: "adhocAgeClamp" });
              }
            }
          }

          if (checkStaleHeader
            && node.callee?.type === "MemberExpression"
            && !node.callee.computed
            && node.callee.property?.type === "Identifier"
            && (node.callee.property.name === "set" || node.callee.property.name === "append")
            && node.arguments.length >= 2) {
            const headerArg = unwrap(node.arguments[0]);
            const valueArg = unwrap(node.arguments[1]);
            if (headerArg?.type === "Literal"
              && typeof headerArg.value === "string"
              && headerArg.value.toLowerCase() === "x-data-freshness"
              && valueArg?.type === "Literal"
              && typeof valueArg.value === "string"
              && valueArg.value.toLowerCase() === "stale") {
              context.report({ node, messageId: "hardcodedStaleHeader" });
            }
          }
        },

        MemberExpression(node) {
          if (!checkAdvisoryAdmission) return;
          if (node.object?.type !== "Identifier" || node.object.name !== "API_FRESHNESS_MAX_AGE_SEC") return;
          let key = null;
          if (!node.computed && node.property?.type === "Identifier") {
            key = node.property.name;
          } else if (node.computed && node.property?.type === "Literal" && typeof node.property.value === "string") {
            key = node.property.value;
          }
          if (key && TIGHTER_ADVISORY_API_KEYS.has(key) && !hasFreshnessClampAllowComment(node, sourceCode)) {
            context.report({ node, messageId: "advisoryBudgetAsAdmission", data: { key } });
          }
        },

        Property(node) {
          if (!checkStaleHeader) return;
          if (!node.computed
            && node.key?.type === "Literal"
            && typeof node.key.value === "string"
            && node.key.value.toLowerCase() === "x-data-freshness") {
            const init = unwrap(node.value);
            if (init?.type === "Literal"
              && typeof init.value === "string"
              && init.value.toLowerCase() === "stale") {
              context.report({ node, messageId: "hardcodedStaleHeader" });
            }
          }
        },
      };
    },
  },
};
