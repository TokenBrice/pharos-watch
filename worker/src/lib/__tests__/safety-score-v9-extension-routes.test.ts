import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { EXECUTABLE_REDEMPTION_OBSERVERS, observeExecutableRedemptionRoute as observeRoute } from "../redemption-backstop-capacity/observers/executable-redemption-observers";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { DEX_MEASURED_ADAPTER_PROFILE_IDS as PROF_IDS } from "@shared/types/measured-execution";
import { evaluateV9Exit as evalExit, projectV9ExitEvaluationRoute as projExit, resolveV9DistinctExitCapacity as distCap } from "@shared/lib/safety-score-v9/exit";
import { V9_CANDIDATE_POLICY_V1 as POL } from "@shared/lib/safety-score-v9/policy";
import { getRedemptionBackstopConfig as getCfg, resolveReviewedRedemptionSettlement as resSettle, type RedemptionBackstopConfig as Cfg } from "@shared/lib/redemption-backstops";
import { fixedFee } from "@shared/lib/redemption-backstop-configs/shared";
import type { ExitExecutionCertificate as ExecCert, ExitRouteObservation as RouteObs } from "@shared/types/exit-route";
import { asRawDeviationBps, type ReferenceAdmission as RefAdm } from "@shared/types/reference-admission";
import { evaluateReferenceAdmission as evalRef, REFERENCE_INTRADAY_BUDGET_SEC as INTRADAY_SEC } from "@shared/lib/reference-admission";
import type { RedemptionBackstopEntry as RedEnt } from "@shared/types/redemption";
import type { ReportCardsFixedInput as FixedIn } from "../report-cards-fixed-input";
import type { SafetyScoreV9CompilerInput as CompIn } from "../safety-score-v9/native-input";
import { createReportCardsFixedInput as mkFixedIn } from "../../test-helpers/report-cards-fixed-input";
import { buildSafetyScoreV9BaselineExtensionFromNormalizedInput as buildBaseExt } from "../safety-score-v9/extension";
import { makeV9FixedInput as mkFixed, makeV9Extension as mkExt, makeV9QueuedRedemptionFixedInput as mkQueued } from "../../test-helpers/v9-fixed-input";
import { compileSafetyScoreV9FactSet as compileFacts, rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { buildSafetyScoreV9RetainedRedemptionRoutes as retRed, buildSafetyScoreV9RetainedRoutes as retRoutes, buildSafetyScoreV9RouteReviews as routeRevs } from "../safety-score-v9/extension-routes";
import { buildRedemptionExitRouteObservation as buildRedObs } from "../redemption-exit-route-observations";
import { buildRedemptionBackstopEntry as buildRedEntry } from "../redemption-backstop/sources";
import { liveSnapshot } from "./redemption-backstop-sources.test-support";
import { makeSupplyFullRedemption as mkFull } from "./redemption-backstops-store.test-support";
import { dexRouteObservation as dexObs, withRedemptionBackstopConfig as withCfg } from "./safety-score-v9-extension-routes.test-support";
import { makeExitRoute } from "@shared/lib/__tests__/safety-score-v9-exit.test-support";
import { makeExecutionCertificate as mkCert } from "@shared/lib/__tests__/safety-score-v9-exit-execution.test-support";
import { exitExecutionInputGenerationId as execInGen, exitExecutionReviewDigest as execRevDig, validateExitExecutionModelReviews as valExecRevs } from "@shared/lib/safety-score-v9/exit-execution";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import executionReviews from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { boundedRouteTerms, capturedRouteReviews, emptyDexCoverage, exactCapacityPoint, exitOutputValue, freshCapture, outputPrice } from "./safety-score-v9-fact-builders.test-support";

type Hex = `0x${string}`;
const ONYC = EXECUTABLE_REDEMPTION_OBSERVERS["onre-onyc-offer"];
const utc = (...a: Parameters<typeof Date.UTC>) => Date.UTC(...a) / 1e3;
const iso = (s: string) => Date.parse(s) / 1e3;
const NOW = utc(2026, 6, 13), V9_CLK = utc(2027, 0, 1), DAY = 86_400;
const USDC = "usdc-circle", USDT = "usdt-tether", DAI = "dai-makerdao", THBILL = "thbill-theo", EURC = "eurc-circle", USDAF = "usdaf-asymmetry";
const PEG_SRC = "report-cards-peg-summary", DEX_SRC = "dex-amm-output-reference:curve:tracked-market";
const LIVE = "onchain-contract-state", MEAS = "measured-executable-depth", SIM = "reserve-based-amm-simulation";
const IN = "asset-input", EX_LB = "exact-lower-bound", DIAG = "diagnostic", TRK = "tracked-stablecoin", UNRES = "unresolved-asset", RED = "redemption";
const USD = { kind: "fiat" as const, currency: "USD" };
const trk = (...trackedAssetIds: string[]) => ({ kind: TRK as typeof TRK, trackedAssetIds });
const outPx = (priceUsd: number, ov: Record<string, unknown> = {}) => ({ ...outputPrice(priceUsd, "coingecko", NOW), admission: "multi-source" as const, ...ov });
const rev0 = (input: CompIn, id: string) => routeRevs(input, id)[0]!;
const revR = (row: RedEnt, clk = NOW) => rev0(stub(row, clk), row.stablecoinId);
const val0 = (input: CompIn, id: string) => rev0(input, id)?.output?.valuation;
const setObs = (r: RedEnt, obs: RouteObs[]) => { r.capacityProfile = { ...r.capacityProfile!, exitRouteObservations: obs }; };
const setRawPeg = (f: FixedIn, p: Record<string, unknown>) => { (f as { pegDataById: Record<string, unknown> }).pegDataById = p; };
const setDex = (f: FixedIn, m: Record<string, unknown>) => { (f as { dexLiqMap: Record<string, unknown> }).dexLiqMap = m; };
const costPts = (pairs: readonly [number, number][]) => pairs.map(([requestedNotionalUsd, executionCostBps]) => ({ requestedNotionalUsd, maxCostBps: 200, executionCostBps }));

const singleDex = (route: RouteObs): Record<string, unknown> => ({
  exitRouteObservations: [route],
  exitRouteObservationCoverage: {
    ...emptyDexCoverage(), retainedPoolCount: 1, observationCount: 1, scoreEligibleObservationCount: 1,
    scoreEligiblePoolCount: 1, scoreEligibleCapabilityPoolCount: 1, evidenceCounts: { [SIM]: 1 },
  },
});

const stub = (row: RedEnt | undefined, clockSec = NOW): FixedIn => ({
  clockSec, dexGenerationId: "dex-liquidity-1", redemptionGenerationId: "redemption-backstops-1",
  dexLiqMap: {}, redemptionBackstopMap: row ? { [row.stablecoinId]: row } : {}, pegDataById: {},
}) as unknown as FixedIn;

const obs0 = (row: RedEnt, clockSec = NOW) => retRed(stub(row, clockSec), row.stablecoinId)[0]!.observation;
const compileRed = (id: string, row: RedEnt, clk: number, gen: string, mutate?: (f: ReturnType<typeof mkFixed>) => void) => {
  const f = mkFixed({ assetId: id, clockSec: clk });
  Object.assign(f, { redemptionBackstopMap: { [id]: row }, redemptionGenerationId: gen, redemptionStale: false });
  f.inputFreshness.redemptionBackstops = freshCapture(clk);
  mutate?.(f);
  const reb = rebuildFixed(f), rev = mkExt({ assetId: id, clockSec: clk, registryFingerprint: reb.registryFingerprint });
  Object.assign(rev.assets[0]!, capturedRouteReviews(reb, id));
  return { rev, comp: compileFacts(reb, rev).assets[0]! };
};

function setPeg(f: FixedIn, map: Record<string, unknown>): void {
  setRawPeg(f, Object.fromEntries(Object.entries(map).map(([id, peg]) => [id, { priceObservedAt: f.clockSec - 30, ...(peg as object) }])));
}

function withFx(f: FixedIn, id: string) {
  const c = f.clockSec;
  return Object.assign(f, { pegEvidenceById: { [id]: { referenceAdmission: {
    status: "admitted", reason: "live-reference", kind: "fx", source: "openExchangeRates", cadence: "intraday",
    quoteObservedAtSec: f.pegDataById[id]!.priceObservedAt!, referenceObservedAtSec: c - 60,
    decisionAtSec: c, budgetSec: 21_600, generation: "fixture-fx", sessionOpenedAtSec: null, policyVersion: 1,
  } satisfies RefAdm } } });
}

function redFx({ rowOverrides, output, pegDataById, clockSec = NOW, observationClockSec }: {
  rowOverrides: Partial<RedEnt>; output?: RouteObs["output"]; pegDataById?: Record<string, unknown>; clockSec?: number; observationClockSec?: number;
}) {
  const row = mkFull(rowOverrides);
  setObs(row, [{ ...obs0(row, observationClockSec ?? clockSec), ...(output ? { output } : {}) }]);
  const f = stub(row, clockSec);
  setPeg(f, pegDataById ?? {});
  return { f, row };
}

function dexFx({ assetId, routeOverrides, pegDataById = {}, clockSec = NOW }: {
  assetId: string; routeOverrides: Pick<RouteObs, "routeId" | "output"> & Partial<RouteObs>; pegDataById?: Record<string, unknown>; clockSec?: number;
}) {
  const f = stub(undefined, clockSec), route = dexObs(clockSec, routeOverrides);
  setDex(f, { [assetId]: singleDex(route) });
  setPeg(f, pegDataById);
  return { f, route };
}

function certDexFx() {
  const { f, route } = dexFx({ assetId: "alpha", routeOverrides: { routeId: "dex:alpha:certified-basket", maxCostBps: 500, output: trk(USDC, USDT) } });
  const leg = { assetKey: USDC, deployment: "ethereum:usdc", rawUnits: "300000000000", decimals: 6, unitValueUsd: 0.9, expectedUnitValueUsd: 1, sourceId: "fixture:price", sourceGenerationId: "fixture:price:1", observedAtSec: NOW - 5 };
  const certificate: ExecCert = {
    modelId: "stable-basket-withdraw", reviewDigest: "a".repeat(64),
    identity: { assetId: "alpha", deployment: "ethereum:alpha", endpoint: "withdraw", outputAssetKeys: [USDC, USDT], implementationIdentity: "fixture:implementation" },
    inputGenerationId: "fixture:input:1", observationGenerationId: "fixture:execution:1", observedAtSec: NOW, sourceMaxAgeSec: 300, priceMaxAgeSec: 300,
    source: { kind: "block", number: 100, hash: "fixture:block", timestamp: NOW, complete: true, truncated: false },
    holder: "any-holder", prerequisites: [],
    gates: [{ gateId: "execution", verdict: "passed", evidenceId: "fixture:execution", observedAtSec: NOW, reason: null }],
    inputReference: { ...leg, assetKey: "alpha", deployment: "ethereum:alpha", unitValueUsd: 1 }, feeReferences: [],
    points: [{
      requestedNotionalUsd: route.requestedNotionalUsd, maxCostBps: route.maxCostBps, requestedRawInput: "1000000000000", executedRawInput: "900000000000",
      executableUsd: 9e5, executionCostBps: 20, allInCostBps: 400, fees: [], certification: "exact-lower-bound", reason: null,
      outputs: [leg, { ...leg, assetKey: USDT, deployment: "ethereum:usdt", rawUnits: "300000000000000000000000", decimals: 18, unitValueUsd: 2, expectedUnitValueUsd: 2, observedAtSec: NOW - 10 }],
    }],
    capacityBasis: "transaction-simulation", settlement: { endpoint: "withdraw", maximumCompletionSec: 0, evidenceId: "fixture:settlement" },
    resourceKeys: ["pool:ethereum:certified-basket"], failureDomainKeys: ["protocol:fixture"],
  };
  route.executionCertificate = certificate;
  return { f, route, certificate };
}

const withTerms = <T,>(id: string, v9RouteReviewTerms: NonNullable<Cfg["v9RouteReviewTerms"]>, run: () => T): T => withCfg(id, { v9RouteReviewTerms }, run);
const FAST_SETTLE = { settlementModel: "days", settlementDelaySec: 2 * DAY, reviewedAt: "2026-07-01", docs: [{ label: "Issuer redemption terms", url: "https://example.com/redemption-terms", supports: ["settlement"] }] } satisfies NonNullable<Cfg["v9RouteReviewTerms"]>;

function navOutputIn(navObservedAtSec: number): FixedIn {
  const route = dexObs(V9_CLK, { routeId: `dex:${USDAF}:dl:ethereum%3Apool:ethereum%3Athbill-output`, output: trk(THBILL) });
  return mkFixedIn({
    captureKind: "public-reconstruction", activeAssetIds: [USDAF], capturedAt: new Date(V9_CLK * 1e3).toISOString(),
    sourceGeneration: "report-cards:nav-output-fixture", dexGenerationId: "dex-liquidity-nav-output-fixture", redemptionGenerationId: "redemption-backstops-unavailable",
    registryRevision: "registry:nav-output-fixture", methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION, clockSec: V9_CLK, updatedAt: V9_CLK,
    liquidityStale: false, redemptionStale: true,
    inputFreshness: { dexLiquidity: freshCapture(V9_CLK), redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true } },
    pegDataById: {}, navPriceById: { [THBILL]: outputPrice(1.0188, "defillama-contract", navObservedAtSec) },
    activeDepegPeakBpsById: {},
    dexLiqMap: { [USDAF]: { liquidityScore: 50, concentrationHhi: 0.5, poolCount: 1, chainCount: 1, ...singleDex(route), methodologyVersion: "dex:fixture-v1", updatedAt: V9_CLK } },
    redemptionBackstopMap: {}, bluechipMap: {}, resolvedBlacklistStatuses: { [USDAF]: false },
    liveReserveMap: {}, liveReserveProvenanceMap: {}, chainCirculatingById: {}, dexDeploymentSupplyCoverageById: {}, collateralDriftCoins: [], liveToFallbackCoins: [],
  });
}

function liveDirect(routeStatusSource: RedEnt["routeStatusSource"]): RedEnt {
  const row = mkFull();
  return {
    ...row, sourceMode: "dynamic", capacityConfidence: "live-direct", capacityKind: "live-direct-bounded", routeStatusSource, modelConfidence: "high",
    capacityProfile: { ...row.capacityProfile!, exitRouteObservations: [{ ...obs0(row), evidenceKind: LIVE, confidence: "high", scoreEligible: true }] },
  };
}

