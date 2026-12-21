import { z } from "zod";
import type { sha256HexFromBytes } from "@shared/lib/sha256";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { ReviewedDeploymentSupplyObservation, ReviewedDeploymentUnitPartitionV1 } from "@shared/types/safety-score-v9-supply-attribution";
import { throwIfAborted } from "../abort";
import {
  getRpcAuthHeaders,
  registryRpcEndpoints,
  registryRpcUrls,
  type ChainRpcConfig,
} from "../chain-registry";
import type {
  EvmBlockHeader,
  EvmMulticall3Call,
  EvmMulticall3Result,
  fetchEvmBlockHeader,
  fetchEvmBlockNumber,
  fetchEvmCodeAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmStorageAtBlock,
} from "../evm-rpc";
import { decodeNonZeroAddressWord, decodeUint256Word } from "../evm-abi-codec";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR } from "../evm-selectors";
import { fetchJsonWithRetry } from "../fetch-retry";
import {
  buildReviewedDeploymentRouteInventory,
  deriveReviewedDeploymentUnitPartition,
  normalizeReviewedDeploymentAddress,
  PHAROS_REVIEWED_DEPLOYMENT_MIN_BLOCK_LAG,
  reviewedDeploymentObservationTimingIssue,
} from "./supply-attribution-contract";

const REVIEWED_DEPLOYMENT_MAX_SCORING_CLOCK_REWIND_BLOCKS = 128;
const REVIEWED_DEPLOYMENT_SOLANA_BLOCK_ANCHOR_LOOKBACK_SLOTS = 64;
const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
// Chain 1672 rejects EIP-1898; only this reviewed chain may use bracketed numbered state.
const BRACKETED_NUMBER_PIN_MIN_LAG_BY_CHAIN_ID: Readonly<Record<string, number>> = {
  pharos: PHAROS_REVIEWED_DEPLOYMENT_MIN_BLOCK_LAG,
};

export type ReviewedDeploymentObservationRejectionCode =
  | "route-inventory-unavailable"
  | "deployment-identity-unavailable"
  | "deployment-identity-authored-withholding"
  | "chain-rpc-unavailable"
  | "safe-block-unavailable"
  | "deployment-pin-lag-violation"
  | "deployment-pin-header-mismatch"
  | "deployment-state-unavailable"
  | "deployment-state-invalid"
  | "deployment-identity-mismatch"
  | "deployment-observation-skew"
  | "packet-reconciliation-failed";

export type ReviewedDeploymentObservationAttempt =
  | { status: "accepted"; attribution: ReviewedDeploymentUnitPartitionV1 }
  | {
      status: "rejected";
      rejectionCode: ReviewedDeploymentObservationRejectionCode;
      failedRouteId: string | null;
    };

export type ReviewedDeploymentObservationResult =
  | { status: "accepted"; observation: ReviewedDeploymentSupplyObservation }
  | {
      status: "rejected";
      rejectionCode: ReviewedDeploymentObservationRejectionCode;
      failedRouteId: string;
    };

export interface ReviewedDeploymentEvmObserverDependencies {
  sha256HexFromBytes: typeof sha256HexFromBytes;
  fetchEvmBlockNumber: typeof fetchEvmBlockNumber;
  fetchEvmBlockHeader: typeof fetchEvmBlockHeader;
  fetchEvmCodeAtBlock: typeof fetchEvmCodeAtBlock;
  fetchEvmMulticall3Aggregate3AtBlock: typeof fetchEvmMulticall3Aggregate3AtBlock;
  fetchEvmStorageAtBlock: typeof fetchEvmStorageAtBlock;
}

type ReviewedDeploymentEvmProtocolResult =
  | { status: "accepted"; implementationAddress?: string; observation: Partial<ReviewedDeploymentSupplyObservation> }
  | { status: "rejected"; rejectionCode: "deployment-state-unavailable" | "deployment-state-invalid" };

