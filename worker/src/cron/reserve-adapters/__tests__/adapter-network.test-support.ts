/**
 * Reserve-adapter network and direct fetcher harness.
 *
 * Adapters reach the network through exactly one boundary — `globalThis.fetch`,
 * below `request.ts`, `onchain.ts`, `evm-observation-plan.ts` and `lib/evm-rpc`
 * — and resolve chain endpoints from `ctx.chainRpcs`. `installAdapterNetwork`
 * therefore installs a routing table at that boundary instead of stubbing any
 * intermediate module, so a migrated test exercises the real URL building,
 * headers, retry policy, body limits, JSON/HTML parsing, Multicall3 encoding
 * and ABI decoding an adapter runs in production.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, toFunctionSelector } from "viem/utils";
import { mockFetch, type MockFetchSpy } from "@shared/test-utils/mock-fetch";
import { computeLiveReserveConfigFingerprint, LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { MENTO_BIPOOL_MANAGER_ADDRESS } from "@shared/lib/mento-contracts";
import { StablecoinMetaAssetSchema, STABLECOIN_SOURCE_DOMAIN_VALUES } from "@shared/lib/stablecoins/schema";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type {
  LiveReserveAdapterKey,
  LiveReservesConfig,
  LiveReserveWarning,
} from "@shared/types/live-reserves";
import { buildChainRpcs, registryRpcEndpoints, type ChainRpcConfig } from "../../../lib/chain-registry";
import { encodeAddress } from "../../../lib/evm-selectors";
import { MULTICALL3_ADDRESS } from "../../../lib/evm-rpc";
import type { adaptCapVaultState } from "../cap-vault";
import type { adaptChainlinkPorResponse } from "../chainlink-por";
import type { AdapterContext, AdapterFn, AdapterResult, ReserveAdapterDefinition } from "../types";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import {
  validateAdapterOutput,
  type ValidationInput,
  type ValidationOptions,
  type ValidationResult,
} from "../validate";

/** Minimal coin inputs used by adapters that only inspect selected catalog fields. */
export function makeAdapterCoin(fields: Pick<StablecoinMeta, "id"> & Record<string, unknown>): StablecoinMeta {
  return fields as unknown as StablecoinMeta;
}

export function encodeLatestRoundData({
  answer, updatedAt, roundId = 1n, startedAt = updatedAt, answeredInRound = roundId,
}: {
  answer: bigint;
  updatedAt: bigint | number;
  roundId?: bigint;
  startedAt?: bigint | number;
  answeredInRound?: bigint;
}): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("uint80,int256,uint256,uint256,uint80"), [
    roundId, answer, BigInt(startedAt), BigInt(updatedAt), answeredInRound,
  ]);
}

const MIN_INT256 = -(1n << 255n);
const MAX_UINT256 = (1n << 256n) - 1n;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * ABI-encode one 32-byte word: a 256-bit quantity (negatives use two's complement), a
 * boolean flag, or a `0x`-prefixed hex body (up to 32 bytes) right-aligned.
 */
export function abiWord(value: bigint | number | boolean | string): `0x${string}` {
  if (typeof value === "string") {
    const hex = value.replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{1,64}$/.test(hex)) {
      throw new RangeError(`abiWord: expected 1..64 hex digits, got "${value}"`);
    }
    return `0x${hex.toLowerCase().padStart(64, "0")}` as `0x${string}`;
  }
  return uint256Word(typeof value === "boolean" ? (value ? 1n : 0n) : BigInt(value)) as `0x${string}`;
}

/** A 20-byte EVM address as one ABI word. */
export function addressWord(address: string): `0x${string}` {
  if (!EVM_ADDRESS_RE.test(address)) {
    throw new RangeError(`addressWord: expected 20-byte 0x-prefixed address, got "${address}"`);
  }
  return abiWord(address);
}

/** Concatenate words into one multi-word ABI return payload. */
export function abiWords(...values: readonly (bigint | number | boolean | string)[]): `0x${string}` {
  return `0x${values.map((value) => abiWord(value).slice(2)).join("")}` as `0x${string}`;
}

export function expectedSlice(
  sourceKey: string, name: string, pct: unknown, risk: string,
  ...dependency: [] | [coinId: string, depType: string]
) {
  return { sourceKey, name, pct, risk, ...(dependency.length ? { coinId: dependency[0], depType: dependency[1] } : {}) };
}

export function expectAdapterWarning(
  result: { warnings?: readonly LiveReserveWarning[] }, code: string, effect?: LiveReserveWarning["effect"],
) {
  expect(result.warnings).toContainEqual(expect.objectContaining(effect === undefined ? { code } : { code, effect }));
}

export function expectValidAdapterOutput(
  adapterKey: LiveReserveAdapterKey,
  result: ValidationInput,
  options: Omit<ValidationOptions, "adapter"> = {},
): ValidationResult {
  const report = validateAdapterOutput(result, {
    ...options,
    adapter: adapterDefinition(adapterKey),
  });
  expect(report.valid).toBe(true);
  return report;
}

/**
 * Assert the adapter's own warning vocabulary by code. Never assert message
 * wording: copy edits must not fail a suite, and a code plus its effect is the
 * contract consumers (status page, scoring admission) actually read.
 */
