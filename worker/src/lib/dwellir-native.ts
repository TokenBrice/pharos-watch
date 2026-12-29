import {
  DWELLIR_NATIVE_ENDPOINTS,
  type DwellirNativeEndpoint,
  type DwellirNativeNetwork,
} from "@shared/lib/dwellir-native-endpoints";
import { toErrorMessage } from "@shared/lib/error-utils";
import {
  isTronJsonRpcRead,
  isValidTronRpcLogEntry,
  tronRpcQuantity,
  tronRpcResponseByteLimit,
} from "@shared/lib/tron-jsonrpc";
import { isRecord } from "@shared/lib/type-guards";
import { FetchRequestNotStartedError, throwIfAborted } from "./abort";
import { jsonRequestExecutor, type JsonRequestExecutor } from "./json-request";
import { recordDwellirCredits } from "./rpc-provider-budget";
import type { CircuitOutcomeDecision } from "./circuit-breaker";
import {
  admitDwellirTransportRequest,
  classifyDwellirRpcError,
  isNeutralDwellirHttp4xx,
  markDwellirPhysicalFetchStarted,
  recordDwellirTransportOutcome,
} from "./dwellir-circuit-transport";
import { isResponseBodyTooLargeError } from "./response-body";

/** Opaque transport capability, issued only after scheduled-runtime admission. */
export interface DwellirNativeCapability {
  isNetworkEnabled?(network: DwellirNativeNetwork): boolean;
  readJson<T>(
    network: DwellirNativeNetwork,
    path: string,
    signal: AbortSignal,
    ctx?: JsonRequestExecutor,
    body?: unknown,
    timeoutMs?: number,
    onAttemptStart?: () => boolean | void,
    deadlineMs?: number,
  ): Promise<T>;
}

const NON_NEGATIVE_INT_RE = /^[0-9]+$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_HASH_0X_64_RE = /^0x[0-9a-f]{64}$/i;
const HEX_EVEN_OR_NONEMPTY_RE = /^[0-9a-f]+$/i;
const STARKNET_FELT_RE = /^0x[0-9a-fA-F]{1,64}$/;
const HTTP_STATUS_ERROR_RE = /^HTTP (\d{3})\b/;

function parseHttpErrorStatus(error: unknown): number | null {
  const match = HTTP_STATUS_ERROR_RE.exec(toErrorMessage(error));
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) ? parsed : null;
}

