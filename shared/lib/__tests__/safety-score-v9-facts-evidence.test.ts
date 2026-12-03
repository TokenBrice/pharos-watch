import { describe, expect, it } from "vitest";
import {
  createV9EvidenceReference,
  createV9FactStatus,
  notApplicableV9Fact,
  requiredV9Applicability,
  unresolvedV9Applicability,
} from "../safety-score-v9/evidence";
import {
  collateralExposureV9Path,
  createV9FactGap,
  createV9FactGapV3,
  optionalExitV9Path,
  canonicalizeV9PublicReasons,
  type V9PublicReason,
} from "../safety-score-v9/reasons";
import {
  V9FactGapV2Schema,
  V9FactGapV3Schema,
} from "../../types/safety-score-v9-facts";
import { type V9EvidenceCauseProof, type V9EvidenceCauseScope, V9_UNRESEARCHED_CAUSE_PROOF } from "../../types/safety-score-v9-causes";
import { createV9GapIndex, projectGapReasons } from "../safety-score-v9/gap-index";
import { resolveV9ReasonTreatment, V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";

describe("Safety Score v9 evidence, applicability, and reason helpers", () => {
  it("preserves observed, published, rejected, current, and stale source states", () => {
    const observed = createV9EvidenceReference(
      {
        evidenceId: "e:observed",
        sourceId: "source",
        sourceGenerationId: "source:g1",
        disposition: "observed",
        observedAtSec: 900,
        maxAgeSec: 200,
      },
      1_000,
    );
    const published = createV9EvidenceReference(
      {
        evidenceId: "e:published",
        sourceId: "source",
        sourceGenerationId: "source:g1",
        disposition: "published",
        observedAtSec: 700,
        publishedAtSec: 710,
        maxAgeSec: 200,
      },
      1_000,
    );
    const rejected = createV9EvidenceReference(
      {
        evidenceId: "e:rejected",
        sourceId: "source",
        sourceGenerationId: "source:g1",
        disposition: "rejected",
        observedAtSec: 800,
        rejection: { code: "conflict", reason: "Conflicts with the bound producer generation.", rejectedAtSec: 850 },
      },
      1_000,
    );

    expect(observed.freshness).toEqual({ state: "current", ageSec: 100, maxAgeSec: 200 });
    expect(published.freshness).toEqual({ state: "stale", ageSec: 300, maxAgeSec: 200 });
    expect(rejected).toMatchObject({
      disposition: "rejected",
      freshness: { state: "not-assessed", ageSec: 200, maxAgeSec: null },
      rejection: { code: "conflict", rejectedAtSec: 850 },
    });
  });

  it("keeps evidence current through maxAgeSec and expires it one second later", () => {
    const source = {
      evidenceId: "e:boundary", sourceId: "source", sourceGenerationId: "source:g1",
      disposition: "observed" as const, observedAtSec: 800, maxAgeSec: 200,
    };
    expect(createV9EvidenceReference(source, 1_000).freshness).toEqual({
      state: "current", ageSec: 200, maxAgeSec: 200,
    });
    expect(createV9EvidenceReference(source, 1_001).freshness).toEqual({
      state: "stale", ageSec: 201, maxAgeSec: 200,
    });
  });

  it("rejects future publication and rejection clocks independently of observation", () => {
    const source = {
      evidenceId: "e:clock", sourceId: "source", sourceGenerationId: "source:g1", observedAtSec: 900,
    };
    const published = { ...source, disposition: "published" as const, publishedAtSec: 1_000 };
    const rejected = {
      ...source, disposition: "rejected" as const,
      rejection: { code: "conflict", reason: "Conflicting generation", rejectedAtSec: 1_000 },
    };
    expect(createV9EvidenceReference(published, 1_000).disposition).toBe("published");
    expect(createV9EvidenceReference(rejected, 1_000).disposition).toBe("rejected");
    expect(() => createV9EvidenceReference({ ...published, publishedAtSec: 1_001 }, 1_000)).toThrow();
    expect(() => createV9EvidenceReference({
      ...rejected, rejection: { ...rejected.rejection, rejectedAtSec: 1_001 },
    }, 1_000)).toThrow();
  });

  it("rejects future source times and contradictory source dispositions", () => {
    expect(() =>
      createV9EvidenceReference(
        {
          evidenceId: "e:future",
          sourceId: "source",
          sourceGenerationId: "source:g1",
          disposition: "observed",
          observedAtSec: 1_001,
        },
        1_000,
      ),
    ).toThrow("later than asOfSec");
    expect(() =>
      createV9EvidenceReference(
        {
          evidenceId: "e:published",
          sourceId: "source",
          sourceGenerationId: "source:g1",
          disposition: "published",
          observedAtSec: 900,
        },
        1_000,
      ),
    ).toThrow("Published evidence requires");
    expect(() =>
      createV9EvidenceReference(
        {
          evidenceId: "e:rejected",
          sourceId: "source",
          sourceGenerationId: "source:g1",
          disposition: "rejected",
          observedAtSec: 900,
        },
        1_000,
      ),
    ).toThrow("Rejected evidence requires");
  });

  it("keeps applicability independent from observation state", () => {
    expect(
      createV9FactStatus({
        applicability: requiredV9Applicability("backing.reserve.required"),
        observationState: "missing",
        gapIds: ["gap:reserve"],
      }),
    ).toMatchObject({ applicability: { state: "required" }, observationState: "missing" });
    expect(
      createV9FactStatus({
        applicability: notApplicableV9Fact("control.oracle.applicability", "No oracle-mediated mint path exists."),
        observationState: "known",
        evidenceRefIds: ["e:review"],
      }),
    ).toMatchObject({ applicability: { state: "not-applicable" }, observationState: "known" });
    expect(
      createV9FactStatus({
        applicability: unresolvedV9Applicability(
          "control.oracle.applicability",
          "Oracle branch applicability is unresolved.",
          "gap:oracle",
        ),
        observationState: "missing",
        gapIds: ["gap:oracle"],
      }),
    ).toMatchObject({ applicability: { state: "unresolved" }, observationState: "missing" });

    expect(() =>
      createV9FactStatus({
        applicability: notApplicableV9Fact("control.oracle.applicability", "Not applicable."),
        observationState: "missing",
        gapIds: ["gap:oracle"],
      }),
    ).toThrow("not-applicable facts must be known");
    expect(() =>
      createV9FactStatus({
        applicability: requiredV9Applicability("backing.reserve.required"),
        observationState: "stale",
        gapIds: ["gap:reserve"],
      }),
    ).toThrow("requires evidence");
  });


  it("versions evidence responsibility without weakening retained V2 parsing", () => {
    const retained = createV9FactGap({
      gapId: "gap:retained",
      reasonCode: "missing-runtime-route-evidence",
      ownerDomain: "exit",
      policyRuleId: "exit.runtime",
      observationState: "stale",
      path: optionalExitV9Path("dex:dex:g1:retained"),
      message: "Retained route evidence is stale.",
    });
    expect(V9FactGapV2Schema.parse(retained)).toEqual(retained);
    expect(() => V9FactGapV3Schema.parse(retained)).toThrow();
    expect(() => V9FactGapV2Schema.parse({ ...retained, responsibility: "producer-failed" })).toThrow(
      "Unrecognized key",
    );

    const current = createV9FactGapV3({ ...retained, responsibility: "producer-failed" });
    expect(current).toMatchObject({ responsibility: "unresearched", causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] } });
    expect(V9FactGapV3Schema.parse(current)).toEqual(current);
  });

  it("keeps expired/absent/unknown publication history at U until a current cause is proved", () => {
    const expiredPublication = createV9EvidenceReference(
      {
        evidenceId: "e:expired-publication",
        sourceId: "issuer-reserve-report",
        sourceGenerationId: "issuer-reserve-report:g1",
        disposition: "published",
        observedAtSec: 700,
        publishedAtSec: 710,
        maxAgeSec: 200,
      },
      1_000,
    );
    const gap = {
      gapId: "gap:expired-publication",
      reasonCode: "missing-latest-assurance-report" as const,
      ownerDomain: "backing" as const,
      policyRuleId: "backing.assurance.current",
      observationState: "stale" as const,
      path: collateralExposureV9Path("reserve:cash"),
      message: "The published assurance report is outside the freshness window.",
      evidenceRefIds: [expiredPublication.evidenceId],
      responsibility: "issuer-undisclosed" as const,
    };

    const withIssuerHistory = createV9FactGapV3({
      ...gap,
      evidenceHistory: { publishedBy: "issuer", references: [expiredPublication] },
    });
    expect(withIssuerHistory.responsibility).toBe("unresearched");
    expect(withIssuerHistory.causeProof.cause).toBe("U");
    expect(withIssuerHistory.evidenceHistory).toEqual({ publishedBy: "issuer", evidenceRefIds: [expiredPublication.evidenceId] });
    expect(createV9FactGapV3({
      ...gap,
      evidenceHistory: { publishedBy: "parent", references: [expiredPublication] },
    }).responsibility).toBe("unresearched");
    expect(createV9FactGapV3({
      ...gap,
      evidenceHistory: { publishedBy: "issuer", references: [] },
    }).responsibility).toBe("unresearched");
    expect(createV9FactGapV3({
      ...gap,
      evidenceHistory: { publishedBy: "unknown", references: [expiredPublication] },
    }).responsibility).toBe("unresearched");
    const observedOnly = createV9EvidenceReference({
      evidenceId: "e:observed-only", sourceId: "issuer-reserve-report", sourceGenerationId: "report:g1",
      disposition: "observed", observedAtSec: 700, maxAgeSec: 200,
    }, 1_000);
    const currentPublication = createV9EvidenceReference({
      evidenceId: "e:current", sourceId: "issuer-reserve-report", sourceGenerationId: "report:g2",
      disposition: "published", observedAtSec: 900, publishedAtSec: 910, maxAgeSec: 200,
    }, 1_000);
    for (const reference of [observedOnly, currentPublication]) {
      expect(createV9FactGapV3({
        ...gap,
        evidenceHistory: { publishedBy: "issuer", references: [reference] },
      }).responsibility).toBe("unresearched");
    }
    expect(createV9FactGapV3({
      ...gap,
      observationState: "missing",
      evidenceHistory: { publishedBy: "issuer", references: [expiredPublication] },
    }).responsibility).toBe("unresearched");
  });
});

