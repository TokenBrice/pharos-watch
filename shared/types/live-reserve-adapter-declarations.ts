import { z } from "zod";
import { LIVE_RESERVE_ADAPTER_KEYS, type LiveReserveAdapterKey } from "./live-reserve-core";
export type { LiveReserveAdapterKey } from "./live-reserve-core";
import { DEPENDENCY_TYPE_VALUES } from "./dependency-types";
import { LIVE_RESERVE_RPC_MODE_VALUES, NativeReserveQuantityBasisSchema } from "./live-reserve-core";
import type {
  LiveReserveAdapterValidationPolicy,
  LiveReserveEvidenceClass,
  LiveReserveInput,
  LiveReserveSemantics,
  LiveReserveSourceModel,
  LiveReserveSourceSharingMode,
  ReserveDisplayBadgeKind,
} from "./live-reserve-core";
import { RedemptionHolderEligibilitySchema } from "./redemption";
import type { ReserveEvidenceSourceOriginClass } from "./report-card-evidence-journal";
import { StrictIsoDateOrUtcInstantSchema, StrictIsoDateSchema } from "./safety-schema-primitives";
import { ReserveNavSupplyAdmissionReviewSchema } from "./reserve-nav-supply";
import {
  ReserveAssetClassSchema,
  ReserveIntermediarySchema,
  ReserveRiskFactorSchema,
  ReserveRiskSchema,
  ReserveSliceSchema,
  StaticReserveSliceSchema,
} from "./reserves";
import {
  ANY_FRESHNESS,
  DASHBOARD_SOURCE_MAX_AGE_SEC,
  DASHBOARD_VALIDATION,
  DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  DASHBOARD_VERIFIED_VALIDATION,
  DASHBOARD_WITH_UNKNOWN_CAP_VALIDATION,
  DISCLOSURE_SOURCE_MAX_AGE_SEC,
  DISCLOSURE_VALIDATION,
  LATE_MONTHLY_VERIFIED_VALIDATION,
  LAGGED_MONTHLY_EXAMINATION_VALIDATION,
  LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
  LATEST_STATE_VALIDATION,
  LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  MATERIAL_UNKNOWN_EXPOSURE_PCT,
  MONTHLY_DISCLOSURE_SOURCE_MAX_AGE_SEC,
  MONTHLY_VERIFIED_VALIDATION,
  NEXT_MONTH_VERIFIED_VALIDATION,
  TIMESTAMPED_FEED_VALIDATION,
  TIMESTAMPLESS_WITH_UNKNOWN_CAP_VALIDATION,
  UNVERIFIED_ONLY_WITH_UNKNOWN_CAP_VALIDATION,
  VERIFIED_ONLY_FRESHNESS,
  VERIFIED_ONLY_VALIDATION,
  VERIFIED_OR_UNVERIFIED_FRESHNESS,
  WEEKLY_SOURCE_MAX_AGE_SEC,
} from "./live-reserve-adapter-policy";

type LiveReserveAdapterConfigValidationPolicy = {
  allowedSemantics: readonly LiveReserveSemantics[];
  allowedVersions: readonly number[];
};

function configPolicy<
  const Semantics extends readonly LiveReserveSemantics[],
  const Versions extends readonly number[],
>(allowedSemantics: Semantics, allowedVersions: Versions) {
  return { allowedSemantics, allowedVersions };
}

const CONFIG_COLLATERAL_V1 = configPolicy(["collateral-mix"], [1]);
const CONFIG_COLLATERAL_V2 = configPolicy(["collateral-mix"], [2]);
const CONFIG_COLLATERAL_V6 = configPolicy(["collateral-mix"], [6]);
const CONFIG_COLLATERAL_V1_V2 = configPolicy(["collateral-mix"], [1, 2]);
const CONFIG_ATTESTATION_V1 = configPolicy(["attestation-mix"], [1]);
const CONFIG_ATTESTATION_V1_V2 = configPolicy(["attestation-mix"], [1, 2]);
const CONFIG_ATTESTATION_V2 = configPolicy(["attestation-mix"], [2]);
const CONFIG_ATTESTATION_V3 = configPolicy(["attestation-mix"], [3]);
const CONFIG_PROTOCOL_V1 = configPolicy(["protocol-reserve"], [1]);
const CONFIG_PROTOCOL_V2 = configPolicy(["protocol-reserve"], [2]);
const CONFIG_PROTOCOL_V3 = configPolicy(["protocol-reserve"], [3]);
const CONFIG_SINGLE_ASSET_V1 = configPolicy(["single-asset"], [1]);
const CONFIG_SINGLE_ASSET_V2 = configPolicy(["single-asset"], [2]);
const CONFIG_SINGLE_ASSET_V1_V2 = configPolicy(["single-asset"], [1, 2]);
const CONFIG_SINGLE_ASSET_V4 = configPolicy(["single-asset"], [4]);
const CONFIG_ACCOUNTABLE = configPolicy(["collateral-mix", "protocol-reserve"], [1]);

// Makina's on-chain `positionStaleThreshold` (10800 s on DUSD's Hub Caliber)
// guards when a Machine AUM update may execute; it is a transaction bound, not
// the publisher's accounting cadence. Over the 59 days to 2026-09-10 the
// operator batch-accounted Hub Caliber positions in 110 clusters (intervals:
// median 10.0 h, p75 17.7 h, p90 24.2 h) and updated Machine AUM 53 times
// (median gap 24.0 h, p75 30.1 h), so the previous three-hour cap degraded
// ~78% of production syncs. A day is roughly 2x the median accounting interval
// and covers its p90, admitting normal cadence while still degrading when a
// full day of accounting is missing.
const MAKINA_POSITION_SOURCE_MAX_AGE_SEC = 24 * 60 * 60;

const CONFIG_CURATED_VALIDATED = configPolicy(
  ["attestation-mix", "collateral-mix", "single-asset"],
  [1, 2],
);

export const LIVE_RESERVE_ADAPTER_STATUS_VALUES = ["active", "staged", "retired", "parked"] as const;

export type LiveReserveAdapterStatus = (typeof LIVE_RESERVE_ADAPTER_STATUS_VALUES)[number];

export interface LiveReserveAdapterProvenance {
  status: LiveReserveAdapterStatus;
  rationale: string;
  parkedSince?: string;
  nextReview?: string;
}

export type LiveReserveAdapterDescriptor = {
  primaryInputKinds: readonly LiveReserveInput["kind"][];
  paramsSchema: z.ZodTypeAny;
  sourceModel: LiveReserveSourceModel;
  evidenceClass: LiveReserveEvidenceClass;
  sourceOriginClass?: ReserveEvidenceSourceOriginClass;
  sharedSourceMode: LiveReserveSourceSharingMode;
  configValidation: LiveReserveAdapterConfigValidationPolicy;
  redemptionTelemetry: {
    capacity: "direct" | "proxy" | "none";
    /** Capacity emission requires per-coin params (e.g. a redemptionCapacity
     *  block); coins without them never emit and need no unused-telemetry
     *  policy. */
    capacityParamsGated?: boolean;
    fee: "current-bps" | "none";
  };
  validation?: LiveReserveAdapterValidationPolicy;
  /** Target freshness, distinct from tolerated fallback modes. */
  preferredFreshnessMode?: "verified" | "not-applicable";
  /** Upstream evidence limitation when no honest preferred mode is available. */
  freshnessLimitation?: string;
  provenance?: LiveReserveAdapterProvenance;
  displayBadgeKind?: ReserveDisplayBadgeKind;
};

type AdapterProfile = Omit<LiveReserveAdapterDescriptor, "paramsSchema">;

// Share only exact capability combinations; params-gated telemetry stays explicit
// at its declaration so an ungated profile never grants it accidentally.
const NO_REDEMPTION_TELEMETRY = Object.freeze({
  capacity: "none",
  fee: "none",
} as const satisfies LiveReserveAdapterDescriptor["redemptionTelemetry"]);
const DIRECT_CAPACITY_TELEMETRY = Object.freeze({
  capacity: "direct",
  fee: "none",
} as const satisfies LiveReserveAdapterDescriptor["redemptionTelemetry"]);
const DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY = Object.freeze({
  capacity: "direct",
  fee: "current-bps",
} as const satisfies LiveReserveAdapterDescriptor["redemptionTelemetry"]);
const PROXY_CAPACITY_TELEMETRY = Object.freeze({
  capacity: "proxy",
  fee: "none",
} as const satisfies LiveReserveAdapterDescriptor["redemptionTelemetry"]);

function declareAdapter<
  const Schema extends z.ZodTypeAny,
  const Profile extends AdapterProfile,
  const Overrides extends Partial<AdapterProfile> = Record<never, never>,
>(paramsSchema: Schema, profile: Profile, overrides?: Overrides) {
  return {
    paramsSchema,
    ...profile,
    ...overrides,
  };
}

const ONCHAIN_SINGLE_ASSET_V1 = {
  primaryInputKinds: ["onchain-evm"],
  sourceModel: "single-bucket",
  evidenceClass: "independent",
  sharedSourceMode: "none",
  configValidation: CONFIG_SINGLE_ASSET_V1,
  redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  validation: LATEST_STATE_VALIDATION,
} as const satisfies AdapterProfile;

const ONCHAIN_SINGLE_ASSET_V2 = {
  ...ONCHAIN_SINGLE_ASSET_V1,
  configValidation: CONFIG_SINGLE_ASSET_V2,
  redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
} as const satisfies AdapterProfile;

// Backing-only wrappers must select this profile, not inherit direct capacity.
const ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1 = {
  ...ONCHAIN_SINGLE_ASSET_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
} as const satisfies AdapterProfile;

// Origin is explicitly reviewed for the adapters selecting this profile; it is
// not inferred from their input kind. Unreviewed declarations keep unknown origin.
const ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1 = {
  primaryInputKinds: ["onchain-evm"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  sourceOriginClass: "onchain-observation",
  sharedSourceMode: "none",
  configValidation: CONFIG_COLLATERAL_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: LATEST_STATE_VALIDATION,
} as const satisfies AdapterProfile;

const ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1 = {
  primaryInputKinds: ["onchain-evm"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  sharedSourceMode: "none",
  configValidation: CONFIG_COLLATERAL_V1,
  redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  validation: LATEST_STATE_VALIDATION,
} as const satisfies AdapterProfile;

const HTTP_DASHBOARD_COLLATERAL_V1 = {
  primaryInputKinds: ["http-json"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  preferredFreshnessMode: "verified",
  sharedSourceMode: "none",
  configValidation: CONFIG_COLLATERAL_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: DASHBOARD_WITH_UNKNOWN_CAP_VALIDATION,
} as const satisfies AdapterProfile;

const HTTP_DISCLOSURE_ATTESTATION_V1 = {
  primaryInputKinds: ["http-html"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  sharedSourceMode: "none",
  configValidation: CONFIG_ATTESTATION_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: MONTHLY_VERIFIED_VALIDATION,
} as const satisfies AdapterProfile;

const HTTP_DISCLOSURE_ATTESTATION_V2 = {
  ...HTTP_DISCLOSURE_ATTESTATION_V1,
  sourceOriginClass: "independent-assurance",
  configValidation: CONFIG_ATTESTATION_V2,
  validation: LATE_MONTHLY_VERIFIED_VALIDATION,
} as const satisfies AdapterProfile;

// Same disclosure and origin class as V2, but for publishers whose month-end
// report lands weeks into the following month (measured 12-32 days across the
// 2026-01..07 cycles): the late-monthly 46.3-day cap degraded a healthy cycle
// for part of every month. See NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC.
const HTTP_DISCLOSURE_ATTESTATION_V3 = {
  ...HTTP_DISCLOSURE_ATTESTATION_V2,
  validation: NEXT_MONTH_VERIFIED_VALIDATION,
} as const satisfies AdapterProfile;

const HTTP_PROTOCOL_V1 = {
  primaryInputKinds: ["http-json"],
  sourceModel: "single-bucket",
  evidenceClass: "weak-live-probe",
  sharedSourceMode: "none",
  configValidation: CONFIG_PROTOCOL_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: DASHBOARD_VALIDATION,
} as const satisfies AdapterProfile;

const ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1 = {
  ...ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1,
  redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
} as const satisfies AdapterProfile;

// Indexer/explorer JSON for one on-chain reserve bucket; origin is the observed
// chain state behind the index, not the publisher's own attestation.
const HTTP_INDEXED_SINGLE_BUCKET_V1 = {
  primaryInputKinds: ["http-json"],
  sourceModel: "single-bucket",
  evidenceClass: "independent",
  sourceOriginClass: "onchain-observation",
  sharedSourceMode: "none",
  configValidation: CONFIG_SINGLE_ASSET_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: LATEST_STATE_VALIDATION,
} as const satisfies AdapterProfile;

// ---------------------------------------------------------------------------
// Adapter params schemas
//
// Each schema is referenced directly by the declaration below it, so adding an
// adapter is one schema const plus one declaration entry in this file. Reuse
// `noParamsSchema` when the adapter takes no per-coin params.
// ---------------------------------------------------------------------------

const LiveReserveRpcModeSchema = z.enum(LIVE_RESERVE_RPC_MODE_VALUES);
const LiveReserveRiskSchema = ReserveRiskSchema;
const LiveReserveDependencyTypeSchema = z.enum(DEPENDENCY_TYPE_VALUES);
const AbsoluteUrlSchema = z.string().url();
const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const EvmAddressSchema = z.string().regex(EVM_ADDRESS_PATTERN);
const EvmWordSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const EvmSelectorSchema = z.string().regex(/^0x[0-9a-fA-F]{8}$/);
// eslint-disable-next-line security/detect-unsafe-regex -- anchored fixed-width base32 principal pattern; finite quantifiers, no backtracking ambiguity.
const ICP_CANISTER_ID_PATTERN = /^[a-z2-7]{5}(-[a-z2-7]{5}){3}-[a-z2-7]{3}$/;
const IcpCanisterIdSchema = z.string().regex(ICP_CANISTER_ID_PATTERN);

const OptionalEvmRpcFields = {
  rpcUrl: AbsoluteUrlSchema.optional(),
  fallbackRpcUrl: AbsoluteUrlSchema.optional(),
} as const;
const RequiredSourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).min(1) } as const;
const OptionalSourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).min(1).optional() } as const;
const NonemptySourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).nonempty() } as const;
const TrackedExposureFields = {
  risk: LiveReserveRiskSchema,
  coinId: z.string().optional(),
  depType: LiveReserveDependencyTypeSchema.optional(),
} as const;
const EvmAddressFields = { address: EvmAddressSchema } as const;
const OptionalOracleFreshnessFields = { maxOracleAgeSec: z.number().positive().optional() } as const;

const stringRecordSchema = z.record(z.string(), z.string());
const riskRecordSchema = z.record(z.string(), LiveReserveRiskSchema);
const depTypeRecordSchema = z.record(z.string(), LiveReserveDependencyTypeSchema);

const noParamsSchema = z.object({}).strict();

// USDD publishes one latest-collateral feed per chain; the whole-coin book must
// sum every configured chain instead of publishing the primary chain alone.
const usddDataPlatformParamsSchema = z.object({
  additionalCollateralUrls: z.array(AbsoluteUrlSchema).min(1).optional(),
}).strict();

