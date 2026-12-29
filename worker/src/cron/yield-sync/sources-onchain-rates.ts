import { z } from "zod";
import { chunkArray } from "@shared/lib/collections";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getSecondaryFallbackRpcUrl } from "../../lib/public-rpc-registry";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { mapWithConcurrency } from "../../lib/concurrency";
import { ETHERSCAN_V2_BASE } from "../../lib/constants";
import {
  fetchEtherscanUint256AtBlock,
  fetchEvmBlockHeaderAtTag,
  fetchEvmRpcBatchDetailed,
  fetchEvmUint256AtBlock,
  isHexBytes,
  parseUint256Hex,
  toBlockTag,
} from "../../lib/evm-rpc";
import { encodeBalanceOfCallData, encodeUint256, PAUSED_SELECTOR } from "../../lib/evm-selectors";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEvent } from "../../lib/structured-log";
import { ON_CHAIN_RATE_CONFIGS } from "../../lib/yield-config/yield-config-rate-sources";
import { STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import {
  createOptionalSourceBudget,
  createRateHeadReader,
  deploymentFor,
  observedUsdPrice,
  rateHeadWindow,
  resolveYieldRpcEndpoints,
  yieldTokenTvlUsd,
  type YieldPriceEvidence,
  type YieldPriceMap,
} from "./optional-source-runtime";

const ON_CHAIN_RATE_MAX_CONCURRENCY = 2;
const ON_CHAIN_RATE_REQUEST_TIMEOUT_MS = 6_000;
const ERC4626_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
// The ten-minute job still needs optional readers, paced D1 history and publication.
const ON_CHAIN_RATE_BUDGET_MS = 240_000;
const ON_CHAIN_BATCH_SIZE = 10;

export interface OnChainRateValue {
  sourceObservedAt: number;
  rate: number;
  /** Measured venue TVL from optional config.tvlRead; null/absent when unmeasured. */
  sourceTvlUsd?: number | null;
}

export interface OnChainRateResult {
  rates: Map<string, OnChainRateValue>;
  failureBreakdown: Record<string, number> | null;
  attemptedCount?: number;
  allDeterministicFailed?: boolean;
  explorerAttemptedCount?: number;
  explorerResolvedCount?: number;
}

type RateConfig = (typeof ON_CHAIN_RATE_CONFIGS)[number];

type VaultAssetBinding =
  | { status: "ok"; evidence: YieldPriceEvidence }
  | { status: "no-prices" | "unpriced" | "unbound" };

function vaultAssetEvidence(config: RateConfig, prices?: YieldPriceMap): VaultAssetBinding {
  if (!prices) return { status: "no-prices" };
  if (config.tvlRead?.kind !== "erc4626-total-assets") return { status: "unbound" };
  // The reviewed standalone receipt is not itself a tracked asset. Its
  // underlying must be this exact base deployment, including decimals.
  if (config.wrapper
    ? config.tvlRead.assetCoinId !== config.stablecoinId || !config.tvlRead.expectedAssetAddress
    : deploymentFor(config.stablecoinId, config.chain)?.address.toLowerCase() !== config.contract.toLowerCase()) {
    return { status: "unbound" };
  }
  let assetCoinId = config.tvlRead.assetCoinId;
  let expectedAssetAddress = config.tvlRead.expectedAssetAddress;
  if (!assetCoinId || !expectedAssetAddress) {
    const vault = WORKER_TRACKED_META_BY_ID.get(config.stablecoinId);
    const parentId = vault?.variantOf;
    const reserve = vault?.liveReservesConfig;
    const slice = reserve?.params?.slice;
    // A wrapper's own price is per share. Bind totalAssets to the reviewed
    // underlying on this deployment, never to an inferred symbol or peg.
    if (!parentId || reserve?.adapter !== "erc4626-single-asset" ||
        !slice || typeof slice !== "object" || !("expectedAssetAddress" in slice) ||
        typeof slice.expectedAssetAddress !== "string" || ("coinId" in slice && slice.coinId !== parentId)) {
      return { status: "unbound" };
    }
    assetCoinId = parentId;
    expectedAssetAddress = slice.expectedAssetAddress;
  }
  const asset = deploymentFor(assetCoinId, config.chain);
  if (!asset || asset.address.toLowerCase() !== expectedAssetAddress.toLowerCase() ||
      asset.decimals !== config.tvlRead.decimals) return { status: "unbound" };
  const price = prices.get(assetCoinId);
  return price && observedUsdPrice(price) != null ? { status: "ok", evidence: price } : { status: "unpriced" };
}

interface RpcWord {
  config: RateConfig;
  data: string;
  raw?: bigint;
  sourceObservedAt?: number;
  attempted?: boolean;
  explorerAttempted?: boolean;
  failure?: string;
}

interface RateRead extends RpcWord {
  tvl?: RpcWord & { evidence: YieldPriceEvidence };
}

type RateBudget = Pick<ReturnType<typeof createOptionalSourceBudget>, "signal" | "deadlineMs">;

function requestOptions(budget: RateBudget) {
  const remaining = budget.deadlineMs - Date.now();
  return remaining > 0 && !budget.signal.aborted
    ? { ...budget, timeoutMs: Math.min(ON_CHAIN_RATE_REQUEST_TIMEOUT_MS, remaining), maxRetries: 0 }
    : null;
}

// Aster Earn holds USDF directly. Only vested backing belongs to outstanding
// shares. Keep identity, pause status and both operands in one optional batch.
async function readAstherusNetBacking(
  read: RateRead, block: number, chainRpcs: Map<string, ChainRpcConfig>, prices: YieldPriceMap | undefined, budget: RateBudget,
): Promise<void> {
  const { config } = read;
  const assetId = config.tvlRead?.assetCoinId;
  if (!assetId || WORKER_TRACKED_META_BY_ID.get(config.stablecoinId)?.variantOf !== assetId) return;
  const asset = deploymentFor(assetId, config.chain);
  const share = deploymentFor(config.stablecoinId, config.chain);
  const evidence = prices?.get(assetId);
  const options = requestOptions(budget);
  if (!asset || !share || asset.decimals !== config.tvlRead?.decimals ||
      !evidence || observedUsdPrice(evidence) == null || !options) return;
  const earn = config.contract;
  const calls = [
    [earn, "0xb249b35d"], // USDF()
    [earn, "0x1d30e266"], // asUSDF()
    [earn, PAUSED_SELECTOR],
    [asset.address, encodeBalanceOfCallData(earn)],
    [earn, "0xe7c2a608"], // getUnvestedAmount()
  ].map(([to, data]) => ({ method: "eth_call", params: [{ to, data }, toBlockTag(block)] }));
  const batch = await fetchEvmRpcBatchDetailed(config.chain, calls, {
    ...options, chainRpcs, excludeSupplementalRpc: true,
  }).catch(() => null);
  if (!batch || batch.errors.length || batch.results.length !== calls.length ||
      batch.results.some((value) => typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value))) return;
  const [underlying, receipt, paused, balance, unvested] = batch.results.map(parseUint256Hex);
  if (underlying !== BigInt(asset.address) || receipt !== BigInt(share.address) || paused !== 0n ||
      balance == null || unvested == null || balance <= unvested) return;
  read.tvl = { config, data: "", evidence, raw: balance - unvested };
}

