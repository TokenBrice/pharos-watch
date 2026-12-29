import {
  buildEvmV2RegisteredExecutionTarget,
  buildQuoterV2RegisteredExecutionTarget,
  buildSuiClmmRegisteredExecutionTarget,
  buildUniswapV4RegisteredExecutionTarget,
  type DexExecutionTargetFactoryInput,
  type DexExecutionTargetFactoryOutput,
} from "./execution-target-factories";

export type { DexExecutionTargetFactoryInput, DexExecutionTargetFactoryOutput };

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

/** No recognized output is distinct from a fail-closed leaf gate. */
export function hasRegisteredDexExecutionTargetOutput(
  output: DexExecutionTargetFactoryOutput,
): boolean {
  return Object.values(output).some((value) => value !== undefined);
}
