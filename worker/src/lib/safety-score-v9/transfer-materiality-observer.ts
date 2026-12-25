import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { rethrowIfAborted, throwIfAborted } from "../abort";
import { registryRpcUrls, type ChainRpcConfig, type RpcEndpoint } from "../chain-registry";
import { fetchEvmBlockNumber, fetchEvmBlockHeader, fetchEvmMulticall3Aggregate3AtBlock, resolveClosestBlockAtOrBeforeTimestamp } from "../evm-rpc";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR } from "../evm-selectors";
import { getPublicRpcUrl, getSecondaryFallbackRpcUrl } from "../public-rpc-registry";
import { normalizeReviewedDeploymentAddress, reviewedDeploymentIdentityValidationError, reviewedDeploymentObservationTimingIssue } from "./supply-attribution-contract";
import type { ReviewedDeploymentSupplyObservation } from "@shared/types/safety-score-v9-supply-attribution";
import { decodeEvmUint256 } from "./supply-observation-primitives";
import { SAFETY_SCORE_V9_TRANSFER_MATERIALITY_ASSET_IDS, createSafetyScoreV9TransferMaterialityGeneration, type SafetyScoreV9TransferMaterialityGeneration, type SafetyScoreV9TransferMaterialityObservation } from "./transfer-materiality";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { observeEconomicSolanaMint } from "./economic-supply-observer";
import { fetchMoveFungibleAssetSupply } from "../chain-observation";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { hasCompleteEligibleProviderSupply, REVIEWED_PROVIDER_CHAIN_PARTITIONS, REVIEWED_ECONOMIC_SUPPLY_PLANS, REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE } from "./supply-attribution-contract";
import { ReviewedRegistryEntryError } from "@shared/lib/safety-score-v9/reviewed-registry";
import { fetchSafetyScoreV9SolanaRpc, type SafetyScoreV9SolanaRpcFetcher } from "./supply-observation-primitives";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC } from "@shared/lib/cron-jobs";
import type { EvmRpcOptions } from "../evm-rpc";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import type { DwellirNativeCapability } from "../dwellir-native";

export const TRANSFER_MATERIALITY_CAPTURE_BUDGET = Object.freeze({
  maxAssets: 96,
  maxDeploymentsPerAsset: 64,
  maxDeploymentsPerChain: 64,
  maxDeploymentsPerRun: 256,
  chainConcurrency: 3,
  chainTimeoutMs: 15_000,
  wallTimeoutMs: 180_000,
  publicationReserveMs: 15_000,
  maxEvmRequests: 768,
  multicallBatchSize: 64,
  maxResponseBytes: 128 * 1024,
  maxQuantityDigits: 78,
  maxLedgerIdentifierDigits: 20,
});
const MAX_TRANSFER_CENSUS_RAW_QUANTITY = 10n ** BigInt(TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxQuantityDigits);

interface ObserverDependencies {
  fetchEvmBlockNumber: typeof fetchEvmBlockNumber;
  fetchEvmBlockHeader: typeof fetchEvmBlockHeader;
  fetchEvmMulticall3Aggregate3AtBlock: typeof fetchEvmMulticall3Aggregate3AtBlock;
  resolveClosestBlockAtOrBeforeTimestamp: typeof resolveClosestBlockAtOrBeforeTimestamp;
  observeEconomicSolanaMint: typeof observeEconomicSolanaMint;
  fetchMoveFungibleAssetSupply: typeof fetchMoveFungibleAssetSupply;
  fetchSafetyScoreV9SolanaRpc: typeof fetchSafetyScoreV9SolanaRpc;
}

const DEFAULT_DEPENDENCIES: ObserverDependencies = {
  fetchEvmBlockNumber,
  fetchEvmBlockHeader,
  fetchEvmMulticall3Aggregate3AtBlock,
  resolveClosestBlockAtOrBeforeTimestamp,
  observeEconomicSolanaMint,
  fetchMoveFungibleAssetSupply,
  fetchSafetyScoreV9SolanaRpc,
};

function rejected(deploymentKey: string): SafetyScoreV9TransferMaterialityObservation {
  return { deploymentKey, rawTokenUnits: null, decimals: null, blockNumber: null, observedAtSec: null, status: "rejected" };
}

