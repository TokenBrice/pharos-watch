import type { RedemptionHoldLimits } from "../../lib/redemption-backstop/reserve-reading";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveAdapterMetadata } from "@shared/types/live-reserve-core";
import type {
  LiveReserveAdapterKey,
  LiveReserveSnapshotMetadata,
  LiveReserveWarning,
  LiveReservesConfig,
} from "@shared/types/live-reserves";
import type { AdapterContext } from "../../lib/live-reserves/types";

export type { AdapterContext };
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
  LiveReserveAdapterMetadata,
  "sourceModel" | "evidenceClass" | "sharedSourceMode" | "redemptionTelemetry" | "validation"
> & {
  key: LiveReserveAdapterKey;
  fetch: AdapterFn;
  fallbackInputRole?: "corroboration";
};
