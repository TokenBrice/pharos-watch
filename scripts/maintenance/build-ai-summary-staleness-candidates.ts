#!/usr/bin/env tsx
/**
 * Detects AI editorial summaries whose baked-in scores/grades have drifted
 * away from live Pharos data, and writes an editorial refresh queue.
 *
 * Many summaries in `data/ai-summaries.json` hard-code claims the reader can
 * verify against the hero card and report card on the same page — an overall
 * safety grade ("the A- at 82"), a DEWS band ("in the Calm band"), a peg
 * score, V9 pillar grades ("a D in economic control"), or a depeg-event count.
 * Those drift as the live scoring updates, leaving the prose contradicting the
 * dashboard right next to it. This producer extracts each such claim, compares
 * it to the current value, and writes the mismatches to
 * `agents/ai-summary-candidates.{md,json}` under the gitignored `agents/`
 * scratch folder. It never edits summaries — the rewrite is editorial and is
 * driven by the `write-ai-summaries` skill.
 * Only tokens with a validated registration and available source close drift.
 * Numeric comparisons and unchecked tokens are retained outside the queue.
 *
 * Live data comes from four authenticated public API endpoint families
 * (report-cards/v9, stress-signals, peg-summary, stablecoins). Live reads send
 * PHAROS_API_KEY only to the production API origin.
 * Pass `--fixtures <dir>` to read pre-fetched `<endpoint>.json` files instead,
 * or `--sidecars-only` to run offline static-sidecar `factsAsOf`, claim-token,
 * and delisted lifecycle checks without live API calls. Use repeated --coin
 * with --output-md and --output-json to keep a partial review separate.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { escapeRegExp } from "@shared/lib/escape-regexp";
import { scoreToGrade } from "@shared/lib/report-card-core";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  buildStaticAiSummaryClaimValues,
  hasAvailableAiSummaryClaims,
  validateAiSummaryClaimTokens,
} from "@shared/lib/ai-summary-claims";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { listTrackedChains } from "@shared/lib/stablecoins/deployment-counts";
import type { MicaStatus } from "@shared/types/compliance-vocabulary";
import type { AiSummaryClaimToken, AiSummaryClaimValues } from "@shared/types/editorial";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import currentMethodologyVersion from "@shared/lib/methodology-versions/current-version.json";
import { type ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import { ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { ReportCardGradeSchema } from "@shared/types/report-card-grade";
import {
  PegSummaryResponseSchema,
  type PegSummaryResponse,
} from "@shared/types/peg";
import {
  StablecoinListResponseSchema,
  type StablecoinListResponse,
} from "@shared/types/supply";
import {
  StressSignalsAllResponseSchema,
  type StressSignalsAllResponse,
} from "@shared/types/stress";
import {
  DEFAULT_MAINTENANCE_API_BASE_URL,
  fetchMaintenanceJson,
} from "../lib/maintenance-api";
import { loadPerCoinStablecoinEntries, readMintAuthoritySidecar } from "../lib/stablecoin-catalog-sources";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const ROOT = process.cwd();
const API_BASE_URL = process.env.PHAROS_API_BASE?.trim() || DEFAULT_MAINTENANCE_API_BASE_URL;
const API_KEY = process.env.PHAROS_API_KEY;
export const SIDECAR_DOMAINS = ["compliance", "mint-authority", "reserves", "risk-review"] as const;
export type SidecarDomain = (typeof SIDECAR_DOMAINS)[number];
const SIDECAR_DATE_KEYS: ReadonlySet<string> = new Set(["reviewedAt", "compositionAsOf", "observedAt"]);
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const DELISTED_LIFECYCLE_RE =
  /\b(?:delisted|delisting|delist|outside active monitoring|outside monitoring|wound down|wind-down|wind down|retired|discontinued|sunset|shut down|shutdown|no longer active|no longer monitored|no longer tracked|inactive record|out of scope)\b/i;
const STATIC_CLAIM_TOKENS: ReadonlySet<string> = new Set(["chainCount", "micaStatus"]);
const REPORT_CARDS_ENDPOINT = {
  apiPath: API_PATHS.reportCardsV9(),
  fixtureName: "report-cards-v9",
} as const;
const STRESS_SIGNALS_ENDPOINT = {
  apiPath: API_PATHS.stressSignalsBase(),
  fixtureName: "stress-signals",
} as const;
const PEG_SUMMARY_ENDPOINT = {
  apiPath: API_PATHS.pegSummary(),
  fixtureName: "peg-summary",
} as const;
const STABLECOINS_ENDPOINT = {
  apiPath: API_PATHS.stablecoins(),
  fixtureName: "stablecoins",
} as const;

export type Severity = "high" | "medium" | "low";

type Pillar = "backing" | "exit" | "control";

export interface Current {
  name: string;
  symbol: string;
  overallGrade: string | null;
  overallScore: number | null;
  pegGrade: string | null;
  pegScore: number | null;
  backingGrade: string | null;
  backingScore: number | null;
  exitGrade: string | null;
  exitScore: number | null;
  controlGrade: string | null;
  controlScore: number | null;
  dewsBand: string | null;
  dewsScore: number | null;
  depegCount: number | null;
  circulatingUsd?: number | null;
  /** Published weakest included pillar; absent when the card has none. */
  weakestPillar?: Pillar | null;
  /** Cap family that sets the published score; null when no cap binds. */
  bindingCapSource?: string | null;
  /** Every cap family on the card, binding or not. */
  capSources?: readonly string[];
  /** Current reserve slices as percentages of the whole asset. */
  reserveShares?: ReadonlyArray<{ label: string; pct: number }>;
  /** Unique tracked contract chains from checked-in metadata. */
  chainCount?: number | null;
  /** Reviewed MiCA status from compliance sidecar/metadata. */
  micaStatus?: MicaStatus | null;
  /** Highest single reserve slice percentage (0-100). */
  topReserveShare?: number | null;
}

export interface SidecarFreshness {
  newestDate: string;
  byDomain: Partial<Record<SidecarDomain, string>>;
}

export interface Finding {
  kind: string;
  claim: string; // verbatim matched phrase
  claimed: string;
  current: string;
  severity: Severity;
}

interface Candidate {
  id: string;
  name: string;
  symbol: string;
  updatedAt: string;
  factsAsOf: string | null;
  maxSeverity: Severity;
  findings: Finding[];
}

interface SummaryEntry {
  title?: string;
  text?: string;
  updatedAt?: string;
  factsAsOf?: string;
  claimTokens?: AiSummaryClaimToken[];
}

const GRADES = ReportCardGradeSchema.options;
// Longest first so modifiers win over the bare letter.
const gradeAlternation = (grades: readonly string[]): string =>
  [...grades].sort((a, b) => b.length - a.length).map((g) => g.replace("+", "\\+")).join("|");
const GRADE_ALT = gradeAlternation(GRADES);
// A modifier cannot terminate a grade: unsupported D+/D- must not match D.
const GRADE_TOKEN = `(?<![A-Za-z0-9+-])(${GRADE_ALT})(?![A-Za-z0-9+-])`;
// Letter grades are always uppercase on the dashboard; prose articles ("a",
// "an") are not. Reject any captured grade that is not an exact uppercase grade
// so the indefinite article never reads as an "A".
const isGrade = (s: string): boolean => ReportCardGradeSchema.safeParse(s).success;
const DEWS_BANDS = ["calm", "watch", "alert", "warning", "danger"];
const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

function baseLetter(grade: string): string {
  return grade.charAt(0).toUpperCase();
}

