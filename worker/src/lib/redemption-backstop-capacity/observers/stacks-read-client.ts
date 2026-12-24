import { z } from "zod";
import { USER_AGENT } from "../../constants";
import type { EvmRpcOptions } from "../../evm-rpc";
import { fetchJsonWithSchema } from "../../fetch-retry";
import type { ExecutableRedemptionReadClient } from "./executable-redemption-read-client";

const HIRO_API = "https://api.hiro.so";
const BlockSchema = z.object({
  canonical: z.literal(true),
  height: z.number().int().positive(),
  block_time: z.number().int().positive(),
  index_block_hash: z.string().regex(/^0x[0-9a-f]{64}$/).transform((hash) => hash as `0x${string}`),
});
const CallSchema = z.object({ okay: z.literal(true), result: z.string().regex(/^0x[0-9a-f]+$/) });

async function request<T extends z.ZodType>(path: string, schema: T, options: EvmRpcOptions, body?: string): Promise<z.infer<T> | null> {
  const url = `${HIRO_API}${path}`;
  const timeoutMs = Math.min(options.timeoutMs ?? 3_000, (options.deadlineMs ?? Infinity) - Date.now());
  if (timeoutMs <= 0 || options.beforeRequest?.(url) === false) return null;
  const result = await fetchJsonWithSchema(url, schema, {
    signal: options.signal, redirect: "manual",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { method: "POST", body } : {}),
  }, 0, { timeoutMs, maxResponseBytes: 32_768 });
  return result?.success && result.response.status === 200 ? result.body : null;
}

/** Stacks has no EVM code, storage or multicall. Those reads stay unavailable and fail any EVM observer closed. */
export function createStacksReadClient(): ExecutableRedemptionReadClient {
  const block = (height: number | "latest", options: EvmRpcOptions) =>
    request(`/extended/v2/blocks/${height}`, BlockSchema, options);
  return {
    blockNumber: async (options) => (await block("latest", options))?.height ?? null,
    blockTimestamp: async (height, options) => (await block(height, options))?.block_time ?? null,
    // The index block hash is the identity that contract reads accept as their pin.
    blockHeader: async (height, options) => {
      const found = await block(height, options);
      return found && { number: found.height, timestamp: found.block_time, hash: found.index_block_hash };
    },
    codeHash: async () => null,
    storage: async () => null,
    multicall: async () => null,
    clarityCall: async (contract, functionName, args, indexBlockHash, options) => {
      const [sender] = contract.split(".");
      const response = await request(
        `/v2/contracts/call-read/${contract.replace(".", "/")}/${functionName}?tip=${indexBlockHash.slice(2)}`,
        CallSchema, options, JSON.stringify({ sender, arguments: args }),
      );
      return response?.result ?? null;
    },
  };
}