const forestRoadReserveManagerParamsSchema = z.object({
  managerAddress: z.literal("0x8317736611b542ddb4a820fe344b621a904bdd48"),
  managerImplementation: z.literal("0x7bcc2b5fcedc174e1e91cc4157f7e1b453841477"),
  usdcAddress: z.literal("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  tokenAddress: z.literal("0xcc07e7c4e5e35affd47b351e420a22c667d7f83d"),
  rpcUrl: AbsoluteUrlSchema.refine((url) => url.startsWith("https://"), "HTTPS RPC URL required").optional(),
  fallbackRpcUrl: AbsoluteUrlSchema.refine((url) => url.startsWith("https://"), "HTTPS RPC URL required").optional(),
}).strict();

const myrcAssuranceParamsSchema = z.object({
  product: z.literal("MYRC"),
  profile: z.literal("myrc-v1"),
  indexHost: z.literal("api.blox.my").default("api.blox.my"),
  reportHosts: z.array(z.literal("cdn.blox.my")).min(1).default(["cdn.blox.my"]),
}).strict();

const hyloAddressSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const hyloSolanaParamsSchema = z.object({
  program: hyloAddressSchema,
  state: hyloAddressSchema,
  registry: hyloAddressSchema,
  hyusdMint: hyloAddressSchema,
  solOracle: hyloAddressSchema,
  usdcPair: hyloAddressSchema,
  usdcVault: hyloAddressSchema,
  usdcMint: hyloAddressSchema,
  lsts: z.array(z.object({
    mint: hyloAddressSchema, name: z.string().min(1),
    priceChain: z.string().min(1), priceAddress: z.string().min(1),
  }).strict()).min(1).max(16),
  exoPairs: z.array(z.object({
    pair: hyloAddressSchema, vault: hyloAddressSchema, mint: hyloAddressSchema,
    oracle: hyloAddressSchema, feedId: z.string().regex(/^[0-9a-f]{64}$/),
    pool: z.enum(["cbbtc-pool", "hype-pool", "zec-pool", "onyc-pool"]), name: z.string().min(1),
    priceChain: z.enum(["coingecko", "solana"]).optional(),
    priceAddress: z.string().min(1),
  }).strict()).length(4).refine((pairs) => new Set(pairs.map((pair) => pair.pool)).size === pairs.length),
  inactiveExoPairs: z.array(hyloAddressSchema).max(16),
}).strict();

const m0SolanaWrapperParamsSchema = z.object({
  program: hyloAddressSchema,
  globalAccount: hyloAddressSchema,
  wrapperMint: hyloAddressSchema,
  underlyingMint: hyloAddressSchema,
  underlyingVault: hyloAddressSchema,
  assetLabel: z.string().min(1),
}).strict();

const usdaiProofOfReservesParamsSchema = z.object({
  anchor: z.object({
    vaultAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
    toleranceBps: z.number().int().min(0).max(100),
    liquidReserves: z.array(z.object({
      name: z.string().min(1),
      tokenAddress: EvmAddressSchema,
      holderAddress: EvmAddressSchema,
      decimals: z.number().int().min(0).max(18),
    }).strict()).min(1).max(4),
  }).strict().optional(),
  ...OptionalEvmRpcFields,
}).strict();

const accountableParamsSchema = z
  .object({
    bucket: z
      .enum([
        "type",
        "reserves_split",
        "deployment",
        "type_split",
        "stablecoin_split",
        "exposure_split",
        "protocol_split",
      ])
      .optional(),
    /** Which composition source to read. `reserves-types` (default) selects a sub-bucket under
     *  `data.reserves` via `bucket`; `asset-breakdown` reads the root-level `data.assetBreakdown`
     *  category tree instead, for feeds whose composition is not published under `reserves`. */
    layout: z.enum(["reserves-types", "asset-breakdown"]).optional(),
    riskMap: riskRecordSchema.optional(),
    renameMap: stringRecordSchema.optional(),
    sourceKeyMap: stringRecordSchema.optional(),
    coinIdMap: stringRecordSchema.optional(),
    depTypeMap: depTypeRecordSchema.optional(),
    totalReservesExcludeBuckets: z.array(z.string().min(1)).optional(),
    maxUnattributedResidualShare: z.number().finite().positive().max(1).optional(),
    accountingMode: z.literal("apyx-net-external-reserves").optional(),
  })
  .strict().refine((params) => params.maxUnattributedResidualShare == null
    || (params.bucket === "exposure_split" && params.layout !== "asset-breakdown"),
  "Unattributed residual admission requires exposure_split");

const attestationPdfIndexParamsSchema = z
  .object({
    slices: z.array(StaticReserveSliceSchema).min(1),
    /** Bind a reviewed balance observation to its exact report, independently of
     *  the publication date in the filename. New reports require a new review. */
    reviewedReport: z.object({
      url: AbsoluteUrlSchema,
      balanceDate: StrictIsoDateSchema,
    }).strict().optional(),
    /** Optional regex source (validated to compile) that the newest-dated PDF link
     *  must match against its href + anchor text, so a shared index page cannot
     *  resolve one currency to a sibling currency's certificate. */
    linkMatch: z
      .string()
      .trim()
      .min(1)
      .refine((value) => {
        try {
          // eslint-disable-next-line security/detect-non-literal-regexp -- compiling a reviewed static currency token, not executing user input.
          new RegExp(value);
          return true;
        } catch {
          return false;
        }
      }, { message: "linkMatch must compile as a regular expression" })
      .optional(),
  })
  .strict()
  .superRefine((params, ctx) => {
    const total = params.slices.reduce((sum, slice) => sum + slice.pct, 0);
    if (Math.abs(total - 100) > 1.5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["slices"],
        message: `configured reserve composition sum to ${total.toFixed(1)}% (expected 100% ± 1.5%)`,
      });
    }
  });

const assuranceHostSchema = z.string().regex(/^[A-Za-z0-9.-]+$/);
const assuranceParamsShape = {
  indexHost: assuranceHostSchema,
  reportHosts: z.array(assuranceHostSchema).min(1),
};

/** Strict `{ product, profile, indexHost, reportHosts }` report-locator params. */
function assuranceParams<const Product extends z.ZodTypeAny, const Profile extends string>(product: Product, profile: Profile) {
  return z.object({ product, profile: z.literal(profile), ...assuranceParamsShape }).strict();
}

const paxosAssuranceParamsSchema = z.object({
  product: z.enum(["PAXG", "PYUSD", "USDP", "USDG", "GUSD"]).default("PAXG"),
}).strict();

const audxAssuranceParamsSchema = assuranceParams(z.literal("AUDX"), "audx-v1");
const europAssuranceParamsSchema = assuranceParams(z.literal("EUROP"), "europ-v1");
const rlusdAssuranceParamsSchema = assuranceParams(z.literal("RLUSD"), "rlusd-v1");
const straitsxAssuranceParamsSchema = assuranceParams(z.enum(["XSGD", "XUSD"]), "straitsx-v1");
const usdgoAssuranceParamsSchema = assuranceParams(z.literal("USDGO"), "usdgo-v1").extend({
  issuerCrossCheckUrl: z.literal("https://www.usdgo.com/api/lark-bitable"),
});

const mocV3BucketSchema = z
  .object({
    ...EvmAddressFields,
    expectedProxyCodeHash: EvmWordSchema,
    expectedImplementationAddress: EvmAddressSchema,
    expectedImplementationCodeHash: EvmWordSchema,
    collateralToken: EvmAddressSchema,
    collateralDecimals: z.number().int().nonnegative().max(36),
    expectedPegContainerProvider: EvmAddressSchema,
    expectedPriceProvider: EvmAddressSchema,
  })
  .strict();

const mocV3BucketsParamsSchema = z
  .object({
    rpcUrl: z.literal("https://public-node.rsk.co"),
    fallbackRpcUrl: z.literal("https://mycrypto.rsk.co"),
    confirmationDepth: z.number().int().positive().max(256),
    maxBlockAgeSec: z.number().int().positive(),
    maxFutureSkewSec: z.number().int().nonnegative(),
    maxMarketProtocolDivergencePct: z.number().positive().max(100),
    walletExcessInfoPct: z.number().nonnegative().max(100),
    walletExcessDegradedPct: z.number().positive().max(100),
    branchMaterialityPct: z.number().positive().max(100),
    canonicalUsdrif: z
      .object({
        ...EvmAddressFields,
        expectedProxyCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    rifToken: z
      .object({
        ...EvmAddressFields,
        expectedCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    docToken: z
      .object({
        ...EvmAddressFields,
        expectedCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    rifBucket: mocV3BucketSchema,
    docBucket: mocV3BucketSchema,
    ...RequiredSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.walletExcessInfoPct >= params.walletExcessDegradedPct) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["walletExcessInfoPct"],
        message: "walletExcessInfoPct must be less than walletExcessDegradedPct",
      });
    }
    if (params.rifBucket.collateralToken.toLowerCase() !== params.rifToken.address.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rifBucket", "collateralToken"],
        message: "RIF bucket collateral token must match rifToken.address",
      });
    }
    if (params.docBucket.collateralToken.toLowerCase() !== params.docToken.address.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["docBucket", "collateralToken"],
        message: "DOC bucket collateral token must match docToken.address",
      });
    }
  });

const btcfiParamsSchema = z
  .object({
    handlersUrl: AbsoluteUrlSchema,
  })
  .strict();

const fxParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
  })
  .strict();

const chainlinkNavParamsSchema = z
  .object({
    navScope: z.enum(["native-fund-share", "portfolio"]),
    oracleAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    sourceKey: z.string()
      .trim()
      .min(3)
      .max(160)
      .regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/)
      .optional(),
    oracleMethod: z.literal("latestRoundData").optional(),
    /** Issuer-declared reserve wallets holding a USD stablecoin (or its 1:1 receipt). The NAV slice becomes the remainder. */
    declaredHoldings: z.array(z.object({
      sourceKey: z.string().regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/),
      label: z.string().min(1),
      risk: LiveReserveRiskSchema,
      coinId: z.string().min(1),
      depType: z.literal("collateral"),
      tokenAddress: EvmAddressSchema,
      decimals: z.number().int().min(0).max(18),
      wallets: z.array(EvmAddressSchema).min(1).max(8),
    }).strict()).min(1).max(4).optional(),
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
  })
  .strict();

const chronicleNavParamsSchema = z
  .object({
    navScope: z.enum(["native-fund-share", "portfolio"]),
    consumerAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
  })
  .strict();

const usdaiHubParamsSchema = z
  .object({
    hubAddress: EvmAddressSchema,
    baseTokenAddress: EvmAddressSchema,
    implementationAddress: EvmAddressSchema,
    redemptionCapacity: z
      .object({
        holderEligibility: RedemptionHolderEligibilitySchema,
        ...NonemptySourceUrlsFields,
      })
      .strict(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const xdaiBridgeParamsSchema = z
  .object({
    foreignBridgeAddress: EvmAddressSchema,
    homeBridgeAddress: EvmAddressSchema,
    blockRewardAddress: EvmAddressSchema,
    usdsDepositContractAddress: EvmAddressSchema,
    usdsAddress: EvmAddressSchema,
    susdsAddress: EvmAddressSchema,
    daiAddress: EvmAddressSchema,
    sdaiAddress: EvmAddressSchema,
    ethereumRpcUrl: AbsoluteUrlSchema.optional(),
    ethereumFallbackRpcUrl: AbsoluteUrlSchema.optional(),
    gnosisRpcUrl: AbsoluteUrlSchema.optional(),
    gnosisFallbackRpcUrl: AbsoluteUrlSchema.optional(),
    finalityTag: z.enum(["safe", "finalized"]).optional(),
    maxBlockAgeSec: z.number().int().positive().optional(),
    maxFutureBlockSkewSec: z.number().int().nonnegative().optional(),
    crossChainSkewWarningSec: z.number().int().nonnegative().optional(),
    maxCrossChainSkewSec: z.number().int().positive().optional(),
    coverageShortfallWarningRatio: z.number().finite().positive().max(1).optional(),
    surplusWarningRatio: z.number().finite().gt(1).optional(),
    maxSurplusRatio: z.number().finite().gt(1).optional(),
    legacyWarningPct: z.number().finite().nonnegative().optional(),
    legacyMaterialityPct: z.number().finite().positive().max(100).optional(),
    maxWithdrawDivergencePct: z.number().finite().nonnegative().max(100).optional(),
    ...OptionalSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (
      params.crossChainSkewWarningSec != null &&
      params.maxCrossChainSkewSec != null &&
      params.crossChainSkewWarningSec > params.maxCrossChainSkewSec
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["crossChainSkewWarningSec"],
        message: "crossChainSkewWarningSec must be less than or equal to maxCrossChainSkewSec",
      });
    }
    if (
      params.surplusWarningRatio != null &&
      params.maxSurplusRatio != null &&
      params.surplusWarningRatio > params.maxSurplusRatio
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["surplusWarningRatio"],
        message: "surplusWarningRatio must be less than or equal to maxSurplusRatio",
      });
    }
    if (
      params.legacyWarningPct != null &&
      params.legacyMaterialityPct != null &&
      params.legacyWarningPct > params.legacyMaterialityPct
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["legacyWarningPct"],
        message: "legacyWarningPct must be less than or equal to legacyMaterialityPct",
      });
    }
  });

const hiveHbdProtocolParamsSchema = z
  .object({
    chain: z.literal("hive-mainnet"),
    hardfork: z.literal("hf26-plus"),
    treasuryAccount: z.literal("hive.fund"),
  })
  .strict();

const superstateLiquidityParamsSchema = chainlinkNavParamsSchema
  .extend({
    liquidityUrl: AbsoluteUrlSchema,
    ticker: z.enum(["USTB", "USCC"]),
  })
  .strict();

const capVaultAssetSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
    priceUsd: z.number().positive().optional(),
    /** Splits the vault's accounting balance into loans, idle units and reviewed yield strategies. */
    deployment: z
      .object({
        reserveVault: EvmAddressSchema,
        loans: z.object({ name: z.string(), risk: LiveReserveRiskSchema }).strict(),
        strategies: z
          .array(z.object({
            ...EvmAddressFields,
            holding: EvmAddressSchema,
            name: z.string(),
            ...TrackedExposureFields,
          }).strict())
          .min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const capVaultParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    assets: z.array(capVaultAssetSchema).optional(),
  })
  .strict();

/**
 * Largest reserve-vs-supply observation skew any reviewed scope may accept.
 * Equal to chainlink-por's default oracle age cap: no reviewed perimeter
 * compares totals observed more than two days apart.
 */
const MAX_RESERVE_SUPPLY_SKEW_CAP_SEC = 2 * 24 * 60 * 60;

const LIABILITY_SUPPLY_READER_VALUES = [
  "evm-erc20",
  "tron-trc20",
  "solana-spl-mint",
  "aptos-fungible-asset",
] as const;

const LIABILITY_SCOPE_EXCLUSION_RELATION_VALUES = [
  "lock-mint-representation",
  "third-party-bridge-representation",
] as const;


/**
 * Default reserve/supply time-skew bound for a reviewed issuer-native scope
 * that sets no `maxReserveSupplySkewSec`. Four hours keeps denominator drift
 * near 0.2% at USD1's largest observed intraday supply move (0.49% in 15 h on
 * 2026-07-15; docs/live-reserves.md "Reviewed liability scopes").
 * Proposed value, subject to owner review at PR.
 */
export const DEFAULT_MAX_RESERVE_SUPPLY_SKEW_SEC = 4 * 60 * 60;

const issuerNativeLiabilityScopeSchema = z
  .object({
    basis: z.literal("issuer-native-supply"),
    reviewedAt: StrictIsoDateSchema,
    evidenceRef: z.string().trim().min(1),
    included: z.array(z.object({
      chain: z.string().trim().min(1),
      /** Exact deployment, required on every entry of a chain that hosts more than one. */
      address: z.string().trim().min(1).optional(),
      reader: z.enum(LIABILITY_SUPPLY_READER_VALUES),
    }).strict()).min(1),
    excluded: z.array(z.object({
      chain: z.string().trim().min(1),
      address: z.string().trim().min(1).optional(),
      relation: z.enum(LIABILITY_SCOPE_EXCLUSION_RELATION_VALUES),
      backedBy: z.string().trim().min(1).optional(),
      reason: z.string().trim().min(1),
    }).strict()),
    maxReserveSupplySkewSec: z.number().int().positive().max(MAX_RESERVE_SUPPLY_SKEW_CAP_SEC).optional(),
  })
  .strict()
  .superRefine((scope, ctx) => {
    const seen = new Map<string, Set<string | undefined>>();
    for (const [index, { chain, address }] of [...scope.included, ...scope.excluded].entries()) {
      const addresses = seen.get(chain);
      // One included deployment per chain; a repeat must name distinct addresses throughout.
      if (addresses && (index < scope.included.length || !address || addresses.has(undefined) || addresses.has(address))) {
        ctx.addIssue({ code: "custom", message: `chain ${chain} is classified more than once` });
      }
      seen.set(chain, (addresses ?? new Set()).add(address));
    }
  });

