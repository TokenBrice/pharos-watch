import { describe, expect, it } from "vitest";
import ceurComplianceSource from "@shared/data/stablecoins/domains/compliance/ceur-celo.json";
import cusdComplianceSource from "@shared/data/stablecoins/domains/compliance/cusd-celo.json";
import gbpmComplianceSource from "@shared/data/stablecoins/domains/compliance/gbpm-mento.json";
import jpymComplianceSource from "@shared/data/stablecoins/domains/compliance/jpym-mento.json";
import xsgdComplianceSource from "@shared/data/stablecoins/domains/compliance/xsgd-straitsx.json";
import xusdComplianceSource from "@shared/data/stablecoins/domains/compliance/xusd-straitsx.json";
import type { ReserveSlice } from "@shared/types/reserves";
import {
  buildSafetyScoreV9ReviewedCuratedFallbackReserveRows,
  buildSafetyScoreV9ReviewedStandaloneReserveRows,
  buildSafetyScoreV9ReviewedAuditedFallbackReserveRows,
  buildSafetyScoreV9ReviewedStaticReserveRows,
  type V9ExtensionRegistryMeta,
  buildSafetyScoreV9BaselineExtensionFromNormalizedInput,
  buildSafetyScoreV9BaselineExtension,
} from "../safety-score-v9/extension";
import { deriveSafetyScoreV9PegScore, compileSafetyScoreV9FactSetFromNormalizedInput } from "../safety-score-v9/fact-set";
import { hasPublishedReserveReconciliationEvidence, resolveSafetyScoreV9AssetIssuerKey } from "../safety-score-v9/extension-mint";
import { resolveV9MintControlGroupSeverity } from "@shared/lib/safety-score-v9/evaluate-set";
import { addReviewedStaticReserveEvidence, resolveReviewedReserveAdmission } from "../safety-score-v9/extension-reserves";
import {
  conservativeDateEndSec,
  reviewedObservationState,
  accessEvidenceObservationState,
  boundedObservedAt,
  confidenceForResearch,
  maximumObservedAt,
  notApplicableStatus,
  projectControlAuthority,
  requiredStatus,
  researchReviewObservationState,
  reviewedKeyCustody,
} from "../safety-score-v9/extension-shared";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import {
  LIVE_RESERVES_CONFIG,
  eligibleReserveMeta as reserveMetaFixture,
  mintMeta,
} from "./safety-score-v9-reserve-admission.test-support";
import { V9_ACCESS_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/access-posture";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { sha256HexFromUtf8Chunks } from "../hash";
import { transferMaterialScope } from "../safety-score-v9/extension-access-lookthrough";
import { makeV9FixedInput, makeV9ThreeAssetFixedInput, makeV9TwoAssetFixedInput } from "../../test-helpers/v9-fixed-input";
import { MintAuthorityProfileSchema, BridgeRouteRiskProfileSchema } from "@shared/types/stablecoin-meta-control-schemas";
import type { MintAuthorityKeyCustodyAttestation, MintAuthorityControl, MintAuthorityProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { gradeEconomicControlAuthority } from "@shared/lib/safety-score-v9/control-mint-grade";
import { makeDeploymentControl, makeReviewedMintInput } from "@shared/lib/__tests__/safety-score-v9-fixtures.test-support";
import { normalizeSafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import feusdRisk from "@shared/data/stablecoins/domains/risk-review/feusd-felix.json";
import { effectiveAuthoritySignatureRequirement } from "@shared/lib/safety-score-v9/control-scope";
import { validateMintBridgeOwnership } from "@shared/lib/stablecoins/mint-bridge-ownership";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import {
  V9AuthoredNegativeIncidentReviewSchema,
  V9NegativeIncidentReviewSchema,
} from "@shared/types/safety-score-v9-incidents";
import { routeSafetyScoreV9NegativeIncidentReviews } from "../safety-score-v9/extension-incidents";
import { reviewedScope } from "@shared/lib/__tests__/safety-score-v9-control-scope.test-support";

const CLOCK_SEC = Date.UTC(2026, 6, 17) / 1_000;
const WINDOW_SEC = Math.ceil(3 * 365.25 * 86_400);

function eligibleReserveMeta(overrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta {
  const base = reserveMetaFixture();
  return {
    ...base,
    proofOfReserves: {
      ...base.proofOfReserves!,
      latestReport: {
        ...base.proofOfReserves!.latestReport!,
        sources: [{ label: "Independent LLP signed examination", url: "https://example.com/report.pdf" }],
      },
    },
    ...overrides,
  };
}

const withIssuer = (id: string, issuerEntity: string): [string, V9ExtensionRegistryMeta] =>
  [id, mintMeta(id, { genius: { issuerEntity } as V9ExtensionRegistryMeta["genius"] })];

const issuerMembers = (assetIds: readonly string[], pathKey: string, byId: ReadonlyMap<string, V9ExtensionRegistryMeta>) =>
  assetIds.map((assetId) => ({ assetId, pathKey, assetIssuerKey: resolveSafetyScoreV9AssetIssuerKey(assetId, byId) }));

describe("shared extension evidence helpers", () => {
  it("keeps limited reviews bounded and resolves year-only evidence through year end", () => {
    expect(reviewedObservationState("limited")).toBe("bounded-unknown");
    expect(reviewedObservationState("unknown")).toBe("missing");
    expect(conservativeDateEndSec("2025", CLOCK_SEC)).toBe(Date.UTC(2025, 11, 31, 23, 59, 59) / 1_000);
  });
});

function usdgReserveRows(): ReserveSlice[] {
  const mmf = (name: string, pct: number, issuerOrObligor: string): ReserveSlice => ({
    name, pct, risk: "low", assetClass: "money-market-fund", issuerOrObligor,
    riskFactors: ["counterparty", "duration", "liquidity", "custody"], liquidityHorizon: "one-day",
  });
  return [
    mmf("BNY Dreyfus Government Cash Management Institutional Shares", 53.21, "BNY Dreyfus Government Cash Management"),
    mmf("BNY Mellon U.S. Treasury Fund Advantage Shares", 0.09, "BNY Mellon Liquidity Funds plc"),
    mmf("BlackRock ICS U.S. Treasury Fund Banking Circle Dis USD", 0.08, "Institutional Cash Series plc"),
    { name: "U.S. Treasury bills", pct: 41.8, risk: "very-low", assetClass: "treasury-bill", issuerOrObligor: "United States Treasury", riskFactors: ["duration", "liquidity", "custody"], liquidityHorizon: "one-day", maturityDaysMax: 48 },
    { name: "Cash in demand deposit accounts", pct: 4.83, risk: "very-low", assetClass: "bank-deposit", issuerOrObligor: "Undisclosed commercial banks", riskFactors: ["counterparty", "custody", "concentration"], liquidityHorizon: "immediate" },
  ];
}

describe("Phase 1 D2 issuer identity adapter", () => {
  it("preserves legal-name normalization, inheritance, and slug fallback", () => {
    const byId = new Map<string, V9ExtensionRegistryMeta>([
      withIssuer("usdp-paxos", "Paxos Trust Company, N.A."),
      ["pyusd-paypal", mintMeta("pyusd-paypal", { variantOf: "usdp-paxos" })],
      ["wrapper-family-slug", mintMeta("wrapper-family-slug")],
    ]);
    expect(resolveSafetyScoreV9AssetIssuerKey("usdp-paxos", byId)).toBe("paxos");
    expect(resolveSafetyScoreV9AssetIssuerKey("pyusd-paypal", byId)).toBe("paxos");
    expect(resolveSafetyScoreV9AssetIssuerKey("wrapper-family-slug", byId)).toBe("family-slug");
  });

  it("keeps ordinary same-prefix issuers distinct and legal-name punctuation equivalent", () => {
    const byId = new Map<string, V9ExtensionRegistryMeta>([
      withIssuer("alpha-finance", "Alpha Finance Ltd."),
      withIssuer("alpha-payments", "Alpha Payments LLC"),
      withIssuer("paxos-alternate", "Paxos Trust Company N.A."),
    ]);
    expect(resolveSafetyScoreV9AssetIssuerKey("alpha-finance", byId)).toBe("alpha finance");
    expect(resolveSafetyScoreV9AssetIssuerKey("alpha-payments", byId)).toBe("alpha payments");
    expect(resolveSafetyScoreV9AssetIssuerKey("paxos-alternate", byId)).toBe("paxos");
  });

  it("fails closed on missing records, cycles, and inheritance deeper than five hops", () => {
    const byId = new Map<string, V9ExtensionRegistryMeta>([
      ["a-one", mintMeta("a-one", { variantOf: "b-two" })],
      ["b-two", mintMeta("b-two", { variantOf: "a-one" })],
      ["d0-zero", mintMeta("d0-zero", { variantOf: "d1-one" })],
      ["d1-one", mintMeta("d1-one", { variantOf: "d2-two" })],
      ["d2-two", mintMeta("d2-two", { variantOf: "d3-three" })],
      ["d3-three", mintMeta("d3-three", { variantOf: "d4-four" })],
      ["d4-four", mintMeta("d4-four", { variantOf: "d5-five" })],
      ["d5-five", mintMeta("d5-five")],
    ]);
    expect(resolveSafetyScoreV9AssetIssuerKey("missing-asset", byId)).toBeNull();
    expect(resolveSafetyScoreV9AssetIssuerKey("a-one", byId)).toBeNull();
    expect(resolveSafetyScoreV9AssetIssuerKey("d0-zero", byId)).toBeNull();
  });

  it("resolves the reviewed Mento issuer instead of inferring issuer keys from id suffixes", () => {
    const reviewedMentoAssets = [ceurComplianceSource, cusdComplianceSource, gbpmComplianceSource, jpymComplianceSource];
    const byId = new Map<string, V9ExtensionRegistryMeta>(
      reviewedMentoAssets.map((s) => [s.id, mintMeta(s.id, { genius: s.genius as V9ExtensionRegistryMeta["genius"] })]),
    );
    const ids = reviewedMentoAssets.map((s) => s.id);
    expect(ids.map((id) => resolveSafetyScoreV9AssetIssuerKey(id, byId))).toEqual(["mento protocol", "mento protocol", "mento protocol", "mento protocol"]);
    expect(resolveSafetyScoreV9AssetIssuerKey("ceur-celo", byId)).not.toBe("celo");
    expect(resolveV9MintControlGroupSeverity({
      controllerIssuerKey: "mento protocol",
      members: issuerMembers(ids, "mint-control:safe:celo:0x58099b74f4acd642da77b4b7966b4138ec5ba458", byId),
    })).toBe("low");
  });

  it.each(["mint-control", "upgrade-control"] as const)(
    "retains exact issuer identity through shared %s group evaluation",
    (kind) => {
      for (const [betaIssuer, gammaIssuer, severity] of [
        ["Alpha Finance Ltd.", "Alpha Payments LLC", "high"],
        ["Paxos Trust Company, N.A.", "Paxos Trust Company N.A.", "low"],
        ["MakerDAO / Sky Protocol governance", "Sky Protocol governance", "low"],
        [xsgdComplianceSource.genius.issuerEntity, xusdComplianceSource.genius.issuerEntity, "low"],
        [xsgdComplianceSource.genius.issuerEntity, "StraitsX Payment Services Pte. Ltd.", "high"],
      ] as const) {
        const byId = new Map<string, V9ExtensionRegistryMeta>([withIssuer("beta", betaIssuer), withIssuer("gamma", gammaIssuer)]);
        const members = issuerMembers(["beta", "gamma"], `${kind}:shared:issuer-controller`, byId);
        expect(resolveV9MintControlGroupSeverity({ controllerIssuerKey: members[0]!.assetIssuerKey, members })).toBe(severity);
      }
    },
  );
});

describe("Phase 1 D2 reviewed StraitsX issuer-group alias", () => {
  const byId = new Map<string, V9ExtensionRegistryMeta>([
    ...[xsgdComplianceSource, xusdComplianceSource].map((s): [string, V9ExtensionRegistryMeta] => [
      s.id, mintMeta(s.id, { genius: s.genius as V9ExtensionRegistryMeta["genius"] }),
    ]),
    ["wrapped-xsgd", mintMeta("wrapped-xsgd", { variantOf: "xsgd-straitsx" })],
    withIssuer("unlisted-straitsx", "StraitsX Payment Services Pte. Ltd."),
  ]);

  it("groups only the reviewed SGD/USD entities and inherited variants without merging legal names", () => {
    expect(xsgdComplianceSource.genius.issuerEntity).not.toBe(xusdComplianceSource.genius.issuerEntity);
    for (const assetId of ["xsgd-straitsx", "xusd-straitsx", "wrapped-xsgd"]) {
      expect(resolveSafetyScoreV9AssetIssuerKey(assetId, byId)).toBe("straitsx");
    }
    expect(resolveSafetyScoreV9AssetIssuerKey("unlisted-straitsx", byId)).toBe("straitsx payment services");
  });

  it.each(["mint-control", "upgrade-control"] as const)(
    "keeps reviewed shared %s diagnostic without admitting unlisted group entities",
    (kind) => {
      const pathKey = `${kind}:shared:straitsx-controller`;
      const members = issuerMembers(["xsgd-straitsx", "xusd-straitsx", "wrapped-xsgd"], pathKey, byId);
      expect(resolveV9MintControlGroupSeverity({ controllerIssuerKey: "straitsx", members })).toBe("low");
      expect(resolveV9MintControlGroupSeverity({
        controllerIssuerKey: "straitsx",
        members: [...members, ...issuerMembers(["unlisted-straitsx"], pathKey, byId)],
      })).toBe("high");
    },
  );
});

describe("Phase 1 D2 curated issuer-identity alias (MakerDAO / Sky)", () => {
  const skyById = new Map<string, V9ExtensionRegistryMeta>([
    withIssuer("dai-makerdao", "MakerDAO / Sky Protocol governance"),
    withIssuer("usds-sky", "Sky Protocol governance"),
    ["susds-sky", mintMeta("susds-sky", { variantOf: "usds-sky" })],
  ]);

  it("canonicalizes DAI, USDS, and sUSDS to a single issuer key", () => {
    const keys = ["dai-makerdao", "usds-sky", "susds-sky"].map((id) => resolveSafetyScoreV9AssetIssuerKey(id, skyById));
    expect(keys).toEqual(["makerdao", "makerdao", "makerdao"]);
    expect(new Set(keys).size).toBe(1);
  });

  it("grades the shared PauseProxy mint-control group as diagnostic (low)", () => {
    const members = issuerMembers(["dai-makerdao", "usds-sky", "susds-sky"], "mint-control:ethereum:0xbe8e3e3618f7474f8cb1d074a26affef007e98fb", skyById);
    expect(resolveV9MintControlGroupSeverity({ controllerIssuerKey: members[0]!.assetIssuerKey, members })).toBe("low");
  });

  it("does NOT merge an unrelated issuer that only shares a leading token", () => {
    const byId = new Map<string, V9ExtensionRegistryMeta>([
      withIssuer("skygold-mavis", "Sky Mavis"),
      withIssuer("usds-sky", "Sky Protocol governance"),
    ]);
    const unrelated = resolveSafetyScoreV9AssetIssuerKey("skygold-mavis", byId);
    expect(unrelated).toBe("sky mavis");
    expect(unrelated).not.toBe(resolveSafetyScoreV9AssetIssuerKey("usds-sky", byId));
    expect(resolveV9MintControlGroupSeverity({
      controllerIssuerKey: "makerdao",
      members: [
        { assetId: "usds-sky", pathKey: "mint-control:x", assetIssuerKey: "makerdao" },
        { assetId: "skygold-mavis", pathKey: "mint-control:x", assetIssuerKey: unrelated },
      ],
    })).toBe("high");
  });
});

describe("Phase 1 R5 V9-only peg adapter", () => {
  it.each([
    ["no event", null, false, 91, 97],
    ["older than cutoff", CLOCK_SEC - WINDOW_SEC - 1, false, 91, 97],
    ["at cutoff", CLOCK_SEC - WINDOW_SEC, false, 91, 91],
    ["recent", CLOCK_SEC - 1, false, 91, 91],
    ["active depeg", null, true, 91, 91],
    ["already at floor", null, false, 97, 97],
  ] as const)("applies the 36-month matrix proxy for %s", (_label, lastEventAt, activeDepeg, pegScore, expected) => {
    expect(deriveSafetyScoreV9PegScore({ pegScore, activeDepeg, lastEventAt }, CLOCK_SEC)).toBe(expected);
  });

  it("preserves absent peg scores", () => {
    expect(deriveSafetyScoreV9PegScore({ pegScore: null, activeDepeg: false, lastEventAt: null }, CLOCK_SEC)).toBeNull();
  });
});

const POR_BASE = { type: "self-reported", url: "https://example.invalid/por" } as const;

type LatestReportPatch = Partial<NonNullable<NonNullable<V9ExtensionRegistryMeta["proofOfReserves"]>["latestReport"]>>;
function withLatestReport(reportPatch: LatestReportPatch, metaOverrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta {
  const base = eligibleReserveMeta();
  return eligibleReserveMeta({
    ...metaOverrides,
    proofOfReserves: { ...base.proofOfReserves!, ...metaOverrides.proofOfReserves, latestReport: { ...base.proofOfReserves!.latestReport!, ...reportPatch } },
  });
}

function unsupervisedMeta(overrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta {
  const base = eligibleReserveMeta();
  return eligibleReserveMeta({ mintAuthority: { ...base.mintAuthority!, supervision: "attestation-only" }, ...overrides });
}

function collectReserveEvidence(meta: V9ExtensionRegistryMeta, clockSec = CLOCK_SEC) {
  const evidence = new ReviewEvidenceBuilder(meta.id, clockSec);
  addReviewedStaticReserveEvidence(resolveReviewedReserveAdmission({ meta, clockSec, liveReserveRows: [] }), evidence);
  return evidence.finish();
}

describe("Phase 1 D6 issuer-attested reserve admission", () => {
  it("retains issuer publisher and publication dates for an otherwise-admissible expired reserve report", () => {
    const clockSec = Date.UTC(2027, 7, 1) / 1_000, metadata = eligibleReserveMeta();
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(metadata, clockSec)).toBeNull();
    const compiled = collectReserveEvidence(metadata, clockSec);
    const issuerReport = compiled.researchEvidence.find((e) => e.publishedAtSec === Date.parse("2026-07-10T00:00:00.000Z") / 1_000);
    expect(issuerReport).toMatchObject({
      observedAtSec: Date.parse("2026-06-30T00:00:00.000Z") / 1_000,
      publishedAtSec: Date.parse("2026-07-10T00:00:00.000Z") / 1_000, publishedBy: "issuer",
    });
    expect(compiled.componentEvidence).toContainEqual({ componentKey: "reserve-composition-history", evidenceKeys: expect.arrayContaining([issuerReport!.evidenceKey]) });
  });

  it("rejects an independent audit reviewed before its composition date", () => {
    const base = eligibleReserveMeta();
    const metadata = eligibleReserveMeta({ reserveReview: { ...base.reserveReview!, reviewedAt: "2026-06-29" } });
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(metadata, CLOCK_SEC)).toBeNull();
    expect(collectReserveEvidence(metadata, Date.UTC(2027, 7, 1) / 1_000).componentEvidence)
      .not.toContainEqual(expect.objectContaining({ componentKey: "reserve-composition-history" }));
  });

  it("admits an unsupervised issuer's audited composition one rung down, never at independent strength", () => {
    const unsupervised = unsupervisedMeta();
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(unsupervised, CLOCK_SEC)).toBeNull();
    const admitted = buildSafetyScoreV9ReviewedAuditedFallbackReserveRows(unsupervised, CLOCK_SEC);
    expect(admitted).toMatchObject({ evidenceClass: "static-validated" });
    expect(admitted?.rows).toHaveLength(2);
  });

  it("keeps direct independent assurance from lifting an unsupervised issuer to independent strength", () => {
    const base = eligibleReserveMeta();
    const directlyAssured = withLatestReport({ assuranceMethod: "examination" }, {
      mintAuthority: { ...base.mintAuthority!, supervision: "attestation-only" },
      reserveReview: { ...base.reserveReview!, sources: [base.proofOfReserves!.latestReport!.sources[0]!] },
    });
    expect(buildSafetyScoreV9ReviewedStaticReserveRows({ ...directlyAssured, mintAuthority: base.mintAuthority }, CLOCK_SEC))
      .toMatchObject({ evidenceClass: "independent" });
    expect(buildSafetyScoreV9ReviewedAuditedFallbackReserveRows(directlyAssured, CLOCK_SEC))
      .toMatchObject({ evidenceClass: "static-validated" });
  });

  it("refuses the audited fallback for a prudential issuer, which owns the higher rung", () => {
    expect(buildSafetyScoreV9ReviewedAuditedFallbackReserveRows(eligibleReserveMeta(), CLOCK_SEC)).toBeNull();
  });

  it.each(["independent-audit", "agreed-upon-procedures", "attestation"] as const)(
    "admits %s only when the dated signed report identifies its independent firm",
    (type) => {
      const por = { ...eligibleReserveMeta().proofOfReserves!, type };
      const supervised = eligibleReserveMeta({ proofOfReserves: por });
      const unsupervised = unsupervisedMeta({ proofOfReserves: por });
      const audited = type === "independent-audit" || type === "attestation";
      expect(buildSafetyScoreV9ReviewedStaticReserveRows(supervised, CLOCK_SEC) !== null).toBe(audited);
      expect(buildSafetyScoreV9ReviewedAuditedFallbackReserveRows(unsupervised, CLOCK_SEC) !== null).toBe(audited);
      expect(collectReserveEvidence(supervised).componentEvidence.some((e) => e.componentKey === "reviewed-static-reserves")).toBe(audited);
    },
  );

  it("keeps the issuer and report dates on audited fallback evidence", () => {
    const metadata = unsupervisedMeta();
    expect(buildSafetyScoreV9ReviewedAuditedFallbackReserveRows(metadata, CLOCK_SEC))
      .toMatchObject({ evidenceClass: "static-validated", provenance: "audited-fallback" });
    const compiled = collectReserveEvidence(metadata);
    expect(compiled.researchEvidence.find((e) => e.sourceId === "stablecoin-meta.reviewed-audited-fallback-reserves")).toMatchObject({
      publishedBy: "issuer", observedAtSec: Date.parse("2026-06-30T00:00:00.000Z") / 1_000, publishedAtSec: Date.parse("2026-07-10T00:00:00.000Z") / 1_000,
    });
    expect(compiled.componentEvidence).toContainEqual(expect.objectContaining({ componentKey: "reviewed-static-reserves" }));
  });

  it("keeps partial, probable, attestation, and separately sourced reviews at issuer-attested confidence", () => {
    const base = eligibleReserveMeta();
    const directlySourced = { ...base.reserveReview!, sources: [base.proofOfReserves!.latestReport!.sources[0]!] };
    for (const meta of [
      withLatestReport({ liabilityReconciliation: "partial" }, { reserveReview: directlySourced }),
      eligibleReserveMeta({ reserveReview: { ...directlySourced, confidence: "probable" } }),
      withLatestReport({ assuranceMethod: "attestation" }, { reserveReview: directlySourced }),
      eligibleReserveMeta(),
    ]) {
      expect(buildSafetyScoreV9ReviewedStaticReserveRows(meta, CLOCK_SEC)).toMatchObject({ evidenceClass: "issuer-attested" });
    }
  });

  it("does not admit an issuer transparency index as a signed named-firm report", () => {
    const base = eligibleReserveMeta();
    const indexSource = [{ label: "Transparency index", url: base.proofOfReserves!.url }];
    const indexOnly = withLatestReport({ sources: indexSource }, { reserveReview: { ...base.reserveReview!, sources: indexSource } });
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(indexOnly, CLOCK_SEC)).toBeNull();
  });

  it("normalizes the real USDG-shaped 100.01% rounded composition before fact compilation", () => {
    const admitted = buildSafetyScoreV9ReviewedStaticReserveRows(eligibleReserveMeta({ id: "usdg-paxos", reserves: usdgReserveRows() }), CLOCK_SEC);
    expect(usdgReserveRows().reduce((sum, r) => sum + r.pct, 0)).toBeCloseTo(100.01, 8);
    expect(admitted).not.toBeNull();
    expect(admitted!.rows.reduce((sum, r) => sum + r.pct, 0)).toBeCloseTo(100, 12);
    expect(admitted!.rows.reduce((sum, r) => sum + r.pct / 100, 0)).toBeLessThanOrEqual(1.000001);
  });

  it("fails closed for self-attested, onchain-only, or unsourced reports", () => {
    const base = eligibleReserveMeta();
    for (const meta of [
      eligibleReserveMeta({ proofOfReserves: { ...base.proofOfReserves!, attestorTier: "self" } }),
      withLatestReport({ assuranceMethod: "onchain-proof" }),
      withLatestReport({ sources: [] }),
    ]) {
      expect(buildSafetyScoreV9ReviewedStaticReserveRows(meta, CLOCK_SEC)).toBeNull();
    }
  });

  it("scores `undisclosed` exactly like `none`, so reclassifying a curated tier cannot move a grade", () => {
    const base = eligibleReserveMeta();
    const noneTier = eligibleReserveMeta({ proofOfReserves: { ...base.proofOfReserves!, attestorTier: "none" } });
    const undisclosedTier = eligibleReserveMeta({ proofOfReserves: { ...base.proofOfReserves!, attestorTier: "undisclosed" } });
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(noneTier, CLOCK_SEC)).toBeNull();
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(undisclosedTier, CLOCK_SEC))
      .toEqual(buildSafetyScoreV9ReviewedStaticReserveRows(noneTier, CLOCK_SEC));
  });

  it("does not infer a periodic reconciliation from a `none` or `undisclosed` cadence", () => {
    for (const por of [{ ...POR_BASE, cadence: "none" as const }, { ...POR_BASE, cadence: "undisclosed" as const }, { ...POR_BASE, cadence: undefined }, undefined]) {
      expect(hasPublishedReserveReconciliationEvidence(por)).toBe(false);
    }
  });

  it("still infers a periodic reconciliation from a real cadence or a dated report", () => {
    expect(hasPublishedReserveReconciliationEvidence({ ...POR_BASE, cadence: "monthly" })).toBe(true);
    expect(hasPublishedReserveReconciliationEvidence({ ...POR_BASE, cadence: "real-time" })).toBe(true);
    expect(hasPublishedReserveReconciliationEvidence({
      ...POR_BASE, cadence: "none",
      latestReport: {
        periodEnd: "2026-07-31", publishedAt: "2026-08-05", assuranceMethod: "attestation", scope: "assets-and-liabilities",
        liabilityReconciliation: "full", reviewer: "fixture", confidence: "verified",
        sources: [{ label: "Fixture report", url: "https://example.invalid/report" }],
      },
    })).toBe(true);
  });

  it("keeps a USDai-shaped issuer excluded even if curated rows later appear", () => {
    const eligible = eligibleReserveMeta();
    const usdai = eligibleReserveMeta({
      id: "usdai-usd-ai", mintAuthority: { ...eligible.mintAuthority!, supervision: "none", reconciliation: "unknown" }, proofOfReserves: undefined,
    });
    expect(buildSafetyScoreV9ReviewedStaticReserveRows(usdai, CLOCK_SEC)).toBeNull();
  });

  it("fails closed when rows are not bound to the signed period or report dates are invalid", () => {
    const base = eligibleReserveMeta();
    for (const meta of [
      eligibleReserveMeta({ reserveReview: { ...base.reserveReview!, compositionAsOf: "2026-06-29" } }),
      withLatestReport({ periodEnd: "2027-06-30", publishedAt: "2027-07-10" }, { reserveReview: { ...base.reserveReview!, compositionAsOf: "2027-06-30" } }),
      withLatestReport({ periodEnd: "2024-06-30", publishedAt: "2026-07-10" }, { reserveReview: { ...base.reserveReview!, compositionAsOf: "2024-06-30" } }),
    ]) {
      expect(buildSafetyScoreV9ReviewedStaticReserveRows(meta, CLOCK_SEC)).toBeNull();
    }
  });
});