export function expectWarnings(
  result: { warnings?: readonly LiveReserveWarning[] },
  codes: readonly string[],
): void {
  const observed = Array.from(new Set((result.warnings ?? []).map((warning) => warning.code))).sort();
  expect(observed).toEqual([...codes].sort());
}

/** Assert one code is present with the given effect, ignoring any others. */
export function expectWarningEffect(
  result: { warnings?: readonly LiveReserveWarning[] },
  code: string,
  effect: LiveReserveWarning["effect"],
): void {
  const warning = (result.warnings ?? []).find((candidate) => candidate.code === code);
  expect(warning?.code).toBe(code);
  expect(warning?.effect).toBe(effect);
}

export interface AdapterHttpResponse {
  status?: number;
  body?: string;
  json?: unknown;
  headers?: Record<string, string>;
  /** Optional final URL, for redirect/issuer-host verification. */
  url?: string;
}

type Responder<T> = T | ((request: Request) => T | Promise<T>);

export type AdapterRpcBlockSelector =
  | string
  | { readonly blockHash: string; readonly requireCanonical?: boolean }
  | { readonly blockNumber: string };

export interface AdapterRpcCall {
  /** Chain id when the RPC URL belongs to the chain registry. */
  chain?: string;
  url: string;
  /** JSON-RPC method (`eth_call`, `eth_getStorageAt`, `eth_getBalance`, or `eth_getBlockBy*`). */
  method: string;
  /** Target contract for eth_call, or address for balance/storage reads. */
  contract: string;
  /** First four calldata bytes for eth_call; empty for balance/storage reads. */
  selector: string;
  /** Full calldata for eth_call, or storage slot for eth_getStorageAt. */
  data: string;
  block: AdapterRpcBlockSelector;
  viaMulticall: boolean;
}

export type AdapterRpcWord = bigint | number | boolean | string | null;

/**
 * Partial block header for routed block-method answers; missing fields fall
 * back to the `block` anchor.
 */
export interface AdapterBlockHeader {
  number?: number;
  timestamp?: number;
  hash?: string;
}

export type AdapterRpcValue =
  | AdapterRpcWord
  | AdapterBlockHeader
  | ((call: AdapterRpcCall) => AdapterRpcWord | AdapterBlockHeader | Promise<AdapterRpcWord | AdapterBlockHeader>);

export interface AdapterNetworkSpec {
  /** URL → JSON payload (or a full response envelope / responder). */
  json?: Record<string, Responder<unknown>>;
  /** URL → HTML or plain-text body (or a full response envelope / responder). */
  html?: Record<string, Responder<string | AdapterHttpResponse>>;
  /**
   * EVM JSON-RPC answers keyed by selector (`0x18160ddd`), function signature
   * (`totalSupply()`), full calldata, or any of those prefixed with a contract
   * address and/or a chain id in any order (`"ethereum:0xabc…:balanceOf(address)"`).
   * `eth_getStorageAt` uses the target address plus storage slot, and
   * `eth_getBalance` uses the target address. Prefix either with its method
   * name when a route must be restricted to that method. Block methods route
   * here too: `"eth_blockNumber"` overrides the head, and
   * `"eth_getBlockByNumber:latest"` (or a numeric tag such as `0x3d0`) answers
   * that tag with a partial header whose gaps fall back to `block`. Explicit
   * null answers remain unavailable instead of using the default anchor.
   */
  rpc?: Record<string, AdapterRpcValue>;
  /** `eth_getCode` answers keyed by (optionally chain-prefixed) address. */
  code?: Record<string, string>;
  /** Answers Multicall3 `aggregate3` batches from the `rpc` table (default on). */
  multicall?: boolean;
  /** Anchor returned by eth_blockNumber / eth_getBlockByNumber and the fallback fields of routed block headers. */
  block?: { number?: number; timestamp?: number; hash?: string };
  /** Explicit endpoints in preference order, keyed by chain ID. */
  chains?: Record<string, string | readonly [string, ...string[]]>;
}

export interface AdapterNetworkRequest {
  url: string;
  method: string;
}

export interface AdapterNetwork {
  fetchSpy: MockFetchSpy;
  chainRpcs: Map<string, ChainRpcConfig>;
  /** Every request that reached the boundary, in order. */
  requests: readonly AdapterNetworkRequest[];
  /** Every decoded EVM JSON-RPC call, including Multicall3 members. */
  rpcCalls: readonly AdapterRpcCall[];
  /** Requests the table did not answer; `runAdapter` fails on a non-empty list. */
  unmatched: readonly string[];
}

const AGGREGATE3_ABI = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);
const AGGREGATE3_SELECTOR = "0x82ad56cb";
const BLOCK_ANSWER_METHODS: Record<string, true> = {
  eth_blockNumber: true,
  eth_getBlockByNumber: true,
  eth_getBlockByHash: true,
};
const DEFAULT_BLOCK_NUMBER = 23_000_000;
const DEFAULT_BLOCK_TIMESTAMP = 1_757_000_000;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown[];
}

/**
 * Only EVM JSON-RPC is answered from the `rpc` table. Non-EVM JSON-RPC
 * envelopes (Hive `condenser_api.*`, Solana, Sui) stay ordinary POSTs so the
 * `json` table's responder can inspect the body and answer them.
 */
function isEvmJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as JsonRpcRequest;
  return candidate.jsonrpc === "2.0" && typeof candidate.method === "string" && candidate.method.startsWith("eth_");
}

function normalizeUrl(url: string): string {
  return url.replace(/\/$/, "");
}

function uint256Word(value: bigint): string {
  if (value < MIN_INT256 || value > MAX_UINT256) {
    throw new RangeError(`uint256Word: value ${value} out of 256-bit word range`);
  }
  const unsigned = value < 0n ? (1n << 256n) + value : value;
  return `0x${unsigned.toString(16).padStart(64, "0")}`;
}

function encodeRpcWord(value: Exclude<AdapterRpcWord, null>): string {
  if (typeof value === "bigint") return uint256Word(value);
  if (typeof value === "number") return uint256Word(BigInt(value));
  if (typeof value === "boolean") return uint256Word(value ? 1n : 0n);
  if (!value.startsWith("0x")) {
    throw new Error(`installAdapterNetwork: rpc value must be a 0x-prefixed hex string, got "${value}"`);
  }
  const body = value.slice(2);
  if (body.length === 0) return "0x";
  // Short hex is an address or a small integer: right-align it in one word.
  // 32-byte and longer values are caller-encoded ABI payloads, used verbatim.
  return body.length < 64 ? `0x${body.toLowerCase().padStart(64, "0")}` : value;
}

/**
 * Parse a routing key into its parts. Segments are self-describing, so callers
 * may write them in any order: `0x…40 hex` is a contract, `0x…8 hex` a
 * selector, longer hex full calldata (or a storage slot), `name(args)` a
 * function signature, known `eth_*` names a method, and anything else a chain
 * id.
 */
interface RpcKeyParts {
  chain?: string;
  method?: string;
  contract?: string;
  selector?: string;
  data?: string;
}

function parseRpcKey(key: string): RpcKeyParts {
  const parts: RpcKeyParts = {};
  for (const rawSegment of key.split(":")) {
    const segment = rawSegment.trim();
    if (segment.length === 0) continue;
    if (segment === "latest" || segment === "safe" || segment === "finalized") {
      parts.data = segment;
      continue;
    }
    if (segment.startsWith("0x")) {
      const body = segment.slice(2);
      if (body.length === 40) parts.contract = segment.toLowerCase();
      else if (body.length === 8) parts.selector = segment.toLowerCase();
      else parts.data = segment.toLowerCase();
      continue;
    }
    if (segment.includes("(")) {
      parts.selector = toFunctionSelector(segment).toLowerCase();
      continue;
    }
    if (segment.startsWith("eth_")) {
      parts.method = segment;
      continue;
    }
    parts.chain = segment;
  }
  return parts;
}

interface CompiledRpcEntry {
  parts: RpcKeyParts;
  specificity: number;
  value: AdapterRpcValue;
  key: string;
}

function compileRpcTable(table: Record<string, AdapterRpcValue>): CompiledRpcEntry[] {
  return Object.entries(table)
    .map(([key, value]) => {
      const parts = parseRpcKey(key);
      const specificity =
        (parts.method ? 8 : 0) +
        (parts.chain ? 1 : 0) +
        (parts.contract ? 2 : 0) +
        (parts.data ? 4 : parts.selector ? 1 : 0);
      return { parts, specificity, value, key };
    })
    .sort((left, right) => right.specificity - left.specificity);
}

function matchesRpcEntry(entry: CompiledRpcEntry, call: AdapterRpcCall): boolean {
  const { parts } = entry;
  if (parts.method && parts.method !== call.method) return false;
  if (parts.chain && parts.chain !== call.chain) return false;
  if (parts.contract && parts.contract !== call.contract) return false;
  if (parts.data && parts.data !== call.data) return false;
  if (parts.selector && parts.selector !== call.selector) return false;
  if (call.method === "eth_call" && !parts.selector && !parts.data) return false;
  if ((call.method === "eth_getStorageAt" || call.method === "eth_getBalance") && !parts.contract) return false;
  if (BLOCK_ANSWER_METHODS[call.method]) return Boolean(parts.method);
  return Boolean(parts.selector ?? parts.data ?? parts.contract);
}

function toHttpResponse(value: unknown, defaultContentType: string): Response {
  if (value instanceof Response) return value;
  const envelope = value as AdapterHttpResponse | undefined;
  const isEnvelope =
    typeof envelope === "object" &&
    envelope !== null &&
    !Array.isArray(envelope) &&
    ("status" in envelope || "body" in envelope || "json" in envelope || "headers" in envelope);
  if (isEnvelope) {
    const body = envelope.body ?? (envelope.json === undefined ? "" : JSON.stringify(envelope.json));
    const response = new Response(body, {
      status: envelope.status ?? 200,
      headers: { "content-type": defaultContentType, ...(envelope.headers ?? {}) },
    });
    if (envelope.url) Object.defineProperty(response, "url", { value: envelope.url });
    return response;
  }
  const body = typeof value === "string" ? value : JSON.stringify(value);
  return new Response(body, { status: 200, headers: { "content-type": defaultContentType } });
}

/** Block header in JSON-RPC wire format: quantities as `0x` strings. */
interface AdapterWireBlockHeader {
  number: string;
  timestamp: string;
  hash: string;
  parentHash: string;
}