const scope: V9EvidenceCauseScope = {
  pillar: "exit", componentKey: "execution", factorKey: "observationConfidence", routeKey: "dex",
  exposureId: null, requiredDatum: "current execution quote",
};
const failedProducerProof: V9EvidenceCauseProof = {
  cause: "A", producerState: "producer-failed", sourceId: "dex", sourceGenerationId: "run-1",
  observedAtSec: 1_791_158_400, evidenceRefIds: ["failed-quote"], rejectionCode: "http-502",
};
function gap(gapId: string, causeProof: V9EvidenceCauseProof = V9_UNRESEARCHED_CAUSE_PROOF) {
  return createV9FactGapV3({
    gapId, reasonCode: "missing-runtime-route-evidence", ownerDomain: "exit", policyRuleId: "exit:execution",
    observationState: "missing", path: { kind: "optional-exit", routeKey: "dex" },
    message: "A current quote is unavailable.", responsibility: "issuer-undisclosed", causeProof, causeScope: scope,
  });
}
function publicReason(sourceGapId: string, causeGapIds: string[], path = "exit:dex"): V9PublicReason {
  return { code: "missing-runtime-route-evidence", path, message: "A current quote is unavailable.",
    sourceGapId, cause: "U", causeGapIds, causeProof: V9_UNRESEARCHED_CAUSE_PROOF, responsibility: "unresearched" };
}