describe("Phase 1 D6 reviewed curated fallback admission", () => {
  const fallbackMeta = (overrides: Partial<V9ExtensionRegistryMeta> = {}) =>
    eligibleReserveMeta({ proofOfReserves: undefined, liveReservesConfig: LIVE_RESERVES_CONFIG, ...overrides });

  it("fails closed for stale, probable, partial, unsourced, or incomplete compositions", () => {
    const base = fallbackMeta();
    const withReview = (patch: Partial<NonNullable<V9ExtensionRegistryMeta["reserveReview"]>>) =>
      fallbackMeta({ reserveReview: { ...base.reserveReview!, ...patch } });
    for (const meta of [
      withReview({ compositionAsOf: "2026-06-01" }),
      withReview({ confidence: "probable" }),
      withReview({ scope: "selected-slices" }),
      withReview({ sources: [] }),
      fallbackMeta({ reserves: [{ ...base.reserves![0]!, pct: 50 }] }),
    ]) {
      expect(buildSafetyScoreV9ReviewedCuratedFallbackReserveRows(meta, CLOCK_SEC)).toBeNull();
    }
  });

  it("requires a configured producer for fallback provenance", () => {
    expect(buildSafetyScoreV9ReviewedCuratedFallbackReserveRows(eligibleReserveMeta({ proofOfReserves: undefined }), CLOCK_SEC)).toBeNull();
  });
});

