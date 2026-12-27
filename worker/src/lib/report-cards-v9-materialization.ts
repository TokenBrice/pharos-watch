import { readV9MaterializationState, V9_PUBLIC_MATERIALIZATION_CENSUS_SQL, V9_SITE_DIGESTS_SQL } from "./v9-slot-window";
import { SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES } from "@shared/lib/safety-score-v9-publication-limits";
import { createHash } from "node:crypto";
import { Buffer as NodeBuffer } from "node:buffer";
import { stableJsonStringifyChunksV1, stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { safetyScorePublicationIdentitiesMatch } from "@shared/lib/safety-score-publication";
import {
  V9PublicReadableRepresentationManifestSchema, V9PublicRepresentationManifestSchema,
  V9_PUBLIC_FRAGMENT_MAX_BYTES,
  V9_PUBLIC_REPRESENTATION_MAX_BYTES, V9_SITE_MATERIALIZATIONS_MAX_BYTES,
  V9_PUBLIC_REPRESENTATION_MAX_FRAGMENTS,
  V9_PUBLIC_READABLE_REPRESENTATION_VERSIONS,
  V9_PUBLIC_REPRESENTATION_VERSION, V9_PUBLIC_READ_GRACE_SEC,
  V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
  type V9PublicRepresentationManifest,
} from "@shared/types/report-cards-v9-materialization";
import { SafetyScoreV9ResolvedCurrentCardSchema, type SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { buildReportCardsV9DependencyGraph, ReportCardsV9DependencyGraphSchema, type V9PublicationHealth } from "@shared/types/report-cards-v9";
import { resolveV9PublicWitnessTexts } from "@shared/types/safety-score-v9-public-witness-texts";
import { projectKeyedExitBreakdown, projectSafetyScoreV9PublicationForMaterialization } from "./report-cards-v9-projection";
import { SafetyScoreV9StorageMetadataSchema, publicationIdentityFromStorageEnvelope, type SafetyScoreV9AdmittedPublication } from "./safety-score-v9/publication-codec";
import { SAFETY_SCORE_V9_CACHE_KEYS, parseSafetyScoreV9PublicationHealthCache, resolveSafetyScoreV9EffectivePublicationHealth } from "./safety-score-v9/publication-health";
import { D1_MAX_BOUND_PARAMETERS, executeAtomicBatch, prepareMultiRowInsertStatements } from "./db";
import { D1_BATCH_SIZE } from "./constants";
import { sha256HexFromUtf8Chunks } from "./hash";
import { projectV9Table, projectV9Detail, projectV9DetailNeighborhoodCard } from "@shared/lib/report-cards-v9-projections";
import type { ReportCardsV9ProjectionSource, ReportCardsV9TableResponse, ReportCardsV9DetailResponse } from "@shared/types/report-cards-v9-projections";
import { loadActiveSafetyScoreIndex } from "./safety-score-index";
import { throwIfAborted } from "./abort";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
export { V9_PUBLIC_MATERIALIZATION_CACHE_KEY } from "@shared/types/report-cards-v9-materialization";

// Correct the ambient Workers Buffer declaration; nodejs_compat supplies the native constructor.
const Buffer = NodeBuffer as BufferConstructor;

interface V9PublicMaterializationFragment {
  body: string;
  bytes: number;
  sha256: string;
}

export interface V9PublicMaterialization {
  manifest: V9PublicRepresentationManifest;
  fragments: Generator<V9PublicMaterializationFragment, V9PublicRepresentationManifest>;
}

export interface V9StagedPublicMaterialization {
  manifest: V9PublicRepresentationManifest;
  siteCount: number;
  siteDigests: Record<string, string>;
  replacement: boolean;
}

export class V9PublicMaterializationUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Canonical Safety Score V9 representation unavailable: ${reason}`);
  }
}
const unavailable = (reason: string): never => { throw new V9PublicMaterializationUnavailableError(reason); };
const V9_PUBLIC_MATERIALIZATION_LAG_BUDGET_SEC = CRON_SCHEDULE_CADENCES.v9PublicationOffset.intervalSec;
// Read budget only: staging retains its independent four-fragment write envelope.
const V9_PUBLIC_FRAGMENT_READ_MAX_BYTES = 4 * 1024 * 1024;

/** Admit the cohort once, then expand/serialize only one bounded fragment at a time. */
function* buildV9PublicMaterializations(
  publication: SafetyScoreV9AdmittedPublication,
  health: V9PublicationHealth,
  payloadSha256: string,
): Generator<V9PublicMaterialization> {
  const snapshot = projectSafetyScoreV9PublicationForMaterialization(publication, health);
  yield buildMaterialization(snapshot, publication, payloadSha256);
  const table = projectV9Table(snapshot);
  let siteBytes = 0;
  const boundedSite = (artifact: V9PublicMaterialization) => {
    siteBytes += artifact.manifest.bytes;
    if (siteBytes > V9_SITE_MATERIALIZATIONS_MAX_BYTES) throw new Error("v9-site-materializations-oversized");
    return artifact;
  };
  yield boundedSite(buildMaterialization(table, publication, payloadSha256));
  // Common-mode neighborhoods can span the cohort; project their small rows once.
  const neighborhoodCards = snapshot.cards.map(projectV9DetailNeighborhoodCard);
  for (const card of snapshot.cards) {
    yield boundedSite(buildMaterialization(projectV9Detail(snapshot, card.id, table.dependencyGraph, neighborhoodCards), publication, payloadSha256));
  }
}

/**
 * Generate one artifact at a time, but coalesce its rows with consecutive small
 * representations. Per-representation IO makes the cohort exceed the lane
 * deadline. Bound each serial write to the old four-fragment byte envelope,
 * including manifests, other bindings and SQL, without retaining all details.
 * Only the final canonical-pointer transaction makes staged rows readable.
 */
export async function stageV9PublicMaterialization(
  db: D1Database,
  publication: SafetyScoreV9AdmittedPublication,
  health: V9PublicationHealth,
  payloadSha256: string,
  signal?: AbortSignal,
  work?: V9PublicMaterializationWork,
): Promise<V9StagedPublicMaterialization> {
  let manifest: V9PublicRepresentationManifest | undefined;
  const siteDigests: Record<string, string> = {};
  let replacement = false;
  const groups = [
    { sql: `INSERT OR IGNORE INTO safety_score_public_manifests
      (generation_id, projection_version, payload_sha256, manifest, created_at, retired_at)`, columns: 6, rows: [] as (string | number)[][] },
    { sql: `INSERT OR IGNORE INTO safety_score_public_fragments
      (generation_id, projection_version, payload_sha256, ordinal, body)`, columns: 5, rows: [] as (string | number)[][] },
    { sql: `INSERT OR IGNORE INTO safety_score_site_manifests
      (generation_id, projection_version, payload_sha256, representation_key, manifest, created_at, retired_at)`, columns: 7, rows: [] as (string | number)[][] },
    { sql: `INSERT OR IGNORE INTO safety_score_site_fragments
      (generation_id, projection_version, payload_sha256, representation_key, ordinal, body)`, columns: 6, rows: [] as (string | number)[][] },
  ];
  const maxBatchBytes = 4 * V9_PUBLIC_FRAGMENT_MAX_BYTES;
  let batchBytes = 0;
  let statementCount = 0;
  const flush = async () => {
    throwIfAborted(signal);
    if (statementCount === 0) return;
    await executeAtomicBatch(db, groups.flatMap(group =>
      prepareMultiRowInsertStatements(db, group.sql, group.rows)), { signal });
    if (work) {
      work.stageFlushes = (work.stageFlushes ?? 0) + 1;
      work.stagedBytes = (work.stagedBytes ?? 0) + batchBytes;
    }
    for (const group of groups) group.rows.length = 0;
    batchBytes = 0;
    statementCount = 0;
  };
  const appendRow = async (group: typeof groups[number], row: (string | number)[], bodyBytes?: number) => {
    const rowsPerStatement = Math.floor(D1_MAX_BOUND_PARAMETERS / group.columns);
    // Fragment byte lengths were already authenticated by the materializer;
    // do not allocate/encode their bodies a second time just to budget IO.
    const bindingBytes = row.reduce<number>((bytes, value, index) => bytes +
      (bodyBytes !== undefined && index === row.length - 1 ? bodyBytes
        : typeof value === "string" ? Buffer.byteLength(value, "utf8") : 8), 0);
    const newStatementBytes = Buffer.byteLength(group.sql, "utf8") + " VALUES ".length + 3 * group.columns;
    const continuedStatementBytes = 2 + 3 * group.columns;
    if (bindingBytes + newStatementBytes > maxBatchBytes) throw new Error("v9-materialization-staging-row-oversized");
    let startsStatement = group.rows.length % rowsPerStatement === 0;
    let sqlBytes = startsStatement ? newStatementBytes : continuedStatementBytes;
    if (batchBytes + bindingBytes + sqlBytes > maxBatchBytes ||
        statementCount + Number(startsStatement) > D1_BATCH_SIZE) {
      await flush();
      startsStatement = true;
      sqlBytes = newStatementBytes;
    }
    group.rows.push(row);
    batchBytes += bindingBytes + sqlBytes;
    statementCount += Number(startsStatement);
  };
  for (const artifact of buildV9PublicMaterializations(publication, health, payloadSha256)) {
    throwIfAborted(signal);
    const m = artifact.manifest;
    const key = m.representationKey;
    const identity: (string | number)[] = [m.safetyScoreIdentity.publicationGenerationId, m.version, m.payloadSha256];
    if (key === undefined) {
      // A selected row may itself be damaged. Stage repairs under a private
      // negative version so neither pass modifies anything visible to readers.
      const results = await executeAtomicBatch(db, [
        db.prepare(`DELETE FROM safety_score_public_manifests WHERE generation_id = ?
          AND projection_version IN (?, -?) AND payload_sha256 = ? AND retired_at IS NOT NULL`)
          .bind(identity[0], m.version, m.version, m.payloadSha256),
        db.prepare(`DELETE FROM safety_score_site_manifests WHERE generation_id = ?
          AND projection_version IN (?, -?) AND payload_sha256 = ? AND retired_at IS NOT NULL`)
          .bind(identity[0], m.version, m.version, m.payloadSha256),
        db.prepare(`SELECT 1 FROM safety_score_public_manifests WHERE generation_id = ?
            AND projection_version = ? AND payload_sha256 = ?
          UNION ALL SELECT 1 FROM safety_score_site_manifests WHERE generation_id = ?
            AND projection_version = ? AND payload_sha256 = ? LIMIT 1`).bind(...identity, ...identity),
      ], { signal, returnResults: true });
      replacement = results[2]!.results.length > 0;
    }
    if (replacement) identity[1] = -m.version;
    const now = Math.floor(Date.now() / 1000);
    const manifestGroup = key === undefined ? groups[0]! : groups[2]!;
    const fragmentGroup = key === undefined ? groups[1]! : groups[3]!;
    const representation = key === undefined ? identity : [...identity, key];
    const manifestText = stableJsonStringifyV1(m);
    await appendRow(manifestGroup, [...representation, manifestText, now, now]);
    let fragment = artifact.fragments.next();
    for (let ordinal = 0; !fragment.done; ordinal++, fragment = artifact.fragments.next()) {
      if (fragment.value.bytes !== m.fragments[ordinal]?.bytes || fragment.value.sha256 !== m.fragments[ordinal]?.sha256) {
        throw new Error("v9-public-materialization-source-changed");
      }
      await appendRow(fragmentGroup, [...representation, ordinal, fragment.value.body], fragment.value.bytes);
    }
    if (stableJsonStringifyV1(fragment.value) !== manifestText) {
      throw new Error("v9-public-materialization-source-changed");
    }
    if (key === undefined) manifest = m;
    else siteDigests[key] = m.sha256;
  }
  await flush();
  if (!manifest) throw new Error("v9-public-materialization-missing");
  return { manifest, siteCount: Object.keys(siteDigests).length, siteDigests, replacement };
}

/**
 * Select only a fully staged generation, and only while it is still the
 * accepted canonical generation (also valid after the canonical write inside
 * the acceptance batch, for non-deferred acceptance). The guard writes the small materialization
 * marker naming the selected generation; a failed predicate becomes a NOT NULL
 * violation so D1 rolls the whole selection back.
 */
export function v9StagedPublicMaterializationStatements(
  db: D1Database, staged: V9StagedPublicMaterialization,
): D1PreparedStatement[] {
  const m = staged.manifest;
  const identity = [m.safetyScoreIdentity.publicationGenerationId, m.version, m.payloadSha256];
  const now = Math.floor(Date.now() / 1000);
  const marker = stableJsonStringifyV1({
    schemaVersion: 1, publicationGenerationId: m.safetyScoreIdentity.publicationGenerationId,
    projectionVersion: m.version, payloadSha256: m.payloadSha256, publishedAtSec: m.publishedAtSec,
    siteRepresentationCount: staged.siteCount, materializedAtSec: now,
    sha256: m.sha256, siteDigests: staged.siteDigests,
  });
  const statements: D1PreparedStatement[] = [];
  if (staged.replacement) {
    // Copy entirely inside D1. The canonical pointer and census guard below
    // roll these deletes and inserts back together on a race or incomplete repair.
    const copy = [m.version, identity[0], -m.version, m.payloadSha256];
    const staging = copy.slice(1);
    statements.push(
      db.prepare(`DELETE FROM safety_score_public_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...identity),
      db.prepare(`INSERT INTO safety_score_public_manifests
        (generation_id, projection_version, payload_sha256, manifest, created_at, retired_at)
        SELECT generation_id, ?, payload_sha256, manifest, created_at, retired_at FROM safety_score_public_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...copy),
      db.prepare(`INSERT INTO safety_score_public_fragments
        (generation_id, projection_version, payload_sha256, ordinal, body)
        SELECT generation_id, ?, payload_sha256, ordinal, body FROM safety_score_public_fragments
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...copy),
      db.prepare(`DELETE FROM safety_score_public_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...staging),
      db.prepare(`DELETE FROM safety_score_site_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...identity),
      db.prepare(`INSERT INTO safety_score_site_manifests
        (generation_id, projection_version, payload_sha256, representation_key, manifest, created_at, retired_at)
        SELECT generation_id, ?, payload_sha256, representation_key, manifest, created_at, retired_at
        FROM safety_score_site_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...copy),
      db.prepare(`INSERT INTO safety_score_site_fragments
        (generation_id, projection_version, payload_sha256, representation_key, ordinal, body)
        SELECT generation_id, ?, payload_sha256, representation_key, ordinal, body FROM safety_score_site_fragments
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...copy),
      db.prepare(`DELETE FROM safety_score_site_manifests
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?`).bind(...staging),
    );
  }
  statements.push(db.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, CASE WHEN
    EXISTS (SELECT 1 FROM cache WHERE key = ? AND updated_at = ?
      AND json_extract(value, '$.identity.publicationGenerationId') = ?
      AND json_extract(value, '$.payloadSha256') = ?)
    AND EXISTS (SELECT 1 FROM safety_score_public_manifests pub
      WHERE pub.generation_id = ? AND pub.projection_version = ? AND pub.payload_sha256 = ?
        AND pub.manifest = ? AND ${V9_PUBLIC_MATERIALIZATION_CENSUS_SQL} AND ${V9_SITE_DIGESTS_SQL} = ?)
    AND (SELECT count(*) FROM safety_score_site_manifests
      WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?) = ?
    THEN ? ELSE NULL END, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(V9_PUBLIC_MATERIALIZATION_CACHE_KEY, SAFETY_SCORE_V9_CACHE_KEYS.publication, m.publishedAtSec,
      m.safetyScoreIdentity.publicationGenerationId, m.payloadSha256,
      ...identity, stableJsonStringifyV1(m), stableJsonStringifyV1(staged.siteDigests), ...identity, staged.siteCount, marker, now));
  for (const table of ["safety_score_public_manifests", "safety_score_site_manifests"] as const) {
    // SAFETY: Table identifiers come only from the fixed literal list above.
    // Match only rows whose value changes: rewriting the selected generation's live rows
    // NULL -> NULL on every materialization cost about 110k D1 rows written a day.
    statements.push(db.prepare(`UPDATE ${table} SET retired_at = CASE
      WHEN generation_id = ? AND projection_version = ? AND payload_sha256 = ? THEN NULL
      ELSE coalesce(retired_at, ?) END
      WHERE (retired_at IS NULL AND NOT (generation_id IS ? AND projection_version IS ? AND payload_sha256 IS ?))
        OR (retired_at IS NOT NULL AND generation_id = ? AND projection_version = ? AND payload_sha256 = ?)`)
      .bind(...identity, now, ...identity, ...identity));
    // SAFETY: Table identifiers come only from the fixed literal list above.
    statements.push(db.prepare(`DELETE FROM ${table} WHERE retired_at < ? AND generation_id != ?`)
      .bind(now - V9_PUBLIC_READ_GRACE_SEC, m.safetyScoreIdentity.publicationGenerationId));
  }
  statements.push(db.prepare("DELETE FROM cache WHERE key = ?").bind(SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationCorrupt));
  return statements;
}