describe("cause-aware responsibility and atomic reason identity", () => {
  it("does not turn a legacy issuer label into researched issuer nondisclosure", () => {
    const unresolved = gap("unreviewed-quote");
    expect(unresolved.causeProof).toEqual(V9_UNRESEARCHED_CAUSE_PROOF);
    expect(unresolved.responsibility).toBe("unresearched");
    const treatment = resolveV9ReasonTreatment(V9_CANDIDATE_POLICY_V1, unresolved.reasonCode, unresolved.causeProof.cause);
    expect(treatment.scoringDisposition).toBe("bounded-uncertainty");
    expect(treatment.critical).toBe(false);
  });

  it("uses producer proof rather than a conflicting caller-supplied issuer label", () => {
    const failed = gap("failed-quote-gap", failedProducerProof);
    expect(failed.responsibility).toBe("producer-failed");
    const treatment = resolveV9ReasonTreatment(V9_CANDIDATE_POLICY_V1, failed.reasonCode, failed.causeProof.cause);
    expect(treatment.scoringDisposition).toBe("excluded-pipeline");
    expect(treatment.critical).toBe(false);
  });

  it("rejects incompatible proofs before duplicate gap IDs can erase their cause", () => {
    expect(() => createV9GapIndex([gap("same-gap"), gap("same-gap", failedProducerProof)])).toThrow();
    expect(() => createV9GapIndex([gap("same-gap"), { ...gap("same-gap"), causeScope: { ...scope, routeKey: "other" } }])).toThrow();
  });

  it("rejects incompatible proofs before public or source-gap deduplication", () => {
    const original = publicReason("same-gap", ["same-gap"]);
    const contradictory: V9PublicReason = { ...original, cause: "A", causeProof: failedProducerProof, responsibility: "producer-failed" };
    expect(() => canonicalizeV9PublicReasons([original, contradictory])).toThrow();
    expect(() => canonicalizeV9PublicReasons([original, { ...contradictory, path: "exit:other" }], { dedupeSourceGapIds: true })).toThrow();
  });

  it("merges every causal reference when compatible public identities collapse", () => {
    const merged = canonicalizeV9PublicReasons([
      publicReason("gap-a", ["gap-a"]), publicReason("gap-b", ["gap-b", "gap-c"]),
    ]);
    expect(merged).toEqual([expect.objectContaining({ causeGapIds: ["gap-a", "gap-b", "gap-c"] })]);
  });

  it("counts one source gap once without losing secondary composite references", () => {
    const merged = canonicalizeV9PublicReasons([
      publicReason("shared-gap", ["shared-gap"], "exit:a"),
      publicReason("shared-gap", ["secondary-gap", "shared-gap"], "exit:b"),
    ], { dedupeSourceGapIds: true });
    expect(merged).toEqual([expect.objectContaining({ sourceGapId: "shared-gap", causeGapIds: ["secondary-gap", "shared-gap"] })]);
  });

  it("keeps independent atomic gaps with different public scopes distinct", () => {
    const reasons = canonicalizeV9PublicReasons([
      publicReason("gap-a", ["gap-a"], "exit:a"), publicReason("gap-b", ["gap-b"], "exit:b"),
    ], { dedupeSourceGapIds: true });
    expect(reasons.map((reason) => reason.sourceGapId)).toEqual(["gap-a", "gap-b"]);
  });

  it("projects each atom with its controlling cause and excludes only the proven producer failure", () => {
    const projected = projectGapReasons({
      index: createV9GapIndex([gap("failed", failedProducerProof), gap("unreviewed")]),
      gapIds: ["failed", "unreviewed"], path: "exit:dex", fallbackCode: "missing-runtime-route-evidence",
      treatmentFor: (code, cause) => resolveV9ReasonTreatment(V9_CANDIDATE_POLICY_V1, code, cause).scoringDisposition,
    });
    expect(projected.map(({ cause, causeGapIds, responsibility, treatment }) => ({ cause, causeGapIds, responsibility, treatment }))).toEqual([
      { cause: "A", causeGapIds: ["failed"], responsibility: "producer-failed", treatment: "excluded-pipeline" },
      { cause: "U", causeGapIds: ["unreviewed"], responsibility: "unresearched", treatment: "bounded-uncertainty" },
    ]);
  });

  it("treats an unresolved fallback as U rather than a label-authorized pipeline outage", () => {
    const projected = projectGapReasons({
      index: createV9GapIndex([]), gapIds: ["not-in-cohort"], path: "exit:dex", fallbackCode: "unsupported-same-notional-route",
      treatmentFor: (code, cause) => resolveV9ReasonTreatment(V9_CANDIDATE_POLICY_V1, code, cause),
    });
    expect(projected[0]).toMatchObject({ cause: "U", responsibility: "unresearched", causeGapIds: ["not-in-cohort"] });
    expect(projected[0]!.treatment.scoringDisposition).toBe("bounded-uncertainty");
    expect(projected[0]!.treatment.critical).toBe(false);
  });
});
