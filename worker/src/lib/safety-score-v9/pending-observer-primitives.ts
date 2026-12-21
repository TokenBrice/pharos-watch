import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  fetchEvmBlockHeader,
  type EvmBlockHeader,
  type EvmRpcOptions,
  type RecentFinalizedRpcPin,
} from "../evm-rpc";
import type { SupplyAttributionAttemptDiagnostic } from "@shared/types/safety-score-v9-supply-attribution";

export interface AuthenticateEvmFinalizedPinInput {
  chainId: string;
  pin: EvmBlockHeader;
  clockSec: number;
  pinMaxAgeSec?: number;
  minBlockNumber?: number;
  requireCanonicalHeader?: boolean;
  options: EvmRpcOptions;
  observedHeadBlock?: number;
  onDiagnostic?: (detail: Partial<SupplyAttributionAttemptDiagnostic>) => void;
  includeScoringClockOperand?: boolean;
  fail: (reason: string) => never;
}

/**
 * Verify that an EVM holding pin sits at or behind the chain's finalized head
 * (and, when requested, matches the canonical block hash & timestamp) and build
 * its `RecentFinalizedRpcPin` / `EvmRpcOptions` bundle.
 */
export async function authenticateEvmFinalizedPin(
  input: AuthenticateEvmFinalizedPinInput,
): Promise<{
  finalized: EvmBlockHeader;
  recentStatePin: RecentFinalizedRpcPin;
  rpcOptions: EvmRpcOptions;
}> {
  const { chainId, pin, clockSec, options, fail } = input;
  const maxAgeSec =
    input.pinMaxAgeSec ?? V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxAgeSec;
  const finalized = await fetchEvmBlockHeader(chainId, "finalized", {
    ...options,
    minBlockNumber: pin.number,
    ...(input.observedHeadBlock === undefined ? {} : { observedHeadBlock: input.observedHeadBlock }),
  });
  const requireCanonical = input.requireCanonicalHeader ?? true;
  const canonical = requireCanonical
    ? await fetchEvmBlockHeader(chainId, pin.number, { ...options, observedHeadBlock: finalized?.number })
    : null;
  if (input.onDiagnostic) {
    input.onDiagnostic({
      chainId,
      phase: "pin-authentication",
      method: "eth_getBlockByNumber",
      pinObservedAtSec: pin.timestamp,
      finalizedLagBlocks: finalized ? Math.max(0, pin.number - finalized.number) : null,
      operands: {
        ...(input.includeScoringClockOperand ? { scoringClockSec: clockSec } : {}),
        pinNumber: pin.number,
        finalizedNumber: finalized?.number ?? null,
        finalizedObservedAtSec: finalized?.timestamp ?? null,
      },
    });
  }
  if (
    !finalized ||
    finalized.number < pin.number ||
    (input.minBlockNumber !== undefined && pin.number < input.minBlockNumber) ||
    (requireCanonical && (!canonical || canonical.hash !== pin.hash || canonical.timestamp !== pin.timestamp))
  ) {
    return fail("pin-not-finalized");
  }
  const recentStatePin: RecentFinalizedRpcPin = {
    chainId,
    header: pin,
    finalized,
    observedAtSec: clockSec,
    maxAgeSec,
  };
  return {
    finalized,
    recentStatePin,
    rpcOptions: { ...options, observedHeadBlock: finalized.number, recentStatePin },
  };
}

/** Re-read every holding pin before persisting a checkpoint or returning an accepted proof. */
export async function assertNoEvmPinReorg(
  entries: readonly { chainId: string; pin: EvmBlockHeader; observedHeadBlock?: number }[],
  options: EvmRpcOptions,
  fail: (reason: string) => never,
): Promise<void> {
  for (const { chainId, pin, observedHeadBlock } of entries) {
    const rechecked = await fetchEvmBlockHeader(chainId, pin.number, { ...options, observedHeadBlock });
    if (!rechecked || rechecked.hash !== pin.hash || rechecked.timestamp !== pin.timestamp) {
      fail("pin-reorg");
    }
  }
}

/** Deterministic cache key for canonical blockHash-pinned `eth_call` / `eth_getCode` reads. */
export function canonicalPinnedReadKey(
  chain: string,
  method: string,
  params: readonly unknown[],
): string | null {
  const block = params[1];
  return (method === "eth_call" || method === "eth_getCode") &&
    block !== null &&
    typeof block === "object" &&
    "blockHash" in block &&
    "requireCanonical" in block &&
    block.requireCanonical === true
    ? `${chain}:${stableJsonStringifyV1({ method, params })}`
    : null;
}
