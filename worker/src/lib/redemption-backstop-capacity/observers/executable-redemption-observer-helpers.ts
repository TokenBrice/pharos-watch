import type { Abi } from "abitype";
import { normalizeEvmAddress } from "../../reserve-observation/evm";
import { abiObservation, type AnyEvmObservationField, type EvmCodeIdentity } from "../../reserve-observation/evm-observation-plan";
import { fail, type ExecutableRedemptionObservation } from "./executable-redemption-read-client";

type Hex = `0x${string}`;
export interface ProxyIdentity extends EvmCodeIdentity {
  address: Hex;
  codeHash: Hex;
  implementationAddress: Hex;
  implementationCodeHash: Hex;
}

export interface DirectIdentity extends EvmCodeIdentity {
  address: Hex;
  codeHash: Hex;
}
export function fixedPointFeeBpsCeil(rawFee: bigint, scale: bigint, coinId: string): number {
  if (rawFee < 0n || rawFee > scale) fail(coinId, "fee is outside the supported 0-100% range");
  const bps = (rawFee * 10_000n + scale - 1n) / scale;
  if (bps > 10_000n) fail(coinId, "fee bps exceeds 100%");
  return Number(bps);
}

export function verifyExpectedAddress(coinId: string, label: string, expected: string) {
  return (value: unknown): null => {
    const normalized = typeof value === "string" ? normalizeEvmAddress(value) : null;
    if (!normalized) fail(coinId, `${label} returned an invalid address`);
    if (normalized !== expected) fail(coinId, "live route dependency identity drift");
    return null;
  };
}
type AbiFieldOptions = {
  args?: readonly unknown[];
  verify?: (value: unknown) => string | null;
};

export function abiField(
  label: string,
  contract: string,
  abi: Abi,
  functionName: string,
  options: AbiFieldOptions = {},
): AnyEvmObservationField {
  return abiObservation({
    label,
    contract,
    abi,
    functionName,
    ...options,
  });
}

export function observerFields(abi: Abi) {
  return (label: string, contract: string, functionName: string, args?: readonly unknown[]) =>
    abiObservation({ label, contract, abi, functionName, args });
}

type NativeCapacity = Pick<ExecutableRedemptionObservation,
  "capacityRaw" | "capacityState" | "capacityKind" | "freshnessKind" | "routeStatusSource" | "routeStatus" | "settlementBoundUnproven"
>;

const ONCHAIN_BOUND = {
  capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain", routeStatusSource: "onchain",
} as const;

/** Operator queues do not prove throughput for new requests. Only a route
 * that explicitly measures closure may treat the placeholder as a zero. */
export function queueCapacity(open: boolean, pausedState: "unquantified" | "closed"): NativeCapacity {
  const closed = !open && pausedState === "closed";
  return {
    ...ONCHAIN_BOUND,
    routeStatus: open ? "open" : "paused",
    capacityRaw: 0n,
    capacityState: closed ? "closed" : "unquantified",
    ...(!closed ? { settlementBoundUnproven: true as const } : {}),
  };
}

export function boundedVaultCapacity({ available, totalAssets, paused, healthy, emptyState }: {
  available: bigint;
  totalAssets: bigint;
  paused: boolean;
  healthy: boolean;
  emptyState: "closed" | "measured";
}): NativeCapacity {
  const bound = available > totalAssets ? totalAssets : available;
  const open = !paused && healthy && bound > 0n;
  return {
    ...ONCHAIN_BOUND,
    routeStatus: open ? "open" : paused ? "paused" : "degraded",
    capacityRaw: open ? bound : 0n,
    capacityState: open ? "measured" : paused || !healthy ? "closed" : emptyState,
  };
}

/** Call only after the route-specific preview and rounding checks. */
export function guardedPreviewCapacity(
  adverse: string | null | undefined,
  payout: bigint,
  openReason: string,
): NativeCapacity & Pick<ExecutableRedemptionObservation, "routeStatusReason"> {
  return {
    ...ONCHAIN_BOUND,
    routeStatus: adverse ? "paused" : "open",
    routeStatusReason: adverse ?? openReason,
    capacityRaw: adverse ? 0n : payout,
    capacityState: adverse ? "closed" : "measured",
  };
}
