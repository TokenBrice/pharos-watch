import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, keccak256, parseAbiParameters, toFunctionSelector, toHex } from "viem/utils";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { sha256Hex } from "@shared/lib/sha256";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { ReviewedEconomicSupplyPlanSchema, type CcipPendingRead, type CurveLzPendingRead, type LayerZeroOftPendingRead, type ReviewedEconomicSupplyPlan } from "@shared/types/safety-score-v9-supply-attribution";
import * as chainObservation from "../chain-observation";
import { readAttributionEvidence as readSusdeEvidence } from "../safety-score-v9/susde-attribution-evidence";
import type { SafetyScoreV9TransferMaterialityObservation } from "../safety-score-v9/transfer-materiality";
import * as evmRpc from "../evm-rpc";
import type { ChainRpcConfig } from "../chain-registry";
import { ECONOMIC_SUPPLY_BODY_CAPS, observeCurveLzPending, observeEconomicSolanaMint, observeReviewedEconomicDeploymentPartitionAttempt } from "../safety-score-v9/economic-supply-observer";
import { readEconomicXrplHolding } from "../safety-score-v9/economic-supply-observer-readers";
import { readAttributionEvidence as readSfrxUsd } from "../safety-score-v9/sfrxusd-attribution-evidence";
import { REVIEWED_ECONOMIC_SUPPLY_PLANS, reviewedEconomicDeploymentAttributionValidationError } from "../safety-score-v9/supply-attribution-contract";
import { makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import { admissionCodeForSupplyAttributionRejection, computeSupplyAttributionJournalIdV1, createSupplyAttributionJournalV1, SupplyAttributionJournalV1Schema, withSupplyAttributionJournalDiagnosticV1, type SupplyAttributionJournalV1Payload } from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { emitSupplyAttributionDiagnostic } from "../safety-score-v9/supply-attribution-diagnostics";
import type { SupplyAttributionAttemptDiagnostic } from "@shared/types/safety-score-v9-supply-attribution";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { createDwellirNativeCapability } from "../dwellir-native";
import { DWELLIR_NATIVE_ENDPOINTS } from "@shared/lib/dwellir-native-endpoints";

import { uint256 as word, addressWord } from "./safety-score-v9-supply-observation.test-support";
import { expectRecentPinRouting } from "../../test-helpers/recent-pin-routing";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
const CLOCK = 1790850000;
const HASH: `0x${string}` = `0x${"a".repeat(64)}`;
const BASE_FINALITY_MARGIN_SEC = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.finalityMarginSecByChainId.base!;
const MEGAETH_FINALITY_MARGIN_SEC = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.finalityMarginSecByChainId.megaeth!;
const OWNER = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MINT = "So11111111111111111111111111111111111111112";
const apiSource = (sourceId: string) => ({ sourceId, url: `https://issuer.example/${sourceId}`, amountPath: ["data", "amount"], observedAtPath: ["data", "observedAt"], generationPath: ["data", "generation"] });
const apiBody = (amount: unknown = "1", observedAt: unknown = CLOCK - 60) => ({ data: { amount, observedAt, generation: "issuer-snapshot" } });
const account = (supply = "100000000") => ({ context: { slot: 100 }, value: { owner: OWNER, data: { parsed: { type: "mint", info: { supply, decimals: 6 } } } } });
const unavailable = (failedRouteId?: string) => ({
  status: "rejected", rejectionCode: "deployment-state-unavailable", ...(failedRouteId === undefined ? {} : { failedRouteId }),
});
const reconciliationFailed = { status: "rejected", rejectionCode: "packet-reconciliation-failed" };
const inventoryUnavailable = { status: "rejected", rejectionCode: "route-inventory-unavailable", failedRouteId: null };
const diagnosticFixture = (detail: Partial<SupplyAttributionAttemptDiagnostic>): SupplyAttributionAttemptDiagnostic => ({
  observer: "economic-deployment", sourceId: "alpha", laneId: null, chainId: null, providerOrigin: null,
  method: "partition-attempt", phase: "observation-rejected", beforeCursor: null, afterCursor: null,
  targetCursor: null, pinObservedAtSec: null, finalizedLagBlocks: null, persisted: false,
  authenticatedCursorAdvanced: false, incompleteBootstrap: false, hardEvidenceFailure: true,
  failurePredicate: "deployment-state-unavailable", ...detail,
});

function fixture() {
  const address = `0x${"1".repeat(40)}`;
  const plan: ReviewedEconomicSupplyPlan = {
    assetId: "alpha", reviewer: "reviewer", reviewedAtSec: CLOCK - 86400, expiresAtSec: CLOCK + 86400,
    evidenceUrls: ["https://issuer.example/accounting"], economicScope: "All circulating holder claims",
    sourceId: "reference", accountingFamily: "independent-liability", commonClaimUnit: "claim", exhaustive: true, inFlightTreatment: "observed-reconciled",
    deployments: [{ deploymentKey: `ethereum:${address}`, chainId: "ethereum", address, holdingKind: "contract", amountBasis: "fixed-token-units", decimals: 6, routeId: null, read: { kind: "evm-total-supply", safeBlockLag: 2 }, claimUnit: "claim", conversionSourceId: null }],
    excludedRegistryDeploymentKeys: [], exclusions: [], escrows: [], conversionSources: [], referencePriceSource: null, liabilityInFlightSource: null,
  };
  const fixedInput = makeV9FixedInput({ assetId: "alpha", clockSec: CLOCK });
  Object.assign(fixedInput, {
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, sourceGeneration: "source", registryFingerprint: "d".repeat(64),
    aggregateCirculatingById: { alpha: { circulating: { peggedUSD: 100 }, observedAtSec: CLOCK - 60 } },
    chainCirculatingById: {}, navPriceById: { alpha: { sourceId: "reference", priceUsd: 1, observedAtSec: CLOCK - 60, confidence: "high" } },
  });
  vi.spyOn(REVIEWED_ECONOMIC_SUPPLY_PLANS, "get").mockImplementation(id => id === "alpha" ? plan : undefined);
  vi.spyOn(ACTIVE_META_BY_ID, "get").mockImplementation(id => id === "alpha" ? {
    contracts: plan.deployments.filter(row => row.holdingKind !== "native-gas").map(row => ({ chain: row.chainId, address: row.address!, decimals: row.decimals })),
  } as StablecoinMeta : undefined);
  const chainRpcs = new Map<string, ChainRpcConfig>();
  return { plan, fixedInput, assetId: "alpha", chainRpcs, scoringClockSec: CLOCK, run(signal?: AbortSignal, scoringClockSec = CLOCK) { return observeReviewedEconomicDeploymentPartitionAttempt({ assetId: "alpha", fixedInput, chainRpcs, signal, scoringClockSec }); } };
}

function spyOnEvmRpc() {
  return {
    blockNumber: vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockResolvedValue(102),
    blockHeader: vi.spyOn(evmRpc, "fetchEvmBlockHeader"),
    multicall: vi.spyOn(evmRpc, "fetchEvmMulticall3Aggregate3AtBlock"),
    batch: vi.spyOn(evmRpc, "fetchEvmRpcBatch").mockResolvedValue(["0xde0b6b3a7640000"]),
  };
}

let rpc: ReturnType<typeof spyOnEvmRpc>;

function mockHoldings(amounts: Record<string, bigint> = {}, defaultAmount = 100000000n) {
  rpc.multicall.mockImplementation(async (_chain, calls) => calls.map(({ label }) => ({
    label, success: true, returnData: word(label.endsWith(":decimals") ? 6n : amounts[label] ?? defaultAmount),
  })));
}

beforeEach(() => {
  rpc = spyOnEvmRpc();
  mockFinalizedAt(100, CLOCK - 60);
  mockHoldings();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function header(number = 100, timestamp = CLOCK - 60) {
  return { number, timestamp, hash: HASH };
}

/** Headers keep the requested height; "finalized" resolves to `finalized`. Every header carries `timestamp`. */
function mockFinalizedAt(finalized: number, timestamp: number): void {
  rpc.blockHeader.mockImplementation(async (_chain, number) =>
    header(number === "finalized" ? finalized : number, timestamp));
}

function mockMissingFinalizedHead(): void {
  rpc.blockHeader.mockImplementation(async (_chain, number) =>
    number === "finalized" ? null : header(number));
}

function addDeployment(plan: ReviewedEconomicSupplyPlan, chainId: string) {
  const address = `0x${"2".repeat(40)}`;
  const row = { ...plan.deployments[0]!, deploymentKey: `${chainId}:${address}`, chainId, address };
  plan.deployments.push(row);
  return row;
}

function addEscrow(
  plan: ReviewedEconomicSupplyPlan,
  inFlightSource: ReviewedEconomicSupplyPlan["escrows"][number]["inFlightSource"],
  account: string,
  receiptChainId = "base",
  escrowAmount = 20000000n,
) {
  const receipt = addDeployment(plan, receiptChainId);
  plan.accountingFamily = "lock-mint";
  plan.escrows = [{
    id: "bridge", canonicalDeploymentKey: plan.deployments[0]!.deploymentKey, account,
    receiptDeploymentKeys: [receipt.deploymentKey], receiptClaimSources: [], independentReceiptLiability: false, inFlightSource,
  }];
  mockHoldings({ bridge: escrowAmount, [receipt.deploymentKey]: 19000000n });
}

describe("reviewed economic supply observation", () => {
  it("reconciles the pinned Frax proxies, LP claims and numbered Somnia read without publishing them", async () => {
    vi.restoreAllMocks();
    // Compact Dec 12 capture. Keep the actual runtime bytecode, hashed state
    // selectors, signed liability rows and ABI results. Drop unrelated block data.
    const file = new URL("./fixtures/sfrxusd-balances-20261212.json.br", import.meta.url);
    const capture = JSON.parse(brotliDecompressSync(readFileSync(fileURLToPath(file.href))).toString()) as {
      clockSec: number; source: string; sheet: unknown; rpc: Record<string, unknown>;
    };
    const observations: SafetyScoreV9TransferMaterialityObservation[] = [{
      deploymentKey: "somnia:0x00000000fd8c4b8a413a06821456801295921a71", status: "rejected" as const,
      rawTokenUnits: null, decimals: null, blockNumber: null, observedAtSec: null,
    }];
    const run = () => readSfrxUsd({ clockSec: capture.clockSec, observations, signal: new AbortController().signal });
    const missing = new Set<string>();
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url) === capture.source) return Response.json(capture.sheet);
      const { method, params, id } = JSON.parse(String(init?.body));
      const key = JSON.stringify([new URL(String(url)).hostname, method, params]);
      if (!(key in capture.rpc)) missing.add(key.slice(0, 100));
      return Response.json({ jsonrpc: "2.0", id, result: capture.rpc[key] });
    });
    const report = await run();
    expect([...missing]).toEqual([]);
    expect(report.nativePins.ethereum?.pools.map(p => p.deltaE18)).toEqual(["355964222147902473", "113114533555147809", "0"]);
    expect(report.nativePins.fraxtal?.afterReportedDeductionsE18).toBe("4935646774863688274722345");
    expect(report.blockers).toContain("pool-deduction-unreconciled");
    expect(report.admissible).toBe(false);
    const somnia = (r: typeof report) => r.deployments.find(d => d.chain === "somnia");
    expect(somnia(report)).toMatchObject({ capturedE18: null, probe: { hashBound: false, eid: 30380, supplyE18: "0" } });
    const celo = (r: typeof report) => r.deployments.find(d => d.chain === "celo")!;
    expect(celo(report).hub?.headroomLessCushionMinusStockE18).toBeNull();
    const stock = { deploymentKey: celo(report).deploymentKey!, status: "accepted" as const,
      rawTokenUnits: "2067148242648000000000000", decimals: 18, blockNumber: "10", blockHash: HASH, observedAtSec: capture.clockSec };
    observations.push(stock);
    expect(celo(await run()).hub).toMatchObject({ sheetDeltaE18: String(10n ** 21n), headroomLessCushionMinusStockE18: "0" });
    stock.rawTokenUnits = String(BigInt(stock.rawTokenUnits) + 1n);
    expect(celo(await run()).hub?.headroomLessCushionMinusStockE18).toBe("-1");

    const read = evmRpc.fetchEvmMulticall3Aggregate3AtBlock;
    const counters = "totalTransfersAndInitialTotalSupply(uint32)30125";
    for (const [label, reason] of [[counters, "invalid-hub-ledger"], [counters, "hub-baseline-drift"],
      ["peers(uint32)30125", "hub-peer-drift"]] as const) {
      const spy = vi.spyOn(evmRpc, "fetchEvmMulticall3Aggregate3AtBlock").mockImplementation(async (...args) => {
        const rows = await read(...args);
        const row = rows?.find(r => r.label === label);
        if (row) row.returnData = reason === "hub-baseline-drift" ? `0x${"0".repeat(192)}` : word(0n);
        return rows;
      });
      const changed = await run();
      expect(changed.blockers).toContain(reason);
      const hub = celo(changed).hub;
      expect(reason === "invalid-hub-ledger" ? hub : hub?.headroomLessCushionMinusStockE18).toBeNull();
      spy.mockRestore();
    }

    const keys = Object.keys(capture.rpc);
    capture.rpc[keys.find(k => k.includes("0x416ecebf"))!] = word(30396n);
    capture.rpc[keys.find(k => k.includes("eth_getStorageAt"))!] = word(0n);
    const drift = await run();
    expect(somnia(drift)?.probe).toBeNull();
    expect(drift.blockers).toEqual(expect.arrayContaining(["ethereum-proxy-drift", "somnia-spoke-probe-failed"]));
    for (const key of keys.filter(k => k.includes("eth_getBlockByNumber"))) {
      Object.assign(capture.rpc[key]!, { timestamp: "0x1" });
    }
    const stale = await run();
    expect(stale.nativePins).toEqual({ ethereum: null, fraxtal: null });
    expect(stale.blockers).toContain("fraxtal-sheet-pin-clock");
  });

  it("compares Frax signed E18 rows to exact deployment units without admitting a partial sheet", async () => {
    const contracts = ACTIVE_META_BY_ID.get("sfrxusd-frax")!.contracts!;
    const token = (chain: string) => contracts.find(row => row.chain === chain)!;
    const supply = (chain: string, name: string, tokenQuantityE18: string) => ({
      chain, tokenAddress: token(chain).address, contractAddress: token(chain).address, address: "",
      tokenSymbol: "sfrxUSD", category: "liability:remaining_frax_supply", tokenQuantityE18,
      description: `Total supply of sfrxUSD on ${name}`, tokenQuantity: 1,
    });
    const remote = supply("fraxtal", "solana (LayerZero EID 30168)", "123000000000");
    const eth = supply("ethereum", "ethereum", "100000000000000000001");
    const bridge = { ...eth, address: "0x34C0bD5877A5Ee7099D0f5688D65F4bB9158BDE2", description: "L1 bridge", tokenQuantityE18: "-99999999999999999999" };
    const rows = [remote, bridge, supply("fraxtal", "celo (LayerZero EID 30125)", "7"), eth, supply("fraxtal", "fraxtal", "0")];
    const capture = (chain: string, rawTokenUnits: string) => ({
      deploymentKey: `${chain}:${token(chain).address}`, status: "accepted" as const, rawTokenUnits,
      decimals: token(chain).decimals, blockNumber: "10", blockHash: HASH, observedAtSec: CLOCK,
    });
    const sol = capture("solana", "123");
    const run = (liabilities: unknown[], asOfTimestamp: string | null, observations = [sol, capture("ethereum", "100000000000000000000"), capture("celo", "7"), capture("somnia", "0")]) => {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ asOfBlock: { ethereum: 10, fraxtal: 20 }, asOfTimestamp, liabilities }));
      return readSfrxUsd({ clockSec: CLOCK, observations, signal: new AbortController().signal });
    };
    const iso = (offset = 0) => new Date((CLOCK + offset) * 1000).toISOString();
    const now = iso();
    const report = await run(rows, now);
    expect(JSON.parse(JSON.stringify(report))).toMatchObject({
      status: "blocked", comparable: 3, exact: 2, source: { sourceObservedAtSec: CLOCK, responseSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      reportedTotalsE18: { native: eth.tokenQuantityE18, remote: "123000000007", deductions: bridge.tokenQuantityE18, net: "123000000009" },
    });
    const deployment = (chain: string) => report.deployments.find(row => row.chain === chain);
    expect(deployment("ethereum")).toMatchObject({ deltaE18: "1", reasons: ["quantity-mismatch"] });
    expect(deployment("solana")).toMatchObject({ eid: 30168, deltaE18: "0", reasons: [] });
    const oft = "0x00000000fd8c4b8a413a06821456801295921a71";
    expect(deployment("celo")).toMatchObject({ eid: 30125, deploymentKey: "celo:" + oft, deltaE18: "0" });
    expect(deployment("somnia")).toMatchObject({ eid: 30380, deploymentKey: "somnia:" + oft, reported: null,
      capturedE18: "0", deltaE18: null, reasons: ["missing-sheet-supply"] });
    expect((await run([...rows, bridge], now)).blockers).toContain("duplicate-deduction");
    expect(report.deployments.filter(row => row.deploymentKey && row.eid === null).map(row => row.chain)).toEqual(["ethereum", "fraxtal"]);
    for (const [change, reason] of [
      [{ tokenQuantityE18: 123 }, "invalid-sheet"], [{ tokenQuantityE18: "-1" }, "unrecognized-liability"],
      [{ tokenAddress: eth.tokenAddress }, "token-identity-mismatch"], [{ description: remote.description.replace("30168", "30125") }, "eid-chain-mismatch"],
      [{ description: remote.description.replace("30168", "39999") }, "unknown-eid"], [{}, "duplicate-supply"],
    ] as const) {
      const invalid = await run([...rows, { ...remote, ...change }], now);
      expect(invalid.blockers).toContain(reason);
      expect(invalid.reportedTotalsE18).toBeNull();
    }
    expect((await run(rows, null, [sol, sol])).blockers).toEqual(expect.arrayContaining(["duplicate-observation", "invalid-source-clock"]));
    expect((await run(rows, iso(1), [{ ...sol, decimals: 18 }])).blockers)
      .toEqual(expect.arrayContaining(["future-source-clock", "invalid-observation"]));
    expect((await run(rows, iso(-report.observationMaxAgeSec - 1))).blockers)
      .toEqual(expect.arrayContaining(["stale-source-clock", "source-observation-skew"]));
  });
  it("journals typed body rejection and bounded exact leaf provenance without changing old IDs", () => {
    const payload: SupplyAttributionJournalV1Payload = { schemaVersion: 1, lane: "supply-attribution", assetId: "alpha", attemptId: "attempt", sourceId: "reviewed.economic-deployment-partition.v1", sourceOriginClass: "issuer-disclosure-plus-onchain", baseInputGenerationId: "input", sourceGeneration: "source", registryFingerprint: "a".repeat(64), routeInventoryDigest: null, attemptCode: "supply-attribution.collector.attempted", admissionCode: admissionCodeForSupplyAttributionRejection("observer-body-over-cap"), fallbackCode: "supply-attribution.fallback.aggregate-only", rejectionCode: "observer-body-over-cap", attemptedAtSec: CLOCK, completedAtSec: CLOCK, scoringClockSec: CLOCK, sourceObservedAtSec: null, failedRouteId: "route", contentSha256: null };
    let diagnostic: SupplyAttributionAttemptDiagnostic | undefined;
    emitSupplyAttributionDiagnostic(value => { diagnostic = value; }, { observer: "economic-deployment", sourceId: "reference", hardEvidenceFailure: true, failurePredicate: "observer-body-over-cap", operands: { maxBytes: 262144, observedBytes: 262145 } });
    const original = createSupplyAttributionJournalV1(payload), enriched = withSupplyAttributionJournalDiagnosticV1(payload, diagnostic);
    expect(enriched.diagnosticLeaf).toEqual({ predicate: "observer-body-over-cap", evidenceSha256: sha256Hex(stableJsonStringifyV1(diagnostic)) });
    expect(SupplyAttributionJournalV1Schema.safeParse(createSupplyAttributionJournalV1(enriched)).success).toBe(true);
    expect(createSupplyAttributionJournalV1(withSupplyAttributionJournalDiagnosticV1(payload, undefined)).journalId).toBe(original.journalId);
    let saturated = payload;
    for (const field of ["attemptId", "baseInputGenerationId", "sourceGeneration", "failedRouteId"] as const) {
      for (let length = 1; length <= 192; length++) {
        const candidate = { ...saturated, [field]: "x".repeat(length) };
        if (SupplyAttributionJournalV1Schema.safeParse({ ...candidate, journalId: computeSupplyAttributionJournalIdV1(candidate) }).success) saturated = candidate;
      }
    }
    expect(withSupplyAttributionJournalDiagnosticV1(saturated, diagnostic)).toBe(saturated);
    expect(new TextEncoder().encode(JSON.stringify(createSupplyAttributionJournalV1(withSupplyAttributionJournalDiagnosticV1(saturated, diagnostic)))).byteLength).toBeLessThanOrEqual(1152);
  });
  it("admits a pinned EVM supply with its rechecked block identity and conserved allocation", async () => {
    const f = fixture();
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.observations).toEqual([expect.objectContaining({ deploymentKey: f.plan.deployments[0]!.deploymentKey, amount: "100000000", anchor: "100", anchorHash: HASH, observedAtSec: CLOCK - 60 })]);
    expect(result.attribution.deployments[0]!.currentSupplyUsd).toBe(100);
    expect(result.attribution.unattributedSupplyUsd).toBe(0);
    // Reviewed safety lag is not an authenticated finalized head.
    expect(rpc.multicall.mock.calls[0][3]?.recentStatePin).toBeUndefined();
  });
  it("passes the observed chain head to numbered header searches", async () => {
    const f = fixture();
    expect((await f.run()).status).toBe("accepted");
    expect(rpc.blockHeader).toHaveBeenCalledWith("ethereum", 100,
      expect.objectContaining({ observedHeadBlock: 102 }));
  });
  function finalizedPreferredFixture() {
    const f = fixture();
    f.plan.deployments[0]!.read = { kind: "evm-total-supply", safeBlockLag: 15059, pinPolicy: "finalized-preferred" };
    rpc.blockNumber.mockResolvedValue(20000);
    return f;
  }

  it("passes the observed chain head to the finalized-preferred canonical recheck", async () => {
    const f = finalizedPreferredFixture();
    mockFinalizedAt(19000, CLOCK - 900);
    expect((await f.run()).status).toBe("accepted");
    expect(rpc.blockHeader).toHaveBeenCalledWith("ethereum", 19000,
      expect.objectContaining({ observedHeadBlock: 20000 }));
  });

  it("replaces the reviewed heuristic with authenticated finalized state, never a latest substitution", async () => {
    const f = finalizedPreferredFixture();
    rpc.blockHeader.mockImplementation(async (_chain, number) => {
      const height = number === "finalized" ? 19000 : number;
      return { number: height, hash: HASH, timestamp: height === 4941 ? CLOCK - 1847 : CLOCK - 900 };
    });
    const result = await f.run();
    expect(result).toMatchObject({ status: "accepted", attribution: {
      baseInputGenerationId: f.fixedInput.baseInputGenerationId,
      aggregate: { observedAtSec: CLOCK - 60 },
      observations: [expect.objectContaining({ anchor: "19000", observedAtSec: CLOCK - 900 })],
    } });
    expect(rpc.blockHeader).not.toHaveBeenCalledWith("ethereum", 4941, expect.anything());
  });
  it.each(["missing", "stale"])("retains reviewed lag when optional finalized proof is %s", async failure => {
    const f = fixture();
    f.plan.deployments[0]!.read = { kind: "evm-total-supply", safeBlockLag: 2, pinPolicy: "finalized-preferred" };
    if (failure === "missing") mockMissingFinalizedHead();
    else rpc.blockHeader.mockImplementation(async (_chain, number) => ({
      number: number === "finalized" ? 90 : number,
      timestamp: number === "finalized" || number === 90 ? CLOCK - 3600 : CLOCK - 60,
      hash: HASH,
    }));
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: {
      observations: [expect.objectContaining({ anchor: "100", observedAtSec: CLOCK - 60 })],
    } });
    expect(rpc.blockHeader).toHaveBeenCalledWith("ethereum", "finalized",
      expect.objectContaining({ chainRpcs: f.chainRpcs, signal: undefined, minTimestampSec: expect.any(Number) }));
    expect(rpc.multicall.mock.calls[0][3]?.recentStatePin).toBeUndefined();
  });
  it.each([1847, 1790])("rejects %is-old pins without enough capture headroom before reading quantities", async age => {
    const f = fixture();
    mockFinalizedAt(100, CLOCK - age);
    const result = await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, assetDeadlineMs: Date.now() + 30_000 });
    expect(result).toMatchObject({ status: "rejected" });
    expect(rpc.multicall).not.toHaveBeenCalled();
  });
  it("ages original observations through final derivation instead of renewing their clocks", async () => {
    const f = fixture();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => CLOCK * 1000 + elapsed);
    mockFinalizedAt(100, CLOCK - 1790);
    rpc.multicall.mockImplementation(async (_chain, calls) => {
      elapsed = 20_000;
      return calls.map(call => ({ label: call.label, success: true, returnData: word(call.label.endsWith(":decimals") ? 6n : 100000000n) }));
    });
    expect(await f.run()).toMatchObject({ status: "rejected", rejectionCode: "deployment-observation-skew" });
  });
  it("batches same-chain supplies and balance exclusions at one pin without mixing amounts", async () => {
    const f = fixture();
    const second = addDeployment(f.plan, "ethereum");
    f.plan.exclusions = [{ id: "treasury", deploymentKey: second.deploymentKey, account: `0x${"3".repeat(40)}` }];
    mockHoldings({ [f.plan.deployments[0]!.deploymentKey]: 100000000n, treasury: 100000000n }, 1000000000n);
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.deployments.map(row => row.currentSupplyUsd)).toEqual([10, 90]);
    expect(result.attribution.observations.map(row => row.amount)).toEqual(["100000000", "1000000000", "100000000"]);
    expect(new Set(result.attribution.observations.map(row => row.anchorHash))).toEqual(new Set([HASH]));
    expect(rpc.multicall).toHaveBeenCalledTimes(1);
    expect(rpc.multicall.mock.calls[0][1]).toHaveLength(6);
    expect(rpc.multicall.mock.calls[0][3])
      .toMatchObject({ stateBlockHash: HASH, multicallFallbackBlockHash: HASH });
  });

  it.each(["coherent", "lookup unavailable", "future aligned pin", "stale oldest pin"] as const)(
    "aligns divergent safe heads without weakening admission: %s", async scenario => {
      const f = fixture(), first = f.plan.deployments[0]!;
      f.plan.deployments.push({ ...first, deploymentKey: `base:${first.address}`, chainId: "base" });
      const oldest = CLOCK - (scenario === "stale oldest pin" ? 1801 + BASE_FINALITY_MARGIN_SEC : 300);
      const target = oldest + 120;
      rpc.blockHeader.mockImplementation(async (chain, number) => {
        const height = number === "finalized" ? 100 : number;
        if (chain === "base" && height !== 100 && scenario === "lookup unavailable") return null;
        return {
          number: height, hash: HASH,
          timestamp: chain === "ethereum" ? oldest : scenario === "future aligned pin"
            ? CLOCK - 60 : CLOCK - 60 - (100 - height) * 24,
        };
      });
      const result = await f.run();
      if (scenario !== "coherent") {
        expect(result.status).toBe("rejected");
        if (scenario !== "stale oldest pin") expect(rpc.multicall).not.toHaveBeenCalled();
        return;
      }
      expect(result).toMatchObject({ status: "accepted", attribution: {
        aggregate: { observedAtSec: CLOCK - 60 },
        observations: [
          expect.objectContaining({ anchor: "100", observedAtSec: oldest }),
          expect.objectContaining({ anchor: "92", observedAtSec: target - 72 }),
        ],
      } });
      expect(rpc.multicall.mock.calls.map(call => [call[0], call[2]]))
        .toEqual([["ethereum", 100], ["base", 92]]);
      // Stop at the first in-window header and reuse it for the state reads;
      // the only repeat of that number is the mandatory final reorg check.
      expect(rpc.blockHeader.mock.calls
        .filter(([chain]) => chain === "base").map(([, number]) => number))
        .toEqual([100, 99, 98, 96, 92, 92]);
    },
  );

  it("rejects the exact failed batch leaf, never treating its unavailable amount as zero", async () => {
    const f = fixture();
    const second = addDeployment(f.plan, "ethereum");
    rpc.multicall.mockImplementation(async (_chain, calls) =>
      calls.map(call => ({ label: call.label, success: call.label !== second.deploymentKey,
        returnData: word(call.label.endsWith(":decimals") ? 6n : 100000000n) })),
    );
    expect(await f.run()).toEqual(unavailable(second.deploymentKey));
    expect(rpc.multicall).toHaveBeenCalledTimes(1);
  });

  it("admits pre-capture state newer than the previous source clock without redating its source", async () => {
    const f = fixture();
    mockFinalizedAt(100, CLOCK + 599);
    const result = await f.run(undefined, CLOCK + 600);
    expect(result).toMatchObject({ status: "accepted", attribution: {
      baseInputGenerationId: f.fixedInput.baseInputGenerationId, sourceGeneration: "source",
      scoringClockSec: CLOCK + 600, aggregate: { observedAtSec: CLOCK - 60, sourceGeneration: "source" },
      observations: [expect.objectContaining({ observedAtSec: CLOCK + 599, anchorHash: HASH })],
    } });
  });

  it.each([CLOCK - 1, NaN, CLOCK + 0.5])("rejects an inadmissible capture clock %s", async scoringClockSec => {
    const f = fixture();
    expect(await f.run(undefined, scoringClockSec)).toMatchObject(reconciliationFailed);
  });

  it("spends no RPC or reference request outside the reviewed observer window", async () => {
    const f = fixture();
    f.plan.reviewedAtSec = CLOCK + 1;
    f.plan.expiresAtSec = CLOCK + 2;
    for (const at of [CLOCK, CLOCK + 2, CLOCK + 3]) {
      expect(await f.run(undefined, at)).toMatchObject({ status: "rejected", rejectionCode: "observation-stale" });
    }
    expect(rpc.blockNumber).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect((await f.run(undefined, CLOCK + 1)).status).toBe("accepted");
  });

  it("fails closed when a reviewed deployment observer throws", async () => {
    const f = fixture();
    rpc.blockNumber.mockRejectedValue(new Error("RPC unavailable"));
    expect(await f.run()).toEqual(unavailable(f.plan.deployments[0]!.deploymentKey));
  });

  it.each(["hash", "timestamp", "missing"])("rejects a changed %s on the pinned block recheck", async change => {
    const f = fixture();
    rpc.blockHeader.mockResolvedValueOnce(header()).mockResolvedValueOnce(change === "missing" ? null : { number: 100, timestamp: CLOCK - (change === "timestamp" ? 61 : 60), hash: change === "hash" ? `0x${"b".repeat(64)}` : HASH });
    expect(await f.run()).toEqual({ status: "rejected", rejectionCode: "deployment-state-invalid", failedRouteId: "anchor:ethereum" });
  });

  it.each(["malformed", "oversized", "wrong decimals", "failed call"])("fails closed on %s EVM results", async failure => {
    const f = fixture();
    rpc.multicall.mockResolvedValue([{ label: "supply", success: failure !== "failed call", returnData: failure === "malformed" ? "0xzz" : failure === "oversized" ? `0x${"1".repeat(66)}` : word(100000000n) }, { label: "decimals", success: true, returnData: word(failure === "wrong decimals" ? 18n : 6n) }]);
    expect(await f.run()).toEqual(unavailable(f.plan.deployments[0]!.deploymentKey));
  });

  it("rejects unavailable safe heads, missing aggregate clocks and unreviewed assets", async () => {
    const f = fixture();
    rpc.blockNumber.mockResolvedValue(1);
    expect(await f.run()).toMatchObject(unavailable());
    f.fixedInput.aggregateCirculatingById.alpha!.observedAtSec = null;
    expect(await f.run()).toEqual({ ...reconciliationFailed, failedRouteId: null });
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, assetId: "unreviewed" })).toEqual(inventoryUnavailable);
  });

  function apiFixture() {
    const f = fixture();
    f.plan.referencePriceSource = apiSource("reference");
    return f;
  }

  it("reads reviewed nested API price and conversion amounts and retains their provenance", async () => {
    const f = apiFixture();
    f.plan.conversionSources = [apiSource("conversion")];
    f.plan.deployments[0]!.claimUnit = "shares";
    f.plan.deployments[0]!.conversionSourceId = "conversion";
    const text = JSON.stringify(apiBody("1.25"));
    vi.mocked(fetch).mockImplementation(async () => new Response(text));
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.referencePrice).toEqual({ sourceId: "reference", value: "1.25", observedAtSec: CLOCK - 60, sourceGeneration: "issuer-snapshot", responseSha256: sha256Hex(text) });
    expect(result.attribution.conversions[0]).toMatchObject({ sourceId: "conversion", value: "1.25" });
  });

  function erc4626Fixture() {
    const f = fixture(), row = f.plan.deployments[0]!;
    row.claimUnit = "local-vault-shares"; row.conversionSourceId = "vault-nav";
    const assetAddress = `0x${"4".repeat(40)}`;
    f.plan.conversionSources = [{ kind: "evm-erc4626-convert-to-assets", sourceId: "vault-nav",
      chainId: row.chainId, vaultAddress: row.address!, vaultRuntimeCodeSha256: sha256Hex("0x6000"),
      immutable: true, assetAddress, shareDecimals: 6, assetDecimals: 18 }];
    const state = ["0x6000", addressWord(assetAddress), word(6n), word(18n), word(1067335739311306659n)];
    rpc.batch.mockResolvedValue(state);
    return { ...f, state };
  }

  it("values immutable vault shares at their exact holding pin without rounding away the conversion", async () => {
    const f = erc4626Fixture();
    expect(ReviewedEconomicSupplyPlanSchema.safeParse(f.plan).success).toBe(true);
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.conversions).toEqual([expect.objectContaining({
      value: "1.067335739311306659", observedAtSec: CLOCK - 60,
      sourceGeneration: `ethereum:100:${HASH}`, erc4626Proof: { anchor: 100, anchorHash: HASH, assets: "1067335739311306659" },
    })]);
    expect(result.attribution.deployments[0]!.currentSupplyUsd).toBe(100);
    const calls = rpc.batch.mock.calls[0][1];
    expect(calls).toHaveLength(5);
    expect(calls.every(call => JSON.stringify(call.params[call.params.length - 1]) === JSON.stringify({ blockHash: HASH, requireCanonical: true }))).toBe(true);
    expect(calls[4].params[0]).toEqual({ to: f.plan.deployments[0]!.address,
      data: toFunctionSelector("convertToAssets(uint256)") + (10n ** 6n).toString(16).padStart(64, "0") });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["missing", "runtime", "asset", "share decimals", "asset decimals", "zero", "malformed", "revert", "stale"])("rejects %s vault conversion without allocation fallback", async failure => {
    const f = erc4626Fixture();
    if (failure === "runtime") f.state[0] = "0x6001";
    if (failure === "asset") f.state[1] = word(1n);
    if (failure === "share decimals") f.state[2] = word(18n);
    if (failure === "asset decimals") f.state[3] = word(6n);
    if (failure === "zero") f.state[4] = word(0n);
    if (failure === "malformed") f.state[4] = "0x1";
    if (failure === "missing") rpc.batch.mockResolvedValue(null);
    if (failure === "revert") rpc.batch.mockRejectedValue(new Error("RPC reverted"));
    if (failure === "stale") rpc.blockHeader.mockResolvedValue({ number: 100, hash: HASH, timestamp: CLOCK - 1801 });
    expect(await f.run()).toMatchObject({ status: "rejected" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["1e3", "-1", "0", "9".repeat(400)])("rejects invalid reviewed API amount %s", async amount => {
    const f = apiFixture();
    vi.mocked(fetch).mockResolvedValue(jsonResponse(apiBody(amount)));
    expect(await f.run()).toMatchObject(reconciliationFailed);
  });

  it.each([undefined, CLOCK - 86400, CLOCK + 1])("rejects missing, stale or future API observation time %s", async time => {
    const f = apiFixture();
    const body = apiBody(); body.data.observedAt = time;
    vi.mocked(fetch).mockResolvedValue(jsonResponse(body));
    expect(await f.run()).toMatchObject({ status: "rejected", rejectionCode:
      time === CLOCK - 86400 ? "deployment-observation-skew" : "packet-reconciliation-failed" });
  });

  it.each(["malformed JSON", "HTTP error"])("fails closed on reviewed API %s", async failure => {
    const f = apiFixture();
    vi.mocked(fetch).mockResolvedValue(failure === "malformed JSON" ? new Response("{") : jsonResponse(apiBody(), 503));
    expect(await f.run()).toMatchObject({ status: "rejected", rejectionCode: failure === "malformed JSON" ? "deployment-state-unavailable" : "packet-reconciliation-failed" });
  });
  it("accepts an API body exactly at its UTF-8 ceiling without changing its hash", async () => {
    const f = apiFixture();
    const body = JSON.stringify(apiBody()), text = body + " ".repeat(ECONOMIC_SUPPLY_BODY_CAPS.conversion - body.length);
    vi.mocked(fetch).mockResolvedValue(new Response(text));
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.referencePrice.responseSha256).toBe(sha256Hex(text));
  });

  it.each(["declared", "streamed"])("rejects %s API overflow with cancellation and typed provenance", async mode => {
    const f = apiFixture();
    const cancel = vi.fn(), onDiagnostic = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { if (mode === "streamed") controller.enqueue(new TextEncoder().encode("é".repeat(ECONOMIC_SUPPLY_BODY_CAPS.conversion / 2 + 1))); }, cancel });
    const response = new Response(body, { headers: mode === "declared" ? { "Content-Length": String(ECONOMIC_SUPPLY_BODY_CAPS.conversion + 1) } : { "Content-Length": "1" } });
    const parse = vi.spyOn(response, "json"), text = vi.spyOn(response, "text");
    vi.mocked(fetch).mockResolvedValue(response);
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic })).toMatchObject({ status: "rejected", rejectionCode: "observer-body-over-cap", failedRouteId: "reference" });
    expect(cancel).toHaveBeenCalledOnce(); expect(parse).not.toHaveBeenCalled(); expect(text).not.toHaveBeenCalled();
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ hardEvidenceFailure: true, failurePredicate: "observer-body-over-cap", providerOrigin: "https://issuer.example", operands: expect.objectContaining({ maxBytes: ECONOMIC_SUPPLY_BODY_CAPS.conversion }) }));
  });

  it("cancels an API HTTP error before decoding its body", async () => {
    const f = apiFixture();
    const cancel = vi.fn(), response = new Response(new ReadableStream({ cancel }), { status: 503 });
    const text = vi.spyOn(response, "text"); vi.mocked(fetch).mockResolvedValue(response);
    expect(await f.run()).toMatchObject(reconciliationFailed);
    expect(cancel).toHaveBeenCalledOnce(); expect(text).not.toHaveBeenCalled();
  });

  it("reads balance exclusions and pending liabilities without counting excluded holdings", async () => {
    const f = fixture();
    const row = f.plan.deployments[0]!;
    row.read = { kind: "evm-balance", safeBlockLag: 2, account: `0x${"2".repeat(40)}` };
    f.plan.exclusions = [{ id: "treasury", deploymentKey: row.deploymentKey, account: `0x${"3".repeat(40)}` }];
    f.plan.liabilityInFlightSource = apiSource("pending");
    vi.mocked(fetch).mockResolvedValue(jsonResponse(apiBody("1000000")));
    mockHoldings({ treasury: 20000000n });
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.deployments[0]!.currentSupplyUsd).toBeCloseTo(100 * 80 / 81);
    expect(result.attribution.unattributedSupplyUsd).toBeCloseTo(100 / 81);
    expect(result.attribution.inFlight[0]).toMatchObject({ id: "in-flight:liability", amount: "1000000" });
  });

  function pendingFixture(pendingAmount = 1000000n, escrowAmount = 20000000n, receiptChainId = "base") {
    const f = fixture();
    const messageId = `0x${"f".repeat(64)}`;
    const bridgeAddress = `0x${"3".repeat(40)}`;
    addEscrow(f.plan, {
      kind: "evm-pending-state", sourceId: "pending", chainId: "ethereum", bridgeAddress,
      bridgeRuntimeCodeSha256: sha256Hex("0x6000"), finality: "finalized", messageCountSelector: "0x11111111",
      messageIdSelector: "0x22222222", pendingAmountSelector: "0x33333333", messageIds: [messageId],
    }, bridgeAddress, receiptChainId, escrowAmount);
    rpc.batch.mockImplementation(async (_chain, calls) =>
      calls[0]!.method === "eth_getCode" ? ["0x6000", word(1n)] : [messageId, word(pendingAmount)]);
    return f;
  }

  it("conserves independently observed finalized pending messages without counting them as free float", async () => {
    const result = await pendingFixture().run();
    assert(result.status === "accepted");
    expect(rpc.blockHeader).toHaveBeenCalledWith("ethereum", "finalized",
      expect.objectContaining({ minBlockNumber: 100 }));
    expect(result.attribution.deployments.map(row => row.currentSupplyUsd)).toEqual([80, 19]);
    expect(result.attribution.unattributedSupplyUsd).toBe(1);
    expect(result.attribution.inFlight[0]).toMatchObject({ amount: "1000000", anchor: "100", anchorHash: HASH });
  });
  // Reserve 30s of the entire pin window, including the largest reviewed
  // finality margin. witry-brix's MegaETH head trailed by about 2010s.
  it.each([
    ["polygon", 0, 60, "accepted"],
    ["polygon", 0, 1790, "rejected"],
    ["base", BASE_FINALITY_MARGIN_SEC, 1776, "accepted"],
    ["base", BASE_FINALITY_MARGIN_SEC, 1780 + BASE_FINALITY_MARGIN_SEC, "rejected"],
    ["megaeth", MEGAETH_FINALITY_MARGIN_SEC, 2010, "accepted"],
    ["megaeth", MEGAETH_FINALITY_MARGIN_SEC, 1780 + MEGAETH_FINALITY_MARGIN_SEC, "rejected"],
  ] as const)("%s margin %is, mandatory pin %is old is %s", async (chain, margin, age, verdict) => {
    vi.spyOn(Date, "now").mockReturnValue(CLOCK * 1000);
    const f = pendingFixture(undefined, undefined, chain), onDiagnostic = vi.fn();
    const maxAgeSec = 1800 + margin, freshnessClock = CLOCK + 30;
    mockFinalizedAt(100, CLOCK - age);
    const result = await observeReviewedEconomicDeploymentPartitionAttempt({
      ...f, onDiagnostic, assetDeadlineMs: freshnessClock * 1000,
    });
    expect(rpc.blockHeader).toHaveBeenCalledWith("ethereum", "finalized",
      { chainRpcs: f.chainRpcs, signal: undefined, minTimestampSec: freshnessClock - maxAgeSec });
    expect(result.status).toBe(verdict);
    if (verdict === "accepted") return;
    expect(result).toEqual(unavailable("anchor:ethereum:capture-freshness-window-insufficient"));
    expect(onDiagnostic.mock.calls).toEqual([[diagnosticFixture({ chainId: "ethereum",
      phase: "pinning", method: "capture-window", failurePredicate: "capture-freshness-window-insufficient",
      pinObservedAtSec: CLOCK - age, operands: { freshnessClock, maxAgeSec } })]]);
    expect(rpc.multicall).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
  });
  it("keeps enumerable pending state escrow-only and rejects liability admission before acquisition", async () => {
    const f = pendingFixture(), onDiagnostic = vi.fn();
    f.plan.liabilityInFlightSource = f.plan.escrows[0]!.inFlightSource;
    f.plan.escrows = []; f.plan.accountingFamily = "independent-liability";
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic }))
      .toEqual(inventoryUnavailable);
    expect(onDiagnostic.mock.calls).toEqual([[diagnosticFixture({ failurePredicate: "route-inventory-unavailable" })]]);
    expect(rpc.blockNumber).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
  });
  it("propagates only the existing finalized holding pin and original economic clock", async () => {
    const f = pendingFixture();
    expect((await f.run()).status).toBe("accepted");
    const options = rpc.multicall.mock.calls[0][3]!;
    expect(options.recentStatePin).toEqual({ chainId: "ethereum",
      header: header(),
      finalized: header(),
      observedAtSec: CLOCK, maxAgeSec: 1800 + BASE_FINALITY_MARGIN_SEC });
    expect(options.observedHeadBlock).toBe(100);
    for (const [, , stateOptions] of rpc.batch.mock.calls) {
      expect(stateOptions?.recentStatePin?.observedAtSec).toBe(CLOCK);
    }
    await expectRecentPinRouting(options);
  });

  it.each(["missing", "identity", "count", "code", "finalized head unavailable"])("rejects an unavailable or unauthenticated pending %s read", async failure => {
    const f = pendingFixture();
    if (failure === "finalized head unavailable") mockMissingFinalizedHead();
    else rpc.batch.mockImplementation(async (_chain, calls) =>
      failure === "missing" ? null : calls[0]!.method === "eth_getCode" ?
        [failure === "code" ? "0x6001" : "0x6000", word(failure === "count" ? 2n : 1n)] :
        [word(0n), word(1000000n)]);
    expect(await f.run()).toMatchObject(unavailable(failure === "finalized head unavailable" ? f.plan.deployments[0]!.deploymentKey : "bridge"));
  });

  it("admits an empty pending queue only after a successful authenticated zero-count read", async () => {
    const f = pendingFixture(0n, 19000000n);
    const source = f.plan.escrows[0]!.inFlightSource!;
    if (!("kind" in source) || source.kind !== "evm-pending-state") throw new Error("Expected enumerable on-chain pending source");
    source.messageIds = [];
    rpc.batch.mockResolvedValue(["0x6000", word(0n)]);
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.unattributedSupplyUsd).toBe(0);
    expect(result.attribution.inFlight[0]!.amount).toBe("0");
    rpc.batch.mockResolvedValue(null);
    expect(await f.run()).toMatchObject(unavailable());
  });

  it("does not turn escrow surplus into pending supply", async () => {
    const f = pendingFixture(0n), onDiagnostic = vi.fn();
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic })).toMatchObject(reconciliationFailed);
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ failurePredicate: "escrow-represented-equals-backing", laneId: "bridge", hardEvidenceFailure: true, operands: { representedNumerator: "19000000", representedDenominator: "1000000", backingNumerator: "20000000", backingDenominator: "1000000", pendingNumerator: "0", pendingDenominator: "1000000" } }));
  });

  function apiEscrowFixture() {
    const f = pendingFixture(), escrow = f.plan.escrows[0]!;
    escrow.receiptClaimSources = [{ deploymentKey: escrow.receiptDeploymentKeys[0]!, source: apiSource("receipt") }];
    escrow.inFlightSource = apiSource("pending");
    return { f, escrow };
  }

  it("uses reviewed receipt subsets and API pending amounts to conserve the escrow rather than its gross receipt supply", async () => {
    const { f, escrow } = apiEscrowFixture();
    vi.mocked(fetch).mockImplementation(async url => jsonResponse(apiBody(
      String(url).endsWith("/receipt") ? "19000000" : "1000000",
    )));
    const result = await f.run();
    expect(result).toMatchObject({ status: "accepted", attribution: {
      deployments: [expect.objectContaining({ currentSupplyUsd: 80 }), expect.objectContaining({ currentSupplyUsd: 19 })],
      unattributedSupplyUsd: 1,
      observations: expect.arrayContaining([expect.objectContaining({
        id: `receipt:bridge:${escrow.receiptDeploymentKeys[0]}`, amount: "19000000", anchor: "issuer-snapshot",
      })]),
      inFlight: [expect.objectContaining({ amount: "1000000", anchor: "issuer-snapshot" })],
    } });
  });

  it.each(["receipt", "pending"])("rejects unavailable API %s accounting instead of replacing it with a residual", async failure => {
    const { f, escrow } = apiEscrowFixture();
    vi.mocked(fetch).mockImplementation(async url => String(url).endsWith(`/${failure}`)
      ? new Response("{}", { status: 503 })
      : jsonResponse(apiBody("19000000")));
    expect(await f.run()).toEqual(unavailable(failure === "receipt" ? escrow.receiptDeploymentKeys[0] : escrow.id));
  });

  function oftFixture(liability = false) {
    const f = pendingFixture(0n, 19000000n), [canonical, receipt] = f.plan.deployments;
    const side = (row: typeof canonical, eid: number, endpoint: string) => ({
      chainId: row!.chainId, tokenAddress: row!.address!, oappAddress: row!.address!,
      oappRuntimeCodeSha256: sha256Hex("0x6000"), endpointAddress: endpoint,
      endpointRuntimeCodeSha256: sha256Hex("0x6000"), eid, localDecimals: 6, deploymentBlock: 100,
    });
    const source: LayerZeroOftPendingRead = {
      kind: "evm-layerzero-oft-pending", sourceId: "oft", chainId: "ethereum", finality: "finalized",
      localDecimals: 6, sharedDecimals: 6,
      sides: [side(canonical, 30101, `0x${"4".repeat(40)}`), side(receipt, 30184, `0x${"5".repeat(40)}`)],
      pathways: [{ sourceIndex: 0, destinationIndex: 1 }],
    };
    if (liability) {
      f.plan.accountingFamily = "independent-liability";
      f.plan.escrows = [];
      f.plan.liabilityInFlightSource = source;
    } else {
      f.plan.escrows[0]!.account = source.sides[0]!.oappAddress;
      f.plan.escrows[0]!.inFlightSource = source;
    }
    vi.mocked(fetch).mockImplementation(async () => jsonResponse({ data: [] }));
    rpc.batch.mockImplementation(async (chain, calls) => calls.map(call => {
      if (call.method === "eth_getCode") return "0x6000";
      const query = call.params[0];
      if (!query || typeof query !== "object" || !("data" in query) || typeof query.data !== "string") {
        throw new Error("Expected OFT eth_call query");
      }
      const data = query.data.slice(0, 10);
      const index = chain === "ethereum" ? 0 : 1, local = source.sides[index]!, remote = source.sides[1 - index]!;
      if (data === toFunctionSelector("endpoint()")) return addressWord(local.endpointAddress);
      if (data === toFunctionSelector("eid()")) return word(BigInt(local.eid));
      if (data === toFunctionSelector("token()")) return addressWord(local.tokenAddress);
      if (data === toFunctionSelector("decimals()") || data === toFunctionSelector("sharedDecimals()")) return word(6n);
      if (data === toFunctionSelector("decimalConversionRate()")) return word(1n);
      if (data === toFunctionSelector("peers(uint32)")) return addressWord(remote.oappAddress);
      if (["outboundNonce(address,uint32,bytes32)", "inboundNonce(address,uint32,bytes32)", "lazyInboundNonce(address,uint32,bytes32)"]
        .some(signature => data === toFunctionSelector(signature))) return word(0n);
      throw new Error(`Unexpected OFT state read ${data}`);
    }));
    return { ...f, source };
  }

  it.each([false, true])("retains authenticated zero OFT pending proof for liability=%s without inventing free float", async liability => {
    const f = oftFixture(liability);
    const result = await f.run();
    expect(result).toMatchObject({ status: "accepted", attribution: {
      unattributedSupplyUsd: 0,
      inFlight: [expect.objectContaining({
        id: liability ? "in-flight:liability" : "in-flight:bridge",
        amount: "0", anchor: "100", anchorHash: HASH,
        layerZeroOftPendingProof: expect.objectContaining({
          pathways: [expect.objectContaining({ sentNonce: "0", pendingCount: 0 })],
        }),
      })],
    } });
  });
  it.each([false, true])("caps the shared OFT holding pin at the actual finalized head for liability=%s", async liability => {
    const f = oftFixture(liability);
    rpc.blockNumber.mockResolvedValue(110);
    const result = await f.run();
    expect(result).toMatchObject({ status: "accepted", attribution: {
      observations: expect.arrayContaining([expect.objectContaining({ anchor: "100" })]),
      inFlight: [expect.objectContaining({ layerZeroOftPendingProof: expect.objectContaining({
        pins: [expect.objectContaining({ anchor: 100 }), expect.objectContaining({ anchor: 100 })],
      }) })],
    } });
    expect(rpc.blockHeader).not.toHaveBeenCalledWith(expect.anything(), 108, expect.anything());
  });

  it("rejects an unavailable finalized OFT head without reading a synthetic zero holding", async () => {
    const f = oftFixture();
    mockMissingFinalizedHead();
    expect(await f.run()).toEqual(unavailable(f.plan.deployments[0]!.deploymentKey));
    expect(rpc.multicall).not.toHaveBeenCalled();
  });

  it("retains the escrow OFT history-incomplete cause after successful holding and identity reads", async () => {
    const f = oftFixture(), original = rpc.batch.getMockImplementation()!, onDiagnostic = vi.fn();
    // Keep the source pin beyond eight 1,000,000-block discovery windows.
    // The send occurs after the eight scanned windows. Each empty page has
    // a zero historical outbound counter, authenticating that sparse prefix.
    rpc.blockNumber.mockResolvedValue(8_001_002);
    rpc.blockHeader.mockImplementation(async (_chain, number) => {
      const height = number === "finalized" ? 8_001_000 : number;
      return { number: height, timestamp: CLOCK - 60, hash: word(BigInt(height)) };
    });
    rpc.batch.mockImplementation(async (chain, calls, options) => {
      const results = await original(chain, calls, options);
      if (!results) throw new Error("Expected OFT fixture state");
      return calls.map((call, index) => {
        const query = call.params[0], block = call.params[1];
        if (call.method === "eth_call" && query && typeof query === "object" && "data" in query &&
          typeof query.data === "string" && query.data.startsWith(toFunctionSelector("outboundNonce(address,uint32,bytes32)")) &&
          block && typeof block === "object" && "blockHash" in block) {
          return word(block.blockHash === word(8_001_000n) ? 1n : 0n);
        }
        return results[index];
      });
    });
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic })).toEqual(unavailable("in-flight:bridge:history-incomplete"));
    expect(onDiagnostic.mock.calls.every(([diagnostic]) => !diagnostic.hardEvidenceFailure)).toBe(true);
    expect(rpc.multicall).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(8);
  });

  it.each([false, true])("fails closed on unauthenticated OFT runtime for liability=%s", async liability => {
    const f = oftFixture(liability), onDiagnostic = vi.fn(), onPhase = vi.fn();
    rpc.batch.mockResolvedValue(["0x6001"]);
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic, onPhase }))
      .toEqual(unavailable(`in-flight:${liability ? "liability" : "bridge"}:runtime-mismatch`));
    const context = { observer: "layerzero-oft" as const, sourceId: "oft", chainId: "ethereum",
      pinObservedAtSec: CLOCK - 60, finalizedLagBlocks: 0,
      operands: { pinNumber: 100, finalizedNumber: 100, finalizedObservedAtSec: CLOCK - 60 } };
    expect(onDiagnostic.mock.calls).toEqual([
      [diagnosticFixture({ ...context, phase: "pin-authentication", method: "eth_getBlockByNumber",
        hardEvidenceFailure: false, failurePredicate: null })],
      [diagnosticFixture({ ...context, phase: "rpc", method: "eth_getCode", failurePredicate: "runtime-mismatch" })],
    ]);
    expect(onPhase.mock.calls.flat()).toEqual(["reference", "holdings", "pinning", "holdings", "holdings",
      ...(liability ? [] : ["holdings"]), "conversions", "pending", "pending-authentication"]);
    const holdingCallOrder = rpc.multicall.mock.invocationCallOrder;
    expect(holdingCallOrder[holdingCallOrder.length - 1])
      .toBeLessThan(rpc.batch.mock.invocationCallOrder[0]!);
  });

  function ccipFixture(liability: boolean) {
    const f = pendingFixture(), [canonical, receipt] = f.plan.deployments;
    const pool = f.plan.escrows[0]!.account;
    const side = (row: typeof canonical, chainSelector: string, tokenPoolAddress: string) => ({
      chainId: row!.chainId, chainSelector, tokenAddress: row!.address!, tokenPoolAddress,
      tokenPoolRuntimeCodeSha256: sha256Hex("0x6000"), decimals: 6,
    });
    const source: CcipPendingRead = {
      kind: "evm-ccip-pending", sourceId: "ccip", chainId: "ethereum", finality: "finalized", amountDecimals: 6,
      lanes: [{ id: "eth-base", version: "1.6", source: side(canonical, "1", pool),
        destination: side(receipt, "2", `0x${"4".repeat(40)}`), onRampAddress: `0x${"5".repeat(40)}`,
        offRampAddress: `0x${"6".repeat(40)}`, onRampRuntimeCodeSha256: sha256Hex("0x6000"),
        offRampRuntimeCodeSha256: sha256Hex("0x6000"), sourceStartBlock: 100 }],
    };
    if (liability) {
      f.plan.accountingFamily = "independent-liability"; f.plan.escrows = []; f.plan.liabilityInFlightSource = source;
    } else f.plan.escrows[0]!.inFlightSource = source;
    return f;
  }

  it.each([false, true])("caps the shared CCIP holding pin at the actual finalized head for liability=%s instead of rejecting it", async liability => {
    const f = ccipFixture(liability);
    rpc.blockNumber.mockResolvedValue(110);
    mockFinalizedAt(99, CLOCK - 60);
    const result = await f.run();
    // Pins land on the finalized head (99); the CCIP reader then runs past its
    // finality gate, so whatever it reports is no longer `pin-not-finalized`.
    expect(result).not.toMatchObject({ failedRouteId: expect.stringContaining("pin-not-finalized") });
    expect(rpc.multicall).toHaveBeenCalledWith("ethereum", expect.anything(), 99, expect.anything());
    expect(rpc.blockHeader).not.toHaveBeenCalledWith(expect.anything(), 108, expect.anything());
  });

  it.each([false, true])("rejects an unavailable finalized CCIP head for liability=%s without assuming no pending messages", async liability => {
    const f = ccipFixture(liability);
    mockMissingFinalizedHead();
    expect(await f.run()).toEqual(unavailable(f.plan.deployments[0]!.deploymentKey));
    expect(rpc.multicall).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps messenger pending escrow-only without substituting escrow surplus, liability=%s", async liability => {
    const f = pendingFixture(), [canonical, receipt] = f.plan.deployments;
    const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    f.plan.escrows[0]!.inFlightSource = {
      kind: "evm-l2-messenger-pending", protocol: "op-stack", bridgeFlavor: "sky",
      sourceId: "messenger", chainId: "ethereum", l2ChainId: "base", finality: "finalized",
      l1Token: canonical!.address!, l2Token: receipt!.address!, escrowAddress: f.plan.escrows[0]!.account,
      l1Bridge: address(10), l2Bridge: address(11), l1Messenger: address(12), l2Messenger: address(13),
      messagePasser: address(14), portal: address(15), l1StartBlock: 100, l2StartBlock: 100,
      scanPageBlocks: [100, 100],
      contracts: [
        ...[10, 12, 15].map(n => ({ chainId: "ethereum", address: address(n), runtimeCodeSha256: sha256Hex("0x6000") })),
        ...[11, 13, 14].map(n => ({ chainId: "base", address: address(n), runtimeCodeSha256: sha256Hex("0x6000") })),
      ],
      identityReads: [{ chainId: "ethereum", address: address(10), method: "eth_call", data: "0x12345678", expected: word(1n) }],
    };
    if (liability) {
      f.plan.liabilityInFlightSource = f.plan.escrows[0]!.inFlightSource;
      f.plan.escrows = []; f.plan.accountingFamily = "independent-liability";
    } else mockMissingFinalizedHead();
    expect(await f.run()).toEqual({
      status: "rejected", rejectionCode: liability ? "route-inventory-unavailable" : "deployment-state-unavailable", failedRouteId: liability ? null : canonical!.deploymentKey,
    });
    expect(rpc.multicall).not.toHaveBeenCalled();
    if (liability) expect(rpc.blockNumber).not.toHaveBeenCalled();
  });

  it.each(["number", "hash"])("rejects pending generations whose escrow block %s changed", async failure => {
    const f = pendingFixture();
    for (let read = 0; read < 4; read++) rpc.blockHeader.mockResolvedValueOnce(header());
    rpc.blockHeader.mockResolvedValueOnce({
      ...header(), number: failure === "number" ? 101 : 100,
      hash: failure === "hash" ? `0x${"b".repeat(64)}` : HASH,
    });
    expect(await f.run()).toMatchObject({ status: "rejected", rejectionCode: "deployment-state-invalid" });
  });

  it("reconciles provider-chain observations against the admitted aggregate", async () => {
    const f = fixture(); const row = f.plan.deployments[0]!;
    row.read = { kind: "provider-chain", sourceChain: "ethereum" }; row.amountBasis = "circulating-usd"; row.decimals = null;
    f.fixedInput.chainCirculatingById = { alpha: { ethereum: { current: 100, circulatingPrevDay: 100, circulatingPrevWeek: 100, circulatingPrevMonth: 100 } } };
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: { deployments: [expect.objectContaining({ currentSupplyUsd: 100 })] } });
    f.fixedInput.chainCirculatingById.alpha!.ethereum!.current = 80;
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: { unattributedSupplyUsd: 20 } });
    f.fixedInput.chainCirculatingById.alpha!.base = { ...f.fixedInput.chainCirculatingById.alpha!.ethereum!, current: 1 };
    expect(await f.run()).toEqual({ ...reconciliationFailed, failedRouteId: "provider:base" });
  });

  it.each([["Ethereum", "ethereum"], ["Fraxtal", "fraxtal"]])("reconciles the provider label %s with canonical deployment identity", async (label, chainId) => {
    const f = fixture(), row = f.plan.deployments[0]!;
    row.chainId = chainId;
    row.deploymentKey = `${chainId}:${row.address}`;
    f.fixedInput.chainCirculatingById = { alpha: { [label]: {
      current: 100, circulatingPrevDay: 100, circulatingPrevWeek: 100, circulatingPrevMonth: 100,
    } } };
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: {
      deployments: [expect.objectContaining({ chainId, currentSupplyUsd: 100 })],
    } });
    f.fixedInput.chainCirculatingById.alpha![label]!.current = 90;
    expect(await f.run()).toEqual({ ...reconciliationFailed, failedRouteId: `provider:${label}` });
  });
  it("sums provider aliases before comparing their conserved economic allocation", async () => {
    const f = fixture(), template = { current: 60, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 };
    f.fixedInput.chainCirculatingById = { alpha: { Ethereum: template, ethereum: { ...template, current: 40 } } };
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: { deployments: [expect.objectContaining({ currentSupplyUsd: 100 })] } });
    f.fixedInput.chainCirculatingById.alpha!.ethereum!.current = 30;
    expect(await f.run()).toMatchObject(reconciliationFailed);
  });

  it("propagates cancellation instead of manufacturing a rejection packet", async () => {
    const f = fixture(); const controller = new AbortController(); controller.abort();
    await expect(f.run(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("finalized Solana mint observations", () => {
  function mockSolana(overrides: Record<string, unknown> = {}) {
    const results: Record<string, unknown> = { getAccountInfo: account(), getBlocks: [100], getBlock: { blockTime: CLOCK - 60, blockhash: "a".repeat(44) }, ...overrides };
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const method = JSON.parse(String(options?.body)).method as string;
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: results[method] });
    });
  }
  it("rejects an earlier produced block that does not certify the account context slot", async () => {
    mockSolana({ getBlocks: [99], getBlock: { blockTime: CLOCK - 1, blockhash: "a".repeat(44) } });
    expect(await observeEconomicSolanaMint({ address: MINT, decimals: 6, clockSec: CLOCK, requireExactContextSlot: true })).toBeNull();
    const f = fixture(), row = f.plan.deployments[0]!;
    Object.assign(row, { deploymentKey: `solana:${MINT}`, chainId: "solana", address: MINT, read: { kind: "solana-mint", programOwner: OWNER } });
    expect(await f.run()).toMatchObject(unavailable(row.deploymentKey));
  });
  it("includes the Solana read in the conserved reviewed partition", async () => {
    const f = fixture(); const row = f.plan.deployments[0]!;
    Object.assign(row, { deploymentKey: `solana:${MINT}`, chainId: "solana", address: MINT, read: { kind: "solana-mint", programOwner: OWNER } });
    mockSolana();
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: { observations: [expect.objectContaining({ amount: "100000000", anchor: "100:100" })], deployments: [expect.objectContaining({ currentSupplyUsd: 100 })] } });
  });
  it.each(["01", "1.5", "-1"])("rejects noncanonical mint supply %s", async supply => {
    mockSolana({ getAccountInfo: account(supply) });
    expect(await observeEconomicSolanaMint({ address: MINT, decimals: 6, clockSec: CLOCK })).toBeNull();
  });
  it.each(["owner", "decimals", "slots", "missing clock", "stale clock", "future clock", "hash"])("fails closed on invalid Solana %s", async failure => {
    const mint = account();
    if (failure === "owner") mint.value.owner = "UnreviewedProgram";
    if (failure === "decimals") mint.value.data.parsed.info.decimals = 18;
    mockSolana({ getAccountInfo: mint, ...(failure === "slots" ? { getBlocks: [1, 101] } : {}), getBlock: { blockTime: failure === "missing clock" ? undefined : failure === "stale clock" ? CLOCK - 1801 : failure === "future clock" ? CLOCK + 1 : CLOCK - 60, blockhash: failure === "hash" ? "invalid0" : "a".repeat(44) } });
    expect(await observeEconomicSolanaMint({ address: MINT, decimals: 6, clockSec: CLOCK })).toBeNull();
  });
  it("rejects oversized RPC envelopes without admitting their otherwise valid mint", async () => {
    vi.mocked(fetch).mockImplementation(async () => jsonResponse({ result: account() }, 200, { "content-length": "128001" }));
    expect(await observeEconomicSolanaMint({ address: MINT, decimals: 6, clockSec: CLOCK })).toBeNull();
  });
  it("propagates an already aborted Solana request", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(observeEconomicSolanaMint({ address: MINT, decimals: 6, clockSec: CLOCK, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("validated XRPL issued-currency observations", () => {
  function xrplFixture(failure?: string) {
    const f = fixture(); const row = f.plan.deployments[0]!;
    const issuer = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
    Object.assign(row, { deploymentKey: `xrpl:USD.${issuer}`, chainId: "xrpl", address: `USD.${issuer}`, amountBasis: "issued-currency-decimal", decimals: null, read: { kind: "xrpl-issued-currency", currency: "USD", issuer } });
    f.chainRpcs.set("xrpl", { chainId: "xrpl", chainName: "XRP Ledger", type: "other", explorerUrl: "https://xrpscan.com", endpoints: [{ url: "https://xrpl.example/rpc", operator: "public", keyed: false, position: "registry", stateHistory: "recent", logsHistory: "none" }] });
    const hash = "A".repeat(64);
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const method = JSON.parse(String(options?.body)).method;
      if (failure === "malformed") return new Response("{");
      return jsonResponse({ result: method === "gateway_balances" ? { validated: failure !== "unvalidated", ledger_index: 100, ledger_hash: hash, obligations: { USD: failure === "negative" ? "-100" : "1.00e2" } } : { ledger: { ledger_hash: failure === "hash mismatch" ? "B".repeat(64) : hash, close_time: failure === "missing time" ? undefined : CLOCK - (failure === "stale time" ? 1801 : 60) - 946684800 } } });
    });
    return f;
  }
  it("refuses non-XRPL holding kinds at the leaf without network acquisition", async () => {
    const f = fixture();
    expect(await readEconomicXrplHolding({ row: f.plan.deployments[0]!, url: "https://xrpl.example/rpc",
      bodyCaps: ECONOMIC_SUPPLY_BODY_CAPS, onBodyMethod: vi.fn() })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reads liabilities and the pinned ledger close time, normalizing amount and hash", async () => {
    const result = await xrplFixture().run();
    assert(result.status === "accepted");
    const hash = "A".repeat(64);
    const gatewayText = JSON.stringify({ result: { validated: true, ledger_index: 100, ledger_hash: hash, obligations: { USD: "1.00e2" } } });
    const ledgerText = JSON.stringify({ result: { ledger: { ledger_hash: hash, close_time: CLOCK - 60 - 946684800 } } });
    expect(result.attribution.observations[0]).toEqual({
      id: "xrpl:USD.rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", deploymentKey: "xrpl:USD.rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
      amount: "100", anchor: "100", anchorHash: "a".repeat(64), observedAtSec: CLOCK - 60,
      responseSha256: sha256Hex(gatewayText + ledgerText),
    });
    expect(result.attribution.deployments[0]!.currentSupplyUsd).toBe(100);
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { method: "gateway_balances", params: [{ account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", ledger_index: "validated", strict: true }] },
      { method: "ledger", params: [{ ledger_hash: hash }] },
    ]);
  });
  it.each(["malformed", "negative", "unvalidated", "hash mismatch", "missing time", "stale time"])("rejects XRPL %s", async failure => {
    const f = xrplFixture(failure), onDiagnostic = vi.fn();
    const rejectionCode = failure === "stale time" ? "deployment-observation-skew" : "deployment-state-unavailable";
    const failedRouteId = f.plan.deployments[0]!.deploymentKey;
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic }))
      .toEqual({ status: "rejected", rejectionCode, failedRouteId });
    expect(onDiagnostic.mock.calls).toEqual([[diagnosticFixture({ laneId: failedRouteId, failurePredicate: rejectionCode })]]);
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method))
      .toEqual(["gateway_balances", ...(["hash mismatch", "missing time", "stale time"].includes(failure) ? ["ledger"] : [])]);
  });
  it.each(["gateway_balances", "ledger"])("rejects capped XRPL %s bodies and cancels HTTP errors before parsing", async method => {
    for (const failure of ["overflow", "http-error"]) {
      const f = xrplFixture(), original = vi.mocked(fetch).getMockImplementation()!, cancel = vi.fn(), onDiagnostic = vi.fn();
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (JSON.parse(String(init?.body)).method !== method) return original(url, init);
        const cap = method === "ledger" ? ECONOMIC_SUPPLY_BODY_CAPS.xrplLedger : ECONOMIC_SUPPLY_BODY_CAPS.xrplGatewayBalances;
        return new Response(new ReadableStream({ cancel }), { status: failure === "http-error" ? 503 : 200, headers: { "Content-Length": String(cap + 1) } });
      });
      const cap = method === "ledger" ? ECONOMIC_SUPPLY_BODY_CAPS.xrplLedger : ECONOMIC_SUPPLY_BODY_CAPS.xrplGatewayBalances;
      const failedRouteId = f.plan.deployments[0]!.deploymentKey;
      expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic })).toEqual({
        status: "rejected", rejectionCode: failure === "overflow" ? "observer-body-over-cap" : "deployment-state-unavailable", failedRouteId,
      });
      expect(onDiagnostic.mock.calls).toEqual([[diagnosticFixture(failure === "overflow" ? {
        laneId: failedRouteId, phase: "body-intake", method, providerOrigin: "https://xrpl.example",
        failurePredicate: "observer-body-over-cap", operands: { maxBytes: cap, observedBytes: cap + 1 },
      } : { laneId: failedRouteId })]]);
      expect(cancel).toHaveBeenCalledOnce();
    }
  });
});

