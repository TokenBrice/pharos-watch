import { keccak256 } from "viem/utils";
import { fetchEvmBlockNumber, fetchEvmBlockHeader, fetchEvmRpcBatch, type EvmRpcBatchCall } from "../evm-rpc";
import { throwIfAborted } from "../abort";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { ETHEREUM_CHAIN, type LivePriceContext } from "./helpers";

export const ETHEREUM_HEX_WORD = /^0x[0-9a-fA-F]{64}$/;
export const ETHEREUM_HEX_BYTES = /^0x[0-9a-fA-F]+$/;

function matchesReviewedCodeHashes(
  codes: readonly unknown[],
  reviewedRuntime: readonly (readonly [string, string])[],
): boolean {
  return (
    codes.length === reviewedRuntime.length &&
    !codes.some(
      (code, i) =>
        typeof code !== "string" ||
        code.length % 2 !== 0 ||
        !ETHEREUM_HEX_BYTES.test(code) ||
        keccak256(code as `0x${string}`) !== reviewedRuntime[i][1],
    )
  );
}

/** Pin fresh Ethereum state and verify reviewed deployments before reading quotes. */
export async function fetchPinnedEthereumRuntime(
  context: LivePriceContext,
  reviewedRuntime: readonly (readonly [string, string])[],
  reject: (reason: string) => null,
  signal?: AbortSignal,
) {
  const options = { signal, chainRpcs: context.chainRpcs, extraRpcUrls: getPublicFallbackRpcUrls(ETHEREUM_CHAIN), maxRetries: 0 };
  const block = await fetchEvmBlockNumber(ETHEREUM_CHAIN, options);
  if (block == null) return reject("block-unavailable");
  const head = await fetchEvmBlockHeader(ETHEREUM_CHAIN, block, options);
  const now = Math.floor(Date.now() / 1000);
  if (!head || head.timestamp > now || now - head.timestamp >= 300) return reject("block-age");
  const tag = `0x${block.toString(16)}`;
  // Serial, body-consumed RPC batches occupy one connection per authoritative lane.
  const codes = await fetchEvmRpcBatch(ETHEREUM_CHAIN, reviewedRuntime.map(([address]) => ({ method: "eth_getCode", params: [address, tag] })), options);
  throwIfAborted(signal);
  if (!codes || !matchesReviewedCodeHashes(codes, reviewedRuntime)) return reject("runtime-code");
  return { options, block, head, tag };
}

/**
 * Pin Ethereum `latest` by canonical block hash, verify reviewed contract
 * bytecode alongside caller state reads in one RPC batch, and return a closing
 * canonical-block check.
 */
export async function fetchCanonicalPinnedEthereumState(input: {
  context: LivePriceContext;
  reviewedCodeHashes: readonly (readonly [string, string])[];
  maxBlockAgeSec: number;
  buildCalls: (
    block: { blockHash: string; requireCanonical: true },
    call: (to: string, data: string) => EvmRpcBatchCall,
  ) => readonly EvmRpcBatchCall[];
  reject: (reason: string) => null;
  signal?: AbortSignal;
}): Promise<{
  blockTs: number;
  callResults: unknown[];
  verifyCanonical: () => Promise<boolean>;
} | null> {
  const options = {
    signal: input.signal,
    extraRpcUrls: getPublicFallbackRpcUrls(ETHEREUM_CHAIN),
    chainRpcs: input.context.chainRpcs,
    maxRetries: 0,
  };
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
  const blockTs = Number(BigInt(head.timestamp!));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || BigInt(head.hash!) === 0n) {
    return input.reject("head-invalid");
  }
  if (!Number.isSafeInteger(blockTs) || blockTs <= 0 || blockTs > nowSec + 60 || nowSec - blockTs > input.maxBlockAgeSec) {
    return input.reject("head-stale-or-invalid");
  }

  const block = { blockHash: head.hash!, requireCanonical: true as const };
  const call = (to: string, data: string): EvmRpcBatchCall => ({ method: "eth_call", params: [{ to, data }, block] });
  const batch: EvmRpcBatchCall[] = [
    ...input.reviewedCodeHashes.map(([address]): EvmRpcBatchCall => ({ method: "eth_getCode", params: [address, block] })),
    ...input.buildCalls(block, call),
  ];
  const results = await fetchEvmRpcBatch(ETHEREUM_CHAIN, batch, options);
  throwIfAborted(input.signal);
  if (!results) return input.reject("state-unavailable");
  if (results.length !== batch.length) return input.reject("state-invalid");

  const codes = results.slice(0, input.reviewedCodeHashes.length);
  if (!matchesReviewedCodeHashes(codes, input.reviewedCodeHashes)) return input.reject("runtime-code");

  const verifyCanonical = async (): Promise<boolean> => {
    const closing = (await fetchEvmRpcBatch(ETHEREUM_CHAIN, [
      { method: "eth_getBlockByNumber", params: [head.number, false] },
    ], options))?.[0] as { hash?: string } | undefined;
    throwIfAborted(input.signal);
    if (closing?.hash !== head.hash) {
      input.reject("canonical-check");
      return false;
    }
    return true;
  };

  return {
    blockTs,
    callResults: results.slice(input.reviewedCodeHashes.length),
    verifyCanonical,
  };
}
