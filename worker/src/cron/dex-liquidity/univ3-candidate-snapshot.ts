import { z } from "zod";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { toErrorMessage } from "@shared/lib/error-utils";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import { readCacheWithPolicy, writeCacheWithPolicy, type CachePolicy, type PolicyCacheRead } from "../../lib/db-cache";
import { logWorkerEvent } from "../../lib/structured-log";
import type { UniV3ExecutionCandidate } from "../measured-execution/candidate-types";
import { buildUniV3ExecutionCandidateKey } from "../measured-execution/inventory";
import { UNIV3_CANDIDATE_SNAPSHOT_MAX_AGE_SEC } from "./constants";

/**
 * Last-known-good Uni V3 execution candidates per chain.
 *
 * The subgraph is the only source of the pool identity (address, token pair,
 * fee, decimals) a QuoterV2 target is built from, and that identity is rebuilt
 * from scratch every hourly source stage. Without this store one failed page
 * erased every Uni V3 target on the chain, so each asset whose best exit route
 * was such a pool fell back to a weaker route and climbed back the next hour.
 *
 * Only candidate identity is persisted and readmitted; price observations from
 * the same pages are measurements and are never carried.
 */

export const EXECUTION_CANDIDATE_SNAPSHOT_VERSION = 1;

export const ExecutionCandidateSnapshotTokenSchema = z.object({
  address: z.string().min(1),
  symbol: z.string(),
  decimals: z.number().int().min(0).max(255),
});

export type UniV3CandidateCarryForwardEntry =
  | { chain: string; outcome: "persisted"; candidates: number }
  | { chain: string; outcome: "persist-failed"; candidates: number; error: string }
  | { chain: string; outcome: "carried"; fetchedAt: number; ageSec: number; candidates: number; added: number }
  | { chain: string; outcome: "unavailable"; reason: "missing" | "stale" | "invalid" | "read-failed" };

export type UniV3CandidateCarryForwardTelemetry = UniV3CandidateCarryForwardEntry[];

interface CandidateSnapshotPayload<TCandidate> {
  version: typeof EXECUTION_CANDIDATE_SNAPSHOT_VERSION;
  chain: string;
  fetchedAt: number;
  candidates: TCandidate[];
}

export interface ExecutionCandidateSnapshotSpec<TCandidate extends { chain: string; carriedFromSnapshot?: boolean }> {
  schemaPrefix: string;
  ttlSec: number;
  candidateSchema: z.ZodType<TCandidate>;
  source: string;
  eventPrefix: string;
  persistFailedMessage: string;
  readFailedMessage: string;
  carriedMessage: string;
  poolKey: (candidate: TCandidate) => string;
  bucketKey: (candidate: TCandidate) => string | null;
}

export function mergeExecutionCandidateSnapshot<TCandidate extends { chain: string; carriedFromSnapshot?: boolean }>(
  spec: Pick<ExecutionCandidateSnapshotSpec<TCandidate>, "poolKey" | "bucketKey">,
  into: Map<string, TCandidate[]>,
  snapshot: readonly TCandidate[],
  shouldSkip?: (candidate: TCandidate) => boolean,
): number {
  const present = new Set<string>();
  for (const bucket of into.values()) {
    for (const candidate of bucket) present.add(spec.poolKey(candidate));
  }
  let added = 0;
  for (const candidate of snapshot) {
    const poolKey = spec.poolKey(candidate);
    if (present.has(poolKey) || shouldSkip?.(candidate)) continue;
    const key = spec.bucketKey(candidate);
    if (key == null) continue;
    const bucket = into.get(key) ?? [];
    bucket.push({ ...candidate, carriedFromSnapshot: true });
    into.set(key, bucket);
    present.add(poolKey);
    added++;
  }
  return added;
}

export function createExecutionCandidateSnapshotStore<
  TCandidate extends { chain: string; carriedFromSnapshot?: boolean },
