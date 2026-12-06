import { z } from "zod";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { DigestResponseSchema } from "../../lib/schemas";
import { validateDigestLeadRequirements, type DigestLeadRequirement } from "./lead-requirements";
import {
  findRepeatedStructuralNgrams,
  hasForwardLook,
  leadFamily,
  openingFingerprint,
  type LeadFamily,
} from "./voice-guards";
import { toErrorMessage } from "@shared/lib/error-utils";
import { getMetaString, normalizeStringArray } from "./digest-intelligence-utils";
import { findDigestSafetyClaimMarkers } from "../../lib/digest-safety-context";
import { findQuarantinedDigestSignalClaims } from "@shared/lib/digest-signal-quarantine";
import type { DigestInputData } from "@shared/types/digest";
import {
  EDITORIAL_STYLE_HASH,
  EDITORIAL_STYLE_VERSION,
  scanEditorialText,
  type EditorialFinding,
} from "@shared/lib/editorial-style";
import {
  DEFAULT_DIGEST_STYLE_GATE_MODE,
  type DigestStyleGateMode,
} from "../../lib/digest-style-gate";

export type { DigestStyleGateMode } from "../../lib/digest-style-gate";
const STYLE_GATE_MODE = DEFAULT_DIGEST_STYLE_GATE_MODE;

const OPENING_FINGERPRINT_WINDOW = 7;
const STRUCTURAL_REPETITION_WINDOW = 7;
/** Every key the meta readers probe (`weekStart`, `coins`, `leadSignalId`, ...) stays visible. */
const DigestMetaRecordSchema = z.record(z.string(), z.unknown());

export interface ParsedDigestResponse {
  digestTitle: string;
  digestText: string;
  digestExtended: string;
  digestMeta: string | null;
  strippedDashCount: number;
  /**
   * Captured from model-owned fields before trimming or legacy punctuation
   * repair. Optional keeps hand-built validation fixtures source-compatible.
   */
  editorialFindings?: readonly EditorialFinding[];
  usedRawTextFallback: boolean;
}

export interface DigestValidationIssue {
  code: string;
  severity: "hard" | "soft";
  message: string;
  ruleId?: string;
  field?: string;
  excerpt?: string;
  index?: number;
}

export interface DigestValidationProfile {
  kind: "daily" | "weekly";
  styleGateMode?: DigestStyleGateMode;
  recentMeta?: Array<{
    meta: Record<string, unknown> | null;
    title: string | null;
    rawText?: string | null;
    /**
     * Previous editions' `digest_extended`. Required for the opening-fingerprint
     * and structural-repetition checks: `rawText` is null once an edition carries
     * structured `meta`, so without this both checks would silently degrade to
     * titles for every modern edition.
     */
    extended?: string | null;
  }>;
  leadRequirements?: DigestLeadRequirement[];
  /** Per-coin depeg truth for the price/bps consistency lint. */
  depegFacts?: DigestDepegFact[];
  /** Previous edition's depeg facts, for movement-claim verification. */
  prevDepegFacts?: DigestDepegFact[];
  /** Trailing titles (up to ~30 editions) for long-window title dedupe. */
  recentTitles?: string[];
  /** Fail closed and allow the standard corrective retry when canonical safety evidence is unavailable. */
  forbidSafetyClaims?: boolean;
  /**
   * Candidate ids the editorial layer refused to let lead. Leading one is a
   * hard failure: suppression exists because the underlying signal is
   * artifact-prone or uncorroborated, and edition #179 shipped a false USDS
   * liquidity collapse precisely because suppression was advisory only.
   */
  suppressedCandidateIds?: string[];
}

export interface DigestDepegFact {
  symbol: string;
  currentPriceUsd?: number;
  currentBps?: number;
  bps?: number;
  peakBps?: number;
  quoteMode?: DigestInputData["topDepegs"][number]["quoteMode"];
  pegReference?: number;
}

export interface DigestModelResponseParseOptions {
  register?: "daily" | "weekly";
  styleGateMode?: DigestStyleGateMode;
  metaFactory?: (options: {
    parsedMeta: Record<string, unknown> | null;
    usedRawTextFallback: boolean;
  }) => Record<string, unknown> | null;
}

// Legacy shadow-mode repair. Enforce mode preserves the original copy so hard
// findings retry or block rather than being silently rewritten.
function stripForbiddenDashes(value: string): string {
  return value.replace(/[\u2012-\u2015]/g, ",");
}

