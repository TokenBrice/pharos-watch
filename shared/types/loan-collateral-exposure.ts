import { z } from "zod";
import { EntityIdSchema } from "./entities";
import {
  CanonicalChainIdSchema,
  CanonicalTextSchema,
  StrictIsoDateSchema,
} from "./safety-schema-primitives";
import type { LenderCollateralClass } from "./safety-score-v9-lender-book";
import { StablecoinLinkSchema } from "./stablecoin-meta-primitives";

/**
 * Exact collateral-class vocabulary from `shared/data/safety-score-v9/lender-collateral-classes-v1.json`,
 * extended with `"stablecoin"` and `"rwa"` for informational non-scoring borrow-market display.
 */
export const LENDER_COLLATERAL_CLASS_VALUES = [
  "native-eth",
  "btc-wrapper",
  "eth-lst",
  "eth-yield-or-restaked",
  "major-alt-l1",
  "precious-metal-receipt",
  "synthetic-dollar",
  "principal-token",
  "yield-bearing-stable",
  "structured-credit",
  "other-unknown",
] as const satisfies readonly LenderCollateralClass[];

export const LOAN_COLLATERAL_CLASS_VALUES = [
  ...LENDER_COLLATERAL_CLASS_VALUES,
  "stablecoin",
  "rwa",
] as const;
export type LoanCollateralClass = (typeof LOAN_COLLATERAL_CLASS_VALUES)[number];

const LOAN_COLLATERAL_EXPOSURE_KIND_VALUES = [
  "lender-vault-collateral-book",
  "pooled-lending-supply",
  "borrow-market-collateral-mint",
  "pendle-pt-yt-tranche",
] as const;
export type LoanCollateralExposureKind = (typeof LOAN_COLLATERAL_EXPOSURE_KIND_VALUES)[number];

const LOAN_COLLATERAL_MEASUREMENT_BASIS_VALUES = [
  "pinned-onchain-block",
  "live-lender-book-adapter",
  "protocol-api-snapshot",
  "curated-disclosure",
  "eligible-menu-only",
] as const;
export type LoanCollateralMeasurementBasis = (typeof LOAN_COLLATERAL_MEASUREMENT_BASIS_VALUES)[number];

const LOAN_COLLATERAL_SHARD_ID_VALUES = [
  "morpho-vaults",
  "aave-euler-markets",
  "pendle-tranches",
] as const;
export type LoanCollateralShardId = (typeof LOAN_COLLATERAL_SHARD_ID_VALUES)[number];

const LoanCollateralAssetSchema = z.strictObject({
  label: CanonicalTextSchema,
  tokenChain: CanonicalChainIdSchema.optional(),
  tokenAddress: CanonicalTextSchema.optional(),
  trackedAssetId: CanonicalTextSchema.nullable().optional(),
  collateralClass: z.enum(LOAN_COLLATERAL_CLASS_VALUES),
  sharePct: z.number().finite().min(0).max(100).nullable(),
  lltvPct: z.number().finite().min(0).max(100).nullable().optional(),
  oracleFeedAddress: CanonicalTextSchema.nullable().optional(),
});

const LoanCollateralExposureRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    scoringRole: z.literal("non-scoring-informational"),
    coinId: CanonicalTextSchema,
    protocolEntityId: EntityIdSchema,
    exposureKind: z.enum(LOAN_COLLATERAL_EXPOSURE_KIND_VALUES),
    chain: CanonicalChainIdSchema,
    vaultOrMarketAddress: CanonicalTextSchema.optional(),
    collateralAssets: z.array(LoanCollateralAssetSchema).min(1),
    measurementBasis: z.enum(LOAN_COLLATERAL_MEASUREMENT_BASIS_VALUES),
    asOf: StrictIsoDateSchema,
    observedBlock: z.number().int().nonnegative().optional(),
    reviewedAt: StrictIsoDateSchema,
    reviewer: CanonicalTextSchema,
    sources: z.array(StablecoinLinkSchema).min(1),
  })
  .superRefine((record, ctx) => {
    if (
      record.measurementBasis === "eligible-menu-only" &&
      record.collateralAssets.some((asset) => asset.sharePct !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["collateralAssets"],
        message: "eligible-menu-only records must keep every collateral asset sharePct null (ADR-28)",
      });
    }
    if (record.asOf > record.reviewedAt) {
      ctx.addIssue({
        code: "custom",
        path: ["asOf"],
        message: "asOf date cannot postdate reviewedAt",
      });
    }
  });

export const LoanCollateralExposureShardSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    shardId: z.enum(LOAN_COLLATERAL_SHARD_ID_VALUES),
    scoringRole: z.literal("non-scoring-informational"),
    records: z.array(LoanCollateralExposureRecordSchema).min(1),
  })
  .superRefine((shard, ctx) => {
    const keys = shard.records.map(
      (record) => `${record.coinId}::${record.protocolEntityId}::${record.chain}::${record.vaultOrMarketAddress ?? ""}`,
    );
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({
        code: "custom",
        path: ["records"],
        message: `Shard ${shard.shardId} contains duplicate (coinId, protocolEntityId, chain, vaultOrMarketAddress) records`,
      });
    }
  });

const LoanCollateralSummaryRecordSchema = z.strictObject({
  coinId: CanonicalTextSchema,
  protocolEntityId: EntityIdSchema,
  exposureKind: z.enum(LOAN_COLLATERAL_EXPOSURE_KIND_VALUES),
  chain: CanonicalChainIdSchema,
  vaultOrMarketAddress: CanonicalTextSchema.optional(),
  measurementBasis: z.enum(LOAN_COLLATERAL_MEASUREMENT_BASIS_VALUES),
  asOf: StrictIsoDateSchema,
  scoringRole: z.literal("non-scoring-informational"),
  collateralClasses: z.array(z.enum(LOAN_COLLATERAL_CLASS_VALUES)).min(1),
  collateralAssets: z.array(LoanCollateralAssetSchema).min(1),
});
export type LoanCollateralSummaryRecord = z.output<typeof LoanCollateralSummaryRecordSchema>;

export const LoanCollateralExposureIndexSchema = z.strictObject({
  schemaVersion: z.literal(1),
  scoringRole: z.literal("non-scoring-informational"),
  disclaimer: CanonicalTextSchema,
  byCoinId: z.record(CanonicalTextSchema, z.array(LoanCollateralSummaryRecordSchema)),
  coinIdsByProtocolEntityId: z.record(EntityIdSchema, z.array(CanonicalTextSchema)),
  coinIdsByCollateralClass: z.record(z.enum(LOAN_COLLATERAL_CLASS_VALUES), z.array(CanonicalTextSchema)),
});
export type LoanCollateralExposureIndex = z.output<typeof LoanCollateralExposureIndexSchema>;