/** The readable deployments are not comparable with the feed's reserve
 *  perimeter (Kinesis KAU: the feed covers the whole native-chain program
 *  while `totalSupply()` reads only the Ethereum representation). Supply stays
 *  diagnostic and no ratio is published. */
const notComparableLiabilityScopeSchema = z
  .object({
    basis: z.literal("not-comparable"),
    canonicalChain: z.string().trim().min(1),
    reason: z.string().trim().min(1),
  })
  .strict();

/**
 * Reviewed liability perimeter shared by supply-comparing reserve adapters
 * (chainlink-por, usd1-bundle-oracle). Every catalog chain of an
 * `issuer-native-supply` scope must be either included (read with the named
 * reader) or excluded with its relation and reason; an unclassified chain
 * withholds the ratio at runtime.
 */
const liabilityScopeSchema = z.discriminatedUnion("basis", [
  issuerNativeLiabilityScopeSchema,
  notComparableLiabilityScopeSchema,
]);
export type LiabilityScope = z.output<typeof liabilityScopeSchema>;
export type IssuerNativeLiabilityScope = z.output<typeof issuerNativeLiabilityScopeSchema>;
export type NotComparableLiabilityScope = z.output<typeof notComparableLiabilityScopeSchema>;

/** USD1's liabilities are always measured against a reviewed issuer-native
 *  perimeter; the oracle numerator is BitGo-reported USD1 redemption assets. */
const usd1BundleOracleParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    liabilityScope: issuerNativeLiabilityScopeSchema,
  })
  .strict();

const chainlinkPorParamsSchema = z
  .object({
    porFeedAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    reserveUnit: z.enum(["USD", "XAU", "XAG", "XAU_G", "XAG_G", "SHARES"]).optional(),
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
    /** Reviewed liability perimeter: an issuer-native chain classification, or
     *  a declared not-comparable basis (Kinesis KAU) that withholds the ratio. */
    liabilityScope: liabilityScopeSchema.optional(),
  })
  .strict();

const circleTransparencyParamsSchema = z
  .object({
    coinType: z.enum(["usdc", "eurc"]),
  })
  .strict();

const collateralPositionsRedemptionBridgeSchema = z
  .object({
    chain: z.string(),
    rpcMode: LiveReserveRpcModeSchema,
    holder: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    tokenDecimals: z.number().int().nonnegative(),
    priceAddress: EvmAddressSchema.optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const collateralPositionsRedemptionBasketBridgeSchema = z
  .object({
    label: z.string().trim().min(1),
    bridgeAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    tokenDecimals: z.number().int().nonnegative(),
  })
  .strict();

const collateralPositionsRedemptionBridgeBasketSchema = z
  .object({
    chain: z.string().min(1),
    rpcMode: LiveReserveRpcModeSchema,
    dEuroAddress: EvmAddressSchema,
    eurUsdPriceAddress: EvmAddressSchema,
    bridges: z.array(collateralPositionsRedemptionBasketBridgeSchema).nonempty().max(16),
    ...OptionalEvmRpcFields,
    ...NonemptySourceUrlsFields,
  })
  .strict();

const collateralPositionsParamsSchema = z
  .object({
    pricesUrl: AbsoluteUrlSchema,
    otherThresholdPct: z.number().positive().optional(),
    redemptionBridge: collateralPositionsRedemptionBridgeSchema.optional(),
    redemptionBridgeBasket: collateralPositionsRedemptionBridgeBasketSchema.optional(),
  })
  .strict()
  .refine((params) => !(params.redemptionBridge && params.redemptionBridgeBasket), {
    message: "redemptionBridge and redemptionBridgeBasket are mutually exclusive",
  });

const curatedValidatedParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    // Ondo pays redemptions from token sources behind its router, not from the
    // curated reserve book, so the router's own inventory getter is the bound.
    redemptionCapacity: z
      .object({
        kind: z.literal("ondo-token-router"),
        managerAddress: EvmAddressSchema,
        routerAddress: EvmAddressSchema,
        outputTokenAddress: EvmAddressSchema,
        outputDecimals: z.number().int().nonnegative().max(36),
        outputCoinId: z.string(),
        ...RequiredSourceUrlsFields,
      })
      .strict()
      .optional(),
  })
  .strict();

const reserveProtocolDtfAssetSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
    blacklistable: z.boolean().optional(),
  })
  .strict();

const reserveProtocolDtfParamsSchema = z
  .object({
    assets: z.array(reserveProtocolDtfAssetSchema).optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const resupplyUnderlyingSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const resupplyPairSchema = z
  .object({
    key: z.string(),
    ...EvmAddressFields,
  })
  .strict();

const resupplyPairsParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    redemptionHandlerAddress: EvmAddressSchema.optional(),
    pairs: z.array(resupplyPairSchema).min(1),
    underlyings: z.array(resupplyUnderlyingSchema).min(1),
  })
  .strict();

const reserveSliceDescriptorSchema = z
  .object({
    name: z.string(),
    ...TrackedExposureFields,
    expectedAssetAddress: EvmAddressSchema.optional(),
  })
  .strict();

// Only the reviewed Ethereum book is admissible. There is exactly one alternative
// asset, so the config cannot duplicate a token or redirect either dependency.
const saturnPyusdx = z.literal("0xebdb0942ce16386ab90718c7bd10c91cdb66b14d");
const saturnCollateral = z.object({
  name: z.string().trim().min(1),
  risk: z.literal("low"),
  depType: z.literal("collateral"),
}).strict();
const saturnPyusdxParamsSchema = z.object({
  wrapperAddress: z.literal("0x23238f20b894f29041f48d88ee91131c395aaa71"),
  expectedImplementation: z.literal("0x496a4a33b6181f4536203488d9a05ac1429e702c"),
  underlyingToken: saturnPyusdx,
  usdcToken: z.literal("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  decimals: z.literal(6),
  usdcCapRaw: z.literal("10000000000000"),
  slice: saturnCollateral.extend({
    coinId: z.literal("pyusd-paypal"),
    intermediary: ReserveIntermediarySchema.extend({
      kind: z.literal("wrapper-token"), label: z.literal("MoonPay PYUSDx"),
      chain: z.literal("ethereum"), contract: saturnPyusdx, verified: z.literal(true),
    }),
  }),
  usdcSlice: saturnCollateral.extend({ coinId: z.literal("usdc-circle") }),
  ...OptionalEvmRpcFields,
}).strict();

const redemptionRateProbeSchema = z
  .object({
    contract: z.string(),
    selector: EvmSelectorSchema,
    decimals: z.number().int().positive(),
  })
  .strict();

const singleAssetProbeSchema = z
  .object({
    kind: z.literal("json-path"),
    path: z.array(z.string()).min(1),
    scale: z.number().positive().optional(),
  })
  .strict();

const morphoVaultV1RedemptionLiquiditySchema = z
  .object({
    source: z.literal("morpho-vault-v1"),
    chainId: z.number().int().positive(),
    apiUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const morphoVaultV2RedemptionLiquiditySchema = z
  .object({
    source: z.literal("morpho-vault-v2"),
    chainId: z.number().int().positive(),
    apiUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

// Reviewer-asserted: the vault redeems atomically against its full ERC-4626
// backing because the underlying is released on demand from an external savings
// module (e.g. the Sky DSR pot) rather than held as an idle balance in the
// vault. Use only where the unconstrained-redemption property is verified, since
// the default idle-balance telemetry understates such vaults to ~0.
const atomicFullBackingRedemptionLiquiditySchema = z
  .object({
    source: z.literal("atomic-full-backing"),
  })
  .strict();

// Reviewer-asserted Yearn V3 multi-strategy vault path: the adapter measures
// same-run withdrawable capacity from totalIdle plus each funded strategy's
// maxRedeem(vault) value through the vault's default withdrawal queue. This is
// narrower than generic ERC-4626 NAV because strategy liquidity is re-probed on
// every reserve sync.
const yearnV3WithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("yearn-v3-withdrawable"),
    settlementDelaySec: z.number().int().nonnegative().optional(),
  })
  .strict();

// Reviewer-asserted K3 sBOLD path: the vault deploys its BOLD into Liquity V2
// Stability Pools (idle balance ~0), so the adapter measures same-run
// SP-withdrawable BOLD from the vault's own calcFragments() liquid-BOLD word —
// the value _maxWithdraw caps redemptions at — instead of the idle balance,
// which understates such vaults to ~0.
const sboldSpWithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("sbold-sp-withdrawable"),
  })
  .strict();

// Reviewer-pinned Sky stUSDS path: stUSDS holds its USDS in the vault while
// LSEV2-SKY-A borrowers mint fresh USDS from the Vat, so the vault balance is
// encumbered first-loss capital, not withdrawable cash. StUsds._burn() and
// maxWithdraw() permit only totalSupply*chi - (Art*rate + clip.Due()); the
// adapter reads that bound in one pinned Multicall3 wave, verifies the vault's
// immutable Vat/Jug/Clipper/ilk wiring against these reviewed values, and
// never falls back to the idle balance.
const stusdsUnusedFundsRedemptionLiquiditySchema = z
  .object({
    source: z.literal("stusds-unused-funds"),
    vatAddress: EvmAddressSchema,
    jugAddress: EvmAddressSchema,
    clipperAddress: EvmAddressSchema,
    ilk: EvmWordSchema,
  })
  .strict();

// Reviewer-pinned sfrxUSD holder route. Ethereum sfrxUSD redemptions are
// disabled locally; the active path sends shares through Frax's Ethereum hop,
// redeems against the Fraxtal MintRedeemer inventory, then returns frxUSD.
// Every mutable identity and safety bound is explicit so the observer can fail
// closed on route drift rather than falling back to the local idle balance.
const fraxtalHopWithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("fraxtal-hop-withdrawable"),
    fraxtalRpcUrl: AbsoluteUrlSchema,
    maxFinalizedBlockAgeSec: z.number().int().positive(),
    maxCrossChainBlockSkewSec: z.number().int().positive(),
    remoteHopAddress: EvmAddressSchema,
    expectedRemoteHopCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdImplementationAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdProxyCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdImplementationCodeHash: EvmWordSchema,
    expectedEthereumEid: z.number().int().positive(),
    expectedFraxtalEid: z.number().int().positive(),
    expectedFraxtalHopAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftProxyCodeHash: EvmWordSchema,
    expectedEthereumFrxUsdOftImplementationAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftImplementationCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdOftAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdOftProxyCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdOftImplementationAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdOftImplementationCodeHash: EvmWordSchema,
    expectedEthereumFrxUsdAddress: EvmAddressSchema,
    expectedEthUsdFeedAddress: EvmAddressSchema,
    expectedEthUsdFeedCodeHash: EvmWordSchema,
    expectedEthUsdAggregatorAddress: EvmAddressSchema,
    expectedEthUsdAggregatorCodeHash: EvmWordSchema,
    maxEthUsdOracleAgeSec: z.number().int().positive(),
    expectedFraxtalHopCodeHash: EvmWordSchema,
    mintRedeemerProxyAddress: EvmAddressSchema,
    expectedMintRedeemerProxyCodeHash: EvmWordSchema,
    expectedMintRedeemerImplementationAddress: EvmAddressSchema,
    expectedMintRedeemerImplementationCodeHash: EvmWordSchema,
    expectedFrxUsdLockboxAddress: EvmAddressSchema,
    expectedFrxUsdLockboxProxyCodeHash: EvmWordSchema,
    expectedFrxUsdLockboxImplementationAddress: EvmAddressSchema,
    expectedFrxUsdLockboxImplementationCodeHash: EvmWordSchema,
    expectedSfrxUsdLockboxAddress: EvmAddressSchema,
    expectedSfrxUsdLockboxProxyCodeHash: EvmWordSchema,
    expectedSfrxUsdLockboxImplementationAddress: EvmAddressSchema,
    expectedSfrxUsdLockboxImplementationCodeHash: EvmWordSchema,
    expectedFraxtalFrxUsdAddress: EvmAddressSchema,
    expectedFraxtalSfrxUsdAddress: EvmAddressSchema,
    expectedVaultOracleAddress: EvmAddressSchema,
    expectedVaultOracleCodeHash: EvmWordSchema,
    maxOracleToleranceSec: z.number().int().positive(),
    maxOraclePriceDeviationBps: z.number().finite().nonnegative(),
    maxRedemptionFeeBps: z.number().finite().nonnegative(),
    ...RequiredSourceUrlsFields,
  })
  .strict();

// Reviewed attestation that a vault's non-idle `totalAssets()` is the same
// underlying asset held in the protocol position the configured `slice`
// already names, so that slice descriptor also covers the deployed share. The
// adapter then publishes one reviewed 100% slice instead of a vault-named
// high-risk remainder. Only set where the position identity is reviewed.
const erc4626DeployedExposureSchema = z
  .object({
    basis: z.string().min(20),
    reviewedAt: StrictIsoDateOrUtcInstantSchema,
    sourceUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const erc4626SingleAssetParamsSchema = z
  .object({
    slice: reserveSliceDescriptorSchema,
    deployedExposure: erc4626DeployedExposureSchema.optional(),
    // Reviewed name for the part of totalAssets() the vault does not hold.
    unheldSliceName: z.string().trim().min(1).optional(),
    // Reviewed token balances outside totalAssets()/withdrawal accounting are
    // observations only, never holder-owned idle backing or cash capacity.
    walletCashAccounting: erc4626DeployedExposureSchema.extend({
      mode: z.literal("excluded"),
      sourceUrl: AbsoluteUrlSchema,
    }).optional(),
    // Whole-token pooled claim, not an allocation to its accounting asset.
    // Underlying observations remain contextual and look-through stays unknown.
    pooledClaim: erc4626DeployedExposureSchema.optional(),
    // Reviewed contract that takes the vault's idle assets and holds the backing
    // as one ERC-4626 token. The role read binds the holder to this vault.
    deployedHolding: z.object({
      holder: EvmAddressSchema,
      takerRole: z.string().regex(/^0x[0-9a-f]{64}$/),
      token: EvmAddressSchema,
      tokenAsset: EvmAddressSchema,
      name: z.string(),
      ...TrackedExposureFields,
    }).strict().optional(),
    // The same token's vaults on other chains, each with its own shares and assets.
    additionalVaults: z.array(z.object({
      chain: z.string().trim().min(1),
      ...EvmAddressFields,
      assetAddress: EvmAddressSchema,
      ...OptionalEvmRpcFields,
    }).strict()).min(1).max(4).optional(),
    redemptionRoute: z.enum(["async-request", "infinifi-unstake"]).optional(),
    redemptionLock: z.array(z.object({
      selector: z.union([EvmSelectorSchema, z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\(\)$/)]),
      kind: z.enum(["cooldown-seconds", "unstake-window-seconds", "paused-bool"]),
      // `asset` reads the lock from the reviewed `slice.expectedAssetAddress`
      // when the vault's redemption delay is enforced by its underlying (for
      // example fxSAVE, whose claims settle through the fxSP cooldown).
      target: z.enum(["vault", "asset"]).optional(),
    }).strict()).max(8).optional(),
    redemptionLiquidity: z
      .discriminatedUnion("source", [
        morphoVaultV1RedemptionLiquiditySchema,
        morphoVaultV2RedemptionLiquiditySchema,
        atomicFullBackingRedemptionLiquiditySchema,
        yearnV3WithdrawableRedemptionLiquiditySchema,
        sboldSpWithdrawableRedemptionLiquiditySchema,
        stusdsUnusedFundsRedemptionLiquiditySchema,
        fraxtalHopWithdrawableRedemptionLiquiditySchema,
      ])
      .optional(),
    ...OptionalEvmRpcFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.pooledClaim && (params.deployedExposure || params.slice.coinId || params.slice.depType)) {
      ctx.addIssue({
        code: "custom",
        path: ["pooledClaim"],
        message: "Opaque pooled claims cannot carry token dependencies or a deployed-exposure allocation",
      });
    }
    if ((params.deployedHolding || params.additionalVaults) && (params.pooledClaim || params.deployedExposure)) {
      ctx.addIssue({
        code: "custom",
        path: [params.deployedHolding ? "deployedHolding" : "additionalVaults"],
        message: "Measured holdings cannot be combined with a pooled claim or a reviewed deployed exposure",
      });
    }
    if (params.redemptionLock?.some((lock) => lock.target === "asset") && !params.slice.expectedAssetAddress) {
      ctx.addIssue({
        code: "custom",
        path: ["redemptionLock"],
        message: "Asset-targeted redemption locks require a reviewed slice.expectedAssetAddress",
      });
    }
    if (
      params.redemptionRoute === "infinifi-unstake" &&
      (params.redemptionLiquidity || params.redemptionLock?.length)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["redemptionRoute"],
        message: "InfiniFi unstake cannot configure vault-only redemptionLiquidity or redemptionLock",
      });
    }
    if (params.redemptionRoute === "infinifi-unstake" && (!params.slice.coinId || !params.slice.expectedAssetAddress)) {
      ctx.addIssue({
        code: "custom",
        path: ["slice"],
        message: "InfiniFi unstake requires reviewed slice.coinId and slice.expectedAssetAddress",
      });
    }
  });

