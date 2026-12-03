import type { EconomicSupplyObservation, ReviewedEconomicSupplyPlan } from "@shared/types/safety-score-v9-supply-attribution";

export function pendingRejection(reason: string) {
  return { status: "rejected", reason } as const;
}

export function pendingAmount(amount: string) {
  return { status: "accepted", amount } as const;
}

export function prefixProgress<T extends object>(details: T) {
  return { persisted: true, authenticatedCursorAdvanced: true, incompleteBootstrap: true, ...details };
}

export function pendingWriteOptions<T>(controller: AbortController, onDiagnostic: T) {
  return { db: {} as D1Database, signal: controller.signal, onDiagnostic };
}

type Plan = ReviewedEconomicSupplyPlan;

export function pendingSupplyPlan(
  terms: Pick<Plan, "assetId" | "reviewedAtSec" | "expiresAtSec" | "evidenceUrls" | "economicScope" | "deployments" | "escrows">,
  accounting: Pick<Plan, "accountingFamily" | "commonClaimUnit" | "liabilityInFlightSource">,
): Plan {
  return {
    reviewer: "reviewer", sourceId: "reference", exhaustive: true, inFlightTreatment: "observed-reconciled",
    excludedRegistryDeploymentKeys: [], exclusions: [], conversionSources: [], referencePriceSource: null,
    ...terms, ...accounting,
  };
}

export function pendingDeployment(chainId: string, address: string, decimals: number, claimUnit: string, routeId: string | null) {
  return {
    deploymentKey: `${chainId}:${address}`, chainId, address, decimals, claimUnit, routeId,
    holdingKind: "contract", amountBasis: "fixed-token-units", read: { kind: "evm-total-supply", safeBlockLag: 2 },
    conversionSourceId: null,
  } satisfies Plan["deployments"][number];
}

export function holdingObservation(
  pin: { number: number; timestamp: number; hash: string },
  deploymentKey: string,
  amount: string,
  responseSha256: string,
  id = deploymentKey,
): EconomicSupplyObservation {
  return { id, deploymentKey, amount, responseSha256, observedAtSec: pin.timestamp, anchor: String(pin.number), anchorHash: pin.hash };
}
