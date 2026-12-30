import type {
  LiveReserveAdapterKey,
  LiveReserveAdapterMetadata,
  LiveReserveAdapterProvenance,
  LiveReserveAdapterStatus,
  LiveReserveAdapterValidationPolicy,
  LiveReserveEvidenceClass,
  LiveReserveSemantics,
  ReserveDisplayBadgeKind,
} from "../types/live-reserve-core";
import type { ReserveEvidenceSourceOriginClass } from "../types/report-card-evidence-journal";
import {
  ANY_FRESHNESS,
  DASHBOARD_SOURCE_MAX_AGE_SEC,
  DASHBOARD_VALIDATION,
  DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  DASHBOARD_VERIFIED_VALIDATION,
  DASHBOARD_WITH_UNKNOWN_CAP_VALIDATION,
  DISCLOSURE_SOURCE_MAX_AGE_SEC,
  DISCLOSURE_VALIDATION,
  LAGGED_MONTHLY_EXAMINATION_VALIDATION,
  LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
  LATE_MONTHLY_VERIFIED_VALIDATION,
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
} from "../types/live-reserve-adapter-policy";

export type { LiveReserveAdapterKey, LiveReserveAdapterMetadata, LiveReserveAdapterProvenance, LiveReserveAdapterStatus };

export const LIVE_RESERVE_ADAPTER_STATUS_VALUES = [
  "active",
  "staged",
  "retired",
  "parked",
] as const satisfies readonly LiveReserveAdapterStatus[];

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

// Kerne's hourly EIP-191-signed proof of reserves publishes
// `_meta.stale_threshold_seconds = 7800`, so an attestation older than that is
// stale rather than merely old.
const KERNE_ATTESTATION_MAX_AGE_SEC = 7_800;

const CONFIG_CURATED_VALIDATED = configPolicy(
  ["attestation-mix", "collateral-mix", "single-asset"],
  [1, 2],
);

// Share only exact capability combinations; params-gated telemetry stays explicit
// at its declaration so an ungated profile never grants it accidentally.
const NO_REDEMPTION_TELEMETRY = Object.freeze({
  capacity: "none",
  fee: "none",
} as const satisfies LiveReserveAdapterMetadata["redemptionTelemetry"]);
const DIRECT_CAPACITY_TELEMETRY = Object.freeze({
  capacity: "direct",
  fee: "none",
} as const satisfies LiveReserveAdapterMetadata["redemptionTelemetry"]);
const DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY = Object.freeze({
  capacity: "direct",
  fee: "current-bps",
} as const satisfies LiveReserveAdapterMetadata["redemptionTelemetry"]);
const PROXY_CAPACITY_TELEMETRY = Object.freeze({
  capacity: "proxy",
  fee: "none",
} as const satisfies LiveReserveAdapterMetadata["redemptionTelemetry"]);

function declareMetadata<
  const Profile extends LiveReserveAdapterMetadata,
  const Overrides extends Partial<LiveReserveAdapterMetadata> = Record<never, never>,
>(profile: Profile, overrides?: Overrides) {
  return {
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
} as const satisfies LiveReserveAdapterMetadata;

const ONCHAIN_SINGLE_ASSET_V2 = {
  ...ONCHAIN_SINGLE_ASSET_V1,
  configValidation: CONFIG_SINGLE_ASSET_V2,
  redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
} as const satisfies LiveReserveAdapterMetadata;

// Backing-only wrappers must select this profile, not inherit direct capacity.
const ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1 = {
  ...ONCHAIN_SINGLE_ASSET_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
} as const satisfies LiveReserveAdapterMetadata;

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
} as const satisfies LiveReserveAdapterMetadata;

const ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1 = {
  primaryInputKinds: ["onchain-evm"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  sharedSourceMode: "none",
  configValidation: CONFIG_COLLATERAL_V1,
  redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  validation: LATEST_STATE_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

const HTTP_DASHBOARD_COLLATERAL_V1 = {
  primaryInputKinds: ["http-json"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  preferredFreshnessMode: "verified",
  sharedSourceMode: "none",
  configValidation: CONFIG_COLLATERAL_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: DASHBOARD_WITH_UNKNOWN_CAP_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

const HTTP_DISCLOSURE_ATTESTATION_V1 = {
  primaryInputKinds: ["http-html"],
  sourceModel: "dynamic-mix",
  evidenceClass: "independent",
  sharedSourceMode: "none",
  configValidation: CONFIG_ATTESTATION_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: MONTHLY_VERIFIED_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

const HTTP_DISCLOSURE_ATTESTATION_V2 = {
  ...HTTP_DISCLOSURE_ATTESTATION_V1,
  sourceOriginClass: "independent-assurance",
  configValidation: CONFIG_ATTESTATION_V2,
  validation: LATE_MONTHLY_VERIFIED_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

// Same disclosure and origin class as V2, but for publishers whose month-end
// report lands weeks into the following month (measured 12-32 days across the
// 2026-01..07 cycles): the late-monthly 46.3-day cap degraded a healthy cycle
// for part of every month. See NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC.
const HTTP_DISCLOSURE_ATTESTATION_V3 = {
  ...HTTP_DISCLOSURE_ATTESTATION_V2,
  validation: NEXT_MONTH_VERIFIED_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

const HTTP_PROTOCOL_V1 = {
  primaryInputKinds: ["http-json"],
  sourceModel: "single-bucket",
  evidenceClass: "weak-live-probe",
  sharedSourceMode: "none",
  configValidation: CONFIG_PROTOCOL_V1,
  redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
  validation: DASHBOARD_VALIDATION,
} as const satisfies LiveReserveAdapterMetadata;

const ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1 = {
  ...ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1,
  redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
} as const satisfies LiveReserveAdapterMetadata;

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
} as const satisfies LiveReserveAdapterMetadata;

// Keys are kept in exact LIVE_RESERVE_ADAPTER_KEYS registration order
// (shared/types/live-reserve-core.ts) so this module carries zero Zod import
// while preserving canonical iteration order (verified by schema tests).
const ADAPTER_METADATA_DECLARATIONS = {
  "spark-usdc-v1-inventory": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "forest-road-reserve-manager": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "leverup-lvusd": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "not-applicable",
    provenance: {
      status: "active",
      rationale: "Bound to lvusd-leverup: reviewed LVUSD-only Monad vault census and pinned supply reconciliation exclude LVMON and MON staking, fail closed on registry or identity drift, and retain measured undercollateralization without allowlisting the deficit or inferring redemption capacity.",
    },
  }),
  "hylo-solana": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    primaryInputKinds: ["onchain-solana"],
    preferredFreshnessMode: "not-applicable",
  }),
  "3jane-usd3": declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1),
  "anchorage-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  accountable: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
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
  "agora-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  // Axis publishes issuer asset classes on the transparency dashboard API
  // (transparency-api.axis.to), the same payload the Next.js page embeds; the
  // HTML page itself geo-restricts Worker egress to a "not available in your
  // region" shell since 2026-10-30, so the JSON API is the reviewed feed.
  // Verified freshness requires the payload's own `last_updated`; the large
  // unclassified hedge share is deliberately uncapped so the one residual row
  // stays visible instead of degrading every snapshot.
  "axis-issuer-classes": declareMetadata({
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
  "moc-doc": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    sourceOriginClass: "onchain-observation",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "moc-v3-buckets": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
  }),
  // asUSDF withdrawals are delayed rather than provably immediate, so the
  // net USDF balance backing the shares is composition evidence, not capacity.
  "astherus-earn-wrapper": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1),
  "attestation-pdf-index": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V1, {
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    // Quarterly publishers (Ripio wFIAT) inherit the lagged-quarterly cap;
    // monthly publishers tighten it per coin via `scoring.maxSourceAgeSec`.
    validation: LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
  }),
  "myrc-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V1, {
    provenance: {
      status: "staged",
      rationale: "MYRC retains reviewed report replay pending a new examination inside its source-age budget.",
      parkedSince: "2026-11-04",
      nextReview: "2027-05-04",
    },
    primaryInputKinds: ["http-json"],
    sourceOriginClass: "independent-assurance",
    sharedSourceMode: "source-invariant",
    preferredFreshnessMode: "verified",
  }),
  "audd-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2, {
    // ASRS 4400 agreed-upon procedures: the report explicitly disclaims an
    // assurance opinion, so the evidence class stays static-validated with
    // issuer-attested origin instead of the independent class.
    // V3 binds the reviewed October report generation; admission is unchanged.
    configValidation: configPolicy(["attestation-mix"], [2, 3]),
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    sourceOriginClass: "issuer-attested",
  }),
  "audx-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  // BRLA's official report index is the Notion transparency page fetched as
  // HTML (host/reachability gate); the pinned evidence is the Notion
  // loadPageChunk/getSignedFileUrls record maps plus the reviewed PDF bytes.
  // Notion file blocks for July-October 2026 appeared 24, 16, 16 and 16 days
  // after month-end. Use the next-month budget from the report balance clock.
  "brla-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3, {
    configValidation: CONFIG_ATTESTATION_V3,
  }),
  "cadd-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  // Live issuer balance-sheet feed (cash + Treasury vs on-chain liability) with
  // measured composition and a verified observation timestamp. The evidence
  // class mirrors the frax-balance-sheet / tether-transparency issuer
  // balance-sheet precedent: independent *measurement* of an issuer-published
  // feed, not third-party assurance, hence the issuer-attested origin class.
  "bridge-transparency": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    validation: DASHBOARD_VALIDATION,
  }),
  btcfi: declareMetadata(HTTP_PROTOCOL_V1, {
    evidenceClass: "independent",
    configValidation: CONFIG_COLLATERAL_V1,
    validation: LATEST_STATE_VALIDATION,
  }),
  "cap-vault": declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: CONFIG_PROTOCOL_V1,
  }),
  "chainlink-nav": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // P5: native fund-share exposure only; portfolio scope emits a scoring-degraded warning.
    preferredFreshnessMode: "verified",
    configValidation: CONFIG_SINGLE_ASSET_V1_V2,
    validation: TIMESTAMPED_FEED_VALIDATION,
  }),
  "jpmorgan-nav": {
    primaryInputKinds: ["http-html"],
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
  "chronicle-nav": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // P5: native fund-share exposure only (ACRDX/STAC/BUIDL); portfolio scope
    // emits a scoring-degraded warning like chainlink-nav.
    sourceOriginClass: "independent-assurance",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "chainlink-por": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // v3 clean cutover: exact liability roster and source-reviewed circulation
    // clock admission. Missing circulation temporal review withholds the ratio.
    configValidation: CONFIG_ATTESTATION_V3,
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "circle-transparency": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V1, {
    preferredFreshnessMode: "verified",
    configValidation: CONFIG_ATTESTATION_V1_V2,
    validation: {
      // Circle publishes the reserve chart weekly, not on its monthly assurance cadence.
      // Allow one day for the weekly chart refresh.
      maxSourceAgeSec: WEEKLY_SOURCE_MAX_AGE_SEC + 86_400,
      allowedFreshnessModes: VERIFIED_OR_UNVERIFIED_FRESHNESS,
    },
  }),
  "collateral-positions-api": {
    primaryInputKinds: ["http-json"],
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
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    sourceOriginClass: "reviewed-curation",
    preferredFreshnessMode: "not-applicable",
    sharedSourceMode: "none",
    configValidation: CONFIG_COLLATERAL_V1,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_VALIDATION,
  },
  "usdai-hub": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    sourceOriginClass: "onchain-observation",
    // V2 excludes legacy mixed-head reserve and implementation observations.
    configValidation: CONFIG_SINGLE_ASSET_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "dola-inverse": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    // The adapter reads the Inverse PSM's own supply() and the sUSDS vault's
    // maxWithdraw() for it, which the DOLA -> USDS sell is paid out of, so
    // capacity is a direct measurement rather than a proxy for FiRM collateral.
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "erc4626-single-asset": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    configValidation: CONFIG_SINGLE_ASSET_V1_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "escrow-balance": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    // The single read or bounded all-or-nothing sum measures the escrow or
    // issuance state the redemption is actually paid against, so the result is
    // direct capacity rather than a backing proxy; optional redemptionFee reads
    // emit current-bps telemetry for coins whose fee is contract-settable.
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  ethena: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    // The adapter reads the EthenaMinting contract's own USDT/USDC balances,
    // which redemptions are paid out of, so capacity is a direct measurement
    // rather than a proxy for the collateral basket.
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  }),
  "ethena-whitelabel": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    configValidation: CONFIG_COLLATERAL_V2,
  }),
  "evm-branch-balances": declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "current-bps" },
  }),
  "parallelizer-balances": declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    // V2 binds each deployment's dependent waves to one chain-local block.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "alchemix-myt": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    // The MYT vaults back V3 issuance only, not all alUSD, and the framework has
    // no partial-liability scope: the composition is display-only, never scored.
    evidenceClass: "weak-live-probe",
    provenance: {
      status: "active",
      rationale: "Reads each Alchemix V3 MYT (Morpho VaultV2) on-chain adapter roster and realAssets() at one hash-pinned block per chain; totalAssets() must equal the rate-capped real assets. Whole-vault weights; unreviewed adapters publish unlinked high risk. Share balances and summed totalSyntheticsIssued() are metadata only. No collateralization ratio and no redemption telemetry.",
    },
  }),
  "europ-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2, {
    // Schuman's official report discovery source is its WordPress media API (JSON).
    primaryInputKinds: ["http-json"],
    // Schuman's reviewed reports are quarterly and land up to 49 days after
    // quarter end. See LAGGED_QUARTERLY_ATTESTATION_SOURCE_MAX_AGE_SEC.
    validation: LAGGED_QUARTERLY_ATTESTATION_VALIDATION,
  }),
  "xdai-bridge": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1),
  "xpr-account-balances": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  falcon: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  "fdusd-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2),
  "fidd-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  "flying-tulip-ftusd": {
    primaryInputKinds: ["http-json"],
    sourceModel: "dynamic-mix",
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
    sharedSourceMode: "none",
    // V2 excludes retained reviewed-only books after an unreviewed chain appeared.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: NO_REDEMPTION_TELEMETRY,
    validation: DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  },
  "frax-balance-sheet": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "issuer-attested",
    displayBadgeKind: "proof",
    configValidation: configPolicy(["attestation-mix"], [4]),
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  fx: declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    preferredFreshnessMode: "not-applicable",
    redemptionTelemetry: PROXY_CAPACITY_TELEMETRY,
  }),
  "gemini-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2, {
    // Gemini's /dollar attestation list loads from its public Contentful
    // delivery collection (content_type=gusdAttestation), so the reviewed
    // official index is JSON rather than server-rendered HTML.
    primaryInputKinds: ["http-json"],
    // BPM issues each monthly examination 30-41 days after its as-of date, so
    // the shared 46-day late-monthly cap cannot be met for ~16 days of every
    // cycle; see LAGGED_MONTHLY_EXAMINATION_SOURCE_MAX_AGE_SEC.
    validation: LAGGED_MONTHLY_EXAMINATION_VALIDATION,
  }),
  "sodax-sonic": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    evidenceClass: "weak-live-probe",
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
    provenance: {
      status: "staged",
      rationale: "The Sonic borrower census describes new bnUSD, not the tracked legacy ICON bnUSD(old) liability. The legacy binding is suspended pending an identity-bound source review; any new-token activation also requires complete Stability Fund and issuance/bridge scope.",
    },
  }),
  gho: declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: configPolicy(["protocol-reserve"], [3]),
  }),
  "hive-hbd-protocol": declareMetadata(HTTP_INDEXED_SINGLE_BUCKET_V1, {
    configValidation: CONFIG_PROTOCOL_V1,
  }),
  // The vault's exit is a monthly epoch redemption whose stressed depth is
  // not observable on-chain; publishing capacity from NAV would fabricate it.
  "idle-cdo-epoch-variant": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1),
  infinifi: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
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
  "issuer-attested-report": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2, {
    // Hash-pinned issuer-signed reports (BRLV Fact Finance PoR memo, AUDM
    // issuer-CEO attestation): non-independent tiers, so the evidence class
    // stays static-validated with issuer-attested origin.
    // V3 binds the reviewed September report generation; admission is unchanged.
    configValidation: configPolicy(["attestation-mix"], [2, 3]),
    sourceModel: "validated-static",
    evidenceClass: "static-validated",
    sourceOriginClass: "issuer-attested",
  }),
  jupusd: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    // Reject legacy packets that normalized only the readable holdings.
    configValidation: CONFIG_COLLATERAL_V2,
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "kava-cdp": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    // Complete valuation and typed collateral amounts are required by v2.
    configValidation: CONFIG_COLLATERAL_V2,
    // The legacy CDP's exit is borrower repay-only (no holder-facing
    // redemption route), so the profile's no-telemetry policy is intentional.
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  "kerne-signed-por": declareMetadata(HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "verified",
    provenance: {
      status: "staged",
      rationale: "Staged for pre-launch kusd-kerne through 2027-03-09. If retained at listing review, recheck the issuer's 2026-11-12 signer rotation and test the new pin with the signed unix_timestamp field before activation (#2816). The adapter expects timestamp and still pins the previous signer. Activation also requires runtime-price PASS and separate proof of all PSM assets, native liabilities and legal-book scope. A signature and selected holdings alone cannot establish full coverage.",
      parkedSince: "2026-09-09",
      nextReview: "2027-03-09",
    },
    validation: {
      maxSourceAgeSec: KERNE_ATTESTATION_MAX_AGE_SEC,
      allowedFreshnessModes: VERIFIED_ONLY_FRESHNESS,
    },
  }),
  "krwq-custodian": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
  }),
  "liquity-v1": declareMetadata(ONCHAIN_SINGLE_ASSET_V2),
  "liquity-native-active-pool": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    configValidation: CONFIG_COLLATERAL_V2,
    // Gross debt and system TCR do not measure executable eligible-Trove debt;
    // only a config with `redemption` params reads the eligible part.
    redemptionTelemetry: { capacity: "direct", capacityParamsGated: true, fee: "current-bps" },
  }),
  "liquity-v2-branches": declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    configValidation: CONFIG_COLLATERAL_V1_V2,
  }),
  m0: declareMetadata(HTTP_PROTOCOL_V1, {
    // Subject-bound: gateway collateral is M backing, not an extension's M custody.
    evidenceClass: "independent",
    preferredFreshnessMode: "verified",
  }),
  "m0-wrapper-underlying": declareMetadata(ONCHAIN_SINGLE_ASSET_V1),
  "m0-solana-wrapper": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    primaryInputKinds: ["onchain-solana"],
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
  }),
  "makina-strategy": {
    primaryInputKinds: ["http-json"],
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
  "maple-syrup-pool": declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "verified",
    // The daily USTB fund price dates the split.
    validation: {
      ...VERIFIED_ONLY_VALIDATION,
      maxSourceAgeSec: DISCLOSURE_SOURCE_MAX_AGE_SEC,
      maxUnknownExposurePct: MATERIAL_UNKNOWN_EXPOSURE_PCT,
    },
  }),
  "megausd-custody": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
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
  "megausd-custody-onchain": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  mento: declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    // Per-coin on-chain redemption reads (broker-pool/liquity-v2-cr/fpmm-pool)
    // make the adapter's output coin-specific, so results can no longer be
    // shared across coins within a run.
    // v3: keyed collateral identities preserve native/bridge contributions;
    // dashboard-vs-CDP coherence and collateral-mix semantics are unchanged.
    configValidation: configPolicy(["collateral-mix"], [3]),
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  // One pinned Multicall batch reads the Lender's immutable wiring, both
  // holdings, the protocol oracle and the debt/supply counters; the PSM sell
  // capacity is the Lender's own freePsmAssets accounting, cross-bounded by the
  // sUSDS payout ceiling, so both capacity and the 0 bps fee are direct same-run
  // measurements rather than a proxy for the CDP collateral.
  "monolith-lender": declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  "monetrix-hypercore": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "origin-vault-balances": declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1),
  "quantoz-transparency": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V1),
  "re-metrics": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    primaryInputKinds: ["onchain-evm"],
    // V4 reads the documented wallets and the attested off-chain feed on chain.
    configValidation: configPolicy(["collateral-mix"], [4]),
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VERIFIED_VALIDATION,
  }),
  "resupply-pairs": declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1),
  "reserve-protocol-dtf": declareMetadata(ONCHAIN_DYNAMIC_MIX_DIRECT_CAPACITY_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  reservoir: declareMetadata(ONCHAIN_DYNAMIC_MIX_CURRENT_FEE_V1, {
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
  "rlusd-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  "sgforge-coinvertible": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V1, {
    sourceModel: "single-bucket",
    preferredFreshnessMode: "verified",
    validation: DISCLOSURE_VALIDATION,
  }),
  "saturn-pyusdx": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    configValidation: configPolicy(["collateral-mix"], [3]),
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "saturn-susdat": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "verified",
    validation: VERIFIED_ONLY_VALIDATION,
  }),
  "sbc-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V2),
  "usda-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  "solstice-attestation": declareMetadata(HTTP_PROTOCOL_V1, {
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
  "single-asset": declareMetadata(HTTP_PROTOCOL_V1, {
    primaryInputKinds: ["http-json", "onchain-evm"],
    configValidation: CONFIG_SINGLE_ASSET_V2,
    // HTTP quantities remain unverified whole-reserve observations: a chain
    // supply clock is not a bank-reserve clock. On-chain reads prove liveness only.
    validation: { allowedFreshnessModes: ANY_FRESHNESS },
  }),
  "sky-makercore": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sharedSourceMode: "source-invariant",
    // V3 excludes unpinned LitePSM identity, fee and pocket-balance packets.
    configValidation: configPolicy(["collateral-mix"], [3]),
    redemptionTelemetry: DIRECT_CAPACITY_TELEMETRY,
  }),
  "solomon-chancery": {
    primaryInputKinds: ["http-json"],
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
  "superstate-liquidity": declareMetadata(ONCHAIN_SINGLE_ASSET_V1, {
    // P5: USTB's single slice names the fund share, not its underlying securities.
    preferredFreshnessMode: "verified",
    validation: TIMESTAMPED_FEED_VALIDATION,
  }),
  "paxos-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3, {
    // PAXG/PYUSD/USDG/USDP resolve through the same paxos.com Framer site and
    // the identical script_main module, so one run's fetched payloads are
    // valid for every product; per-product index/page/PDF URLs still differ
    // and stay per-coin.
    sharedSourceMode: "source-invariant",
  }),
  "straitsx-independent-assurance": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3),
  "river-protocol-info": declareMetadata(HTTP_PROTOCOL_V1, {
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
  "tether-transparency": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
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
  "united-por": declareMetadata(HTTP_PROTOCOL_V1, {
    evidenceClass: "independent",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_VALIDATION,
  }),
  "usdgo-transparency": declareMetadata(HTTP_DISCLOSURE_ATTESTATION_V3, {
    configValidation: configPolicy(["attestation-mix"], [3]),
  }),
  "usdai-proof-of-reserves": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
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
  "usd1-bundle-oracle": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    // v4 binds the ratio to original state clocks for every included liability.
    configValidation: CONFIG_SINGLE_ASSET_V4,
    validation: {
      maxSourceAgeSec: DISCLOSURE_SOURCE_MAX_AGE_SEC,
      allowedFreshnessModes: VERIFIED_ONLY_FRESHNESS,
    },
  }),
  "usdd-data-platform": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    // v2: collateral rows dropping `lockedValue` fail the sync closed instead
    // of being silently summed as zero.
    configValidation: CONFIG_COLLATERAL_V1_V2,
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: DASHBOARD_VALIDATION,
  }),
  "usdtb-transparency": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    validation: DASHBOARD_VALIDATION,
  }),
  "usdxl-facilitators": declareMetadata(ONCHAIN_DYNAMIC_MIX_NO_TELEMETRY_V1, {
    preferredFreshnessMode: "not-applicable",
    redemptionTelemetry: DIRECT_CAPACITY_CURRENT_FEE_TELEMETRY,
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  yamato: declareMetadata(ONCHAIN_SINGLE_ASSET_V1),
  "youves-tezos": declareMetadata(HTTP_DASHBOARD_COLLATERAL_V1, {
    sourceOriginClass: "onchain-observation",
    preferredFreshnessMode: "not-applicable",
    // The legacy CDP's exit is borrower repay-only (no holder-facing
    // redemption route on a long-depegged token), so the profile's
    // no-telemetry policy is intentional.
    validation: LATEST_STATE_WITH_UNKNOWN_CAP_VALIDATION,
  }),
  // v3 retains v2's required supply and binds freshness to every used clock.
  // Older packets cannot distinguish capture time from material pricing time.
  "zephyr-scanner": declareMetadata(HTTP_PROTOCOL_V1, {
    configValidation: CONFIG_PROTOCOL_V3,
  }),
  "dgld-gold-mapper": declareMetadata(HTTP_PROTOCOL_V1, {
    sourceOriginClass: "issuer-attested",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_NO_UNKNOWN_VALIDATION,
  }),
  "matrixdock-frs": declareMetadata(ONCHAIN_SINGLE_ASSET_NO_TELEMETRY_V1, {
    evidenceClass: "weak-live-probe",
    sourceOriginClass: "issuer-attested",
  }),
  "icp-gldt": declareMetadata(HTTP_INDEXED_SINGLE_BUCKET_V1, {
    preferredFreshnessMode: "not-applicable",
  }),
  "onre-holdings-csv": {
    primaryInputKinds: ["http-html"],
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
  "coinbase-oned-por": declareMetadata(HTTP_PROTOCOL_V1, {
    sourceOriginClass: "issuer-attested",
    preferredFreshnessMode: "verified",
    configValidation: CONFIG_SINGLE_ASSET_V1,
    validation: DASHBOARD_VERIFIED_VALIDATION,
    provenance: {
      status: "active",
      rationale: "Ordinary public persisted GraphQL GET verified200 on 2026-10-03; exact Base ONED stock and complete published USDC wallets reconcile. Source-controlled query hash/schema drift fail closed with stable machine reasons, without HTML/stale/partial fallback. This remains issuer-attested telemetry, not independent financial assurance or funded redemption capacity.",
    },
  }),
} as const satisfies Record<LiveReserveAdapterKey, LiveReserveAdapterMetadata>;

const ACTIVE_PROVENANCE = {
  status: "active",
  rationale: "Bound by at least one active stablecoin liveReservesConfig.",
} as const satisfies LiveReserveAdapterProvenance;

export function inferReserveDisplayBadgeKindFromEvidenceClass(
  evidenceClass: LiveReserveEvidenceClass,
): ReserveDisplayBadgeKind {
  switch (evidenceClass) {
    case "independent":
      return "live";
    case "static-validated":
      return "curated-validated";
    case "weak-live-probe":
      return "proof";
    default:
      throw new Error(`Unsupported live-reserve evidence class: ${String(evidenceClass)}`);
  }
}

type LiveReserveAdapterMetadataDeclarationMap = typeof ADAPTER_METADATA_DECLARATIONS;

export type LiveReserveAdapterMetadataMap = {
  [K in LiveReserveAdapterKey]: LiveReserveAdapterMetadataDeclarationMap[K] & {
    key: K;
    sourceOriginClass: ReserveEvidenceSourceOriginClass;
    displayBadgeKind: ReserveDisplayBadgeKind;
    provenance: LiveReserveAdapterProvenance;
  };
};

export const LIVE_RESERVE_ADAPTER_METADATA = Object.fromEntries(
  Object.entries(ADAPTER_METADATA_DECLARATIONS).map(([key, declaration]) => {
    const provenance = "provenance" in declaration ? declaration.provenance : ACTIVE_PROVENANCE;
    const sourceOriginClass =
      "sourceOriginClass" in declaration ? declaration.sourceOriginClass : "unknown";
    const displayBadgeKind =
      "displayBadgeKind" in declaration
        ? declaration.displayBadgeKind
        : inferReserveDisplayBadgeKindFromEvidenceClass(declaration.evidenceClass);
    return [
      key,
      {
        ...declaration,
        key,
        sourceOriginClass,
        provenance,
        displayBadgeKind,
      },
    ];
  }),
) as LiveReserveAdapterMetadataMap;

export function getLiveReserveAdapterMetadata(
  adapterKey: string,
): LiveReserveAdapterMetadataMap[LiveReserveAdapterKey] | null {
  if (!Object.prototype.hasOwnProperty.call(LIVE_RESERVE_ADAPTER_METADATA, adapterKey)) return null;
  return LIVE_RESERVE_ADAPTER_METADATA[adapterKey as LiveReserveAdapterKey];
}

/**
 * The adapter's declared validation policy, or `undefined` when the adapter
 * declares none. Callers that need an effective bound must apply their own
 * default; this returns exactly what the declaration states.
 */
export function getLiveReserveAdapterValidationPolicy(
  adapterKey: LiveReserveAdapterKey,
): LiveReserveAdapterValidationPolicy | undefined {
  const metadata = LIVE_RESERVE_ADAPTER_METADATA[adapterKey];
  return "validation" in metadata ? metadata.validation : undefined;
}

/**
 * Effective unknown-exposure ceiling: the adapter's declared cap when it states
 * one, otherwise the shared materiality threshold every basket adapter is held
 * to. Use this instead of re-deriving the fallback per adapter.
 */
export function getLiveReserveAdapterMaxUnknownExposurePct(
  adapterKey: LiveReserveAdapterKey,
): number {
  return getLiveReserveAdapterValidationPolicy(adapterKey)?.maxUnknownExposurePct ?? MATERIAL_UNKNOWN_EXPOSURE_PCT;
}

export type Erc4626MorphoLiquiditySource = "morpho-vault-v1" | "morpho-vault-v2";

/**
 * Zero-Zod guard for ERC-4626 Morpho lender-book capability so V9 and overview
 * callers never pull the Zod params graph just to inspect `redemptionLiquidity.source`.
 */
export function getErc4626MorphoLiquiditySource(
  params: Record<string, unknown> | undefined,
): Erc4626MorphoLiquiditySource | null {
  if (!params || typeof params !== "object") return null;
  const liquidity = params.redemptionLiquidity;
  if (!liquidity || typeof liquidity !== "object" || Array.isArray(liquidity)) return null;
  const source = (liquidity as Record<string, unknown>).source;
  return source === "morpho-vault-v1" || source === "morpho-vault-v2" ? source : null;
}
