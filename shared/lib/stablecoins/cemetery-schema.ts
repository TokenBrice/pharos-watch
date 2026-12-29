import { z } from "zod";
import { DeadStablecoinSchema, type DeadStablecoin } from "../../types/cemetery";
import { StrictIsoDateSchema } from "../../types/safety-schema-primitives";
import { parseCemeteryDeathDate } from "../cemetery";
import { isCanonicalStablecoinId } from "../stablecoin-id";
import { parseWithSchema } from "./parse-asset";

const DeadStablecoinIdSchema = z.string().refine(isCanonicalStablecoinId, {
  message: "Invalid dead stablecoin id",
});

export const CemeteryAuthoredDeathDateSchema = z.string().refine((value) => {
  const parsed = parseCemeteryDeathDate(value);
  return parsed !== null && parsed.month !== null;
}, { message: "Invalid cemetery death date: expected YYYY-MM or a valid YYYY-MM-DD" });

const DeadStablecoinAssetSchema: z.ZodType<DeadStablecoin> = DeadStablecoinSchema.extend({
  id: DeadStablecoinIdSchema,
  deathDate: CemeteryAuthoredDeathDateSchema,
  recordedAt: StrictIsoDateSchema,
});

const DeadStablecoinAssetArraySchema: z.ZodType<DeadStablecoin[]> = z.array(DeadStablecoinAssetSchema);

export function parseDeadStablecoinAssets(input: unknown, label: string): DeadStablecoin[] {
  return parseWithSchema(DeadStablecoinAssetArraySchema, input, label);
}