/**
 * Observer-local public RPCs for reviewed transfer-materiality deployments
 * that are absent from the global `PUBLIC_RPC_URLS` map. Do not fold these
 * into reserve-adapter RPC resolution: they exist only so an already-wired
 * independent-liability packet can observe its long-tail legs.
 * Added endpoints passed numbered totalSupply/decimals probes on 2026-10-05.
 * This proves historical read capability, not freshness of a stopped ledger.
 */
const TRANSFER_MATERIALITY_EXTRA_RPCS: Record<string, { rpcUrl: string; fallbackRpcUrl?: string }> = {
  fraxtal: { rpcUrl: "https://rpc.frax.com", fallbackRpcUrl: "https://fraxtal.drpc.org" },
  sei: { rpcUrl: "https://evm-rpc.sei-apis.com", fallbackRpcUrl: "https://sei-evm-rpc.publicnode.com" },
  mode: { rpcUrl: "https://mainnet.mode.network", fallbackRpcUrl: "https://mode.drpc.org" },
  xlayer: { rpcUrl: "https://rpc.xlayer.tech" },
  katana: { rpcUrl: "https://rpc.katana.network", fallbackRpcUrl: "https://rpc.katanarpc.com" },
  sonic: { rpcUrl: "https://rpc.soniclabs.com", fallbackRpcUrl: "https://sonic-rpc.publicnode.com" },
  aurora: { rpcUrl: "https://mainnet.aurora.dev" },
  "polygon-zkevm": { rpcUrl: "https://zkevm-rpc.com", fallbackRpcUrl: "https://polygon-zkevm.drpc.org" },
  berachain: SUPPLY_RPC_DEFAULTS.berachain,
  hyperevm: SUPPLY_RPC_DEFAULTS.hyperevm,
  ink: SUPPLY_RPC_DEFAULTS.ink,
  linea: { rpcUrl: SUPPLY_RPC_DEFAULTS.linea.rpcUrl },
  scroll: SUPPLY_RPC_DEFAULTS.scroll,
  zksync: SUPPLY_RPC_DEFAULTS.zksync,
  abstract: { rpcUrl: "https://api.mainnet.abs.xyz" },
  unichain: SUPPLY_RPC_DEFAULTS.unichain,
  worldchain: SUPPLY_RPC_DEFAULTS.worldchain,
  megaeth: SUPPLY_RPC_DEFAULTS.megaeth,
  nibiru: { rpcUrl: "https://evm-rpc.nibiru.fi" },
};

export function transferMaterialityObserverResolvesRpc(
  chainId: string,
  configured: Map<string, ChainRpcConfig> = new Map(),
): boolean {
  return rpcConfig(chainId, configured) !== null;
}

/** Registry endpoint shape for the observer-local public RPCs: keyless, full history. */
function publicRegistryEndpoints(...urls: readonly (string | undefined)[]): RpcEndpoint[] {
  return urls
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map((url): RpcEndpoint => ({
      url,
      operator: "public",
      keyed: false,
      position: "registry",
      stateHistory: "archive",
      logsHistory: "full",
    }));
}

function rpcConfig(chainId: string, configured: Map<string, ChainRpcConfig>): Map<string, ChainRpcConfig> | null {
  // TRON's block selector only checks existence; it executes latest state.
  // A configured endpoint cannot upgrade that to this historical contract.
  if (chainId === "tron" || configured.get(chainId)?.type === "tron") return null;
  // Preserve V9's reviewed census capability across registry promotion, including public fallbacks when unadmitted.
  if (configured.get(chainId)?.endpoints.some(endpoint =>
    (endpoint.operator !== "dwellir" && endpoint.position === "registry") || endpoint.stateHistory === "archive")) return configured;
  const meta = CHAIN_META[chainId];
  const extra = TRANSFER_MATERIALITY_EXTRA_RPCS[chainId];
  const rpcUrl = extra?.rpcUrl ?? getPublicRpcUrl(chainId);
  if (!meta || meta.type !== "evm" || !rpcUrl) return null;
  return new Map(configured).set(chainId, {
    chainId,
    chainName: meta.name,
    type: "evm",
    endpoints: [
      ...publicRegistryEndpoints(rpcUrl, extra?.fallbackRpcUrl ?? getSecondaryFallbackRpcUrl(chainId)),
      ...(configured.get(chainId)?.endpoints ?? []),
    ],
    explorerUrl: meta.explorerUrl,
  });
}

