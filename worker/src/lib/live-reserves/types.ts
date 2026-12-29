import type { RedemptionHoldLimits } from "../redemption-backstop/reserve-reading";
import type { ChainRpcConfig } from "../chain-registry";
import type { DwellirNativeCapability } from "../dwellir-native";
import type { AdapterIoLimiter } from "../reserve-observation/concurrency";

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

/** Private checkpoint evidence; counts exclude matched feed acknowledgements. */
export interface LiveReserveCohortGrading {
  itemsDone: number;
  complete: boolean;
  synced: number;
  failed: number;
  persistenceFailed: number;
  circuitSkipped: number;
  attemptedCoins: number;
}
