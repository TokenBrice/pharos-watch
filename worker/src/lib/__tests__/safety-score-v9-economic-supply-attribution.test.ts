import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_META_BY_ID, ACTIVE_STABLECOINS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { resolveChainId } from "@shared/types/chain-identity";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import {
  ReviewedEconomicSupplyPlanFileSchema,
  ReviewedEconomicSupplyPlanSchema,
  ReviewedEconomicDeploymentPartitionSchema,
  ReviewedProviderChainPartitionSchema,
  type ReviewedEconomicSupplyPlan,
  type ReviewedEconomicDeploymentPartition,
  type EconomicSupplyObservation,
} from "@shared/types/safety-score-v9-supply-attribution";
import { safetyScoreV9TransferDeploymentKey, type SafetyScoreV9ReviewedTransferFact } from "@shared/types/safety-score-v9-transfer-overlays";
import reviewRegistry from "@shared/data/safety-score-v9/supply-attribution-reviews-v1.json";
import {
  deriveReviewedEconomicDeploymentPartition as derivePartition,
  buildReviewedEconomicDeploymentInventory as buildInventory, hasCompleteEligibleProviderSupply,
  loadReviewedEconomicSupplyPlans, REVIEWED_ECONOMIC_SUPPLY_PLANS, REVIEWED_ECONOMIC_SUPPLY_PLAN_QUARANTINES,
  reviewedEconomicDeploymentAttributionValidationError, reviewedSupplyRouteKind,
  REVIEWED_PROVIDER_CHAIN_PARTITIONS, deriveReviewedProviderChainPartition, normalizeReviewedDeploymentAddress,
} from "../safety-score-v9/supply-attribution-contract";
import { buildSafetyScoreV9SupplyAdmission } from "../safety-score-v9/extension-supply";
import {
  transferMaterialScopeFromEconomicDeploymentPartition,
  createSafetyScoreV9TransferMaterialityGeneration,
  exactInputBoundTransferMaterialityPacket,
  type SafetyScoreV9TransferMaterialityObservation,
} from "../safety-score-v9/transfer-materiality";
import { resolveSafetyScoreV9ReviewedTransferFact } from "../safety-score-v9/extension-transfer";
import { makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import type * as SupplyAttributionContract from "../safety-score-v9/supply-attribution-contract";
import { supplyAttributionPinMaxAgeSec, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { holdingObservation, pendingDeployment, pendingSupplyPlan } from "./safety-score-v9-pending-observer-contract.test-support";
import { chainRpcs } from "./safety-score-v9-supply-observation.test-support";
import { createSupplyAttributionJournalV1 } from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { sha256Hex } from "@shared/lib/sha256";
import { selectCuratedAggregateOnchainSupplyProbeContracts } from "@shared/lib/onchain-supply-probe";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { SafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import type * as SupplyAttributionGeneration from "../safety-score-v9/supply-attribution-generation";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import { buildSupply } from "../safety-score-v9/fact-set-peg-supply";
import { factBuilderContext } from "./safety-score-v9-fact-builders.test-support";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
const buildReview = (...args: Parameters<typeof buildSafetyScoreV9SupplyAdmission>) => buildSafetyScoreV9SupplyAdmission(...args).review;

const raw = (units: number, decimals: number) => (BigInt(units) * 10n ** BigInt(decimals)).toString();
const digest = (v: unknown) => sha256Hex(stableJsonStringifyV1(v));
const ZERO_HIST = { circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 };
const CLOCK = 1790850000;
const supplyPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const margins = supplyPolicy.finalityMarginSecByChainId;
const BASE_FINALITY_MARGIN_SEC = margins.base!;
const CANONICAL = `ethereum:0x${"1".repeat(40)}`;
const REMOTE = `base:0x${"2".repeat(40)}`;
const pendingSource = { sourceId: "pending", url: "https://issuer.example/pending", amountPath: ["amount"], observedAtPath: ["observedAt"], generationPath: ["generation"] };

function spyPlanAndMeta(input: EconomicFixture) {
  vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "get").mockReturnValue(input.plan);
  vi.spyOn(ACTIVE_META_BY_ID, "get").mockReturnValue(input.meta as StablecoinMeta);
}

function boundFixedInput(input: EconomicFixture, packet?: ReviewedEconomicDeploymentPartition, withNav = true) {
  const fixed = makeV9FixedInput({ assetId: "alpha", clockSec: CLOCK });
  Object.assign(fixed, {
    baseInputGenerationId: input.baseInputGenerationId,
    sourceGeneration: input.sourceGeneration,
    registryFingerprint: input.registryFingerprint,
    aggregateCirculatingById: { alpha: { circulating: { peggedUSD: input.aggregate.supplyUsd }, observedAtSec: input.aggregate.observedAtSec } },
    chainCirculatingById: {},
    ...(withNav ? { navPriceById: { alpha: { sourceId: "reference", priceUsd: 1, observedAtSec: CLOCK - 60, confidence: "high" } } } : {}),
    ...(packet ? { safetyScoreV9SupplyAttributionById: { alpha: packet } } : {}),
  });
  return fixed;
}

function asEconomicPacket(packet: unknown): ReviewedEconomicDeploymentPartition {
  if (!packet || typeof packet !== "object" || !("model" in packet) || packet.model !== "reviewed-economic-deployment-partition-v1") {
    throw new Error("Expected economic packet");
  }
  return packet as ReviewedEconomicDeploymentPartition;
}

type Mutation<T> = [name: string, mutate: (input: T) => void];
type EconomicFixture = Parameters<typeof derivePartition>[0] & {
  meta: Pick<StablecoinMeta, "contracts" | "bridgeRouteRisk">;
};

const validPlan = (plan: ReviewedEconomicSupplyPlan) => ReviewedEconomicSupplyPlanSchema.safeParse(plan).success;

function expectAllocation(packet: ReviewedEconomicDeploymentPartition, canonical: number, remote: number) {
  expect(packet.deployments[0]!.currentSupplyUsd).toBeCloseTo(canonical);
  expect(packet.deployments[1]!.currentSupplyUsd).toBeCloseTo(remote);
}

function supplyAmounts(packet: ReviewedEconomicDeploymentPartition) {
  return packet.deployments.map(row => row.currentSupplyUsd);
}

function fixture(): EconomicFixture {
  const plan = pendingSupplyPlan({
    assetId: "alpha", reviewedAtSec: CLOCK - 86400, expiresAtSec: CLOCK + 86400,
    evidenceUrls: ["https://issuer.example/accounting"], economicScope: "All circulating holder claims; excludes the listed treasury and duplicate backing",
    deployments: [
      pendingDeployment("ethereum", CANONICAL.split(":")[1]!, 6, "claim", CANONICAL),
      pendingDeployment("base", REMOTE.split(":")[1]!, 18, "claim", REMOTE),
    ],
    escrows: [{ id: "bridge-escrow", canonicalDeploymentKey: CANONICAL, account: `0x${"3".repeat(40)}`, receiptDeploymentKeys: [REMOTE], receiptClaimSources: [], independentReceiptLiability: false, inFlightSource: pendingSource }],
  }, { accountingFamily: "lock-mint", commonClaimUnit: "claim", liabilityInFlightSource: null });
  const routes = plan.deployments.map(row => ({ id: row.deploymentKey, destinationChain: row.chainId, contractAddress: row.address!, protocol: "bridge", issuanceModel: "bridge-representation", routeClass: "canonical", riskTier: "external-validated-network", semantics: "lock-mint", scope: "peripheral", reviewDisposition: "reviewed" })) as NonNullable<BridgeRouteRiskProfile["routes"]>;
  const meta = { contracts: plan.deployments.map(row => ({ chain: row.chainId, address: row.address!, decimals: row.decimals! })), bridgeRouteRisk: { tier: "external-validated-network", summary: "Reviewed exact bridge paths", routes } } as Pick<StablecoinMeta, "contracts" | "bridgeRouteRisk">;
  const pin = { number: 100, timestamp: CLOCK - 60, hash: `0x${"a".repeat(64)}` };
  const observation = (key: string, amount: string, id = key) => holdingObservation(pin, key, amount, "b".repeat(64), id);
  return {
    ...economicInput(plan, meta, CLOCK, "source", { sourceGeneration: "price", value: "1" }),
    observations: [observation(CANONICAL, "100000000"), observation(REMOTE, raw(20, 18)), observation(CANONICAL, "20000000", "bridge-escrow")],
    inFlight: [observation(CANONICAL, "0", "in-flight:bridge-escrow")],
  };
}

function economicInput(
  plan: ReviewedEconomicSupplyPlan, meta: EconomicFixture["meta"], clockSec: number,
  sourceGeneration: string, price: { sourceGeneration: string; value: string; responseSha256?: string },
) {
  const observedAtSec = clockSec - 60;
  return {
    plan, meta, clockSec, sourceGeneration, conversions: [],
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, registryFingerprint: "d".repeat(64),
    aggregate: { supplyUsd: 100, sourceGeneration, observedAtSec },
    referencePrice: { sourceId: plan.sourceId, observedAtSec, responseSha256: "e".repeat(64), ...price },
  };
}

function addExclusion(input: EconomicFixture, observation: EconomicSupplyObservation, id: string, amount: string) {
  input.plan.exclusions = [{ id, deploymentKey: observation.deploymentKey, account: `0x${"4".repeat(40)}` }];
  const balance = { ...observation, id, amount };
  input.observations.push(balance);
  return balance;
}

function inFlightFixture() {
  const input = fixture();
  input.observations[1]!.amount = raw(19, 18);
  input.inFlight[0]!.amount = "1000000";
  return input;
}

function useNativeEther(input: EconomicFixture) {
  const deploymentKey = "ethereum:native:ether";
  Object.assign(input.plan.deployments[0]!, {
    deploymentKey, holdingKind: "native-gas", amountBasis: "native-ledger",
    address: "ether", decimals: null, routeId: null, read: { kind: "native-from-aggregate", safeBlockLag: 2 },
  });
  input.meta.contracts!.shift();
  Object.assign(input.observations[0]!, { id: deploymentKey, deploymentKey, amount: "100", anchor: "attributed:source" });
  return deploymentKey;
}

function transferScope(fixedInput: SafetyScoreV9CompilerInput) {
  return transferMaterialScopeFromEconomicDeploymentPartition({
    assetId: "alpha", fixedInput,
    baseScope: {
      authoritativeDeploymentKeys: [CANONICAL, REMOTE], materialDeploymentKeys: [],
      materialDeploymentScopeComplete: false, deploymentModel: "contract-addressable",
    },
  });
}

function independentFixture(): EconomicFixture {
  const input = fixture();
  input.plan.accountingFamily = "independent-liability";
  input.plan.escrows = [];
  input.observations.pop();
  input.inFlight = [];
  input.meta.bridgeRouteRisk!.routes!.forEach(route =>
    Object.assign(route, { semantics: "native-mint", routeClass: "native", issuanceModel: "native-issuance" }));
  return input;
}
afterEach(() => vi.restoreAllMocks());

describe("reviewed economic supply accounting", () => {
  it.each([
    ["stellar", "GCABCdef123", "GCABCdef123"],
    ["algorand", "IssuerAbC123", "IssuerAbC123"],
    ["solana", "So11111111111111111111111111111111111111112", "So11111111111111111111111111111111111111112"],
    ["ethereum", `0x${"A".repeat(40)}`, `0x${"a".repeat(40)}`],
  ])("preserves chain-qualified %s deployment identity across census, supply and route keys", (chain, address, expectedAddress) => {
    expect(normalizeReviewedDeploymentAddress(chain, address)).toBe(expectedAddress);
    expect(safetyScoreV9TransferDeploymentKey(chain, address)).toBe(`${chain}:${expectedAddress}`);
    expect(normalizeDeploymentId(`${chain}:${address}`)).toBe(`${chain}:${expectedAddress}`);
  });
  it("deduplicates 20 escrow-backed receipt claims from 100 canonical units", () => {
    const packet = derivePartition(fixture())!;
    expect(supplyAmounts(packet)).toEqual([80, 20]);
    expect(packet.aggregate.supplyUsd).toBe(100);
    expect(packet.unattributedSupplyUsd).toBe(0);
  });
  it("preserves economic reference-price provenance in published supply facts", () => {
    const fixed = makeV9FixedInput({
      clockSec: CLOCK,
      chainSupplyByChain: {
        ethereum: { current: 80, circulatingPrevDay: 80, circulatingPrevWeek: 80, circulatingPrevMonth: 80 },
        base: { current: 20, circulatingPrevDay: 20, circulatingPrevWeek: 20, circulatingPrevMonth: 20 },
      },
      aggregateCirculating: { peggedUSD: 100 }, supplyObservedAtSec: CLOCK - 60,
    });
    const normalized = normalizeFixedInput(fixed), economic = fixture();
    economic.plan.referencePriceSource = { ...pendingSource, sourceId: "reference" };
    const input = {
      ...economic, baseInputGenerationId: normalized.baseInputGenerationId,
      sourceGeneration: normalized.sourceGeneration, registryFingerprint: normalized.registryFingerprint,
      aggregate: { supplyUsd: 100, sourceGeneration: normalized.sourceGeneration, observedAtSec: CLOCK - 60 },
    };
    const packet = derivePartition(input)!;
    expect(packet).not.toBeNull();
    spyPlanAndMeta(input);
    vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "has").mockImplementation(assetId => assetId === "alpha");
    const context = factBuilderContext({ ...fixed, safetyScoreV9SupplyAttributionById: { alpha: packet } });
    const result = buildSupply(context);
    expect(result).toMatchObject({
      circulatingUsd: 100, status: { observationState: "known" },
      chainDistribution: { chains: [{ chainId: "base", supplyUsd: 20, supplyShare: 0.2 }, { chainId: "ethereum", supplyUsd: 80, supplyShare: 0.8 }] },
    });
    const referenceId = "alpha:economic-supply-reference:0";
    expect(result.status.evidenceRefIds).toContain(referenceId);
    expect(context.evidence.get(referenceId)).toMatchObject({
      sourceId: packet.referencePrice.sourceId, sourceGenerationId: packet.referencePrice.sourceGeneration,
      observedAtSec: packet.referencePrice.observedAtSec, contentSha256: packet.referencePrice.responseSha256,
      disposition: "observed", freshness: { state: "current" },
    });
  });
  it("retains independently issued remote liability without subtracting it as a receipt", () => {
    expectAllocation(derivePartition(independentFixture())!, 100 * 5 / 6, 100 / 6);
  });
  function vaultConversionFixture() {
    const input = independentFixture();
    input.plan.deployments.forEach((row, index) => {
      row.claimUnit = `vault-shares-${index}`; row.conversionSourceId = `nav-${index}`;
      const source = { kind: "evm-erc4626-convert-to-assets" as const, sourceId: row.conversionSourceId,
        chainId: row.chainId, vaultAddress: row.address!, vaultRuntimeCodeSha256: sha256Hex(`0x600${index}`),
        immutable: true as const, assetAddress: `0x${"4".repeat(40)}`, shareDecimals: row.decimals!, assetDecimals: 6 };
      input.plan.conversionSources.push(source);
      const erc4626Proof = { anchor: 100, anchorHash: input.observations[index]!.anchorHash, assets: index === 0 ? "1250000" : "2000000" };
      input.conversions.push({ sourceId: source.sourceId, sourceGeneration: `${source.chainId}:100:${erc4626Proof.anchorHash}`,
        observedAtSec: CLOCK - 60, value: index === 0 ? "1.25" : "2", erc4626Proof, responseSha256: digest({ source, erc4626Proof }) });
    });
    return input;
  }
  it("retains exact ERC-4626 proof through the shared packet wire and re-admission", () => {
    const input = vaultConversionFixture(), packet = derivePartition(input)!;
    const decoded = ReviewedEconomicDeploymentPartitionSchema.parse(JSON.parse(JSON.stringify(packet)));
    expect(decoded.conversions).toEqual(packet.conversions);
    expect(derivePartition({ ...input, conversions: decoded.conversions })).toEqual(packet);
  });
  it.each([
    ["fractional", "1.25", 0], ["fractional", "1.2500", 0],
    ["integral", "2", 1], ["integral", "2.0", 1],
  ] as const)("admits an exact canonical %s ERC-4626 rate %s", (_, value, index) => {
    const input = vaultConversionFixture();
    input.conversions[index]!.value = value;
    expect(derivePartition(input)).not.toBeNull();
  });
  it.each(["01.25", "+1.25", "-1.25", ".125", "1.", "1.25.0", "1e0"])("keeps malformed ERC-4626 decimal shape unavailable: %s", value => {
    const input = vaultConversionFixture(); input.conversions[0]!.value = value;
    const diagnostics: Array<{ failurePredicate: string | null }> = [];
    expect(derivePartition({ ...input, onDiagnostic: row => diagnostics.push(row) })).toBeNull();
    expect(diagnostics[diagnostics.length - 1]?.failurePredicate).toBe("erc4626-conversion-value-shape");
  });
  it("rejects a long malformed ERC-4626 decimal without admitting a partition", () => {
    const input = vaultConversionFixture(); input.conversions[0]!.value = `1${"0".repeat(10000)}x`;
    expect(derivePartition(input)).toBeNull();
  });
  it("allocates distinct immutable vault/Pot share claims by their own pinned common-unit rates", () => {
    const input = vaultConversionFixture();
    expect(validPlan(input.plan)).toBe(true);
    const packet = derivePartition(input)!;
    expect(packet.aggregate.supplyUsd).toBe(100);
    expectAllocation(packet, 100 * 125 / 165, 100 * 40 / 165);
    spyPlanAndMeta(input);
    const fixed = boundFixedInput(input, packet);
    expect(transferScope(fixed).materialDeploymentScopeComplete).toBe(true);
    packet.conversions[0]!.value = "1";
    expect(transferScope(fixed).materialDeploymentScopeComplete).toBe(false);
  });
  it.each<[string, (rate: EconomicFixture["conversions"][number], input: EconomicFixture) => void]>([
    ["missing proof", rate => { delete rate.erc4626Proof; }],
    ["number", rate => { rate.erc4626Proof!.anchor--; }],
    ["hash", rate => { rate.erc4626Proof!.anchorHash = `0x${"f".repeat(64)}`; }],
    ["time", rate => { rate.observedAtSec--; }],
    ["generation", rate => { rate.sourceGeneration = "unrelated"; }],
    ["digest", rate => { rate.responseSha256 = "f".repeat(64); }],
    ["rate", rate => { rate.value = "1"; }],
    ["stale", rate => { rate.observedAtSec = CLOCK - 1801; }],
    ["future", rate => { rate.observedAtSec = CLOCK + 1; }],
    ["missing source", (_, input) => input.conversions.pop()],
  ])("keeps %s ERC-4626 conversion unavailable to materiality", (_, mutate) => {
    const input = vaultConversionFixture();
    mutate(input.conversions[0]!, input);
    expect(derivePartition(input)).toBeNull();
  });
  it.each(["vault", "chain", "decimals", "unbound", "mutable", "provider", "reused"])("rejects %s ERC-4626 source identity in a plan", failure => {
    const input = vaultConversionFixture(), row = input.plan.deployments[0]!;
    const source = input.plan.conversionSources[0]!;
    if (!("kind" in source)) throw new Error("Expected vault source");
    if (failure === "vault") source.vaultAddress = `0x${"9".repeat(40)}`;
    if (failure === "chain") source.chainId = "base";
    if (failure === "decimals") source.shareDecimals++;
    if (failure === "unbound") row.conversionSourceId = "unknown";
    if (failure === "mutable") Object.assign(source, { immutable: false });
    if (failure === "provider") row.read = { kind: "provider-chain", sourceChain: "Ethereum" };
    if (failure === "reused") input.plan.deployments[1]!.conversionSourceId = source.sourceId;
    expect(validPlan(input.plan)).toBe(false);
  });
  it("reconciles only verified escrow-backed subsets when a destination also issues independent liabilities", () => {
    const input = fixture();
    input.observations[1]!.amount = raw(50, 18);
    input.plan.escrows[0]!.receiptClaimSources = [{ deploymentKey: REMOTE, source: pendingSource }];
    input.observations.push({ ...input.observations[1]!, id: `receipt:bridge-escrow:${REMOTE}`, amount: raw(20, 18) });
    expectAllocation(derivePartition(input)!, 100 * 80 / 130, 100 * 50 / 130);
    input.observations.pop();
    expect(derivePartition(input)).toBeNull();
  });
  it.each<Mutation<EconomicFixture>>([
    ["missing escrow", input => input.observations.pop()],
    ["receipt exceeds backing", input => { input.observations[1]!.amount = raw(21, 18); }],
    ["negative free", input => { input.observations[0]!.amount = "19000000"; }],
    ["missing pending", input => { input.inFlight = []; }],
    ["duplicate escrow", ({ plan }) => plan.escrows.push(structuredClone(plan.escrows[0]!))],
  ])("rejects %s rather than granting allocation relief", (_, mutate) => {
    const input = fixture();
    mutate(input);
    expect(derivePartition(input)).toBeNull();
  });
  it("keeps a quantitatively bounded in-flight remainder out of canonical free float", () => {
    const input = inFlightFixture();
    const packet = derivePartition(input)!;
    expect(supplyAmounts(packet)).toEqual([80, 19]);
    expect(packet.unattributedSupplyUsd).toBe(1);
  });
  it("keeps excluded receipts in escrow conservation while removing them from circulating allocation", () => {
    const input = fixture();
    addExclusion(input, input.observations[1]!, "receipt-treasury", raw(5, 18));
    expectAllocation(derivePartition(input)!, 100 * 80 / 95, 100 * 15 / 95);
    input.observations[2]!.amount = "15000000";
    expect(derivePartition(input)).toBeNull();
  });
  it.each(["duplicate", "escrow overlap"])("rejects %s balance deduction identities", failure => {
    const duplicate = failure === "duplicate";
    const input = fixture(), escrow = input.plan.escrows[0]!;
    const rule = { id: "treasury-a", deploymentKey: duplicate ? REMOTE : CANONICAL,
      account: duplicate ? `0x${"4".repeat(40)}` : escrow.account };
    input.plan.exclusions = [rule, ...(duplicate ? [{ ...rule, id: "treasury-b" }] : [])];
    input.observations.push(...input.plan.exclusions.map(row => ({ ...input.observations[duplicate ? 1 : 0]!, id: row.id, amount: "0" })));
    expect(validPlan(input.plan)).toBe(false);
    expect(derivePartition(input)).toBeNull();
  });
  const snapshotMismatches = (anchor: string): Mutation<EconomicSupplyObservation>[] => [
    ["number", row => { row.anchor = anchor; }],
    ["hash", row => { row.anchorHash = `0x${"f".repeat(64)}`; }],
    ["time", row => { row.observedAtSec--; }],
  ];
  it.each(snapshotMismatches("99"))("rejects API-pending escrow from a different EVM snapshot %s", (_, mutate) => {
    const input = fixture();
    mutate(input.observations[2]!);
    expect(derivePartition(input)).toBeNull();
  });
  it("joins excluded holders to the deployment's exact EVM snapshot", () => {
    const input = fixture();
    const balance = addExclusion(input, input.observations[0]!, "treasury", "1000000");
    expect(derivePartition(input)!.deployments[0]!.currentSupplyUsd).toBeCloseTo(100 * 79 / 99);
    balance.anchor = "99";
    expect(derivePartition(input)).toBeNull();
  });
  it("joins native-gas exclusions and escrows at one chain-state anchor without confusing the aggregate for state", () => {
    const input = fixture();
    const nativeKey = useNativeEther(input);
    input.observations[0]!.anchorHash = "a".repeat(64);
    input.plan.escrows[0]!.canonicalDeploymentKey = nativeKey;
    Object.assign(input.observations[2]!, { deploymentKey: nativeKey, amount: "20" });
    input.inFlight[0]!.deploymentKey = nativeKey;
    const balance = addExclusion(input, input.observations[2]!, "native-treasury", "1");
    expect(derivePartition(input)!.deployments[0]!.currentSupplyUsd).toBeCloseTo(100 * 79 / 99);
    balance.anchorHash = `0x${"f".repeat(64)}`;
    expect(derivePartition(input)).toBeNull();
  });
  it("quarantines malformed plan evidence without blocking unrelated attribution", () => {
    const input = fixture(), bad = structuredClone(input.plan);
    bad.assetId = "beta"; bad.deployments[0]!.decimals = null;
    const authored = { ...reviewRegistry, reviews: [input.plan, bad] };
    expect(ReviewedEconomicSupplyPlanFileSchema.safeParse(authored).success).toBe(false);
    const loaded = loadReviewedEconomicSupplyPlans(authored);
    expect([...loaded.plans.keys()]).toEqual(["alpha"]);
    expect(loaded.quarantines.get("beta")).toMatchObject({ name: "ReviewedRegistryEntryError", path: "supplyAttribution.reviews.1.deployments.0" });
    vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLAN_QUARANTINES, "get").mockImplementation(id => loaded.quarantines.get(id));
    expect(() => buildReview(makeV9FixedInput({ assetId: "alpha", clockSec: CLOCK }), "beta", input.meta.bridgeRouteRisk)).toThrow("Only fixed token units have fixed decimals");
    expect(supplyAmounts(derivePartition(input)!)).toEqual([80, 20]);
  });
  it("quarantines duplicate asset plans without suppressing another admitted asset", () => {
    const plan = fixture().plan;
    const loaded = loadReviewedEconomicSupplyPlans({ ...reviewRegistry, reviews: [plan, structuredClone(plan), { ...plan, assetId: "beta" }] });
    expect([...loaded.plans.keys()]).toEqual(["beta"]);
    expect(loaded.quarantines.get("alpha")).toMatchObject({ name: "ReviewedRegistryEntryError" });
  });
  it("validates provider alias totals rather than individual label fragments", () => {
    const input = fixture(), attribution = derivePartition(input)!;
    spyPlanAndMeta(input);
    const validate = (chainRows: Record<string, { current: number }>) => reviewedEconomicDeploymentAttributionValidationError({
      assetId: "alpha", attribution, aggregateSupplyUsd: 100, registryFingerprint: input.registryFingerprint, clockSec: CLOCK, chainRows, meta: input.meta,
    });
    expect(validate({ Ethereum: { current: 60 }, ethereum: { current: 20 }, Base: { current: 20 } })).toBeNull();
    expect(validate({ Ethereum: { current: 60 }, ethereum: { current: 10 }, Base: { current: 20 } })).toBe("Economic supply attribution contradicts eligible provider chain");
    for (const current of [NaN, Infinity, -1]) expect(validate({ ethereum: { current } })).toBe("Economic supply attribution contradicts eligible provider chain");
  });
  it.each(snapshotMismatches("101"))("rejects on-chain pending with a different canonical generation %s", (_, mutate) => {
    const input = fixture();
    input.plan.escrows[0]!.inFlightSource = { kind: "evm-pending-state", sourceId: "pending", chainId: "ethereum",
      bridgeAddress: `0x${"3".repeat(40)}`, bridgeRuntimeCodeSha256: "f".repeat(64), finality: "finalized",
      messageCountSelector: "0x11111111", messageIdSelector: "0x22222222", pendingAmountSelector: "0x33333333", messageIds: [] };
    expect(derivePartition(input)).not.toBeNull();
    mutate(input.inFlight[0]!);
    expect(derivePartition(input)).toBeNull();
  });
  it("preserves tiny nonzero receipts and distinguishes an observed zero from an absent row", () => {
    const input = independentFixture();
    input.observations[1]!.amount = "101";
    expect(derivePartition(input)!.deployments[1]!.currentSupplyUsd).toBeGreaterThan(0);
    input.observations[1]!.amount = "0";
    expect(derivePartition(input)!.deployments[1]!.currentSupplyUsd).toBe(0);
    input.observations.pop();
    expect(derivePartition(input)).toBeNull();
  });
  it.each([1800 + BASE_FINALITY_MARGIN_SEC, 1801 + BASE_FINALITY_MARGIN_SEC])("admits observations through the exact %s-second age boundary", age => {
    const input = fixture();
    for (const row of [...input.observations, ...input.inFlight]) row.observedAtSec = CLOCK - age;
    expect(derivePartition(input) === null).toBe(age > 1800 + BASE_FINALITY_MARGIN_SEC);
  });
  it("adds only the largest reviewed finality margin, once, to an asset's pin window", () => {
    const longestWindow = 1800 + Math.max(margins.arbitrum!, margins.base!, margins.optimism!);
    expect(supplyAttributionPinMaxAgeSec(["ethereum", "polygon"])).toBe(1800);
    expect(supplyAttributionPinMaxAgeSec(["ethereum", "base"])).toBe(1800 + BASE_FINALITY_MARGIN_SEC);
    expect(supplyAttributionPinMaxAgeSec(["ethereum", "arbitrum", "base", "optimism"])).toBe(longestWindow);
    expect(supplyAttributionPinMaxAgeSec(REVIEWED_ECONOMIC_SUPPLY_PLANS.get("sdola-inverse-finance")!.deployments.map(row => row.chainId))).toBe(longestWindow);
  });
  it.each([120, 121])("enforces the %s-second cross-observation skew boundary", skew => {
    const input = fixture(); input.observations[1]!.observedAtSec -= skew;
    expect(derivePartition(input) === null).toBe(skew > 120);
  });
  it("rejects stale price, forged block hash and catalog expansion outside the plan", () => {
    const stale = fixture(); stale.referencePrice.observedAtSec = CLOCK - 1801;
    expect(derivePartition(stale)).toBeNull();
    const badHash = fixture(); badHash.observations[0]!.anchorHash = "not-a-block";
    expect(derivePartition(badHash)).toBeNull();
    const expanded = fixture(); expanded.meta.contracts!.push({ chain: "optimism", address: `0x${"4".repeat(40)}`, decimals: 18 });
    expect(buildInventory("alpha", expanded.plan, expanded.meta)).toBeNull();
  });
  it("rejects a lock-mint route relabelled as independent supply, even with a pending API", () => {
    const input = independentFixture();
    input.meta.bridgeRouteRisk!.routes![1]!.semantics = "lock-mint";
    expect(validPlan(input.plan)).toBe(true);
    expect(buildInventory("alpha", input.plan, input.meta)).toBeNull();
    input.plan.liabilityInFlightSource = pendingSource;
    expect(buildInventory("alpha", input.plan, input.meta)).toBeNull();
  });
  it("admits native-only multichain liabilities without manufacturing pending messages", () => {
    const input = independentFixture();
    expect(buildInventory("alpha", input.plan, input.meta)).not.toBeNull();
    expect(derivePartition(input)!.inFlight).toEqual([]);
  });
  it("does not certify a missing deployment zero even when the visible provider subtotal equals aggregate", () => {
    const input = fixture();
    const source = { clockSec: CLOCK, aggregateCirculatingById: { alpha: { circulating: { peggedUSD: 100 }, observedAtSec: CLOCK - 60 } }, chainCirculatingById: { alpha: { ethereum: { current: 100 } } } };
    expect(hasCompleteEligibleProviderSupply(source, "alpha", input.meta)).toBe(false);
    source.chainCirculatingById.alpha = { ethereum: { current: 80 }, base: { current: 20 } } as typeof source.chainCirculatingById.alpha;
    expect(hasCompleteEligibleProviderSupply(source, "alpha", input.meta)).toBe(true);
  });
  it("activates exhaustive provider reconciliation only with a reviewed economic plan", () => {
    const input = fixture(), fixed = makeV9FixedInput({ assetId: "alpha", clockSec: CLOCK });
    fixed.aggregateCirculatingById = { alpha: { circulating: { peggedUSD: 120 }, observedAtSec: CLOCK - 60 } };
    const chainTemplate = fixed.chainCirculatingById.alpha!.ethereum!;
    fixed.chainCirculatingById = { alpha: { ethereum: { ...chainTemplate, current: 80 }, base: { ...chainTemplate, current: 20 } } };
    vi.spyOn(ACTIVE_META_BY_ID, "get").mockReturnValue(input.meta as StablecoinMeta);
    const review = () => buildReview(fixed, "alpha", input.meta.bridgeRouteRisk);
    const legacy = review()!;
    expect(legacy.selectedBridgeRoutes.map(row => row.supplyShare * 6)).toEqual([1, 4, 1]);
    expect(legacy.selectedRouteSupplyShare).toBeCloseTo(5 / 6);
    vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "has").mockImplementation(assetId => assetId === "alpha");
    vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "get").mockReturnValue(input.plan);
    expect(review()).toBeNull();
    fixed.aggregateCirculatingById.alpha!.circulating.peggedUSD = 100;
    expect(review()!.selectedBridgeRoutes.map(row => row.supplyShare)).toEqual([0.2, 0.8]);
    delete fixed.chainCirculatingById.alpha!.base;
    expect(review()).toBeNull();
  });
  it("rejects duplicate reviewed identities at the shared schema boundary", () => {
    const plan = fixture().plan; plan.deployments.push(structuredClone(plan.deployments[0]!));
    expect(validPlan(plan)).toBe(false);
  });
  it("keeps native liabilities controlled when an exact NTT/OFT acceptance path applies", () => {
    const profile = structuredClone(ACTIVE_META_BY_ID.get("xdai-gnosis")!.bridgeRouteRisk!);
    const route = { ...profile.routes![0]!, routeClass: "native" as const, semantics: "native-mint" as const, issuanceModel: "native-issuance" as const };
    expect(reviewedSupplyRouteKind(route, profile)).toBe("controlled");
    expect(reviewedSupplyRouteKind(route, { controls: [] })).toBe("native");
  });
});