export interface V9AcceptedPublicMaterializationSource {
  publication: SafetyScoreV9AdmittedPublication;
  health: V9PublicationHealth;
  payloadSha256: string;
}

export interface V9PublicMaterializationTiming {
  materializeStage: number | null;
  materializeSelect: number | null;
}

/** Run-metadata-only staging work, summed across attempts: completed flushes and their budgeted SQL plus binding bytes. */
export interface V9PublicMaterializationWork {
  stageFlushes?: number | null;
  stagedBytes?: number | null;
}

export type V9PublicMaterializationResult =
  | { status: "materialized"; publicationGenerationId: string; siteRepresentationCount: number }
  | { status: "superseded"; publicationGenerationId: string };

/**
 * Post-acceptance follow-up: stage every representation of an already accepted
 * generation, then select it atomically. Staging is idempotent (immutable
 * generation-keyed rows), so a retry repeats safely; until selection, readers
 * keep serving the previously selected generation.
 */
export async function materializeV9AcceptedPublication(
  db: D1Database,
  source: V9AcceptedPublicMaterializationSource,
  signal?: AbortSignal,
  timing?: V9PublicMaterializationTiming,
  work?: V9PublicMaterializationWork,
): Promise<V9PublicMaterializationResult> {
  const generationId = source.publication.publicationGenerationId;
  let startedAtMs = Date.now();
  let staged: V9StagedPublicMaterialization;
  try {
    staged = await stageV9PublicMaterialization(db, source.publication, source.health, source.payloadSha256, signal, work);
  } finally {
    if (timing) timing.materializeStage = Date.now() - startedAtMs;
  }
  startedAtMs = Date.now();
  let selectionError: unknown;
  try {
    await executeAtomicBatch(db, v9StagedPublicMaterializationStatements(db, staged), { signal });
  } catch (error) {
    selectionError = error;
  } finally {
    if (timing) timing.materializeSelect = Date.now() - startedAtMs;
  }
  // A committed selection wins over a late abort or an ambiguous batch response,
  // but only when the canonical publication and complete marker pass the exact slot predicate.
  const stagedSiteDigestsJson = stableJsonStringifyV1(staged.siteDigests);
  const selected = await db.prepare(`SELECT 1 FROM cache m JOIN safety_score_public_manifests pub
    ON pub.generation_id = json_extract(m.value, '$.publicationGenerationId')
      AND pub.payload_sha256 = json_extract(m.value, '$.payloadSha256')
      AND pub.projection_version = json_extract(m.value, '$.projectionVersion')
    WHERE m.key = ? AND json_valid(m.value)
      AND json_extract(m.value, '$.publishedAtSec') = ?
      AND json_extract(m.value, '$.siteRepresentationCount') = ?
      AND json_extract(m.value, '$.sha256') = ?
      AND json_extract(m.value, '$.siteDigests') = ?
      AND pub.generation_id = ? AND pub.payload_sha256 = ? AND pub.projection_version = ?
      AND pub.manifest = ? AND pub.retired_at IS NULL
      AND (SELECT count(*) FROM safety_score_site_manifests s WHERE s.generation_id = pub.generation_id
        AND s.projection_version = pub.projection_version AND s.payload_sha256 = pub.payload_sha256
        AND s.retired_at IS NULL) = ? AND ${V9_PUBLIC_MATERIALIZATION_CENSUS_SQL} AND ${V9_SITE_DIGESTS_SQL} = ?`)
    .bind(V9_PUBLIC_MATERIALIZATION_CACHE_KEY, staged.manifest.publishedAtSec, staged.siteCount,
      staged.manifest.sha256, stagedSiteDigestsJson, generationId, source.payloadSha256, V9_PUBLIC_REPRESENTATION_VERSION,
      stableJsonStringifyV1(staged.manifest), staged.siteCount, stagedSiteDigestsJson).first();
  const state = await readV9MaterializationState(db);
  if (selected && state?.generation_id === generationId && state.payload_sha256 === source.payloadSha256 && state.pending === 0) {
    return { status: "materialized", publicationGenerationId: generationId, siteRepresentationCount: staged.siteCount };
  }
  if (state !== null && state.generation_id !== generationId) return { status: "superseded", publicationGenerationId: generationId };
  throwIfAborted(signal);
  throw selectionError ?? new Error("v9-public-materialization-selection-unconfirmed");
}