describe("identity-bound non-EVM economic supply", () => {
  const metadataAddress = `0x${"b".repeat(64)}`;
  const master = "EQDQ5UUyPHrLcQJlPAczd_fjxn8SLrlNQwolBznxCdSlfQwr";
  const pin = { workchain: -1, shard: "-9223372036854775808", seqno: 97048839,
    root_hash: "G++xuEKh8vIc5zIdqmuZXGKyAKbwCiAqzTKEsTSI3OM=", file_hash: "VsEwupusnpifJYRlFR4f9cZ1vJqpnxb9Huywp8jBA90=" };
  function nonEvmFixture(chainId: "aptos" | "movement" | "ton", failure?: string) {
    const f = fixture(), row = f.plan.deployments[0]!;
    const address = chainId === "ton" ? master : metadataAddress;
    Object.assign(row, { deploymentKey: `${chainId}:${address}`, chainId, address, read: chainId === "ton"
      ? { kind: "ton-jetton-supply", apiUrl: "https://ton.example/api/v2" }
      : { kind: "move-fa-supply", identityKind: "metadata-address", metadataAddress, ledgerChainId: chainId === "aptos" ? 1 : 126 } });
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url);
      let result: unknown;
      if (chainId !== "ton") {
        if (path.includes("ConcurrentSupply")) result = { type: "0x1::fungible_asset::ConcurrentSupply", data: { current: { value: "100000000" } } };
        else if (path.includes("Metadata")) result = { type: "0x1::fungible_asset::Metadata", data: { decimals: failure === "decimals" ? 18 : 6 } };
        else if (path.includes("ObjectCore")) result = { type: "0x1::object::ObjectCore", data: { transfer_events: { guid: { id: { addr: failure === "identity" ? "0x123" : metadataAddress } } } } };
        else result = { chain_id: chainId === "aptos" ? 1 : 126, ledger_version: failure === "pin" ? undefined : "100",
          oldest_ledger_version: "1", ledger_timestamp: failure === "timestamp" ? undefined : String((CLOCK - 60) * 1_000_000) };
      } else {
        if (path.includes("getMasterchainInfo")) result = { ok: true, result: { last: pin } };
        else if (path.includes("lookupBlock")) result = { ok: true, result: pin };
        else if (path.includes("getBlockHeader")) result = { ok: true, result: { id: pin, global_id: -239, gen_utime: failure === "timestamp" ? undefined : CLOCK - 60 } };
        else if (init?.method === "POST" && path.endsWith("runGetMethod")) result = { ok: true, result: { exit_code: 0, block_id: failure === "pin" ? undefined : pin, stack: [["num", "0x5f5e100"]] } };
        else result = { ok: true, result: { address: failure === "identity" ? "other-master" : master, contract_type: "jetton_master", total_supply: "100000000",
          jetton_content: { type: "onchain", data: { decimals: failure === "decimals" ? "18" : "6" } } } };
      }
      return jsonResponse(result);
    });
    return f;
  }
  it.each(["aptos", "ton"] as const)("admits %s supply to the conserved census without rewriting the provider aggregate", async chainId => {
    const f = nonEvmFixture(chainId);
    expect(ReviewedEconomicSupplyPlanSchema.safeParse(f.plan).success).toBe(true);
    expect(await f.run()).toMatchObject({ status: "accepted", attribution: {
      aggregate: { supplyUsd: 100, observedAtSec: CLOCK - 60 }, quantitativeCompleteness: true,
      observations: [expect.objectContaining({ amount: "100000000", anchor: chainId === "ton" ? String(pin.seqno) : "100", observedAtSec: CLOCK - 60 })],
      deployments: [expect.objectContaining({ currentSupplyUsd: 100 })],
    } });
  });
  it.each(["aptos", "movement"] as const)("passes admitted native context into %s's identity-bound supply read", async chainId => {
    const f = nonEvmFixture(chainId);
    const dwellirNative = createDwellirNativeCapability("native-test-key-placeholder");
    const result = await observeReviewedEconomicDeploymentPartitionAttempt({
      assetId: f.assetId, fixedInput: f.fixedInput, chainRpcs: f.chainRpcs, scoringClockSec: CLOCK, dwellirNative,
    });
    expect(result.status).toBe("accepted");
    const base = DWELLIR_NATIVE_ENDPOINTS.find(endpoint => endpoint.network === chainId)!.baseUrl;
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(base);
    expect(vi.mocked(fetch).mock.calls.every(([url, init]) => String(url).startsWith(base) &&
      new Headers(init?.headers).get("X-Api-Key") === "native-test-key-placeholder")).toBe(true);
  });
  it.each(["aptos", "ton"] as const)("rejects %s wrong metadata, missing chronology and decimals", async chainId => {
    for (const failure of ["identity", "pin", "timestamp", "decimals"]) {
      expect(await nonEvmFixture(chainId, failure).run()).toMatchObject(unavailable());
    }
  });
  it("rejects Move plan metadata and ledger-chain mismatches before observation", () => {
    const f = nonEvmFixture("aptos"), row = f.plan.deployments[0]!;
    if (row.read.kind !== "move-fa-supply") throw new Error("Expected Move read");
    row.read.metadataAddress = "0x123";
    expect(ReviewedEconomicSupplyPlanSchema.safeParse(f.plan).success).toBe(false);
    row.read.metadataAddress = metadataAddress;
    row.read.ledgerChainId = 126;
    expect(ReviewedEconomicSupplyPlanSchema.safeParse(f.plan).success).toBe(false);
  });
  it.each(["aptos", "ton"] as const)("rejects missing persisted %s anchor identity rather than trusting conserved rows", async chainId => {
    const f = nonEvmFixture(chainId), result = await f.run();
    if (result.status !== "accepted") throw new Error("Expected accepted partition");
    const validate = () => reviewedEconomicDeploymentAttributionValidationError({
      assetId: "alpha", attribution: result.attribution, aggregateSupplyUsd: 100,
      registryFingerprint: f.fixedInput.registryFingerprint, clockSec: CLOCK, meta: ACTIVE_META_BY_ID.get("alpha"),
    });
    expect(validate()).toBeNull();
    const observation = result.attribution.observations[0]!;
    const anchor = observation.anchor;
    observation.anchor = "latest";
    expect(validate()).toBe("Economic supply attribution accounting/census invalid");
    observation.anchor = anchor;
    observation.anchorHash = "unpinned";
    expect(validate()).toBe("Economic supply attribution accounting/census invalid");
  });
});