const escrowBalanceIdentityCheckSchema = z
  .object({
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    expectedAddress: EvmAddressSchema,
  })
  .strict();

const escrowBalanceSelectorReadSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    // Capacity treats one whole escrowed token as one USD; every configured
    // member must therefore be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    identityCheck: escrowBalanceIdentityCheckSchema.optional(),
  })
  .strict();

const escrowBalanceErc20ReadSchema = z
  .object({
    contract: EvmAddressSchema,
    erc20BalanceOf: EvmAddressSchema,
    // Capacity treats one whole escrowed token as one USD; every configured
    // member must therefore be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    identityCheck: escrowBalanceIdentityCheckSchema.optional(),
  })
  .strict();

const escrowBalancePauseCheckSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
  })
  .strict();

const escrowBalanceRedemptionFeeSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    // Fraction of the redeemed amount on a 1e18 denominator (e.g. Frax BrandedCustodian redeemFee()).
    unit: z.literal("wad-fraction"),
  })
  .strict();

const escrowBalanceSharedParamsShape = {
  slice: reserveSliceDescriptorSchema.extend({ blacklistable: z.boolean().optional() }),
  ...RequiredSourceUrlsFields,
  holderEligibility: RedemptionHolderEligibilitySchema.optional(),
  settlementDelaySec: z.number().int().nonnegative().optional(),
  compareToCoinSupply: z.boolean().optional(),
  redemptionOutputAssetKey: z.string().trim().min(1).optional(),
  redemptionFee: escrowBalanceRedemptionFeeSchema.optional(),
  ...OptionalEvmRpcFields,
};

// One pinned escrow/reserve contract whose redemption capacity is readable as a
// single token-denominated view call. This original shape remains unchanged for
// existing configs. `args` are pre-encoded 32-byte ABI words and `decimals` is
// the escrowed asset's decimals, not the tracked coin's.
const escrowBalanceSingleParamsSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    // Capacity treats one whole escrowed token as one USD, so the configured
    // asset must be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    // Optional boolean view on the same contract; a true word withholds the
    // route instead of publishing capacity as freely redeemable.
    pausedSelector: EvmSelectorSchema.optional(),
    ...escrowBalanceSharedParamsShape,
  })
  .strict();

// Bounded aggregation for routes whose direct capacity is split across several
// reviewer-pinned views. Every item is either a selector call whose first ABI
// return word is the capacity or an ERC-20 balanceOf(holder) call. Optional
// address-returning identity checks bind a read contract to a reviewed
// dependency. The adapter withholds the whole observation if any read or
// identity check fails.
const escrowBalanceMultiParamsSchema = z
  .object({
    reads: z
      .array(z.union([escrowBalanceSelectorReadSchema, escrowBalanceErc20ReadSchema]))
      .min(1)
      .max(16),
    pauseCheck: escrowBalancePauseCheckSchema.optional(),
    ...escrowBalanceSharedParamsShape,
  })
  .strict();

const escrowBalanceParamsSchema = z.union([
  escrowBalanceSingleParamsSchema,
  escrowBalanceMultiParamsSchema,
]);

// Same wrapper + M token contract addresses as the primary chain, deployed on
// another EVM network (M0's native-multichain model reuses addresses across
// chains). Used to aggregate total supply / underlying M balance across all
// deployments instead of reading only the primary chain.
const m0WrapperAdditionalDeploymentSchema = z
  .object({
    chain: z.string(),
    rpcUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const m0WrapperUnderlyingParamsSchema = z
  .object({
    mode: z.enum(["wrapped-m-token", "m-extension"]),
    wrapperAddress: EvmAddressSchema.optional(),
    mTokenSelector: EvmSelectorSchema.optional(),
    expectedMTokenAddress: EvmAddressSchema.optional(),
    swapFacilitySelector: EvmSelectorSchema.optional(),
    expectedSwapFacilityAddress: EvmAddressSchema.optional(),
    swapperAddress: EvmAddressSchema.optional(),
    pausedSelector: EvmSelectorSchema.optional(),
    canSwapViaPathSelector: EvmSelectorSchema.optional(),
    slice: reserveSliceDescriptorSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
    additionalDeployments: z.array(m0WrapperAdditionalDeploymentSchema).min(1).optional(),
    /** Open M0 token any holder can swap into. Every deployment's facility is checked. */
    holderExit: z.object({ tokenAddress: EvmAddressSchema, outputCoinId: z.string() }).strict().optional(),
    /** Stablecoin the extension accepts besides M, on the primary chain. */
    stableBacking: z.object({ tokenAddress: EvmAddressSchema, name: z.string(), ...TrackedExposureFields }).strict().optional(),
  })
  .strict();

const liquityNativeActivePoolParamsSchema = z
  .object({
    activePoolAddress: EvmAddressSchema,
    collateralLabel: z.string(),
    collateralRisk: LiveReserveRiskSchema,
    collateralDecimals: z.number().int().nonnegative(),
    debtSelector: EvmSelectorSchema,
    debtDecimals: z.number().int().nonnegative().optional(),
    collateralBalanceSelector: EvmSelectorSchema,
    priceFeedAddress: EvmAddressSchema,
    priceSelector: EvmSelectorSchema,
    priceDecimals: z.number().int().nonnegative().optional(),
    troveManagerAddress: EvmAddressSchema,
    tcrSelector: EvmSelectorSchema,
    mcrSelector: EvmSelectorSchema,
    borrowerOperationsAddress: EvmAddressSchema.optional(),
    redemptionRateSelector: EvmSelectorSchema.optional(),
    redemptionRateDecimals: z.number().int().nonnegative().optional(),
    // Loans that mint the coin outside the Troves (Mezo MUSD).
    issuance: z
      .object({
        tokenAddress: EvmAddressSchema,
        protocolLoanAddress: EvmAddressSchema,
        stabilityPoolAddress: EvmAddressSchema,
        enclaveDebtManagerAddress: EvmAddressSchema,
        enclavePositionIds: z.array(z.string().regex(/^0x[0-9a-f]{64}$/)).min(1),
      })
      .strict()
      .optional(),
    redemption: z.object({ sortedTrovesAddress: EvmAddressSchema }).strict().optional(),
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

// A Monolith Lender instance owns one immutable reserve roster: the collateral
// token and the PSM asset/vault pair. Every address, label and classification is
// reviewed config, so one adapter can bind another instance (invUSD) without
// code changes. `psmAssetUnitValueUsd` is the reviewed par value of one whole PSM
// asset unit: the sell rail pays it 1:1 and the adapter never looks up a price.
const monolithLenderCollateralSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const monolithLenderPsmAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string(),
  })
  .strict();

const monolithLenderPsmVaultSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const monolithLenderParamsSchema = z
  .object({
    lenderAddress: EvmAddressSchema,
    collateral: monolithLenderCollateralSchema,
    psmAsset: monolithLenderPsmAssetSchema,
    psmVault: monolithLenderPsmVaultSchema,
    psmAssetUnitValueUsd: z.number().finite().positive().max(10),
    /** Canonical tracked id the PSM sell pays out, emitted as the route output identity. */
    redemptionOutputAssetKey: z.string().trim().min(1),
    ...RequiredSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

const originVaultAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative(),
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const originVaultCurveAmoStrategySchema = z
  .object({
    strategyAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
  })
  .strict();

const originVaultBalancesParamsSchema = z
  .object({
    vaultAddress: EvmAddressSchema,
    ...OptionalEvmRpcFields,
    assets: z.array(originVaultAssetSchema).min(1),
    curveAmoStrategies: z.array(originVaultCurveAmoStrategySchema).min(1).optional(),
  })
  .strict();

// The credit receivable a `IdleCDOEpochVariant` vault holds is not a tracked
// asset and must never carry a `coinId`: linking it to the deposit token would
// present a single-obligor loan as that token's own reserves. The classification
// (asset class, obligor, risk factors) is reviewed curation and therefore
// config-owned; the *sizing* is always read on-chain.
const idleCdoCreditSliceSchema = z
  .object({
    sourceKey: z.string().trim().min(3),
    name: z.string().trim().min(1),
    risk: LiveReserveRiskSchema,
    assetClass: ReserveAssetClassSchema,
    issuerOrObligor: z.string().trim().min(1),
    riskFactors: z.array(ReserveRiskFactorSchema).min(1),
  })
  .strict();

// Emitted only when the CDO actually holds an unlent underlying balance. The
// adapter never synthesises this slice from NAV.
const idleCdoUnlentSliceSchema = z
  .object({
    sourceKey: z.string().trim().min(3),
    name: z.string().trim().min(1),
    risk: LiveReserveRiskSchema,
    coinId: z.string().trim().min(1),
    depType: LiveReserveDependencyTypeSchema.optional(),
    assetClass: ReserveAssetClassSchema.optional(),
    issuerOrObligor: z.string().trim().min(1).optional(),
    riskFactors: z.array(ReserveRiskFactorSchema).min(1).optional(),
    blacklistable: z.boolean().optional(),
  })
  .strict();

const idleCdoEpochVariantParamsSchema = z
  .object({
    cdoAddress: EvmAddressSchema,
    tranche: z.enum(["AA", "BB"]),
    underlyingAddress: EvmAddressSchema,
    underlyingDecimals: z.number().int().nonnegative(),
    // A structural single-tranche vault has no junior (BB) capital by design.
    // Declaring `false` records the missing junior as an `info` risk fact
    // instead of a data-quality `degraded` warning; the first-loss reality is
    // already carried on the slice's `risk` and `riskFactors`.
    expectJuniorTranche: z.boolean().default(true),
    creditSlice: idleCdoCreditSliceSchema,
    unlentSlice: idleCdoUnlentSliceSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

const makinaStrategyParamsSchema = z
  .object({
    allocationsUrl: AbsoluteUrlSchema,
    machineAddress: EvmAddressSchema,
    asyncRedeemerAddress: EvmAddressSchema.optional(),
    accountingTokenSymbol: z.string().min(1).optional(),
    accountingTokenDecimals: z.number().int().nonnegative().max(36).optional(),
    otherThresholdPct: z.number().positive().max(20).optional(),
    reconciliationTolerancePct: z.number().positive().max(5).optional(),
  })
  .strict();

const quantozTransparencyParamsSchema = z
  .object({
    token: z.enum(["EURQ", "USDQ"]),
  })
  .strict();

const ethenaWhitelabelParamsSchema = z
  .object({
    stablecoin: z.string().min(1),
  })
  .strict();

// A branch price reference is either an on-chain token, named by its 20-byte
// EVM address, or a CoinGecko market id under the reserved `coingecko` chain.
// The address shape therefore depends on the chain and cannot be pinned by a
// single regex.
const COINGECKO_PRICE_CHAIN = "coingecko";

const priceTokenRefSchema = z
  .object({
    chain: z.string(),
    address: z.string().min(1),
  })
  .strict()
  .superRefine((ref, ctx) => {
    if (ref.chain === COINGECKO_PRICE_CHAIN) return;
    if (!EVM_ADDRESS_PATTERN.test(ref.address)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["address"],
        message: `price token address on chain "${ref.chain}" must be a 20-byte EVM address`,
      });
    }
  });

const evmBranchBalanceBranchSchema = z
  .object({
    /** Reviewed 1:1 conversion for underlying/cross-chain price substitution. */
    underlyingPrice1to1: z.literal(true).optional(),
    chain: z.string().min(1).optional(),
    balanceRead: z.object({
      contract: EvmAddressSchema,
      selector: EvmSelectorSchema,
      args: z.array(EvmWordSchema).optional(),
    }).strict().optional(),
    receipt: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("compound-v2"),
        exchangeRateSelector: EvmSelectorSchema.optional(),
      }).strict(),
      z.object({
        kind: z.literal("backing-ratio-vault"),
        vault: EvmAddressSchema,
      }).strict(),
    ]).optional(),
    name: z.string(),
    holder: EvmAddressSchema,
    token: z
      .object({
        chain: z.string(),
        ...EvmAddressFields,
        decimals: z.number().int().nonnegative(),
      })
      .strict(),
    priceToken: priceTokenRefSchema.optional(),
    ...TrackedExposureFields,
    priceUsd: z.number().positive().optional(),
    /** Own-liability lending claims are observed, never credited as independent backing. */
    unclassifiedSelfReferential: z.literal(true).optional(),
  })
  .strict();

const evmBranchBalancesParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    branches: z.array(evmBranchBalanceBranchSchema).min(1),
    census: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("reviewed-roster"),
        reviewedAt: StrictIsoDateSchema,
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("onchain-registry"),
        contract: EvmAddressSchema,
        selector: EvmSelectorSchema,
        maxAssets: z.number().int().positive().max(128),
        /** Registry entries identify reserve tokens unless it enumerates holders/vaults. */
        identity: z.enum(["token", "holder"]).optional(),
      }).strict(),
    ]).optional(),
    /** Token-address price getter, read at the balance observation's pinned block. */
    priceOracle: z.object({
      contract: EvmAddressSchema,
      selector: EvmSelectorSchema,
      decimals: z.number().int().nonnegative().max(36),
    }).strict().optional(),
    ...OptionalSourceUrlsFields,
    redemptionRateProbe: redemptionRateProbeSchema.optional(),
    /**
     * When provided, the adapter calls `debtSelector` on `debtContract` (or the
     * first branch's holder if omitted) to fetch a system-wide debt/supply total
     * and emits `collateralizationRatio` in metadata.
     */
    debtSelector: EvmSelectorSchema.optional(),
    debtContract: EvmAddressSchema.optional(),
    debtDecimals: z.number().int().nonnegative().optional(),
    redemptionCapacity: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("nest-instant-redeem"),
        nestVault: EvmAddressSchema,
        complianceProxy: EvmAddressSchema,
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("honey-factory-vaults"),
        factoryAddress: EvmAddressSchema,
        expectedHoneyAddress: EvmAddressSchema,
        maxAssets: z.number().int().positive().max(32),
        stableAssets: z
          .array(
            z
              .object({
                ...EvmAddressFields,
                decimals: z.number().int().nonnegative().max(36),
              })
              .strict(),
          )
          .min(1)
          .max(32),
        ...RequiredSourceUrlsFields,
      })
      .strict()
      .superRefine((params, ctx) => {
        const addresses = new Set<string>();
        params.stableAssets.forEach((asset, index) => {
          const address = asset.address.toLowerCase();
          if (addresses.has(address)) {
            ctx.addIssue({
              code: "custom",
              path: ["stableAssets", index, "address"],
              message: `Duplicate stable asset: ${asset.address}`,
            });
          }
          addresses.add(address);
        });
      }),
      z.object({
        kind: z.literal("nexus-pool-one-token"),
        poolAddress: EvmAddressSchema,
        lpTokenAddress: EvmAddressSchema,
        lpDecimals: z.number().int().nonnegative().max(18),
        outputTokenIndex: z.number().int().nonnegative().max(16),
        outputTokenAddress: EvmAddressSchema,
        outputDecimals: z.number().int().nonnegative().max(18),
        outputAssetId: z.string().trim().min(1),
        maxCostBps: z.number().finite().positive().max(10_000).default(200),
        minProbeTokens: z.number().int().positive().default(100),
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("usdn-imbalance-headroom"),
        protocolAddress: EvmAddressSchema,
        expectedAssetAddress: EvmAddressSchema,
        assetDecimals: z.number().int().nonnegative().max(18),
        outputAssetId: z.string().trim().min(1),
        ...RequiredSourceUrlsFields,
      }).strict(),
    ]).optional(),
  })
  .strict();

