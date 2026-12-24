import { describe, expect, it } from "vitest";
import type { V9DeploymentControlFactV2, V9FactStatusV2 } from "../../types/safety-score-v9-facts";
import {
  evaluateV9AccessPosture,
  type EvaluateV9AccessPostureArgs,
  type V9AccessPostureAssetFacts,
} from "../safety-score-v9/access-posture";
import { V9_CANDIDATE_POLICY_V1, loadV9MethodologyPolicy } from "../safety-score-v9/policy";
import { boundedUnknown, missing, notApplicable, requiredKnown, stale } from "./safety-score-v9-fixtures.test-support";
import { evaluateV9AccessLookthrough, resolveV9AccessClaimGraph } from "../safety-score-v9/access-lookthrough";
import { makeAccessGraph } from "./safety-score-v9-access-lookthrough.test-support";

function control(
  controlKey: string,
  controlKind: V9DeploymentControlFactV2["controlKind"],
  capabilities: V9DeploymentControlFactV2["capabilities"],
  overrides: Partial<V9DeploymentControlFactV2> = {},
): V9DeploymentControlFactV2 {
  return {
    controlKey,
    deploymentKey: `deployment:${controlKey}`,
    sourceGenerationId: "research:fixture",
    controlKind,
    scope: "global",
    status: requiredKnown(`control.${controlKey}`),
    capabilities,
    capSemantics: { kind: "bounded", bound: { amount: 0.1, unit: "supply-fraction" } },
    claimImpairment: "bounded",
    economicLossScope: "global-claim",
    authority: { authorityKey: `authority:${controlKey}`, model: "issuer-backend", threshold: null },
    delaySec: 0,
    materialSupplyShare: null,
    keyCustody: "unknown",
    modulesOrGuards: "unknown",
    incidentState: "none",
    failureDomains: [{ kind: "upgrade-control", key: controlKey }],
    ...overrides,
  };
}

type ExitRouteFixture = V9AccessPostureAssetFacts["exitRoutes"][number];

function resolvedOutput(routeKey: string): ExitRouteFixture["output"] {
  return {
    status: requiredKnown(`output.${routeKey}`),
    kind: "tracked-stablecoin",
    assetKeys: ["asset:usd"],
    basketWeights: [],
    valuation: {
      basis: "reviewed-par",
      referenceAssetKey: "asset:usd",
      unitValueUsd: 1,
      expectedUnitValueUsd: 1,
      valueRetentionRatio: 1,
      sourceId: "fixture",
      sourceGenerationId: "fixture:generation",
      observedAtSec: 1_780_000_000,
      asOfSec: 1_780_000_000,
      confidence: "high",
      freshness: { state: "current", ageSec: 0, maxAgeSec: 86_400 },
      evidenceRefIds: [`evidence:output.${routeKey}`],
    },
  };
}

function route(
  routeKey: string,
  holderAccess: ExitRouteFixture["holderAccess"] = "permissionless",
  status = requiredKnown(`route.${routeKey}`),
  overrides: Partial<ExitRouteFixture> = {},
): ExitRouteFixture {
  return {
    routeKey,
    lane: "redemption" as const,
    holderAccess,
    status,
    scoreEligible: true,
    routeFamily: "issuer-redemption",
    coverageClass: "exact-complete",
    evidenceKind: "documented-terms",
    failureDomains: [{ kind: "redemption-rail", key: routeKey }],
    output: resolvedOutput(routeKey),
    ...overrides,
  };
}

function facts(
  controls: readonly V9DeploymentControlFactV2[] = [],
  exitRoutes: V9AccessPostureAssetFacts["exitRoutes"] = [],
  exitStatus: V9FactStatusV2 = exitRoutes.length > 0 ? requiredKnown("exit") : missing("exit"),
): V9AccessPostureAssetFacts {
  return {
    assetId: "fixture-asset",
    controlStatus: controls.length > 0 ? requiredKnown("controls") : notApplicable("controls"),
    exitStatus,
    controls,
    exitRoutes,
  };
}

function args(overrides: Partial<EvaluateV9AccessPostureArgs> = {}): EvaluateV9AccessPostureArgs {
  return {
    policy: V9_CANDIDATE_POLICY_V1,
    facts: facts(),
    transfer: { status: requiredKnown("transfer"), posture: "permissionless" },
    freezeReviews: [
      { source: "blacklist", status: requiredKnown("blacklist"), reach: "none" },
      { source: "upstream", status: requiredKnown("upstream-freeze"), reach: "none" },
    ],
    ...overrides,
  };
}

