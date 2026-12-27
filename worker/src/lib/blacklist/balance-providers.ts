import { z } from "zod";
import { logWorkerEventArgs } from "../structured-log";
import type { ContractEventConfig } from "../blacklist-contracts";
import { decimalNumberFromBigInt } from "../bigint";
import { encodeBalanceOfCallData } from "../evm-selectors";
import {
  type SubrequestBudget,
  type RateLimitedFetch,
  admitSubrequest,
  budgetExhausted,
} from "../evm-logs";
import { fetchEtherscanProxyHex, fetchEvmUint256AtBlock, fetchJsonRpcHexAtUrl, parseUint256Hex,
  type RecentFinalizedRpcPin } from "../evm-rpc";
import { getChainRpc, registryRpcEndpoints, type ChainRpcConfig } from "../chain-registry";
import { fetchJsonWithRetry } from "../fetch-retry";
import { rethrowIfAborted, throwIfAborted } from "../abort";
import {
  normalizeTronAddress,
  tronBase58ToHex,
  tronHexAddressToBase58,
} from "../tron-address";
import { DRPC_NETWORK } from "@shared/lib/drpc";

interface EvmBalanceOptions {
  deadlineMs?: number;
  onProviderAttempt?: (provider: "drpc" | "chain_rpc" | "etherscan") => void;
  maxRetries?: number;
  finalizedPin?: RecentFinalizedRpcPin;
}

async function fetchEvmBalanceAtTag(
  evmChainId: number,
  contractAddress: string,
  address: string,
  blockNumberOrTag: number | "latest",
  apiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal: AbortSignal | undefined,
  options: EvmBalanceOptions,
): Promise<bigint | null> {
  if (!apiKey) return null;
  const data = encodeBalanceOfCallData(address);

  try {
    const result = await rateLimit(async () => {
      throwIfAborted(signal);
      const remainingMs = options.deadlineMs == null ? 10_000 : options.deadlineMs - Date.now();
      if (budgetExhausted(budget) || remainingMs <= 0) return null;
      budget.count++;
      options.onProviderAttempt?.("etherscan");
      return fetchEtherscanProxyHex({
        evmChainId,
        action: "eth_call",
        to: contractAddress,
        data,
        blockNumberOrTag,
        apiKey,
        signal,
        timeoutMs: Math.min(10_000, remainingMs),
        deadlineMs: options.deadlineMs,
        maxRetries: options.maxRetries ?? 0,
      });
    });
    return parseUint256Hex(result);
  } catch (e) {
    rethrowIfAborted(e, signal);
    logWorkerEventArgs("lib", "warn", "[sync-blacklist] fetchEvmBalanceAtTag failed:", e);
    return null;
  }
}

async function fetchBalanceViaChainRpc(
  chainId: string,
  contractAddress: string,
  address: string,
  blockNumberOrTag: number | "latest",
  budget: SubrequestBudget,
  signal: AbortSignal | undefined,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  options: EvmBalanceOptions,
  drpcUrl: string | null,
): Promise<bigint | null> {
  const rpc = chainRpcs && getChainRpc(chainRpcs, chainId);
  const data = encodeBalanceOfCallData(address);
  const blockTag = blockNumberOrTag === "latest" ? "latest" : "0x" + blockNumberOrTag.toString(16);
  // Prefer non-Dwellir registry incumbents first; fall back to Dwellir archive
  // endpoints for Dwellir-only chains and when incumbents prune historical state.
  const endpoints = registryRpcEndpoints(rpc);
  const incumbentUrls = endpoints
    .filter((endpoint) => endpoint.operator !== "dwellir")
    .map((endpoint) => endpoint.url);
  const dwellirArchiveUrls = endpoints
    .filter((endpoint) => endpoint.operator === "dwellir" && endpoint.stateHistory === "archive" && !endpoint.routingDisabled)
    .map((endpoint) => endpoint.url);
  const urls = new Set([drpcUrl, ...incumbentUrls, ...dwellirArchiveUrls]);

  for (const rpcUrl of urls) {
    if (rpcUrl == null) continue;
    throwIfAborted(signal);
    const remainingMs = options.deadlineMs == null ? 10_000 : options.deadlineMs - Date.now();
    if (budgetExhausted(budget) || remainingMs <= 0) return null;
    try {
      budget.count++;
      options.onProviderAttempt?.(rpcUrl === drpcUrl ? "drpc" : "chain_rpc");
      const result = await fetchJsonRpcHexAtUrl(
        rpcUrl,
        "eth_call",
        [{ to: contractAddress, data }, blockTag],
        {
          signal,
          timeoutMs: Math.min(10_000, remainingMs),
          deadlineMs: options.deadlineMs,
          maxRetries: options.maxRetries ?? 0,
        },
      );
      const raw = parseUint256Hex(result);
      if (raw != null) return raw;
    } catch (e) {
      rethrowIfAborted(e, signal);
      logWorkerEventArgs("lib", "warn", "[sync-blacklist] fetchBalanceViaChainRpc failed:", e);
    }
  }

  return null;
}