export async function observeReviewedEvmDeployment<Identity>(input: {
  routeId: string; chainId: string; contractAddress: string; scoringClockSec: number;
  chainRpcs: Map<string, ChainRpcConfig>; dependencies: ReviewedDeploymentEvmObserverDependencies;
  signal?: AbortSignal;
  observationWindow?: { earliestTimestamp: number; latestTimestamp: number };
  identity: (routeId: string) => Identity | undefined;
  safeBlockLag: (identity: Identity, chainId: string) => number;
  safeBlockAgeSec?: number;
  extraRpcUrls: (identity: Identity, chainId: string) => readonly string[] | undefined;
  protocolCalls: (identity: Identity) => readonly EvmMulticall3Call[];
  decodeProtocolObservation: (context: { identity: Identity; results: EvmMulticall3Result[];
    implementationSlot: `0x${string}` }) => ReviewedDeploymentEvmProtocolResult;
  identityValidationError: (observation: ReviewedDeploymentSupplyObservation) => string | null;
}): Promise<ReviewedDeploymentObservationResult> {
  const { routeId, chainId, contractAddress, chainRpcs, dependencies, signal } = input;
  const rejectDeployment = (
    rejectionCode: ReviewedDeploymentObservationRejectionCode,
  ): ReviewedDeploymentObservationResult => ({
    status: "rejected",
    rejectionCode,
    failedRouteId: routeId,
  });
  const identity = input.identity(routeId);
  if (!identity) return rejectDeployment("deployment-identity-unavailable");
  if (chainId === "tron" || chainRpcs.get(chainId)?.type === "tron") {
    return rejectDeployment("deployment-state-unavailable");
  }

  const extraRpcUrls = input.extraRpcUrls(identity, chainId);
  // Registry promotion alone cannot expand the reviewed V9 deployment inventory.
  const hasIncumbentRpc = registryRpcEndpoints(chainRpcs.get(chainId)).some(endpoint => endpoint.operator !== "dwellir");
  if (!hasIncumbentRpc && (extraRpcUrls?.length ?? 0) === 0) {
    return rejectDeployment("chain-rpc-unavailable");
  }
  const options = safetyScoreV9EvmObservationOptions({ chainRpcs,
    ...(extraRpcUrls ? { extraRpcUrls } : {}), signal });
  const headBlockNumber = await dependencies.fetchEvmBlockNumber(chainId, options);
  const safetyLag = input.safeBlockAgeSec === undefined ? input.safeBlockLag(identity, chainId) : 0;
  if (headBlockNumber === null || !Number.isSafeInteger(safetyLag) ||
      safetyLag < 0 || headBlockNumber < safetyLag ||
      (input.safeBlockAgeSec === undefined ? safetyLag === 0 :
        !Number.isSafeInteger(input.safeBlockAgeSec) || input.safeBlockAgeSec <= 0)) {
    return rejectDeployment("safe-block-unavailable");
  }
  const numberPinMinLag = BRACKETED_NUMBER_PIN_MIN_LAG_BY_CHAIN_ID[chainId];
  if (numberPinMinLag !== undefined && safetyLag < numberPinMinLag) {
    return rejectDeployment("deployment-pin-lag-violation");
  }

  const fetchHeader = (number: number) => dependencies.fetchEvmBlockHeader(chainId, number, options);
  throwIfAborted(signal);
  let blockHeader = await fetchHeader(headBlockNumber - safetyLag);
  if (blockHeader === null) return rejectDeployment("safe-block-unavailable");
  blockHeader = input.safeBlockAgeSec === undefined
    ? await rewindEvmBlockHeaderToScoringClock({
        initialHeader: blockHeader, scoringClockSec: input.scoringClockSec, signal, fetchHeader,
      })
    : await findEvmBlockHeaderInTimestampWindow({
        initialHeader: blockHeader, earliestTimestamp: 0,
        latestTimestamp: Math.min(input.scoringClockSec, Math.floor(Date.now() / 1_000) - input.safeBlockAgeSec),
        newest: true, maxRewindBlocks: REVIEWED_DEPLOYMENT_MAX_SCORING_CLOCK_REWIND_BLOCKS,
        signal, fetchHeader,
      });
  if (blockHeader === null) return rejectDeployment("safe-block-unavailable");
  if (input.observationWindow) {
    blockHeader = await findEvmBlockHeaderInTimestampWindow({
      initialHeader: blockHeader, ...input.observationWindow,
      latestTimestamp: Math.min(input.observationWindow.latestTimestamp, input.scoringClockSec),
      signal, fetchHeader: number => dependencies.fetchEvmBlockHeader(chainId, number, options),
    });
    if (!blockHeader) return rejectDeployment("deployment-observation-skew");
  }
  const blockNumber = blockHeader.number;
  const numberPinned = numberPinMinLag !== undefined;
  if (numberPinned && blockNumber > headBlockNumber - numberPinMinLag) {
    return rejectDeployment("deployment-pin-lag-violation");
  }
  const pinHeaderMatches = async () => {
    const header = await dependencies.fetchEvmBlockHeader(chainId, blockNumber, options);
    return header?.number === blockNumber && header.hash === blockHeader.hash &&
      header.timestamp === blockHeader.timestamp;
  };
  if (numberPinned && !await pinHeaderMatches()) {
    return rejectDeployment("deployment-pin-header-mismatch");
  }
  const stateOptions = numberPinned ? options : {
    ...options, stateBlockHash: blockHeader.hash, multicallFallbackBlockHash: blockHeader.hash,
  };
  const calls = [
    { label: "total-supply", target: contractAddress, callData: TOTAL_SUPPLY_SELECTOR, allowFailure: false },
    { label: "decimals", target: contractAddress, callData: DECIMALS_SELECTOR, allowFailure: false },
    ...input.protocolCalls(identity),
  ];
  const [results, runtimeCode, implementationSlot] = await Promise.all([
    dependencies.fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, blockNumber, stateOptions),
    dependencies.fetchEvmCodeAtBlock(chainId, contractAddress, blockNumber, stateOptions),
    dependencies.fetchEvmStorageAtBlock(chainId, contractAddress,
      EIP1967_IMPLEMENTATION_SLOT, blockNumber, stateOptions),
  ]);
  if (!results || results.length !== calls.length || !runtimeCode || !implementationSlot) {
    return rejectDeployment("deployment-state-unavailable");
  }

  const totalSupplyRaw = decodeEvmUint256(results[0]);
  const decimalsRaw = decodeEvmUint256(results[1]);
  const runtimeBytes = decodeEvmHexBytes(runtimeCode);
  if (totalSupplyRaw === null || decimalsRaw === null ||
      decimalsRaw > 36n || runtimeBytes === null) {
    return rejectDeployment("deployment-state-invalid");
  }
  const protocolResult = input.decodeProtocolObservation({
    identity,
    results,
    implementationSlot,
  });
  if (protocolResult.status === "rejected") return rejectDeployment(protocolResult.rejectionCode);
  const implementationBytes = protocolResult.implementationAddress
    ? decodeEvmHexBytes(await dependencies.fetchEvmCodeAtBlock(
        chainId,
        protocolResult.implementationAddress,
        blockNumber,
        stateOptions,
      ) ?? "")
    : null;
  if (protocolResult.implementationAddress && implementationBytes === null) {
    return rejectDeployment("deployment-state-unavailable");
  }
  if (numberPinned && !await pinHeaderMatches()) {
    return rejectDeployment("deployment-pin-header-mismatch");
  }

  const observation: ReviewedDeploymentSupplyObservation = {
    routeId,
    chainId,
    contractAddress: normalizeReviewedDeploymentAddress(chainId, contractAddress),
    decimals: Number(decimalsRaw),
    rawSupply: totalSupplyRaw.toString(),
    blockNumberOrSlot: blockNumber.toString(),
    blockTimeSec: blockHeader.timestamp,
    blockHash: blockHeader.hash,
    runtimeCodeSha256: dependencies.sha256HexFromBytes(runtimeBytes),
    ...(protocolResult.implementationAddress && implementationBytes
      ? {
          implementationAddress: protocolResult.implementationAddress,
          implementationCodeSha256: dependencies.sha256HexFromBytes(implementationBytes),
        }
      : {}),
    ...protocolResult.observation,
  };
  return input.identityValidationError(observation) === null
    ? { status: "accepted", observation }
    : rejectDeployment("deployment-identity-mismatch");
}