describe("reviewed settlement output binding", () => {
  it("keys a venue-scoped redemption observation by venue and protocol so shared inventory dedupes", () => {
    const row = mkFull({ stablecoinId: USDC });
    setObs(row, [{ ...obs0(row), scope: { kind: "venue", venue: "reservoir-psm", protocol: "reservoir" } }]);
    expect(rev0(stub(row), USDC).physicalResourceKeys).toContain("venue:reservoir-psm:reservoir");
  });

  it("deduplicates Reservoir wrappers against one shared physical PSM inventory", () => {
    const key = "ethereum:reservoir-psm:0x4809010926aec940b550d34a46a52739f996d75d";
    const routes = ["rusd-reservoir", "srusd-reservoir", "wsrusd-reservoir"].map((id) => {
      const row = mkFull({ stablecoinId: id }), obs = obs0(row);
      setObs(row, [{ ...obs, sharedResourceKey: key }]);
      const rev = rev0(stub(row), id);
      expect(rev.physicalResourceKeys).toContain(key);
      return makeExitRoute({ routeKey: id, routeId: obs.routeId, physicalResourceKeys: rev.physicalResourceKeys });
    });
    const cap = distCap(routes, { requestedNotionalUsd: 1e5, maxCostBps: 200, comparisonWindowSec: 300, rawSupplyRequestUsd: 1e5 }, POL);
    expect(cap.includedRouteKeys).toHaveLength(3); expect(cap.valuedExecutableUsd).toBe(1e5);
  });

  it.each([[USD, null], [trk(USDC), null], [trk("usdon-ondo"), 3600]] as const)("does not lend the USDon instant SLA to a different captured endpoint (%j)", (output, sla) => {
    const id = "usyc-hashnote";
    withCfg(id, {
      settlementModel: "immediate",
      outputAssetType: "stable-single",
      outputAssets: ["usdon-ondo"],
      v9RouteReviewTerms: {
        settlementModel: "immediate",
        reviewedAt: "2026-09-01",
        docs: [{ label: "Fixture instant terms", url: "https://example.com/terms", supports: ["settlement"] }],
      },
    }, () => {
      const { f } = redFx({ rowOverrides: { stablecoinId: id, settlementModel: "days", outputAssetType: "nav" }, output, clockSec: utc(2026, 9, 5, 12) });
      expect(rev0(f, id)).toMatchObject({ settlementSlaSec: sla, settlementModel: "bounded-delay" });
    });
  });
});

describe("same-resource Exit alternatives", () => {
  it.each(["gtusdtp-gauntlet", "sbold-k3-capital", "sdusd-dtrinity", "usd3-3jane"])("keeps %s modeled confidence capped across vault review expiry", (stablecoinId) => {
    const { identity, expiresAt } = executionReviews.reviews.find(r => r.identity.assetId === stablecoinId)!;
    const row = mkFull({ stablecoinId, routeFamily: "stablecoin-redeem" });
    setObs(row, [{ ...obs0(row), scope: { kind: "protocol", protocol: stablecoinId }, output: trk(...identity.outputAssetKeys) }]);
    const score = (clockSec: number) => {
      const route = makeExitRoute({ capacityEvidenceTier: "live-direct", physicalResourceKeys: revR(row, clockSec).physicalResourceKeys });
      const result = evalExit({ circulatingUsd: 2e6, routes: [route] }, POL);
      expect(result.routes[0]!.confidenceFactor).toBe(0.85);
      return result.score!;
    };
    expect(score(iso(expiresAt) + 1)).toBeLessThanOrEqual(score(iso(expiresAt)));
  });

  function compileAlts(observations: RouteObs[]) {
    const fixed = mkFixed({ clockSec: NOW, aggregateCirculating: { peggedUSD: 2e6 }, chainSupplyByChain: { ethereum: { current: 2e6, circulatingPrevDay: 2e6, circulatingPrevWeek: 2e6, circulatingPrevMonth: 2e6 } } });
    fixed.dexLiqMap.alpha!.exitRouteObservations = observations;
    const cov = fixed.dexLiqMap.alpha!.exitRouteObservationCoverage!;
    cov.observationCount = observations.length; cov.scoreEligibleObservationCount = observations.filter((r) => r.scoreEligible).length;
    const reb = rebuildFixed(fixed), ext = mkExt({ clockSec: NOW, registryFingerprint: reb.registryFingerprint });
    ext.assets[0]!.routeReviews = routeRevs(reb, "alpha");
    const asset = compileFacts(reb, ext).assets[0]!;
    const routes = asset.exitRoutes.map((r) => ({ ...projExit(r), gaps: asset.gaps }));
    return { routes, result: evalExit({ circulatingUsd: asset.supply.circulatingUsd, portfolioStatus: "reviewed-complete", routes, gaps: asset.gaps }, POL) };
  }

  it.each(["stale", DIAG, "weaker"] as const)("keeps the current stronger singleton when a %s observation shares its pool", (kind) => {
    for (const rev of [false, true]) {
      const strong = dexObs(NOW, { routeId: rev ? "dex:a" : "dex:z", requestedNotionalUsd: 1e5, executableUsd: 9e4, completionRatio: 0.9, executionCostBps: 10, output: USD });
      const other = { ...strong, routeId: rev ? "dex:z" : "dex:a", executableUsd: 1e4, completionRatio: 0.1, ...(kind === "stale" ? { observedAt: NOW - 501, freshnessSeconds: 501 } : {}), ...(kind === DIAG ? { scoreEligible: false } : {}) };
      const single = compileAlts([strong]);
      for (const list of [[other, strong], [strong, other]]) {
        const { routes, result } = compileAlts(list);
        expect(result).toMatchObject({ score: single.result.score, primaryRouteKey: single.result.primaryRouteKey, diversificationRouteKey: null, diversificationBonus: 0 });
        expect(result.primaryRouteKey).not.toBeNull();
        expect(result.routes.find((r) => r.routeKey === single.result.primaryRouteKey)!.included).toBe(true);
        const cap = distCap(routes, result.stressRequest!, POL);
        expect(cap.valuedExecutableUsd).toBe(9e4); expect(cap.includedRouteKeys).toHaveLength(kind === "weaker" ? 2 : 1);
      }
    }
  });

  it.each(["neither", "dex", "redemption", "both"] as const)("preserves cross-lane alternatives without duplicate capacity (%s certified)", (certLane) => {
    const rev = valExecRevs(executionReviews, POL).find((e) => e.identity.assetId === "susds-sky")!;
    const clk = Math.ceil(iso(rev.reviewedAt)), mod = POL.policy.semantic.exit.executionModels[rev.modelId]!, cert = mkCert();
    Object.assign(cert, { modelId: rev.modelId, identity: rev.identity, holder: rev.holder, reviewDigest: execRevDig(rev), observedAtSec: clk, sourceMaxAgeSec: mod.sourceMaxAgeSec, priceMaxAgeSec: mod.priceMaxAgeSec, resourceKeys: ["pool:ethereum:pool"] });
    cert.source.timestamp = clk;
    cert.observationGenerationId = domainDigest("safety-score-v10.exit-execution-source.v1", cert.source);
    Object.assign(cert.inputReference, { assetKey: rev.identity.assetId, deployment: rev.identity.deployment, decimals: rev.producer.inputDecimals, observedAtSec: clk });
    cert.inputGenerationId = execInGen(rev.identity.assetId, { requestedNotionalUsd: 1e5, maxCostBps: 200 }, cert.inputReference);
    cert.gates = mod.requiredGates.map((gateId) => ({ gateId, verdict: "passed", evidenceId: `observed:${gateId}`, observedAtSec: clk, reason: null }));
    Object.assign(cert.points[0]!, { requestedRawInput: "100000000000000000000000", executedRawInput: "100000000000000000000000", fees: [] });
    Object.assign(cert.points[0]!.outputs[0]!, { assetKey: rev.identity.outputAssetKeys[0], deployment: `${rev.producer.chain}:${rev.producer.outputToken}`, decimals: rev.producer.outputDecimals, observedAtSec: clk, rawUnits: "99900000000000000000000" });
    const obsList = (["dex", "redemption"] as const).map((lane) => dexObs(clk, {
      routeId: `${lane}:alternative`, routeFamily: lane === "dex" ? "dex-amm" : "protocol-redemption",
      requestedNotionalUsd: 1e5, executableUsd: 1e5, completionRatio: 1, executionCostBps: 10, output: USD,
      ...(certLane === lane || certLane === "both" ? { executionCertificate: cert } : {}),
    }));
    const row = mkFull({ stablecoinId: rev.identity.assetId });
    setObs(row, [obsList[1]!]);
    const fixed = stub(row, clk);
    Object.assign(fixed.dexLiqMap, { [row.stablecoinId]: singleDex(obsList[0]!) });
    const revs = routeRevs(fixed, row.stablecoinId);
    expect(revs).toHaveLength(2); expect(revs.every((r) => r.coverageClass !== DIAG)).toBe(true);
    const routes = revs.map((r) => {
      const obs = obsList.find((e) => e.routeId === r.routeId)!;
      return makeExitRoute({
        lane: r.lane, routeId: r.routeId, routeKey: `${r.lane}:${r.routeId}`, routeFamily: obs.routeFamily,
        evidenceKind: r.lane === "dex" ? SIM : LIVE,
        coverageClass: r.coverageClass, physicalResourceKeys: r.physicalResourceKeys, failureDomains: [`domain:${r.lane}`],
        ...(obs.executionCertificate ? { executionModelId: cert.modelId, executionCertificate: cert, capacityCurve: [{ ...exactCapacityPoint(1e5), executionCostBps: 10 }] } : {}),
      });
    });
    const ev = (alts: typeof routes) => evalExit({ circulatingUsd: 2e6, assetId: row.stablecoinId, clockSec: clk, routes: alts }, POL);
    const res = ev(routes);
    expect(res.routes.every((r) => r.included)).toBe(true);
    expect(res.score).toBe(Math.max(...routes.map((r) => ev([r]).score!)));
    expect(res).toMatchObject({ diversificationRouteKey: null, diversificationBonus: 0 });
    expect(ev([...routes].reverse())).toEqual(res);
    expect(distCap(routes, res.stressRequest!, POL).valuedExecutableUsd).toBe(certLane === "both" ? 1e5 : 1e6);
    if (certLane === "dex") {
      const leg = routes.filter((r) => r.lane === "redemption");
      for (const f of ["expired", DIAG] as const) {
        cert.observedAtSec = f === "expired" ? clk - mod.sourceMaxAgeSec - 1 : clk;
        cert.points[0]!.certification = f === DIAG ? DIAG : EX_LB;
        cert.points[0]!.reason = f === DIAG ? "execution-unavailable" : null;
        expect(ev(routes)).toMatchObject({ score: ev(leg).score, primaryRouteKey: leg[0]!.routeKey, diversificationRouteKey: null, diversificationBonus: 0 });
      }
    }
  });
});

describe("certified execution route outputs", () => {
  it("values raw output quantities across decimals and weights the basket by expected USD, not token units", () => {
    const r = rev0(certDexFx().f, "alpha");
    expect(r).toMatchObject({
      coverageClass: EX_LB, holderAccess: "permissionless", capacityScoringHorizon: "immediate", settlementModel: "atomic",
      output: { kind: "basket", assetKeys: [USDC, USDT], basketWeights: [{ assetKey: USDC, weight: 1 / 3 }, { assetKey: USDT, weight: 2 / 3 }], valuation: { expectedUnitValueUsd: 1, observedAtSec: NOW - 10, sourceGenerationId: "fixture:execution:1", maxAgeSec: 300 } },
    });
    expect(r.output!.valuation!.unitValueUsd).toBeCloseTo(29 / 30);
  });

  it.each(["different-notional", "different-cost", DIAG, "no-outputs", "zero-basket"] as const)("does not invent an output valuation for %s execution proof", (fault) => {
    const { f, certificate } = certDexFx(), pt = certificate.points[0]!;
    if (fault === "different-notional") { pt.requestedNotionalUsd *= 2; pt.requestedRawInput = (BigInt(pt.requestedRawInput) * 2n).toString(); }
    if (fault === "different-cost") pt.maxCostBps++;
    if (fault === DIAG) { pt.certification = DIAG; pt.reason = "execution-unavailable"; }
    if (fault === "no-outputs") pt.outputs = [];
    if (fault === "no-outputs" || fault === "zero-basket") { pt.executableUsd = 0; pt.executedRawInput = "0"; for (const l of pt.outputs) l.rawUnits = "0"; }
    const r = rev0(f, "alpha");
    expect(r.output).toBeNull();
    if (fault === "different-notional" || fault === "different-cost" || fault === DIAG) expect(r.coverageClass).toBe(DIAG);
  });

  it("retains observed single-output downside even when executable capacity is zero", () => {
    const { f, certificate } = certDexFx(), pt = certificate.points[0]!;
    pt.outputs = [{ ...pt.outputs[1]!, rawUnits: "0", unitValueUsd: 1.9 }];
    pt.executedRawInput = "0"; pt.executableUsd = 0; certificate.identity.outputAssetKeys = [USDT];
    expect(rev0(f, "alpha").output).toMatchObject({ kind: TRK, assetKeys: [USDT], basketWeights: [], valuation: { unitValueUsd: 0.95, expectedUnitValueUsd: 1 } });
  });
});

describe("reviewed undisclosed output valuation", () => {
  it.each(["mixed-collateral", "stable-single"] as const)("does not assign implicit collateral or fiat par to undisclosed %s output", (outputAssetType) => {
    const row = mkFull({ stablecoinId: USDC, outputAssetType });
    withCfg(USDC, { outputAssetType, outputAssets: undefined, unresolvedOutputAssetKeys: undefined, unresolvedOutputDisposition: "issuer-undisclosed", reviewedAt: "2026-07-01" }, () => {
      const f = stub(row);
      expect(retRed(f, USDC)[0]!.observation.output).toEqual({ kind: UNRES });
      expect(rev0(f, USDC)).toMatchObject({ output: null, unresolvedOutputResponsibility: "issuer-undisclosed" });
    });
  });
});

