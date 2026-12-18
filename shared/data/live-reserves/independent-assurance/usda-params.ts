import { z } from "zod";

// Keep the descriptor's host pins independent of the compiler and PDF manifest.
export const usdaAssuranceParamsSchema = z.object({
  product: z.literal("USDA"),
  profile: z.literal("usda-v1"),
  indexHost: z.literal("www.anzens.com"),
  reportHosts: z.tuple([z.literal("anzens-usda-trust-reports.s3.eu-central-1.amazonaws.com")]),
}).strict();