describe("Phase 1 D6 reviewed standalone reserve admission", () => {
  const standaloneMeta = (overrides: Partial<V9ExtensionRegistryMeta> = {}) =>
    eligibleReserveMeta({ proofOfReserves: undefined, ...overrides });

  it("admits a current verified full composition at static-validated confidence", () => {
    const admitted = buildSafetyScoreV9ReviewedStandaloneReserveRows(standaloneMeta(), CLOCK_SEC);
    expect(admitted).toMatchObject({ evidenceClass: "static-validated", provenance: "curated" });
    expect(admitted?.rows).toHaveLength(2);
  });

  it("fails closed for producer-backed assets, wrappers, invalid dates, and incomplete reviews", () => {
    const base = standaloneMeta();
    const withReview = (patch: Partial<NonNullable<V9ExtensionRegistryMeta["reserveReview"]>>) =>
      standaloneMeta({ reserveReview: { ...base.reserveReview!, ...patch } });
    for (const meta of [
      standaloneMeta({ liveReservesConfig: LIVE_RESERVES_CONFIG }),
      standaloneMeta({ variantOf: "usdc-circle" }),
      withReview({ compositionAsOf: "2026-07-18" }),
      withReview({ compositionAsOf: undefined }),
      withReview({ reviewedAt: "2026-06-29" }),
      withReview({ reviewedAt: "2026-07-18" }),
      withReview({ confidence: "probable" }),
      withReview({ scope: "selected-slices" }),
      withReview({ sources: [] }),
      standaloneMeta({ reserves: [{ ...base.reserves![0]!, pct: 50 }] }),
    ]) {
      expect(buildSafetyScoreV9ReviewedStandaloneReserveRows(meta, CLOCK_SEC)).toBeNull();
    }
  });
});

