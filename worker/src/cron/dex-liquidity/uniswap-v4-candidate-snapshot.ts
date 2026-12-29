import { z } from "zod";
import type { UniswapV4ExecutionCandidate } from "../../lib/dex-market-primitives/candidate-types";
import { buildUniswapV4ExecutionCandidateKey } from "../measured-execution/inventory";
import { UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC } from "./constants";
import {
  createExecutionCandidateSnapshotStore,
  ExecutionCandidateSnapshotTokenSchema,
  type UniV3CandidateCarryForwardTelemetry,
} from "./univ3-candidate-snapshot";

/**
 * Last-known-good Uniswap V4 execution candidates per chain, mirroring the
 * Uni V3 store in `univ3-candidate-snapshot.ts`.
 *
 * The V4 subgraph is the only bulk source of pool identity (pool id,
 * currencies, fee, tick spacing, hook) a V4 quote target is built from, and the
 * Ethereum deployment failed most hourly source stages in 2026-10. Only
 * identity is readmitted: a carried candidate is flagged `carriedFromSnapshot`,
 * cannot supply an implied USD reference, and cannot satisfy the token-fee TVL
 * identity match, so its stored TVL and spot never stand in for current
 * measurements.
 */

const UniswapV4SnapshotCandidateSchema = z.object({
  chain: z.string().min(1),
  poolId: z.string().regex(/^0x[a-f0-9]{64}$/).transform((value) => value as `0x${string}`),
  hookAddress: z.string().regex(/^0x[a-f0-9]{40}$/).transform((value) => value as `0x${string}`),
  feePips: z.number().int().min(0).max(1_000_000),
  tickSpacing: z.number().int().min(1).max(32_767),
  activeLiquidity: z.string().regex(/^[0-9]+$/),
  tvlUsd: z.number().finite(),
  token0Price: z.number().finite().positive(),
  token1Price: z.number().finite().positive(),
  tokens: z.tuple([ExecutionCandidateSnapshotTokenSchema, ExecutionCandidateSnapshotTokenSchema]).readonly(),
});

/** Same per-chain decision vocabulary as the Uni V3 store. */
export type UniswapV4CandidateCarryForwardTelemetry = UniV3CandidateCarryForwardTelemetry;

const uniswapV4Store = createExecutionCandidateSnapshotStore<UniswapV4ExecutionCandidate>({
  schemaPrefix: "dex-liquidity:uniswap-v4-execution-candidates",
  ttlSec: UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC,
  candidateSchema: UniswapV4SnapshotCandidateSchema,
  source: "uniswap-v4-subgraph",
  eventPrefix: "uniswap-v4-candidate-snapshot",
  persistFailedMessage: "Failed to persist the Uniswap V4 execution-candidate snapshot",
  readFailedMessage: "Failed to read the Uniswap V4 execution-candidate snapshot",
  carriedMessage: "Uniswap V4 subgraph did not fully answer; carried the last-known-good execution candidates",
  poolKey: (candidate) => `${candidate.chain}:${candidate.poolId}`,
  bucketKey: (candidate) =>
    buildUniswapV4ExecutionCandidateKey(
      candidate.chain,
      candidate.tokens.map((token) => token.address),
      candidate.feePips,
    ),
});

export const uniswapV4CandidateSnapshotCacheKey = uniswapV4Store.cacheKey;

/**
 * Persist the chains the V4 subgraph fully answered this run (listing and
 * exact reads) and readmit the bounded last-known-good candidates for the
 * chains it did not. Mutates `candidates` for carried chains; the returned
 * telemetry names every decision (ADR-33).
 */
export function reconcileUniswapV4CandidateSnapshots(input: {
  db: D1Database;
  nowSec: number;
  chains: readonly string[];
  failedChains: ReadonlySet<string>;
  candidates: Map<string, UniswapV4ExecutionCandidate[]>;
  exactAnsweredPoolIdsByChain: ReadonlyMap<string, ReadonlySet<string>>;
  signal?: AbortSignal;
}): Promise<UniswapV4CandidateCarryForwardTelemetry> {
  return uniswapV4Store.reconcile({
    ...input,
    shouldSkipForChain: (chain) => {
      const answeredPoolIds = input.exactAnsweredPoolIdsByChain.get(chain);
      return answeredPoolIds ? (candidate) => answeredPoolIds.has(candidate.poolId) : undefined;
    },
  });
}
