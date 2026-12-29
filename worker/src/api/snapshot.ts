import { logWorkerEvent, logWorkerEventArgs } from "../lib/structured-log";
import {
  PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES,
  isValidPublicSnapshotArchiveRow,
} from "@shared/lib/public-snapshot-archive";
import {
  inflateGzipBounded,
  readPublicSnapshotArchiveObject,
  type PublicSnapshotArchiveRow,
} from "../lib/public-snapshot-archive";
import { sha256Hex } from "../lib/hash";
/**
 * Public snapshot API handlers (ideas 12.6 + 11.14).
 *
 * Three URL shapes share a thin family of handlers backed by the
 * `public_snapshots` D1 table (written daily by snapshot-public-dataset):
 *
 *   GET /api/snapshots/index                                    — listing
 *   GET /api/snapshots/<YYYY-MM-DD>.json                        — full day
 *   GET /api/snapshot/<YYYY-MM-DD>/stablecoin/<id>              — projection
 *
 * Per-day payloads are stored gzipped in D1 and round-trip through
 * DecompressionStream before serving. The index uses the archive cache profile;
 * dated payload and per-coin projection responses are immutable.
 */
import { SNAPSHOT_DATE_PATTERN } from "@shared/lib/api-endpoints/paths";
import { SNAPSHOT_INDEX_LIMIT_QUERY } from "@shared/lib/api-endpoints/queries";
import { conditionalGetResponse, errorResponse, jsonResponse, scopeResponseEtag } from "../lib/api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { tryParseJson } from "../lib/json-parse";
import {
  SafetyScorePublicationIdentitySchema,
  type SafetyScorePublicationIdentity,
} from "@shared/types/safety-score-publication";
import { safetyScorePublicationIdentitiesMatch } from "@shared/lib/safety-score-publication";
import { isRecord } from "@shared/lib/type-guards";
import { Sha256Schema } from "@shared/types/safety-schema-primitives";
import {
  HistoricalReportCardsV9ResponseSchema,
  WitnessHistoricalReportCardsV9ResponseSchema,
  HistoricalTypedReportCardsV9ResponseSchema,
  HistoricalResolvedReportCardsV9ResponseSchema,
} from "@shared/types/report-cards-v9";
import { ReportCardsV9AcceptedResponseSchema } from "@shared/types/report-cards-v9-accepted";
import {
  PublicSnapshotEnvelopeSchema,
  type PublicSnapshotEnvelope,
} from "@shared/types/public-snapshot";

const IMMUTABLE_CACHE_CONTROL = "public, s-maxage=31536000, max-age=31536000, immutable";

interface PublicSnapshotIndexRow {
  snapshot_date: string;
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
}

interface PublicSnapshotRow {
  payload_gz: ArrayBuffer | Uint8Array | number[];
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
}

interface PublicSnapshotStoredRow extends PublicSnapshotRow {
  source?: "inline" | "archive";
  snapshot_date?: string;
  compressed_sha256?: string | null;
  compressed_byte_size?: number | null;
  object_key?: string | null;
  manifest_sha256?: string | null;
}

type LoadedSnapshot = {
  row: PublicSnapshotStoredRow;
  payload: string;
  envelope: PublicSnapshotEnvelope;
  identity: SafetyScorePublicationIdentity | null;
};

function toUint8Array(value: ArrayBuffer | Uint8Array | number[] | unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return null;
}

async function gunzipToString(bytes: Uint8Array): Promise<string> {
  const stream = new Response(Uint8Array.from(bytes)).body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

function safeParseMethodology(value: string): Record<string, string> | null {
  const parsed = tryParseJson(value, { onFailure: () => undefined });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return Object.fromEntries(
    Object.entries(parsed).filter(([, version]) => typeof version === "string"),
  ) as Record<string, string>;
}

function safeParseSafetyScoreIdentity(value: string): SafetyScorePublicationIdentity | null {
  const parsed = tryParseJson(value, { onFailure: () => undefined });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parseSafetyScoreIdentity((parsed as { safetyScoreIdentity?: unknown }).safetyScoreIdentity);
}

function parseSafetyScoreIdentity(value: unknown): SafetyScorePublicationIdentity | null {
  return SafetyScorePublicationIdentitySchema.safeParse(value).data ?? null;
}

type StoredSafetyValidation =
  | { kind: "identified"; identity: SafetyScorePublicationIdentity }
  | { kind: "legacy"; identity: null }
  | { kind: "error"; reason: string };

/**
 * The safety-score identity cutover snapshots. `public_snapshots` rows are
 * written `INSERT OR IGNORE` and the table has no DELETE anywhere in the worker
 * (verified 2026-08-09), so these three dates are a closed, immutable set — a
 * pinned allowlist rather than an open-ended window that any future date could
 * still fall into.
 */
const TRANSITIONAL_IDENTITY_DATES: ReadonlySet<string> = new Set([
  "2026-07-13",
  "2026-07-14",
  "2026-07-15",
]);
/** Last snapshot date that may legitimately carry no safety-score identity. */
const IDENTITY_CUTOVER_DATE = "2026-07-15";

function isValidScoreEntry(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.score === "number"
    && Number.isFinite(value.score)
    && typeof value.grade === "string"
    && value.grade.length > 0
  );
}

