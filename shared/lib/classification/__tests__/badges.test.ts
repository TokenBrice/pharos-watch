import { describe, expect, it } from "vitest";
import type { MintAuthorityCoverageSummary } from "../../../types/stablecoin-client-meta";
import type { StablecoinMeta } from "../../../types/stablecoin-meta-schemas";
import { makeStablecoinMeta as makeCoin } from "../../../test-utils/stablecoin";
import {
  NO_VERIFIED_RESERVE_REPORT_LABEL,
  POR_BADGE_STYLES,
  POR_NEUTRAL_REPORT_LABEL,
  YIELD_ZONE_DESCRIPTIONS,
  YIELD_ZONE_LABELS,
  getProofOfReservesLabel,
  getProofOfReservesStyle,
} from "../badges";
import { resolveMintAuthorityStatusKind } from "../mint-authority";
import { lacksVerifiedReserveReport } from "../reserve-report";
import { resolveMechanismArchetype } from "../resolve-mechanism-archetype";
import { isThreatBand } from "../risk";

type ProofOfReserves = NonNullable<StablecoinMeta["proofOfReserves"]>;
type AssuranceMethod = NonNullable<ProofOfReserves["latestReport"]>["assuranceMethod"];

const REPORT: NonNullable<ProofOfReserves["latestReport"]> = {
  periodEnd: "2026-09-30",
  publishedAt: "2026-10-26",
  assuranceMethod: "examination",
  scope: "assets-and-liabilities",
  liabilityReconciliation: "full",
  reviewer: "test",
  confidence: "verified",
  sources: [{ label: "Examination report", url: "https://example.com/report" }],
};

function proof(overrides: Partial<ProofOfReserves> = {}): ProofOfReserves {
  return { type: "independent-audit", url: "https://example.com/reserves", ...overrides };
}

const REVIEWED_BLUE = /bg-blue-500/;

describe("getProofOfReservesStyle", () => {
  it("returns null without a proof entry, leaving absence copy to the caller", () => {
    expect([undefined, null].map((entry) => getProofOfReservesStyle(entry))).toEqual([null, null]);
  });

  // Only a reviewed examination or audit names an engagement; every other method stays neutral.
  it.each([
    ["examination", "Examination"], ["audit", "Audit"], ["unknown", "Independent Report"], ["review", "Independent Report"],
    ["agreed-upon-procedures", "Independent Report"], ["attestation", "Independent Report"], ["onchain-proof", "Independent Report"],
    ["self-verification", "Independent Report"], [null, "Independent Report"],
  ] as const satisfies readonly (readonly [AssuranceMethod | null, string])[])("labels an independent %s report %s", (method, label) => {
    const input = proof(method ? { latestReport: { ...REPORT, assuranceMethod: method } } : {}), before = structuredClone(input);
    const style = getProofOfReservesStyle(input);
    expect([style?.label, REVIEWED_BLUE.test(style!.cls)]).toEqual([label, label !== POR_NEUTRAL_REPORT_LABEL]);
    expect(input).toEqual(before);
  });

  it.each(["none", "undisclosed"] as const)("fails closed when the attestor tier is %s", (attestorTier) => {
    const unverified = proof({ type: "real-time", attestorTier });
    expect([lacksVerifiedReserveReport(unverified), getProofOfReservesStyle(unverified)]).toEqual([true, null]);
    expect([getProofOfReservesLabel(unverified), getProofOfReservesLabel(undefined)]).toEqual([NO_VERIFIED_RESERVE_REPORT_LABEL, null]);
  });

  it.each([
    ["agreed-upon-procedures", "Agreed-Upon Procedures"], ["attestation", "Independent Attestation"], ["real-time", "Real-Time PoR"], ["self-reported", "Self-Reported PoR"],
  ] as const)("keeps the existing %s label for non-independent engagements", (type, label) => {
    const por = getProofOfReservesStyle(proof({ type, latestReport: { ...REPORT, assuranceMethod: "audit" } }));
    expect([por, por?.label]).toEqual([POR_BADGE_STYLES[type], label]);
  });

  it("pins the raw storage-type fallback away from audit wording", () => {
    const { label, cls } = POR_BADGE_STYLES["independent-audit"];
    expect([label, POR_NEUTRAL_REPORT_LABEL, REVIEWED_BLUE.test(cls)]).toEqual(["Independent Report", "Independent Report", false]);
  });
});

describe("yield zone labels and descriptions", () => {
  it("uses claim-safe copy without bare safe wording", () => {
    expect(YIELD_ZONE_LABELS["play-it-safe"]).toBe("High grade, modest APY");
    for (const copy of [...Object.values(YIELD_ZONE_LABELS), ...Object.values(YIELD_ZONE_DESCRIPTIONS)]) {
      expect(copy).not.toMatch(/\bsafe\b/i);
    }
  });
});

it.each(["toString", "constructor"])("rejects inherited prototype key %s as a threat band", (value) => {
  expect(isThreatBand(value)).toBe(false);
});

