import {
  AS_OF_SEC,
  SOURCE_FINGERPRINTS,
  compileNativeV3FactSet,
  coreFixture,
  createV9EvidenceReference,
  createV9FactGapV3,
  createV9FactStatus,
  requiredV9Applicability,
  type V9AssetFactsV2,
  type V9AssetFactsV3,
} from "./safety-score-v9-facts.fixture-support";
import { CompiledV9FactSetV3Schema } from "../../types/safety-score-v9-facts";
import type { V9FactStatusV2 } from "../../types/safety-score-v9-fact-primitives";
import { resolveV9EvidenceCause } from "../safety-score-v9/evidence";
import type { V9ValidatedPolicyEnvelope } from "../../types/safety-score-v9";
import { resolveV9ParentLimitInput } from "../safety-score-v9/evaluate-asset";

type Control = V9AssetFactsV2["controls"][number];

export function commonDomainFixture() {
  const input = coreFixture();
  const alpha = input.assets[0]! as unknown as V9AssetFactsV2;
  const delta = structuredClone(alpha);
  delta.assetId = "delta";
  input.activeAssetIds.push(delta.assetId);
  input.assets.push(delta as never);
  return { input, assets: [alpha, delta] };
}

export function bridgeControl(asset: V9AssetFactsV2, id: string, share: number | null, domain: string): Control {
  return {
    ...structuredClone(asset.controls.find((control) => control.controlKey === "control:minter")!),
    controlKey: `control:bridge-${id}`,
    deploymentKey: `bridge:${id}`,
    controlKind: "bridge",
    scope: "deployment",
    capabilities: ["bridge-mint"],
    materialSupplyShare: share,
    failureDomains: [{ kind: "bridge-route", key: domain }],
  };
}

export function bridgeSupplyRow(deploymentRouteKey: string, supplyShare: number, supplyUsd = 10_000_000 * supplyShare) {
  return { deploymentRouteKey, supplyUsd, supplyShare, reviewState: "selected-reviewed" as const };
}

export function staleBridgeStatus(
  asset: V9AssetFactsV2,
  kind: "control" | "review",
  path: Parameters<typeof createV9FactGapV3>[0]["path"],
  policyRuleId: string,
) {
  const identity = `stale-bridge-${kind}:${asset.assetId}`;
  const evidence = createV9EvidenceReference({
    evidenceId: `evidence:${identity}`,
    sourceId: `bridge-${kind}-source`,
    sourceGenerationId: SOURCE_FINGERPRINTS.researchOverlays.generationId,
    disposition: "published",
    observedAtSec: 600,
    publishedAtSec: 610,
    maxAgeSec: 100,
  }, AS_OF_SEC);
  const gap = createV9FactGapV3({
    gapId: `gap:${identity}`,
    reasonCode: "selected-bridge-route-unresolved",
    ownerDomain: "control",
    policyRuleId,
    observationState: "stale",
    responsibility: "unresearched",
    path,
    message: `The bridge ${kind} is stale.`,
    evidenceRefIds: [evidence.evidenceId],
  });
  asset.evidence.push(evidence);
  asset.gaps.push(gap);
  return createV9FactStatus({
    applicability: requiredV9Applicability(policyRuleId),
    observationState: "stale",
    evidenceRefIds: [evidence.evidenceId],
    gapIds: [gap.gapId],
  });
}

export function unresolvedArchetype(asset: V9AssetFactsV2, gapId: string) {
  const gap = createV9FactGapV3({
    gapId,
    reasonCode: "missing-archetype",
    ownerDomain: "backing",
    policyRuleId: "backing.archetype.review",
    observationState: "missing",
    responsibility: "unresearched",
    path: { kind: "local-component", componentKey: "mechanism-archetype" },
    message: "The mechanism archetype is unresolved.",
  });
  asset.archetype = "unresolved";
  asset.gaps = [gap];
  asset.mechanismRiskReview = {
    status: createV9FactStatus({
      applicability: requiredV9Applicability("backing.archetype.review"),
      observationState: "missing",
      gapIds: [gap.gapId],
    }),
    review: null,
  };
}