export async function rewindEvmBlockHeaderToScoringClock(input: {
  initialBlockNumber?: number;
  initialHeader?: EvmBlockHeader;
  scoringClockSec: number;
  fetchHeader: (blockNumber: number) => Promise<EvmBlockHeader | null>;
  signal?: AbortSignal;
  maxRewindBlocks?: number;
}): Promise<EvmBlockHeader | null> {
  let blockNumber = input.initialHeader?.number ?? input.initialBlockNumber ?? -1;
  let header = input.initialHeader ?? null;
  const maxRewindBlocks = input.maxRewindBlocks
    ?? REVIEWED_DEPLOYMENT_MAX_SCORING_CLOCK_REWIND_BLOCKS;
  for (let rewind = 0; rewind <= maxRewindBlocks && blockNumber >= 0; rewind += 1) {
    throwIfAborted(input.signal);
    header ??= await input.fetchHeader(blockNumber);
    if (header === null) return null;
    if (header.timestamp <= input.scoringClockSec) return header;
    blockNumber -= 1;
    header = null;
  }
  return null;
}

/** Find a safe header in the inclusive window, optionally the newest one.
 * Exponential bracketing stays near the supplied safe head; binary refinement
 * finds the newest eligible block or repairs an overshot window. Return the fetched
 * hash-bearing header so callers do not perform a second numbered lookup.
 */