function buildMaterialization(
  snapshot: ReportCardsV9ProjectionSource | ReportCardsV9TableResponse | ReportCardsV9DetailResponse,
  publication: SafetyScoreV9AdmittedPublication,
  payloadSha256: string,
): V9PublicMaterialization {
  // Foreign keys require the complete manifest before fragments can be staged.
  // First measure/hash without retaining bodies, then stream the same bounded
  // fragments. Staging verifies both passes before selecting the generation.
  const measured = serializeMaterialization(snapshot, publication, payloadSha256);
  let fragment = measured.next();
  while (!fragment.done) fragment = measured.next();
  return { manifest: fragment.value, fragments: serializeMaterialization(snapshot, publication, payloadSha256) };
}

function* serializeMaterialization(
  snapshot: ReportCardsV9ProjectionSource | ReportCardsV9TableResponse | ReportCardsV9DetailResponse,
  publication: SafetyScoreV9AdmittedPublication,
  payloadSha256: string,
): Generator<V9PublicMaterializationFragment, V9PublicRepresentationManifest> {
  const encoder = new TextEncoder();
  const fragments: V9PublicRepresentationManifest["fragments"] = [];
  const hash = createHash("sha256");
  let pending: string[] = [];
  let pendingBytes = 0;
  let totalBytes = 0;
  const healthPrefixBytes = encoder.encode(`{"publicationHealth":${JSON.stringify(snapshot.publicationHealth)}`).byteLength;
  const finishFragment = (): V9PublicMaterializationFragment => {
    const body = pending.join("");
    const bytes = pendingBytes;
    pending = [];
    pendingBytes = 0;
    hash.update(body, "utf8");
    const sha256 = sha256HexFromUtf8Chunks([body]);
    fragments.push({ bytes, sha256 });
    if (fragments.length > V9_PUBLIC_REPRESENTATION_MAX_FRAGMENTS) throw new Error("v9-public-representation-too-many-fragments");
    return { body, bytes, sha256 };
  };
  const append = function* (text: string): Generator<V9PublicMaterializationFragment> {
    // Split on UTF-16 boundaries without splitting surrogate pairs. Each piece
    // is <=128 KiB UTF-8, even for a single unusually long evidence string.
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 32768, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      const piece = text.slice(start, end);
      const bytes = encoder.encode(piece).byteLength;
      totalBytes += bytes;
      if (healthPrefixBytes + totalBytes > V9_PUBLIC_REPRESENTATION_MAX_BYTES) throw new Error("v9-public-representation-oversized");
      if (pendingBytes + bytes > V9_PUBLIC_FRAGMENT_MAX_BYTES) {
        yield finishFragment();
      }
      pending.push(piece);
      pendingBytes += bytes;
      start = end;
    }
  };
  // A producer-created JSON suffix, not a quoted field or token substitution.
  // Serializing bounded chunks avoids a second complete serialized body/copy.
  const graphCards: Pick<SafetyScoreV9CurrentCard, "id" | "dependencies">[] = [];
  for (const key of Object.keys(snapshot).sort()) {
    if (key === "publicationHealth") continue;
    const value = snapshot[key as keyof typeof snapshot];
    if (value === undefined) continue;
    yield* append(`,${JSON.stringify(key)}:`);
    if (key === "cards" && !("projection" in snapshot)) {
      yield* append("[");
      for (let index = 0; index < snapshot.cards.length; index++) {
        // Only one expanded card/temporary schema clone is resident at a time.
        const card = SafetyScoreV9ResolvedCurrentCardSchema.parse(resolveV9PublicWitnessTexts(snapshot.cards[index]!));
        graphCards.push({ id: card.id, dependencies: card.dependencies });
        if (index > 0) yield* append(",");
        for (const chunk of stableJsonStringifyChunksV1(projectKeyedExitBreakdown(card))) yield* append(chunk);
      }
      yield* append("]");
    } else if (key === "dependencyGraph" && !("projection" in snapshot)) {
      const graph = ReportCardsV9DependencyGraphSchema.parse(buildReportCardsV9DependencyGraph(graphCards));
      for (const chunk of stableJsonStringifyChunksV1(graph)) yield* append(chunk);
      graphCards.length = 0;
    } else {
      for (const chunk of stableJsonStringifyChunksV1(value)) yield* append(chunk);
    }
  }
  yield* append("}");
  if (pending.length) yield finishFragment();
  return V9PublicRepresentationManifestSchema.parse({
    version: V9_PUBLIC_REPRESENTATION_VERSION,
    encoding: "utf8-json-health-suffix",
    ...("projection" in snapshot ? { representationKey: snapshot.projection === "table" ? "table" : `coin:${snapshot.coinId}` } : {}),
    safetyScoreIdentity: snapshot.safetyScoreIdentity,
    candidateId: publication.candidateId, factSetDigest: publication.factSetDigest,
    resultDigest: publication.resultDigest, payloadSha256,
    publishedAtSec: publication.publishedAtSec, asOfSec: publication.asOfSec,
    bytes: totalBytes, sha256: hash.digest("hex"), fragments,
  });
}

