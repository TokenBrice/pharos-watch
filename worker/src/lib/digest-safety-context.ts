import { z } from "zod";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { V9RatingStatusSchema } from "@shared/types/safety-score-v9-causes";
import { throwIfAborted } from "./abort";
import {
  assessSafetyScoreAcceptedEvidence,
  safetyScorePublicationIdentitiesMatch,
  safetyScorePublicationIdentitiesAreComparable,
} from "@shared/lib/safety-score-publication";
import {
  DigestSafetyContextSchema,
  type DigestSafetyContext,
} from "@shared/types/digest";
import { SafetyScorePublicationIdentitySchema } from "@shared/types/safety-score-publication";
import {
  loadActiveSafetyScoreIndex,
  type ActiveSafetyScoreIndex,
} from "./safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "./safety-score-v9/consumer-freshness";

export const LEGACY_UNBOUND_DIGEST_SAFETY_REASON = "legacy-unbound";
const STALE_DIGEST_SAFETY_REASON = "v9-snapshot-stale";

/** Digests are current-only consumers: an accepted generation past budget is unavailable. */
function acceptedSnapshotWithinBudget(
  snapshot: { updatedAt: number; safetyScoreIdentity: { publicationGenerationId: string } },
  nowSec: number,
): boolean {
  return assessSafetyScoreAcceptedEvidence({
    acceptedGenerationId: snapshot.safetyScoreIdentity.publicationGenerationId,
    acceptedAtSec: snapshot.updatedAt,
    nowSec,
    maxAgeSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
  }).withinBudget;
}

export interface DigestCopyFields {
  title?: string | null;
  text?: string | null;
  extended?: string | null;
}

const TRACKED_SYMBOLS = [...new Set([...WORKER_TRACKED_META_BY_ID.values()].flatMap(({ symbol }) => [symbol, symbol.toUpperCase()]))];
const SYMBOL_PREFIX_BOUNDARY_RE = /[\p{L}\p{N}_-]$/u;
const SYMBOL_GRADE_VERB_RE =
  /[ \t\n\r]+(?:is|was|remains?|holds?|held|sits?|moved|fell|rose|slipped|climbed|dropped|declined)[ \t\n\r]+/gu;
const SYMBOL_GRADE_PREPOSITION_RE = /^(?:at|an?|to|from)[ \t\n\r]+/;
const SYMBOL_GRADE_VALUE_RE = /^(?:A[+-]?|B[+-]?|C[+-]?|D[+-]?|F|NR)(?![A-Za-z0-9])/;

function hasTrackedSymbolGradeClaim(value: string): boolean {
  for (const match of value.matchAll(SYMBOL_GRADE_VERB_RE)) {
    const start = match.index ?? 0;
    const afterVerb = value.slice(start + match[0].length);
    const gradeCandidate = afterVerb.replace(SYMBOL_GRADE_PREPOSITION_RE, "");
    if (!SYMBOL_GRADE_VALUE_RE.test(gradeCandidate)) continue;
    const prefix = value.slice(0, start);
    for (const symbol of TRACKED_SYMBOLS) {
      if (!prefix.endsWith(symbol)) continue;
      const before = prefix.slice(0, prefix.length - symbol.length);
      if (before.length === 0 || !SYMBOL_PREFIX_BOUNDARY_RE.test(before)) return true;
    }
  }
  return false;
}

const DIGEST_SAFETY_CLAIM_PATTERNS: readonly {
  marker: string;
  matches: (value: string) => boolean;
}[] = [
  { marker: "safety-score", matches: (value) => /\bsafety[\s-]+(?:score|grade|rating)s?\b/i.test(value) },
  { marker: "report-card", matches: (value) => /\breport[\s-]+cards?\b/i.test(value) },
  { marker: "grade-language", matches: (value) => /\b(?:grade(?:d|s)?|ratings?|rated|upgraded|downgraded)\b/i.test(value) },
  { marker: "v9-pillar", matches: (value) => /\b(?:backing|exit|control)\s+(?:pillar|score)\b/i.test(value) },
  { marker: "binding-cap", matches: (value) => /\bbinding\s+cap\b/i.test(value) },
  { marker: "symbol-grade", matches: hasTrackedSymbolGradeClaim },
];

export function findDigestSafetyClaimMarkers(copy: DigestCopyFields): string[] {
  const value = [copy.title, copy.text, copy.extended]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");
  if (!value) return [];
  return DIGEST_SAFETY_CLAIM_PATTERNS
    .filter(({ matches }) => matches(value))
    .map(({ marker }) => marker);
}

export function findUnboundDigestSafetyClaimMarkers(
  context: DigestSafetyContext | undefined,
  copy: DigestCopyFields,
): string[] {
  if (context?.status === "available") return [];
  return findDigestSafetyClaimMarkers(copy);
}