describe("buildSafetyScoreV9RouteReviews physical-commodity outputs", () => {
  const metalRef = (time: number, val: number, pre = val - 1): NonNullable<CompIn["directMetalReferences"]> => ({
    peggedGOLD: { observation: { pegKey: "peggedGOLD", source: "gold-api.com", cadence: "intraday", observedAtSec: time, usdPerUnit: val }, generation: "fixture-metal", preCloseUsdPerUnit: pre },
  });

  it.each([
    ["2026-10-01T12:00:00Z", "2026-10-01T11:55:00Z", true, false], ["2026-10-04T12:00:00Z", "2026-10-02T20:59:00Z", true, false],
    ["2026-10-04T12:00:00Z", "2026-10-04T11:55:00Z", false, false], ["2026-10-01T12:00:00Z", null, false, false],
    ["2026-10-04T22:10:00Z", "2026-10-04T22:05:00Z", false, true],
  ] as const)("uses the open-market or held-close metal observation %s / %s for physical capacity", (clock, obs, adm, hb) => {
    const id = "paxg-paxos", clk = iso(clock), obsAt = obs === null ? null : iso(obs);
    const row = mkFull({ stablecoinId: id, routeFamily: "offchain-issuer", routeStatus: "open", holderEligibility: "verified-customer" });
    const fixed = Object.assign(stub(row, clk), { aggregateCirculatingById: { [id]: { circulating: { peggedUSD: 2e7 } } }, directMetalReferences: obsAt === null ? {} : metalRef(obsAt, 1e3, hb ? 1e3 : 999) });
    fixed.pegDataById[id] = { pegCurrency: "GOLD", priceObservedAt: clk - DAY, pegReference: { valueUsd: 1010, usdPerTroyOunce: 1010, source: "median", contributorCount: 3, asOf: clk } } as FixedIn["pegDataById"][string];
    const p2u = structuredClone(getCfg(id)!.physicalToUsd!);
    p2u.reviewedAt = "2026-09-01";
    p2u.reviewExpiresAt = "2027-01-01";
    p2u.fees = { issuerFeeBps: 0, issuerFixedUsd: 0, deliveryUsdPerLot: 0, insuranceBps: 0, assayUsdPerLot: 0, taxBps: 0, conversionBps: 0 };
    p2u.settlementLegs = [{ leg: "issuer-release", maximumBusinessDays: 1 }];
    withCfg(id, { physicalToUsd: p2u }, () => {
      const find = () => routeRevs(fixed, id).find((e) => e.routeId === `physical-to-usd:${id}`);
      const r = find();
      expect(r?.coverageClass).toBe(adm ? "modelled-terms-lower-bound" : "diagnostic");
      if (adm) expect(r?.output?.valuation).toMatchObject({ observedAtSec: obsAt, sourceGenerationId: "fixture-metal" });
      else expect(r?.output).toBeNull();
      if (obsAt === null) { Reflect.deleteProperty(fixed, "directMetalReferences"); expect(find()?.output?.valuation).toMatchObject({ observedAtSec: clk, sourceId: "physical-to-usd-modelled-endpoint" }); }
      row.routeStatus = "paused";
      expect(find()).toMatchObject({ coverageClass: "diagnostic", output: null });
    });
  });

  it("values reviewed physical outputs without token-price or fiat substitution", () => {
    const id = "dgld-gold-token-sa", row = mkFull({ stablecoinId: id, routeFamily: "offchain-issuer", settlementModel: "days", outputAssetType: "bluechip-collateral" });
    const fixed = Object.assign(stub(row), { directMetalReferences: metalRef(NOW, 5e3) });
    fixed.pegDataById[id] = { pegCurrency: "GOLD", pegReference: { valueUsd: 1e4, usdPerTroyOunce: 5e3, source: "fallback", contributorCount: 0, asOf: NOW } } as FixedIn["pegDataById"][string];
    withCfg(id, { reviewedAt: "2026-07-13", physicalToUsd: undefined }, () => expect(rev0(fixed, id)?.output).toBeNull());
    withCfg(id, { reviewedAt: "2026-07-12", physicalToUsd: undefined, outputAssetType: "physical-commodity-delivery", physicalCommodityDelivery: { commodity: "XAU", deliverableOuncesPerToken: 1, minimumDeliveryTokens: 1, deliveryTermsUnbounded: false, feeModel: { bps: 100, flatUsd: 100, deliveryUsd: 100 }, sameNotionalEligible: false } }, (c) => {
      row.outputAssetType = "physical-commodity-delivery";
      const out = rev0(fixed, id)?.output;
      expect(out).toMatchObject({ kind: "physical-commodity-delivery", sameNotionalEligible: false, valuation: { basis: "commodity-delivery", expectedUnitValueUsd: 5e3 } });
      expect(out?.valuation?.unitValueUsd).toBeLessThan(5e3);
      c.physicalCommodityDelivery!.deliveryTermsUnbounded = true;
      const unb = rev0(fixed, id)?.output;
      expect(unb).toMatchObject({ unboundedDeliveryCap: 55, sameNotionalEligible: false });
      expect(unb!.valuation!.unitValueUsd).toBeGreaterThan(out!.valuation!.unitValueUsd);
      delete fixed.directMetalReferences.peggedGOLD;
      expect(rev0(fixed, id)?.output).toBeNull();
      Reflect.deleteProperty(fixed, "directMetalReferences");
      expect(val0(fixed, id)).toMatchObject({ expectedUnitValueUsd: 5e3, observedAtSec: NOW, sourceId: "commodity-usd-per-troy-ounce:fallback" });
    });
  });
});

