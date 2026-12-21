import { z } from "zod";

export const SFRAX_STOCK_PERIMETER_METHOD = "sfrax-current-token-stock-v1" as const;
export const SFRAX_STOCK_MAX_AGE_SEC = 5 * 60;
export const SFRAX_STOCK_CHAINS = [
  "ethereum", "arbitrum", "avalanche", "base", "blast", "bsc", "fraxtal", "metis", "optimism", "solana",
] as const;

// Blast block 41876093 less three Ethereum OFTReceived burns before PeerSet(30243, 0).
// See the supply review appendix. Re-review on resumption, burn or settlement.
export const SFRAX_HALTED_CHAIN_LIABILITIES = {
  blast: {
    rawSupply: "862314578000000000000",
    haltedAt: "2026-11-04",
    disconnectedAt: "2026-10-28T17:34:35Z",
    disconnectBlock: 26292757,
    disconnectTxHash: "0xabd3e821283bfa466e2b8ff04ebaeead35442a80d6ef97d921b4cb7a7484e476",
  },
} as const;
const blast = SFRAX_HALTED_CHAIN_LIABILITIES.blast;
const blastHaltSec = Date.parse(blast.haltedAt) / 1000;
export const SFRAX_BLAST_FROZEN_BLOCK = {
  frozen: true, haltedAt: blast.haltedAt, sourceBlock: blast.disconnectBlock,
  timestamp: Date.parse(blast.disconnectedAt) / 1000,
} as const;

const RawQuantitySchema = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const TimestampSchema = z.number().int().positive().safe();
const ChainSchema = z.enum(SFRAX_STOCK_CHAINS);
const EvmBlockSchema = z.object({
  number: z.number().int().positive().safe(),
  hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  timestamp: TimestampSchema,
}).strict();
const FrozenBlastBlockSchema = z.object({
  frozen: z.literal(true),
  haltedAt: z.literal(blast.haltedAt),
  sourceBlock: z.literal(blast.disconnectBlock),
  timestamp: z.literal(SFRAX_BLAST_FROZEN_BLOCK.timestamp),
}).strict();

/** Current minted token stocks less measured excluded custody; not a pending-claim or financial assurance certificate. */
export const SfraxStockPerimeterObservationSchema = z.object({
  method: z.literal(SFRAX_STOCK_PERIMETER_METHOD),
  assetId: z.literal("sfrax-frax"),
  readStartedAt: TimestampSchema,
  readCompletedAt: TimestampSchema,
  priceUsd: z.number().finite().positive(),
  blocks: z.record(ChainSchema, EvmBlockSchema.or(FrozenBlastBlockSchema).or(z.object({
    slot: z.number().int().positive().safe(), timestamp: TimestampSchema,
  }).strict())),
  grossSupplyRaw: z.record(ChainSchema, RawQuantitySchema),
  nativeCustodyRaw: z.object({
    migratedStandardBridge: RawQuantitySchema,
    oftAdapter: RawQuantitySchema,
    arbitrumFerry: RawQuantitySchema,
    avalancheFerry: RawQuantitySchema,
    bscFerry: RawQuantitySchema,
    optimismFerry: RawQuantitySchema,
    historicalFraxtalFerry: RawQuantitySchema,
    retiredZkevmFerry: RawQuantitySchema,
  }).strict(),
  migratedDepositsRaw: RawQuantitySchema,
  remotePrefundedRaw: z.object({
    arbitrum: RawQuantitySchema, avalanche: RawQuantitySchema, bsc: RawQuantitySchema, optimism: RawQuantitySchema,
  }).strict(),
  /** Included, not excluded: ownership alone is not the repo's circulation convention. */
  compoundHolderBalanceRaw: RawQuantitySchema,
}).strict().refine(({ blocks, grossSupplyRaw, readStartedAt }) => SFRAX_STOCK_CHAINS.every((chain) => {
  const block = blocks[chain];
  if (chain === "blast" && readStartedAt >= blastHaltSec) {
    return "frozen" in block && grossSupplyRaw.blast === blast.rawSupply;
  }
  return chain === "solana" ? "slot" in block : "number" in block;
}), "Invalid sFRAX chain observation or frozen liability");

export type SfraxStockPerimeterObservation = z.infer<typeof SfraxStockPerimeterObservationSchema>;