type Selection = {
  metadata: string; publication_updated_at: number;
  health: string | null; health_updated_at: number | null;
  manifest: string | null;
  projection_version: number | null;
  fragment_count: number;
  payload_type: string | null; payload_length: number | null; stored_bytes: number;
};

type LaggingSelection = {
  generation_id: string;
  payload_sha256: string;
  manifest: string;
  projection_version: number;
  fragment_count: number;
};

async function selectRepresentation(db: D1Database, representationKey?: string): Promise<Selection | null> {
  const manifests = representationKey ? "safety_score_site_manifests" : "safety_score_public_manifests";
  const fragments = representationKey ? "safety_score_site_fragments" : "safety_score_public_fragments";
  const bindings: (string | number)[] = [SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth, ...V9_PUBLIC_READABLE_REPRESENTATION_VERSIONS];
  if (representationKey) bindings.push(representationKey);
  bindings.push(SAFETY_SCORE_V9_CACHE_KEYS.publication);
  // SAFETY: Table identifiers and optional clauses come only from the closed literal branches above/below; all data values are bound.
  // A sharded envelope carries `payloadChunks` (its digest is checked when the
  // payload itself is read) and records the single-row-equivalent stored bytes.
  return db.prepare(`SELECT json_remove(p.value, '$.payload') AS metadata,
    coalesce(json_type(p.value, '$.payload'), CASE WHEN json_type(p.value, '$.payloadChunks') = 'object' THEN 'chunks' END) AS payload_type,
    coalesce(length(json_extract(p.value, '$.payload')), json_extract(p.value, '$.payloadChunks.payloadBytes')) AS payload_length,
    coalesce(json_extract(p.value, '$.payloadChunks.storedBytes'), length(CAST(p.value AS BLOB))) AS stored_bytes,
    p.updated_at AS publication_updated_at, h.value AS health, h.updated_at AS health_updated_at,
    m.manifest AS manifest, m.projection_version AS projection_version, (SELECT count(*) FROM ${fragments} f
      WHERE f.generation_id = m.generation_id AND f.projection_version = m.projection_version
        AND f.payload_sha256 = m.payload_sha256 ${representationKey ? "AND f.representation_key = m.representation_key" : ""}) AS fragment_count FROM cache p
    LEFT JOIN cache h ON h.key = ?
    LEFT JOIN ${manifests} m ON m.generation_id = json_extract(p.value, '$.identity.publicationGenerationId')
      AND m.payload_sha256 = json_extract(p.value, '$.payloadSha256') AND m.projection_version IN (?, ?)
      ${representationKey ? "AND m.representation_key = ?" : ""} AND m.retired_at IS NULL
    WHERE p.key = ?
    ORDER BY m.projection_version DESC LIMIT 1`).bind(...bindings).first<Selection>();
}