const EVIDENCE_CLOCK_SEC = Date.parse("2026-09-21T00:00:00.000Z") / 1_000;

describe("transfer material scope", () => {
  it("retains exact unresolved chain and deployment identities for an unknown own-contract chain", () => {
    const scope = transferMaterialScope(makeV9FixedInput({ clockSec: EVIDENCE_CLOCK_SEC }), "alpha", {
      id: "alpha", contracts: [{ chain: "Future Network", address: "0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD", decimals: 18 }],
    }, null, undefined, null);
    expect(scope.unresolvedMaterialChainIds).toEqual(["future network"]);
    expect(scope.unresolvedDeclaredDeploymentKeys).toEqual(["future network:0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"]);
  });
});

describe("review evidence timestamp admission", () => {
  const base = {
    componentKeys: ["dependencies"] as const, sourceId: "fixture:review",
    reviewedAtSec: EVIDENCE_CLOCK_SEC - 10, observedAtSec: EVIDENCE_CLOCK_SEC - 20, payload: { scope: "contract" },
  };

  it("preserves identical evidence identity with portable and Worker-native streaming hashing", () => {
    const portable = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
    const native = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC, sha256HexFromUtf8Chunks);
    const args = { ...base, sources: [{ label: "Unicode review 🔒", url: "https://example.test/review" }], payload: { z: ["🔒", "é", "a".repeat(200000)], a: { reviewed: true } } };
    expect(portable.add(args)).toEqual(native.add(args));
    expect(portable.finish()).toEqual(native.finish());
  });

  it.each([
    { reviewedAt: undefined, reviewedAtSec: undefined },
    { reviewedAt: "2026-09-20", reviewedAtSec: EVIDENCE_CLOCK_SEC - 10 },
  ])("requires exactly one review clock: %j", (dates) => {
    const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
    expect(() => builder.add({ ...base, ...dates })).toThrow("exactly one reviewed date or timestamp");
    expect(builder.finish()).toEqual({ researchEvidence: [], componentEvidence: [] });
  });

  it.each([EVIDENCE_CLOCK_SEC + 1, -1, NaN, Infinity, EVIDENCE_CLOCK_SEC - 0.5])("rejects invalid numeric clocks %s without admitting evidence", (timestamp) => {
    for (const field of ["reviewedAtSec", "observedAtSec"] as const) {
      const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
      expect(() => builder.add({ ...base, [field]: timestamp })).toThrow("timestamp is invalid or later than the scoring clock");
      expect(builder.finish()).toEqual({ researchEvidence: [], componentEvidence: [] });
    }
  });

  it("rejects an observation newer than its review", () => {
    const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
    expect(() => builder.add({ ...base, observedAtSec: EVIDENCE_CLOCK_SEC - 9 })).toThrow("Evidence observation cannot postdate review");
    expect(builder.finish()).toEqual({ researchEvidence: [], componentEvidence: [] });
  });

  it.each([
    { reviewedAt: "2026-09-19", observedAt: "2026-09-20" },
    { reviewedAtSec: EVIDENCE_CLOCK_SEC - 86400 * 2, observedAt: "2026-09-20" },
    { reviewedAt: "2026-09-19", observedAtSec: EVIDENCE_CLOCK_SEC - 86400 },
  ])("rejects observation-after-review in every date representation without partial bindings: %j", (dates) => {
    const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC, sha256HexFromUtf8Chunks);
    builder.add(base);
    const before = builder.finish();
    expect(() => builder.add({ componentKeys: ["control", "dependencies"], sourceId: "invalid", payload: {}, ...dates }))
      .toThrow("Evidence observation cannot postdate review");
    expect(builder.finish()).toEqual(before);
  });

  it("preserves numeric observation and publication provenance and deduplicates evidence bindings", () => {
    const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
    const args = {
      ...base, componentKeys: ["wrapper-local:leverage", "dependencies"] as const,
      sources: [{ label: "Z report", url: "https://example.test/z" }, { label: "A report", url: "https://example.test/a" }],
      publishedAt: "2026-09-19", publishedBy: "issuer" as const, confidence: "verified" as const, maxAgeSec: 300,
    };
    const keys = builder.add(args);
    expect(builder.add({ ...args, sources: [...args.sources].reverse() })).toEqual(keys);
    const result = builder.finish();
    expect(result.researchEvidence.map((e) => [e.url, e.observedAtSec, e.publishedAtSec, e.publishedBy, e.maxAgeSec])).toEqual([
      ["https://example.test/a", EVIDENCE_CLOCK_SEC - 20, Date.parse("2026-09-19T00:00:00Z") / 1000, "issuer", 300],
      ["https://example.test/z", EVIDENCE_CLOCK_SEC - 20, Date.parse("2026-09-19T00:00:00Z") / 1000, "issuer", 300],
    ]);
    expect(result.componentEvidence).toEqual([
      { componentKey: "dependencies", evidenceKeys: [...keys].sort() },
      { componentKey: "wrapper-local:leverage", evidenceKeys: [...keys].sort() },
    ]);
    expect(builder.add({ ...args, payload: { scope: "legal" }, componentKeys: ["dependencies"] }).every((k) => !keys.includes(k))).toBe(true);
  });

  it("uses the review clock only when no observation clock is recorded, and retains unsourced evidence honestly", () => {
    const builder = new ReviewEvidenceBuilder("alpha", EVIDENCE_CLOCK_SEC);
    const numericKeys = builder.add({ ...base, observedAtSec: undefined });
    const datedKeys = builder.add({ componentKeys: ["wrapper-local:custodyEscrow"], sourceId: "fixture:dated", reviewedAt: "2026-09-20", observedAt: "2026-09-19", payload: {} });
    const result = builder.finish();
    expect(result.researchEvidence.find((e) => e.evidenceKey === numericKeys[0])).toMatchObject({
      observedAtSec: EVIDENCE_CLOCK_SEC - 10, publishedAtSec: null, url: null, confidence: "manual-review", maxAgeSec: null,
    });
    expect(result.researchEvidence.find((e) => e.evidenceKey === datedKeys[0])).toMatchObject({
      observedAtSec: Date.parse("2026-09-19T00:00:00Z") / 1000, publishedAtSec: null, url: null,
    });
  });
});