interface DeploymentTarget {
  assetId: string;
  chainId: string;
  address: string;
  expectedDecimals: number;
  deploymentKey: string;
}

async function observeChainDeployments(
  chainId: string,
  targets: readonly DeploymentTarget[],
  scoringClockSec: number,
  chainRpcs: Map<string, ChainRpcConfig>,
  dependencies: ObserverDependencies,
  signal?: AbortSignal,
  evmBudget?: Pick<EvmRpcOptions, "deadlineMs" | "beforeRequest">,
  dwellirNative?: DwellirNativeCapability,
): Promise<Map<string, SafetyScoreV9TransferMaterialityObservation>> {
  const rejectedRows = () => new Map(targets.map((target) => [target.deploymentKey, rejected(target.deploymentKey)]));
  if (chainId === "solana") {
    const rows = rejectedRows();
    // Snapshot all mints before fetching their shared block anchor. Sequential
    // account/anchor/account reads can move later mints beyond the fixed clock;
    // one finalized context preserves the same quantities and admission gates.
    for (let offset = 0; offset < targets.length; offset += 100) {
      const batch = targets.slice(offset, offset + 100);
      try {
        const snapshot = await dependencies.fetchSafetyScoreV9SolanaRpc<{
          context?: { slot?: number }; value?: unknown[];
        }>("getMultipleAccounts", [batch.map(target => target.address), {
          commitment: "finalized", encoding: "jsonParsed",
        }], signal, chainRpcs);
        if (!snapshot || !Array.isArray(snapshot.value) || snapshot.value.length !== batch.length ||
            !Number.isSafeInteger(snapshot.context?.slot) || snapshot.context!.slot! < 0) continue;
        const anchors = new Map<string, Promise<unknown>>();
        for (const [index, target] of batch.entries()) {
          const read: SafetyScoreV9SolanaRpcFetcher = async <T>(method: string, params: unknown[], readSignal?: AbortSignal): Promise<T | null> => {
            if (method === "getAccountInfo") return {
              context: snapshot.context, value: snapshot.value![index],
            } as T;
            const key = JSON.stringify([method, params]);
            let response = anchors.get(key);
            if (!response) {
              response = dependencies.fetchSafetyScoreV9SolanaRpc(method, params, readSignal, chainRpcs);
              anchors.set(key, response);
            }
            return await response as T | null;
          };
          const mint = await dependencies.observeEconomicSolanaMint({
            address: target.address, decimals: target.expectedDecimals, clockSec: scoringClockSec, chainRpcs, signal,
          }, read);
          const blockNumber = mint?.slot.split(":")[0];
          if (mint && mint.amount.length <= TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxQuantityDigits &&
            blockNumber !== undefined && blockNumber.length <= TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxLedgerIdentifierDigits) rows.set(target.deploymentKey, {
            deploymentKey: target.deploymentKey, rawTokenUnits: mint.amount, decimals: target.expectedDecimals,
            blockNumber, observedAtSec: mint.observedAtSec, blockHash: mint.blockHash, status: "accepted",
          });
        }
      } catch (error) { rethrowIfAborted(error, signal); }
    }
    return rows;
  }
  if (chainId === "aptos" || chainId === "movement") {
    const rows = rejectedRows();
    const urls = [...new Set([
      ...registryRpcUrls(chainRpcs.get(chainId)),
      getPublicRpcUrl(chainId),
    ].filter((url): url is string => typeof url === "string" && url.length > 0))];
    for (const target of targets) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(target.address)) continue;
      for (const url of urls) {
        try {
          const supply = await dependencies.fetchMoveFungibleAssetSupply(
            target.address, signal ?? new AbortController().signal, url, dwellirNative ? { dwellirNative } : undefined, {
              clockSec: scoringClockSec, expectedChainId: chainId === "aptos" ? 1 : 126,
              identityKind: target.assetId === "sfrxusd-frax" ? "oft-package" : "metadata-address",
              maxResponseBytes: TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxResponseBytes,
            },
          );
          if (!supply || supply.decimals !== target.expectedDecimals || supply.ledgerTimestampSec === undefined ||
              supply.ledgerVersion.length > TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxLedgerIdentifierDigits ||
              !/^(0|[1-9][0-9]*)$/.test(supply.ledgerVersion) || supply.rawSupply < 0n ||
              supply.rawSupply >= MAX_TRANSFER_CENSUS_RAW_QUANTITY ||
              supply.ledgerTimestampSec > scoringClockSec || reviewedDeploymentObservationTimingIssue({
                clockSec: scoringClockSec, captureStartedAtSec: supply.ledgerTimestampSec,
                captureEndedAtSec: supply.ledgerTimestampSec, observedAtSec: supply.ledgerTimestampSec,
                deployments: [{ routeId: target.deploymentKey, blockTimeSec: supply.ledgerTimestampSec }],
              }) !== null) continue;
          rows.set(target.deploymentKey, {
            deploymentKey: target.deploymentKey, rawTokenUnits: supply.rawSupply.toString(),
            decimals: supply.decimals, blockNumber: supply.ledgerVersion,
            observedAtSec: supply.ledgerTimestampSec, status: "accepted",
          });
          break;
        } catch (error) { rethrowIfAborted(error, signal); }
      }
    }
    return rows;
  }
  const resolvedRpcs = rpcConfig(chainId, chainRpcs);
  if (!resolvedRpcs) return rejectedRows();
  try {
    let options: EvmRpcOptions = {
      chainRpcs: resolvedRpcs, signal, ...evmBudget,
      maxRetries: 0,
      multicallBatchSize: TRANSFER_MATERIALITY_CAPTURE_BUDGET.multicallBatchSize,
      maxResponseBytes: TRANSFER_MATERIALITY_CAPTURE_BUDGET.maxResponseBytes,
    };
    let blockNumber = await dependencies.resolveClosestBlockAtOrBeforeTimestamp(
      chainId,
      scoringClockSec,
      { blockTimestampByNumber: new Map() },
      options,
    );
    if (blockNumber === null) return rejectedRows();
    let header = await dependencies.fetchEvmBlockHeader(chainId, blockNumber, options);
    if (!header || header.timestamp > scoringClockSec) return rejectedRows();
    let provenance: SafetyScoreV9TransferMaterialityObservation["provenance"];
    if (scoringClockSec - header.timestamp > V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxAgeSec) {
      // A historical read alone cannot prove a halt. Query latest independently
      // without failover, then bind the frozen read to the agreeing final hash.
      const config = resolvedRpcs.get(chainId)!;
      const endpoints = [...config.endpoints].filter(endpoint => endpoint.stateHistory === "archive");
      const seenOrigins = new Set<string>();
      const stalled: NonNullable<typeof provenance>["heads"][number][] = [];
      let liveOptions: typeof options | undefined;
      for (const endpoint of endpoints) {
        const endpointOrigin = new URL(endpoint.url).origin;
        if (seenOrigins.has(endpointOrigin)) continue;
        seenOrigins.add(endpointOrigin);
        const isolated: EvmRpcOptions = { ...options, chainRpcs: new Map(resolvedRpcs).set(chainId, {
          ...config, endpoints: [endpoint],
        }) };
        try {
          const latestNumber = await dependencies.fetchEvmBlockNumber(chainId, isolated);
          const latest = latestNumber === null ? null : await dependencies.fetchEvmBlockHeader(chainId, latestNumber, isolated);
          if (!latest) continue;
          const age = scoringClockSec - latest.timestamp;
          if (age <= V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxAgeSec) {
            liveOptions = isolated;
            break;
          }
          if (age >= V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.haltedChainMinStallSec) {
            stalled.push({ endpointOrigin, blockNumber: latest.number.toString(), blockHash: latest.hash, timestampSec: latest.timestamp });
          }
        } catch (error) { rethrowIfAborted(error, signal); }
      }
      if (liveOptions) {
        options = liveOptions;
        blockNumber = await dependencies.resolveClosestBlockAtOrBeforeTimestamp(
          chainId, scoringClockSec, { blockTimestampByNumber: new Map() }, options,
        );
        if (blockNumber === null) return rejectedRows();
        header = await dependencies.fetchEvmBlockHeader(chainId, blockNumber, options);
        if (!header || header.timestamp > scoringClockSec) return rejectedRows();
      } else {
        if (stalled.length < 2 || stalled.some(head => head.blockNumber !== header!.number.toString() ||
            head.blockHash !== header!.hash || head.timestampSec !== header!.timestamp)) return rejectedRows();
        provenance = { kind: "halted-chain", checkedAtSec: scoringClockSec, heads: [stalled[0]!, stalled[1]!] };
      }
    }
    const calls = targets.flatMap((target) => [
      { label: `${target.deploymentKey}:total-supply`, target: target.address, callData: TOTAL_SUPPLY_SELECTOR, allowFailure: true },
      { label: `${target.deploymentKey}:decimals`, target: target.address, callData: DECIMALS_SELECTOR, allowFailure: true },
    ]);
    const readOptions = { ...options, stateBlockHash: header.hash };
    let results = await dependencies.fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, blockNumber, readOptions);
    if (results === null) {
      // A failed aggregate is not zero. The existing fallback reads directly
      // only after proving Multicall3 absent, and authenticates the block hash.
      results = await dependencies.fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, blockNumber, {
        ...readOptions, multicallFallbackBlockHash: header.hash,
      });
    }
    if (!results || results.length !== calls.length) return rejectedRows();
    const rows = new Map<string, SafetyScoreV9TransferMaterialityObservation>();
    for (const [index, target] of targets.entries()) {
      const rawSupply = decodeEvmUint256(results[index * 2]);
      const decimals = decodeEvmUint256(results[index * 2 + 1]);
      if (rawSupply === null || decimals === null || decimals > 255n || Number(decimals) !== target.expectedDecimals) {
        rows.set(target.deploymentKey, rejected(target.deploymentKey));
        continue;
      }
      const identityRow: ReviewedDeploymentSupplyObservation = {
        routeId: target.deploymentKey,
        chainId,
        contractAddress: normalizeReviewedDeploymentAddress(chainId, target.address),
        decimals: Number(decimals),
        rawSupply: rawSupply.toString(),
        blockNumberOrSlot: blockNumber.toString(),
        blockTimeSec: header.timestamp,
        blockHash: header.hash,
      };
      if (reviewedDeploymentIdentityValidationError(identityRow, target.assetId, { chainId, contractAddress: target.address }) !== null || reviewedDeploymentObservationTimingIssue({
        clockSec: scoringClockSec,
        captureStartedAtSec: header.timestamp,
        captureEndedAtSec: header.timestamp,
        observedAtSec: header.timestamp,
        deployments: [identityRow],
      }) !== null && !provenance) {
        rows.set(target.deploymentKey, rejected(target.deploymentKey));
        continue;
      }
      rows.set(target.deploymentKey, {
        deploymentKey: target.deploymentKey,
        rawTokenUnits: rawSupply.toString(),
        decimals: Number(decimals),
        blockNumber: blockNumber.toString(),
        observedAtSec: header.timestamp,
        blockHash: header.hash,
        status: "accepted",
        ...(provenance ? { provenance } : {}),
      });
    }
    return rows;
  } catch (error) {
    rethrowIfAborted(error, signal);
    return rejectedRows();
  }
}

