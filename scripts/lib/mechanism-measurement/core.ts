import { toFunctionSelector } from "viem";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isTronRpcUrl, requiresHistoricalEvmState } from "@shared/lib/tron-rpc";
import { supportsEvmRpcBlockSelectors } from "@shared/lib/evm-rpc-capabilities";
import type { MeasurementCall, MeasurementLog, MeasurementLogQuery } from "./schema";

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

type ScalarJournal<S> = {
  call(spec: S): Promise<string>;
  recordDecoded(decoded: string): void;
};

export async function readJournalUint<S extends { name: string }>(
  caller: ScalarJournal<S>,
  spec: S,
  wordIndex = 0,
  label = "call",
): Promise<bigint> {
  const value = decodeUintWord(await caller.call(spec), wordIndex, label);
  caller.recordDecoded(value.toString());
  return value;
}

export async function readJournalAddress<S extends { name: string }>(
  caller: ScalarJournal<S>,
  spec: S,
  label = "call",
): Promise<string> {
  const value = decodeAddressWord(await caller.call(spec), label);
  caller.recordDecoded(value);
  return value;
}

export function decodeBoolWord(returnData: string, wordIndex = 0, callName = "call"): boolean {
  const word = decodeUintWord(returnData, wordIndex, callName);
  if (word !== 0n && word !== 1n) throw new Error(`${callName}: expected boolean word, received ${word}`);
  return word === 1n;
}

export function normalizeAddress(address: string, callName = "address"): string {
  const normalized = canonicalEvmAddress(address, { allowZero: false });
  if (!normalized) {
    throw new Error(`${callName}: invalid or zero address ${address}`);
  }
  return normalized;
}

export interface EthCallSpec {
  name: string;
  to: string;
  signature: string;
  args?: readonly bigint[];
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

export interface LogQuerySpec {
  name: string;
  address: string;
  fromBlock: number;
  toBlock: number;
  topics: readonly string[];
}

const WAD = 10n ** 18n;

/** Format a WAD-scaled bigint as a decimal number rounded to three places (overlay convention). */
export function wadToRounded(value: bigint): number {
  return Number((value * 1000n) / WAD) / 1000;
}

/** Convert a non-negative rational to a bounded decimal only at display time. */
export function ratioToRounded(numerator: bigint, denominator: bigint, decimals = 6): number {
  if (numerator < 0n || denominator <= 0n) throw new Error("Cannot format an invalid ratio");
  const scale = 10n ** BigInt(decimals);
  return Number((numerator * scale) / denominator) / Number(scale);
}

export function relativeDeltaPct(measured: bigint, reference: bigint): number {
  if (reference === 0n) return Number.POSITIVE_INFINITY;
  return Number(((measured - reference) * 1_000_000n) / reference) / 10_000;
}

export interface MeasurementCheck {
  id: string;
  status: "pass";
  detail: string;
}

/** Record a passing check, or abort the whole measurement — a failed check never writes evidence. */
export function requireCheck(checks: MeasurementCheck[], id: string, condition: boolean, detail: string): void {
  if (!condition) throw new Error(`Check failed: ${id} — ${detail}`);
  checks.push({ id, status: "pass", detail });
}

/** Journaling eth_call transport contract; tests substitute a recorded-returndata stub. */
export interface EthCallJournal {
  readonly calls: MeasurementCall[];
  readonly logQueries: MeasurementLogQuery[];
  call(spec: EthCallSpec): Promise<string>;
  recordDecoded(decoded: string): void;
  queryLogs(spec: LogQuerySpec): Promise<readonly MeasurementLog[]>;
  recordLogsDecoded(decoded: string): void;
}

/** Offline caller that verifies and replays a captured eth_call journal in order. */
export class ReplayEthCaller implements EthCallJournal {
  readonly calls: MeasurementCall[] = [];
  readonly logQueries: MeasurementLogQuery[] = [];
  private index = 0;
  private logIndex = 0;

  constructor(
    private readonly recorded: readonly MeasurementCall[],
    private readonly recordedLogQueries: readonly MeasurementLogQuery[] = [],
    private readonly overrides?: ReadonlyMap<string, string>,
  ) {}

  async call(spec: EthCallSpec): Promise<string> {
    const selector = selectorForSignature(spec.signature);
    const callData = `${selector}${(spec.args ?? []).map(encodeWord).join("")}`.toLowerCase();
    const expected = this.recorded[this.index];
    if (!expected) throw new Error(`Replay journal ended before ${spec.name}`);
    if (
      expected.name !== spec.name ||
      expected.to !== spec.to.toLowerCase() ||
      expected.signature !== spec.signature ||
      expected.selector !== selector ||
      expected.callData !== callData
    ) {
      throw new Error(
        `Replay call ${this.index} mismatch: expected ${expected.name} ${expected.to}:${expected.callData}, got ${spec.name} ${spec.to.toLowerCase()}:${callData}`,
      );
    }
    const returnData = this.overrides?.get(`${spec.to.toLowerCase()}:${callData}`) ?? expected.returnData;
    this.calls.push({ ...expected, returnData, decoded: "" });
    this.index += 1;
    return returnData;
  }

  recordDecoded(decoded: string): void {
    const current = this.calls[this.calls.length - 1];
    if (!current) throw new Error("recordDecoded called before any replayed call");
    current.decoded = decoded;
  }

  async queryLogs(spec: LogQuerySpec): Promise<readonly MeasurementLog[]> {
    const expected = this.recordedLogQueries[this.logIndex];
    if (!expected) throw new Error(`Replay log journal ended before ${spec.name}`);
    const address = spec.address.toLowerCase();
    const topics = spec.topics.map((topic) => topic.toLowerCase());
    if (
      expected.name !== spec.name ||
      expected.address !== address ||
      expected.fromBlock !== spec.fromBlock ||
      expected.toBlock !== spec.toBlock ||
      JSON.stringify(expected.topics) !== JSON.stringify(topics)
    ) {
      throw new Error(`Replay log query ${this.logIndex} mismatch: expected ${expected.name}, got ${spec.name}`);
    }
    this.logQueries.push({ ...expected, logs: expected.logs.map((log) => ({ ...log })), decoded: "" });
    this.logIndex += 1;
    return expected.logs;
  }

  recordLogsDecoded(decoded: string): void {
    const current = this.logQueries[this.logQueries.length - 1];
    if (!current) throw new Error("recordLogsDecoded called before any replayed log query");
    current.decoded = decoded;
  }

  assertExhausted(): void {
    if (this.index !== this.recorded.length) {
      throw new Error(`Replay consumed ${this.index}/${this.recorded.length} journaled calls`);
    }
    if (this.logIndex !== this.recordedLogQueries.length) {
      throw new Error(`Replay consumed ${this.logIndex}/${this.recordedLogQueries.length} journaled log queries`);
    }
  }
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