describe("conservative observation clocks", () => {
  it.each([
    ["2024-Q1", "2024-03-31T23:59:59Z"], ["2024", "2024-12-31T23:59:59Z"],
    ["2024-02", "2024-02-29T23:59:59Z"], ["2024-02-03", "2024-02-03T00:00:00Z"],
  ])("uses the end of a partially disclosed period %s", (value, expected) => {
    expect(conservativeDateEndSec(value, EVIDENCE_CLOCK_SEC)).toBe(Date.parse(expected) / 1000);
  });

  it("does not admit a period whose conservative end postdates the scoring clock", () => {
    const end = Date.parse("2026-09-30T23:59:59Z") / 1000;
    expect(conservativeDateEndSec("2026-09", end - 1)).toBeNull();
    expect(conservativeDateEndSec("2026-09", end)).toBe(end);
    expect(conservativeDateEndSec("invalid", EVIDENCE_CLOCK_SEC)).toBeNull();
    expect(conservativeDateEndSec(undefined, EVIDENCE_CLOCK_SEC)).toBeNull();
  });

  it("bounds finite observed clocks and ignores absent or nonfinite candidates when choosing the latest", () => {
    expect(boundedObservedAt(EVIDENCE_CLOCK_SEC + 10, EVIDENCE_CLOCK_SEC)).toBe(EVIDENCE_CLOCK_SEC);
    expect(boundedObservedAt(-1, EVIDENCE_CLOCK_SEC)).toBe(0);
    expect(boundedObservedAt(12.9, EVIDENCE_CLOCK_SEC)).toBe(12);
    expect(boundedObservedAt(NaN, EVIDENCE_CLOCK_SEC)).toBe(EVIDENCE_CLOCK_SEC);
    expect(maximumObservedAt([undefined, null, NaN, Infinity, 10, 20.9], 30, EVIDENCE_CLOCK_SEC)).toBe(20);
    expect(maximumObservedAt([undefined, null, NaN], 30, EVIDENCE_CLOCK_SEC)).toBe(30);
  });

  it.each([
    ["access", accessEvidenceObservationState, V9_ACCESS_EVIDENCE_MAX_AGE_SEC],
    ["research", researchReviewObservationState, V9_REVIEW_EVIDENCE_MAX_AGE_SEC],
  ] as const)("admits the exact %s evidence-age limit but not a stale or invalid review", (_, resolve, maxAge) => {
    const reviewedAt = "2026-09-20", reviewSec = Date.parse(`${reviewedAt}T00:00:00Z`) / 1000;
    expect(resolve(reviewedAt, reviewSec + maxAge)).toBe("current");
    expect(resolve(reviewedAt, reviewSec + maxAge + 1)).toBe("stale");
    expect(() => resolve(reviewedAt, reviewSec - 1)).toThrow(/later than the scoring clock/);
    expect(() => resolve("invalid", EVIDENCE_CLOCK_SEC)).toThrow(/invalid review date/);
  });
});

describe("control authority scope", () => {
  it("keeps signer-count thresholds only for unweighted multisigs and preserves a chain-scoped authority identity", () => {
    expect(projectControlAuthority({ authorityType: "safe", chain: "ethereum", address: "0xABC", fallbackKey: "unused", threshold: 2, signerCount: 3 }))
      .toEqual({ authorityKey: "ethereum:0xabc", model: "multisig", threshold: { required: 2, total: 3 } });
    expect(projectControlAuthority({ authorityType: "safe", fallbackKey: "reviewed-safe", threshold: 2 }))
      .toEqual({ authorityKey: "reviewed-safe", model: "multisig", threshold: null });
    expect(projectControlAuthority({ authorityType: "eoa", fallbackKey: "reviewed-eoa", threshold: 1, signerCount: 1 }))
      .toEqual({ authorityKey: "reviewed-eoa", model: "eoa", threshold: null });
    expect(projectControlAuthority({ authorityType: "unknown", fallbackKey: null })).toBeNull();
  });

  it.each([
    ["dao-governor", "governance"], ["issuer-backend", "issuer-backend"], ["custodian", "issuer-backend"],
    ["validator-quorum", "validator-quorum"], ["contract", "contract"], ["timelock", "contract"],
    ["bridge", "contract"], ["none", "none"], ["unknown", "unknown"],
  ] as const)("does not invent multisig quorum from counts on %s authority", (authorityType, model) => {
    expect(projectControlAuthority({ authorityType, fallbackKey: "reviewed-authority", threshold: 2, signerCount: 3 }))
      .toEqual({ authorityKey: "reviewed-authority", model, threshold: null });
  });
});