const liquityV2MechanismMetricsBranchSchema = z
  .object({
    name: z.string().min(1),
    troveManagerAddress: EvmAddressSchema,
    stabilityPoolAddress: EvmAddressSchema,
  })
  .strict();

const liquityV2MechanismMetricsSchema = z
  .object({
    supplyTokenAddress: EvmAddressSchema,
    branchPriceSelector: EvmSelectorSchema.optional(),
    stabilityPoolDepositsSelector: EvmSelectorSchema,
    maxSupplyDebtDivergencePct: z.number().finite().nonnegative().optional(),
    branches: z.array(liquityV2MechanismMetricsBranchSchema).min(1),
  })
  .strict();

const liquityV2BranchesParamsSchema = evmBranchBalancesParamsSchema
  .extend({
    branches: z.array(evmBranchBalanceBranchSchema.extend({
      /** Only reviewed plain tokens bypass ERC4626 identity/conversion reads. */
      kind: z.enum(["plain-token", "erc4626"]).optional(),
      /** Holds the collateral and debt of liquidated Troves until they are redistributed. */
      defaultPoolAddress: EvmAddressSchema.optional(),
    }).strict()).min(1),
    shutdownSelector: EvmSelectorSchema.optional(),
    mechanismMetrics: liquityV2MechanismMetricsSchema.optional(),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (!params.mechanismMetrics) return;

    const reserveNames = new Set(params.branches.map((branch) => branch.name));
    const metricNames = new Set<string>();
    for (const [index, branch] of params.mechanismMetrics.branches.entries()) {
      if (metricNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["mechanismMetrics", "branches", index, "name"],
          message: `Duplicate mechanism-metrics branch: ${branch.name}`,
        });
      }
      metricNames.add(branch.name);
      if (!reserveNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["mechanismMetrics", "branches", index, "name"],
          message: `Unknown reserve branch: ${branch.name}`,
        });
      }
    }

    for (const [index, branch] of params.branches.entries()) {
      if (!metricNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["branches", index, "name"],
          message: `Missing mechanism-metrics binding for reserve branch: ${branch.name}`,
        });
      }
    }
  });

const ghoGsmModuleSchema = z
  .object({
    ...EvmAddressFields,
    facilitatorAddress: EvmAddressSchema,
    label: z.string(),
    coinId: z.string().optional(),
    depType: LiveReserveDependencyTypeSchema.optional(),
    risk: LiveReserveRiskSchema.optional(),
  })
  .strict();

const ghoParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    gsmModules: z.array(ghoGsmModuleSchema).min(1),
    ghoTokenAddress: EvmAddressSchema.optional(),
    /** Contracts holding minted but unissued GHO. A remote entry adds the stability
     *  module that issues from it, so the parent's bucket splits into the two. */
    ghoReserves: z.array(z.object({
      ...EvmAddressFields,
      facilitatorAddress: EvmAddressSchema,
      remote: z.object({
        chain: z.string().trim().min(1),
        ghoTokenAddress: EvmAddressSchema,
        gsm: ghoGsmModuleSchema.omit({ facilitatorAddress: true }),
        ...OptionalEvmRpcFields,
      }).strict().optional(),
    }).strict()).min(1).optional(),
  })
  .strict();

const liquityV1ParamsSchema = z
  .object({
    troveManagerAddress: EvmAddressSchema,
    slice: reserveSliceDescriptorSchema,
    ...OptionalEvmRpcFields,
    redemptionRateProbe: redemptionRateProbeSchema.optional(),
  })
  .strict();

const yamatoParamsSchema = z
  .object({
    yamatoAddress: EvmAddressSchema,
    priceFeedAddress: EvmAddressSchema.optional(),
    slice: reserveSliceDescriptorSchema.optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const jupusdParamsSchema = z
  .object({
    snapshotsUrl: AbsoluteUrlSchema.optional(),
    oracleUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

// Broker-pool redemption: the coin's own token trades against a stable/USDm
// counter asset in a Mento V2 BiPoolManager pool. `pools` names the token pair;
// the adapter enumerates BiPoolManager.getExchangeIds()/getPoolExchange() at
// runtime and matches by these addresses rather than hardcoding exchangeIds.
const mentoBrokerPoolCounterAssetSchema = z
  .object({
    ...EvmAddressFields,
    label: z.string().optional(),
  })
  .strict();

const mentoBrokerPoolEntrySchema = z
  .object({
    selfTokenAddress: EvmAddressSchema,
    counterAsset: mentoBrokerPoolCounterAssetSchema,
  })
  .strict();

const mentoBrokerPoolRedemptionParamsSchema = z
  .object({
    kind: z.literal("broker-pool"),
    pools: z.array(mentoBrokerPoolEntrySchema).min(1),
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

// Liquity-v2-fork CDP redemption (GBPm/mento-protocol/bold): capacity reads
// ActivePool debt against the CDP's own token total supply.
const mentoLiquityV2CrRedemptionParamsSchema = z
  .object({
    kind: z.literal("liquity-v2-cr"),
    collateralRegistryAddress: EvmAddressSchema,
    troveManagerAddress: EvmAddressSchema,
    activePoolAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();


// Reviewed USDm output pools; identities and native units are checked live.
const usdxlFacilitatorsParamsSchema = z
  .object({
    tokenAddress: EvmAddressSchema,
    stabilityModule: z.object({
      ...EvmAddressFields,
      name: z.string(),
      risk: LiveReserveRiskSchema,
      coinId: z.string(),
      depType: LiveReserveDependencyTypeSchema,
      underlyingAddress: EvmAddressSchema,
      underlyingDecimals: z.number().int().nonnegative().max(18),
      issuerOrObligor: z.string(),
    }).strict(),
    loans: z.object({
      facilitatorAddress: EvmAddressSchema,
      name: z.string(),
      risk: LiveReserveRiskSchema,
      issuerOrObligor: z.string(),
    }).strict(),
    /** Registered facilitators with nothing outstanding; their issuance would show as unknown. */
    otherFacilitators: z.array(EvmAddressSchema),
    ...OptionalEvmRpcFields,
  })
  .strict();

const mentoFpmmPoolsRedemptionParamsSchema = z.object({
  kind: z.literal("fpmm-pools"),
  selfTokenAddress: EvmAddressSchema,
  selfDecimals: z.number().int().nonnegative().max(36),
  pools: z.array(z.object({
    poolAddress: EvmAddressSchema,
    counterAsset: z.object({
      address: EvmAddressSchema,
      decimals: z.number().int().nonnegative().max(36),
      assetId: z.string().trim().min(1).optional(),
      /** Mento oracle feed that prices a non-dollar output token's currency in USD. */
      usdRate: z.object({ oracleAddress: EvmAddressSchema, feedAddress: EvmAddressSchema }).strict().optional(),
    }).strict(),
  }).strict()).min(1).max(2),
  ...OptionalSourceUrlsFields,
}).strict();

const mentoRedemptionParamsSchema = z.discriminatedUnion("kind", [
  mentoBrokerPoolRedemptionParamsSchema,
  mentoLiquityV2CrRedemptionParamsSchema,
  mentoFpmmPoolsRedemptionParamsSchema,
]);

const mentoParamsSchema = z
  .object({
    cdpStablecoin: z.enum(["GBPm", "JPYm", "CHFm"]).optional(),
    cdpSystem: z.object({
      activePoolAddress: EvmAddressSchema,
      defaultPoolAddress: EvmAddressSchema,
      collateralTokenAddress: EvmAddressSchema,
      troveManagerAddress: EvmAddressSchema,
    }).strict().optional(),
    redemption: mentoRedemptionParamsSchema.optional(),
  })
  .strict();

const sgForgeCoinvertibleParamsSchema = z
  .object({
    coinType: z.enum(["eur", "usd"]).optional(),
  })
  .strict();

const unitedPorParamsSchema = z
  .object({
    slice: reserveSliceDescriptorSchema,
  })
  .strict();

// This admission is bound to the reviewed signed report, not the live totals
// endpoint. A later report needs its own reviewed source/date/denominator binding.
const tetherUsdtRowKeys = [
  "tether:usdt:treasury-bills",
  "tether:usdt:overnight-reverse-repo",
  "tether:usdt:term-reverse-repo",
  "tether:usdt:non-us-treasury-bills",
  "tether:usdt:cash-bank-deposits",
  "tether:usdt:corporate-bonds",
  "tether:usdt:precious-metals",
  "tether:usdt:bitcoin",
  "tether:usdt:public-equities",
  "tether:usdt:other-investments",
  "tether:usdt:secured-loans",
] as const;

const tetherUsdtReviewedDollars: Record<typeof tetherUsdtRowKeys[number], number> = {
  "tether:usdt:treasury-bills": 122839738995,
  "tether:usdt:overnight-reverse-repo": 9518706336,
  "tether:usdt:term-reverse-repo": 7177537907,
  "tether:usdt:non-us-treasury-bills": 21981521,
  "tether:usdt:cash-bank-deposits": 20427407,
  "tether:usdt:corporate-bonds": 63881392,
  "tether:usdt:precious-metals": 19084651736,
  "tether:usdt:bitcoin": 8367170264,
  "tether:usdt:public-equities": 4177803686,
  "tether:usdt:other-investments": 6004074506,
  "tether:usdt:secured-loans": 14175117624,
};

const tetherUsdtReviewedCompositionSchema = z.object({
  sourceUrl: z.literal("https://assets.ctfassets.net/vyse88cgwfbl/7nQYtcoP9GxIUFSyro2dGK/8d0521470b9e99c8c0831019cabea4ee/ISAE_3000R_-_Opinion_Tether_International_Financial_Figure_30-09-2026.pdf"),
  asOf: z.literal("2026-09-30"),
  totalAssetsUsd: z.literal(191451091374),
  rows: z.array(z.object({
    sourceKey: z.enum(tetherUsdtRowKeys),
    // Bounded integers and eleven rows keep the sum exactly representable.
    dollars: z.number().int().nonnegative().max(191451091374),
    name: ReserveSliceSchema.shape.name,
    risk: ReserveSliceSchema.shape.risk,
    assetClass: ReserveSliceSchema.shape.assetClass,
    issuerOrObligor: ReserveSliceSchema.shape.issuerOrObligor,
    riskFactors: ReserveSliceSchema.shape.riskFactors,
    liquidityHorizon: ReserveSliceSchema.shape.liquidityHorizon,
    maturityDaysMax: ReserveSliceSchema.shape.maturityDaysMax,
  }).strict()).length(tetherUsdtRowKeys.length),
}).strict().superRefine((packet, ctx) => {
  if (new Set(packet.rows.map((row) => row.sourceKey)).size !== tetherUsdtRowKeys.length) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "tether-reviewed-composition-row-identity-mismatch" });
  }
  for (const [index, row] of packet.rows.entries()) {
    if (row.dollars !== tetherUsdtReviewedDollars[row.sourceKey]) {
      ctx.addIssue({ code: "custom", path: ["rows", index, "dollars"], message: "tether-reviewed-composition-category-dollar-mismatch" });
    }
  }
  if (packet.rows.reduce((sum, row) => sum + row.dollars, 0) !== packet.totalAssetsUsd) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "tether-reviewed-composition-dollar-conservation-mismatch" });
  }
});

const tetherTransparencyParamsSchema = z.discriminatedUnion("currencyIso", [
  z.object({
    currencyIso: z.literal("usdt"),
    reviewedComposition: tetherUsdtReviewedCompositionSchema,
  }).strict(),
  z.object({
    currencyIso: z.enum(["xaut", "mxnt"]),
    slices: z.array(StaticReserveSliceSchema).min(1),
    compositionAsOf: StrictIsoDateSchema.optional(),
  }).strict(),
]);

const tetherMxntTransparencyParamsSchema = z
  .object({
    currencyIso: z.literal("mxnt"),
    slices: z.array(StaticReserveSliceSchema).min(1),
    compositionAsOf: StrictIsoDateSchema.optional(),
  })
  .strict();

const singleAssetParamsSchema = z
  .object({
    label: z.string(),
    ...TrackedExposureFields,
    ...OptionalEvmRpcFields,
    reserveProbe: singleAssetProbeSchema.optional(),
    supplyProbe: singleAssetProbeSchema.optional(),
    timestampProbe: singleAssetProbeSchema.optional(),
    reserveSourceLabel: z.string().optional(),
    nativeQuantityBasis: NativeReserveQuantityBasisSchema.optional(),
    reserveUnit: z.literal("CAD").optional(),
    liabilityTimestampComponents: z.object({
      path: z.array(z.string()).min(1),
      identityField: z.string().min(1),
      timestampField: z.string().min(1),
      quantityField: z.string().min(1),
    }).strict().optional(),
  })
  .strict();

const parallelizerBalanceAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string().min(1),
    ...TrackedExposureFields,
  })
  .strict();

const parallelizerBalanceDeploymentSchema = z
  .object({
    chain: z.string().min(1),
    vaultAddress: EvmAddressSchema,
    expectedTokenP: EvmAddressSchema,
    rpcUrl: AbsoluteUrlSchema,
    fallbackRpcUrl: AbsoluteUrlSchema.optional(),
    assets: z.array(parallelizerBalanceAssetSchema).min(1),
  })
  .strict();

const parallelizerBalancesParamsSchema = z
  .object({
    deployments: z.array(parallelizerBalanceDeploymentSchema).min(1).max(8),
    ...RequiredSourceUrlsFields,
    holderEligibility: RedemptionHolderEligibilitySchema.optional(),
    settlementDelaySec: z.number().int().nonnegative().optional(),
  })
  .strict();


// Reviewed strategy metadata is keyed by chain plus adapter address. targetGetter
// names the immutable on that strategy type that returns the position it holds;
// the adapter verifies it against targetAddress on every run. A Morpho Blue market
// strategy additionally pins marketId, the bytes32 market its morpho() lending
// position is held in.
const alchemixMytStrategySchema = z
  .object({
    address: EvmAddressSchema,
    targetGetter: z.enum(["vault()", "aToken()", "siUSD()", "autoVault()", "morpho()"]),
    targetAddress: EvmAddressSchema,
    marketId: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "marketId must be a 32-byte hex word").optional(),
    name: z.string().min(1),
    ...TrackedExposureFields,
  })
  .strict();

