import type {
  MintAuthorityConfidence,
  MintAuthorityMintPath,
  MintAuthorityPosture,
} from "./mint-authority-vocabulary";
import type {
  MintAuthorityControl,
  MintAuthorityProfile,
} from "./stablecoin-meta-control-schemas";
import type {
  CoinNotice,
  StablecoinLink,
} from "./stablecoin-meta-primitives";
import type {
  StablecoinMeta,
} from "./stablecoin-meta-schemas";
import type { ListingClass } from "./stablecoin-taxonomy";

export type { MintAuthorityConfidence, MintAuthorityMintPath, MintAuthorityPosture } from "./mint-authority-vocabulary";

export type MintAuthorityClientControlSummary = Pick<
  MintAuthorityControl,
  | "chain"
  | "address"
  | "label"
  | "role"
  | "authorityType"
  | "directMintAbility"
  | "threshold"
  | "signerCount"
  | "timelockDelaySec"
  | "capDescription"
  | "canRaiseCap"
  | "modulesOrGuardsStatus"
  | "keyCustodyAttestation"
>;

export interface MintAuthorityClientSummary {
  mintPath: MintAuthorityMintPath;
  authorityPosture: MintAuthorityPosture;
  confidence: MintAuthorityConfidence;
  summary: string;
  /** Authored summary-layer verdict; overrides the generated one on the detail card. */
  headline?: string;
  inheritedFrom?: string;
  mintIncidents?: MintAuthorityProfile["mintIncidents"];
  controls?: MintAuthorityClientControlSummary[];
  /** Detail-only census metadata, present when the rendered control list is bounded. */
  totalControlCount?: number;
  controlCensusUrl?: string;
  sources?: StablecoinLink[];
  reviewedAt?: string;
  sourceFreeRationale?: string;
  unresolvedQuestions?: string[];
}

/** Present only on the detail-page projection; the generated cross-coin payload omits labels. */
export type MintAuthorityCoverageControlSummary = Omit<
  MintAuthorityClientControlSummary,
  "chain" | "address" | "role" | "capDescription" | "label"
> & { label?: string };

export type MintAuthorityCoverageSummary = Pick<
  MintAuthorityClientSummary,
  "mintPath" | "authorityPosture" | "confidence" | "inheritedFrom" | "mintIncidents"
> & {
  controls?: MintAuthorityCoverageControlSummary[];
};

type BlacklistClientStatus = NonNullable<StablecoinMeta["blacklistabilityReview"]>["reviewedStatus"];
type GeniusSourceProfile = NonNullable<StablecoinMeta["genius"]>;

export const GENIUS_CLIENT_PROFILE_FIELDS = ["authorizationStatus"] as const satisfies ReadonlyArray<
  keyof GeniusSourceProfile
>;

export const GENIUS_COMPLIANCE_PROFILE_FIELDS = [
  "applicability",
  "applicabilityBasis",
  "authorizationStatus",
  "issuerPathway",
  "issuerEntity",
  "issuerDomicile",
  "licensingRegulator",
  "primaryFederalRegulator",
  "stateRegulator",
  "foreignExceptionStatus",
  "foreignExceptionEvidence",
  "enforcementStatus",
  "daspOfferSaleStatus",
  "reserveDisclosurePresent",
  "reserveDisclosureUrl",
  "redemptionPolicyPresent",
  "monthlyAttestationPresent",
  "notes",
  "references",
  "negativeEvidenceReview",
  "reviewer",
  "reviewedAt",
] as const satisfies ReadonlyArray<keyof GeniusSourceProfile>;

/** Eager compliance-table posture; long-form evidence stays in per-coin detail. */
export const GENIUS_COMPLIANCE_SUMMARY_FIELDS = [
  "applicability",
  "authorizationStatus",
  "issuerPathway",
  "issuerEntity",
  "issuerDomicile",
  "licensingRegulator",
  "primaryFederalRegulator",
  "stateRegulator",
  "foreignExceptionStatus",
  "foreignExceptionEvidence",
  "enforcementStatus",
  "daspOfferSaleStatus",
  "reserveDisclosurePresent",
  "reserveDisclosureUrl",
  "redemptionPolicyPresent",
  "monthlyAttestationPresent",
  "reviewer",
  "reviewedAt",
] as const satisfies ReadonlyArray<keyof GeniusSourceProfile>;