export function resolveCProof(
  asset: V9AssetFactsV3, gap: V9AssetFactsV3["gaps"][number],
  scope: NonNullable<V9AssetFactsV3["gaps"][number]["causeScope"]>,
  opts: { id?: string; reviewedAt?: string; observedAt?: string; sourceGenerationId?: string; url?: string; location?: string; excerpt?: string; assertion?: string; rationale?: string; reviewer?: string; cause?: "B" | "C" } = {},
) {
  const cause = opts.cause ?? "C", reviewedAt = opts.reviewedAt ?? "1970-01-01T00:10:00Z", url = opts.url ?? "https://issuer.example/disclosure";
  const resolved = resolveV9EvidenceCause({
    assetId: asset.assetId, scope, asOfSec: AS_OF_SEC, sourceGenerationId: opts.sourceGenerationId ?? "fixture:research", evidenceReferences: asset.evidence,
    classification: {
      id: opts.id ?? `classification:${gap.gapId}`, assetId: asset.assetId, scope, reviewedAt, reviewer: opts.reviewer ?? "fixture-reviewer",
      ...(cause === "C"
        ? { cause, assertion: "researched-nondisclosure" as const, searchedSurfaces: [url], rationale: opts.rationale ?? "Fixture reviewer searched the required issuer surface." }
        : { cause, assertion: "required-data-public" as const }),
      sources: [{
        url, observedAt: opts.observedAt ?? "1970-01-01T00:08:20Z", datumAsOf: null,
        location: opts.location ?? "Disclosure section", excerpt: opts.excerpt ?? "The required datum is omitted.", assertion: opts.assertion ?? "Required datum is not disclosed",
      }],
    },
  });
  if (resolved.causeProof.cause !== cause) throw new Error(`Fixture ${cause} proof was not admitted`);
  Object.assign(gap, { causeScope: scope, causeProof: resolved.causeProof, evidenceRefIds: resolved.causeProof.evidenceRefIds, responsibility: resolved.responsibility });
  for (const ref of resolved.evidenceReferences) if (!asset.evidence.some((e) => e.evidenceId === ref.evidenceId)) asset.evidence.push(ref);
  return resolved;
}

export function certifyGap(asset: V9AssetFactsV3, gap: V9AssetFactsV3["gaps"][number], cause: "A" | "C"): void {
  if (cause === "A") { certifyCauseAGap(asset, gap); return; }
  if (gap.path.kind !== "local-component") throw new Error("Fixture proof requires an exact local component");
  resolveCProof(asset, gap, {
    pillar: gap.ownerDomain === "backing" ? "backing" : gap.ownerDomain === "exit" ? "exit" : "control",
    componentKey: gap.path.componentKey, factorKey: null, routeKey: null, exposureId: null, requiredDatum: gap.policyRuleId,
  });
}

export function certifyCauseAGap(asset: V9AssetFactsV3, gap: V9AssetFactsV3["gaps"][number]): void {
  if (gap.path.kind !== "local-component") throw new Error("Fixture proof requires an exact local component");
  const scope = {
    pillar: gap.ownerDomain === "backing" ? ("backing" as const) : gap.ownerDomain === "exit" ? ("exit" as const) : ("control" as const),
    componentKey: gap.path.componentKey, factorKey: null, routeKey: null, exposureId: null, requiredDatum: gap.policyRuleId,
  };
  const evidenceId = `proof:${gap.gapId}`;
  Object.assign(gap, {
    causeScope: scope, evidenceRefIds: [evidenceId], responsibility: "producer-failed" as const,
    causeProof: { cause: "A" as const, sourceId: "registry", sourceGenerationId: SOURCE_FINGERPRINTS.registry.generationId, observedAtSec: 800, evidenceRefIds: [evidenceId], rejectionCode: "fixture-reader-failure", producerState: "producer-failed" as const },
  });
  asset.evidence.push(createV9EvidenceReference({
    evidenceId, sourceId: "registry", sourceGenerationId: SOURCE_FINGERPRINTS.registry.generationId,
    disposition: "rejected", observedAtSec: 800, maxAgeSec: 365 * 86400,
    rejection: { code: "fixture-reader-failure", reason: "Captured failed reader", rejectedAtSec: 800 },
    causeBinding: { assetId: asset.assetId, scope, adverseFactId: null, producerState: "producer-failed", rejectionCode: "fixture-reader-failure" },
  }, AS_OF_SEC));
}

