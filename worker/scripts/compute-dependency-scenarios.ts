import { bindBackfillSql } from "./lib/backfill-d1";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DependencyScenarioArtifactSchema, DEPENDENCY_SCENARIOS_CACHE_PREFIX, type DependencyScenarioArtifact } from "@shared/types/dependency-scenarios";
import { DEPENDENCY_SCENARIO_CHUNK_BYTES, DEPENDENCY_SCENARIO_CHUNK_STORAGE_FORMAT, DEPENDENCY_SCENARIO_READER_CAPABILITY_HEADER, DEPENDENCY_SCENARIO_READER_VERSION_HEADER } from "@shared/types/dependency-scenario-storage";
import { chunkDependencyScenarioPayload, reassembleDependencyScenarioPayload } from "@shared/lib/dependency-scenario-storage";
import { ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import type { ContagionShock } from "@shared/types/contagion";
import type { SafetyScoreV9ReplayArtifact } from "./replay-safety-score-v9";
import { assertCliUsage, parseStrictCliArgs, runCliEntrypoint, writeCliHelpIfRequested } from "../../scripts/lib/cli-args.mjs";
import { parseSafetyScoreV9PublicationReplayCacheRows, parseSafetyScoreV9PublicationReplayCapture, parseSafetyScoreV9ReplayLaneScreening, parseSafetyScoreV9SourceAdmissionBaseline, type SafetyScoreV9SourceAdmissionBaseline } from "../src/lib/safety-score-v9/publication-replay-capture";
import { applySafetyScoreV9GradeHysteresis } from "@shared/lib/safety-score-v9/grade-hysteresis";
import { resolveDependencyScenarioEvaluatorSource } from "./lib/dependency-scenario-source";
import { parseSafetyScoreV9Publication, SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY, SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY } from "../src/lib/safety-score-v9/publication-codec";
import {
  parseSafetyScoreV9PublicationProvenance,
  SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY,
  type SafetyScoreV9PublicationProvenance,
} from "../src/lib/safety-score-v9/publication-provenance";
import { parseSafetyScoreV9PublicationHealthCache, SAFETY_SCORE_V9_CACHE_KEYS } from "../src/lib/safety-score-v9/publication-health";
import { reassembleSafetyScoreV9PublicationFromCacheRows, SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE } from "../src/lib/safety-score-v9/publication-chunks";
import { projectSafetyScoreV9PublicationToPublicSnapshot } from "../src/lib/report-cards-v9-cache";
import { parseSafetyScoreV9TransferMaterialityGeneration } from "../src/lib/safety-score-v9/transfer-materiality";
import { parseActiveWorkerVersionMarker } from "../src/lib/worker-version-first-seen";

const DEPENDENCY_SCENARIOS_RETAINED_ARTIFACT_COUNT = 24;
const DEPENDENCY_SCENARIO_ORPHAN_GRACE_SEC = 86_400;
const DEPENDENCY_SCENARIO_CHUNK_PRUNE_LIMIT = 500;
const DEPENDENCY_SCENARIO_PUBLICATION_DEADLINE_MS = 15 * 60_000;
const D1_REST_QUERY_TIMEOUT_MS = 30_000;
const D1_REST_MAX_ATTEMPTS = 4;
const D1_REST_BASE_RETRY_DELAY_MS = 1_000;
const D1_TRANSIENT_ERROR_RE = /overloaded|currently processing a long-running import|database is locked|sqlite_busy|too many requests|temporarily unavailable|internal error|timed? ?out|reset because its code was updated|try again/i;

const PROVENANCE_FILENAME = "provenance.json";

function verifyProvenanceMatchesSource(
  provenance: SafetyScoreV9PublicationProvenance,
  source: Pick<ReportCardsV9CurrentResponse, "safetyScoreIdentity" | "updatedAt">,
): void {
  if (
    provenance.publicationGenerationId !== source.safetyScoreIdentity.publicationGenerationId ||
    provenance.evaluationBuildDigest !== source.safetyScoreIdentity.evaluationBuildDigest ||
    provenance.publishedAtSec !== source.updatedAt
  ) {
    throw new Error(
      `accepted-publication-provenance-mismatch: provenance does not match accepted publication ${source.safetyScoreIdentity.publicationGenerationId}`,
    );
  }
}

function readOptionalProvenanceForSource(
  provenanceDirectory: string,
  source: Pick<ReportCardsV9CurrentResponse, "safetyScoreIdentity" | "updatedAt">,
): SafetyScoreV9PublicationProvenance | null {
  const provenancePath = resolve(provenanceDirectory, PROVENANCE_FILENAME);
  if (!existsSync(provenancePath)) return null;
  const provenance = parseSafetyScoreV9PublicationProvenance(readFileSync(provenancePath, "utf8"));
  verifyProvenanceMatchesSource(provenance, source);
  return provenance;
}

function verificationStamp(
  source: ReportCardsV9CurrentResponse,
  artifactBytes: string,
  evaluatorCommitSha?: string,
): string {
  const identity = source.safetyScoreIdentity;
  return createHash("sha256").update(stableJsonStringifyV1({
    publicationGenerationId: identity.publicationGenerationId,
    baseInputGenerationId: identity.baseInputGenerationId,
    evaluationBuildDigest: identity.evaluationBuildDigest,
    ...(evaluatorCommitSha === undefined ? {} : { evaluatorCommitSha }),
    methodology: { version: source.methodology.version },
    artifactPayloadSha256: createHash("sha256").update(artifactBytes).digest("hex"),
  })).digest("hex");
}

type ReplayCard = SafetyScoreV9ReplayArtifact["pipeline"]["candidate"]["cards"][number];

/**
 * Raw replay score, rating status and partial evidence stay strict. Only the
 * publication-time grade hysteresis is reproduced, on a separate projection
 * from the retained prior baseline; served grades are never copied. A legacy
 * capture (no baseline field) cannot prove a held grade.
 */
export function verifyAcceptedPublicationCards(
  rawCards: readonly ReplayCard[],
  sourceCards: ReportCardsV9CurrentResponse["cards"],
  admission: SafetyScoreV9SourceAdmissionBaseline | null | undefined,
): Map<string, ReplayCard> {
  if (admission === undefined && sourceCards.some(card => card.gradeHold !== undefined)) {
    throw new Error("accepted-publication-replay-baseline-unavailable");
  }
  const projected = new Map(applySafetyScoreV9GradeHysteresis({ cards: rawCards }, admission?.baseline ?? null).cards.map(card => [card.id, card]));
  const raw = new Map(rawCards.map(card => [card.id, card]));
  for (const card of sourceCards) {
    const replayed = raw.get(card.id), published = projected.get(card.id);
    if (!replayed || !published || replayed.score !== card.score || published.grade !== card.grade ||
      stableJsonStringifyV1(published.gradeHold ?? null) !== stableJsonStringifyV1(card.gradeHold ?? null) ||
      replayed.ratingStatus !== card.ratingStatus || stableJsonStringifyV1(replayed.partialEvidence) !== stableJsonStringifyV1(card.partialEvidence)) throw new Error(`Published baseline mismatch: ${card.id}`);
  }
  return projected;
}

const USAGE = `Usage: node --expose-gc --import tsx worker/scripts/compute-dependency-scenarios.ts --mode <plan|resolve-source|compute|publish> --out-dir <path> [--input <capture.json>] [--publication <publication.json>] [--trusted-ref <ref>]
Plan exports the production capture, accepted publication, and optional generation-bound evaluator provenance sidecar. Resolve-source resolves via the generation-bound evaluatorCommitSha provenance sidecar when present, falling back to the newest trusted first-parent commit whose committed evaluator manifest matches the accepted publication for pre-cutover publications, without executing it. Compute without --publication is a local replay only and cannot be published. Publish verifies immutable payload bytes before advancing the commit marker.`;
export type D1QueryParam = string | number | null;
export interface D1QueryStatementResult {
  results: Record<string, unknown>[];
  success: boolean;
}
/** Executes one parameterized D1 statement via REST /query (or a test SQLite executor). */
export type DependencyScenarioD1Query = (sql: string, params?: readonly D1QueryParam[]) => Promise<D1QueryStatementResult[]>;

export function resolveD1DatabaseId(
  env: NodeJS.ProcessEnv = process.env,
  wranglerTomlPath = resolve("worker/wrangler.toml"),
): string {
  const envId = env.CLOUDFLARE_D1_DATABASE_ID?.trim();
  if (envId) {
    if (!/^[0-9a-f-]{36}$/i.test(envId)) {
      throw new Error("Invalid CLOUDFLARE_D1_DATABASE_ID");
    }
    return envId;
  }
  const config = readFileSync(wranglerTomlPath, "utf8");
  const bindings = config.split(/^\[\[d1_databases\]\]\s*$/m).slice(1).map((section) => section.split(/^\[/m, 1)[0] ?? "");
  const db = bindings.find((section) => /^binding\s*=\s*"DB"\s*$/m.test(section));
  const id = db?.match(/^database_id\s*=\s*"([0-9a-f-]+)"\s*$/m)?.[1];
  if (!id) throw new Error(`Could not resolve D1 DB database_id from ${wranglerTomlPath}`);
  return id;
}

interface CloudflareD1Envelope {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: D1QueryStatementResult[];
}

export function createCloudflareD1Query(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  wranglerTomlPath?: string;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  deadlineAtMs?: number;
} = {}): DependencyScenarioD1Query {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim() ?? "";
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !apiToken) {
    throw new Error("Dependency scenario D1 REST query requires CLOUDFLARE_ACCOUNT_ID (32 hex chars) and CLOUDFLARE_API_TOKEN");
  }
  const databaseId = resolveD1DatabaseId(env, options.wranglerTomlPath);
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const maxAttempts = Math.max(1, options.maxAttempts ?? D1_REST_MAX_ATTEMPTS);
  const baseRetryDelayMs = Math.max(0, options.baseRetryDelayMs ?? D1_REST_BASE_RETRY_DELAY_MS);

  return async (sql: string, params: readonly D1QueryParam[] = []): Promise<D1QueryStatementResult[]> => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
        throw new Error("dependency-scenarios-publication-deadline-exceeded");
      }
      let retryable = false;
      let lastError: Error;
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(D1_REST_QUERY_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(params.length > 0 ? { sql, params } : { sql }),
        });
        const text = await response.text();
        let body: CloudflareD1Envelope | null = null;
        try {
          body = text ? JSON.parse(text) as CloudflareD1Envelope : null;
        } catch {
          body = null;
        }
        const errorDetail = body?.errors?.map((err) => `${err.code ?? ""}:${err.message ?? ""}`).filter(Boolean).join("; ")
          || text.slice(0, 300);
        if (!response.ok) {
          retryable = response.status === 429 || response.status >= 500 || D1_TRANSIENT_ERROR_RE.test(errorDetail);
          lastError = new Error(`D1 REST query HTTP ${response.status}: ${errorDetail}`);
        } else if (
          body?.success !== true
          || !Array.isArray(body.result)
          || body.result.length !== 1
          || body.result[0]?.success !== true
          || !Array.isArray(body.result[0]?.results)
        ) {
          retryable = D1_TRANSIENT_ERROR_RE.test(errorDetail);
          lastError = new Error(`D1 REST query envelope invalid: ${errorDetail || "missing result"}`);
        } else {
          return body.result;
        }
      } catch (error) {
        retryable = true;
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      if (!retryable || attempt >= maxAttempts) {
        throw lastError;
      }
      const backoffMs = baseRetryDelayMs * 2 ** (attempt - 1);
      if (options.deadlineAtMs !== undefined && Date.now() + backoffMs >= options.deadlineAtMs) {
        throw new Error("dependency-scenarios-publication-deadline-exceeded");
      }
      if (backoffMs > 0) await delay(backoffMs);
    }
    throw new Error("D1 REST query exhausted retries");
  };
}

