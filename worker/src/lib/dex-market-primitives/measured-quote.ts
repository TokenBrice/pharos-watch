import type {
  DexMeasuredExecutionObservationHistory,
  DexMeasuredExecutionProfile,
  DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";

export interface LoadedDexMeasuredQuote {
  quotedTarget: DexMeasuredExecutionTarget;
  status: "measured" | "failed";
  failureReason: string | null;
  profile: DexMeasuredExecutionProfile | null;
  /** Scoring-only lazy form; validated once on read and materialized per consumer target. */
  deferredProfileJson?: string;
  quoteGenerationId: string;
  targetGenerationId: string;
  resolution: "latest" | "last-known-good";
  latestFailureReason: string | null;
  observationHistory?: DexMeasuredExecutionObservationHistory;
}

export interface LoadedDexMeasuredQuoteEvidence {
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, LoadedDexMeasuredQuote>;
  /**
   * Per-coin (`stablecoinId -> (canonicalPoolKey -> failureReason)`) deterministic
   * failures from in-window superseded quote generations whose pool had no strictly
   * newer measured quote (e.g. target omitted or operationally failed in the latest cohort).
   */
  historicalDeterministicFailuresByStablecoin?: Map<string, Map<string, string>>;
}