export function wrapperChainFixture(wrapAlpha = true) {
  const { v9FactSetDigest: _d, ...core } = CompiledV9FactSetV3Schema.parse(compileNativeV3FactSet(coreFixture()));
  const base = structuredClone(core.assets.find((a) => a.assetId === "alpha")!);
  base.dependencies = { ...base.dependencies, source: "none", baseSource: "none", edges: [] };
  base.gaps = base.gaps.filter((g) => g.gapId !== "gap:unsupported-route");
  base.evidence = base.evidence.filter((e) => e.evidenceId !== "evidence:rejected-route");
  base.exitRoutes = base.exitRoutes.filter((r) => r.status.observationState === "known");
  base.reserveExposures = [{ ...base.reserveExposures.find((r) => r.trackedAssetId === null)!, weight: 1 }];
  base.reserveResiduals = [];
  const mk = (id: string): V9AssetFactsV3 => ({ ...structuredClone(base), assetId: id });
  const edge = (u: string, t: "wrapper" | "mechanism") => ({
    edgeKey: `serial-claim:${t}:${u}`, upstreamAssetId: u, dependencyType: t, economicRole: "serial-claim" as const,
    pathKind: "serial-dependency" as const, weight: 1, evidenceRefIds: ["evidence:base"], failureDomains: [{ kind: "reserve-issuer" as const, key: u }],
  });
  const g = mk("gamma"), b = mk("beta"), a = mk("alpha");
  g.controls[0]!.authority = { authorityKey: "eoa:g", model: "eoa", threshold: null };
  g.economicControlReview.mint.reconciliation = g.economicControlReview.mint.supervision = "none";
  g.reserveExposures[0]!.assetClass = "private-credit";
  g.exitRoutes = [{ ...g.exitRoutes[0]!, capacityCurve: g.exitRoutes[0]!.capacityCurve.map((p) => ({ ...p, executableUsd: p.requestedNotionalUsd * 0.005, completionRatio: 0.005 })) }];
  b.variantKind = "savings-passthrough";
  b.wrapperLocalFacts = { schemaVersion: 1, applicability: "wrapper", form: "native-staked", formDisposition: "reviewed", formSignals: ["wrapper-form:native-staked"], formEvidenceRefIds: ["evidence:base"] };
  b.dependencies = { ...b.dependencies, source: "manual", baseSource: "manual", edges: [edge("gamma", "wrapper")] };
  a.dependencies = { ...a.dependencies, source: "manual", baseSource: "manual", edges: wrapAlpha ? [edge("beta", "wrapper"), edge("gamma", "mechanism")] : [edge("gamma", "mechanism")] };
  a.wrapperLocalFacts = wrapAlpha
    ? (a.variantKind = "pure-wrapper", { schemaVersion: 1, applicability: "wrapper", form: "pure", formDisposition: "reviewed", formSignals: ["wrapper-form:pure"], formEvidenceRefIds: ["evidence:base"] })
    : { schemaVersion: 1, applicability: "not-wrapper", evidenceRefIds: ["evidence:base"] };
  core.assets = [a, b, g];
  return { core, a, b, g };
}

