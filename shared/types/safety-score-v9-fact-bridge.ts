import { z } from "zod";
import { CanonicalKeySchema } from "./safety-schema-primitives";
import { DeploymentIdSchema } from "./stablecoin-meta-primitives";
import { canonicalArrayBy } from "./safety-score-v9-fact-primitives";
import {
  CanonicalStringArraySchema,
  CanonicalTextSchema,
  FractionSchema,
  V9BridgeSupplyRouteV2Schema,
} from "./safety-score-v9-fact-input-primitives";

/**
 * ODR-D5a: a selected supply row the producer cannot show joined to one proven
 * bridge control. Only rows the evaluator's completeness proof can actually
 * fail on are recorded — the tolerated sub-threshold branches (RULED D-J pool,
 * sub-material unmatched dust) are omitted, so this stays empty for a clean
 * asset and names the residue for a carrier. Diagnostic only: nothing here
 * reaches a score, a reason, or a cap.
 */
const V9BridgeSupplyRouteJoinV1Schema = z
  .object({
    deploymentRouteKey: CanonicalTextSchema,
    reviewState: V9BridgeSupplyRouteV2Schema.shape.reviewState,
    reviewedRouteKind: V9BridgeSupplyRouteV2Schema.shape.reviewedRouteKind.unwrap().nullable(),
    supplyShare: FractionSchema,
    joinedControlKeys: CanonicalStringArraySchema,
    /** Null when the row joins no single control to describe. */
    joinedControlSemanticsResolved: z.boolean().nullable(),
    joinedControlSupplyShare: FractionSchema.nullable(),
  })
  .strict();
export type V9BridgeSupplyRouteJoinV1 = z.infer<typeof V9BridgeSupplyRouteJoinV1Schema>;

/**
 * One v10.38 deployment supply census outcome (PLAN §4.6 Interfaces). A packet
 * rejection carries C4's `census-rejected:<reason>`; a share the consumer
 * refused to set carries `deployment-supply-share-requires-reviewed-escrow`
 * (OP-R0 S-15: the datum stays required, the bound is not itself a rejection).
 */
const V9DeploymentSupplyCensusDiagnosticV1Schema = z
  .object({
    /** The deployment the outcome names; null for an asset-level outcome. */
    deploymentRouteKey: CanonicalTextSchema.nullable(),
    code: CanonicalTextSchema,
  })
  .strict();

const V9LaneIncidentClosureFailureSchema = z.discriminatedUnion("code", [z.object({
  deploymentRouteKey: DeploymentIdSchema,
  providerKey: CanonicalKeySchema,
  code: z.literal("provider-incident-disclosures-unreadable"),
  foreignAssetIds: CanonicalStringArraySchema,
}).strict(), z.object({
  deploymentRouteKey: DeploymentIdSchema,
  providerKey: CanonicalKeySchema,
  code: z.literal("provider-incident-review-unavailable"),
}).strict(), z.object({
  deploymentRouteKey: DeploymentIdSchema,
  code: z.literal("contributor-provider-identity-unresolved"),
}).strict()]);
export type V9LaneIncidentClosureFailure = z.output<typeof V9LaneIncidentClosureFailureSchema>;

export const V9BridgeJoinDiagnosticsV1Schema = z
  .object({
    profileRouteCount: z.number().int().nonnegative(),
    canonicalSupplyRowCount: z.number().int().nonnegative(),
    unmatchedRowIdentities: CanonicalStringArraySchema,
    reviewedNativeCoverage: z
      .object({
        reviewedRowCount: z.number().int().nonnegative(),
        canonicalSupplyRowCount: z.number().int().nonnegative(),
        supplyShare: FractionSchema,
        complete: z.boolean(),
      })
      .strict(),
    bridgeClaimControls: CanonicalStringArraySchema,
    applicabilityBranch: z.enum(["native-only-not-applicable", "applicable"]),
    // Retained facts predate this field; an absent list is "not recorded",
    // which is why it defaults to empty rather than being required.
    unprovenRouteJoins: canonicalArrayBy(
      V9BridgeSupplyRouteJoinV1Schema,
      (row) => row.deploymentRouteKey,
    ).default([]),
    // v10.38 census admission band. Optional, never defaulted: retained
    // diagnostics that never recorded a census must keep their exact bytes and
    // digests (OP-R0 S-18). Absent = not recorded, not "no rejections".
    deploymentSupplyCensus: canonicalArrayBy(
      V9DeploymentSupplyCensusDiagnosticV1Schema,
      (row) => `${row.deploymentRouteKey ?? "*"}:${row.code}`,
    ).optional(),
    // Absent unless required provider identity or disclosure evidence blocked a lane.
    incidentClosureFailures: canonicalArrayBy(
      V9LaneIncidentClosureFailureSchema,
      (row) => `${row.deploymentRouteKey}:${"providerKey" in row ? row.providerKey : ""}`,
    ).optional(),
  })
  .strict();
export type V9BridgeJoinDiagnosticsV1 = z.infer<typeof V9BridgeJoinDiagnosticsV1Schema>;
export type V9DeploymentSupplyCensusDiagnosticV1 = z.infer<
  typeof V9DeploymentSupplyCensusDiagnosticV1Schema
>;
