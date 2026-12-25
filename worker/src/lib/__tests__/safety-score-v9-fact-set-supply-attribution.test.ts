import { REVIEWED_DEPLOYMENT_CATALOG } from "../../test-helpers/reviewed-deployment-catalog.test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveReportCardsBaseInputGenerationId } from "@shared/lib/report-cards-base-input-identity";
import { ECONOMIC_PARTITION_V1, economicProviderClockGap } from "@shared/lib/safety-score-v9/economic-partition";
import { auditEconomicProviderPartitions } from "../safety-score-v9/economic-partition-audit";
import { chainSplitRowsSha256 } from "../safety-score-v9/supply-attribution-source-contract";
import { evaluateV9Exit, projectV9ExitAssetFacts } from "@shared/lib/safety-score-v9/exit";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { transferMaterialScope } from "../safety-score-v9/extension-access-lookthrough";
import { buildSafetyScoreV9SupplyAdmission, economicProviderProjectionGap } from "../safety-score-v9/extension-supply";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import {
  V9_CANDIDATE_POLICY_V1,
  loadV9MethodologyPolicy,
} from "@shared/lib/safety-score-v9/policy";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { hasCompleteEligibleProviderSupply, REVIEWED_ECONOMIC_SUPPLY_PLANS } from "../safety-score-v9/supply-attribution-contract";
import { SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID, safetyScoreV9ChainSupplyObservedAtSec } from "../safety-score-v9/supply-attribution";
import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID } from "@shared/types/safety-score-v9";
import type { V9AssetFactsV3 } from "@shared/types/safety-score-v9-facts";
import {
  deriveXautRepresentationGroupSupplyAttribution,
  XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
} from "../safety-score-v9/xaut-supply-attribution-contract";
import {
  V9_FIXTURE_CLOCK_SEC as AS_OF_SEC,
  V9_EVALUATION_TEST_TIMEOUT_MS,
  makeXautObservation,
  makeV9FixedInput as exactFixedInput,
  makeV9Extension as extension,
  withV9WmReviewedDeploymentAttribution as withWmReviewedDeploymentAttribution,
} from "../../test-helpers/v9-fixed-input";
import {
  compileSafetyScoreV9FactSet,
  XAUT_FACT_SET_CLOCK_SEC,
  alphaMeta,
  m0FactSetFixedInput,
  metaMap,
  rebuildFixed,
  nullSupplyReviewExtension,
  rejectedWmAttributionRecord,
  supplyPoint,
  wmFactSetFixedInput as wmFixedInput,
  wmFactSetMeta,
  xautFactSetFixedInput,
  xautFactSetMeta,
} from "./safety-score-v9-fact-set.test-support";
const supplyReview = (...args: Parameters<typeof buildSafetyScoreV9SupplyAdmission>) => buildSafetyScoreV9SupplyAdmission(...args).review;

// v10.38 per-source ceilings are authored in policy; the fact set must age the
// chain-supply evidence against them, not against a worker interval literal.
const SUPPLY_MAX_AGE_BY_SOURCE = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution
  .chainSupplyMaxAgeBySource;
const PROVIDER_CHAIN_SUPPLY_CEILING_SEC =
  SUPPLY_MAX_AGE_BY_SOURCE.maxAgeSecBySource[V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID]!;
const DEFAULT_CHAIN_SUPPLY_CEILING_SEC =
  SUPPLY_MAX_AGE_BY_SOURCE.defaultMaxAgeSec + SUPPLY_MAX_AGE_BY_SOURCE.carryForwardExtraSec;
const REVIEWED_DEPLOYMENT_CHAIN_SUPPLY_CEILING_SEC =
  SUPPLY_MAX_AGE_BY_SOURCE.maxAgeSecBySource[SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID] ??
  DEFAULT_CHAIN_SUPPLY_CEILING_SEC;

afterEach(() => vi.restoreAllMocks());

const XAUT_NON_BRIDGE_CONTROL_CASES = [
  {
    controlKind: "mint", scope: "global", capabilities: ["mint"],
    deploymentKey: "asset:xaut-tether",
    economicLossScope: "global-claim", materialSupplyShare: null,
    authority: {
      authorityKey: "ethereum:0x68749665ff8d2d112fa859aa293f07a622782f38",
      model: "contract", threshold: null,
    },
  },
  {
    controlKind: "upgrade", scope: "global", capabilities: ["mint", "upgrade"],
    deploymentKey: "asset:xaut-tether",
    economicLossScope: "global-claim", materialSupplyShare: null,
    authority: {
      authorityKey: "ethereum:0xc6cde7c39eb2f0f0095f41570af89efc2c1ea828",
      model: "multisig", threshold: { required: 3, total: 6 },
    },
  },
] as const;

const XAUT_COMMON_MODE_SIGNAL_CASES = [
  { failureDomainKey: "bridge-route:contract:ethereum:0xb9c2321bb7d0db468f570d10a424d1cc8efd696c" },
  { failureDomainKey: "bridge-route:protocol:layerzero-v2" },
] as const;

const xautBaseline = (fixed: ReportCardsFixedInput) =>
  buildSafetyScoreV9BaselineExtension(fixed, { metaById: metaMap(xautFactSetMeta()) });

const XAUT_AGGREGATE_USD = 2_480_000_000;

function xautAggregateInput() {
  return xautFactSetFixedInput({
    chainSupplyByChain: {},
    aggregateCirculating: { peggedGOLD: XAUT_AGGREGATE_USD },
    omitLiveReserve: true,
  });
}

function attachXautAttribution(fixed: ReportCardsFixedInput, observation = makeXautObservation({
  clockSec: fixed.clockSec,
  blockTimeSec: fixed.clockSec - 2_800,
  disclosure: { sourceTimestampSec: fixed.clockSec - 2_900, responseSha256: "e".repeat(64) },
})) {
  const attribution = deriveXautRepresentationGroupSupplyAttribution({
    aggregateSupplyUsd: XAUT_AGGREGATE_USD,
    registryFingerprint: fixed.registryFingerprint,
    scoringClockSec: fixed.clockSec,
    observation,
  });
  fixed.safetyScoreV9SupplyAttributionById = { "xaut-tether": attribution! };
  fixed.baseInputGenerationId = deriveReportCardsBaseInputGenerationId(fixed);
  return attribution;
}

function reviewedXautGroupFixture() {
  const fixed = xautAggregateInput();
  const { clockSec } = fixed;
  const attribution = attachXautAttribution(fixed);
  const baseline = xautBaseline(fixed);
  const compiled = compileSafetyScoreV9FactSet(fixed, baseline);
  const xaut = compiled.assets[0]!;
  return {
    attribution,
    bridgeControls: xaut.controls.filter((control) => control.controlKind === "bridge"),
    clockSec,
    compiled,
    groupRow: xaut.supply.selectedBridgeRoutes.find((route) =>
      route.deploymentRouteKey.startsWith("representation-group:")),
    supplyEvidence: xaut.evidence.find((evidence) => evidence.evidenceId === "xaut-tether:chain-supply"),
    xaut,
  };
}