describe("economic materiality consumers", () => {
  it.each([
    ["unresolved", REMOTE, "selected-unresolved", 0.19, 0.01],
    ["missing", `unmatched-economic:alpha:${REMOTE}`, "unmatched", 0, 0.2],
  ] as const)(
    "keeps an %s economic route and in-flight liability out of reviewed supply",
    (disposition, deploymentRouteKey, reviewState, unreviewed, unknownShare) => {
      const input = inFlightFixture();
      const packet = derivePartition(input)!;
      spyPlanAndMeta(input);
      const fixed = boundFixedInput(input, packet);
      const profile = structuredClone(input.meta.bridgeRouteRisk!);
      if (disposition === "missing") profile.routes!.pop();
      else profile.routes![1]!.reviewDisposition = "unresolved";
      const review = buildReview(fixed, "alpha", profile)!;
      expect(review.selectedRouteSupplyShare).toBe(0.8);
      expect(review.unreviewedRouteSupplyShare).toBe(unreviewed);
      expect(review.unknownRouteSupplyShare).toBe(unknownShare);
      expect(review.selectedBridgeRoutes).toEqual(expect.arrayContaining([
        { deploymentRouteKey, supplyUsd: 19, supplyShare: 0.19, reviewState },
        { deploymentRouteKey: "unmatched-economic:alpha:in-flight", supplyUsd: 1, supplyShare: 0.01, reviewState: "unmatched" },
      ]));
      expect(review.failureDomains).toContainEqual({ kind: "bridge-route", key: "unmatched-economic:alpha:in-flight" });
    },
  );

  it("captures reviewed economic liabilities with an auditable journal and a bounded freshness window", async () => {
    const input = inFlightFixture();
    const packet = derivePartition(input)!, fixed = boundFixedInput(input, undefined, false);
    vi.resetModules();
    vi.doMock("../safety-score-v9/supply-attribution-contract", async (importOriginal) => ({
      ...await importOriginal<typeof SupplyAttributionContract>(),
      REVIEWED_ECONOMIC_SUPPLY_PLANS: new Map([[input.plan.assetId, input.plan]]),
    }));
    vi.doMock("../safety-score-v9/economic-supply-observer", () => ({
      observeReviewedEconomicDeploymentPartitionAttempt: async () => ({ status: "accepted", attribution: packet }),
    }));
    try {
      const { captureSafetyScoreV9SupplyAttribution } = await import("../safety-score-v9/supply-attribution-capture");
      const { safetyScoreV9ChainRows, safetyScoreV9ChainSupplyMaxAgeSec } = await import("../safety-score-v9/supply-attribution");
      const capture = await captureSafetyScoreV9SupplyAttribution(fixed, chainRpcs());
      expect(capture.expectedAssetIds).toEqual(["alpha"]);
      expect(capture.journalRecords).toEqual([expect.objectContaining({
        assetId: "alpha", sourceOriginClass: "issuer-disclosure-plus-onchain",
        admissionCode: "supply-attribution.admission.accepted", fallbackCode: "supply-attribution.fallback.not-used",
        routeInventoryDigest: packet.routeInventoryDigest, sourceObservedAtSec: CLOCK - 60,
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      })]);
      const captured = { ...fixed, safetyScoreV9SupplyAttributionById: capture.attributionById };
      expect(safetyScoreV9ChainRows(captured, "alpha")).toEqual({ ethereum: { current: 80 }, base: { current: 19 }, "unmatched-economic:alpha": { current: 1 } });
      expect(safetyScoreV9ChainSupplyMaxAgeSec(captured, "alpha", null)).toBe(supplyPolicy.observationMaxAgeSec + BASE_FINALITY_MARGIN_SEC);
    } finally {
      vi.doUnmock("../safety-score-v9/supply-attribution-contract");
      vi.doUnmock("../safety-score-v9/economic-supply-observer");
      vi.resetModules();
    }
  });

  it("grants exact below-threshold transfer scope and fails closed on a changed binding", () => {
    const input = fixture(); input.observations[1]!.amount = raw(5, 18); input.observations[2]!.amount = "5000000";
    const packet = derivePartition(input)!;
    spyPlanAndMeta(input);
    const fixed = boundFixedInput(input, packet);
    const scope = transferScope(fixed);
    expect(scope.materialDeploymentKeys).toEqual([CANONICAL]);
    expect(scope.materialDeploymentScopeComplete).toBe(true);
    expect(buildReview(fixed, "alpha", input.meta.bridgeRouteRisk)!.selectedBridgeRoutes.map(row => row.supplyUsd)).toEqual([5, 95]);
    fixed.baseInputGenerationId = `report-cards-input:v1:${"f".repeat(64)}`;
    expect(transferScope(fixed).materialDeploymentScopeComplete).toBe(false);
    expect(buildReview(fixed, "alpha", input.meta.bridgeRouteRisk)).toBeNull();
  });
  it("cannot substitute a safe WXDAI review for the independently material native xDAI surface", () => {
    const review: SafetyScoreV9ReviewedTransferFact = { assetId: "alpha", reviewer: "reviewer", reviewedAt: "2026-09-30", deployments: [{ chainId: "gnosis", contractOrTokenId: `0x${"1".repeat(40)}`, scope: "canonical", posture: "permissionless", evidence: "Immutable wrapper only", sources: [{ label: "primary", url: "https://issuer.example" }] }] };
    const nativeKey = "gnosis:native:xdai";
    const scope = { authoritativeDeploymentKeys: [nativeKey, `gnosis:0x${"1".repeat(40)}`], materialDeploymentKeys: [nativeKey], materialDeploymentScopeComplete: true, deploymentModel: "mixed-economic" as const, reviewedNativeDeploymentKeys: [nativeKey] };
    expect(resolveSafetyScoreV9ReviewedTransferFact(review, CLOCK, scope).posture).toBeNull();
    review.deployments.push({ ...review.deployments[0]!, contractOrTokenId: "native:xdai", posture: "restrictable" });
    expect(resolveSafetyScoreV9ReviewedTransferFact(review, CLOCK, scope).posture).toBe("restrictable");
  });
  it("guards existing independent-liability eligibility against registry and route drift", () => {
    for (const assetId of ReviewedEconomicSupplyPlanFileSchema.parse(reviewRegistry).independentLiabilityAssetIds) {
      const meta = ACTIVE_META_BY_ID.get(assetId)!;
      expect(meta).toBeDefined();
      const routes = meta.bridgeRouteRisk!.routes!;
      expect(routes.every(route => route.reviewDisposition === "reviewed" && route.representationId === undefined &&
        (route.semantics === "burn-mint" && route.issuanceModel === "bridge-representation" && route.routeClass !== "native" ||
          route.semantics === "native-mint" && route.issuanceModel === "native-issuance" && route.routeClass === "native"))).toBe(true);
      const deployments = meta.contracts!.map(contract => {
        expect(isFixedDecimalDeployment(contract)).toBe(true);
        const chain = resolveChainId(contract.chain)!;
        return `${chain}:${normalizeReviewedDeploymentAddress(chain, contract.address)}`;
      }).sort();
      expect(routes.map(route => route.id).sort()).toEqual(deployments);
      expect(new Set(deployments).size).toBe(deployments.length);
    }
  });
  it("guards every registry-authored native single-route entry and preserves xDAI's compiled partition", () => {
    const registry = ReviewedEconomicSupplyPlanFileSchema.parse(reviewRegistry);
    for (const entry of registry.nativeSingleRouteReviews) {
      const meta = ACTIVE_STABLECOINS.find(coin => coin.id === entry.assetId)!;
      expect(meta?.bridgeRouteRisk?.routes?.map(route => route.id)).toEqual([entry.routeId]);
      expect(meta.bridgeRouteRisk!.routes![0]!.reviewDisposition).toBe("reviewed");
      const fixed = makeV9FixedInput({ assetId: entry.assetId, clockSec: CLOCK });
      fixed.chainCirculatingById[entry.assetId] = {};
      fixed.safetyScoreV9SupplyAttributionById = {};
      fixed.aggregateCirculatingById[entry.assetId] = { circulating: { peggedUSD: 100 }, observedAtSec: CLOCK - 60 };
      const result = buildReview(fixed, entry.assetId, meta.bridgeRouteRisk)!;
      const expected = { selectedBridgeRoutes: [{ deploymentRouteKey: entry.routeId, supplyUsd: 100, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "controlled" }], selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0,
        failureDomains: [...new Set(meta.bridgeRouteRisk!.routes![0]!.failureDomainKeys ?? [entry.routeId])].sort().map(key => ({ kind: "bridge-route", key })) };
      expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
      fixed.clockSec = Date.parse(entry.reviewedAt) / 1000 - 1;
      expect(buildReview(fixed, entry.assetId, meta.bridgeRouteRisk)).toBeNull();
    }
  });
});