function parseCount(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "").trim().toLowerCase();
  if (cleaned in NUMBER_WORDS) return NUMBER_WORDS[cleaned];
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseUsdAmount(raw: string, suffix: string | undefined): number | null {
  const value = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const scale = suffix?.[0].toLowerCase();
  return value * (scale === "b" ? 1e9 : scale === "m" ? 1e6 : scale === "k" ? 1e3 : 1);
}

interface LiveEndpoint {
  apiPath: string;
  fixtureName: string;
}

export async function fetchJson(
  endpoint: LiveEndpoint,
  apiKey = API_KEY,
  fixturesDir: string | null = null,
): Promise<unknown> {
  if (fixturesDir) {
    return JSON.parse(readFileSync(resolve(fixturesDir, `${endpoint.fixtureName}.json`), "utf8"));
  }
  return (await fetchMaintenanceJson(endpoint.apiPath, apiKey, { baseUrl: API_BASE_URL })).body;
}

function parseLiveContract<T>(
  label: string,
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: Error } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${label} contract validation failed: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function buildCurrentMap(
  cards: ReportCardsV9CurrentResponse["cards"],
  stress: StressSignalsAllResponse["signals"],
  peg: PegSummaryResponse["coins"],
  stablecoins: StablecoinListResponse["peggedAssets"] = [],
): Map<string, Current> {
  const pegById = new Map(peg.map((coin) => [coin.id, coin]));
  const stablecoinById = new Map(stablecoins.map((coin) => [coin.id, coin]));
  const map = new Map<string, Current>();

  for (const card of cards) {
    const meta = TRACKED_META_BY_ID.get(card.id);
    const dews = stress[card.id];
    const pegRow = pegById.get(card.id);
    const stablecoin = stablecoinById.get(card.id);
    const pegScore = typeof pegRow?.pegScore === "number" ? pegRow.pegScore : null;
    const backingScore = card.pillars.backing.score;
    const exitScore = card.pillars.exit.score;
    const controlScore = card.pillars.control.score;
    const chainCount = meta ? listTrackedChains(meta).length : 0;
    const micaStatus = meta?.mica?.status ?? null;
    map.set(card.id, {
      name: meta?.name ?? pegRow?.name ?? card.id,
      symbol: meta?.symbol ?? pegRow?.symbol ?? "",
      overallGrade: card.grade,
      overallScore: card.score,
      pegGrade: pegScore == null ? null : scoreToGrade(pegScore),
      pegScore,
      backingGrade: scoreToGrade(backingScore),
      backingScore,
      exitGrade: scoreToGrade(exitScore),
      exitScore,
      controlGrade: scoreToGrade(controlScore),
      controlScore,
      dewsBand: dews?.band ?? null,
      dewsScore: typeof dews?.score === "number" ? dews.score : null,
      depegCount: typeof pegRow?.eventCount === "number" ? pegRow.eventCount : null,
      circulatingUsd: getCirculatingRawOrNull(stablecoin),
      weakestPillar: card.weakestPillar?.pillar ?? null,
      bindingCapSource: card.bindingCap?.source ?? null,
      capSources: card.caps?.map((cap) => cap.source),
      reserveShares: card.breakdowns?.backing?.components.flatMap((component) =>
        component.source === "reserve-exposure" && component.wholeAssetWeight != null
          ? [{ label: component.label, pct: component.wholeAssetWeight * 100 }]
          : []),
      ...(chainCount > 0 ? { chainCount } : {}),
      ...(micaStatus ? { micaStatus } : {}),
    });
  }
  return map;
}

export async function loadCurrent(fixturesDir: string | null = null): Promise<Map<string, Current>> {
  const [cardsRaw, stressRaw, pegRaw, stablecoinsRaw] = await Promise.all([
    fetchJson(REPORT_CARDS_ENDPOINT, API_KEY, fixturesDir),
    fetchJson(STRESS_SIGNALS_ENDPOINT, API_KEY, fixturesDir),
    fetchJson(PEG_SUMMARY_ENDPOINT, API_KEY, fixturesDir),
    fetchJson(STABLECOINS_ENDPOINT, API_KEY, fixturesDir),
  ]);

  const cards = parseLiveContract(
    "report-cards/v9",
    ReportCardsV9ReaderResponseSchema,
    cardsRaw,
  );
  const stress = parseLiveContract("stress-signals", StressSignalsAllResponseSchema, stressRaw);
  const peg = parseLiveContract("peg-summary", PegSummaryResponseSchema, pegRaw);
  const stablecoins = parseLiveContract("stablecoins", StablecoinListResponseSchema, stablecoinsRaw);
  return buildCurrentMap(cards.cards, stress.signals, peg.coins, stablecoins.peggedAssets);
}

/** Normalize unicode dashes and whitespace so regexes stay simple. */
function normalize(text: string): string {
  return text
    .replace(/\{\{\/?term:?[a-z0-9-]*\}\}/gi, "")
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ");
}

function gradeFinding(
  kind: string,
  claim: string,
  claimed: string,
  current: string | null,
  opts: { dimension?: boolean } = {},
): Finding | null {
  if (!current || !isGrade(claimed)) return null;
  if (claimed === current) return null;
  // A base-letter change (A vs B) is loud; a modifier-only change (A vs A-) is
  // milder but still a printed contradiction with the hero/report card.
  const sameBase = baseLetter(claimed) === baseLetter(current);
  const severity: Severity = opts.dimension
    ? sameBase
      ? "low"
      : "medium"
    : sameBase
      ? "medium"
      : "high";
  return { kind, claim, claimed, current, severity };
}

function retiredDimensionFinding(
  kind: string,
  claim: string,
  claimed: string,
): Finding | null {
  if (!isGrade(claimed)) return null;
  return {
    kind,
    claim,
    claimed,
    current: "retired in Safety Score v9",
    severity: "medium",
  };
}

function liquidityFinding(text: string, match: RegExpMatchArray, claimed: string, metric: "grade" | "score"): Finding {
  // Only a local, explicit old Safety Score context establishes retirement.
  // DEX liquidity is still a current metric; no live DEX comparison is loaded here.
  const start = match.index ?? 0;
  const sentenceStart = Math.max(text.lastIndexOf(".", start), text.lastIndexOf("\n", start)) + 1;
  const sentenceEnd = text.indexOf(".", start + match[0].length);
  const context = text.slice(sentenceStart, sentenceEnd < 0 ? text.length : sentenceEnd);
  const legacy = /\b(?:Safety\s+Score\s+(?:v[1-8]\b|(?:legacy|old|former))|(?:v[1-8]|legacy|old|former)\s+Safety\s+Score)\b/i.test(context)
    && !/\bDEX\b/i.test(context);
  return {
    kind: legacy ? `legacy-liquidity-${metric}` : `liquidity-${metric}-review`,
    claim: match[0],
    claimed,
    current: legacy ? "retired in Safety Score v9" : "manual dated/source review required; no current DEX comparison loaded",
    severity: legacy ? "medium" : "low",
  };
}

const SENTENCE_BREAK = /(?<=[.!?;])\s+/;

// 9. Pillar rank: "exit is the weakest pillar", "backing leads the card", "held down by control".
const PILLAR = "(?:economic[\\s-]+)?(backing|exit|control)(?:\\s+(?:pillar|score))?";
const RANK = "(weakest|lowest|strongest|highest|best)";
const PILLAR_RANK_RES = [
  new RegExp(`\\b${PILLAR}(?:,|\\s+(?:is|remains|sits\\s+as|stays|scores|grades|ranks)|\\s+as)(?:\\s+(?:still|now|by\\s+far|only|narrowly|just))*\\s+(?:the\\s+)?${RANK}\\b`, "gi"),
  new RegExp(`\\b${RANK}(?:\\s+(?:of|the|three|pillars?|score|line|on|card))*(?:\\s+(?:is|remains)|,)\\s+(?:the\\s+)?${PILLAR}\\b`, "gi"),
  new RegExp(`\\b${PILLAR}\\s+(?:still\\s+|now\\s+)?(leads)\\b`, "gi"),
  new RegExp(`\\b(held|dragged|pulled)\\s+(?:down|back)\\s+(?:most\\s+|hardest\\s+|mainly\\s+)?by\\s+(?:its\\s+|the\\s+)?${PILLAR}\\b`, "gi"),
];