function validateLegacyReportCards(reportCards: Record<string, unknown>): string | null {
  if (!isRecord(reportCards.scores)) return "safety-score-cards-invalid";
  return Object.values(reportCards.scores).every(isValidScoreEntry)
    ? null
    : "safety-score-cards-invalid";
}

function validateV8ReportCards(
  reportCards: Record<string, unknown>,
  identity: Extract<SafetyScorePublicationIdentity, { model: "v8" }>,
): string | null {
  if (
    reportCards.methodologyVersion !== identity.methodologyVersion
    || reportCards.publicationGenerationId !== identity.publicationGenerationId
    || typeof reportCards.updatedAt !== "number"
    || !Number.isInteger(reportCards.updatedAt)
    || reportCards.updatedAt < 0
    || identity.publicationGenerationId
      !== `report-cards:${identity.methodologyVersion}:${reportCards.updatedAt}`
    || !isRecord(reportCards.scores)
    || !isRecord(reportCards.completeness)
  ) {
    return "safety-score-publication-invalid";
  }

  const completeness = reportCards.completeness;
  const notRatedIds = completeness.notRatedIds;
  if (
    completeness.generationId !== identity.publicationGenerationId
    || completeness.methodologyVersion !== identity.methodologyVersion
    || typeof completeness.expectedCount !== "number"
    || !Number.isInteger(completeness.expectedCount)
    || typeof completeness.scoredCount !== "number"
    || !Number.isInteger(completeness.scoredCount)
    || typeof completeness.notRatedCount !== "number"
    || !Number.isInteger(completeness.notRatedCount)
    || !Array.isArray(notRatedIds)
    || !notRatedIds.every((id): id is string => typeof id === "string")
  ) {
    return "safety-score-completeness-invalid";
  }

  const scoreIds = Object.keys(reportCards.scores);
  const scoreIdSet = new Set(scoreIds);
  const notRatedIdSet = new Set(notRatedIds);
  const publishedIds = [...scoreIds, ...notRatedIds];
  if (
    scoreIdSet.size !== scoreIds.length
    || notRatedIdSet.size !== notRatedIds.length
    || scoreIds.some((id) => notRatedIdSet.has(id))
    || !Object.values(reportCards.scores).every(isValidScoreEntry)
    || completeness.scoredCount !== scoreIds.length
    || completeness.notRatedCount !== notRatedIds.length
    || completeness.expectedCount !== scoreIds.length + notRatedIds.length
    || new Set(publishedIds).size !== completeness.expectedCount
  ) {
    return "safety-score-completeness-mismatch";
  }
  return null;
}

/**
 * Report wire 4/5/6 were live before the first archive-only report7 contract.
 * `public_snapshots` is immutable, so these rows are validated against what
 * they recorded — envelope, identity and per-card grade — instead of being
 * re-read through the current scoring model or reported as corrupted.
 */
const ARCHIVED_LEGACY_REPORT_SCHEMA_VERSIONS = new Set([4, 5, 6]);

