import {
  AI_SUMMARY_CLAIM_REGISTRY,
  type AiSummaryClaimToken,
  type AiSummaryClaimTokenName,
  type AiSummaryClaimValues,
} from "../types/editorial";
import { MICA_STATUS_VALUES, type MicaStatus } from "../types/compliance-vocabulary";
import { ReportCardGradeSchema } from "../types/report-card-grade";
import type { StablecoinMeta } from "../types/stablecoin-meta-schemas";
import { isThreatBand, THREAT_BAND_LABELS } from "./classification/risk";
import { MICA_STATUS_BADGE_STYLES } from "./mica";
import { listTrackedChains } from "./stablecoins/deployment-counts";

export interface AiSummaryClaimIssue {
  code: "duplicate-token" | "invalid-facts-as-of" | "placeholder-count" | "unregistered-placeholder" | "wrong-registration";
  token?: string;
}

export interface ResolvedAiSummaryClaims {
  text: string;
  factsAsOf: string[];
  issues: AiSummaryClaimIssue[];
}

const CLAIM_PLACEHOLDER_PATTERN =
  /\{\{(?:grade|score|supplyUsd|chainCount|micaStatus|dewsBand|topReserveShare)\}\}/g;
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MICA_STATUS_SET: ReadonlySet<string> = new Set(MICA_STATUS_VALUES);

export const AI_SUMMARY_UNAVAILABLE_NOTICE =
  "The current Safety Score and live assessment are available on the interactive page.";

function isMicaStatus(value: unknown): value is MicaStatus {
  return typeof value === "string" && MICA_STATUS_SET.has(value);
}

function formatSupplyUsd(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "N/A";
  const scales = [
    { threshold: 1_000_000_000, suffix: "B" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000, suffix: "K" },
  ] as const;
  const scale = scales.find((candidate) => value >= candidate.threshold);
  if (!scale) return `$${Math.round(value).toLocaleString("en-US")}`;
  const scaled = value / scale.threshold;
  const precision = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `$${scaled.toFixed(precision).replace(/\.0+$|(?<=\.[0-9])0+$/, "")}${scale.suffix}`;
}

function formatTopReserveShare(value: number): string {
  if (!Number.isFinite(value) || value <= 0 || value > 100) return "N/A";
  return value < 0.1 ? "<0.1%" : `${Number(value.toFixed(1))}%`;
}

type ClaimValueCodec = {
  isValid: (value: string | number | null | undefined) => boolean;
  format: (value: string | number | null | undefined) => string;
};