export async function findEvmBlockHeaderInTimestampWindow(input: {
  initialHeader: EvmBlockHeader;
  earliestTimestamp: number;
  latestTimestamp: number;
  newest?: boolean;
  maxRewindBlocks?: number;
  fetchHeader: (blockNumber: number) => Promise<EvmBlockHeader | null>;
  signal?: AbortSignal;
}): Promise<EvmBlockHeader | null> {
  let newer = input.initialHeader;
  if (input.earliestTimestamp > input.latestTimestamp) return null;
  throwIfAborted(input.signal);
  if (newer.timestamp <= input.latestTimestamp) {
    return newer.timestamp >= input.earliestTimestamp ? newer : null;
  }
  const anchor = newer.number;
  const floor = Math.max(0, anchor - (input.maxRewindBlocks ?? anchor));
  let offset = 1;
  while (newer.number > floor) {
    const number = Math.max(floor, anchor - offset);
    throwIfAborted(input.signal);
    const header = await input.fetchHeader(number);
    if (!header || header.number !== number || header.timestamp > newer.timestamp) return null;
    if (header.timestamp <= input.latestTimestamp) {
      if (!input.newest && header.timestamp >= input.earliestTimestamp) return header;
      let older = header;
      while (older.number + 1 < newer.number) {
        const mid = older.number + Math.floor((newer.number - older.number) / 2);
        throwIfAborted(input.signal);
        const candidate = await input.fetchHeader(mid);
        if (!candidate || candidate.number !== mid ||
          candidate.timestamp < older.timestamp || candidate.timestamp > newer.timestamp) return null;
        if (candidate.timestamp > input.latestTimestamp) newer = candidate;
        else if (input.newest || candidate.timestamp < input.earliestTimestamp) older = candidate;
        else return candidate;
      }
      return input.newest && older.timestamp >= input.earliestTimestamp ? older : null;
    }
    newer = header;
    offset = Math.min(anchor - floor, offset * 2);
  }
  return null;
}

