import { logWorkerEventArgs } from "../../lib/structured-log";
import type {
  DigestInputData,
  DigestSafetyContext,
  DigestV9SafetyCap,
  DigestV9SafetyCoin,
} from "@shared/types/digest";
import type { StablecoinData } from "@shared/types/supply";
import type { AdmittedDeviationBps, ReferenceAdmission } from "@shared/types/reference-admission";
import type { SafetyScoreV9PublicationIdentity } from "@shared/types/safety-score-publication";
import type { CurrentPegObservation } from "../../lib/current-peg-observations";
import type { DigestEvidence } from "../digest/editorial/digest-evidence";

export type DigestCurrentPegObservation = CurrentPegObservation & {
  referenceAdmission?: ReferenceAdmission | null;
  admittedDeviationBps?: AdmittedDeviationBps;
};

export interface CanonicalSafetyGradeRow {
  id: string;
  symbol: string;
  grade: string;
  score: number | null;
  ratingStatus?: DigestV9SafetyCoin["ratingStatus"];
  partialEvidence?: DigestV9SafetyCoin["partialEvidence"];
  pillars: DigestV9SafetyCoin["pillars"];
  reasonCodes: string[];
  caps: DigestV9SafetyCap[];
  bindingCap: DigestV9SafetyCap | null;
}

export interface CollectorContext {
  db: D1Database;
  evidence?: DigestEvidence;
  trackedStablecoinAssets: StablecoinData[];
  trackedStablecoinIds: ReadonlySet<string>;
  coreAggregateStablecoinAssets: StablecoinData[];
  coreAggregateStablecoinIds: ReadonlySet<string>;
  /** True only when every active core-universe coin has an admitted non-carried current supply. */
  coreSupplyCoverageComplete?: boolean;
  stablecoinAssetById: Map<string, StablecoinData>;
  mcapById: Map<string, number>;
  /** Current peg observations under the same authority `/api/peg-summary` uses. */
  currentPegObservationById: ReadonlyMap<string, DigestCurrentPegObservation>;
  stablecoinsCacheIsFresh: boolean;
  nowSec: number;
  todayTs: number;
  yesterdayTs: number;
}

export interface CollectorResult<T> {
  value: T;
  degradedReasons: string[];
  /**
   * Soft findings: the collector ran, but an input was absent or imperfect.
   * They are named in the persisted digest quality record without marking the
   * run degraded, which stays reserved for work that did not happen.
   */
  qualityReasons?: string[];
  /** Deterministic reader caveats (`inputData.dataNotes`); never a degraded source. */
  dataNotes?: string[];
}

export interface SafetyScoresResult {
  safetyScores: DigestInputData["safetyScores"];
  safetyGrades: CanonicalSafetyGradeRow[] | undefined;
  safetyIdentity: SafetyScoreV9PublicationIdentity | undefined;
  safetyContext: DigestSafetyContext;
}

export function collectorResult<T>(
  value: T,
  degradedReasons: readonly string[] = [],
  qualityReasons: readonly string[] = [],
  dataNotes: readonly string[] = [],
): CollectorResult<T> {
  return {
    value,
    degradedReasons: [...degradedReasons],
    ...(qualityReasons.length > 0 ? { qualityReasons: [...qualityReasons] } : {}),
    ...(dataNotes.length > 0 ? { dataNotes: [...dataNotes] } : {}),
  };
}

export function collectorOk<T>(value: T): CollectorResult<T> {
  return collectorResult(value);
}

export function collectorDegraded<T>(value: T, ...degradedReasons: string[]): CollectorResult<T> {
  return collectorResult(value, degradedReasons);
}

export function logCollectorParseFailure(
  collector: string,
  field: string,
  error: unknown,
  context: Record<string, string | number | undefined> = {},
): void {
  const contextLabel = Object.entries(context)
    .filter(([, value]) => value != null)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");

  logWorkerEventArgs("handler", "warn",
    `[daily-digest] Malformed persisted JSON in ${collector}:${field}${contextLabel ? ` (${contextLabel})` : ""}`,
    error,
  );
}

/** Stable incident identity, collected before any editorial/display filtering. */
export function depegSignalKey(
  depeg: { stablecoinId: string; startedAt: number },
  kind: "active" | "resolved",
): string {
  return `${depeg.stablecoinId}:${depeg.startedAt}:${kind}`;
}