describe("Safety Score v9 access posture", () => {
  it("exposes restrictive centralized access without producing an economic score", () => {
    const issuer = control("issuer:admin", "governance", ["freeze", "mint", "upgrade"]);
    const redemption = route("redemption:issuer", "institutional-eligible");
    const result = evaluateV9AccessPosture(
      args({
        facts: facts([issuer], [redemption]),
        transfer: { status: requiredKnown("transfer"), posture: "restrictable" },
        freezeReviews: [{ source: "blacklist", status: requiredKnown("blacklist"), reach: "individual" }],
      }),
    );

    expect(result).toMatchObject({
      transfer: "restrictable",
      freezeExposure: "direct",
      primaryExit: "eligibility-gated",
      governance: "single-entity",
      unknownFields: [],
      signals: [
        "authority:governance:single-entity",
        "authority:issuance:single-entity",
        "authority:pause:single-entity",
        "authority:upgrade:single-entity",
        "freeze:direct",
        "governance:single-entity",
        "primary-exit:eligibility-gated",
        "transfer:restrictable",
      ],
    });
    expect(result).not.toHaveProperty("score");
  });

  it("maps individual blacklistability to direct censorship posture", () => {
    const result = evaluateV9AccessPosture(
      args({
        freezeReviews: [{ source: "blacklist", status: requiredKnown("blacklist"), reach: "individual" }],
      }),
    );

    expect(result.freezeExposure).toBe("direct");
    expect(result).not.toHaveProperty("economicPenalty");
  });

  it("does not let an unresolved optional route erase a known permissionless primary exit", () => {
    const open = route("redemption:open", "permissionless");
    const unresolved = route("redemption:unknown", "unknown", stale("route.unknown"));
    const result = evaluateV9AccessPosture(
      args({
        facts: facts([], [unresolved, open]),
      }),
    );

    expect(result.primaryExit).toBe("permissionless");
    expect(result.unknownFields).not.toContain("primaryExit");
  });

  it("credits the non-atomic redemption families the exit pillar scores instead of asserting no exit", () => {
    const eventual = route("redemption:eventual", "institutional-eligible", requiredKnown("route.eventual"), {
      scoreEligible: false,
      routeFamily: "eventual-redemption",
      coverageClass: "exact-lower-bound",
    });
    const result = evaluateV9AccessPosture(args({ facts: facts([], [eventual]) }));

    expect(result.primaryExit).toBe("eligibility-gated");
    expect(result.unknownFields).not.toContain("primaryExit");
  });

  it("publishes undisclosed, not none, when routes exist but none is credited", () => {
    const diagnostic = route("redemption:diagnostic", "issuer-only", requiredKnown("route.diagnostic"), {
      scoreEligible: false,
      routeFamily: "eventual-redemption",
      coverageClass: "diagnostic",
    });
    const result = evaluateV9AccessPosture(args({ facts: facts([], [diagnostic]) }));

    expect(result.primaryExit).toBe("undisclosed");
    expect(result.unknownFields).not.toContain("primaryExit");
    expect(result.signals).toContain("primary-exit:undisclosed");
  });

  it("publishes undisclosed when the exit surface itself was never observed", () => {
    const result = evaluateV9AccessPosture(args({ facts: facts([], [], missing("exit")) }));

    expect(result.primaryExit).toBe("undisclosed");
    expect(result.unknownFields).not.toContain("primaryExit");
  });

  it("reserves none for a reviewed-complete exit surface with zero routes", () => {
    const result = evaluateV9AccessPosture(args({ facts: facts([], [], requiredKnown("exit")) }));

    expect(result.primaryExit).toBe("none");
    expect(result.unknownFields).not.toContain("primaryExit");
  });

  it("distinguishes upstream, possible, and unknown freeze evidence", () => {
    const upstream = evaluateV9AccessPosture(
      args({
        freezeReviews: [{ source: "upstream", status: requiredKnown("upstream"), reach: "system-wide" }],
      }),
    );
    const possible = evaluateV9AccessPosture(
      args({
        freezeReviews: [{ source: "pause", status: stale("pause"), reach: "system-wide" }],
      }),
    );
    const unknown = evaluateV9AccessPosture(args({ freezeReviews: [] }));

    expect(upstream.freezeExposure).toBe("upstream");
    expect(possible.freezeExposure).toBe("possible");
    expect(unknown.freezeExposure).toBe("unknown");
  });

  it.each([
    { name: "possible", review: { source: "blacklist", status: boundedUnknown("blacklist"), reach: "possible" }, expected: "possible" },
    { name: "none", review: { source: "blacklist", status: requiredKnown("blacklist"), reach: "none" }, expected: "none-known" },
    { name: "stale", review: { source: "blacklist", status: stale("blacklist"), reach: "possible" }, expected: "direct" },
    { name: "absent", review: null, expected: "direct" },
  ] as const)("lets a current freeze review outrank control capabilities (review $name)", ({ review, expected }) => {
    const bridgePause = control("bridge:pause", "bridge", ["freeze"], { scope: "deployment" });
    const result = evaluateV9AccessPosture(args({ facts: facts([bridgePause]), freezeReviews: review ? [review] : [] }));
    expect(result.freezeExposure).toBe(expected);
  });

  it("treats reviewed immutable protocol machinery as immutable alongside peripheral bridges", () => {
    const immutableProtocol = control("liquity-core", "mint", [], {
      deploymentKey: "asset:liquity",
      capSemantics: { kind: "not-applicable", bound: null },
      claimImpairment: "none",
      economicLossScope: "access-only",
      authority: { authorityKey: "ethereum:liquity-core", model: "contract", threshold: null },
    });
    const peripheralBridge = control("liquity-bridge", "bridge", ["bridge-mint"], {
      scope: "deployment",
      capSemantics: { kind: "unbounded", bound: null },
      claimImpairment: "unbounded",
      economicLossScope: "deployment",
      authority: { authorityKey: "ethereum:liquity-bridge", model: "contract", threshold: null },
      materialSupplyShare: 0.01,
      failureDomains: [{ kind: "bridge-route", key: "liquity-bridge" }],
    });

    const result = evaluateV9AccessPosture(
      args({ facts: facts([peripheralBridge, immutableProtocol]) }),
    );

    expect(result.governance).toBe("immutable");
    expect(result.signals).toContain("authority:issuance:immutable");
    expect(result.signals).not.toContain("authority:issuance:concentrated");
  });

  it("reports a validator quorum as a concentrated administrator set, never better than a named multisig", () => {
    // AUTHORITY-LADDER 9.46. This axis reports how CONCENTRATED the acting party
    // is, not how strong it is: an external validation quorum is a bounded
    // operator set, so `single-entity` would publish a false fact. It lands on
    // the same rung as a multisig or a contract, and never on `immutable` or
    // `distributed`. The ruling that it never GRADES above a named multisig
    // binds on the control-quality ladder, not here.
    const quorum = control("validation-domain", "bridge", ["parameter-change"], {
      authority: {
        authorityKey: "bridge-route:protocol:layerzero-dvns",
        model: "validator-quorum",
        threshold: null,
      },
      failureDomains: [{ kind: "bridge-route", key: "protocol:layerzero-dvns" }],
    });
    const result = evaluateV9AccessPosture(args({ facts: facts([quorum]) }));

    expect(result.governance).toBe("concentrated");
    expect(result.signals).toContain("authority:governance:concentrated");
    expect(result.signals).not.toContain("authority:governance:unknown");
  });

  it("uses issuance, governance, pause, and upgrade controls deterministically", () => {
    const issuance = control("issuer", "mint", ["mint"], {
      authority: {
        authorityKey: "authority:issuer",
        model: "multisig",
        threshold: { required: 2, total: 3 },
      },
    });
    const governance = control("governance", "governance", ["parameter-change"], {
      authority: { authorityKey: "authority:governance", model: "governance", threshold: null },
    });
    const pause = control("pause", "freeze", ["freeze"], {
      capSemantics: { kind: "not-applicable", bound: null },
      claimImpairment: "none",
      economicLossScope: "access-only",
      authority: { authorityKey: "authority:pause", model: "none", threshold: null },
    });
    const upgrade = control("upgrade", "upgrade", ["upgrade"], {
      authority: { authorityKey: "authority:upgrade", model: "none", threshold: null },
    });
    const left = evaluateV9AccessPosture(args({ facts: facts([issuance, governance, pause, upgrade]) }));
    const right = evaluateV9AccessPosture(args({ facts: facts([upgrade, pause, governance, issuance]) }));

    expect(left.governance).toBe("concentrated");
    issuance.authority!.threshold!.required = 1;
    expect(evaluateV9AccessPosture(args({ facts: facts([issuance]) })).governance).toBe("single-entity");
    expect(JSON.stringify(left)).toBe(JSON.stringify(right));
  });
});