export async function observeReviewedDeploymentUnitPartitionAttempt(input: {
  assetId: string;
  aggregateSupplyUsd: number;
  registryFingerprint: string;
  scoringClockSec: number;
  signal?: AbortSignal;
  /** Null is an authored withholding; undefined is an accidentally missing identity. */
  identityRuntime: (routeId: string) => "evm" | "solana" | null | undefined;
  observeEvm: (route: {
    routeId: string;
    chainId: string;
    contractAddress: string;
  }, observationWindow?: { earliestTimestamp: number; latestTimestamp: number }) => Promise<ReviewedDeploymentObservationResult>;
  observeSolana: (route: {
    routeId: string;
    chainId: string;
    contractAddress: string;
  }) => Promise<ReviewedDeploymentSupplyObservation | null>;
  identityValidationError: (observation: ReviewedDeploymentSupplyObservation) => string | null;
}): Promise<ReviewedDeploymentObservationAttempt> {
  const inventory = buildReviewedDeploymentRouteInventory(input.assetId);
  if (!inventory) {
    return { status: "rejected", rejectionCode: "route-inventory-unavailable", failedRouteId: null };
  }

  const observations: ReviewedDeploymentSupplyObservation[] = [];
  const routes = [...inventory.routes].sort((a, b) => Number(input.identityRuntime(b.routeId) === "solana") - Number(input.identityRuntime(a.routeId) === "solana"));
  for (const route of routes) {
    throwIfAborted(input.signal);
    const runtime = input.identityRuntime(route.routeId);
    if (!runtime) {
      return {
        status: "rejected",
        rejectionCode: runtime === null ? "deployment-identity-authored-withholding" : "deployment-identity-unavailable",
        failedRouteId: route.routeId,
      };
    }
    const skew = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxSkewSec;
    const times = observations.map(observation => observation.blockTimeSec);
    const observationWindow = times.length > 0 ? {
      earliestTimestamp: Math.max(...times) - skew,
      latestTimestamp: Math.min(...times) + skew,
    } : undefined;
    const result = runtime === "evm"
      ? await input.observeEvm(route, observationWindow)
      : await input.observeSolana(route).then<ReviewedDeploymentObservationResult>((observation) => observation
          ? { status: "accepted", observation }
          : {
              status: "rejected",
              rejectionCode: "deployment-state-unavailable",
              failedRouteId: route.routeId,
            });
    if (result.status === "rejected") return result;
    if (input.identityValidationError(result.observation)) {
      return {
        status: "rejected",
        rejectionCode: "deployment-identity-mismatch",
        failedRouteId: route.routeId,
      };
    }
    observations.push(result.observation);
  }

  const blockTimes = observations.map((observation) => observation.blockTimeSec);
  const captureStartedAtSec = Math.min(...blockTimes);
  const captureEndedAtSec = Math.max(...blockTimes);
  const timingIssue = reviewedDeploymentObservationTimingIssue({
    assetId: input.assetId,
    clockSec: input.scoringClockSec,
    captureStartedAtSec,
    captureEndedAtSec,
    observedAtSec: captureEndedAtSec,
    deployments: observations,
  });
  if (timingIssue) {
    return {
      status: "rejected",
      rejectionCode: "deployment-observation-skew",
      failedRouteId: timingIssue.failedRouteId,
    };
  }

  const attribution = deriveReviewedDeploymentUnitPartition({
    assetId: input.assetId,
    aggregateSupplyUsd: input.aggregateSupplyUsd,
    registryFingerprint: input.registryFingerprint,
    scoringClockSec: input.scoringClockSec,
    observations,
  });
  return attribution
    ? { status: "accepted", attribution }
    : { status: "rejected", rejectionCode: "packet-reconciliation-failed", failedRouteId: null };
}

const SOLANA_RPC_URLS = [
  "https://api.mainnet-beta.solana.com",
  "https://api.mainnet.solana.com",
  "https://solana.api.pocket.network",
  "https://solana-rpc.publicnode.com",
] as const;

/** Solana JSON-RPC envelope; observers validate the method-specific `result` at their read sites. */
const SolanaRpcEnvelopeSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).nullable().optional(),
});

interface SolanaMintAccountValue {
  owner?: string;
  data?: {
    parsed?: {
      info?: {
        decimals?: number;
        supply?: string;
        mintAuthority?: string | null;
      };
    };
  };
}

interface SolanaControllerAccountValue {
  owner?: string;
  executable?: boolean;
}

interface SolanaMultipleAccountsResult {
  context?: { slot?: number };
  value?: [
    SolanaMintAccountValue | null,
    SolanaControllerAccountValue | null,
  ];
}

interface SolanaBlockResult {
  blockhash?: string;
  blockTime?: number | null;
}