const alchemixMytDeploymentSchema = z
  .object({
    chain: z.string().regex(/^[a-z0-9-]+$/, "deployment chain must be a lowercase chain id"),
    alchemistAddress: EvmAddressSchema,
    vaultAddress: EvmAddressSchema,
    transmuterAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
    assetDecimals: z.number().int().nonnegative().max(36),
    rpcUrl: AbsoluteUrlSchema,
    fallbackRpcUrl: AbsoluteUrlSchema.optional(),
    idle: z.object({ name: z.string().min(1), ...TrackedExposureFields }).strict(),
    // Matches MAX_ADAPTERS_PER_VAULT in alchemix-myt.ts, above which the adapter fails closed.
    strategies: z.array(alchemixMytStrategySchema).max(16),
  })
  .strict()
  .superRefine((deployment, ctx) => {
    const addresses = deployment.strategies.map((strategy) => strategy.address.toLowerCase());
    if (new Set(addresses).size !== addresses.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strategies"], message: "strategy addresses must be unique within a deployment" });
    }
    // A coinId without a depType is dropped downstream, so the pair is all or nothing.
    for (const [path, entry] of [["idle", deployment.idle], ...deployment.strategies.map((strategy, index) => [`strategies.${index}`, strategy] as const)] as const) {
      if ((entry.coinId == null) !== (entry.depType == null)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: path.split("."), message: "coinId and depType must be set together" });
      }
    }
    // Only a Morpho Blue market strategy carries a market, and it must pin one.
    deployment.strategies.forEach((strategy, index) => {
      if ((strategy.targetGetter === "morpho()") !== (strategy.marketId != null)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strategies", index], message: "marketId must accompany the morpho() target getter" });
      }
    });
  });

const alchemixMytParamsSchema = z
  .object({
    deployments: z.array(alchemixMytDeploymentSchema).min(1).max(8),
    ...RequiredSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    const chains = params.deployments.map((deployment) => deployment.chain);
    if (new Set(chains).size !== chains.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["deployments"], message: "deployment chains must be unique" });
    }
  });


const astherusEarnWrapperParamsSchema = z
  .object({
    earnAddress: EvmAddressSchema,
    expectedUnderlyingAddress: EvmAddressSchema,
    expectedShareAddress: EvmAddressSchema,
    underlyingDecimals: z.number().int().nonnegative().max(36),
    shareDecimals: z.number().int().nonnegative().max(36),
    slice: reserveSliceDescriptorSchema,
    ...OptionalEvmRpcFields,
  })
  .strict();

// A 100% parent-inheritance claim must not be repointable by a catalog edit alone.
// A genuine Initia object migration therefore requires a code change and review.
const initiaWrapperVaultParamsSchema = z
  .object({
    lcdUrl: AbsoluteUrlSchema,
    // Reviewed LCD transport list (1-3). The first entry must repeat `lcdUrl`
    // exactly; failover is transport-only and every endpoint must prove the
    // reviewed chain id before its reads are used.
    lcdUrls: z.array(AbsoluteUrlSchema).min(1).max(3).optional(),
    chainId: z.literal("interwoven-1").optional(),
    iusdDenom: z.literal("move/6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e"),
    iusdMetadataAddress: z.literal("0x6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e"),
    vaultOwnerAddress: z.literal("0xfd6a07594842ac5d7501ff55243aff06e4f991f320828be05a4590970145e90a"),
    vaultModuleAddress: z.literal("0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6"),
    collateralDenom: z.literal("ibc/A64E1233F240D4B886413A12CF0300D6EC6FA0554DBD176119C399D0E2CA8048"),
    collateralMetadataAddress: z.literal("0xed4aede44bd700d6d6143a203b2e92e0875eb6949999927cb4445dadfb9502a6"),
    collateralMetadataDecimals: z.literal(0),
    expectedBaseTokenCount: z.literal(2),
    secondaryBaseTokenMetadataAddresses: z.tuple([
      z.literal("0x8078cf9fee50e15069402e9d1d9db70b28fc0d5197d79e8a2b41e2ade432efef"),
    ]),
    decimals: z.literal(6),
    slice: reserveSliceDescriptorSchema.extend({
      coinId: z.literal("usdc-circle"),
      risk: z.literal("low"),
      depType: z.literal("wrapper"),
    }),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.lcdUrls === undefined) return;
    if (params.chainId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["chainId"],
        message: "chainId is required when lcdUrls is present",
      });
    }
    if (new Set(params.lcdUrls).size !== params.lcdUrls.length) {
      ctx.addIssue({
        code: "custom",
        path: ["lcdUrls"],
        message: "lcdUrls must not repeat an endpoint",
      });
    }
    if (params.lcdUrls[0] !== params.lcdUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["lcdUrls"],
        message: "lcdUrls[0] must equal lcdUrl",
      });
    }
  });


// XPR Network (Antelope) account reads: token supply from one contract's
// currency stats plus the treasury account's balances on the balance contract.
// Each `slices` entry names one measured balance symbol; anything of the supply
// the measured balances do not cover is published as the configured unknown
// slice with an explicit unknownExposurePct, never silently dropped.
const xprAccountBalanceSliceSchema = z
  .object({
    symbol: z.string().trim().min(1),
    /** Token contract holding this balance when it is not `balanceCode`. */
    code: z.string().trim().min(1).max(12).optional(),
    /** No independent price: the quantity is named, never counted as backing. */
    unvalued: z.literal(true).optional(),
    name: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

const xprAccountBalancesParamsSchema = z
  .object({
    treasuryAccount: z.string().trim().min(1).max(12),
    balanceCode: z.string().trim().min(1).max(12),
    supplyCode: z.string().trim().min(1).max(12),
    supplySymbol: z.string().trim().min(1),
    slices: z.array(xprAccountBalanceSliceSchema).min(1),
    unknownSlice: z
      .object({
        name: z.string(),
        risk: LiveReserveRiskSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((params, ctx) => {
    const symbols = new Set<string>();
    for (const [index, slice] of params.slices.entries()) {
      if (symbols.has(slice.symbol)) {
        ctx.addIssue({
          code: "custom",
          path: ["slices", index, "symbol"],
          message: `duplicate measured symbol "${slice.symbol}"`,
        });
      }
      symbols.add(slice.symbol);
    }
  });

// The Bridge transparency stablecoin key: the final path segment of the
// configured primary URL, e.g. "usd_sui" or "path_usd". The adapter refuses to
// fetch a URL whose slug does not match this identity pin. A coin may also
// declare the band on the non-itemized reserve remainder it publishes as an
// unclassified residual slice; without it the remainder stays warning-only.
const bridgeTransparencyParamsSchema = z
  .object({
    slug: z.string().min(1),
    maxUnattributedResidualShare: z.number().finite().positive().max(1).optional(),
  })
  .strict();

// AUDD's William Buck ASRS 4400 agreed-upon-procedures report: published
// through a static-validated / issuer-attested descriptor (the engagement is
// explicitly not an assurance engagement).
const auddAssuranceParamsSchema = assuranceParams(z.literal("AUDD"), "audd-v1");

// Anchorage-published Deloitte attestation reports; reviewed products only.
const anchorageAssuranceParamsSchema = z.discriminatedUnion("product", [
  assuranceParams(z.literal("USAT"), "usat-v1"),
  assuranceParams(z.literal("USDPT"), "usdpt-v1"),
]);

// Baker Tilly's monthly CADD CSAE 3000 report: the index links Google Drive
// share URLs, so reportHosts pins both the drive.google.com share host and the
// drive.usercontent.google.com host the direct download redirects to.
const caddAssuranceParamsSchema = assuranceParams(z.literal("CADD"), "cadd-v1");

// Hash-pinned issuer-signed reserve reports (Fact Finance BRLV PoR memo and
// Catena Digital AUDM issuer-CEO attestation): non-independent, so they share a
// static-validated / issuer-attested sibling descriptor.
const issuerAttestedReportParamsSchema = z.discriminatedUnion("product", [
  assuranceParams(z.literal("BRLV"), "brlv-v1"),
  assuranceParams(z.literal("AUDM"), "audm-v1"),
]);

// BRLA: Notion-hosted transparency index; runtime resolves the reviewed UHY
// report through pinned loadPageChunk/getSignedFileUrls block identity.
export const usdaAssuranceParamsSchema = z.object({
  product: z.literal("USDA"),
  profile: z.literal("usda-v1"),
  indexHost: z.literal("www.anzens.com"),
  reportHosts: z.tuple([z.literal("anzens-usda-trust-reports.s3.eu-central-1.amazonaws.com")]),
}).strict();

const brlaAssuranceParamsSchema = assuranceParams(z.literal("BRLA"), "brla-v1");

// AUSD: Fern-hosted Agora transparency index; runtime verifies the reviewed
// July report path hash on the index and fetches the stable Fern mirror.
const agoraAssuranceParamsSchema = assuranceParams(z.literal("AUSD"), "ausd-v1");

// FIDD: Fidelity Digital Assets transparency index; runtime selects the newest
// dated Widen viewer matching the reviewed config pattern, then follows its
// original PDF download anchor. The Widen PDF URL redirects to the CDN, so
// reportHosts pins both the viewer and redirect hosts.
const fiddAssuranceParamsSchema = z
  .object({
    product: z.literal("FIDD"),
    profile: z.literal("fidd-v1"),
    viewerUrlPattern: z.string().min(1),
    ...assuranceParamsShape,
  })
  .strict();

// SBC: Brale SBC transparency index with direct monthly PDF links.
const sbcAssuranceParamsSchema = assuranceParams(z.literal("SBC"), "sbc-v1");

// First Digital's AOGB ISAE 3000 reports: the issuer domain blocks Cloudflare
// Worker egress, so discovery pins the issuer's Webflow mirror index and the
// Webflow CDN host serving the PDFs.
const fdusdAssuranceParamsSchema = assuranceParams(z.literal("FDUSD"), "fdusd-v1");

const mocDocParamsSchema = z.object({ rpcUrl: AbsoluteUrlSchema }).strict();

// Kerne's hourly EIP-191-signed proof of reserves: the adapter verifies the
// signature against the pinned `signerAddress` and cross-checks the combined
// USDC balance at the configured PSM contracts on Base. The issuer publishes
// `_meta.stale_threshold_seconds = 7800`, so an attestation older than that is
// stale rather than merely old.
const KERNE_ATTESTATION_MAX_AGE_SEC = 7_800;

const kerneSignedPorParamsSchema = z
  .object({
    signerAddress: EvmAddressSchema,
    psmAddresses: z.array(EvmAddressSchema).min(1),
  })
  .strict();

// Djed (Cardano) bank read: the ADA reserve, the unissued DJED stock, and the
// pool marker NFT live in the single bank script address; `asset_info`
// supplies the (fixed) minted supplies so circulating DJED = minted - bank
// stock. The SHEN unit is optional diagnostics (junior equity), not a slice.
const cardanoUnitSchema = z
  .object({
    policyId: z.string().regex(/^[0-9a-f]{56}$/i),
    assetNameHex: z.string().regex(/^[0-9a-f]+$/i).min(1),
    decimals: z.number().int().nonnegative().max(36),
  })
  .strict();

const djedCardanoParamsSchema = z
  .object({
    bankAddress: z.string().trim().regex(/^addr1[a-z0-9]+$/),
    djedUnit: cardanoUnitSchema,
    shenUnit: cardanoUnitSchema.optional(),
  })
  .strict();

// DGLD's Gold Token SA bar registry emits a single allocated-PAMP-gold slice
// (untracked-exogenous-asset, no coinId), so params carry only the reviewed
// slice identity; the reserve-oz / supply ratio is measured from the registry.
const dgldGoldMapperParamsSchema = z
  .object({
    label: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

// Matrixdock XAGm FallbackReserveFeed: an issuer-transmitted on-chain silver
// reserve. The slice is physical silver (no tracked coinId), so params pin the
// two Ethereum contracts plus the Sui coin type whose supply completes the
// cross-chain liability denominator.
const matrixdockFrsParamsSchema = z
  .object({
    label: z.string(),
    risk: LiveReserveRiskSchema,
    feedAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    suiCoinType: z.string().min(1),
    ...OptionalEvmRpcFields,
  })
  .strict();

// Gold DAO GLDT: a single allocated-gold slice whose reserve mass is measured
// on-chain as the swap canister's locked GLD NFT balances (gram-denominated
// via each canister's `division`) against the ICRC-1 GLDT ledger supply. The
// swap and ledger canisters are pinned; the NFT canisters are read from
// `get_swap_configs` at runtime.
const icpGldtParamsSchema = z
  .object({
    swapCanisterId: IcpCanisterIdSchema,
    ledgerCanisterId: IcpCanisterIdSchema,
    label: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

// MegaUSD custody is read on-chain at one pinned block: the issuer JSON is
// geo-gated from Workers and its amounts are never published, only used to
// flag roster drift. Params therefore pin the reviewed custodian roster itself.
const megausdCustodyRosterEntrySchema = z
  .object({
    chain: z.string().trim().min(1),
    token: EvmAddressSchema,
    custodian: EvmAddressSchema,
    assetKey: z.enum(["usdc", "usdtb"]),
  })
  .strict();

const megausdCustodyOnchainParamsSchema = z
  .object({
    rosterReviewedAt: StrictIsoDateOrUtcInstantSchema,
    roster: z.array(megausdCustodyRosterEntrySchema).min(1),
  })
  .strict()
  .superRefine((params, ctx) => {
    const [first] = params.roster;
    if (first === undefined) return;
    const seen = new Set<string>();
    const tokenByAsset = new Map<string, string>();
    for (const [index, entry] of params.roster.entries()) {
      if (entry.chain.toLowerCase() !== first.chain.toLowerCase()) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "chain"],
          message: "one pinned block cannot read a roster that spans chains",
        });
      }
      const duplicate = `${entry.assetKey}:${entry.custodian.toLowerCase()}`;
      if (seen.has(duplicate)) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "custodian"],
          message: `duplicate ${entry.assetKey} custodian ${entry.custodian}`,
        });
      }
      seen.add(duplicate);
      const token = tokenByAsset.get(entry.assetKey);
      if (token !== undefined && token.toLowerCase() !== entry.token.toLowerCase()) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "token"],
          message: `${entry.assetKey} uses more than one token contract`,
        });
      }
      tokenByAsset.set(entry.assetKey, entry.token);
    }
    for (const assetKey of ["usdc", "usdtb"] as const) {
      if (!tokenByAsset.has(assetKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["roster"],
          message: `the reviewed roster does not cover ${assetKey}`,
        });
      }
    }
  });

