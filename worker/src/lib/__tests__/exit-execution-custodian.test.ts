import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, toFunctionSelector as sel } from "viem/utils";
import { sha256Hex } from "@shared/lib/sha256";
import { ExitExecutionModelReviewSchema, type ExitExecutionCertificate, type ExitExecutionModelReview } from "@shared/types/exit-route";
import { loadV9CandidateMethodologyPolicy } from "@shared/lib/safety-score-v9/policy";
import { selectV9ExitStressRequest } from "@shared/lib/safety-score-v9/exit";
import type * as EvmRpcModule from "../evm-rpc";
import { observeErc4626InstantExit } from "../exit-execution/erc4626-instant";
import { observeReviewedExitExecutionRoutes as observeReviewed } from "../exit-execution/runtime";
import * as execution from "@shared/lib/safety-score-v9/exit-execution";
import { makeV9Extension, makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import { makeSupplyFullRedemption } from "./redemption-backstops-store.test-support";
import { rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { capturedRouteReviews, factBuilderContext, freshCapture } from "./safety-score-v9-fact-builders.test-support";
import { buildRoutes } from "../safety-score-v9/fact-set-exit";
import { buildSupply } from "../safety-score-v9/fact-set-peg-supply";

const CLOCK = 1_791_184_659, assetId = "fixture-custodian";
const [CUSTODIAN, SHARE, OUTPUT, FEED, IMPLEMENTATION] =
  ["11", "12", "13", "14", "15"].map(id => `0x${id.padStart(40, "0")}` as const);
const SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const HASH = `0x${"1".repeat(64)}`;
const MULTICALL = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}` as `0x${string}`;
const decodeCalls = (data: `0x${string}`) => decodeFunctionData({ abi: MULTICALL, data }).args![0];
const encodeResults = (...values: (bigint | `0x${string}`)[]) =>
  encodeAbiParameters(parseAbiParameters("(bool success,bytes returnData)[]"), [
    values.map(value => ({ success: true, returnData: typeof value === "bigint" ? word(value) : value })),
  ]);
const state = vi.hoisted(() => ({ approval: true, realizedMismatch: false, nativeAge: 0, nativeAnswer: 300_000_000_000n, gasFails: false, gasWrongBlock: false, ignoredOverride: false, changedShareCode: false }));
const initialState = { ...state };
vi.mock("../evm-rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof EvmRpcModule>()),
  MULTICALL3_ADDRESS: "0xca11bde05977b3631167028862be2a173976ca11",
  fetchEvmBlockNumber: async () => 102, // The producer pins two blocks behind the head.
  fetchEvmBlockHeader: async () => ({ number: 100, hash: HASH, timestamp: CLOCK }),
  fetchEvmCodeStatusAtBlock: async (_chain: string, address: string) => ({ status: "available", code: address === SHARE && state.changedShareCode ? "0x6001" : "0x6000" }),
  fetchEvmStorageAtBlock: async (_chain: string, address: string, slot: string) => word(address === CUSTODIAN && slot === SLOT ? BigInt(IMPLEMENTATION) : 0n),
  fetchEvmRpcBatchDetailed: async (_chain: string, calls: { method: string; params: unknown[] }[]) => {
    const results: unknown[] = []; const errors: { index: number }[] = [];
    for (const [index, call] of calls.entries()) {
      if (call.method === "eth_chainId") { results.push("0x1"); continue; }
      if (call.method === "eth_feeHistory") {
        results.push({ oldestBlock: state.gasWrongBlock ? "0x63" : "0x64", baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], reward: [["0x77359400"]] }); continue;
      }
      const tx = call.params[0] as { to: string; data: `0x${string}` };
      const override = call.params[2] as Record<string, { stateDiff: Record<string, string> }> | undefined;
      if (override) expect(Object.keys(override)).toEqual([SHARE]);
      const shares = override && !state.ignoredOverride ? BigInt(Object.values(override[SHARE]!.stateDiff)[0]!) : 0n;
      if (call.method === "eth_estimateGas") {
        expect(call.params[1]).toBe("0x64");
        const outer = decodeCalls(tx.data);
        expect(outer[2]!.allowFailure).toBe(false);
        if (state.gasFails) { errors.push({ index }); results.push(undefined); } else results.push("0x186a0");
        continue;
      }
      expect(call.params[1]).toEqual({ blockHash: HASH, requireCanonical: true });
      const selector = tx.data.slice(0, 10);
      const amount = tx.data.length >= 74 ? BigInt("0x" + tx.data.slice(10, 74)) : 0n;
      if (selector === sel("aggregate3((address,bool,bytes)[])")) {
        const outer = decodeCalls(tx.data);
        if (outer.length === 2) {
          results.push(encodeResults(...outer.map(({ callData }, i) =>
            BigInt("0x" + callData.slice(10, 74)) * (i === 0 ? 1000n : 995n) / 1000n)));
          continue;
        }
        const nested = decodeCalls(outer[2]!.callData);
        expect(nested[0]!.target.toLowerCase()).toBe(SHARE);
        expect(nested[0]!.callData.slice(0, 10)).toBe(sel("approve(address,uint256)"));
        expect(nested[1]!.target.toLowerCase()).toBe(CUSTODIAN);
        const redeemed = BigInt("0x" + nested[1]!.callData.slice(10, 74));
        const received = redeemed * 995n / 1000n;
        const nestedResult = encodeResults(state.approval ? 1n : 0n, received);
        results.push(encodeResults(0n, shares, nestedResult, received + (state.realizedMismatch ? 1n : 0n),
          shares - redeemed, 10n ** 18n - redeemed));
        continue;
      }
      if (selector === sel("latestRoundData()")) {
        results.push(encodeAbiParameters(parseAbiParameters("uint80,int256,uint256,uint256,uint80"), [1n, state.nativeAnswer, BigInt(CLOCK - state.nativeAge), BigInt(CLOCK - state.nativeAge), 1n])); continue;
      }
      const values: Record<string, bigint> = {
        [sel("asset()")]: BigInt(OUTPUT),
        [sel("frxUSD()")]: BigInt(SHARE),
        [sel("decimals()")]: tx.to === FEED ? 8n : 6n,
        [sel("totalSupply()")]: 10n ** 18n,
        [sel("balanceOf(address)")]: shares,
        [sel("convertToAssets(uint256)")]: amount,
        [sel("convertToShares(uint256)")]: amount,
        [sel("previewRedeem(uint256)")]: amount * 995n / 1000n,
        [sel("maxRedeem(address)")]: shares,
        [sel("maxWithdraw(address)")]: shares * 995n / 1000n,
      };
      if (!(selector in values)) throw new Error(`unexpected custodian selector ${selector}`);
      results.push(word(values[selector]!));
    }
    return { results, errors };
  },
}));
const codeSha256 = sha256Hex("0x6000");
const review: ExitExecutionModelReview = {
  modelId: "erc4626-instant", holder: "any-holder", reviewedAt: "2026-10-01T00:00:00.000Z", expiresAt: "2026-11-04T00:00:00.000Z",
  identity: { assetId, deployment: `ethereum:${SHARE}`, endpoint: `ethereum:${CUSTODIAN}`, outputAssetKeys: ["fixture-output"], implementationIdentity: `sha256:${codeSha256}` },
  evidenceIds: ["verified-external-share-layout"], sourceUrls: ["https://example.com/verified-custodian"],
  producer: { kind: "erc4626-instant", chain: "ethereum", chainId: 1, contract: CUSTODIAN, outputToken: OUTPUT,
    inputDecimals: 6, outputDecimals: 6, codeSha256, multicallCodeSha256: codeSha256,
    implementation: { address: IMPLEMENTATION, slot: SLOT, codeSha256 },
    balanceStorage: { slot: word(0n), keyOrder: "account-slot" }, maxFunctions: "binding", unrestrictedGateSelectors: [],
    externalShareToken: { address: SHARE, codeSha256, identitySelector: sel("frxUSD()"),
      primaryRedemptionRouteId: "redemption:fixture-custodian:stablecoin-redeem", nativeUsdFeed: { address: FEED, codeSha256, maxAgeSec: 3600 } },
  },
};
const inputReference: ExitExecutionCertificate["inputReference"] = { assetKey: assetId, deployment: review.identity.deployment, rawUnits: "0", decimals: 6,
  unitValueUsd: 1, expectedUnitValueUsd: 1, sourceId: "observed-price", sourceGenerationId: "fixture-price", observedAtSec: CLOCK };
const outputReference = { ...inputReference, assetKey: "fixture-output", deployment: `ethereum:${OUTPUT}` };
const args = { review, inputReference, outputReference, requests: [{ requestedNotionalUsd: 100_000, maxCostBps: 200 }] };
beforeEach(() => { Object.assign(state, initialState); vi.useFakeTimers(); vi.setSystemTime(CLOCK * 1000); });
afterEach(() => vi.useRealTimers());

describe("exact external-share custodian runtime witness", () => {
  it("binds proxy execution, external-share approval/burn, output and priced gas to one block", async () => {
    expect(ExitExecutionModelReviewSchema.safeParse(review).success).toBe(true);
    const result = await observeErc4626InstantExit(args);
    expect(result.points[0]).toMatchObject({ certification: "exact-complete", requestedRawInput: "100000000000", executedRawInput: "100000000000",
      executableUsd: 100_000, executionCostBps: 50.09, allInCostBps: 50.09,
      fees: [{ rawUnits: "500000000" }, { kind: "gas", rawUnits: "300000000000000", assetKey: "asset:eth" }], outputs: [{ rawUnits: "99500000000" }] });
    expect(result.nativeReference).toMatchObject({ sourceId: `chainlink:${FEED}`, observedAtSec: CLOCK, unitValueUsd: 3000 });
    expect(result.source.hash).toBe(HASH);
  });
  it("ends a held reading once gas at a higher ETH price no longer fits the limit", async () => {
    const observe = async (unitValueUsd = 1, previous: Awaited<ReturnType<typeof observeReviewed>>["observations"] = []) => (await observeReviewed({ assetId, circulatingUsd: 18.5e6, clockSec: CLOCK,
      reviews: [review], inputReference, outputReference: { ...outputReference, unitValueUsd }, loadPreviousRoutes: async () => previous })).observations;
    const good = await observe();
    state.ignoredOverride = true;
    expect(await observe(0.98492557, good)).toHaveLength(1);
    state.nativeAnswer = 330_000_000_000n;
    expect(await observe(0.98492557, good)).toEqual([]);
  });
  it.each([
    ["approval", false, "erc4626-approval-receipt-invalid"],
    ["realizedMismatch", true, "erc4626-realized-output-inconsistent"],
    ["nativeAge", 3601, "erc4626-native-price-unavailable"],
    ["nativeAnswer", 0n, "erc4626-native-price-unavailable"],
    ["gasFails", true, "erc4626-pinned-gas-unavailable"],
    ["gasWrongBlock", true, "erc4626-pinned-gas-unavailable"],
    ["ignoredOverride", true, "erc4626-state-override-unsupported"],
    ["changedShareCode", true, "erc4626-share-token-identity-mismatch"],
  ] as const)("fails closed on %s without manufacturing a total fee or capacity", async (field, value, reason) => {
    Object.assign(state, { [field]: value });
    await expect(observeErc4626InstantExit(args)).rejects.toThrow(reason);
  });
  it("publishes the exact primary rail certificate, enforces nativeUsdFeed.maxAgeSec at capture, and ages gas against priceMaxAgeSec at evaluation", async () => {
    const envelope = loadV9CandidateMethodologyPolicy(CLOCK);
    const request = selectV9ExitStressRequest(1_000_000, envelope)!;
    const produce = () => observeReviewed({ assetId, circulatingUsd: 1e6, clockSec: CLOCK,
      envelope, reviews: [review], inputReference, outputReference });
    const produced = await produce();
    expect(produced.failures).toEqual([]);
    const observation = produced.observations[0]!;
    expect(observation).toMatchObject({ routeFamily: "issuer-redemption", routeId: "redemption:fixture-custodian:stablecoin-redeem", scoreEligible: true });
    const certificate = observation.executionCertificate!;
    const admit = (candidate: ExitExecutionCertificate, clockSec = CLOCK, ask = request) => execution.admitExitExecutionCertificate({
      certificate: candidate, envelope, assetId, clockSec, request: ask, reviews: [review], observationGenerationId: candidate.observationGenerationId,
      inputGenerationId: execution.exitExecutionInputGenerationId(assetId, ask, candidate.inputReference) });
    expect(admit(certificate).state).toBe("observed");
    const missingGas = structuredClone(certificate);
    missingGas.points[0]!.fees = missingGas.points[0]!.fees.filter(fee => fee.kind !== "gas");
    expect(admit(missingGas)).toMatchObject({ state: "unavailable", reason: "execution-custodian-gas-unproven" });
    const digest = certificate.reviewDigest;
    const registry = vi.spyOn(execution, "validateExitExecutionModelReviews").mockReturnValue([review]);
    try {
      for (const candidate of [observation, { ...observation, routeId: `execution:${digest}` },
        { ...observation, scope: { kind: "chain-contract" as const, chain: "ethereum", protocol: review.modelId, contractOrPoolId: SHARE } },
        { ...observation, executionCertificate: missingGas },
        { ...observation, executionCertificate: { ...certificate, reviewDigest: "0".repeat(64) } },
        { ...observation, executionCertificate: undefined, executionModelId: undefined, scoreEligible: false }]) {
        const fixed = makeV9FixedInput({ assetId, clockSec: CLOCK });
        const row = makeSupplyFullRedemption({ stablecoinId: assetId, updatedAt: CLOCK });
        row.capacityProfile!.exitRouteObservations = [candidate];
        fixed.redemptionBackstopMap = { [assetId]: row };
        fixed.redemptionGenerationId = "redemption:custodian";
        fixed.redemptionStale = false;
        fixed.inputFreshness.redemptionBackstops = freshCapture(CLOCK);
        const ext = makeV9Extension({ assetId, clockSec: CLOCK });
        Object.assign(ext.assets[0]!, capturedRouteReviews(fixed, assetId));
        const ctx = factBuilderContext(rebuildFixed(fixed), ext);
        expect(buildRoutes(ctx, buildSupply(ctx)).exitStatus.gapIds.includes(`${assetId}:gap:exit-execution:${digest}`))
          .toBe(candidate !== observation);
      }
    } finally { registry.mockRestore(); }
    // A feed inside the capture heartbeat uses the longer evaluation budget.
    expect(admit(certificate, CLOCK + 3601)).toMatchObject({ state: "observed", priceFreshness: { budgetSec: 18_000, budgetBasis: "policy-price-max-age" } });
    expect(admit(certificate, CLOCK + 7200).state).toBe("observed");
    const withFeed = (offset: number) => ({ ...certificate, feeReferences: [{ ...certificate.feeReferences[0]!, observedAtSec: CLOCK + offset }] });
    const price = { sourceId: `chainlink:${FEED}`, budgetSec: 18_000 };
    expect(admit(withFeed(-3600), CLOCK + 14_400)).toMatchObject({ state: "observed", priceFreshness: { ...price, ageSec: 18_000 } });
    expect(admit(withFeed(-3600), CLOCK + 14_401)).toMatchObject({ state: "unavailable", reason: "execution-price-stale", priceFreshness: { ...price, ageSec: 18_001 } });
    for (const offset of [-3601, 61]) for (const clock of [CLOCK, CLOCK + 7200]) {
      expect(admit(withFeed(offset), clock)).toMatchObject({ state: "unavailable", reason: "execution-custodian-gas-unproven" });
    }
    const evalFuture = { ...withFeed(61), observedAtSec: CLOCK + 60 };
    expect(admit(evalFuture, CLOCK)).toMatchObject({ state: "unavailable", reason: "execution-price-future", priceFreshness: { sourceId: `chainlink:${FEED}` } });
    // Runtime capture also rejects a feed that aged past nativeUsdFeed.maxAgeSec by certificate.observedAtSec.
    state.nativeAge = 3600;
    vi.setSystemTime((CLOCK + 1) * 1000);
    const runtimeStale = await produce();
    expect(runtimeStale.observations[0]!.scoreEligible).toBe(false);
    expect(runtimeStale.failures).toContainEqual(expect.objectContaining({ reason: "execution-custodian-gas-unproven" }));
    const changedRequest = { ...request, requestedNotionalUsd: request.requestedNotionalUsd + 1 };
    expect(admit(certificate, CLOCK, changedRequest))
      .toMatchObject({ state: "unavailable", reason: "execution-generation-mismatch" });
  });
});