export interface ReviewedDeploymentSolanaIdentity {
  programOwner: string;
  mintAuthority: string;
  controllerAddress: string;
  controllerProgramOwner: string;
  controllerExecutable: boolean;
}

export type SafetyScoreV9SolanaRpcFetcher = <T>(
  method: string,
  params: unknown[],
  signal?: AbortSignal,
) => Promise<T | null>;

export function decodeEvmUint256(
  result: EvmMulticall3Result | undefined,
): bigint | null {
  return result?.success ? decodeUint256Word(result.returnData) : null;
}

export function decodeEvmAddress(
  result: EvmMulticall3Result | undefined,
): string | null {
  return result?.success
    ? decodeNonZeroAddressWord(result.returnData)
    : null;
}

export function decodeEvmHexBytes(value: string): Uint8Array | null {
  const body = value.startsWith("0x") ? value.slice(2) : value;
  if (
    body.length === 0 ||
    body.length % 2 !== 0 ||
    !/^[0-9a-fA-F]+$/.test(body)
  ) {
    return null;
  }
  const bytes = new Uint8Array(body.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(
      body.slice(index * 2, index * 2 + 2),
      16,
    );
  }
  return bytes;
}

export function safetyScoreV9EvmObservationOptions(input: {
  chainRpcs: Map<string, ChainRpcConfig>;
  extraRpcUrls?: readonly string[];
  signal?: AbortSignal;
}) {
  return {
    chainRpcs: input.chainRpcs,
    ...(input.extraRpcUrls
      ? { extraRpcUrls: [...input.extraRpcUrls] }
      : {}),
    signal: input.signal,
    timeoutMs: 10_000,
    maxRetries: 1,
  };
}

