import { keccak256 } from "viem/utils";
import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "@shared/lib/status-thresholds";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockHeaderAtTag,
  fetchEvmBlockNumber,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmRpcBatch,
  type EvmMulticall3Call,
  type EvmRpcBatchCall,
} from "../evm-rpc";
import { throwIfAborted } from "../abort";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { AUTHORITATIVE_MAX_BLOCK_AGE_SEC, ETHEREUM_CHAIN } from "./constants";
import type { LivePriceContext } from "./helpers";

export const EVM_HEX_WORD = /^0x[0-9a-fA-F]{64}$/;
export const EVM_HEX_BYTES = /^0x[0-9a-fA-F]+$/;
export const ETHEREUM_HEX_WORD = EVM_HEX_WORD;
export const ETHEREUM_HEX_BYTES = EVM_HEX_BYTES;

type Hex = `0x${string}`;
type Reject = (reason: string) => null;
type ReviewedRuntime = readonly (readonly [string, string])[];
type HashPin = { blockHash: string; requireCanonical: true };

interface HeadRequest {
  chain?: string;
  context: LivePriceContext;
  maxBlockAgeSec?: number;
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

function rpcOptions({ chain = ETHEREUM_CHAIN, signal, context }: Pick<HeadRequest, "chain" | "signal" | "context">) {
  return { signal, chainRpcs: context.chainRpcs, extraRpcUrls: getPublicFallbackRpcUrls(chain), maxRetries: 0 };
}

function matchesReviewedCodeHashes(
  codes: readonly unknown[],
  reviewedRuntime: ReviewedRuntime,
  hexBytes = EVM_HEX_BYTES,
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
  const { chain = ETHEREUM_CHAIN, signal, reject, reviewedCodeHashes } = input;
  const maxBlockAgeSec = input.maxBlockAgeSec ?? AUTHORITATIVE_MAX_BLOCK_AGE_SEC;
  const options = rpcOptions(input);
  const block = await fetchEvmBlockNumber(chain, options);
  if (block == null) return reject("block-unavailable");
  const head = await fetchEvmBlockHeader(chain, block, options);
  const now = Math.floor(Date.now() / 1000);
  if (!head || head.timestamp > now || now - head.timestamp >= maxBlockAgeSec) return reject("block-age");
  const tag = `0x${block.toString(16)}`;
  const codes = await fetchEvmRpcBatch(chain, codeCalls(reviewedCodeHashes, tag), options);
  throwIfAborted(signal);
  if (!codes || !matchesReviewedCodeHashes(codes, reviewedCodeHashes)) return reject("runtime-code");

  const calls = buildBatch(input, tag);
  const rows = await fetchEvmRpcBatch(chain, calls, options);
  throwIfAborted(signal);
  if (!rows || rows.length !== calls.length || !rows.every((row): row is Hex =>
    typeof row === "string" && EVM_HEX_BYTES.test(row) && (row.length - 2) % 64 === 0
  )) return reject("state-unavailable");
  const closing = await fetchEvmBlockHeader(chain, block, options);
  throwIfAborted(signal);
  if (closing?.hash !== head.hash) return reject("canonical-check");
  return { block, blockTs: head.timestamp, callResults: rows };
}

async function fetchHashHead(input: HeadRequest) {
  const chain = input.chain ?? ETHEREUM_CHAIN;
  const maxBlockAgeSec = input.maxBlockAgeSec ?? AUTHORITATIVE_MAX_BLOCK_AGE_SEC;
  const options = rpcOptions(input);
  const head = (await fetchEvmRpcBatch(chain, [
    { method: "eth_getBlockByNumber", params: ["latest", false] },
  ], options))?.[0] as { number?: string; hash?: string; timestamp?: string } | undefined;
  throwIfAborted(input.signal);
  if (!head) return input.reject("head-unavailable");
  if (
    !/^0x[0-9a-f]+$/i.test(head.number ?? "") ||
    !EVM_HEX_WORD.test(head.hash ?? "") ||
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
  if (!Number.isSafeInteger(blockTs) || blockTs <= 0 || blockTs > nowSec + 60 || nowSec - blockTs > maxBlockAgeSec) {
    return input.reject("head-stale-or-invalid");
  }
  return { chain, number: head.number!, hash: head.hash!, blockTs, options };
}

export type RedemptionHead = NonNullable<Awaited<ReturnType<typeof fetchHashHead>>>;

/** Admit one head per redemption attempt, including all fallback bridge lanes. */
export function fetchRedemptionHead(
  context: LivePriceContext,
  reject: Reject,
  signal?: AbortSignal,
  chain = ETHEREUM_CHAIN,
) {
  return fetchHashHead({ chain, context, reject, signal, maxBlockAgeSec: AUTHORITATIVE_MAX_BLOCK_AGE_SEC });
}

interface HashState<T> {
  blockTs: number;
  callResults: T[];
  verifyCanonical: () => Promise<boolean>;
}

export function fetchCanonicalPinnedEvmState(input: NumberedRequest): ReturnType<typeof fetchNumberedState>;
export function fetchCanonicalPinnedEvmState(input: RedemptionRequest): Promise<HashState<Hex> | null>;
export function fetchCanonicalPinnedEvmState(input: HashRequest): Promise<HashState<unknown> | null>;
export async function fetchCanonicalPinnedEvmState(input: NumberedRequest | RedemptionRequest | HashRequest) {
  if (input.mode === "number") return fetchNumberedState(input);
  const redemption = input.mode === "redemption";
  const head = redemption ? input.head : await fetchHashHead(input);
  if (!head) return null;
  const { chain, blockTs, options } = head;
  const block = { blockHash: head.hash, requireCanonical: true as const };
  const batch = [...codeCalls(input.reviewedCodeHashes, block), ...buildBatch(input, block)];
  const results = await fetchEvmRpcBatch(chain, batch, options);
  throwIfAborted(options.signal);
  if (!results) return input.reject("state-unavailable");
  if (results.length !== batch.length) return input.reject("state-invalid");

  const codes = results.slice(0, input.reviewedCodeHashes.length);
  const callResults = results.slice(input.reviewedCodeHashes.length);
  const hexBytes = redemption ? /^0x[0-9a-f]+$/i : EVM_HEX_BYTES;
  if (!matchesReviewedCodeHashes(codes, input.reviewedCodeHashes, hexBytes)) {
    return input.reject(redemption ? "state-invalid-or-code-mismatch" : "runtime-code");
  }
  if (redemption && !callResults.every((word) => typeof word === "string" && EVM_HEX_WORD.test(word))) {
    return input.reject("state-invalid-or-code-mismatch");
  }

  // Hash-pinned lanes check canonicality only after their economic guards pass.
  const verifyCanonical = async (): Promise<boolean> => {
    const closing = (await fetchEvmRpcBatch(chain, [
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

export const fetchCanonicalPinnedEthereumState = fetchCanonicalPinnedEvmState;

export type PinnedEvmMulticall3Call = EvmMulticall3Call;

export interface PinnedEvmMulticall3RpcOptions {
  signal?: AbortSignal;
  chainRpcs?: LivePriceContext["chainRpcs"];
  extraRpcUrls: string[];
  timeoutMs?: number;
  maxRetries: number;
  rpcAffinity: { url?: string };
  stateBlockHash: Hex;
}

/**
 * Pins the latest EVM block head (e.g. Celo), enforces block-age bounds against
 * `AUTHORITATIVE_MAX_BLOCK_AGE_SEC`, executes one bounded Multicall3 batch at
 * that block hash, and re-verifies the closing header for canonicality.
 */
export async function fetchCanonicalPinnedEvmMulticall3State(input: {
  chain: string;
  context: LivePriceContext;
  calls: readonly PinnedEvmMulticall3Call[];
  reject: Reject;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBlockAgeSec?: number;
  beforeMulticall?: (head: { number: number; hash: string; timestamp: number }, stateOptions: PinnedEvmMulticall3RpcOptions) => Promise<boolean>;
}): Promise<{
  block: number;
  blockTs: number;
  headHash: string;
  values: Map<string, `0x${string}`>;
} | null> {
  const { chain, context, calls, reject, signal, timeoutMs, maxBlockAgeSec = AUTHORITATIVE_MAX_BLOCK_AGE_SEC } = input;
  const options = {
    signal,
    chainRpcs: context.chainRpcs,
    extraRpcUrls: getPublicFallbackRpcUrls(chain),
    ...(timeoutMs != null ? { timeoutMs } : {}),
    maxRetries: 0,
    rpcAffinity: {} as { url?: string },
  };
  throwIfAborted(signal);
  const head = await fetchEvmBlockHeaderAtTag(chain, "latest", options);
  throwIfAborted(signal);
  if (!head) return reject("block-age-unavailable");
  const { number: block, timestamp } = head;
  const now = Math.floor(Date.now() / 1000);
  if (timestamp > now + STATUS_ALLOWED_FUTURE_SKEW_SEC) return reject("block-age-future");
  if (now - timestamp >= maxBlockAgeSec) return reject("block-age-stale");

  const stateOptions: PinnedEvmMulticall3RpcOptions = { ...options, stateBlockHash: head.hash };
  if (input.beforeMulticall) {
    const ok = await input.beforeMulticall(head, stateOptions);
    if (!ok) return null;
  }

  const rows = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, block, stateOptions);
  throwIfAborted(signal);
  if (!rows) return reject(`state-rpc-null:block-${block}`);
  if (rows.length !== calls.length || rows.some((row, index) => row.label !== calls[index].label)) {
    return reject(`state-batch-shape:block-${block}`);
  }
  const failedCall = rows.findIndex((row) => !row.success);
  if (failedCall >= 0) return reject(`state-subcall-${calls[failedCall].label}:block-${block}`);

  const closing = await fetchEvmBlockHeader(chain, block, options);
  throwIfAborted(signal);
  if (closing?.hash !== head.hash) return reject("canonical-check");

  return {
    block,
    blockTs: timestamp,
    headHash: head.hash,
    values: new Map(rows.map((row) => [row.label, row.returnData])),
  };
}