interface DeploymentReadInput {
  scoringClockSec: number;
  chainRpcs: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  signal?: AbortSignal;
}

interface TransferCaptureInput extends DeploymentReadInput {
  activeAssetIds: readonly string[];
  baseInputGenerationId: string;
  registryFingerprint: string;
  /** The exact prepared supply input; complete provider partitions need no duplicate census. */
  providerSupplyInput?: Pick<SafetyScoreV9CompilerInput,
    "clockSec" | "baseInputGenerationId" | "registryFingerprint" | "aggregateCirculatingById" | "chainCirculatingById">;
  /** Rows from {@link observeSolanaChainPartitions}, read before the scoring clock was taken. */
  solanaPartitionRows?: ReadonlyMap<string, SafetyScoreV9TransferMaterialityObservation>;
  /** Absolute preparation/slot deadline; network work reserves time for the atomic capture write. */
  deadlineMs?: number;
}

/**
 * Finalized Solana accounts cannot be read back to an earlier clock, and a read made after the scoring
 * clock is refused. Reviewed Solana chain splits are therefore read just before that clock is taken.
 */
export async function observeSolanaChainPartitions(
  input: Pick<DeploymentReadInput, "chainRpcs" | "signal">,
  dependencyOverrides: Partial<ObserverDependencies> = {},
): Promise<Map<string, SafetyScoreV9TransferMaterialityObservation>> {
  const { chainTimeoutMs } = TRANSFER_MATERIALITY_CAPTURE_BUDGET;
  const timeout = createTimeoutSignal({
    timeoutMs: chainTimeoutMs, timeoutReason: "Solana chain partition deadline exceeded", parentSignal: input.signal,
  });
  try {
    const targets = SAFETY_SCORE_V9_TRANSFER_MATERIALITY_ASSET_IDS.flatMap(assetId =>
      REVIEWED_PROVIDER_CHAIN_PARTITIONS.getAll(assetId).filter(review => review.chainId === "solana").flatMap(review =>
        review.deployments.map((row): DeploymentTarget => ({
          assetId, chainId: "solana", address: row.address, expectedDecimals: row.decimals, deploymentKey: row.routeId,
        }))));
    // The latest second this read can end; the capture checks each row against the real scoring clock.
    const readEndSec = Math.ceil((Date.now() + chainTimeoutMs) / 1_000);
    const rows = await observeChainDeployments("solana", targets, readEndSec, input.chainRpcs,
      { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides }, timeout.signal);
    // A reader can answer after the deadline without noticing the abort.
    throwIfAborted(timeout.signal);
    return rows;
  } catch {
    throwIfAborted(input.signal);
    return new Map();
  } finally {
    timeout.dispose();
  }
}