function defaultWranglerReadOnlyQuery(sql: string, params: readonly D1QueryParam[] = []): Promise<D1QueryStatementResult[]> {
  const command = bindBackfillSql(sql, params);
  const run = spawnSync("npx", ["--no-install", "wrangler", "d1", "execute", "stablecoin-db", "--remote", "--json", "--command", command], { cwd: resolve("worker"), encoding: "utf8", maxBuffer: 50_000_000, timeout: DEPENDENCY_SCENARIO_PUBLICATION_DEADLINE_MS });
  if (run.status !== 0) throw new Error(`D1 command failed: ${run.stderr || run.stdout}`);
  return Promise.resolve(JSON.parse(run.stdout) as D1QueryStatementResult[]);
}
async function readRemote(queryD1: DependencyScenarioD1Query, key: string): Promise<string | null> {
  const result = await queryD1("SELECT value FROM cache WHERE key = ?", [key]);
  const value = result[0]?.results[0]?.value;
  return typeof value === "string" ? value : null;
}

async function readActivePublicVersion(queryD1: DependencyScenarioD1Query) {
  const result = await queryD1("SELECT value, updated_at FROM cache WHERE key = 'worker-active-version:public'");
  if (!Array.isArray(result)) return null;
  const first = result[0];
  if (!first || typeof first !== "object" || !("results" in first) || !Array.isArray(first.results)
    || !("success" in first) || first.success !== true) return null;
  return parseActiveWorkerVersionMarker(first.results[0], "public");
}