function posture(graph = makeAccessGraph()) {
  return evaluateV9AccessPosture({ policy: V9_CANDIDATE_POLICY_V1, facts: { assetId: graph.assetId, controls: [], exitRoutes: [], controlStatus: requiredKnown("control"), exitStatus: requiredKnown("exit") },
    transfer: { status: requiredKnown("transfer"), posture: "permissionless" }, freezeReviews: [], claimGraph: graph });
}
describe("reviewed reserve-access look-through", () => {
  it("retains every receipt/bridge hop and unions disjoint positions without changing local transfer", () => {
    const result = posture();
    expect(result.transfer).toBe("permissionless");
    expect(result.freezeExposure).toBe("upstream");
    expect(result.freezeLookthrough).toMatchObject({ diagnosticOnly: true, coverageState: "complete", knownAdverseReachShare: 0.7, reviewedNoCurrentReachShare: 0.3, unresolvedCoverageShare: 0 });
    expect(result.freezeLookthrough!.authorities[0]).toMatchObject({ authorityKey: "origin:freeze", controllerKey: null, knownReachShare: 0.7 });
    expect(result.freezeLookthrough!.authorities[0]!.paths.map((p) => p.edgeKeys)).toEqual([["position-a", "receipt-bridge", "bridge-token"], ["position-b"]]);
    const permuted = makeAccessGraph();
    permuted.nodes.reverse(); permuted.edges.reverse(); permuted.partitions.reverse();
    expect(evaluateV9AccessLookthrough(permuted)).toEqual(result.freezeLookthrough);
  });
  it("deduplicates two routes through the same physical position rather than counting 80%", () => {
    const graph = makeAccessGraph();
    graph.edges.push({ ...graph.edges[0]!, edgeKey: "alternate-route" });
    expect(evaluateV9AccessLookthrough(graph).knownAdverseReachShare).toBe(0.7);
    expect(evaluateV9AccessLookthrough(graph).authorities[0]!.knownReachShare).toBe(0.7);
  });
  it("keeps multiple originating authorities non-additive, including a smaller origin", () => {
    const graph = makeAccessGraph();
    graph.authorities.push({ ...graph.authorities[0]!, authorityKey: "origin:pause", capability: "pause", nodeKey: "clean", actingDeployment: graph.nodes.find((n) => n.nodeKey === "clean")!.identity });
    graph.nodes.find((node) => node.nodeKey === "clean")!.noCurrentReach = false;
    const result = evaluateV9AccessLookthrough(graph);
    expect(result.authorities.map((a) => [a.authorityKey, a.knownReachShare])).toEqual([["origin:freeze", 0.7], ["origin:pause", 0.3]]);
    graph.authorities[1] = { ...graph.authorities[0]!, authorityKey: "origin:pause", capability: "pause" };
    graph.nodes.find((node) => node.nodeKey === "clean")!.noCurrentReach = true;
    const overlap = evaluateV9AccessLookthrough(graph);
    expect(overlap.authorities.map((a) => a.knownReachShare)).toEqual([0.7, 0.7]);
    expect(overlap.knownAdverseReachShare).toBe(0.7);
  });
  it("preserves priced partial remainder without renormalizing the known origin", () => {
    const graph = makeAccessGraph();
    graph.edges = graph.edges.filter((e) => e.toNodeKey !== "clean");
    graph.partitions.find((p) => p.partitionKey === "root")!.complete = false;
    const result = posture(graph);
    expect(result.freezeExposure).toBe("upstream");
    expect(result.freezeLookthrough).toMatchObject({ coverageState: "incomplete", knownAdverseReachShare: 0.7, unresolvedCoverageShare: 0.30000000000000004 });
  });
  it("publishes qualitative origin identities, never zero, without an admitted denominator", () => {
    const graph = makeAccessGraph();
    graph.edges[0]!.weight = null;
    const result = posture(graph);
    expect(result.freezeExposure).toBe("upstream");
    expect(result.freezeLookthrough!.knownAdverseReachShare).toBeNull();
    expect(result.freezeLookthrough!.authorities[0]!.knownReachShare).toBeNull();
    expect(result.freezeLookthrough!.unresolvedCoverageShare).toBeNull();
  });
  it("never borrows a Solana authority for an Ethereum holding, or treats a mismatch as known negative", () => {
    const graph = makeAccessGraph();
    graph.authorities[0]!.actingDeployment.chainId = "solana";
    graph.nodes.find((n) => n.nodeKey === "token")!.noCurrentReach = true;
    const result = posture(graph);
    expect(result.freezeExposure).toBe("unknown");
    expect(result.freezeLookthrough!.knownAdverseReachShare).toBe(0);
    expect(result.freezeLookthrough!.unresolvedCoverageShare).toBe(0.7);
    expect(result.freezeLookthrough!.unresolved.some((u) => u.reason === "deployment-mismatch")).toBe(true);
  });
  it("requires complete reviewed negative coverage and distinguishes true zero from unknown", () => {
    const graph = makeAccessGraph(); graph.authorities = [];
    graph.nodes.find((n) => n.nodeKey === "token")!.noCurrentReach = true;
    expect(posture(graph).freezeExposure).toBe("none-known");
    expect(evaluateV9AccessPosture(args({ claimGraph: graph, freezeReviews: [
      { source: "blacklist", status: requiredKnown("local"), reach: "unknown" },
    ] })).freezeExposure).toBe("unknown");
    expect(posture(graph).freezeLookthrough!.knownAdverseReachShare).toBe(0);
    graph.partitions[0]!.denominatorEstablished = false;
    expect(posture(graph).freezeExposure).toBe("unknown");
  });
  it("does not certify negative leaves through an unreviewed upgradeable receipt", () => {
    const graph = makeAccessGraph(); graph.authorities = [];
    graph.nodes.find((node) => node.nodeKey === "token")!.noCurrentReach = true;
    graph.nodes.find((node) => node.nodeKey === "receipt")!.noCurrentReach = false;
    const result = posture(graph);
    expect(result.freezeExposure).toBe("unknown");
    expect(result.freezeLookthrough!.unresolvedCoverageShare).toBe(0.4);
    expect(result.freezeLookthrough!.reviewedNoCurrentReachShare).toBe(0.6);
  });
  it("fails closed for cycles, overlap, disabled claims and malformed targets", () => {
    for (const mode of ["cycle", "overlap", "disabled"] as const) {
      const graph = makeAccessGraph();
      if (mode === "cycle") graph.edges.find((e) => e.edgeKey === "bridge-token")!.toNodeKey = "receipt";
      if (mode === "overlap") graph.partitions.find((p) => p.partitionKey === "root")!.disjoint = false;
      if (mode === "disabled") graph.edges[0]!.enabled = false;
      expect(evaluateV9AccessLookthrough(graph).coverageState).toBe("incomplete");
      expect(evaluateV9AccessLookthrough(graph).unresolvedCoverageShare).toBeNull();
    }
    const graph = makeAccessGraph(); graph.edges[0]!.toNodeKey = "absent";
    expect(() => resolveV9AccessClaimGraph(graph)).toThrow("Invalid edge target");
  });
  it("preserves originating issuer non-disclosure through transitive paths", () => {
    const graph = makeAccessGraph();
    graph.unresolved.push({ branchKey: "origin-disclosure", nodeKey: "token", reason: "issuer-undisclosed", responsibility: "issuer-undisclosed", status: requiredKnown("disclosure") });
    expect(evaluateV9AccessLookthrough(graph).unresolved).toContainEqual({ branchKey: "origin-disclosure", nodeKey: "token", reason: "issuer-undisclosed", responsibility: "issuer-undisclosed" });
    expect(evaluateV9AccessLookthrough(graph).unresolvedCoverageShare).toBeNull();
  });
  it("binds graph vocabulary into the semantic digest without a new scoring decision", () => {
    const raw = structuredClone(V9_CANDIDATE_POLICY_V1.policy);
    raw.semantic.accessLookthrough.edgeKinds.reverse();
    expect(loadV9MethodologyPolicy(raw).semanticDigest).not.toBe(V9_CANDIDATE_POLICY_V1.semanticDigest);
    expect(raw.semantic.decisions.accessPostureScoring).toBe("categorical-unless-economic-loss-path");
  });
});
