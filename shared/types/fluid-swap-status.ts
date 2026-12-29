import { z } from "zod";

export const FluidSwapUnknownReasonSchema = z.enum([
  "fluid-swap-state-missing",
  "fluid-swap-state-expired",
  "fluid-swap-state-conflicting",
  "fluid-pool-identity-unverified",
]);
const fluidStatusClock = {
  checkedAtSec: z.number().int().positive(),
  maxAgeSec: z.number().int().positive(),
  poolAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
};
export const FluidSwapStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active"), reason: z.literal("fluid-swaps-active"), ...fluidStatusClock }),
  z.object({ status: z.literal("paused"), reason: z.literal("fluid-swaps-paused"), ...fluidStatusClock }),
  z.object({
    status: z.literal("unknown"), reason: FluidSwapUnknownReasonSchema, ...fluidStatusClock,
    checkedAtSec: fluidStatusClock.checkedAtSec.nullable(), poolAddress: fluidStatusClock.poolAddress.nullable(),
  }),
]);
export type FluidSwapStatus = z.infer<typeof FluidSwapStatusSchema>;