function classifyDwellirNativeEnvelope(
  endpoint: DwellirNativeEndpoint,
  path: string,
  body: unknown,
  result: unknown,
): CircuitOutcomeDecision {
  if (!isRecord(result)) return "failure";

  if (endpoint.protocol === "aptos-rest") {
    if (path === "") {
      const validVersion = typeof result.ledger_version === "string" && NON_NEGATIVE_INT_RE.test(result.ledger_version);
      const validChainId = !("chain_id" in result) || typeof result.chain_id === "number";
      return validVersion && validChainId ? "success" : "failure";
    }
    if (path.startsWith("/blocks/by_version/")) {
      const valid = typeof result.first_version === "string" && NON_NEGATIVE_INT_RE.test(result.first_version)
        && typeof result.last_version === "string" && NON_NEGATIVE_INT_RE.test(result.last_version)
        && typeof result.block_timestamp === "string" && NON_NEGATIVE_INT_RE.test(result.block_timestamp);
      return valid ? "success" : "failure";
    }
    if (path.startsWith("/accounts/")) {
      return typeof result.type === "string" && result.type.length > 0 && isRecord(result.data)
        ? "success"
        : "failure";
    }
    return "failure";
  }

  if (endpoint.protocol === "tron-http") {
    if (path === endpoint.jsonRpcPath) {
      if (result.jsonrpc !== "2.0" || !isRecord(body) || result.id !== body.id) {
        return "failure";
      }
      const hasResult = "result" in result;
      const hasError = "error" in result;
      if (hasResult === hasError) return "failure";
      const method = typeof body.method === "string" ? body.method : undefined;
      if (hasError) {
        if (!isRecord(result.error)) return "failure";
        return classifyDwellirRpcError({
          code: typeof result.error.code === "number" ? result.error.code : undefined,
          message: typeof result.error.message === "string" ? result.error.message : undefined,
        }, { method });
      }
      if (method === "eth_blockNumber") {
        return tronRpcQuantity(result.result) !== null ? "success" : "failure";
      }
      if (method === "eth_getBlockByNumber") {
        if (result.result === null) return "neutral";
        if (!isRecord(result.result)) return "failure";
        return tronRpcQuantity(result.result.number) !== null
          && tronRpcQuantity(result.result.timestamp) !== null
          && typeof result.result.hash === "string"
          && HEX_HASH_0X_64_RE.test(result.result.hash)
          ? "success"
          : "failure";
      }
      if (method === "eth_getLogs") {
        return Array.isArray(result.result) && result.result.every(isValidTronRpcLogEntry)
          ? "success"
          : "failure";
      }
      return "failure";
    }
    if (path === endpoint.solidHeadPath) {
      const rawData = isRecord(result.block_header) && isRecord(result.block_header.raw_data)
        ? result.block_header.raw_data
        : null;
      const valid = typeof result.blockID === "string" && HEX_64_RE.test(result.blockID)
        && rawData !== null
        && Number.isSafeInteger(rawData.number) && Number(rawData.number) >= 0
        && Number.isSafeInteger(rawData.timestamp) && Number(rawData.timestamp) >= 0;
      return valid ? "success" : "failure";
    }
    if (path === endpoint.allowedPath) {
      if (!isRecord(result.result)) {
        return "failure";
      }
      if (typeof result.result.code === "string" && result.result.code.length > 0) {
        return "neutral";
      }
      if (typeof result.result.result !== "boolean") {
        return "failure";
      }
      const retFailed = isRecord(result.transaction)
        && Array.isArray(result.transaction.ret)
        && isRecord(result.transaction.ret[0])
        && result.transaction.ret[0].ret === "FAILED";
      if (!result.result.result || retFailed) {
        return "neutral";
      }
      if (Array.isArray(result.constant_result)) {
        if (result.constant_result.length === 0 || result.constant_result[0] === "") return "neutral";
        const first: unknown = result.constant_result[0];
        return typeof first === "string" && HEX_EVEN_OR_NONEMPTY_RE.test(first) ? "success" : "failure";
      }
      return "failure";
    }
    return "failure";
  }

  // starknet-jsonrpc
  if ("jsonrpc" in result && result.jsonrpc !== "2.0") return "failure";
  if (isRecord(body) && "id" in body && "id" in result && result.id !== body.id) return "failure";
  if ("error" in result && result.error !== undefined) {
    if (!isRecord(result.error)) return "failure";
    return classifyDwellirRpcError({
      code: typeof result.error.code === "number" ? result.error.code : undefined,
      message: typeof result.error.message === "string" ? result.error.message : undefined,
    });
  }
  if (!("result" in result)) return "failure";
  if (result.result == null) return "neutral";
  if (Array.isArray(result.result)) {
    if (result.result.length === 0) return "neutral";
    return result.result.every((felt) => typeof felt === "string" && STARKNET_FELT_RE.test(felt))
      ? "success"
      : "failure";
  }
  return "failure";
}