function stripRepeatedTitlePrefix(title: string, text: string): string {
  if (!title) return text;
  if (!text.toLowerCase().startsWith(title.toLowerCase())) return text;
  return text.slice(title.length).replace(/^[\s\n:,\-.]+/, "").trim();
}

export const ALLOWED_LEADS = [
  "psi-streak",
  "psi-regime",
  "psi-band-change",
  "psi-divergence",
  "depeg",
  "resolved-depeg",
  "chronic-depeg",
  "dews-band-change",
  "dews-alert-breadth",
  "dews-warning",
  "ftq",
  "mint-burn",
  "gauge-flip",
  "gauge-divergence",
  "supply-reversal",
  "supply-acceleration",
  "supply-deceleration",
  "chain-migration",
  "grade-transition",
  "blacklist-contrast",
  "reserve-event",
  "yield-anomaly",
  "liquidity-shift",
  "macro-observation",
  "market-structure",
  "issuer-concentration",
  "regime-divergence",
  "other",
] as const;

export const ALLOWED_TONES = [
  "bemused",
  "clinical",
  "urgent",
  "dry",
  "analytical",
  "calm",
  "skeptical",
  "sardonic",
  "observant",
  "forensic",
  "resigned",
  "other",
] as const;



function normalizeToken(value: unknown, allowed: readonly string[]): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (!normalized) return undefined;
  return allowed.includes(normalized) ? normalized : "other";
}


function normalizeCoins(value: unknown): string[] | undefined {
  const cleaned = normalizeStringArray(value, 4)
    ?.map((coin) => coin.toUpperCase().replace(/^\$/, ""))
    .filter((coin) => /^[A-Z0-9]{2,16}$/.test(coin));
  return cleaned && cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

function normalizeParsedMeta(meta: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!meta) return null;
  const out: Record<string, unknown> = {};
  const leadSignalId = typeof meta.leadSignalId === "string" ? meta.leadSignalId.trim() : "";
  if (leadSignalId) out.leadSignalId = leadSignalId;
  const lead = normalizeToken(meta.lead, ALLOWED_LEADS);
  if (lead) out.lead = lead;
  const tone = normalizeToken(meta.tone, ALLOWED_TONES);
  if (tone) out.tone = tone;
  const coins = normalizeCoins(meta.coins);
  if (coins) out.coins = coins;
  const usedCandidateIds = normalizeStringArray(meta.usedCandidateIds, 6);
  if (usedCandidateIds) out.usedCandidateIds = usedCandidateIds;
  const suppressedCandidateIds = normalizeStringArray(meta.suppressedCandidateIds, 6);
  if (suppressedCandidateIds) out.suppressedCandidateIds = suppressedCandidateIds;
  return Object.keys(out).length > 0 ? out : null;
}