describe("resolveMintAuthorityStatusKind", () => {
  const summary = (overrides: Partial<MintAuthorityCoverageSummary> = {}): MintAuthorityCoverageSummary => ({
    mintPath: "permissioned-minter",
    authorityPosture: "bounded-admin",
    confidence: "verified",
    ...overrides,
  });

  it.each(["manual-review", "unknown", "verified"] as const)(
    "keeps unresolved native issuance Unknown at %s confidence despite competing controls",
    (confidence) => {
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "unknown", authorityPosture: "unknown", confidence,
        controls: [{ authorityType: "safe", directMintAbility: "direct" }],
      }))).toBe("unknown");
    },
  );

  it("pins every status branch and precedence edge", () => {
    expect(resolveMintAuthorityStatusKind(null)).toBe("unknown");
    expect(resolveMintAuthorityStatusKind(undefined)).toBe("unknown");
    expect(resolveMintAuthorityStatusKind(summary({
      mintPath: "wrapped-or-variant-inherited", authorityPosture: "none-resolved",
      controls: [{ authorityType: "safe", directMintAbility: "direct" }],
    }))).toBe("inherited-authority");
    for (const authorityPosture of ["none-resolved", "none-resolved-mint"] as const) {
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "immutable-user-collateralized", authorityPosture,
      }))).toBe("no-privileged-mint");
    }
    expect(resolveMintAuthorityStatusKind(summary({
      mintPath: "bridge-or-oft-synthetic",
      controls: [{ authorityType: "safe", directMintAbility: "direct" }],
    }))).toBe("bridge-mint");
    for (const authorityType of ["safe", "multisig"] as const) {
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "issuer-direct-mint",
        controls: [{ authorityType, directMintAbility: "can-authorize" }],
      }))).toBe("multisig-mint");
      expect(resolveMintAuthorityStatusKind(summary({
        controls: [{ authorityType, directMintAbility: "none" }],
      }))).toBe("governed-mint");
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "user-collateralized-governed",
        controls: [{ authorityType, directMintAbility: "parameter-only" }],
      }))).toBe("governed-mint");
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "user-collateralized-governed",
        controls: [{ authorityType, directMintAbility: "parameter-only", canRaiseCap: true }],
      }))).toBe("multisig-mint");
    }
    for (const mintPath of ["issuer-direct-mint", "offchain-attested-minter"] as const) {
      expect(resolveMintAuthorityStatusKind(summary({ mintPath }))).toBe("issuer-or-backend-mint");
    }
    expect(resolveMintAuthorityStatusKind(summary({
      controls: [{ authorityType: "eoa", directMintAbility: "direct" }],
    }))).toBe("issuer-or-backend-mint");
    // A protocol vault/Fed contract, a governance quorum and a governance
    // timelock are not an issuer party named by the Issuer badge copy.
    for (const authorityType of ["contract", "dao-governor", "timelock"] as const) {
      expect(resolveMintAuthorityStatusKind(summary({
        mintPath: "user-collateralized-governed",
        controls: [{ authorityType, directMintAbility: "direct", canRaiseCap: true }],
      }))).toBe("governed-mint");
    }
    expect(resolveMintAuthorityStatusKind(summary())).toBe("governed-mint");
  });
});

describe("resolveMechanismArchetype", () => {
  const reg = (coins: StablecoinMeta[]): ReadonlyMap<string, StablecoinMeta> => new Map(coins.map((c) => [c.id, c]));

  it.each([
    ["parentless with archetype", makeCoin({ mechanismArchetype: "fiat-cash" }), [], "fiat-cash"],
    ["parentless without archetype", makeCoin({}), [], null],
    ["variant inherits parent", makeCoin({ id: "c", variantOf: "p", variantKind: "savings-passthrough" }), [makeCoin({ id: "p", mechanismArchetype: "cdp" })], "cdp"],
    ["variant with archetypeOverride", makeCoin({ id: "c", variantOf: "p", variantKind: "strategy-vault", mechanismArchetype: "synthetic-delta-neutral", archetypeOverride: true }), [makeCoin({ id: "p", mechanismArchetype: "fiat-cash" })], "synthetic-delta-neutral"],
    ["variant with unclassified parent", makeCoin({ id: "c", variantOf: "p", variantKind: "savings-passthrough", mechanismArchetype: "tbill" }), [makeCoin({ id: "p" })], null],
    ["variant with missing parent and own archetype", makeCoin({ id: "c", variantOf: "missing", variantKind: "strategy-vault", mechanismArchetype: "tbill" }), [], "tbill"],
    ["variant with missing parent and no archetype", makeCoin({ id: "c", variantOf: "missing", variantKind: "strategy-vault" }), [], null],
  ] as const)("resolves %s", (_label, coin, parents, expected) => {
    expect(resolveMechanismArchetype(coin, reg([...parents]))).toBe(expected);
  });

  it("returns own archetype without recursing on a self-cycle (variantOf === id)", () => {
    const coin = makeCoin({ id: "self", variantOf: "self", variantKind: "savings-passthrough", mechanismArchetype: "fiat-cash" });
    expect(resolveMechanismArchetype(coin, reg([coin]))).toBe("fiat-cash");
  });
});
