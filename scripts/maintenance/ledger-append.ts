import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import {
  assertCliUsage,
  parseStrictCliArgs,
  requireCliString,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import {
  RESOLUTION_MODE_ACTIONS,
  V9_MISSING_DATA_WORK_TYPES,
  type ResolutionMode,
  type WorkType,
} from "../lib/safety-score-v9-missing-data-work-types";

/**
 * The single append path for the Safety Score v9 curation ledger
 * (`.github/artifacts/safety-score-missing-data-reviewed-ledger/`).
 *
 * The ledger is an append-only review artifact: campaign fragments and the
 * sentinel applier both add decisions here, and nothing may rewrite history.
 * Validation is intentionally asymmetric. Historical rows are read with the
 * vocabulary drift they accumulated (legacy work types, prose sentinels,
 * `family`); newly appended rows must satisfy the current roster, the current
 * work-type/resolution-mode vocabularies and the churn rules.
 *
 * The committed ledger uses the segmented layout (`<ledger>/NNNN.json`):
 * segment `0000` is the compacted per-group current-state snapshot (a v1
 * envelope whose SHA-256 is pinned below; full pre-compaction history lives in
 * git history and the archived release bundle) and each later segment is a v2
 * envelope holding only the decisions appended by one write. Compacted rows
 * with repeated trailing outcomes retain `trailingOutcomeCount` so churn
 * parking stays identical to uncompacted history. Readers see the ordered
 * concatenation; normal writes only ever create the next segment. The legacy
 * single-file layout stays readable for fixtures and old `--ledger` flags.
 */

export const CURATION_LEDGER_PATH =
  ".github/artifacts/safety-score-missing-data-reviewed-ledger";
export const CURATION_LEDGER_SCHEMA_VERSION = 1;
export const CURATION_LEDGER_SEGMENT_SCHEMA_VERSION = 2;
/**
 * SHA-256 of segment `0000`: compacted per-group current-state snapshot (2,372
 * claim groups from 9,298 decisions across segments 0000..0002 at `7a57a0eb4e`,
 * replacing the uncompacted 19.67 MB `0000.json` digest
 * `afcae0f569ae1f255aaf4ab15b106ee9cfed9ed6654b4a9e2f152704ef7d16bc`).
 * Any unauthorized change to `0000.json` fails closed.
 */
export const CURATION_LEDGER_SEGMENT_0000_SHA256 =
  "f0edd1baf0bc9e0302da4a711ac7fd3259cb4e873bf780f0af7744fb9b61ac9f";
/**
 * Historical work-type spellings frozen in segment `0000` (decisions 6007/6008
 * record `DEPLOYMENT_CONTROL` on `DEPLOYMENT_CONTROLS:` groups). Documented in
 * every v2 envelope; such rows are never rewritten or re-appended.
 */
export const CURATION_LEDGER_HISTORICAL_WORK_TYPE_ALIASES: Readonly<Record<string, WorkType>> = {
  DEPLOYMENT_CONTROL: "DEPLOYMENT_CONTROLS",
};
const CURATION_LEDGER_SEGMENT_FILE = /^(\d{4})\.json$/;

/** Canonical field roster and order. New decisions are serialized in this order. */
export const CURATION_LEDGER_DECISION_FIELDS = [
  "claimGroupId",
  "taskIds",
  "workType",
  "resolutionMode",
  "decision",
  "deferState",
  "reviewedAt",
  "reviewer",
  "evidence",
  "rationale",
  "changeRefs",
  "sentinels",
  "nextReviewTrigger",
  "factsClosed",
] as const;

export const CURATION_DECISIONS = ["promote", "reject", "defer"] as const;
export type CurationDecision = (typeof CURATION_DECISIONS)[number];

export const CURATION_WORK_TYPES: ReadonlySet<WorkType> = new Set(
  Object.keys(V9_MISSING_DATA_WORK_TYPES) as WorkType[],
);
export const CURATION_RESOLUTION_MODES: ReadonlySet<ResolutionMode> = new Set([
  "agent-curation",
  ...(Object.keys(RESOLUTION_MODE_ACTIONS) as Exclude<ResolutionMode, "agent-curation">[]),
]);

/**
 * Machine-checkable sentinel form emitted by the registry generator. New
 * decisions should use it; the sentinel sweep only evaluates these forms.
 */
export interface SentinelCondition {
  doneWhenGapIdAbsent: string | null;
  doneWhenScoreReasonAbsent: string | { reasonCode: string; path: unknown } | null;
}

export type LedgerSentinel = string | SentinelCondition;

/** An explicit request to leave the churn parking state with new evidence. */
export interface LedgerUnpark {
  rationale: string;
  evidence: string[];
}

export interface NewCurationLedgerDecision {
  claimGroupId: string;
  taskIds: string[];
  workType: string;
  resolutionMode: string;
  decision: CurationDecision;
  deferState?: string;
  reviewedAt: string;
  reviewer: string;
  evidence: string[];
  rationale: string;
  changeRefs: string[];
  sentinels: LedgerSentinel[];
  nextReviewTrigger: string;
  factsClosed: number;
  unpark?: LedgerUnpark;
}

export interface CurationLedgerCompactedFrom {
  compactedAt: string;
  sourceCommit?: string;
  sourceSegment0000Sha256?: string;
  sourceSegments: readonly string[];
  sourceDecisionCount: number;
  retainedClaimGroupCount: number;
  supersededDecisionCount: number;
}

/**
 * Historical row shape. Extra keys (`family`, legacy variants, or compaction
 * `trailingOutcomeCount`) are retained so a read/append/write cycle reproduces
 * stored bytes instead of rewriting history into the current schema.
 */
export interface CurationLedgerDecision {
  claimGroupId: string;
  taskIds: string[];
  workType: string;
  resolutionMode: string;
  decision: CurationDecision;
  deferState?: string | null;
  reviewedAt: string;
  reviewer: string;
  evidence: unknown[];
  rationale: string;
  changeRefs: string[];
  sentinels: unknown;
  nextReviewTrigger: string;
  factsClosed: number;
  trailingOutcomeCount?: number;
  trailingOutcomeDecision?: CurationDecision;
  compactedPriorDecisionSha256s?: readonly string[];
  compactedPriorEvidenceSha256s?: readonly string[];
  [key: string]: unknown;
}

export interface CurationLedger {
  schemaVersion: typeof CURATION_LEDGER_SCHEMA_VERSION;
  description: string;
  decisionFields: readonly string[];
  allowedDecisions: readonly CurationDecision[];
  compactedFrom?: CurationLedgerCompactedFrom;
  decisions: readonly CurationLedgerDecision[];
}

export type LedgerAppendFailureReason =
  | "ledger-envelope-invalid"
  | "decision-schema-invalid"
  | "unknown-work-type"
  | "unknown-resolution-mode"
  | "claim-group-work-type-mismatch"
  | "defer-requires-sentinel"
  | "evidence-not-durable"
  | "duplicate-decision"
  | "parked-repeated-outcome"
  | "unpark-evidence-not-new"
  | "append-only-violation"
  | "ledger-changed"
  | "ledger-segment-invalid"
  | "decision-input-invalid";

/** Machine-readable refusal. Never converted into a partial append. */
export class LedgerAppendError extends Error {
  readonly reason: LedgerAppendFailureReason;

  constructor(reason: LedgerAppendFailureReason, message: string) {
    super(`${reason}: ${message}`);
    this.name = "LedgerAppendError";
    this.reason = reason;
  }
}

const nonEmptyText = z.string().refine((value) => value.trim().length > 0, "must not be blank");

const SentinelReasonRefSchema = z
  .object({
    reasonCode: nonEmptyText,
    path: z.unknown(),
  })
  .strict();

const SentinelConditionSchema = z
  .object({
    doneWhenGapIdAbsent: nonEmptyText.nullable(),
    doneWhenScoreReasonAbsent: z
      .union([nonEmptyText, SentinelReasonRefSchema])
      .nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.doneWhenGapIdAbsent === null && value.doneWhenScoreReasonAbsent === null) {
      ctx.addIssue({
        code: "custom",
        path: ["doneWhenGapIdAbsent"],
        message: "must name at least one completion condition",
      });
    }
  });

const LedgerSentinelSchema = z.union([nonEmptyText, SentinelConditionSchema]);

/**
 * Keep a historical sentinel only when it satisfies the current writable
 * schema; legacy prose objects are dropped instead of copied into a new row.
 */
export function normalizeWritableLedgerSentinel(value: unknown): LedgerSentinel | null {
  const parsed = LedgerSentinelSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const conditions = parseLedgerSentinel(value);
  if (!conditions.machineCheckable) return null;
  if (conditions.gapIds.length === 1 && conditions.reasonPairs.length === 0 && conditions.reasonCodes.length === 0) {
    return { doneWhenGapIdAbsent: conditions.gapIds[0]!, doneWhenScoreReasonAbsent: null };
  }
  if (conditions.gapIds.length === 0 && conditions.reasonCodes.length === 0 && conditions.reasonPairs.length === 1) {
    const pair = conditions.reasonPairs[0]!;
    return {
      doneWhenGapIdAbsent: null,
      doneWhenScoreReasonAbsent: { reasonCode: pair.reasonCode, path: JSON.parse(pair.pathKey) as unknown },
    };
  }
  if (conditions.gapIds.length === 0 && conditions.reasonPairs.length === 0 && conditions.reasonCodes.length === 1) {
    return { doneWhenGapIdAbsent: null, doneWhenScoreReasonAbsent: conditions.reasonCodes[0]! };
  }
  return null;
}

const LEDGER_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LEDGER_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
// Fractional seconds are bounded so every accepted pattern stays flat (no
// nested quantifier); nine digits covers any ISO-8601 fraction JS can parse.
const LEDGER_TIMESTAMP_FRACTION =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,9}(?:Z|[+-]\d{2}:\d{2})$/;

