import { z } from "zod";

export const V9OperationalResilienceIncidentCategorySchema = z.enum([
  "redemption",
  "reserve",
  "custody",
  "control",
  "assurance",
]);

export const V9OperationalResilienceIncidentStateSchema = z.enum(["active", "resolved"]);
