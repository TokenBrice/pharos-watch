import type { ChangeContract, MatchedMapping } from "./change-contract-routing.ts";
import { formatRunbookReference } from "./change-contract-common.ts";

function formatBullets(values: readonly string[], { limit = 12 }: { limit?: number } = {}): string {
  const shown = values.slice(0, limit);
  const lines = shown.map((value) => `- ${value}`);
  if (values.length > shown.length) {
    lines.push(`- ...and ${values.length - shown.length} more`);
  }
  return lines.join("\n");
}

function formatMappings(mappings: readonly MatchedMapping[]): string {
  if (mappings.length === 0) return "- No specific check family matched (baseline checks and import-graph tests still apply).";
  return mappings
    .map((mapping) => `- ${mapping.label} (${mapping.risk}): ${mapping.matchedFiles.slice(0, 3).join(", ")}`)
    .join("\n");
}

export function formatContract(contract: ChangeContract): string {
  const changedSummary =
    contract.changedFiles.length > 0
      ? formatBullets(contract.changedFiles, { limit: Number.POSITIVE_INFINITY })
      : "- No current changed files detected.";

  const sections = [
    "Pharos route lookup:",
    `Source: ${contract.source}`,
    "",
    "Matched families:",
    formatMappings(contract.mappings),
    "",
    "Changed files:",
    changedSummary,
  ];

  if (contract.scopedContext.length > 0) {
    sections.push("", "Scoped guides:", formatBullets(contract.scopedContext, { limit: Number.POSITIVE_INFINITY }));
  }

  if (contract.declaredTests.length > 0) {
    sections.push("", "Declared tests:", formatBullets(contract.declaredTests, { limit: Number.POSITIVE_INFINITY }));
  }

  if (contract.checks.length > 0) {
    sections.push("", "Checks:", formatBullets(contract.checks, { limit: Number.POSITIVE_INFINITY }));
  }

  if (contract.runbooks.length > 0) {
    sections.push(
      "",
      "Runbooks:",
      formatBullets(
        contract.runbooks.map((entry) => `[${entry.kind}] ${entry.label} — ${formatRunbookReference(entry)}`),
        { limit: Number.POSITIVE_INFINITY },
      ),
    );
  }

  if (contract.warnings.length > 0) {
    sections.push("", "Warnings:", formatBullets(contract.warnings, { limit: Number.POSITIVE_INFINITY }));
  }

  if (contract.deploy.deployImpact) {
    sections.push(
      "",
      `Deploy impact: pages=${contract.deploy.pagesImpact ? "yes" : "no"}, worker=${contract.deploy.workerImpact ? "yes" : "no"}.`,
    );
  }

  return sections.join("\n");
}

export function buildSessionStartContext(contract: ChangeContract): string {
  const header = `Pharos lookup — ${contract.source} (${contract.changedFiles.length} files) — deploy: pages=${contract.deploy.pagesImpact ? "y" : "n"}, worker=${contract.deploy.workerImpact ? "y" : "n"}`;
  if (contract.changedFiles.length === 0) return header;

  const sections = [header];
  if (contract.scopedContext.length > 0) {
    sections.push(`Scoped guides: ${contract.scopedContext.slice(0, 3).join(", ")}`);
  }
  if (contract.checks.length > 0) {
    sections.push(`Focused checks: ${contract.checks.slice(0, 4).join(", ")}`);
  }
  if (contract.runbooks.length > 0) {
    sections.push(`Runbooks: ${contract.runbooks.slice(0, 3).map((entry) => entry.path).join(", ")}`);
  }
  return sections.join("\n");
}

export function buildSessionStartHookOutput(contract: ChangeContract) {
  return {
    hookSpecificOutput: {
      additionalContext: buildSessionStartContext(contract),
      hookEventName: "SessionStart",
    },
  };
}