/** Ledger `reviewedAt` has historically used date-only and exact UTC timestamps. */
export function parseLedgerInstant(value: string): number | null {
  if (
    !LEDGER_DATE_ONLY.test(value) &&
    !LEDGER_TIMESTAMP.test(value) &&
    !LEDGER_TIMESTAMP_FRACTION.test(value)
  ) {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return null;
  return parsed;
}

export const NewCurationLedgerDecisionSchema = z
  .object({
    claimGroupId: nonEmptyText,
    taskIds: z
      .array(nonEmptyText)
      .refine((ids) => new Set(ids).size === ids.length, "task IDs must be unique"),
    workType: nonEmptyText,
    resolutionMode: nonEmptyText,
    decision: z.enum(CURATION_DECISIONS),
    deferState: nonEmptyText.optional(),
    reviewedAt: z.string().refine((value) => parseLedgerInstant(value) !== null, "invalid reviewedAt"),
    reviewer: nonEmptyText,
    evidence: z.array(nonEmptyText).min(1),
    rationale: nonEmptyText,
    changeRefs: z.array(nonEmptyText),
    sentinels: z.array(LedgerSentinelSchema),
    nextReviewTrigger: nonEmptyText,
    factsClosed: z.number().int().min(0),
    unpark: z
      .object({
        rationale: nonEmptyText,
        evidence: z.array(nonEmptyText).min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const SHA256_HEX_SCHEMA = z.string().regex(/^[0-9a-f]{64}$/, "expected sha256");

const HistoricalDecisionSchema = z
  .object({
    claimGroupId: nonEmptyText,
    taskIds: z.array(z.string()),
    workType: nonEmptyText,
    resolutionMode: nonEmptyText,
    decision: z.enum(CURATION_DECISIONS),
    deferState: z.string().nullish(),
    reviewedAt: nonEmptyText,
    reviewer: nonEmptyText,
    // Historical evidence mixes prose with structured capture references; the
    // append path only needs the identity fields, so keep the payload read-lax.
    evidence: z.array(z.unknown()),
    rationale: z.string(),
    changeRefs: z.array(z.string()),
    sentinels: z.unknown(),
    nextReviewTrigger: z.string(),
    factsClosed: z.number().int(),
    trailingOutcomeCount: z.number().int().min(1).optional(),
    trailingOutcomeDecision: z.enum(CURATION_DECISIONS).optional(),
    compactedPriorDecisionSha256s: z.array(SHA256_HEX_SCHEMA).optional(),
    compactedPriorEvidenceSha256s: z.array(SHA256_HEX_SCHEMA).optional(),
  })
  .passthrough();

const CompactedFromSchema = z
  .object({
    compactedAt: z.string().refine((value) => parseLedgerInstant(value) !== null, "invalid compactedAt"),
    sourceCommit: z.string().regex(/^[0-9a-f]{7,40}$/, "expected git commit sha").optional(),
    sourceSegment0000Sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected sha256").optional(),
    sourceSegments: z.array(nonEmptyText).min(1),
    sourceDecisionCount: z.number().int().min(0),
    retainedClaimGroupCount: z.number().int().min(0),
    supersededDecisionCount: z.number().int().min(0),
  })
  .strict();

const EnvelopeSchema = z
  .object({
    schemaVersion: z.literal(CURATION_LEDGER_SCHEMA_VERSION),
    description: nonEmptyText,
    decisionFields: z.array(nonEmptyText).min(1),
    allowedDecisions: z.array(z.enum(CURATION_DECISIONS)).min(1),
    compactedFrom: CompactedFromSchema.optional(),
    decisions: z.array(z.unknown()),
  })
  .strict();

const SegmentEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(CURATION_LEDGER_SEGMENT_SCHEMA_VERSION),
    segment: z.number().int().positive(),
    description: nonEmptyText,
    decisionFields: z.array(nonEmptyText).min(1),
    allowedDecisions: z.array(z.enum(CURATION_DECISIONS)).min(1),
    historicalWorkTypeAliases: z.record(z.string(), z.string()),
    decisions: z.array(z.unknown()).min(1),
  })
  .strict();

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

function sameTextArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function parseEnvelope<T extends z.infer<typeof EnvelopeSchema> | z.infer<typeof SegmentEnvelopeSchema>>(
  schema: z.ZodType<T>,
  value: unknown,
  location: string,
): T {
  const envelope = schema.safeParse(value);
  if (!envelope.success) {
    throw new LedgerAppendError("ledger-envelope-invalid", `${location}${describeIssues(envelope.error)}`);
  }
  if (!sameTextArray(envelope.data.decisionFields, CURATION_LEDGER_DECISION_FIELDS)) {
    throw new LedgerAppendError(
      "ledger-envelope-invalid",
      `${location}decisionFields roster drifted; expected ${CURATION_LEDGER_DECISION_FIELDS.join(", ")}`,
    );
  }
  if (!sameTextArray(envelope.data.allowedDecisions, CURATION_DECISIONS)) {
    throw new LedgerAppendError(
      "ledger-envelope-invalid",
      `${location}allowedDecisions drifted; expected ${CURATION_DECISIONS.join(", ")}`,
    );
  }
  for (const [index, decision] of envelope.data.decisions.entries()) {
    const parsed = HistoricalDecisionSchema.safeParse(decision);
    if (!parsed.success) {
      throw new LedgerAppendError(
        "ledger-envelope-invalid",
        `${location}decisions.${index}: ${describeIssues(parsed.error)}`,
      );
    }
  }
  return envelope.data;
}

/**
 * Parse and validate a ledger without normalizing stored decisions. The
 * returned objects are the parsed source objects, so serialization keeps
 * historical field order and unknown keys intact.
 *
 * `value` is one v1 envelope (the single-file layout) or the ordered segment
 * envelopes of the segmented layout: segment 0 is the v1 envelope, every later
 * segment a v2 envelope naming its own index. Segmented decisions are returned
 * as their ordered concatenation under segment 0's envelope metadata.
 */
export function parseCurationLedger(value: unknown): CurationLedger {
  const segments = Array.isArray(value) ? value : [value];
  if (segments.length === 0) {
    throw new LedgerAppendError("ledger-segment-invalid", "a segmented ledger needs segment 0000");
  }
  const location = (index: number) => (Array.isArray(value) ? `segments.${index}.` : "");
  const head = parseEnvelope(EnvelopeSchema, segments[0], location(0));
  const decisions = [...head.decisions];
  for (let index = 1; index < segments.length; index += 1) {
    const segment = parseEnvelope(SegmentEnvelopeSchema, segments[index], location(index));
    if (segment.segment !== index) {
      throw new LedgerAppendError(
        "ledger-segment-invalid",
        `${location(index)}segment names index ${segment.segment}; segments must be contiguous`,
      );
    }
    if (canonicalLedgerJson(segment.historicalWorkTypeAliases) !==
      canonicalLedgerJson(CURATION_LEDGER_HISTORICAL_WORK_TYPE_ALIASES)) {
      throw new LedgerAppendError(
        "ledger-envelope-invalid",
        `${location(index)}historicalWorkTypeAliases drifted from the frozen alias set`,
      );
    }
    // v2 rows were written through the current-vocabulary append path; the
    // historical aliases stay readable only in the frozen v1 segment 0000.
    for (const [row, decision] of segment.decisions.entries()) {
      const { workType, resolutionMode } = decision as CurationLedgerDecision;
      if (!CURATION_WORK_TYPES.has(workType as WorkType) ||
        !CURATION_RESOLUTION_MODES.has(resolutionMode as ResolutionMode)) {
        throw new LedgerAppendError(
          "ledger-envelope-invalid",
          `${location(index)}decisions.${row}: ${workType}/${resolutionMode} is outside the current vocabulary`,
        );
      }
    }
    decisions.push(...segment.decisions);
  }
  // `decisions` stays the parsed source objects (validated above) so historical
  // key order and unknown fields survive an append/write cycle unchanged.
  return {
    schemaVersion: CURATION_LEDGER_SCHEMA_VERSION,
    description: head.description,
    decisionFields: head.decisionFields,
    allowedDecisions: head.allowedDecisions,
    ...(head.compactedFrom === undefined ? {} : { compactedFrom: head.compactedFrom }),
    decisions: decisions as CurationLedgerDecision[],
  };
}

export function serializeCurationLedger(ledger: CurationLedger): string {
  const payload = {
    schemaVersion: ledger.schemaVersion,
    description: ledger.description,
    decisionFields: ledger.decisionFields,
    allowedDecisions: ledger.allowedDecisions,
    ...(ledger.compactedFrom === undefined ? {} : { compactedFrom: ledger.compactedFrom }),
    decisions: ledger.decisions,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function sha256Hex(contents: string | Uint8Array): string {
  return createHash("sha256").update(contents).digest("hex");
}

/** Serialize the decisions appended by one write as segment `index` (v2 envelope). */
export function serializeCurationLedgerSegment(
  index: number,
  head: CurationLedger,
  decisions: readonly unknown[],
): string {
  return `${JSON.stringify({
    schemaVersion: CURATION_LEDGER_SEGMENT_SCHEMA_VERSION,
    segment: index,
    description: `${head.description} Append segment ${index}; segment 0000 holds the frozen v1 snapshot.`,
    decisionFields: head.decisionFields,
    allowedDecisions: head.allowedDecisions,
    historicalWorkTypeAliases: CURATION_LEDGER_HISTORICAL_WORK_TYPE_ALIASES,
    decisions,
  }, null, 2)}\n`;
}

export interface CurationLedgerReadOptions {
  /** Pinned segment `0000` digest; tests pass their fixture's. */
  segment0000Sha256?: string;
}

export interface CurationLedgerSegmentRef {
  path: string;
  sha256: string;
}

export interface ReadCurationLedgerResult {
  ledger: CurationLedger;
  /**
   * Single file: SHA-256 of its bytes. Segmented: SHA-256 over the ordered
   * `name<TAB>sha256` segment list, so any segment edit, removal or concurrent
   * append changes it.
   */
  sha256: string;
  /** Single-file bytes; segmented reads leave it empty. */
  text: string;
  /** Ordered segments of a segmented ledger; absent for the single file. */
  segments?: readonly CurationLedgerSegmentRef[];
}

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Resolve a ledger path to its layout. A directory is a segmented ledger; a
 * missing `<ledger>.json` whose sibling `<ledger>/` exists resolves to that
 * directory, so legacy `--ledger <file>` flags keep working after the
 * cutover. A segment file is refused (it would read only
 * part of history), as is a file and directory present side by side, whichever
 * of the two paths is passed.
 */
export function resolveCurationLedgerLayout(
  path: string,
): { layout: "file"; path: string } | { layout: "segmented"; directory: string } {
  const stat = statOrNull(path);
  if (stat?.isDirectory()) {
    const legacy = `${path.replace(/[\\/]+$/, "")}.json`;
    if (statOrNull(legacy) !== null) {
      throw new LedgerAppendError(
        "ledger-segment-invalid",
        `${legacy} and the segmented ledger ${path} both exist; refusing to pick one history`,
      );
    }
    return { layout: "segmented", directory: path };
  }
  if (stat !== null && CURATION_LEDGER_SEGMENT_FILE.test(basename(path)) &&
    statOrNull(join(dirname(path), "0000.json"))?.isFile()) {
    throw new LedgerAppendError(
      "ledger-segment-invalid",
      `${path} is one segment of the segmented ledger ${dirname(path)}; pass the ledger path or directory instead`,
    );
  }
  const sibling = path.endsWith(".json") ? path.slice(0, -".json".length) : null;
  if (sibling !== null && statOrNull(sibling)?.isDirectory()) {
    if (stat !== null) {
      throw new LedgerAppendError(
        "ledger-segment-invalid",
        `${path} and the segmented ledger ${sibling} both exist; refusing to pick one history`,
      );
    }
    return { layout: "segmented", directory: sibling };
  }
  return { layout: "file", path };
}

function parseLedgerJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new LedgerAppendError(
      "ledger-envelope-invalid",
      `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const CURATION_LEDGER_STAGE_FILE =
  /^\.ledger-append-[0-9]{4}-[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

function readSegmentedCurationLedger(
  directory: string,
  options: CurationLedgerReadOptions,
): ReadCurationLedgerResult {
  const names = readdirSync(directory).filter((name) => !CURATION_LEDGER_STAGE_FILE.test(name)).sort();
  const stray = names.find((name, index) =>
    CURATION_LEDGER_SEGMENT_FILE.exec(name)?.[1] !== String(index).padStart(4, "0"));
  if (names.length === 0 || stray !== undefined) {
    throw new LedgerAppendError(
      "ledger-segment-invalid",
      `${directory} must hold only contiguous NNNN.json segments from 0000 (found ${stray ?? "none"})`,
    );
  }
  const segments: CurationLedgerSegmentRef[] = [];
  const values: unknown[] = [];
  for (const name of names) {
    const path = join(directory, name);
    const bytes = readFileSync(path);
    segments.push({ path, sha256: sha256Hex(bytes) });
    values.push(parseLedgerJson(bytes.toString("utf8"), path));
  }
  const pinned = options.segment0000Sha256 ?? CURATION_LEDGER_SEGMENT_0000_SHA256;
  if (segments[0]!.sha256 !== pinned) {
    throw new LedgerAppendError(
      "ledger-segment-invalid",
      `${segments[0]!.path} is immutable: SHA-256 ${segments[0]!.sha256} does not match the pinned ${pinned}`,
    );
  }
  const list = segments.map((segment) => `${basename(segment.path)}\t${segment.sha256}\n`).join("");
  return { ledger: parseCurationLedger(values), sha256: sha256Hex(list), text: "", segments };
}

export function readCurationLedger(
  path: string = CURATION_LEDGER_PATH,
  options: CurationLedgerReadOptions = {},
): ReadCurationLedgerResult {
  const source = resolveCurationLedgerLayout(path);
  if (source.layout === "segmented") return readSegmentedCurationLedger(source.directory, options);
  const text = readFileSync(source.path, "utf8");
  const value = parseLedgerJson(text, source.path);
  // A single file is exactly one v1 envelope object; a top-level array would
  // otherwise be read as a segment list (and `[]` must never pass as empty).
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LedgerAppendError("ledger-envelope-invalid", `${source.path} must hold one v1 envelope object`);
  }
  return { ledger: parseCurationLedger(value), sha256: sha256Hex(text), text };
}

/** Deterministic JSON for comparison only; historical evidence may hold unsafe numbers. */
export function canonicalLedgerJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalLedgerJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalLedgerJson(record[key])}`);
  return `{${fields.join(",")}}`;
}

const COMPACTION_SNAPSHOT_KEYS: ReadonlySet<string> = new Set([
  "trailingOutcomeCount",
  "trailingOutcomeDecision",
  "compactedPriorDecisionSha256s",
  "compactedPriorEvidenceSha256s",
]);

function stripCompactionMetadata<T extends Record<string, unknown>>(decision: T): T {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(decision)) {
    if (!COMPACTION_SNAPSHOT_KEYS.has(key)) copy[key] = decision[key];
  }
  return copy as T;
}

function decisionFingerprint(decision: unknown): string {
  return canonicalLedgerJson(decision);
}

/** Content hash of a decision excluding compaction snapshot metadata. */
function decisionContentSha256(decision: Record<string, unknown>): string {
  return sha256Hex(canonicalLedgerJson(stripCompactionMetadata(decision)));
}

function envelopeFingerprint(ledger: CurationLedger): string {
  return canonicalLedgerJson({
    schemaVersion: ledger.schemaVersion,
    description: ledger.description,
    decisionFields: ledger.decisionFields,
    allowedDecisions: ledger.allowedDecisions,
    ...(ledger.compactedFrom === undefined ? {} : { compactedFrom: ledger.compactedFrom }),
  });
}

const DURABLE_URL_CANDIDATE_RE = /\bhttps?:\/\/[^\s`"'<>)\]]+/gi;
const TRACKED_REPO_PATH_RE =
  /(?:^|[\s`"'(,;:[{])((?:\.github|\.agents|shared|worker|src|scripts|docs|functions|data|public)\/[^\s`"'),;:\]}]+)/g;
const R2_KEY_RE = /(?:^|[\s`"'(,;:[{])((?:r2:\/\/|captures\/|pinned\/)[^\s`"'),;:\]}]+)/g;
const SHA256_TOKEN_RE = /\b[0-9a-f]{64}\b/i;
const AGENTS_PATH_RE = /(?:^|[\s`"'(,;:[{])(agents\/[^\s`"'),;:\]}]+)/g;
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

let cachedTrackedRepoFiles: { root: string; files: ReadonlySet<string> } | null = null;

/** Cached git-tracked repository file paths (never gitignored or nonexistent paths). */
export function getTrackedRepoFiles(repoRoot = DEFAULT_REPO_ROOT): ReadonlySet<string> {
  const normalizedRoot = resolve(repoRoot);
  if (cachedTrackedRepoFiles?.root === normalizedRoot) return cachedTrackedRepoFiles.files;
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: normalizedRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const files = new Set(output.split("\0").filter(Boolean));
  cachedTrackedRepoFiles = { root: normalizedRoot, files };
  return files;
}

function evidenceEntryText(entry: unknown): string {
  return typeof entry === "string" ? entry : JSON.stringify(entry);
}

function isLoopbackOrPrivateHost(rawHostname: string): boolean {
  const lowered = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Strip a single trailing DNS root dot so `localhost.` / `service.internal.` cannot bypass label checks.
  const host = lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
  if (!host) return true;
  if (host.includes(":")) {
    // Reject all loopback/unspecified/link-local/ULA/IPv4-mapped IPv6 literals and raw IPv6 hosts without a domain.
    return true;
  }
  const labels = host.split(".");
  if (labels.some((label) => label.length === 0)) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return true;
    }
  }
  return labels.length < 2;
}

/** Validate one standalone HTTP(S) URL with a non-loopback, non-private domain host. */
export function isDurablePublicUrl(rawUrl: string, { requireHttps = false }: { requireHttps?: boolean } = {}): boolean {
  if (!rawUrl || /\s/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (requireHttps ? parsed.protocol !== "https:" : parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    return !isLoopbackOrPrivateHost(parsed.hostname);
  } catch {
    return false;
  }
}

function hasDurableUrl(text: string): boolean {
  DURABLE_URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURABLE_URL_CANDIDATE_RE.exec(text)) !== null) {
    const cleaned = match[0].replace(/[.,;:]+$/, "");
    if (isDurablePublicUrl(cleaned)) return true;
  }
  return false;
}

function stripTrailingLineRange(path: string): string {
  const colon = path.lastIndexOf(":");
  if (colon < 0) return path;
  const suffix = path.slice(colon + 1);
  if (/^\d+$/.test(suffix)) return path.slice(0, colon);
  const dash = suffix.indexOf("-");
  if (dash > 0 && /^\d+$/.test(suffix.slice(0, dash)) && /^\d+$/.test(suffix.slice(dash + 1))) {
    return path.slice(0, colon);
  }
  return path;
}

function hasTrackedRepoPath(text: string, trackedFiles: ReadonlySet<string>): boolean {
  TRACKED_REPO_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRACKED_REPO_PATH_RE.exec(text)) !== null) {
    const raw = match[1]!.replace(/[.,;:]+$/, "");
    if (raw.includes("\\")) continue;
    const withoutFragment = stripTrailingLineRange(raw.split("#", 1)[0]!);
    if (!withoutFragment || withoutFragment.split("/").includes("..")) continue;
    const normalized = posix.normalize(withoutFragment);
    if (normalized !== withoutFragment || normalized.startsWith("../") || normalized === "..") continue;
    if (trackedFiles.has(normalized)) return true;
  }
  return false;
}

function hasDurableR2Key(text: string): boolean {
  if (!SHA256_TOKEN_RE.test(text)) return false;
  R2_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = R2_KEY_RE.exec(text)) !== null) {
    const raw = match[1]!.replace(/[.,;:]+$/, "");
    if (raw.includes("\\") || raw.split("/").includes("..")) continue;
    return true;
  }
  return false;
}

export interface DurableEvidenceOptions {
  trackedFiles?: ReadonlySet<string>;
}

/**
 * Whether one evidence entry names a durable source: an HTTP(S) URL with a
 * non-loopback/non-private domain host, an existing git-tracked repository
 * path (never gitignored `agents/`, generated files, nonexistent paths, or
 * path traversal), or an R2 object key paired with a 64-hex SHA-256 digest.
 */
export function hasDurableEvidenceEntry(text: string, options: DurableEvidenceOptions = {}): boolean {
  if (hasDurableUrl(text) || hasDurableR2Key(text)) return true;
  return hasTrackedRepoPath(text, options.trackedFiles ?? getTrackedRepoFiles());
}

/** Whether a decision's evidence array includes at least one durable source. */
export function hasDurableLedgerEvidence(
  evidence: readonly unknown[],
  options: DurableEvidenceOptions = {},
): boolean {
  return evidence.some((entry) => hasDurableEvidenceEntry(evidenceEntryText(entry), options));
}

/** Unique gitignored `agents/` paths cited in an evidence array, sorted deterministically. */
export function extractAgentsEvidencePaths(evidence: readonly unknown[]): string[] {
  const paths = new Set<string>();
  for (const entry of evidence) {
    const text = evidenceEntryText(entry);
    AGENTS_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AGENTS_PATH_RE.exec(text)) !== null) {
      const cleaned = match[1]!.replace(/[.,;:]+$/, "");
      if (cleaned.length > "agents/".length) paths.add(cleaned);
    }
  }
  return [...paths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** True when a row cites gitignored `agents/` paths and carries no durable evidence. */
export function isAgentsOnlyLedgerEvidence(
  evidence: readonly unknown[],
  options: DurableEvidenceOptions = {},
): boolean {
  return extractAgentsEvidencePaths(evidence).length > 0 && !hasDurableLedgerEvidence(evidence, options);
}

export interface EphemeralEvidenceQueueEntry {
  claimGroupId: string;
  workType: string;
  decision: CurationDecision;
  reviewedAt: string;
  reviewer: string;
  agentsPaths: readonly string[];
}

/**
 * Passive re-verification queue for historical ledger groups whose latest
 * decision cites only gitignored `agents/` paths without any durable URL,
 * tracked repo path, or R2 key + SHA-256. Never mutates immutable segment 0000.
 */
export function listAgentsOnlyEvidenceQueue(
  decisions: readonly CurationLedgerDecision[],
  options: DurableEvidenceOptions = {},
): EphemeralEvidenceQueueEntry[] {
  const latest = indexLatestCurationDecisions(decisions);
  const queue: EphemeralEvidenceQueueEntry[] = [];
  for (const { decision } of latest.values()) {
    if (!isAgentsOnlyLedgerEvidence(decision.evidence, options)) continue;
    queue.push({
      claimGroupId: decision.claimGroupId,
      workType: decision.workType,
      decision: decision.decision,
      reviewedAt: decision.reviewedAt,
      reviewer: decision.reviewer,
      agentsPaths: extractAgentsEvidencePaths(decision.evidence),
    });
  }
  return queue.sort((left, right) =>
    left.claimGroupId < right.claimGroupId ? -1 : left.claimGroupId > right.claimGroupId ? 1 : 0,
  );
}

/**
 * Validate one candidate against the current schema and vocabulary. Roster
 * order is preserved by the zod object so written decisions are stable.
 */
export function validateNewCurationLedgerDecision(
  candidate: unknown,
  ledger: CurationLedger,
): NewCurationLedgerDecision {
  const parsed = NewCurationLedgerDecisionSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new LedgerAppendError("decision-schema-invalid", describeIssues(parsed.error));
  }
  const decision = parsed.data as NewCurationLedgerDecision;
  if (!CURATION_WORK_TYPES.has(decision.workType as WorkType)) {
    throw new LedgerAppendError(
      "unknown-work-type",
      `${decision.claimGroupId}: ${decision.workType} is not a current missing-data work type`,
    );
  }
  if (!CURATION_RESOLUTION_MODES.has(decision.resolutionMode as ResolutionMode)) {
    throw new LedgerAppendError(
      "unknown-resolution-mode",
      `${decision.claimGroupId}: ${decision.resolutionMode} is not a current resolution mode`,
    );
  }
  const groupPrefix = decision.claimGroupId.slice(0, decision.claimGroupId.indexOf(":"));
  if (decision.claimGroupId.indexOf(":") <= 0 || groupPrefix !== decision.workType) {
    throw new LedgerAppendError(
      "claim-group-work-type-mismatch",
      `${decision.claimGroupId} does not start with its workType ${decision.workType}`,
    );
  }
  if (decision.decision === "defer" && decision.sentinels.length === 0) {
    throw new LedgerAppendError(
      "defer-requires-sentinel",
      `${decision.claimGroupId}: a defer must record at least one sentinel`,
    );
  }
  if (!hasDurableLedgerEvidence(decision.evidence)) {
    const detail = isAgentsOnlyLedgerEvidence(decision.evidence)
      ? "evidence cites only gitignored agents/ paths; include at least one durable URL, tracked repo path, or R2 key + SHA-256"
      : "evidence must include at least one durable URL, tracked repo path, or R2 key + SHA-256";
    throw new LedgerAppendError("evidence-not-durable", `${decision.claimGroupId}: ${detail}`);
  }
  const unpark = decision.unpark;
  if (unpark) {
    if (!hasDurableLedgerEvidence(unpark.evidence)) {
      throw new LedgerAppendError(
        "evidence-not-durable",
        `${decision.claimGroupId}: unpark evidence must include at least one durable URL, tracked repo path, or R2 key + SHA-256`,
      );
    }
    const priorEvidenceDigests = new Set<string>();
    for (const entry of ledger.decisions) {
      if (entry.claimGroupId !== decision.claimGroupId) continue;
      for (const item of entry.evidence) {
        if (typeof item === "string") priorEvidenceDigests.add(sha256Hex(item));
      }
      if (Array.isArray(entry.compactedPriorEvidenceSha256s)) {
        for (const digest of entry.compactedPriorEvidenceSha256s) {
          priorEvidenceDigests.add(digest);
        }
      }
    }
    if (!unpark.evidence.some((entry) => !priorEvidenceDigests.has(sha256Hex(entry)))) {
      throw new LedgerAppendError(
        "unpark-evidence-not-new",
        `${decision.claimGroupId}: unpark evidence must cite at least one source not already in the group history`,
      );
    }
  }
  return decision;
}