/** What one JSON-RPC member answered: a matched route may deliberately fail with `null`. */
interface RoutedAnswer {
  matched: boolean;
  result: string | AdapterBlockHeader | AdapterWireBlockHeader | null;
}

function jsonRpcResponse(id: JsonRpcRequest["id"], answer: RoutedAnswer): object {
  if (answer.matched && answer.result != null) {
    return { jsonrpc: "2.0", id: id ?? 1, result: answer.result };
  }
  return {
    jsonrpc: "2.0",
    id: id ?? 1,
    error: { code: -32000, message: answer.matched ? "execution reverted" : "no harness answer" },
  };
}

/**
 * Install the adapter network boundary for one test.
 *
 * Unanswered requests resolve to HTTP 404 and are recorded: adapters see the
 * upstream failure they would see in production while `runAdapter` reports the
 * exact URL or calldata the table is missing.
 */
export function installAdapterNetwork(spec: AdapterNetworkSpec = {}): AdapterNetwork {
  const chainRpcs = buildChainRpcs();
  for (const [chainId, override] of Object.entries(spec.chains ?? {})) {
    const urls = typeof override === "string" ? [override] : override;
    const existing = chainRpcs.get(chainId);
    const registry = registryRpcEndpoints(existing);
    chainRpcs.set(chainId, {
      chainId,
      chainName: existing?.chainName ?? chainId,
      type: existing?.type ?? "evm",
      explorerUrl: existing?.explorerUrl ?? "https://explorer.example",
      ...existing,
      // The override replaces the chain's primary read URL and keeps the
      // remaining registry endpoints, so URL→chain attribution is unchanged.
      endpoints: [
        ...urls.map((url) => ({ url, operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" } as const)),
        ...registry.slice(1),
      ],
    });
  }
  const chainByRpcUrl: Record<string, string> = {};
  for (const config of chainRpcs.values()) {
    for (const endpoint of config.endpoints) {
      chainByRpcUrl[normalizeUrl(endpoint.url)] = config.chainId;
    }
  }

  const httpTable: Record<string, { responder: Responder<unknown>; contentType: string }> = {};
  for (const [url, responder] of Object.entries(spec.json ?? {})) {
    httpTable[normalizeUrl(url)] = { responder, contentType: "application/json" };
  }
  for (const [url, responder] of Object.entries(spec.html ?? {})) {
    httpTable[normalizeUrl(url)] = { responder, contentType: "text/html; charset=utf-8" };
  }
  const rpcEntries = compileRpcTable(spec.rpc ?? {});
  const codeTable: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.code ?? {})) {
    const parts = parseRpcKey(key);
    codeTable[`${parts.chain ?? ""}|${parts.contract ?? key.toLowerCase()}`] = value;
  }
  const multicallEnabled = spec.multicall !== false;
  const blockNumber = spec.block?.number ?? DEFAULT_BLOCK_NUMBER;
  const blockTimestamp = spec.block?.timestamp ?? DEFAULT_BLOCK_TIMESTAMP;
  const blockHash = spec.block?.hash ?? `0x${blockNumber.toString(16).padStart(64, "0")}`;

  const requests: AdapterNetworkRequest[] = [];
  const rpcCalls: AdapterRpcCall[] = [];
  const unmatched: string[] = [];

  /** Route lookup without recording: block-method anchors are not decoded contract reads. */
  async function peekRoute(call: AdapterRpcCall): Promise<RoutedAnswer> {
    const entry = rpcEntries.find((candidate) => matchesRpcEntry(candidate, call));
    if (!entry) return { matched: false, result: null };
    const raw = typeof entry.value === "function" ? await entry.value(call) : entry.value;
    if (raw == null) return { matched: true, result: null };
    if (typeof raw === "object") return { matched: true, result: raw };
    return { matched: true, result: encodeRpcWord(raw) };
  }

  async function resolveCall(call: AdapterRpcCall): Promise<RoutedAnswer> {
    rpcCalls.push(call);
    const answer = await peekRoute(call);
    if (!answer.matched) {
      unmatched.push(`${call.method} ${call.chain ?? call.url}:${call.contract}:${call.selector || call.data}`);
    }
    return answer;
  }

  function parseBlockSelector(param: unknown): AdapterRpcBlockSelector {
    if (typeof param === "string") return param;
    if (param === undefined) return "latest";
    if (typeof param === "object" && param !== null && !Array.isArray(param)) {
      const candidate = param as Record<string, unknown>;
      const keys = Object.keys(candidate);
      if (
        typeof candidate.blockHash === "string"
        && keys.every((key) => key === "blockHash" || key === "requireCanonical")
        && (!("requireCanonical" in candidate) || typeof candidate.requireCanonical === "boolean")
      ) {
        return {
          blockHash: candidate.blockHash,
          ...("requireCanonical" in candidate ? { requireCanonical: candidate.requireCanonical as boolean } : {}),
        };
      }
      if (typeof candidate.blockNumber === "string" && keys.length === 1) {
        return { blockNumber: candidate.blockNumber };
      }
    }
    return JSON.stringify(param) ?? String(param);
  }

  async function handleAddressRead(
    method: "eth_getStorageAt" | "eth_getBalance",
    url: string,
    chain: string | undefined,
    params: unknown[],
  ): Promise<RoutedAnswer> {
    const contract = String(params[0] ?? "").toLowerCase();
    const isStorage = method === "eth_getStorageAt";
    const data = isStorage ? String(params[1] ?? "").toLowerCase() : "";
    const block = parseBlockSelector(isStorage ? params[2] : params[1]);
    return resolveCall({
      chain,
      url,
      method,
      contract,
      selector: "",
      data,
      block,
      viaMulticall: false,
    });
  }

  async function handleEthCall(url: string, chain: string | undefined, params: unknown[]): Promise<RoutedAnswer> {
    const target = params[0] as { to?: string; data?: string } | undefined;
    const block = parseBlockSelector(params[1]);
    const contract = (target?.to ?? "").toLowerCase();
    const data = (target?.data ?? "").toLowerCase();
    if (multicallEnabled && contract === MULTICALL3_ADDRESS.toLowerCase() && data.startsWith(AGGREGATE3_SELECTOR)) {
      const decoded = decodeFunctionData({ abi: AGGREGATE3_ABI, data: data as `0x${string}` });
      const calls = decoded.args[0] as readonly { target: string; allowFailure: boolean; callData: string }[];
      const results: [boolean, `0x${string}`][] = [];
      for (const member of calls) {
        const memberData = member.callData.toLowerCase();
        const { result: value } = await resolveCall({
          chain,
          url,
          method: "eth_call",
          contract: member.target.toLowerCase(),
          selector: memberData.slice(0, 10),
          data: memberData,
          block,
          viaMulticall: true,
        });
        results.push(typeof value === "string" ? [true, value as `0x${string}`] : [false, "0x"]);
      }
      return {
        matched: true,
        result: encodeAbiParameters(
          [{ type: "tuple[]", components: [{ type: "bool" }, { type: "bytes" }] }],
          [results],
        ),
      };
    }
    return resolveCall({
      chain,
      url,
      method: "eth_call",
      contract,
      selector: data.slice(0, 10),
      data,
      block,
      viaMulticall: false,
    });
  }

  function blockHeaderAnswer(header: AdapterBlockHeader): RoutedAnswer {
    const number = header.number ?? blockNumber;
    const timestamp = header.timestamp ?? blockTimestamp;
    return {
      matched: true,
      result: {
        number: `0x${number.toString(16)}`,
        timestamp: `0x${timestamp.toString(16)}`,
        hash: header.hash ?? blockHash,
        parentHash: `0x${(number - 1).toString(16).padStart(64, "0")}`,
      },
    };
  }

  async function handleJsonRpc(url: string, payload: JsonRpcRequest): Promise<RoutedAnswer> {
    const chain = chainByRpcUrl[normalizeUrl(url)];
    const params = payload.params ?? [];
    switch (payload.method) {
      case "eth_call":
        return handleEthCall(url, chain, params);
      case "eth_getStorageAt":
      case "eth_getBalance":
        return handleAddressRead(payload.method, url, chain, params);
      case "eth_blockNumber": {
        const routed = await peekRoute({
          chain,
          url,
          method: payload.method,
          contract: "",
          selector: "",
          data: "",
          block: "latest",
          viaMulticall: false,
        });
        if (routed.matched && typeof routed.result === "string") {
          // Block numbers are quantities: re-encode the routed word minimally.
          return { matched: true, result: `0x${BigInt(routed.result).toString(16)}` };
        }
        return { matched: true, result: `0x${blockNumber.toString(16)}` };
      }
      case "eth_getBlockByNumber":
      case "eth_getBlockByHash": {
        const tag = typeof params[0] === "string" ? params[0].toLowerCase() : "";
        const routed = await peekRoute({
          chain,
          url,
          method: payload.method,
          contract: "",
          selector: "",
          data: tag,
          block: tag || "latest",
          viaMulticall: false,
        });
        if (routed.matched && routed.result === null) return routed;
        // Table routes answer partial headers; the wire shape (with parentHash)
        // is only built by blockHeaderAnswer itself.
        const routedHeader = routed.matched && routed.result !== null && typeof routed.result === "object"
          && !("parentHash" in routed.result)
          ? routed.result
          : {};
        // A routed header describes the requested tag: the numeric tag supplies
        // the number unless the route set it, while timestamp/hash gaps fall
        // back to the anchor.
        const tagNumber = /^0x[0-9a-f]+$/.test(tag) ? Number.parseInt(tag.slice(2), 16) : undefined;
        return blockHeaderAnswer({ ...(tagNumber != null ? { number: tagNumber } : {}), ...routedHeader });
      }
      case "eth_getCode": {
        const address = String(params[0] ?? "").toLowerCase();
        const code = codeTable[`${chain ?? ""}|${address}`] ?? codeTable[`|${address}`];
        if (code === undefined) {
          unmatched.push(`eth_getCode ${chain ?? url} ${address}`);
          return { matched: false, result: null };
        }
        return { matched: true, result: code };
      }
      default:
        unmatched.push(`${payload.method ?? "unknown-rpc"} ${url}`);
        return { matched: false, result: null };
    }
  }

  const fetchSpy = mockFetch([
    {
      match: () => true,
      respond: async (request: Request): Promise<Response> => {
        const url = normalizeUrl(request.url);
        requests.push({ url: request.url, method: request.method });
        if (request.method === "POST") {
          const raw = await request.clone().text();
          let parsed: unknown = null;
          if (raw.length > 0) {
            try { parsed = JSON.parse(raw); } catch { parsed = null; }
          }
          if (isEvmJsonRpcRequest(parsed)) {
            const answer = await handleJsonRpc(request.url, parsed);
            return Response.json(jsonRpcResponse(parsed.id, answer));
          }
          if (Array.isArray(parsed) && parsed.every(isEvmJsonRpcRequest)) {
            const results = [];
            for (const member of parsed) {
              const answer = await handleJsonRpc(request.url, member);
              results.push(jsonRpcResponse(member.id, answer));
            }
            return Response.json(results);
          }
        }
        const entry = httpTable[url];
        if (!entry) {
          unmatched.push(`${request.method} ${request.url}`);
          return new Response(JSON.stringify({ error: "no harness route" }), { status: 404 });
        }
        const value = typeof entry.responder === "function"
          ? await (entry.responder as (input: Request) => unknown)(request)
          : entry.responder;
        return toHttpResponse(value, entry.contentType);
      },
    },
  ]);

  return { fetchSpy, chainRpcs, requests, rpcCalls, unmatched };
}

export interface RunAdapterOptions {
  /** Installed for this run when the test has not installed one itself. */
  network?: AdapterNetworkSpec | AdapterNetwork;
  /** Shallow overrides on the coin resolved from the catalog. */
  coin?: Partial<StablecoinMeta>;
  /** Shallow overrides on the coin's real adapter config. */
  config?: Partial<LiveReservesConfig>;
  /** Shallow overrides on the real config's `params`. */
  params?: Record<string, unknown>;
  ctx?: Partial<AdapterContext>;
  nowSec?: number;
  signal?: AbortSignal;
  maxSourceAgeSec?: number;
  /** Skip the automatic output validation (drift tests asserting a throw). */
  validate?: false;
  /** Permit requests the network table does not answer. */
  allowUnmatched?: boolean;
}

/** Bind a catalog coin and observation clock while giving every run its own network. */
export function adapterFnFixture(
  fetch: AdapterFn,
  adapter: LiveReserveAdapterKey, coin: string | StablecoinMeta | (() => StablecoinMeta), nowSec?: number,
) {
  return (network: NonNullable<RunAdapterOptions["network"]>, options: Omit<RunAdapterOptions, "network"> = {}) =>
    runAdapterFn(fetch, adapter, typeof coin === "function" ? coin() : coin, { nowSec, ...options, network });
}

export interface AdapterRun {
  result: AdapterResult;
  report: ValidationResult;
  coin: StablecoinMeta;
  config: LiveReservesConfig;
  network: AdapterNetwork;
}

function isInstalledNetwork(value: AdapterNetworkSpec | AdapterNetwork): value is AdapterNetwork {
  return "fetchSpy" in value;
}

type CapAssetState = Parameters<typeof adaptCapVaultState>[0]["assets"][number];

export function makeCapAsset(overrides: Partial<CapAssetState> = {}): CapAssetState {
  return {
    address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    name: "USDC",
    risk: "low",
    decimals: 6,
    totalSupplied: 100,
    totalBorrowed: 0,
    available: 100,
    paused: false,
    pausedStatusUnavailable: false,
    ...overrides,
  };
}

type PorSupply = NonNullable<Parameters<typeof adaptChainlinkPorResponse>[2]>;

export function makePorSupply(overrides: Partial<PorSupply> = {}): PorSupply {
  return {
    contributions: [{
      chain: "ethereum",
      tokenAddress: "0x0000000000000000000000000000000000000001",
      raw: 1000_000000000000000000n,
      decimals: 18,
    }],
    omittedNonEvmChains: [],
    omittedNoRpcChains: [],
    omittedReadFailureChains: [],
    ...overrides,
  };
}

export function makePorCoin(overrides: Partial<StablecoinMeta> = {}): StablecoinMeta {
  return {
    id: "tusd-test",
    name: "TUSD Test",
    symbol: "TUSDT",
    flags: {
      backing: "rwa-backed",
      pegCurrency: "USD",
      governance: "centralized",
      yieldBearing: false,
      rwa: false,
      navToken: false,
    },
    ...overrides,
  };
}

// Mento Broker route fixture shared by the mento composition and redemption suites.
export const BROKER = "0x777a8255ca72412f0d706dc03c9d1987306b4cad";
export const BROKER_RESERVE = "0x9380fa34fd9e4fd14c06305fd7b6199089ed4eb9";
export const BROKER_ORACLE = "0xefb84935239dacdecf7c5ba76d8de40b077b7b33";
export const BROKER_BREAKER = "0x303ed1df62fa067659b586ebee8de0ece824ab39";
export const BROKER_FEED = "0x646bd504c3864ea5b8a6b6d25743721f61864a07";
export const BROKER_PRICING_MODULE = "0x0000000000000000000000000000000000000001";
const BROKER_USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const brokerUint = (value: bigint) => encodeAbiParameters(parseAbiParameters("uint256"), [value]);
const brokerBool = (value: boolean) => encodeAbiParameters(parseAbiParameters("bool"), [value]);
const brokerAddress = (value: string) => `0x${encodeAddress(value)}`;

export function brokerGuardFixture(exchangeId: string, self: string, output: string, capacityUsd: number, now: number): Record<string, AdapterRpcValue> {
  const manager = MENTO_BIPOOL_MANAGER_ADDRESS.toLowerCase();
  const table: Record<string, AdapterRpcValue> = {};
  const put = (contract: string, signature: string, value: AdapterRpcValue, suffix = "") => {
    table[`celo:${contract.toLowerCase()}:${toFunctionSelector(signature)}${suffix}`] = value;
  };
  const outDecimals = output.toLowerCase() === BROKER_USDM ? 18 : 6;
  put(manager, "broker()", brokerAddress(BROKER));
  put(manager, "sortedOracles()", brokerAddress(BROKER_ORACLE));
  put(manager, "breakerBox()", brokerAddress(BROKER_BREAKER));
  put(BROKER, "reserve()", brokerAddress(BROKER_RESERVE));
  put(BROKER, "isExchangeProvider(address)", brokerBool(true));
  put(self, "broker()", brokerAddress(BROKER));
  put(self, "decimals()", brokerUint(18n));
  put(output, "decimals()", brokerUint(BigInt(outDecimals)));
  put(BROKER_RESERVE, "isStableAsset(address)", brokerBool(true), encodeAddress(self));
  put(BROKER_RESERVE, "isStableAsset(address)", brokerBool(true), encodeAddress(output));
  put(BROKER_RESERVE, "isCollateralAsset(address)", brokerBool(false), encodeAddress(output));
  put(output, "isMinter(address)", brokerBool(true));
  put(BROKER_RESERVE, "isExchangeSpender(address)", brokerBool(true));
  put(output, "balanceOf(address)", brokerUint(BigInt(capacityUsd) * 10n ** BigInt(outDecimals)));
  put(BROKER_BREAKER, "getRateFeedTradingMode(address)", brokerUint(0n));
  put(BROKER_ORACLE, "medianTimestamp(address)", brokerUint(BigInt(now)));
  put(BROKER_ORACLE, "numRates(address)", brokerUint(1n));
  put(BROKER_ORACLE, "isOldestReportExpired(address)", encodeAbiParameters(parseAbiParameters("bool,address"), [false, BROKER_FEED]));
  for (const [token, limit] of [[self, capacityUsd], [output, 0]] as const) {
    const id = (BigInt(exchangeId) ^ BigInt(token)).toString(16).padStart(64, "0");
    put(BROKER, "tradingLimitsConfig(bytes32)", encodeAbiParameters(parseAbiParameters("uint32,uint32,int48,int48,int48,uint8"),
      [0, 0, 0, 0, limit, limit > 0 ? 4 : 0]), id);
    put(BROKER, "tradingLimitsState(bytes32)", encodeAbiParameters(parseAbiParameters("uint32,uint32,int48,int48,int48"),
      [0, 0, 0, 0, 0]), id);
  }
  put(BROKER, "getAmountOut(address,bytes32,address,address,uint256)", ({ data }) => brokerUint(BigInt(`0x${data.slice(-64)}`) / 10n ** BigInt(18 - outDecimals)));
  put(BROKER, "getAmountIn(address,bytes32,address,address,uint256)", ({ data }) => brokerUint(BigInt(`0x${data.slice(-64)}`) * 10n ** BigInt(18 - outDecimals)));
  return table;
}

export async function brokerFixtureResponse(table: Record<string, AdapterRpcValue>, contract: string, data: string): Promise<`0x${string}` | null> {
  const value = table[`celo:${contract.toLowerCase()}:${data}`] ?? table[`celo:${contract.toLowerCase()}:${data.slice(0, 10)}`];
  const call: AdapterRpcCall = { chain: "celo", url: "https://rpc.example", method: "eth_call", contract, data, selector: data.slice(0, 10), block: "0x7b", viaMulticall: true };
  const result = typeof value === "function" ? await value(call) : value;
  return typeof result === "string" ? result as `0x${string}` : null;
}

export function brokerInventoryCalls(calls: readonly AdapterRpcCall[]): string[] {
  return calls.filter(({ contract, selector }) => contract.toLowerCase() === MENTO_BIPOOL_MANAGER_ADDRESS.toLowerCase()
    && ["0xdc162e36", "0x278488a4"].includes(selector)).map(({ data }) => data);
}

/** Load one authored coin and its domain sidecars, including suspended configs. */
export function loadAdapterCoinFixture(adapterKey: LiveReserveAdapterKey, coinId: string) {
  if (!/^[a-z0-9-]+$/.test(coinId)) throw new Error(`Invalid adapter coin id: ${coinId}`);
  const root = resolve(import.meta.dirname, "../../../../../shared/data/stablecoins");
  const source = JSON.parse(readFileSync(resolve(root, "coins", `${coinId}.json`), "utf8"));
  for (const domain of STABLECOIN_SOURCE_DOMAIN_VALUES) {
    const path = resolve(root, "domains", domain, `${coinId}.json`);
    if (existsSync(path)) Object.assign(source, JSON.parse(readFileSync(path, "utf8")));
  }
  const coin = StablecoinMetaAssetSchema.parse(source);
  if (coin.id !== coinId || coin.liveReservesConfig?.adapter !== adapterKey) {
    throw new Error(`runAdapter: ${adapterKey} has no catalog coin "${coinId}"`);
  }
  return { coin, config: coin.liveReservesConfig };
}

/** Validation uses the shared policy. Only fetch tests supply an implementation. */
export function adapterDefinition(
  key: LiveReserveAdapterKey,
  fetch: AdapterFn = async () => { throw new Error(`Missing test fetcher for ${key}`); },
): ReserveAdapterDefinition {
  return { ...LIVE_RESERVE_ADAPTER_DEFINITIONS[key], key, fetch };
}

export function runAdapterFn(
  fetch: AdapterFn,
  adapterKey: LiveReserveAdapterKey,
  coinRef: string | StablecoinMeta,
  options: RunAdapterOptions = {},
): Promise<AdapterRun> {
  return runAdapterWithDefinition(adapterDefinition(adapterKey, fetch), coinRef, options);
}

export async function runAdapterWithDefinition(
  adapter: ReserveAdapterDefinition,
  coinRef: string | StablecoinMeta,
  options: RunAdapterOptions,
): Promise<AdapterRun> {
  const adapterKey = adapter.key;
  const resolved = typeof coinRef === "object" && coinRef !== null
    ? { coin: coinRef, config: coinRef.liveReservesConfig }
    : loadAdapterCoinFixture(adapterKey, coinRef);
  if (!resolved.config) throw new Error(`runAdapter: coin ${resolved.coin.id} has no liveReservesConfig`);

  const coin = options.coin ? { ...resolved.coin, ...options.coin } : resolved.coin;
  const config: LiveReservesConfig = {
    ...resolved.config,
    ...options.config,
    ...(options.params
      ? { params: { ...(resolved.config.params ?? {}), ...options.params } as LiveReservesConfig["params"] }
      : {}),
  };

  const network = options.network
    ? (isInstalledNetwork(options.network) ? options.network : installAdapterNetwork(options.network))
    : installAdapterNetwork();

  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const ctx: AdapterContext = {
    chainRpcs: network.chainRpcs,
    requestCache: new Map<string, Promise<unknown>>(),
    nowSec,
    abortSignal: signal,
    ...options.ctx,
  };

  let result: AdapterResult;
  try {
    result = await adapter.fetch(coin, config, signal, ctx);
  } catch (error) {
    if (!options.allowUnmatched && network.unmatched.length > 0) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${adapterKey} failed with unanswered requests:\n  ${network.unmatched.join("\n  ")}\nadapter error: ${message}`,
      );
    }
    throw error;
  } finally {
    // Promise.all can reject while sibling reads are still queued or retrying;
    // without this they reach the next test's fetch mock, or the real network.
    controller.abort();
  }
  if (!options.allowUnmatched && network.unmatched.length > 0) {
    throw new Error(
      `${adapterKey} left requests unanswered by the network table:\n  ${network.unmatched.join("\n  ")}`,
    );
  }

  const report = validateAdapterOutput(result, {
    adapter,
    now: nowSec,
    subjectId: coin.id,
    ...(options.maxSourceAgeSec == null ? {} : { maxSourceAgeSec: options.maxSourceAgeSec }),
  });
  if (options.validate !== false) {
    expect(
      report.valid,
      `validateAdapterOutput rejected ${adapterKey}: ${report.warnings
        .filter((warning) => warning.effect === "fatal")
        .map((warning) => `${warning.code} — ${warning.message}`)
        .join("; ")}`,
    ).toBe(true);
  }
  return { result, report, coin, config, network };
}

/**
 * Run one adapter call whose failure path waits out retry backoff or a
 * per-request timeout. Fake timers change only the clock: the adapter, its real
 * retry policy and every assertion run unchanged, and no test sleeps.
 */
export async function runAdapterWithFakeTimers<T>(run: () => Promise<T>, advanceMs = 30_000): Promise<T> {
  vi.useFakeTimers();
  try {
    const state = { settled: false };
    const outcome = run().then(
      (value) => {
        state.settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        state.settled = true;
        return { ok: false as const, error };
      },
    );
    const stepMs = 500;
    let remainingMs = advanceMs;
    while (!state.settled && remainingMs > 0) {
      const slice = Math.min(stepMs, remainingMs);
      await vi.advanceTimersByTimeAsync(slice);
      remainingMs -= slice;
    }
    const settled = await outcome;
    if (!settled.ok) throw settled.error;
    return settled.value;
  } finally {
    vi.useRealTimers();
  }
}

/** Evaluate a same-run snapshot using its real catalog config and adapter class. */
export function evaluateAdapterSnapshotAdmission(run: AdapterRun, nowSec: number) {
  const adapter = adapterDefinition(run.config.adapter);
  const warnings = run.result.warnings ?? [];
  return evaluateLiveReserveAdmission({
    stablecoinId: run.coin.id,
    source: run.config.adapter,
    slices: run.result.slices,
    fetchedAt: nowSec,
    metadata: run.result.metadata ?? {},
    warnings,
    warningCount: warnings.length,
    adapterSourceModel: adapter.sourceModel,
    adapterEvidenceClass: adapter.evidenceClass,
    configFingerprint: computeLiveReserveConfigFingerprint(run.config),
  }, { lastSuccessAt: nowSec, lastSuccessAttemptId: null }, { liveReservesConfig: run.config }, nowSec);
}
