import { PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { throwIfAborted } from "../abort";
import { fetchEvmBlockHeader, type EvmBlockHeader, type EvmRpcOptions } from "../evm-rpc";
import type { SafetyScoreV9TransferMaterialityObservation } from "./transfer-materiality";

const UNSIGNED_UINT256_RE = /^(0|[1-9]\d{0,77})$/;
const POSITIVE_BLOCK_RE = /^[1-9]\d{0,19}$/;
const HEX_HASH_64_RE = /^0x[0-9a-f]{64}$/;

export function isAttributionClockCurrent(
  clockSec: number,
  observedAtSec: number,
  maxAgeSec: number,
): boolean {
  return (
    Number.isSafeInteger(observedAtSec) &&
    observedAtSec > 0 &&
    observedAtSec <= clockSec &&
    clockSec - observedAtSec <= maxAgeSec
  );
}

export function hasAttributionClockSkew(clocks: readonly number[], maxSkewSec: number): boolean {
  return clocks.length > 0 && Math.max(...clocks) - Math.min(...clocks) > maxSkewSec;
}

export function isValidUint256String(value: unknown): value is string {
  return typeof value === "string" && UNSIGNED_UINT256_RE.test(value) && BigInt(value) < (1n << 256n);
}

function isValidPositiveBlockNumberString(value: unknown): value is string {
  return typeof value === "string" && POSITIVE_BLOCK_RE.test(value);
}

export function isValidEvmBlockHash(value: unknown): value is string {
  return typeof value === "string" && HEX_HASH_64_RE.test(value);
}

export function resolveAttributionEvmRpcUrl(
  chain: string,
  overrides?: Readonly<Record<string, string>>,
): string | undefined {
  if (overrides && Object.hasOwn(overrides, chain)) return overrides[chain];
  if (chain === "hyperevm") return HYPEREVM_HISTORY_RPC_URL;
  return PUBLIC_RPC_URLS[chain] ?? (SUPPLY_RPC_DEFAULTS as Readonly<Record<string, { rpcUrl: string }>>)[chain]?.rpcUrl;
}

export async function verifyAttributionBlockPinUnchanged(
  chain: string,
  blockNumber: number,
  pin: Pick<EvmBlockHeader, "hash" | "timestamp">,
  options: EvmRpcOptions,
): Promise<boolean> {
  const check = await fetchEvmBlockHeader(chain, blockNumber, options);
  return (
    check !== null &&
    check.number === blockNumber &&
    check.hash === pin.hash &&
    check.timestamp === pin.timestamp
  );
}

export async function runBoundedAttributionProbe<T>(input: {
  chain: string;
  url: string;
  signal: AbortSignal;
  timeoutMs: number;
  sources?: string[];
  blockers: Set<string>;
  read: (childSignal: AbortSignal) => Promise<T | null>;
}): Promise<T | null> {
  throwIfAborted(input.signal);
  if (input.sources && !input.sources.includes(input.url)) input.sources.push(input.url);
  const timeout = createTimeoutSignal({
    parentSignal: input.signal,
    timeoutMs: input.timeoutMs,
    timeoutReason: "probe-timeout",
  });
  try {
    const result = await input.read(timeout.signal);
    throwIfAborted(input.signal);
    if (result === null) input.blockers.add(`${input.chain}-pin-or-identity-unverified`);
    return result;
  } catch {
    throwIfAborted(input.signal);
    input.blockers.add(`${input.chain}-${timeout.isTimedOut() ? "timeout" : "read-failed"}`);
    return null;
  } finally {
    timeout.dispose();
  }
}

export type AttributionObservationIssue =
  | "missing"
  | "duplicate"
  | "rejected"
  | "invalid-quantity"
  | "invalid-block"
  | "invalid-decimals"
  | "invalid-block-hash"
  | "invalid-clock"
  | "future"
  | "stale";

export function validateAttributionObservation(input: {
  rows: readonly SafetyScoreV9TransferMaterialityObservation[];
  decimals: number | null;
  requireEvmBlockHash: boolean;
  requireSafeBlockNumber?: boolean;
  clockSec: number;
  maxAgeSec: number;
}): { issue: AttributionObservationIssue | null; row: SafetyScoreV9TransferMaterialityObservation | null } {
  if (input.rows.length === 0) return { issue: "missing", row: null };
  if (input.rows.length > 1) return { issue: "duplicate", row: null };
  const row = input.rows[0]!;
  if (row.status !== "accepted") return { issue: "rejected", row };
  if (row.observedAtSec === null || !Number.isSafeInteger(row.observedAtSec) || row.observedAtSec < 0) {
    return { issue: "invalid-clock", row };
  }
  if (!isValidUint256String(row.rawTokenUnits)) return { issue: "invalid-quantity", row };
  if (
    !isValidPositiveBlockNumberString(row.blockNumber) ||
    (input.requireSafeBlockNumber && !Number.isSafeInteger(Number(row.blockNumber)))
  ) {
    return { issue: "invalid-block", row };
  }
  if (input.decimals === null || row.decimals !== input.decimals) return { issue: "invalid-decimals", row };
  if (input.requireEvmBlockHash && !isValidEvmBlockHash(row.blockHash)) {
    return { issue: "invalid-block-hash", row };
  }
  if (row.observedAtSec > input.clockSec) return { issue: "future", row };
  if (input.clockSec - row.observedAtSec > input.maxAgeSec) return { issue: "stale", row };
  return { issue: null, row };
}