const BlockQuantity = z.string().regex(/^0x[0-9a-f]+$/i).transform(Number).pipe(z.int().nonnegative());
const ExplorerHead = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]).optional(), error: z.never().optional(),
  result: z.object({ number: BlockQuantity, timestamp: BlockQuantity.refine((n) => n > 0), hash: z.string().regex(/^0x[0-9a-f]{64}$/i) }),
});

/** Read the head and the pinned calls in the same order. Base's public sequencer can lead Alchemy. */
export function orderedRateEndpoints(rpc: ChainRpcConfig | undefined) {
  const endpoints = resolveYieldRpcEndpoints(rpc, {
    order: rpc?.chainId === "base" || rpc?.chainId === "stable" ? "primary-first" : "fallback-first",
  });
  if (rpc?.chainId === "base") {
    const url = getSecondaryFallbackRpcUrl("base");
    const firstPublic = endpoints.findIndex((endpoint) => endpoint.operator === "public");
    if (url && firstPublic >= 0) {
      const index = endpoints.findIndex((endpoint) => endpoint.url === url);
      const fallback = index >= 0 ? endpoints.splice(index, 1)[0]! : {
        url, operator: "public" as const, keyed: false, position: "registry" as const,
        stateHistory: "unknown" as const, logsHistory: "none" as const,
      };
      endpoints.splice(firstPublic, 0, fallback);
    }
  }
  return endpoints;
}