function validateArchivedLegacyReportCards(
  reportCards: Record<string, unknown>,
  identity: Extract<SafetyScorePublicationIdentity, { model: "v9" }>,
): string | null {
  if (
    typeof reportCards.schemaVersion !== "number"
    || !ARCHIVED_LEGACY_REPORT_SCHEMA_VERSIONS.has(reportCards.schemaVersion)
    || reportCards.model !== "v9"
    || (reportCards.lifecycle !== "active" && reportCards.lifecycle !== "shadow")
    || !isRecord(reportCards.methodology)
    || reportCards.methodology.version !== identity.methodologyVersion
    || !isRecord(reportCards.methodology.policy)
    || reportCards.methodology.policy.id !== identity.policyId
    || reportCards.methodology.policy.semanticDigest !== identity.policyDigest
  ) {
    return "safety-score-publication-invalid";
  }
  const archivedIdentity = parseSafetyScoreIdentity(reportCards.safetyScoreIdentity);
  if (archivedIdentity === null || !safetyScorePublicationIdentitiesMatch(identity, archivedIdentity)) {
    return "safety-score-identity-mismatch";
  }
  const source = isRecord(reportCards.source) ? reportCards.source : null;
  if (
    source === null
    || typeof source.candidateId !== "string"
    || source.candidateId.length === 0
    || !Sha256Schema.safeParse(source.factSetDigest).success
    || !Sha256Schema.safeParse(source.resultDigest).success
    || !isRecord(reportCards.dependencyGraph)
    || !Array.isArray(reportCards.dependencyGraph.edges)
  ) {
    return "safety-score-publication-invalid";
  }
  if (
    typeof reportCards.asOfSec !== "number"
    || !Number.isInteger(reportCards.asOfSec)
    || reportCards.asOfSec < 0
    || typeof reportCards.updatedAt !== "number"
    || !Number.isInteger(reportCards.updatedAt)
    || reportCards.updatedAt < reportCards.asOfSec
  ) {
    return "safety-score-publication-invalid";
  }
  // A not-rated coin was archived with a null score and grade "NR"; every
  // other card must carry a finite score.
  const isValidArchivedCard = (
    value: unknown,
  ): value is { id: string; score: number | null; grade: string } =>
    isRecord(value) && typeof value.id === "string" && value.id.length > 0
    && (isValidScoreEntry(value) || (value.score === null && value.grade === "NR"));
  const cards = Array.isArray(reportCards.cards) ? reportCards.cards : null;
  if (!cards || !cards.every(isValidArchivedCard)) {
    return "safety-score-cards-invalid";
  }
  const cardIds = cards.map((card) => card.id);
  const completeness = isRecord(reportCards.completeness) ? reportCards.completeness : null;
  const listedNotRatedIds: unknown = completeness?.notRatedIds;
  if (
    completeness === null
    || completeness.expectedCount !== cardIds.length
    || !Array.isArray(listedNotRatedIds)
    || !listedNotRatedIds.every((id): id is string => typeof id === "string")
  ) {
    return "safety-score-completeness-invalid";
  }
  const notRatedIds = cards.filter((card) => card.grade === "NR").map((card) => card.id);
  if (
    new Set(cardIds).size !== cardIds.length
    || [...cardIds].sort().some((id, index) => id !== cardIds[index])
    || new Set(listedNotRatedIds).size !== listedNotRatedIds.length
    || notRatedIds.length !== listedNotRatedIds.length
    || notRatedIds.some((id) => !listedNotRatedIds.includes(id))
  ) {
    return "safety-score-completeness-mismatch";
  }
  return null;
}