describe("nonce-authenticated Curve LayerZero pending history", () => {
  function curveFixture() {
    const source: CurveLzPendingRead = {
      kind: "evm-curve-lz-pending", sourceId: "curve-pending", chainId: "ethereum", finality: "finalized",
      sides: [0, 1].map((index) => ({
        chainId: index === 0 ? "ethereum" : "base",
        bridgeAddress: `0x${String(index + 3).repeat(40)}`,
        bridgeRuntimeCodeSha256: sha256Hex("0x6000"),
        endpointAddress: `0x${String(index + 5).repeat(40)}`,
        endpointRuntimeCodeSha256: sha256Hex("0x6000"),
        lzChainId: index === 0 ? 101 : 184, deploymentBlock: 90,
        sendLibraries: [{ address: `0x${String(index + 7).repeat(40)}`, runtimeCodeSha256: sha256Hex("0x6000"), encoding: "packet-v1" as const }],
        outboundNonceRead: { address: `0x${String(index + 5).repeat(40)}`, runtimeCodeSha256: sha256Hex("0x6000"), callData: "0x11111111" },
        supportsFailed: index === 0,
      })) as CurveLzPendingRead["sides"],
    };
    const receiver = `0x${"9".repeat(40)}` as `0x${string}`;
    const payload = encodeAbiParameters(parseAbiParameters("address,uint256"), [receiver, 1000000n]);
    const topic = (name: string) => keccak256(toHex(name));
    const sent: Array<Array<Record<string, unknown>>> = [[], []], received: Array<Array<Record<string, unknown>>> = [[], []];
    const rawLog = (address: string, topics: string[], data: string, height = 95, index = 0) =>
      ({ address, topics, data, blockNumber: `0x${height.toString(16)}`, blockHash: HASH, transactionHash: HASH, logIndex: `0x${index.toString(16)}`, removed: false });
    const send = (i: number, nonce = 1n, index = 0) => {
      const a = source.sides[i]!, b = source.sides[1 - i]!;
      const packet = `0x${nonce.toString(16).padStart(16, "0")}${a.lzChainId.toString(16).padStart(4, "0")}${a.bridgeAddress.slice(2)}${b.lzChainId.toString(16).padStart(4, "0")}${b.bridgeAddress.slice(2)}${payload.slice(2)}` as `0x${string}`;
      sent[i]!.push(rawLog(a.sendLibraries[0]!.address, [topic("Packet(bytes)")], encodeAbiParameters(parseAbiParameters("bytes"), [packet]), 95, index));
    };
    const receive = (direction: number, name = "Delayed", nonce = 1n, index = 0) => {
      const side = 1 - direction;
      received[side]!.push(rawLog(source.sides[side]!.bridgeAddress, [topic(`${name}(uint64,address,uint256)`), word(nonce), addressWord(receiver)], word(1000000n), 96, index));
    };
    let badCommitment = false;
    rpc.batch.mockImplementation(async (chain, calls) => {
      const i = chain === "ethereum" ? 0 : 1, side = source.sides[i]!;
      if (calls[0]!.method === "eth_getCode") return calls.map(() => "0x6000");
      if (calls[0]!.method === "eth_getLogs") {
        const params = calls[0]!.params[0] as { address: string | string[]; fromBlock: string; toBlock: string };
        const rows = Array.isArray(params.address) ? sent[i]! : received[i]!;
        return [rows.filter(row => BigInt(row.blockNumber as string) >= BigInt(params.fromBlock) && BigInt(row.blockNumber as string) <= BigInt(params.toBlock))];
      }
      if (calls[0]!.method === "eth_getTransactionByHash") return [{ hash: HASH, to: side.bridgeAddress, input: toFunctionSelector("bridge(uint256)") + word(1000000n).slice(2) }];
      const call = calls[0]!.params[0] as { data: string };
      if (call.data === toFunctionSelector("LZ_ENDPOINT()")) return [addressWord(side.endpointAddress), word(BigInt(source.sides[1 - i]!.lzChainId))];
      if (call.data === "0x11111111") return [word(BigInt(sent[i]!.length))];
      if (call.data.startsWith(toFunctionSelector("getInboundNonce(uint16,bytes)"))) return [word(BigInt(received[i]!.filter(row => (row.topics as string[])[0] !== topic("Issued(uint64,address,uint256)")).length))];
      if (call.data.startsWith(toFunctionSelector("delayed(uint64)"))) return [badCommitment ? word(0n) : keccak256(encodeAbiParameters(parseAbiParameters("uint256,bytes"), [BigInt(CLOCK - 60), payload]))];
      if (call.data.startsWith(toFunctionSelector("failed(uint64)"))) return [keccak256(payload)];
      throw new Error("Unexpected RPC method");
    });
    const input = { source, clockSec: CLOCK, headers: [header(), header()], chainRpcs: new Map<string, ChainRpcConfig>() };
    return { input, send, receive, sent, received, rejectCommitment() { badCommitment = true; } };
  }

  it("authenticates delayed commitments in both directions without estimating an escrow residual", async () => {
    const f = curveFixture(); f.send(0); f.receive(0); f.send(1); f.receive(1, "Failed");
    const result = await observeCurveLzPending(f.input);
    expect(result).toMatchObject({ status: "accepted", amount: "2000000", proof: { pins: [expect.objectContaining({ chainId: "ethereum" }), expect.objectContaining({ chainId: "base" })] } });
  });
  it("passes Curve's authenticated current pin without classifying other history as recent", async () => {
    const f = curveFixture();
    expect((await observeCurveLzPending(f.input)).status).toBe("accepted");
    for (const side of f.input.source.sides) {
      expect(rpc.blockHeader).toHaveBeenCalledWith(side.chainId, "finalized",
        expect.objectContaining({ minBlockNumber: 100 }));
    }
    const options = rpc.batch.mock.calls[0][2]!;
    expect(options.recentStatePin).toMatchObject({ chainId: "ethereum",
      header: f.input.headers[0], finalized: f.input.headers[0], observedAtSec: CLOCK, maxAgeSec: 1800 });
    await expectRecentPinRouting(options);
  });

  it("counts an authenticated source send not yet delivered to the destination", async () => {
    const f = curveFixture(); f.send(0);
    expect(await observeCurveLzPending(f.input)).toMatchObject({ status: "accepted", amount: "1000000" });
  });

  function longCurveHistoryFixture() {
    const f = curveFixture();
    f.input.headers[0]!.number = 30000; f.input.headers[1]!.number = 30000;
    mockFinalizedAt(30000, CLOCK - 60);
    return f;
  }

  it("resumes contiguous bounded history and admits zero only after all four streams finish", async () => {
    const f = longCurveHistoryFixture();
    let result = await observeCurveLzPending(f.input);
    for (let attempt = 0; attempt < 8 && result.status === "rejected"; attempt++) {
      expect(result.reason).toBe("history-incomplete");
      if (!result.checkpoint) throw new Error("Expected bounded progress");
      result = await observeCurveLzPending({ ...f.input, checkpoint: result.checkpoint });
    }
    expect(result).toMatchObject({ status: "accepted", amount: "0" });
  });

  it.each([
    ["rejects a missing source nonce rather than treating a partial event book as complete", (f: ReturnType<typeof curveFixture>) => f.send(0, 2n), "missing-nonce"],
    ["rejects a replayed nonce in another valid log position", (f: ReturnType<typeof curveFixture>) => {
      f.send(0); f.send(0, 1n, 1);
    }, "replayed-nonce"],
    ["rejects replayed consumption of an already issued nonce", (f: ReturnType<typeof curveFixture>) => {
      f.send(0); f.receive(0, "Issued"); f.receive(0, "Issued", 1n, 1);
    }, "replayed-or-missing-nonce"],
    ["rejects a log that a reorganisation removed", (f: ReturnType<typeof curveFixture>) => {
      f.send(0); f.sent[0]![0]!.removed = true;
    }, "log-invalid"],
  ] as const)("%s", async (_title, replay, reason) => {
    const f = curveFixture();
    replay(f);
    expect(await observeCurveLzPending(f.input)).toMatchObject({ status: "rejected", reason });
  });

  it("retains a bounded catch-up checkpoint without publishing a partial pending quantity", async () => {
    const f = longCurveHistoryFixture();
    const first = await observeCurveLzPending(f.input);
    expect(first).toMatchObject({ status: "rejected", reason: "history-incomplete" });
    if (first.status !== "rejected" || !first.checkpoint) throw new Error("Expected catch-up checkpoint");
    expect(first.checkpoint.directions[0]!.sent.nextBlock).toBe(16090);
    first.checkpoint.directions[0]!.sent.nextBlock++;
    expect(await observeCurveLzPending({ ...f.input, checkpoint: first.checkpoint })).toMatchObject({ status: "rejected", reason: "history-gap" });
  });

  it("rejects a cleared delayed commitment without a matching Issued event", async () => {
    const f = curveFixture(); f.send(0); f.receive(0); f.rejectCommitment();
    expect(await observeCurveLzPending(f.input)).toMatchObject({ status: "rejected", reason: "commitment-mismatch" });
  });

  it("feeds a conserved canonical-free/receipt/pending partition into existing admission", async () => {
    const f = fixture(), history = curveFixture();
    history.send(0); history.receive(0);
    addEscrow(f.plan, history.input.source, history.input.source.sides[0].bridgeAddress);
    const result = await f.run();
    assert(result.status === "accepted");
    expect(result.attribution.deployments.map(row => row.currentSupplyUsd)).toEqual([80, 19]);
    expect(result.attribution.unattributedSupplyUsd).toBe(1);
    expect(result.attribution.inFlight[0]!.curvePendingProof).toBeDefined();
  });
  it("keeps Curve history escrow-only rather than widening independent-liability support", async () => {
    const f = fixture(), history = curveFixture(), onDiagnostic = vi.fn();
    addDeployment(f.plan, "base");
    f.plan.liabilityInFlightSource = history.input.source;
    expect(await observeReviewedEconomicDeploymentPartitionAttempt({ ...f, onDiagnostic }))
      .toEqual(inventoryUnavailable);
    expect(onDiagnostic.mock.calls).toEqual([[diagnosticFixture({ failurePredicate: "route-inventory-unavailable" })]]);
    expect(rpc.blockNumber).not.toHaveBeenCalled();
    expect(rpc.multicall).not.toHaveBeenCalled();
  });
});