function decisionRunWeight(decision: CurationLedgerDecision | NewCurationLedgerDecision): number {
  const count = (decision as CurationLedgerDecision).trailingOutcomeCount;
  return typeof count === "number" && Number.isInteger(count) && count >= 1 ? count : 1;
}

function effectiveTrailingOutcome(decision: CurationLedgerDecision | NewCurationLedgerDecision): CurationDecision {
  const override = (decision as CurationLedgerDecision).trailingOutcomeDecision;
  return override ?? decision.decision;
}

function trailingOutcomeRun(
  decisions: readonly (CurationLedgerDecision | NewCurationLedgerDecision)[],
  claimGroupId: string,
  outcome: CurationDecision,
): number {
  let run = 0;
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index]!;
    if (decision.claimGroupId !== claimGroupId) continue;
    if (effectiveTrailingOutcome(decision) !== outcome) break;
    run += decisionRunWeight(decision);
  }
  return run;
}

export interface CompactCurationLedgerOptions {
  compactedAt: string;
  description?: string;
  sourceCommit?: string;
  sourceSegment0000Sha256?: string;
  sourceSegments?: readonly string[];
}

/**
 * Compact a ledger to one current-state decision per `claimGroupId` (selected by
 * `indexLatestCurationDecisions`, ordered deterministically by code units).
 * Retains:
 * - append-tail outcome & streak (`trailingOutcomeCount` / `trailingOutcomeDecision`)
 *   so churn parking stays invariant even when backdated rows sit at the tail;
 * - superseded decision content digests (`compactedPriorDecisionSha256s`) so
 *   replaying either the retained or any superseded historical decision fails
 *   closed as `duplicate-decision`;
 * - prior string evidence digests (`compactedPriorEvidenceSha256s`) so unpark
 *   validation still rejects previously cited evidence.
 */
