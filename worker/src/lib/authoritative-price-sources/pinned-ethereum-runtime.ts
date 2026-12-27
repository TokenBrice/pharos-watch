import { keccak256 } from "viem/utils";
import { SECONDS_PER_MINUTE } from "@shared/lib/time-constants";
import { fetchEvmBlockNumber, fetchEvmBlockHeader, fetchEvmRpcBatch, type EvmRpcBatchCall } from "../evm-rpc";
import { throwIfAborted } from "../abort";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { ETHEREUM_CHAIN, type LivePriceContext } from "./helpers";

export const ETHEREUM_HEX_WORD = /^0x[0-9a-fA-F]{64}$/;
export const ETHEREUM_HEX_BYTES = /^0x[0-9a-fA-F]+$/;
// Redemption head admission is stricter than the registry budget for the composed price.
const REDEMPTION_HEAD_MAX_AGE_SEC = 5 * SECONDS_PER_MINUTE;

type Hex = `0x${string}`;
type Reject = (reason: string) => null;
type ReviewedRuntime = readonly (readonly [string, string])[];
type HashPin = { blockHash: string; requireCanonical: true };
interface HeadRequest {
  context: LivePriceContext;
  maxBlockAgeSec: number;
  reject: Reject;
  signal?: AbortSignal;
}
interface StateCalls<Pin> {
  reviewedCodeHashes: ReviewedRuntime;
  buildCalls: (block: Pin, call: (to: string, data: string) => EvmRpcBatchCall) => readonly EvmRpcBatchCall[];
}
type NumberedRequest = HeadRequest & StateCalls<string> & { mode: "number" };
type HashRequest = HeadRequest & StateCalls<HashPin> & { mode?: "hash" };
type RedemptionRequest = StateCalls<HashPin> & { mode: "redemption"; head: RedemptionHead; reject: Reject };

function rpcOptions({ signal, context }: Pick<HeadRequest, "signal" | "context">) {
  return { signal, chainRpcs: context.chainRpcs, extraRpcUrls: getPublicFallbackRpcUrls(ETHEREUM_CHAIN), maxRetries: 0 };
}

function matchesReviewedCodeHashes(
  codes: readonly unknown[],
  reviewedRuntime: ReviewedRuntime,
  hexBytes = ETHEREUM_HEX_BYTES,
): boolean {
  return (
    codes.length === reviewedRuntime.length &&
    !codes.some(
      (code, i) =>
        typeof code !== "string" ||
        code.length % 2 !== 0 ||
        !hexBytes.test(code) ||
        keccak256(code as Hex) !== reviewedRuntime[i][1],
    )
  );
}

function buildBatch<Pin>(input: StateCalls<Pin>, block: Pin) {
  return input.buildCalls(block, (to, data) => ({ method: "eth_call", params: [{ to, data }, block] }));
}

function codeCalls(reviewedRuntime: ReviewedRuntime, block: string | HashPin): EvmRpcBatchCall[] {
  return reviewedRuntime.map(([address]) => ({ method: "eth_getCode", params: [address, block] }));
}

// Exact pools verify runtime before sending any quotes, then recheck the numbered
// header before ABI decoding. Each serial batch occupies one connection.
async function fetchNumberedState(input: NumberedRequest) {
  const { signal, reject, reviewedCodeHashes } = input;
  const options = rpcOptions(input);
  const block = await fetchEvmBlockNumber(ETHEREUM_CHAIN, options);
  if (block == null) return reject("block-unavailable");
  const head = await fetchEvmBlockHeader(ETHEREUM_CHAIN, block, options);
  const now = Math.floor(Date.now() / 1000);
  if (!head || head.timestamp > now || now - head.timestamp >= input.maxBlockAgeSec) return reject("block-age");
  const tag = `0x${block.toString(16)}`;
  const codes = await fetchEvmRpcBatch(ETHEREUM_CHAIN, codeCalls(reviewedCodeHashes, tag), options);
  throwIfAborted(signal);
  if (!codes || !matchesReviewedCodeHashes(codes, reviewedCodeHashes)) return reject("runtime-code");

  const calls = buildBatch(input, tag);
  const rows = await fetchEvmRpcBatch(ETHEREUM_CHAIN, calls, options);
  throwIfAborted(signal);
  if (!rows || rows.length !== calls.length || !rows.every((row): row is Hex =>
    typeof row === "string" && ETHEREUM_HEX_BYTES.test(row) && (row.length - 2) % 64 === 0
  )) return reject("state-unavailable");
  const closing = await fetchEvmBlockHeader(ETHEREUM_CHAIN, block, options);
  throwIfAborted(signal);
  if (closing?.hash !== head.hash) return reject("canonical-check");
  return { block, blockTs: head.timestamp, callResults: rows };
}