function rebindHandoffInput(fixedInput: SafetyScoreV9CompilerInput) {
  const { baseInputGenerationId: _baseInputGenerationId, ...payload } = fixedInput;
  return normalizeFixedInput({ ...payload, inputFreshness: {
    ...payload.inputFreshness, dexLiquidity: { ...payload.inputFreshness.dexLiquidity,
      ageSeconds: payload.clockSec - payload.inputFreshness.dexLiquidity.updatedAt! },
  } }, new Set(["alpha"]));
}

async function withEconomicHandoff(
  input: EconomicFixture,
  run: (context: {
    consumer: SafetyScoreV9CompilerInput;
    generation: SupplyAttributionGeneration.SafetyScoreV9SupplyAttributionGeneration;
    apply: (input?: SafetyScoreV9CompilerInput) => SupplyAttributionGeneration.SafetyScoreV9SupplyAttributionGenerationApplication;
  }) => void,
) {
  vi.resetModules();
  vi.doMock("../safety-score-v9/supply-attribution-contract", async (importOriginal) => {
    const original = await importOriginal<typeof SupplyAttributionContract>();
    const plans = new Map([[input.plan.assetId, input.plan]]);
    vi.spyOn(original.REVIEWED_ECONOMIC_SUPPLY_PLANS, "get").mockImplementation(id => plans.get(id));
    const registry = await import("@shared/lib/stablecoins/registry");
    const get = registry.ACTIVE_META_BY_ID.get.bind(registry.ACTIVE_META_BY_ID);
    vi.spyOn(registry.ACTIVE_META_BY_ID, "get").mockImplementation(id => id === "alpha" ? input.meta as StablecoinMeta : get(id));
    const find = registry.ACTIVE_STABLECOINS.find.bind(registry.ACTIVE_STABLECOINS);
    const meta = { ...registry.ACTIVE_STABLECOINS[0]!, ...input.meta, id: "alpha", flags: { ...registry.ACTIVE_STABLECOINS[0]!.flags, navToken: true } };
    vi.spyOn(registry.ACTIVE_STABLECOINS, "find").mockImplementation(predicate => predicate(meta, 0, registry.ACTIVE_STABLECOINS) ? meta : find(predicate));
    return { ...original, REVIEWED_ECONOMIC_SUPPLY_PLANS: plans };
  });
  try {
    const { createSafetyScoreV9SupplyAttributionGeneration: create, applySafetyScoreV9SupplyAttributionGeneration: apply } =
      await import("../safety-score-v9/supply-attribution-generation");
    const source = boundFixedInput(input);
    const packet = derivePartition(input)!;
    const journal = createSupplyAttributionJournalV1({
      schemaVersion: 1, lane: "supply-attribution", assetId: "alpha", attemptId: "supply-attribution:economic-handoff",
      sourceId: supplyPolicy.journalSourceId,
      sourceOriginClass: "issuer-disclosure-plus-onchain", baseInputGenerationId: source.baseInputGenerationId,
      sourceGeneration: source.sourceGeneration, registryFingerprint: source.registryFingerprint,
      routeInventoryDigest: packet.routeInventoryDigest, attemptCode: "supply-attribution.collector.attempted",
      admissionCode: "supply-attribution.admission.accepted", fallbackCode: "supply-attribution.fallback.not-used",
      attemptedAtSec: CLOCK, completedAtSec: CLOCK + 1, scoringClockSec: input.clockSec,
      sourceObservedAtSec: packet.observedAtSec, failedRouteId: null, contentSha256: digest(packet),
    });
    const generation = create({ fixedInput: source, capturedAtSec: Math.max(input.clockSec, CLOCK + 1),
      capture: { attributionById: { alpha: packet }, captureClockSec: input.clockSec, expectedAssetIds: ["alpha"], journalRecords: [journal] } });
    const consumer = structuredClone(source);
    Object.assign(consumer, { clockSec: CLOCK + 600, sourceGeneration: "consumer-source" });
    consumer.aggregateCirculatingById.alpha = { circulating: { peggedUSD: 200 }, observedAtSec: CLOCK + 600 };
    consumer.navPriceById!.alpha = { sourceId: "reference", priceUsd: 2, observedAtSec: CLOCK + 600, confidence: "high" };
    const applyConsumer = (fixedInput: SafetyScoreV9CompilerInput = consumer) => {
      const normalized = rebindHandoffInput(fixedInput);
      Object.assign(fixedInput, normalized);
      return apply(normalized, generation);
    };
    Object.assign(consumer, rebindHandoffInput(consumer));
    run({ consumer, generation, apply: applyConsumer });
  } finally {
    vi.doUnmock("../safety-score-v9/supply-attribution-contract");
    vi.resetModules();
  }
}