export type GeniusClientProfile = Pick<GeniusSourceProfile, (typeof GENIUS_CLIENT_PROFILE_FIELDS)[number]>;

export type GeniusComplianceProfile = Pick<GeniusSourceProfile, (typeof GENIUS_COMPLIANCE_PROFILE_FIELDS)[number]>;

export type GeniusComplianceSummary = Pick<GeniusSourceProfile, (typeof GENIUS_COMPLIANCE_SUMMARY_FIELDS)[number]>;

/** Canonical source fields in the cross-coin list projection. */
export const STABLECOIN_CLIENT_LIST_FIELDS = [
  "id",
  "name",
  "symbol",
  "protocolSlug",
  "flags",
  "infrastructures",
  "mechanismArchetype",
  "variantOf",
  "variantKind",
  "expectedLaunchDate",
  "commodityOunces",
  "status",
  "frozenAt",
  "launchDate",
  "launchPhase",
] as const satisfies ReadonlyArray<keyof StablecoinMeta>;

/** Canonical source fields in each on-demand detail projection. */
export const STABLECOIN_CLIENT_DETAIL_FIELDS = [
  "oneLiner",
  "marketAvailability",
  "implementationLaunchDate",
  "geckoId",
  "protocolSlug",
  "listingStatusReview",
  "notices",
  "pegReferenceId",
  "milestones",
  "dateHistory",
  "infrastructures",
  "mica",
  "genius",
  "yieldConfig",
  "reserves",
  "collateralQuality",
  "custodyModel",
  "mechanismArchetypeReview",
  "variantOf",
  "variantKind",
  "archetypeOverride",
] as const satisfies ReadonlyArray<keyof StablecoinMeta>;

type StablecoinClientSourceField = Exclude<(typeof STABLECOIN_CLIENT_DETAIL_FIELDS)[number], "genius">;

export type ClientMintAuthorityStatus =
  | "no-privileged-mint"
  | "governed-mint"
  | "multisig-mint"
  | "issuer-or-backend-mint"
  | "bridge-mint"
  | "inherited-authority"
  | "unknown";

/** A state-bearing curated notice in the list projection; its message and sources stay in the detail projection. */
export type StablecoinClientAlert = Pick<CoinNotice, "type" | "title" | "kind" | "deadline" | "asOf" | "chains">;

export type StablecoinClientListMeta = Pick<StablecoinMeta, (typeof STABLECOIN_CLIENT_LIST_FIELDS)[number]> & {
  /** Chain IDs are derived from contracts and tradedContracts at build time. */
  chainIds?: string[];
  listingClass: ListingClass;
  /** Authored variant, manual dependency, or reserve coinId evidence; not proof of a published edge. */
  hasAuthoredDependencyEvidence: boolean;
  /** Compact cross-coin badges; detail evidence remains on the loaded projection. */
  custodyModel?: StablecoinMeta["custodyModel"];
  blacklistStatus?: BlacklistClientStatus;
  mintAuthorityStatus?: ClientMintAuthorityStatus;
  mintAuthoritySummary?: MintAuthorityCoverageSummary;
  liveReserveAdapter?: NonNullable<StablecoinMeta["liveReservesConfig"]>["adapter"];
  /** Curated reserve slices exist; presence only, the slices stay in the detail projection. */
  hasCuratedReserves?: boolean;
  /** Compact yield taxonomy badge; source-specific yield configuration stays in detail. */
  yieldType?: NonNullable<StablecoinMeta["yieldConfig"]>["yieldType"];
  /** Danger, paused, deadline and other chain-scoped notices in authored order (never resolved history), for cross-coin state chips and chain pages; messages and sources stay in detail. */
  alerts?: StablecoinClientAlert[];
};

export type StablecoinClientDetailMeta = StablecoinClientListMeta &
  Pick<StablecoinMeta, StablecoinClientSourceField> & {
    genius?: GeniusComplianceProfile;
    reserveCompositionScope?: "scoped-report" | "selected-holdings" | "allocation-unavailable" | "nominal-issuance-paths";
  };

/**
 * Client-side metadata contract. The eagerly loaded shape is the compact list;
 * detail fields are optional because they arrive through loadClientStablecoinDetail.
 */
export type StablecoinClientMeta = StablecoinClientDetailMeta;
