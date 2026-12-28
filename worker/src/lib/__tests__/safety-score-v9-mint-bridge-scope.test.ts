import { projectNegativeIncidentReview } from "../../../../scripts/lib/safety-score-v9-incident-runtime";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { parseStablecoinMetaAssets } from "@shared/lib/stablecoins/schema";
import { BridgeRouteRiskProfileSchema } from "@shared/types/stablecoin-meta-control-schemas";
import type {
  BridgeRouteControl,
  BridgeRouteDeployment,
  BridgeRouteRiskProfile,
  MintAuthorityControl,
  MintAuthorityProfile,
} from "@shared/types/stablecoin-meta-control-schemas";
import { v9RepresentationGroupRouteKey } from "@shared/lib/safety-score-v9/facts";
import { evaluateV9EconomicControl } from "@shared/lib/safety-score-v9/control";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { loadV9MethodologyPolicy, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { reviewedScope, SCOPE_CLOCK, weightedQuorum } from "@shared/lib/__tests__/safety-score-v9-control-scope.test-support";
import { assert, describe, expect, it, vi } from "vitest";
import { buildSafetyScoreV9BaselineExtension as buildExtension } from "../safety-score-v9/extension";
import * as incidentAdapters from "../safety-score-v9/extension-incidents";
import { V9NegativeIncidentReviewSchema, V9ReviewedIncidentSchema } from "@shared/types/safety-score-v9-incidents";
import {
  adaptBridgeReview,
  mergedBridgeAuthority,
  mergedBridgeCapSemantics,
  type StructuredBridgeOverlayEntry,
} from "../safety-score-v9/extension-bridge";
import { adaptMintReview } from "../safety-score-v9/extension-mint";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import type { V9ExtensionRegistryMeta } from "../safety-score-v9/extension-shared";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { makeV9FixedInput, v9TestClockSec } from "../../test-helpers/v9-fixed-input";
import { bridgeFixtures, reviewPin, reviewSource } from "./safety-score-v9-fact-builders.test-support";
import { compileSafetyScoreV9FactSet as compileFacts } from "./safety-score-v9-fact-set.test-support";

const AUTHORITY_LADDER = V9_CANDIDATE_POLICY_V1.policy.semantic.control.authorityLadder;
const GLOBAL_SCOPE = { scope: "global", economicLossScope: "global-claim", materialSupplyShare: null };
const UNBOUNDED_MINT = { binding: true, posture: "unbounded-adverse", score: AUTHORITY_LADDER.opaqueController };
const SOURCE = reviewSource("Fixture review", "https://example.com/review");
const EPOCH_REVIEW = reviewPin("1970-01-01", [SOURCE]);
const scopeAt = { clockSec: SCOPE_CLOCK } as const;
const OBSERVED = { observedAt: "2026-10-01" };
const addr = (digit: string) => `0x${digit.repeat(40)}`;
const ARBITRUM_ROUTE = `arbitrum:${addr("2")}`;
const BASE_ROUTE = `base:${addr("3")}`;
const ETHEREUM_ROUTE = `ethereum:${addr("1")}`;

const { route, bridgeControl, bridgeProfile } = bridgeFixtures("1970-01-01", SOURCE, BASE_ROUTE);

type BridgeSupplyReview = NonNullable<Parameters<typeof adaptBridgeReview>[1]>;

function representationRoute(id: string, overrides: Partial<BridgeRouteDeployment> = {}): BridgeRouteDeployment {
  return route(id, {
    sourceChain: "arbitrum", canonicalChain: "arbitrum", protocol: "Fixture representation",
    issuanceModel: "bridge-representation", routeClass: "third-party", riskTier: "external-lock-mint",
    semantics: "lock-mint", scope: "peripheral",
    ...overrides,
  });
}

function safe(id: string, routeRef: string, required: number, total: number) {
  return bridgeControl({
    id, routeRefs: [routeRef], controllerChain: routeRef.split(":")[0],
    controllerAddress: routeRef.split(":")[1], authorityType: "multisig",
    threshold: required, signerCount: total,
  });
}

function unresolvedRoute(id: string) {
  return route(id, {
    routeClass: "unknown", issuanceModel: "unknown", semantics: "unknown",
    scope: "unknown", riskTier: "opaque-or-unknown", reviewDisposition: "unresolved",
  });
}

function bridgeExecutionScope(deployment: string) {
  const scope = reviewedScope();
  Object.assign(scope.paths[0]!, {
    capabilities: ["bridge-mint"], economicLossScope: "deployment", reach: "deployment",
    affectedDeployments: [deployment],
  });
  return scope;
}

function mintControl(overrides: Partial<MintAuthorityControl> = {}): MintAuthorityControl {
  return {
    chain: "arbitrum", address: addr("a"), label: "Fixture native minter", role: "direct-minter",
    authorityType: "contract", directMintAbility: "direct", sources: [SOURCE],
    ...overrides,
  };
}

function immutableMintLogic(): NonNullable<MintAuthorityProfile["upgradeability"]> {
  return { model: "immutable", canChangeMintLogic: false, sources: [] };
}

function mintProfile(overrides: Partial<MintAuthorityProfile> = {}): MintAuthorityProfile {
  return {
    mintPath: "issuer-direct-mint", authorityPosture: "partially-bounded-admin", confidence: "verified",
    summary: "The fixture has a reviewed native issuance authority.",
    controls: [mintControl()],
    review: {
      ...EPOCH_REVIEW,
      evidence: "The fixture review identifies the native issuance authority.",
    },
    ...overrides,
  };
}

function baseBridgeMeta(id: string, ...controls: BridgeRouteControl[]) {
  return bridgeMeta(id, [representationRoute(BASE_ROUTE)], { controls });
}

const contractFor = ({ destinationChain: chain, contractAddress: address }: BridgeRouteDeployment) => ({ chain, address, decimals: 18 });

function meta(id: string, overrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta {
  return { id, mechanismArchetype: "fiat-cash", ...overrides };
}

function bridgeMeta(id: string, routes: BridgeRouteDeployment[], overrides?: Partial<BridgeRouteRiskProfile>) {
  return meta(id, { bridgeRouteRisk: bridgeProfile(routes, overrides) });
}

function mintMeta(id: string, mint: Partial<MintAuthorityProfile>, routes?: BridgeRouteDeployment[]) {
  return meta(id, { mintAuthority: mintProfile(mint), ...(routes && { bridgeRouteRisk: bridgeProfile(routes) }) });
}

function flatSupply(current: number) {
  return { current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current };
}

function supplyByRoute(routes: readonly BridgeRouteDeployment[]) {
  const chains = new Set(routes.map((candidate) => candidate.destinationChain));
  return Object.fromEntries([...chains].map((chain) => [chain, flatSupply(10_000_000)]));
}

function extensionFixture(
  metadata: V9ExtensionRegistryMeta,
  options: { clockSec?: number; chainSupplyByChain?: ReturnType<typeof supplyByRoute> } = {},
) {
  const routes = metadata.bridgeRouteRisk?.routes ?? [];
  const clockSec = options.clockSec ?? 10_000;
  const fixed = makeV9FixedInput({
    assetId: metadata.id, clockSec, chainSupplyByChain: options.chainSupplyByChain ?? supplyByRoute(routes),
  });
  const extension = buildExtension(fixed, { metaById: new Map([[metadata.id, metadata]]) });
  return { fixed, extension };
}

function compileFixture(...args: Parameters<typeof extensionFixture>) {
  const { fixed, extension } = extensionFixture(...args);
  const compiled = compileFacts(normalizeFixedInput(fixed), extension);
  return { extension, compiled, asset: compiled.assets[0]! };
}

function compileBridge(...args: Parameters<typeof extensionFixture>) {
  const { asset } = compileFixture(...args);
  return { asset, bridge: asset.controls.find((control) => control.controlKind === "bridge")! };
}

function expectOwnershipQuarantine(metadata: V9ExtensionRegistryMeta, reason?: string) {
  const { extension, asset } = compileFixture(metadata);
  expect(extension.assets[0]).toMatchObject({
    assetId: metadata.id,
    admissionQuarantine: {
      code: "fact-build-failed",
      path: "registry.mintBridgeOwnership",
      ...(reason && { message: expect.stringContaining(reason) }),
    },
  });
  expect(controlsFor(asset, metadata.id)).toEqual([]);
  return extension.assets[0]!.admissionQuarantine!.message;
}

function negativeBridgeReview(
  assetId: string, deploymentKey: string, clockSec: number,
  { reviewId = `fixture-negative:${deploymentKey}`, reviewedAt = new Date(clockSec * 1_000).toISOString(),
    reviewer = "Independent fixture incident researcher", finding = "Exact rail incident notices reviewed.",
    excerpt = "No matching incident in reviewed window." } = {},
) {
  return V9NegativeIncidentReviewSchema.parse({
    reviewId, assetId, reviewedAt, reviewer,
    scope: { kind: "deployment", deploymentKey, controlKinds: ["bridge"] },
    windowStartSec: Math.max(0, clockSec - 86_400), windowEndSec: clockSec, conclusion: "no-known-incident",
    searchedSurfaces: [
      { kind: "issuer-status", url: SOURCE.url, finding },
      { kind: "explorer-events", url: SOURCE.url, finding: "Exact deployment event census reviewed." },
      { kind: "incident-tracker", url: SOURCE.url, finding: "Exact deployment and rail searched." },
    ],
    sources: [{ ...SOURCE, observedAt: reviewedAt, location: "Incident archive", excerpt }],
  });
}

function mockBridgeIncident(assetId: string, controlKey: string, clockSec: number, status: "active" | "mitigated" | "resolved") {
  const original = incidentAdapters.getSafetyScoreV9ReviewedIncidents("usdp-parallel", clockSec)
    .find((row) => row.domain === "control")!;
  if (original.domain !== "control") throw new Error("Expected control incident fixture");
  const incident = V9ReviewedIncidentSchema.parse({
    ...original, assetId, status, resolvedAt: status === "active" ? null : original.remediation.lastVerifiedAt,
    remediation: { ...original.remediation, state: "verified" },
    scope: { kind: "control", controlKey },
    posture: { ...original.posture, controlKinds: ["bridge"], incidentState: status === "active" ? "active" : "resolved" },
  });
  return vi.spyOn(incidentAdapters, "getSafetyScoreV9ReviewedIncidents").mockReturnValue([incident]);
}

function compileFixtureWithScopedBridgeIncidentReview(
  metadata: V9ExtensionRegistryMeta,
  options: Parameters<typeof compileFixture>[1] = {},
) {
  const clockSec = options.clockSec ?? 10_000;
  const reviews = (metadata.bridgeRouteRisk?.routes ?? []).map(({ id }) => negativeBridgeReview(metadata.id, id, clockSec));
  const reviewMock = vi.spyOn(incidentAdapters, "getSafetyScoreV9NegativeIncidentReviews").mockReturnValue({
    reviews: reviews.map(projectNegativeIncidentReview), unreadableProviders: new Map(),
  });
  try {
    return compileFixture(metadata, options);
  } finally {
    reviewMock.mockRestore();
  }
}

function scopedMintReachMeta({ complete = false, unknownReach = true } = {}) {
  const control = mintControl();
  const scope = reviewedScope({
    controllerDeployment: `${control.chain}:${control.address}`,
    inventory: complete ? "complete" : "partial",
    confidence: complete ? "verified" : "partial",
    closure: {
      entrypoints: complete, mutableTargets: complete, delegateAndFallback: complete,
      permissions: complete, upgrades: complete, bypasses: complete, liabilityInventory: complete,
    },
  });
  scope.paths[0] = {
    ...scope.paths[0]!,
    capSemantics: { kind: "unbounded", bound: null },
    claimImpairment: "unbounded",
    reach: unknownReach ? "unknown" : "root",
    economicLossScope: unknownReach ? "unknown" : "global-claim",
  };
  return mintMeta("fixture-scoped-mint-reach", {
    controls: [{ ...control, executionScope: scope }, mintControl({
      address: addr("b"),
      label: "Verified sibling minter",
    })],
    review: {
      ...reviewPin("2026-10-01", [SOURCE]), evidence: "The active mint path is reviewed independently of its economic reach.", disposition: "scoreable",
      scopedQuestions: [{
        controlRef: `${control.chain}:${control.address}`,
        question: "Which liability can this active mint path affect?",
        ...reviewPin("2026-10-01", [SOURCE]),
      }],
    },
  });
}

function scopedMintReach(unknownReach = false) {
  const metadata = scopedMintReachMeta({ unknownReach });
  const profile = metadata.mintAuthority!;
  return { metadata, profile, control: profile.controls![0]! };
}

function controlsFor(asset: ReturnType<typeof compileFixture>["asset"], assetId: string, kind?: "mint" | "bridge") {
  const kinds = kind ? [kind] : ["mint", "bridge"];
  return asset.controls.filter(({ controlKey }) => kinds.some((name) => controlKey.startsWith(`${name}-meta:${assetId}:`)));
}

function expectUnresolvedRoute(asset: ReturnType<typeof compileFixture>["asset"], assetId: string, routeId: string) {
  const control = controlsFor(asset, assetId, "bridge").find((row) => row.deploymentKey === routeId);
  expect(control).toMatchObject({
    capabilities: [], authority: { authorityKey: `bridge-route:${routeId}`, model: "unknown" },
    capSemantics: { kind: "unknown" }, claimImpairment: "unknown", incidentState: "unknown",
  });
  expect(control!.status.observationState).not.toBe("known");
  const gaps = asset.gaps.filter((gap) => control!.status.gapIds.includes(gap.gapId));
  expect(gaps.map((gap) => gap.reasonCode)).toContain("unresolved-control-identity");
}

function representationSupplyReview(assetId: string, representationId: string): BridgeSupplyReview {
  return {
    selectedBridgeRoutes: [{
      deploymentRouteKey: v9RepresentationGroupRouteKey(assetId, representationId),
      supplyUsd: 10_000_000, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "controlled",
    }],
    selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0, failureDomains: [],
  };
}

function adaptBridgeFixture(
  metadata: V9ExtensionRegistryMeta,
  supplyReview: BridgeSupplyReview | null,
  chainRows?: Readonly<Record<string, { current: number }>>,
  clockSec = 10_000,
) {
  return adaptBridgeReview(metadata, supplyReview, 2, new ReviewEvidenceBuilder(metadata.id, clockSec), clockSec, chainRows);
}

const nativeCensus = (routes: BridgeRouteDeployment[], rationale: string, reviewer?: string) => ({
  kind: "exhaustive-material-native-census" as const, exhaustive: true as const, ...reviewPin("1970-01-01", [SOURCE], reviewer),
  routeIds: routes.map((candidate) => candidate.id), rationale,
});

function nativeDustFixture(share = 1e-5) {
  const assetId = "fixture-native-dust";
  const routes = [route(ETHEREUM_ROUTE), route(ARBITRUM_ROUTE)];
  const profile = bridgeProfile(routes, {
    nativeInventoryReview: nativeCensus(routes,
      "The exact material issuance roster is exhaustively reviewed as native.", "Fixture native census reviewer"),
  });
  const supply = nativeSupplyWithResidual(routes, assetId, "tempo", share, 1_000_000);
  return { metadata: meta(assetId, { bridgeRouteRisk: profile }), profile, supply };
}

function nativeSupplyWithResidual(
  routes: BridgeRouteDeployment[], assetId: string, chain: string, share: number, totalUsd: number,
): BridgeSupplyReview {
  return {
    selectedBridgeRoutes: [
      ...routes.map((candidate) => ({
        deploymentRouteKey: candidate.id, supplyUsd: totalUsd * (1 - share) / routes.length,
        supplyShare: (1 - share) / routes.length,
        reviewState: "selected-reviewed" as const, reviewedRouteKind: "native" as const,
      })),
      { deploymentRouteKey: `unmatched-chain:${assetId}:${chain}`, supplyUsd: totalUsd * share,
        supplyShare: share, reviewState: "unmatched" },
    ],
    selectedRouteSupplyShare: 1 - share,
    unknownRouteSupplyShare: share,
    unreviewedRouteSupplyShare: 0,
    failureDomains: [{ kind: "chain", key: chain }],
  };
}

/**
 * Minimal structured-overlay entry for the merge helpers. Only the fields those
 * helpers read are populated; everything else stays absent so a future field cannot
 * be silently satisfied by a fixture default.
 */
function boundedBridgeCap(amount: number) {
  return { kind: "bounded" as const, bound: { amount, unit: "supply-fraction" as const } };
}

function overlayEntry(
  controlId: string,
  capSemantics: StructuredBridgeOverlayEntry["overlay"]["capSemantics"],
): StructuredBridgeOverlayEntry {
  return {
    sourceControl: bridgeControl({ id: controlId }),
    overlay: { capSemantics } as StructuredBridgeOverlayEntry["overlay"],
  };
}

/** Economic-control evaluation of a compiled asset against its own review under the V1 policy. */
type EconomicControlArgs = Parameters<typeof evaluateV9EconomicControl>[0];
const evaluateOwnReview = (asset: EconomicControlArgs["facts"] & { economicControlReview: Omit<EconomicControlArgs, "facts" | "policy"> }) =>
  evaluateV9EconomicControl({ facts: asset, ...asset.economicControlReview, policy: V9_CANDIDATE_POLICY_V1 });

const mintPart = (result: ReturnType<typeof evaluateOwnReview>) =>
  result.components.find((component) => component.kind === "mint");

describe("Safety Score v9 Mint Authority / Bridge Risk scope", () => {
  it.each(["mpc", "hsm"] as const)("admits %s custody only with a current complete control review", (kind) => {
    for (const state of ["current", "stale", "incomplete"] as const) {
      const profile = mintProfile({
        controls: [mintControl({ keyCustodyAttestation: { kind, sources: [SOURCE] } })],
      });
      if (state === "incomplete") profile.review.disposition = "unresolved";
      const { extension } = compileFixture(meta("fixture-custody-review", { mintAuthority: profile }), {
        clockSec: state === "stale" ? 400 * 86400 : 10_000,
      });
      const review = extension.assets[0]!.controlReview!;
      assert(review.state !== "no-privileged-controls");
      expect(review.controls[0]!.keyCustody).toBe(state === "current" ? kind : "unknown");
    }
  });

  it.each(["mpc", "hsm"] as const)("admits bridge %s custody only with a current complete own review", (kind) => {
    for (const state of ["current", "stale-profile", "incomplete-profile", "stale-control"] as const) {
      const scope = bridgeExecutionScope(ARBITRUM_ROUTE);
      const metadata = bridgeMeta("alpha", [
        representationRoute(BASE_ROUTE, OBSERVED),
        representationRoute(ARBITRUM_ROUTE, OBSERVED),
      ], {
        reviewedAt: state === "stale-profile" ? "1970-01-01" : "2026-10-01",
        confidence: state === "incomplete-profile" ? "unknown" : "verified",
        controls: [
          bridgeControl({
            keyCustodyAttestation: { kind, sources: [SOURCE] },
            observedAt: state === "stale-control" ? "1970-01-01" : "2026-10-01",
          }),
          bridgeControl({
            id: "closure-proven-sibling", routeRefs: [ARBITRUM_ROUTE],
            controllerChain: "ethereum", controllerAddress: addr("1"),
            executionScope: scope,
          }),
        ],
        scopedQuestions: [{
          controlRef: "fixture-bridge-control", subject: "key-custody-independence",
          question: "Independent human approval policy remains unverified.",
          reviewedAt: "2026-10-01", reviewer: "Fixture reviewer",
        }],
      });
      const adapted = adaptBridgeFixture(metadata, null, undefined, SCOPE_CLOCK);
      const control = adapted.controls.find((candidate) => candidate.deploymentKey === BASE_ROUTE);
      if (state === "stale-profile") {
        expect(control).toBeUndefined();
        expect(adapted.review).toMatchObject({ status: { observationState: "stale" }, lapsedReview: true });
      } else {
        expect(control).toMatchObject({
          keyCustody: state === "current" ? kind : "unknown",
          scopedQuestionSubject: "key-custody-independence",
        });
      }
    }
  });

  it("quarantines a mismatched raw registry route before bridge adaptation", () => {
    const mismatched = representationRoute(BASE_ROUTE, {
      destinationChain: "arbitrum",
      contractAddress: addr("2"),
    });
    const metadata = meta("fixture-mismatched-route-identity", {
      bridgeRouteRisk: bridgeProfile([mismatched]),
      contracts: [contractFor(mismatched)],
    });
    expectOwnershipQuarantine(metadata, "route-deployment-identity-mismatch");
  });

  it("rejects a raw active Mint Authority bridge capability at both enforcement layers", () => {
    const contaminatedMeta = {
      ...meta("fixture-contaminated-mint-bridge", {
        status: "active",
        mintAuthority: mintProfile({
          controls: [mintControl({ role: "bridge-admin", directMintAbility: "none", deploymentRefs: [ARBITRUM_ROUTE] })],
        }),
        bridgeRouteRisk: bridgeProfile([route(ARBITRUM_ROUTE)]),
        contracts: [{ chain: "arbitrum", address: addr("2"), decimals: 18 }],
      }),
      name: "Fixture Contaminated", symbol: "FC",
      flags: {
        pegCurrency: "USD" as const, governance: "centralized" as const, backing: "rwa-backed" as const,
        yieldBearing: false, rwa: true, navToken: false,
      },
    };

    expect(() => parseStablecoinMetaAssets([contaminatedMeta], "contaminated fixture")).toThrow(
      "[mint-bridge-ownership:bridge-capability-in-mint]",
    );
    expectOwnershipQuarantine(contaminatedMeta, "bridge-capability-in-mint");
  });

  it.each([{ assetId: "usdai-usd-ai" }, { assetId: "susdai-usd-ai" }])(
    "$assetId compiles Arbitrum mint controls separately from satellite bridge controls",
    ({ assetId }) => {
      const metadata = ACTIVE_META_BY_ID.get(assetId);
      if (!metadata?.mintAuthority || !metadata.bridgeRouteRisk?.routes) {
        throw new Error(`expected boundary metadata for ${assetId}`);
      }
      const { asset } = compileFixture(metadata, { clockSec: v9TestClockSec() });
      const mint = controlsFor(asset, assetId, "mint");
      const bridge = controlsFor(asset, assetId, "bridge");
      const { routes } = metadata.bridgeRouteRisk;
      const satellites = routes.filter((row) => row.issuanceModel !== "native-issuance");
      const native = routes.filter((row) => row.issuanceModel === "native-issuance").map((row) => row.id);
      // Solana execution identities are case-sensitive.
      const authorities = satellites.map(({ id, controllerChain: chain, controllerAddress: address }) =>
        address ? `${chain}:${chain === "solana" ? address : address.toLowerCase()}` : `bridge-route:${id}`,
      );
      expect(mint.length).toBeGreaterThan(0);
      expect(native.length).toBeGreaterThan(0);
      expect(mint).toHaveLength(metadata.mintAuthority.controls?.length ?? 0);
      expect(mint.every(({ deploymentKey }) => deploymentKey === `asset:${assetId}` || native.includes(deploymentKey))).toBe(true);
      expect(mint.every(({ authority }) => !authorities.includes(authority?.authorityKey ?? ""))).toBe(true);
      expect(bridge.map((row) => row.deploymentKey).sort()).toEqual(satellites.map((row) => row.id).sort());
      const reviewedIds = satellites.filter((row) => row.reviewDisposition === "reviewed").map((row) => row.id);
      const reviewed = bridge.filter((row) => reviewedIds.includes(row.deploymentKey));
      expect(reviewed.length).toBeGreaterThan(0);
      expect(reviewed.some((row) => /^solana:.*[A-Z]/.test(row.authority?.authorityKey ?? ""))).toBe(true);
      expect(reviewed.map((row) => row.deploymentKey).sort()).toEqual(reviewedIds.sort());
      expect(reviewed.every((row) => row.capabilities.includes("bridge-mint"))).toBe(true);
      for (const row of satellites) {
        if (row.reviewDisposition !== "reviewed") expectUnresolvedRoute(asset, assetId, row.id);
      }
      expect(bridge.map((row) => row.authority?.authorityKey).sort()).toEqual(authorities.sort());
    },
  );

  it("keeps unknown satellite issuance unresolved without inferring bridge mint", () => {
    const metadata = bridgeMeta("fixture-unresolved-satellite", [route(ARBITRUM_ROUTE), unresolvedRoute(BASE_ROUTE)]);
    expectUnresolvedRoute(compileFixture(metadata).asset, metadata.id, BASE_ROUTE);
  });

  it("keeps durable native mint binding asset-wide despite satellite supply", () => {
    const routes = [route(ARBITRUM_ROUTE), representationRoute(BASE_ROUTE)];
    const metadata = mintMeta("fixture-root-mint", {
      controls: [mintControl({ deploymentRefs: [ARBITRUM_ROUTE] })],
      upgradeability: immutableMintLogic(),
    }, routes);
    const partition = supplyByRoute(routes);
    partition.arbitrum!.current = 95_610_000;
    partition.base!.current = 4_390_000;
    const { asset } = compileFixture(metadata, { chainSupplyByChain: partition });
    const mint = asset.controls.find((control) => control.capabilities.includes("mint"))!;
    expect(mint).toMatchObject(GLOBAL_SCOPE);
    const result = evaluateOwnReview(asset);
    expect(mintPart(result)).toMatchObject(UNBOUNDED_MINT);
    expect(result.structuralFailures).toContainEqual(expect.objectContaining({
      kind: "centralized-mint", binding: true, materialSharePct: null,
    }));
  });

  it("retains distinct same-controller permissions without hiding an unbounded mint path", () => {
    const metadata = mintMeta("fixture-shared-controller-permissions", {
      controls: [
        mintControl({ label: "Capped issuance permission", directMintAbility: "cap-limited", canRaiseCap: true }),
        mintControl({ label: "Unbounded issuance permission" }),
      ],
      upgradeability: immutableMintLogic(),
    }, [route(ARBITRUM_ROUTE)]);
    for (const reverse of [false, true]) {
      const input = structuredClone(metadata);
      if (reverse) input.mintAuthority!.controls!.reverse();
      const asset = compileFixture(input).asset;
      expect(asset.controls.filter((control) => control.capabilities.includes("mint")).map((control) => control.capSemantics.kind).sort())
        .toEqual(["raiseable", "unbounded"]);
      const result = evaluateOwnReview(asset);
      expect(mintPart(result)).toMatchObject(UNBOUNDED_MINT);
    }
  });

  it("prices verified native Safe quorums equally with independently reviewed assurance", () => {
    const routes = [route(BASE_ROUTE), route(ETHEREUM_ROUTE), route(ARBITRUM_ROUTE)];
    const metadata = mintMeta("fixture-split-native-safe", {
      reconciliation: "periodic",
      supervision: "attestation-only",
      upgradeability: immutableMintLogic(),
      controls: routes.map(({ id }) => mintControl({
        deploymentRefs: [id], authorityType: "multisig", threshold: id === ETHEREUM_ROUTE ? 2 : 3, signerCount: 5,
      })),
    }, routes);
    const partition = supplyByRoute(routes);
    partition.base!.current = 3_040_000;
    partition.ethereum!.current = 81_920_000;
    partition.arbitrum!.current = 15_040_000;
    for (const reverse of [false, true]) {
      const input = structuredClone(metadata);
      if (reverse) input.mintAuthority!.controls!.reverse();
      const asset = compileFixture(input, { chainSupplyByChain: partition }).asset;
      const result = evaluateOwnReview(asset);
      const nativeMintKeys = asset.controls.filter((control) => control.capabilities.includes("mint"))
        .map((control) => control.controlKey);
      const mintComponent = mintPart(result)!;
      expect(mintComponent).toMatchObject({
        binding: true,
        score: Math.min(AUTHORITY_LADDER.maxComponentQuality,
          AUTHORITY_LADDER.quorum + AUTHORITY_LADDER.reconciliationCredit + AUTHORITY_LADDER.attestationCredit),
      });
      expect(mintComponent.controlKeys).toHaveLength(1);
      expect(nativeMintKeys).toContain(mintComponent.controlKeys[0]);
      expect(result.score).toBe(mintComponent.score);
    }
  });

  it.each<[string, string, string[], ReturnType<typeof supplyByRoute>]>([
    [
      "keeps a deployment-bound authority global when the supply partition does not reconcile",
      "fixture-unreconciled-native-control", [ARBITRUM_ROUTE],
      { optimism: flatSupply(10_000_000) },
    ],
    [
      "keeps an authority reaching every reconciled deployment global",
      "fixture-root-reaching-native-control", [ARBITRUM_ROUTE, BASE_ROUTE], {},
    ],
  ])("%s", (_title, assetId, deploymentRefs, extraSupply) => {
    const routes = [route(ARBITRUM_ROUTE), route(BASE_ROUTE)];
    const metadata = mintMeta(assetId, { controls: [mintControl({ deploymentRefs })] }, routes);
    const { asset } = compileFixture(metadata, {
      chainSupplyByChain: { ...supplyByRoute(routes), ...extraSupply },
    });
    const [mint] = controlsFor(asset, metadata.id, "mint");
    expect(mint).toMatchObject({ deploymentKey: `asset:${metadata.id}`, ...GLOBAL_SCOPE });
  });

  it("scopes the USDP Token-2022 upgrade authority to its 5.81% Solana deployment", () => {
    const metadata = ACTIVE_META_BY_ID.get("usdp-paxos");
    if (!metadata?.bridgeRouteRisk?.routes) throw new Error("expected reviewed USDP route metadata");
    const chainSupplyByChain = Object.fromEntries(metadata.bridgeRouteRisk.routes.map(({ destinationChain }) => [
      destinationChain,
      { ...flatSupply(0), current: destinationChain === "solana" ? 5_810_000 : destinationChain === "ethereum" ? 94_190_000 : 0 },
    ]));
    const clockSec = v9TestClockSec();
    const evidenceDate = new Date(clockSec * 1_000).toISOString().slice(0, 10);
    // Keep unrelated assurance evidence current for the compiler's freshness checks.
    const { proofOfReserves } = metadata;
    const { asset } = compileFixture({
      ...metadata,
      proofOfReserves: proofOfReserves?.latestReport ? {
        ...proofOfReserves, latestReport: { ...proofOfReserves.latestReport, periodEnd: evidenceDate, publishedAt: evidenceDate },
      } : proofOfReserves,
    }, { clockSec, chainSupplyByChain });
    const tokens = metadata.contracts!.filter(({ chain }) => chain === "solana");
    expect(tokens).toHaveLength(1);
    const token2022Upgrade = asset.controls.find(({ failureDomains }) =>
      failureDomains.some(({ key }) => key === "platform:solana-token-2022-program"),
    );
    expect(token2022Upgrade).toMatchObject({
      deploymentKey: `solana:${tokens[0]!.address}`, scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.0581,
    });
  });

  it("admits exact selected-reviewed deployment shares for local non-mint controls despite unrelated unresolved rows", () => {
    const proxyAdmin = (label: string, deploymentRefs: string[], extra: Partial<MintAuthorityControl> = {}) =>
      mintControl({ label, role: "proxy-admin", directMintAbility: "upgrade-only", authorityType: "eoa", deploymentRefs, ...extra });
    const metadata = mintMeta("fixture-partial-partition-mint-scope", {
      controls: [
        proxyAdmin("Arbitrum native upgrade admin", [ARBITRUM_ROUTE]),
        proxyAdmin("Base ambiguous-chain upgrade admin", [BASE_ROUTE], { chain: "base", address: addr("b") }),
        proxyAdmin("Cross-deployment partial upgrade admin", [ARBITRUM_ROUTE, BASE_ROUTE], { address: addr("c") }),
        mintControl({ label: "Arbitrum durable native minter", address: addr("d"), deploymentRefs: [ARBITRUM_ROUTE] }),
      ],
    }, [
      route(ETHEREUM_ROUTE), route(ARBITRUM_ROUTE), route(BASE_ROUTE),
      representationRoute(`base:${addr("4")}`),
      representationRoute(`polygon:${addr("5")}`, { reviewDisposition: "unresolved" }),
    ]);
    const { asset } = compileFixture(metadata, {
      chainSupplyByChain: {
        ethereum: flatSupply(70_000_000), arbitrum: flatSupply(5_000_000), base: flatSupply(5_000_000),
        polygon: flatSupply(5_000_000), optimism: flatSupply(15_000_000),
      },
    });
    const byAuthority = (key: string) => asset.controls.find((c) => c.controlKey.startsWith("mint-meta:") && c.authority?.authorityKey === key)!;
    expect(byAuthority(`arbitrum:${addr("a")}`)).toMatchObject({
      deploymentKey: ARBITRUM_ROUTE, scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.05,
    });
    for (const key of [`base:${addr("b")}`, `arbitrum:${addr("c")}`, `arbitrum:${addr("d")}`]) {
      expect(byAuthority(key)).toMatchObject({ deploymentKey: `asset:${metadata.id}`, ...GLOBAL_SCOPE });
    }
    const evaluated = evaluateOwnReview(asset);
    expect(evaluated.reasons.map((r) => r.code)).toContain("runtime-bridge-materiality-unavailable");
    expect(asset.supply.unknownRouteSupplyShare).toBeCloseTo(0.2, 6);
    expect(asset.supply.unreviewedRouteSupplyShare).toBeCloseTo(0.05, 6);
  });

  it.each([
    ["upper-bound", 95, 1, 0, 0],
    ["selected-unresolved", 95, 0.95, 0, 0.05],
    ["unmatched", 95, 0.95, 0.05, 0],
    ["same-chain-ambiguous", 85, 0.9, 0.1, 0],
    ["unreconciled-total", 80, 0.85, 0, 0],
    ["unreconciled-bucket", 95, 0.9, 0.1, 0],
    ["duplicate-deployment", 90, 1, 0, 0],
    ["unrecognized-chain", 95, 1, 0, 0],
    ["root-issuance-untyped-kind", 95, 1, 0, 0],
  ] as const)("keeps deployment-local control global and null-share on %s supply row", (fault, ethPct, selectedShare, unknownShare, unreviewedShare) => {
    const assetId = `fixture-mint-scope-fail-${fault}`;
    const targetRef = fault === "unrecognized-chain" ? `unknownchain:${addr("2")}` : ARBITRUM_ROUTE;
    const isRoot = fault === "root-issuance-untyped-kind";
    const metadata = mintMeta(assetId, { controls: [mintControl({
      role: isRoot ? "direct-minter" : "proxy-admin", directMintAbility: isRoot ? "direct" : "upgrade-only", deploymentRefs: [targetRef],
    })] });
    const ethRow = { deploymentRouteKey: ETHEREUM_ROUTE, supplyUsd: ethPct * 1_000_000, supplyShare: ethPct / 100, reviewState: "selected-reviewed" as const, reviewedRouteKind: "native" as const };
    const baseRow = { deploymentRouteKey: targetRef, supplyUsd: 5_000_000, supplyShare: 0.05, reviewState: "selected-reviewed" as const, ...(isRoot ? {} : { reviewedRouteKind: "native" as const }) };
    const extraRows: NonNullable<Parameters<typeof adaptMintReview>[3]>["selectedBridgeRoutes"] =
      fault === "upper-bound" ? [{ ...baseRow, evidenceKind: "upper-bound" }]
      : fault === "selected-unresolved" || fault === "unmatched" ? [{ deploymentRouteKey: targetRef, supplyUsd: 5_000_000, supplyShare: 0.05, reviewState: fault }]
      : fault === "same-chain-ambiguous" ? [baseRow, { deploymentRouteKey: `ambiguous-chain:${assetId}:arbitrum`, supplyUsd: 10_000_000, supplyShare: 0.1, reviewState: "unmatched" }]
      : fault === "duplicate-deployment" ? [baseRow, baseRow]
      : [baseRow];
    const adapted = adaptMintReview(
      metadata, new Map([[assetId, metadata]]),
      { source: "none", baseSource: "none", dependencyFromLive: false, mappedLiveReserveWeight: null, fallbackReason: null, edges: [], diagnostics: { graphState: "valid", issueCodes: [], sccMemberAssetIds: [] } },
      { selectedBridgeRoutes: [ethRow, ...extraRows], selectedRouteSupplyShare: selectedShare, unknownRouteSupplyShare: unknownShare, unreviewedRouteSupplyShare: unreviewedShare, failureDomains: [] },
      new ReviewEvidenceBuilder(assetId, 10_000), 10_000,
    );
    expect(adapted.controls).toHaveLength(1);
    expect(adapted.controls[0]).toMatchObject({ deploymentKey: `asset:${assetId}`, ...GLOBAL_SCOPE });
  });

  it("fails closed on disagreement between structured bridge cap bounds while matching bounds stay bounded", () => {
    const metadata = baseBridgeMeta("fixture-matching-bridge-caps",
      bridgeControl({ id: "bounded-bridge-cap-a", canRaiseCap: false }),
      bridgeControl({ id: "bounded-bridge-cap-b", canRaiseCap: false }),
    );
    const [matchingBridge] = controlsFor(compileFixture(metadata).asset, metadata.id, "bridge");

    expect(matchingBridge).toMatchObject({
      capSemantics: { kind: "bounded", bound: { amount: 1, unit: "supply-fraction" } },
    });

    // Authored bounds always match. Drive disagreement directly through the merge.
    const mergeCaps = (second: number) => mergedBridgeCapSemantics([
      overlayEntry("bounded-bridge-cap-a", boundedBridgeCap(1)),
      overlayEntry("bounded-bridge-cap-b", boundedBridgeCap(second)),
    ]);
    expect(mergeCaps(2)).toEqual({ kind: "unbounded", bound: null });
    expect(mergeCaps(1)).toEqual({ kind: "bounded", bound: { amount: 1, unit: "supply-fraction" } });
  });


  it.each(["deployment", "representation-group"] as const)(
    "does not infer an incident disposition from multiple reviewed %s contributors",
    (aggregation) => {
      const representationId = "fixture-incident-aggregation";
      const routeIds = aggregation === "deployment" ? [BASE_ROUTE, BASE_ROUTE] : [BASE_ROUTE, ARBITRUM_ROUTE];
      const routes = [...new Set(routeIds)].map((id) => representationRoute(id, {
        ...(aggregation === "representation-group"
          ? { representationId, issuanceModel: "wrapped-representation" as const } : {}),
      }));
      const metadata = bridgeMeta("fixture-incident-aggregation", routes, {
        controls: routeIds.map((id, index) => ({ ...safe(`reviewed-contributor-${index}`, id, 2, 3), canRaiseCap: true })),
      });
      const result = adaptBridgeFixture(metadata, aggregation === "representation-group"
        ? representationSupplyReview(metadata.id, representationId) : null);
      expect(result.controls).toHaveLength(1);
      expect(result.controls[0]).toMatchObject({
        authority: { model: "multisig", threshold: { required: 2, total: 3 } },
        capabilities: ["bridge-mint"],
        capSemantics: { kind: aggregation === "deployment" ? "raiseable" : "unbounded" },
        claimImpairment: aggregation === "deployment" ? "bounded" : "unbounded",
        economicLossScope: "deployment",
        incidentState: "unknown",
      });
    },
  );
  it.each([false, true])("requires independent scoped incident evidence for reviewed bridge controls (structured: %s)", (structured) => {
    const clockSec = Date.parse("2026-10-07T14:00:00Z") / 1_000;
    const metadata = bridgeMeta("fixture-bridge-incident", [representationRoute(BASE_ROUTE, OBSERVED)], {
      reviewedAt: "2026-10-01", ...(structured ? { controls: [bridgeControl()] } : {}),
    });
    const negative = negativeBridgeReview(metadata.id, BASE_ROUTE, clockSec, {
      reviewId: "fixture-bridge-negative", reviewedAt: "2026-10-07T14:00:00Z", reviewer: "Fixture reviewer",
      finding: "Exact rail has no incident notice in the window.", excerpt: "No matching incident found.",
    });
    const reviewMock = vi.spyOn(incidentAdapters, "getSafetyScoreV9NegativeIncidentReviews");
    try {
      for (const reviews of [[], [{ ...negative, scope: {
        kind: "deployment" as const, deploymentKey: ETHEREUM_ROUTE, controlKinds: ["bridge" as const],
      } }]]) {
        reviewMock.mockReturnValue({ reviews: reviews.map(projectNegativeIncidentReview), unreadableProviders: new Map() });
        const { asset, bridge } = compileBridge(metadata, { clockSec });
        expect(bridge.incidentState).toBe("unknown");
        expect(bridge.factorStatuses?.incidentState?.observationState).not.toBe("known");
        expect(asset.gaps.map((gap) => gap.gapId)).toContain(`${metadata.id}:gap:control:${bridge.controlKey}:incidentState`);
      }
      reviewMock.mockReturnValue({ reviews: [projectNegativeIncidentReview(negative)], unreadableProviders: new Map() });
      const { asset, bridge } = compileBridge(metadata, { clockSec });
      expect(bridge.incidentState).toBe("none");
      expect(bridge.factorStatuses?.incidentState).toBeUndefined();
      expect(asset.gaps.map((gap) => gap.gapId)).not.toContain(`${metadata.id}:gap:control:${bridge.controlKey}:incidentState`);
    } finally {
      reviewMock.mockRestore();
    }
  });

  it.each(["active", "mitigated", "resolved"] as const)("compiles a %s exact-control bridge incident without inventing share-weighted loss", (status) => {
    const clockSec = Date.parse("2026-10-07T14:00:00Z") / 1_000;
    const metadata = bridgeMeta("fixture-shareless-control-incident", [
      representationRoute(BASE_ROUTE, OBSERVED),
      representationRoute(ETHEREUM_ROUTE, OBSERVED),
    ], {
      reviewedAt: "2026-10-01",
      controls: [bridgeControl(), bridgeControl({ id: "sibling-control", routeRefs: [ETHEREUM_ROUTE] })],
    });
    const options = { clockSec, chainSupplyByChain: {} };
    const before = compileFixture(metadata, options).asset;
    const target = before.controls.find((control) => control.deploymentKey === BASE_ROUTE)!;
    const sibling = before.controls.find((control) => control.deploymentKey === ETHEREUM_ROUTE)!;
    expect(target.materialSupplyShare).toBeNull();
    const incidentMock = mockBridgeIncident(metadata.id, target.controlKey, clockSec, status);
    try {
      const { compiled, asset } = compileFixture(metadata, options);
      expect(asset.controls.find((control) => control.controlKey === target.controlKey)).toMatchObject({
        incidentState: status === "active" ? "active" : "resolved", materialSupplyShare: null,
      });
      expect(asset.controls.find((control) => control.controlKey === sibling.controlKey)!.incidentState).toBe("unknown");
      expect(asset.economicControlReview.mint.latestResolvedIncidentAtSec).toEqual(before.economicControlReview.mint.latestResolvedIncidentAtSec);
      expect(asset.gaps.map((gap) => gap.gapId)).not.toContain(`${metadata.id}:gap:control:${target.controlKey}:incidentState`);
      expect(asset.gaps.map((gap) => gap.gapId)).toContain(`${metadata.id}:gap:control:${sibling.controlKey}:incidentState`);
      const evaluated = evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!;
      expect(evaluated.control.reasons.map((reason) => reason.code)).toContain("runtime-bridge-materiality-unavailable");
      expect(evaluated.control.structuralFailures.filter((failure) => failure.controlKeys.includes(target.controlKey))
        .every((failure) => failure.materialSharePct === null)).toBe(true);
      expect(evaluated.trace.deploymentAdjustments).toEqual([]);
    } finally {
      incidentMock.mockRestore();
    }
  });

  it("quarantines shadowed representation bridge-mint with route and control attribution", () => {
    const metadata = baseBridgeMeta("fixture-shadowed-bridge-mint",
      bridgeControl({ id: "admin-only-shadow", capabilities: ["admin"] }),
    );
    const message = expectOwnershipQuarantine(metadata);
    expect(message).toContain("representation-route-without-bridge-mint");
    expect(message).toContain(metadata.id);
    expect(message).toContain(BASE_ROUTE);
    expect(message).toContain("admin-only-shadow");
  });

  it("rejects a structured bridge control that references an unknown route", () => {
    const unknownRoute = `base:${addr("4")}`;
    const metadata = baseBridgeMeta("fixture-unknown-bridge-route",
      bridgeControl({ id: "unknown-route-control", routeRefs: [unknownRoute] }),
    );

    expect(() => adaptBridgeFixture(metadata, null)).toThrow(
      `Safety Score v9 bridge control unknown-route-control for fixture-unknown-bridge-route references unknown route ${unknownRoute}`,
    );
  });

  it("synthesizes an unknown bridge authority when covering overlays have no authority", () => {
    // Only a direct merge reaches the unattributed fallback. It must give an explicitly
    // unknown authority keyed to the route, never one that reads as safe.
    expect(mergedBridgeAuthority([], BASE_ROUTE)).toEqual({
      authorityKey: `bridge-route:${BASE_ROUTE}`,
      model: "unknown",
      threshold: null,
    });
  });
  it("selects the weaker effective signature requirement when a weighted bridge quorum joins a uniform multisig", () => {
    const weighted = overlayEntry("weighted", { kind: "not-applicable", bound: null });
    weighted.overlay.authority = {
      authorityKey: "weighted-controller", model: "multisig", threshold: null,
      weightedQuorum: weightedQuorum([1, 1, 1], 2),
    };
    const uniform = overlayEntry("uniform", { kind: "not-applicable", bound: null });
    uniform.overlay.authority = {
      authorityKey: "uniform-controller", model: "multisig", threshold: { required: 3, total: 5 },
    };
    expect(mergedBridgeAuthority([weighted, uniform], BASE_ROUTE)).toEqual(weighted.overlay.authority);
    expect(mergedBridgeAuthority([uniform, weighted], BASE_ROUTE)).toEqual(weighted.overlay.authority);
  });

  it("uses complete bridge execution paths instead of coarse upgrade claims and preserves the unavoidable delay", () => {
    const scope = bridgeExecutionScope(BASE_ROUTE);
    scope.paths[0]!.unavoidableDelaySec = 3_600;
    const metadata = bridgeMeta("alpha", [representationRoute(BASE_ROUTE, OBSERVED)], {
      reviewedAt: "2026-10-01",
      controls: [bridgeControl({
        controllerChain: "ethereum", controllerAddress: addr("1"),
        capabilities: ["bridge-mint", "upgrade"], executionScope: scope, timelockDelaySec: 0,
      })],
    });
    const adapted = adaptBridgeFixture(metadata, null, undefined, SCOPE_CLOCK);
    expect(adapted.controls).toEqual([expect.objectContaining({
      deploymentKey: BASE_ROUTE,
      capabilities: ["bridge-mint"],
      capSemantics: { kind: "bounded", bound: { amount: 1, unit: "supply-fraction" } },
      claimImpairment: "bounded",
      delaySec: 3_600,
      executionScopeComplete: true,
    })]);
  });

  it.each(["missing", "stale"] as const)(
    "does not certify a multichain bridge inventory with %s review evidence",
    (state) => {
      const metadata = meta("alpha", state === "missing" ? {} : {
        bridgeRouteRisk: bridgeProfile([representationRoute(BASE_ROUTE)], { controls: [] }),
      });
      const adapted = adaptBridgeFixture(
        metadata, null, { ethereum: { current: 80 }, base: { current: 20 } }, SCOPE_CLOCK,
      );
      expect(adapted.review.status).toMatchObject({
        applicability: { state: "required" }, observationState: state,
      });
      expect(adapted.review.routes).toEqual([]);
      expect(adapted.controls).toEqual([]);
    },
  );

  describe("AUTHORITY-LADDER 9.46: the external validator-quorum rung", () => {
    const dvnControl = (routeRefs: readonly string[]) =>
      bridgeControl({
        id: "fixture-dvn-validation-domain",
        label: "Fixture LayerZero DVN validation domain",
        routeRefs: [...routeRefs],
        capabilities: ["validator"],
        controllerChain: undefined,
        controllerAddress: undefined,
        authorityType: "validator-quorum",
        failureDomainKeys: ["protocol:layerzero-v2", "protocol:layerzero-dvns"],
      });

    const mergedAuthorityFor = (covering: BridgeRouteControl) => {
      const metadata = baseBridgeMeta("fixture-validator-quorum-merge", covering, dvnControl([BASE_ROUTE]));
      const adapted = adaptBridgeFixture(metadata, null);
      return adapted.controls.find((control) => control.deploymentKey === BASE_ROUTE)?.authority;
    };

    it("compiles a validator-capability-only control as a known validator-quorum authority", () => {
      const metadata = baseBridgeMeta("fixture-validator-quorum-known",
        bridgeControl({ id: "fixture-route-minter", canRaiseCap: true }),
        dvnControl([BASE_ROUTE]),
      );
      const { asset } = compileFixtureWithScopedBridgeIncidentReview(metadata);
      const [bridge] = controlsFor(asset, metadata.id, "bridge");

      expect(bridge).toMatchObject({ authority: { model: "validator-quorum" }, status: { observationState: "known" } });
      expect(asset.gaps.map((gap) => gap.reasonCode)).not.toContain("unresolved-control-identity");
    });

    it("HARD RULE: a validator quorum never merges above a named multisig", () => {
      // The weakest authority wins. The DVN is weaker than a named Safe or backend, but stronger than a single key.
      for (const [covering, model] of [
        [bridgeControl({ id: "fixture-route-safe", authorityType: "safe", threshold: 3, signerCount: 5 }), "validator-quorum"],
        [bridgeControl({ id: "fixture-route-backend", authorityType: "issuer-backend" }), "validator-quorum"],
        [bridgeControl({
          id: "fixture-route-eoa", authorityType: "eoa", controllerAddress: addr("c"),
        }), "eoa"],
      ] as const) {
        expect(mergedAuthorityFor(covering)).toMatchObject({ model });
      }
    });

    it("no longer drops authored bridge and custodian authority types to unknown", () => {
      const modelFor = (authorityType: BridgeRouteControl["authorityType"]) => {
        const metadata = baseBridgeMeta(`fixture-authority-${authorityType}`,
          bridgeControl({ id: "fixture-typed-control", authorityType }),
        );
        return adaptBridgeFixture(metadata, null).controls.find(
          (control) => control.deploymentKey === BASE_ROUTE,
        )?.authority?.model;
      };

      expect(modelFor("bridge")).toBe("contract");
      expect(modelFor("custodian")).toBe("issuer-backend");
      expect(modelFor("unknown")).toBe("unknown");
    });
  });

  it("preserves a wrapped lock-mint group while an unreviewed member keeps its authority unknown", () => {
    const representationId = "fixture-wrapped-representation";
    function adaptWrapped(id: string, reviewDisposition: BridgeRouteDeployment["reviewDisposition"]) {
      const member = representationRoute(BASE_ROUTE, { representationId, issuanceModel: "wrapped-representation", reviewDisposition });
      const metadata = bridgeMeta(id, [member]);
      return adaptBridgeFixture(metadata, representationSupplyReview(id, representationId));
    }
    const acceptedId = "fixture-accepted-representation-group";
    const groupRouteKey = v9RepresentationGroupRouteKey(acceptedId, representationId);
    const accepting = adaptWrapped(acceptedId, "reviewed");

    expect(accepting.controls).toContainEqual(
      expect.objectContaining({
        controlKey: expect.stringMatching(/^bridge-group:/),
        deploymentKey: groupRouteKey,
        capabilities: ["bridge-mint"],
      }),
    );

    const rejecting = adaptWrapped("fixture-rejected-representation-group", "unresolved");

    expect(rejecting.controls).toHaveLength(1);
    expect(rejecting.controls[0]).toMatchObject({
      controlKey: expect.stringMatching(/^bridge-group:/),
      authority: { model: "unknown", threshold: null },
      capSemantics: { kind: "unknown" },
      incidentState: "unknown",
    });
  });

  describe("loss-preserving representation-group authorities", () => {
    const representationId = "fixture-authority-group";
    function groupFixture(
      controls: BridgeRouteControl[],
      routeOverrides: Partial<BridgeRouteDeployment>[] = [{}, {}],
    ) {
      const routes = [BASE_ROUTE, ARBITRUM_ROUTE].slice(0, routeOverrides.length).map((id, index) =>
        representationRoute(id, {
          representationId, issuanceModel: "wrapped-representation",
          failureDomainKeys: [`contract:${id}`], ...routeOverrides[index],
        }));
      const metadata = bridgeMeta("fixture-group-authorities", routes, { controls });
      const supply = representationSupplyReview(metadata.id, representationId);
      supply.failureDomains = [{ kind: "bridge-route", key: `contract:${ETHEREUM_ROUTE}` }];
      return { metadata, result: adaptBridgeFixture(metadata, supply) };
    }

    it("retains the weakest heterogeneous signing member and all destination failure domains", () => {
      const { result } = groupFixture([safe("strong", BASE_ROUTE, 3, 5), safe("weak", ARBITRUM_ROUTE, 1, 2)]);
      expect(result.controls).toHaveLength(1);
      expect(result.controls[0]).toMatchObject({
        authority: { authorityKey: ARBITRUM_ROUTE, model: "multisig", threshold: { required: 1, total: 2 } },
        materialSupplyShare: 1, keyCustody: "unknown",
        failureDomains: expect.arrayContaining([
          { kind: "bridge-route", key: `contract:${BASE_ROUTE}` },
          { kind: "bridge-route", key: `contract:${ARBITRUM_ROUTE}` },
          { kind: "bridge-route", key: `contract:${ETHEREUM_ROUTE}` },
        ]),
      });
      expect(result.review.routes).toEqual([{ controlKey: result.controls[0]!.controlKey, tier: "external-lock-mint" }]);
    });

    it("uses minimum signatures rather than the lowest threshold ratio, independent of member order", () => {
      const strong = safe("strong", BASE_ROUTE, 3, 5);
      const weak = safe("weak", ARBITRUM_ROUTE, 2, 2);
      for (const controls of [[strong, weak], [weak, strong]]) {
        expect(groupFixture(controls).result.controls[0]?.authority).toEqual({
          authorityKey: ARBITRUM_ROUTE, model: "multisig", threshold: { required: 2, total: 2 },
        });
      }
    });

    it("retains a weaker upgrade key and proven modules even when the mint quorum is stronger", () => {
      const upgrade = bridgeControl({
        id: "upgrade-key", authorityType: "eoa",
        capabilities: ["upgrade"], controllerAddress: addr("c"),
        modulesOrGuardsStatus: "present",
      });
      const { result } = groupFixture([safe("strong", BASE_ROUTE, 3, 5), safe("sibling", ARBITRUM_ROUTE, 3, 5), upgrade]);
      expect(result.controls[0]).toMatchObject({
        authority: { model: "eoa", authorityKey: `base:${addr("c")}` },
        capabilities: ["bridge-mint", "upgrade"], modulesOrGuards: "present", keyCustody: "unknown",
      });
    });

    it("pools the shortest reviewed delay without granting a sibling's execution certificate to the group", () => {
      const scoped = safe("scoped", BASE_ROUTE, 3, 5);
      scoped.executionScope = reviewedScope({
        controllerDeployment: BASE_ROUTE, reviewedAt: "1970-01-01", observedAt: "1970-01-01",
      });
      scoped.executionScope.paths[0]!.capabilities = ["bridge-mint"];
      scoped.executionScope.paths[0]!.unavoidableDelaySec = 172800;
      const sibling = safe("unscoped", ARBITRUM_ROUTE, 2, 3);
      sibling.timelockDelaySec = 3600;
      sibling.modulesOrGuardsStatus = "present";
      const { result } = groupFixture([scoped, sibling]);
      expect(result.controls[0]).toMatchObject({
        authority: { authorityKey: ARBITRUM_ROUTE },
        delaySec: 3600, modulesOrGuards: "present", executionScopeComplete: false,
        moduleImpact: "unresolved",
        executionScopeContributors: [
          { authorityKey: BASE_ROUTE, scope: scoped.executionScope },
          { authorityKey: ARBITRUM_ROUTE },
        ],
      });
      expect(result.controls[0]!.executionScopeContributors![1]).not.toHaveProperty("scope");
      expect(result.controls[0]!.scopeDiagnostics).toContain("execution-scope-unreviewed");
    });

    it.each([
      { riskTier: "canonical-rollup-bridge" as const },
      { routeClass: "native" as const },
      { issuanceModel: "bridge-representation" as const },
      { semantics: "burn-mint" as const },
    ])("does not pool an incompatible representation member %j", (overrides) => {
      const { result } = groupFixture(
        [safe("first", BASE_ROUTE, 3, 5), safe("second", ARBITRUM_ROUTE, 3, 5)],
        [{}, overrides],
      );
      expect(result.controls.some((control) => control.controlKey.startsWith("bridge-group:"))).toBe(false);
      expect(result.controls.map((control) => control.deploymentKey).sort()).toEqual([ARBITRUM_ROUTE, BASE_ROUTE]);
      expect(result.controls.every((control) => control.authority?.model === "multisig")).toBe(true);
    });

    it.each(["missing", "unknown", "threshold-unreviewed", "stale", "unreviewed", "upgrade-unknown"] as const)(
      "keeps the group unknown for a %s member instead of substituting the common adapter",
      (condition) => {
        const sibling = safe("sibling", ARBITRUM_ROUTE, 3, 5);
        if (condition === "unknown") sibling.authorityType = "unknown";
        if (condition === "threshold-unreviewed") { delete sibling.threshold; delete sibling.signerCount; }
        if (condition === "stale") sibling.observedAt = "1970-01-01";
        const controls = [safe("strong", BASE_ROUTE, 3, 5), ...(condition === "missing" ? [] : [sibling])];
        if (condition === "upgrade-unknown") controls.push(bridgeControl({
          id: "unknown-upgrade", routeRefs: [ARBITRUM_ROUTE], capabilities: ["upgrade"], authorityType: "unknown",
        }));
        const { metadata, result } = groupFixture(controls, [{}, condition === "unreviewed" ? { reviewDisposition: "unresolved" } : {}]);
        const adapted = condition === "stale"
          ? adaptBridgeFixture({
            ...metadata,
            bridgeRouteRisk: { ...metadata.bridgeRouteRisk!, reviewedAt: "2026-10-01",
              routes: metadata.bridgeRouteRisk!.routes!.map((member) => ({ ...member, observedAt: "2026-10-01" })),
              controls: controls.map((control) => ({ ...control, observedAt: control.id === "sibling" ? "1970-01-01" : "2026-10-01" })),
            },
          }, representationSupplyReview(metadata.id, representationId), undefined, Date.parse("2026-10-05T12:00:00Z") / 1_000)
          : result;
        expect(adapted.controls).toHaveLength(1);
        expect(adapted.controls[0]?.authority).toEqual({
          authorityKey: `bridge-route:${v9RepresentationGroupRouteKey(metadata.id, representationId)}`,
          model: "unknown", threshold: null,
        });
      },
    );

    it("leaves a single researched member authority unchanged", () => {
      const { metadata, result } = groupFixture([safe("only", BASE_ROUTE, 3, 5)], [{}]);
      const standalone = adaptBridgeFixture(metadata, null).controls[0];
      expect(result.controls[0]?.authority).toEqual(standalone?.authority);
      expect(result.controls[0]?.authority).toMatchObject({ model: "multisig", threshold: { required: 3, total: 5 } });
    });
  });

  it("keeps a shared Safe identity-linked while separating native mint from bridge capabilities", () => {
    const sharedAddress = addr("c");
    const safe = { authorityType: "safe" as const, threshold: 2, signerCount: 3 };
    const metadata = meta("fixture-shared-safe", {
      mintAuthority: mintProfile({
        controls: [mintControl({
          ...safe, address: sharedAddress, directMintAbility: "cap-limited", deploymentRefs: [ARBITRUM_ROUTE],
        })],
      }),
      bridgeRouteRisk: bridgeProfile([route(ARBITRUM_ROUTE)], {
        controls: [bridgeControl({
          ...safe, id: "shared-safe-transfer-rail", routeRefs: [ARBITRUM_ROUTE],
          controllerChain: "arbitrum", controllerAddress: sharedAddress, capabilities: ["bridge-mint", "peer-config"],
        })],
      }),
    });
    const { asset } = compileFixture(metadata);
    const mint = controlsFor(asset, metadata.id, "mint")[0]!;
    const bridge = controlsFor(asset, metadata.id, "bridge")[0]!;

    expect(mint.authority).toMatchObject({
      authorityKey: `arbitrum:${sharedAddress}`,
      model: "multisig",
      threshold: { required: 2, total: 3 },
    });
    expect(bridge.authority).toEqual(mint.authority);
    expect(mint.capabilities).toEqual(["mint"]);
    expect(bridge.capabilities).toContain("bridge-mint");
    expect(mint.controlKey).not.toBe(bridge.controlKey);
  });

  it("compiles a reviewed inherited wrapper with no local issuance fail-closed", () => {
    const routes = [representationRoute(ETHEREUM_ROUTE), representationRoute(BASE_ROUTE)];
    const metadata = mintMeta("fixture-inherited-wrapper", {
      mintPath: "wrapped-or-variant-inherited",
      inheritedFrom: "parent-fixture",
      controls: [],
      review: {
        ...EPOCH_REVIEW,
        evidence: "The wrapper has no local canonical issuance and inherits issuance from its reviewed parent asset.",
        noLocalIssuance: {
          kind: "inherited-parent-issuance",
          ...EPOCH_REVIEW,
          rationale: "The wrapper creates no local canonical liabilities; issuance is inherited from the parent.",
        },
      },
    }, routes);
    const { asset } = compileFixture(metadata);

    expect(asset.economicControlReview.mint).toMatchObject({
      status: { observationState: "bounded-unknown" },
      controlKey: null,
    });
    expect(asset.controls.filter((control) => control.capabilities.includes("bridge-mint"))).not.toHaveLength(0);
  });

  it.each([
    { label: "missing structured controls", controls: undefined, reviewedAt: "1970-01-01", clockSec: 10_000 },
    { label: "stale structured controls", controls: [bridgeControl({ observedAt: "2020-01-01" })],
      reviewedAt: "2020-01-01", clockSec: Date.parse("2026-08-17T00:00:00.000Z") / 1_000 },
  ])("keeps a conservative route-derived bridge control when bridge facts are $label", ({ controls, reviewedAt, clockSec }) => {
    const metadata = bridgeMeta(`fixture-bridge-fallback-${reviewedAt}`, [representationRoute(BASE_ROUTE)], { controls, reviewedAt });
    const { asset } = compileFixture(metadata, { clockSec });
    const [bridge] = controlsFor(asset, metadata.id, "bridge");

    if (controls === undefined) {
      expect(bridge).toMatchObject({ deploymentKey: BASE_ROUTE, capabilities: ["bridge-mint"] });
      expect(asset.economicControlReview.bridge.status.observationState).toBe("known");
    } else {
      // A stale profile drops non-incident controls and triggers the lapsed floor.
      expect(bridge).toBeUndefined();
      expect(asset.economicControlReview.bridge).toMatchObject({ status: { observationState: "stale" }, lapsedReview: true });
    }
  });

  function unresolvedQuestion(metadata: V9ExtensionRegistryMeta, kind: "bridge" | "mint", stale?: boolean) {
    const { asset } = compileFixture(metadata, { clockSec: stale ? 91 * 86_400 : 10_000 });
    const unresolved = controlsFor(asset, metadata.id, kind).filter((control) => control.status.observationState !== "known");
    expect(unresolved).toHaveLength(1);
    return { asset, unresolved: unresolved[0]! };
  }

  it.each([
    { label: "id", controlRef: "fixture-bridge-control" },
    { label: "label", controlRef: "Fixture structured bridge controller" },
    { label: "controllerChain:controllerAddress", controlRef: `base:${addr("b")}` },
    { label: "expired question", controlRef: "fixture-bridge-control", stale: true },
    { label: "unnamed unresolved sibling", controlRef: "fixture-bridge-control", sibling: true },
  ])("binds bridge scoped questions via $label without softening unnamed siblings", ({ controlRef, stale, sibling }) => {
    const metadata = bridgeMeta("fixture-bridge-scoped-question", [route(ARBITRUM_ROUTE), representationRoute(BASE_ROUTE)], {
      controls: [bridgeControl({ authorityType: "unknown" }), ...(sibling ? [bridgeControl({
        id: "fixture-bridge-control-sibling", label: "Fixture sibling bridge controller",
        authorityType: "unknown", controllerAddress: addr("c"),
      })] : [])],
      scopedQuestions: [{ controlRef, question: "Which entity operates the fixture bridge controller?",
        ...EPOCH_REVIEW }],
    });
    const { asset, unresolved } = unresolvedQuestion(metadata, "bridge", stale);
    expect(unresolved.scopedQuestionFresh === true).toBe(!stale && !sibling);
    const gap = asset.gaps.find((row) => row.gapId === unresolved.status.gapIds[0]);
    expect(gap?.reasonCode).toBe(stale || sibling ? "unresolved-control-identity" : "scoped-control-question");
  });

  const subjects = [undefined, "authority-semantics", "execution-scope", "key-custody-independence"] as const;
  it.each([true, false].flatMap((accessOnly) => subjects.map((subject) => ({ subject, accessOnly }))))(
    "retains $subject questions on resolved bridge semantics (accessOnly=$accessOnly)", ({ subject, accessOnly }) => {
      const metadata = meta("fixture-resolved-bridge-question", {
        bridgeRouteRisk: BridgeRouteRiskProfileSchema.parse(bridgeProfile([accessOnly ? route(BASE_ROUTE) : representationRoute(BASE_ROUTE)], {
          controls: [bridgeControl({ capabilities: accessOnly ? ["pause"] : ["bridge-mint"], canRaiseCap: true })],
          scopedQuestions: [{
            controlRef: "fixture-bridge-control", subject,
            question: "Can this exact authority redirect the underlying funds?",
            ...EPOCH_REVIEW,
          }],
        })),
      });
      const { extension, asset } = compileFixtureWithScopedBridgeIncidentReview(metadata);
      const control = asset.controls[0]!;
      const custodyOnly = subject === "key-custody-independence";
      expect(extension.assets[0]!.admissionQuarantine).toBeUndefined();
      expect(control.scopedQuestionFresh).toBe(true);
      expect(control.status.observationState).toBe(custodyOnly ? "known" : "bounded-unknown");
      expect(asset.controlStatus.observationState).toBe(custodyOnly ? "known" : "bounded-unknown");
      expect(control.economicLossScope).toBe(accessOnly ? "access-only" : "deployment");
      if (custodyOnly) {
        expect(control).toMatchObject({ keyCustody: "unknown", factorStatuses: { keyCustody: { observationState: "missing" } } });
        expect(asset.gaps.some((gap) => gap.reasonCode === "scoped-control-question")).toBe(false);
      } else {
        expect(asset.gaps).toContainEqual(expect.objectContaining({ reasonCode: "scoped-control-question" }));
      }
    },
  );

  it.each(["complete", "partial-adverse", "expired", "identity-mismatched"] as const)("applies %s closure precedence on merged bridge questions", (kind) => {
    const assetId = "fixture-bridge-question-closure";
    const controller = `base:${addr("b")}`;
    const scope = reviewedScope({
      controllerDeployment: controller, reviewedAt: "1970-01-01", observedAt: "1970-01-01",
      inventory: kind === "partial-adverse" ? "partial" : "complete",
      confidence: kind === "partial-adverse" ? "partial" : "verified",
      ...(kind === "expired" ? { expiresAt: "1970-01-01" } : {}),
    });
    if (kind === "identity-mismatched") {
      scope.observedState = { ...scope.observedState, runtimeIdentity: "runtime-other" };
    }
    Object.assign(scope.paths[0]!, {
      targetDeployment: BASE_ROUTE, capabilities: ["bridge-mint"],
      affectedLiabilityIds: [assetId], affectedDeployments: [BASE_ROUTE],
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    });
    const metadata = meta(assetId, {
      bridgeRouteRisk: BridgeRouteRiskProfileSchema.parse(bridgeProfile([representationRoute(BASE_ROUTE)], {
        controls: [bridgeControl({ executionScope: scope, canRaiseCap: true })],
        scopedQuestions: [{
          controlRef: "fixture-bridge-control", subject: "execution-scope",
          question: "Does any unenumerated residual path exist?",
          ...EPOCH_REVIEW,
        }],
      })),
    });
    const { extension, asset } = compileFixtureWithScopedBridgeIncidentReview(metadata, { clockSec: 2 * 86400 });
    const precedence = kind === "complete" || kind === "partial-adverse";
    expect(extension.assets[0]!.admissionQuarantine).toBeUndefined();
    expect(asset.controls[0]).toMatchObject({
      scopedQuestionFresh: true, incidentState: "none", status: { observationState: precedence ? "known" : "bounded-unknown" },
    });
    if (kind === "identity-mismatched") {
      const controlReview = extension.assets[0]!.controlReview;
      assert(controlReview?.state === "partially-reviewed-controls");
      expect(controlReview.controls[0]!.scopeDiagnostics).toContain("execution-identity-changed");
    }
    if (precedence) expect(asset.controls[0]).toMatchObject({
      capSemantics: { kind: "unbounded" }, claimImpairment: "unbounded",
    });
    expect(asset.controlStatus.observationState).toBe(precedence ? "known" : "bounded-unknown");
    expect(asset.gaps.some((gap) => gap.reasonCode === "scoped-control-question")).toBe(!precedence);
  });

  it("does not soften an unnamed unresolved bridge sibling with a resolved contributor's question", () => {
    const metadata = bridgeMeta("fixture-bridge-question-unnamed-sibling", [representationRoute(BASE_ROUTE)], {
      controls: [
        bridgeControl({ capabilities: ["pause"] }),
        bridgeControl({ id: "unnamed", authorityType: "unknown" }),
      ],
      scopedQuestions: [{
        controlRef: "fixture-bridge-control", question: "Can this authority redirect the funds?",
        ...EPOCH_REVIEW,
      }],
    });
    const asset = compileFixture(metadata).asset;
    expect(asset.controls[0]!.scopedQuestionFresh).not.toBe(true);
    expect(asset.controlStatus.observationState).toBe("bounded-unknown");
    expect(asset.gaps.some((gap) => gap.reasonCode === "scoped-control-question")).toBe(false);
  });

  it.each([
    ["reach", SCOPE_CLOCK], ["activation", SCOPE_CLOCK], ["economic-loss", SCOPE_CLOCK], ["reach", SCOPE_CLOCK + 30 * 86400],
  ] as const)("keeps partial unknown %s bounded without a redundant scoped question at %i", (unknownField, clockSec) => {
    const { metadata, profile, control: scoped } = scopedMintReach(true);
    profile.controls = [scoped];
    profile.economicCapSemantics = "bounded";
    profile.upgradeability = immutableMintLogic();
    delete profile.review.scopedQuestions;
    const path = scoped.executionScope!.paths[0]!;
    path.reach = unknownField === "reach" ? "unknown" : "root";
    path.activation = unknownField === "activation" ? "unknown" : "active";
    path.economicLossScope = unknownField === "economic-loss" ? "unknown" : "global-claim";
    path.affectedLiabilityIds = unknownField === "reach" ? [] : [metadata.id];
    const { asset } = compileFixture(metadata, { clockSec });
    const control = asset.controls[0]!;
    expect(control).toMatchObject({
      status: { observationState: "bounded-unknown" }, economicLossScope: "unknown",
      capSemantics: { kind: "bounded" }, claimImpairment: "bounded",
    });
    const result = evaluateOwnReview(asset);
    expect(mintPart(result)?.posture).toBe("unknown");
    expect(result.structuralFailures.some((failure) => failure.kind === "centralized-mint")).toBe(false);
    expect(result.reasons.map((reason) => reason.code)).toContain("unresolved-mint-authority");
  });

  const lapses = {
    current: {}, expired: { expiresAt: "2026-10-01" }, future: { reviewedAt: "2026-10-03" },
    changed: { observedState: { ...reviewedScope().pin, runtimeIdentity: "runtime-other" } },
  } as const;

  it.each([
    { claims: ["bounded", "unknown"], lapse: "current", expected: "unknown" },
    { claims: ["unbounded", "unknown"], lapse: "current", expected: "unbounded" },
    { claims: ["unknown", "unbounded"], lapse: "current", expected: "unbounded" },
    { claims: ["bounded", "unknown"], reach: "unknown", lapse: "current", expected: "bounded" },
    { claims: ["bounded", "unknown"], lapse: "expired", expected: "unknown" },
    { claims: ["unknown", "unbounded"], lapse: "expired", expected: "unbounded" },
    { claims: ["bounded", "unknown"], lapse: "changed", expected: "unknown" },
    { claims: ["bounded", "unbounded"], lapse: "future", expected: "unknown" },
    { claims: ["bounded", "bounded"], lapse: "future", expected: "bounded" },
  ] as const)("compiles partial $claims loss (reach $reach, lapse $lapse) as $expected", ({ claims, expected, reach, lapse }) => {
    const { metadata, profile, control } = scopedMintReach();
    const scope = Object.assign(control.executionScope!, lapses[lapse]);
    profile.controls = [{ ...control, directMintAbility: "parameter-only" }];
    delete profile.review.scopedQuestions;
    scope.paths = claims.map((claimImpairment, index) => ({
      ...scope.paths[0]!, id: `path-${index}`, capabilities: ["custody-transfer"], claimImpairment,
      capSemantics: { kind: "not-applicable", bound: null }, reach: claimImpairment === "unknown" && reach || "root",
      affectedLiabilityIds: claimImpairment === reach ? [] : [metadata.id],
    }));
    const compiled = compileFixture(metadata, scopeAt).asset.controls[0]!;
    expect(compiled).toMatchObject({
      claimImpairment: expected, status: { observationState: expected === "unknown" ? "bounded-unknown" : "known" },
    });
    expect(compiled.capabilities.includes("custody-transfer")).toBe(lapse !== "future");
  });

  it.each([
    { lapse: "current", claim: "unknown", expected: ["unknown", "raiseable"] },
    { lapse: "expired", claim: "unknown", expected: ["unknown", "raiseable"] },
    { lapse: "changed", claim: "unbounded", expected: ["unbounded", "raiseable"] },
    { lapse: "future", claim: "unbounded", expected: ["unknown", "bounded"] },
    // An unknown issuance cap joined to a known sibling already reads as unbounded.
    { lapse: "expired", claim: "bounded", cap: "unknown", expected: ["unbounded", "unbounded"] },
  ] as const)("keeps a $lapse bridge review's $claim loss on its own route through aggregation", ({ lapse, claim, expected, cap = "raiseable" }) => {
    const scope = Object.assign(bridgeExecutionScope(BASE_ROUTE), { inventory: "partial", confidence: "partial" }, lapses[lapse]);
    Object.assign(scope.paths[0]!, { claimImpairment: claim, capSemantics: { kind: cap, bound: null } });
    const { asset } = compileFixture(bridgeMeta("alpha", [representationRoute(BASE_ROUTE, OBSERVED), representationRoute(ARBITRUM_ROUTE, OBSERVED)], {
      reviewedAt: "2026-10-01",
      controls: [bridgeControl({
        routeRefs: [BASE_ROUTE, ARBITRUM_ROUTE], controllerChain: "ethereum", controllerAddress: addr("1"),
        capabilities: ["bridge-mint"], canRaiseCap: false, executionScope: scope,
      }), bridgeControl({ id: "sibling", routeRefs: [BASE_ROUTE], capabilities: ["pause"] })],
    }), scopeAt);
    const economics = (key: string) => {
      const control = controlsFor(asset, "alpha", "bridge").find((row) => row.deploymentKey === key)!;
      return [control.claimImpairment, control.capSemantics.kind];
    };
    expect(economics(BASE_ROUTE)).toEqual(expected);
    expect(economics(ARBITRUM_ROUTE)).toEqual(["bounded", lapse === "current" ? "raiseable" : "bounded"]);
  });

  function localMintReview({ metadata, profile, control }: ReturnType<typeof scopedMintReach>, ability: MintAuthorityControl["directMintAbility"], exhaustive = false) {
    profile.controls = [{ ...control, directMintAbility: ability, deploymentRefs: [ARBITRUM_ROUTE, BASE_ROUTE] }];
    profile.economicCapSemantics = "bounded";
    delete profile.review.scopedQuestions;
    const routes = exhaustive ? [ARBITRUM_ROUTE, BASE_ROUTE] : [ETHEREUM_ROUTE, ARBITRUM_ROUTE, BASE_ROUTE];
    metadata.bridgeRouteRisk = bridgeProfile(routes.map((id) => route(id, OBSERVED)), { reviewedAt: "2026-10-01" });
    return compileFixture(metadata, scopeAt).asset;
  }

  it.each([
    { ability: "parameter-only", capability: "custody-transfer", expected: { [ARBITRUM_ROUTE]: "unknown", [BASE_ROUTE]: "bounded" } },
    // The lapsed path adds a mint power, whose reviewed cap must not cover the upgrade.
    { ability: "upgrade-only", capability: "mint", expected: { "asset:fixture-scoped-mint-reach": "unbounded" } },
  ] as const)("keeps an expired local $capability hazard on its deployment for a $ability control", ({ ability, capability, expected }) => {
    const { metadata, profile, control } = scopedMintReach();
    const scope = Object.assign(control.executionScope!, lapses.expired);
    Object.assign(scope.paths[0]!, {
      capabilities: [capability], capSemantics: { kind: "not-applicable", bound: null }, claimImpairment: "unknown",
      reach: "deployment", affectedLiabilityIds: [metadata.id], affectedDeployments: [ARBITRUM_ROUTE],
    });
    const asset = localMintReview({ metadata, profile, control }, ability);
    const rows = controlsFor(asset, metadata.id, "mint");
    expect(Object.fromEntries(rows.map((row) => [row.deploymentKey, row.claimImpairment]))).toEqual(expected);
    if (ability === "parameter-only") {
      expect(rows.find(r => r.deploymentKey === BASE_ROUTE)?.capabilities).toEqual(["parameter-change"]);
    } else {
      expect(asset.economicControlReview.mint.controlKey).toBeNull();
    }
  });

  function localUpgrade(lapse: "current" | "expired" | "changed") {
    const f = scopedMintReach();
    const scope = Object.assign(f.control.executionScope!, lapses[lapse]);
    Object.assign(scope.paths[0]!, {
      capabilities: ["upgrade"], reach: "deployment", economicLossScope: "deployment",
      affectedLiabilityIds: [f.metadata.id], affectedDeployments: [ARBITRUM_ROUTE],
    });
    return f;
  }

  it.each([
    ["expired", false], ["changed", false], ["expired", true], ["changed", true],
  ] as const)("limits the %s upgrade risk to Arbitrum without granting upgrade credit (exhaustive %s)", (lapse, exhaustive) => {
    const f = localUpgrade(lapse);
    const asset = localMintReview(f, "parameter-only", exhaustive);
    const [arb, base] = controlsFor(asset, f.metadata.id, "mint");
    expect(arb?.materialSupplyShare).toBe(exhaustive ? 0.5 : 1 / 3);
    expect(base).toMatchObject({ deploymentKey: BASE_ROUTE, capabilities: ["parameter-change"], claimImpairment: "bounded" });
    expect(asset.economicControlReview.mint.upgrade.state).toBe("unknown");
    expect(evaluateOwnReview(asset).structuralFailures.filter(x => x.kind === "centralized-mint").flatMap(x => x.controlKeys)).toEqual([arb!.controlKey]);
  });

  it.each([lapses.future, { controllerDeployment: BASE_ROUTE }])("ignores unverified mint reach %j", change => {
    const f = scopedMintReach(true);
    const scope = Object.assign(f.control.executionScope!, change);
    scope.paths[0]!.claimImpairment = "none";
    const rows = controlsFor(localMintReview(f, "none"), f.metadata.id, "mint");
    expect(rows.map(r => [r.deploymentKey, r.economicLossScope, r.incidentState])).toEqual([
      [ARBITRUM_ROUTE, "access-only", "none"], [BASE_ROUTE, "access-only", "none"],
    ]);
  });

  it.each([lapses.future, { controllerDeployment: BASE_ROUTE }])("admits uncertain bridge loss beside a pause %j", change => {
    const scope = Object.assign(bridgeExecutionScope(BASE_ROUTE), change);
    scope.paths[0]!.claimImpairment = "unknown";
    const { bridge } = compileBridge(bridgeMeta("alpha", [route(BASE_ROUTE, OBSERVED)], {
      reviewedAt: "2026-10-01", controls: [bridgeControl({
        controllerChain: "ethereum", controllerAddress: addr("1"), capabilities: ["pause"], executionScope: scope,
      })],
    }), scopeAt);
    expect(bridge).toMatchObject({ capabilities: [], claimImpairment: "unknown" });
  });

  it.each(["current", "expired", "changed"] as const)("admits %s unresolved mint reach without granting access-only status", lapse => {
    const f = scopedMintReach(true);
    Object.assign(f.control.executionScope!, lapses[lapse]);
    expect(localMintReview(f, "none").controls).toContainEqual(expect.objectContaining({
      claimImpairment: "unknown", economicLossScope: "unknown", incidentState: "unknown",
    }));
  });

  it("keeps a proven freeze separate from unresolved mint reach", () => {
    const f = scopedMintReach(true);
    const [path] = reviewedScope().paths;
    f.control.executionScope!.paths.push({
      ...path!, id: "freeze", affectedLiabilityIds: [f.metadata.id], capabilities: ["freeze"],
      capSemantics: { kind: "not-applicable", bound: null }, claimImpairment: "none", economicLossScope: "access-only",
    });
    const rows = controlsFor(localMintReview(f, "none"), f.metadata.id, "mint");
    expect(rows.map(r => [r.capabilities, r.economicLossScope])).toEqual([[[], "unknown"], [["freeze"], "access-only"]]);
  });

  function expectBindingLoss(asset: ReturnType<typeof localMintReview>) {
    expect(evaluateOwnReview(asset).structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", binding: true }));
  }

  it.each(["current", "expired", "changed"] as const)("keeps a %s wider loss when local powers differ", lapse => {
    const f = localUpgrade(lapse);
    const { paths } = f.control.executionScope!;
    paths[0]!.affectedDeployments = [ETHEREUM_ROUTE];
    expectBindingLoss(localMintReview(f, "parameter-only"));
    Object.assign(paths[0]!, { affectedDeployments: [ARBITRUM_ROUTE], capabilities: ["parameter-change"], claimImpairment: "bounded" });
    expectBindingLoss(localMintReview(f, "upgrade-only", true));
    paths.push({ ...scopedMintReach().control.executionScope!.paths[0]!, id: "custody", capabilities: ["custody-transfer"] });
    expectBindingLoss(localMintReview(f, "parameter-only", true));
    expectBindingLoss(localMintReview(f, "parameter-only"));
  });

  it.each(["current", "expired", "changed"] as const)("keeps %s local and unknown mint exposures separate", lapse => {
    const f = localUpgrade(lapse);
    const scope = f.control.executionScope!;
    scope.paths.push({ ...scopedMintReach(true).control.executionScope!.paths[0]!, id: "uncertain-mint" });
    const asset = localMintReview(f, "parameter-only");
    const rows = controlsFor(asset, f.metadata.id, "mint");
    expect(rows.find(r => r.scope === "global")?.economicLossScope).toBe("unknown");
    expect(rows.filter(r => r.capabilities.includes("upgrade")).map(r => r.deploymentKey)).toEqual([ARBITRUM_ROUTE]);
    expect(evaluateOwnReview(asset).structuralFailures.some(x => x.kind === "centralized-mint")).toBe(true);
    expectBindingLoss(localMintReview(f, "direct"));
    expectBindingLoss(localMintReview(f, "cap-limited"));
  });

  it.each(["global-claim", "reserve-claim"] as const)("preserves an unbounded %s custody loss beside unresolved mint reach", economicLossScope => {
    const f = scopedMintReach();
    const scope = Object.assign(f.control.executionScope!, lapses.expired);
    Object.assign(scope.paths[0]!, { economicLossScope, capabilities: ["custody-transfer"], capSemantics: { kind: "not-applicable", bound: null } });
    scope.paths.push({ ...scopedMintReach(true).control.executionScope!.paths[0]!, id: "unknown-mint" });
    f.profile.controls = [f.control];
    f.profile.upgradeability = immutableMintLogic();
    f.profile.economicCapSemantics = "bounded";
    const result = evaluateOwnReview(compileFixture(f.metadata, scopeAt).asset);
    expect(mintPart(result)?.posture).toBe("unbounded-adverse");
    expect(result.structuralFailures.some(x => x.kind === "centralized-mint")).toBe(true);
  });

  it("keeps an investigated unknown mint reach bounded without erasing verified adverse mint power", () => {
    const { compiled, asset } = compileFixture(scopedMintReachMeta(), scopeAt);
    const control = asset.controls.find((row) => row.scopedQuestionFresh)!;
    expect(control).toMatchObject({
      status: { observationState: "bounded-unknown" },
      economicLossScope: "unknown", incidentState: "unknown",
      capSemantics: { kind: "unbounded" }, claimImpairment: "unbounded",
    });
    expect(asset.controlStatus.observationState).toBe("bounded-unknown");
    expect(asset.gaps.find((gap) => gap.gapId === control.status.gapIds[0])?.reasonCode).toBe("scoped-control-question");
    const result = evaluateOwnReview(asset);
    expect(result.reasons.map((reason) => reason.code)).toContain("scoped-control-question");
    expect(result.reasons.map((reason) => reason.code)).not.toContain("unresolved-control-identity");
    expect(evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!.scoreInput.pillars.control.evidenceLevel).toBe("limited");
  });

  it("does not soften a single authority's established unbounded mint path when unknown reach is added", () => {
    const { metadata, profile, control } = scopedMintReach();
    profile.controls = [control];
    profile.reconciliation = "none";
    profile.upgradeability = immutableMintLogic();
    const before = compileFixture(metadata, scopeAt).asset;
    const scope = control.executionScope!;
    scope.paths.push({
      ...scope.paths[0]!, id: "unresolved-mint-tail",
      reach: "unknown", economicLossScope: "unknown", affectedLiabilityIds: [],
    });
    const after = compileFixture(metadata, scopeAt).asset;
    expect(after.controls).toHaveLength(1);
    const beforeResult = evaluateOwnReview(before);
    const afterResult = evaluateOwnReview(after);
    expect(mintPart(afterResult)).toMatchObject({
      ...UNBOUNDED_MINT,
      controlKeys: [after.controls[0]!.controlKey],
    });
    expect(afterResult.components).toEqual(beforeResult.components);
    expect(afterResult.structuralFailures).toContainEqual(expect.objectContaining({
      kind: "centralized-mint", severity: "high", binding: true,
      controlKeys: [after.controls[0]!.controlKey],
    }));
    expect(afterResult.structuralFailures).toEqual(beforeResult.structuralFailures);
    expect(afterResult.score).toBe(beforeResult.score);
  });

  function compareMintQuestion(metadata: V9ExtensionRegistryMeta) {
    const { asset: after } = compileFixture(metadata, scopeAt);
    delete metadata.mintAuthority!.review.scopedQuestions;
    const { asset: before } = compileFixture(metadata, scopeAt);
    return { before, after };
  }

  it("does not add a charge for a custody-only question on a partial scope with verified reach", () => {
    const metadata = scopedMintReachMeta({ unknownReach: false });
    metadata.mintAuthority!.review.scopedQuestions![0]!.question = "Which custody provider protects this exact signer key?";
    const { before, after } = compareMintQuestion(metadata);
    expect(after.controlStatus.observationState).toBe("known");
    expect(after.controls.map((row) => row.status.observationState)).toEqual(["known", "known"]);
    const gaps = (asset: typeof before) => asset.gaps.map(({ reasonCode, path }) => ({ reasonCode, path }));
    expect(gaps(after)).toEqual(gaps(before));
    const beforeResult = evaluateOwnReview(before);
    const afterResult = evaluateOwnReview(after);
    expect(afterResult.score).toBe(beforeResult.score);
    expect(afterResult.reasons).toEqual(beforeResult.reasons);
  });

  it("leaves a complete closure-proven scope unchanged by a scoped question", () => {
    const metadata = scopedMintReachMeta({ complete: true, unknownReach: false });
    const { before, after } = compareMintQuestion(metadata);
    const semantics = (asset: typeof before) => asset.controls.map((row) => ({
      status: row.status.observationState, cap: row.capSemantics, claim: row.claimImpairment,
      loss: row.economicLossScope, incident: row.incidentState,
    }));
    expect(semantics(after)).toEqual(semantics(before));
    expect(after.controls.every((row) => row.status.observationState === "known")).toBe(true);
  });

  it("keeps verified sibling controls known beside a named unresolved mint reach", () => {
    const { asset } = compileFixture(scopedMintReachMeta(), scopeAt);
    const sibling = asset.controls.find((row) => !row.scopedQuestionFresh)!;
    expect(sibling).toMatchObject({
      status: { observationState: "known" }, economicLossScope: "global-claim",
      incidentState: "none", capSemantics: { kind: "unbounded" }, claimImpairment: "unbounded",
    });
  });

  it.each([
    { label: "address", chain: "solana", address: "mintauthority1solana", controlLabel: "Fixture Solana token authority" },
    { label: "non-addressable label", chain: "hedera", controlLabel: "Fixture Hedera supply key",
      evidence: "The Hedera supply key is a 2-of-5 multisig whose member attribution is unresolved." },
    { label: "expired address question", chain: "solana", address: "mintauthority1solana",
      controlLabel: "Fixture Solana token authority", stale: true },
  ])("binds mint scoped questions by $label with their original freshness", ({ chain, address, controlLabel, evidence, stale }) => {
    const controlRef = address ? `${chain}:${address}` : controlLabel;
    const metadata = mintMeta("fixture-scoped-question", {
      controls: [mintControl(), mintControl({ chain, address, label: controlLabel, authorityType: "unknown", evidence })],
      review: { ...mintProfile().review,
        evidence: "The fixture review identifies the native issuance authority on two chains.",
        scopedQuestions: [{ controlRef, question: "Which entities hold the token mint authority?",
          ...EPOCH_REVIEW }],
      },
    });
    const { asset, unresolved } = unresolvedQuestion(metadata, "mint", stale);
    expect(unresolved.scopedQuestionFresh === true).toBe(!stale);
    if (address) {
      const reason = stale ? "unresolved-control-identity" : "scoped-control-question";
      expect(asset.gaps.find((gap) => gap.gapId === unresolved.status.gapIds[0])?.reasonCode).toBe(reason);
      expect(asset.gaps.find((gap) => gap.gapId.endsWith(":gap:deployment-controls"))?.reasonCode).toBe(reason);
    }
  });

  it("keeps compiled control keys stable when Mint Authority and bridge controls are reordered", () => {
    const routes = [route(ARBITRUM_ROUTE), representationRoute(BASE_ROUTE)];
    const metadata = meta("fixture-control-order", {
      mintAuthority: mintProfile({
        controls: [
          mintControl({ label: "First native minter", deploymentRefs: [ARBITRUM_ROUTE] }),
          mintControl({
            label: "Native upgrade admin", address: addr("e"), role: "proxy-admin",
            directMintAbility: "upgrade-only", deploymentRefs: [ARBITRUM_ROUTE],
          }),
        ],
      }),
      bridgeRouteRisk: bridgeProfile(routes, {
        controls: [
          bridgeControl({ id: "first-bridge-control" }),
          bridgeControl({
            id: "second-bridge-control", routeRefs: [ARBITRUM_ROUTE],
            controllerChain: "arbitrum", controllerAddress: addr("f"), capabilities: ["pause"],
          }),
        ],
      }),
    });
    const keys = (input: V9ExtensionRegistryMeta) => compileFixture(input).asset.controls.map((control) => control.controlKey);
    const original = keys(metadata);
    const reordered = structuredClone(metadata);
    reordered.mintAuthority!.controls!.reverse();
    reordered.bridgeRouteRisk!.controls!.reverse();
    expect(original).toEqual(keys(reordered));
  });

  it.each([0, 1e-5])("admits exhaustively reviewed native inventory with unmatched share %s without rewriting supply", (share) => {
    const { metadata, supply } = nativeDustFixture(share);
    const before = structuredClone(supply);
    const evidence = new ReviewEvidenceBuilder(metadata.id, 10_000);
    const adapted = adaptBridgeReview(metadata, supply, 3, evidence, 10_000,
      { Ethereum: { current: 1 }, Arbitrum: { current: 1 }, Tempo: { current: share } });
    expect(adapted.review.status.applicability.state).toBe("not-applicable");
    expect(adapted.review.routes).toEqual([]);
    expect(adapted.review.diagnostics?.applicabilityBranch).toBe("native-only-not-applicable");
    expect(adapted.review.diagnostics?.unmatchedRowIdentities).toContain("Tempo");
    expect(supply).toEqual(before);
    expect(supply.selectedBridgeRoutes[supply.selectedBridgeRoutes.length - 1]).toMatchObject({ reviewState: "unmatched", supplyShare: share, supplyUsd: share * 1_000_000 });
    expect([...evidence.evidence.values()]).toContainEqual(expect.objectContaining({
      sourceId: "stablecoin-meta.native-inventory-census",
      url: SOURCE.url,
      observedAtSec: 0,
    }));
  });

  it.each(["over-dust", "material", "missing-census", "stale-census", "incomplete-census", "incomplete-book", "controlled-row", "representation-inventory", "documented-oft", "unreviewed-route"] as const)(
    "fails closed for native dust inventory with %s",
    (scenario) => {
      const { metadata, profile, supply } = nativeDustFixture(
        scenario === "over-dust" ? 2e-5 : scenario === "material" ? 0.2 : 1e-5,
      );
      let clock = 10_000;
      if (scenario === "missing-census") delete profile.nativeInventoryReview;
      if (scenario === "stale-census") {
        profile.reviewedAt = "1971-02-02";
        clock = Date.parse("1971-02-03T00:00:00Z") / 1000;
      }
      if (scenario === "incomplete-census") profile.nativeInventoryReview!.routeIds.pop();
      if (scenario === "incomplete-book") supply.selectedBridgeRoutes.pop();
      if (scenario === "controlled-row") supply.selectedBridgeRoutes[0]!.reviewedRouteKind = "controlled";
      if (scenario === "representation-inventory") {
        profile.routes![0] = representationRoute(ETHEREUM_ROUTE);
        supply.selectedBridgeRoutes[0]!.reviewedRouteKind = "controlled";
      }
      if (scenario === "documented-oft") profile.routes!.push(representationRoute(BASE_ROUTE, { protocol: "Documented LayerZero OFT", semantics: "burn-mint" }));
      if (scenario === "unreviewed-route") profile.routes![0]!.reviewDisposition = "unresolved";
      const adapted = adaptBridgeFixture(metadata, supply, undefined, clock);
      expect(adapted.review.status.applicability.state).toBe("required");
    },
  );

  it("requires a sourced dated exhaustive census with exact native route identities", () => {
    const { profile } = nativeDustFixture();
    expect(BridgeRouteRiskProfileSchema.safeParse(profile).success).toBe(true);
    for (const patch of [
      { exhaustive: false }, { reviewedAt: undefined }, { sources: [] },
      { routeIds: [ETHEREUM_ROUTE] }, { routeIds: [ETHEREUM_ROUTE, ETHEREUM_ROUTE] },
    ]) {
      expect(BridgeRouteRiskProfileSchema.safeParse({
        ...profile, nativeInventoryReview: { ...profile.nativeInventoryReview, ...patch },
      }).success).toBe(false);
    }
    expect(BridgeRouteRiskProfileSchema.safeParse({
      ...profile, routes: [...profile.routes!, representationRoute(BASE_ROUTE)],
    }).success).toBe(false);
  });

  it("tests each unmatched row independently without pooling or dropping its supply", () => {
    const { metadata, supply } = nativeDustFixture(2e-5);
    const remainder = supply.selectedBridgeRoutes.pop()!;
    supply.selectedBridgeRoutes.push(
      { ...remainder, supplyShare: 1e-5, supplyUsd: 10 },
      { ...remainder, deploymentRouteKey: `unmatched-chain:${metadata.id}:bittorrent`, supplyShare: 1e-5, supplyUsd: 10 },
    );
    expect(adaptBridgeFixture(metadata, supply).review.status.applicability.state).toBe("not-applicable");
    supply.selectedBridgeRoutes[supply.selectedBridgeRoutes.length - 1]!.supplyShare += 1e-8;
    supply.selectedBridgeRoutes[supply.selectedBridgeRoutes.length - 2]!.supplyShare -= 1e-8;
    expect(adaptBridgeFixture(metadata, supply).review.status.applicability.state).toBe("required");
  });

  it("keeps USDGLO's unmatched VeChain liability bridge-applicable after canonical registration", () => {
    // Freeze a reviewed native inventory that deliberately excludes VeChain;
    // the live USDGLO inventory now records that residual deployment.
    const routes = [route(ETHEREUM_ROUTE), route(BASE_ROUTE)];
    const metadata = bridgeMeta("usdglo-glo", routes, {
      nativeInventoryReview: nativeCensus(routes, "Fixture census covers the reviewed native deployments only."),
    });
    const unmatchedShare = 0.009971743002968847;
    const supplyReview = nativeSupplyWithResidual(routes, metadata.id, "vechain", unmatchedShare, 100);
    const before = structuredClone(supplyReview);
    const chainRows = Object.fromEntries([
      ...routes.map((candidate) => [candidate.destinationChain, { current: 100 / routes.length }]),
      ["VeChain", { current: 100 * unmatchedShare }],
    ]);
    const adapted = adaptBridgeFixture(metadata, supplyReview, chainRows);

    expect(adapted.review.status.applicability.state).toBe("required");
    expect(adapted.review.diagnostics).toMatchObject({
      unmatchedRowIdentities: ["VeChain"],
      reviewedNativeCoverage: { complete: false },
      applicabilityBranch: "applicable",
    });
    expect(adapted.review.diagnostics?.reviewedNativeCoverage.supplyShare).toBeCloseTo(1 - unmatchedShare, 12);
    expect(supplyReview).toEqual(before);
  });

  it.each(["native", "representation", "unresolved"] as const)(
    "preserves bridge applicability for a structured %s deployment", (kind) => {
      const satellite = kind === "representation" ? representationRoute(BASE_ROUTE)
        : kind === "unresolved" ? unresolvedRoute(BASE_ROUTE) : route(BASE_ROUTE);
      const routes = [route(ETHEREUM_ROUTE), satellite];
      const metadata = meta(`fixture-bridge-applicability-${kind}`, {
        status: "active",
        contracts: routes.map(contractFor),
        bridgeRouteRisk: bridgeProfile(routes, { controls: [bridgeControl({
          id: kind === "unresolved" ? "fixture-oft-admin" : "fixture-canonical-adapter",
          routeRefs: kind === "unresolved" ? [ETHEREUM_ROUTE, BASE_ROUTE] : [BASE_ROUTE],
        })] }),
      });
      const adapted = adaptBridgeFixture(metadata, null);
      expect(adapted.review.status.applicability.state).toBe(kind === "native" ? "not-applicable" : "required");
      if (kind === "native") {
        expect(adapted.review.routes).toEqual([]);
        expect(adapted.controls.length).toBeGreaterThan(0);
      } else if (kind === "representation") expect(adapted.review.routes).toHaveLength(1);
    },
  );

  it.each(["external-only", "inherited-without-edge", "authored-controls"] as const)(
    "admits a no-local-issuance exception only for a closed %s profile", (kind) => {
      const inherited = kind === "inherited-without-edge";
      const representation = representationRoute(BASE_ROUTE);
      const deployment = inherited ? route(ETHEREUM_ROUTE) : representation;
      const metadata = meta(`fixture-no-local-issuance-${kind}`, {
        status: "active",
        contracts: [contractFor(deployment)],
        mintAuthority: mintProfile({
          mintPath: inherited ? "wrapped-or-variant-inherited" : "unknown",
          ...(inherited ? { inheritedFrom: "usdc-circle" } : {}),
          controls: kind === "authored-controls" ? [mintControl({
            chain: "base", role: "proxy-admin", directMintAbility: "upgrade-only",
          })] : [],
          review: { ...mintProfile().review, evidence: "The fixture has no local canonical issuance.",
            noLocalIssuance: {
              kind: inherited ? "inherited-parent-issuance" : "external-only-representation",
              reviewedAt: "1970-01-01", reviewer: "Fixture reviewer",
              rationale: "Every authored deployment is an external representation.",
            },
          },
        }),
        bridgeRouteRisk: bridgeProfile([representation]),
      });
      const mint = compileFixture(metadata).extension.assets[0]!.economicControlReview!.mint;
      expect(mint.status.applicability.state).toBe(kind === "external-only" ? "not-applicable" : "required");
      if (kind === "external-only") expect(mint).toMatchObject({ controlKey: null, reconciliation: "not-applicable" });
    },
  );
});

describe("native external-validation transfer tiers", () => {
  const clockSec = Date.parse("2026-10-11T00:00:00Z") / 1_000;
  function transferMeta(): V9ExtensionRegistryMeta {
    return bridgeMeta("fixture-native-external", [route(ETHEREUM_ROUTE, OBSERVED)], {
      reviewedAt: "2026-10-01",
      nativeExternalTransferReviews: [{
        id: "fixture-layerzero-oft", routeRefs: [ETHEREUM_ROUTE],
        tier: "external-validated-network", ...reviewPin("2026-10-10T12:00:00Z", [SOURCE]),
        rationale: "The issuer identifies an externally validated OFT native transfer rail.",
      }],
    });
  }

  it("publishes a known tier without inventing native mint, materiality or controller closure", () => {
    const metadata = transferMeta();
    const { asset } = compileFixture(metadata, { clockSec });
    const bridge = asset.economicControlReview.bridge;
    expect(bridge.status.applicability.state).toBe("required");
    expect(bridge.routes).toHaveLength(1);
    expect(bridge.routes[0]).toMatchObject({
      tier: "external-validated-network", factorStatuses: { tier: { observationState: "known" } },
    });
    const tierEvidenceIds = bridge.routes[0]!.factorStatuses!.tier!.evidenceRefIds;
    expect(tierEvidenceIds).toHaveLength(1);
    const tierEvidence = asset.evidence.filter((row) => tierEvidenceIds.includes(row.evidenceId));
    expect(tierEvidence).toHaveLength(tierEvidenceIds.length);
    expect(tierEvidence[0]).toMatchObject({
      sourceId: "stablecoin-meta.native-external-transfer",
      observedAtSec: Date.parse("2026-10-10T12:00:00Z") / 1_000,
      url: SOURCE.url,
    });
    expect(asset.gaps.map((gap) => gap.gapId))
      .not.toContain(`${metadata.id}:gap:economic-control:bridge::tier`);
    const control = asset.controls.find((row) => row.controlKey === bridge.routes[0]!.controlKey)!;
    expect(control.capabilities).toEqual(["parameter-change"]);
    expect(control).toMatchObject({ materialSupplyShare: null, authority: { model: "unknown" }, claimImpairment: "unknown" });
    expect(asset.gaps.some((gap) => gap.reasonCode === "unresolved-control-identity")).toBe(true);
    expect(metadata.bridgeRouteRisk!.routes![0]!.issuanceModel).toBe("native-issuance");
    const result = evaluateOwnReview(asset);
    expect(result.components).toContainEqual(expect.objectContaining({
      kind: "bridge", posture: "external-validated-network",
    }));
    expect(result.components).toContainEqual(expect.objectContaining({
      componentKey: `mint:bridge:${control.controlKey}`,
      binding: true, score: AUTHORITY_LADDER.opaqueController,
      controlKeys: [control.controlKey],
    }));
    expect(result.score).toBeLessThanOrEqual(AUTHORITY_LADDER.opaqueController);
    expect(result.reasons.map((reason) => reason.code)).toContain("selected-bridge-route-unresolved");
  });

  it("compiles identical native transfer statuses interned across admitted extension routes", () => {
    const metadata = transferMeta();
    metadata.bridgeRouteRisk!.routes!.push(route(BASE_ROUTE, OBSERVED));
    metadata.bridgeRouteRisk!.nativeExternalTransferReviews![0]!.routeRefs.push(BASE_ROUTE);
    const { fixed, extension } = extensionFixture(metadata, { clockSec });
    const sourceRoutes = extension.assets[0]!.economicControlReview!.bridge.routes;
    expect(sourceRoutes).toHaveLength(2);
    expect(sourceRoutes[0]!.factorStatuses).toBe(sourceRoutes[1]!.factorStatuses);
    const sourceStatus = sourceRoutes[0]!.factorStatuses!.tier!;
    expect(Object.isFrozen(sourceStatus)).toBe(true);
    const researchKeys = [...sourceStatus.evidenceRefIds];
    const compiled = compileFacts(normalizeFixedInput(fixed), extension);
    const asset = compiled.assets[0]!;
    expect(asset.gaps.some((gap) => gap.gapId === `${metadata.id}:gap:asset-compilation`)).toBe(false);
    expect(asset.economicControlReview.bridge.routes).toHaveLength(2);
    for (const compiledRoute of asset.economicControlReview.bridge.routes) {
      const status = compiledRoute.factorStatuses!.tier!;
      expect(status.observationState).toBe("known");
      expect(status.evidenceRefIds).toEqual(researchKeys.map((key) => `${metadata.id}:research:${key}`));
      expect(status.evidenceRefIds.every((id) => asset.evidence.some((row) => row.evidenceId === id))).toBe(true);
    }
    expect(sourceStatus.evidenceRefIds).toEqual(researchKeys);
  });

  it("does not infer an external rail from the legacy profile tier or native issuance", () => {
    const metadata = transferMeta();
    delete metadata.bridgeRouteRisk!.nativeExternalTransferReviews;
    const adapted = adaptBridgeFixture(metadata, null, undefined, clockSec);
    expect(adapted.review.status.applicability.state).toBe("not-applicable");
    expect(adapted.review.routes).toEqual([]);
    expect(adapted.controls).toEqual([]);
  });

  const { policy } = V9_CANDIDATE_POLICY_V1;
  const transferPolicy = loadV9MethodologyPolicy({
    ...policy, policyId: "safety-score-v9-native-bridge-test",
    semantic: { ...policy.semantic, materiality: { ...policy.semantic.materiality, commonControlMinAssets: 1 } },
  });

  it.each([
    ["no record", undefined, 100],
    ["a limit plus one day of refill", { kind: "mint-limit", capacityTokens: 1e6, refillTokensPerSec: 1e6 / 86_400 }, 20],
    ["an expired limit", { kind: "mint-limit", capacityTokens: 1, refillTokensPerSec: 0, observedAt: "2026-07-01" }, 100],
    ["a signer that does not issue this coin", { kind: "issuer-signature", signer: "paxos" }, 100],
    ["an escrow", { kind: "escrow", heldTokens: 2e6 }, 20],
    ["no record on controls past their review date", undefined, 100, "stale"],
    ["a limit on controls past their review date", { kind: "mint-limit", capacityTokens: 2e6, refillTokensPerSec: 0 }, 20, "stale"],
    ["no record on a stale control beside a current pauser", undefined, 100, "beside"],
    ["no control", undefined, 100, "none"],
  ] as const)("counts one shared bridge on two native chains by %s", (_case, record, sharePct, age?: "stale" | "beside" | "none") => {
    const metadata = transferMeta();
    const routes = [ETHEREUM_ROUTE, BASE_ROUTE];
    Object.assign(metadata.bridgeRouteRisk!, {
      nativeExternalTransferReviews: undefined,
      routes: routes.map((id) => route(id, { observedAt: "2026-10-01", ...(age === "none" && { failureDomainKeys: ["bridge:layerzero"] }) })),
      controls: age === "none" ? [] : routes.flatMap((routeRef, index) => [...(age === "beside" ? [bridgeControl({
        id: `pauser-${index}`, routeRefs: [routeRef], capabilities: ["pause"], failureDomainKeys: ["safe:pauser"], observedAt: "2026-10-01",
      })] : []), bridgeControl({
        id: `rail-${index}`, routeRefs: [routeRef], ...(age && { observedAt: "2025-10-01" }), capabilities: [record?.kind === "escrow" ? "escrow" : "bridge-mint"],
        failureDomainKeys: [["protocol:layerzero-oft", "protocol:layerzero-endpoint-v2"][index]!],
        ...(record && { outsiderReach: [{
          routeRef, observedAt: "2026-10-01", observedBlock: 1, evidence: "Fixture reading.", sources: [SOURCE], ...record,
        }] }),
      })]),
    });
    const { asset, compiled } = compileFixture(metadata, { clockSec });
    expect(asset.economicControlReview.bridge.status.applicability.state).toBe("not-applicable");
    const signals = evaluateV9FactSet(compiled, transferPolicy).assets[0]!.scoreInput.dependencyStructuralSignals;
    expect(signals.find((signal) => signal.failureDomainKeys.includes("bridge-route:protocol:layerzero-v2"))!.materialSharePct)
      .toBeCloseTo(sharePct, 6);
  });

  it.each(["stale", "future", "stale-deployment", "unknown-deployment"] as const)(
    "fails closed for %s rail evidence without claiming no bridge", (fault) => {
      const metadata = transferMeta();
      const transfer = metadata.bridgeRouteRisk!.nativeExternalTransferReviews![0]!;
      if (fault === "stale") transfer.reviewedAt = "2024-01-01";
      if (fault === "future") transfer.reviewedAt = "2026-10-12T00:00:00Z";
      if (fault === "stale-deployment") metadata.bridgeRouteRisk!.routes![0]!.observedAt = "2024-01-01";
      if (fault === "unknown-deployment") transfer.routeRefs = [BASE_ROUTE];
      const adapted = adaptBridgeFixture(metadata, null, undefined, clockSec);
      expect(adapted.review.status.applicability.state).toBe("required");
      expect(adapted.review.routes).toEqual([]);
    },
  );

  it("reuses structured native transfer controls rather than duplicating their capabilities", () => {
    const metadata = transferMeta();
    metadata.bridgeRouteRisk!.controls = [bridgeControl({
      routeRefs: [ETHEREUM_ROUTE], capabilities: ["validator", "peer-config"],
    })];
    const adapted = adaptBridgeFixture(metadata, null, undefined, clockSec);
    expect(adapted.controls).toHaveLength(1);
    expect(adapted.review.routes).toHaveLength(1);
    expect(adapted.review.routes[0]!.controlKey).toBe(adapted.controls[0]!.controlKey);
    expect(adapted.controls[0]!.capabilities).not.toContain("bridge-mint");
  });

  it.each(["missing-route", "representation", "duplicate", "favorable-tier", "missing-source"] as const)(
    "rejects inadmissible %s review shape", (fault) => {
      const profile = structuredClone(transferMeta().bridgeRouteRisk!);
      const transfer = profile.nativeExternalTransferReviews![0]!;
      if (fault === "missing-route") transfer.routeRefs = [BASE_ROUTE];
      if (fault === "representation") profile.routes![0] = representationRoute(ETHEREUM_ROUTE);
      if (fault === "duplicate") transfer.routeRefs.push(ETHEREUM_ROUTE);
      const input = fault === "favorable-tier" ? {
        ...profile, nativeExternalTransferReviews: [{ ...transfer, tier: "issuer-native-burn-mint" }],
      } : fault === "missing-source" ? {
        ...profile, nativeExternalTransferReviews: [{ ...transfer, sources: [] }],
      } : profile;
      expect(BridgeRouteRiskProfileSchema.safeParse(input).success).toBe(false);
    },
  );
});

describe("independent bridge incident evidence", () => {
  const budget = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec;
  const clockSec = Date.parse("2026-10-11T00:00:00Z") / 1000;
  const currentAt = new Date(clockSec * 1000).toISOString();

  it.each(["current", "stale", "future"] as const)(
    "retains an independently active incident when ordinary route identity is %s", (state) => {
      const observedAt = new Date((state === "stale" ? clockSec - budget - 1 :
        state === "future" ? clockSec + 1 : clockSec) * 1000).toISOString();
      const metadata = bridgeMeta("fixture-active-incident-route-clock", [
        representationRoute(BASE_ROUTE, {
          observedAt, controllerChain: "base", controllerAddress: addr("b"),
        }),
      ], { reviewedAt: currentAt });
      const { bridge: target } = compileBridge(metadata, { clockSec });
      const incidentMock = mockBridgeIncident(metadata.id, target.controlKey, clockSec, "active");
      try {
        const asset = compileFixture(metadata, { clockSec }).asset;
        expect(asset.controls.find(control => control.controlKey === target.controlKey)?.incidentState).toBe("active");
        const result = evaluateOwnReview(asset);
        expect(result.structuralFailures).toContainEqual(expect.objectContaining({
          kind: "active-control-incident", controlKeys: [target.controlKey],
        }));
      } finally {
        incidentMock.mockRestore();
      }
    },
  );

});