const CLAIM_VALUE_CODECS: Record<AiSummaryClaimTokenName, ClaimValueCodec> = {
  grade: {
    isValid: (value) => ReportCardGradeSchema.safeParse(value).success,
    format: (value) => {
      const parsed = ReportCardGradeSchema.safeParse(value);
      return parsed.success ? parsed.data : "N/A";
    },
  },
  score: {
    isValid: (value) => typeof value === "number" && Number.isFinite(value),
    format: (value) => (typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : "N/A"),
  },
  supplyUsd: {
    isValid: (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    format: (value) => (typeof value === "number" ? formatSupplyUsd(value) : "N/A"),
  },
  chainCount: {
    isValid: (value) => typeof value === "number" && Number.isInteger(value) && value >= 1,
    format: (value) => (typeof value === "number" && Number.isInteger(value) && value >= 1 ? String(value) : "N/A"),
  },
  micaStatus: {
    isValid: (value) => isMicaStatus(value),
    format: (value) => (isMicaStatus(value) ? MICA_STATUS_BADGE_STYLES[value].label : "N/A"),
  },
  dewsBand: {
    isValid: (value) => typeof value === "string" && isThreatBand(value),
    format: (value) => (typeof value === "string" && isThreatBand(value) ? THREAT_BAND_LABELS[value] : "N/A"),
  },
  topReserveShare: {
    isValid: (value) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100,
    format: (value) => (typeof value === "number" ? formatTopReserveShare(value) : "N/A"),
  },
};

/** Build-time static claim values derivable directly from checked-in coin metadata. */
export function buildStaticAiSummaryClaimValues(
  coin: Pick<StablecoinMeta, "contracts" | "mica">,
): AiSummaryClaimValues {
  const chains = listTrackedChains(coin).length;
  return {
    "stablecoin.chain-count": chains > 0 ? chains : null,
    "compliance.mica-status": coin.mica?.status ?? null,
  };
}

/** Static outputs must not turn missing live inputs into editorial claims. */
export function hasAvailableAiSummaryClaims(
  text: string,
  tokens: readonly AiSummaryClaimToken[] | undefined,
  values: AiSummaryClaimValues = {},
): boolean {
  const placeholders = text.match(CLAIM_PLACEHOLDER_PATTERN) ?? [];
  if (placeholders.length === 0) return true;
  if (validateAiSummaryClaimTokens(text, tokens).length > 0) return false;

  return placeholders.every((placeholder) => {
    const claim = tokens?.find((entry) => entry.placeholder === placeholder);
    if (!claim) return false;
    return CLAIM_VALUE_CODECS[claim.token].isValid(values[claim.source]);
  });
}

function formatClaimValue(kind: AiSummaryClaimTokenName, value: string | number | null | undefined): string {
  if (value == null) return "N/A";
  return CLAIM_VALUE_CODECS[kind].format(value);
}

export function validateAiSummaryClaimTokens(
  text: string,
  tokens: readonly AiSummaryClaimToken[] | undefined,
): AiSummaryClaimIssue[] {
  const issues: AiSummaryClaimIssue[] = [];
  const seen = new Set<string>();
  const declaredPlaceholders = new Set<string>();

  for (const claim of tokens ?? []) {
    const registration = AI_SUMMARY_CLAIM_REGISTRY[claim.token];
    if (
      !registration ||
      claim.placeholder !== registration.placeholder ||
      !(registration.sources as readonly string[]).includes(claim.source)
    ) {
      issues.push({ code: "wrong-registration", token: claim.token });
      continue;
    }
    if (seen.has(claim.token)) issues.push({ code: "duplicate-token", token: claim.token });
    seen.add(claim.token);
    declaredPlaceholders.add(claim.placeholder);
    const day = ISO_DAY_PATTERN.exec(claim.factsAsOf);
    const timestamp = day
      ? Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
      : Number.NaN;
    if (
      !Number.isFinite(timestamp)
      || new Date(timestamp).toISOString().slice(0, 10) !== claim.factsAsOf
    ) {
      issues.push({ code: "invalid-facts-as-of", token: claim.token });
    }
    if (text.split(claim.placeholder).length - 1 !== 1) {
      issues.push({ code: "placeholder-count", token: claim.token });
    }
  }

  for (const placeholder of text.match(CLAIM_PLACEHOLDER_PATTERN) ?? []) {
    if (!declaredPlaceholders.has(placeholder)) {
      issues.push({ code: "unregistered-placeholder", token: placeholder });
    }
  }

  return issues;
}

export function resolveAiSummaryClaims(
  text: string,
  tokens: readonly AiSummaryClaimToken[] | undefined,
  values: AiSummaryClaimValues = {},
): ResolvedAiSummaryClaims {
  const issues = validateAiSummaryClaimTokens(text, tokens);
  const invalidTokens = new Set(issues.map((issue) => issue.token).filter((token): token is string => !!token));
  let resolvedText = text;
  const factsAsOf = new Set<string>();

  for (const claim of tokens ?? []) {
    if (invalidTokens.has(claim.token)) continue;
    const value = formatClaimValue(claim.token, values[claim.source]);
    // Prose such as "carries a {{grade}} overall grade" needs "an" before a
    // vowel-sound value ("an A-", "an F", "an 81").
    const articleIndex = resolvedText.indexOf(` a ${claim.placeholder}`);
    if (articleIndex !== -1 && (/^[AEFIO]/.test(value) || /^(?:8|1[18](?!\d))/.test(value))) {
      resolvedText = `${resolvedText.slice(0, articleIndex)} an ${resolvedText.slice(articleIndex + 3)}`;
    }
    resolvedText = resolvedText.replace(claim.placeholder, value);
    factsAsOf.add(claim.factsAsOf);
  }
  // Fail closed: an unregistered or malformed token must never render the
  // internal placeholder syntax, so unresolved placeholders resolve to the
  // same N/A sentinel as a missing live value.
  resolvedText = resolvedText.replace(CLAIM_PLACEHOLDER_PATTERN, "N/A");

  return { text: resolvedText, factsAsOf: [...factsAsOf].sort(), issues };
}