function extractDigestJson(rawText: string): unknown {
  const jsonText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();

  try {
    return JSON.parse(jsonText);
  } catch {
    const braceStart = jsonText.indexOf("{");
    if (braceStart === -1) {
      return null;
    }

    try {
      return JSON.parse(jsonText.slice(braceStart));
    } catch {
      const lastBrace = jsonText.lastIndexOf("}");
      if (lastBrace > braceStart) {
        try {
          return JSON.parse(jsonText.slice(braceStart, lastBrace + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

export function parseDigestModelResponse(
  rawText: string,
  options: DigestModelResponseParseOptions = {},
): ParsedDigestResponse {
  const parsedJson = extractDigestJson(rawText);
  const register = options.register ?? "daily";
  const styleGateMode = options.styleGateMode ?? STYLE_GATE_MODE;

  let digestTitle: string;
  let digestText: string;
  let digestExtended: string;
  let usedRawTextFallback = false;
  let parsedMeta: Record<string, unknown> | null = null;
  let editorialFindings: EditorialFinding[] = [];

  try {
    if (!parsedJson) {
      throw new Error("no valid JSON found");
    }
    const parsed = DigestResponseSchema.parse(parsedJson);
    // Scan the exact model-owned strings before trimming or any legacy repair.
    editorialFindings = [
      ...scanEditorialText(parsed.title, { register, field: "title" }),
      ...scanEditorialText(parsed.text, { register, field: "text" }),
      ...scanEditorialText(parsed.extended, { register, field: "extended" }),
    ];
    digestTitle = parsed.title.trim();
    digestText = parsed.text.trim();
    digestExtended = parsed.extended.trim();
    if (!digestText) {
      throw new Error("empty text field");
    }
    parsedMeta = normalizeParsedMeta(parsed.meta ? parsed.meta as Record<string, unknown> : null);
  } catch (err) {
    logWorkerEventArgs("handler", "warn", `[daily-digest] Failed to parse digest model response, using raw text fallback: ${toErrorMessage(err)}`);
    digestTitle = "";
    digestText = rawText.trim();
    digestExtended = "";
    editorialFindings = scanEditorialText(digestText, { register, field: "text" });
    usedRawTextFallback = true;
  }

  const resolvedMeta = options.metaFactory
    ? options.metaFactory({ parsedMeta, usedRawTextFallback })
    : parsedMeta;
  const digestMeta = JSON.stringify({
    ...(resolvedMeta ?? {}),
    editorialStyleVersion: EDITORIAL_STYLE_VERSION,
    editorialStyleHash: EDITORIAL_STYLE_HASH,
    styleGateMode,
  });

  const strippedDashCount = styleGateMode === "shadow"
    ? [digestTitle, digestText, digestExtended].join("").match(/[\u2012-\u2015]/g)?.length ?? 0
    : 0;
  if (styleGateMode === "shadow") {
    digestTitle = stripForbiddenDashes(digestTitle);
    digestText = stripForbiddenDashes(digestText);
    digestExtended = stripForbiddenDashes(digestExtended);
  }
  digestText = stripRepeatedTitlePrefix(digestTitle, digestText);

  return {
    digestTitle,
    digestText,
    digestExtended,
    digestMeta,
    strippedDashCount,
    editorialFindings,
    usedRawTextFallback,
  };
}

function countWords(value: string): number {
  return value.trim().split(/\s+/).filter(Boolean).length;
}

function splitParagraphs(value: string): string[] {
  return value.split(/\r?\n\s*\r?\n/g).map((paragraph) => paragraph.trim()).filter(Boolean);
}

function normalizeTitleFingerprint(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function getMetaCoins(meta: Record<string, unknown> | null): string[] {
  const value = meta?.coins;
  if (!Array.isArray(value)) return [];
  return value.filter((coin): coin is string => typeof coin === "string").map((coin) => coin.toUpperCase());
}

function weeklyPeriodFromMeta(meta: Record<string, unknown> | null): { startAt: number; endAt: number } | null {
  const weekStart = getMetaString(meta, "weekStart");
  const weekEnd = getMetaString(meta, "weekEnd");
  if (!weekStart || !weekEnd) return null;
  const startAt = Math.floor(Date.parse(`${weekStart}T00:00:00Z`) / 1000);
  const endAt = Math.floor(Date.parse(`${weekEnd}T23:59:59Z`) / 1000);
  return Number.isFinite(startAt) && Number.isFinite(endAt) ? { startAt, endAt } : null;
}

/**
 * Digest regimes are prompt-internal registers (prompt/regime.ts), never market
 * states. TENSION and WATCHFUL are no public vocabulary, so naming one is hard.
 * CRISIS and CALM are also PSI/DEWS bands, so a "regime at CRISIS"-style claim
 * is only a soft cue to name the PSI band instead.
 */
const INTERNAL_REGISTER_WORD = /\b(?:TENSION|WATCHFUL)\b/u;
const REGIME_BAND_PHRASE = /\b[Rr]egime:? (?:(?:is|was|at|of|in) )?(?:CRISIS|CALM)\b/u;

export function validateDigestModelOutput(
  parsed: ParsedDigestResponse,
  profile: DigestValidationProfile,
): DigestValidationIssue[] {
  const issues: DigestValidationIssue[] = [];
  const titleWords = countWords(parsed.digestTitle);
  const paragraphs = splitParagraphs(parsed.digestExtended);
  const wordCount = countWords(parsed.digestExtended);
  const combinedLength = `${parsed.digestTitle}\n\n${parsed.digestText}`.length;
  const isDaily = profile.kind === "daily";
  const minWords = isDaily ? 150 : 250;
  const maxWords = isDaily ? 280 : 400;
  const minParagraphs = isDaily ? 3 : 4;
  const maxParagraphs = isDaily ? 4 : 6;
  const parsedMeta = parsed.digestMeta ? DigestMetaRecordSchema.parse(JSON.parse(parsed.digestMeta) as unknown) : null;
  const editorialFindings = parsed.editorialFindings ?? [
    ...scanEditorialText(parsed.digestTitle, { register: profile.kind, field: "title" }),
    ...scanEditorialText(parsed.digestText, { register: profile.kind, field: "text" }),
    ...scanEditorialText(parsed.digestExtended, { register: profile.kind, field: "extended" }),
  ];
  const styleGateMode = profile.styleGateMode ?? STYLE_GATE_MODE;
  for (const finding of editorialFindings) {
    const severity = styleGateMode === "enforce" && finding.severity === "hard" ? "hard" : "soft";
    issues.push({
      code: "editorial-style",
      severity,
      ruleId: finding.ruleId,
      field: finding.field,
      excerpt: finding.excerpt,
      index: finding.index,
      message: `Editorial style rule ${finding.ruleId} in ${finding.field ?? "copy"} found "${finding.excerpt}".${finding.advice ? ` ${finding.advice}` : ""}`,
    });
  }

  if (parsed.usedRawTextFallback) {
    issues.push({ code: "raw-text-fallback", severity: "hard", message: "Model response was not valid digest JSON." });
  }
  if (!parsed.digestTitle.trim()) {
    issues.push({ code: "missing-title", severity: "hard", message: "Title is missing." });
  }
  if (!parsed.digestText.trim()) {
    issues.push({ code: "missing-text", severity: "hard", message: "Text hook is missing." });
  }
  if (!parsed.digestExtended.trim()) {
    issues.push({ code: "missing-extended", severity: "hard", message: "Extended digest is missing." });
  }
  if (/```/.test(`${parsed.digestTitle}\n${parsed.digestText}\n${parsed.digestExtended}`)) {
    issues.push({ code: "code-fence", severity: "hard", message: "Output contains a markdown code fence." });
  }
  if (
    profile.forbidSafetyClaims &&
    findDigestSafetyClaimMarkers({
      title: parsed.digestTitle,
      text: parsed.digestText,
      extended: parsed.digestExtended,
    }).length > 0
  ) {
    issues.push({
      code: "unbound-safety-copy",
      severity: "hard",
      message: "Copy references an unavailable canonical input; omit that topic entirely.",
    });
  }
  const publicCopy = `${parsed.digestTitle}\n${parsed.digestText}\n${parsed.digestExtended}`;
  const registerWord = INTERNAL_REGISTER_WORD.exec(publicCopy);
  if (registerWord) {
    issues.push({
      code: "internal-register-word",
      severity: "hard",
      excerpt: registerWord[0],
      message: `Copy names the internal writing register ("${registerWord[0]}"); describe market state with PSI's published band.`,
    });
  }
  const regimePhrase = REGIME_BAND_PHRASE.exec(publicCopy);
  if (regimePhrase) {
    issues.push({
      code: "regime-band-phrase",
      severity: "soft",
      excerpt: regimePhrase[0],
      message: `Copy calls the market state a regime ("${regimePhrase[0]}"); name PSI's published band instead.`,
    });
  }
  if (profile.kind === "weekly") {
    const copy = `${parsed.digestTitle}\n${parsed.digestText}\n${parsed.digestExtended}`;
    const weeklyPeriod = weeklyPeriodFromMeta(parsedMeta);
    for (const family of ["liquidity", "flow"] as const) {
      for (const quarantine of weeklyPeriod ? findQuarantinedDigestSignalClaims(copy, family, weeklyPeriod) : []) {
        issues.push({
          code: "quarantined-signal-claim",
          severity: "hard",
          message: `Copy repeats a retracted ${quarantine.family} claim for ${quarantine.stablecoinId} (${quarantine.incidentReference}).`,
        });
      }
    }
  }
  if (combinedLength > 270) {
    issues.push({ code: "tweet-too-long", severity: "hard", message: `Title + text is ${combinedLength} characters, above 270.` });
  }
  if (titleWords < 2 || titleWords > (isDaily ? 6 : 8)) {
    issues.push({ code: "title-word-count", severity: "soft", message: `Title has ${titleWords} words.` });
  }
  if (paragraphs.length < minParagraphs || paragraphs.length > maxParagraphs) {
    issues.push({
      code: "paragraph-count",
      severity: paragraphs.length === 0 ? "hard" : "soft",
      message: `Extended digest has ${paragraphs.length} paragraphs; expected ${minParagraphs}-${maxParagraphs}.`,
    });
  }
  if (wordCount < minWords || wordCount > maxWords) {
    issues.push({
      code: "extended-word-count",
      severity: wordCount < Math.floor(minWords * 0.65) || wordCount > Math.ceil(maxWords * 1.35) ? "hard" : "soft",
      message: `Extended digest has ${wordCount} words; expected ${minWords}-${maxWords}.`,
    });
  }


  if (!hasForwardLook(`${parsed.digestText}\n${parsed.digestExtended}`)) {
    issues.push({
      code: "missing-forward-look",
      severity: "soft",
      message: "Digest lacks a forward-look cue (watch for…, if X happens…, next trigger…).",
    });
  }

  const recent = profile.recentMeta ?? [];

  issues.push(...validateDigestLeadRequirements({
    parsedMeta,
    digestTitle: parsed.digestTitle,
    digestText: parsed.digestText,
    digestExtended: parsed.digestExtended,
    leadRequirements: profile.leadRequirements,
  }));

  const declaredLeadSignalId = getMetaString(parsedMeta, "leadSignalId");
  if (declaredLeadSignalId && (profile.suppressedCandidateIds ?? []).includes(declaredLeadSignalId)) {
    issues.push({
      code: "suppressed-lead",
      severity: "hard",
      message: `Lead signal '${declaredLeadSignalId}' is a suppressed candidate and may not lead.`,
    });
  }

  const currentFingerprint = openingFingerprint(parsed.digestExtended);
  if (currentFingerprint) {
    const recentFingerprints = recent
      .slice(0, OPENING_FINGERPRINT_WINDOW)
      .map((entry) => {
        const source = entry.extended ?? entry.rawText ?? entry.title ?? "";
        return openingFingerprint(source);
      })
      .filter((fp): fp is string => !!fp);
    const matchCount = recentFingerprints.filter((fp) => fp === currentFingerprint).length;
    if (matchCount >= 2) {
      issues.push({
        code: "opening-pattern-repetition",
        severity: "soft",
        message: `Opening fingerprint '${currentFingerprint}' matches ${matchCount} of the last ${OPENING_FINGERPRINT_WINDOW} digests; open differently.`,
      });
    } else if (currentFingerprint === "psi-verb" && matchCount >= 1) {
      issues.push({
        code: "opening-pattern-repetition",
        severity: "soft",
        message: "PSI-verb opening repeats; the lead should surface a candidate fact first.",
      });
    }
  }
  const repeatedStructuralNgrams = findRepeatedStructuralNgrams(
    `${parsed.digestText}\n${parsed.digestExtended}`,
    recent
      .slice(0, STRUCTURAL_REPETITION_WINDOW)
      .map((entry) => entry.extended ?? entry.rawText)
      .filter((text): text is string => Boolean(text)),
  );
  if (repeatedStructuralNgrams.length > 0) {
    issues.push({
      code: "structural-repetition",
      severity: "soft",
      message: `Copy repeats a five-word sentence shape from at least two recent editions: ${repeatedStructuralNgrams.map((ngram) => `'${ngram}'`).join(", ")}.`,
    });
  }
  const titleFingerprint = normalizeTitleFingerprint(parsed.digestTitle);
  const dedupeTitles = [
    ...recent.map((entry) => entry.title),
    ...(profile.recentTitles ?? []),
  ].filter((title): title is string => Boolean(title));
  if (titleFingerprint && dedupeTitles.some((title) => normalizeTitleFingerprint(title) === titleFingerprint)) {
    issues.push({ code: "repeated-title", severity: "soft", message: "Title repeats a recent digest title." });
  }

  // Title anti-monotony: the same coin in three consecutive titles, and
  // day/hour-count constructions on a repeat-coverage coin, were the visible
  // face of the July 2026 streak ("USX at Day Twenty-Six" et al).
  const currentTitleSymbols = titleSymbols(parsed.digestTitle);
  if (currentTitleSymbols.length > 0) {
    const lastTwoTitles = recent.slice(0, 2).map((entry) => entry.title ?? "");
    const streakSymbol = currentTitleSymbols.find(
      (symbol) => lastTwoTitles.length === 2 && lastTwoTitles.every((title) => titleSymbols(title).includes(symbol)),
    );
    if (streakSymbol) {
      issues.push({
        code: "title-symbol-streak",
        severity: "soft",
        message: `${streakSymbol} appears in three consecutive titles; rotate the headline subject.`,
      });
    }
    const repeatCoverageSymbol = currentTitleSymbols.find((symbol) =>
      lastTwoTitles.some((title) => titleSymbols(title).includes(symbol)),
    );
    if (repeatCoverageSymbol && DURATION_TITLE_PATTERN.test(parsed.digestTitle)) {
      issues.push({
        code: "title-day-counting",
        severity: "soft",
        message: `Title counts elapsed time on repeat coverage of ${repeatCoverageSymbol}; elapsed time alone is not news.`,
      });
    }
  }

  const lead = getMetaString(parsedMeta, "lead");
  const tone = getMetaString(parsedMeta, "tone");
  const coins = getMetaCoins(parsedMeta);
  const recentThree = recent.slice(0, 3);
  const currentFamily = leadFamily(lead ?? undefined);
  if (currentFamily && currentFamily !== "other") {
    const recentFamilies = recentThree
      .map((entry) => leadFamily(getMetaString(entry.meta, "lead") ?? undefined))
      .filter((f): f is LeadFamily => f != null && f !== "other");
    const sameFamilyCount = recentFamilies.filter((f) => f === currentFamily).length;
    if (sameFamilyCount >= 2) {
      issues.push({
        code: "repeated-lead-family",
        severity: "soft",
        message: `Lead family '${currentFamily}' repeats ${sameFamilyCount} of last 3 digests.`,
      });
    }
  }
  const previousTone = getMetaString(recentThree[0]?.meta ?? null, "tone");
  if (tone === "sardonic" && previousTone === "sardonic") {
    issues.push({
      code: "consecutive-sardonic-tone",
      severity: "hard",
      message: "Sardonic tone cannot run in consecutive editions; select another allowed tone.",
    });
  } else if (tone && recentThree.some((entry) => getMetaString(entry.meta, "tone") === tone)) {
    issues.push({ code: "repeated-tone", severity: "soft", message: `Tone repeats recent tone '${tone}'.` });
  }
  const recentFive = recent.slice(0, 5);
  if (tone) {
    const sameToneCount = recentFive.filter((entry) => getMetaString(entry.meta, "tone") === tone).length;
    if (sameToneCount >= 3) {
      issues.push({
        code: "tone-cluster",
        severity: "soft",
        message: `Tone '${tone}' appeared ${sameToneCount} times in last 5 digests; pick a different register.`,
      });
    }
  }
  if (coins.length > 0) {
    const recentCoins = new Set(recentThree.flatMap((entry) => getMetaCoins(entry.meta)));
    if (coins.some((coin) => recentCoins.has(coin))) {
      issues.push({ code: "repeated-primary-coin", severity: "soft", message: "Featured coin overlaps with recent digests." });
    }
    // meta.coins is self-reported; the variety machinery validates whatever
    // labels the model declares. Cross-check the labels against the copy so
    // declared-but-absent coins are caught.
    const copyUpper = `${parsed.digestTitle}\n${parsed.digestText}\n${parsed.digestExtended}`.toUpperCase();
    const ghostCoins = coins.filter((coin) => !copyUpper.includes(coin.toUpperCase()));
    if (ghostCoins.length > 0) {
      issues.push({
        code: "meta-coins-mismatch",
        severity: "soft",
        message: `meta.coins lists ${ghostCoins.join(", ")} but the copy never mentions ${ghostCoins.length === 1 ? "it" : "them"}.`,
      });
    }
  }

  const fullCopy = `${parsed.digestTitle}\n${parsed.digestText}\n${parsed.digestExtended}`;
  if (profile.depegFacts && profile.depegFacts.length > 0) {
    issues.push(...lintPriceBpsConsistency(fullCopy, profile.depegFacts));
  }
  if (profile.prevDepegFacts) {
    issues.push(...lintMovementClaims(fullCopy, profile.prevDepegFacts));
  }

  return issues;
}

const LINT_PRICE_BPS_TOLERANCE = 150;

function sentenceMentionsSymbol(sentence: string, symbol: string): boolean {
  return sentence
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .includes(symbol.toUpperCase());
}

/**
 * Bind one coin, one explicitly quoted price and one peg deviation before
 * blocking. Multiple coins or competing numeric claims remain advisory: the
 * first dollar amount in prose may be supply, not the quoted unit price.
 */
function lintPriceBpsConsistency(
  copy: string,
  facts: readonly DigestDepegFact[],
): DigestValidationIssue[] {
  const issues: DigestValidationIssue[] = [];
  const sentences = copy.split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    const namedFacts = facts.filter((entry) => sentenceMentionsSymbol(sentence, entry.symbol));
    if (namedFacts.length === 0) continue;
    // Match numeric tokens once, then inspect their adjacent unit/context.
    // Separating the suffix checks avoids nested optional/repeated regex groups.
    const numbers = [...sentence.matchAll(/[0-9][\d,]*\.\d+|[0-9][\d,]*/g)];
    const dollarMatches = numbers
      .filter((match) => sentence[match.index - 1] === "$")
      .map((match) => ({
        value: match[0],
        index: match.index - 1,
        end: match.index + match[0].length,
        scaled: /^(?:trillion|billion|million|thousand|[tbmk])\b/i
          .test(sentence.slice(match.index + match[0].length).trimStart()),
      }));
    const bpsMatches = numbers.flatMap((match) => {
      const unit = /^\s*(?:bps|basis points)\b/i.exec(sentence.slice(match.index + match[0].length));
      return unit ? [{ value: match[0], end: match.index + match[0].length + unit[0].length }] : [];
    });
    if (dollarMatches.length === 0 || bpsMatches.length === 0) continue;
    const priceMatches = dollarMatches.filter((match) => {
      if (match.scaled) return false;
      const before = sentence.slice(0, match.index);
      const after = sentence.slice(match.end).trimStart().replace(/\s+/g, " ");
      // Even unscaled dollar amounts can be monetary stock/flow context.
      const clauses = before.split(/[,;:$]/);
      const clauseBefore = clauses[clauses.length - 1] ?? "";
      if (/\b(?:supply|cap|capitalization|flow|flows|inflow|inflows|outflow|outflows|minted|burned|tvl)\b/i.test(clauseBefore)
        || /^(?:in )?(?:supply|market cap|flow|flows|tvl)\b/i.test(after)) return false;
      const normalizedBefore = before.trimEnd().replace(/\s+/g, " ");
      return /\b(?:at|price|price is|price of|price was|quote|quote reads|quote is|quote was)$/i.test(normalizedBefore);
    });
    const fact = namedFacts.length === 1 ? namedFacts[0] : undefined;
    // A second ticker may have no depeg fact at all. Do not silently assign its
    // numbers to the only available fact; uncertain acronyms are advisory too.
    const otherTicker = [...sentence.matchAll(/\b[A-Z][A-Z0-9]{1,11}\b/g)]
      .some((match) => match[0] !== fact?.symbol.toUpperCase() && !["USD", "BPS"].includes(match[0]));
    const bpsMatch = bpsMatches[0];
    const afterBps = sentence.slice(bpsMatch.end).trimStart().replace(/\s+/g, " ");
    const boundDeviation = /^(below|above|under|over|off) (?:its |the )?peg\b/i.exec(afterBps);
    const historicalClaim = /\b(?:was|were|previously|yesterday|peak|peaked|historical)\b/i.test(sentence);
    if (!fact || otherTicker || priceMatches.length !== 1 || bpsMatches.length !== 1 || !boundDeviation || historicalClaim) {
      issues.push({
        code: "price-bps-ambiguous",
        severity: "soft",
        message: "Price/bps claims cannot be bound to one coin and one explicit price/deviation pair; verify the monetary context.",
      });
      continue;
    }
    // A dollar quote cannot be bound to an observation in the native peg unit.
    if (fact.quoteMode === "native-peg" || fact.currentPriceUsd == null || fact.currentBps == null
      || !Number.isFinite(fact.currentPriceUsd) || !Number.isFinite(fact.currentBps)) continue;
    const quotedPrice = Number(priceMatches[0].value.replaceAll(",", ""));
    const quotedBps = Number(bpsMatch.value.replaceAll(",", ""));
    if (!Number.isFinite(quotedPrice) || !Number.isFinite(quotedBps) || quotedPrice <= 0) continue;
    // Legacy facts can recover their USD reference without assuming a $1 peg.
    const pegReference = fact.pegReference ?? fact.currentPriceUsd / (1 + fact.currentBps / 10_000);
    if (!Number.isFinite(pegReference) || pegReference <= 0) continue;
    const signedImpliedBps = ((quotedPrice - pegReference) / pegReference) * 10_000;
    const impliedBps = Math.abs(signedImpliedBps);
    const direction = boundDeviation[1].toLowerCase();
    const statedSign = direction === "above" || direction === "over" ? 1 : direction === "below" || direction === "under" ? -1 : null;
    const decimals = priceMatches[0].value.split(".")[1]?.length ?? 0;
    const priceRoundingBps = (0.5 * 10 ** -decimals / pegReference) * 10_000;
    if (statedSign != null && quotedBps > 0 &&
      (fact.currentBps * statedSign < 0 || signedImpliedBps * statedSign < -priceRoundingBps)) {
      issues.push({
        code: "price-bps-direction-mismatch",
        severity: "hard",
        message: `${fact.symbol}: ${direction} peg contradicts the signed current deviation (${fact.currentBps} bps) or quoted price.`,
      });
    }
    // Compare both claims with the observation, not just with each other: a
    // self-consistent but invented price/deviation pair is still false.
    const quotedPriceDeltaBps = Math.abs(quotedPrice - fact.currentPriceUsd) / pegReference * 10_000;
    if (Math.abs(quotedBps - Math.abs(fact.currentBps)) > LINT_PRICE_BPS_TOLERANCE ||
      quotedPriceDeltaBps > Math.max(LINT_PRICE_BPS_TOLERANCE, priceRoundingBps)) {
      issues.push({
        code: "price-bps-observation-mismatch",
        severity: "hard",
        message: `${fact.symbol}: current observation is $${fact.currentPriceUsd} (${fact.currentBps} bps), not $${quotedPrice} (${quotedBps} bps ${direction} peg).`,
      });
    }
    // Honest quoted-price rounding cannot establish a cross-field contradiction.
    if (Math.abs(impliedBps - quotedBps) > Math.max(LINT_PRICE_BPS_TOLERANCE, priceRoundingBps)) {
      issues.push({
        code: "price-bps-mismatch",
        severity: "hard",
        message: `${fact.symbol}: quoted price $${quotedPrice} implies ~${Math.round(impliedBps)} bps but the copy claims ${quotedBps} bps.`,
      });
    }
  }
  return issues;
}

/**
 * Movement-claim lint: "narrowed/widened from N bps" must trace to a number
 * that actually existed in the previous edition's depeg facts *for the coin
 * the sentence names* (the Jul 16 edition invented "narrowed from 3,650
 * yesterday" when both days read 3,159). Pooling every coin's history would
 * let a second coin's number launder the claim, so a sentence that does not
 * resolve to exactly one coin with previous facts fails closed.
 */
function lintMovementClaims(
  copy: string,
  prevFacts: readonly DigestDepegFact[],
): DigestValidationIssue[] {
  const issues: DigestValidationIssue[] = [];
  for (const sentence of copy.split(/(?<=[.!?])\s+/)) {
    for (const match of sentence.matchAll(/\b(?:narrowed|widened|worsened|improved|tightened)\b[^.!?]{0,60}?\bfrom\s+([0-9][\d,]*)\s*(?:bps|basis points)/gi)) {
      const claimedOrigin = Number(match[1].replaceAll(",", ""));
      if (!Number.isFinite(claimedOrigin)) continue;
      const namedFacts = prevFacts.filter((fact) => sentenceMentionsSymbol(sentence, fact.symbol));
      const namedSymbols = new Set(namedFacts.map((fact) => fact.symbol.toUpperCase()));
      const supported = namedSymbols.size === 1 && namedFacts
        .map((fact) => fact.currentBps)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
        .some((value) => Math.abs(Math.abs(value) - claimedOrigin) <= LINT_PRICE_BPS_TOLERANCE);
      if (!supported) {
        issues.push({
          code: "unverifiable-movement-claim",
          // This is a factual provenance failure, not a style defect. A hard
          // issue spends one corrective retry rather than publishing an armed
          // threshold as though it were yesterday's observation.
          severity: "hard",
          message: namedSymbols.size === 1
            ? `Copy claims ${[...namedSymbols][0]} movement "from ${claimedOrigin} bps" but no previous-edition depeg fact for that coin is near that value.`
            : `Copy claims movement "from ${claimedOrigin} bps" without naming exactly one coin carrying previous-edition depeg facts.`,
        });
      }
    }
  }
  return issues;
}

const DURATION_TITLE_PATTERN =
  /\b(?:day|hour|week|month|morning)s?\b/i;

function titleSymbols(title: string): string[] {
  return [...title.matchAll(/\b[A-Z][A-Z0-9]{1,9}\b/g)].map((match) => match[0]);
}

export function hasBlockingDigestQualityIssues(issues: readonly DigestValidationIssue[]): boolean {
  return issues.some((issue) => issue.severity === "hard");
}

export function formatDigestValidationIssues(issues: readonly DigestValidationIssue[]): string {
  return issues.map((issue) => `${issue.code}(${issue.severity}): ${issue.message}`).join("; ");
}