const evaluateFirstAsset = (compiled: ReturnType<typeof compileSafetyScoreV9FactSet>) =>
  evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!;

const exitStressRequest = (asset: V9AssetFactsV3) => evaluateV9Exit(projectV9ExitAssetFacts(asset), V9_CANDIDATE_POLICY_V1).stressRequest;

function mergeSupplyInputs(draft: ReportCardsFixedInput, inputs: ReportCardsFixedInput[]) {
  for (const key of ["dexLiqMap", "pegDataById", "chainCirculatingById", "aggregateCirculatingById", "resolvedBlacklistStatuses"] as const) {
    Object.assign(draft[key], ...inputs.map(input => input[key]));
  }
}

function compileWm(fixed: ReportCardsFixedInput) {
  const baseline = buildSafetyScoreV9BaselineExtension(fixed, {
    metaById: new Map([["wm-m0", { ...wmFactSetMeta(), ...structuredClone(REVIEWED_DEPLOYMENT_CATALOG["wm-m0"]) }]]),
  });
  const compiled = compileSafetyScoreV9FactSet(fixed, baseline);
  return { baseline, compiled, wm: compiled.assets[0]! };
}

describe("M0 provider allocation", () => {
  it("withholds gross Solana supply from both mint identities and their controls", () => {
    const assetId = "m-m0";
    const meta = ACTIVE_META_BY_ID.get(assetId)!;
    const legacy = "mzerokyEX9TNDoK4o2YZQBDmMzjokAeN6M2g2S3pLJo";
    const active = "mzerojk9tg56ebsrEAhfkyc9VgKjTW2zDqp6C5mhjzH";
    expect(meta.contracts!.filter(c => c.chain === "solana")).toEqual(
      [legacy, active].map(address => ({ chain: "solana", address, decimals: 6 })),
    );
    expect(meta.bridgeRouteRisk!.routes!.find(r => r.id === `solana:${active}`)).toMatchObject({
      contractAddress: active, reviewDisposition: "reviewed", issuanceModel: "bridge-representation",
    });
    expect(meta.bridgeRouteRisk!.controls!.flatMap(c => c.routeRefs)).toContain(`solana:${active}`);
    const fixed = m0FactSetFixedInput();
    expect(hasCompleteEligibleProviderSupply(fixed, assetId, meta)).toBe(false);
    const baseline = buildSafetyScoreV9BaselineExtension(fixed);
    const { supply, controls, economicControlReview } = compileSafetyScoreV9FactSet(fixed, baseline).assets[0]!;
    const ambiguous = { deploymentRouteKey: "ambiguous-chain:m-m0:solana", reviewState: "unmatched", supplyUsd: 60, supplyShare: 0.6 };
    expect(supply.selectedBridgeRoutes).toContainEqual(ambiguous);
    expect(supply).toMatchObject({ circulatingUsd: 100, selectedRouteSupplyShare: 0.4, unknownRouteSupplyShare: 0.6,
      chainDistribution: { chains: [{ chainId: "ethereum", supplyUsd: 40 }], unattributedSupplyUsd: 60 } });
    for (const address of [legacy, active]) {
      expect(controls.find(c => c.deploymentKey === `solana:${address}`)?.materialSupplyShare).toBeNull();
    }
    expect(economicControlReview.bridge.diagnostics?.unmatchedRowIdentities).toEqual(["Solana"]);
    expect(fixed.chainCirculatingById[assetId]!.Solana!.current).toBe(60);
    expect(transferMaterialScope(fixed, assetId, meta, null, undefined, baseline.assets[0]!.supplyReview))
      .toMatchObject({ materialDeploymentScopeComplete: false, unresolvedMaterialChainIds: ["solana"] });
    const route = meta.bridgeRouteRisk!.routes!.find(r => r.contractAddress === legacy)!;
    for (const address of [legacy, active, active.toLowerCase()]) {
      const routes = [{ ...route, id: `solana:${address}`, contractAddress: address }];
      const bridgeRouteRisk = { ...meta.bridgeRouteRisk!, routes };
      expect(hasCompleteEligibleProviderSupply(fixed, assetId, { bridgeRouteRisk, contracts: [{ chain: "solana", address, decimals: 6 }] })).toBe(false);
      expect(supplyReview(fixed, assetId, bridgeRouteRisk)?.selectedBridgeRoutes).toContainEqual(ambiguous);
    }
  });
  it("still admits the exact Solana wrapper deployment", () => {
    const meta = ACTIVE_META_BY_ID.get("usdk-kast")!;
    const fixed = exactFixedInput({ assetId: meta.id, chainSupplyByChain: { solana: supplyPoint(60) } });
    expect(hasCompleteEligibleProviderSupply(fixed, meta.id, meta)).toBe(true);
    const contracts = meta.contracts!.map(c => ({ ...c, address: c.address.toLowerCase() }));
    expect(hasCompleteEligibleProviderSupply(fixed, meta.id, { ...meta, contracts })).toBe(false);
  });
  it.each([null, 0, 90, 110])("withholds nonconserving rows while preserving the aggregate %s", total => {
    const fixed = m0FactSetFixedInput(total);
    const asset = compileSafetyScoreV9FactSet(fixed, buildSafetyScoreV9BaselineExtension(fixed)).assets[0]!;
    expect(asset.supply).toMatchObject({ circulatingUsd: total, chainDistribution: null, selectedBridgeRoutes: [] });
    if (total !== null) expect(asset.evidence.find(e => e.evidenceId === "m-m0:aggregate-supply")?.freshness.maxAgeSec)
      .toBe(PROVIDER_CHAIN_SUPPLY_CEILING_SEC);
  });
});

