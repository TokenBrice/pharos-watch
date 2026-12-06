import { z } from "zod";
import { createAdapterJsonRequestExecutor } from "./request";
import { DWELLIR_NATIVE_ENDPOINTS } from "@shared/lib/dwellir-native-endpoints";
import { throwIfAborted } from "../../lib/abort";
import type { AdapterContext } from "./types";
import { fetchJsonPostWithRetry } from "./request";

/** starknet_keccak("total_supply"), the Cairo ERC-20 supply entry point. */
const STARKNET_TOTAL_SUPPLY_SELECTOR = "0x1557182e4359a1f0c6301278e8f5b35a776ab58d39892581e357578fb287836";

/**
 * PublicNode `starknet_call` verified unauthenticated 2026-11-04; Cartridge
 * now requires authentication (HTTP 401).
 */
const STARKNET_RPC_URLS = [
  "https://starknet-rpc.publicnode.com",
] as const;

const FELT_RE = /^0x[0-9a-fA-F]{1,64}$/;

const StarknetCallResponseSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

/** Recombine a Cairo `u256` returned as `[low, high]` 128-bit felts. */
function parseU256Felts(result: unknown): bigint | null {
  if (!Array.isArray(result) || result.length < 2) return null;
  const [low, high] = result as unknown[];
  if (typeof low !== "string" || typeof high !== "string") return null;
  if (!FELT_RE.test(low) || !FELT_RE.test(high)) return null;

  const lowValue = BigInt(low);
  const highValue = BigInt(high);
  if (lowValue >= 1n << 128n || highValue >= 1n << 128n) return null;
  return (highValue << 128n) + lowValue;
}

/**
 * Read a Starknet ERC-20 `total_supply()`. Endpoints are tried in order and the
 * last error is rethrown when every one fails, so a curated aggregate leg fails
 * closed with a diagnosable reason rather than silently reading zero.
 */
export async function fetchStarknetTotalSupply(options: {
  contract: string;
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  timeoutMs?: number;
}): Promise<bigint | null> {
  if (!FELT_RE.test(options.contract)) {
    throw new Error(`starknet total_supply probe requires a felt contract address (${options.contract})`);
  }

  const dwellirUrl = DWELLIR_NATIVE_ENDPOINTS.find((entry) => entry.network === "starknet")!.baseUrl;
  const rpcUrls = [...new Set([
    ...(options.ctx?.dwellirNative ? [dwellirUrl] : []),
    options.rpcUrl, options.fallbackRpcUrl, ...STARKNET_RPC_URLS,
  ].filter((url): url is string => typeof url === "string" && url.length > 0))];
  let lastError: unknown = null;

  for (const rpcUrl of rpcUrls) {
    throwIfAborted(options.signal);
    try {
      const request = {
          jsonrpc: "2.0",
          id: 1,
          method: "starknet_call",
          params: {
            request: {
              contract_address: options.contract,
              entry_point_selector: STARKNET_TOTAL_SUPPLY_SELECTOR,
              calldata: [],
            },
            block_id: "latest",
          },
        };
      const body = rpcUrl === dwellirUrl && options.ctx?.dwellirNative
        ? await options.ctx!.dwellirNative!.readJson<unknown>(
          "starknet", "", options.signal, createAdapterJsonRequestExecutor(options.ctx), request, options.timeoutMs,
        )
        : await fetchJsonPostWithRetry<unknown>(
          rpcUrl, request, options.signal, options.timeoutMs ?? 10_000, options.ctx,
        );
      const parsed = StarknetCallResponseSchema.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        lastError = new Error(
          `starknet_call response from ${rpcUrl} failed schema validation${issue?.path.length ? `.${issue.path.join(".")}` : ""}: ${issue?.message}`,
        );
        continue;
      }
      const response = parsed.data;

      if (response.error) {
        lastError = new Error(`starknet_call failed on ${rpcUrl}: ${response.error.message ?? "unknown error"}`);
        continue;
      }

      const supply = parseU256Felts(response.result);
      if (supply == null) {
        lastError = new Error(`starknet_call returned an unreadable u256 on ${rpcUrl}`);
        continue;
      }
      return supply;
    } catch (error) {
      lastError = error;
      continue;
    }
  }

  if (lastError) throw lastError;
  return null;
}