export function immutableVaultGateFixture(status: V9FactStatusV2, envelope: V9ValidatedPolicyEnvelope) {
  const comp = (k: string, kind: "mint" | "bridge" | "oracle", posture: string, score: number | null, binding = true) =>
    ({ componentKey: k, kind, posture, score, cause: null, causeGapIds: [], scoringDisposition: "included", effectiveScoringWeight: 1, binding, controlKeys: [], failureDomains: [] });
  const ev = (occurredAt: string, pct: number) => ({ incidentId: "i", occurredAt, realizedHolderLossPct: pct, finding: "f", primarySources: [{ label: "s", url: "https://e.co" }] });
  const mk = () => ({
    asset: {
      assetId: "vault",
      dependencies: { status },
      reserveExposures: [],
      wrapperLocalFacts: { schemaVersion: 1, applicability: "wrapper", form: "strategy-vault", formDisposition: "reviewed", formSignals: ["s"], formEvidenceRefIds: ["e"] },
      economicControlReview: { mint: { status, upgrade: { state: "immutable", controlKey: null as string | null } } },
      controlStatus: status, realizedHolderLossEvents: [] as unknown[],
    },
    control: { components: [comp("m", "mint", "none-resolved", 90), comp("b", "bridge", "single-chain-or-native", 95)], structuralFailures: [] as unknown[] },
    localControlPillar: { score: 90, aggregationDisposition: "included", lapsedBridgeDeploymentCeilings: [] as unknown[], deploymentAuthorities: [] as unknown[] },
    asOfSec: Math.floor(Date.parse("2026-12-22T00:00:00Z") / 1000), envelope,
  });
  type Args = ReturnType<typeof mk>;
  const appliedDiscount = (a: Args) =>
    resolveV9ParentLimitInput(
      a.asset as unknown as V9AssetFactsV3,
      { assetId: "vault", serial: [{ upstreamAssetId: "parent", score: 80, blocked: false }], basket: [], cycleBlocked: false },
      new Map(),
      envelope,
      { immutableVaultContext: { control: a.control, localControlPillar: a.localControlPillar, asOfSec: a.asOfSec } as unknown as NonNullable<Parameters<typeof resolveV9ParentLimitInput>[4]>["immutableVaultContext"] },
    ).wrapperParentLimit?.appliedDiscount;
  const rejectMutators: Array<(a: Args) => void> = [
    (a) => { a.asset.wrapperLocalFacts.formDisposition = "unresearched"; },
    (a) => { a.asset.economicControlReview.mint.status = { ...status, observationState: "stale" }; },
    (a) => { a.asset.economicControlReview.mint.status = { ...status, applicability: { state: "not-applicable", policyRuleId: "r", rationale: "na", gapId: null } }; },
    (a) => { a.asset.economicControlReview.mint.upgrade = { state: "reviewed", controlKey: "c" }; },
    (a) => { a.asset.controlStatus = { ...status, observationState: "bounded-unknown" }; },
    (a) => { a.control.components[0]!.posture = "unbounded-governed"; },
    (a) => { a.control.components = [a.control.components[1]!]; },
    (a) => { a.control.components.push(comp("o", "oracle", "unknown", null, false)); },
    (a) => { a.control.components.push(comp("o", "oracle", "unknown", 80, false)); },
    (a) => { a.control.structuralFailures.push({ kind: "centralized-mint", severity: "high", binding: false, reason: "r", materialSharePct: null, controlKeys: [], failureDomains: [] }); },
    (a) => { a.localControlPillar.lapsedBridgeDeploymentCeilings.push({ signalKey: "l", exposureKey: "e", riskEventKey: "r", failureDomainKeys: ["d"], economicLossScope: "deployment", exposedScore: 45, exposureShare: 0.2, reason: "l" }); },
    (a) => { a.localControlPillar.deploymentAuthorities.push({ deploymentKey: "eth:1", quality: 70, share: 0.05, failureDomainKeys: [], sourceSignals: [] }); },
    (a) => { a.asset.realizedHolderLossEvents.push(ev("2026-06-01T00:00:00Z", 2)); },
  ];
  return { mk, comp, ev, appliedDiscount, rejectMutators };
}