const ADAPTER_DECLARATIONS = {
  "spark-usdc-v1-inventory": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "forest-road-reserve-manager": declareAdapter(forestRoadReserveManagerParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "leverup-lvusd": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "not-applicable",
    provenance: {
      status: "active",
      rationale: "Bound to lvusd-leverup: reviewed LVUSD-only Monad vault census and pinned supply reconciliation exclude LVMON and MON staking, fail closed on registry or identity drift, and retain measured undercollateralization without allowlisting the deficit or inferring redemption capacity.",
    },
  }),
  "hylo-solana": declareAdapter(hyloSolanaParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    primaryInputKinds: ["onchain-solana"],
    preferredFreshnessMode: "not-applicable",
  }),
  "3jane-usd3": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1),
  "anchorage-independent-assurance": declareAdapter(
    anchorageAssuranceParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V3,
  ),
  accountable: declareAdapter(accountableParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    configValidation: CONFIG_ACCOUNTABLE,
    validation: {
      // Ceiling only: every live-dashboard Accountable coin pins the 3-day
      // dashboard budget via `scoring.maxSourceAgeSec`. Yuzu's timestamped
      // `exposure_split` is republished irregularly (D1 attempt history: 08-28
      // 09:26 held past 09-09, 09-11 15:47 held until 09-22, 2026), so its
      // composition reuses the 14-day periodic-snapshot ceiling (solstice
      // precedent) instead of reading stale between publications.
      maxSourceAgeSec: 1_209_600,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  }),
  "agora-independent-assurance": declareAdapter(agoraAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3),
  // Axis publishes issuer asset classes on the transparency dashboard API
  // (transparency-api.axis.to), the same payload the Next.js page embeds; the
  // HTML page itself geo-restricts Worker egress to a "not available in your
  // region" shell since 2026-10-30, so the JSON API is the reviewed feed.
  // Verified freshness requires the payload's own `last_updated`; the large
  // unclassified hedge share is deliberately uncapped so the one residual row
  // stays visible instead of degrading every snapshot.
  "axis-issuer-classes": declareAdapter(noParamsSchema, {
    primaryInputKinds: ["http-json"],
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V1,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: DASHBOARD_VERIFIED_VALIDATION,
  }),
  "moc-doc": declareAdapter(mocDocParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    sourceOriginClass: "onchain-observation",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "moc-v3-buckets": declareAdapter(mocV3BucketsParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
  }),
  // asUSDF withdrawals are delayed rather than provably immediate, so the
  // net USDF balance backing the shares is composition evidence, not capacity.
  "astherus-earn-wrapper": declareAdapter(
    astherusEarnWrapperParamsSchema,
    ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1,
  ),
  "attestation-pdf-index": declareAdapter(attestationPdfIndexParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V1, {
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    // Quarterly publishers (Ripio wFIAT) inherit the lagged-quarterly cap;
    // monthly publishers tighten it per coin via `scoring.maxSourceAgeSec`.
    validation: LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
  }),
  "myrc-independent-assurance": declareAdapter(myrcAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V1, {
    primaryInputKinds: ["http-json"],
    sourceOriginClass: "independent-assurance",
    sharedSourceMode: "source-invariant",
    preferredFreshnessMode: "verified",
  }),
  "audd-independent-assurance": declareAdapter(
    auddAssuranceParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V2,
    {
      // ASRS 4400 agreed-upon procedures: the report explicitly disclaims an
      // assurance opinion, so the evidence class stays static-validated with
      // issuer-attested origin instead of the independent class.
      // V3 binds the reviewed October report generation; admission is unchanged.
      configValidation: configPolicy(["attestation-mix"], [2, 3]),
      sourceModel: "validated-static",
      evidenceClass: "static-validated",
      sourceOriginClass: "issuer-attested",
    },
  ),
  "audx-independent-assurance": declareAdapter(
    audxAssuranceParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V3,
  ),
  // BRLA's official report index is the Notion transparency page fetched as
  // HTML (host/reachability gate); the pinned evidence is the Notion
  // loadPageChunk/getSignedFileUrls record maps plus the reviewed PDF bytes.
  // Notion file blocks for July-October 2026 appeared 24, 16, 16 and 16 days
  // after month-end. Use the next-month budget from the report balance clock.
  "brla-independent-assurance": declareAdapter(brlaAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3, {
    configValidation: CONFIG_ATTESTATION_V3,
  }),
  "cadd-independent-assurance": declareAdapter(caddAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3),
  // Live issuer balance-sheet feed (cash + Treasury vs on-chain liability) with
  // measured composition and a verified observation timestamp. The evidence
  // class mirrors the frax-balance-sheet / tether-transparency issuer
  // balance-sheet precedent: independent *measurement* of an issuer-published
  // feed, not third-party assurance, hence the issuer-attested origin class.
  "bridge-transparency": declareAdapter(bridgeTransparencyParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    validation: DASHBOARD_VALIDATION,
  }),
  btcfi: declareAdapter(btcfiParamsSchema, HTTP_PROTOCOL_V1, {
    evidenceClass: "independent",
    configValidation: CONFIG_COLLATERAL_V1,
    validation: LATEST_STATE_VALIDATION,
  }),
  "cap-vault": declareAdapter(capVaultParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: CONFIG_PROTOCOL_V1,
  }),
  "chainlink-nav": declareAdapter(chainlinkNavParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // P5: native fund-share exposure only; portfolio scope emits a scoring-degraded warning.
    preferredFreshnessMode: "verified",
    configValidation: CONFIG_SINGLE_ASSET_V1_V2,
    validation: TIMESTAMPED_FEED_VALIDATION,
  }),
  "jpmorgan-nav": {
    primaryInputKinds: ["http-html"],
    paramsSchema: z.object({ supplyAdmissionReview: ReserveNavSupplyAdmissionReviewSchema.optional() }).strict(),
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    sharedSourceMode: "none",
    // Historical supply bootstrap v1 remains NAV-only. Only v2 measures a portfolio.
    configValidation: configPolicy(["single-asset", "collateral-mix"], [1, 2]),
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    provenance: {
      status: "active",
      rationale: "Monthly SEC N-MFP3 securities for S000101820 / C000272118 reconciled to the same-date JPMorgan sector disclosure. Daily Token Class 4397 NAV and class assets retain separate pricing and pinned native share admission clocks.",
    },
    validation: LATE_MONTHLY_VERIFIED_VALIDATION,
  },
  "chronicle-nav": declareAdapter(chronicleNavParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // P5: native fund-share exposure only (ACRDX/STAC/BUIDL); portfolio scope
    // emits a scoring-degraded warning like chainlink-nav.
    sourceOriginClass: "independent-assurance",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "chainlink-por": declareAdapter(chainlinkPorParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // v3 clean cutover: exact liability roster and source-reviewed circulation
    // clock admission. Missing circulation temporal review withholds the ratio.
    configValidation: CONFIG_ATTESTATION_V3,
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "circle-transparency": declareAdapter(
    circleTransparencyParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V1,
    {
      preferredFreshnessMode: "verified",
      configValidation: CONFIG_ATTESTATION_V1_V2,
      validation: {
        // Circle publishes the reserve chart weekly, not on its monthly assurance cadence.
        // Allow one day for the weekly chart refresh.
        maxSourceAgeSec: WEEKLY_SOURCE_MAX_AGE_SEC + 86_400,
        allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
      },
    },
  ),
  "collateral-positions-api": {
    primaryInputKinds: ["http-json"],
    paramsSchema: collateralPositionsParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    sharedSourceMode: "none",
    configValidation: configPolicy(["collateral-mix"], [2, 3]),
    // Capacity is emitted only when a coin opts into either the legacy
    // single-bridge probe or the identity-gated bridge-basket probe.
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "none" },
    validation: {
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
      // Complete position pricing dates the observation (verified); a partial
      // price set stays unverified; a payload without any price timestamp is
      // latest-state.
      allowedFreshnessModes: ANY_FRESHNESS,
    },
  },
  crvusd: {
    primaryInputKinds: ["http-json", "onchain-evm"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    preferredFreshnessMode: "not-applicable",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V6,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: TIMESTAMPLESS_WITH_UNKNOWN_CAP_VALIDATION,
  },
  "curated-validated": {
    primaryInputKinds: ["onchain-evm", "onchain-solana"],
    paramsSchema: curatedValidatedParamsSchema,
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    sharedSourceMode: "none",
    configValidation: CONFIG_CURATED_VALIDATED,
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "none" },
    // Curated composition is reviewer-owned and does not age; the same-run
    // supply/redemption reads are latest-state, so no source timestamp exists.
    validation: LATEST_STATE_VALIDATION,
  },
  "theo-thusd-redemption": {
    primaryInputKinds: ["onchain-evm"],
    paramsSchema: noParamsSchema,
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    sourceOriginClass: "reviewed-curation",
    preferredFreshnessMode: "not-applicable",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V1,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_VALIDATION,
  },
  "usdai-hub": declareAdapter(usdaiHubParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    sourceOriginClass: "onchain-observation",
    // V2 excludes legacy mixed-head reserve and implementation observations.
    configValidation: CONFIG_SINGLE_ASSET_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "dola-inverse": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    // The adapter reads the Inverse PSM's own supply() and the sUSDS vault's
    // maxWithdraw() for it, which the DOLA -> USDS sell is paid out of, so
    // capacity is a direct measurement rather than a proxy for FiRM collateral.
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "erc4626-single-asset": declareAdapter(erc4626SingleAssetParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    configValidation: CONFIG_SINGLE_ASSET_V1_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "escrow-balance": declareAdapter(escrowBalanceParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    // The single read or bounded all-or-nothing sum measures the escrow or
    // issuance state the redemption is actually paid against, so the result is
    // direct capacity rather than a backing proxy; optional redemptionFee reads
    // emit current-bps telemetry for coins whose fee is contract-settable.
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  ethena: declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    // The adapter reads the EthenaMinting contract's own USDT/USDC balances,
    // which redemptions are paid out of, so capacity is a direct measurement
    // rather than a proxy for the collateral basket.
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  }),
  "ethena-whitelabel": declareAdapter(ethenaWhitelabelParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    configValidation: CONFIG_COLLATERAL_V2,
  }),
  "evm-branch-balances": declareAdapter(evmBranchBalancesParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "current-bps" },
  }),
  "parallelizer-balances": declareAdapter(parallelizerBalancesParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    // V2 binds each deployment's dependent waves to one chain-local block.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "alchemix-myt": declareAdapter(alchemixMytParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    // The MYT vaults back V3 issuance only, not all alUSD, and the framework has
    // no partial-liability scope: the composition is display-only, never scored.
    evidenceClass: "weak-live-probe",
    provenance: {
      status: "active",
      rationale: "Reads each Alchemix V3 MYT (Morpho VaultV2) on-chain adapter roster and realAssets() at one hash-pinned block per chain; totalAssets() must equal the rate-capped real assets. Whole-vault weights; unreviewed adapters publish unlinked high risk. Share balances and summed totalSyntheticsIssued() are metadata only. No collateralization ratio and no redemption telemetry.",
    },
  }),
  "europ-independent-assurance": declareAdapter(
    europAssuranceParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V2,
    {
      // Schuman's official report discovery source is its WordPress media API (JSON).
      primaryInputKinds: ["http-json"],
      // Schuman's reviewed reports are quarterly and land up to 49 days after
      // quarter end. See LAGGED_QUARTERLY_ATTESTATION_SOURCE_MAX_AGE_SEC.
      validation: LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
    },
  ),
  "xdai-bridge": declareAdapter(xdaiBridgeParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1),
  "xpr-account-balances": declareAdapter(xprAccountBalancesParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  falcon: declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  "fdusd-independent-assurance": declareAdapter(fdusdAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V2),
  "fidd-independent-assurance": declareAdapter(fiddAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3),
  "flying-tulip-ftusd": {
    primaryInputKinds: ["http-json"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
    sharedSourceMode: "none",
    // V2 excludes retained reviewed-only books after an unreviewed chain appeared.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  },
  "frax-balance-sheet": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    configValidation: configPolicy(["attestation-mix"], [4]),
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  fx: declareAdapter(fxParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    preferredFreshnessMode: "not-applicable",
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  "gemini-independent-assurance": declareAdapter(noParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V2, {
    // Gemini's /dollar attestation list loads from its public Contentful
    // delivery collection (content_type=gusdAttestation), so the reviewed
    // official index is JSON rather than server-rendered HTML.
    primaryInputKinds: ["http-json"],
    // BPM issues each monthly examination 30-41 days after its as-of date, so
    // the shared 46-day late-monthly cap cannot be met for ~16 days of every
    // cycle; see LAGGED_MONTHLY_EXAMINATION_SOURCE_MAX_AGE_SEC.
    validation: LAGGED_MONTHLY_EXAMINATION_VALIDATION,
  }),
  "sodax-sonic": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    evidenceClass: "weak-live-probe",
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
    provenance: {
      status: "staged",
      rationale: "The Sonic borrower census describes new bnUSD, not the tracked legacy ICON bnUSD(old) liability. The legacy binding is suspended pending an identity-bound source review; any new-token activation also requires complete Stability Fund and issuance/bridge scope.",
    },
  }),
  "gho": declareAdapter(ghoParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: configPolicy(["protocol-reserve"], [3]),
  }),
  "hive-hbd-protocol": declareAdapter(hiveHbdProtocolParamsSchema, HTTP_INDEXED_SINGLE_BUCKET_V1, {
    configValidation: CONFIG_PROTOCOL_V1,
  }),
  // The vault's exit is a monthly epoch redemption whose stressed depth is
  // not observable on-chain; publishing capacity from NAV would fabricate it.
  "idle-cdo-epoch-variant": declareAdapter(idleCdoEpochVariantParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1),
  infinifi: declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
    validation: {
      // The transparency dashboard's siUSD rate-history snapshotter writes on
      // a 2-hour cadence (I2); 6h admits three missed writes before the
      // snapshot reads as stale, replacing the generic 3-day dashboard cap.
      maxSourceAgeSec: 6 * 60 * 60,
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  }),
  "initia-wrapper-vault": {
    primaryInputKinds: ["http-json"],
    paramsSchema: initiaWrapperVaultParamsSchema,
    sourceModel: "single-bucket",
    evidenceClass: "independent",
    sourceOriginClass: "onchain-observation",
    sharedSourceMode: "none",
    configValidation: CONFIG_SINGLE_ASSET_V2,
    // Initia has no EVM read path, so the vault balance is read over the chain's
    // LCD; the wrapper has no published redemption terms, so no capacity.
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: LATEST_STATE_VALIDATION,
  },
  "issuer-attested-report": declareAdapter(
    issuerAttestedReportParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V2,
    {
      // Hash-pinned issuer-signed reports (BRLV Fact Finance PoR memo, AUDM
      // issuer-CEO attestation): non-independent tiers, so the evidence class
      // stays static-validated with issuer-attested origin.
      // V3 binds the reviewed September report generation; admission is unchanged.
      configValidation: configPolicy(["attestation-mix"], [2, 3]),
      sourceModel: "validated-static",
      evidenceClass: "static-validated",
      sourceOriginClass: "issuer-attested",
    },
  ),
  jupusd: declareAdapter(jupusdParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    // Reject legacy packets that normalized only the readable holdings.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "kava-cdp": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    // Complete valuation and typed collateral amounts are required by v2.
    configValidation: CONFIG_COLLATERAL_V2,
    // The legacy CDP's exit is borrower repay-only (no holder-facing
    // redemption route), so the profile's no-telemetry policy is intentional.
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "hliquity-hedera": declareAdapter(noParamsSchema, HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "not-applicable",
    configValidation: CONFIG_COLLATERAL_V2,
    // System debt/TCR is not an eligible-trove redemption census. Neither
    // redeemable capacity nor the unread baseRate + 0.5% fee is measured.
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  }),
  "kerne-signed-por": declareAdapter(kerneSignedPorParamsSchema, HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "verified",
    provenance: {
      status: "staged",
      rationale: "Bound to pre-launch kusd-kerne; retained through 2027-03-09 pending reviewed Pharos active transition with runtime-price PASS and separately proven exhaustive PSM assets/native liabilities/legal-book scope. Signature verification and selected holdings do not establish independent whole-book coverage.",
      parkedSince: "2026-09-09",
      nextReview: "2027-03-09",
    },
    validation: {
      maxSourceAgeSec: KERNE_ATTESTATION_MAX_AGE_SEC,
      allowedFreshnessModes: VERIFIED_ONLY_FRESHNESS,
    },
  }),
  "krwq-custodian": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "liquity-v1": declareAdapter(liquityV1ParamsSchema, ONCHAIN_SINGLE_ASSET_V2),
  "liquity-native-active-pool": declareAdapter(liquityNativeActivePoolParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    // Gross debt and system TCR do not measure executable eligible-Trove debt;
    // only a config with `redemption` params reads the eligible part.
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "current-bps" },
  }),
  "liquity-v2-branches": declareAdapter(liquityV2BranchesParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: CONFIG_COLLATERAL_V1_V2,
  }),
  m0: declareAdapter(noParamsSchema, HTTP_PROTOCOL_V1, {
    // Subject-bound: gateway collateral is M backing, not an extension's M custody.
    evidenceClass: "independent",
    preferredFreshnessMode: "verified",
  }),
  "m0-wrapper-underlying": declareAdapter(m0WrapperUnderlyingParamsSchema, ONCHAIN_SINGLE_ASSET_V1),
  "m0-solana-wrapper": declareAdapter(m0SolanaWrapperParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    primaryInputKinds: ["onchain-solana"],
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
  }),
  "makina-strategy": {
    primaryInputKinds: ["http-json"],
    paramsSchema: makinaStrategyParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    preferredFreshnessMode: "verified",
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    sharedSourceMode: "none",
    // v2: position rows missing `updated_at` now degrade the snapshot instead
    // of publishing unbounded position-accounting freshness.
    // v3: pinned Machine AUM takes precedence over the issuer API anchors,
    // with global-accounting time also bounding source freshness.
    // v4: explicit positive-position debt signs and chain-qualified canonical
    // USDC identities. Older packets cannot prove those input boundaries.
    configValidation: configPolicy(["collateral-mix"], [4]),
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
    validation: {
      maxSourceAgeSec: MAKINA_POSITION_SOURCE_MAX_AGE_SEC,
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  },
  "megausd-custody": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    validation: DASHBOARD_VALIDATION,
    // catalog binding moved to the block-pinned roster on 2026-10-29: Worker
    // egress is geo-gated to /restricted, so the JSON can no longer carry a
    // published snapshot. The transport stays registered as the discovery
    // comparator inside megausd-custody-onchain.
    provenance: {
      status: "staged",
      rationale: "Issuer transparency JSON is geo-gated from Worker egress; it is retained only as MegaUSD roster discovery inside megausd-custody-onchain and no catalog coin binds this adapter.",
    },
  }),
  // MegaUSD's two reviewed slice keys stay unchanged; only the transport moves
  // from the geo-gated issuer JSON to ERC-20 balances at one pinned block.
  "megausd-custody-onchain": declareAdapter(megausdCustodyOnchainParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  mento: declareAdapter(mentoParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    // Per-coin on-chain redemption reads (broker-pool/liquity-v2-cr/fpmm-pool)
    // make the adapter's output coin-specific, so results can no longer be
    // shared across coins within a run.
    // v3: keyed collateral identities preserve native/bridge contributions;
    // dashboard-vs-CDP coherence and collateral-mix semantics are unchanged.
    configValidation: configPolicy(["collateral-mix"], [3]),
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "money-llamma": {
    primaryInputKinds: ["onchain-evm"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "independent",
    preferredFreshnessMode: "not-applicable",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V1,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  },
  // One pinned Multicall batch reads the Lender's immutable wiring, both
  // holdings, the protocol oracle and the debt/supply counters; the PSM sell
  // capacity is the Lender's own freePsmAssets accounting, cross-bounded by the
  // sUSDS payout ceiling, so both capacity and the 0 bps fee are direct same-run
  // measurements rather than a proxy for the CDP collateral.
  "monolith-lender": declareAdapter(monolithLenderParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  "origin-vault-balances": declareAdapter(originVaultBalancesParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1),
  "quantoz-transparency": declareAdapter(
    quantozTransparencyParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V1,
  ),
  "re-metrics": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    primaryInputKinds: ["onchain-evm"],
    // V4 reads the documented wallets and the attested off-chain feed on chain.
    configValidation: configPolicy(["collateral-mix"], [4]),
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VERIFIED_VALIDATION,
  }),
  "resupply-pairs": declareAdapter(resupplyPairsParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1),
  "reserve-protocol-dtf": declareAdapter(reserveProtocolDtfParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  reservoir: declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    primaryInputKinds: ["http-json"],
    // Not shareable: the adapter's fee contract is coin-dependent (only srUSD
    // and wsrUSD exit through the SavingModule), while the shared-source cache
    // key deliberately omits the coin id. Capacity comes from a same-run read
    // of the terminal USDC PSM balance, not from the balance-sheet payload; the
    // adapter withholds the redemption block entirely when that read fails. The
    // fee is the SavingModule's MANAGER-settable redeemFee(), read in the same
    // run because no static bound is defensible.
    // The balance-sheet payload carries no accounting timestamp and the
    // adapter can therefore only ever attest `unverified` freshness (see
    // freshnessLimitation above). Allowing `verified` alongside it made
    // validate.ts report the declared 3-day budget as unevaluable
    // (`stale-source-undeterminable`, degraded) on every successful run, which
    // no upstream behaviour could clear. Per docs/live-reserves.md a
    // heuristic-freshness adapter keeps its budget but publishes the miss as
    // the informational `freshness-unverified` warning; the snapshot still
    // cannot enter collateral scoring. Decision 2026-09-24: the canonical
    // app.reservoir.xyz host also turned out to sit behind a country gate that
    // blocks Worker egress (see the coin configs), and the 2026-09-21 capture
    // claimed the full browser identity cleared that 403 -- production now
    // records 403 for both identities, so the gate, not the header set, is the
    // operative cause.
    freshnessLimitation: "The reserve balance-sheet API publishes no accounting timestamp; same-run PSM reads date redemption liquidity, not the reserve book.",
    configValidation: configPolicy(["protocol-reserve"], [2]),
    validation: UNVERIFIED_ONLY_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "rlusd-independent-assurance": declareAdapter(rlusdAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3),
  "sgforge-coinvertible": declareAdapter(sgForgeCoinvertibleParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V1, {
    sourceModel: "single-bucket",
    preferredFreshnessMode: "verified",
    validation: DISCLOSURE_VALIDATION,
  }),
  "saturn-pyusdx": declareAdapter(saturnPyusdxParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: configPolicy(["collateral-mix"], [3]),
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "monetrix-hypercore": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "maple-syrup-pool": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "verified",
    // The daily USTB fund price dates the split.
    validation: {
      ...VERIFIED_ONLY_VALIDATION,
      maxSourceAgeSec: DISCLOSURE_SOURCE_MAX_AGE_SEC,
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
    },
  }),
  "saturn-susdat": declareAdapter(noParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "sbc-independent-assurance": declareAdapter(sbcAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V2),
  "usda-independent-assurance": declareAdapter(usdaAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3),
  "solstice-attestation": declareAdapter(noParamsSchema, HTTP_PROTOCOL_V1, {
    // v2 requires the selected reserve point's own clock, never envelope time.
    configValidation: CONFIG_PROTOCOL_V2,
    validation: {
      // Weekly attestations with observed publication gaps of 5-9 days (SO1);
      // 14 days admits two missed weekly attestations before the proof reads
      // as stale, replacing the 700,000s (8.10d) cap that sat seconds away
      // from the real gap.
      maxSourceAgeSec: 1_209_600,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  }),
  "single-asset": declareAdapter(singleAssetParamsSchema, HTTP_PROTOCOL_V1, {
    primaryInputKinds: ["http-json", "onchain-evm"],
    configValidation: CONFIG_SINGLE_ASSET_V2,
    // HTTP quantities remain unverified whole-reserve observations: a chain
    // supply clock is not a bank-reserve clock. On-chain reads prove liveness only.
    validation: { allowedFreshnessModes: ANY_FRESHNESS },
  }),
  "sky-makercore": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sharedSourceMode: "source-invariant",
    // V3 excludes unpinned LitePSM identity, fee and pocket-balance packets.
    configValidation: configPolicy(["collateral-mix"], [3]),
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  }),
  "solomon-chancery": {
    primaryInputKinds: ["http-json"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V1,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: {
      maxSourceAgeSec: DASHBOARD_SOURCE_MAX_AGE_SEC,
      allowedFreshnessModes: VERIFIED_ONLY_FRESHNESS,
    },
  },

  "superstate-liquidity": declareAdapter(superstateLiquidityParamsSchema, ONCHAIN_SINGLE_ASSET_V1, {
    // P5: USTB's single slice names the fund share, not its underlying securities.
    preferredFreshnessMode: "verified",
    validation: TIMESTAMPED_FEED_VALIDATION,
  }),
  "paxos-independent-assurance": declareAdapter(paxosAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3, {
    // PAXG/PYUSD/USDG/USDP resolve through the same paxos.com Framer site and
    // the identical script_main module, so one run's fetched payloads are
    // valid for every product; per-product index/page/PDF URLs still differ
    // and stay per-coin.
    sharedSourceMode: "source-invariant",
  }),
  "straitsx-independent-assurance": declareAdapter(
    straitsxAssuranceParamsSchema,
    HTTP_DISCLOSURE_ATTESTATION_V3,
  ),
  "river-protocol-info": declareAdapter(noParamsSchema, HTTP_PROTOCOL_V1, {
    // V2 requires chain-local pins across app enumeration and manager reads.
    configValidation: CONFIG_PROTOCOL_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  // NOTE(owner-review): evidenceClass "independent" mirrors the frax-balance-sheet
  // issuer-balance-sheet precedent (live total assets/liabilities + freshness,
  // configured static composition), but the feed here is Tether's own
  // self-published transparency.json rather than a third-party-audited source.
  // Its total_assets/total_liabilities are daily net circulation plus a live
  // reserve residual, not the report-dated issuer balance sheet, so USDT
  // coverage totals and their ratio are withheld; the reviewed BDO packet owns
  // the composition and report-dated totals.
  "tether-transparency": declareAdapter(tetherTransparencyParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    sharedSourceMode: "source-invariant",
    configValidation: CONFIG_ATTESTATION_V1_V2,
    // Measured 2026-08-25: 24 upstream publications in the retained 30-day
    // window (last 2026-08-21T23:30:02Z; the breach was detected at
    // 2026-08-25T00:11:34Z when warning_count rose from 1 to 2), with a
    // median gap of 1.00 d and a maximum gap of 3.00 d. The recurring
    // Friday-publish/weekend-skip lands exactly on the old 3-day bound with
    // zero margin, and the 2026-08-16 shift from 01:00Z to 23:30Z consumed
    // it. The 7-day tier accepts chain circulation detail up to 7 days old;
    // reserve-category percentages are curated in
    // liveReservesConfig.params.reviewedComposition and do not age with this
    // feed. USDT balance-sheet totals are withheld because the live feed does
    // not carry them; those totals are unscored for a fiat-cash asset anyway,
    // so this bound protects strong backing evidence, not a scored number.
    validation: DISCLOSURE_VALIDATION,
  }),
  "tether-transparency-mxnt": {
    primaryInputKinds: ["http-json"],
    paramsSchema: tetherMxntTransparencyParamsSchema,
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    preferredFreshnessMode: "verified",
    sourceOriginClass: "issuer-attested",
    sharedSourceMode: "source-invariant",
    configValidation: CONFIG_ATTESTATION_V1_V2,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    provenance: {
      status: "active",
      rationale: "MXNT uses a configured shared-pool slice; issuer-reported MXNT totals do not disclose dedicated, independently valued reserves. Retain live circulation diagnostics without independent composition scoring.",
    },
    validation: DISCLOSURE_VALIDATION,
  },
  "united-por": declareAdapter(unitedPorParamsSchema, HTTP_PROTOCOL_V1, {
    evidenceClass: "independent",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_VALIDATION,
  }),
  "usdgo-transparency": declareAdapter(usdgoAssuranceParamsSchema, HTTP_DISCLOSURE_ATTESTATION_V3, {
    configValidation: configPolicy(["attestation-mix"], [3]),
  }),

  "usdai-proof-of-reserves": declareAdapter(usdaiProofOfReservesParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    preferredFreshnessMode: "not-applicable",
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    configValidation: CONFIG_COLLATERAL_V2,
    validation: {
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
      maxSourceAgeSec: DISCLOSURE_SOURCE_MAX_AGE_SEC,
      allowedFreshnessModes: ["not-applicable", "unverified"],
    },
  }),
  "usd1-bundle-oracle": declareAdapter(usd1BundleOracleParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // v4 binds the ratio to original state clocks for every included liability.
    configValidation: CONFIG_SINGLE_ASSET_V4,
    validation: {
      maxSourceAgeSec: DISCLOSURE_SOURCE_MAX_AGE_SEC,
      allowedFreshnessModes: VERIFIED_ONLY_FRESHNESS,
    },
  }),
  "usdxl-facilitators": declareAdapter(usdxlFacilitatorsParamsSchema, ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "not-applicable",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "usdd-data-platform": declareAdapter(usddDataPlatformParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    // v2: collateral rows dropping `lockedValue` fail the sync closed instead
    // of being silently summed as zero.
    configValidation: CONFIG_COLLATERAL_V1_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "usdtb-transparency": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    validation: DASHBOARD_VALIDATION,
  }),
  yamato: declareAdapter(yamatoParamsSchema, ONCHAIN_SINGLE_ASSET_V1),
  "youves-tezos": declareAdapter(noParamsSchema, HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    // The legacy CDP's exit is borrower repay-only (no holder-facing
    // redemption route on a long-depegged token), so the profile's
    // no-telemetry policy is intentional.
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  // v3 retains v2's required supply and binds freshness to every used clock.
  // Older packets cannot distinguish capture time from material pricing time.
  "zephyr-scanner": declareAdapter(noParamsSchema, HTTP_PROTOCOL_V1, {
    configValidation: CONFIG_PROTOCOL_V3,
  }),

  "djed-cardano": declareAdapter(djedCardanoParamsSchema, HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "not-applicable",
    configValidation: CONFIG_COLLATERAL_V1,
  }),
  "matrixdock-frs": declareAdapter(matrixdockFrsParamsSchema, ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
  }),
  "dgld-gold-mapper": declareAdapter(dgldGoldMapperParamsSchema, HTTP_PROTOCOL_V1, {
    sourceOriginClass: "issuer-attested",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  }),
  "icp-gldt": declareAdapter(icpGldtParamsSchema, HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  "onre-holdings-csv": {
    primaryInputKinds: ["http-html"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    // The sheet is an issuer-published schedule, not an independently examined
    // census: issuer-attested provenance with a weak probe class until the
    // total/AUM reconciliation drift is resolved and the cadence is reviewed.
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    sharedSourceMode: "none",
    // v2: venue-qualified lending row identities (Kamino / Kamino fixed-rate /
    // Loopscale) replace the retired "USDG (Lending)" umbrella labels.
    configValidation: CONFIG_COLLATERAL_V1_V2,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: {
      // Dated Schedule of Assets snapshots; the observed 2026-08-14 snapshot
      // was 26 days old at implementation, so use the monthly disclosure tier.
      maxSourceAgeSec: MONTHLY_DISCLOSURE_SOURCE_MAX_AGE_SEC,
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  },
  "avant-reserves-api": {
    primaryInputKinds: ["http-json"],
    paramsSchema: noParamsSchema,
    sourceModel: "dynamic-mix",
    // Whole-token composition remains opaque. Gross longs, financing debts and
    // selected source observations are contextual only, never backing weights.
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    sharedSourceMode: "none",
    configValidation: configPolicy(["collateral-mix"], [2]),
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: {
      // Weekly Tuesday reserve snapshots (2026-08-25, 2026-09-01) with grace
      // for one missed period; the yield-refresh clock is not reserve freshness.
      maxSourceAgeSec: 10 * 86_400,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  },
  "coinbase-oned-por": declareAdapter(noParamsSchema, HTTP_PROTOCOL_V1, {
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_VALIDATION,
    provenance: {
      status: "active",
      rationale: "Ordinary public persisted GraphQL GET verified200 on 2026-10-03; exact Base ONED stock and complete published USDC wallets reconcile. Source-controlled query hash/schema drift fail closed with stable machine reasons, without HTML/stale/partial fallback. This remains issuer-attested telemetry, not independent financial assurance or funded redemption capacity.",
    },
  }),

} as const satisfies Record<LiveReserveAdapterKey, LiveReserveAdapterDescriptor>;

export const LIVE_RESERVE_ADAPTER_DESCRIPTOR_DECLARATIONS = Object.fromEntries(
  LIVE_RESERVE_ADAPTER_KEYS.map((key) => [key, ADAPTER_DECLARATIONS[key]]),
) as typeof ADAPTER_DECLARATIONS;