export function compactCurationLedger(
  ledger: CurationLedger,
  options: CompactCurationLedgerOptions,
): CurationLedger {
  const latest = indexLatestCurationDecisions(ledger.decisions);
  const indicesByGroup = new Map<string, number[]>();
  for (let index = 0; index < ledger.decisions.length; index += 1) {
    const groupId = ledger.decisions[index]!.claimGroupId;
    const bucket = indicesByGroup.get(groupId);
    if (bucket) bucket.push(index);
    else indicesByGroup.set(groupId, [index]);
  }
  const groupIds = [...latest.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const compactedDecisions: CurationLedgerDecision[] = [];
  for (const claimGroupId of groupIds) {
    const { index: retainedIndex, decision } = latest.get(claimGroupId)!;
    const groupIndices = indicesByGroup.get(claimGroupId)!;
    const tailDecision = ledger.decisions[groupIndices[groupIndices.length - 1]!]!;
    const tailOutcome = effectiveTrailingOutcome(tailDecision);
    const tailRun = trailingOutcomeRun(ledger.decisions, claimGroupId, tailOutcome);
    const copy: CurationLedgerDecision = stripCompactionMetadata(decision);
    if (tailOutcome !== copy.decision) {
      copy.trailingOutcomeDecision = tailOutcome;
      copy.trailingOutcomeCount = tailRun;
    } else if (tailRun > 1) {
      copy.trailingOutcomeCount = tailRun;
    }

    const retainedDigest = decisionContentSha256(copy);
    const priorDecisionDigests = new Set<string>();
    const retainedEvidenceDigests = new Set<string>();
    for (const item of copy.evidence) {
      if (typeof item === "string") retainedEvidenceDigests.add(sha256Hex(item));
    }
    const priorEvidenceDigests = new Set<string>();

    for (const idx of groupIndices) {
      const row = ledger.decisions[idx]!;
      if (Array.isArray(row.compactedPriorDecisionSha256s)) {
        for (const digest of row.compactedPriorDecisionSha256s) {
          if (digest !== retainedDigest) priorDecisionDigests.add(digest);
        }
      }
      if (Array.isArray(row.compactedPriorEvidenceSha256s)) {
        for (const digest of row.compactedPriorEvidenceSha256s) {
          if (!retainedEvidenceDigests.has(digest)) priorEvidenceDigests.add(digest);
        }
      }
      if (idx !== retainedIndex) {
        const rowDigest = decisionContentSha256(row);
        if (rowDigest !== retainedDigest) priorDecisionDigests.add(rowDigest);
        for (const item of row.evidence) {
          if (typeof item === "string") {
            const digest = sha256Hex(item);
            if (!retainedEvidenceDigests.has(digest)) priorEvidenceDigests.add(digest);
          }
        }
      }
    }

    if (priorDecisionDigests.size > 0) {
      copy.compactedPriorDecisionSha256s = [...priorDecisionDigests].sort();
    }
    if (priorEvidenceDigests.size > 0) {
      copy.compactedPriorEvidenceSha256s = [...priorEvidenceDigests].sort();
    }
    compactedDecisions.push(copy);
  }
  const sourceDecisionCount = ledger.decisions.length;
  const retainedClaimGroupCount = compactedDecisions.length;
  const compactedFrom: CurationLedgerCompactedFrom = {
    compactedAt: options.compactedAt,
    ...(options.sourceCommit === undefined ? {} : { sourceCommit: options.sourceCommit }),
    ...(options.sourceSegment0000Sha256 === undefined ? {} : { sourceSegment0000Sha256: options.sourceSegment0000Sha256 }),
    sourceSegments: options.sourceSegments && options.sourceSegments.length > 0 ? [...options.sourceSegments] : ["0000.json"],
    sourceDecisionCount,
    retainedClaimGroupCount,
    supersededDecisionCount: sourceDecisionCount - retainedClaimGroupCount,
  };
  return parseCurationLedger({
    schemaVersion: CURATION_LEDGER_SCHEMA_VERSION,
    description: options.description ?? ledger.description,
    decisionFields: [...ledger.decisionFields],
    allowedDecisions: [...ledger.allowedDecisions],
    compactedFrom,
    decisions: compactedDecisions,
  });
}

export interface AppendCurationLedgerInput {
  ledger: CurationLedger;
  decisions: readonly unknown[];
  /** Claim groups whose latest named trigger demonstrably fired in this batch. */
  triggerFiredGroups?: Iterable<string>;
}

export interface AppendCurationLedgerResult {
  ledger: CurationLedger;
  appended: readonly NewCurationLedgerDecision[];
}

/**
 * Append decisions to an in-memory ledger. The whole batch is validated before
 * anything is appended, so a rejected candidate never leaves a partial write.
 */
export function appendCurationLedgerDecisions(
  input: AppendCurationLedgerInput,
): AppendCurationLedgerResult {
  if (input.decisions.length === 0) {
    throw new LedgerAppendError("decision-input-invalid", "no decisions were supplied");
  }
  const contentDigests = new Set<string>();
  for (const entry of input.ledger.decisions) {
    contentDigests.add(decisionContentSha256(entry));
    if (Array.isArray(entry.compactedPriorDecisionSha256s)) {
      for (const digest of entry.compactedPriorDecisionSha256s) {
        contentDigests.add(digest);
      }
    }
  }
  const triggerFired = new Set(input.triggerFiredGroups ?? []);
  const next: Array<CurationLedgerDecision | NewCurationLedgerDecision> = [...input.ledger.decisions];
  const appended: NewCurationLedgerDecision[] = [];
  for (const [index, candidate] of input.decisions.entries()) {
    let decision: NewCurationLedgerDecision;
    try {
      decision = validateNewCurationLedgerDecision(candidate, { ...input.ledger, decisions: next as CurationLedgerDecision[] });
    } catch (error) {
      if (error instanceof LedgerAppendError) {
        const candidateGroup =
          typeof candidate === "object" && candidate !== null && "claimGroupId" in candidate
            && typeof candidate.claimGroupId === "string"
            ? candidate.claimGroupId
            : "<unknown group>";
        throw new LedgerAppendError(
          error.reason,
          `decisions.${index} (${candidateGroup}): ` + error.message.slice(error.reason.length + 2),
        );
      }
      throw error;
    }
    const contentDigest = decisionContentSha256(decision as unknown as Record<string, unknown>);
    if (contentDigests.has(contentDigest)) {
      throw new LedgerAppendError(
        "duplicate-decision",
        `decisions.${index} (${decision.claimGroupId}) already exists in the ledger`,
      );
    }
    if (decision.unpark === undefined && !triggerFired.has(decision.claimGroupId)) {
      const run = trailingOutcomeRun(next, decision.claimGroupId, decision.decision);
      if (run >= 3) {
        throw new LedgerAppendError(
          "parked-repeated-outcome",
          `${decision.claimGroupId}: ${decision.decision} would be identical outcome ${run + 1}; ` +
            "cite unpark evidence or record the fired trigger",
        );
      }
    }
    contentDigests.add(contentDigest);
    next.push(decision);
    appended.push(decision);
  }
  // Appended rows passed the new-decision schema above; historical rows were
  // validated on read, so the union narrows to the stored decision shape.
  const ledger: CurationLedger = { ...input.ledger, decisions: next as CurationLedgerDecision[] };
  assertCurationLedgerAppendOnly(input.ledger, ledger);
  return { ledger, appended };
}

/**
 * Reject any write that would edit, reorder or drop an existing decision.
 * Appends are the only allowed mutation. A segmented ledger is compared as the
 * ordered concatenation of its segments (what `readCurationLedger` returns), so
 * a row moved across a segment boundary is a modification too.
 */
export function assertCurationLedgerAppendOnly(
  previous: CurationLedger,
  next: CurationLedger,
): void {
  if (envelopeFingerprint(previous) !== envelopeFingerprint(next)) {
    throw new LedgerAppendError(
      "append-only-violation",
      "ledger envelope metadata changed; only decisions may be appended",
    );
  }
  if (next.decisions.length < previous.decisions.length) {
    throw new LedgerAppendError(
      "append-only-violation",
      `refusing to shrink the ledger from ${previous.decisions.length} to ${next.decisions.length} decisions`,
    );
  }
  for (const [index, decision] of previous.decisions.entries()) {
    if (decisionFingerprint(decision) !== decisionFingerprint(next.decisions[index])) {
      throw new LedgerAppendError(
        "append-only-violation",
        `decisions.${index} (${decision.claimGroupId}) was modified or removed`,
      );
    }
  }
}

export interface WriteCurationLedgerInput extends CurationLedgerReadOptions {
  path: string;
  ledger: CurationLedger;
  /** `sha256` from the read before the append (optimistic concurrency). */
  expectedSha256?: string;
}

interface CompactionJournal {
  schemaVersion: 1;
  targetAbs: string;
  stageDir: string;
  backupDir: string;
  prevSha: string;
  nextSha: string;
  pinSourcePath: string | null;
}

const PIN_CONSTANT_PATTERN =
  /^(export const CURATION_LEDGER_SEGMENT_0000_SHA256 =\n\s*)"([0-9a-f]{64})";$/m;
const SCRIPT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CANONICAL_DEFAULT_LEDGER_PATH = resolve(SCRIPT_REPO_ROOT, CURATION_LEDGER_PATH);

function canonicalLedgerPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function ledgerLockPath(targetAbs: string): string {
  return join(dirname(targetAbs), `.${basename(targetAbs)}.lock`);
}

function ledgerCompactionJournalPath(targetAbs: string): string {
  return join(dirname(targetAbs), `.${basename(targetAbs)}.compact.journal.json`);
}

function isDeadLocalLockPayload(raw: string): boolean {
  if (!raw.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const record = parsed as Record<string, unknown>;
  if (record.host !== hostname()) return false;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  try {
    process.kill(record.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

function tryReclaimDeadLocalLock(lockPath: string): boolean {
  let observed: string;
  try {
    observed = readFileSync(lockPath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
  if (!isDeadLocalLockPayload(observed)) return false;
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd: number;
  try {
    reclaimFd = fs.openSync(reclaimPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw error;
  }
  try {
    let current: string;
    try {
      current = readFileSync(lockPath, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT";
    }
    if (current !== observed || !isDeadLocalLockPayload(current)) return false;
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    return true;
  } finally {
    try {
      fs.closeSync(reclaimFd);
    } catch {
      // Ignore close error on cleanup.
    }
    try {
      unlinkSync(reclaimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
}

function resolveLockTargetAbs(path: string): string {
  const source = resolveCurationLedgerLayout(path);
  if (source.layout === "segmented") return canonicalLedgerPath(source.directory);
  // If an interrupted compaction moved `<dir>` to backup, recover on the directory target.
  const abs = canonicalLedgerPath(source.path);
  if (statOrNull(ledgerCompactionJournalPath(abs)) !== null) return abs;
  if (source.path.endsWith(".json")) {
    const dirCandidate = canonicalLedgerPath(source.path.slice(0, -".json".length));
    if (statOrNull(ledgerCompactionJournalPath(dirCandidate)) !== null) return dirCandidate;
  }
  return abs;
}

function reconcileCompactionJournalUnderLock(targetAbs: string): "none" | "rolled-back" | "completed" {
  const journalPath = ledgerCompactionJournalPath(targetAbs);
  if (statOrNull(journalPath) === null) return "none";
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as CompactionJournal;
  if (journal.schemaVersion !== 1 || canonicalLedgerPath(journal.targetAbs) !== canonicalLedgerPath(targetAbs)) {
    throw new LedgerAppendError("ledger-segment-invalid", `invalid compaction journal at ${journalPath}`);
  }
  const hasTarget = statOrNull(targetAbs)?.isDirectory() ?? false;
  const hasBackup = statOrNull(journal.backupDir)?.isDirectory() ?? false;
  const hasStage = statOrNull(journal.stageDir)?.isDirectory() ?? false;

  // Crash between rename(dir -> backup) and rename(stage -> dir): restore backup.
  if (!hasTarget && hasBackup) {
    fs.renameSync(journal.backupDir, targetAbs);
    if (hasStage) rmSync(journal.stageDir, { recursive: true, force: true });
    unlinkSync(journalPath);
    return "rolled-back";
  }

  if (hasTarget) {
    const live0000 = join(targetAbs, "0000.json");
    const liveSha = statOrNull(live0000)?.isFile() ? sha256Hex(readFileSync(live0000)) : null;

    // Crash between journal publication and rename 1 (or interrupted rollback):
    // prior generation is still live with no backup -> verify pin and clean abandoned stage/journal.
    if (!hasBackup && liveSha === journal.prevSha) {
      if (journal.pinSourcePath !== null) {
        const pinText = readFileSync(journal.pinSourcePath, "utf8");
        const match = PIN_CONSTANT_PATTERN.exec(pinText);
        if (!match || match[2] !== journal.prevSha) {
          throw new LedgerAppendError(
            "ledger-changed",
            `compaction recovery pin mismatch in ${journal.pinSourcePath} (expected ${journal.prevSha})`,
          );
        }
      }
      if (hasStage) rmSync(journal.stageDir, { recursive: true, force: true });
      unlinkSync(journalPath);
      return "rolled-back";
    }

    // Crash after rename(stage -> dir): finish pin update if needed and clean backup.
    if (liveSha === journal.nextSha) {
      if (journal.pinSourcePath !== null) {
        const pinText = readFileSync(journal.pinSourcePath, "utf8");
        const match = PIN_CONSTANT_PATTERN.exec(pinText);
        if (!match) {
          throw new LedgerAppendError(
            "ledger-segment-invalid",
            `${journal.pinSourcePath} does not declare CURATION_LEDGER_SEGMENT_0000_SHA256`,
          );
        }
        if (match[2] === journal.prevSha) {
          atomicWriteFileSync(
            journal.pinSourcePath,
            pinText.replace(PIN_CONSTANT_PATTERN, `$1"${journal.nextSha}";`),
          );
        } else if (match[2] !== journal.nextSha) {
          // Unexpected pin state; roll back to backup if available.
          if (hasBackup) {
            const aside = hasStage ? `${journal.stageDir}-rollback` : journal.stageDir;
            fs.renameSync(targetAbs, aside);
            fs.renameSync(journal.backupDir, targetAbs);
            rmSync(aside, { recursive: true, force: true });
            unlinkSync(journalPath);
            return "rolled-back";
          }
          throw new LedgerAppendError(
            "ledger-changed",
            `compaction recovery pin mismatch in ${journal.pinSourcePath} (${match[2]})`,
          );
        }
      }
      if (hasBackup) rmSync(journal.backupDir, { recursive: true, force: true });
      if (hasStage) rmSync(journal.stageDir, { recursive: true, force: true });
      unlinkSync(journalPath);
      return "completed";
    }
  }

  throw new LedgerAppendError(
    "ledger-segment-invalid",
    `cannot safely reconcile interrupted compaction journal at ${journalPath}`,
  );
}

function withCurationLedgerLock<T>(
  targetAbs: string,
  fn: (recovery: "none" | "rolled-back" | "completed") => T,
): T {
  const lockPath = ledgerLockPath(targetAbs);
  const lockPayload = `${JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() })}\n`;
  let lockFd: number | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      lockFd = fs.openSync(lockPath, "wx");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      if (attempt === 0 && tryReclaimDeadLocalLock(lockPath)) {
        continue;
      }
      throw new LedgerAppendError(
        "ledger-changed",
        `ledger lock ${lockPath} is already held by another writer`,
      );
    }
  }
  if (lockFd === null) {
    throw new LedgerAppendError("ledger-changed", `could not acquire ledger lock ${lockPath}`);
  }
  try {
    fs.writeSync(lockFd, lockPayload);
    const recovery = reconcileCompactionJournalUnderLock(targetAbs);
    return fn(recovery);
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {
      // Ignore close error on cleanup.
    }
    try {
      if (readFileSync(lockPath, "utf8") === lockPayload) {
        unlinkSync(lockPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
}

/**
 * Recover a ledger directory whose compaction was interrupted (e.g. SIGKILL
 * before rename 1, mid-swap, or before pin write) and reclaim any proven-dead local lockfile.
 */
export function recoverInterruptedCompaction(path: string = CURATION_LEDGER_PATH): "none" | "rolled-back" | "completed" {
  return withCurationLedgerLock(resolveLockTargetAbs(path), (recovery) => recovery);
}

/**
 * Persist an appended ledger. Both normal appends and compactions acquire the
 * same exclusive lock so neither can interleave with the other. The on-disk
 * ledger is re-read under lock to prove history is preserved and detect
 * concurrent writes. A single file is rewritten atomically; a segmented ledger
 * only gains its next segment, written in full to a sibling temporary and
 * hard-linked into place, so a failed write never leaves a truncated segment
 * and an existing segment is never overwritten.
 */
export function writeCurationLedger(input: WriteCurationLedgerInput): void {
  const targetAbs = resolveLockTargetAbs(input.path);
  withCurationLedgerLock(targetAbs, () => {
    const source = resolveCurationLedgerLayout(input.path);
    let existing: ReadCurationLedgerResult | null = null;
    try {
      existing = readCurationLedger(input.path, input);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    if (existing === null) {
      if (input.expectedSha256 !== undefined) {
        throw new LedgerAppendError("ledger-changed", `${input.path} disappeared after it was read`);
      }
    } else {
      if (input.expectedSha256 !== undefined && existing.sha256 !== input.expectedSha256) {
        throw new LedgerAppendError(
          "ledger-changed",
          `${input.path} changed after it was read; re-read it and retry the append`,
        );
      }
      assertCurationLedgerAppendOnly(existing.ledger, input.ledger);
    }
    if (source.layout === "segmented") {
      if (existing?.segments === undefined) {
        throw new LedgerAppendError("ledger-changed", `${source.directory} disappeared after it was read`);
      }
      const appended = input.ledger.decisions.slice(existing.ledger.decisions.length);
      if (appended.length === 0) return;
      const index = existing.segments.length;
      if (index > 9999) throw new LedgerAppendError("ledger-segment-invalid", "segment index space exhausted");
      const dir = resolve(source.directory);
      const parent = dirname(dir);
      const path = join(dir, `${String(index).padStart(4, "0")}.json`);
      const payload = serializeCurationLedgerSegment(index, existing.ledger, appended);
      const stageName = `.ledger-append-${basename(path, ".json")}-${process.pid}-${randomUUID()}.tmp`;
      // Prefer parent on the same device so dir stays spotless; fall back inside
      // dir for separate mounts or Linux same-device bind mounts (EXDEV on link).
      const stageDirs = statSync(dir).dev === statSync(parent).dev ? [parent, dir] : [dir];
      for (let i = 0; i < stageDirs.length; i++) {
        const temporary = join(stageDirs[i]!, stageName);
        try {
          fs.writeFileSync(temporary, payload, { flag: "wx", flush: true });
          // link(2) never replaces: a racing append that published first wins.
          fs.linkSync(temporary, path);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === "EXDEV" && i + 1 < stageDirs.length) continue;
          if (code === "EEXIST") {
            throw new LedgerAppendError("ledger-changed", `${path} was created concurrently; re-read and retry`);
          }
          throw error;
        } finally {
          try {
            unlinkSync(temporary);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
          }
        }
      }
      return;
    }
    const serialized = serializeCurationLedger(input.ledger);
    if (existing?.text === serialized) return;
    atomicWriteFileSync(input.path, serialized);
  });
}

export interface WriteCompactedCurationLedgerInput extends CurationLedgerReadOptions {
  path: string;
  ledger: CurationLedger;
  /** `sha256` from the read before compaction (optimistic concurrency). */
  expectedSha256: string;
  /** Optional source file defining `CURATION_LEDGER_SEGMENT_0000_SHA256` to update atomically with the swap. */
  pinSourcePath?: string;
  /** Test hook invoked after validating the staged generation and before swapping directories. */
  onAfterValidateStage?: () => void;
  /** Test hook invoked right after swapping the staged generation live, before pin write and backup removal. */
  onAfterSwap?: () => void;
  /** Test hook invoked during backup removal to exercise interrupted cleanup behavior. */
  onBeforeRemoveBackup?: (backupDir: string) => void;
}

/**
 * Persist a compacted ledger safely:
 * 1. Acquire the shared exclusive ledger lockfile (also used by `writeCurationLedger`)
 *    and reconcile any previously interrupted compaction journal.
 * 2. Re-read under lock and verify `expectedSha256` so concurrent appends abort fail-closed.
 * 3. Stage the new single-segment `0000.json` generation in a sibling directory and
 *    re-read/validate it against its exact SHA-256 before touching the live directory.
 * 4. Persist a sibling compaction journal before renaming, swap directories atomically
 *    (`dir -> backupDir`, `stageDir -> dir`), update any coordinated `pinSourcePath`
 *    (rolling back `dir` on exception; crash-recoverable via `recoverInterruptedCompaction`),
 *    and remove `backupDir` + journal.
 */
export function writeCompactedCurationLedger(input: WriteCompactedCurationLedgerInput): { segment0000Sha256: string } {
  const serialized = serializeCurationLedger(input.ledger);
  const nextSha = sha256Hex(serialized);
  const targetAbs = resolveLockTargetAbs(input.path);
  return withCurationLedgerLock(targetAbs, () => {
    const source = resolveCurationLedgerLayout(input.path);
    const current = readCurationLedger(input.path, input);
    if (current.sha256 !== input.expectedSha256) {
      throw new LedgerAppendError(
        "ledger-changed",
        `${input.path} changed after it was read; re-read it and retry compaction`,
      );
    }

    if (source.layout === "file") {
      parseCurationLedger(parseLedgerJson(serialized, source.path));
      atomicWriteFileSync(source.path, serialized);
      return { segment0000Sha256: nextSha };
    }

    const dirAbs = canonicalLedgerPath(source.directory);
    const parent = dirname(dirAbs);
    const currentPin = current.segments?.[0]?.sha256;
    if (currentPin === undefined) {
      throw new LedgerAppendError("ledger-segment-invalid", `${dirAbs} is missing segment 0000`);
    }
    let pinOriginal: string | undefined;
    let pinNext: string | undefined;
    const pinSourceAbs = input.pinSourcePath !== undefined ? resolve(input.pinSourcePath) : null;
    if (pinSourceAbs !== null) {
      pinOriginal = readFileSync(pinSourceAbs, "utf8");
      const match = PIN_CONSTANT_PATTERN.exec(pinOriginal);
      if (!match) {
        throw new LedgerAppendError(
          "ledger-segment-invalid",
          `${pinSourceAbs} does not declare CURATION_LEDGER_SEGMENT_0000_SHA256`,
        );
      }
      if (match[2] !== currentPin) {
        throw new LedgerAppendError(
          "ledger-changed",
          `${pinSourceAbs} pin (${match[2]}) does not match current segment 0000 (${currentPin})`,
        );
      }
      pinNext = pinOriginal.replace(PIN_CONSTANT_PATTERN, `$1"${nextSha}";`);
    }

    const runToken = `${process.pid}-${randomUUID()}`;
    const stageDir = join(parent, `.${basename(dirAbs)}.compact-stage-${runToken}`);
    const backupDir = join(parent, `.${basename(dirAbs)}.compact-prev-${runToken}`);
    const journalPath = ledgerCompactionJournalPath(dirAbs);
    let swapped = false;
    let movedOriginalToBackup = false;
    let journalWritten = false;
    try {
      mkdirSync(stageDir, { mode: 0o700 });
      fs.writeFileSync(join(stageDir, "0000.json"), serialized, { flag: "wx", flush: true });
      const validated = readCurationLedger(stageDir, { segment0000Sha256: nextSha });
      if (validated.segments?.length !== 1 || validated.ledger.decisions.length !== input.ledger.decisions.length) {
        throw new LedgerAppendError(
          "ledger-segment-invalid",
          `staged compaction generation failed validation (${validated.segments?.length ?? 0} segment(s))`,
        );
      }
      input.onAfterValidateStage?.();

      const journal: CompactionJournal = {
        schemaVersion: 1,
        targetAbs: dirAbs,
        stageDir,
        backupDir,
        prevSha: currentPin,
        nextSha,
        pinSourcePath: pinSourceAbs,
      };
      atomicWriteFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
      journalWritten = true;

      fs.renameSync(dirAbs, backupDir);
      movedOriginalToBackup = true;
      fs.renameSync(stageDir, dirAbs);
      swapped = true;
      input.onAfterSwap?.();
      if (pinSourceAbs !== null && pinNext !== undefined) {
        atomicWriteFileSync(pinSourceAbs, pinNext);
      }
    } catch (error) {
      if (swapped) {
        try {
          fs.renameSync(dirAbs, stageDir);
        } catch {
          // Best-effort move aside before restoring backup.
        }
      }
      if (movedOriginalToBackup && statOrNull(backupDir)?.isDirectory() && statOrNull(dirAbs) === null) {
        fs.renameSync(backupDir, dirAbs);
      }
      if (pinSourceAbs !== null && pinOriginal !== undefined) {
        try {
          if (readFileSync(pinSourceAbs, "utf8") !== pinOriginal) {
            atomicWriteFileSync(pinSourceAbs, pinOriginal);
          }
        } catch {
          // Preserve original error.
        }
      }
      if (journalWritten && statOrNull(dirAbs)?.isDirectory() && statOrNull(backupDir) === null) {
        try {
          unlinkSync(journalPath);
        } catch {
          // Preserve original error.
        }
      }
      throw error;
    } finally {
      if (statOrNull(stageDir) !== null) {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }

    // Backup and journal cleanup run only after the validated generation and pin are live.
    if (statOrNull(backupDir) !== null) {
      input.onBeforeRemoveBackup?.(backupDir);
      rmSync(backupDir, { recursive: true, force: true });
    }
    if (statOrNull(journalPath) !== null) {
      unlinkSync(journalPath);
    }
    return { segment0000Sha256: nextSha };
  });
}

/**
 * Parked state for the worklist renderer. A group is parked when its latest
 * decision is the third or later identical outcome and that decision did not
 * carry an explicit unpark. Parked groups stay in the registry and ledger.
 *
 * Computed in a single O(N) pass over `decisions` while preserving exact
 * latest-decision selection (max `reviewedAt`, ties to later append) and
 * append-tail streak semantics (including compacted `trailingOutcomeCount` /
 * `trailingOutcomeDecision` metadata).
 */
export function curationLedgerParkState(
  decisions: readonly CurationLedgerDecision[],
): ReadonlyMap<string, "parked" | "active"> {
  const groups = new Map<
    string,
    {
      latestDecision: CurationLedgerDecision;
      latestSec: number;
      tailOutcome: CurationDecision;
      tailRun: number;
    }
  >();
  for (const decision of decisions) {
    const sec = parseLedgerInstant(decision.reviewedAt) ?? Number.NEGATIVE_INFINITY;
    const outcome = effectiveTrailingOutcome(decision);
    const weight = decisionRunWeight(decision);
    const existing = groups.get(decision.claimGroupId);
    if (existing === undefined) {
      groups.set(decision.claimGroupId, {
        latestDecision: decision,
        latestSec: sec,
        tailOutcome: outcome,
        tailRun: weight,
      });
      continue;
    }
    if (sec >= existing.latestSec) {
      existing.latestDecision = decision;
      existing.latestSec = sec;
    }
    if (outcome === existing.tailOutcome) {
      existing.tailRun += weight;
    } else {
      existing.tailOutcome = outcome;
      existing.tailRun = weight;
    }
  }
  const state = new Map<string, "parked" | "active">();
  for (const [claimGroupId, entry] of groups) {
    const run = entry.tailOutcome === entry.latestDecision.decision ? entry.tailRun : 0;
    state.set(claimGroupId, run >= 3 && entry.latestDecision.unpark === undefined ? "parked" : "active");
  }
  return state;
}

/**
 * Latest decision per claim group: the greatest `reviewedAt`, ties to the later
 * appended row. The sweep checker selects the same way, so its per-row decision
 * index resolves to the same row here; taking the last array slot instead would
 * let a backdated append shadow the group's real latest decision.
 */
export function indexLatestCurationDecisions(
  decisions: readonly CurationLedgerDecision[],
): ReadonlyMap<string, { index: number; decision: CurationLedgerDecision }> {
  const latest = new Map<string, { index: number; decision: CurationLedgerDecision }>();
  for (const [index, decision] of decisions.entries()) {
    const current = latest.get(decision.claimGroupId);
    if (current === undefined) {
      latest.set(decision.claimGroupId, { index, decision });
      continue;
    }
    const candidateSec = parseLedgerInstant(decision.reviewedAt) ?? Number.NEGATIVE_INFINITY;
    const currentSec = parseLedgerInstant(current.decision.reviewedAt) ?? Number.NEGATIVE_INFINITY;
    if (candidateSec >= currentSec) latest.set(decision.claimGroupId, { index, decision });
  }
  return latest;
}

export interface ParsedLedgerSentinel {
  /** Machine-readable gap IDs whose absence completes the sentinel. */
  gapIds: string[];
  /** Machine-readable `(reasonCode, path)` pairs whose absence completes the sentinel. */
  reasonPairs: { reasonCode: string; pathKey: string }[];
  /** Reason codes recorded without a path; absent only when the code is absent. */
  reasonCodes: string[];
  /** False for prose sentinels or entries with no completion condition. */
  machineCheckable: boolean;
}

/**
 * Historical rows occasionally store one sentinel object instead of an array.
 * Normalize to a list for the applier without rewriting the stored row.
 */
export function ledgerSentinelList(decision: Pick<CurationLedgerDecision, "sentinels">): readonly unknown[] {
  const sentinels = decision.sentinels;
  if (Array.isArray(sentinels)) return sentinels;
  if (sentinels === null || sentinels === undefined) return [];
  return [sentinels];
}

/**
 * Normalize one ledger sentinel. Prose strings (including JSON-looking
 * strings) are informational only: they can never authorize a closure.
 */
export function parseLedgerSentinel(sentinel: unknown): ParsedLedgerSentinel {
  const result: ParsedLedgerSentinel = {
    gapIds: [],
    reasonPairs: [],
    reasonCodes: [],
    machineCheckable: false,
  };
  if (typeof sentinel === "string") {
    return result;
  }
  if (typeof sentinel !== "object" || sentinel === null || Array.isArray(sentinel)) {
    return result;
  }
  const record = sentinel as Record<string, unknown>;
  // `hasOwnProperty.call`, not ES2022 `Object.hasOwn`: the Worker-scoped
  // sentinel checker typechecks this module against an ES2021 lib.
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const hasGapCondition = hasOwn("doneWhenGapIdAbsent");
  const hasReasonCondition = hasOwn("doneWhenScoreReasonAbsent");
  if (!hasGapCondition && !hasReasonCondition) return result;
  let conditions = 0;
  const gap = record.doneWhenGapIdAbsent;
  if (typeof gap === "string" && gap.trim().length > 0) {
    result.gapIds.push(gap);
    conditions += 1;
  } else if (gap !== null && gap !== undefined) {
    return result;
  }
  const reason = record.doneWhenScoreReasonAbsent;
  if (typeof reason === "string" && reason.trim().length > 0) {
    result.reasonCodes.push(reason);
    conditions += 1;
  } else if (reason !== null && reason !== undefined) {
    if (typeof reason !== "object" || Array.isArray(reason)) return result;
    const reasonRecord = reason as Record<string, unknown>;
    if (typeof reasonRecord.reasonCode !== "string" || reasonRecord.reasonCode.trim().length === 0) {
      return result;
    }
    result.reasonPairs.push({
      reasonCode: reasonRecord.reasonCode,
      pathKey: canonicalLedgerJson(reasonRecord.path ?? null),
    });
    conditions += 1;
  }
  result.machineCheckable = conditions > 0;
  return result;
}

const USAGE = `Usage:
  npx tsx scripts/maintenance/ledger-append.ts --decisions <path> [options]
  npx tsx scripts/maintenance/ledger-append.ts --compact [options]
  npx tsx scripts/maintenance/ledger-append.ts --recover [--ledger <path>]
  npx tsx scripts/maintenance/ledger-append.ts --ephemeral-evidence-queue [--ledger <path>] [--json]

Validate new Safety Score v9 curation ledger decisions and append them to the
reviewed ledger, compact segments into a current-state snapshot per claimGroupId,
recover an interrupted compaction journal before re-running, or list historical
rows whose sole evidence is a gitignored agents/ path (passive re-verification queue).

Options:
  --decisions <path>         JSON file holding one decision object or an array (append mode)
  --compact                  Compact ledger to one current-state row per claimGroupId (conflicts with --decisions)
  --recover                  Reconcile an interrupted compaction journal and dead local lockfile before reading
  --ephemeral-evidence-queue List historical rows whose sole evidence is a gitignored agents/ path (read-only)
  --json                     Emit machine-readable JSON (with --ephemeral-evidence-queue)
  --compacted-at <iso>       Compaction date/timestamp for --compact (default: today UTC YYYY-MM-DD)
  --source-commit <sha>      Git commit SHA recorded in compactedFrom metadata (--compact only)
  --update-pin               Co-update CURATION_LEDGER_SEGMENT_0000_SHA256 in ledger-append.ts (--compact --write)
  --ledger <path>            Ledger segment directory or legacy file (default ${CURATION_LEDGER_PATH})
  --trigger-fired <group>    Claim group whose recorded trigger demonstrably fired;
                             repeatable. Without it a 4th identical outcome needs unpark evidence.
  --write                    Write to the ledger; without it the run is a preview
  --dry-run                  Explicit preview; conflicts with --write
  -h, --help                 Show this help

A decision must use the ledger's decisionFields roster, name a current work type
and resolution mode, and include at least one durable evidence reference (URL,
tracked repo path, or R2 key + SHA-256). Defer decisions must carry at least
one sentinel. Identical decisions are rejected, and normal appends never rewrite history.`;

interface AppendCliOutput {
  write(text: string): unknown;
}

function loadDecisionInput(path: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new LedgerAppendError(
      "decision-input-invalid",
      `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if ("decisions" in record || "decisionFields" in record || "schemaVersion" in record) {
      throw new LedgerAppendError(
        "decision-input-invalid",
        `${path} looks like a ledger envelope; pass only new decision records`,
      );
    }
    return [parsed];
  }
  throw new LedgerAppendError(
    "decision-input-invalid",
    `${path} must contain a decision object or an array of decisions`,
  );
}

export interface LedgerAppendIo {
  stdout: AppendCliOutput;
}

export function runLedgerAppendCli(
  argv: readonly string[],
  io: LedgerAppendIo = { stdout: process.stdout },
): number {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [
      ["write", "dry-run"],
      ["compact", "decisions"],
      ["compact", "trigger-fired"],
      ["update-pin", "decisions"],
      ["recover", "decisions"],
      ["recover", "compact"],
      ["recover", "write"],
      ["recover", "dry-run"],
      ["recover", "trigger-fired"],
      ["recover", "update-pin"],
      ["recover", "compacted-at"],
      ["recover", "source-commit"],
      ["ephemeral-evidence-queue", "decisions"],
      ["ephemeral-evidence-queue", "compact"],
      ["ephemeral-evidence-queue", "recover"],
      ["ephemeral-evidence-queue", "write"],
      ["ephemeral-evidence-queue", "dry-run"],
      ["ephemeral-evidence-queue", "trigger-fired"],
      ["ephemeral-evidence-queue", "update-pin"],
      ["ephemeral-evidence-queue", "compacted-at"],
      ["ephemeral-evidence-queue", "source-commit"],
    ],
    options: {
      decisions: { type: "string" },
      compact: { type: "boolean" },
      recover: { type: "boolean" },
      "ephemeral-evidence-queue": { type: "boolean" },
      json: { type: "boolean" },
      "compacted-at": { type: "string" },
      "source-commit": { type: "string" },
      "update-pin": { type: "boolean" },
      ledger: { type: "string" },
      "trigger-fired": { type: "string", multiple: true },
      write: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, io.stdout)) return 0;
  const ledgerPath = typeof values.ledger === "string" ? values.ledger : CURATION_LEDGER_PATH;
  if (values["ephemeral-evidence-queue"] === true) {
    const existing = readCurationLedger(ledgerPath);
    const queue = listAgentsOnlyEvidenceQueue(existing.ledger.decisions);
    if (values.json === true) {
      io.stdout.write(`${JSON.stringify({ ledgerPath, count: queue.length, entries: queue }, null, 2)}\n`);
    } else {
      const lines = [
        `Ephemeral agents/-only evidence re-verification queue (${ledgerPath}): ${queue.length} claim group(s)`,
        ...queue.map((entry) => `  - ${entry.claimGroupId} (${entry.decision} @ ${entry.reviewedAt}): ${entry.agentsPaths.join(", ")}`),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return queue.length;
  }
  assertCliUsage(values.json !== true, "--json is only supported with --ephemeral-evidence-queue");
  if (values.recover === true) {
    const recovery = recoverInterruptedCompaction(ledgerPath);
    const note = recovery === "completed"
      ? "Run a fresh CLI invocation so Node reloads any updated segment 0000 pin."
      : recovery === "rolled-back"
        ? "Original pre-compaction ledger restored."
        : "No interrupted compaction journal found.";
    io.stdout.write(`Compaction recovery (${ledgerPath}): ${recovery}. ${note}\n`);
    return 0;
  }
  const write = values.write === true;
  if (values.compact === true) {
    const updatePin = values["update-pin"] === true;
    const source = resolveCurationLedgerLayout(ledgerPath);
    const isDefaultPinnedLedger =
      source.layout === "segmented"
      && canonicalLedgerPath(source.directory) === canonicalLedgerPath(CANONICAL_DEFAULT_LEDGER_PATH);
    const isCwdDefaultLedger =
      source.layout === "segmented"
      && canonicalLedgerPath(source.directory) === canonicalLedgerPath(CURATION_LEDGER_PATH);
    if (updatePin && !isDefaultPinnedLedger) {
      assertCliUsage(
        false,
        "--update-pin may only be used when compacting the canonical default ledger directory",
      );
    }
    if (write && isCwdDefaultLedger && !isDefaultPinnedLedger) {
      assertCliUsage(
        false,
        "--compact --write cannot compact another checkout's default ledger; run that checkout's own ledger-append.ts",
      );
    }
    if (write && isDefaultPinnedLedger && !updatePin) {
      assertCliUsage(
        false,
        "--compact --write on the default pinned ledger requires --update-pin so CURATION_LEDGER_SEGMENT_0000_SHA256 stays coordinated",
      );
    }
    const existing = readCurationLedger(ledgerPath);
    const compactedAt = typeof values["compacted-at"] === "string"
      ? values["compacted-at"]
      : new Date().toISOString().slice(0, 10);
    const sourceCommit = typeof values["source-commit"] === "string" ? values["source-commit"] : undefined;
    const compacted = compactCurationLedger(existing.ledger, {
      compactedAt,
      description:
        "Durable current-state reviewed outcomes for Safety Score V9 missing-data registry claim groups " +
        "(compacted per claimGroupId; full pre-compaction history preserved in git history" +
        `${sourceCommit ? ` at ${sourceCommit}` : ""}). Registry regeneration never deletes this state.`,
      ...(sourceCommit === undefined ? {} : { sourceCommit }),
      ...(existing.segments?.[0] === undefined ? {} : { sourceSegment0000Sha256: existing.segments[0].sha256 }),
      ...(existing.segments === undefined
        ? {}
        : { sourceSegments: existing.segments.map((segment) => basename(segment.path)) }),
    });
    const nextSha = write
      ? writeCompactedCurationLedger({
          path: ledgerPath,
          ledger: compacted,
          expectedSha256: existing.sha256,
          ...(updatePin ? { pinSourcePath: fileURLToPath(import.meta.url) } : {}),
        }).segment0000Sha256
      : sha256Hex(serializeCurationLedger(compacted));
    const lines = [
      `${write ? "Compacted ledger" : "Ledger compaction preview (dry run)"}: ${existing.ledger.decisions.length} -> ${compacted.decisions.length} decisions (${compacted.compactedFrom?.supersededDecisionCount ?? 0} superseded removed)`,
      `Segment 0000 SHA-256: ${nextSha}`,
      write ? `Wrote compacted snapshot to ${ledgerPath}` : "Dry run: pass --write to compact.",
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
    return compacted.decisions.length;
  }
  assertCliUsage(
    values["compacted-at"] === undefined && values["source-commit"] === undefined && values["update-pin"] === undefined,
    "--compacted-at, --source-commit, and --update-pin belong to --compact",
  );
  const decisionsPath = requireCliString(values.decisions, "--decisions");
  const triggerFired = values["trigger-fired"];
  const triggerFiredGroups =
    typeof triggerFired === "string"
      ? [triggerFired]
      : Array.isArray(triggerFired)
        ? (triggerFired as string[])
        : [];
  const candidates = loadDecisionInput(decisionsPath);
  assertCliUsage(candidates.length > 0, "the decision input is empty");

  const existing = readCurationLedger(ledgerPath);
  const { ledger, appended } = appendCurationLedgerDecisions({
    ledger: existing.ledger,
    decisions: candidates,
    triggerFiredGroups,
  });
  if (write) {
    writeCurationLedger({ path: ledgerPath, ledger, expectedSha256: existing.sha256 });
  }
  const lines = [
    `${write ? "Appended decisions" : "Ledger append preview (dry run)"}: ${appended.length}`,
    ...appended.map(
      (decision) =>
        `  - ${decision.decision} ${decision.claimGroupId} @ ${decision.reviewedAt} ` +
        `(factsClosed ${decision.factsClosed}${decision.unpark ? ", unpark" : ""})`,
    ),
    `Ledger decisions: ${existing.ledger.decisions.length} -> ${ledger.decisions.length}`,
    write ? `Wrote ${ledgerPath}` : "Dry run: pass --write to append.",
  ];
  io.stdout.write(`${lines.join("\n")}\n`);
  return appended.length;
}

runDirectCli(import.meta.url, () => {
  runLedgerAppendCli(process.argv.slice(2));
}, { label: "ledger-append", usage: USAGE });