function validateV9ReportCards(
  reportCards: Record<string, unknown>,
  identity: Extract<SafetyScorePublicationIdentity, { model: "v9" }>,
): string | null {
  if (ARCHIVED_LEGACY_REPORT_SCHEMA_VERSIONS.has(Number(reportCards.schemaVersion))) {
    return validateArchivedLegacyReportCards(reportCards, identity);
  }
  // Pre-9.15 report-v5 snapshots retained this now-removed nullable digest.
  // Validate that exact historical field, then validate a copy against the live
  // contract. Serving still uses the original immutable bytes and card objects.
  let validationInput = reportCards;
  const version = identity.methodologyVersion;
  if (/^9\.\d{1,2}$/.test(version) && Number(version) < 9.15 && Array.isArray(reportCards.cards)) {
    const cards = [];
    for (const card of reportCards.cards) {
      if (isRecord(card) && Object.prototype.hasOwnProperty.call(card, "stressStateDigest")) {
        if (!Sha256Schema.nullable().safeParse(card.stressStateDigest).success) {
          return "safety-score-publication-invalid";
        }
        const { stressStateDigest: _legacyDigest, ...currentCard } = card;
        cards.push(currentCard);
      } else {
        cards.push(card);
      }
    }
    validationInput = { ...reportCards, cards };
  }
  // Report7/breakdown6 predates typed route identity (10.11), and before
  // 10.10 its responsibility summaries counted witnesses, not obligations.
  // Select the recorded contract; never mutate stored bytes or use live-only
  // fields to manufacture historical identity.
  const historicalMinor = /^10\.(\d{2})$/.exec(version)?.[1];
  const minor = historicalMinor === undefined ? null : Number(historicalMinor);
  // Report8 spanned two card contracts: typed inline-control cards through
  // 10.28 and resolved cards from 10.29 until the report9 cutover. Both are
  // archive-only; anything else must satisfy the live contract.
  const historicalSchema = reportCards.schemaVersion === 7 && minor !== null && minor <= 10
    ? minor < 10 ? WitnessHistoricalReportCardsV9ResponseSchema : HistoricalReportCardsV9ResponseSchema
    : reportCards.schemaVersion === 8 && minor !== null && minor >= 11 && minor <= 28
      ? HistoricalTypedReportCardsV9ResponseSchema
      // From 10.29 on, report8 rows carry resolved cards regardless of the
      // methodology version, so every archived report8 row resolves through the
      // historical schema instead of the live report9 contract. Anything else —
      // the live report9 emission and a retained pre-cutover report8 cache — is
      // admitted by the accepted 8|9 union, so a rollback Worker still serves.
      : reportCards.schemaVersion === 8 && minor !== null && minor >= 29
        ? HistoricalResolvedReportCardsV9ResponseSchema
        : ReportCardsV9AcceptedResponseSchema;
  const parsed = historicalSchema.safeParse(validationInput);
  if (!parsed.success) {
    return "safety-score-publication-invalid";
  }
  if (!safetyScorePublicationIdentitiesMatch(identity, parsed.data.safetyScoreIdentity)) {
    return "safety-score-identity-mismatch";
  }
  return null;
}

function validateReportCardsForIdentity(
  reportCards: Record<string, unknown>,
  identity: SafetyScorePublicationIdentity,
): string | null {
  return identity.model === "v9"
    ? validateV9ReportCards(reportCards, identity)
    : validateV8ReportCards(reportCards, identity);
}

function isTransitionalIdentityDate(date: string): boolean {
  return TRANSITIONAL_IDENTITY_DATES.has(date);
}

