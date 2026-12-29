import { getMetaString } from "./digest-intelligence-utils";

export interface DigestLeadRequirement {
  candidateIds: string[];
  severity: "hard" | "soft";
  reason: string;
  mentionTokens?: string[];
}

function normalizeCandidateIds(ids: readonly string[]): string[] {
  return ids.map((id) => id.trim()).filter(Boolean);
}

function mentionsAnyToken(haystack: string, tokens: readonly string[]): boolean {
  const normalized = haystack.toLowerCase();
  const haystackWords = new Set(normalized.split(/[^a-z0-9]+/).filter(Boolean));
  return tokens
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
    // A symbol is one alphanumeric word, so "USDTB" must not satisfy a
    // required "USDT" mention. Multi-word tokens stay exact-phrase matches.
    .some((token) => (/^[a-z0-9]+$/.test(token) ? haystackWords.has(token) : normalized.includes(token)));
}

export function validateDigestLeadRequirements(params: {
  parsedMeta: Record<string, unknown> | null;
  digestTitle: string;
  digestText: string;
  digestExtended: string;
  leadRequirements: readonly DigestLeadRequirement[] | undefined;
}): Array<{ code: string; severity: "hard" | "soft"; message: string }> {
  const issues: Array<{ code: string; severity: "hard" | "soft"; message: string }> = [];
  const leadSignalId = getMetaString(params.parsedMeta, "leadSignalId");
  const outputForMentionChecks = `${params.digestTitle}\n${params.digestText}\n${params.digestExtended}`;
  const firstParagraph = params.digestExtended.trim().split(/\r?\n\s*\r?\n/)[0] ?? "";
  const openingLeadSurface = `${params.digestTitle}\n${firstParagraph}`;

  for (const requirement of params.leadRequirements ?? []) {
    const candidateIds = normalizeCandidateIds(requirement.candidateIds);
    // A requirement with no candidateIds is mention-only (a demoted ongoing
    // story): the coin must appear, but no lead is pinned.
    if (candidateIds.length > 0 && (!leadSignalId || !candidateIds.includes(leadSignalId))) {
      issues.push({
        code: "lead-candidate-mismatch",
        severity: requirement.severity,
        message: `Lead signal '${leadSignalId ?? "missing"}' did not match required candidate ${candidateIds.join(", ")}: ${requirement.reason}.`,
      });
    }
    if (requirement.mentionTokens && requirement.mentionTokens.length > 0) {
      if (!mentionsAnyToken(outputForMentionChecks, requirement.mentionTokens)) {
        issues.push({
          code: "required-lead-missing",
          severity: requirement.severity,
          message: `Digest omitted required lead token(s) ${requirement.mentionTokens.join(", ")}: ${requirement.reason}.`,
        });
      } else if (
        requirement.severity === "hard"
        && candidateIds.length > 0
        && !mentionsAnyToken(openingLeadSurface, requirement.mentionTokens)
      ) {
        issues.push({
          code: "required-lead-buried",
          severity: "hard",
          message: `Required hard lead token(s) ${requirement.mentionTokens.join(", ")} must appear in the title or opening paragraph, not only later in the copy: ${requirement.reason}.`,
        });
      }
    }
  }

  return issues;
}