export async function observeSafetyScoreV9TransferMaterialityGeneration(
  input: TransferCaptureInput,
  dependencyOverrides: Partial<ObserverDependencies> = {},
): Promise<SafetyScoreV9TransferMaterialityGeneration> {
  const active = new Set(input.activeAssetIds);
  const assets = SAFETY_SCORE_V9_TRANSFER_MATERIALITY_ASSET_IDS.filter(assetId => active.has(assetId));
  const rows = await observeDeployments({ capture: input }, assets, dependencyOverrides);
  return createSafetyScoreV9TransferMaterialityGeneration({
    schemaVersion: 1,
    kind: "safety-score-v9-transfer-materiality-generation",
    sourceBaseInputGenerationId: input.baseInputGenerationId,
    registryFingerprint: input.registryFingerprint,
    capturedAtSec: input.scoringClockSec,
    observationsByAssetId: Object.fromEntries(assets.map(assetId => [assetId, rows[assetId]!])),
  });
}

/** Operator research only. Partial inventories never become a transfer generation. */
export async function probeDeploymentSupply(
  assetId: string,
  input: DeploymentReadInput,
  dependencyOverrides: Partial<ObserverDependencies> = {},
): Promise<SafetyScoreV9TransferMaterialityObservation[]> {
  if (!ACTIVE_META_BY_ID.has(assetId)) throw new Error("Unknown deployment inventory");
  const rows = await observeDeployments({ probe: input }, [assetId], dependencyOverrides);
  return rows[assetId]!;
}