function validateStoredSafetyPublication(
  row: PublicSnapshotRow,
  envelope: PublicSnapshotEnvelope,
  date: string,
): StoredSafetyValidation {
  const metadata = tryParseJson(row.methodology_versions, { onFailure: () => undefined });
  const metadataRecord = isRecord(metadata) ? metadata : null;
  const reportCards = isRecord(envelope.reportCards) ? envelope.reportCards : null;
  const stablecoinIds = Array.isArray(envelope.stablecoins)
    && envelope.stablecoins.every((coin) => isRecord(coin) && typeof coin.id === "string")
    ? envelope.stablecoins.map((coin) => coin.id)
    : null;

  if (
    metadataRecord === null
    || !isRecord(envelope.methodologyVersions)
    || reportCards === null
    || stablecoinIds === null
    || new Set(stablecoinIds).size !== stablecoinIds.length
    || envelope.snapshotDate !== date
  ) {
    return { kind: "error", reason: "snapshot-envelope-invalid" };
  }

  const metadataHasIdentity = Object.prototype.hasOwnProperty.call(metadataRecord, "safetyScoreIdentity");
  const envelopeHasIdentity = Object.prototype.hasOwnProperty.call(envelope, "safetyScoreIdentity");
  const reportCardsHasIdentity = Object.prototype.hasOwnProperty.call(reportCards, "safetyScoreIdentity");
  const identityValues = [
    ...(metadataHasIdentity ? [metadataRecord.safetyScoreIdentity] : []),
    ...(envelopeHasIdentity ? [envelope.safetyScoreIdentity] : []),
    ...(reportCardsHasIdentity ? [reportCards.safetyScoreIdentity] : []),
  ];

  if (!metadataHasIdentity && !envelopeHasIdentity && !reportCardsHasIdentity) {
    if (date > IDENTITY_CUTOVER_DATE) {
      return { kind: "error", reason: "safety-score-identity-missing" };
    }
    const legacyError = validateLegacyReportCards(reportCards);
    return legacyError === null
      ? { kind: "legacy", identity: null }
      : { kind: "error", reason: legacyError };
  }
  if (!metadataHasIdentity || !envelopeHasIdentity || !reportCardsHasIdentity) {
    if (!isTransitionalIdentityDate(date)) {
      return { kind: "error", reason: "safety-score-identity-incomplete" };
    }
    const transitionalIdentities = identityValues.map(parseSafetyScoreIdentity);
    if (
      transitionalIdentities.some((identity) => identity === null)
      || transitionalIdentities.some(
        (identity) => !safetyScorePublicationIdentitiesMatch(
          transitionalIdentities[0]!,
          identity!,
        ),
      )
    ) {
      return { kind: "error", reason: "safety-score-identity-invalid" };
    }
    const transitionalIdentity = transitionalIdentities[0]!;
    const transitionalError = reportCardsHasIdentity
      ? validateReportCardsForIdentity(reportCards, transitionalIdentity)
      : validateLegacyReportCards(reportCards);
    return transitionalError === null
      ? { kind: "legacy", identity: null }
      : { kind: "error", reason: transitionalError };
  }

  const metadataIdentity = parseSafetyScoreIdentity(metadataRecord.safetyScoreIdentity);
  const envelopeIdentity = parseSafetyScoreIdentity(envelope.safetyScoreIdentity);
  const reportCardsIdentity = parseSafetyScoreIdentity(reportCards.safetyScoreIdentity);
  if (!metadataIdentity || !envelopeIdentity || !reportCardsIdentity) {
    return { kind: "error", reason: "safety-score-identity-invalid" };
  }
  if (
    !safetyScorePublicationIdentitiesMatch(metadataIdentity, envelopeIdentity)
    || !safetyScorePublicationIdentitiesMatch(envelopeIdentity, reportCardsIdentity)
  ) {
    return { kind: "error", reason: "safety-score-identity-mismatch" };
  }
  if (
    envelope.methodologyVersions.reportCard !== envelopeIdentity.methodologyVersion
    || metadataRecord.reportCard !== envelopeIdentity.methodologyVersion
  ) {
    return { kind: "error", reason: "safety-score-methodology-mismatch" };
  }
  const publicationError = validateReportCardsForIdentity(
    reportCards,
    envelopeIdentity,
  );
  if (publicationError !== null) {
    return { kind: "error", reason: publicationError };
  }

  return { kind: "identified", identity: envelopeIdentity };
}

type ParsedSnapshotPayload =
  | { ok: true; payload: string; envelope: PublicSnapshotEnvelope; identity: SafetyScorePublicationIdentity | null }
  | { ok: false; kind: "payload" | "safety"; reason: string };

function parseSnapshotPayload(
  row: PublicSnapshotRow,
  payload: string,
  date: string,
): ParsedSnapshotPayload {
  let envelope: PublicSnapshotEnvelope;
  try {
    const parsed = tryParseJson(payload, { onFailure: () => undefined });
    envelope = PublicSnapshotEnvelopeSchema.parse(parsed);
  } catch {
    return { ok: false, kind: "payload", reason: "snapshot-envelope-invalid" };
  }

  const safetyValidation = validateStoredSafetyPublication(row, envelope, date);
  if (safetyValidation.kind === "error") {
    return { ok: false, kind: "safety", reason: safetyValidation.reason };
  }
  return { ok: true, payload, envelope, identity: safetyValidation.identity };
}

function isArchiveSnapshotRow(row: PublicSnapshotStoredRow): row is PublicSnapshotArchiveRow & PublicSnapshotStoredRow {
  return row.source === "archive" || (row.source == null && typeof row.object_key === "string");
}

function snapshotArchiveUnavailableResponse(reason: string): Response {
  return jsonResponse(
    { error: "Snapshot archive unavailable", reason },
    { status: 503, noStore: true, headers: { "X-Snapshot-Archive-Reason": reason } },
  );
}