describe("Safety Score v9 exact base fact-set adapter — supply attribution", { timeout: V9_EVALUATION_TEST_TIMEOUT_MS }, () => {
  it("aggregates chain aliases and conserves unresolved source supply without price multiplication", () => {
    const fixed = exactFixedInput({
      chainSupplyByChain: {
        Ethereum: supplyPoint(6_000_000),
        ethereum: supplyPoint(4_000_000),
        "Hyperliquid L1": supplyPoint(3_000_000),
        "hyperliquid-l1": supplyPoint(2_000_000),
        "Future Network": supplyPoint(1_000_000),
        "Zero Network": supplyPoint(0),
      },
    });

    const supply = compileSafetyScoreV9FactSet(fixed, extension()).assets[0]!.supply;
    expect(supply.referencePriceUsd).toBeNull();
    expect(supply.circulatingUsd).toBe(16_000_000);
    expect(supply.chainDistribution).toEqual({
      chains: [
        { chainId: "ethereum", supplyUsd: 10_000_000, supplyShare: 10 / 16 },
        { chainId: "hyperliquid", supplyUsd: 5_000_000, supplyShare: 5 / 16 },
      ],
      unattributedSupplyUsd: 1_000_000,
      unattributedSupplyShare: 1 / 16,
    });
    expect(supply.failureDomains).toEqual(
      expect.arrayContaining([
        { kind: "chain", key: "future network" },
        { kind: "chain", key: "hyperliquid" },
        { kind: "chain", key: "zero network" },
      ]),
    );
  });

  it("falls back to the aggregate circulating bucket when no per-chain rows exist", () => {
    const fixed = exactFixedInput({
      chainSupplyByChain: {},
      aggregateCirculating: { peggedUSD: 4_000_000, peggedEUR: 1_000_000 },
    });

    const supply = compileSafetyScoreV9FactSet(fixed, extension()).assets[0]!.supply;
    expect(supply).toMatchObject({
      status: { observationState: "known" }, sourceKind: "aggregate-circulating", circulatingUsd: 5_000_000,
      referencePriceUsd: null, circulatingUnits: null, chainDistribution: null, failureDomains: [],
      selectedBridgeRoutes: [], selectedRouteSupplyShare: null, unknownRouteSupplyShare: null, unreviewedRouteSupplyShare: null,
    });
  });

  it.each(["fresh", "carried"])("compiles exact wM shares for a %s packet within its window", kind => {
    const fixed = withWmReviewedDeploymentAttribution(wmFixedInput(), kind === "fresh" ? {} : {
      observationAgeSec: 45 * 60, carriedForwardFromGenerationId: "gen-prior",
    });
    const { compiled, wm } = compileWm(fixed);
    expect(wm.supply.status.observationState).toBe("known");
    expect(wm.supply.selectedBridgeRoutes).toHaveLength(5);
    expect(wm.supply.selectedRouteSupplyShare).toBe(1);
    expect(wm.supply.unknownRouteSupplyShare).toBe(0);
    expect(wm.supply.unreviewedRouteSupplyShare).toBe(0);
    expect(wm.gaps.map((gap) => gap.reasonCode)).not.toContain("runtime-bridge-materiality-unavailable");
    expect(wm.evidence.find(e => e.evidenceId === "wm-m0:chain-supply")).toMatchObject({
      sourceId: SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID,
      freshness: { state: "current", maxAgeSec: REVIEWED_DEPLOYMENT_CHAIN_SUPPLY_CEILING_SEC },
    });
    const evaluated = evaluateFirstAsset(compiled);
    expect(evaluated.scoreInput.pillars.control.reasons.map((reason) => reason.code)).not.toContain(
      "runtime-bridge-materiality-unavailable",
    );
  });

  it("compiles one reviewed XAUt0 group control without destination supply claims", () => {
    const {
      attribution, bridgeControls, clockSec, compiled, groupRow, supplyEvidence, xaut,
    } = reviewedXautGroupFixture();
    expect(attribution).not.toBeNull();
    expect(xaut.supply.status.observationState).toBe("known");
    expect(supplyEvidence).toMatchObject({
      observedAtSec: clockSec - 2_800,
      freshness: { state: "current", ageSec: 2_800, maxAgeSec: XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC },
    });
    expect(xaut.supply.selectedBridgeRoutes).toHaveLength(2);
    expect(groupRow).toMatchObject({
      reviewState: "selected-reviewed",
      reviewedRouteKind: "controlled",
      supplyShare: expect.closeTo(0.04849813227, 9),
    });
    expect(xaut.supply.selectedRouteSupplyShare).toBe(1);
    expect(xaut.supply.unknownRouteSupplyShare).toBe(0);
    expect(xaut.supply.chainDistribution).toMatchObject({
      chains: [{ chainId: "ethereum", supplyShare: expect.closeTo(0.95150186773, 9) }],
      unattributedSupplyShare: expect.closeTo(0.04849813227, 9),
    });
    expect(bridgeControls).toHaveLength(1);
    expect(bridgeControls[0]).toMatchObject({
      // Every XAUt0 route has a curated signing model, so the pooled control retains the weakest member quorum (1-of-2) while unreviewed custody/incidents keep it bounded-unknown.
      status: {
        applicability: { state: "required" },
        observationState: "bounded-unknown",
        gapIds: ["xaut-tether:gap:deployment-control:bridge-group:xaut-tether:bebc8ec91244873497e0"],
      },
      deploymentKey: "representation-group:xaut-tether:xaut0-omnichain",
      capSemantics: { kind: "unbounded" },
      claimImpairment: "unbounded",
      economicLossScope: "deployment",
      materialSupplyShare: expect.closeTo(0.04849813227, 9),
      authority: {
        authorityKey: "solana:9fjse8hkojgxbbydk2r1gc3hurunjwwxr6akyzwwy7sy",
        model: "multisig",
        threshold: { required: 1, total: 2 },
      },
      failureDomains: expect.arrayContaining([
        { kind: "bridge-route", key: "contract:ethereum:0xb9c2321bb7d0db468f570d10a424d1cc8efd696c" },
        { kind: "bridge-route", key: "protocol:xaut0-omnichain" },
        { kind: "bridge-route", key: "contract:ton:0:024e04d3582c1609a4d20c9498de29c92f448a27f97f9b88f618d50f5728c7bd" },
      ]),
    });
    expect(xaut.economicControlReview.bridge.status.observationState).toBe("known");
    expect(bridgeControls.some((control) =>
      attribution!.representationGroup.routeIds.includes(control.deploymentKey))).toBe(false);
    // Both the onlyOwner minter and its mint-capable upgrade authority reach
    // the root XAUt claim, including gold locked for XAUt0 representations.
    // Their loss scope must not shrink to the Ethereum-resident supply share.
    expect(
      xaut.controls
        .filter((control) => control.controlKind !== "bridge")
        .map((control) => ({
          controlKind: control.controlKind,
          scope: control.scope,
          capabilities: control.capabilities,
          deploymentKey: control.deploymentKey,
          economicLossScope: control.economicLossScope,
          materialSupplyShare: control.materialSupplyShare,
          authority: control.authority,
        }))
        .sort((left, right) =>
          (left.authority?.authorityKey ?? "").localeCompare(right.authority?.authorityKey ?? "")),
    ).toEqual(XAUT_NON_BRIDGE_CONTROL_CASES);

    const evaluated = evaluateFirstAsset(compiled);
    const reasonCodes = evaluated.scoreInput.pillars.control.reasons.map((reason) => reason.code);
    expect(reasonCodes).not.toContain("immaterial-unrecognized-chain-pool");
    expect(reasonCodes).not.toContain("material-bridge-supply-unmatched");
    const commonModePolicy = loadV9MethodologyPolicy({
      ...V9_CANDIDATE_POLICY_V1.policy,
      policyId: "safety-score-v9-xaut-common-mode-test",
      semantic: {
        ...V9_CANDIDATE_POLICY_V1.policy.semantic,
        materiality: { ...V9_CANDIDATE_POLICY_V1.policy.semantic.materiality, commonControlMinAssets: 1 },
      },
    });
    const commonModeSignals = evaluateV9FactSet(
      compiled, commonModePolicy,
    ).assets[0]!.scoreInput.dependencyStructuralSignals.filter((signal) =>
      signal.failureDomainKeys.some((key) => key.startsWith("bridge-route:")));
    expect(commonModeSignals).toEqual(
      XAUT_COMMON_MODE_SIGNAL_CASES.map(({ failureDomainKey }) =>
        expect.objectContaining({
          failureDomainKeys: [failureDomainKey],
          materialSharePct: expect.closeTo(4.849813227, 7),
          severity: "low",
          responsibility: "measured-adverse",
        })),
    );
  });

  it.each([null, XAUT_FACT_SET_CLOCK_SEC, XAUT_FACT_SET_CLOCK_SEC - 86_400])("ages unattributed chain supply by its asset clock (%s) independently of another packet", (observedAtSec) => {
    const clockSec = XAUT_FACT_SET_CLOCK_SEC;
    const xautInput = xautAggregateInput();
    const alphaInput = exactFixedInput({ clockSec });
    alphaInput.aggregateCirculatingById.alpha!.observedAtSec = observedAtSec;
    mergeSupplyInputs(xautInput, [alphaInput]);
    const fixed = rebuildFixed({
      ...xautInput,
      activeAssetIds: ["alpha", "xaut-tether"],
      liveReserveMap: alphaInput.liveReserveMap,
      liveReserveProvenanceMap: alphaInput.liveReserveProvenanceMap,
    });
    // Accepted under XAUT's one-hour window but older than the generic chain-supply window.
    attachXautAttribution(fixed);
    const baseline = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById: metaMap(alphaMeta(), xautFactSetMeta()),
    });
    const compiled = compileSafetyScoreV9FactSet(fixed, baseline);
    const chainSupply = (assetId: string) => {
      const asset = compiled.assets.find((entry) => entry.assetId === assetId)!;
      return {
        state: asset.supply.status.observationState,
        evidence: asset.evidence.find((entry) => entry.evidenceId === `${assetId}:chain-supply`),
      };
    };

    expect(baseline.sources.chainSupply.maxAgeSec).toBeLessThan(2_800);
    expect(chainSupply("alpha")).toMatchObject({
      evidence: {
        observedAtSec: observedAtSec ?? clockSec,
        freshness: { state: observedAtSec === clockSec - 86_400 ? "stale" : "current" },
      },
    });
    if (observedAtSec === clockSec - 86_400) expect(chainSupply("alpha").state).not.toBe("known");
    expect(chainSupply("xaut-tether")).toMatchObject({
      state: "known",
      evidence: {
        observedAtSec: clockSec - 2_800,
        freshness: { state: "current", ageSec: 2_800, maxAgeSec: XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC },
      },
    });
  });

  it("retains missing XAUT global supply without inferring producer failure or a direct missing-data NR", () => {
    const fixed = xautFactSetFixedInput({
      clockSec: XAUT_FACT_SET_CLOCK_SEC,
      chainSupplyByChain: {},
      omitLiveReserve: true,
    });
    const baseline = xautBaseline(fixed);
    const compiled = compileSafetyScoreV9FactSet(fixed, baseline);
    const xaut = compiled.assets[0]!;

    expect(xaut.supply.status.observationState).toBe("missing");
    expect(xaut.gaps).toContainEqual(
      expect.objectContaining({
        reasonCode: "missing-pillar-evidence",
        ownerDomain: "evidence",
        responsibility: "unresearched",
        causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] },
        path: {
          kind: "local-component",
          componentKey: "chain-supply",
        },
      }),
    );

    const evaluated = evaluateFirstAsset(compiled);
    expect(evaluated.trace.unresolvedFacts).toContainEqual(
      expect.objectContaining({
        code: "missing-pillar-evidence",
        critical: false,
        responsibility: "unresearched",
        cause: "U",
      }),
    );
  });

  it("fails closed when the circulating denominator makes an unresolved-scope XAUt0 control material", () => {
    const clockSec = XAUT_FACT_SET_CLOCK_SEC;
    const fixed = xautFactSetFixedInput({
      clockSec,
      liquidityScore: 95,
      chainSupplyByChain: {},
      aggregateCirculating: { peggedGOLD: XAUT_AGGREGATE_USD },
    });
    const attribution = attachXautAttribution(fixed, makeXautObservation({
      clockSec,
      canonicalTotalSupplyRaw: "1000000000",
      treasuryBalanceRaw: "100000000",
      adapterLockedSupplyRaw: "95000000",
      blockTimeSec: clockSec - 100,
      blockHash: `0x${"cd".repeat(32)}`,
      disclosure: {
        sourceTimestampSec: clockSec - 200, responseSha256: "f".repeat(64),
        totalAuthorizedRaw: "1000000000", notIssuedRaw: "100000000", quarantinedRaw: "0",
      },
    }));
    expect(attribution).not.toBeNull();
    const groupShare = attribution!.representationGroup.currentSupplyUsd / XAUT_AGGREGATE_USD;
    expect(95_000_000 / 1_000_000_000).toBeLessThan(0.1);
    expect(groupShare).toBeCloseTo(95_000_000 / 900_000_000, 12);
    expect(groupShare).toBeGreaterThanOrEqual(0.1);
    const baseline = xautBaseline(fixed);
    expect(baseline.assets[0]!.supplyReview?.selectedBridgeRoutes.find((route) =>
      route.deploymentRouteKey.startsWith("representation-group:"))).toMatchObject({
      reviewState: "selected-unresolved",
      supplyShare: expect.closeTo(0.10555555556, 9),
    });
    expect(
      baseline.assets[0]!.economicControlReview?.bridge.status.observationState,
    ).toBe("bounded-unknown");
    const evaluated = evaluateFirstAsset(compileSafetyScoreV9FactSet(fixed, baseline));
    // The measured denominator does not establish deployment-local loss scope.
    // Keep the unresolved material semantics bounded in Control, without
    // reintroducing a missing-data whole-coin ceiling.
    expect(evaluated.scoreInput.pillars.control.reasons.map(
      (reason) => reason.code,
    )).toContain("material-bridge-supply-unmatched");
    expect(evaluated.trace.caps.map((cap) => cap.kind)).not.toContain("reason:material-bridge-supply-unmatched");
    expect(evaluated.control.components).toContainEqual(expect.objectContaining({
      cause: "U", scoringDisposition: "bounded-uncertainty",
    }));
  });

  it("retains bridge-materiality diagnostics without a ceiling when the wM packet is absent", () => {
    const fixed = wmFixedInput();
    const { compiled, wm } = compileWm(fixed);

    expect(wm.supply.chainDistribution).toBeNull();
    expect(wm.supply.status.observationState).toBe("bounded-unknown");
    expect(wm.gaps).toContainEqual(expect.objectContaining({
      reasonCode: "runtime-bridge-materiality-unavailable",
      responsibility: "unresearched",
      causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] },
    }));
    expect(wm.evidence).toContainEqual(expect.objectContaining({
      evidenceId: "wm-m0:supply-review-outcome",
      sourceId: "safety-score-v9-supply-review-producer",
      disposition: "rejected",
      rejection: expect.objectContaining({
        code: "supply-review.generation-outcome-missing",
      }),
    }));
    expect(wm.gaps.map((gap) => gap.reasonCode)).toContain(
      "missing-bridge-routes",
    );
    const evaluated = evaluateFirstAsset(compiled);
    expect(
      evaluated.scoreInput.pillars.control.reasons.map((reason) => reason.code),
    ).toContain("runtime-bridge-materiality-unavailable");
    expect(
      evaluated.scoreInput.pillars.control.reasons.find(
        (reason) => reason.code === "runtime-bridge-materiality-unavailable",
      ),
    ).toMatchObject({ responsibility: "unresearched", cause: "U" });
    expect(evaluated.trace.caps.map((cap) => cap.kind)).not.toContain("reason:runtime-bridge-materiality-unavailable");
  });

  it("uses the latest rejected attribution record in hashed outcome diagnostics", () => {
    const fixed = wmFixedInput();
    fixed.supplyAttributionJournalById = {
      "wm-m0": [
        rejectedWmAttributionRecord(fixed, fixed.clockSec - 20, "chain-rpc-unavailable"),
        rejectedWmAttributionRecord(fixed, fixed.clockSec - 10, "deployment-state-unavailable"),
      ],
    };
    const { wm } = compileWm(fixed);
    const outcomeEvidence = wm.evidence.find(
      (evidence) => evidence.evidenceId === "wm-m0:supply-review-outcome",
    )!;

    expect(outcomeEvidence).toMatchObject({
      sourceId: "safety-score-v9-supply-review-producer",
      disposition: "rejected",
      observedAtSec: fixed.clockSec,
      rejection: {
        code: "supply-review.attribution-rpc-rejection",
        rejectedAtSec: fixed.clockSec,
      },
    });
    expect(outcomeEvidence.sourceGenerationId).toMatch(
      /^supply-review-outcome:v1:[a-f0-9]{64}$/,
    );
    expect(outcomeEvidence.sourceGenerationId).toBe(
      `supply-review-outcome:v1:${outcomeEvidence.contentSha256}`,
    );
    const outcomeDigest = () => {
      return compileWm(fixed).wm.evidence.find(
        (evidence) => evidence.evidenceId === "wm-m0:supply-review-outcome",
      )!.contentSha256;
    };
    fixed.supplyAttributionJournalById["wm-m0"]!.reverse();
    expect(outcomeDigest()).toBe(outcomeEvidence.contentSha256);
    fixed.supplyAttributionJournalById["wm-m0"]![0] = rejectedWmAttributionRecord(
      fixed, fixed.clockSec - 10, "chain-rpc-unavailable",
    );
    expect(outcomeDigest()).not.toBe(outcomeEvidence.contentSha256);
  });

  it("persists null-review outcome ownership and diagnostics for each integration and producer state", () => {
    const cases = [
      { name: "missing-profile", bridge: "missing" },
      { name: "ambiguous-route-join", bridge: "required" },
      { name: "stale-review", bridge: "required", chainSupplyObservedAtSec: AS_OF_SEC - PROVIDER_CHAIN_SUPPLY_CEILING_SEC - 1 },
    ] as const;
    for (const { name, ...extensionCase } of cases) {
      const observationState = name === "stale-review" ? "stale" : "bounded-unknown";
      const fixed = exactFixedInput("chainSupplyObservedAtSec" in extensionCase
        ? { supplyObservedAtSec: extensionCase.chainSupplyObservedAtSec } : {});
      const alpha = compileSafetyScoreV9FactSet(
        fixed, nullSupplyReviewExtension(extensionCase),
      ).assets[0]!;
      const outcomeEvidence = alpha.evidence.find(
        (evidence) => evidence.evidenceId === "alpha:supply-review-outcome");
      const materialityGap = alpha.gaps.find(
        (gap) => gap.reasonCode === "runtime-bridge-materiality-unavailable");
      expect(outcomeEvidence, name).toMatchObject({
        sourceId: "safety-score-v9-supply-review-producer",
        disposition: "rejected",
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        sourceGenerationId: expect.stringMatching(/^supply-review-outcome:v1:[a-f0-9]{64}$/),
        rejection: { code: `supply-review.${name}`, rejectedAtSec: fixed.clockSec },
      });
      expect(outcomeEvidence!.sourceGenerationId).toBe(
        `supply-review-outcome:v1:${outcomeEvidence!.contentSha256}`);
      expect(alpha.supply.status).toMatchObject({
        observationState,
        evidenceRefIds: ["alpha:chain-supply", "alpha:supply-review-outcome"],
      });
      expect(materialityGap).toMatchObject({
        ownerDomain: "control",
        responsibility: "unresearched",
        observationState,
        evidenceRefIds: ["alpha:chain-supply", "alpha:supply-review-outcome"],
        causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] },
      });
      expect(alpha.supply.selectedBridgeRoutes).toEqual([]);
    }
  });

  it("publishes an aggregate-only circulating quantity that intake never partitioned, and still bounds a broken producer promise", () => {
    // A reviewed multi-route bridge profile can have an admitted aggregate
    // quantity without a per-chain partition. Size from that quantity and
    // retain the measured capacity prefix without inventing additional depth.
    const aggregateOnly = exactFixedInput({
      chainSupplyByChain: {},
      aggregateCirculating: { peggedUSD: 35_596_469.1 },
    });
    const unpartitioned = compileSafetyScoreV9FactSet(
      aggregateOnly,
      nullSupplyReviewExtension({ bridge: "required" }),
    );
    const unpartitionedAlpha = unpartitioned.assets[0]!;
    expectKnownSupply(unpartitionedAlpha, "alpha:aggregate-supply");
    expect(unpartitionedAlpha.supply.circulatingUsd).toBeCloseTo(35_596_469.1, 6);
    expect(unpartitionedAlpha.supply.selectedBridgeRoutes).toEqual([]);
    const evaluated = evaluateFirstAsset(unpartitioned);
    expect(evaluated.exit.stressRequest).toMatchObject({
      requestedNotionalUsd: expect.closeTo(1_779_823.455, 6),
      rawSupplyRequestUsd: expect.closeTo(1_779_823.455, 6),
      maxCostBps: 200, comparisonWindowSec: 300,
    });
    expect(evaluated.exit.routes).toContainEqual(expect.objectContaining({
      included: true, exclusionReason: null,
      capacityPoint: expect.objectContaining({
        requestedNotionalUsd: expect.closeTo(1_779_823.455, 6), executableUsd: 400_000,
      }),
    }));

  });

  it("keeps a null supply review known when bridge applicability is explicitly not applicable", () => {
    const fixed = exactFixedInput();
    const alpha = compileSafetyScoreV9FactSet(
      fixed,
      nullSupplyReviewExtension({ bridge: "not-applicable" }),
    ).assets[0]!;

    expectKnownSupply(alpha, "alpha:chain-supply");
  });

  function expectKnownSupply(alpha: V9AssetFactsV3, evidenceId: string) {
    expect(alpha.supply.status).toMatchObject({ observationState: "known", evidenceRefIds: [evidenceId] });
    expect(alpha.evidence).not.toContainEqual(
      expect.objectContaining({ evidenceId: "alpha:supply-review-outcome" }),
    );
    expect(alpha.gaps).not.toContainEqual(
      expect.objectContaining({ reasonCode: "runtime-bridge-materiality-unavailable" }),
    );
  }

  it("keeps supply missing when no aggregate was observed instead of inferring zero", () => {
    const absent = compileSafetyScoreV9FactSet(exactFixedInput({ chainSupplyByChain: {} }), extension())
      .assets[0]!.supply;
    expect(absent.status.observationState).not.toBe("known");
    expect(absent.circulatingUsd).toBeNull();
    expect(absent.sourceKind).toBe("usd-denominated-circulating");
    expect(absent.chainDistribution).toBeNull();
  });

  it("preserves an explicitly observed zero aggregate without granting route-materiality relief", () => {
    const compiled = compileSafetyScoreV9FactSet(
      exactFixedInput({ chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 0 } }),
      extension(),
    );
    const zero = compiled.assets[0]!.supply;
    expect(zero.status.observationState).toBe("known");
    expect(zero.circulatingUsd).toBe(0);
    expect(zero.sourceKind).toBe("aggregate-circulating");
    expect(zero.chainDistribution).toBeNull();
    expect(zero.selectedRouteSupplyShare).toBeNull();
    expect(zero.unknownRouteSupplyShare).toBeNull();
    expect(zero.unreviewedRouteSupplyShare).toBeNull();
    expect(exitStressRequest(compiled.assets[0]!)?.requestedNotionalUsd).toBe(25_000_000);
  });

  it("ages aggregate supply against the supplemental carry-forward ceiling, not the chain-supply cron window", () => {
    const supplyObservedAtSec = AS_OF_SEC - 4_000;
    const fixed = exactFixedInput({
      chainSupplyByChain: {},
      aggregateCirculating: { peggedUSD: 4_000_000 },
      supplyObservedAtSec,
    });

    const alpha = compileSafetyScoreV9FactSet(fixed, extension()).assets[0]!;
    const evidence = alpha.evidence.find((entry) => entry.evidenceId === "alpha:aggregate-supply")!;
    expect(evidence.freshness.maxAgeSec).toBe(7 * 86400);
    expect(evidence.observedAtSec).toBe(supplyObservedAtSec);
    expect(evidence.freshness.ageSec).toBe(4_000);
    expect(evidence.freshness.state).toBe("current");
    expect(alpha.supply.status.observationState).toBe("known");
  });
  function compileAgedSupply(ageSec: number, chainSupplyByChain: Record<string, ReturnType<typeof supplyPoint>>) {
    const clockSec = AS_OF_SEC + ageSec;
    const fixed = exactFixedInput({
      clockSec, chainSupplyByChain, aggregateCirculating: { peggedUSD: 4_000_000 }, supplyObservedAtSec: AS_OF_SEC,
    });
    const alpha = compileSafetyScoreV9FactSet(fixed, extension({ clockSec })).assets[0]!;
    return { alpha, fixed };
  }

  it("ages a retained per-asset chain-supply observation against the per-source ceiling and names its budget (v10.38)", () => {
    const compile = (ageSec: number) => compileAgedSupply(ageSec, { Ethereum: supplyPoint(4_000_000) }).alpha;
    const evidenceOf = (asset: V9AssetFactsV3) =>
      asset.evidence.find((entry) => entry.evidenceId === "alpha:chain-supply")!;

    // The provider source is listed in policy, so its evidence budget no longer
    // moves with age: one 5,400 s ceiling at every observation.
    const fresh = evidenceOf(compile(extension().sources.chainSupply.maxAgeSec!));
    expect(fresh.freshness).toMatchObject({
      state: "current", maxAgeSec: PROVIDER_CHAIN_SUPPLY_CEILING_SEC,
    });

    const atCeiling = compile(PROVIDER_CHAIN_SUPPLY_CEILING_SEC);
    expect(evidenceOf(atCeiling).observedAtSec).toBe(AS_OF_SEC);
    expect(evidenceOf(atCeiling).freshness).toMatchObject({
      state: "current",
      ageSec: PROVIDER_CHAIN_SUPPLY_CEILING_SEC,
      maxAgeSec: PROVIDER_CHAIN_SUPPLY_CEILING_SEC,
    });
    expect(atCeiling.supply.status.observationState).toBe("known");
    expect(exitStressRequest(atCeiling)).not.toBeNull();

    const expired = compile(PROVIDER_CHAIN_SUPPLY_CEILING_SEC + 1);
    expect(evidenceOf(expired).freshness.state).toBe("stale");
    expect(exitStressRequest(expired)?.requestedNotionalUsd).toBe(25_000_000);
  });

  it.each(["chain", "aggregate"] as const)("attributes stale %s supply to A without refreshing or zero-filling it", (name) => {
    const ageSec = name === "chain" ? PROVIDER_CHAIN_SUPPLY_CEILING_SEC + 1
      : 7 * 86400 + 1;
    const observedAtSec = AS_OF_SEC;
    const { alpha, fixed } = compileAgedSupply(ageSec, name === "chain" ? { Ethereum: supplyPoint(4_000_000) } : {});
    const gap = alpha.gaps.find((entry) => entry.gapId === "alpha:gap:chain-supply")!;
    expect(gap.causeProof).toMatchObject({
      cause: "A", producerState: "stale-producer", rejectionCode: "chain-supply-observation-stale",
    });
    const evidence = alpha.evidence.find((entry) => entry.evidenceId ===
      (name === "chain" ? "alpha:chain-supply" : "alpha:aggregate-supply"))!;
    expect(evidence.observedAtSec).toBe(observedAtSec);
    expect(evidence.freshness.state).toBe("stale");
    expect(alpha.supply.circulatingUsd).toBe(4_000_000);
    expect(exitStressRequest(alpha)).toMatchObject({
      requestedNotionalUsd: 25_000_000,
      supplyObservedAtSec: observedAtSec,
      sizingUncertaintyReason: "stale-supply",
    });
    expect(fixed.aggregateCirculatingById.alpha!.circulating.peggedUSD).toBe(4_000_000);
  });

  it("sizes Exit from a current aggregate without clearing the bridge-materiality gap", () => {
    const compiled = compileSafetyScoreV9FactSet(
      exactFixedInput({ chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 100_000_000 } }),
      nullSupplyReviewExtension({ bridge: "missing" }),
    );
    const asset = compiled.assets[0]!;
    expect(asset.supply.status.observationState).toBe("bounded-unknown");
    expect(asset.supply.chainDistribution).toBeNull();
    expect(asset.supply.selectedRouteSupplyShare).toBeNull();
    expect(asset.gaps).toContainEqual(expect.objectContaining({
      reasonCode: "runtime-bridge-materiality-unavailable",
      ownerDomain: "control",
    }));
    const evaluated = evaluateFirstAsset(compiled);
    expect(evaluated.exit.stressRequest).toMatchObject({
      rawSupplyRequestUsd: 5_000_000,
      requestedNotionalUsd: 5_000_000,
    });
    expect(evaluated.stressState.exitPortfolio?.circulatingUsd).toBe(100_000_000);
    expect(exitStressRequest(asset)).toEqual(evaluated.exit.stressRequest);
    expect(evaluated.scoreInput.pillars.control.reasons.map((reason) => reason.code))
      .toContain("missing-bridge-routes");
  });

  it.each([
    { name: "unavailable", aggregateCirculating: undefined, clockSec: AS_OF_SEC },
    { name: "stale", aggregateCirculating: { peggedUSD: 4_000_000 }, clockSec: AS_OF_SEC + 7 * 86400 + 1 },
  ])("uses maximum Exit stress sizing when aggregate supply is $name", ({ aggregateCirculating, clockSec }) => {
    const reviewExtension = nullSupplyReviewExtension({ bridge: "required" });
    reviewExtension.compiledAtSec = clockSec;
    const compiled = compileSafetyScoreV9FactSet(
      exactFixedInput({ chainSupplyByChain: {}, aggregateCirculating, supplyObservedAtSec: AS_OF_SEC, clockSec }),
      reviewExtension,
    );
    const asset = compiled.assets[0]!;
    expect(exitStressRequest(asset)?.requestedNotionalUsd).toBe(25_000_000);
    expect(evaluateFirstAsset(compiled).exit.stressRequest?.requestedNotionalUsd).toBe(25_000_000);
  });
  it.each<[Record<string, number>, number]>([[{}, 0], [{ peggedUSD: 20 }, 0], [{ peggedUSD: 125 }, 25]])(
    "keeps captured chain quantities and the unlocated rest without a reviewed economic plan (%j)",
    (aggregateCirculating, rest) => {
      const compiled = compileSafetyScoreV9FactSet(
        exactFixedInput({ aggregateCirculating, chainSupplyByChain: { ethereum: supplyPoint(100) } }),
        nullSupplyReviewExtension({ bridge: "not-applicable" }),
      );
      expect(compiled.assets[0]!.supply.circulatingUsd).toBe(100 + rest);
      expect(compiled.assets[0]!.supply.chainDistribution).toEqual({
        chains: [{ chainId: "ethereum", supplyUsd: 100, supplyShare: 100 / (100 + rest) }],
        unattributedSupplyUsd: rest,
        unattributedSupplyShare: rest / (100 + rest),
      });
    },
  );

  it.each([20, 101])("preserves the aggregate for %s of 100", current => {
    vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "has").mockImplementation(id => id === "alpha");
    const fixed = exactFixedInput({ aggregateCirculating: { peggedUSD: 100 }, chainSupplyByChain: { ethereum: supplyPoint(current) } });
    const { supply } = compileSafetyScoreV9FactSet(fixed, nullSupplyReviewExtension({ bridge: "required" })).assets[0]!;
    expect(supply.circulatingUsd).toBe(100);
    expect(supply.chainDistribution).toEqual(current > 100 ? null : {
      chains: [{ chainId: "ethereum", supplyUsd: 20, supplyShare: 0.2 }],
      unattributedSupplyUsd: 80, unattributedSupplyShare: 0.8,
    });
    expect(supply.selectedRouteSupplyShare).toBeNull();
  });

  it("ages provider clocks independently", () => {
    const gap = (age: number, cap = 0) => economicProviderClockGap(6000, 6000 - cap, 6000 - age);
    expect([gap(5399), gap(5400, 1800), gap(5401), gap(-1), gap(0, 1801)])
      .toEqual([null, null, "split-clock", "split-clock", "aggregate-clock"]);
  });

  it("requires local CCIP exposure", () => {
    const ids = Object.keys(ECONOMIC_PARTITION_V1.inventoryByAsset);
    const plans = REVIEWED_ECONOMIC_SUPPLY_PLANS;
    expect(new Set(plans.keys())).toEqual(new Set(ids));
    const inputs = [...plans].map(([assetId, plan]) => exactFixedInput({
      assetId, clockSec: Date.parse("2026-12-25T00:00:00Z") / 1000, omitLiveReserve: true,
      chainSupplyByChain: Object.fromEntries(plan.deployments.map((row, i) => [row.chainId, supplyPoint(i === 1 ? 0 : 1)])),
    }));
    const draft = inputs[0]!;
    draft.activeAssetIds = [...ids].sort();
    mergeSupplyInputs(draft, inputs);
    const syrupId = "syrupusdt-maple";
    const syrup = (a: { assetId: string }) => a.assetId === syrupId;
    draft.chainSplitProvenanceById = Object.fromEntries(ids.map(id => [id, {
      basis: "onchain-share", admission: "carried", originalSplitSec: draft.clockSec - 5400,
      sourceUpdatedAtSec: draft.updatedAt, chainRowsSha256: chainSplitRowsSha256(draft.chainCirculatingById[id]!),
    }]));
    const fixedInput = rebuildFixed(draft);
    const compile = (input: ReportCardsFixedInput) =>
      compileSafetyScoreV9FactSet(input, buildSafetyScoreV9BaselineExtension(input));
    const facts = compile(fixedInput);
    const metaById = new Map(ACTIVE_META_BY_ID);
    metaById.set(syrupId, { ...metaById.get(syrupId)!, bridgeRouteRisk: undefined });
    const replay = buildSafetyScoreV9Candidate({
      fixedInput, extension: buildSafetyScoreV9BaselineExtension(fixedInput), registry: { metaById },
      publishedAtSec: fixedInput.clockSec,
    });
    expect(replay.quarantines.map(q => q.assetId)).toEqual([syrupId]);
    const compiledFacts = structuredClone(facts);
    const evaluatedSet = structuredClone(evaluateV9FactSet(facts, V9_CANDIDATE_POLICY_V1));
    const audit = () => auditEconomicProviderPartitions({ fixedInput, compiledFacts, evaluatedSet }).assets;
    expect(audit().map(a => [a.projectionGap, a.clockGap, a.splitProvenance?.bound])).toEqual(ids.map(() => [null, null, true]));
    const split = draft.chainSplitProvenanceById[syrupId]!;
    expect(facts.assets.find(syrup)?.evidence.find(e => e.evidenceId === `${syrupId}:chain-supply`)?.observedAtSec)
      .toBe(split.originalSplitSec);
    const rows = draft.chainCirculatingById[syrupId]!;
    const blocked = (input: ReportCardsFixedInput) => {
      const result = evaluateV9FactSet(compile(rebuildFixed(input)), V9_CANDIDATE_POLICY_V1);
      expect(result.assets.find(syrup)!.trace).toMatchObject({ ratingStatus: "pipeline-gap", finalScore: null });
      expect(result.assets.filter(a => a.trace.ratingStatus === "pipeline-gap").map(a => a.assetId)).toEqual([syrupId]);
    };
    const challenge = structuredClone(draft);
    const changed = challenge.chainCirculatingById[syrupId]!;
    const remote = Object.keys(changed).filter(chain => chain !== "ethereum");
    for (const chain of remote) changed[chain]!.current = 0.01;
    changed.ethereum!.current = Object.values(rows).reduce((sum, row) => sum + row.current, 0) - remote.length * 0.01;
    blocked(challenge); // conserved positive rows with the old digest
    delete challenge.chainSplitProvenanceById![syrupId];
    blocked(challenge);
    const rebound = { ...split, chainRowsSha256: chainSplitRowsSha256(changed) };
    for (const invalid of [{ basis: "onchain-native" as const, admission: "retained" as const },
      { originalSplitSec: draft.clockSec - 5401 }, { originalSplitSec: draft.clockSec + 1 },
      { sourceUpdatedAtSec: draft.updatedAt - 1 }]) {
      challenge.chainSplitProvenanceById![syrupId] = { ...rebound, ...invalid };
      blocked(challenge);
    }
    const { ink: _ink, ...partialRows } = rows;
    for (const partial of [{}, partialRows, { ...rows, Avalanche: supplyPoint(0) }]) {
      challenge.chainCirculatingById[syrupId] = partial;
      challenge.chainSplitProvenanceById![syrupId] = { ...split, chainRowsSha256: chainSplitRowsSha256(partial) };
      blocked(challenge);
    }
    challenge.chainCirculatingById[syrupId] = rows;
    challenge.chainSplitProvenanceById![syrupId] = split;
    const aggregate = challenge.aggregateCirculatingById[syrupId]!;
    const originalClock = aggregate.observedAtSec;
    aggregate.observedAtSec = draft.clockSec - 1801;
    blocked(challenge);
    aggregate.observedAtSec = originalClock;
    challenge.chainSplitProvenanceById![syrupId] = { ...split, originalSplitSec: draft.clockSec };
    expect(compile(rebuildFixed(challenge)).assets.find(syrup)?.evidence
      .find(e => e.evidenceId === `${syrupId}:chain-supply`)?.observedAtSec).toBe(originalClock);
    challenge.chainSplitProvenanceById![syrupId] = split;
    expect(compile(rebuildFixed(challenge)).v9FactSetDigest).toBe(facts.v9FactSetDigest);
    fixedInput.chainSplitProvenanceById![syrupId] = { ...split, sourceUpdatedAtSec: draft.updatedAt - 1 };
    expect(audit().find(syrup)?.clockGap).toBe("unbound-split-provenance");
    delete fixedInput.chainSplitProvenanceById![syrupId];
    expect(audit().find(syrup)?.clockGap).toBe("missing-split-clock");
    expect(() => safetyScoreV9ChainSupplyObservedAtSec(fixedInput, syrupId, fixedInput.clockSec)).toThrow("missing-split-clock");
    fixedInput.chainSplitProvenanceById![syrupId] = split;
    const signals = evaluatedSet.assets.find(syrup)!.scoreInput.dependencyStructuralSignals;
    const domain = "protocol:chainlink-ccip";
    const target = signals.find(s => s.failureDomainKeys.includes(`bridge-route:${domain}`))!;
    const gap = () => audit().find(syrup)?.projectionGap;
    const original = { ...target };
    Object.assign(target, { severity: "low", holdingSlices: undefined });
    expect(gap()).toBe("signal-projection");
    Object.assign(target, original);
    const chain = signals.find(s => s.materialSharePct != null && s.failureDomainKeys.some(k => k.startsWith("chain:")))!;
    const scope = chain.economicLossScope;
    chain.economicLossScope = "global-claim";
    expect(gap()).toBe("signal-projection");
    chain.economicLossScope = scope;
    const pct = chain.materialSharePct!;
    delete chain.materialSharePct;
    expect(gap()).toBe("signal-projection");
    chain.materialSharePct = pct;
    delete target.materialSharePct;
    expect(gap()).toBe("bridge-exposure:protocol:chainlink-ccip");
    compiledFacts.assets.find(syrup)!.controls.find(c => c.controlKind === "bridge")!.materialSupplyShare = null;
    expect(gap()).toMatch(/^bridge-control:/);
    const groups = evaluatedSet.dependencyPlan.commonModeGroups;
    Object.assign(evaluatedSet.assets.find(syrup)!.scoreInput, { dependencyStructuralSignals: signals.filter(s => s !== target) });
    const incomplete = {
      ...evaluatedSet,
      dependencyPlan: { ...evaluatedSet.dependencyPlan, commonModeGroups: groups.filter(g => g.failureDomain.key !== domain) },
    };
    expect(() => auditEconomicProviderPartitions({ fixedInput, compiledFacts: facts, evaluatedSet: incomplete }))
      .toThrow("bridge membership mismatch");
    expect(() => auditEconomicProviderPartitions({ fixedInput, compiledFacts: facts, evaluatedSet: { ...evaluatedSet, asOfSec: 0 } }))
      .toThrow("replay identity mismatch");
    const syrupMeta = ACTIVE_META_BY_ID.get(syrupId)!;
    expect(() => buildSafetyScoreV9SupplyAdmission(fixedInput, syrupId, syrupMeta.bridgeRouteRisk,
      { meta: { ...syrupMeta, contracts: syrupMeta.contracts!.slice(1) } })).toThrow("economic-partition-missing: inventory-mismatch");
    // At a clock before the route review, the provider rows cannot stand in for it.
    fixedInput.clockSec = fixedInput.aggregateCirculatingById[syrupId]!.observedAtSec = 1_700_000_000;
    expect(economicProviderProjectionGap(fixedInput, facts.assets.find(syrup)!, syrupMeta)).toBe(`route:${syrupMeta.bridgeRouteRisk!.routes![0]!.id}`);
  });
});