describe("economic capture handoff", () => {
  function refreshConsumer(consumer: SafetyScoreV9CompilerInput, clockSec: number) {
    consumer.clockSec = clockSec;
    consumer.aggregateCirculatingById.alpha!.observedAtSec = clockSec;
    consumer.navPriceById!.alpha!.observedAtSec = clockSec;
  }

  const accepted = { status: "applied", acceptedAssetIds: ["alpha"], invalidAssetIds: [] };
  const rejected = { status: "applied", acceptedAssetIds: [], invalidAssetIds: ["alpha"] };

  it("re-derives raw observations against the exact consumer base, source, aggregate and price", async () => {
    await withEconomicHandoff(fixture(), ({ consumer, generation, apply }) => {
      const result = apply();
      expect(result).toMatchObject(accepted);
      const packet = asEconomicPacket(result.fixedInput.safetyScoreV9SupplyAttributionById.alpha);
      expect(packet).toMatchObject({ baseInputGenerationId: consumer.baseInputGenerationId, sourceGeneration: "consumer-source",
        scoringClockSec: consumer.clockSec, aggregate: { supplyUsd: 200, observedAtSec: CLOCK + 600, sourceGeneration: "consumer-source" },
        referencePrice: { value: "2", observedAtSec: CLOCK + 600, sourceGeneration: "consumer-source" }, observedAtSec: CLOCK - 60 });
      expect(Object.fromEntries(packet.deployments.map(row => [row.deploymentKey, row.currentSupplyUsd]))).toEqual({ [CANONICAL]: 160, [REMOTE]: 40 });
      const stored = asEconomicPacket(generation.attributionById.alpha);
      expect(Object.fromEntries(packet.observations.map(row => [row.id, row]))).toEqual(Object.fromEntries(stored.observations.map(row => [row.id, row])));
    });
  });

  it.each(["base", "source", "clock", "aggregate"])("rejects a stale or forged capture %s binding", async binding => {
    await withEconomicHandoff(fixture(), ({ consumer, generation, apply }) => {
      const packet = asEconomicPacket(generation.attributionById.alpha);
      if (binding === "base") packet.baseInputGenerationId = consumer.baseInputGenerationId;
      if (binding === "source") packet.sourceGeneration = consumer.sourceGeneration;
      if (binding === "clock") packet.scoringClockSec++;
      if (binding === "aggregate") packet.aggregate.sourceGeneration = consumer.sourceGeneration;
      expect(apply()).toMatchObject(rejected);
    });
  });

  it("admits the capture clock, but never consumes a post-publication capture or stale raw state", async () => {
    const input = fixture(); input.clockSec = CLOCK + 300;
    for (const row of [...input.observations, ...input.inFlight]) row.observedAtSec = CLOCK + 299;
    await withEconomicHandoff(input, ({ consumer, apply }) => {
      expect(apply()).toMatchObject({ status: "applied", acceptedAssetIds: ["alpha"] });
      expect(apply({ ...consumer, clockSec: CLOCK + 299 })).toMatchObject({ status: "incompatible", reason: "capture-clock-after-consumer" });
      refreshConsumer(consumer, CLOCK + 2100 + BASE_FINALITY_MARGIN_SEC);
      expect(apply()).toMatchObject(rejected);
    });
  });

  it("rebuilds input-derived provider quantities instead of stamping captured provider rows with a new generation", async () => {
    const input = independentFixture();
    input.plan.deployments.forEach(row => { row.read = { kind: "provider-chain", sourceChain: row.chainId }; row.amountBasis = "circulating-usd"; row.decimals = null; });
    input.meta.contracts!.forEach(contract => contract.decimals = null);
    input.observations[0]!.amount = "80"; input.observations[1]!.amount = "20";
    await withEconomicHandoff(input, ({ consumer, apply }) => {
      consumer.aggregateCirculatingById.alpha!.circulating.peggedUSD = 210;
      consumer.chainCirculatingById.alpha = { ethereum: { ...ZERO_HIST, current: 150 }, base: { ...ZERO_HIST, current: 50 } };
      const result = apply();
      expect(result).toMatchObject(accepted);
      expect(result.fixedInput.safetyScoreV9SupplyAttributionById.alpha).toMatchObject({
        deployments: expect.arrayContaining([expect.objectContaining({ deploymentKey: CANONICAL, currentSupplyUsd: 150 }),
          expect.objectContaining({ deploymentKey: REMOTE, currentSupplyUsd: 50 })]), unattributedSupplyUsd: 10,
        observations: expect.arrayContaining([expect.objectContaining({ deploymentKey: CANONICAL, amount: "150", anchor: "consumer-source", observedAtSec: CLOCK + 600 }),
          expect.objectContaining({ deploymentKey: REMOTE, amount: "50", anchor: "consumer-source", observedAtSec: CLOCK + 600 })]),
      });
    });
  });

  it("recomputes native aggregate-derived units from the actual consumer aggregate and reference price", async () => {
    const input = independentFixture();
    const nativeKey = useNativeEther(input);
    input.meta.bridgeRouteRisk!.routes!.shift();
    await withEconomicHandoff(input, ({ consumer, apply }) => {
      consumer.aggregateCirculatingById.alpha!.circulating.peggedUSD = 300;
      refreshConsumer(consumer, CLOCK + 60);
      const result = apply();
      expect(result).toMatchObject(accepted);
      const packet = asEconomicPacket(result.fixedInput.safetyScoreV9SupplyAttributionById.alpha);
      expect(packet.observations.find(row => row.id === nativeKey)).toMatchObject({ amount: "150", anchor: "attributed:consumer-source", observedAtSec: CLOCK + 60 });
      expect(packet.deployments.find(row => row.deploymentKey === nativeKey)!.currentSupplyUsd).toBeCloseTo(300 * 150 / 170);
    });
  });
});