/** The newest still-selected representation of a generation accepted before the canonical one. */
async function selectLaggingRepresentation(
  db: D1Database, canonicalGenerationId: string, canonicalPublishedAtSec: number, representationKey?: string,
): Promise<LaggingSelection | null> {
  if (representationKey) {
    return db.prepare(`SELECT m.generation_id AS generation_id, m.payload_sha256 AS payload_sha256,
      m.manifest AS manifest, m.projection_version AS projection_version, (SELECT count(*) FROM safety_score_site_fragments f
      WHERE f.generation_id = m.generation_id AND f.projection_version = m.projection_version
        AND f.payload_sha256 = m.payload_sha256 AND f.representation_key = m.representation_key) AS fragment_count
    FROM safety_score_site_manifests m
    WHERE m.retired_at IS NULL AND m.projection_version IN (?, ?) AND m.generation_id != ?
      AND json_extract(m.manifest, '$.publishedAtSec') < ?
      AND m.representation_key = ?
    ORDER BY m.projection_version DESC, m.created_at DESC LIMIT 1`)
      .bind(...V9_PUBLIC_READABLE_REPRESENTATION_VERSIONS, canonicalGenerationId, canonicalPublishedAtSec, representationKey)
      .first<LaggingSelection>();
  }
  return db.prepare(`SELECT m.generation_id AS generation_id, m.payload_sha256 AS payload_sha256,
      m.manifest AS manifest, m.projection_version AS projection_version, (SELECT count(*) FROM safety_score_public_fragments f
      WHERE f.generation_id = m.generation_id AND f.projection_version = m.projection_version
        AND f.payload_sha256 = m.payload_sha256) AS fragment_count
    FROM safety_score_public_manifests m
    WHERE m.retired_at IS NULL AND m.projection_version IN (?, ?) AND m.generation_id != ?
      AND json_extract(m.manifest, '$.publishedAtSec') < ?
    ORDER BY m.projection_version DESC, m.created_at DESC LIMIT 1`)
    .bind(...V9_PUBLIC_READABLE_REPRESENTATION_VERSIONS, canonicalGenerationId, canonicalPublishedAtSec)
    .first<LaggingSelection>();
}

