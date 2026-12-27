import { buildQuoterV2RegisteredExecutionTarget } from "./execution-targets/quoter-v2";
import { buildUniswapV4RegisteredExecutionTarget } from "./execution-targets/uniswap-v4";
import { buildEvmV2RegisteredExecutionTarget } from "./execution-targets/evm-v2";
import { buildSuiClmmRegisteredExecutionTarget } from "./execution-targets/sui-clmm";

import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import type { PricingOnlyCapture } from "../measured-execution/inventory";
import type { DexExecutionTargetFactoryInput, DexExecutionTargetFactoryOutput } from "./execution-targets/contract";
import { normalizeProtocol } from "./pool-helpers";
import type { LlamaPool } from "./types";
export type { DexExecutionTargetFactoryInput, DexExecutionTargetFactoryOutput } from "./execution-targets/contract";

const SOLANA_PENDING_FAMILIES = [
  { protocol: "orca" },
  { protocol: "raydium", poolType: "raydium-clmm" },
  { protocol: "meteora", poolType: "meteora-dlmm" },
] as const;

/** Native diagnostics never activate a V1 scoring target. */
function buildPendingSolanaGate(
  { identity }: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  if (identity.chainNorm !== "solana") return null;
  const matched = SOLANA_PENDING_FAMILIES.some((row) =>
    row.protocol === identity.protocol &&
    (!("poolType" in row) || row.poolType === identity.poolType));
  return matched
    ? { executionCapabilityGate: { family: "measured-execution", reason: "activation-pending" } }
    : null;
}

const FACTORIES = [
  buildQuoterV2RegisteredExecutionTarget,
  buildUniswapV4RegisteredExecutionTarget,
  buildPendingSolanaGate,
  buildSuiClmmRegisteredExecutionTarget,
  buildEvmV2RegisteredExecutionTarget,
] as const;

export function buildRegisteredDexExecutionTarget(
  input: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput {
  const combined: DexExecutionTargetFactoryOutput = {};
  for (const build of FACTORIES) Object.assign(combined, build(input));
  return combined;
}

/** Resolve primary Uniswap rows through the scored identity join, at their own reported TVL. */
export function capturePricingOnlyPrimaryTargets(
  capture: PricingOnlyCapture,
  pools: readonly LlamaPool[],
  context: DexExecutionTargetFactoryInput["context"],
): void {
  const pricingContext = { ...context, ...capture.builderPrices };
  for (const pool of pools) {
    const protocol = normalizeProtocol(pool.project);
    if (protocol !== "uniswap-v3" && protocol !== "uniswap-v4") continue;
    const chainNorm = canonicalExitRouteChain(pool.chain);
    const stablecoinId = capture.resolveInputId(chainNorm, pool.underlyingTokens ?? []);
    if (!stablecoinId) continue;
    const build = protocol === "uniswap-v3" ? buildQuoterV2RegisteredExecutionTarget : buildUniswapV4RegisteredExecutionTarget;
    capture.add(build({
      context: pricingContext,
      stablecoinId,
      identity: { chainNorm, protocol, poolType: protocol, pool },
      enrichment: { resolvedPoolType: protocol, rawContribTvl: pool.tvlUsd },
    })?.measuredExecutionTarget);
  }
}

/** No recognized output is distinct from a fail-closed leaf gate. */
export function hasRegisteredDexExecutionTargetOutput(
  output: DexExecutionTargetFactoryOutput,
): boolean {
  return Object.values(output).some((value) => value !== undefined);
}
