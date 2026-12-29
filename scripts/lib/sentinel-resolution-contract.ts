import { z } from "zod";

/**
 * Semantic version of the checker's verdict rules, stamped into every artifact
 * as `inputs.checkerVersion`. Bump it whenever closure semantics change: the
 * applier books only artifacts carrying the current version, so archived
 * verdicts must be regenerated before they can book.
 */
export const SENTINEL_CHECKER_VERSION = 4;

/** One verdict per claim group, evaluated on that group's latest appended decision. */
export const SENTINEL_VERDICTS = ["closed", "still-open", "replaced-adversely", "unverifiable"] as const;
export type SentinelVerdict = (typeof SENTINEL_VERDICTS)[number];

/**
 * Machine-readable verdict reasons. `closed` reasons state how much of the claim
 * group remains; the others name the exact condition that blocked closure.
 */
export const SENTINEL_VERDICT_REASONS = [
  "sentinels-absent",
  "sentinels-absent-group-clear",
  "sentinels-still-present",
  "sentinels-partially-absent",
  "measured-adverse-successor",
  "sibling-sentinel-successor",
  "no-sentinels",
  "narrative-only-sentinels",
  "sentinel-unresolvable",
  "uncheckable-sentinel",
  "registry-binding-unavailable",
  "capture-predates-decision",
  "asset-absent-from-registry",
  "asset-not-rated",
  "work-type-retired",
] as const;
export type SentinelVerdictReason = (typeof SENTINEL_VERDICT_REASONS)[number];

/**
 * `structured-pending-production` admission axis required by the plan. Only a
 * clean closure verifies admission; `unverifiable` never becomes `failed`, and
 * `failed` never becomes `verified`.
 */
export const SENTINEL_ADMISSIONS = ["verified", "failed", "not-applicable", "unverifiable"] as const;
export type SentinelAdmission = (typeof SENTINEL_ADMISSIONS)[number];

const nonEmptyText = z.string().refine((value) => value.trim().length > 0, "must not be blank");
const sha256Text = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase SHA-256 hex digest");
const clockSec = z.number().int().nonnegative();