function admitSelection(row: Selection) {
  let metadata;
  try {
    const stored: unknown = JSON.parse(row.metadata);
    if (stored !== null && typeof stored === "object" && "schemaVersion" in stored && stored.schemaVersion === 6) {
      return unavailable("publication-schema-cutover-pending");
    }
    metadata = SafetyScoreV9StorageMetadataSchema.parse(stored);
  } catch (error) {
    if (error instanceof V9PublicMaterializationUnavailableError) throw error;
    return unavailable("v9-public-canonical-marker-invalid");
  }
  if ((row.payload_type !== "text" && row.payload_type !== "chunks") || row.payload_length == null || row.payload_length <= 0 ||
      row.stored_bytes > SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES) return unavailable("v9-public-canonical-marker-invalid");
  const identity = publicationIdentityFromStorageEnvelope(metadata.identity);
  if (!identity) return unavailable("v9-public-canonical-marker-invalid");
  if (row.health == null || row.health_updated_at == null) return unavailable("v9-public-health-unavailable");
  let health;
  try { health = parseSafetyScoreV9PublicationHealthCache({ value: row.health, updatedAt: row.health_updated_at }); }
  catch (error) {
    if (error instanceof Error && error.message.includes("publication-schema-cutover-pending")) return unavailable("publication-schema-cutover-pending");
    return unavailable("v9-public-health-invalid");
  }
  return { metadata, identity, health };
}

