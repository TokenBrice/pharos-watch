import { z } from "zod";
import { FetchRequestNotStartedError, rethrowIfAborted, throwIfAborted } from "../../abort";
import { USER_AGENT } from "../../constants";
import type { EvmRpcOptions } from "../../evm-rpc";
import { fetchJsonWithSchema } from "../../fetch-retry";
import { isResponseBodyTooLargeError } from "../../response-body";
import { getStableObservationBlockNumber } from "./executable-redemption-observers";
import type { ExecutableRedemptionReadClient } from "./executable-redemption-read-client";

const HIRO_API = "https://api.hiro.so";
const STACKS_MAX_RETRIES = 2;
const STACKS_MAX_RETRY_DELAY_MS = 1_500;
const STACKS_TIMEOUT_MS = 4_000;
const STACKS_MAX_RESPONSE_BYTES = 32_768;

const BlockSchema = z.object({
  canonical: z.literal(true),
  height: z.number().int().positive(),
  block_time: z.number().int().positive(),
  index_block_hash: z.string().regex(/^0x[0-9a-f]{64}$/).transform((hash) => hash as `0x${string}`),
});
type StacksBlock = z.infer<typeof BlockSchema>;
const CallSchema = z.object({ okay: z.literal(true), result: z.string().regex(/^0x[0-9a-f]+$/) });

function classifyTransportFailure(error: unknown, deadlineMs: number | undefined): string {
  if (error instanceof FetchRequestNotStartedError) {
    return error.reason === "deadline-exceeded" ? "deadline" : "admission-denied";
  }
  if (isResponseBodyTooLargeError(error)) return "response-too-large";
  if (error instanceof SyntaxError) return "schema";
  const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  const message = typeof error === "object" && error !== null && "message" in error ? String(error.message) : "";
  if (name === "TimeoutError" || message.startsWith("TimeoutError:")) {
    return (deadlineMs != null && Date.now() >= deadlineMs) || message.includes("deadline")
      ? "deadline"
      : "timeout";
  }
  return "network";
}

/** Stacks has no EVM code, storage or multicall. Those reads stay unavailable and fail any EVM observer closed. */
export function createStacksReadClient(): ExecutableRedemptionReadClient {
  const blockCache = new Map<number, StacksBlock>();
  let lastFailureReason: string | null = null;

  const request = async <T extends z.ZodType>(
    path: string,
    schema: T,
    options: EvmRpcOptions,
    body?: string,
  ): Promise<z.infer<T> | null> => {
    lastFailureReason = null;
    const url = `${HIRO_API}${path}`;
    let lastStatus: number | null = null;
    try {
      const result = await fetchJsonWithSchema(
        url,
        schema,
        {
          signal: options.signal,
          redirect: "manual",
          headers: {
            Accept: "application/json",
            "User-Agent": USER_AGENT,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { method: "POST", body } : {}),
        },
        STACKS_MAX_RETRIES,
        {
          timeoutMs: options.timeoutMs ?? STACKS_TIMEOUT_MS,
          deadlineMs: options.deadlineMs,
          maxRetryDelayMs: STACKS_MAX_RETRY_DELAY_MS,
          maxResponseBytes: STACKS_MAX_RESPONSE_BYTES,
          beforeRequest: options.beforeRequest ? () => options.beforeRequest!(url) : undefined,
          onResponse: (response) => {
            lastStatus = response.status;
          },
          throwOnFinalNetworkError: true,
        },
      );
      if (!result) {
        lastFailureReason = lastStatus != null && lastStatus >= 100 && lastStatus <= 599
          ? `http-${lastStatus}`
          : "network";
        return null;
      }
      if (result.response.status !== 200) {
        lastFailureReason = `http-${result.response.status}`;
        return null;
      }
      if (!result.success) {
        lastFailureReason = "schema";
        return null;
      }
      return result.body;
    } catch (error) {
      rethrowIfAborted(error, options.signal);
      lastFailureReason = classifyTransportFailure(error, options.deadlineMs);
      if (error instanceof FetchRequestNotStartedError && error.attemptsStarted > 0 && lastStatus != null) {
        lastFailureReason += ` after http-${lastStatus}`;
      }
      return null;
    }
  };

  const block = async (height: number | "latest", options: EvmRpcOptions): Promise<StacksBlock | null> => {
    throwIfAborted(options.signal);
    if (typeof height === "number") {
      const cached = blockCache.get(height);
      if (cached) {
        lastFailureReason = null;
        return cached;
      }
    }
    const found = await request(`/extended/v2/blocks/${height}`, BlockSchema, options);
    if (!found) return null;
    if (typeof height === "number" && found.height !== height) {
      lastFailureReason = "schema";
      return null;
    }
    blockCache.set(found.height, found);
    return found;
  };

  return {
    // Lag behind the announced head so Hiro's API indexer and stacks-node RPC tip agree.
    blockNumber: async (options) =>
      getStableObservationBlockNumber((await block("latest", options))?.height ?? null),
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
        CallSchema,
        options,
        JSON.stringify({ sender, arguments: args }),
      );
      return response?.result ?? null;
    },
    lastFailureReason: () => lastFailureReason,
  };
}