describe("evidence disposition", () => {
  it("keeps weak evidence bounded or missing rather than promoting it to known", () => {
    expect(reviewedObservationState(confidenceForResearch(undefined))).toBe("known");
    expect(reviewedObservationState(confidenceForResearch("limited"))).toBe("bounded-unknown");
    expect(reviewedObservationState(confidenceForResearch("unknown"))).toBe("missing");
    expect(requiredStatus("rule", "missing", "allocation", ["evidence"])).toMatchObject({ evidenceRefIds: [], gapIds: ["extension-gap:allocation"] });
    expect(requiredStatus("rule", "stale", "allocation", ["evidence"])).toMatchObject({ evidenceRefIds: ["evidence"], gapIds: ["extension-gap:allocation"] });
    expect(requiredStatus("rule", "known", "allocation", ["evidence"])).toMatchObject({ evidenceRefIds: ["evidence"], gapIds: [] });
    expect(notApplicableStatus("rule", "No addressable surface", [])).toMatchObject({
      applicability: { state: "not-applicable", rationale: "No addressable surface" },
      observationState: "known", evidenceRefIds: ["extension-evidence:rule"], gapIds: [],
    });
    expect(notApplicableStatus("rule", "Reviewed scope", ["evidence"]).evidenceRefIds).toEqual(["evidence"]);
  });
});

const attestation: MintAuthorityKeyCustodyAttestation = {
  kind: "hardware-wallet", reviewedAt: "2026-10-10T23:47:08Z", reviewer: "Test reviewer", confidence: "issuer-described",
  rationale: "The issuer explicitly binds its exact native account signing keys to hardware-wallet storage, without proving independent signing policy.",
  sources: [{ label: "Issuer exact-account whitepaper", url: "https://example.org/whitepaper" }],
};
const profile = {
  mintPath: "issuer-direct-mint", authorityPosture: "unbounded-adverse", confidence: "verified", summary: "Issuer-controlled exact native signing account.",
  controls: [{ label: "Native mint key", authorityType: "eoa", role: "direct-minter", directMintAbility: "direct", chain: "ethereum", address: "0x1111111111111111111111111111111111111111", keyCustodyAttestation: attestation }],
  review: { reviewedAt: "2026-10-10", reviewer: "Test reviewer", evidence: "Exact native issuer account and hardware-wallet storage reviewed independently.", sources: attestation.sources },
};

describe("conservative hardware-wallet custody", () => {
  it("requires a dated substantive source-bound review", () => {
    expect(MintAuthorityProfileSchema.safeParse(profile).success).toBe(true);
    for (const key of ["reviewedAt", "reviewer", "confidence", "rationale", "sources"] as const) {
      expect(MintAuthorityProfileSchema.safeParse({ ...profile, controls: [{ ...profile.controls[0], keyCustodyAttestation: { ...attestation, [key]: undefined } }] }).success).toBe(false);
    }
  });
  it("does not read future or expired storage reviews as known", () => {
    const clock = Date.parse("2026-10-11T00:00:00Z") / 1000;
    expect(reviewedKeyCustody(attestation, clock)).toBe("hardware-wallet");
    expect(reviewedKeyCustody(attestation, Date.parse("2026-10-10T22:47:01Z") / 1000)).toBe("unknown");
    expect(reviewedKeyCustody({ ...attestation, reviewedAt: "2024-10-10" }, clock)).toBe("unknown");
    expect(reviewedKeyCustody({ ...attestation, reviewedAt: "2026-10-10" }, Date.parse("2026-10-10T23:59:59Z") / 1000)).toBe("unknown");
  });
  it("does not substitute storage hardware for an independently enforced quorum", () => {
    const control = makeDeploymentControl("storage", "mint", { authority: { authorityKey: "issuer-key", model: "eoa", threshold: null }, keyCustody: "hardware-wallet" });
    const semantic = V9_CANDIDATE_POLICY_V1.policy.semantic, mint = makeReviewedMintInput(control.controlKey);
    for (const keyCustody of ["hardware-wallet", "unknown", "hsm"] as const) {
      expect(gradeEconomicControlAuthority({ ...control, keyCustody }, mint, semantic)).toBe(50);
    }
  });
});

const IMPLEMENTATION_CLOCK_SEC = Date.UTC(2026, 9, 10, 12) / 1_000;
const AS_OF_DATE_SEC = Date.UTC(2026, 9, 10) / 1_000;

function compileLaunchDate(alpha: Partial<V9ExtensionRegistryMeta>, beta: Partial<V9ExtensionRegistryMeta> = {}, gamma: Partial<V9ExtensionRegistryMeta> = {}) {
  const fixedInput = normalizeSafetyScoreV9CompilerInput(makeV9TwoAssetFixedInput({ clockSec: IMPLEMENTATION_CLOCK_SEC }));
  const metaById = new Map<string, V9ExtensionRegistryMeta>([
    ["alpha", { id: "alpha", mechanismArchetype: "tbill", launchDate: "2020-01-01", ...alpha }],
    ["beta", { id: "beta", mechanismArchetype: "tbill", launchDate: "2019-01-01", ...beta }],
    ["gamma", { id: "gamma", mechanismArchetype: "tbill", launchDate: "2018-01-01", ...gamma }],
  ]);
  const asset = buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixedInput, { metaById }).assets.find((r) => r.assetId === "alpha");
  expect(asset).toBeDefined();
  return asset!.launchedAtSec;
}

describe("production implementation-age compilation", () => {
  it.each([["2025-H1", "2025-06-30"], ["2025-H2", "2025-12-31"]])("resolves half-year implementation date %s to its inclusive end", (date, expected) => {
    expect(compileLaunchDate({ implementationLaunchDate: date })).toBe(Date.parse(`${expected}T00:00:00Z`) / 1_000);
  });

  it.each(["2026", "2026-10", "2026-Q4", "2026-H2"])("clamps future fuzzy period %s to the fixed scoring UTC date", (date) => {
    expect(compileLaunchDate({ implementationLaunchDate: date })).toBe(AS_OF_DATE_SEC);
  });

  it("walks the full variant chain and retains the newest layer rather than the final parent", () => {
    expect(compileLaunchDate({ variantOf: "beta", variantKind: "pure-wrapper" }, { implementationLaunchDate: "2025-08-19", variantOf: "gamma", variantKind: "pure-wrapper" }, { implementationLaunchDate: "2022-04-01" })).toBe(Date.UTC(2025, 7, 19) / 1_000);
    expect(compileLaunchDate({ variantOf: "beta", variantKind: "pure-wrapper" }, { variantOf: "gamma", variantKind: "pure-wrapper" }, { implementationLaunchDate: "2025-H1" })).toBe(Date.UTC(2025, 5, 30) / 1_000);
  });

  it("terminates a variant cycle and uses the newest visited implementation layer", () => {
    expect(compileLaunchDate({ variantOf: "beta", variantKind: "pure-wrapper" }, { implementationLaunchDate: "2025-08-19", variantOf: "alpha", variantKind: "pure-wrapper" })).toBe(Date.UTC(2025, 7, 19) / 1_000);
  });

  it("keeps a newer child layer and falls back to launchDate when no implementation date is authored", () => {
    expect(compileLaunchDate({ launchDate: "2025-09-01", variantOf: "beta", variantKind: "pure-wrapper" }, { implementationLaunchDate: "2022-04-01" })).toBe(Date.UTC(2025, 8, 1) / 1_000);
  });

  it("keeps missing and invalid launch dates unavailable", () => {
    expect(compileLaunchDate({ launchDate: undefined })).toBeNull();
    expect(compileLaunchDate({ implementationLaunchDate: "invalid" })).toBeNull();
  });
});