async function recordV9PublicMaterializationCorrupt(
  db: D1Database,
  publicationGenerationId: string,
  payloadSha256: string,
  projectionVersion: number,
  representationKey: string,
): Promise<void> {
  try {
    const now = Math.floor(Date.now() / 1000);
    await db.prepare(
      `INSERT INTO cache (key, value, updated_at)
       SELECT ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM cache p JOIN cache m ON m.key = ? AND json_valid(m.value)
         WHERE p.key = ?
           AND json_extract(p.value, '$.identity.publicationGenerationId') = ?
           AND json_extract(p.value, '$.payloadSha256') = ?
           AND json_extract(m.value, '$.publicationGenerationId') = ?
           AND json_extract(m.value, '$.payloadSha256') = ?
           AND json_extract(m.value, '$.projectionVersion') = ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(
      SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationCorrupt,
      stableJsonStringifyV1({ publicationGenerationId, payloadSha256, projectionVersion, representationKey, detectedAtSec: now }),
      now,
      V9_PUBLIC_MATERIALIZATION_CACHE_KEY,
      SAFETY_SCORE_V9_CACHE_KEYS.publication,
      publicationGenerationId,
      payloadSha256,
      publicationGenerationId,
      payloadSha256,
      projectionVersion,
    ).run();
  } catch {
    // Best-effort repair signal; the reader still fails closed immediately.
  }
}

export async function loadV9PublicMaterializedResponse(db: D1Database, representationKey?: string): Promise<{
  body: ReadableStream<Uint8Array>; updatedAt: number; publicationHealth: V9PublicationHealth;
  representationIdentity: { version: number; generationId: string; sha256: string };
}> {
  try {
    let row = await selectRepresentation(db, representationKey);
    if (!row) return unavailable("v9-snapshot-unavailable");
    let lagging: LaggingSelection | null = null;
    let withinLagBudget = false;
    if (row.manifest == null) {
      const canonical = admitSelection(row);
      // A future-dated accepted clock is not a known lag: it fails closed to
      // the held branch rather than re-anchoring the previous generation.
      const lagSec = Math.floor(Date.now() / 1000) - row.publication_updated_at;
      withinLagBudget = lagSec >= 0 && lagSec <= V9_PUBLIC_MATERIALIZATION_LAG_BUDGET_SEC;
      // Only selected whole generations are readable; heavy owns materialization.
      lagging = await selectLaggingRepresentation(db, canonical.identity.publicationGenerationId, row.publication_updated_at, representationKey);
      if (lagging === null) {
        const retried = await selectRepresentation(db, representationKey);
        if (!retried) return unavailable("v9-snapshot-unavailable");
        if (retried.manifest != null) {
          row = retried;
          withinLagBudget = false;
        } else {
          const retriedCanonical = admitSelection(retried);
          if (representationKey?.startsWith("coin:")) {
            const index = await loadActiveSafetyScoreIndex(db);
            if (index.kind === "error") return unavailable(index.reason);
            if (!safetyScorePublicationIdentitiesMatch(index.snapshot.safetyScoreIdentity, retriedCanonical.identity)
              || index.snapshot.updatedAt !== retried.publication_updated_at) return unavailable("v9-public-backfill-raced");
            if (!index.snapshot.cards.some(card => card.id === representationKey.slice(5))) {
              return unavailable("v9-coin-not-in-accepted-publication");
            }
          }
          return unavailable("v9-public-materialization-pending");
        }
      }
    }
    const { metadata, identity, health } = admitSelection(row);
    const manifestText = lagging?.manifest ?? row.manifest!;
    const selectedProjectionVersion = lagging?.projection_version ?? row.projection_version;
    const fragmentCount = lagging?.fragment_count ?? row.fragment_count;
    let manifest;
    try {
      manifest = V9PublicReadableRepresentationManifestSchema.parse(JSON.parse(manifestText));
    } catch { return unavailable("v9-public-manifest-invalid"); }
    if (stableJsonStringifyV1(manifest) !== manifestText || manifest.version !== selectedProjectionVersion) {
      return unavailable("v9-public-manifest-invalid");
    }
    if (manifest.representationKey !== representationKey) return unavailable("v9-public-representation-key-mismatch");
    if (lagging !== null) {
      if (manifest.safetyScoreIdentity.publicationGenerationId !== lagging.generation_id
        || manifest.payloadSha256 !== lagging.payload_sha256
        || manifest.safetyScoreIdentity.publicationGenerationId === identity.publicationGenerationId
        || manifest.publishedAtSec >= row.publication_updated_at) return unavailable("v9-public-manifest-publication-mismatch");
    } else if (!safetyScorePublicationIdentitiesMatch(identity, manifest.safetyScoreIdentity)
      || manifest.payloadSha256 !== metadata.payloadSha256
      || manifest.resultDigest !== metadata.identity.resultDigest
      || manifest.candidateId !== metadata.identity.candidateId
      || manifest.factSetDigest !== metadata.identity.factSetDigest
      || manifest.publishedAtSec !== row.publication_updated_at) return unavailable("v9-public-manifest-publication-mismatch");
    const servedGenerationId = manifest.safetyScoreIdentity.publicationGenerationId;
    if (fragmentCount !== manifest.fragments.length) return unavailable("v9-public-fragments-count-invalid");
    const fragments: string[] = [];
    const encoder = new TextEncoder();
    const hash = createHash("sha256");
    let bytes = 0;
    // Pack by admitted bytes instead of paying one D1 round trip per four rows.
    // Keep result transfers bounded and serial; never fan out the whole artifact.
    for (let offset = 0; offset < manifest.fragments.length;) {
      let end = offset;
      let readBytes = 0;
      while (end < manifest.fragments.length &&
          readBytes + manifest.fragments[end]!.bytes <= V9_PUBLIC_FRAGMENT_READ_MAX_BYTES) {
        readBytes += manifest.fragments[end++]!.bytes;
      }
      const bindings: (string | number)[] = [servedGenerationId, manifest.version, manifest.payloadSha256];
      if (representationKey) bindings.push(representationKey);
      bindings.push(offset, end);
      // SAFETY: The table and optional clause are chosen from fixed literals; representationKey and all other values are bound.
      const result = await db.prepare(`SELECT ordinal, body FROM ${representationKey ? "safety_score_site_fragments" : "safety_score_public_fragments"}
        WHERE generation_id = ? AND projection_version = ? AND payload_sha256 = ?
        ${representationKey ? "AND representation_key = ?" : ""}
        AND ordinal >= ? AND ordinal < ? ORDER BY ordinal`).bind(...bindings).all<{ ordinal: number; body: string }>();
      if (!result.success || result.results.length !== end - offset) return unavailable("v9-public-fragments-missing");
      for (const fragment of result.results) {
        const expected = manifest.fragments[fragments.length];
        if (!expected || fragment.ordinal !== fragments.length || typeof fragment.body !== "string") return unavailable("v9-public-fragments-order-invalid");
        const size = Buffer.byteLength(fragment.body, "utf8");
        if (size !== expected.bytes || size > V9_PUBLIC_FRAGMENT_MAX_BYTES || sha256HexFromUtf8Chunks([fragment.body]) !== expected.sha256) {
          if (lagging === null) {
            await recordV9PublicMaterializationCorrupt(db, servedGenerationId, manifest.payloadSha256, manifest.version, representationKey ?? "public");
          }
          return unavailable("v9-public-fragment-integrity-invalid");
        }
        bytes += size;
        hash.update(fragment.body);
        fragments.push(fragment.body);
      }
      offset = end;
    }
    if (bytes !== manifest.bytes || hash.digest("hex") !== manifest.sha256) {
      if (lagging === null) {
        await recordV9PublicMaterializationCorrupt(db, servedGenerationId, manifest.payloadSha256, manifest.version, representationKey ?? "public");
      }
      return unavailable("v9-public-body-integrity-invalid");
    }
    const served = { publicationGenerationId: servedGenerationId, publishedAtSec: manifest.publishedAtSec };
    // Within one cadence the previous selected generation carries accepted health re-anchored to itself.
    const effectiveHealth = lagging !== null && withinLagBudget &&
        health.acceptedPublicationGenerationId === identity.publicationGenerationId &&
        health.acceptedAtSec === row.publication_updated_at
      ? { ...health, acceptedPublicationGenerationId: served.publicationGenerationId, acceptedAtSec: served.publishedAtSec }
      : resolveSafetyScoreV9EffectivePublicationHealth(served, health);
    const publicationHealth: V9PublicationHealth = lagging === null || withinLagBudget ? effectiveHealth : {
      ...effectiveHealth,
      status: "held",
      heldSinceSec: effectiveHealth.heldSinceSec,
      reasons: [{ code: "v9-public-materialization-pending" }],
    };
    const healthPrefix = encoder.encode(`{"publicationHealth":${JSON.stringify(publicationHealth)}`);
    if (healthPrefix.byteLength + bytes > V9_PUBLIC_REPRESENTATION_MAX_BYTES) {
      return unavailable("v9-public-representation-oversized");
    }
    let position = -1;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (position === -1) { controller.enqueue(healthPrefix); position = 0; }
        else if (position < fragments.length) { const text = fragments[position]!; fragments[position++] = ""; controller.enqueue(encoder.encode(text)); }
        else controller.close();
      },
      cancel() { fragments.length = 0; },
    });
    return { body, updatedAt: manifest.publishedAtSec, publicationHealth,
      representationIdentity: { version: manifest.version, generationId: servedGenerationId, sha256: manifest.sha256 } };
  } catch (error) {
    if (error instanceof V9PublicMaterializationUnavailableError) throw error;
    if (error instanceof Error && error.message.includes("publication-schema-cutover-pending")) return unavailable("publication-schema-cutover-pending");
    return unavailable("v9-public-materialization-read-failed");
  }
}