export async function fetchSafetyScoreV9SolanaRpc<T>(
  method: string,
  params: unknown[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<T | null> {
  const configured = chainRpcs?.get("solana");
  const rpcUrls = [
    ...registryRpcUrls(configured),
    ...SOLANA_RPC_URLS,
  ].filter((rpcUrl, index, values): rpcUrl is string =>
    typeof rpcUrl === "string" && values.indexOf(rpcUrl) === index,
  );
  for (const rpcUrl of rpcUrls) {
    throwIfAborted(signal);
    const result = await fetchJsonWithRetry<unknown>(
      rpcUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getRpcAuthHeaders(rpcUrl),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      },
      1,
      { timeoutMs: 10_000, maxResponseBytes: 128_000 },
    );
    if (!result?.response.ok) continue;
    const envelope = SolanaRpcEnvelopeSchema.safeParse(result.body);
    if (envelope.success && !envelope.data.error && envelope.data.result !== undefined) {
      // `SafetyScoreV9SolanaRpcFetcher` forwards the caller's asserted result
      // type; the envelope around it is schema-admitted here.
      return envelope.data.result as T;
    }
  }
  return null;
}

export type SolanaBlockAnchorResult =
  | { ok: true; slot: number; blockHash: string; blockTimeSec: number }
  | { ok: false; reason: "read-unavailable" | "missing-block-pin" };

const SOLANA_BLOCKHASH_RE = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;

/**
 * Resolve one produced finalized Solana block anchor at or before `contextSlot`
 * (or strictly at `contextSlot` when `requireExactContextSlot` is set).
 */
export async function resolveSolanaFinalizedBlockAnchor(input: {
  contextSlot: number;
  lookbackSlots?: number;
  requireExactContextSlot?: boolean;
  commitment?: string;
  signal?: AbortSignal;
  fetchRpc: SafetyScoreV9SolanaRpcFetcher;
}): Promise<SolanaBlockAnchorResult> {
  const commitment = input.commitment ?? "finalized";
  const lookback = input.lookbackSlots ?? REVIEWED_DEPLOYMENT_SOLANA_BLOCK_ANCHOR_LOOKBACK_SLOTS;
  const startSlot = input.requireExactContextSlot ? input.contextSlot : Math.max(0, input.contextSlot - lookback);
  const blockSlots = await input.fetchRpc<number[]>(
    "getBlocks",
    [startSlot, input.contextSlot, { commitment, minContextSlot: input.contextSlot }],
    input.signal,
  );
  if (blockSlots === null || !Array.isArray(blockSlots)) {
    return { ok: false, reason: "read-unavailable" };
  }
  const slot = input.requireExactContextSlot
    ? blockSlots.length === 1 && blockSlots[0] === input.contextSlot ? input.contextSlot : null
    : blockSlots
      .filter((candidate) => Number.isSafeInteger(candidate) && candidate >= startSlot && candidate <= input.contextSlot)
      .reduce<number | null>((latest, candidate) => (latest === null || candidate > latest ? candidate : latest), null);
  if (slot === null) {
    return { ok: false, reason: "missing-block-pin" };
  }
  const block = await input.fetchRpc<SolanaBlockResult>(
    "getBlock",
    [
      slot,
      {
        commitment,
        transactionDetails: "none",
        rewards: false,
        maxSupportedTransactionVersion: 0,
      },
    ],
    input.signal,
  );
  if (block === null) {
    return { ok: false, reason: "read-unavailable" };
  }
  if (
    typeof block.blockTime !== "number" ||
    !Number.isSafeInteger(block.blockTime) ||
    block.blockTime < 0 ||
    typeof block.blockhash !== "string" ||
    !SOLANA_BLOCKHASH_RE.test(block.blockhash)
  ) {
    return { ok: false, reason: "missing-block-pin" };
  }
  return { ok: true, slot, blockHash: block.blockhash, blockTimeSec: block.blockTime };
}

export async function fetchReviewedDeploymentSolanaObservation(
  input: {
    routeId: string;
    contractAddress: string;
    identity: ReviewedDeploymentSolanaIdentity;
    chainRpcs?: Map<string, ChainRpcConfig>;
    signal?: AbortSignal;
  },
  rpc?: SafetyScoreV9SolanaRpcFetcher,
): Promise<ReviewedDeploymentSupplyObservation | null> {
  const fetchRpc: SafetyScoreV9SolanaRpcFetcher = rpc ?? (
    (method, params, signal) =>
      fetchSafetyScoreV9SolanaRpc(method, params, signal, input.chainRpcs)
  );
  const accounts = await fetchRpc<SolanaMultipleAccountsResult>(
    "getMultipleAccounts",
    [
      [input.contractAddress, input.identity.controllerAddress],
      { commitment: "finalized", encoding: "jsonParsed" },
    ],
    input.signal,
  );
  const slot = accounts?.context?.slot;
  const mint = accounts?.value?.[0];
  const controller = accounts?.value?.[1];
  const info = mint?.data?.parsed?.info;
  if (
    typeof slot !== "number" ||
    !Number.isSafeInteger(slot) ||
    typeof info?.supply !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(info.supply) ||
    typeof info.decimals !== "number" ||
    !Number.isInteger(info.decimals) ||
    typeof info.mintAuthority !== "string" ||
    typeof mint?.owner !== "string" ||
    controller?.executable !== input.identity.controllerExecutable ||
    typeof controller.owner !== "string"
  ) {
    return null;
  }

  // A finalized bank slot is not necessarily a produced block: Solana leaders
  // can skip slots, while getMultipleAccounts still reports the current bank
  // context. Resolve the latest produced block at or before that context so a
  // valid account snapshot is not rejected merely because its context slot was
  // skipped. This gives the observation a bounded finalized chronology anchor;
  // the mint and controller values still come from the single account request.
  const anchor = await resolveSolanaFinalizedBlockAnchor({
    contextSlot: slot,
    signal: input.signal,
    fetchRpc,
  });
  if (!anchor.ok) return null;

  return {
    routeId: input.routeId,
    chainId: "solana",
    contractAddress: input.contractAddress,
    decimals: info.decimals,
    rawSupply: info.supply,
    blockNumberOrSlot: anchor.slot.toString(),
    blockTimeSec: anchor.blockTimeSec,
    blockHash: anchor.blockHash,
    programOwner: mint!.owner!,
    mintAuthority: info.mintAuthority,
    controllerAddress: input.identity.controllerAddress,
    controllerProgramOwner: controller!.owner!,
  };
}