function roleFixture(anchorWeight = 0.001) {
  const fixedInput = structuredClone(normalizeSafetyScoreV9CompilerInput(makeV9ThreeAssetFixedInput(0.8)));
  const slices = [
    { name: "Beta reserve", pct: 70, risk: "low" as const, coinId: "beta", depType: "collateral" as const },
    { name: "Gamma reserve", pct: 30, risk: "low" as const, coinId: "gamma", depType: "collateral" as const },
  ];
  fixedInput.liveReserveMap.alpha = slices;
  const alpha: V9ExtensionRegistryMeta = {
    id: "alpha", mechanismArchetype: "tbill", reserves: slices,
    dependencies: [{ id: "beta", type: "collateral", weight: anchorWeight }],
    dependencyReview: {
      reviewedAt: new Date(fixedInput.clockSec * 1000).toISOString().slice(0, 10),
      reviewer: "Role fixture", confidence: "verified", rationale: "Reviewed upstream issuance stack, independent of reserve weights.",
      sources: [{ label: "Issuer evidence", url: "https://example.com/issuer" }],
      relationships: [{ id: "beta", type: "collateral", weight: 0.001, economicRole: "control-operator", reason: "Reviewed issuance stack." }],
    },
  };
  return { fixedInput, metaById: new Map<string, V9ExtensionRegistryMeta>([
    ["alpha", alpha], ["beta", { id: "beta", mechanismArchetype: "tbill" }], ["gamma", { id: "gamma", mechanismArchetype: "tbill" }],
  ]) };
}

describe("reserve basket and reviewed role coexistence", () => {
  const compileAlphaDeps = (fixture: ReturnType<typeof roleFixture>) =>
    buildSafetyScoreV9BaselineExtensionFromNormalizedInput(fixture.fixedInput, { metaById: fixture.metaById }).assets.find((a) => a.assetId === "alpha")!.dependencies!;

  it("keeps measured reserve shares and the independently anchored role", () => {
    const dependency = compileAlphaDeps(roleFixture());
    expect(dependency.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ upstreamAssetId: "beta", economicRole: "basket-exposure", weight: 0.7 }),
      expect.objectContaining({ upstreamAssetId: "gamma", economicRole: "basket-exposure", weight: 0.3 }),
      expect.objectContaining({ upstreamAssetId: "beta", economicRole: "control-operator", weight: 0.001 }),
    ]));
    expect(dependency.diagnostics.issueCodes).not.toContain("dependency-review-mismatch");
  });

  it("does not duplicate anchored un-roled reviews over a live reserve base", () => {
    const fixture = roleFixture(), alpha = fixture.metaById.get("alpha")!;
    alpha.dependencies = [{ id: "beta", type: "collateral", weight: 0.7 }, { id: "gamma", type: "collateral", weight: 0.3 }];
    alpha.dependencyReview!.relationships = [
      { id: "beta", type: "collateral", weight: 0.7, reason: "Reviewed reserve identity." },
      { id: "gamma", type: "collateral", weight: 0.3, reason: "Reviewed reserve identity." },
    ];
    const dependency = compileAlphaDeps(fixture);
    expect(dependency.edges.map((e) => ({ id: e.upstreamAssetId, type: e.dependencyType, role: e.economicRole, weight: e.weight }))).toEqual([
      { id: "beta", type: "collateral", role: "basket-exposure", weight: 0.7 },
      { id: "gamma", type: "collateral", role: "basket-exposure", weight: 0.3 },
    ]);
    expect(dependency.diagnostics.graphState).toBe("valid");
  });

  it("does not admit a subset role review whose authored weight differs", () => {
    const dependency = compileAlphaDeps(roleFixture(0.002));
    expect(dependency.diagnostics.issueCodes).toContain("dependency-review-mismatch");
    expect(dependency.edges.some((e) => e.economicRole === "control-operator")).toBe(false);
    expect(dependency.edges.filter((e) => e.economicRole === "basket-exposure").map((e) => e.weight)).toEqual([0.7, 0.3]);
  });
});

const CORE_ROUTE = "hyperliquid:0x88102bea0bbad5f301f6e9e4dacdf979";
const CLOCK = 1791184659;

function compileTransport(clockSec = CLOCK) {
  const bridgeRouteRisk = BridgeRouteRiskProfileSchema.parse(feusdRisk.bridgeRouteRisk);
  const flat = (c: number) => ({ current: c, circulatingPrevDay: c, circulatingPrevWeek: c, circulatingPrevMonth: c });
  const fixed = makeV9FixedInput({ assetId: "feusd-felix", clockSec, chainSupplyByChain: { hyperevm: flat(9_000_000), hyperliquid: flat(1_000_000) } });
  const extension = buildSafetyScoreV9BaselineExtension(fixed, {
    reviewedTransferFacts: new Map(),
    metaById: new Map([["feusd-felix", { id: "feusd-felix", bridgeRouteRisk, mechanismArchetype: "fiat-cash" as const, contracts: [{ chain: "hyperevm", address: "0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70", decimals: 18 }] }]]),
  });
  const asset = compileSafetyScoreV9FactSetFromNormalizedInput(normalizeFixedInput(fixed), extension).assets[0]!;
  return { asset, control: asset.controls.find((c) => c.deploymentKey === CORE_ROUTE) };
}