function pillarRankFindings(sentence: string, cur: Current): Finding[] {
  const scores: Record<Pillar, number | null> = {
    backing: cur.backingScore, exit: cur.exitScore, control: cur.controlScore,
  };
  const known = (Object.keys(scores) as Pillar[]).filter((pillar) => scores[pillar] != null);
  const top = known.length === 3 ? known.reduce((a, b) => (scores[b]! > scores[a]! ? b : a)) : null;
  return PILLAR_RANK_RES.flatMap((re) => [...sentence.matchAll(re)].flatMap((m): Finding[] => {
    const words = [m[1].toLowerCase(), m[2].toLowerCase()];
    const claimed = words.find((word): word is Pillar => word in scores);
    const rank = words.find((word) => !(word in scores));
    if (!claimed || !rank) return [];
    const strongest = /strongest|highest|best|leads/.test(rank);
    const current = strongest ? top : cur.weakestPillar;
    if (!current || claimed === current) return [];
    if (scores[claimed] != null && scores[claimed] === scores[current]) return [];
    return [{ kind: strongest ? "strongest-pillar" : "weakest-pillar", claim: m[0], claimed, current, severity: "medium" }];
  }));
}

// Whole-score cap families a summary may name; null marks families the current methodology retired.
const CAP_FAMILIES: Array<[RegExp, string | null]> = [
  [/\btrack-record\s+(?:cap|ceiling|limit)/i, "track-record"],
  [/\b(?:parent|wrapper)(?:'s)?\s+(?:cap|ceiling|limit)\b|\bcan(?:not| never)\s+(?:rate|score)\s+above\b/i, "parent"],
  [/\bactive-depeg\s+(?:cap|ceiling|limit)/i, "active-depeg"],
  [/\brealized-(?:holder-)?loss\s+(?:cap|ceiling|limit)/i, "realized-holder-loss"],
  [/\bspeculative-credit\s+(?:cap|ceiling|limit)/i, "speculative-credit"],
  [/\b(?:structural|centralized-mint|(?:shared|critical)-dependency|oracle-topology|control-path)\s+(?:cap|ceiling)/i, null],
];

function capFindings(sentence: string, cur: Current): Finding[] {
  if (!cur.capSources) return [];
  const current = cur.bindingCapSource ?? "no binding cap";
  const binds = /\b(?:binds|binding|sets|held|holds|caps|capped)\b/i.test(sentence);
  const findings = CAP_FAMILIES.flatMap(([re, source]): Finding[] => {
    const claim = sentence.match(re)?.[0];
    if (!claim) return [];
    if (source === null) return [{ kind: "retired-cap", claim, claimed: claim, current, severity: "medium" }];
    if (cur.capSources!.includes(source) && (!binds || cur.bindingCapSource === source)) return [];
    return [{ kind: "score-cap", claim, claimed: source, current, severity: "medium" }];
  });
  const generic = sentence.match(/\b(?:cap\s+bind(?:s|ing)|binding\s+cap|caps?\s+the\s+(?:score|grade|rating))\b/i)?.[0];
  if (generic && findings.length === 0 && cur.bindingCapSource == null) {
    findings.push({ kind: "score-cap", claim: generic, claimed: "a cap binds", current, severity: "medium" });
  }
  return findings;
}

type LiveGap = "sidecars-only" | "missing-card";
type NumericClaim = Pick<Finding, "kind" | "claim" | "claimed"> & {
  current: string | null;
  outcome: "matched" | "contradicted" | `unadjudicated:${string}`;
};

type ReserveSlice = NonNullable<Current["reserveShares"]>[number];
const SHARE_WORDS: Record<string, number> = {
  "a fifth": 20, "a quarter": 25, "a third": 100 / 3, half: 50,
  "two fifths": 40, "three fifths": 60, "two thirds": 200 / 3, "three quarters": 75, "four fifths": 80,
};
const SHARE_PHRASES = Object.keys(SHARE_WORDS).join("|").replace(/\ba /g, "(?:a|one) ").replaceAll(" ", "[ -]");
const SHARE = new RegExp(
  `(?<![\\w.])(\\d+(?:\\.\\d+)?)\\s*(?:%|percent\\b)|\\b(${SHARE_PHRASES})\\b(?!-)`, "gi",
);
const NOT_COMPOSITION = /\b(?:borrow(?:ing)?|limits?|factors?|ratios?|ltv|loan-to-value|fees?|penalt(?:y|ies)|apy|apr|refills?|targets?|up to)\b/i;
// "Just over half" is a point estimate, so only unhedged bounds are directional.
const SHARE_BOUND = /(?<!\b(?:just|slightly|little) )\b(?:(at least|no less than)|(at most|no more than)|(more than|over|above)|(?:less than|under|below)) $/i;
const CLAUSE_BREAK = /[,;:]|\b(?:and|while|with|but|alongside|versus|inside|outside)\b/i;

// Match the longest unique name. A shared prefix or ticker cannot identify a slice.
function reserveAliases(shares: readonly ReserveSlice[]) {
  const aliases = new Map<string, ReserveSlice | null>();
  for (const slice of shares) {
    const base = normalize(slice.label).split(/[(,]/)[0].trim();
    const short = base.split(" ").slice(0, 2).join(" ");
    const names = [base, short.replace(/ and$/i, "")];
    const ticker = base.match(/^[a-z]*[A-Z][a-zA-Z]*[A-Z][a-zA-Z0-9]*\b/)?.[0];
    if (ticker) names.push(ticker);
    const symbol = slice.label.match(/\(([a-z]*[A-Z]{2,}[a-zA-Z0-9]*)\)/)?.[1];
    if (symbol) names.push(symbol);
    if (/^(?:bitcoin|btc)\b/i.test(base)) names.push("bitcoin", "btc");
    if (/\bidle\b/i.test(base)) names.push("idle");
    if (/\bdeployed strateg/i.test(base)) names.push("deployed");
    if (/^sINV\b/.test(base)) names.push("Inverse Finance's own staked governance token");
    if (/^precious metals$/i.test(base)) names.push("physical gold bars");
    for (const name of new Set(names.map((value) => value.toLowerCase()))) {
      if (name) aliases.set(name, aliases.has(name) ? null : slice);
    }
  }
  // An unqualified symbol can mean the combined amount, e.g. USDC plus Treasury USDC.
  for (const [name, slice] of aliases) {
    if (!slice || !/^\w+$/.test(name)) continue;
    const symbol = new RegExp(`\\b${escapeRegExp(name)}\\b`, "i");
    if (shares.some((other) => other !== slice && symbol.test(other.label.split("(")[0]))) aliases.set(name, null);
  }
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = names.length ? new RegExp(`(?<!\\w)(?:${names.join("|")})(?!\\w)`, "gi") : null;
  return { aliases, pattern };
}

type RecordNumeric = (
  kind: string, claim: string, claimed: string, current: string | null, severity: Severity | null, reason?: string,
) => void;

function assessReserves(
  sentence: string,
  shares: readonly ReserveSlice[],
  { aliases, pattern }: ReturnType<typeof reserveAliases>,
  numeric: RecordNumeric,
  push: (finding: Finding) => void,
  liveGap?: LiveGap,
) {
  const names = pattern ? [...sentence.matchAll(pattern)] : [];
  for (const name of names) {
    const slice = aliases.get(name[0].toLowerCase());
    if (!slice || shares.length < 2) continue;
    const prefix = sentence.slice(0, name.index);
    const leader = prefix.match(/\b(?:led by|dominated by|largest (?:reserve )?(?:slice|component|holding|position|share)(?: is|,)?) (?:the )?$/i)
      ?? prefix.match(/^\s*(?:the|that|this|its) (?:(?:shared|whole|entire|full) )?(?:basket|reserve) holds mostly $/i);
    if (!leader) continue;
    // “Mostly A and B” can describe their combined weight. Only compare a single named holding.
    if (/mostly $/i.test(leader[0]) && !/^(?:\s+alongside\b|[.!?]?\s*$)/i.test(sentence.slice(name.index + name[0].length))) continue;
    const scope = sentence.slice(0, leader.index).replace(/,\s*$/, "").split(CLAUSE_BREAK).at(-1)!;
    if (/\b(?:branch|sleeve|remainder|subset)\b/i.test(scope)) continue;
    const top = shares.reduce((a, b) => b.pct > a.pct ? b : a);
    if (slice.pct < top.pct) push({
      kind: "reserve-leader", claim: leader[0] + name[0], claimed: slice.label, current: top.label, severity: "medium",
    });
  }
  const amounts = [...sentence.matchAll(SHARE)];
  for (const amount of amounts) {
    const start = amount.index;
    const end = start + amount[0].length;
    const before = sentence.slice(0, start).split(CLAUSE_BREAK).at(-1)!;
    const after = sentence.slice(end).split(CLAUSE_BREAK)[0];
    if (NOT_COMPOSITION.test(before) || NOT_COMPOSITION.test(after)) continue;
    const bound = before.match(SHARE_BOUND);
    const claimed = amount[1] ? Number(amount[1]) : SHARE_WORDS[amount[2].toLowerCase().replace("-", " ").replace(/^one /, "a ")];
    // Stop at another number or clause. A parenthetical label qualifier
    // may intervene, as in "ysyBOLD (a Yearn position) made up 56%".
    const nearby = names.flatMap((name) => {
      const nameEnd = name.index + name[0].length;
      const between = nameEnd <= start ? sentence.slice(nameEnd, start) : sentence.slice(end, name.index);
      const gap = between.replace(/\([^()%]*\)/g, "").replace(/, (?=more than |about |roughly )/i, " ");
      if (CLAUSE_BREAK.test(gap) || /[%\d]|\bfrom\b.*\bto\b/i.test(gap) || gap.trim().split(" ").length > 8) return [];
      return [{ name, distance: gap.length, slice: aliases.get(name[0].toLowerCase()) }];
    }).sort((a, b) => a.distance - b.distance);
    const nearest = nearby[0];
    const slice = nearest?.slice;
    const amountEnd = sentence[end] === ")" ? end + 1 : end;
    const claim = nearest ? sentence.slice(
      Math.min(start, nearest.name.index),
      Math.max(amountEnd, nearest.name.index + nearest.name[0].length),
    ) : amount[0];
    const value = `${bound?.[0].toLowerCase() ?? ""}${Number(claimed.toFixed(2))}%`;
    // "EURC and EURS covering 7.6%" does not assign that share to EURS.
    const grouped = nearest && names.some((name) => {
      const endOfName = name.index + name[0].length;
      if (nearest.name.index < start && /^ and $/i.test(sentence.slice(endOfName, nearest.name.index))) {
        return !sentence.slice(0, name.index).split(CLAUSE_BREAK).at(-1)!.match(SHARE);
      }
      const nearestEnd = nearest.name.index + nearest.name[0].length;
      if (nearest.name.index > start && /^ and $/i.test(sentence.slice(nearestEnd, name.index))) {
        return !sentence.slice(endOfName).split(CLAUSE_BREAK)[0].match(SHARE);
      }
      return false;
    });
    if (!slice || shares.length < 2 || grouped || nearby[1]?.distance === nearest.distance) {
      numeric("reserve-share", claim, value, null, null, liveGap ?? (shares.length < 2
        ? "insufficient-reserve-slices" : nearest ? "ambiguous-reserve-label" : "unknown-reserve-label"));
      continue;
    }
    // Keep the ten-point ceiling, but catch relative moves in smaller slices.
    const tolerance = Math.max(1, Math.min(10, slice.pct * 0.2));
    const contradicted = !bound ? Math.abs(claimed - slice.pct) >= tolerance
      : bound[1] ? slice.pct < claimed
      : bound[2] ? slice.pct > claimed
      : bound[3] ? slice.pct <= claimed
      : slice.pct >= claimed;
    numeric("reserve-share", claim, value, `${slice.pct.toFixed(1)}%`, contradicted ? "medium" : null);
  }
}

function assessText(text: string, cur: Current, liveGap?: LiveGap) {
  const numericClaims: NumericClaim[] = [];
  const t = normalize(text);
  const out: Finding[] = [];
  const seen = new Set<string>();
  const push = (f: Finding | null) => {
    if (!f) return;
    const key = `${f.kind}|${f.claimed}|${f.current}${f.kind === "reserve-share" ? f.claim : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };

  // A missing value must never be inferred to match just because no finding was queued.
  const numeric: RecordNumeric = (kind, claim, claimed, current, severity, reason = liveGap ?? "value-unavailable") => {
    numericClaims.push({
      kind, claim, claimed, current,
      outcome: current == null ? `unadjudicated:${reason}` : severity ? "contradicted" : "matched",
    });
    if (current != null && severity) push({ kind, claim, claimed, current, severity });
  };
  function score(kind: string, claim: string, claimed: number, current: number | null) {
    const diff = current == null ? null : Math.abs(claimed - current);
    numeric(kind, claim, String(claimed), current?.toString() ?? null,
      diff == null || diff < 3 ? null : diff >= 5 ? "medium" : "low");
  }
  function manual(finding: Finding) {
    numeric(finding.kind, finding.claim, finding.claimed, null, null, "manual-review");
    push(finding);
  }

  // Keep the dated-source review even when a circulation claim agrees today.
  const volatileUsdRe = /(?<!\w)\$(\d[\d,]*\.\d+|\d[\d,]*)\s*(million|billion|[KMB])? (?:remained |remains |was |is )?(?:in )?(circulation|circulating|market cap|TVL)\b/gi;
  for (const match of t.matchAll(volatileUsdRe)) {
    const claimed = parseUsdAmount(match[1], match[2]);
    const value = claimed == null ? match[0] : String(claimed);
    push({
      kind: "volatile-dollar-claim", claim: match[0], claimed: value,
      current: "manual dated/source review required", severity: "medium",
    });
    const tvl = /^TVL$/i.test(match[3]);
    const current = tvl || claimed == null ? null : cur.circulatingUsd;
    const ratio = current == null || claimed == null ? null : Math.abs(claimed - current) / Math.max(current, 1);
    numeric(tvl ? "tvl" : "cross-chain-circulation-drift", match[0], value, current?.toString() ?? null,
      ratio == null || ratio < 0.1 ? null : ratio >= 0.5 ? "high" : "medium",
      tvl ? "tvl-unavailable" : liveGap ?? "circulation-unavailable");
  }

  // Token-standard names ("ERC-20 holder") and years ("in 2026 holders") are not holder counts.
  const holderScopeRe = /(?<![\w-])(?!(?:19|20)\d{2}\s)(\d[\d,]*)\s+(holders?|users?)\b/gi;
  for (const match of t.matchAll(holderScopeRe)) {
    manual({
      kind: "holder-address-scope",
      claim: match[0],
      claimed: match[1],
      current: "define chain scope, addresses vs users, contract/EOA handling, deduplication, and block/date",
      severity: "medium",
    });
  }

  const financingComparisonRe = /[^.]{0,120}(?:\braised\b[^.]{0,120}\$[\d,.]+\s*(?:million|billion|[KMB])?|\$[\d,.]+\s*(?:million|billion|[KMB])?[^.]{0,120}\braised\b)[^.]{0,160}\b(?:circulation|market\s+cap|supply|used)\b[^.]{0,80}/gi;
  for (const match of t.matchAll(financingComparisonRe)) {
    manual({
      kind: "financing-to-product-scale",
      claim: match[0],
      claimed: "parent/project financing compared with product scale",
      current: "manual economic-comparability review required",
      severity: "high",
    });
  }

  // 1. Overall grade + score: "B+ safety grade at 75", "B- report card at 69",
  //    "A grade at 85". Both letter and number checked against the overall card.
  const gradeScoreRe = new RegExp(
    `${GRADE_TOKEN}\\s+(?:safety\\s+grade|overall\\s+grade|report\\s+card|safety\\s+score|grade)\\s+(?:at|of)\\s+(\\d{1,3})\\b`,
    "gi",
  );
  for (const m of t.matchAll(gradeScoreRe)) {
    if (!isGrade(m[1])) continue;
    push(gradeFinding("overall-grade", m[0], m[1], cur.overallGrade));
    score("overall-score", m[0], Number(m[2]), cur.overallScore);
  }

  // 2. Bare grade-at-score with a multi-char grade: "the A- at 82" (number 0-100).
  const bareGradeScoreRe = new RegExp(
    `(?<![A-Za-z0-9+-])(${gradeAlternation(GRADES.filter((grade) => grade.length > 1))})(?![A-Za-z0-9+-])\\s+at\\s+(\\d{1,3})\\b`,
    "g",
  );
  for (const m of t.matchAll(bareGradeScoreRe)) {
    const n = Number(m[2]);
    if (n > 100) continue;
    push(gradeFinding("overall-grade", m[0], m[1], cur.overallGrade));
    score("overall-score", m[0], n, cur.overallScore);
  }

  // 3. Overall grade only: "X safety grade", "X overall grade", "safety grade of X".
  const gradeOnlyRe = new RegExp(
    `${GRADE_TOKEN}[\\s-]+(?:safety\\s+grade|overall\\s+grade|overall\\s+score|safety\\s+score)\\b` +
      `|(?:safety|overall)\\s+grade\\s+of\\s+(?:an?\\s+)?${GRADE_TOKEN}`,
    "gi",
  );
  for (const m of t.matchAll(gradeOnlyRe)) {
    push(gradeFinding("overall-grade", m[0], m[1] ?? m[2], cur.overallGrade));
  }

  // 4. Current V9 pillar grades: "D in economic control", "an A in backing",
  //    "X exit grade", reverse "backing grade of X".
  const dims: Array<[RegExp, string | null, string]> = [
    [/backing/i, cur.backingGrade, "backing"],
    [/exit(?:ability)?/i, cur.exitGrade, "exit"],
    [/(?:economic )?control/i, cur.controlGrade, "control"],
    [/peg\s+stability/i, cur.pegGrade, "peg-stability"],
  ];
  for (const [dimRe, grade, label] of dims) {
    const fwd = new RegExp(`${GRADE_TOKEN}(?:\\s+grade)?\\s+(?:in\\s+)?(?:${dimRe.source})`, "gi");
    const rev = new RegExp(`(?:${dimRe.source})(?:\\s+grade)?\\s+(?:of\\s+)?(?:an?\\s+)?${GRADE_TOKEN}`, "gi");
    for (const m of t.matchAll(fwd)) push(gradeFinding(`${label}-grade`, m[0], m[1], grade, { dimension: true }));
    for (const m of t.matchAll(rev)) push(gradeFinding(`${label}-grade`, m[0], m[1], grade, { dimension: true }));
  }

  // V8 dimensions have no like-for-like current value. Flag precise legacy
  // grade claims for editorial removal instead of mapping them onto a V9 pillar.
  const legacyDims: Array<[RegExp, string]> = [
    [/dependency(?: risk)?/i, "dependency"],
    [/decentrali\w+/i, "decentralization"],
    [/resilience/i, "resilience"],
    [/liquidity/i, "liquidity"],
  ];
  for (const [dimRe, label] of legacyDims) {
    const fwd = new RegExp(`${GRADE_TOKEN}(?:\\s+grade)?\\s+(?:in\\s+)?(?:${dimRe.source})`, "gi");
    const rev = new RegExp(`(?:${dimRe.source})(?:\\s+grade)?\\s+(?:of\\s+)?(?:an?\\s+)?${GRADE_TOKEN}`, "gi");
    for (const pattern of [fwd, rev]) {
      for (const m of t.matchAll(pattern)) {
        if (!isGrade(m[1])) continue;
        push(label === "liquidity"
          ? liquidityFinding(t, m, m[1], "grade")
          : retiredDimensionFinding(`legacy-${label}-grade`, m[0], m[1]));
      }
    }
  }

  // 5. DEWS band (+ optional score): "in the Calm band", "DEWS at 10 in the Calm band",
  //    "DEWS reads Watch", "Calm band".
  const bandAlt = DEWS_BANDS.join("|");
  const dewsRe = new RegExp(
    `\\bDEWS\\b[^.]{0,40}?\\b(${bandAlt})\\b` +
      `|\\bin\\s+the\\s+(${bandAlt})\\s+band\\b` +
      `|\\b(${bandAlt})\\s+band\\b`,
    "gi",
  );
  for (const m of t.matchAll(dewsRe)) {
    const claimed = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase();
    if (claimed && cur.dewsBand && claimed !== cur.dewsBand.toLowerCase()) {
      push({ kind: "dews-band", claim: m[0], claimed, current: cur.dewsBand, severity: "high" });
    }
  }
  const dewsScoreRe = /\bDEWS\b[^.]{0,20}?\bat\s+(\d{1,3})\b/gi;
  for (const m of t.matchAll(dewsScoreRe)) score("dews-score", m[0], Number(m[1]), cur.dewsScore);

  // 6. Peg score: "peg score of 99", "peg score at 95".
  const pegScoreRe = /\bpeg\s+score\s+(?:of|at|is|sits?\s+at)\s+(\d{1,3})\b/gi;
  for (const m of t.matchAll(pegScoreRe)) score("peg-score", m[0], Number(m[1]), cur.pegScore);

  const pillarScores: Array<[RegExp, number | null, string]> = [
    [/\bbacking\s+score\s+(?:of|at|is)\s+(\d{1,3})\b/gi, cur.backingScore, "backing"],
    [/\bexit\s+score\s+(?:of|at|is)\s+(\d{1,3})\b/gi, cur.exitScore, "exit"],
    [/\b(?:economic )?control score (?:of|at|is) (\d{1,3})\b/gi, cur.controlScore, "control"],
  ];
  for (const [pattern, current, label] of pillarScores) {
    for (const m of t.matchAll(pattern)) score(`${label}-score`, m[0], Number(m[1]), current);
  }

  const legacyScoreRe =
    /\b(liquidity|resilience|decentralization|dependency(?: risk)?) score (?:of|at|is) (\d{1,3})\b/gi;
  for (const m of t.matchAll(legacyScoreRe)) {
    if (m[1].toLowerCase() === "liquidity") {
      manual(liquidityFinding(t, m, m[2], "score"));
      continue;
    }
    manual({
      kind: `legacy-${m[1].toLowerCase().replace(/\s+/g, "-")}-score`,
      claim: m[0],
      claimed: m[2],
      current: "retired in Safety Score v9",
      severity: "medium",
    });
  }

  // 8. Depeg-event count: "294 lifetime depeg events", "Four depeg events".
  const depegRe = /\b([\d,]+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) (?:lifetime |recorded )?depeg events?\b/gi;
  for (const m of t.matchAll(depegRe)) {
    const claimed = parseCount(m[1]);
    if (claimed == null) continue;
    const diff = cur.depegCount == null ? null : Math.abs(claimed - cur.depegCount);
    const severity = diff != null && diff > 0 && cur.depegCount != null
      ? diff >= Math.max(cur.depegCount, 1) * 0.5 || diff >= 50 ? "medium" : "low"
      : null;
    numeric("depeg-count", m[0], String(claimed), cur.depegCount?.toString() ?? null, severity);
  }

  const shares = cur.reserveShares ?? [];
  const names = reserveAliases(shares);
  for (const sentence of t.split(SENTENCE_BREAK)) {
    for (const finding of pillarRankFindings(sentence, cur)) push(finding);
    for (const finding of capFindings(sentence, cur)) push(finding);
    assessReserves(sentence, shares, names, numeric, push, liveGap);
  }

  // 10. Superseded Safety Score majors ("v9's freshness bound"). Protocol versions (Liquity V2,
  // Aave v3) share the token shape, so only a Safety Score sentence counts; pre-v9 claims are
  // already owned by the retired-dimension findings above.
  const currentMajor = Number.parseInt(currentMethodologyVersion.currentVersion, 10);
  for (const sentence of t.split(SENTENCE_BREAK)) {
    if (!/\b(?:safety|score|scorecard|report\s+card|card|pillars?|grades?|multiplier|freshness)\b/i.test(sentence)) continue;
    for (const m of sentence.matchAll(/\b[vV](\d{1,2})(?:'s)?\b/g)) {
      const major = Number(m[1]);
      if (major >= 9 && major < currentMajor) {
        push({ kind: "retired-methodology-version", claim: m[0], claimed: `v${major}`, current: `v${currentMajor}`, severity: "medium" });
      }
    }
  }

  // 11. Hard-coded MiCA status claims when compliance sidecar carries a reviewed status.
  if (cur.micaStatus) {
    const micaPatterns: ReadonlyArray<[RegExp, MicaStatus]> = [
      [/\bMiCA[- ]authorized\b|\bauthorized\s+under\s+MiCA\b/gi, "authorized"],
      [/\bMiCA[- ]non[- ]compliant\b|\bnon[- ]compliant\s+(?:with|under)\s+MiCA\b/gi, "non-compliant"],
      [/\bout\s+of\s+scope\s+(?:for|under)\s+MiCA\b|\bMiCA\s+out[- ]of[- ]scope\b/gi, "out-of-scope"],
      [/\bMiCA\s+transitional\b|\btransitional\s+(?:status|window)\s+under\s+MiCA\b/gi, "transitional"],
      [/\bMiCA pending\b|\bMiCA authorization pending\b/gi, "pending"],
    ];
    for (const [pattern, claimed] of micaPatterns) {
      if (claimed === cur.micaStatus) continue;
      for (const m of t.matchAll(pattern)) {
        push({
          kind: "mica-status",
          claim: m[0],
          claimed: MICA_STATUS_BADGE_STYLES[claimed].label,
          current: MICA_STATUS_BADGE_STYLES[cur.micaStatus].label,
          severity: "high",
        });
      }
    }
  }

  const chainCountRe = /\b(?:deployed|tracked|live|available|issued|circulates?)\s+(?:across|on)\s+(\d{1,3})\s+(?:block)?chains?\b/gi;
  for (const m of t.matchAll(chainCountRe)) {
    const current = cur.chainCount && cur.chainCount > 0 ? cur.chainCount : null;
    const diff = current == null ? null : Math.abs(Number(m[1]) - current);
    numeric("chain-count", m[0], m[1], current?.toString() ?? null,
      diff == null || diff < 2 ? null : diff >= 4 ? "medium" : "low", "chain-count-unavailable");
  }

  return { findings: out, numericClaims };
}

export function extractFindings(text: string, cur: Current): Finding[] {
  return assessText(text, cur).findings;
}

function parseIsoDay(raw: string): string | null {
  const match = ISO_DAY_RE.exec(raw.trim());
  if (!match) return null;
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  const ts = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === day ? day : null;
}

function isoDayDiffDays(earlier: string, later: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);
}

export function extractNewestSidecarDate(value: unknown): string | null {
  let newest: string | null = null;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
      if (key === "withdrawnComposition") continue;
      if (SIDECAR_DATE_KEYS.has(key) && typeof entry === "string") {
        const day = parseIsoDay(entry);
        if (day && (!newest || day > newest)) newest = day;
      } else if (entry && typeof entry === "object") {
        walk(entry);
      }
    }
  };
  walk(value);
  return newest;
}

export function loadSidecarFreshnessMap(root = ROOT, selected?: ReadonlySet<string>): Map<string, SidecarFreshness> {
  const byId = new Map<string, SidecarFreshness>();
  for (const domain of SIDECAR_DOMAINS) {
    const dir = join(root, "shared/data/stablecoins/domains", domain);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      if (selected && !selected.has(id)) continue;
      const parsed = domain === "mint-authority"
        ? readMintAuthoritySidecar(join(dir, file))
        : JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
      const newest = extractNewestSidecarDate(parsed);
      if (!newest) continue;
      const existing = byId.get(id);
      if (!existing) {
        byId.set(id, { newestDate: newest, byDomain: { [domain]: newest } });
      } else {
        existing.byDomain[domain] = newest;
        if (newest > existing.newestDate) existing.newestDate = newest;
      }
    }
  }
  return byId;
}

export function extractSidecarFindings(
  entry: SummaryEntry,
  sidecar: SidecarFreshness | undefined,
  meta?: Pick<StablecoinMeta, "status" | "listingStatusReview">,
): Finding[] {
  // Skill rule: never touch or queue frozen coin summaries.
  if (meta?.status === "frozen") return [];
  if (meta?.status === "delisted") {
    const text = normalize(entry.text ?? "");
    if (DELISTED_LIFECYCLE_RE.test(text)) return [];
    return [{
      kind: "delisted-missing-lifecycle-framing",
      claim: text.slice(0, 120),
      claimed: "active-style summary prose",
      current: meta.listingStatusReview?.changedAt
        ? `delisted since ${meta.listingStatusReview.changedAt}`
        : "status=delisted",
      severity: "medium",
    }];
  }
  if (meta?.status && meta.status !== "active") return [];

  const factsAsOf = entry.factsAsOf ? parseIsoDay(entry.factsAsOf) : null;
  if (!factsAsOf) {
    const domains = sidecar
      ? (Object.entries(sidecar.byDomain) as Array<[SidecarDomain, string]>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([domain, date]) => `${domain}@${date}`)
        .join(", ")
      : "";
    return [{
      kind: "missing-facts-as-of",
      claim: entry.factsAsOf ? `invalid factsAsOf ${entry.factsAsOf}` : "factsAsOf omitted",
      claimed: entry.factsAsOf ?? "missing",
      current: sidecar ? `${sidecar.newestDate} (${domains})` : "active summary requires factsAsOf",
      severity: "medium",
    }];
  }
  if (!sidecar) return [];

  const newer = (Object.entries(sidecar.byDomain) as Array<[SidecarDomain, string]>)
    .filter(([, date]) => date > factsAsOf)
    .map(([domain, date]) => ({ domain, date, days: isoDayDiffDays(factsAsOf, date) }))
    .sort((a, b) => b.days - a.days || a.domain.localeCompare(b.domain));
  if (newer.length === 0) return [];

  const severityRank: Record<Severity, number> = { low: 1, medium: 2, high: 3 };
  const domainSeverity = (domain: SidecarDomain, days: number): Severity => {
    const material = domain === "reserves" || domain === "compliance";
    if ((material && days > 30) || days > 60) return "high";
    if (days > 30 || (material && days > 14)) return "medium";
    return "low";
  };
  const severity = newer.reduce<Severity>((best, item) => {
    const current = domainSeverity(item.domain, item.days);
    return severityRank[current] > severityRank[best] ? current : best;
  }, "low");
  const detail = newer.map((item) => `${item.domain}@${item.date} (+${item.days}d)`).join(", ");
  return [{
    kind: "sidecar-facts-lag",
    claim: `factsAsOf ${factsAsOf} lags ${detail}`,
    claimed: factsAsOf,
    current: `${sidecar.newestDate} (${detail})`,
    severity,
  }];
}

function buildClaimValuesFromCurrent(cur: Current): AiSummaryClaimValues {
  const topReserveShare = cur.topReserveShare
    ?? (cur.reserveShares?.length ? Math.max(...cur.reserveShares.map((slice) => slice.pct)) : null);
  return {
    "report-card.grade": cur.overallGrade,
    "report-card.score": cur.overallScore,
    "report-card.pillars.backing.grade": cur.backingGrade,
    "report-card.pillars.backing.score": cur.backingScore,
    "report-card.pillars.exit.grade": cur.exitGrade,
    "report-card.pillars.exit.score": cur.exitScore,
    "report-card.pillars.control.grade": cur.controlGrade,
    "report-card.pillars.control.score": cur.controlScore,
    "peg-summary.grade": cur.pegGrade,
    "peg-summary.score": cur.pegScore,
    "stablecoin.circulating-usd": cur.circulatingUsd ?? null,
    "stablecoin.chain-count": cur.chainCount ?? null,
    "compliance.mica-status": cur.micaStatus ?? null,
    "stress-signals.dews-band": cur.dewsBand,
    "reserves.top-share-pct": topReserveShare,
  };
}

type TokenStatus = "resolved" | "unavailable" | "invalid" | "unchecked";
type TokenAssessment = { token: string; status: TokenStatus; findings: Finding[] };

function assessTokens(entry: SummaryEntry, cur: Current, liveGap?: LiveGap): TokenAssessment[] {
  const claims = entry.claimTokens ?? [];
  const issues = validateAiSummaryClaimTokens(entry.text ?? "", claims);
  const values = buildClaimValuesFromCurrent(cur);
  const invalid = (token: string, errors: typeof issues): TokenAssessment => ({
    token,
    status: "invalid",
    findings: errors.map((issue) => ({
      kind: "claim-token-evidence",
      claim: issue.token ?? issue.code,
      claimed: issue.code,
      current: "registered token, placeholder, source, and factsAsOf must match",
      severity: "medium",
    })),
  });
  const assessments = claims.map((claim): TokenAssessment => {
    const token = claim.token;
    const errors = issues.filter((issue) => issue.token === token || issue.token === claim.placeholder);
    if (errors.length) return invalid(token, errors);
    if (liveGap && !STATIC_CLAIM_TOKENS.has(token)) return { token, status: "unchecked", findings: [] };
    if (hasAvailableAiSummaryClaims(claim.placeholder, [claim], values)) {
      return { token, status: "resolved", findings: [] };
    }
    return { token, status: "unavailable", findings: [{
      kind: "claim-token-unavailable",
      claim: claim.placeholder,
      claimed: claim.source,
      current: "unavailable (summary will be withheld on page)",
      severity: "medium",
    }] };
  });
  // A placeholder without any declaration is itself an invalid claim.
  for (const issue of issues) {
    if (issue.code === "unregistered-placeholder" && !claims.some((claim) => claim.placeholder === issue.token)) {
      assessments.push(invalid(issue.token!, [issue]));
    }
  }
  return assessments;
}

export function assessSummary(entry: SummaryEntry, cur: Current, liveGap?: LiveGap) {
  const { findings, numericClaims } = assessText(entry.text ?? "", cur, liveGap);
  const tokens = assessTokens(entry, cur, liveGap);
  for (const token of tokens) findings.push(...token.findings);
  return { findings, numericClaims, tokens: tokens.map(({ token, status }) => ({ token, status })) };
}

export function extractSummaryFindings(
  entry: SummaryEntry,
  cur: Current,
  opts: { sidecarsOnly?: boolean } = {},
): Finding[] {
  return assessSummary(entry, cur, opts.sidecarsOnly ? "sidecars-only" : undefined).findings;
}

const SEV_RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

function buildStaticCurrent(id: string, meta: StablecoinMeta | undefined): Current {
  const staticValues = meta ? buildStaticAiSummaryClaimValues(meta) : {};
  const chainCount = typeof staticValues["stablecoin.chain-count"] === "number"
    ? staticValues["stablecoin.chain-count"]
    : null;
  const micaStatus = typeof staticValues["compliance.mica-status"] === "string"
    ? (staticValues["compliance.mica-status"] as MicaStatus)
    : null;
  return {
    name: meta?.name ?? id,
    symbol: meta?.symbol ?? "",
    overallGrade: null,
    overallScore: null,
    pegGrade: null,
    pegScore: null,
    backingGrade: null,
    backingScore: null,
    exitGrade: null,
    exitScore: null,
    controlGrade: null,
    controlScore: null,
    dewsBand: null,
    dewsScore: null,
    depegCount: null,
    ...(chainCount != null ? { chainCount } : {}),
    ...(micaStatus != null ? { micaStatus } : {}),
  };
}

export interface RunStalenessResult {
  candidates: Candidate[];
  unmatched: number;
  frozenSkipped: number;
  total: number;
  counts: Record<Severity, number>;
  autoClosedTokenClaims: number;
  tokenCoverage: Record<TokenStatus, number>;
  numericCoverage: Record<"matched" | "contradicted" | "unadjudicated", number>;
  insufficientReserveSlices: number;
  coverage: Array<Omit<ReturnType<typeof assessSummary>, "findings"> & {
    id: string;
    reserves: LiveGap | "insufficient-reserve-slices" | "available";
  }>;
}

export async function runAiSummaryStalenessCandidates(
  argv: readonly string[] = process.argv.slice(2),
  opts: { root?: string } = {},
): Promise<RunStalenessResult | null> {
  const { values } = parseStrictCliArgs(argv, {
    options: { fixtures: { type: "string" }, "sidecars-only": { type: "boolean" }, coin: { type: "string", multiple: true },
      "output-md": { type: "string" }, "output-json": { type: "string" } },
    conflicts: [["fixtures", "sidecars-only"]],
  });
  const fixturesDir = typeof values.fixtures === "string" ? resolve(values.fixtures) : null;
  const sidecarsOnly = values["sidecars-only"] === true;
  if (values.help) {
    console.log(
      "Usage: candidates:ai-summaries [--fixtures <dir> | --sidecars-only [--coin <id> ... --output-md <path> --output-json <path>]]\n" +
      "Default: fetch live API endpoints + static sidecars and write agents/ai-summary-candidates.{md,json}.\n" +
      "--fixtures <dir>: read pre-fetched <endpoint>.json files offline + static sidecars.\n" +
      "--sidecars-only: audit static sidecar factsAsOf lag, delisted lifecycle framing, and claim tokens offline.\n",
    );
    return null;
  }
  const root = opts.root ?? ROOT;
  const selected = values.coin ? new Set(values.coin as string[]) : undefined;
  if (selected && (!sidecarsOnly || !values["output-md"] || !values["output-json"])) {
    throw new CliUsageError("--coin requires --sidecars-only and explicit --output-md and --output-json paths");
  }
  const summariesPath = resolve(root, "data/ai-summaries.json");
  const defaults = ["md", "json"].map(ext => resolve(root, `agents/ai-summary-candidates.${ext}`));
  const outputMd = resolve(root, String(values["output-md"] ?? defaults[0]));
  const outputJson = resolve(root, String(values["output-json"] ?? defaults[1]));
  if (outputMd === outputJson || [outputMd, outputJson].some(path => path === summariesPath || (selected && defaults.includes(path)))) {
    throw new CliUsageError("Choose distinct partial outputs outside the source and full reports");
  }
  const summaries = JSON.parse(readFileSync(summariesPath, "utf8")) as Record<string, SummaryEntry>;
  for (const id of selected ?? []) {
    if (!Object.hasOwn(summaries, id)) throw new CliUsageError(`Unknown summary ID: ${id}`);
  }
  const sidecarMap = loadSidecarFreshnessMap(root, selected);
  const metaById: ReadonlyMap<string, StablecoinMeta> = root === ROOT
    ? TRACKED_META_BY_ID
    : new Map(loadPerCoinStablecoinEntries(root).map((entry) => [entry.id, entry.coin]));

  let current: Map<string, Current> | null = null;
  if (!sidecarsOnly) {
    current = await loadCurrent(fixturesDir);
  }

  const candidates: Candidate[] = [];
  let unmatched = 0;
  let frozenSkipped = 0;
  const coverage: RunStalenessResult["coverage"] = [];
  const tokenCoverage = { resolved: 0, unavailable: 0, invalid: 0, unchecked: 0 };
  const numericCoverage = { matched: 0, contradicted: 0, unadjudicated: 0 };
  let insufficientReserveSlices = 0;
  for (const [id, entry] of Object.entries(summaries)) {
    if (selected && !selected.has(id)) continue;
    const meta = metaById.get(id);
    if (meta?.status === "frozen") {
      frozenSkipped += 1;
      continue;
    }
    const card = current?.get(id);
    const liveGap = sidecarsOnly ? "sidecars-only" : card ? undefined : "missing-card";
    const cur = card ?? buildStaticCurrent(id, meta);
    const reserves = liveGap ?? ((cur.reserveShares?.length ?? 0) < 2 ? "insufficient-reserve-slices" : "available");
    if (liveGap === "missing-card") unmatched += 1;
    if (reserves === "insufficient-reserve-slices") insufficientReserveSlices += 1;

    const { findings: summaryFindings, numericClaims, tokens } = assessSummary(entry, cur, liveGap);
    coverage.push({ id, reserves, numericClaims, tokens });
    for (const { status } of tokens) tokenCoverage[status] += 1;
    for (const { outcome } of numericClaims) {
      numericCoverage[outcome === "matched" || outcome === "contradicted" ? outcome : "unadjudicated"] += 1;
    }
    // Inactive summaries keep their lifecycle-only queue policy even when
    // numeric coverage is recorded for them.
    const findings = extractSidecarFindings(entry, sidecarMap.get(id), meta);
    if (card || !meta?.status || meta.status === "active") findings.push(...summaryFindings);
    if (findings.length === 0) continue;
    const maxSeverity = findings.reduce<Severity>(
      (acc, f) => (SEV_RANK[f.severity] > SEV_RANK[acc] ? f.severity : acc),
      "low",
    );
    candidates.push({
      id,
      name: cur.name,
      symbol: cur.symbol,
      updatedAt: entry.updatedAt ?? "",
      factsAsOf: entry.factsAsOf ?? null,
      maxSeverity,
      findings,
    });
  }

  candidates.sort((a, b) => SEV_RANK[b.maxSeverity] - SEV_RANK[a.maxSeverity] || a.id.localeCompare(b.id));

  const counts = {
    high: candidates.filter((c) => c.maxSeverity === "high").length,
    medium: candidates.filter((c) => c.maxSeverity === "medium").length,
    low: candidates.filter((c) => c.maxSeverity === "low").length,
  };
  const sourceLabel = selected
    ? `partial sidecars-only (offline) — ${[...selected].join(", ")}`
    : sidecarsOnly ? "sidecars-only (offline)" : fixturesDir ? `fixtures ${fixturesDir}` : API_BASE_URL;
  const result: RunStalenessResult = {
    candidates,
    unmatched,
    frozenSkipped,
    total: selected?.size ?? Object.keys(summaries).length,
    counts,
    autoClosedTokenClaims: tokenCoverage.resolved,
    tokenCoverage,
    numericCoverage,
    insufficientReserveSlices,
    coverage,
  };

  const auditLines = [
    `Summaries: ${result.total} total, ${frozenSkipped} frozen excluded. ${sidecarsOnly
      ? "Live cards unchecked (offline)."
      : `${unmatched} missing cards, ${insufficientReserveSlices} cards with fewer than two reserve slices.`}`,
    `Stale: ${candidates.length} — high ${counts.high}, medium ${counts.medium}, low ${counts.low}.`,
    `Numeric claims: ${numericCoverage.matched} matched, ${numericCoverage.contradicted} contradicted, ${numericCoverage.unadjudicated} unadjudicated.`,
    `Tokens: ${tokenCoverage.resolved} resolved (auto-closed), ${tokenCoverage.unavailable} unavailable, ${tokenCoverage.invalid} invalid, ${tokenCoverage.unchecked} unchecked.`,
  ];
  writeOutputs(result, { sourceLabel, outputMd, outputJson, auditLines });
  console.log(auditLines.join("\n"));
  console.log(`Wrote ${outputMd} and ${outputJson}`);
  for (const c of candidates.filter((x) => x.maxSeverity !== "low")) {
    const head = c.findings.filter((f) => f.severity !== "low").map((f) => `${f.kind} ${f.claimed}->${f.current}`);
    console.log(`  [${c.maxSeverity.toUpperCase()}] ${c.id}: ${head.join("; ")}`);
  }
  return result;
}

function writeOutputs(
  result: RunStalenessResult,
  meta: {
    auditLines: string[];
    sourceLabel: string;
    outputMd: string;
    outputJson: string;
  },
): void {
  mkdirSync(dirname(meta.outputJson), { recursive: true });
  mkdirSync(dirname(meta.outputMd), { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    "# AI Summary Refresh Candidates",
    "",
    `Generated ${today} by \`npm run candidates:ai-summaries\`.`,
    `Source: ${meta.sourceLabel}`,
    "",
    ...meta.auditLines,
    "",
    "Severity: **high** = visible hero contradiction (overall grade, DEWS band, or MiCA status changed, or >30d reserve/compliance sidecar lag); ",
    "**medium** = pillar-grade change, missing factsAsOf, >30d sidecar lag, delisted summary missing lifecycle framing, retired V8 claim, or score off by 5+; **low** = minor lag/score/count drift.",
    "Refresh `high`/`medium` first. The rewrite is editorial — drive it with the `write-ai-summaries` skill.",
    "",
  ];
  for (const c of result.candidates) {
    lines.push(`## ${c.id} — ${c.name} (${c.symbol}) · ${c.maxSeverity.toUpperCase()}`);
    lines.push(`updatedAt ${c.updatedAt || "?"} · factsAsOf ${c.factsAsOf ?? "?"}`);
    for (const f of c.findings) {
      lines.push(`- [${f.severity}] **${f.kind}**: summary says \`${f.claimed}\`, current is \`${f.current}\` — "${f.claim.trim()}"`);
    }
    lines.push("");
  }
  writeFileSync(meta.outputMd, lines.join("\n"), "utf8");

  writeFileSync(
    meta.outputJson,
    JSON.stringify({
      generatedAt: today,
      source: meta.sourceLabel,
      ...result,
    }, null, 2),
    "utf8",
  );
}

runDirectCli(import.meta.url, () => runAiSummaryStalenessCandidates(), { label: "AI summary candidates" });