describe("buildSafetyScoreV9RetainedRedemptionRoutes", () => {
  it("derives one retained route for a full-supply row without observations", () => {
    const ret = retRed(stub(mkFull()), USDC);
    expect(ret).toHaveLength(1);
    expect(ret[0]).toMatchObject({ lane: "redemption", disposition: "observed", rejection: null, observation: { routeId: `redemption:${USDC}:offchain-issuer`, routeFamily: "issuer-redemption", scoreEligible: true, evidenceKind: "documented-terms" } });
  });

  it("pairs every retained route with a matching route review", () => {
    const f = stub(mkFull()), ret = retRed(f, USDC), revs = routeRevs(f, USDC);
    expect(revs.map((r) => `${r.lane}:${r.routeId}`)).toEqual(ret.map((r) => `${r.lane}:${r.observation.routeId}`));
    expect(revs[0]).toMatchObject({ settlementModel: "atomic", settlementSlaSec: 0, modelConfidence: "medium" });
  });

  it("keeps an unmarked documented-bound route scoreable under the existing projection", () => {
    const row = mkFull(), f = stub(row);
    expect(rev0(f, row.stablecoinId)).toMatchObject({ lane: "redemption", coverageClass: EX_LB });
    expect(retRed(f, row.stablecoinId)[0]).toMatchObject({ observation: { evidenceKind: "documented-terms", scoreEligible: true } });
  });

  it("retains legal entitlement diagnostics without mutating the frozen redemption row", () => {
    const row = mkFull({ stablecoinId: "xo-exodus", settlementModel: "same-day", feeBps: 0 }), frozen = structuredClone(row), f = stub(row, utc(2026, 9, 7));
    withCfg(row.stablecoinId, {
      costModel: fixedFee(0, "Fixture same-request cost bound"),
      v9RouteReviewTerms: boundedRouteTerms(["settlement"], "2026-07-01", "Fixture terms establish cost but not a completed settlement bound.", [{ label: "Fixture terms", url: "https://issuer.example/terms", supports: ["settlement"] }]),
    }, () => {
      expect(getCfg(row.stablecoinId)?.v9RouteReviewTerms).toMatchObject({ scoringDisposition: "bounded-terms-gap", missingScoringFields: ["settlement"] });
      expect(retRed(f, row.stablecoinId)[0]!.observation).toMatchObject({ evidenceKind: "documented-terms", scoreEligible: false, executableUsd: 5e6 });
      expect(rev0(f, row.stablecoinId)).toMatchObject({ lane: "redemption", coverageClass: DIAG, executionCosts: expect.arrayContaining([expect.objectContaining({ executionCostBps: 0 })]) });
      expect(row).toEqual(frozen); expect(row).not.toHaveProperty("v9RouteReviewTerms"); expect(row).not.toHaveProperty("scoringDisposition");
    });
  });

  it.each([["capacity"], ["settlement"], ["cost"]] as const)("retains captured terms while keeping only a %s capacity gap diagnostic", (field) => {
    const row = mkFull({ feeBps: 7 }), f = stub(row), frozen = structuredClone(row);
    expect(rev0(f, row.stablecoinId)?.coverageClass).toBe(EX_LB);
    const before = retRed(f, row.stablecoinId);
    withTerms(row.stablecoinId, boundedRouteTerms([field], "2026-07-01", "The omitted terms have no reviewed bound.", [{ label: "Terms", url: "https://example.com/terms", supports: ["settlement"] }]), () => {
      const ret = retRed(f, row.stablecoinId), revs = routeRevs(f, row.stablecoinId);
      expect(ret).toEqual(before); expect(ret).toMatchObject([{ observation: { executableUsd: 5e6 } }]);
      expect(revs).toMatchObject([{ coverageClass: field === "capacity" ? DIAG : EX_LB, settlementModel: "atomic", settlementSlaSec: 0 }]);
      expect([...revs[0]!.executionCosts].sort((a, b) => a.requestedNotionalUsd - b.requestedNotionalUsd)).toEqual(costPts([[1e5, 7], [1e6, 7], [5e6, 7], [25e6, 7]]));
      expect(row).toEqual(frozen);
    });
  });

  it("uses each request point's cost before a scalar and recomputes unlike legacy requests", () => {
    const row = mkFull({ feeBps: null }), obs = obs0(row);
    obs.requestedNotionalUsd = 1e6; obs.executionCostBps = 12;
    obs.capacityCurve = [
      exactCapacityPoint(1e5, 111),
      exactCapacityPoint(1e6),
      exactCapacityPoint(5e6),
      { requestedNotionalUsd: 1e6, maxCostBps: 100, executableUsd: 1e6, completionRatio: 1 },
    ];
    setObs(row, [obs]);
    withCfg(row.stablecoinId, { costModel: { kind: "fee-bps", feeBps: 10, minFeeUsd: 1e3, gasOrBridgeCostUsd: 100 }, v9RouteCostTerms: { feeBpsMax: 10 } }, () => {
      expect(rev0(stub(row), row.stablecoinId).executionCosts).toEqual(expect.arrayContaining([
        { requestedNotionalUsd: 1e5, maxCostBps: 200, executionCostBps: 111 }, { requestedNotionalUsd: 1e6, maxCostBps: 200, executionCostBps: 12 },
        { requestedNotionalUsd: 5e6, maxCostBps: 200, executionCostBps: expect.closeTo(10.2, 10) }, { requestedNotionalUsd: 1e6, maxCostBps: 100, executionCostBps: 11 },
      ]));
    });
  });

  it.each([{ feeBpsMin: 25 }, { minFeeUsd: 1e3 }])("withholds a same-notional cost bound for minimum-only fees %j", (min) => {
    const row = mkFull({ feeBps: null });
    withCfg(row.stablecoinId, { costModel: { kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula", ...min }, v9RouteCostTerms: undefined }, () => {
      expect(rev0(stub(row), row.stablecoinId)).toMatchObject({ feeEvidence: "disclosed-unquantified" });
    });
  });

  it("preserves the captured redemption model-confidence rollup", () => {
    expect(rev0(stub(mkFull({ modelConfidence: "high" })), USDC)).toMatchObject({ lane: "redemption", executionCertainty: "bounded", modelConfidence: "high" });
  });

  it("projects reviewed fixed and minimum fees when captured rows omit feeBps", () => {
    const u = mkFull({ stablecoinId: USDT, feeBps: null, feeConfidence: "undisclosed-reviewed", feeModelKind: "documented-variable" });
    expect(rev0(stub(u), USDT).executionCosts).toEqual(expect.arrayContaining(costPts([[1e5, 100], [1e6, 10], [5e6, 10], [25e6, 10]])));
    const o = mkFull({ stablecoinId: "ousd-origin-protocol", feeBps: null });
    expect([...rev0(stub(o), o.stablecoinId).executionCosts].sort((a, b) => a.requestedNotionalUsd - b.requestedNotionalUsd)).toEqual(costPts([[1e5, 0], [1e6, 0], [5e6, 0], [25e6, 0]]));
  });

  it("projects conservative USDT-only reviewed constraints without changing the captured row", () => {
    const row = mkFull({ stablecoinId: USDT, settlementModel: "same-day", settlementDelaySec: undefined, minRedeemUsd: undefined, holderEligibility: "verified-customer" });
    expect(rev0(stub(row), USDT)).toMatchObject({ holderAccess: "institutional-eligible", settlementModel: "bounded-delay", settlementSlaSec: null, settlementHorizonSec: 14 * DAY, minRedeemUsd: 1e5 });
    expect(row).toMatchObject({ settlementModel: "same-day", holderEligibility: "verified-customer" });
    expect(row.minRedeemUsd).toBeUndefined();
  });

  it.each([
    ["current review", NOW, { settlementModel: "bounded-delay", settlementSlaSec: 2 * DAY }, 14 * DAY],
    ["expired review", utc(2027, 6, 2), { settlementModel: "bounded-delay", settlementSlaSec: null, settlementHorizonSec: 14 * DAY }, null],
  ] as const)("projects %s settlement terms without widening captured bounds", (_sc, clk, exp, retH) => {
    const row = mkFull({ stablecoinId: USDC, settlementModel: "days", settlementDelaySec: undefined }), f = stub(row, clk);
    withTerms(row.stablecoinId, FAST_SETTLE, () => {
      expect(rev0(f, row.stablecoinId)).toMatchObject(exp);
      if (retH !== null) { expect(retRed(f, row.stablecoinId)[0]?.observation.settlementHorizonSec).toBe(retH); expect(rev0(f, row.stablecoinId)?.settlementHorizonSec).toBe(2 * DAY); }
    });
  });

  it("expires a favorable settlement after the producer persisted its current reviewed model", () => {
    const id = USDC;
    withTerms(id, { ...FAST_SETTLE, settlementModel: "atomic", settlementDelaySec: 0 }, () => {
      const cur = utc(2026, 7, 26), stale = utc(2027, 7, 26), ps = resSettle(getCfg(id)!, cur);
      const row = mkFull({ stablecoinId: id, settlementModel: ps, settlementDelaySec: 0 });
      expect(ps).toBe("atomic");
      expect(rev0(stub(row, cur), id)).toMatchObject({ settlementModel: "atomic", settlementSlaSec: 0 });
      expect(rev0(stub(row, stale), id)).toMatchObject({ settlementModel: "bounded-delay", settlementSlaSec: null, settlementHorizonSec: 14 * DAY });
    });
  });

  it("keeps pinned redemption fee and output valuation separate in the route review", () => {
    const row = mkFull({ stablecoinId: "fpi-frax", feeBps: null });
    setObs(row, [{ ...obs0(row), output: trk("frax-frax"), evidenceKind: LIVE, executionCostBps: 30, ...exitOutputValue(0.98836526, "protocol-redeem", NOW), observedAt: NOW, confidence: "high", allInCostBps: 145.9983578, modelConfidence: "high", scoreEligible: true }]);
    const f = stub(row);
    setRawPeg(f, { "frax-frax": { currentDeviationBps: -500, priceObservedAt: NOW } });
    const rev = rev0(f, row.stablecoinId);
    expect(rev.executionCosts).toEqual(costPts([[1e5, 200], [1e6, 200], [5e6, 30], [25e6, 200]]));
    expect(rev).toMatchObject({ executionCertainty: "bounded", modelConfidence: "high", output: { kind: TRK, valuation: { basis: "price", referenceAssetKey: "frax-frax", unitValueUsd: 0.98836526, sourceId: "protocol-redeem", confidence: "high" } } });
  });

  it("keeps HBD payout cost unquantified even when a frozen row claims a zero fixed fee", () => {
    expect(getCfg("hbd-hive")!.costModel).toMatchObject({ kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula" });
    const row = mkFull({ stablecoinId: "hbd-hive", settlementModel: "days", feeBps: 0, feeConfidence: "fixed", feeModelKind: "fixed-bps" });
    const rev = rev0(stub(row, utc(2026, 9, 6)), row.stablecoinId);
    expect(rev).toMatchObject({ feeEvidence: "disclosed-unquantified", settlementSlaSec: null });
    expect(rev.executionCosts.length).toBeGreaterThan(0);
    expect(rev.executionCosts.every((p) => p.executionCostBps === p.maxCostBps)).toBe(true);
    expect(row).toMatchObject({ feeBps: 0, feeModelKind: "fixed-bps" });
  });

  it("admits live execution without requiring an onchain status-source label", () => {
    const row = liveDirect("static-config");
    expect(row.capacityProfile?.exitRouteObservations?.[0]?.scoreEligible).toBe(true);
    expect(revR(row)).toMatchObject({ lane: RED, coverageClass: EX_LB, modelConfidence: "high" });
  });

  it.each([["unknown", "static-config"]] as const)("admits positive execution despite %s/%s labels", (rs, rss) => {
    const row = liveDirect(rss), id = row.stablecoinId;
    row.routeStatus = rs;
    Object.assign(row.capacityProfile!.exitRouteObservations![0]!, { scoreEligible: false, observedAt: NOW, freshnessSeconds: 0 });
    const { comp } = compileRed(id, row, NOW, "redemption:unscored-positive-capacity", (f) => {
      f.dexLiqMap[id]!.exitRouteObservations = [];
      Object.assign(f.dexLiqMap[id]!.exitRouteObservationCoverage!, { retainedPoolCount: 0, observationCount: 0, scoreEligibleObservationCount: 0, scoreEligiblePoolCount: 0, scoreEligibleCapabilityPoolCount: 0 });
    });
    const res = evalExit({ circulatingUsd: comp.supply.circulatingUsd, portfolioStatus: "reviewed-complete", routes: comp.exitRoutes.map(projExit) }, POL);
    expect(comp.exitRoutes[0]!).toMatchObject({ scoreEligible: false, coverageClass: EX_LB });
    expect(comp.exitRoutes[0]!.capacityCurve.some((p) => p.executableUsd > 0)).toBe(true);
    expect(res.routes[0]).toMatchObject({ included: true }); expect(res.score).toBeGreaterThan(0); expect(res.reasons).not.toContain("no-viable-exit-path");
  });

  it.each(["onchain", "protocol-api"] as const)("keeps %s-sourced live-direct evidence scoreable", (rss) => {
    expect(revR(liveDirect(rss))).toMatchObject({ lane: RED, coverageClass: EX_LB, modelConfidence: "high" });
  });

  it("carries a live 30-day queue and its capacity constraints into the v9 route review", () => {
    const row = liveDirect("protocol-api"), obs = row.capacityProfile!.exitRouteObservations![0]!;
    Object.assign(row, { settlementModel: "queued", queueEnabled: true, settlementDelaySec: 30 * DAY, queueDepthUsd: 12e6, dailyLimitUsd: 5e6, minRedeemUsd: 1e5 });
    row.capacityProfile = { ...row.capacityProfile!, scoringHorizon: "queued", dailyLimitUsd: 5e6, queuedUsd: 12e6, exitRouteObservations: [{ ...obs, settlementHorizonSec: 30 * DAY, scoreEligible: false }] };
    expect(revR(row)).toMatchObject({ lane: RED, capacityScoringHorizon: "queued", settlementModel: "queued", settlementSlaSec: 30 * DAY, queueDepthUsd: 12e6, dailyLimitUsd: 5e6, minRedeemUsd: 1e5 });
  });

  it("projects the eEARN atomic producer route onto its unbounded queued v9 review", () => {
    const row = liveDirect("onchain"), obs = row.capacityProfile!.exitRouteObservations![0]!;
    row.stablecoinId = "eearn-ember";
    setObs(row, [{ ...obs, routeId: "redemption:eearn-ember:stablecoin-redeem", scope: { kind: "protocol", protocol: "eearn-ember", chain: "ethereum" }, output: trk(USDC), settlementHorizonSec: 300, settlementBoundUnproven: true, scoreEligible: false }]);
    expect(row).toMatchObject({ settlementModel: "atomic", queueEnabled: false });
    expect(revR(row)).toMatchObject({ lane: RED, settlementModel: "queued", settlementSlaSec: null, settlementHorizonSec: 30 * DAY, coverageClass: EX_LB });
    expect(row.capacityProfile?.exitRouteObservations?.[0]?.settlementBoundUnproven).toBe(true);
  });

  it("values a resolved stable-basket output at the weakest component's price", () => {
    const { f } = redFx({ rowOverrides: { stablecoinId: DAI }, output: trk(USDC, USDT), pegDataById: { [USDC]: { currentDeviationBps: 2, priceObservedAt: NOW }, [USDT]: { currentDeviationBps: -14, priceObservedAt: NOW } } });
    expect(rev0(f, DAI).output).toMatchObject({ kind: TRK, assetKeys: [USDC, USDT], valuation: { basis: "price", referenceAssetKey: USDT, unitValueUsd: 1 - 14 / 1e4, confidence: "medium" } });
    setPeg(f, { [USDC]: { currentDeviationBps: 2, priceObservedAt: NOW } });
    expect(val0(f, DAI)).toBeNull();
  });

  it("compares non-USD basket components by value-to-expectation ratio", () => {
    const { f } = redFx({ rowOverrides: { stablecoinId: DAI }, output: trk(THBILL, USDT), pegDataById: { [USDT]: { currentDeviationBps: -14, priceObservedAt: NOW } } });
    f.navPriceById = { [THBILL]: outputPrice(0.8, "non-usd-nav-fixture", NOW) };
    expect(val0(f, DAI)).toMatchObject({ referenceAssetKey: USDT, unitValueUsd: 1 - 14 / 1e4, expectedUnitValueUsd: 1 });
  });

  it("preserves USD0 mixed-collateral identities through the reviewed route output", () => {
    const row = mkFull({ stablecoinId: "usd0-usual", routeFamily: "stablecoin-redeem", outputAssetType: "mixed-collateral" });
    setObs(row, [obs0(row)]);
    expect(revR(row).output).toMatchObject({ kind: "collateral", assetKeys: ["asset:m", "asset:ustbl", "asset:usyc"], valuation: { referenceAssetKey: "asset:m", unitValueUsd: 1, expectedUnitValueUsd: 1, sourceId: "report-cards-dex-usd-normalized" } });
  });

  const deuroRow = { stablecoinId: "deuro-deuro", routeFamily: "collateral-redeem" as const, outputAssetType: "stable-basket" as const };
  it.each([[utc(2026, 7, 11, 12), undefined], [utc(2026, 7, 12, 12), undefined], [utc(2026, 7, 13, 0, 0, 1), "producer-failed"]] as const)(
    "projects unresolved-output ownership at %s",
    (clockSec, exp) => {
      const { f, row } = redFx({ rowOverrides: deuroRow, clockSec, observationClockSec: utc(2026, 6, 13, 12) });
      expect(rev0(f, row.stablecoinId)?.unresolvedOutputResponsibility).toBe(exp);
    },
  );

  it("prices a reviewed vault-bridge basket through each receipt's underlying", () => {
    const assetKeys = ["asset:vbusdc", "asset:vbusdt", DAI];
    withCfg(deuroRow.stablecoinId, { unresolvedOutputAssetKeys: assetKeys }, () => {
      const pegDataById = { [USDC]: { currentDeviationBps: 3 }, [USDT]: { currentDeviationBps: -21 }, [DAI]: { currentDeviationBps: -4 } };
      const { f, row } = redFx({ rowOverrides: deuroRow, pegDataById, output: { kind: "unresolved-basket", assetKeys } });
      expect(rev0(f, row.stablecoinId).output).toMatchObject({
        kind: "basket", assetKeys,
        valuation: { basis: "price", referenceAssetKey: "asset:vbusdt", unitValueUsd: 1 - 21 / 1e4, expectedUnitValueUsd: 1, sourceId: "safety-score-v9-extension-fixed-rate-receipt", confidence: "medium" },
      });
      const { [USDT]: _d, ...rest } = f.pegDataById;
      setPeg(f, rest);
      expect(rev0(f, row.stablecoinId).output).toBeNull();
    });
  });

  it("leaves an unresolved basket unresolved when a leg has no reviewed conversion", () => {
    const { f, row } = redFx({ rowOverrides: deuroRow, pegDataById: { [USDC]: { currentDeviationBps: -5, priceObservedAt: NOW } }, clockSec: utc(2026, 7, 13, 0, 0, 1) });
    const rev = rev0(f, row.stablecoinId);
    expect(rev).toMatchObject({ output: null, unresolvedOutputResponsibility: "producer-failed" });
    expect((rev.physicalResourceKeys ?? []).some((k) => k.startsWith("execution-endpoint:"))).toBe(false);
  });

  it("binds multichain DAI to the observed LitePSM chain through the captured fact", async () => {
    const row = await buildRedEntry({} as D1Database, DAI, getCfg(DAI)!, 20e6, null, NOW, {
      reserveSnapshotMetadata: liveSnapshot(DAI, { freshnessMode: "not-applicable", redemption: {
        capacityUsd: 5e6, capacityKind: "live-direct", freshnessKind: "same-run-onchain",
        routeStatus: "open", routeStatusSource: "onchain", executionChain: "ethereum", sharedResourceKey: "sky-pocket",
      } }, { fetchedAt: NOW }),
    });
    expect(row.capacityProfile!.exitRouteObservations![0]).toMatchObject({
      scope: { kind: "protocol", chain: "ethereum" }, commonModeKeys: expect.arrayContaining(["chain:ethereum"]),
    });
    const { comp } = compileRed(DAI, row, NOW, "redemption:litepsm", f => {
      const curve = f.dexLiqMap[DAI]!.exitRouteObservations![0]!;
      curve.scope = { kind: "chain-contract", protocol: "curve", chain: "Ethereum", contractOrPoolId: "dai-usdc" };
      curve.output = trk(USDC);
      f.pegDataById[USDC] = { ...f.pegDataById[DAI]!, id: USDC, symbol: "USDC", currentDeviationBps: 0 };
    });
    const routes = comp.exitRoutes.map(projExit), psm = routes.find(r => r.lane === RED)!;
    expect(psm.physicalResourceKeys).toContain("sky-pocket");
    expect(psm.failureDomains).toContain("chain:ethereum");
    const result = evalExit({ circulatingUsd: 20e6, routes }, POL);
    expect(result.routes.every(r => r.included)).toBe(true);
    expect(result.score).toBe(Math.max(...routes.map(route => evalExit({ circulatingUsd: 20e6, routes: [route] }, POL).score!)));
    expect(result.diversificationRouteKey).toBeNull();
    expect(result.diversificationBonus).toBe(0);
  });

  async function scoreObserved(id: string, key: string, bps: number, issued: number, clk: number, executableRedemptionObservation: Awaited<ReturnType<typeof observeRoute>>, circulatingUsd = issued) {
    const row = await buildRedEntry({} as D1Database, id, getCfg(id)!, issued, null, clk, { executableRedemptionObservation, exitExecutionReviews: [],
      executableObserverValuation: { outputAssetKey: key, priceUsd: 1 + bps / 10_000, observedAt: clk } });
    const { comp } = compileRed(id, row, clk, "redemption:observed", f => {
      f.pegDataById[key] = { ...f.pegDataById[id]!, id: key, currentDeviationBps: deriveDepegSignal(1 + bps / 10_000, 1)!.bps, priceObservedAt: clk };
    });
    return { row, trace: evalExit({ circulatingUsd, routes: comp.exitRoutes.map(projExit), gaps: comp.gaps }, POL).routes.find(r => r.lane === RED)! };
  }

  it.each([[0, 2e6], [-100, 2e6], [-100, 8_000], [100, 8_000]])("charges a %s bps USDC price once on the USDh reserve with %s USDh issued", async (bps, issued) => {
    const priceUsd = 1 + bps / 10_000;
    const { row, trace } = await scoreObserved("usdh-hermetica", USDC, bps, issued, V9_CLK, {
      capacityRaw: 8_547_877_507n, capacitySource: "reserve", capacityState: "measured", outputAssetKeys: [USDC],
      underlyingDecimals: 6, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain",
      routeStatusReason: "fixture", holderEligibility: "whitelisted-primary", feeBps: 0, allInFeeBps: 1, settlementDelaySec: 0,
      blockNumber: 1, sourceTimestamp: V9_CLK, sourceUrls: ["https://docs.hermetica.fi/"], diagnostics: {},
    }, 2e6);
    expect(row.immediateCapacityUsd).toBeCloseTo(Math.min(8_547.877507 * priceUsd, issued), 1);
    expect(trace.capacityPoint!.executableUsd).toBeCloseTo(Math.min(8_547.877507, issued) * Math.min(priceUsd, 1), 1);
  });

  it.each([[0, 1_161_907.79857, 148.03], [-51.9, 872_739.22, 133.66], [-156.5, 347_287.09, 184.78], [-178.1, 115_587.04, 199.6], [-100, 868_528.17, 181.66]])("scores the largest ONyc sale that stays affordable with USDG at %s bps, not the 7.08M vault balance", async (bps, coins, cost) => {
    const { block, calls, identities } = readGzipJsonFixture<{ block: { number: number; timestamp: number; hash: Hex }; identities: { address: string; codeHash: Hex }[]; calls: { target: string; callData: string; returnData: Hex | null }[] }>(
      new URL("../../cron/reserve-adapters/__tests__/fixtures/onre-onyc-observer-pinned.json.gz", import.meta.url));
    const nowSec = block.timestamp + 30;
    const { trace } = await scoreObserved("onyc-onre", "usdg-paxos", bps, 200e6, nowSec, await observeRoute("onyc-onre", ONYC.inputContract, new AbortController().signal, undefined, { nowSec, client: {
      blockNumber: async () => block.number, blockTimestamp: async () => block.timestamp, blockHeader: async () => block, storage: async () => null,
      codeHash: async address => identities.find(row => row.address === address.toLowerCase())?.codeHash ?? null,
      multicall: async reads => reads.map(({ label, target, callData }) => {
        const hit = calls.find(row => row.target === target.toLowerCase() && row.callData === callData.toLowerCase())?.returnData;
        return { label, success: hit != null, returnData: hit ?? "0x" };
      }),
    } }, ONYC.observerId));
    expect(trace.included).toBe(true);
    expect(trace.capacityPoint!.executableUsd).toBeCloseTo(coins, 1);
    expect(trace.capacityPoint!.allInCostBps ?? trace.capacityPoint!.executionCostBps).toBeCloseTo(cost, 1);
  });

  it.each([0, 1])("charges the reviewed lisUSD fee on legacy points with %s bp payout loss", loss => withCfg("lisusd-lista", { reviewedAt: "2026-07-01" }, () => {
    const id = "lisusd-lista", config = getCfg(id)!;
    const row = mkFull({ stablecoinId: id, routeFamily: config.routeFamily, accessModel: config.accessModel,
      executionModel: config.executionModel, outputAssetType: config.outputAssetType, feeBps: null, holderEligibility: "any-holder" });
    const capacityProfile = row.capacityProfile = { ...row.capacityProfile!, scoringUsd: 5e5,
      scoringHorizon: "daily" as const, modeledExitSizeUsd: 1e6 };
    const obs = buildRedObs({ ...row, config, capacityProfile, scoringCapacityUsd: 5e5,
      supplyUsd: 20e6, resolvedFeeBps: null, now: NOW })!;
    delete obs.executionCostBps;
    for (const p of obs.capacityCurve!) delete p.executionCostBps;
    setObs(row, [obs]);
    const { comp } = compileRed(id, row, NOW, "redemption:lista", f => {
      for (const key of [USDC, USDT]) f.pegDataById[key] = { ...f.pegDataById[id]!, id: key,
        currentDeviationBps: -loss, priceObservedAt: NOW, priceUpdatedAt: NOW };
    });
    const route = projExit(comp.exitRoutes.find(r => r.lane === RED)!);
    const trace = evalExit({ circulatingUsd: 20e6, routes: [route], gaps: comp.gaps }, POL).routes[0]!;
    expect(trace.included).toBe(loss === 0);
    if (!loss) expect(trace).toMatchObject({ costEvidence: "measured", components: { cost: 0 } });
    for (const p of route.capacityCurve) expect(p.allInCostBps).toBeCloseTo(200 + loss);
  }));

  function deuro(lossBps: number, feeBps: number | null, delayed: boolean, basis: "gross-input" | "valued-output", inventory = 10_150) {
    const id = "deuro-deuro", config = getCfg(id)!, retention = 1 - lossBps / 10_000;
    const settlementModel = delayed ? "same-day" : "atomic";
    const row = mkFull({ stablecoinId: id, routeFamily: config.routeFamily, accessModel: config.accessModel,
      executionModel: config.executionModel, outputAssetType: "stable-basket", feeBps, settlementModel,
      sourceMode: "dynamic", provider: "reserve-sync-metadata", capacityConfidence: "live-direct",
      capacityKind: "live-direct-bounded", modelConfidence: "high", holderEligibility: "any-holder" });
    const scoringUsd = inventory * (basis === "valued-output" ? retention : 1);
    const capacityProfile = row.capacityProfile = { ...row.capacityProfile!, scoringUsd,
      scoringHorizon: delayed ? "daily" as const : "immediate" as const, modeledExitSizeUsd: 1e6 };
    const obs = buildRedObs({
      ...row, config: { ...config, settlementModel, costModel: feeBps === null
        ? { kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula" }
        : fixedFee(feeBps, "fixture") },
      capacityProfile, scoringCapacityUsd: scoringUsd, supplyUsd: 20e6, capacityValueBasis: basis,
      resolvedFeeBps: feeBps, freshnessKind: "same-run-onchain", evidenceObservedAt: NOW, now: NOW,
      outputValuation: { unitValueUsd: retention * 1.15, expectedUnitValueUsd: 1.15, observedAt: NOW,
        sourceId: "collateral-positions-api:deuro-bridge-basket:test",
        basketWeights: config.unresolvedOutputAssetKeys!.map(assetId => ({ assetId, weight: assetId === EURC ? 1 : 0 })) },
    })!;
    setObs(row, [obs]);
    return { row, obs };
  }

  function scoreDeuro(row: RedEnt) {
    const { comp } = compileRed(row.stablecoinId, row, NOW, "redemption:deuro");
    const routes = comp.exitRoutes.map(projExit);
    const result = evalExit({ circulatingUsd: 20e6, routes, gaps: comp.gaps }, POL);
    const trace = result.routes.find(r => r.lane === RED)!;
    return { result, trace, route: routes.find(r => r.lane === RED)! };
  }

  it.each([false, true])("applies the all-in budget to every dEURO point (delayed %s)", delayed => {
    for (const total of [199, 200, 201, 500]) {
      for (const fee of [0, 50, total]) {
        const { row, obs } = deuro(total - fee, fee, delayed, "gross-input");
        const passes = total <= 200;
        expect(obs.scoreEligible).toBe(passes && !delayed);
        expect(obs.capacityCurve!.every(p => p.executableUsd === (passes ? 10_150 : 0))).toBe(true);
        if (!passes) for (const p of obs.capacityCurve!) expect(p.allInCostBps).toBeCloseTo(total);
        const { result, trace, route } = scoreDeuro(row);
        expect(trace.included).toBe(passes);
        if (passes) {
          expect(trace.rawSameNotionalCostBps).toBeCloseTo(total);
          expect(trace.components!.cost).toBeCloseTo(100 - total / 2);
        } else {
          expect(result.primaryRouteKey).not.toBe(route.routeKey);
          expect(result.diversificationRouteKey).toBeNull();
          expect(result.routes.find(r => r.lane === "dex")!.included).toBe(true);
        }
      }
    }
  });

  it("keeps unknown fees distinct from a known payout breach or missing price clock", () => {
    const { row, obs } = deuro(100, null, true, "valued-output");
    expect(scoreDeuro(row).trace).toMatchObject({ included: true, rawSameNotionalCostBps: null, components: { cost: 50 } });
    delete obs.outputUnitValueObservedAt;
    expect(scoreDeuro(row).trace.included).toBe(false);
    expect(scoreDeuro(deuro(500, null, true, "valued-output").row).trace.included).toBe(false);
  });

  it("does not relax an explicit rejection in a frozen, positive fee-only curve", () => {
    const { row, obs } = deuro(0, 0, true, "gross-input");
    obs.allInCostBps = 500;
    const { trace, route } = scoreDeuro(row);
    expect(trace.included).toBe(false);
    expect(route.capacityCurve.find(p => p.requestedNotionalUsd === 1e6)!.executableUsd).toBe(0);
    expect(route.capacityCurve.find(p => p.requestedNotionalUsd === 1e5)!.executableUsd).toBe(10_150);
  });

  it.each([2e6, 995_000])("clips premium dEURO proceeds after recovering $%s of gross inventory", inventory => {
    const { trace, route } = scoreDeuro(deuro(-100, 0, false, "valued-output", inventory).row);
    const gross = scoreDeuro(deuro(-100, 0, false, "gross-input", inventory).row);
    expect(trace.capacityPoint!.executableUsd).toBeCloseTo(Math.min(1e6, inventory));
    expect(route.capacityCurve).toEqual(gross.route.capacityCurve);
  });

  it.each([0, 100])("values a pinned nine-member basket once at %s bps loss", loss => {
    const { row, obs } = deuro(loss, 0, false, "valued-output");
    expect(revR(row)?.output).toMatchObject({ kind: "basket", assetKeys: [...obs.output.assetKeys!].sort(),
      basketWeights: [{ assetKey: EURC, weight: 1 }], valuation: { basis: "price", expectedUnitValueUsd: 1.15,
        unitValueUsd: obs.outputUnitValueUsd, sourceId: obs.outputUnitValueSourceId, observedAtSec: NOW, confidence: "high" } });
    const { trace, route, result } = scoreDeuro(row);
    expect(trace.capacityPoint!.executableUsd).toBeCloseTo(10_150 * (1 - loss / 10_000));
    expect(distCap([route], result.stressRequest!, POL).valuedExecutableUsd).toBeCloseTo(trace.capacityPoint!.executableUsd);
    expect(trace.components).toEqual(scoreDeuro(deuro(loss, 0, false, "gross-input").row).trace.components);
    delete obs.capacityValueBasis;
    expect(scoreDeuro(row).trace.included).toBe(false);
  });

  it.each([
    ["srusd-reservoir", USDC, {}, { [USDC]: { currentDeviationBps: -3, priceObservedAt: NOW } }, 0.9997],
    ["zys-zephyr-protocol", "zsd-zephyr-protocol", { outputAssetType: "stable-single" as const }, { "zsd-zephyr-protocol": { currentDeviationBps: 0, priceObservedAt: NOW, pegScore: 100, activeDepeg: false, eventCount: 0, worstDeviationBps: null } }, 1],
  ] as const)("values %s through its tracked %s output", (id, outId, ov, pegDataById, expVal) => {
    const { f } = redFx({ rowOverrides: { stablecoinId: id, routeFamily: "stablecoin-redeem", accessModel: "permissionless-onchain", holderEligibility: "any-holder", ...ov }, output: trk(outId), pegDataById });
    expect(rev0(f, id)?.output).toMatchObject({ kind: TRK, assetKeys: [outId], valuation: { basis: "price", referenceAssetKey: outId, unitValueUsd: expVal, expectedUnitValueUsd: 1, sourceId: PEG_SRC } });
  });

  it("retains ZYS's tracked ZSD identity without inventing a price from quiet peg history", () => {
    const { f } = redFx({ rowOverrides: { stablecoinId: "zys-zephyr-protocol", routeFamily: "stablecoin-redeem", accessModel: "permissionless-onchain", holderEligibility: "any-holder", outputAssetType: "stable-single" }, output: trk("zsd-zephyr-protocol"), pegDataById: { "zsd-zephyr-protocol": { currentDeviationBps: null, pegScore: 100, activeDepeg: false, eventCount: 0, worstDeviationBps: null } } });
    expect(rev0(f, "zys-zephyr-protocol")?.output).toMatchObject({ kind: TRK, assetKeys: ["zsd-zephyr-protocol"], valuation: null });
  });

  it("uses a complete source-bound producer valuation for CUSD when WTGXX has no peg row", () => {
    const reviewed = mkFull({ stablecoinId: "cusd-cap", routeFamily: "basket-redeem", accessModel: "permissionless-onchain", settlementModel: "atomic", executionModel: "deterministic-basket", outputAssetType: "stable-basket", feeBps: 0 });
    const row = { ...reviewed, sourceMode: "dynamic", routeStatusSource: "onchain", capacityConfidence: "live-direct", capacityKind: "live-direct-bounded", modelConfidence: "high" } satisfies RedEnt;
    row.capacityProfile = { ...row.capacityProfile!, scoringUsd: 3e7, scoringHorizon: "immediate", exitRouteObservations: [{ ...obs0(reviewed), output: { ...trk(USDC, "wtgxx-wisdomtree"), basketWeights: [{ assetId: USDC, weight: 0.93 }, { assetId: "wtgxx-wisdomtree", weight: 0.07 }] }, evidenceKind: LIVE, confidence: "high", executionCostBps: 0, ...exitOutputValue(0.999983, "cap-vault:chainlink-nav:0xd13cb763c43b5c058e7ec40176962c5030f4eb49", NOW - 120), allInCostBps: 0.17, scoreEligible: true, observedAt: NOW, freshnessSeconds: 0 }] };
    const f = stub(row);
    setRawPeg(f, { [USDC]: { currentDeviationBps: 2, priceObservedAt: NOW } });
    expect(rev0(f, "cusd-cap")?.output).toMatchObject({ basketWeights: [{ assetKey: USDC, weight: 0.93 }, { assetKey: "wtgxx-wisdomtree", weight: 0.07 }], valuation: { basis: "price", referenceAssetKey: "basket:redemption:cusd-cap:basket-redeem", unitValueUsd: 0.999983, expectedUnitValueUsd: 1, sourceId: "cap-vault:chainlink-nav:0xd13cb763c43b5c058e7ec40176962c5030f4eb49", observedAtSec: NOW - 120, confidence: "high" } });
    setRawPeg(f, { [USDC]: { currentDeviationBps: -5, priceObservedAt: NOW } });
    expect(val0(f, "cusd-cap")).toMatchObject({ referenceAssetKey: USDC, unitValueUsd: 0.9995, sourceId: PEG_SRC, confidence: "medium" });
  });

  it("values production-shaped tracked DEX output aliases by canonical stablecoin id", () => {
    const { f, route } = dexFx({
      assetId: IN,
      routeOverrides: { routeId: "dex:asset-input:dl:ethereum%3Afp%3Aethereum%3Acurve%3Apool:ethereum%3A0xfa2b947eec368f42195f24f36d2af29f7c24cec2", output: { ...trk("usdf-falcon"), assetKeys: ["ethereum:0xfa2b947eec368f42195f24f36d2af29f7c24cec2"] }, ...exitOutputValue(0.95, DEX_SRC, NOW) },
      pegDataById: { "usdf-falcon": { pegCurrency: "USD", currentDeviationBps: -12, priceObservedAt: NOW } },
    });
    expect(routeRevs(f, IN)).toEqual([expect.objectContaining({ lane: "dex", routeId: route.routeId, modelConfidence: "medium", coverageClass: "exact-complete", output: expect.objectContaining({ kind: TRK, assetKeys: ["usdf-falcon"], valuation: expect.objectContaining({ referenceAssetKey: "usdf-falcon", unitValueUsd: 0.9988, expectedUnitValueUsd: 1, sourceId: PEG_SRC }) }) })]);
  });

  it("uses a source-bound exact DEX output reference when peg and NAV valuation are unavailable", () => {
    const { f, route } = dexFx({
      assetId: "scrvusd-curve",
      routeOverrides: { routeId: "dex:scrvusd-curve:dl:ethereum%3Ausdaf-output", executableUsd: 31_206.39, completionRatio: 0.03120639, output: trk(USDAF), ...exitOutputValue(0.9975, DEX_SRC, NOW - 30) },
      pegDataById: { [USDAF]: { pegCurrency: "USD", currentDeviationBps: null, pegScore: 75, activeDepeg: false, eventCount: 103, worstDeviationBps: -223 } },
    });
    const v = (i: CompIn = f) => val0(i, "scrvusd-curve");
    expect(v()).toMatchObject({ basis: "price", referenceAssetKey: USDAF, unitValueUsd: 0.9975, expectedUnitValueUsd: 1, sourceId: DEX_SRC, observedAtSec: NOW - 30, confidence: "high" });
    route.outputUnitValueObservedAt = NOW + 61; expect(v()).toBeNull();
    route.outputUnitValueObservedAt = NOW - 30;
    setPeg(f, { [USDAF]: { pegCurrency: "EUR", currentDeviationBps: null, pegReference: null } }); expect(v()).toBeNull();
    route.outputUnitValueUsd = 1.1583;
    setPeg(f, { [USDAF]: { pegCurrency: "EUR", currentDeviationBps: null, pegReference: { valueUsd: 1.17, source: "fx", contributorCount: 1, asOf: NOW - 60 } } });
    expect(v()).toMatchObject({ expectedUnitValueUsd: 1.17 });
    expect(v(Object.assign(f, { pegEvidenceById: { other: { lastAffectedAtSec: NOW - 600 } } }))).toMatchObject({ expectedUnitValueUsd: 1.17 });
    f.pegDataById.other = { ...f.pegDataById[USDAF]!, admittedDeviationBps: null }; expect(v()).toBeNull();
    delete f.pegDataById.other;
    expect(v(Object.assign(f, { pegEvidenceById: {} }))).toBeNull();
    expect(v(withFx(f, USDAF))).toMatchObject({ unitValueUsd: 1.1583, expectedUnitValueUsd: 1.17, sourceId: DEX_SRC });
  });

  it.each([
    [{}, true, false], [{ outputUnitValueUsd: undefined }, false, false], [{ outputUnitValueSourceId: undefined }, false, false],
    [{ outputUnitValueSourceId: "protocol-par" }, false, false], [{ outputUnitValueObservedAt: undefined }, false, false],
    [{ outputUnitValueObservedAt: NOW - 1801 }, false, false], [{ outputUnitValueObservedAt: NOW + 1 }, false, false],
    [{ observedAt: NOW - 61 }, false, false], [{ outputUnitValueUsd: 2.01 }, false, false],
    [{ outputUnitValueSourceId: "dex-amm-output-reference:curve:source-token-usd" }, true, true],
  ])("shares tracked pin admission without sharing lane precedence: %o", (pin, valid, dexOnlyRej) => {
    for (const lane of ["dex", RED] as const) {
      const output = trk(USDT), pegDataById = { [USDT]: { pegCurrency: "USD", currentDeviationBps: null } };
      const dex = lane === "dex" ? dexFx({ assetId: DAI, routeOverrides: { routeId: `dex:${DAI}:pin`, output }, pegDataById }) : null;
      const red = lane === RED ? redFx({ rowOverrides: { stablecoinId: DAI }, output, pegDataById }) : null;
      const fixed = dex?.f ?? red!.f, obs = dex?.route ?? red!.row.capacityProfile!.exitRouteObservations![0]!;
      Object.assign(obs, { ...exitOutputValue(0.99, DEX_SRC, NOW), observedAt: NOW }, pin);
      const val = val0(fixed, DAI);
      if (valid && !(dexOnlyRej && lane === "dex")) expect(val).toMatchObject({ basis: "price", unitValueUsd: 0.99, expectedUnitValueUsd: 1, observedAtSec: NOW, sourceId: obs.outputUnitValueSourceId });
      else expect(val).toBeNull();
    }
  });

  it.each(["dex", RED] as const)("preserves tracked output valuation in a pre-census fixed input for %s", (lane) => {
    const output = trk(USDC, USDT), pegDataById = { [USDC]: { pegCurrency: "USD", currentDeviationBps: -2 }, [USDT]: { pegCurrency: "USD", currentDeviationBps: -9 } };
    const f = lane === "dex" ? dexFx({ assetId: DAI, pegDataById, routeOverrides: { routeId: "dex:dai:tracked-basket", output } }).f : redFx({ rowOverrides: { stablecoinId: DAI }, output, pegDataById }).f;
    expect(f.exitOutputPriceById).toBeUndefined();
    expect(val0(f, DAI)).toMatchObject({ basis: "price", referenceAssetKey: USDT, unitValueUsd: 0.9991, expectedUnitValueUsd: 1, confidence: "medium", sourceId: PEG_SRC, maxAgeSec: 365 * DAY });
  });

  const dexUsdc = (peg: Record<string, unknown>, extra: Partial<RouteObs> = {}) =>
    dexFx({ assetId: IN, routeOverrides: { routeId: "dex:asset-input:usdc", output: trk(USDC), ...extra }, pegDataById: { [USDC]: peg } });

  it.each([false, true])("retains the legacy payout clock and enforces its explicit removal (exact price %s)", (dated) => {
    const { f } = dexUsdc({ pegCurrency: "USD", currentDeviationBps: -200, priceObservedAt: undefined });
    if (dated) f.exitOutputPriceById = { [USDC]: outPx(0.997, { observedAtSec: NOW - 500 }) };
    const peg = f.pegDataById[USDC]!;
    delete peg.priceObservedAt;
    expect(val0(f, IN)).toMatchObject({ unitValueUsd: 0.98, sourceId: PEG_SRC });
    peg.priceUpdatedAt = NOW - 3600;
    expect(val0(f, IN)?.observedAtSec).toBe(NOW - 3600);
    peg.priceObservedAt = null;
    if (dated) expect(val0(f, IN)).toMatchObject({ unitValueUsd: 0.997, observedAtSec: NOW - 500 });
    else expect(val0(f, IN)).toBeNull();
  });

  it("withholds an FX exit valuation when the current or retained token quote exceeds six hours", () => {
    const id = "eurcv-societe-generale-forge", clk = utc(2026, 10, 12, 12), qAt = clk - INTRADAY_SEC - 3600, rAt = clk - 5 * 3600;
    const { f } = dexFx({ assetId: id, clockSec: clk, routeOverrides: { routeId: `dex:${id}:eurc`, output: trk(EURC) }, pegDataById: { [EURC]: { pegCurrency: "EUR", priceObservedAt: qAt, currentDeviationBps: -300, pegReference: { valueUsd: 1.1, source: "fx", contributorCount: 1, asOf: rAt } } } });
    const adm = (decisionAtSec: number) => evalRef({ kind: "fx", purpose: "current", quoteObservedAtSec: qAt, decisionAtSec, rawDeviationBps: asRawDeviationBps(-300), preCloseUsdPerUnit: 1.11, generation: "fixture-fx", observation: { pegKey: "peggedEUR", source: "openExchangeRates", cadence: "intraday", usdPerUnit: 1.1, observedAtSec: rAt } });
    const bnd = clk - 3600, ret = adm(bnd), exp = adm(clk);
    expect(ret.status).toBe("admitted");
    expect(exp).toMatchObject({ status: "stale-reference", reason: "quote-over-budget", budgetSec: INTRADAY_SEC });
    expect(val0(f, id)?.unitValueUsd).toBeCloseTo(1.067);
    const wA = (referenceAdmission: RefAdm, clockSec: number): CompIn => ({ ...f, clockSec, pegEvidenceById: { [EURC]: { referenceAdmission, admittedDeviationBps: -300 } } });
    expect(val0(wA(ret, bnd), id)?.unitValueUsd).toBeCloseTo(1.067);
    expect(val0(wA(ret, clk), id)).toBeNull(); expect(val0(wA(exp, clk), id)).toBeNull();
  });

  it.each([
    ["xaut-tether", "GOLD", 4_181.47, -4, false], ["silver-fixture", "SILVER", 50, -10, true], ["xaut-tether", "GOLD", 4_181.47, -4, undefined],
  ] as const)("values %s (%s, ref %s, %s bps) by the captured reference evidence, held=%s", (id, pegCurrency, refUsd, bps, held) => {
    const { f } = dexFx({ assetId: IN, routeOverrides: { routeId: `dex:asset-input:${id}`, output: trk(id) }, pegDataById: { [id]: { pegCurrency, currentDeviationBps: bps, pegReference: { valueUsd: refUsd, source: "median", contributorCount: 10, asOf: NOW - 91 } } } });
    const t = NOW - 30;
    const cap = held === undefined ? f : Object.assign(f, { pegEvidenceById: { [id]: { admittedDeviationBps: held ? null : bps, referenceAdmission: { ...(held ? { status: "held-closed-session", reason: "reference-market-closed" } : { status: "admitted", reason: "live-reference" }), kind: "median", source: "peer-median", cadence: "intraday", generation: "fixture-commodity", quoteObservedAtSec: t, referenceObservedAtSec: t, decisionAtSec: t, budgetSec: 21_600, sessionOpenedAtSec: null, policyVersion: 1 } satisfies RefAdm } } });
    const v = val0(cap, IN);
    if (held === true) { expect(v).toBeNull(); return; }
    expect(v).toMatchObject({ expectedUnitValueUsd: refUsd, sourceId: PEG_SRC });
    expect(v!.unitValueUsd / v!.expectedUnitValueUsd).toBeCloseTo(1 + bps / 1e4);
  });

  it.each(["fresh"] as const)("keeps the admitted summary path when the additional capture is %s", () => {
    const { f } = dexUsdc({ pegCurrency: "USD", currentDeviationBps: -2 });
    f.exitOutputPriceById = { [USDC]: outPx(0.99) };
    expect(val0(f, IN)).toMatchObject({ unitValueUsd: 0.9998, expectedUnitValueUsd: 1, sourceId: PEG_SRC, maxAgeSec: 365 * DAY });
  });

  it("does not replace an already admitted DEX output pin with the additional current-price capture", () => {
    const { f } = dexUsdc({ pegCurrency: "USD", currentDeviationBps: null }, exitOutputValue(0.9975, DEX_SRC, NOW - 30));
    f.exitOutputPriceById = { [USDC]: outPx(0.99) };
    expect(val0(f, IN)).toMatchObject({ unitValueUsd: 0.9975, expectedUnitValueUsd: 1, observedAtSec: NOW - 30, sourceId: DEX_SRC });
  });

  it("keeps an admitted summary when a redemption pin lacks independent provenance", () => {
    const { f, row } = redFx({ rowOverrides: { stablecoinId: DAI }, output: trk(USDC), pegDataById: { [USDC]: { pegCurrency: "USD", currentDeviationBps: -2 } } });
    row.capacityProfile!.exitRouteObservations![0]!.outputUnitValueUsd = 0.95;
    expect(val0(f, DAI)).toMatchObject({ unitValueUsd: 0.9998, sourceId: PEG_SRC });
    setPeg(f, {}); expect(val0(f, DAI)).toBeNull();
  });

  it("retains the original NAV capture's admitted valuation independently of the optional census", () => {
    const { f } = dexFx({ assetId: IN, routeOverrides: { routeId: "dex:asset-input:thbill", observedAt: NOW - 3600, output: trk(THBILL) } });
    f.navPriceById = { [THBILL]: outputPrice(1.0188, "defillama-contract", NOW - 3600) };
    f.exitOutputPriceById = {};
    expect(val0(f, IN)).toMatchObject({ basis: "nav", unitValueUsd: 1.0188, expectedUnitValueUsd: 1.0188, sourceId: "defillama-contract", observedAtSec: NOW - 3600, maxAgeSec: 365 * DAY });
  });

  it("values a tracked output from its exact captured USD price despite unavailable peg deviation", () => {
    const { f } = dexFx({ assetId: IN, routeOverrides: { routeId: "dex:asset-input:eurc", output: trk(EURC) }, pegDataById: { [EURC]: { pegCurrency: "EUR", currentDeviationBps: null, pegReference: { valueUsd: 1.17, source: "fx", contributorCount: 1, asOf: NOW - 60 } } } });
    f.exitOutputPriceById = { [EURC]: outPx(1.1583, { observedAtSec: NOW - 30 }) };
    expect(val0(withFx(f, EURC), IN)).toMatchObject({ unitValueUsd: 1.1583, expectedUnitValueUsd: 1.17, observedAtSec: NOW - 30, sourceId: "coingecko", maxAgeSec: 1800 });
  });

  it("values an sUSN output using the admitted fresh protocol NAV, not USN parity", () => {
    const { f } = dexFx({ assetId: "usn-noon", routeOverrides: { routeId: "dex:usn-noon:susn", output: trk("susn-noon") } });
    f.exitOutputPriceById = { "susn-noon": outPx(1.0837, { sourceId: "protocol-redeem", observedAtSec: NOW - 30, admission: "guarded-nav" }) };
    expect(val0(f, "usn-noon")).toMatchObject({ basis: "nav", unitValueUsd: 1.0837, expectedUnitValueUsd: 1.0837, sourceId: "protocol-redeem", observedAtSec: NOW - 30 });
  });

  it.each(["stale", "future", "nominal", "rejected"] as const)("withholds newly valued tracked outputs for a %s current capture price", (fault) => {
    const { f } = dexUsdc({ pegCurrency: "USD", currentDeviationBps: null });
    f.exitOutputPriceById = fault === "rejected" ? {} : { [USDC]: outPx(0.99, { sourceId: fault === "nominal" ? "protocol-par" : "coingecko", observedAtSec: fault === "stale" ? NOW - 1801 : fault === "future" ? NOW + 1 : NOW }) };
    expect(val0(f, IN)).toBeNull();
  });

  it.each(["unavailable", "nominal", "future", "expired"] as const)("does not revive a %s summary merely because a deviation is retained", (fault) => {
    const { f } = dexUsdc({ pegCurrency: "USD", currentDeviationBps: -2, currentPriceUnavailable: fault === "unavailable", priceSource: fault === "nominal" ? "protocol-par" : "coingecko", priceObservedAt: fault === "future" ? NOW + 1 : fault === "expired" ? NOW - 365 * DAY - 1 : NOW });
    expect(val0(f, IN)).toBeNull();
  });

  it("does not value a quiet peg history without a current observed price", () => {
    expect(val0(dexUsdc({ pegCurrency: "USD", currentDeviationBps: null, pegScore: 100, activeDepeg: false, eventCount: 0, worstDeviationBps: null, currentPriceUnavailable: true }).f, IN)).toBeNull();
  });

  it("keeps a tracked basket unvalued when a leg has neither a summary nor an admitted current price", () => {
    const { f } = redFx({ rowOverrides: { stablecoinId: DAI }, output: trk(USDC, USDT), pegDataById: { [USDC]: { pegCurrency: "USD", currentDeviationBps: null }, [USDT]: { pegCurrency: "USD", currentDeviationBps: null } } });
    f.exitOutputPriceById = { [USDC]: outPx(0.99) };
    expect(val0(f, DAI)).toBeNull();
  });

  it("values a complete basket using the existing summary plus an additional admitted output price", () => {
    const { f } = redFx({ rowOverrides: { stablecoinId: DAI }, output: trk(USDC, USDT), pegDataById: { [USDC]: { pegCurrency: "USD", currentDeviationBps: null }, [USDT]: { pegCurrency: "USD", currentDeviationBps: -9 } } });
    f.exitOutputPriceById = { [USDC]: outPx(0.99, { observedAtSec: NOW - 30 }) };
    expect(val0(f, DAI)).toMatchObject({ referenceAssetKey: USDC, unitValueUsd: 0.99, expectedUnitValueUsd: 1, observedAtSec: NOW - 30, sourceId: "coingecko", maxAgeSec: 1800 });
  });

  it("includes captured NAV observations in V9 peg-source provenance", () => {
    const oIn = navOutputIn(V9_CLK - 60), nIn = navOutputIn(V9_CLK - 30), oExt = buildBaseExt(oIn), nExt = buildBaseExt(nIn);
    expect(nIn.baseInputGenerationId).not.toBe(oIn.baseInputGenerationId);
    expect(nExt.sources.peg.observedAtSec).toBe(V9_CLK - 30);
    expect(nExt.sources.peg.generationId).not.toBe(oExt.sources.peg.generationId);
    expect(nExt.assets[0]?.routeReviews[0]?.output?.valuation).toMatchObject({ basis: "nav", sourceId: "defillama-contract", observedAtSec: V9_CLK - 30 });
  });

  it("binds exact output prices and their original clocks into both capture and peg-source identity", () => {
    const mk = (priceUsd: number) => {
      const { baseInputGenerationId: _id, ...draft } = navOutputIn(V9_CLK - 60);
      return mkFixedIn({ ...draft, navPriceById: {}, exitOutputPriceById: { [THBILL]: outPx(priceUsd, { sourceId: "protocol-redeem", observedAtSec: V9_CLK - 30, admission: "guarded-nav" }) } });
    };
    const a = mk(1.0188), b = mk(1.0191), aE = buildBaseExt(a), bE = buildBaseExt(b);
    expect(b.baseInputGenerationId).not.toBe(a.baseInputGenerationId);
    expect(bE.sources.peg.generationId).not.toBe(aE.sources.peg.generationId);
    expect(bE.sources.peg.observedAtSec).toBe(V9_CLK - 30);
    expect(bE.assets[0]?.routeReviews[0]?.output?.valuation).toMatchObject({ basis: "nav", unitValueUsd: 1.0191, observedAtSec: V9_CLK - 30 });
  });

  it("derives nothing when the row already carries observations or is absent", () => {
    const w = mkFull();
    setObs(w, [obs0(w)]);
    expect(retRed(stub(w), USDC)).toEqual([]);
    expect(retRed(stub(undefined), USDC)).toEqual([]);
  });
});

describe("buildSafetyScoreV9RetainedRoutes composed DEX exits", () => {
  it("composes a reviewed atomic wrap with captured intermediate market depth", () => {
    const f = stub(undefined);
    withCfg("m-m0", {
      v9ComposedDexExit: { intermediateAssetId: "wm-m0", conversionModel: "permissionless-atomic-wrap", chain: "ethereum", wrapperContract: "0x437cc33344a0B27A429f795ff6B469C72698B291", reviewedAt: "2026-07-01", docs: [{ label: "Fixture wrap", url: "https://issuer.example/wrap", supports: ["route", "fees", "access", "settlement"] }] },
    }, () => {
      const src: RouteObs = {
        routeId: "dex:wm-m0:uniswap-v3:wm-usdc", routeFamily: "dex-amm",
        scope: { kind: "chain-contract", chain: "ethereum", contractOrPoolId: "0x970a7749ecaa4394c8b2bf5f2471f41fd6b79288", protocol: "uniswap-v3" },
        requestedNotionalUsd: 1e6, settlementHorizonSec: 300, maxCostBps: 200, executableUsd: 1e6, completionRatio: 1,
        output: trk(USDC), evidenceKind: MEAS, adapterProfileId: "uniswap-v3-quoter", executionCostBps: 1.6, confidence: "high", scoreEligible: true,
        observedAt: NOW, freshnessSeconds: 0, commonModeKeys: ["chain:ethereum", "protocol:uniswap-v3"],
        capacityCurve: [exactCapacityPoint(1e6, 1.6)],
      };
      setDex(f, { "wm-m0": { exitRouteObservations: [src] } });
      setRawPeg(f, { [USDC]: { currentDeviationBps: 0, priceObservedAt: NOW } });
      const ret = retRoutes(f, "m-m0");
      expect(ret).toHaveLength(1);
      expect(ret[0]).toMatchObject({ lane: "dex", observation: { routeId: `composed:m-m0:${src.routeId}`, executableUsd: 1e6, output: { trackedAssetIds: [USDC] } } });
      expect(src.routeId).toBe("dex:wm-m0:uniswap-v3:wm-usdc");
      expect(routeRevs(f, "m-m0")).toEqual([expect.objectContaining({
        lane: "dex", routeId: `composed:m-m0:${src.routeId}`, holderAccess: "permissionless", settlementModel: "atomic",
        executionCosts: [{ requestedNotionalUsd: 1e6, maxCostBps: 200, executionCostBps: 1.6 }],
        physicalResourceKeys: ["pool:ethereum:0x970a7749ecaa4394c8b2bf5f2471f41fd6b79288", "wrapper:ethereum:0x437cc33344a0b27a429f795ff6b469c72698b291"],
        failureDomains: [{ kind: "redemption-rail", key: "wrapper:ethereum:0x437cc33344a0b27a429f795ff6b469c72698b291" }],
      })]);
      const protocolScoped: RouteObs = { ...src, routeId: "dex:wm-m0:curve:wm-usdc", scope: { kind: "protocol", protocol: "curve", chain: "ethereum" } };
      setDex(f, { "wm-m0": { exitRouteObservations: [src, protocolScoped] } });
      const ids = [protocolScoped, src].map((obs) => `composed:m-m0:${obs.routeId}`);
      expect(retRoutes(f, "m-m0").map((route) => route.observation.routeId)).toEqual(ids);
      expect(routeRevs(f, "m-m0").find((review) => review.routeId === ids[0])?.physicalResourceKeys).toContain("protocol:curve:ethereum");
    });
  });
});

describe("buildDexRouteReview model-confidence derivation", () => {
  function dObs(ev: RouteObs["evidenceKind"], mature = false, adapterProfileId?: string): RouteObs {
    const o = dexObs(NOW, { routeId: `dex:${USDC}:dl:ethereum%3Apool:${ev}`, scope: { kind: "chain-contract", chain: "ethereum", contractOrPoolId: `pool-${ev}`, protocol: "curve" }, maxCostBps: 50, executableUsd: 95e4, completionRatio: 0.95, output: USD, evidenceKind: ev, ...(adapterProfileId ? { adapterProfileId } : {}) });
    if (ev === MEAS && mature) {
      const curve = [{ requestedNotionalUsd: o.requestedNotionalUsd, maxCostBps: o.maxCostBps, executableUsd: o.executableUsd, completionRatio: o.completionRatio }];
      o.observationHistory = { completeProducerCycleCount: 2, successfulObservationCount: 2, consecutiveSuccessCount: 2, observationWindowStartedAt: NOW - 1800, observationWindowEndedAt: NOW, latestOperationalFailureAt: null, conservativeStatistic: "pointwise-minimum", conservativeCapacityCurve: curve };
      o.capacityCurve = curve;
    }
    return o;
  }
  const dRevs = (obs: RouteObs[]) => { const f = stub(undefined); setDex(f, { [USDC]: { exitRouteObservations: obs } }); return routeRevs(f, USDC); };

  it.each([
    ["bounds a single measured cycle at medium model confidence", false, "medium"],
    ["grades repeated measured executable depth as high model confidence", true, "high"],
  ] as const)("%s", (_title, mature, modelConfidence) => {
    expect(dRevs([dObs(MEAS, mature)])[0]).toMatchObject({ lane: "dex", executionCertainty: "bounded", modelConfidence });
  });

  it("uses realized measured cost and preserves the legacy request-bound fallback", () => {
    const o = dObs(MEAS);
    o.capacityCurve = [{ requestedNotionalUsd: o.requestedNotionalUsd, maxCostBps: o.maxCostBps, executableUsd: o.executableUsd, completionRatio: o.completionRatio, executionCostBps: 37 }];
    expect(dRevs([o])[0]?.executionCosts).toEqual([{ requestedNotionalUsd: 1e6, maxCostBps: 50, executionCostBps: 37 }]);
    delete o.capacityCurve[0]!.executionCostBps;
    expect(dRevs([o])[0]?.executionCosts).toEqual([{ requestedNotionalUsd: 1e6, maxCostBps: 50, executionCostBps: 50 }]);
  });

  it("uses the uniform three-hour measured-adapter confidence window", () => {
    const o = dObs(MEAS, true, PROF_IDS.curveStableSwap);
    o.observationHistory = { ...o.observationHistory!, completeProducerCycleCount: 3, successfulObservationCount: 3, consecutiveSuccessCount: 3, observationWindowStartedAt: NOW - 10_800, observationWindowEndedAt: NOW - 7_199 };
    expect(dRevs([o])[0]).toMatchObject({ modelConfidence: "high" });
    delete o.adapterProfileId;
    expect(dRevs([o])[0]).toMatchObject({ modelConfidence: "high" });
    o.observationHistory = { ...o.observationHistory!, observationWindowStartedAt: NOW - 10_900, observationWindowEndedAt: NOW - 10_801 };
    expect(dRevs([o])[0]).toMatchObject({ modelConfidence: "medium" });
  });

  it.each([SIM] as const)("keeps %s evidence at medium model confidence", (ev) => {
    expect(dRevs([dObs(ev)])[0]).toMatchObject({ lane: "dex", executionCertainty: "bounded", modelConfidence: "medium" });
  });

  it("lifts only the measured route when evidence kinds are mixed", () => {
    const r = dRevs([dObs(SIM), dObs(MEAS, true)]);
    expect(r).toHaveLength(2);
    expect(r.find((x) => x.routeId.includes(MEAS))).toMatchObject({ modelConfidence: "high" });
    expect(r.find((x) => x.routeId.includes(SIM))).toMatchObject({ modelConfidence: "medium" });
  });
});

describe("issuer stablecoin payout valuation", () => {
  it("requires actual captured USDC prices rather than synthesizing fiat par", () => {
    withCfg("usdo-openeden", { outputAssetType: "stable-single", outputAssets: [USDC], reviewedAt: "2026-07-13" }, () => {
      const { f, row } = redFx({ rowOverrides: { stablecoinId: "usdo-openeden", routeFamily: "offchain-issuer" }, pegDataById: { [USDC]: { currentDeviationBps: -100, priceObservedAt: NOW } } });
      expect(rev0(f, row.stablecoinId).output).toMatchObject({ kind: TRK, assetKeys: [USDC], valuation: { basis: "price", unitValueUsd: 0.99, expectedUnitValueUsd: 1 } });
      setPeg(f, {}); expect(val0(f, row.stablecoinId)).toBeNull();
    });
  });

  it("withholds basket valuation when one issuer payout has no price", () => {
    withCfg("usdo-openeden", { outputAssetType: "stable-basket", outputAssets: [USDC, USDT], reviewedAt: "2026-07-13" }, () => {
      const { f, row } = redFx({ rowOverrides: { stablecoinId: "usdo-openeden", routeFamily: "offchain-issuer", outputAssetType: "stable-basket" }, pegDataById: { [USDC]: { currentDeviationBps: 0, priceObservedAt: NOW } } });
      expect(rev0(f, row.stablecoinId).output).toMatchObject({ kind: TRK, assetKeys: [USDC, USDT], valuation: null });
    });
  });
});

describe("Theo executed eligible-cohort rail", () => {
  it.each([["onchain", 5, EX_LB], ["static-config", 5, EX_LB]] as const)("projects %s openness with %s bps costs as %s", (routeStatusSource, feeBps, coverageClass) => {
    const clk = 1790748096, row = mkFull({
      stablecoinId: "thusd-theo", routeFamily: "stablecoin-redeem", accessModel: "whitelisted-onchain", holderEligibility: "whitelisted-primary",
      settlementModel: "immediate", settlementDelaySec: 0, executionModel: "deterministic-onchain", outputAssetType: "stable-basket",
      sourceMode: "dynamic", provider: "reserve-sync-metadata", capacityKind: "live-direct-bounded", capacityConfidence: "live-direct",
      freshnessKind: "same-run-onchain", capacitySemantics: "immediate-bounded",
      capacityProfile: { immediateUsd: 220400, scoringUsd: 220400, scoringHorizon: "immediate", capacityProfileConfidence: "live-direct", modeledExitSizeUsd: 1e7 },
      modelConfidence: "high", routeStatus: "open", routeStatusSource, feeBps, feeModelKind: "fixed-bps", feeConfidence: "fixed",
      immediateCapacityUsd: 220400, updatedAt: clk, sourceTimestamp: clk,
    });
    const f = stub(row, clk), obs = buildRedObs({
      stablecoinId: row.stablecoinId, config: getCfg(row.stablecoinId)!, capacityProfile: row.capacityProfile,
      scoringCapacityUsd: row.immediateCapacityUsd, supplyUsd: 132_370_676.056526, routeStatus: row.routeStatus, resolutionState: row.resolutionState,
      sourceMode: row.sourceMode, capacityConfidence: row.capacityConfidence, capacityKind: row.capacityKind, freshnessKind: row.freshnessKind,
      evidenceObservedAt: clk, settlementDelaySec: row.settlementDelaySec, resolvedFeeBps: row.feeBps, now: clk,
    });
    expect(obs).not.toBeNull();
    row.capacityProfile = { ...row.capacityProfile!, immediateUsd: 220400, scoringUsd: 220400, scoringHorizon: "immediate", exitRouteObservations: [{ ...obs!, modelConfidence: "high" }] };
    setPeg(f, { [USDC]: { currentDeviationBps: 0, priceObservedAt: clk }, [USDT]: { currentDeviationBps: 0, priceObservedAt: clk } });
    const rev = rev0(f, row.stablecoinId);
    expect(rev).toMatchObject({ coverageClass, settlementModel: "bounded-delay", settlementSlaSec: 0, minRedeemUsd: 1, modelConfidence: "high", output: { kind: TRK, assetKeys: [USDC, USDT] } });
    expect(rev.executionCosts).toContainEqual({ requestedNotionalUsd: 1e7, maxCostBps: 200, executionCostBps: feeBps });
    expect(getCfg("thusd-theo")?.v9RouteReviewTerms?.scoringDisposition).toBeUndefined();
  });
});

describe("explicit holder restrictions remain separate from route evidence", () => {
  it.each([["verified-customer", "institutional-eligible"], ["whitelisted-primary", "allowlisted"], ["issuer-discretionary", "issuer-only"], ["unknown", "unknown"]] as const)(
    "preserves %s access instead of inferring permissionless eligibility",
    (elig, holderAccess) => {
      const f = mkQueued(300, true);
      f.redemptionBackstopMap.alpha!.holderEligibility = elig;
      expect(routeRevs(f, "alpha").find((r) => r.lane === "redemption")!).toMatchObject({ holderAccess, queueDepthUsd: 1.5e6, dailyLimitUsd: 1e6, minRedeemUsd: 1e6 });
    },
  );
});

describe("captured local-fiat output and cost references", () => {
  const ref = { valueUsd: 1.25, source: "fx", contributorCount: 0, asOf: NOW - 60 };
  const capPeg = (pegCurrency: string, pegReference: unknown = ref) => ({ captured: pegReference ? { pegCurrency, pegReference } : { pegCurrency } });
  const uFx = (output?: RouteObs["output"], peg?: Record<string, unknown>, ov?: Partial<RedEnt>) => redFx({ rowOverrides: { stablecoinId: USDC, ...ov }, output, pegDataById: peg });
  const capturedJpy = () => uFx({ kind: UNRES, assetKeys: ["fiat:JPY"] }, capPeg("JPY"));

  it.each(["CHF"])("values %s fiat with the captured currency reference, not USD par", (c) => {
    expect(val0(uFx({ kind: "fiat", currency: c }, capPeg(c)).f, USDC)).toMatchObject({ unitValueUsd: 1.25, expectedUnitValueUsd: 1.25, observedAtSec: NOW - 60, sourceId: "captured-fiat-fx-reference", maxAgeSec: DAY });
  });

  it("resolves unpinned producer output at fact-build time and fails closed without captured FX", () => {
    const { f, row } = uFx(undefined, capPeg("EUR"));
    const config: Cfg = { routeFamily: "offchain-issuer", accessModel: "issuer-api", settlementModel: "atomic", executionModel: "rules-based-nav", outputAssetType: "stable-single", unresolvedOutputAssetKeys: ["fiat:EUR"], capacityModel: { kind: "fixed-usd", amountUsd: 1e8, confidence: "documented-bound" }, costModel: { kind: "fee-bps", feeBps: 10 }, docs: [{ label: "Synthetic terms", url: "https://example.com/terms", supports: ["capacity", "fees", "settlement"] }], reviewedAt: "2026-07-01" };
    const obs = buildRedObs({ stablecoinId: USDC, config, capacityProfile: { ...row.capacityProfile!, scoringHorizon: "immediate" }, scoringCapacityUsd: 1e8, supplyUsd: 1e8, routeStatus: "open", resolutionState: "resolved", sourceMode: "dynamic", capacityConfidence: "live-direct", capacityKind: "live-direct", freshnessKind: "same-run-api", evidenceObservedAt: NOW - 600, resolvedFeeBps: null, now: NOW, fiatReferences: { clockSec: NOW, pegDataById: { captured: { pegCurrency: "EUR", pegReference: { ...ref, source: "fx" } } } } })!;
    expect(obs).not.toHaveProperty("outputUnitValueUsd");
    row.capacityProfile!.exitRouteObservations = [obs];
    expect(val0(f, USDC)).toMatchObject({ unitValueUsd: 1.25, expectedUnitValueUsd: 1.25, observedAtSec: ref.asOf, sourceId: "captured-fiat-fx-reference", maxAgeSec: DAY });
    setPeg(f, {}); expect(rev0(f, USDC).output).toBeNull();
  });

  it("retains the fee-clock fiat quote instead of switching to a later FX generation", () => {
    const { f, row } = uFx({ kind: "fiat", currency: "CHF" }, capPeg("CHF", { ...ref, valueUsd: 2 }));
    const obs = row.capacityProfile!.exitRouteObservations![0]!;
    Object.assign(obs, { outputUnitValueUsd: 1.25, outputExpectedUnitValueUsd: 1.25, outputUnitValueObservedAt: NOW - 60, outputUnitValueSourceId: "captured-fiat-fx-reference:CHF", executionCostBps: 10, allInCostBps: 10 });
    expect(val0(f, USDC)?.unitValueUsd).toBe(1.25);
    obs.outputUnitValueObservedAt = NOW - DAY - 1;
    expect(rev0(f, USDC).output).toBeNull();
  });

  it.each([null, { ...ref, asOf: NOW + 1 }, { ...ref, asOf: NOW - DAY - 1 }, { ...ref, source: "fallback" }, { ...ref, source: "median", contributorCount: 1 }])(
    "withholds non-USD fiat output for missing, future, stale or unadmitted FX (case %#)",
    (pegReference) => expect(rev0(uFx({ kind: "fiat", currency: "CHF" }, capPeg("CHF", pegReference)).f, USDC).output).toBeNull(),
  );

  it.each(["issuer-redemption", "eventual-redemption"] as const)("values an explicit single external fiat identity on a %s issuer route", (rf) => {
    withCfg(USDC, { unresolvedOutputAssetKeys: ["fiat:JPY"] }, () => {
      const { f, row } = capturedJpy();
      row.capacityProfile!.exitRouteObservations![0]!.routeFamily = rf;
      expect(rev0(f, USDC).output).toMatchObject({ kind: "fiat", assetKeys: ["fiat:JPY"], valuation: { unitValueUsd: 1.25 } });
    });
  });

  it("keeps delayed protocol fiat identities and ambiguous issuer outputs unresolved", () => {
    withCfg(USDC, { unresolvedOutputAssetKeys: ["fiat:JPY", "fiat:CHF"] }, () => {
      const { f, row } = capturedJpy(), obs = row.capacityProfile!.exitRouteObservations![0]!;
      obs.routeFamily = "eventual-redemption"; obs.scope = { kind: "protocol", protocol: "synthetic-vault" };
      expect(rev0(f, USDC).output).toBeNull();
      obs.scope = { kind: "issuer", issuerId: USDC }; obs.output = { kind: UNRES, assetKeys: ["fiat:JPY", "fiat:CHF"] };
      expect(rev0(f, USDC).output).toBeNull();
      obs.output = { kind: UNRES, assetKeys: ["fiat:JPY"] }; setPeg(f, {});
      expect(rev0(f, USDC).output).toBeNull();
    });
  });

  it("fails closed on local cost FX even when a reusable zero-bps fallback exists", () => {
    withCfg(USDC, { costModel: { kind: "fee-bps", feeBps: 0, feeComponents: [{ currency: "CHF", terms: { flatAmount: 30 } }] } }, (config) => {
      const { f, row } = uFx(undefined, undefined, { feeBps: 0 }), obs = row.capacityProfile!.exitRouteObservations![0]!;
      row.capacityProfile!.exitRouteObservations = [{ ...obs, executionCostBps: undefined, capacityCurve: obs.capacityCurve?.map((p) => ({ ...p, executionCostBps: undefined })) }];
      expect(rev0(f, USDC).feeEvidence).toBe("disclosed-unquantified");
      setPeg(f, capPeg("CHF"));
      expect(rev0(f, USDC).executionCosts.find((p) => p.requestedNotionalUsd === obs.requestedNotionalUsd)?.executionCostBps).toBe(37.5 / obs.requestedNotionalUsd * 1e4);
      expect(buildRedObs({ stablecoinId: USDC, config, capacityProfile: row.capacityProfile, scoringCapacityUsd: 1e6, supplyUsd: 1e6, routeStatus: "open", resolutionState: "resolved", sourceMode: "static", capacityConfidence: "documented-bound", resolvedFeeBps: 0, now: NOW })).toMatchObject({ feeEvidence: "disclosed-unquantified", scoreEligible: false });
    });
  });

  it("admits bUSD0 wait-to-maturity queued settlement without altering capacity or cost gaps", () => {
    const clk = utc(2026, 11, 24, 2, 17, 58), id = "busd0-usual", routeId = `redemption:${id}:queue-redeem`;
    const row = mkFull({ stablecoinId: id, routeFamily: "queue-redeem", settlementModel: "queued", settlementDelaySec: undefined, capacitySemantics: "eventual-only", capacityConfidence: "documented-bound", feeConfidence: "undisclosed-reviewed", updatedAt: clk });
    setObs(row, [{ ...obs0(row), routeId, routeFamily: "eventual-redemption", output: trk("usd0-usual"), settlementHorizonSec: 30 * DAY, scoreEligible: false, observedAt: clk, freshnessSeconds: 0 }]);
    const f = stub(row, clk);
    setRawPeg(f, { "usd0-usual": { currentDeviationBps: 0, priceObservedAt: clk } });
    expect(rev0(f, id)).toMatchObject({ lane: RED, routeId, settlementModel: "queued", settlementSlaSec: 48_943_800, settlementBoundUnproven: false, settlementHorizonSec: 48_943_800, coverageClass: DIAG });
    const { comp } = compileRed(id, row, clk, "redemption:busd0-maturity-test", (fx) => { fx.pegDataById["usd0-usual"] = { ...fx.pegDataById[id]!, id: "usd0-usual", symbol: "USD0", currentDeviationBps: 0, priceObservedAt: clk, priceUpdatedAt: clk }; });
    expect(comp.exitRoutes.find((r) => r.routeId === routeId)).toMatchObject({ settlementModel: "queued", settlementSlaSec: 48_943_800, factorStatuses: { settlement: { observationState: "known", gapIds: [] }, capacity: { observationState: "missing" } } });
    expect(comp.gaps.some((g) => g.gapId.endsWith(":settlement"))).toBe(false);
    expect(comp.gaps.some((g) => g.gapId.endsWith(":capacity"))).toBe(true);
  });

  it("admits alUSD V3 Transmuter queued settlement on the unquantified fallback and blocks legacy V2 DAI SLA leakage", async () => {
    const clk = utc(2026, 11, 3, 12, 0, 0), id = "alusd-alchemix", routeId = `redemption:${id}:queue-redeem`;
    const keys = ["asset:ethereum:mixusdc", "asset:optimism:mixusdc", "asset:arbitrum:mixusdc"];
    const prodRow = await buildRedEntry(null as unknown as D1Database, id, getCfg(id)!, 7_800_000, null, clk, { reserveSnapshotMetadata: null, routeAvailability: null });
    expect(prodRow).toMatchObject({ provider: "unquantified-model", settlementModel: "queued", outputAssetType: "nav", resolutionState: "missing-capacity", score: null });
    expect(prodRow.capacityProfile?.exitRouteObservations).toBeUndefined();
    const { rev, comp } = compileRed(id, prodRow, clk, "redemption:alusd-v3-test");
    expect(rev.assets[0]!.routeReviews.filter((r) => r.lane === RED)).toEqual([]);
    expect(comp.exitRoutes.find((r) => r.routeId === routeId)).toMatchObject({
      settlementModel: "queued", settlementSlaSec: 13_149_000,
      factorStatuses: { access: { observationState: "known" }, holderEligibility: { observationState: "known" }, settlement: { observationState: "known", gapIds: [] }, capacity: { observationState: "missing" }, cost: { observationState: "bounded-unknown" }, output: { observationState: "missing" } },
    });
    expect(comp.gaps.some((g) => g.gapId.endsWith(":settlement"))).toBe(false);
    const baseRow = mkFull({ stablecoinId: id, routeFamily: "queue-redeem", settlementModel: "days", updatedAt: clk }), baseObs = obs0(baseRow, clk);
    expect(baseObs.output).toEqual({ kind: UNRES });
    expect(compileRed(id, baseRow, clk, "redemption:alusd-v2-compat").comp.exitRoutes.find((r) => r.routeId === routeId)).toMatchObject({ settlementSlaSec: null, factorStatuses: { settlement: { observationState: "missing" } } });
    const withObs = (ov: Partial<RouteObs>) => ({ ...baseRow, capacityProfile: { ...baseRow.capacityProfile!, exitRouteObservations: [{ ...baseObs, routeId, observedAt: clk, freshnessSeconds: 0, ...ov }] } });
    expect(revR(withObs({ output: trk(DAI) }), clk)).toMatchObject({ lane: RED, routeId, settlementSlaSec: null });
    expect(revR(withObs({ routeFamily: "eventual-redemption", output: { kind: UNRES, assetKeys: keys }, scoreEligible: false }), clk)).toMatchObject({
      lane: RED, routeId, settlementModel: "queued", settlementSlaSec: 13_149_000, settlementBoundUnproven: false, settlementHorizonSec: 13_149_000, coverageClass: DIAG, unresolvedOutputResponsibility: "producer-failed",
    });
  });

  it("matches canonical fiat, basket, collateral and variantOf outputs for reviewed settlement terms", () => {
    const terms = { reviewedAt: "2026-07-01", settlementModel: "days" as const, settlementDelaySec: DAY, docs: [{ label: "Fixture SLA", url: "https://example.com/sla", supports: ["settlement" as const] }] };
    const slaOf = (id: string, rf: RedEnt["routeFamily"], ot: RedEnt["outputAssetType"], output: RouteObs["output"], clk = NOW) => {
      const row = mkFull({ stablecoinId: id, routeFamily: rf, outputAssetType: ot, settlementModel: "days", updatedAt: clk });
      setObs(row, [{ ...obs0(row, clk), routeId: `redemption:${id}:${rf}`, output, observedAt: clk, freshnessSeconds: 0 }]);
      return revR(row, clk).settlementSlaSec;
    };
    withCfg("mxnt-tether", { v9RouteReviewTerms: terms }, () => {
      expect(slaOf("mxnt-tether", "offchain-issuer", "stable-single", { kind: "fiat", currency: "MXN" })).toBe(DAY);
      expect(slaOf("mxnt-tether", "offchain-issuer", "stable-single", { kind: UNRES, assetKeys: ["fiat:MXN"] })).toBeNull();
    });
    const dKeys = getCfg("deuro-deuro")!.unresolvedOutputAssetKeys!;
    withCfg("deuro-deuro", { v9RouteReviewTerms: terms }, () => {
      expect(slaOf("deuro-deuro", "collateral-redeem", "stable-basket", { kind: "unresolved-basket", assetKeys: dKeys })).toBe(DAY);
      expect(slaOf("deuro-deuro", "collateral-redeem", "stable-basket", { kind: UNRES, assetKeys: dKeys })).toBeNull();
    });
    const hClk = utc(2026, 10, 15, 0, 0, 0);
    expect(slaOf("hbd-hive", "collateral-redeem", "mixed-collateral", { kind: "collateral", assetKeys: ["asset:hive"] }, hClk)).toBe(302_400);
    expect(slaOf("hbd-hive", "collateral-redeem", "mixed-collateral", { kind: "collateral", assetKeys: ["asset:eth"] }, hClk)).toBeNull();
    expect(slaOf("busd0-usual", "queue-redeem", "stable-single", { kind: UNRES }, utc(2026, 11, 24, 2, 17, 58))).toBeNull();
  });
});