async function loadSnapshotRow(db: D1Database, date: string): Promise<PublicSnapshotStoredRow | null> {
  return db
    .prepare(
      `SELECT /* pharos:snapshot:read-row */
              source, snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at,
              compressed_sha256, compressed_byte_size, object_key, manifest_sha256
         FROM (
           SELECT 'inline' AS source, 1 AS source_priority,
                  snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at,
                  NULL AS compressed_sha256, NULL AS compressed_byte_size, NULL AS object_key,
                  NULL AS manifest_sha256
             FROM public_snapshots
            WHERE snapshot_date = ?
           UNION ALL
           SELECT 'archive' AS source, 0 AS source_priority,
                  snapshot_date, NULL AS payload_gz, methodology_versions, content_hash, byte_size, created_at,
                  compressed_sha256, compressed_byte_size, object_key, manifest_sha256
             FROM public_snapshot_archive
            WHERE snapshot_date = ?
         )
        ORDER BY source_priority
        LIMIT 1`,
    )
    .bind(date, date)
    .first<PublicSnapshotStoredRow>();
}

async function loadInlineSnapshotRow(db: D1Database, date: string): Promise<PublicSnapshotStoredRow | null> {
  return db
    .prepare(
      `SELECT /* pharos:snapshot:read-inline-fallback */
              'inline' AS source, snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at
         FROM public_snapshots
        WHERE snapshot_date = ?`,
    )
    .bind(date)
    .first<PublicSnapshotStoredRow>();
}

async function verifyInlineFallback(
  archiveRow: PublicSnapshotArchiveRow & PublicSnapshotStoredRow,
  inlineRow: PublicSnapshotStoredRow,
  date: string,
): Promise<LoadedSnapshot | null> {
  if (
    inlineRow.snapshot_date !== date
    || archiveRow.snapshot_date !== date
    || inlineRow.methodology_versions !== archiveRow.methodology_versions
    || inlineRow.content_hash !== archiveRow.content_hash
    || inlineRow.byte_size !== archiveRow.byte_size
    || inlineRow.created_at !== archiveRow.created_at
  ) {
    return null;
  }
  const bytes = toUint8Array(inlineRow.payload_gz);
  if (!bytes) return null;
  const inflated = await inflateGzipBounded(
    bytes,
    Math.min(inlineRow.byte_size, PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES),
  );
  if (!inflated || inflated.byteLength !== inlineRow.byte_size) return null;
  if (await sha256Hex(inflated) !== inlineRow.content_hash) return null;
  const parsed = parseSnapshotPayload(inlineRow, new TextDecoder().decode(inflated), date);
  if (!parsed.ok) return null;
  return { row: inlineRow, ...parsed };
}

async function loadInlineSnapshotData(
  row: PublicSnapshotStoredRow,
  date: string,
  checkNotModified?: (contentHash: string) => Response | null,
): Promise<LoadedSnapshot | Response> {
  const bytes = toUint8Array(row.payload_gz);
  if (!bytes) {
    return errorResponse(500, "Snapshot payload unreadable");
  }
  const unchanged = checkNotModified?.(row.content_hash);
  if (unchanged) return unchanged;
  let payload: string;
  try {
    payload = await gunzipToString(bytes);
  } catch (err) {
    logWorkerEventArgs("api", "error", `[snapshot] decompress/parse failed for ${date}:`, err);
    return errorResponse(500, "Snapshot payload corrupted");
  }
  const parsed = parseSnapshotPayload(row, payload, date);
  if (!parsed.ok) {
    if (parsed.kind === "payload") {
      logWorkerEventArgs("api", "error", `[snapshot] decompress/parse failed for ${date}: ${parsed.reason}`);
      return errorResponse(500, "Snapshot payload corrupted");
    }
    logWorkerEventArgs("api", "error", `[snapshot] safety identity validation failed for ${date}: ${parsed.reason}`);
    return errorResponse(500, "Snapshot safety identity corrupted");
  }
  return { row, ...parsed };
}