async function observeDeployments(
  mode: { capture: TransferCaptureInput } | { probe: DeploymentReadInput },
  assets: readonly string[],
  dependencyOverrides: Partial<ObserverDependencies>,
): Promise<Record<string, SafetyScoreV9TransferMaterialityObservation[]>> {
  const capture = "capture" in mode ? mode.capture : undefined;
  const input = "probe" in mode ? mode.probe : mode.capture;
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const budget = TRANSFER_MATERIALITY_CAPTURE_BUDGET;
  throwIfAborted(input.signal);
  const deadlineMs = Math.min(Date.now() + budget.wallTimeoutMs,
    capture?.deadlineMs === undefined ? Infinity : capture.deadlineMs - budget.publicationReserveMs);
  if (assets.length > budget.maxAssets) throw new Error("Transfer materiality capture exceeds the bounded cohort");
  const startIndex = assets.length === 0 ? 0 :
    Math.floor(input.scoringClockSec / SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC) % assets.length;
  const providerSupplyInput = capture?.providerSupplyInput;
  const providerInputBound = capture !== undefined && providerSupplyInput !== undefined &&
    providerSupplyInput.clockSec === input.scoringClockSec &&
    providerSupplyInput.baseInputGenerationId === capture.baseInputGenerationId &&
    providerSupplyInput.registryFingerprint === capture.registryFingerprint;
  const observationsByAssetId: Record<string, SafetyScoreV9TransferMaterialityObservation[]> = {};
  const targetsByChainId = new Map<string, DeploymentTarget[]>();
  const admittedByChainId = new Map<string, number>();
  const rpcAvailableByChainId = new Map<string, boolean>();
  let admittedDeployments = 0;
  for (let cursor = 0; cursor < assets.length; cursor++) {
    const assetId = assets[(startIndex + cursor) % assets.length]!;
    throwIfAborted(input.signal);
    const meta = ACTIVE_META_BY_ID.get(assetId);
    if (providerInputBound && hasCompleteEligibleProviderSupply(providerSupplyInput!, assetId, meta)) {
      // The compiler consumes these same complete rows first. No numeric
      // observation is invented here, and no shared probe capacity is spent.
      observationsByAssetId[assetId] = [];
      continue;
    }
    const rows: SafetyScoreV9TransferMaterialityObservation[] = [];
    // Chain-local censuses must not trigger an 88-contract whole-asset probe
    // or be mistaken for complete transfer-materiality coverage.
    let chainScope: string[] | null = null;
    if (capture && !REVIEWED_ECONOMIC_SUPPLY_PLANS.has(assetId) &&
      !REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE.independentLiabilityAssetIds.includes(assetId)) {
      try {
        const reviews = REVIEWED_PROVIDER_CHAIN_PARTITIONS.getAll(assetId);
        if (reviews.length > 0) {
          const currentReviews = reviews.filter(review =>
            review.reviewedAtSec <= input.scoringClockSec && input.scoringClockSec < review.expiresAtSec);
          chainScope = currentReviews.map(review => review.chainId);
          const reviewedKeys = currentReviews.flatMap(review => review.deployments.map(row => row.routeId));
          const catalogKeys = (meta?.contracts ?? []).filter(deployment => chainScope!.includes(resolveChainId(deployment.chain) ?? "")).map(deployment =>
            `${resolveChainId(deployment.chain)}:${normalizeReviewedDeploymentAddress(resolveChainId(deployment.chain)!, deployment.address)}`);
          if (catalogKeys.length !== reviewedKeys.length || new Set(catalogKeys).size !== catalogKeys.length ||
            reviewedKeys.some(key => !catalogKeys.includes(key))) {
            observationsByAssetId[assetId] = reviewedKeys.map(rejected);
            continue;
          }
        }
      } catch (error) {
        if (!(error instanceof ReviewedRegistryEntryError)) throw error;
        observationsByAssetId[assetId] = rows;
        continue;
      }
    }
    const deployments = (meta?.contracts ?? []).filter(deployment =>
      chainScope === null || chainScope.includes(resolveChainId(deployment.chain) ?? ""));
    // Admit whole inventories only. Oversized assets cannot fill a partial
    // packet, and skipped assets remain unknown rather than becoming zeros.
    if (deployments.length > budget.maxDeploymentsPerAsset) {
      observationsByAssetId[assetId] = rows;
      continue;
    }
    const assetChainCounts = new Map<string, number>();
    let observableInventory = deployments.length > 0;
    for (const deployment of deployments) {
      const chainId = resolveChainId(deployment.chain);
      const supportedChain = chainId !== null &&
        (CHAIN_META[chainId]?.type === "evm" || chainId === "solana" || chainId === "aptos" || chainId === "movement");
      if (!supportedChain || deployment.kind === "native-denom" || !isFixedDecimalDeployment(deployment)) {
        observableInventory = false;
        continue;
      }
      assetChainCounts.set(chainId, (assetChainCounts.get(chainId) ?? 0) + 1);
      if (CHAIN_META[chainId]?.type === "evm") {
        let available = rpcAvailableByChainId.get(chainId);
        if (available === undefined) {
          available = transferMaterialityObserverResolvesRpc(chainId, input.chainRpcs);
          rpcAvailableByChainId.set(chainId, available);
        }
        if (!available) observableInventory = false;
      }
    }
    // A statically unreadable leg prevents whole-inventory admission. Only an
    // isolated operator probe spends reads on the remaining siblings.
    if (capture && !observableInventory) {
      observationsByAssetId[assetId] = deployments.map(deployment => {
        const chainId = resolveChainId(deployment.chain) ?? deployment.chain;
        return rejected(`${chainId}:${normalizeReviewedDeploymentAddress(chainId, deployment.address)}`);
      });
      continue;
    }
    // A crowded shared chain must not enlarge the direct-call fallback until
    // even its first asset can never finish. Rotate whole assets under both caps.
    let admitted = admittedDeployments + deployments.length <= budget.maxDeploymentsPerRun;
    for (const [chainId, count] of assetChainCounts) {
      if ((admittedByChainId.get(chainId) ?? 0) + count > budget.maxDeploymentsPerChain) {
        admitted = false;
        break;
      }
    }
    if (admitted) {
      admittedDeployments += deployments.length;
      for (const [chainId, count] of assetChainCounts) {
        admittedByChainId.set(chainId, (admittedByChainId.get(chainId) ?? 0) + count);
      }
    }
    for (const deployment of deployments) {
      const chainId = resolveChainId(deployment.chain);
      const deploymentKey = `${chainId ?? deployment.chain}:${normalizeReviewedDeploymentAddress(chainId ?? deployment.chain, deployment.address)}`;
      rows.push(rejected(deploymentKey));
      if (!admitted || chainId === null || deployment.kind === "native-denom" || !isFixedDecimalDeployment(deployment) ||
        (CHAIN_META[chainId]?.type !== "evm" && chainId !== "solana" && chainId !== "aptos" && chainId !== "movement")) continue;
      const earlyRow = capture?.solanaPartitionRows?.get(deploymentKey);
      if (chainScope !== null && earlyRow?.status === "accepted" && earlyRow.observedAtSec! <= input.scoringClockSec) {
        rows[rows.length - 1] = earlyRow;
        continue;
      }
      let targets = targetsByChainId.get(chainId);
      if (!targets) targetsByChainId.set(chainId, targets = []);
      targets.push({ assetId, chainId, address: deployment.address, expectedDecimals: deployment.decimals, deploymentKey });
    }
    observationsByAssetId[assetId] = rows;
  }
  // Finalized Solana account snapshots cannot be rewound. Capture them before
  // the bounded historical-capable EVM/Move tasks, while finality is still
  // behind the scoring clock; their actual block timestamps remain mandatory.
  const chainTargets = [...targetsByChainId.entries()].sort(([left], [right]) =>
    left === "solana" ? -1 : right === "solana" ? 1 : 0);
  let evmRequests = 0;
  for (let offset = 0; offset < chainTargets.length; offset += budget.chainConcurrency) {
    throwIfAborted(input.signal);
    if (Date.now() >= deadlineMs) break;
    const batch = chainTargets.slice(offset, offset + budget.chainConcurrency);
    // Await every aborted task's settlement before reusing its connections.
    const batchResults = await Promise.all(batch.map(async ([chainId, targets]) => {
      const chainDeadlineMs = Math.min(Date.now() + budget.chainTimeoutMs, deadlineMs);
      const timeout = createTimeoutSignal({
        timeoutMs: Math.max(0, chainDeadlineMs - Date.now()),
        timeoutReason: "Transfer materiality chain deadline exceeded", parentSignal: input.signal,
      });
      try {
        const observed = await observeChainDeployments(chainId, targets, input.scoringClockSec,
          input.chainRpcs, dependencies, timeout.signal, {
            deadlineMs: chainDeadlineMs,
            beforeRequest: () => {
              if (timeout.signal.aborted || Date.now() >= chainDeadlineMs ||
                evmRequests >= budget.maxEvmRequests) return false;
              evmRequests++;
              return true;
            },
          }, input.dwellirNative);
        return { targets, observed: timeout.isTimedOut() || Date.now() > chainDeadlineMs ? null : observed };
      } catch {
        return { targets, observed: null };
      } finally {
        timeout.dispose();
      }
    }));
    throwIfAborted(input.signal);
    for (const { targets, observed } of batchResults) {
      if (!observed) continue;
      for (const target of targets) {
        const rows = observationsByAssetId[target.assetId]!;
        const index = rows.findIndex(row => row.deploymentKey === target.deploymentKey);
        rows[index] = observed.get(target.deploymentKey) ?? rejected(target.deploymentKey);
      }
    }
  }
  return observationsByAssetId;
}