describe("same-chain HyperCore system transport", () => {
  it("compiles consensus authority and escrow impairment without bridge-validator or mint credit", () => {
    const { control } = compileTransport();
    expect(control).toBeDefined();
    if (!control) return;
    expect(control.status.observationState).toBe("bounded-unknown");
    expect(control.incidentState).toBe("unknown");
    expect(control.factorStatuses?.incidentState).toMatchObject({ observationState: "missing", gapIds: [`feusd-felix:gap:control:${control.controlKey}:incidentState`] });
    expect(control.authority).toMatchObject({
      authorityKey: "consensus:hyperliquid", model: "chain-consensus", threshold: null,
      sameChainSystemTransport: { family: "hypercore-evm-spot", tokenIndex: 241, systemAddress: "0x20000000000000000000000000000000000000f1" },
    });
    expect(control.capabilities).toEqual(["custody-transfer"]);
    expect(control.capSemantics).toEqual({ kind: "not-applicable", bound: null });
    expect(control.claimImpairment).toBe("bounded");
    expect(control.economicLossScope).toBe("deployment");
    expect(effectiveAuthoritySignatureRequirement(control.authority)).toBeNull();
    expect(gradeEconomicControlAuthority(control, makeReviewedMintInput(control.controlKey), V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe(60);
    expect(control.failureDomains).toContainEqual({ kind: "bridge-route", key: "consensus:hyperliquid" });
  });

  it("drops stale transport controls and marks bridge review lapsed rather than renewing a system-family label", () => {
    const { asset, control } = compileTransport(Date.parse("2026-10-05T00:00:00Z") / 1000 + V9_REVIEW_EVIDENCE_MAX_AGE_SEC + 1);
    expect(control).toBeUndefined();
    expect(asset.economicControlReview.bridge).toMatchObject({ status: { observationState: "stale" }, lapsedReview: true });
  });

  it("admits escrow-only same-chain coverage but rejects an invalid family bypass", () => {
    const bridgeRouteRisk = BridgeRouteRiskProfileSchema.parse(feusdRisk.bridgeRouteRisk);
    const metadata = { id: "feusd-felix", bridgeRouteRisk, contracts: [] };
    expect(validateMintBridgeOwnership(metadata).some((r) => r.code === "representation-route-without-bridge-mint")).toBe(false);
    bridgeRouteRisk.controls![0]!.sameChainSystemTransport!.tokenIndex = 242;
    expect(validateMintBridgeOwnership(metadata).some((r) => r.code === "representation-route-without-bridge-mint")).toBe(true);
  });

  it.each([
    ["wrong index", { sameChainSystemTransport: { ...feusdRisk.bridgeRouteRisk.controls[0]!.sameChainSystemTransport, tokenIndex: 242 } }],
    ["validator relabel", { authorityType: "validator-quorum" }],
    ["invented quorum", { threshold: 2, signerCount: 3 }],
    ["arbitrary mint", { capabilities: ["bridge-mint"] }],
    ["wrong route", { routeRefs: ["hyperliquid:0x11111111111111111111111111111111"] }],
    ["missing evidence pin", { observedBlock: undefined }],
  ])("rejects %s rather than guessing family semantics", (_name, override) => {
    const p = structuredClone(feusdRisk.bridgeRouteRisk);
    Object.assign(p.controls[0]!, override);
    expect(BridgeRouteRiskProfileSchema.safeParse(p).success).toBe(false);
  });

  it("rejects an unjoined linked EVM identity", () => {
    const p = structuredClone(feusdRisk.bridgeRouteRisk);
    p.controls[0]!.sameChainSystemTransport.evmToken = "hyperevm:0x1111111111111111111111111111111111111111";
    expect(BridgeRouteRiskProfileSchema.safeParse(p).success).toBe(false);
  });

  it("does not derive a known consensus authority from a bare label", () => {
    expect(projectControlAuthority({ authorityType: "chain-consensus", fallbackKey: "unproved" })?.model).toBe("unknown");
  });
});

const MINT_CLOCK = Date.parse("2026-10-07T14:00:00Z") / 1_000;
const ASSET_ID = "fixture-mint-authored";
const SOURCE = { label: "Fixture review", url: "https://example.com/review" };
const LABEL = "Fixture native minter";

const mintControl = (overrides: Partial<MintAuthorityControl> = {}): MintAuthorityControl => ({
  chain: "arbitrum", address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", label: LABEL,
  role: "direct-minter", authorityType: "contract", directMintAbility: "direct", sources: [SOURCE], ...overrides,
});

const mintProfile = (overrides: Partial<MintAuthorityProfile> = {}): MintAuthorityProfile => ({
  mintPath: "issuer-direct-mint", authorityPosture: "partially-bounded-admin", confidence: "verified",
  summary: "The fixture has a reviewed native issuance authority.", controls: [mintControl()],
  review: { sources: [SOURCE], evidence: "The fixture review identifies the native issuance authority.", reviewer: "Fixture reviewer", reviewedAt: "2026-10-01", disposition: "unresolved" },
  ...overrides,
});

const meta = (overrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta => ({ id: ASSET_ID, mechanismArchetype: "fiat-cash", ...overrides });

function compileFixture(metadata: V9ExtensionRegistryMeta) {
  const fixed = makeV9FixedInput({ assetId: metadata.id, clockSec: MINT_CLOCK });
  const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: new Map([[metadata.id, metadata]]) });
  return { extension, compiled: compileSafetyScoreV9FactSetFromNormalizedInput(normalizeFixedInput(fixed), extension) };
}

const mintControlKey = (assetId: string, control: MintAuthorityControl): string =>
  `mint-meta:${assetId}:${domainDigest("safety-score-v9.mint-control-key.v1", {
    chain: control.chain ?? null, address: control.address?.toLowerCase() ?? null, label: control.label,
    role: control.role, authorityType: control.authorityType, directMintAbility: control.directMintAbility,
    deploymentRefs: [...(control.deploymentRefs ?? [])].map(normalizeDeploymentId).sort(compareText),
  }).slice(0, 20)}`;

const reviewPayload = (scope: { kind: "control"; controlId: string } | { kind: "control"; controlKey: string }) => ({
  reviewId: `fixture-negative:${ASSET_ID}`, assetId: ASSET_ID, scope, reviewedAt: "2026-10-07T14:00:00Z", reviewer: "Fixture researcher",
  windowStartSec: Date.parse("2024-01-01T00:00:00Z") / 1_000, windowEndSec: MINT_CLOCK, conclusion: "no-known-incident",
  searchedSurfaces: [
    { kind: "issuer-status", url: "https://example.com/issuer-status", finding: "Issuer status and announcements searched for this asset and chain; no known control incident." },
    { kind: "explorer-events", url: "https://example.com/explorer-events", finding: "Exact deployment's displayed events tab shows no Pause/EmergencyStop events; paused()=false at pinned block 123 with timestamp 2026-10-07T13:00:00Z." },
    { kind: "incident-tracker", url: "https://example.com/incident-tracker", finding: "DefiLlama hacks, rekt.news and rail-provider security disclosures searched by issuer, asset, rail and chain; no known affected control." },
  ],
  sources: [
    { label: "Primary status", url: "https://example.com/issuer-status", observedAt: "2026-10-07T14:00:00Z", location: "Status archive", excerpt: "Operational" },
    { label: "Exact explorer and pinned emergency read", url: "https://example.com/explorer-events", observedAt: "2026-10-07T14:00:00Z", location: "Creation timestamp 2024-01-01; events tab; block 123", excerpt: "No displayed emergency event; paused=false." },
    { label: "Incident and rail searches", url: "https://example.com/incident-tracker", observedAt: "2026-10-07T14:00:00Z", location: "Issuer/asset/rail/chain search results", excerpt: "No known affected control found." },
  ],
});

describe("Safety Score v9 authored mint-control identity (IR-1d)", () => {
  const routedIncidentState = (
    controls: Parameters<typeof routeSafetyScoreV9NegativeIncidentReviews>[0],
    authored: Parameters<typeof routeSafetyScoreV9NegativeIncidentReviews>[3],
  ) => routeSafetyScoreV9NegativeIncidentReviews(controls, ASSET_ID, MINT_CLOCK, authored, [])[0]!.incidentState;

  it("carries the authored label into the compiled control fact and leaves the digest key unchanged", () => {
    const control = mintControl();
    const asset = compileFixture(meta({ mintAuthority: mintProfile({ controls: [control] }) })).compiled.assets[0]!;
    expect(asset.controls).toHaveLength(1);
    const fact = asset.controls[0]!;
    expect(fact.authoredControlId).toBe(LABEL);
    expect(fact).not.toHaveProperty("authoredControlIds");
    expect(fact.deploymentKey).toBe(`asset:${ASSET_ID}`);
    expect(fact.controlKey).toBe(mintControlKey(ASSET_ID, control));
    const wholeControlGap = `${ASSET_ID}:gap:deployment-control:${fact.controlKey}`;
    const incidentGap = `${ASSET_ID}:gap:control:${fact.controlKey}:incidentState`;
    expect(fact.status.gapIds).toEqual([wholeControlGap]);
    expect(fact.factorStatuses?.incidentState?.gapIds).toEqual([incidentGap]);
    expect(asset.gaps.map((g) => g.gapId).filter((id) => id.includes("mint"))).toEqual(expect.arrayContaining([wholeControlGap, incidentGap]));
    expect(asset.gaps.some((g) => g.gapId.includes(LABEL))).toBe(false);
  });

  it("propagates the authored label onto every derived execution-path row", () => {
    const control = mintControl();
    const scope = reviewedScope({ controllerDeployment: `${control.chain}:${control.address}`, inventory: "complete", confidence: "verified" });
    const asset = compileFixture(meta({ mintAuthority: mintProfile({ controls: [{ ...control, executionScope: scope }] }) })).compiled.assets[0]!;
    expect(asset.controls).toHaveLength(1);
    const fact = asset.controls[0]!;
    expect(fact.controlKey).toBe(`${mintControlKey(ASSET_ID, control)}:path:${scope.paths[0]!.id}`);
    expect(fact.deploymentKey).toBe(`asset:${ASSET_ID}`);
    expect(fact.authoredControlId).toBe(LABEL);
    const authoredReview = V9AuthoredNegativeIncidentReviewSchema.parse(reviewPayload({ kind: "control", controlId: LABEL }));
    expect(routedIncidentState(asset.controls, [authoredReview])).toBe("none");
  });

  it("keeps the authored identity while the digest churns, and resolves one review onto both facts", () => {
    const correctedAddress = "0xcccccccccccccccccccccccccccccccccccccccc";
    const original = compileFixture(meta({ mintAuthority: mintProfile() })).compiled.assets[0]!;
    const reKeyed = compileFixture(meta({ mintAuthority: mintProfile({ controls: [mintControl({ address: correctedAddress })] }) })).compiled.assets[0]!;
    const originalFact = original.controls[0]!, reKeyedFact = reKeyed.controls[0]!;

    expect(originalFact.controlKey).toBe(mintControlKey(ASSET_ID, mintControl()));
    expect(reKeyedFact.controlKey).toBe(mintControlKey(ASSET_ID, mintControl({ address: correctedAddress })));
    expect(reKeyedFact.controlKey).not.toBe(originalFact.controlKey);
    expect(originalFact.authoredControlId).toBe(LABEL);
    expect(reKeyedFact.authoredControlId).toBe(LABEL);
    expect(reKeyedFact.factorStatuses?.incidentState?.gapIds).toEqual([`${ASSET_ID}:gap:control:${reKeyedFact.controlKey}:incidentState`]);

    const authoredReview = V9AuthoredNegativeIncidentReviewSchema.parse(reviewPayload({ kind: "control", controlId: LABEL }));
    expect(originalFact.incidentState).toBe("unknown");
    expect(routedIncidentState(original.controls, [authoredReview])).toBe("none");
    expect(routedIncidentState(reKeyed.controls, [authoredReview])).toBe("none");

    const digestReview = V9NegativeIncidentReviewSchema.parse(reviewPayload({ kind: "control", controlKey: originalFact.controlKey }));
    expect(routedIncidentState(original.controls, [digestReview])).toBe("none");
    expect(routedIncidentState(reKeyed.controls, [digestReview])).toBe("unknown");
  });
});
