import { z } from "zod";
import { issue } from "./safety-schema-primitives";
import { ReserveIntermediarySchema } from "./reserves";
import {
  DependencyTypeSchema,
  defaultV9DependencyEconomicRole,
  V9DependencyEconomicRoleSchema,
} from "./dependency-types";
import { V9FactStatusV2Schema, canonicalArrayBy } from "./safety-score-v9-fact-primitives";
import {
  CanonicalFailureDomainsSchema,
  CanonicalStringArraySchema,
  CanonicalTextSchema,
  FractionSchema,
  PositiveFractionSchema,
} from "./safety-score-v9-fact-input-primitives";

export const V9DependencyEdgeInputSchema = z.object({
  upstreamAssetId: CanonicalTextSchema,
  dependencyType: DependencyTypeSchema,
  weight: PositiveFractionSchema,
  failureDomains: CanonicalFailureDomainsSchema,
  intermediary: ReserveIntermediarySchema.optional(),
});

export function validateV9DependencyRole(
  edge: z.infer<typeof V9DependencyEdgeInputSchema> & { economicRole?: z.infer<typeof V9DependencyEconomicRoleSchema> },
  ctx: z.RefinementCtx,
  basketTypeMessage = "Basket exposures must be collateral dependencies",
): void {
  const role = edge.economicRole ?? defaultV9DependencyEconomicRole(edge.dependencyType);
  if (role === "serial-claim" && edge.dependencyType === "collateral") {
    issue(ctx, ["dependencyType"], "Serial claims cannot be collateral edges");
  } else if (role === "basket-exposure" && edge.dependencyType !== "collateral") {
    issue(ctx, ["dependencyType"], basketTypeMessage);
  } else if (role !== "serial-claim" && role !== "basket-exposure" && edge.dependencyType === "wrapper") {
    issue(ctx, ["dependencyType"], "Wrapper edges must be serial claims");
  }
  if (role !== "serial-claim" && role !== "basket-exposure" && edge.failureDomains.length === 0) {
    issue(ctx, ["failureDomains"], "Role dependencies require a failure domain");
  }
}

const V9EffectiveDependencyEdgeBaseSchema = z.object({
  edgeKey: CanonicalTextSchema,
  upstreamAssetId: V9DependencyEdgeInputSchema.shape.upstreamAssetId,
  dependencyType: V9DependencyEdgeInputSchema.shape.dependencyType,
  weight: V9DependencyEdgeInputSchema.shape.weight,
  evidenceRefIds: CanonicalStringArraySchema,
  failureDomains: V9DependencyEdgeInputSchema.shape.failureDomains,
  intermediary: V9DependencyEdgeInputSchema.shape.intermediary,
});

const V9DependencyRejectionReasonsSchema = z.array(z.object({
  sliceIndex: z.number().int().min(-1),
  reason: z.enum(["no-match", "expired", "non-link", "coinId-without-depType", "manual-collateral-not-in-reserves", "reviewed-dependency-type-conflict", "reviewed-dependency-identity-conflict"]),
  manualDependencyIndex: z.number().int().nonnegative().optional(),
  upstreamAssetId: z.string().min(1).optional(),
  reviewedUpstreamAssetId: z.string().min(1).optional(),
  share: z.number().finite().min(0).max(1).optional(),
}).strict());

export const V9EffectiveDependenciesInputFields = {
  source: z.enum(["live-reserve", "live-unmapped", "curated-reserve", "manual", "none", "variant"]),
  baseSource: z.enum(["live-reserve", "live-unmapped", "curated-reserve", "manual", "none"]),
  dependencyFromLive: z.boolean(),
  mappedLiveReserveWeight: FractionSchema.nullable(),
  fallbackReason: z
    .enum(["live-unmapped-to-curated-reserve", "live-unmapped-to-manual", "live-cycle-to-curated"])
    .nullable(),
  rejectionReasons: V9DependencyRejectionReasonsSchema.optional(),
  diagnostics: z
    .object({
      graphState: z.enum(["valid", "cycle", "invalid", "unresolved"]),
      issueCodes: CanonicalStringArraySchema,
      sccMemberAssetIds: CanonicalStringArraySchema,
    })
    .strict(),
};

const V9EffectiveDependenciesBaseFields = {
  status: V9FactStatusV2Schema,
  sourceGenerationId: CanonicalTextSchema,
  ...V9EffectiveDependenciesInputFields,
};

function validateDependencyEnvelope(
  dependencies: Pick<
    V9EffectiveDependenciesV3,
    "source" | "fallbackReason" | "diagnostics" | "edges"
  >,
  ctx: z.RefinementCtx,
): void {
  if (dependencies.source === "none" && dependencies.edges.length > 0) {
    ctx.addIssue({ code: "custom", path: ["edges"], message: "A none dependency source cannot contain edges" });
  }
  if (dependencies.fallbackReason !== null && dependencies.source === "live-reserve") {
    issue(ctx, ["fallbackReason"], "Direct live dependencies cannot be a fallback");
  }
  if (dependencies.diagnostics.graphState === "valid") {
    if (dependencies.diagnostics.issueCodes.length > 0 || dependencies.diagnostics.sccMemberAssetIds.length > 0) {
      issue(ctx, ["diagnostics"], "A valid dependency graph cannot carry issues");
    }
  }
  if (dependencies.diagnostics.graphState === "cycle" && dependencies.diagnostics.sccMemberAssetIds.length === 0) {
    issue(ctx, ["diagnostics", "sccMemberAssetIds"], "A cycle requires SCC members");
  }
  const collateralWeight = dependencies.edges
    .filter((edge) => edge.economicRole === "basket-exposure")
    .reduce((sum, edge) => sum + edge.weight, 0);
  if (collateralWeight > 1.000001) {
    ctx.addIssue({ code: "custom", path: ["edges"], message: "Collateral dependency weight cannot exceed 1" });
  }
}

const V9EffectiveDependencyEdgeV3Schema = V9EffectiveDependencyEdgeBaseSchema.extend({
  pathKind: z.enum(["serial-dependency", "collateral-exposure", "local-component"]),
  economicRole: V9DependencyEconomicRoleSchema,
})
  .strict()
  .superRefine((edge, ctx) => {
    const expectedPathKind =
      edge.economicRole === "serial-claim"
        ? "serial-dependency"
        : edge.economicRole === "basket-exposure"
          ? "collateral-exposure"
          : "local-component";
    if (edge.pathKind !== expectedPathKind) {
      issue(ctx, ["pathKind"], `Dependency role ${edge.economicRole} requires ${expectedPathKind}`);
    }
    validateV9DependencyRole(edge, ctx);
    if (edge.economicRole === "serial-claim" && edge.weight !== 1) {
      ctx.addIssue({ code: "custom", path: ["weight"], message: "Serial dependencies must have weight 1" });
    }
    if (
      edge.economicRole !== "serial-claim" &&
      edge.economicRole !== "basket-exposure" &&
      edge.evidenceRefIds.length === 0
    ) {
      ctx.addIssue({ code: "custom", path: ["evidenceRefIds"], message: "Role dependencies require evidence" });
    }
  });

export const V9EffectiveDependenciesV3Schema = z
  .object({
    ...V9EffectiveDependenciesBaseFields,
    edges: canonicalArrayBy(V9EffectiveDependencyEdgeV3Schema, (edge) => edge.edgeKey),
  })
  .strict()
  .superRefine(validateDependencyEnvelope);
export type V9EffectiveDependenciesV3 = z.infer<typeof V9EffectiveDependenciesV3Schema>;
