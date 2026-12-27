import type { ChainRpcConfig } from "../chain-registry";
import type { AdapterIoLimiter } from "./concurrency";

/**
 * Runtime context read by the reserve-observation foundation. The cron
 * `AdapterContext` satisfies it structurally, so adapters pass their context through unchanged.
 */
export interface ReserveObservationContext {
  chainRpcs?: Map<string, ChainRpcConfig>;
  observedBlock?: { chain: string; number: number; timestamp: number; blockHash?: `0x${string}` };
  ioLimiter?: AdapterIoLimiter;
  abortSignal?: AbortSignal;
}

/** A required redemption read failed without any observed route impairment. */
export class RedemptionReadUnavailableError extends Error {}
