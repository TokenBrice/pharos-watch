import { toFunctionSelector } from "viem";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isTronRpcUrl, requiresHistoricalEvmState } from "@shared/lib/tron-rpc";
import { supportsEvmRpcBlockSelectors } from "@shared/lib/evm-rpc-capabilities";

export interface PinnedBlock {
  number: number;
  hash: string;
  timestampUnix: number;
  timestampIso: string;
  selection: "finalized" | "latest-minus-10" | "operator-pinned";
}

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

async function rpcRequest(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  if (!supportsEvmRpcBlockSelectors(rpcUrl) && requiresHistoricalEvmState(method, params)) {
    throw new Error("historical-state-unsupported: RPC executes latest state regardless of block selector");
  }
  if (isTronRpcUrl(rpcUrl) && requiresHistoricalEvmState(method, params)) {
    throw new Error("historical-state-unsupported: TRON constant calls execute latest state");
  }
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`${method} returned HTTP ${response.status}`);
  const json = (await response.json()) as JsonRpcResponse;
  if (json.error) throw new Error(`${method} failed: ${json.error.message ?? JSON.stringify(json.error)}`);
  if (json.result === undefined) throw new Error(`${method} returned no result`);
  return json.result;
}

export function encodeWord(value: bigint): string {
  if (value < 0n) throw new Error("Cannot encode a negative word");
  return value.toString(16).padStart(64, "0");
}

/** Decode one 32-byte return word as an unsigned bigint; fail closed on any other shape. */
export function decodeUintWord(returnData: string, wordIndex = 0, callName = "call"): bigint {
  const body = returnData.replace(/^0x/, "");
  if (body.length < (wordIndex + 1) * 64) {
    throw new Error(`${callName}: return data too short for word ${wordIndex} (${returnData.length} chars)`);
  }
  return BigInt(`0x${body.slice(wordIndex * 64, (wordIndex + 1) * 64)}`);
}

/** Decode a right-padded 32-byte word holding an address. */
export function decodeAddressWord(returnData: string, callName = "call"): string {
  const word = decodeUintWord(returnData, 0, callName);
  return `0x${word.toString(16).padStart(40, "0")}`;
}

export function normalizeAddress(address: string, callName = "address"): string {
  const normalized = canonicalEvmAddress(address, { allowZero: false });
  if (!normalized) {
    throw new Error(`${callName}: invalid or zero address ${address}`);
  }
  return normalized;
}

const selectorsBySignature = new Map<string, string>();

/** Offline call authoring uses canonical signatures; captured selectors stay on the wire. */
export function selectorForSignature(signature: string): string {
  let selector = selectorsBySignature.get(signature);
  if (selector === undefined) {
    selector = toFunctionSelector(signature);
    selectorsBySignature.set(signature, selector);
  }
  return selector;
}

interface RpcBlockHeader {
  number?: string;
  hash?: string;
  timestamp?: string;
}

function toPinnedBlock(
  header: RpcBlockHeader | null,
  selection: PinnedBlock["selection"],
  expectedBlockNumber?: bigint,
): PinnedBlock {
  if (!header?.number || !header.hash || !header.timestamp) {
    throw new Error(
      expectedBlockNumber === undefined
        ? "Could not pin a block on this RPC endpoint"
        : `Block ${expectedBlockNumber} not available on this RPC endpoint`,
    );
  }
  const verifiedBlockNumber = BigInt(header.number);
  if (expectedBlockNumber !== undefined && verifiedBlockNumber !== expectedBlockNumber) {
    throw new Error(
      `Block ${expectedBlockNumber} RPC response was labelled as block ${verifiedBlockNumber}; refusing mismatched evidence`,
    );
  }
  const timestampUnix = Number(BigInt(header.timestamp));
  return {
    number: Number(verifiedBlockNumber),
    hash: header.hash.toLowerCase(),
    timestampUnix,
    timestampIso: new Date(timestampUnix * 1000).toISOString(),
    selection,
  };
}

export async function pinBlock(rpcUrl: string): Promise<PinnedBlock> {
  const finalized = (await rpcRequest(rpcUrl, "eth_getBlockByNumber", ["finalized", false]).catch(
    () => null,
  )) as RpcBlockHeader | null;
  if (finalized?.number && finalized.hash && finalized.timestamp) {
    return toPinnedBlock(finalized, "finalized");
  }
  const latestHex = (await rpcRequest(rpcUrl, "eth_blockNumber", [])) as string;
  const target = BigInt(latestHex) - 10n;
  if (target <= 0n) {
    throw new Error("Could not pin a block on this RPC endpoint");
  }
  const header = (await rpcRequest(rpcUrl, "eth_getBlockByNumber", [
    `0x${target.toString(16)}`,
    false,
  ])) as RpcBlockHeader | null;
  return toPinnedBlock(header, "latest-minus-10", target);
}

export async function fetchBlockByNumber(rpcUrl: string, blockNumber: number): Promise<PinnedBlock> {
  const expected = BigInt(blockNumber);
  const header = (await rpcRequest(rpcUrl, "eth_getBlockByNumber", [
    `0x${expected.toString(16)}`,
    false,
  ])) as RpcBlockHeader | null;
  return toPinnedBlock(header, "operator-pinned", expected);
}
