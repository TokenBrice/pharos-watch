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
 * Registered claim tokens are resolved by the page from current data. A valid
 * token therefore closes value-only drift here, while malformed registrations
 * remain candidates for evidence review.
 *
 * Live data comes from four authenticated public API endpoint families
 * (report-cards/v9, stress-signals, peg-summary, stablecoins). Override the
 * production API with PHAROS_API_BASE and authenticate with PHAROS_API_KEY.
 * Pass `--fixtures <dir>` to read pre-fetched `<endpoint>.json` files instead,
 * or `--sidecars-only` to run offline static-sidecar `factsAsOf`, claim-token,
 * and delisted lifecycle checks without live API calls.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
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
  buildMaintenanceApiRequest,
} from "../lib/maintenance-api";
import { loadPerCoinStablecoinEntries } from "../lib/stablecoin-catalog-sources";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

const ROOT = process.cwd();
const API_BASE_URL = process.env.PHAROS_API_BASE?.trim() || DEFAULT_MAINTENANCE_API_BASE_URL;
const API_KEY = process.env.PHAROS_API_KEY;
const FETCH_TIMEOUT_MS = 30_000;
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

function parseCliOptions(argv: readonly string[]): {
  fixturesDir: string | null;
  sidecarsOnly: boolean;
  help: boolean;
} {
  const help = argv.includes("--help") || argv.includes("-h");
  const sidecarsOnly = argv.includes("--sidecars-only");
  const i = argv.indexOf("--fixtures");
  const fixturesDir = i !== -1 ? resolve(process.cwd(), argv[i + 1] ?? "") : null;
  return { fixturesDir, sidecarsOnly, help };
}

const DEFAULT_CLI_OPTIONS = parseCliOptions(process.argv.slice(2));
const FIXTURES_DIR = DEFAULT_CLI_OPTIONS.fixturesDir;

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
  const multiplier = suffix?.toUpperCase() === "B"
    ? 1_000_000_000
    : suffix?.toUpperCase() === "M"
      ? 1_000_000
      : suffix?.toUpperCase() === "K"
        ? 1_000
        : 1;
  return value * multiplier;
}

interface LiveEndpoint {
  apiPath: string;
  fixtureName: string;
}