export function digestSafetyContextFromSource(
  source: ActiveSafetyScoreIndex,
  nowSec = Math.floor(Date.now() / 1000),
): DigestSafetyContext {
  if (source.kind !== "v9" || !acceptedSnapshotWithinBudget(source.snapshot, nowSec)) {
    return {
      status: "unavailable",
      expectedModel: "v9",
      identity: null,
      publishedAt: null,
      reason: source.kind !== "v9" ? source.reason : STALE_DIGEST_SAFETY_REASON,
    };
  }
  return {
    status: "available",
    expectedModel: source.snapshot.safetyScoreIdentity.model,
    identity: source.snapshot.safetyScoreIdentity,
    publishedAt: source.snapshot.updatedAt,
    reason: null,
  };
}

export async function loadDigestSafetyContext(
  db: D1Database,
  signal?: AbortSignal,
): Promise<DigestSafetyContext> {
  return digestSafetyContextFromSource(await loadActiveSafetyScoreIndex(db, signal));
}

export function parseDigestSafetyContext(raw: unknown): DigestSafetyContext | null {
  return DigestSafetyContextSchema.safeParse(raw).data ?? null;
}

export function digestSafetyContextFromPersistedInput(input: unknown): DigestSafetyContext {
  if (input && typeof input === "object") {
    const record = input as {
      safetyContext?: unknown;
      safetyScores?: { provenance?: unknown };
    };
    const explicit = parseDigestSafetyContext(record.safetyContext);
    if (explicit) return explicit;

    const provenance = record.safetyScores?.provenance;
    if (provenance && typeof provenance === "object") {
      const { publishedAt, ...identityCandidate } = provenance as Record<string, unknown>;
      const identity = SafetyScorePublicationIdentitySchema.safeParse(identityCandidate).data;
      if (identity && typeof publishedAt === "number" && Number.isInteger(publishedAt) && publishedAt >= 0) {
        return {
          status: "available",
          expectedModel: identity.model,
          identity,
          publishedAt,
          reason: null,
        };
      }
    }
  }
  return {
    status: "unavailable",
    expectedModel: "v9",
    identity: null,
    publishedAt: null,
    reason: LEGACY_UNBOUND_DIGEST_SAFETY_REASON,
  };
}

export type DigestSafetyDeliveryCheck =
  | { kind: "ok" }
  | { kind: "stale"; reason: "legacy-unbound" | "identity-mismatch" }
  | { kind: "unavailable"; reason: string };

export const DigestMentionedCoinsSchema = z.array(z.object({
  stablecoinId: z.string().min(1).optional(),
  symbol: z.string().min(1),
  grade: z.string().min(1),
  ratingStatus: V9RatingStatusSchema.optional(),
}));
export type DigestMentionedCoins = z.infer<typeof DigestMentionedCoinsSchema>;

const GradeTransitionBindingSchema = z.array(z.object({
  stablecoinId: z.string().min(1).optional(),
  symbol: z.string().min(1),
  toGrade: z.string().min(1),
  recordedAt: z.number().optional(),
})).nullish();

const AuthoredSafetyEvidenceSchema = z.object({
  safetyScores: z.object({ mentionedCoins: DigestMentionedCoinsSchema }).nullish(),
  gradeTransitions: GradeTransitionBindingSchema,
  weeklySignals: z.object({ topGradeTransitions: GradeTransitionBindingSchema }).nullish(),
  dailyDigests: z.array(z.object({
    date: z.string().optional(),
    inputData: z.object({
      safetyScores: z.object({ mentionedCoins: DigestMentionedCoinsSchema }).nullish(),
      gradeTransitions: GradeTransitionBindingSchema,
    }).nullish(),
  })).nullish(),
});

/**
 * Extract at most one authored current rating per stablecoin ID/symbol across
 * daily and weekly evidence packets. Prevents A->B->A historical transitions
 * from binding conflicting grades for one coin while covering leaderboard-level
 * weekly movers beyond the top-7 market-cap transition slice.
 */