describe("reviewed same-chain provider partition", () => {
  const chainClock = 1791184659, assetId = "usdc-circle";
  function chainFixture() {
    const review = structuredClone(REVIEWED_PROVIDER_CHAIN_PARTITIONS.get(assetId)!);
    const meta = structuredClone(ACTIVE_META_BY_ID.get(assetId)!);
    const fixedInput = makeV9FixedInput({ assetId, clockSec: chainClock });
    fixedInput.chainCirculatingById = { [assetId]: { "X Layer": { ...ZERO_HIST, current: 100 }, Ethereum: { ...ZERO_HIST, current: 900 } } };
    fixedInput.aggregateCirculatingById = { [assetId]: { circulating: { peggedUSD: 1000 }, observedAtSec: chainClock - 60 } };
    const observations: SafetyScoreV9TransferMaterialityObservation[] = review.deployments.map((row, index) => ({
      deploymentKey: row.routeId, rawTokenUnits: index === 0 ? "20000000" : "80000000",
      decimals: row.decimals, blockNumber: "100", blockHash: `0x${"a".repeat(64)}`, observedAtSec: chainClock - 60, status: "accepted",
    }));
    const derive = (supplyUsd = 100) => deriveReviewedProviderChainPartition({ review, meta, clockSec: fixedInput.clockSec, supplyUsd, observations });
    const generation = () => createSafetyScoreV9TransferMaterialityGeneration({
      schemaVersion: 1, kind: "safety-score-v9-transfer-materiality-generation",
      sourceBaseInputGenerationId: fixedInput.baseInputGenerationId, registryFingerprint: fixedInput.registryFingerprint,
      capturedAtSec: chainClock, observationsByAssetId: { [assetId]: observations },
    });
    const supplyReview = (transferMaterialityGeneration = generation()) =>
      buildReview(fixedInput, assetId, meta.bridgeRouteRisk, { meta, transferMaterialityGeneration })!;
    const secondRoute = () => meta.bridgeRouteRisk!.routes!.find(route => route.id === review.deployments[1]!.routeId)!;
    const setAge = (age: number) => observations.forEach(row => row.observedAtSec = chainClock - age);
    return { review, meta, fixedInput, observations, derive, generation, supplyReview, secondRoute, setAge };
  }

  it("conserves only the exact mixed chain row and preserves native/bridged control attribution", () => {
    const input = chainFixture();
    const review = input.supplyReview();
    const controlled = { deploymentRouteKey: input.review.deployments[0]!.routeId, supplyUsd: 20, supplyShare: 0.02, reviewState: "selected-reviewed", reviewedRouteKind: "controlled" };
    const native = { deploymentRouteKey: input.review.deployments[1]!.routeId, supplyUsd: 80, supplyShare: 0.08 };
    const xlayerRows = (result: typeof review) => result.selectedBridgeRoutes.filter(row => row.deploymentRouteKey.startsWith("xlayer:"));
    expect(xlayerRows(review)).toEqual([controlled, { ...native, reviewState: "selected-reviewed", reviewedRouteKind: "native" }]);
    expect(review.selectedBridgeRoutes.find(row => row.deploymentRouteKey.startsWith("ethereum:"))?.supplyUsd).toBe(900);
    expect(review.selectedBridgeRoutes.reduce((sum, row) => sum + row.supplyUsd!, 0)).toBe(1000);
    expect(exactInputBoundTransferMaterialityPacket({
      assetId, meta: input.meta, generation: input.generation(), registryFingerprint: input.fixedInput.registryFingerprint,
      baseInputGenerationId: input.fixedInput.baseInputGenerationId, clockSec: chainClock,
    })).toBeNull();
    // Moving one partitioned route's pin past the scoring clock preserves the measured split but marks it selected-unresolved.
    input.secondRoute().observedAt = new Date((chainClock + 1) * 1_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const futureReview = input.supplyReview();
    expect(xlayerRows(futureReview)).toEqual([controlled, { ...native, reviewState: "selected-unresolved" }]);
    expect(futureReview.unreviewedRouteSupplyShare).toBeCloseTo(0.08, 8);
  });

  it.each([["usdt-tether", "optimism"], ["tusd-trueusd", "bsc"], ["idrx-idrx", "solana"], ["gldt-gold-dao", "ethereum"], ["gldt-gold-dao", "base"]])("matches the %s catalog and splits its reviewed %s row by observed supply", (id, chain) => {
    const review = REVIEWED_PROVIDER_CHAIN_PARTITIONS.getAll(id).find(({ chainId }) => chainId === chain)!;
    const clockSec = review.reviewedAtSec + 60;
    const split = (blockHash: string) => deriveReviewedProviderChainPartition({
      review, meta: ACTIVE_META_BY_ID.get(review.assetId)!, clockSec, supplyUsd: 100,
      observations: review.deployments.map((row, index) => ({
        deploymentKey: row.routeId, rawTokenUnits: `${index ? 4 : 1}${"0".repeat(row.decimals)}`, decimals: row.decimals,
        blockNumber: "100", blockHash, observedAtSec: clockSec, status: "accepted",
      })),
    })?.map(row => row.supplyUsd);
    const hashes = [`0x${"a".repeat(64)}`, "1".repeat(44)];
    if (review.chainId === "solana") hashes.reverse();
    if (review.adapterSourceUrls[0]!.includes("/pharos-watch/")) {
      // A holder exclusion on these legs would break the reviewed sum, which no run compares.
      expect(new Set(selectCuratedAggregateOnchainSupplyProbeContracts(ACTIVE_META_BY_ID.get(id)!)!
        .map(({ config: { addsToCanonical: _, allowZeroSupply: _zero, ...config } }) => config).filter(({ chain }) => chain === review.chainId)))
        .toEqual(new Set(review.deployments.map(({ address }) => ({ chain: review.chainId, address }))));
    }
    expect(hashes.map(split)).toEqual([[20, 80], undefined]);
  });

  it.each<Mutation<ReturnType<typeof chainFixture>>>([
    ["missing", input => input.observations.pop()],
    ["duplicate", ({ observations }) => { observations[1] = { ...observations[0]! }; }],
    ["rejected", ({ observations }) => Object.assign(observations[1]!, {
      status: "rejected", rawTokenUnits: null, decimals: null, blockNumber: null, observedAtSec: null,
    })],
    ["decimals", input => { input.observations[1]!.decimals = 18; }],
    ["number", input => { input.observations[1]!.blockNumber = "101"; }],
    ["hash", input => { input.observations[1]!.blockHash = `0x${"b".repeat(64)}`; }],
    ["time", input => { input.observations[1]!.observedAtSec!--; }],
    ["stale", input => input.setAge(1801)],
    ["future", input => input.setAge(-1)],
    ["expanded", input => input.meta.contracts!.push({ chain: "xlayer", address: `0x${"f".repeat(40)}`, decimals: 6 })],
    ["unreviewed", input => { input.secondRoute().reviewDisposition = "unresolved"; }],
    ["expired", input => { input.review.expiresAtSec = chainClock; }],
  ])("retains ambiguity for a %s chain census", (_, mutate) => {
    const input = chainFixture();
    mutate(input);
    expect(input.derive()).toBeNull();
  });

  it.each([1800, 1801])("honors the exact %s-second observation boundary", age => {
    const input = chainFixture();
    input.setAge(age);
    expect(input.derive() === null).toBe(age > 1800);
  });

  it("distinguishes an authentic zero from missing supply and preserves tiny nonzero units", () => {
    const input = chainFixture();
    input.observations[0]!.rawTokenUnits = "0";
    expect(input.derive()?.map(row => row.supplyUsd)).toEqual([0, 100]);
    input.observations[0]!.rawTokenUnits = "1";
    expect(input.derive()![0]!.supplyUsd).toBeGreaterThan(0);
    input.observations.forEach(row => row.rawTokenUnits = "0");
    expect(input.derive()).toBeNull();
    expect(input.derive(0)?.map(row => row.supplyUsd)).toEqual([0, 0]);
  });

  it.each([
    ["base", { sourceBaseInputGenerationId: `report-cards-input:v1:${"e".repeat(64)}` }],
    ["registry", { registryFingerprint: "f".repeat(64) }],
    ["stale", { capturedAtSec: chainClock - 1801 }],
    ["future", { capturedAtSec: chainClock + 1 }],
  ] as const)("does not join a %s generation", (_, changes) => {
    const input = chainFixture();
    const generation = Object.assign(input.generation(), changes);
    const review = input.supplyReview(generation);
    expect(review.selectedBridgeRoutes.find(row => row.deploymentRouteKey === `ambiguous-chain:${assetId}:xlayer`))
      .toMatchObject({ supplyUsd: 100, supplyShare: 0.1, reviewState: "unmatched" });
  });

  it("gives a Movement row to its only provider-counted token without a chain read", () => {
    const id = "weusd-picwe", review = REVIEWED_PROVIDER_CHAIN_PARTITIONS.get(id)!, meta = structuredClone(TRACKED_META_BY_ID.get(id)!);
    const fixedInput = makeV9FixedInput({ assetId: id, clockSec: review.reviewedAtSec + 60 });
    fixedInput.chainCirculatingById = { [id]: { Movement: { ...ZERO_HIST, current: 95 }, BSC: { ...ZERO_HIST, current: 5 } } };
    fixedInput.aggregateCirculatingById = { [id]: { circulating: { peggedUSD: 100 }, observedAtSec: review.reviewedAtSec } };
    const rows = () => buildReview(fixedInput, id, meta.bridgeRouteRisk, { meta })!.selectedBridgeRoutes
      .filter(row => row.deploymentRouteKey.includes("movement")).map(row => [row.deploymentRouteKey, row.supplyUsd, row.reviewState]);
    expect(rows()).toEqual([[review.deployments[0]!.routeId, 95, "selected-reviewed"]]);
    meta.contracts!.push({ chain: "movement", address: `0x${"f".repeat(64)}`, decimals: 6 });
    expect(rows()).toEqual([[`ambiguous-chain:${id}:movement`, 95, "unmatched"]]);
    const accepts = (patch: object) => ReviewedProviderChainPartitionSchema.safeParse({ ...review, ...patch }).success;
    expect(accepts({ accounting: "disjoint-same-unit-total-supplies" })).toBe(false);
    expect(accepts({ deployments: review.deployments.map(({ countedByProvider: _, ...row }) => row) })).toBe(false);
    expect(accepts({ chainId: "bsc", deployments: review.deployments.map(row => ({ ...row, routeId: `bsc:${row.address}` })) })).toBe(false);
  });

  it("bounds local censuses at eight deployments without enlarging the whole-asset economic plan", () => {
    const input = chainFixture();
    input.review.deployments = Array.from({ length: 8 }, (_, index) => {
      const address = `0x${(index + 1).toString(16).padStart(40, "0")}`;
      return { address, routeId: `xlayer:${address}`, decimals: 6 };
    });
    expect(ReviewedProviderChainPartitionSchema.safeParse(input.review).success).toBe(true);
    input.review.deployments.push({ address: `0x${"f".repeat(40)}`, routeId: `xlayer:0x${"f".repeat(40)}`, decimals: 6 });
    expect(ReviewedProviderChainPartitionSchema.safeParse(input.review).success).toBe(false);
    const whole = independentFixture().plan;
    whole.deployments = Array.from({ length: 88 }, (_, index) => {
      const address = `0x${(index + 1).toString(16).padStart(40, "0")}`;
      return { ...whole.deployments[0]!, address, deploymentKey: `ethereum:${address}` };
    });
    expect(validPlan(whole)).toBe(false);
    whole.deployments = whole.deployments.slice(0, 65);
    expect(validPlan(whole)).toBe(false);
    whole.deployments.pop();
    expect(validPlan(whole)).toBe(true);
  });
});

describe("reviewed CCIP vault-share plans", () => {
  function reviewedFixture(assetId: string): EconomicFixture {
    const plan = structuredClone(REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId)!), escrow = plan.escrows[0]!, source = escrow.inFlightSource;
    if (!source || !("kind" in source) || source.kind !== "evm-ccip-pending") throw new Error("Expected a reviewed CCIP vault plan");
    const clockSec = Math.max(plan.reviewedAtSec, ...source.lanes.map(lane =>
      lane.sourceStartWitness?.kind === "reviewed-creation" ? lane.sourceStartWitness.reviewedAtSec : 0)) + 60;
    const meta = ACTIVE_META_BY_ID.get(assetId)!;
    const canonical = plan.deployments.find(row => row.deploymentKey === escrow.canonicalDeploymentKey)!;
    const pin = { number: 100, timestamp: clockSec - 60, hash: `0x${"a".repeat(64)}` };
    const observations = plan.deployments.map(row => holdingObservation(
      pin, row.deploymentKey, raw(row.deploymentKey === canonical.deploymentKey ? 100 : 10, row.decimals!), "b".repeat(64),
    ));
    const canonicalObs = observations.find(row => row.deploymentKey === canonical.deploymentKey)!;
    observations.push({ ...canonicalObs, id: escrow.id, amount: raw(escrow.receiptDeploymentKeys.length * 10 + 1, canonical.decimals!) });
    const amount = raw(1, canonical.decimals!);
    const proof: NonNullable<EconomicSupplyObservation["ccipPendingProof"]> = {
      sourceDigest: digest(source), checkpointDigest: "c".repeat(64), discoveryDigest: "d".repeat(64),
      ...(source.lockBoxes ? { lockBoxes: source.lockBoxes.map(({ account, tokenPoolAddress }) => ({ account, tokenPoolAddress })) } : {}),
      pins: [...new Set(source.lanes.flatMap(lane => [lane.source.chainId, lane.destination.chainId]))]
        .map(chainId => ({ chainId, anchor: 100, anchorHash: `0x${"a".repeat(64)}`, observedAtSec: clockSec - 60 })),
      lanes: source.lanes.map((lane, index) => ({
        id: lane.id, sourcePoolAddress: lane.source.tokenPoolAddress, destinationPoolAddress: lane.destination.tokenPoolAddress,
        sourceChainSelector: lane.source.chainSelector, destinationChainSelector: lane.destination.chainSelector,
        initialSequence: "1", lastSequence: "1", pendingCount: index === 0 ? 1 : 0, failedCount: index === 0 ? 1 : 0, amount: index === 0 ? amount : "0",
        ...(lane.sourceStartWitness?.kind === "reviewed-creation" ? {
          historyOrigin: {
            method: "reviewed-creation" as const, witnessDigest: digest(lane.sourceStartWitness),
            blockNumber: lane.sourceStartWitness.blockNumber, blockHash: lane.sourceStartWitness.blockHash, reviewedAtSec: lane.sourceStartWitness.reviewedAtSec,
          },
        } : {}),
      })),
    };
    return {
      ...economicInput(plan, meta, clockSec, "ccip-accounting-regression", {
        sourceGeneration: "ccip-accounting-regression", value: "1", responseSha256: "b".repeat(64),
      }),
      baseInputGenerationId: `report-cards-input:v1:${"e".repeat(64)}`, registryFingerprint: "f".repeat(64), observations,
      inFlight: [{ ...canonicalObs, id: `in-flight:${escrow.id}`, amount, ccipPendingProof: proof, responseSha256: digest({ proof, amount }) }],
    };
  }

  it.each(["syrupusdt-maple", "sdola-inverse-finance", "susdat-saturn"])(
    "%s deducts the lockbox once and keeps failed in-flight claims visible",
    assetId => {
      const input = reviewedFixture(assetId);
      const { canonicalDeploymentKey, receiptDeploymentKeys } = input.plan.escrows[0]!;
      const packet = derivePartition(input)!;
      expect(packet).not.toBeNull();
      expect(packet.deployments.find(row => row.deploymentKey === canonicalDeploymentKey)?.currentSupplyUsd)
        .toBe(99 - receiptDeploymentKeys.length * 10);
      expect(packet.deployments.filter(row => row.chainId !== "ethereum").map(row => row.currentSupplyUsd))
        .toEqual(receiptDeploymentKeys.map(() => 10));
      expect(packet.unattributedSupplyUsd).toBe(1);
      expect(packet.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, packet.unattributedSupplyUsd)).toBe(100);
    },
  );

  it("keeps syrupusdt on D02 state and admits susdat's X Layer catalog", () => {
    const id = "susdat-saturn";
    expect(buildInventory(id, REVIEWED_ECONOMIC_SUPPLY_PLANS.get(id), ACTIVE_META_BY_ID.get(id))?.plan.deployments.some(row => row.chainId === "xlayer")).toBe(true);
    const p = REVIEWED_ECONOMIC_SUPPLY_PLANS.get("syrupusdt-maple")!;
    expect(p.reviewer).toContain("D02 evidence lane");
    expect([p.reviewedAtSec, p.expiresAtSec]).toEqual([1793120053, 1795712053]);
  });

  it("enforces multi-account escrow equality, lockbox proofs, and schema gates", () => {
    const lb = `0x${"5".repeat(40)}`, sp = `0x${"6".repeat(40)}`, h = "a".repeat(64);
    const b = reviewedFixture("syrupusdt-maple"), e = b.plan.escrows[0]!, src = e.inFlightSource!;
    if (!("kind" in src) || src.kind !== "evm-ccip-pending") throw new Error("ccip");
    e.additionalAccounts = [lb];
    src.lockBoxes = [{ account: lb, lockBoxRuntimeCodeSha256: h, tokenPoolAddress: sp, tokenPoolRuntimeCodeSha256: h, staged: true }];
    const pObs = b.observations.find(r => r.id === e.id)!;
    pObs.amount = (BigInt(pObs.amount) - 1n).toString();
    const xObs: EconomicSupplyObservation = { ...pObs, id: `${e.id}:${lb}`, amount: "1" };
    b.observations.push(xObs);
    const inf = b.inFlight[0]!, pf = inf.ccipPendingProof!;
    pf.sourceDigest = digest(src); pf.lockBoxes = [{ account: lb, tokenPoolAddress: sp }];
    const sign = () => { inf.responseSha256 = digest({ proof: pf, amount: inf.amount }); };
    sign(); expect(derivePartition(b)).not.toBeNull();
    for (const fn of [
      () => { xObs.amount = "2"; },
      () => { xObs.amount = "1"; xObs.anchorHash = `0x${"1".repeat(64)}`; },
      () => { xObs.anchorHash = pObs.anchorHash; b.observations.pop(); },
      () => { b.observations.push(xObs); delete pf.lockBoxes; sign(); },
    ]) { fn(); expect(derivePartition(b)).toBeNull(); }
    const mut = (p: ReviewedEconomicSupplyPlan, fn: (x: ReviewedEconomicSupplyPlan) => void) => { const c = structuredClone(p); fn(c); return c; };
    const at = fixture().plan;
    at.accountingFamily = "native-wrapped"; at.inFlightTreatment = "atomic-native-wrapper";
    at.deployments[0]!.holdingKind = "native-gas"; at.deployments[0]!.deploymentKey = `ethereum:native:${at.deployments[0]!.address}`;
    at.escrows[0]!.canonicalDeploymentKey = at.deployments[0]!.deploymentKey; at.escrows[0]!.inFlightSource = null;
    for (const bad of [
      mut(at, p => { p.escrows[0]!.additionalAccounts = [lb]; }),
      mut(fixture().plan, p => { p.escrows[0]!.additionalAccounts = [lb]; }),
      mut(b.plan, p => { p.escrows[0]!.additionalAccounts = [`0x${"7".repeat(40)}`]; }),
      mut(b.plan, p => { p.escrows[0]!.additionalAccounts = [src.lanes[0]!.destination.tokenPoolAddress]; }),
      mut(b.plan, p => { p.escrows[0]!.account = lb; delete p.escrows[0]!.additionalAccounts; }),
      mut(b.plan, p => { const s = p.escrows[0]!.inFlightSource; if (s && "lockBoxes" in s && s.lockBoxes) delete s.lockBoxes[0]!.staged; }),
    ]) expect(validPlan(bad)).toBe(false);
  });

  it.each(["missing", "digest", "review-clock", "initial-sequence"] as const)(
    "rejects a %s origin certificate even with a self-consistent response digest",
    mismatch => {
      const input = reviewedFixture("susdat-saturn");
      expect(derivePartition(input)).not.toBeNull();
      const observation = input.inFlight[0]!, proof = observation.ccipPendingProof!, lane = proof.lanes.find(row => row.historyOrigin)!;
      if (mismatch === "missing") delete lane.historyOrigin;
      if (mismatch === "digest") lane.historyOrigin!.witnessDigest = "0".repeat(64);
      if (mismatch === "review-clock") lane.historyOrigin!.reviewedAtSec--;
      if (mismatch === "initial-sequence") lane.initialSequence = "2";
      observation.responseSha256 = digest({ proof, amount: observation.amount });
      expect(derivePartition(input)).toBeNull();
    },
  );

  it.each<Mutation<EconomicFixture>>([
    ["receipt", input => input.observations.splice(1, 1)],
    ["pending", input => { input.inFlight = []; }],
    ["historical lane", input => input.inFlight[0]!.ccipPendingProof!.lanes.pop()],
    ["holding pin", input => { input.observations[1]!.anchorHash = `0x${"1".repeat(64)}`; }],
  ])("does not publish an sUSDat subtotal with missing or mismatched %s", (_, mutate) => {
    const input = reviewedFixture("susdat-saturn");
    expect(derivePartition(input)).not.toBeNull();
    mutate(input);
    expect(derivePartition(input)).toBeNull();
  });
});

