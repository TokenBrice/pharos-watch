import { z } from "zod";

// Each endpoint needs fresh Zod nodes so OpenAPI keeps its existing inline fields.
export function publicCoinIdentitySchema() {
  return z.object({
    id: z.string(),
    symbol: z.string(),
    name: z.string(),
    status: z.string(),
    pegCurrency: z.string(),
    governance: z.string(),
    backing: z.string().nullable(),
    navToken: z.boolean(),
    yieldBearing: z.boolean(),
  });
}

export type PublicCoinIdentity = z.output<ReturnType<typeof publicCoinIdentitySchema>>;