async function fetchRateHead(chain: string, rpc: ChainRpcConfig | undefined, apiKey: string | null | undefined, budget: RateBudget) {
  const options = requestOptions(budget);
  if (!options) return null;
  if (rpc) {
    const endpoints = orderedRateEndpoints(rpc);
    const head = await fetchEvmBlockHeaderAtTag(chain, "latest", {
      ...rateHeadWindow(STALE_THRESHOLD_MS),
      ...options, chainRpcs: new Map([[chain, { ...rpc, endpoints }]]), excludeSupplementalRpc: true,
    }).catch(() => null);
    if (head) return head;
  }
  const chainId = CHAIN_META[chain]?.evmChainId;
  const attempt = requestOptions(budget);
  if (!apiKey || !chainId || !attempt) return null;
  const query = new URLSearchParams({
    chainid: String(chainId), module: "proxy", action: "eth_getBlockByNumber", tag: "latest", boolean: "false", apikey: apiKey,
  });
  const result = await fetchJsonWithRetry<unknown>(`${ETHERSCAN_V2_BASE}?${query}`, { signal: budget.signal }, 0, attempt)
    .catch(() => null);
  if (!result?.response.ok) return null;
  const parsed = ExplorerHead.safeParse(result.body);
  if (!parsed.success) return null;
  const head = parsed.data.result;
  return head.timestamp >= rateHeadWindow(STALE_THRESHOLD_MS).minTimestampSec &&
    head.timestamp <= Math.floor(Date.now() / 1000) ? head : null;
}

