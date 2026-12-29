import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import type { DexExecutionCapabilityGate } from "@shared/types/dex-execution";
import {
  buildDexMeasuredExecutionTargetId,
  DEX_MEASURED_TARGET_SCHEMA_VERSION,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import { suiClmmFamily, suiClmmPoolId, suiCoinType } from "../../lib/dex-liquidity-pool-identity/sui-identity";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { UniV3ExecutionCandidate, UniswapV4ExecutionCandidate } from "../../lib/dex-market-primitives/candidate-types";
import {
  buildUniswapV4ExecutionCandidateKey,
  buildUniswapV4MeasuredExecutionTarget,
  buildUniV3ExecutionCandidateKey,
  buildUniV3MeasuredExecutionTarget,
  parseUniV3FeePips,
} from "../measured-execution/inventory";
import { buildEvmV2ExecutionCandidate } from "./constant-product-v2";
import { parsePoolSymbols } from "./pool-helpers";
import { buildSolidlyV2ExecutionCandidate } from "./solidly-v2";
import type { SymbolLookups } from "../../lib/dex-market-primitives/token-resolution-types";
import type { EvmV2ExecutionCandidate } from "./types";

export interface DexExecutionTargetFactoryInput {
  context: {
    chainAddressToId: SymbolLookups["chainAddressToId"];
    symbolToChainScopedIds: SymbolLookups["symbolToChainScopedIds"];
    contractMetaByChainAddress?: SymbolLookups["contractMetaByChainAddress"];
    stablecoinPriceById?: DexValuationPrices;
    /** Set only while capturing pricing-only descriptors. */
    minOutputValueRatio?: number;
    maxOutputValueRatio?: number;
    validationReferences?: PriceValidationReferences;
    measuredTargetCapturedAt: number;
    uniV3ExecutionCandidates: Map<string, UniV3ExecutionCandidate[]>;
    uniswapV4ExecutionCandidates: ReadonlyMap<string, readonly UniswapV4ExecutionCandidate[]>;
  };
  identity: {
    chainNorm: string;
    protocol: string;
    poolType: string;
    pool: {
      pool: string;
      project: string;
      symbol: string;
      poolMeta?: string | null;
      underlyingTokens: string[] | null;
    };
  };
  enrichment: {
    resolvedPoolType: string;
    rawContribTvl: number;
  };
  stablecoinId: string;
}

export interface DexExecutionTargetFactoryOutput {
  evmV2ExecutionCandidate?: EvmV2ExecutionCandidate;
  executionCapabilityGate?: DexExecutionCapabilityGate;
  measuredExecutionTarget?: DexMeasuredExecutionTarget;
}

function buildRegisteredTargetInput<TCandidate>(
  input: DexExecutionTargetFactoryInput,
  candidate: TCandidate,
) {
  const { context, enrichment, stablecoinId } = input;
  return {
    stablecoinId,
    candidate,
    stablecoinPriceById: context.stablecoinPriceById,
    minOutputValueRatio: context.minOutputValueRatio,
    maxOutputValueRatio: context.maxOutputValueRatio,
    chainAddressToId: context.chainAddressToId,
    symbolToChainScopedIds: context.symbolToChainScopedIds,
    validationReferences: context.validationReferences,
    retainedTvlUsd: enrichment.rawContribTvl,
    capturedAt: context.measuredTargetCapturedAt,
  };
}

function toRegisteredTargetOutput(
  measuredExecutionTarget: DexMeasuredExecutionTarget | null,
): DexExecutionTargetFactoryOutput {
  return measuredExecutionTarget
    ? { measuredExecutionTarget, executionCapabilityGate: undefined }
    : {
        executionCapabilityGate: {
          family: "measured-execution",
          reason: "target-unresolved",
        },
      };
}

// --- QuoterV2 (Uniswap V3) ---

// Candidate maps are completed by the source stage before target resolution.
// Index that generation once, rather than scanning the entire family per pool.
const candidateIndexes = new WeakMap<
  DexExecutionTargetFactoryInput["context"]["uniV3ExecutionCandidates"],
  {
    exact: Map<string, UniV3ExecutionCandidate[]>;
    pair: Map<string, UniV3ExecutionCandidate[]>;
  }
>();

function getCandidateIndexes(
  candidates: DexExecutionTargetFactoryInput["context"]["uniV3ExecutionCandidates"],
) {
  const existing = candidateIndexes.get(candidates);
  if (existing) return existing;
  const indexes = {
    exact: new Map<string, UniV3ExecutionCandidate[]>(),
    pair: new Map<string, UniV3ExecutionCandidate[]>(),
  };
  for (const bucket of candidates.values()) {
    for (const candidate of bucket) {
      const pairKey = buildUniV3ExecutionCandidateKey(
        candidate.chain, candidate.tokens.map((token) => token.address), 0,
      );
      if (pairKey == null) continue;
      const exactKey = `${canonicalExitRouteAssetKey(candidate.chain, candidate.poolAddress)}|${pairKey}`;
      const pairEntries = indexes.pair.get(pairKey) ?? [];
      pairEntries.push(candidate);
      indexes.pair.set(pairKey, pairEntries);
      const exactEntries = indexes.exact.get(exactKey) ?? [];
      exactEntries.push(candidate);
      indexes.exact.set(exactKey, exactEntries);
    }
  }
  candidateIndexes.set(candidates, indexes);
  return indexes;
}

export function buildQuoterV2RegisteredExecutionTarget(
  input: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  const { context, identity } = input;
  if (identity.protocol !== "uniswap-v3") return null;

  const indexes = getCandidateIndexes(context.uniV3ExecutionCandidates);
  const tokenKey = buildUniV3ExecutionCandidateKey(
    identity.chainNorm, identity.pool.underlyingTokens, 0,
  );
  const exactPoolKey = canonicalExitRouteAssetKey(identity.chainNorm, identity.pool.pool);
  const hasExactPoolAddress = /^0x[a-f0-9]{40}$/.test(
    exactPoolKey.slice(identity.chainNorm.length + 1),
  );
  let matchingCandidates: readonly UniV3ExecutionCandidate[];
  if (hasExactPoolAddress) {
    matchingCandidates = tokenKey == null
      ? []
      : indexes.exact.get(`${exactPoolKey}|${tokenKey}`) ?? [];
    // The physical address and currency pair own identity. Display fee metadata
    // can be absent or stale; the exact source candidate owns the executable fee.
  } else {
    const feePips = parseUniV3FeePips(identity.pool.poolMeta);
    const executionKey = buildUniV3ExecutionCandidateKey(
      identity.chainNorm, identity.pool.underlyingTokens, feePips,
    );
    // An absent display fee is not a zero fee. Only a unique source candidate
    // across all actual fees may recover it; a known fee never broadens scope.
    matchingCandidates = feePips == null && tokenKey != null
      ? indexes.pair.get(tokenKey) ?? []
      : executionKey ? context.uniV3ExecutionCandidates.get(executionKey) ?? [] : [];
  }
  if (matchingCandidates.length !== 1) {
    return {
      executionCapabilityGate: {
        family: "measured-execution",
        reason: "target-unresolved",
      },
    };
  }

  const measuredExecutionTarget = buildUniV3MeasuredExecutionTarget(
    buildRegisteredTargetInput(input, matchingCandidates[0]!),
  );
  return toRegisteredTargetOutput(measuredExecutionTarget);
}

// --- Uniswap V4 ---

function retainedPoolId(poolId: string, chain: string): string | null {
  const normalized = poolId.trim().toLowerCase();
  const colon = normalized.lastIndexOf(":");
  const prefix = colon === -1 ? null : normalized.slice(0, colon);
  const id = normalized.slice(colon + 1);
  if (!/^0x[a-f0-9]{64}$/.test(id) || (prefix !== null && !/^[a-z0-9-]+$/.test(prefix))) return null;
  return prefix === null || prefix === chain ? id : null;
}

export function buildUniswapV4RegisteredExecutionTarget(
  input: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  const { context, identity } = input;
  if (identity.protocol !== "uniswap-v4") return null;

  const exactPoolId = retainedPoolId(identity.pool.pool, identity.chainNorm);
  const currencyKey = buildUniswapV4ExecutionCandidateKey(
    identity.chainNorm, identity.pool.underlyingTokens, 0,
  );
  if (!currencyKey || (
    !exactPoolId && /0x[a-f0-9]{64}$/i.test(identity.pool.pool.trim())
  )) return toRegisteredTargetOutput(null);

  let candidate: UniswapV4ExecutionCandidate | undefined;
  if (exactPoolId) {
    // Do not flatten/copy the whole source inventory for every retained pool.
    for (const candidates of context.uniswapV4ExecutionCandidates.values()) {
      for (const current of candidates) {
        if (current.chain !== identity.chainNorm || current.poolId !== exactPoolId) continue;
        if (buildUniswapV4ExecutionCandidateKey(
          current.chain, current.tokens.map((token) => token.address), 0,
        ) !== currencyKey) continue;
        if (candidate) return toRegisteredTargetOutput(null);
        candidate = current;
      }
    }
  } else {
    const executionKey = buildUniswapV4ExecutionCandidateKey(
      identity.chainNorm, identity.pool.underlyingTokens,
      parseUniV3FeePips(identity.pool.poolMeta),
    );
    const candidates = executionKey
      ? context.uniswapV4ExecutionCandidates.get(executionKey) ?? []
      : [];
    if (candidates.length === 1) candidate = candidates[0];
  }
  if (!candidate) {
    return {
      executionCapabilityGate: {
        family: "measured-execution",
        reason: "target-unresolved",
      },
    };
  }

  const measuredExecutionTarget = buildUniswapV4MeasuredExecutionTarget(
    {
      ...buildRegisteredTargetInput(input, candidate),
      identityMatch: exactPoolId ? "exact-pool-id" : "token-fee",
    },
  );
  return toRegisteredTargetOutput(measuredExecutionTarget);
}

// --- Sui CLMM ---

/** Native object/Move-type identities never enter the EVM-only V1 target schema.
 * The native shadow collector proves package, pool and currency identities on chain. */
export function buildSuiClmmRegisteredExecutionTarget(
  { identity }: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  if (identity.chainNorm !== "sui" || !suiClmmFamily(identity.protocol)) return null;
  const poolId = suiClmmPoolId(identity.pool.pool);
  const coins = identity.pool.underlyingTokens?.map(suiCoinType);
  const resolved = poolId != null && coins?.length === 2 && coins.every((coin) => coin != null) && coins[0] !== coins[1];
  return { executionCapabilityGate: { family: "measured-execution", reason: resolved ? "activation-pending" : "target-unresolved" } };
}

// --- Solidly V2 & EVM V2 Constant-Product ---

/** A discovery candidate is not a quote target or evidence: the V2 enrichment proves it at one block. */
function buildSolidlyV2RegisteredExecutionTarget(
  input: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  const candidate = buildSolidlyV2ExecutionCandidate({
    chain: input.identity.chainNorm,
    protocol: input.identity.pool.project,
    poolType: input.enrichment.resolvedPoolType,
    poolAddress: input.identity.pool.pool,
    tokenAddresses: input.identity.pool.underlyingTokens ?? [],
    tokenSymbols: parsePoolSymbols(input.identity.pool.symbol),
  });
  return candidate ? { evmV2ExecutionCandidate: candidate } : null;
}

const EVM_V2_PROFILE_ID = "evm-v2-constant-product-v1";

function parseSlashPairSymbols(symbol: string): string[] | undefined {
  const symbols = symbol
    .split("/")
    .map((value) => value.trim())
    .filter(Boolean);

  return symbols.length === 2 ? symbols : undefined;
}

function readStablecoinPrice(
  input: DexExecutionTargetFactoryInput,
  stablecoinId: string,
): number | null {
  const price = input.context.stablecoinPriceById?.get(stablecoinId);
  return typeof price === "number" && Number.isFinite(price) && price > 0
    ? price
    : null;
}

function readTokenMetadata(
  input: DexExecutionTargetFactoryInput,
  chain: string,
  address: string,
) {
  const assetKey = canonicalExitRouteAssetKey(chain, address);
  const stablecoinId = input.context.chainAddressToId.get(assetKey);
  const metadata = input.context.contractMetaByChainAddress?.get(assetKey);
  const decimals = metadata?.decimals;
  const metadataStablecoinId = metadata?.stablecoinId.trim();

  if (
    !metadata ||
    decimals == null ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 36 ||
    !metadataStablecoinId ||
    (stablecoinId != null && stablecoinId !== metadataStablecoinId)
  ) {
    return null;
  }

  return {
    decimals,
    stablecoinId: stablecoinId ?? metadataStablecoinId,
    symbol: metadata.symbol?.trim() || address,
  };
}

function buildEvmV2Target(
  input: DexExecutionTargetFactoryInput,
): DexMeasuredExecutionTarget | null {
  const { context, identity, enrichment, stablecoinId } = input;
  const tokenAddresses = identity.pool.underlyingTokens;
  const chain = identity.chainNorm;

  if (!tokenAddresses || tokenAddresses.length !== 2) {
    return null;
  }

  const candidate = buildEvmV2ExecutionCandidate({
    chain: identity.chainNorm,
    protocol: identity.pool.project,
    poolType: enrichment.resolvedPoolType,
    poolAddress: identity.pool.pool,
    tokenAddresses,
    tokenSymbols: parseSlashPairSymbols(identity.pool.symbol),
  });

  if (!candidate || candidate.source === "solidly-v2") {
    return null;
  }

  const tokenMetadata = candidate.tokenAddresses.map((address) =>
    readTokenMetadata(input, chain, address),
  );

  if (tokenMetadata.some((metadata) => metadata === null)) {
    return null;
  }

  const trackedIndexes = candidate.tokenAddresses.flatMap((_, index) =>
    tokenMetadata[index]?.stablecoinId === stablecoinId ? [index] : [],
  );

  if (trackedIndexes.length !== 1) {
    return null;
  }

  const tokenInIndex = trackedIndexes[0];
  const tokenOutIndex = tokenInIndex === 0 ? 1 : 0;
  const tokenIn = tokenMetadata[tokenInIndex];
  const tokenOut = tokenMetadata[tokenOutIndex];

  if (!tokenIn || !tokenOut || !tokenOut.stablecoinId) {
    return null;
  }

  const tokenInPrice = readStablecoinPrice(input, stablecoinId);
  const tokenOutPrice = readStablecoinPrice(input, tokenOut.stablecoinId);
  const retainedTvlUsd = enrichment.rawContribTvl;

  if (
    tokenInPrice === null ||
    tokenOutPrice === null ||
    typeof retainedTvlUsd !== "number" ||
    !Number.isFinite(retainedTvlUsd) ||
    retainedTvlUsd <= 0 ||
    context.measuredTargetCapturedAt == null
  ) {
    return null;
  }

  const feePips =
    candidate.source === "uniswap-v2"
      ? 3_000
      : candidate.source === "pancakeswap-v2"
        ? 2_500
        : undefined;
  const poolId = canonicalExitRouteAssetKey(
    chain,
    candidate.poolAddress,
  );
  const protocol = identity.pool.project.trim().toLowerCase();

  return {
    schemaVersion: DEX_MEASURED_TARGET_SCHEMA_VERSION,
    targetId: buildDexMeasuredExecutionTargetId({
      adapterProfileId: EVM_V2_PROFILE_ID,
      stablecoinId,
      protocol,
      chain,
      poolId,
      tokenInAddress: candidate.tokenAddresses[tokenInIndex],
      tokenOutAddress: candidate.tokenAddresses[tokenOutIndex],
      poolTokenAddresses: candidate.tokenAddresses,
      feePips,
    }),
    stablecoinId,
    adapterProfileId: EVM_V2_PROFILE_ID,
    protocol,
    chain,
    poolId,
    tokenIn: {
      address: candidate.tokenAddresses[tokenInIndex],
      symbol: tokenIn.symbol,
      decimals: tokenIn.decimals,
      referencePriceUsd: tokenInPrice,
      trackedAssetId: stablecoinId,
    },
    tokenOut: {
      address: candidate.tokenAddresses[tokenOutIndex],
      symbol: tokenOut.symbol,
      decimals: tokenOut.decimals,
      referencePriceUsd: tokenOutPrice,
      trackedAssetId: tokenOut.stablecoinId,
    },
    feePips,
    retainedTvlUsd,
    retainedPoolPriceUsd: tokenInPrice,
    capturedAt: context.measuredTargetCapturedAt,
    poolTokenAddresses: candidate.tokenAddresses,
  };
}

export function buildEvmV2RegisteredExecutionTarget(
  input: DexExecutionTargetFactoryInput,
): DexExecutionTargetFactoryOutput | null {
  const solidlyCandidate = buildSolidlyV2RegisteredExecutionTarget(input);
  if (solidlyCandidate) return solidlyCandidate;
  const target = buildEvmV2Target(input);

  return target
    ? { measuredExecutionTarget: target, executionCapabilityGate: undefined }
    : null;
}