/** Caller owns initial runtime budget/circuit enablement; this transport revalidates live Dwellir circuit admission and records outcomes per request. */
export function createDwellirNativeCapability(
  apiKey: string,
  disabledNetworks?: ReadonlySet<string>,
): DwellirNativeCapability {
  if (!apiKey.trim()) throw new Error("Dwellir native transport requires an admitted credential");
  return {
    isNetworkEnabled: (network) => !disabledNetworks?.has(network),
    async readJson<T>(network: DwellirNativeNetwork, path: string, signal: AbortSignal,
      ctx?: JsonRequestExecutor, body?: unknown, timeoutMs = 10_000, onAttemptStart?: () => boolean | void,
      deadlineMs?: number): Promise<T> {
      if (disabledNetworks?.has(network)) throw new Error(`Dwellir native routing disabled for ${network}`);
      const endpoint = DWELLIR_NATIVE_ENDPOINTS.find((entry) => entry.network === network)!;
      const isMoveRead = endpoint.protocol === "aptos-rest" && body === undefined && (
        path === "" || /^\/blocks\/by_version\/[0-9]+\?with_transactions=false$/.test(path) ||
        /^\/accounts\/0x[0-9a-fA-F]{1,64}\/resource\/[0-9a-zA-Z_:]+\?ledger_version=[0-9]+$/.test(path)
      );
      const isTronRead = endpoint.protocol === "tron-http" && (
        (path === endpoint.allowedPath && body !== undefined)
        || (path === endpoint.jsonRpcPath && isTronJsonRpcRead(body))
        || (path === endpoint.solidHeadPath && body != null && typeof body === "object"
          && !Array.isArray(body) && Object.keys(body).length === 0)
      );
      const isStarknetRead = endpoint.protocol === "starknet-jsonrpc" && path === "" &&
        body !== null && typeof body === "object" && "method" in body && body.method === endpoint.allowedMethod;
      if (!isMoveRead && !isTronRead && !isStarknetRead) {
        throw new Error("Dwellir native read is outside the admitted state-read surface");
      }
      const boundedTimeoutMs = Math.max(1, timeoutMs);
      const timeoutDeadlineMs = Date.now() + boundedTimeoutMs;
      const effectiveDeadlineMs = deadlineMs == null ? timeoutDeadlineMs : Math.min(deadlineMs, timeoutDeadlineMs);
      throwIfAborted(signal);
      if (Date.now() >= effectiveDeadlineMs) {
        throw new FetchRequestNotStartedError("deadline-exceeded", 0);
      }
      if (!(await admitDwellirTransportRequest(signal))) {
        throw new Error("Dwellir circuit is open");
      }
      throwIfAborted(signal);
      const remainingTimeoutMs = effectiveDeadlineMs - Date.now();
      if (remainingTimeoutMs <= 0) {
        throw new FetchRequestNotStartedError("deadline-exceeded", 0);
      }
      const url = `${endpoint.baseUrl}${path}`;
      let responseStatus: number | null = null;
      let fetchStarted = false;
      const options = {
        headers: { "X-Api-Key": apiKey },
        // Workers has no redirect: "error"; manual keeps the credential on
        // this origin while the request helpers reject non-2xx responses.
        redirect: "manual" as const,
        maxResponseBytes: network === "tron" ? tronRpcResponseByteLimit(path, body) : 128 * 1024,
        maxRetries: 0,
        deadlineMs: effectiveDeadlineMs,
        onAttemptStart: () => {
          if (onAttemptStart?.() === false) return false;
          fetchStarted = true;
          markDwellirPhysicalFetchStarted();
        },
        onResponse: (response: Response) => {
          responseStatus = response.status;
          recordDwellirCredits(1);
        },
      };
      const attemptTimeoutMs = Math.min(boundedTimeoutMs, Math.max(1, remainingTimeoutMs));
      try {
        throwIfAborted(signal);
        const result = body === undefined
          ? await (ctx ?? jsonRequestExecutor).get<T>(url, signal, attemptTimeoutMs, options)
          : await (ctx ?? jsonRequestExecutor).post<T>(url, body, signal, attemptTimeoutMs, options);
        // Keep the reader's RPC-error parser, but redact any credential echoed
        // by the provider before that parser constructs a diagnostic.
        if ((network === "starknet" || network === "tron") && isRecord(result) && isRecord(result.error)
            && typeof result.error.message === "string") {
          result.error.message = result.error.message.split(apiKey).join("[redacted]");
        }
        recordDwellirTransportOutcome(classifyDwellirNativeEnvelope(endpoint, path, body, result));
        return result;
      } catch (error) {
        if (signal.aborted) {
          if (fetchStarted) {
            recordDwellirTransportOutcome("neutral");
          }
          throw signal.reason;
        }
        if (isResponseBodyTooLargeError(error)) {
          recordDwellirTransportOutcome("neutral");
          throw error;
        }
        if (!fetchStarted && error instanceof FetchRequestNotStartedError) {
          throw error;
        }
        const status = responseStatus ?? parseHttpErrorStatus(error);
        recordDwellirTransportOutcome(
          status !== null && isNeutralDwellirHttp4xx(status) ? "neutral" : "failure",
        );
        // A provider's malformed JSON/error body must not echo a credential.
        throw new Error(toErrorMessage(error).split(apiKey).join("[redacted]"));
      }
    },
  };
}