async function readRateBatch(
  reads: RpcWord[],
  rpc: ChainRpcConfig | undefined,
  etherscanApiKey: string | null | undefined,
  budget: RateBudget,
  head: NonNullable<Awaited<ReturnType<typeof fetchRateHead>>>,
): Promise<void> {
  const block = head.number;
  for (const read of reads) read.sourceObservedAt = head.timestamp;
  const chain = reads[0].config.chain;
  const routes = orderedRateEndpoints(rpc).map((endpoint) => ({ endpoint, single: false }));
  const evmChainId = CHAIN_META[chain]?.evmChainId;
  // A zero rate is a failed read; zero `totalAssets` is an empty vault.
  const unresolved = (read: RpcWord) => read.raw == null || (read.raw === 0n && read.data !== ERC4626_TOTAL_ASSETS_SELECTOR);
  for (const { endpoint, single } of routes) {
    const pending = reads.filter(unresolved);
    const options = requestOptions(budget);
    if (!pending.length || !options) break;
    if (!rpc || !endpoint) continue;
    const chainRpcs = new Map([[chain, { ...rpc, endpoints: [endpoint] }]]);
    if (pending.length > 1 && !single && !endpoint.noBatch) {
      for (const read of pending) read.attempted = true;
      try {
        const batch = await fetchEvmRpcBatchDetailed(chain, pending.map(({ config, data }) => ({
          method: "eth_call", params: [{ to: config.contract, data }, toBlockTag(block)],
        })), { ...options, chainRpcs, excludeSupplementalRpc: true });
        if (batch && batch.errors.length !== pending.length) {
          for (const [index, read] of pending.entries()) {
            const result = batch.results[index];
            if (isHexBytes(result)) read.raw = parseUint256Hex(result) ?? read.raw;
          }
          if (!requestOptions(budget)) return;
          continue;
        }
        if (!requestOptions(budget)) return;
      } catch {
        if (budget.signal.aborted) return;
      }
      // Prefer the next provider's batch before spending up to ten request
      // timeouts on serial recovery from an unsupported or stalled batch.
      routes.push({ endpoint, single: true });
      continue;
    }
    for (const read of pending) {
      const attempt = requestOptions(budget);
      if (!attempt) break;
      read.attempted = true;
      const raw = await fetchEvmUint256AtBlock(chain, read.config.contract, read.data, block, {
        ...attempt, chainRpcs, excludeSupplementalRpc: true,
      }).catch(() => null);
      if (raw != null) read.raw = raw;
      if (!requestOptions(budget)) return;
    }
  }

  for (const read of reads.filter(unresolved)) {
    const options = requestOptions(budget);
    if (!options) break;
    const rpcStatus = !routes.length ? "no-rpc" : read.raw === 0n ? "rpc-zero-rate" : "rpc-empty";
    if (typeof evmChainId !== "number" || !etherscanApiKey) {
      read.failure = `${rpcStatus}|etherscan-unavailable`;
      continue;
    }
    read.attempted = true;
    read.explorerAttempted = true;
    const raw = await fetchEtherscanUint256AtBlock(evmChainId, read.config.contract, read.data, block, {
      signal: budget.signal, timeoutMs: options.timeoutMs, apiKey: etherscanApiKey,
    }).catch(() => null);
    if (raw != null && !unresolved({ ...read, raw })) read.raw = raw;
    else if (requestOptions(budget)) read.failure = `${rpcStatus}|${raw === 0n ? "etherscan-zero-rate" : "etherscan-empty"}`;
    if (!requestOptions(budget)) break;
  }
}