export async function fetchJson(
  endpoint: LiveEndpoint,
  apiKey = API_KEY,
  fixturesDir: string | null = FIXTURES_DIR,
): Promise<unknown> {
  if (fixturesDir) {
    return JSON.parse(readFileSync(resolve(fixturesDir, `${endpoint.fixtureName}.json`), "utf8"));
  }
  const request = buildMaintenanceApiRequest(endpoint.apiPath, apiKey, API_BASE_URL);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(request.url, {
      headers: request.headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GET ${endpoint.apiPath} -> ${res.status} ${(await res.text()).slice(0, 160)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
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

export async function loadCurrent(fixturesDir: string | null = FIXTURES_DIR): Promise<Map<string, Current>> {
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

function scoreFinding(
  kind: string,
  claim: string,
  claimed: number,
  current: number | null,
): Finding | null {
  if (current == null) return null;
  const diff = Math.abs(claimed - current);
  if (diff < 3) return null;
  const severity: Severity = diff >= 5 ? "medium" : "low";
  return { kind, claim, claimed: String(claimed), current: String(current), severity };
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

const SHARE_WORDS: Record<string, number> = {
  "a quarter": 25, "a third": 33, "half": 50, "two thirds": 67, "three quarters": 75, "four fifths": 80,
};
const SHARE = `(?:(\\d{1,3}(?:\\.\\d+)?)\\s?(?:%|percent)|(${Object.keys(SHARE_WORDS).join("|")}))`;

/** Slice label without its qualifier, shortened to two words when that still names one slice. */
function reserveSliceName(label: string, labels: readonly string[]): string {
  const base = label.split(/\s*[(,]/)[0];
  const short = base.split(/\s+/).slice(0, 2).join(" ");
  const name = labels.filter((other) => other.startsWith(short)).length === 1 ? short : base;
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function reserveShareFindings(sentence: string, cur: Current): Finding[] {
  const shares = cur.reserveShares ?? [];
  // One slice means the card carries no composition to compare against.
  if (shares.length < 2) return [];
  const top = shares.reduce((a, b) => (b.pct > a.pct ? b : a));
  const labels = shares.map(({ label }) => label);
  return shares.flatMap(({ label, pct }): Finding[] => {
    const name = reserveSliceName(label, labels);
    const share = sentence.match(new RegExp(`${SHARE}\\s+(?:(?!and\\b|with\\b|inside\\b|outside\\b)[\\w'-]+\\s+){0,6}?${name}(?![\\w])`, "i"))
      ?? sentence.match(new RegExp(`\\b${name}(?:\\s+\\w+)?,\\s+(?:\\w+\\s+){0,2}${SHARE}\\s+of\\s+(?:the|its)\\s+(?:book|reserve|basket|backing)`, "i"));
    if (share) {
      const claimed = share[1] ? Number(share[1]) : SHARE_WORDS[share[2].toLowerCase()];
      if (Math.abs(claimed - pct) >= 10) {
        return [{ kind: "reserve-share", claim: share[0], claimed: `${claimed}%`, current: `${pct.toFixed(1)}%`, severity: "medium" }];
      }
    }
    const leader = sentence.match(new RegExp(`\\b(?:led by|dominated by|largest (?:reserve )?(?:slice|component|holding|position|share)(?: is|,)?)\\s+(?:the\\s+)?${name}(?![\\w])`, "i"));
    return leader && pct < top.pct
      ? [{ kind: "reserve-leader", claim: leader[0], claimed: label, current: top.label, severity: "medium" }]
      : [];
  });
}

export function extractFindings(text: string, cur: Current): Finding[] {
  const t = normalize(text);
  const out: Finding[] = [];
  const seen = new Set<string>();
  const push = (f: Finding | null) => {
    if (!f) return;
    const key = `${f.kind}|${f.claimed}|${f.current}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };

  // Static adoption and balance-sheet figures require a dated, displayed
  // source even when no current producer can compare like-for-like values.
  const volatileUsdRe = /\$([\d,.]+)(?: ([KMB])|([KMB]))? (?:in )?(circulation|market cap|TVL)\b/gi;
  for (const match of t.matchAll(volatileUsdRe)) {
    const claimed = parseUsdAmount(match[1], match[2] ?? match[3]);
    push({
      kind: "volatile-dollar-claim",
      claim: match[0],
      claimed: claimed == null ? match[0] : String(claimed),
      current: "manual dated/source review required",
      severity: "medium",
    });
    if (claimed == null || cur.circulatingUsd == null || !/circulation|market cap/i.test(match[4])) continue;
    const ratio = Math.abs(claimed - cur.circulatingUsd) / Math.max(cur.circulatingUsd, 1);
    if (ratio < 0.1) continue;
    push({
      kind: "cross-chain-circulation-drift",
      claim: match[0],
      claimed: String(claimed),
      current: String(cur.circulatingUsd),
      severity: ratio >= 0.5 ? "high" : "medium",
    });
  }

  // Token-standard names ("ERC-20 holder") and years ("in 2026 holders") are not holder counts.
  const holderScopeRe = /(?<![\w-])(?!(?:19|20)\d{2}\s)(\d[\d,]*)\s+(holders?|users?)\b/gi;
  for (const match of t.matchAll(holderScopeRe)) {
    push({
      kind: "holder-address-scope",
      claim: match[0],
      claimed: match[1],
      current: "define chain scope, addresses vs users, contract/EOA handling, deduplication, and block/date",
      severity: "medium",
    });
  }

  const financingComparisonRe = /[^.]{0,120}(?:\braised\b[^.]{0,120}\$[\d,.]+\s*[KMB]?|\$[\d,.]+\s*[KMB]?[^.]{0,120}\braised\b)[^.]{0,160}\b(?:circulation|market\s+cap|supply|used)\b[^.]{0,80}/gi;
  for (const match of t.matchAll(financingComparisonRe)) {
    push({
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
    push(scoreFinding("overall-score", m[0], Number(m[2]), cur.overallScore));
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
    push(scoreFinding("overall-score", m[0], n, cur.overallScore));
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
  for (const m of t.matchAll(dewsScoreRe)) push(scoreFinding("dews-score", m[0], Number(m[1]), cur.dewsScore));

  // 6. Peg score: "peg score of 99", "peg score at 95".
  const pegScoreRe = /\bpeg\s+score\s+(?:of|at|is|sits?\s+at)\s+(\d{1,3})\b/gi;
  for (const m of t.matchAll(pegScoreRe)) push(scoreFinding("peg-score", m[0], Number(m[1]), cur.pegScore));

  const pillarScores: Array<[RegExp, number | null, string]> = [
    [/\bbacking\s+score\s+(?:of|at|is)\s+(\d{1,3})\b/gi, cur.backingScore, "backing"],
    [/\bexit\s+score\s+(?:of|at|is)\s+(\d{1,3})\b/gi, cur.exitScore, "exit"],
    [/\b(?:economic )?control score (?:of|at|is) (\d{1,3})\b/gi, cur.controlScore, "control"],
  ];
  for (const [pattern, current, label] of pillarScores) {
    for (const m of t.matchAll(pattern)) push(scoreFinding(`${label}-score`, m[0], Number(m[1]), current));
  }

  const legacyScoreRe =
    /\b(liquidity|resilience|decentralization|dependency(?: risk)?) score (?:of|at|is) (\d{1,3})\b/gi;
  for (const m of t.matchAll(legacyScoreRe)) {
    if (m[1].toLowerCase() === "liquidity") {
      push(liquidityFinding(t, m, m[2], "score"));
      continue;
    }
    push({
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
    if (claimed == null || cur.depegCount == null) continue;
    if (claimed === cur.depegCount) continue;
    // Counts grow over time; only loud when the printed figure is materially wrong.
    const diff = Math.abs(claimed - cur.depegCount);
    const ratio = diff / Math.max(cur.depegCount, 1);
    const severity: Severity = ratio >= 0.5 || diff >= 50 ? "medium" : "low";
    push({ kind: "depeg-count", claim: m[0], claimed: String(claimed), current: String(cur.depegCount), severity });
  }

  for (const sentence of t.split(SENTENCE_BREAK)) {
    for (const finding of pillarRankFindings(sentence, cur)) push(finding);
    for (const finding of capFindings(sentence, cur)) push(finding);
    for (const finding of reserveShareFindings(sentence, cur)) push(finding);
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

  // 12. Hard-coded chain-count claims when tracked deployments differ materially.
  if (cur.chainCount != null && cur.chainCount > 0) {
    const chainCountRe = /\b(?:deployed|tracked|live|available|issued|circulates?)\s+(?:across|on)\s+(\d{1,3})\s+(?:block)?chains?\b/gi;
    for (const m of t.matchAll(chainCountRe)) {
      const claimed = Number(m[1]);
      const diff = Math.abs(claimed - cur.chainCount);
      if (diff >= 2) {
        push({
          kind: "chain-count",
          claim: m[0],
          claimed: String(claimed),
          current: String(cur.chainCount),
          severity: diff >= 4 ? "medium" : "low",
        });
      }
    }
  }

  return out;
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

export function loadSidecarFreshnessMap(root = ROOT): Map<string, SidecarFreshness> {
  const byId = new Map<string, SidecarFreshness>();
  for (const domain of SIDECAR_DOMAINS) {
    const dir = join(root, "shared/data/stablecoins/domains", domain);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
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

export function extractSummaryFindings(
  entry: SummaryEntry,
  cur: Current,
  opts: { sidecarsOnly?: boolean } = {},
): Finding[] {
  const text = entry.text ?? "";
  const tokenIssues = validateAiSummaryClaimTokens(text, entry.claimTokens);
  const findings = extractFindings(text, cur);

  for (const issue of tokenIssues) {
    findings.push({
      kind: "claim-token-evidence",
      claim: issue.token ?? issue.code,
      claimed: issue.code,
      current: "registered token, placeholder, source, and factsAsOf must match",
      severity: "medium",
    });
  }

  if (tokenIssues.length === 0 && entry.claimTokens?.length) {
    const claimValues = buildClaimValuesFromCurrent(cur);
    for (const claim of entry.claimTokens) {
      if (opts.sidecarsOnly && !STATIC_CLAIM_TOKENS.has(claim.token)) continue;
      if (!hasAvailableAiSummaryClaims(claim.placeholder, [claim], claimValues)) {
        findings.push({
          kind: "claim-token-unavailable",
          claim: claim.placeholder,
          claimed: claim.source,
          current: "unavailable (summary will be withheld on page)",
          severity: "medium",
        });
      }
    }
  }

  return findings;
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
}

export async function runAiSummaryStalenessCandidates(
  argv: readonly string[] = process.argv.slice(2),
  opts: { root?: string } = {},
): Promise<RunStalenessResult | null> {
  const { fixturesDir, sidecarsOnly, help } = parseCliOptions(argv);
  if (help) {
    console.log(
      "Usage: candidates:ai-summaries [--fixtures <dir> | --sidecars-only]\n" +
      "Default: fetch live API endpoints + static sidecars and write agents/ai-summary-candidates.{md,json}.\n" +
      "--fixtures <dir>: read pre-fetched <endpoint>.json files offline + static sidecars.\n" +
      "--sidecars-only: audit static sidecar factsAsOf lag, delisted lifecycle framing, and claim tokens offline.\n",
    );
    return null;
  }
  if (sidecarsOnly && fixturesDir) {
    throw new Error("--sidecars-only and --fixtures cannot be combined");
  }

  const root = opts.root ?? ROOT;
  const summariesPath = resolve(root, "data/ai-summaries.json");
  const outputMd = resolve(root, "agents/ai-summary-candidates.md");
  const outputJson = resolve(root, "agents/ai-summary-candidates.json");
  const summaries = JSON.parse(readFileSync(summariesPath, "utf8")) as Record<string, SummaryEntry>;
  const sidecarMap = loadSidecarFreshnessMap(root);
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
  let autoClosedTokenClaims = 0;
  for (const [id, entry] of Object.entries(summaries)) {
    const meta = metaById.get(id);
    if (meta?.status === "frozen") {
      frozenSkipped += 1;
      continue;
    }
    const sidecarFindings = extractSidecarFindings(entry, sidecarMap.get(id), meta);
    const isActiveCoin = !meta?.status || meta.status === "active";
    const cur = sidecarsOnly
      ? (isActiveCoin ? buildStaticCurrent(id, meta) : undefined)
      : current?.get(id);
    if (!cur) {
      if (sidecarFindings.length === 0) {
        unmatched += 1;
        continue;
      }
      const maxSeverity = sidecarFindings.reduce<Severity>(
        (acc, f) => (SEV_RANK[f.severity] > SEV_RANK[acc] ? f.severity : acc),
        "low",
      );
      candidates.push({
        id,
        name: meta?.name ?? id,
        symbol: meta?.symbol ?? "",
        updatedAt: entry.updatedAt ?? "",
        factsAsOf: entry.factsAsOf ?? null,
        maxSeverity,
        findings: sidecarFindings,
      });
      continue;
    }
    const tokenIssues = validateAiSummaryClaimTokens(entry.text ?? "", entry.claimTokens);
    if (tokenIssues.length === 0) autoClosedTokenClaims += entry.claimTokens?.length ?? 0;
    const findings = [...extractSummaryFindings(entry, cur, { sidecarsOnly }), ...sidecarFindings];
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
  const sourceLabel = sidecarsOnly ? "sidecars-only (offline)" : fixturesDir ? `fixtures ${fixturesDir}` : API_BASE_URL;
  const result: RunStalenessResult = {
    candidates,
    unmatched,
    frozenSkipped,
    total: Object.keys(summaries).length,
    counts,
    autoClosedTokenClaims,
  };

  writeOutputs(candidates, {
    unmatched,
    frozenSkipped,
    total: result.total,
    counts,
    autoClosedTokenClaims,
    sourceLabel,
    outputMd,
    outputJson,
  });

  console.log(
    `Audited ${result.total} summaries (${frozenSkipped} frozen excluded, ${unmatched} not in live report cards).`,
  );
  console.log(`Stale: ${candidates.length}  [high ${counts.high} · medium ${counts.medium} · low ${counts.low}]`);
  console.log(`Auto-closed tokenised value claims: ${autoClosedTokenClaims}`);
  console.log(`Wrote ${outputMd} and ${outputJson}`);
  for (const c of candidates.filter((x) => x.maxSeverity !== "low")) {
    const head = c.findings.filter((f) => f.severity !== "low").map((f) => `${f.kind} ${f.claimed}->${f.current}`);
    console.log(`  [${c.maxSeverity.toUpperCase()}] ${c.id}: ${head.join("; ")}`);
  }
  return result;
}

async function main(): Promise<void> {
  try {
    await runAiSummaryStalenessCandidates(process.argv.slice(2));
  } catch (err) {
    console.error(`Failed to build AI summary candidates: ${(err as Error).message}`);
    console.error("Check PHAROS_API_KEY / PHAROS_API_BASE, or pass --fixtures <dir> or --sidecars-only.");
    process.exit(1);
  }
}

function writeOutputs(
  candidates: Candidate[],
  meta: {
    unmatched: number;
    frozenSkipped: number;
    total: number;
    counts: Record<Severity, number>;
    autoClosedTokenClaims: number;
    sourceLabel: string;
    outputMd: string;
    outputJson: string;
  },
): void {
  mkdirSync(dirname(meta.outputMd), { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    "# AI Summary Refresh Candidates",
    "",
    `Generated ${today} by \`npm run candidates:ai-summaries\`.`,
    `Source: ${meta.sourceLabel}`,
    "",
    `Audited ${meta.total} summaries; ${meta.frozenSkipped} frozen summaries excluded per policy, ${meta.unmatched} have no live report card (non-active lifecycle) and were skipped.`,
    `Stale: ${candidates.length} — high ${meta.counts.high}, medium ${meta.counts.medium}, low ${meta.counts.low}.`,
    `Auto-closed tokenised value claims: ${meta.autoClosedTokenClaims}.`,
    "",
    "Severity: **high** = visible hero contradiction (overall grade, DEWS band, or MiCA status changed, or >30d reserve/compliance sidecar lag); ",
    "**medium** = pillar-grade change, missing factsAsOf, >30d sidecar lag, delisted summary missing lifecycle framing, retired V8 claim, or score off by 5+; **low** = minor lag/score/count drift.",
    "Refresh `high`/`medium` first. The rewrite is editorial — drive it with the `write-ai-summaries` skill.",
    "",
  ];
  for (const c of candidates) {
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
      unmatched: meta.unmatched,
      frozenSkipped: meta.frozenSkipped,
      total: meta.total,
      counts: meta.counts,
      autoClosedTokenClaims: meta.autoClosedTokenClaims,
      candidates,
    }, null, 2),
    "utf8",
  );
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  void main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