async function loadSnapshotData(
  db: D1Database,
  date: string,
  archiveBucket?: R2Bucket,
  signal?: AbortSignal,
  checkNotModified?: (contentHash: string) => Response | null,
): Promise<LoadedSnapshot | Response> {
  if (!SNAPSHOT_DATE_PATTERN.test(date)) {
    return errorResponse(400, "Invalid snapshot date — expected YYYY-MM-DD");
  }

  const row = await loadSnapshotRow(db, date);
  if (!row) {
    return errorResponse(404, "No snapshot for this date");
  }

  if (!isArchiveSnapshotRow(row)) {
    return loadInlineSnapshotData(row, date, checkNotModified);
  }

  const archiveRow = row as PublicSnapshotArchiveRow & PublicSnapshotStoredRow;
  let failureReason: "snapshot-archive-missing" | "snapshot-archive-timeout" | "snapshot-archive-integrity";
  if (!archiveBucket) {
    failureReason = "snapshot-archive-missing";
  } else if (!isValidPublicSnapshotArchiveRow(archiveRow)) {
    failureReason = "snapshot-archive-integrity";
  } else {
    const result = await readPublicSnapshotArchiveObject(archiveBucket, archiveRow, signal);
    if (result.ok) {
      const parsed = parseSnapshotPayload(
        row,
        new TextDecoder().decode(result.inflated),
        date,
      );
      if (parsed.ok) {
        return { row, ...parsed };
      }
      failureReason = "snapshot-archive-integrity";
    } else {
      failureReason = result.reason;
    }
  }

  // Overlap soak: fall back only to an inline row that independently verifies
  // against the same immutable metadata and content hash.
  const inlineRow = await loadInlineSnapshotRow(db, date);
  if (inlineRow) {
    const fallback = await verifyInlineFallback(archiveRow, inlineRow, date);
    if (fallback) {
      logWorkerEvent({
        scope: "api",
        level: "warn",
        event: "public_snapshot_archive_fallback",
        route: "snapshots",
        message: "Public snapshot archive read failed; serving verified inline copy",
        metadata: { snapshotDate: date, reason: failureReason, fallback: "inline" },
      });
      return fallback;
    }
  }

  logWorkerEvent({
    scope: "api",
    level: "error",
    event: "public_snapshot_archive_unavailable",
    route: "snapshots",
    message: "Public snapshot archive and verified inline copy unavailable",
    metadata: { snapshotDate: date, reason: failureReason, inlinePresent: inlineRow != null },
  });
  return snapshotArchiveUnavailableResponse(failureReason);
}

export const handleSnapshotsIndex = async (
  db: D1Database,
  url = new URL("https://api.pharos.watch/api/snapshots/index"),
): Promise<Response> => {
  const cursor = url.searchParams.get("cursor");
  if (cursor != null && !SNAPSHOT_DATE_PATTERN.test(cursor)) {
    return errorResponse(400, "Invalid cursor — expected YYYY-MM-DD");
  }
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit == null ? SNAPSHOT_INDEX_LIMIT_QUERY.default : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < SNAPSHOT_INDEX_LIMIT_QUERY.min || limit > SNAPSHOT_INDEX_LIMIT_QUERY.max) {
    return errorResponse(400, `Invalid limit — expected an integer from ${SNAPSHOT_INDEX_LIMIT_QUERY.min} to ${SNAPSHOT_INDEX_LIMIT_QUERY.max}`);
  }

  const statement = cursor == null
    ? db.prepare(
        `WITH bounds(page_limit) AS (SELECT ?)
         SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
           FROM (
             SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
               FROM public_snapshots
              ORDER BY snapshot_date DESC
              LIMIT (SELECT page_limit FROM bounds)
           )
         UNION
         SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
           FROM (
             SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
               FROM public_snapshot_archive
              ORDER BY snapshot_date DESC
              LIMIT (SELECT page_limit FROM bounds)
           )
          ORDER BY snapshot_date DESC
          LIMIT (SELECT page_limit FROM bounds)`,
      ).bind(limit + 1)
    : db.prepare(
        `WITH bounds(cursor, page_limit) AS (SELECT ?, ?)
         SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
           FROM (
             SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
               FROM public_snapshots
              WHERE snapshot_date < (SELECT cursor FROM bounds)
              ORDER BY snapshot_date DESC
              LIMIT (SELECT page_limit FROM bounds)
           )
         UNION
         SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
           FROM (
             SELECT snapshot_date, methodology_versions, content_hash, byte_size, created_at
               FROM public_snapshot_archive
              WHERE snapshot_date < (SELECT cursor FROM bounds)
              ORDER BY snapshot_date DESC
              LIMIT (SELECT page_limit FROM bounds)
           )
          ORDER BY snapshot_date DESC
          LIMIT (SELECT page_limit FROM bounds)`,
      ).bind(cursor, limit + 1);
  const result = await statement.all<PublicSnapshotIndexRow>();
  const rows = result.results ?? [];
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const snapshots = pageRows.map((row) => ({
    snapshotDate: row.snapshot_date,
    methodologyVersions: safeParseMethodology(row.methodology_versions),
    safetyScoreIdentity: safeParseSafetyScoreIdentity(row.methodology_versions),
    contentHash: row.content_hash,
    byteSize: row.byte_size,
    createdAt: row.created_at,
  }));

  return jsonResponse({
    snapshots,
    pagination: {
      limit,
      hasMore,
      nextCursor: hasMore ? pageRows[pageRows.length - 1]?.snapshot_date ?? null : null,
    },
  }, { headers: { "Cache-Control": CACHE_PROFILES.archive } });
};