export async function fetchOnChainRates(
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
  options: { deadlineMs?: number; prices?: YieldPriceMap } = {},
): Promise<OnChainRateResult> {
  signal?.throwIfAborted();
  if (!chainRpcs) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "onchain-rate-rpcs-missing",
      message: "No chain RPCs configured; skipping all on-chain rate fetches",
    });
    const attemptedCount = ON_CHAIN_RATE_CONFIGS.length;
    return {
      rates: new Map(),
      failureBreakdown: { "no-chain-rpcs": attemptedCount },
      attemptedCount,
      allDeterministicFailed: attemptedCount > 0,
    };
  }

  const now = Date.now();
  const deadlineMs = Math.min(now + ON_CHAIN_RATE_BUDGET_MS, options.deadlineMs ?? Infinity);
  const stage = createOptionalSourceBudget("Tier 1 RPC", Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - now) : 0, signal);
  const budget = { signal: stage.signal, deadlineMs };
  const byChain = new Map<string, RateRead[]>();
  const reads: RateRead[] = [];
  let tvlBindingUnavailableCount = 0;
  try {
    for (const config of ON_CHAIN_RATE_CONFIGS) {
      const read: RateRead = { config, data: "" };
      reads.push(read);
      try {
        read.data = config.selector + encodeUint256(BigInt(config.inputAmount));
      } catch {
        read.failure = "rejected";
        continue;
      }
      const group = byChain.get(config.chain) ?? [];
      group.push(read);
      byChain.set(config.chain, group);
    }
    const batches = [...byChain.values()].flatMap((group) => chunkArray(group, ON_CHAIN_BATCH_SIZE));
    const readHead = createRateHeadReader((chain) => fetchRateHead(chain, getChainRpc(chainRpcs, chain), etherscanApiKey, budget));
    const runBatches = (groups: RpcWord[][]) =>
      mapWithConcurrency(groups, ON_CHAIN_RATE_MAX_CONCURRENCY, async (batch) => {
        const options = requestOptions(budget);
        if (!batch.length || !options) return;
        const chain = batch[0].config.chain;
        const rpc = getChainRpc(chainRpcs, chain);
        for (const read of batch) read.attempted = true;
        const header = await readHead(chain);
        if (!header) {
          for (const read of batch) read.failure = requestOptions(budget) ? "block-header-unavailable" : "deadline-exceeded";
          return;
        }
        await readRateBatch(batch, rpc, etherscanApiKey, budget, header);
      }, { signal });
    await runBatches(batches);
    for (const read of reads) {
      if (read.raw && read.config.tvlRead?.kind === "astherus-net-usdf") {
        const head = await readHead(read.config.chain);
        if (head) await readAstherusNetBacking(read, head.number, chainRpcs, options.prices, budget);
        signal?.throwIfAborted();
      }
    }
    await runBatches(batches.map((batch) => batch.flatMap((read) => {
      if (!read.raw || read.config.tvlRead?.kind !== "erc4626-total-assets") return [];
      const binding = vaultAssetEvidence(read.config, options.prices);
      if (binding.status === "unbound") {
        tvlBindingUnavailableCount++;
        return [];
      }
      if (binding.status !== "ok") return [];
      read.tvl = { config: read.config, data: ERC4626_TOTAL_ASSETS_SELECTOR, evidence: binding.evidence };
      return [read.tvl];
    })));
  } finally {
    stage.cleanup();
  }

  const rates = new Map<string, OnChainRateValue>();
  const failureCounts: Record<string, number> = {};
  let explorerAttemptedCount = 0;
  let explorerResolvedCount = 0;
  let attemptedCount = 0;
  let tvlDeadlineCount = 0;
  for (const read of reads) {
    if (read.attempted || read.failure) attemptedCount++;
    if (read.explorerAttempted) explorerAttemptedCount++;
    if (!read.raw || read.sourceObservedAt == null) {
      const reason = read.failure ?? (read.attempted ? "deadline-exceeded" : "skipped-due-to-deadline");
      failureCounts[reason] = (failureCounts[reason] ?? 0) + 1;
      continue;
    }
    if (read.explorerAttempted) explorerResolvedCount++;
    const { config, tvl } = read;
    if (tvl && !tvl.failure && tvl.raw == null) tvlDeadlineCount++;
    rates.set(config.stablecoinId, {
      sourceObservedAt: read.sourceObservedAt,
      rate: Number(read.raw) / 10 ** config.decimals,
      sourceTvlUsd: tvl?.raw === 0n ? 0
        : tvl?.raw && config.tvlRead ? yieldTokenTvlUsd(tvl.raw, config.tvlRead.decimals, tvl.evidence) : null,
    });
  }
  if (tvlDeadlineCount) failureCounts["tvl-deadline-exceeded"] = tvlDeadlineCount;
  const totalFailures = Object.values(failureCounts).reduce((s, n) => s + n, 0);
  // Unbound TVL is a configuration diagnostic, independent of RPC health.
  if (tvlBindingUnavailableCount) failureCounts["tvl-binding-unavailable"] = tvlBindingUnavailableCount;
  if (totalFailures > 0) {
    const breakdown = Object.entries(failureCounts).map(([k, v]) => `${k}=${v}`).join(", ");
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "onchain-rate-fetches-partial",
      message: "On-chain rate fetches partially failed",
      metadata: {
        resolvedRateCount: rates.size,
        configuredRateCount: ON_CHAIN_RATE_CONFIGS.length,
        failureBreakdown: breakdown,
        failureCounts,
      },
    });
  }

  return {
    rates,
    failureBreakdown: totalFailures > 0 || tvlBindingUnavailableCount > 0 ? failureCounts : null,
    attemptedCount,
    allDeterministicFailed: reads.length > 0 && rates.size === 0,
    explorerAttemptedCount,
    explorerResolvedCount,
  };
}