describe("sUSDe diagnostic escrow observation", () => {
  const adapter = "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2";
  const tempo = "0x100c123770be9015321a9fcfa4ae3e77dcb2cf1a";
  const tip20 = "0x20c000000000000000000000bd95bfb69fbe6ce3";
  const oft = "0xa84fcc405fa7e5415f02f50167aac3d4ec2947187aabb9087f6b16d31c8715e5";
  const unit = 10n ** 18n, delta = String(2n * unit + 1n);
  const peer = addressWord(adapter);

  function setup(escrow = 25n * unit + 1n) {
    const contracts = ACTIVE_META_BY_ID.get("susde-ethena")!.contracts!;
    const address = (chain: string) => contracts.find(d => d.chain === chain)!.address;
    const observations: SafetyScoreV9TransferMaterialityObservation[] = contracts.map(({ chain, address, decimals }) => ({
      deploymentKey: `${chain}:${address}`, blockNumber: "100", observedAtSec: CLOCK - 60, status: "accepted", decimals,
      blockHash: address.length === 42 ? HASH : undefined,
      rawTokenUnits: String(chain === "ethereum" ? 100n * unit : chain === "xlayer" ? 0n : 10n ** BigInt(decimals!)),
    }));
    const signals = { role: 1n, tempo, oft, table: peer, baseEid: 30184 };
    vi.spyOn(chainObservation, "fetchTonJettonSupply").mockResolvedValue({
      rawSupply: 800000000000n, decimals: 6, blockTimestampSec: CLOCK - 60, masterchainSeqno: 100,
      blockHash: HASH, responseSha256: "b".repeat(64),
    });
    vi.spyOn(chainObservation, "fetchMoveFungibleAssetSupply").mockResolvedValue({
      rawSupply: 319538008259n, decimals: 6, ledgerVersion: "500", ledgerTimestampSec: CLOCK - 60,
      metadataAddress: address("aptos"), responseSha256: "a".repeat(64),
    });
    const deps = [
      { package_name: "endpoint_v2", account: "0xe60045e20fc2c99e869c1c34a65b9291c020cd12a0d37a00a53ac1348af4f43c" },
      { package_name: "endpoint_v2_common", account: "0xe1dc2a62b445403bea0dbd73df8cee03b3ead0a06b003e72e401c030a810a133" },
    ];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.endsWith("/500?with_transactions=false")) return Response.json({
        block_hash: HASH, last_version: "500", block_timestamp: String((CLOCK - 60) * 1e6),
      });
      expect(path).toMatch(/\?ledger_version=500$/);
      if (path.includes("/resources")) return Response.json([
        { type: "0x1::code::PackageRegistry", data: { packages: [{ name: "oft", deps }] } },
        { type: oft + "::oft_store::OftStore", data: { shared_decimals: 6, decimal_conversion_rate: "1" } },
        { type: oft + "::oapp_store::OAppStore", data: {
          admin: HASH, delegate: HASH, contract_signer: { contract_address: oft }, peers: { handle: HASH },
        } },
      ]);
      const body = JSON.parse(String(init?.body));
      if (path.includes("/tables/" + HASH) && body.key === 30101) return Response.json({ bytes: signals.table });
      return Response.json([body.function.endsWith("::eid") ? 30108 : body.arguments[0] === 30101 ? peer : "319538008259"]);
    });
    rpc.multicall.mockImplementation(async (chain, calls) => {
      const hub = chain === "ethereum", isTempo = chain === "tempo";
      const values: Record<string, string | number | bigint> = {
        "0x18160ddd": hub ? 100n * unit : unit, "0x313ce567": isTempo ? 6 : 18,
        "0xfc0c546a": hub ? address(chain) : isTempo ? tip20 : adapter, "0x857749b0": 6,
        "0x5e280f11": isTempo ? "0x20bb7c2e2f4e5ca2b4c57060d1ae2615245dcc9c" : "0x1a44076050125825900e736c501f859c50fe728c",
        "0x416ecebf": hub ? 30101 : isTempo ? 30410 : signals.baseEid, "0x963efcaa": isTempo ? 1 : 1e12,
        ["0x70a08231" + peer.slice(2)]: escrow,
      };
      return calls.map(({ target, label, callData }) => {
        let value = values[callData];
        if (callData.startsWith("0xac4ab3fb") && target === tip20 && callData.slice(34, 74) === tempo.slice(2)) value = signals.role;
        if (callData.startsWith("0xbb0b6a53")) {
          const eid = Number(BigInt("0x" + callData.slice(10)));
          value = eid === 30108 ? signals.oft : eid === 30410 ? signals.tempo : eid === 30343 || eid === 30151 ? 0 : adapter;
        }
        return { label, success: true, returnData: word(BigInt(value!)) };
      });
    });
    return { observations, signals, run: (signal = new AbortController().signal) => readSusdeEvidence({ clockSec: CLOCK, observations, signal }) };
  }

  it("compares the complete basket without inferring pending on equality", async () => {
    const r = await setup().run(), peers = r.ethereum!.peers;
    expect(r.deployments).toHaveLength(33);
    expect(peers.map(p => p.chain)).toEqual(expect.arrayContaining(r.deployments.filter(d => d.chain !== "ethereum").map(d => d.chain)));
    expect(new Set(peers.map(p => p.eid)).size).toBe(peers.length);
    expect(r.deployments.filter(d => d.inStockProbe)).toHaveLength(25);
    expect(r.deployments.find(d => d.chain === "xlayer")?.stock?.rawTokenUnits).toBe("0");
    expect(r).toMatchObject({
      ethereum: { blockHash: HASH, escrowRaw: String(25n * unit + 1n), outsideAdapterRaw: String(75n * unit - 1n) },
      probeReceiptStockRaw: String(23n * unit), probeStockDifferenceRaw: delta, ton: { rawSupply: "800000000000" },
      blockers: expect.arrayContaining(["unpeered-catalog-deployment:metis"]),
      aptos: { hubNamesOft: true, reciprocal: true, rawSupply: "319538008259", binding: { peer, blockHash: HASH } },
    });
    expect(chainObservation.fetchMoveFungibleAssetSupply).toHaveBeenCalledWith(oft, expect.anything(), expect.any(String), undefined,
      expect.objectContaining({ identityKind: "oft-package", expectedMetadataAddress: r.aptos!.metadataAddress }));
    expect(r.supplemental.find(d => d.chain === "tempo")?.observation).toMatchObject({ reciprocal: true, oftHasIssuerRole: true });
    expect(r.supplemental.find(d => d.chain === "base")?.observation).toMatchObject({ reciprocal: true, matchesCensus: true });
    expect(rpc.multicall).toHaveBeenCalledWith("ethereum", expect.any(Array), 100, expect.objectContaining({ stateBlockHash: HASH }));
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(await setup(23n * unit).run()).toMatchObject({ probeStockDifferenceRaw: "0", pendingRaw: null, status: "blocked" });
    expect(await setup(23n * unit - 1n).run()).toMatchObject({
      probeStockDifferenceRaw: "-1", blockers: expect.arrayContaining(["receipt-stock-exceeds-escrow"]),
    });
  });

  it("blocks a live hub peer that the catalogue does not list", async () => {
    const f = setup(), meta = ACTIVE_META_BY_ID.get("susde-ethena")!;
    const lookup = vi.spyOn(ACTIVE_META_BY_ID, "get")
      .mockReturnValue({ ...meta, contracts: meta.contracts!.filter(d => d.chain !== "stellar") });
    const result = await f.run();
    lookup.mockRestore();
    expect(result.blockers).toContain("uncatalogued-peer:stellar");
  });

  it("retains independent stock on peer or census failure", async () => {
    const f = setup();
    f.signals.table = HASH;
    f.signals.baseEid = 30101;
    for (const row of f.observations.filter(d => /^(aptos|ton):/.test(d.deploymentKey))) {
      Object.assign(row, { rawTokenUnits: null, status: "rejected" });
    }
    expect(await f.run()).toMatchObject({
      census: { expected: 33, observed: 31, extraRows: 0 }, probeStockDifferenceRaw: delta, pendingRaw: null,
      ton: { masterchainSeqno: 100 }, aptos: { ledgerVersion: "500", reciprocal: null },
      blockers: expect.arrayContaining(["census-rejected:ton", "census-rejected:aptos", "tsusde-escrow-backing-split-unknown",
        "oft-pending-unobserved", "aptos-oft-binding-unverified", "base-pin-or-identity-unverified"]),
    });
    expect(await setup(101n * unit).run()).toMatchObject({ ethereum: { outsideAdapterRaw: null },
      probeStockDifferenceRaw: null, blockers: expect.arrayContaining(["escrow-exceeds-vault-supply"]) });
  });

  it("withholds partial, duplicate, malformed, mismatched and skewed comparisons", async () => {
    const f = setup();
    const row = (chain: string) => f.observations.find(d => d.deploymentKey.startsWith(chain + ":"))!;
    const zero = row("xlayer");
    for (const change of [{ decimals: 6 }, { rawTokenUnits: "-1" }, { rawTokenUnits: "1".repeat(79) },
      { observedAtSec: CLOCK - 181 }, { observedAtSec: CLOCK + 1 }, { observedAtSec: CLOCK - 1801 }, { blockHash: undefined }]) {
      const saved = { ...zero };
      Object.assign(zero, change);
      expect((await f.run()).probeStockDifferenceRaw).toBeNull();
      Object.assign(zero, saved);
    }
    f.observations.push(zero);
    expect((await f.run()).probeStockDifferenceRaw).toBeNull();
    f.observations.pop();
    row("base").rawTokenUnits = "1";
    expect((await f.run()).probeStockDifferenceRaw).toBeNull();
    row("base").rawTokenUnits = String(unit);
    row("ethereum").rawTokenUnits = "0";
    expect((await f.run()).blockers).toContain("ethereum-census-stock-mismatch");
    row("ethereum").rawTokenUnits = String(100n * unit);
    f.observations.splice(f.observations.indexOf(zero), 1);
    expect((await f.run()).probeStockDifferenceRaw).toBeNull();
  });

  it("blocks changed pins, one-way peers and missing mint powers privately", async () => {
    const f = setup();
    Object.assign(f.signals, { tempo: adapter, oft: adapter, role: 0n });
    vi.mocked(chainObservation.fetchTonJettonSupply).mockRejectedValue(new Error("sensitive RPC URL"));
    const result = await f.run();
    expect(result.blockers).toEqual(expect.arrayContaining(["tempo-reciprocal-peer-unverified", "tempo-issuer-role-unverified", "aptos-oft-binding-unverified", "ton-read-failed"]));
    expect(JSON.stringify(result)).not.toContain("sensitive");
    let reads = 0;
    rpc.blockHeader.mockImplementation(async (chain, n) => ({
      number: n === "finalized" ? 100 : n, timestamp: CLOCK - 60, hash: chain === "ethereum" && ++reads === 3 ? word(9n) : HASH,
    }));
    const reorg = await f.run();
    expect(reorg).toMatchObject({ ethereum: null, pendingRaw: null, probeStockDifferenceRaw: null, aptos: { hubNamesOft: null } });
    expect(reorg.supplemental.find(d => d.chain === "tempo")?.observation?.reciprocal).toBeNull();
    await expect(f.run(AbortSignal.abort(new Error("cancel")))).rejects.toThrow("cancel");
  });
});