describe("reviewed XGLD, srUSD and wiTRY OFT supply plans", () => {
  function cohortFixture(assetId: "xgld-unitas" | "srusd-reservoir" | "witry-brix"): EconomicFixture {
    const plan = structuredClone(REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId)!), meta = ACTIVE_META_BY_ID.get(assetId)!;
    const clockSec = plan.reviewedAtSec + 60, source = plan.liabilityInFlightSource ?? plan.escrows[0]!.inFlightSource!;
    if (!("kind" in source) || source.kind !== "evm-layerzero-oft-pending") throw new Error("Expected reviewed OFT pending source");
    const observations = plan.deployments.map((row, index) => holdingObservation(
      { number: source.sides[index]!.deploymentBlock + 100, timestamp: clockSec - 60, hash: `0x${String(index + 1).repeat(64)}` },
      row.deploymentKey, raw(index === 0 ? 100 : index === 1 ? 20 : 0, row.decimals!), "b".repeat(64),
    ));
    if (assetId === "xgld-unitas") observations[3]!.amount = "1";
    const canonical = observations[0]!;
    for (const escrow of plan.escrows) observations.push({ ...canonical, id: escrow.id, amount: observations[1]!.amount });
    const proof: NonNullable<EconomicSupplyObservation["layerZeroOftPendingProof"]> = {
      sourceDigest: digest(source), checkpointDigest: "f".repeat(64),
      pins: source.sides.map((side, index) => ({
        chainId: side.chainId, eid: side.eid, anchor: Number(observations[index]!.anchor),
        anchorHash: observations[index]!.anchorHash, observedAtSec: observations[index]!.observedAtSec,
      })),
      pathways: source.pathways.map(path => ({ ...path, sentNonce: "0", inboundNonce: "0", lazyInboundNonce: "0", pendingCount: 0, pendingAmountSD: "0" })),
    };
    const pending: EconomicSupplyObservation = {
      ...canonical, id: plan.liabilityInFlightSource ? "in-flight:liability" : `in-flight:${plan.escrows[0]!.id}`,
      amount: "0", layerZeroOftPendingProof: proof, responseSha256: digest({ proof, amount: "0" }),
    };
    return {
      ...economicInput(plan, meta, clockSec, "live-aggregate", { sourceGeneration: "independent-price", value: "4000" }),
      observations, inFlight: [pending],
    };
  }

  it("prefers authenticated Ethereum finality for XGLD without changing the fallback lag", () => {
    expect(REVIEWED_ECONOMIC_SUPPLY_PLANS.get("xgld-unitas")!.deployments.find(row => row.chainId === "ethereum")?.read).toEqual({
      kind: "evm-total-supply", safeBlockLag: 145, pinPolicy: "finalized-preferred",
    });
  });

  it("rejects the issuer's two-chain XGLD subset despite an otherwise valid pending schema", () => {
    const input = cohortFixture("xgld-unitas"), source = input.plan.liabilityInFlightSource!;
    if (!("kind" in source) || source.kind !== "evm-layerzero-oft-pending") throw new Error("Expected OFT");
    input.plan.deployments = input.plan.deployments.slice(0, 2);
    source.sides = source.sides.slice(0, 2);
    source.pathways = source.pathways.filter(path => path.sourceIndex < 2 && path.destinationIndex < 2);
    expect(validPlan(input.plan)).toBe(true);
    expect(buildInventory(input.plan.assetId, input.plan, input.meta)).toBeNull();
  });

  it("retains XGLD's measured Ethereum zero and Mantle dust without treating missing pending as zero", () => {
    const input = cohortFixture("xgld-unitas"), packet = derivePartition(input)!;
    expect(packet.aggregate.supplyUsd).toBe(100);
    expect(packet.deployments[2]!.currentSupplyUsd).toBe(0);
    const id = input.plan.assetId;
    const fixed = makeV9FixedInput({ assetId: id, clockSec: input.clockSec });
    Object.assign(fixed, {
      sourceGeneration: input.sourceGeneration, baseInputGenerationId: input.baseInputGenerationId, registryFingerprint: input.registryFingerprint,
      chainCirculatingById: {}, safetyScoreV9SupplyAttributionById: { [id]: packet },
      aggregateCirculatingById: { [id]: { circulating: { peggedUSD: 100 }, observedAtSec: input.aggregate.observedAtSec } },
      navPriceById: { [id]: { sourceId: input.referencePrice.sourceId, priceUsd: 4000, observedAtSec: input.referencePrice.observedAtSec } },
    });
    expect(buildReview(fixed, id, input.meta.bridgeRouteRisk)?.selectedBridgeRoutes).toHaveLength(4);
    expect(packet.deployments[3]!.currentSupplyUsd).toBeGreaterThan(0);
    expect(packet.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, 0)).toBeCloseTo(100);
    input.inFlight = [];
    expect(derivePartition(input)).toBeNull();
  });

  it.each<Mutation<EconomicFixture>>([
    ["missing holding", input => input.observations.pop()],
    ["different holding pin", input => { input.observations[3]!.anchorHash = `0x${"a".repeat(64)}`; }],
    ["missing pathway", input => input.inFlight[0]!.layerZeroOftPendingProof!.pathways.pop()],
    ["different price source", input => { input.referencePrice.sourceId = "gold-par"; }],
  ])("rejects XGLD's %s rather than granting control materiality", (_, mutate) => {
    const input = cohortFixture("xgld-unitas");
    mutate(input);
    expect(derivePartition(input)).toBeNull();
  });

  it("subtracts srUSD backing once and retains authenticated in-flight shares as unattributed", () => {
    const input = cohortFixture("srusd-reservoir"), pending = input.inFlight[0]!, proof = pending.layerZeroOftPendingProof!;
    Object.assign(proof.pathways[0]!, { sentNonce: "1", pendingCount: 1, pendingAmountSD: "1000000" });
    pending.amount = raw(1, 18);
    pending.responseSha256 = digest({ proof, amount: pending.amount });
    input.observations[2]!.amount = raw(21, 18);
    const packet = derivePartition(input)!;
    expect(supplyAmounts(packet)).toEqual([79, 20]);
    expect(packet.unattributedSupplyUsd).toBe(1);
    input.observations[2]!.amount = raw(20, 18);
    expect(derivePartition(input)).toBeNull();
  });

  it("rejects a srUSD receipt or escrow balance from a different same-chain state", () => {
    const input = cohortFixture("srusd-reservoir");
    expect(supplyAmounts(derivePartition(input)!)).toEqual([80, 20]);
    input.observations[2]!.anchor = String(Number(input.observations[2]!.anchor) - 1);
    expect(derivePartition(input)).toBeNull();
  });

  it("joins both wiTRY spokes to one canonical escrow and rejects an omitted Robinhood share holding", () => {
    const input = cohortFixture("witry-brix");
    input.observations[2]!.amount = raw(10, 18);
    input.observations[3]!.amount = raw(30, 18);
    const packet = derivePartition(input)!;
    expect(supplyAmounts(packet)).toEqual([70, 20, 10]);
    expect(packet.unattributedSupplyUsd).toBe(0);
    input.observations.splice(2, 1);
    expect(derivePartition(input)).toBeNull();
  });

  it.each([2010, 1800 + 1500, 1801 + 1500])("ages wiTRY's MegaETH-bound pin set %s seconds under the reviewed 1500 s margin", age => {
    expect(margins.megaeth).toBe(1500);
    const input = cohortFixture("witry-brix");
    expect(supplyAttributionPinMaxAgeSec(input.plan.deployments.map(row => row.chainId))).toBe(1800 + 1500);
    const pending = input.inFlight[0]!, proof = pending.layerZeroOftPendingProof!;
    for (const row of [...input.observations, ...proof.pins, pending]) row.observedAtSec = input.clockSec - age;
    pending.responseSha256 = digest({ proof, amount: pending.amount });
    expect(derivePartition(input) === null).toBe(age > 1800 + 1500);
  });
});