async function fetchHashHead(input: HeadRequest) {
  const options = rpcOptions(input);
  const head = (await fetchEvmRpcBatch(ETHEREUM_CHAIN, [
    { method: "eth_getBlockByNumber", params: ["latest", false] },
  ], options))?.[0] as { number?: string; hash?: string; timestamp?: string } | undefined;
  throwIfAborted(input.signal);
  if (!head) return input.reject("head-unavailable");
  if (
    !/^0x[0-9a-f]+$/i.test(head.number ?? "") ||
    !ETHEREUM_HEX_WORD.test(head.hash ?? "") ||
    !/^0x[0-9a-f]+$/i.test(head.timestamp ?? "")
  ) {
    return input.reject("head-invalid");
  }
  const blockNumber = Number(BigInt(head.number!));
  if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || BigInt(head.hash!) === 0n) {
    return input.reject("head-invalid");
  }
  const blockTs = Number(BigInt(head.timestamp!));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(blockTs) || blockTs <= 0 || blockTs > nowSec + 60 || nowSec - blockTs > input.maxBlockAgeSec) {
    return input.reject("head-stale-or-invalid");
  }
  return { number: head.number!, hash: head.hash!, blockTs, options };
}

export type RedemptionHead = NonNullable<Awaited<ReturnType<typeof fetchHashHead>>>;

/** Admit one head per redemption attempt, including all fallback bridge lanes. */
export function fetchRedemptionHead(context: LivePriceContext, reject: Reject, signal?: AbortSignal) {
  return fetchHashHead({ context, reject, signal, maxBlockAgeSec: REDEMPTION_HEAD_MAX_AGE_SEC });
}

interface HashState<T> {
  blockTs: number;
  callResults: T[];
  verifyCanonical: () => Promise<boolean>;
}

export function fetchCanonicalPinnedEthereumState(input: NumberedRequest): ReturnType<typeof fetchNumberedState>;
export function fetchCanonicalPinnedEthereumState(input: RedemptionRequest): Promise<HashState<Hex> | null>;
export function fetchCanonicalPinnedEthereumState(input: HashRequest): Promise<HashState<unknown> | null>;
export async function fetchCanonicalPinnedEthereumState(input: NumberedRequest | RedemptionRequest | HashRequest) {
  if (input.mode === "number") return fetchNumberedState(input);
  const redemption = input.mode === "redemption";
  const head = redemption ? input.head : await fetchHashHead(input);
  if (!head) return null;
  const { blockTs, options } = head;
  const block = { blockHash: head.hash, requireCanonical: true as const };
  const batch = [...codeCalls(input.reviewedCodeHashes, block), ...buildBatch(input, block)];
  const results = await fetchEvmRpcBatch(ETHEREUM_CHAIN, batch, options);
  throwIfAborted(options.signal);
  if (!results) return input.reject("state-unavailable");
  if (results.length !== batch.length) return input.reject("state-invalid");

  const codes = results.slice(0, input.reviewedCodeHashes.length);
  const callResults = results.slice(input.reviewedCodeHashes.length);
  const hexBytes = redemption ? /^0x[0-9a-f]+$/i : ETHEREUM_HEX_BYTES;
  if (!matchesReviewedCodeHashes(codes, input.reviewedCodeHashes, hexBytes)) {
    return input.reject(redemption ? "state-invalid-or-code-mismatch" : "runtime-code");
  }
  if (redemption && !callResults.every((word) => typeof word === "string" && ETHEREUM_HEX_WORD.test(word))) {
    return input.reject("state-invalid-or-code-mismatch");
  }

  // Hash-pinned lanes check canonicality only after their economic guards pass.
  const verifyCanonical = async (): Promise<boolean> => {
    const closing = (await fetchEvmRpcBatch(ETHEREUM_CHAIN, [
      { method: "eth_getBlockByNumber", params: [head.number, false] },
    ], options))?.[0] as { hash?: string } | undefined;
    throwIfAborted(options.signal);
    if (closing?.hash !== head.hash) {
      input.reject(redemption ? "canonical-check-failed" : "canonical-check");
      return false;
    }
    return true;
  };

  return { blockTs, callResults, verifyCanonical };
}