>(spec: ExecutionCandidateSnapshotSpec<TCandidate>) {
  const schemaId = `${spec.schemaPrefix}:v${EXECUTION_CANDIDATE_SNAPSHOT_VERSION}`;
  const payloadSchema = z.object({
    version: z.literal(EXECUTION_CANDIDATE_SNAPSHOT_VERSION),
    chain: z.string().min(1),
    fetchedAt: z.number().int().nonnegative(),
    candidates: z.array(spec.candidateSchema),
  });

  const cacheKey = (chain: string): string => `${schemaId}:${chain}`;

  const policyFor = (chain: string): CachePolicy<CandidateSnapshotPayload<TCandidate>> => ({
    key: cacheKey(chain),
    storage: "d1-kv",
    schemaId,
    ttlSec: spec.ttlSec,
    stale: "reject",
    invalid: "retain",
    decode: (value) => {
      const parsed = payloadSchema.safeParse(JSON.parse(value));
      return parsed.success && parsed.data.chain === chain && parsed.data.candidates.every((row) => row.chain === chain)
        ? parsed.data
        : null;
    },
    encode: (value) => JSON.stringify(value),
  });

  const reconcile = async (input: {
    db: D1Database;
    nowSec: number;
    chains: readonly string[];
    failedChains: ReadonlySet<string>;
    candidates: Map<string, TCandidate[]>;
    shouldSkipForChain?: (chain: string) => ((candidate: TCandidate) => boolean) | undefined;
    signal?: AbortSignal;
  }): Promise<UniV3CandidateCarryForwardTelemetry> => {
    const telemetry: UniV3CandidateCarryForwardTelemetry = [];
    for (const chain of input.chains) {
      const policy = policyFor(chain);
      if (!input.failedChains.has(chain)) {
        const rows: TCandidate[] = [];
        for (const bucket of input.candidates.values()) {
          for (const candidate of bucket) if (candidate.chain === chain) rows.push(candidate);
        }
        try {
          await writeCacheWithPolicy(
            input.db,
            policy,
            { version: EXECUTION_CANDIDATE_SNAPSHOT_VERSION, chain, fetchedAt: input.nowSec, candidates: rows },
            input.nowSec,
            input.signal,
          );
          telemetry.push({ chain, outcome: "persisted", candidates: rows.length });
        } catch (error) {
          if (input.signal?.aborted) throw error;
          telemetry.push({ chain, outcome: "persist-failed", candidates: rows.length, error: toErrorMessage(error) });
          logWorkerEvent({
            scope: "handler", level: "warn", event: `${spec.eventPrefix}-persist-failed`,
            message: spec.persistFailedMessage, job: "sync-dex-liquidity",
            source: spec.source, error, metadata: { chain, candidates: rows.length },
          });
        }
        continue;
      }
      let read: PolicyCacheRead<CandidateSnapshotPayload<TCandidate>>;
      try {
        read = await readCacheWithPolicy(input.db, policy, input.nowSec, input.signal);
      } catch (error) {
        if (input.signal?.aborted) throw error;
        telemetry.push({ chain, outcome: "unavailable", reason: "read-failed" });
        logWorkerEvent({
          scope: "handler", level: "warn", event: `${spec.eventPrefix}-read-failed`,
          message: spec.readFailedMessage, job: "sync-dex-liquidity",
          source: spec.source, error, metadata: { chain },
        });
        continue;
      }
      if (read.state !== "fresh") {
        // `stale` is never usable under this policy (`stale: "reject"`).
        telemetry.push({ chain, outcome: "unavailable", reason: read.state });
        continue;
      }
      // A snapshot whose own clock is future-skewed cannot be dated; never carry it as age 0.
      const snapshotAgeSec = assessFreshnessTimestamp(input.nowSec, read.value.fetchedAt).ageSeconds;
      if (snapshotAgeSec != null && snapshotAgeSec > spec.ttlSec) {
        telemetry.push({ chain, outcome: "unavailable", reason: "stale" });
        continue;
      }
      if (snapshotAgeSec == null) {
        telemetry.push({ chain, outcome: "unavailable", reason: "invalid" });
        continue;
      }
      const added = mergeExecutionCandidateSnapshot(
        spec,
        input.candidates,
        read.value.candidates,
        input.shouldSkipForChain?.(chain),
      );
      const entry = {
        chain, outcome: "carried" as const, fetchedAt: read.value.fetchedAt,
        ageSec: snapshotAgeSec, candidates: read.value.candidates.length, added,
      };
      telemetry.push(entry);
      logWorkerEvent({
        scope: "handler", level: "warn", event: `${spec.eventPrefix}-carried`,
        message: spec.carriedMessage, job: "sync-dex-liquidity", source: spec.source, metadata: entry,
      });
    }
    return telemetry;
  };

  return { cacheKey, reconcile };
}

const UniV3SnapshotCandidateSchema = z.object({
  chain: z.string().min(1),
  poolAddress: z.string().min(1),
  feePips: z.number().int().min(0).max(1_000_000),
  tvlUsd: z.number().finite().positive(),
  token0Price: z.number().finite().positive(),
  token1Price: z.number().finite().positive(),
  tokens: z.tuple([ExecutionCandidateSnapshotTokenSchema, ExecutionCandidateSnapshotTokenSchema]).readonly(),
});

const uniV3Spec: ExecutionCandidateSnapshotSpec<UniV3ExecutionCandidate> = {
  schemaPrefix: "dex-liquidity:univ3-execution-candidates",
  ttlSec: UNIV3_CANDIDATE_SNAPSHOT_MAX_AGE_SEC,
  candidateSchema: UniV3SnapshotCandidateSchema,
  source: "univ3-subgraph",
  eventPrefix: "univ3-candidate-snapshot",
  persistFailedMessage: "Failed to persist the Uni V3 execution-candidate snapshot",
  readFailedMessage: "Failed to read the Uni V3 execution-candidate snapshot",
  carriedMessage: "Uni V3 subgraph did not answer; carried the last-known-good execution candidates",
  poolKey: (candidate) => canonicalExitRouteAssetKey(candidate.chain, candidate.poolAddress),
  bucketKey: (candidate) =>
    buildUniV3ExecutionCandidateKey(
      candidate.chain,
      candidate.tokens.map((token) => token.address),
      candidate.feePips,
    ),
};

const uniV3Store = createExecutionCandidateSnapshotStore(uniV3Spec);

export const univ3CandidateSnapshotCacheKey = uniV3Store.cacheKey;

/**
 * Add snapshot candidates whose physical pool the live fetch did not already
 * produce (a chain that failed on a later page keeps its earlier pages).
 * Returns the number of candidates added.
 */
export function mergeUniV3CandidateSnapshot(
  into: Map<string, UniV3ExecutionCandidate[]>,
  snapshot: readonly UniV3ExecutionCandidate[],
): number {
  return mergeExecutionCandidateSnapshot(uniV3Spec, into, snapshot);
}

/**
 * Persist the chains the subgraph answered this run and readmit the bounded
 * last-known-good candidates for the chains it did not. Mutates `candidates`
 * for carried chains; the returned telemetry names every decision so the
 * generation records what was read live and what was carried (ADR-33).
 */
export function reconcileUniV3CandidateSnapshots(input: {
  db: D1Database;
  nowSec: number;
  chains: readonly string[];
  failedChains: ReadonlySet<string>;
  candidates: Map<string, UniV3ExecutionCandidate[]>;
  signal?: AbortSignal;
}): Promise<UniV3CandidateCarryForwardTelemetry> {
  return uniV3Store.reconcile(input);
}