async function requireChunkReader(queryD1: DependencyScenarioD1Query, expectedVersion?: string): Promise<string> {
  try {
    const active = await readActivePublicVersion(queryD1);
    if (!active || (expectedVersion !== undefined && active.workerVersion !== expectedVersion)) throw new Error("active-reader-identity-unavailable");
    const response = await fetch("https://api.pharos.watch/api/dependency-scenarios/v1", {
      cache: "no-store", headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000),
    });
    const supported = response.ok
      && response.headers.get(DEPENDENCY_SCENARIO_READER_CAPABILITY_HEADER) === DEPENDENCY_SCENARIO_CHUNK_STORAGE_FORMAT
      && response.headers.get(DEPENDENCY_SCENARIO_READER_VERSION_HEADER) === active.workerVersion;
    // Only headers are proof inputs; release the body before another connection.
    await response.body?.cancel();
    if (!supported || (await readActivePublicVersion(queryD1))?.workerVersion !== active.workerVersion) throw new Error("active-reader-capability-unproven");
    return active.workerVersion;
  } catch (error) {
    throw Object.assign(new Error("dependency-scenarios-chunk-reader-unavailable"), { cause: error });
  }
}
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  options: { queryD1?: DependencyScenarioD1Query; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; cwd?: string } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const { values } = parseStrictCliArgs(argv, { options: { mode: { type: "string" }, "out-dir": { type: "string" }, input: { type: "string" }, publication: { type: "string" }, "trusted-ref": { type: "string" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  assertCliUsage(typeof values["out-dir"] === "string", "--out-dir is required");
  assertCliUsage(["plan", "resolve-source", "compute", "publish"].includes(values.mode as string), "--mode must be plan, resolve-source, compute or publish");
  const directory = resolve(values["out-dir"] as string);
  mkdirSync(directory, { recursive: true });
  const artifactPath = resolve(directory, "artifact.json");
  const sourcePath = resolve(directory, "publication.json");
  const stampPath = resolve(directory, "artifact.verified.sha256");
  // A new plan or an unverified/rejected compute must never reuse an old stamp.
  if (values.mode !== "publish") rmSync(stampPath, { force: true });
  if (values.mode === "plan") {
    const queryD1 = options.queryD1 ?? (
      env.CLOUDFLARE_API_TOKEN?.trim() && env.CLOUDFLARE_ACCOUNT_ID?.trim()
        ? createCloudflareD1Query({ env, fetchImpl: options.fetchImpl })
        : defaultWranglerReadOnlyQuery
    );
    // Read one snapshot so HTTP caching or a concurrent publication cannot split generations.
    const [chunkStart, chunkEnd] = SAFETY_SCORE_V9_PUBLICATION_CHUNK_KEY_RANGE;
    const raw = await queryD1(
      "SELECT key, value, updated_at FROM cache WHERE key IN (?, ?, ?, ?, ?) OR (key >= ? AND key < ?)",
      [
        SAFETY_SCORE_V9_CACHE_KEYS.publication,
        SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth,
        SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
        SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
        SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY,
        chunkStart,
        chunkEnd,
      ],
    );
    const replayRows = parseSafetyScoreV9PublicationReplayCacheRows(raw);
    const rows = raw[0].results as Array<{ key: string; value: string; updated_at: number }>;
    const publicationRow = rows.find(row => row.key === SAFETY_SCORE_V9_CACHE_KEYS.publication);
    const healthRow = rows.find(row => row.key === SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth);
    const provenanceRow = rows.find(row => row.key === SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY);
    if (!publicationRow || !healthRow) throw new Error("accepted-publication-snapshot-unavailable");
    const publication = await parseSafetyScoreV9Publication(reassembleSafetyScoreV9PublicationFromCacheRows(publicationRow.value, rows));
    if (publicationRow.updated_at !== publication.publishedAtSec || replayRows.retainedAtSec !== publication.publishedAtSec) {
      throw new Error("accepted-publication-replay-retention-clock-mismatch");
    }
    let provenance: SafetyScoreV9PublicationProvenance | null = null;
    if (provenanceRow !== undefined) {
      const parsedProvenance = parseSafetyScoreV9PublicationProvenance(provenanceRow.value, { requireCanonical: true });
      if (provenanceRow.updated_at !== parsedProvenance.publishedAtSec) {
        throw new Error("accepted-publication-provenance-mismatch");
      }
      if (
        parsedProvenance.publishedAtSec === publication.publishedAtSec &&
        parsedProvenance.publicationGenerationId === publication.publicationGenerationId &&
        parsedProvenance.evaluationBuildDigest === publication.evaluationBuildDigest
      ) {
        provenance = parsedProvenance;
      } else if (
        parsedProvenance.publishedAtSec < publication.publishedAtSec &&
        parsedProvenance.publicationGenerationId !== publication.publicationGenerationId
      ) {
        // A rolled-back pre-cutover Worker can accept a newer publication without
        // clearing HEAD's older provenance sidecar. Treat only a canonical,
        // clock-consistent, strictly older prior-generation sidecar as stale so
        // resolve-source can attempt the historical committed-manifest fallback
        // (which still fails closed with provenance-missing if unprovable).
        provenance = null;
      } else {
        throw new Error("accepted-publication-provenance-mismatch");
      }
    }
    const source = projectSafetyScoreV9PublicationToPublicSnapshot(publication,
      parseSafetyScoreV9PublicationHealthCache({ value: healthRow.value, updatedAt: healthRow.updated_at }));
    const { parseSafetyScoreV9ReplayFixedInput } = await import("./replay-safety-score-v9");
    const fixedInput = await parseSafetyScoreV9ReplayFixedInput(replayRows.baseValue);
    const capture = await parseSafetyScoreV9PublicationReplayCapture(replayRows.deltaValue, fixedInput);
    if (capture.publicationGenerationId !== source.safetyScoreIdentity.publicationGenerationId) {
      throw new Error(`accepted-publication-replay-capture-generation-mismatch: publicationGenerationId accepted=${source.safetyScoreIdentity.publicationGenerationId} capture=${capture.publicationGenerationId}`);
    }
    // Historical replay needs the retained prior baseline; a v1/v2 capture never infers one.
    if (!("sourceAdmissionBaseline" in capture)) throw new Error("accepted-publication-replay-baseline-unavailable");
    writeFileSync(sourcePath, JSON.stringify(source));
    const provenancePath = resolve(directory, PROVENANCE_FILENAME);
    if (provenance !== null) {
      writeFileSync(provenancePath, stableJsonStringifyV1(provenance));
    } else {
      rmSync(provenancePath, { force: true });
    }
    writeFileSync(resolve(directory, "capture.json"), JSON.stringify(capture));
    // The exact retained rows, for the historical evaluator's own capture readers.
    writeFileSync(resolve(directory, "accepted.raw.json"), JSON.stringify([{ success: true,
      results: rows.filter(row => row.key === SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY || row.key === SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY) }]));
    console.log(JSON.stringify({ sourcePublicationGenerationId: source.safetyScoreIdentity.publicationGenerationId }));
    return;
  }
  if (values.mode === "resolve-source") {
    assertCliUsage(typeof values["trusted-ref"] === "string", "--trusted-ref is required for resolve-source");
    const source = ReportCardsV9ReaderResponseSchema.parse(JSON.parse(readFileSync(sourcePath, "utf8")));
    const capture = JSON.parse(readFileSync(resolve(directory, "capture.json"), "utf8"));
    const captureRegistryFingerprint = capture?.fixedInput?.registryFingerprint;
    if (typeof captureRegistryFingerprint !== "string") throw new Error("dependency-scenario-source-capture-registry-unavailable");
    const provenance = readOptionalProvenanceForSource(directory, source);
    const resolved = resolveDependencyScenarioEvaluatorSource({
      cwd: options.cwd ?? process.cwd(),
      trustedRef: values["trusted-ref"] as string,
      evaluationBuildDigest: source.safetyScoreIdentity.evaluationBuildDigest,
      captureRegistryFingerprint,
      ...(provenance === null ? {} : { evaluatorCommitSha: provenance.evaluatorCommitSha }),
    });
    writeFileSync(resolve(directory, "source.json"), JSON.stringify(resolved));
    console.log(JSON.stringify(resolved));
    return;
  }
  if (values.mode === "publish") {
    const bytes = readFileSync(artifactPath, "utf8");
    const artifact = DependencyScenarioArtifactSchema.parse(JSON.parse(bytes));
    const source = ReportCardsV9ReaderResponseSchema.parse(JSON.parse(readFileSync(sourcePath, "utf8")));
    const provenance = readOptionalProvenanceForSource(directory, source);
    if (source.safetyScoreIdentity.publicationGenerationId !== artifact.sourcePublicationGenerationId) throw new Error("Publish source generation mismatch");
    if (source.safetyScoreIdentity.baseInputGenerationId !== artifact.sourceBaseInputGenerationId ||
        source.safetyScoreIdentity.evaluationBuildDigest !== artifact.evaluationBuildDigest ||
        source.methodology.version !== artifact.methodologyVersion) throw new Error("Publish source identity mismatch");
    if (!existsSync(stampPath)) throw new Error("Accepted-publication verification stamp missing");
    if (readFileSync(stampPath, "utf8").trim() !== verificationStamp(source, bytes, provenance?.evaluatorCommitSha)) throw new Error("Accepted-publication verification stamp mismatch");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const key = `${DEPENDENCY_SCENARIOS_CACHE_PREFIX}artifact:${digest}`;
    const startedAtMs = Date.now();
    const deadlineAtMs = startedAtMs + DEPENDENCY_SCENARIO_PUBLICATION_DEADLINE_MS;
    const queryD1 = options.queryD1 ?? createCloudflareD1Query({ env, fetchImpl: options.fetchImpl, deadlineAtMs });
    const writingKey = `${DEPENDENCY_SCENARIOS_CACHE_PREFIX}writing:${randomUUID()}`;
    const chunked = Buffer.byteLength(bytes) > DEPENDENCY_SCENARIO_CHUNK_BYTES;
    const assertPublicationDeadline = () => {
      if (Date.now() - startedAtMs >= DEPENDENCY_SCENARIO_PUBLICATION_DEADLINE_MS) throw new Error("dependency-scenarios-publication-deadline-exceeded");
    };
    const readerVersion = chunked ? await requireChunkReader(queryD1) : null;
    const writeRow = async (rowKey: string, value: string, updatedAtSec = artifact.computedAtSec) => {
      assertPublicationDeadline();
      await queryD1(
        "INSERT INTO cache (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        [rowKey, value, updatedAtSec],
      );
      if (await readRemote(queryD1, rowKey) !== value) throw new Error(`Readback mismatch for ${rowKey}`);
    };
    // Immutable content first. An unsuccessful readback never advances latest.
    try {
      if (!chunked) {
        await writeRow(key, bytes);
      } else {
        await writeRow(writingKey, key, Math.floor(startedAtMs / 1000));
        const { manifest, chunks } = chunkDependencyScenarioPayload(bytes);
        // One bounded parameterized REST /query per call: never acquires D1
        // /import locks, and conflicting immutable rows are checked, never overwritten.
        for (const chunk of chunks) {
          assertPublicationDeadline();
          await queryD1(
            "INSERT INTO dependency_scenario_payload_chunks (payload_id,chunk_index,value,byte_length,sha256) VALUES (?,?,?,?,?) ON CONFLICT(payload_id,chunk_index) DO NOTHING",
            [key, chunk.chunk_index, chunk.value, chunk.byte_length, chunk.sha256],
          );
        }
        const readback = await queryD1(
          "SELECT chunk_index,value,byte_length,sha256 FROM dependency_scenario_payload_chunks WHERE payload_id = ? ORDER BY chunk_index",
          [key],
        );
        if (reassembleDependencyScenarioPayload(manifest, readback[0]?.results ?? [], digest) !== bytes) throw new Error(`Readback mismatch for ${key}`);
        // Reprove activation after staging; deployment may have changed meanwhile.
        await requireChunkReader(queryD1, readerVersion!);
        // The manifest is immutable payload metadata, not the commit marker.
        await writeRow(key, JSON.stringify(manifest));
      }
      if (chunked && (await readActivePublicVersion(queryD1))?.workerVersion !== readerVersion) throw new Error("dependency-scenarios-chunk-reader-unavailable");
      await writeRow(`${DEPENDENCY_SCENARIOS_CACHE_PREFIX}latest`, key);
    } finally {
      if (chunked) {
        try {
          await queryD1("DELETE FROM cache WHERE key = ?", [writingKey]);
        } catch (error) {
          console.warn(`Dependency scenario writing marker cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // Prune only after the new marker's successful readback. The marker lookup
    // stays inside this statement so a changed marker can never lose its row.
    try {
      const artifactKeys = `${DEPENDENCY_SCENARIOS_CACHE_PREFIX}artifact:*`;
      const markerKey = `${DEPENDENCY_SCENARIOS_CACHE_PREFIX}latest`;
      await queryD1(
        "DELETE FROM cache WHERE key GLOB ? AND key <> (SELECT value FROM cache WHERE key = ?) AND key NOT IN (SELECT key FROM cache WHERE key GLOB ? ORDER BY updated_at DESC, key DESC LIMIT ?)",
        [artifactKeys, markerKey, artifactKeys, DEPENDENCY_SCENARIOS_RETAINED_ARTIFACT_COUNT],
      );
      const cutoff = Math.floor(Date.now() / 1000) - DEPENDENCY_SCENARIO_ORPHAN_GRACE_SEC;
      const writingKeys = `${DEPENDENCY_SCENARIOS_CACHE_PREFIX}writing:*`;
      await queryD1(
        "DELETE FROM dependency_scenario_payload_chunks WHERE rowid IN (SELECT c.rowid FROM dependency_scenario_payload_chunks c WHERE c.created_at < ? AND c.payload_id <> ? AND c.payload_id <> COALESCE((SELECT value FROM cache WHERE key = ?), '') AND NOT EXISTS (SELECT 1 FROM cache WHERE key = c.payload_id) AND NOT EXISTS (SELECT 1 FROM cache WHERE key GLOB ? AND value = c.payload_id AND updated_at >= ?) AND NOT EXISTS (SELECT 1 FROM dependency_scenario_payload_chunks recent WHERE recent.payload_id = c.payload_id AND recent.created_at >= ?) ORDER BY c.created_at, c.payload_id, c.chunk_index LIMIT ?)",
        [cutoff, key, markerKey, writingKeys, cutoff, cutoff, DEPENDENCY_SCENARIO_CHUNK_PRUNE_LIMIT],
      );
      await queryD1(
        "DELETE FROM cache WHERE key IN (SELECT key FROM cache WHERE key GLOB ? AND updated_at < ? ORDER BY updated_at, key LIMIT 50)",
        [writingKeys, cutoff],
      );
    } catch (error) {
      console.warn(`Dependency scenario artifact pruning failed; publication remains committed: ${error instanceof Error ? error.message : String(error)}`);
    }
    console.log(JSON.stringify({ published: key, bytes: Buffer.byteLength(bytes) }));
    return;
  }
  assertCliUsage(typeof values.input === "string", "--input is required for compute");
  // Compute-only graph: plan/publish must stay cheap and must not load the
  // evaluator, contagion and dependency-exposure modules.
  const [
    { buildSafetyScoreV9ReplayArtifact, parseSafetyScoreV9ReplayFixedInput },
    { buildReportCardsV9DependencyGraph },
    { buildDirectHubExposures },
    { createV9ContagionScenarioEvaluator },
    { loadV9CandidateMethodologyPolicy },
    { isTokenizedFundId },
  ] = await Promise.all([
    import("./replay-safety-score-v9"),
    import("@shared/types/report-cards-v9"),
    import("@shared/lib/dependency-exposure"),
    import("@shared/lib/safety-score-v9/contagion"),
    import("@shared/lib/safety-score-v9/policy"),
    import("@shared/lib/stablecoins/listing-governance"),
  ]);
  const start = performance.now(), cpu = process.cpuUsage();
  const capture = JSON.parse(readFileSync(resolve(values.input as string), "utf8"));
  const fixedInput = await parseSafetyScoreV9ReplayFixedInput(capture.fixedInput ?? capture, capture.registrySnapshot);
  const publicationPath = values.publication ? resolve(values.publication as string) : null;
  const source = publicationPath ? ReportCardsV9ReaderResponseSchema.parse(JSON.parse(readFileSync(publicationPath, "utf8"))) : null;
  const provenance = publicationPath && source ? readOptionalProvenanceForSource(dirname(publicationPath), source) : null;
  const admission = "sourceAdmissionBaseline" in capture ? parseSafetyScoreV9SourceAdmissionBaseline(capture.sourceAdmissionBaseline, fixedInput.clockSec) : undefined;
  const transferMaterialityGeneration = capture.transferMaterialityGeneration == null ? null : parseSafetyScoreV9TransferMaterialityGeneration(capture.transferMaterialityGeneration);
  const laneScreening = capture.laneScreening == null ? capture.laneScreening : parseSafetyScoreV9ReplayLaneScreening(capture.laneScreening);
  // Accepted captures retain both the prior baseline and exact lane witnesses.
  let replay = buildSafetyScoreV9ReplayArtifact({ fixedInput, transferMaterialityGeneration, laneScreening, ...(capture.registrySnapshot ? { registrySnapshot: capture.registrySnapshot } : {}), ...(admission === undefined ? {} : { sourceAdmissionBaseline: admission?.baseline ?? null }), publishedAtSec: source?.updatedAt ?? fixedInput.clockSec });
  const candidate = replay.pipeline.candidate;
  let publishedById: Map<string, ReplayCard> | null = null;
  if (source) {
    const identity = source.safetyScoreIdentity;
    const expected = {
      publicationGenerationId: identity.publicationGenerationId,
      baseInputGenerationId: identity.baseInputGenerationId,
      evaluationBuildDigest: identity.evaluationBuildDigest,
      candidateId: source.source.candidateId,
      factSetDigest: source.source.factSetDigest,
      resultDigest: source.source.resultDigest,
      publishedAtSec: source.updatedAt,
    };
    const mismatches = (Object.keys(expected) as Array<keyof typeof expected>)
      .filter(key => candidate[key] !== expected[key])
      .map(key => `${key} accepted=${expected[key]} replay=${candidate[key]}`);
    if (mismatches.length > 0) throw new Error(`Capture replay does not match accepted publication identity: ${mismatches.join("; ")}`);
    publishedById = verifyAcceptedPublicationCards(candidate.cards, source.cards, admission);
    writeFileSync(sourcePath, JSON.stringify(source));
  }
  const cards = candidate.cards;
  const byId = new Map(cards.map(card => [card.id, card]));
  const edges = source?.dependencyGraph.edges ?? buildReportCardsV9DependencyGraph(cards).edges;
  const hubs = buildDirectHubExposures(edges, id => {
    const supply = byId.get(id)?.supply;
    return supply?.circulatingUsdAtEvaluation === null || supply?.circulatingUsdAtEvaluation === undefined ? null : { usd: supply.circulatingUsdAtEvaluation, asOf: supply.asOfSec, basis: "publication-circulating" };
  }, { sharedBooks: { bookIdOf: id => byId.get(id)?.sharedBookId ?? null, measuredHoldingUsd: () => null }, familyOf: () => null, wrapperFormOf: () => "unknown" }).slice(0, 15);
  const { v9FactSetDigest: _digest, ...rawCompileInput } = replay.pipeline.compiledFacts;
  replay = null as unknown as typeof replay;
  const policy = loadV9CandidateMethodologyPolicy(fixedInput.clockSec);
  const evaluateScenario = createV9ContagionScenarioEvaluator({ rawCompileInput, policy, clock: fixedInput.clockSec, publicationGenerationId: candidate.publicationGenerationId });
  const nullifyFundPillars = (
    pillars: NonNullable<DependencyScenarioArtifact["scenarios"][number]["results"][number]["publishedPillars"]>,
  ): NonNullable<DependencyScenarioArtifact["scenarios"][number]["results"][number]["publishedPillars"]> => ({
    backing: {
      score: null,
      ...(pillars.backing.aggregationDisposition === undefined ? {} : { aggregationDisposition: pillars.backing.aggregationDisposition }),
    },
    exit: {
      score: null,
      ...(pillars.exit.aggregationDisposition === undefined ? {} : { aggregationDisposition: pillars.exit.aggregationDisposition }),
    },
    control: {
      score: null,
      ...(pillars.control.aggregationDisposition === undefined ? {} : { aggregationDisposition: pillars.control.aggregationDisposition }),
    },
  });
  const scenarios: DependencyScenarioArtifact["scenarios"] = [];
  for (const { hubId: rootId } of hubs) {
    const shocks: ContagionShock[] = [
      { kind: "score-limit", assetId: rootId, dimension: "final", limit: 40 },
      { kind: "depeg", assetId: rootId, activeDepegBps: 1000, template: "one-day-history-and-exit-held" },
      { kind: "mint-control-compromise", assetId: rootId },
    ];
    for (const shock of shocks) {
      globalThis.gc?.();
      const id = `${rootId}:${shock.kind}`;
      const result = evaluateScenario({ id, shocks: [shock] });
      const assumptions = shock.kind === "score-limit" ? ["Root downstream-consumed final projection is limited to 40; its published headline score is not overwritten."] : shock.kind === "depeg" ? ["Active depeg of 1,000 bps for one day; captured historical peg performance and exit facts are held fixed."] : ["Root mint authority is compromised; missing mint control is modeled as global unbounded EOA minting with zero delay."];
      scenarios.push({ id, rootId, shock, assumptions, results: result.rows.filter(row => row.failure === null && (row.coinId === rootId || row.changedDimensions.length > 0)).map(row => {
        const isFund = isTokenizedFundId(row.coinId);
        const suppressPublished = isFund && row.baselineRatingStatus !== "pipeline-gap";
        const suppressModeled = isFund && row.scenarioRatingStatus !== "pipeline-gap";
        const publishedScore = suppressPublished ? null : row.baselineScore;
        const publishedGrade = suppressPublished
          ? "NR" as const
          : publishedById?.has(row.coinId)
            ? publishedById.get(row.coinId)!.grade
            : row.baselineGrade;
        const publishedRatingStatus = suppressPublished ? "not-rated" as const : row.baselineRatingStatus;
        const publishedPillars = row.baselinePillars === undefined
          ? undefined
          : suppressPublished
            ? nullifyFundPillars(row.baselinePillars)
            : row.baselinePillars;
        const modeledScore = suppressModeled ? null : row.scenarioScore;
        const modeledGrade = suppressModeled ? "NR" as const : row.scenarioGrade;
        const modeledRatingStatus = suppressModeled ? "not-rated" as const : row.scenarioRatingStatus!;
        const modeledPillars = row.scenarioPillars === undefined
          ? undefined
          : suppressModeled
            ? nullifyFundPillars(row.scenarioPillars)
            : row.scenarioPillars;
        return {
          assetId: row.coinId,
          publishedScore,
          publishedGrade,
          publishedRatingStatus,
          publishedPartialEvidence: row.baselinePartialEvidence,
          ...(publishedPillars === undefined ? {} : { publishedPillars }),
          modeledScore,
          modeledGrade,
          modeledRatingStatus,
          modeledPartialEvidence: row.scenarioPartialEvidence,
          ...(modeledPillars === undefined ? {} : { modeledPillars }),
          deltaScore: publishedScore === null || modeledScore === null ? null : modeledScore - publishedScore,
          minHop: row.shortestHop,
          roles: [...new Set((byId.get(row.coinId)?.dependencies.roles ?? []).map(role => role.role))].sort(),
        };
      }), failures: result.rows.filter(row => row.failure !== null).map(row => ({ assetId: row.coinId, code: row.failure! })) });
    }
  }
  const artifact = DependencyScenarioArtifactSchema.parse({ schemaVersion: 2, sourcePublicationGenerationId: candidate.publicationGenerationId, sourceBaseInputGenerationId: candidate.baseInputGenerationId, methodologyVersion: source?.methodology.version ?? candidate.policyVersion, evaluationBuildDigest: candidate.evaluationBuildDigest, computedAtSec: Math.floor(Date.now() / 1000), cohort: { rootIds: hubs.map(hub => hub.hubId), selection: "Top 15 hubs by A1 direct exposure USD using source-publication supply and published dependencies; shared books counted once. Unknown supply or shares excluded, not zero." }, scenarios });
  const bytes = JSON.stringify(artifact);
  writeFileSync(artifactPath, bytes);
  if (source) writeFileSync(stampPath, `${verificationStamp(source, bytes, provenance?.evaluatorCommitSha)}\n`);
  const used = process.cpuUsage(cpu);
  console.log(JSON.stringify({ wallMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000, bytes: Buffer.byteLength(bytes), roots: hubs.length, scenarios: scenarios.length, rows: scenarios.reduce((sum, row) => sum + row.results.length, 0), failures: scenarios.reduce((sum, row) => sum + row.failures.length, 0), acceptedPublicationVerified: source !== null }));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) void runCliEntrypoint(() => main(), { label: "dependency-scenarios", usage: USAGE });
