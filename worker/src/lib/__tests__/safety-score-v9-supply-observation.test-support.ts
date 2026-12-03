import { afterEach, beforeEach, vi } from "vitest";
import type { V9DeploymentSupplyCensusRow } from "@shared/types/safety-score-v9-deployment-supply-census";
import type { ChainRpcConfig } from "../chain-registry";
import type {
  DeploymentSupplyCensusEvmCensus,
  DeploymentSupplyCensusReadTarget,
  DeploymentSupplyCensusReferencePrice,
} from "../safety-score-v9/deployment-supply-census-evm";
import { makeChainRpcs } from "../../test-helpers/chain-rpc-fixtures.test-support";

export interface RecordedCensusGeneration {
  clockSec: number;
  chainIds: string[];
  aggregateSupplyUsd: number;
  chainSupplyUsdByChainId: Record<string, number>;
  referencePrices: Record<string, DeploymentSupplyCensusReferencePrice>;
  targets: DeploymentSupplyCensusReadTarget[];
  exchanges: { request: string; method: string; params: unknown[]; url: string; status: number; body: string }[];
  census: DeploymentSupplyCensusEvmCensus;
}

export interface CensusShareBoundaryRows {
  policy: { documentationImmaterialSharePct: number };
  thresholdShare: number;
  documents: V9DeploymentSupplyCensusRow;
  required: V9DeploymentSupplyCensusRow;
}

export function uint256(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

export function addressWord(address: string): `0x${string}` {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

export function chainRpcs(chainIds: readonly string[] = ["ethereum"]): Map<string, ChainRpcConfig> {
  return makeChainRpcs(chainIds);
}

export function installSupplyObservationClock(clockSec: number): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clockSec * 1_000);
  });
  afterEach(() => vi.useRealTimers());
}
