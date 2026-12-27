import type { RedemptionHoldLimits } from "../../lib/redemption-backstop/reserve-reading";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveAdapterDescriptor } from "@shared/types/live-reserve-adapter-declarations";
import type {
  LiveReserveAdapterKey,
  LiveReserveSnapshotMetadata,
  LiveReserveWarning,
  LiveReservesConfig,
} from "@shared/types/live-reserves";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import type { AdapterIoLimiter } from "../../lib/reserve-observation/concurrency";

/** Context passed from the cron to adapters that need worker infrastructure. */
export interface AdapterContext {
  db?: D1Database;
  etherscanApiKey?: string;
  alchemyApiKey?: string;
  trongridApiKey?: string;
  m0ApiKey?: string;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  nowSec?: number;
  observedBlock?: { chain: string; number: number; timestamp: number; blockHash?: `0x${string}` };
  requestCache?: Map<string, Promise<unknown>>;
  /** Request helper observes retained and pending hits explicitly; never infer from Map operations. */
  onRequestCache?: (event: { key: string; hit: boolean; promise: Promise<unknown> }) => void;
  ioLimiter?: AdapterIoLimiter;
  abortSignal?: AbortSignal;
  /** Absolute outer attempt/run deadline; optional phases must finish before it. */
  attemptDeadlineMs?: number;
  /** Retains non-blocking diagnostic side-effects (e.g. cooldown persistence) through invocation shutdown. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Records measured hold vetoes or ceilings before later phases so an attempt timeout cannot discard them. */
  recordRedemptionHoldConstraint?: (constraint: { blocked?: boolean; limits?: RedemptionHoldLimits }) => void;
}

export { RedemptionReadUnavailableError } from "../../lib/reserve-observation/types";

/** A failed book read must not erase a sibling probe's observed veto. */
export class RedemptionHoldBlockedError extends Error {}

/** A failed book read must not erase the ceiling or fee a sibling probe measured. */
export class RedemptionHoldLimitedError extends Error {
  constructor(message: string, readonly limits: RedemptionHoldLimits, options?: ErrorOptions) {
    super(message, options);
  }
}

export interface AdapterResult {
  /** An observed contradiction survived a partially unreadable redemption probe. */
  redemptionHoldBlocked?: boolean;
  /** Non-executable partial measurements, never promoted to fresh capacity. */
  redemptionHoldLimits?: RedemptionHoldLimits;
  slices: ReserveSlice[];
  warnings?: LiveReserveWarning[];
  metadata?: LiveReserveSnapshotMetadata;
}

export type AdapterFn = (
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
) => Promise<AdapterResult>;

/**
 * Projection of the shared declaration plus the Worker-only fetch function.
 * Projecting rather than re-declaring keeps fields such as
 * `redemptionTelemetry.capacityParamsGated` visible to the Worker as soon as
 * the declaration gains them.
 */
export type ReserveAdapterDefinition = Pick<
  LiveReserveAdapterDescriptor,
  "sourceModel" | "evidenceClass" | "sharedSourceMode" | "redemptionTelemetry" | "validation"
> & {
  key: LiveReserveAdapterKey;
  fetch: AdapterFn;
  fallbackInputRole?: "corroboration";
};