interface SnapshotCondition {
  request: Request;
  representationUrl?: string;
}

function snapshotNotModified(condition: SnapshotCondition | undefined, etag: string, coin = false): Response | null {
  if (!condition?.representationUrl) return null;
  const tags = condition.request.headers.get("If-None-Match");
  // A wildcard alone cannot establish that the coin exists in this archive.
  if (!tags || (coin && tags.includes("*"))) return null;
  const probe = new Response(null, { headers: {
    "Content-Type": "application/json",
    "Cache-Control": IMMUTABLE_CACHE_CONTROL, ETag: etag,
  } });
  const response = conditionalGetResponse(condition.request, scopeResponseEtag(probe, condition.representationUrl, true));
  return response.status === 304 ? response : null;
}

export const handleSnapshotDay = async (
  db: D1Database,
  date: string,
  condition?: SnapshotCondition,
  archiveBucket?: R2Bucket,
  signal?: AbortSignal,
): Promise<Response> => {
  const checkNotModified = (contentHash: string) => snapshotNotModified(condition, `"${contentHash}"`);
  const loaded = await loadSnapshotData(db, date, archiveBucket, signal, checkNotModified);
  if (loaded instanceof Response) return loaded;
  const etag = `"${loaded.row.content_hash}"`;
  const unchanged = snapshotNotModified(condition, etag);
  if (unchanged) return unchanged;

  return new Response(loaded.payload, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      ETag: etag,
    },
  });
};

export const handleSnapshotCoin = async (
  db: D1Database,
  date: string,
  stablecoinId: string,
  condition?: SnapshotCondition,
  archiveBucket?: R2Bucket,
  signal?: AbortSignal,
): Promise<Response> => {
  const checkNotModified = (contentHash: string) => snapshotNotModified(condition, `"${contentHash}-${stablecoinId}"`, true);
  const loaded = await loadSnapshotData(db, date, archiveBucket, signal, checkNotModified);
  if (loaded instanceof Response) return loaded;
  const etag = `"${loaded.row.content_hash}-${stablecoinId}"`;
  const unchanged = snapshotNotModified(condition, etag, true);
  if (unchanged) return unchanged;

  const { envelope, identity: safetyScoreIdentity } = loaded;

  const stablecoin = (envelope.stablecoins ?? []).find((coin) => coin.id === stablecoinId);
  if (!stablecoin) {
    return errorResponse(404, "Stablecoin not present in this snapshot");
  }

  const reportCards = isRecord(envelope.reportCards) ? envelope.reportCards : null;
  let reportCard: unknown = null;
  if (reportCards && safetyScoreIdentity?.model === "v9" && Array.isArray(reportCards.cards)) {
    reportCard = reportCards.cards.find(
      (card): card is Record<string, unknown> => isRecord(card) && card.id === stablecoinId,
    ) ?? null;
  } else if (reportCards && isRecord(reportCards.scores)) {
    reportCard = reportCards.scores[stablecoinId] ?? null;
  }

  const dews = (envelope.dews ?? []).find((row) => row.stablecoinId === stablecoinId) ?? null;
  const liquidity = (envelope.liquidity ?? []).find((row) => row.stablecoinId === stablecoinId) ?? null;

  const projected = {
    snapshotDate: envelope.snapshotDate ?? date,
    stablecoinId,
    generatedAt: envelope.generatedAt ?? loaded.row.created_at,
    methodologyVersions: envelope.methodologyVersions ?? safeParseMethodology(loaded.row.methodology_versions),
    safetyScoreIdentity,
    stablecoin,
    scores: {
      reportCard,
      psi: envelope.psi ?? null,
      dews,
      liquidity,
    },
  };

  return jsonResponse(projected, {
    headers: {
      "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      ETag: etag,
    },
  });
};