export function extractAuthoredDigestSafetyCoins(rawInput: unknown): { ok: boolean; coins: DigestMentionedCoins } {
  const parsed = AuthoredSafetyEvidenceSchema.safeParse(rawInput ?? {});
  if (!parsed.success) return { ok: false, coins: [] };
  const data = parsed.data;
  const boundKeys = new Set<string>();
  const coins: DigestMentionedCoins = [];
  const bindOnce = (coin: DigestMentionedCoins[number]) => {
    const key = coin.stablecoinId ?? `sym:${coin.symbol.toUpperCase()}`;
    if (boundKeys.has(key)) return;
    boundKeys.add(key);
    coins.push(coin);
  };
  const bindTransitionsNewestFirst = (
    rows: readonly { stablecoinId?: string; symbol: string; toGrade: string; recordedAt?: number }[] | null | undefined,
  ) => {
    if (!rows || rows.length === 0) return;
    const sorted = [...rows].sort((a, b) => (b.recordedAt ?? 0) - (a.recordedAt ?? 0));
    for (const row of sorted) {
      bindOnce({ ...(row.stablecoinId ? { stablecoinId: row.stablecoinId } : {}), symbol: row.symbol, grade: row.toGrade });
    }
  };

  for (const coin of data.safetyScores?.mentionedCoins ?? []) bindOnce(coin);
  bindTransitionsNewestFirst(data.gradeTransitions);
  if (data.dailyDigests && data.dailyDigests.length > 0) {
    // Walk daily digests newest-first BEFORE topGradeTransitions so a newer
    // daily rating always overrides an older top-7 market-cap transition.
    for (let i = data.dailyDigests.length - 1; i >= 0; i--) {
      const daily = data.dailyDigests[i]?.inputData;
      if (!daily) continue;
      for (const coin of daily.safetyScores?.mentionedCoins ?? []) bindOnce(coin);
      bindTransitionsNewestFirst(daily.gradeTransitions);
    }
  }
  bindTransitionsNewestFirst(data.weeklySignals?.topGradeTransitions);
  return { ok: true, coins };
}

export const DIGEST_DELIVERY_MAX_AGE_SEC = DAY_SECONDS;

/** A refresh can change the generation clocks, never the evaluator or the cited grades. */
export async function checkDigestSafetyContextForDelivery(
  db: D1Database,
  authored: DigestSafetyContext,
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
  generatedAt?: number,
  mentionedCoins?: DigestMentionedCoins,
): Promise<DigestSafetyDeliveryCheck> {
  if (authored.status === "unavailable") {
    return authored.reason === LEGACY_UNBOUND_DIGEST_SAFETY_REASON
      ? { kind: "stale", reason: "legacy-unbound" }
      : { kind: "ok" };
  }
  const current = await loadActiveSafetyScoreIndex(db, signal);
  throwIfAborted(signal);
  if (current.kind !== "v9") return { kind: "unavailable", reason: current.reason };
  const { snapshot } = current;
  const identity = snapshot.safetyScoreIdentity;
  const stale = { kind: "stale", reason: "identity-mismatch" } as const;
  const exact = safetyScorePublicationIdentitiesMatch(authored.identity, identity);
  const capturedAt = generatedAt ?? authored.publishedAt;
  if (snapshot.updatedAt < authored.publishedAt || capturedAt > nowSec || nowSec - capturedAt >= DIGEST_DELIVERY_MAX_AGE_SEC
    || (!exact && (snapshot.updatedAt <= authored.publishedAt
      || !safetyScorePublicationIdentitiesAreComparable(authored.identity, identity)))) return stale;
  if (!acceptedSnapshotWithinBudget(snapshot, nowSec)) {
    return { kind: "unavailable", reason: STALE_DIGEST_SAFETY_REASON };
  }

  // Older outbox rows stored just the identity. Bind any recovered mentions
  // to the same immutable edition before admitting a newer generation.
  if (!exact && mentionedCoins == null && generatedAt != null) {
    const row = await db.prepare("SELECT input_data FROM daily_digest WHERE generated_at = ?")
      .bind(generatedAt).first<{ input_data: string }>();
    if (!row) return stale;
    const input: unknown = JSON.parse(row.input_data);
    const context = digestSafetyContextFromPersistedInput(input);
    if (context.status !== "available" || !safetyScorePublicationIdentitiesMatch(context.identity, authored.identity)) return stale;
    const extracted = extractAuthoredDigestSafetyCoins(input);
    if (!extracted.ok) return stale;
    mentionedCoins = extracted.coins;
  }
  // Never bypass identity checks across a newer generation when no coin-level
  // grade binding is available to verify unchanged ratings.
  if (!exact && (!mentionedCoins || mentionedCoins.length === 0)) return stale;
  for (const coin of mentionedCoins ?? []) {
    const matches = snapshot.cards.filter(({ id }) => coin.stablecoinId
      ? id === coin.stablecoinId
      : id === coin.symbol || WORKER_TRACKED_META_BY_ID.get(id)?.symbol === coin.symbol);
    // Legacy rows may name multiple issuers by one symbol. A new generation
    // must be unambiguous about the rating of every possible match.
    const unchanged = matches.filter((card) => card.grade === coin.grade
      && (coin.ratingStatus ? card.ratingStatus === coin.ratingStatus
        : coin.grade === "NR" ? card.ratingStatus !== "rated" : card.ratingStatus === "rated"));
    if (!unchanged.length || (!exact && unchanged.length !== matches.length)) return stale;
  }
  return { kind: "ok" };
}
