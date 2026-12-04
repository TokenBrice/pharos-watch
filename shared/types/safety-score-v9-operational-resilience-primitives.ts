import { z } from "zod";
import { issue, CanonicalTextSchema, StrictIsoDateSchema } from "./safety-schema-primitives";

export const V9OperationalResilienceIncidentCategorySchema = z.enum([
  "redemption",
  "reserve",
  "custody",
  "control",
  "assurance",
]);

export const V9OperationalResilienceIncidentStateSchema = z.enum(["active", "resolved"]);

export const V9OperationalResilienceIncidentSchema = z
  .object({
    incidentKey: CanonicalTextSchema,
    name: CanonicalTextSchema,
    category: V9OperationalResilienceIncidentCategorySchema,
    state: V9OperationalResilienceIncidentStateSchema,
    occurredAt: StrictIsoDateSchema,
    resolvedAt: StrictIsoDateSchema.nullable(),
  })
  .strict()
  .superRefine((incident, ctx) => {
    if (incident.state === "active" && incident.resolvedAt !== null) {
      issue(ctx, ["resolvedAt"], "An active incident cannot have a resolution date");
    }
    if (incident.state === "resolved" && incident.resolvedAt === null) {
      issue(ctx, ["resolvedAt"], "A resolved incident requires a resolution date");
    }
    if (incident.resolvedAt !== null && incident.resolvedAt < incident.occurredAt) {
      issue(ctx, ["resolvedAt"], "An incident cannot resolve before it occurred");
    }
  });