const SentinelResolutionRowSchema = z
  .object({
    claimGroupId: nonEmptyText,
    verdict: z.enum(SENTINEL_VERDICTS),
    reason: nonEmptyText,
    admission: z.enum(SENTINEL_ADMISSIONS),
    /** Position of the evaluated decision in the ledger this run read. */
    ledgerDecisionIndex: z.number().int().nonnegative(),
    registryFingerprint: sha256Text.optional(),
    asOfSec: clockSec.nullable().optional(),
    openItemCount: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const SentinelResolutionsArtifactSchema = z
  .object({
    schemaVersion: z.literal(1),
    inputs: z
      .object({
        checkerVersion: z.number().int().optional(),
        registry: z
          .object({
            missingDataRegistryFingerprint: sha256Text,
            registrySha256: sha256Text,
            binding: z.object({ asOfSec: clockSec }).passthrough().nullable().optional(),
          })
          .passthrough(),
        ledger: z.object({ decisionCount: z.number().int().nonnegative() }).passthrough(),
        closureEvidence: nonEmptyText,
      })
      .passthrough(),
    groups: z.array(SentinelResolutionRowSchema).min(1),
  })
  .passthrough();

export type SentinelResolutionFields = Pick<z.output<typeof SentinelResolutionRowSchema>,
  "claimGroupId" | "verdict" | "reason" | "admission" | "ledgerDecisionIndex" | "openItemCount">;

export interface RegistryBinding {
  schemaVersion: number;
  asOfSec: number;
  asOfIso: string;
  candidateId: string;
  publicationGenerationId: string;
  baseInputGenerationId: string | null;
  factSetDigest: string | null;
  resultDigest: string | null;
  queueDigest: string | null;
  policyId: string | null;
  policyDigest: string | null;
  evaluationBuildDigest: string | null;
}

export interface SentinelMatch {
  kind: "gap" | "reason";
  /** Gap id, or `${reasonCode}|${path}`; `|*` marks a path-agnostic reason sentinel. */
  identity: string;
  status: "absent" | "present" | "adverse" | "successor";
  openItems: number;
  causes: string[];
}

export interface SentinelResolutionRow extends Omit<SentinelResolutionFields, "reason"> {
  workType: string;
  assetId: string;
  decision: string;
  deferState: string | null;
  reviewedAt: string;
  reviewedAtSec: number;
  reason: SentinelVerdictReason;
  registryFingerprint: string;
  asOfSec: number | null;
  groupState: "open-items" | "no-open-items";
  openItemCount: number;
  openTaskCount: number;
  taskIds: { total: number; open: number; closed: number };
  sentinels: {
    total: number;
    machineCheckable: number;
    gap: number;
    reason: number;
    narrative: number;
    unresolvable: number;
    absent: number;
    present: number;
    adverse: number;
    successor: number;
  };
  matches: SentinelMatch[];
  residualReasonCodes: string[];
  blocks: SentinelVerdictReason[];
}

export interface SentinelResolutionReport {
  schemaVersion: 1;
  title: string;
  purpose: string;
  contract: {
    evaluatedDecision: "latest-appended-decision-per-claim-group";
    closureRequires: string;
    admissionAxis: string;
  };
  inputs: {
    registryPath: string;
    ledgerPath: string;
    /** Verdict-rule version that produced this report; see `SENTINEL_CHECKER_VERSION`. */
    checkerVersion: number;
    registry: {
      schemaVersion: number;
      stablecoinCount: number;
      openItemCount: number;
      missingDataRegistryFingerprint: string;
      /** SHA-256 of the exact registry file bytes this run parsed; null for programmatic callers without bytes. */
      registrySha256: string | null;
      binding: RegistryBinding | null;
    };
    ledger: {
      schemaVersion: number;
      decisionCount: number;
      claimGroupCount: number;
      latestReviewedAt: string | null;
    };
    replay: { path: string; candidateId: string; asOfSec: number; publicationGenerationId: string } | null;
    closureEvidence: "replay-verified" | "registry-snapshot" | "unavailable";
  };
  summary: {
    claimGroupCount: number;
    decisionCount: number;
    supersededDecisionCount: number;
    verdictCounts: Record<SentinelVerdict, number>;
    reasonCounts: Array<{ reason: SentinelVerdictReason; count: number }>;
    admissionCounts: Record<SentinelAdmission, number>;
    deferStateCounts: Array<{ key: string; count: number }>;
    groupStateCounts: { openItems: number; noOpenItems: number };
    closure: {
      groups: number;
      groupsWithOpenItems: number;
      openItemsInClosedGroups: number;
      derivedFactsClosed: number;
    };
    taskIds: { evaluated: number; open: number; closed: number };
    sentinels: {
      total: number;
      machineCheckable: number;
      absent: number;
      present: number;
      adverse: number;
      successor: number;
      narrative: number;
      unresolvable: number;
    };
    workTypeVerdictCounts: Array<{ workType: string; verdicts: Record<SentinelVerdict, number> }>;
  };
  groups: SentinelResolutionRow[];
}

/** A route-generation component inside a gap id: a dashed UUID that rotates on re-ingestion. */
const GENERATION_COMPONENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Gap scope with route-generation components removed, so comparisons keep the
 * stable asset, route and field when a route re-ingests under a new generation id.
 * Shared between the sentinel checker and closure applier so both evaluate
 * identical gap scopes.
 */
export function gapScopeKey(gapId: string): string {
  return gapId
    .split(":")
    .filter((component) => !GENERATION_COMPONENT.test(component))
    .join(":");
}

/**
 * Shared gap-scope matcher: `liveGapId` occupies `sentinelGapId`'s scope when
 * it is the same id or a strict `:`-boundary child or parent of it — on raw
 * ids or on generation-normalized scopes.
 */
export function gapScopeOccupied(sentinelGapId: string, liveGapId: string): boolean {
  if (liveGapId.startsWith(`${sentinelGapId}:`) || sentinelGapId.startsWith(`${liveGapId}:`)) {
    return true;
  }
  const sentinelScope = gapScopeKey(sentinelGapId);
  const liveScope = gapScopeKey(liveGapId);
  return (
    liveScope.startsWith(`${sentinelScope}:`) ||
    sentinelScope.startsWith(`${liveScope}:`) ||
    liveScope === sentinelScope
  );
}

/** Canonical `(kind, identity)` key shared between checker matches and applier lookups. */
export function matchIdentityKey(kind: "gap" | "reason", identity: string): string {
  return `${kind}\u0000${identity}`;
}

/** Canonical schema-3 score-projection identity (`reasonCode|path`). */
export function projectionGapIdentity(reasonCode: string, path: string | null | undefined): string {
  return `${reasonCode}|${path ?? ""}`;
}

/** Canonical claim group id for an asset's projection or item (`workType:assetId`). */
export function projectionClaimGroupId(workType: string, assetId: string): string {
  return `${workType}:${assetId}`;
}

/**
 * Shared identity normalization aligning one ledger sentinel to checker match
 * identities: `gap <id>` and `reason <reasonCode>|<path>`, with `|*` for a
 * path-agnostic reason (a string reason or a reason object without a path).
 */
export function sentinelMatchKeys(sentinel: unknown): string[] {
  if (typeof sentinel !== "object" || sentinel === null || Array.isArray(sentinel)) return [];
  const record = sentinel as Record<string, unknown>;
  const keys: string[] = [];
  const gap = record.doneWhenGapIdAbsent;
  if (typeof gap === "string" && gap.trim().length > 0) keys.push(matchIdentityKey("gap", gap));
  const reason = record.doneWhenScoreReasonAbsent;
  if (typeof reason === "string" && reason.trim().length > 0) {
    keys.push(matchIdentityKey("reason", `${reason}|*`));
  } else if (typeof reason === "object" && reason !== null && !Array.isArray(reason)) {
    const reasonRecord = reason as Record<string, unknown>;
    if (typeof reasonRecord.reasonCode === "string" && reasonRecord.reasonCode.length > 0) {
      const path = reasonRecord.path;
      const pathIdentity = typeof path === "string" ? path : path === undefined || path === null ? "*" : "";
      keys.push(matchIdentityKey("reason", `${reasonRecord.reasonCode}|${pathIdentity}`));
    }
  }
  return keys;
}

export interface IndexedRegistryProjectionEntry {
  claimGroupId: string;
  identity: string;
  coveredByTaskIds: readonly string[];
}

/**
 * Shared schema-2/3 `scoreProjectionGaps` identity extractor for one asset.
 * Both the sentinel checker (which checks identity presence) and the closure
 * applier (which maps carried reason sentinels through `coveredByTaskIds`)
 * consume the exact same claim-group and `reasonCode|path` keys.
 */
export function indexAssetScoreProjectionGaps(
  assetId: string,
  scoreProjectionGaps: readonly unknown[] | undefined,
  options: { locationPrefix: string; schemaVersion: number; requireOnSchema3?: boolean },
): Map<string, Map<string, readonly string[]>> {
  if (options.requireOnSchema3 && options.schemaVersion >= 3 && scoreProjectionGaps === undefined) {
    throw new Error(
      `${options.locationPrefix}.scoreProjectionGaps is required on schema-${options.schemaVersion} registries; regenerate the registry`,
    );
  }
  const byGroup = new Map<string, Map<string, readonly string[]>>();
  for (const [gapIndex, gapValue] of (scoreProjectionGaps ?? []).entries()) {
    const location = `${options.locationPrefix}.scoreProjectionGaps[${gapIndex}]`;
    if (typeof gapValue !== "object" || gapValue === null || Array.isArray(gapValue)) {
      throw new Error(`${location} must be an object`);
    }
    const record = gapValue as Record<string, unknown>;
    const reasonCode = record.reasonCode;
    const workType = record.workType;
    if (typeof reasonCode !== "string" || reasonCode.length === 0) {
      throw new Error(`${location}.reasonCode must be a non-empty string`);
    }
    if (typeof workType !== "string" || workType.length === 0) {
      throw new Error(`${location}.workType must be a non-empty string`);
    }
    const path = record.path;
    if (path !== undefined && path !== null && typeof path !== "string") {
      throw new Error(`${location}.path must be a string or null when present`);
    }
    const coveredByTaskIds: string[] = [];
    if (record.coveredByTaskIds !== undefined) {
      if (!Array.isArray(record.coveredByTaskIds)) {
        throw new Error(`${location}.coveredByTaskIds must be an array when present`);
      }
      for (const taskId of record.coveredByTaskIds) {
        if (typeof taskId !== "string" || taskId.trim().length === 0) {
          throw new Error(`${location}.coveredByTaskIds must contain only non-empty strings`);
        }
        coveredByTaskIds.push(taskId);
      }
    }
    const claimGroupId = projectionClaimGroupId(workType, assetId);
    const identity = projectionGapIdentity(reasonCode, path);
    let groupMap = byGroup.get(claimGroupId);
    if (!groupMap) {
      groupMap = new Map();
      byGroup.set(claimGroupId, groupMap);
    }
    if (!groupMap.has(identity)) groupMap.set(identity, coveredByTaskIds);
  }
  return byGroup;
}