export async function fetchEvmTokenBalanceRaw(
  config: ContractEventConfig,
  address: string,
  blockNumberOrTag: number | "latest",
  etherscanApiKey: string | null,
  drpcApiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  options: EvmBalanceOptions = {},
): Promise<bigint | null> {
  if (config.chain.evmChainId == null) return null;
  if (blockNumberOrTag !== "latest" && (!Number.isSafeInteger(blockNumberOrTag) || blockNumberOrTag < 0)) return null;
  const pin = options.finalizedPin;
  if (pin) {
    if (blockNumberOrTag !== pin.header.number) return null;
    return fetchEvmUint256AtBlock(config.chain.chainId, config.contractAddress, encodeBalanceOfCallData(address), blockNumberOrTag, {
      chainRpcs, signal, deadlineMs: options.deadlineMs, maxRetries: 0, excludeSupplementalRpc: true,
      stateBlockHash: pin.header.hash, recentStatePin: pin,
      beforeRequest: () => {
        if (budgetExhausted(budget)) return false;
        budget.count++;
        return true;
      },
    });
  }

  // Transport fallback is shared; the caller retains historical/snapshot evidence semantics.
  const network = DRPC_NETWORK[config.chain.chainId];
  const drpcUrl = drpcApiKey && network ? `https://lb.drpc.org/ogrpc?network=${network}&dkey=${drpcApiKey}` : null;
  const rpcAmount = await fetchBalanceViaChainRpc(
    config.chain.chainId,
    config.contractAddress,
    address,
    blockNumberOrTag,
    budget,
    signal,
    chainRpcs,
    options,
    drpcUrl,
  );
  if (rpcAmount != null) return rpcAmount;

  return fetchEvmBalanceAtTag(
    config.chain.evmChainId,
    config.contractAddress,
    address,
    blockNumberOrTag,
    etherscanApiKey,
    rateLimit,
    budget,
    signal,
    options,
  );
}

export async function fetchEvmTokenBalance(
  config: ContractEventConfig,
  address: string,
  blockNumberOrTag: number | "latest",
  etherscanApiKey: string | null,
  drpcApiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  options: EvmBalanceOptions = { maxRetries: 1 },
): Promise<number | null> {
  const raw = await fetchEvmTokenBalanceRaw(
    config, address, blockNumberOrTag, etherscanApiKey, drpcApiKey, rateLimit, budget, signal, chainRpcs,
    options,
  );
  return raw == null ? null : decimalNumberFromBigInt(raw, config.decimals);
}

/** TronGrid `/v1/accounts` lists TRC-20 holdings as `{ contract: amount }` records. */
const TronAccountResponseSchema = z.object({
  data: z.array(z.object({ trc20: z.array(z.record(z.string(), z.unknown())).optional() })).optional(),
});
const TronJsonRpcResultSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.literal(1), error: z.null().optional(), result: z.string().regex(/^0x[0-9a-f]{64}$/i),
});

async function fetchTronTokenCurrentBalanceViaJsonRpc(
  config: ContractEventConfig,
  address: string,
  apiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<number | null> {
  if (budgetExhausted(budget)) return null;

  const accountHex = await normalizeTronAddress(address);
  const contractHex = await tronBase58ToHex(config.contractAddress);
  if (!accountHex || !contractHex) return null;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) headers["TRON-PRO-API-KEY"] = apiKey;

  const data = encodeBalanceOfCallData(accountHex);

  try {
    const json = await rateLimit(async () => {
      const result = await fetchJsonWithRetry<unknown>(
        "https://api.trongrid.io/jsonrpc",
        {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_call",
            params: [{ to: contractHex, data }, "latest"],
          }),
        },
        undefined, { deadlineMs, beforeRequest: () => admitSubrequest(budget) },
      );
      if (!result?.response.ok) return null;
      const envelope = TronJsonRpcResultSchema.safeParse(result.body);
      return envelope.success ? envelope.data : null;
    });

    if (!json) return null;
    return decimalNumberFromBigInt(BigInt(json.result), config.decimals);
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", "[sync-blacklist] fetchTronTokenCurrentBalanceViaJsonRpc failed:", error);
    return null;
  }
}

export async function fetchTronTokenCurrentBalance(
  config: ContractEventConfig,
  address: string,
  apiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<number | null> {
  if (budgetExhausted(budget)) return null;
  if (config.chain.type !== "tron") return null;

  const rpcAmount = await fetchTronTokenCurrentBalanceViaJsonRpc(
    config,
    address,
    apiKey,
    rateLimit,
    budget,
    signal,
    deadlineMs,
  );
  throwIfAborted(signal);
  if (rpcAmount != null) return rpcAmount;
  if (deadlineMs != null && Date.now() >= deadlineMs) return null;

  const accountAddress = (await tronHexAddressToBase58(address)) ?? address;
  const headers: Record<string, string> = {};
  if (apiKey) headers["TRON-PRO-API-KEY"] = apiKey;

  try {
    if (budgetExhausted(budget)) return null;
    const json = await rateLimit(async () => {
      const result = await fetchJsonWithRetry<unknown>(
        `https://api.trongrid.io/v1/accounts/${accountAddress}`,
        { headers, signal },
        undefined, { deadlineMs, beforeRequest: () => admitSubrequest(budget) },
      );
      if (!result?.response.ok) return null;
      const account = TronAccountResponseSchema.safeParse(result.body);
      return account.success ? account.data : null;
    });

    const balances = json?.data?.[0]?.trc20;
    if (!Array.isArray(balances) || balances.length === 0) return null;

    const rawAmount = balances
      .map((entry) => entry[config.contractAddress])
      .find((value): value is string => typeof value === "string" && value.length > 0);
    if (!rawAmount || !/^[0-9]{1,78}$/.test(rawAmount)) return null;
    const raw = BigInt(rawAmount);
    return raw < (1n << 256n) ? decimalNumberFromBigInt(raw, config.decimals) : null;
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", "[sync-blacklist] fetchTronTokenCurrentBalance failed:", error);
    return null;
  }
}
