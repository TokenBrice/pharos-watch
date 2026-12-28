import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, toFunctionSelector as sel } from "viem/utils";
import { sha256Hex } from "@shared/lib/sha256";
import type { ExitExecutionCertificate, ExitExecutionModelReview } from "@shared/types/exit-route";
import { ExitExecutionCertificateSchema, ExitExecutionRequestPointSchema } from "@shared/types/exit-route";
import { observeErc4626InstantExit as observeVault } from "../exit-execution/erc4626-instant";
import { observeReviewedExitExecutionRoutes as observeReviewed } from "../exit-execution/runtime";
import { evaluateV9Exit, projectV9ExitEvaluationRoute, selectV9ExitStressRequest, resolveV9ExitCapacityAtRequest } from "@shared/lib/safety-score-v9/exit";
import { admitExitExecutionCertificate, exitExecutionInputGenerationId, exitExecutionReviewDigest, resolveExitExecutionBoundPoint } from "@shared/lib/safety-score-v9/exit-execution";
import { loadV9CandidateMethodologyPolicy as loadPolicy, loadV9MethodologyPolicy } from "@shared/lib/safety-score-v9/policy";
import { getRedemptionBackstopConfig, validateRedemptionOutputIdentity } from "@shared/lib/redemption-backstops";
import { RedemptionBackstopConfigSchema } from "@shared/lib/redemption-backstop-configs/schema";
import { resolveCapacityBasis, resolveRedemptionCapacity } from "../redemption-backstop/capacity";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import type { StablecoinsCacheLoadOk } from "../stablecoins-cache";
import type { FxRateState } from "../fx-rate-state";
import type * as EvmRpcModule from "../evm-rpc";
import { makeV9FixedInput, makeV9Extension } from "../../test-helpers/v9-fixed-input";
import { compileSafetyScoreV9FactSet, rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { makeSupplyFullRedemption } from "./redemption-backstops-store.test-support";
import { buildSafetyScoreV9RouteReviews } from "../safety-score-v9/extension-routes";
import { publicDisplayMetadata } from "../safety-score-v9/candidate";
import { buildRedemptionBackstopEntry } from "../redemption-backstop/sources";
import { readRedemptionReserveEvidence } from "../redemption-backstop/live-metadata";
import { upsertRedemptionBackstopSnapshots } from "../redemption-backstops-store";
import { buildEntryFixture, route as redemptionRoute } from "./redemption-backstop-sources.test-support";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";

const CLOCK = 1_791_184_659;
const VAULT = "0x0000000000000000000000000000000000000001";
const TOKEN = "0x0000000000000000000000000000000000000002";
const HASH = `0x${"1".repeat(64)}`;
const MULTICALL = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
const state = vi.hoisted(() => ({ liquidity: 1_000_000_000_000_000n, idleLiquidity: null as bigint | null, rejectPartial: false, feeBps: 0n, grossPreview: false, grossReturn: false, escrowOnly: false, maxBps: 10_000n, paused: false, override: "supported", identity: false, code: false as boolean | "absent" | "then-lost", realizedMismatch: false, redeemFails: false, nonBinding: false, reorg: false, unconfirmed: false, headers: 0,
  feeShares: 0n, unexplainedSupplyDelta: 0n, feeRecipientDelta: null as bigint | null,
  deferIlliquid: false, escrow: false, optimisticMax: false, corruptOnlyFunded: false, zeroPreviewAt: 0n, preview: "ok",
  totalSupply: 1_000_000_000_000_000n, totalSupplyReadFails: false, conversionFails: false, simulationFails: false, withdrawLimit: null as bigint | null, withdrawFault: null as { code: number; message: string } | null, dropped: "" as "" | "unexecuted" | "twice", rateBps: 10_000n, sharePricedAt: null as number | null,
  feeGetter: "feeRecipient", feeRecipient: 3n, feeGetterChanged: false, feeBalanceFails: false, holderBurnMismatch: false, inverseOffset: 0n, outputDust: 0n, previewDust: 0n,
  blockTimestamp: null as number | null, head: 102, lostRead: "" as "" | "eth_getCode" | "eth_getStorageAt",
  boundsFault: "", proofFault: "", expectedVault: "",
  urls: [] as (string | undefined)[], faults: {} as Record<string, "ignored-override" | { code: number; message: string } | undefined> }));
const initialState = { ...state };
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}` as `0x${string}`;
vi.mock("@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json", () => ({
  default: { schemaVersion: 1, get reviews() { return [review, chfReview]; } },
}));
vi.mock("../evm-rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof EvmRpcModule>()),
  MULTICALL3_ADDRESS: "0xca11bde05977b3631167028862be2a173976ca11",
  fetchEvmBlockNumber: async (_chain: string, options?: EvmRpcModule.EvmRpcOptions) => { state.urls.push(options?.onlyRpcUrl); return state.head; },
  fetchEvmBlockHeader: async (_chain: string, number: number) => state.unconfirmed && state.headers++ > 0 ? null : ({ number, hash: state.reorg && state.headers++ > 0 ? `0x${"2".repeat(64)}` : HASH, timestamp: state.blockTimestamp ?? CLOCK }),
  fetchEvmCodeStatusAtBlock: async (...read: Parameters<typeof EvmRpcModule.fetchEvmCodeStatusAtBlock>) => state.lostRead === "eth_getCode" && read[3]?.onlyRpcUrl?.includes("//a.")
    ? (await importOriginal<typeof EvmRpcModule>()).fetchEvmCodeStatusAtBlock(...read) : state.code === "absent" ? { status: "absent" }
    : state.code === "then-lost" && read[1] !== VAULT ? { status: "unavailable" } : { status: "available", code: state.code ? "0x6001" : "0x6000" },
  fetchEvmStorageAtBlock: async (...read: Parameters<typeof EvmRpcModule.fetchEvmStorageAtBlock>) => state.lostRead === "eth_getStorageAt" && read[4]?.onlyRpcUrl?.includes("//a.")
    ? (await importOriginal<typeof EvmRpcModule>()).fetchEvmStorageAtBlock(...read) : word(0n),
  fetchEvmRpcBatchDetailed: async (_chain: string, calls: { method: string; params: unknown[] }[], options?: EvmRpcModule.EvmRpcOptions) => {
    const results: unknown[] = []; const errors: { index: number }[] = [];
    let corruptProof = false;
    state.urls.push(options?.onlyRpcUrl);
    const fault = state.faults[options?.onlyRpcUrl ?? ""];
    for (const [index, call] of calls.entries()) {
      if (call.method === "eth_chainId") { results.push("0x1"); continue; }
      if (typeof fault === "object") { errors.push({ index, ...fault }); results.push(undefined); continue; }
      const tx = call.params[0] as { data: `0x${string}`; to: string };
      const override = call.params[2] as Record<string, { stateDiff: Record<string, string> }> | undefined;
      const shares = override ? BigInt(Object.values(override[state.expectedVault || VAULT]!.stateDiff)[0]!) : 0n;
      if (override && state.override === "unsupported") { errors.push({ index }); results.push(undefined); continue; }
      const selector = tx.data.slice(0, 10);
      const amount = tx.data.length >= 74 ? BigInt("0x" + tx.data.slice(10, 74)) : 0n;
      if (selector === sel("aggregate3((address,bool,bytes)[])")) {
        const decoded = decodeFunctionData({ abi: MULTICALL, data: tx.data });
        const innerCalls = decoded.args![0];
        const redeem = innerCalls.find((entry) => entry.callData.slice(0, 10) === sel("redeem(uint256,address,address)"));
        corruptProof = !!state.proofFault && (state.proofFault === "preview" ? innerCalls.length === 2 : !!redeem);
        if (innerCalls.length === 2 && state.preview === "unavailable") { errors.push({ index }); results.push(undefined); continue; }
        if (redeem && state.simulationFails) { errors.push({ index }); results.push(undefined); continue; }
        const executed = redeem ? BigInt("0x" + redeem.callData.slice(10, 74)) : 0n;
        const succeeds = !state.redeemFails && (state.deferIlliquid || executed <= state.liquidity) && !(state.rejectPartial && executed < shares);
        const received = state.deferIlliquid && executed > state.liquidity ? 0n
          : executed * (10_000n - state.feeBps) / 10_000n - state.outputDust;
        const escrowed = state.escrow && !received;
        let redeemed = false;
        const receipt = innerCalls.map((entry) => {
          const innerSelector = entry.callData.slice(0, 10);
          if ([sel("convertToAssets(uint256)"), sel("previewRedeem(uint256)")].includes(innerSelector as `0x${string}`)) {
            const amount = BigInt("0x" + entry.callData.slice(10, 74));
            const preview = innerSelector === sel("previewRedeem(uint256)");
            return { success: !preview || !(state.preview === "revert" || state.preview === "liquidity" && amount > state.liquidity),
              returnData: preview && state.preview === "malformed" ? "0x" as `0x${string}` : word(amount === state.zeroPreviewAt ? 0n : preview && !state.grossPreview ? amount * (10_000n - state.feeBps) / 10_000n - state.previewDust : amount) };
          }
          if (innerSelector === sel("redeem(uint256,address,address)")) {
            redeemed = succeeds;
            return { success: succeeds, returnData: succeeds ? word(state.grossReturn ? executed : received) : "0x" as `0x${string}` };
          }
          if (innerSelector === sel("totalSupply()")) return {
            success: true, returnData: word(state.totalSupply + (redeemed ? state.feeShares + state.unexplainedSupplyDelta - (state.escrowOnly || escrowed ? 0n : executed) : 0n)),
          };
          if (innerSelector === sel("balanceOf(address)")) {
            const owner = BigInt("0x" + entry.callData.slice(10, 74));
            const holder = owner === BigInt("0xca11bde05977b3631167028862be2a173976ca11");
            // eslint-disable-next-line security/detect-possible-timing-attacks -- mock routes by public token address, not a secret.
            if (entry.target.toLowerCase() === TOKEN) return {
              success: true, returnData: word(7n + (redeemed ? received + (state.realizedMismatch && (!state.corruptOnlyFunded || received > 0n) ? 1n : 0n) : 0n)),
            };
            if (holder) return { success: true, returnData: word(shares - (redeemed ? executed - (state.holderBurnMismatch ? 1n : 0n) : 0n)) };
            return { success: !state.feeBalanceFails, returnData: word(123n + (redeemed ? state.feeRecipientDelta ?? state.feeShares + (escrowed && owner === BigInt(VAULT) ? executed : 0n) : 0n)) };
          }
          if (innerSelector === sel(`${state.feeGetter}()`)) return {
            success: true, returnData: word(state.feeRecipient + (redeemed && state.feeGetterChanged ? 1n : 0n)),
          };
          return { success: false, returnData: "0x" as `0x${string}` };
        });
        results.push(encodeAbiParameters(parseAbiParameters("(bool success,bytes returnData)[]"), [receipt]));
        continue;
      }
      const quotedMaximum = (state.optimisticMax || shares < state.liquidity ? shares : state.liquidity) * state.maxBps / 10_000n;
      if (selector === sel("totalSupply()") && state.totalSupplyReadFails || state.conversionFails && selector === sel("convertToAssets(uint256)") ||
          state.withdrawLimit !== null && selector === sel("maxRedeem(address)")) { errors.push({ index }); results.push(undefined); continue; }
      if (state.withdrawFault && selector === sel("maxWithdraw(address)")) { errors.push({ index, ...state.withdrawFault }); results.push(undefined); continue; }
      const values: Record<string, bigint> = {
        [sel("asset()")]: state.identity ? 3n : 2n,
        [sel("decimals()")]: 6n,
        [sel("totalSupply()")]: state.totalSupply,
        [sel("balanceOf(address)")]: tx.to === TOKEN ? state.idleLiquidity ?? state.liquidity : state.override === "ignored" || fault === "ignored-override" ? 0n : shares,
        [sel("maxRedeem(address)")]: state.nonBinding ? 0n : quotedMaximum,
        [sel("maxWithdraw(address)")]: state.nonBinding ? 0n : state.withdrawLimit ?? quotedMaximum,
        [sel("convertToAssets(uint256)")]: amount === state.zeroPreviewAt ? 0n : amount * state.rateBps / 10_000n,
        [sel("convertToShares(uint256)")]: amount > state.inverseOffset ? amount - state.inverseOffset : 0n,
        [sel("previewRedeem(uint256)")]: amount === state.zeroPreviewAt ? 0n : state.grossPreview ? amount : amount * (10_000n - state.feeBps) / 10_000n,
        [sel("paused()")]: state.paused ? 1n : 0n,
      };
      if (!(selector in values)) throw new Error(`unexpected fixture selector ${selector}`);
      results.push(word(values[selector]!));
    }
    if (corruptProof || (errors.length && (state.dropped || state.withdrawFault && calls.length === 3))) {
      // Pass ambiguous answers and real withdrawal errors through the actual batch transport.
      const failed = { code: -32000, message: "batch did not execute" };
      const rows = calls.map((_, i) => {
        const error = state.dropped === "twice" ? { code: 3 } : state.dropped ? failed :
          i === 1 ? state.withdrawFault : { code: -32000, message: "header not found" };
        return { jsonrpc: "2.0", id: i + 1, ...(errors.some(row => row.index === i) ? { error } : { result: results[i] }) };
      });
      if (state.boundsFault === "mixed") Object.assign(rows[1]!, { result: word(0n) });
      if (state.boundsFault === "version") rows[0]!.jsonrpc = "1.0";
      if (state.boundsFault === "bad-sibling") Object.assign(rows[0]!, { error: null });
      if (state.boundsFault === "missing") rows.pop();
      if (state.boundsFault === "unexecuted") rows[2] = { jsonrpc: "2.0", id: 3, error: failed };
      if (corruptProof) Object.assign(rows[0]!, state.proofFault === "version"
        ? { jsonrpc: "1.0" } : { error: state.proofFault === "false" ? false : null });
      vi.stubGlobal("fetch", async () => Response.json(state.dropped === "twice" ? [...rows, ...rows] : rows));
      return (await vi.importActual<typeof EvmRpcModule>("../evm-rpc")).fetchEvmRpcBatchDetailed(_chain, calls, options);
    }
    return { results, errors };
  },
}));
const review: ExitExecutionModelReview = {
  modelId: "erc4626-instant", holder: "any-holder", reviewedAt: "2026-10-01T00:00:00.000Z", expiresAt: "2026-11-04T00:00:00.000Z",
  identity: { assetId: "fixture-vault", deployment: `ethereum:${VAULT}`, endpoint: `ethereum:${VAULT}`, outputAssetKeys: ["fixture-underlying"], implementationIdentity: `sha256:${sha256Hex("0x6000")}` },
  evidenceIds: ["fixture-verified-synchronous-source"], sourceUrls: ["https://example.com/verified-vault"],
  producer: { kind: "erc4626-instant", chain: "ethereum", chainId: 1, contract: VAULT, outputToken: TOKEN, inputDecimals: 6, outputDecimals: 6,
    codeSha256: sha256Hex("0x6000"), multicallCodeSha256: sha256Hex("0x6000"), balanceStorage: { slot: word(1n), keyOrder: "account-slot" },
    maxFunctions: "binding", unrestrictedGateSelectors: [], pausedSelector: sel("paused()") },
};
const chfReview = { ...review, identity: { ...review.identity, assetId: "svzchf-frankencoin", outputAssetKeys: ["zchf-frankencoin"] } };
const inputReference: ExitExecutionCertificate["inputReference"] = { assetKey: "fixture-vault", deployment: review.identity.deployment, rawUnits: "0", decimals: 6,
  unitValueUsd: 1, expectedUnitValueUsd: 1, sourceId: "observed-price", sourceGenerationId: "fixture-price", observedAtSec: CLOCK };
const outputReference = { ...inputReference, assetKey: "fixture-underlying", deployment: `ethereum:${TOKEN}` };
const args = { review, inputReference, outputReference, requests: [{ requestedNotionalUsd: 100_000, maxCostBps: 200 }] };
const withProducer = (patch: Record<string, unknown>) =>
  ({ ...review, producer: { ...review.producer, ...patch } }) as ExitExecutionModelReview;
const v2Review = withProducer({ maxFunctions: "reviewed-non-binding-zero" });
const firstPoint = async (patch?: Partial<Parameters<typeof observeVault>[0]>) =>
  (await observeVault(patch ? { ...args, ...patch } : args)).points[0]!;
const makeRequests = (notionals: number[]) => notionals.map((requestedNotionalUsd) => ({ requestedNotionalUsd, maxCostBps: 200 }));
const observeRoutes = (patch: Partial<Parameters<typeof observeReviewed>[0]> = {}) =>
  observeReviewed({
    assetId: "fixture-vault", circulatingUsd: 210_000_000, clockSec: CLOCK, reviews: [review],
    ...(patch.stablecoinsCache ? {} : { inputReference, outputReference }),
    ...patch,
  });

function makeFxEnv(
  clockSec: number,
  fxSec: number,
  opts: {
    chf?: boolean; tokenQuoteSec?: number; vaultPrice?: number | null; vaultPriceObservedAt?: number | null;
    underlyingPrice?: number; fxRate?: number; cacheAgeSec?: number; db?: D1Database;
  } = {},
) {
  const peg = opts.chf ? "peggedCHF" : "peggedEUR";
  const model = opts.chf ? chfReview : review;
  const { assetId, outputAssetKeys } = model.identity;
  const rate = opts.fxRate ?? 1.15;
  const cache: StablecoinsCacheLoadOk = {
    kind: "ok", updatedAt: clockSec - (opts.cacheAgeSec ?? 30),
    payload: { peggedAssets: [
      makeAsset({
        id: assetId,
        price: opts.vaultPrice ?? null,
        priceSource: opts.vaultPrice == null ? null : "coingecko",
        priceObservedAt: opts.vaultPriceObservedAt ?? null,
      }),
      makeAsset({
        id: outputAssetKeys[0]!, pegType: peg, price: opts.underlyingPrice ?? rate,
        priceSource: "coingecko", priceObservedAt: opts.tokenQuoteSec ?? clockSec - 60,
      }),
    ] },
  };
  const fxRateState: FxRateState = {
    rates: { [peg]: rate }, usableSyncAt: clockSec - 20, usableAgeSec: 20, mode: "live",
    sourceUpdatedAtByPeg: { [peg]: fxSec }, sourceModeByPeg: { [peg]: "live" },
    sourceCadenceByPeg: { [peg]: "intraday" }, sourceDateByPeg: { [peg]: new Date(fxSec * 1000).toISOString().slice(0, 10) },
    sourceLastSuccessAtBySource: {}, metadataIdentity: "verified", consecutiveFallbackRuns: 0,
  };
  return {
    assetId, circulatingUsd: 210_000_000, clockSec,
    ...(opts.db ? { db: opts.db } : {}), stablecoinsCache: cache, fxRateState, reviews: [model],
  };
}

function compileObservedRoute(
  obs: NonNullable<Awaited<ReturnType<typeof observeReviewed>>["observations"][number]>,
  opts: {
    clockSec?: number; updatedAtSec?: number; circulatingUsd?: number; generationId?: string;
    redemptionMaxAgeSec?: number; withChainSupply?: boolean; withDynamicProfile?: boolean;
  } = {},
) {
  const { assetId } = obs.executionCertificate!.identity;
  const clockSec = opts.clockSec ?? CLOCK;
  const updatedAt = opts.updatedAtSec ?? clockSec;
  const circulatingUsd = opts.circulatingUsd ?? 210_000_000;
  const base = makeV9FixedInput({
    assetId, clockSec, includeDexObservations: false, includeDexCoverage: false,
    aggregateCirculating: { peggedUSD: circulatingUsd },
    ...(opts.withChainSupply ? { chainSupplyByChain: { ethereum: {
      current: circulatingUsd, circulatingPrevDay: circulatingUsd,
      circulatingPrevWeek: circulatingUsd, circulatingPrevMonth: circulatingUsd,
    } } } : {}),
  });
  const draft = opts.withChainSupply ? structuredClone(base) : base;
  draft.redemptionGenerationId = opts.generationId ?? "redemption:fixture-certified";
  draft.redemptionStale = false;
  draft.inputFreshness.redemptionBackstops = { updatedAt, ageSeconds: clockSec - updatedAt, stale: false };
  const row = makeSupplyFullRedemption({
    stablecoinId: assetId, updatedAt,
    ...(opts.withDynamicProfile ? { capacityProfile: {
      immediateUsd: obs.executableUsd, eventualUsd: obs.executableUsd, scoringUsd: obs.executableUsd,
      scoringHorizon: "immediate", capacityProfileConfidence: "dynamic",
      modeledExitSizeUsd: obs.requestedNotionalUsd, exitRouteObservations: [obs],
    } } : {}),
  });
  if (!opts.withDynamicProfile) row.capacityProfile = { ...row.capacityProfile!, exitRouteObservations: [obs] };
  draft.redemptionBackstopMap[assetId] = row;
  const fixed = rebuildFixed(draft);
  const extension = makeV9Extension({ assetId, clockSec, registryFingerprint: fixed.registryFingerprint });
  if (opts.redemptionMaxAgeSec != null) extension.routeFreshness.redemptionMaxAgeSec = opts.redemptionMaxAgeSec;
  extension.assets[0]!.routeReviews = buildSafetyScoreV9RouteReviews(fixed, assetId);
  const asset = compileSafetyScoreV9FactSet(fixed, extension).assets[0]!;
  const route = asset.exitRoutes.find((entry) => entry.routeId === obs.routeId)!;
  const projected = projectV9ExitEvaluationRoute(route);
  const evaluated = evaluateV9Exit({ assetId, clockSec, circulatingUsd, routes: [projected] }, loadPolicy(clockSec));
  return { asset, route, projected, evaluated };
}

beforeEach(() => { Object.assign(state, initialState); vi.useFakeTimers(); vi.setSystemTime(CLOCK * 1000); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A vault that burns shares into a queue once its cash runs out. */
const queued = () => Object.assign(state, { deferIlliquid: true, optimisticMax: true });
const expectInconsistent = (callArgs: Parameters<typeof observeVault>[0] = args) =>
  expect(observeVault(callArgs)).rejects.toThrow("erc4626-realized-output-inconsistent");

describe("reviewed synchronous ERC4626 exact execution", () => {
  it("certifies the full stress request only after observing the same-call output transfer and share burn", async () => {
    const result = await observeVault(args);
    expect(result.points[0]).toMatchObject({ executableUsd: 100_000, requestedRawInput: "100000000000", executedRawInput: "100000000000", certification: "exact-complete", outputs: [{ rawUnits: "100000000000" }] });
    expect(result.source).toMatchObject({ number: 100, hash: HASH, complete: true, truncated: false });
    state.realizedMismatch = true;
    await expectInconsistent();
  });
  it.each([[100, undefined, 98], [1, undefined, 0], [100, 100, 100]])("pins two blocks behind head %s unless the caller names block %s", async (head, blockNumber, number) => {
    state.head = head;
    expect((await observeVault({ ...args, blockNumber })).source).toMatchObject({ number, hash: HASH });
  });
  it("admits an exact receipt when conservative conversion rounding is not a one-unit inverse", async () => {
    state.inverseOffset = 846_920n;
    expect(await firstPoint()).toMatchObject({ certification: "exact-complete", executedRawInput: "100000000000", outputs: [{ rawUnits: "100000000000" }] });
    state.realizedMismatch = true;
    await expectInconsistent();
  });
  it("certifies a reviewed gross return and preview using the exact rebasing-token net receipt, not a dust tolerance", async () => {
    state.outputDust = 1n; state.grossPreview = true; state.grossReturn = true;
    await expectInconsistent();
    const grossReview = withProducer({ previewRedeem: "gross-before-fee", redeemReturns: "gross-before-fee" });
    expect(await firstPoint({ review: grossReview })).toMatchObject({ certification: "exact-complete", outputs: [{ rawUnits: "99999999999" }], fees: [{ rawUnits: "1" }] });
    state.holderBurnMismatch = true;
    await expectInconsistent({ ...args, review: grossReview });
  });
  it.each(["feeRecipient", "performanceFeeRecipient", "managementFeeRecipient"])("reconciles redeem-time fee shares only against the same-call configured %s balance", async (getter) => {
    state.feeGetter = getter;
    state.feeShares = 1324860943254759196n;
    expect(await firstPoint()).toMatchObject({ certification: "exact-complete", executedRawInput: "100000000000", outputs: [{ rawUnits: "100000000000" }] });
    state.holderBurnMismatch = true;
    await expectInconsistent();
  });
  it("rejects unexplained supply increases and decreases despite an exact holder receipt", async () => {
    for (const delta of [1n, -1n]) { state.unexplainedSupplyDelta = delta; await expectInconsistent(); }
  });
  it.each(["missing-getter", "wrong-balance", "changed-getter", "unreadable-balance", "holder-recipient"])("rejects fee share mint with %s proof", async (failure) => {
    state.feeShares = 11n;
    if (failure === "missing-getter") state.feeGetter = "unsupportedFeeRecipient";
    if (failure === "wrong-balance") state.feeRecipientDelta = 10n;
    if (failure === "changed-getter") state.feeGetterChanged = true;
    if (failure === "unreadable-balance") state.feeBalanceFails = true;
    if (failure === "holder-recipient") state.feeRecipient = BigInt("0xca11bde05977b3631167028862be2a173976ca11");
    await expectInconsistent();
  });
  it.each([9_999n, 0n])("proves full execution even when ordinary max functions conservatively underestimate at %s bps", async (maxBps) => {
    state.maxBps = maxBps;
    expect(await firstPoint()).toMatchObject({ executableUsd: 100_000, certification: "exact-complete", executedRawInput: "100000000000" });
  });
  it.each(["ok", "liquidity"])("keeps 0.4 completion with %s preview without claiming exhaustion", async (preview) => {
    state.liquidity = 40_000_000_000n; state.preview = preview;
    const point = await firstPoint();
    expect(point).toMatchObject({ executableUsd: 40_000, executedRawInput: "40000000000", certification: "exact-lower-bound", reason: "erc4626-liquidity-limited" });
    expect(point.executableUsd / point.requestedNotionalUsd).toBe(0.4);
    expect(point.canonicalAttempt?.outcome).toBe("reverted");
  });
  it.each([["unavailable", "read-unavailable"], ["malformed", "read-invalid"], ["revert", "realized-output-inconsistent"]])("rejects %s preview without a separately previewed receipt", async (preview, reason) => {
    state.preview = preview;
    await expect(observeVault(args)).rejects.toThrow(`erc4626-${reason}`);
  });
  it.each([
    ["clamps an ask above the issued supply to a measured lower bound", 50_000_000_000n, null, {
      executedRawInput: "50000000000", executableUsd: 50_000, certification: "exact-lower-bound", reason: "erc4626-request-clamped-to-issued-shares", outputs: [{ rawUnits: "50000000000" }],
      canonicalAttempt: { outcome: "completed", requestedRawInput: "50000000000", shareBalanceBefore: "50000000000", shareBalanceAfter: "0", totalSupplyBefore: "50000000000", totalSupplyAfter: "0" },
    }],
    ["certifies a request at the issued supply complete and unchanged", 100_000_000_000n, null, {
      executedRawInput: "100000000000", executableUsd: 100_000, certification: "exact-complete", reason: null, canonicalAttempt: { outcome: "completed", requestedRawInput: "100000000000" },
    }],
    ["names liquidity rather than the clamp when the vault serves less than its issuance", 50_000_000_000n, 20_000_000_000n, {
      executedRawInput: "20000000000", executableUsd: 20_000, certification: "exact-lower-bound", reason: "erc4626-liquidity-limited", canonicalAttempt: { outcome: "reverted", requestedRawInput: "50000000000" },
    }],
    ["keeps a vault with no issued shares fail-closed", 0n, null, {
      executedRawInput: "0", executableUsd: 0, outputs: [], certification: "diagnostic", reason: "erc4626-request-exceeds-issued-shares",
    }],
  ])("%s", async (_name, totalSupply, liquidity, expected) => {
    Object.assign(state, { totalSupply }, liquidity === null ? {} : { liquidity });
    const point = await firstPoint();
    expect(point).toMatchObject({ requestedNotionalUsd: 100_000, requestedRawInput: "100000000000", ...expected });
    expect(ExitExecutionRequestPointSchema.safeParse(point).success).toBe(true);
  });
  it("fails closed when the issued-supply read is unavailable", async () => {
    state.totalSupplyReadFails = true;
    await expect(observeVault(args)).rejects.toThrow("erc4626-read-unavailable");
  });
  it("admits a clamped vault measurement as a sub-request lower bound at the stress notional", async () => {
    const envelope = loadPolicy(CLOCK);
    state.totalSupply = 50_000_000_000n;
    const produced = await observeRoutes({ circulatingUsd: 1_000_000, envelope });
    expect(produced.failures).toEqual([]);
    const observation = produced.observations[0]!;
    expect(observation).toMatchObject({
      scoreEligible: true, requestedNotionalUsd: 1_000_000, executableUsd: 50_000, completionRatio: 0.05,
      executionCertificate: { settlement: { maximumCompletionSec: 0 }, points: [{ certification: "exact-lower-bound", reason: "erc4626-request-clamped-to-issued-shares" }] },
    });
    const request = selectV9ExitStressRequest(1_000_000, envelope)!;
    expect(resolveV9ExitCapacityAtRequest(observation.capacityCurve!.map(point => ({ ...point, executionCostBps: point.executionCostBps! })), request))
      .toMatchObject({ requestedNotionalUsd: 1_000_000, executableUsd: 50_000, completionRatio: 0.05 });
    expect(observation.executableUsd).toBeLessThan(observation.requestedNotionalUsd);
  });
  it("records paused or withdrawal-disabled zero completion with a machine reason", async () => {
    state.paused = true;
    expect(await firstPoint()).toMatchObject({ executableUsd: 0, certification: "exact-lower-bound", reason: "erc4626-paused" });
    state.paused = false; state.liquidity = 0n;
    expect(await firstPoint()).toMatchObject({ executableUsd: 0, reason: "erc4626-withdrawal-disabled" });
  });
  it("records a dust receipt below the request resolution as a valid zero point", async () => {
    state.liquidity = 5n;
    const point = await firstPoint();
    expect(point).toMatchObject({ executableUsd: 0, executedRawInput: "0", outputs: [], fees: [], certification: "exact-lower-bound", reason: "erc4626-liquidity-below-resolution" });
    expect(ExitExecutionRequestPointSchema.safeParse(point).success).toBe(true);
  });
  it.each(["unsupported", "ignored"])("rejects %s state override instead of relabelling a quote as a lower bound", async (mode) => {
    state.override = mode;
    await expect(observeVault(args)).rejects.toThrow("erc4626-state-override-unsupported");
  });
  describe("provider failover", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((host) => `https://${host}.example/key`) as [string, string, string, string];
    const missing = { code: -32000, message: "header not found" };
    const observe = async (faults: typeof state.faults, deadlineMs?: number) => {
      Object.assign(state, { faults, urls: [] });
      const failures: unknown[] = [];
      const outcome = await observeVault({ ...args, rpcOptions: { extraRpcUrls: [a, b, c, d], deadlineMs }, onProviderFailure: (row) => failures.push(row) })
        .then((result) => result.points[0]!.certification, (error: Error) => error.message);
      return { outcome, failures, providers: [...new Set(state.urls)] };
    };
    it.each([
      ["rpc-error:-32000", missing, "exact-complete"], ["state-override-ignored", "ignored-override", "exact-complete"],
      [null, { code: 3, message: "execution reverted" }, "erc4626-read-reverted:0x38d52e0f"],
    ] as const)("repeats the whole observation elsewhere after %s, never after a revert", async (reason, fault, outcome) => {
      expect(await observe({ [a]: fault })).toEqual({
        outcome, failures: reason ? [{ provider: "a.example", reason, exhausted: false }] : [], providers: reason ? [a, b] : [a],
      });
    });
    it.each(["eth_getCode", "eth_getStorageAt"] as const)("keeps the provider's error code when it lost the pinned block of %s", async (method) => {
      const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "block not found" } }));
      vi.stubGlobal("fetch", fetchMock);
      state.lostRead = method;
      expect(await observe({})).toEqual({
        outcome: "exact-complete", failures: [{ provider: "a.example", reason: "rpc-error:-32001", exhausted: false }], providers: [a, b],
      });
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ method, params: expect.arrayContaining([{ blockHash: HASH, requireCanonical: true }]) });
    });
    it.each([["string", "-32001 req-7f3a"], ["object", { id: 1 }], ["float", 1.5], ["NaN", Number.NaN], ["unsafe integer", 2 ** 53], ["null", null]])(
      "never copies a malformed %s error code into the failure reason", async (_, code) => {
        const failures = [{ provider: "a.example", reason: "rpc-error:unknown", exhausted: false }];
        expect(await observe({ [a]: { code: code as number, message: "header not found" } })).toMatchObject({ outcome: "exact-complete", failures });
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code, message: "block not found" } })));
        state.lostRead = "eth_getCode";
        expect(await observe({})).toMatchObject({ outcome: "exact-complete", failures });
      });
    it("stops after three providers, or at the caller's deadline", async () => {
      const faults = { [a]: missing, [b]: missing, [c]: missing };
      expect(await observe(faults)).toMatchObject({
        outcome: "erc4626-read-unavailable:0x38d52e0f", failures: [{ exhausted: false }, { exhausted: false }, { exhausted: true }], providers: [a, b, c],
      });
      expect(await observe(faults, Date.now())).toMatchObject({ failures: [{ exhausted: true }], providers: [a] });
    });
    describe("the last good reading", () => {
      const LIMIT = 46_800, down = { faults: { [a]: missing, [b]: missing, [c]: missing } }, rpcOptions = { extraRpcUrls: [a, b, c] };
      const at = (clockSec: number, change: Partial<typeof state> = down) => {
        vi.setSystemTime(clockSec * 1000);
        Object.assign(state, initialState, { blockTimestamp: clockSec }, change);
      };
      const rerun = async (previous: NonNullable<Parameters<typeof compileObservedRoute>[0]>[], clockSec: number, change?: Partial<typeof state>, unitValueUsd = 1) => {
        at(clockSec, change);
        return (await observeRoutes({ clockSec, rpcOptions, loadPreviousRoutes: async () => previous, inputReference: { ...inputReference, observedAtSec: state.sharePricedAt ?? clockSec },
          outputReference: { ...outputReference, unitValueUsd, observedAtSec: clockSec } })).observations;
      };
      it("stands in for 13 hours from its own clock when no provider answers, marked with its age", async () => {
        const good = (await observeRoutes()).observations[0]!;
        const held = { ...good, executionCertificate: { ...good.executionCertificate!, sourceMaxAgeSec: LIMIT } };
        expect(await rerun([good], CLOCK + 14_400)).toEqual([held]);
        const { asset, evaluated } = compileObservedRoute(held, { clockSec: CLOCK + LIMIT });
        expect(evaluated.score).toBe(compileObservedRoute(good).evaluated.score);
        expect(Object.values(publicDisplayMetadata(asset, new Map(), CLOCK + LIMIT).labels)).toContain("Protocol redemption (last good reading, 13 hours old)");
        expect(compileObservedRoute(held, { clockSec: CLOCK + LIMIT + 1 }).route.scoreEligible).toBe(false);
      });
      it.each<[string, Partial<typeof state>, number?]>([
        ["a paused vault", { paused: true }], ["a revert", { redeemFails: true }], ["too little cash", { liquidity: 1_000_000n }], ["changed code", { code: true }],
        ["removed code", { code: "absent" }], ["changed code seen before they failed", { code: "then-lost" }],
        ["a pause read beside a failed row", { paused: true, totalSupplyReadFails: true }],
        ["a pause seen before the providers failed", { paused: true, override: "unsupported" }],
        ["no issued shares seen before they failed", { totalSupply: 0n, unconfirmed: true }], ["a 3% fee seen before they failed", { feeBps: 300n, unconfirmed: true }],
        ["a 1.5% fee quote on a payout token at $0.99 seen before they failed", { feeBps: 150n, simulationFails: true }, 0.99],
        ["a 200.005 bps fee quote on a payout token at $1.05 seen before they failed", { feeBps: 200n, previewDust: 5_250_000n, simulationFails: true }, 1.05],
        ["a reverted preview seen before they failed", { preview: "revert", simulationFails: true }],
        ["fewer issued shares than it redeemed, seen before they failed", { totalSupply: 5_000_000_000_000n, override: "unsupported" }],
        ["too little cash seen before they failed", { liquidity: 1_000_000n, preview: "unavailable" }], ["a revert seen before they failed", { redeemFails: true, unconfirmed: true }],
        ["an unpaid redeem seen before they failed", { deferIlliquid: true, optimisticMax: true, liquidity: 5_000_000_000_000n, unconfirmed: true }],
        ["a payout token at $0.984 on top of the 0.5% fee", down, 0.984], ["the same after a gross preview", { feeBps: 50n, grossPreview: true, simulationFails: true }, 0.984],
        ["a pause in a batch the transport dropped", { paused: true, totalSupplyReadFails: true, dropped: "unexecuted" }],
        ["a revert the transport dropped as a duplicate", { simulationFails: true, dropped: "twice" }],
        ["a 0.4% lower share rate with the payout token at $0.986", { rateBps: 9_960n, preview: "unavailable" }, 0.986],
        ["a share value 3% higher", { rateBps: 10_300n, sharePricedAt: 1, override: "unsupported" }],
        ["a $100,000 withdrawal limit beside a failed maxRedeem", { withdrawLimit: 100_000_000_000n }],
      ])("never covers %s, then or in a later outage", async (_, change, payoutUsd) => {
        state.feeBps = 50n;
        const bad = await rerun((await observeRoutes()).observations, CLOCK + 14_400, change, payoutUsd);
        expect([...bad, ...await rerun(bad, CLOCK + 28_800)].filter((row) => row.scoreEligible && row.executableUsd > 1)).toEqual([]);
      });
      it("comes from the last admitted run", async () => {
        const { sqlite, db } = createLatestSchemaSqlite();
        const build = (nowSec: number, live = {}) => buildEntryFixture(buildRedemptionBackstopEntry, { db, stablecoinId: "fixture-vault", route: redemptionRoute(), supplyUsd: 210_000_000, dexScore: null, nowSec,
          options: { ...live, rpcOptions, exitExecutionReviews: [review], stablecoinsCache: { kind: "ok", updatedAt: nowSec, payload: { peggedAssets: ["fixture-vault", "fixture-underlying"].map((id, index) =>
            makeAsset({ id, price: 1 - index / 100, priceSource: "coingecko", priceObservedAt: nowSec })) } } } });
        state.feeBps = 50n;
        await upsertRedemptionBackstopSnapshots(db, [await build(CLOCK)], { runId: "redemption:good" });
        at(CLOCK + 14_400);
        expect((await build(CLOCK + 14_400)).capacityProfile?.exitRouteObservations?.at(-1)?.executionCertificate?.sourceMaxAgeSec).toBe(LIMIT);
        const evidence = readRedemptionReserveEvidence("fixture-vault", null, CLOCK + 14_400);
        for (const [live, held] of [[{ redemptionFeeBps: 50 }, true], [{ redemptionFeeBps: 125 }, false], [{ canUseCapacity: true, immediateRedeemableUsd: 0 }, false], [{ redemptionFeeBps: 125, evidenceObservedAt: CLOCK - 1 }, true]] as const) {
          const entry = await build(CLOCK + 14_400, { reserveSnapshotMetadata: null, reserveEvidence: { ...evidence, live: { ...evidence.live, canUseFee: true, evidenceObservedAt: CLOCK + 1, ...live } } });
          expect(entry.capacityProfile?.exitRouteObservations?.some((row) => row.executionCertificate) ?? false).toBe(held);
        }
        sqlite.exec("DROP TABLE redemption_backstop_run_rows");
        expect((await build(CLOCK + 14_401)).executionRouteFailures).toHaveLength(1);
        sqlite.close();
      });
    });
  });
  describe("autoUSD's reverted maxWithdraw", () => {
    const AUTO = "0xa7569a44f348d3d70d8ad5889e50f78e33d80d35", reason = "erc4626-read-reverted:0xce96cb77";
    const vaultCall = (assetId = "autousd-auto-finance", contract = AUTO) => {
      state.expectedVault = contract;
      const deployment = `ethereum:${contract}`;
      return { review: { ...withProducer({ contract }), identity: { ...review.identity, assetId, deployment, endpoint: deployment } },
        inputReference: { ...inputReference, assetKey: assetId, deployment }, rpcOptions: { extraRpcUrls: ["https://a.io"] } };
    };
    beforeEach(() => { Object.assign(state, { withdrawFault: { code: 3, message: "execution reverted" }, urls: [] }); });
    it("counts a same-block full redemption", async () => {
      state.feeBps = 200n;
      expect(await firstPoint(vaultCall())).toMatchObject({ certification: "exact-complete", executedRawInput: "100000000000", allInCostBps: 200, outputs: [{ rawUnits: "98000000000" }] });
      const reads = state.urls.length;
      Object.assign(state, { withdrawFault: null, urls: [] });
      expect((await firstPoint(vaultCall())).certification).toBe("exact-complete");
      expect(state.urls).toHaveLength(reads);
    });
    it.each<Partial<typeof state>>([
      { boundsFault: "mixed" }, { boundsFault: "version" }, { boundsFault: "bad-sibling" },
      { boundsFault: "missing" }, { boundsFault: "unexecuted" },
      { proofFault: "version" }, { proofFault: "null" }, { proofFault: "false" }, { proofFault: "preview" },
      { withdrawFault: { code: -32000, message: "batch rejected, reverting to single requests" } },
      { withdrawFault: { code: 3, message: "invalid params" } },
      { redeemFails: true }, { paused: true }, { maxBps: 9_999n }, { totalSupply: 50_000_000_000n }, { feeBps: 201n }, { preview: "revert" }, { previewDust: 1n },
      { liquidity: 40_000_000_000n, optimisticMax: true }, { liquidity: 0n, deferIlliquid: true, optimisticMax: true },
      { realizedMismatch: true }, { holderBurnMismatch: true }, { unexplainedSupplyDelta: 1n },
      { conversionFails: true }, { preview: "unavailable" }, { simulationFails: true }, { unconfirmed: true }, { reorg: true },
    ])("withholds it after %o without another provider or old reading", async (change) => {
      Object.assign(state, change);
      const { review: model, ...reference } = vaultCall(), loadPreviousRoutes = vi.fn(async () => []);
      expect(await observeRoutes({ ...reference, assetId: model.identity.assetId, reviews: [model], outputReference, circulatingUsd: 1_000_000, loadPreviousRoutes,
        rpcOptions: { extraRpcUrls: ["https://a.io", "https://b.io"] } })).toMatchObject({ observations: [], failures: [{
          reason: state.boundsFault ? "erc4626-read-reverted:batch" : reason,
        }] });
      expect(loadPreviousRoutes).not.toHaveBeenCalled();
      expect(new Set(state.urls).size).toBe(1);
      expect(state.urls.length).toBeLessThan(12);
    });
    it("excludes other vaults", async () => {
      await expect(firstPoint(vaultCall("fixture-vault"))).rejects.toThrow(reason);
      await expect(firstPoint(vaultCall(undefined, VAULT))).rejects.toThrow(reason);
      state.withdrawFault = { code: -32000, message: "header not found" };
      await expect(firstPoint(vaultCall())).rejects.toThrow("erc4626-read-unavailable:0xce96cb77");
    });
  });
  it("quantifies a 50bps withdrawal fee in output units exactly once", async () => {
    state.feeBps = 50n;
    expect(await firstPoint()).toMatchObject({ certification: "exact-complete", executionCostBps: 50, allInCostBps: 50, fees: [{ rawUnits: "500000000" }], outputs: [{ rawUnits: "99500000000" }] });
  });
  it("admits a source-reviewed gross preview only through the actual net receipt and retains default net-preview rejection", async () => {
    state.feeBps = 50n; state.grossPreview = true;
    await expectInconsistent();
    const grossReview = withProducer({ previewRedeem: "gross-before-fee" });
    expect(await firstPoint({ review: grossReview })).toMatchObject({
      certification: "exact-complete", executionCostBps: 50, allInCostBps: 50, fees: [{ rawUnits: "500000000" }], outputs: [{ rawUnits: "99500000000" }],
    });
    state.realizedMismatch = true;
    await expectInconsistent({ ...args, review: grossReview });
  });
  it("values a reviewed gross redeem return by actual net proceeds and rejects escrow transfers without share burn", async () => {
    state.feeBps = 50n; state.grossReturn = true;
    await expectInconsistent();
    const grossReturnReview = withProducer({ redeemReturns: "gross-before-fee" });
    expect(await firstPoint({ review: grossReturnReview })).toMatchObject({ certification: "exact-complete", executionCostBps: 50, outputs: [{ rawUnits: "99500000000" }] });
    state.escrowOnly = true;
    await expectInconsistent({ ...args, review: grossReturnReview });
  });
  it("rejects a changed reviewed delegatecall dependency before simulating any capacity", async () => {
    const dependencyReview = withProducer({ dependencyCodeIdentities: [{ address: "0x0000000000000000000000000000000000000003", codeSha256: sha256Hex("0x6001") }] });
    await expect(observeVault({ ...args, review: dependencyReview })).rejects.toThrow("erc4626-dependency-identity-mismatch");
  });
  it("rejects substituted deployment, underlying identity and bytecode", async () => {
    await expect(observeVault({ ...args, outputReference: { ...outputReference, deployment: `base:${TOKEN}` } })).rejects.toThrow("erc4626-route-identity-mismatch");
    state.identity = true;
    await expect(observeVault(args)).rejects.toThrow("erc4626-asset-identity-mismatch");
    state.identity = false; state.code = true;
    await expect(observeVault(args)).rejects.toThrow("erc4626-code-identity-mismatch");
  });
  it("admits Morpho V2's reviewed non-binding zero max functions only with successful actual execution", async () => {
    state.nonBinding = true;
    expect((await firstPoint({ review: v2Review })).certification).toBe("exact-complete");
    state.redeemFails = true;
    expect(await firstPoint({ review: v2Review })).toMatchObject({ executableUsd: 0, certification: "diagnostic", reason: "erc4626-redeem-reverted" });
    Object.assign(state, { nonBinding: false, conversionFails: true });
    await expect(firstPoint({ review: v2Review })).rejects.toThrow("erc4626-reviewed-max-behavior-changed");
  });
  it("measures V2's smaller idle-backed execution after a full request reverts, never granting idle alone", async () => {
    state.nonBinding = true; state.liquidity = 40_000_000_000n;
    expect(await firstPoint({ review: v2Review })).toMatchObject({ executableUsd: 40_000, certification: "exact-lower-bound", reason: "erc4626-liquidity-limited" });
    state.redeemFails = true;
    expect(await firstPoint({ review: v2Review })).toMatchObject({ executableUsd: 0, certification: "diagnostic", reason: "erc4626-redeem-reverted" });
  });
  it.each([0n, 1n])("proves a V2 receipt with zero/dust idle %s and zero max functions", async (idle) => {
    state.nonBinding = true; state.idleLiquidity = idle; state.zeroPreviewAt = idle; state.liquidity = 97_000_000_000n;
    expect(await firstPoint({ review: v2Review })).toMatchObject({
      requestedRawInput: "100000000000", executedRawInput: "96875000000", executableUsd: 96_875,
      certification: "exact-lower-bound", reason: "erc4626-liquidity-limited", outputs: [{ rawUnits: "96875000000" }],
      canonicalAttempt: { outcome: "reverted", receivedRawOutput: "0" },
    });
    state.realizedMismatch = true;
    await expectInconsistent({ ...args, review: v2Review });
  });
  it("re-measures a proven V2 ladder amount for larger requests when liquidity is in adapters, not idle", async () => {
    state.nonBinding = true; state.idleLiquidity = 0n; state.liquidity = 1_000_000_000_000n;
    const points = (await observeVault({ ...args, review: v2Review, requests: makeRequests([100_000, 1_000_000, 10_000_000, 25_000_000]) })).points;
    expect(points.map(point => point.certification)).toEqual(["exact-complete", "exact-complete", "exact-lower-bound", "exact-lower-bound"]);
    expect(points[2]).toMatchObject({ requestedRawInput: "10000000000000", executedRawInput: "1000000000000", executableUsd: 1_000_000, reason: "erc4626-liquidity-limited", outputs: [{ rawUnits: "1000000000000" }] });
    expect(points[3]).toMatchObject({ requestedRawInput: "25000000000000", executedRawInput: "1000000000000", executableUsd: 1_000_000, reason: "erc4626-liquidity-limited" });
  });
  it("does not transplant an earlier V2 success when redeem fails with the larger holder balance", async () => {
    state.nonBinding = true; state.idleLiquidity = 0n; state.liquidity = 1_000_000_000_000n; state.rejectPartial = true;
    const points = (await observeVault({ ...args, review: v2Review, requests: makeRequests([1_000_000, 10_000_000]) })).points;
    expect(points[0]!.certification).toBe("exact-complete");
    expect(points[1]).toMatchObject({ executedRawInput: "0", executableUsd: 0, certification: "diagnostic", reason: "erc4626-redeem-reverted", outputs: [] });
  });
  it.each([0n, 1n])("keeps all-failing V2 probes diagnostic with zero/dust idle %s", async (idle) => {
    state.nonBinding = true; state.idleLiquidity = idle; state.zeroPreviewAt = idle; state.liquidity = 0n;
    const points = (await observeVault({ ...args, review: v2Review, requests: makeRequests([100_000, 1_000_000]) })).points;
    expect(points.every(point => point.executableUsd === 0 && point.certification === "diagnostic" && point.reason === "erc4626-redeem-reverted")).toBe(true);
  });
  it.each([false, true])("certifies only the transferred instant lower bound when a larger redeem burns (or escrows: %s) shares into a queue", async (escrow) => {
    queued(); state.liquidity = 10_000_000_000n; state.escrow = escrow;
    expect(await firstPoint()).toMatchObject({
      requestedRawInput: "100000000000", executedRawInput: "9375000000", executableUsd: 9_375,
      certification: "exact-lower-bound", reason: "erc4626-liquidity-limited", outputs: [{ rawUnits: "9375000000" }],
      canonicalAttempt: {
        outcome: "accepted-but-unfunded", requestedRawInput: "100000000000", shareBalanceBefore: "100000000000", shareBalanceAfter: "0",
        returnedRawOutput: "0", receivedRawOutput: "0", block: { number: 100, hash: HASH, timestamp: CLOCK },
      },
    });
    state.liquidity = 100_000_000_000n;
    const admitted = await observeRoutes({ circulatingUsd: 1_000_000 });
    expect(admitted.failures).toEqual([]);
    expect(admitted.observations[0]).toMatchObject({
      scoreEligible: true, requestedNotionalUsd: 1_000_000, executableUsd: 93_750, completionRatio: 0.09375,
      executionCertificate: { settlement: { maximumCompletionSec: 0, scope: "executed-input-only" },
        points: [{ certification: "exact-lower-bound", canonicalAttempt: { outcome: "accepted-but-unfunded" } }] },
    });
    state.realizedMismatch = true; state.corruptOnlyFunded = true;
    await expectInconsistent();
  });
  it("never certifies queued share burns when every bounded probe transfers no underlying", async () => {
    queued(); state.liquidity = 0n;
    await expectInconsistent();
    expect(await observeRoutes({ circulatingUsd: 10_000_000 })).toMatchObject({
      observations: [], failures: [{ reason: "erc4626-realized-output-inconsistent" }],
    });
  });
  it("replays the winning receipt for fee minting when the final probes are queued", async () => {
    queued(); state.liquidity = 40_000_000_000n; state.feeShares = 10n;
    expect(await firstPoint()).toMatchObject({
      executedRawInput: "37500000000", executableUsd: 37_500, certification: "exact-lower-bound", outputs: [{ rawUnits: "37500000000" }],
      canonicalAttempt: {
        outcome: "accepted-but-unfunded", requestedRawInput: "100000000000", shareBalanceBefore: "100000000000", shareBalanceAfter: "0",
        totalSupplyBefore: "1000000000000000", totalSupplyAfter: "999900000000010", returnedRawOutput: "0", receivedRawOutput: "0",
      },
    });
  });
  it.each(["burn", "return", "supply", "escrow"])("rejects an inconsistent canonical queue %s receipt before smaller probes", async (fault) => {
    queued(); state.liquidity = 10_000_000_000n;
    if (fault === "escrow") { state.escrow = true; state.feeRecipientDelta = 1n; }
    if (fault === "burn") state.holderBurnMismatch = true;
    if (fault === "return") state.grossReturn = true;
    if (fault === "supply") state.unexplainedSupplyDelta = 1n;
    const result = await observeRoutes({ circulatingUsd: 1_000_000 });
    expect(result.observations).toEqual([]);
    expect(result.failures[0]).toMatchObject({
      reason: "erc4626-realized-output-inconsistent",
      canonicalAttempt: { outcome: "inconsistent-receipt", requestedRawInput: "1000000000000", block: { number: 100, hash: HASH, timestamp: CLOCK } },
    });
  });
  it("rejects a reorganized source and keeps over-budget observations diagnostic", async () => {
    state.reorg = true;
    await expect(observeVault(args)).rejects.toThrow("erc4626-source-reorg");
    state.reorg = false; state.feeBps = 201n;
    expect(await firstPoint()).toMatchObject({ executableUsd: 100_000, executionCostBps: 201, certification: "diagnostic", reason: "erc4626-cost-exceeds-request", outputs: [{ rawUnits: "97990000000" }] });
  });
  it.each([
    [1, 1_000_000], [19_999_999, 1_000_000], [20_000_000, 1_000_000],
    [20_000_001, 1_000_000.05], [210_000_000, 10_500_000], [500_000_001, 25_000_000],
  ])("dispatches an admitted atomic certificate for supply %s at continuous request %s", async (circulatingUsd, expectedRequest) => {
    const envelope = loadPolicy(CLOCK);
    const request = selectV9ExitStressRequest(circulatingUsd, envelope)!;
    expect(request.requestedNotionalUsd).toBe(expectedRequest);
    const result = await observeRoutes({ circulatingUsd, envelope });
    expect(result.failures).toEqual([]);
    const observation = result.observations[0]!;
    expect(observation.routeId).toBe(`execution:${exitExecutionReviewDigest(review)}`);
    expect(observation).toMatchObject({ routeFamily: "protocol-redemption", scoreEligible: true, completionRatio: 1, executionModelId: "erc4626-instant", executionCertificate: { settlement: { maximumCompletionSec: 0 } } });
    expect(resolveV9ExitCapacityAtRequest(observation.capacityCurve!.map(point => ({ ...point, executionCostBps: point.executionCostBps! })), request)?.completionRatio).toBe(1);
    expect(observation.executionCertificate!.points.every(point => point.certification === "exact-complete")).toBe(true);
    expect(observation.executionCertificate!.points).toHaveLength(1);
    expect(observation.executionCertificate!.points[0]!.requestedNotionalUsd).toBe(request.requestedNotionalUsd);
  });
  it("refreshes a stale share quote from pinned gross NAV and a fresh observed underlying price", async () => {
    const envelope = loadPolicy(CLOCK);
    const staleInput = { ...inputReference, observedAtSec: CLOCK - 72 * 3600, unitValueUsd: 1.1, expectedUnitValueUsd: 1.1 };
    const freshOutput = { ...outputReference, unitValueUsd: 0.9999999 };
    const call = { inputReference: staleInput, outputReference: freshOutput, envelope };
    const result = await observeRoutes(call);
    expect(result.failures).toEqual([]);
    const certificate = result.observations[0]!.executionCertificate!;
    expect(certificate.inputReference).toMatchObject({ sourceId: "erc4626-nav:observed-price", observedAtSec: CLOCK, unitValueUsd: 0.999999, expectedUnitValueUsd: 0.999999 });
    expect(certificate.inputReference.sourceGenerationId).not.toBe(staleInput.sourceGenerationId);
    expect(certificate.points[0]!.certification).toBe("exact-complete");
    expect((await observeRoutes({ ...call, outputReference: { ...freshOutput, observedAtSec: CLOCK - 72 * 3600 } })).failures)
      .toContainEqual(expect.objectContaining({ modelId: "erc4626-instant", reason: "execution-price-leg-stale:output", responsibility: "producer-failed" }));
    const changedOutput = await observeRoutes({ ...call, outputReference: { ...freshOutput, sourceGenerationId: "different-output-generation" } });
    expect(changedOutput.observations[0]!.executionCertificate!.inputGenerationId).not.toBe(certificate.inputGenerationId);
  });
  it("withholds a price leg that cannot stay fresh until evaluation and names the binding leg", async () => {
    const envelope = loadPolicy(CLOCK);
    const model = envelope.policy.semantic.exit.executionModels["erc4626-instant"]!;
    const margin = model.priceMaxAgeSec - model.evaluationLagSec!;
    const atMargin = await observeRoutes({
      envelope,
      inputReference: { ...inputReference, observedAtSec: CLOCK - margin },
      outputReference: { ...outputReference, observedAtSec: CLOCK - margin },
    });
    expect(atMargin.failures).toEqual([]);
    expect(atMargin.observations).toHaveLength(1);
    expect(await observeRoutes({ envelope, outputReference: { ...outputReference, observedAtSec: CLOCK - margin - 1 } })).toMatchObject({
      observations: [],
      failures: [{ modelId: "erc4626-instant", reason: "execution-price-leg-stale:output", responsibility: "producer-failed",
        priceLeg: { leg: "output", observedAtSec: CLOCK - margin - 1, capturePriceMaxAgeSec: margin } }],
    });
    const custodianReview = withProducer({
      externalShareToken: {
        address: "0x0000000000000000000000000000000000000012", codeSha256: sha256Hex("0x6000"),
        identitySelector: "0x12345678", primaryRedemptionRouteId: "redemption:fixture-vault:stablecoin-redeem",
        nativeUsdFeed: { address: "0x0000000000000000000000000000000000000013", codeSha256: sha256Hex("0x6000"), maxAgeSec: 3600 },
      },
    });
    expect(await observeRoutes({ envelope, reviews: [custodianReview], inputReference: { ...inputReference, observedAtSec: CLOCK - margin - 1 } })).toMatchObject({
      observations: [],
      failures: [{ modelId: "erc4626-instant", reason: "execution-price-leg-stale:input", responsibility: "producer-failed",
        priceLeg: { leg: "input", observedAtSec: CLOCK - margin - 1, capturePriceMaxAgeSec: margin } }],
    });
    const refreshed = await observeRoutes({ envelope, inputReference: { ...inputReference, observedAtSec: CLOCK - margin - 1 } });
    expect(refreshed.failures).toEqual([]);
    expect(refreshed.observations[0]!.executionCertificate!.inputReference).toMatchObject({ sourceId: "erc4626-nav:observed-price", observedAtSec: CLOCK });
  });
  it("reads the capture margin from the policy rather than a fixed evaluation lag", async () => {
    const policy = structuredClone(loadPolicy(CLOCK).policy);
    policy.semantic.exit.executionModels["erc4626-instant"]!.evaluationLagSec = 0;
    const result = await observeRoutes({
      envelope: loadV9MethodologyPolicy(policy, CLOCK),
      inputReference: { ...inputReference, observedAtSec: CLOCK - 10_801 },
      outputReference: { ...outputReference, observedAtSec: CLOCK - 10_801 },
    });
    expect(result.failures).toEqual([]);
    expect(result.observations).toHaveLength(1);
  });
  it("derives an absent share reference only from reviewed pinned NAV and a fresh underlying price", async () => {
    const cache: StablecoinsCacheLoadOk = {
      kind: "ok", updatedAt: CLOCK - 60,
      payload: { peggedAssets: [
        makeAsset({ id: "fixture-vault", price: null, priceSource: null, priceObservedAt: null }),
        makeAsset({ id: "fixture-underlying", price: 0.99, priceSource: "coingecko", priceObservedAt: CLOCK }),
      ] },
    };
    const call = { circulatingUsd: 10_000_000, stablecoinsCache: cache };
    const result = await observeRoutes(call);
    expect(result.failures).toEqual([]);
    expect(result.observations[0]).toMatchObject({ scoreEligible: true, completionRatio: 1 });
    expect(result.observations[0]!.routeId).toBe(`execution:${exitExecutionReviewDigest(review)}`);
    expect(result.observations[0]!.executionCertificate!.inputReference).toMatchObject({
      assetKey: "fixture-vault", deployment: review.identity.deployment, decimals: 6,
      unitValueUsd: 0.99, expectedUnitValueUsd: 0.99, sourceId: "erc4626-nav:coingecko", observedAtSec: CLOCK,
    });
    const model = loadPolicy(CLOCK).policy.semantic.exit.executionModels["erc4626-instant"]!;
    const capturePriceMaxAgeSec = model.priceMaxAgeSec - (model.evaluationLagSec ?? 0);
    for (const [observedAt, reason] of [
      [CLOCK - 18_001, "execution-price-leg-stale:output"],
      [CLOCK + 1, "execution-price-leg-future:output"],
      [null, "execution-price-reference-unavailable"],
    ] as const) {
      cache.payload.peggedAssets[1]!.priceObservedAt = observedAt;
      expect(await observeRoutes(call)).toMatchObject({
        observations: [], failures: [{ reason, priceLeg: { leg: "output", observedAtSec: observedAt, capturePriceMaxAgeSec, sourceId: "coingecko", sourceGenerationId: `stablecoins:${cache.updatedAt}` } }],
      });
    }
    cache.payload.peggedAssets[1]!.priceObservedAt = CLOCK;
    state.identity = true;
    expect(await observeRoutes(call)).toMatchObject({ observations: [], failures: [{ reason: "erc4626-asset-identity-mismatch" }] });
  });
  it("retains the generation-bound measured receipt across continuous stress-size drift", async () => {
    const envelope = loadPolicy(CLOCK);
    const producerSupply = 210_000_000;
    const certificate = (await observeRoutes({ circulatingUsd: producerSupply, envelope })).observations[0]!.executionCertificate!;
    const admitAt = (circulatingUsd: number, clockSec = CLOCK) => {
      const request = resolveExitExecutionBoundPoint(certificate, selectV9ExitStressRequest(circulatingUsd, envelope))!;
      return admitExitExecutionCertificate({
        certificate, envelope, assetId: "fixture-vault", clockSec, request, reviews: [review],
        inputGenerationId: exitExecutionInputGenerationId("fixture-vault", request, certificate.inputReference),
        observationGenerationId: certificate.observationGenerationId,
      });
    };
    const driftedRequest = selectV9ExitStressRequest(211_000_000, envelope)!;
    expect(driftedRequest.rawSupplyRequestUsd).not.toBe(selectV9ExitStressRequest(producerSupply, envelope)!.rawSupplyRequestUsd);
    expect(admitAt(211_000_000)).toMatchObject({ state: "observed", point: { certification: "exact-complete" } });
    const changedRequest = selectV9ExitStressRequest(200_000_000, envelope)!;
    expect(certificate.points.some(point => point.requestedNotionalUsd === changedRequest.requestedNotionalUsd)).toBe(false);
    expect(admitAt(200_000_000)).toMatchObject({ state: "observed", point: { requestedNotionalUsd: 10_500_000 } });
    expect(admitExitExecutionCertificate({
      certificate, envelope, assetId: "fixture-vault", clockSec: CLOCK, request: changedRequest, reviews: [review],
      inputGenerationId: exitExecutionInputGenerationId("fixture-vault", changedRequest, certificate.inputReference),
      observationGenerationId: certificate.observationGenerationId,
    })).toMatchObject({ state: "unavailable", reason: "execution-generation-mismatch" });
    expect(admitAt(211_000_000, CLOCK + certificate.sourceMaxAgeSec)).toMatchObject({ state: "observed" });
    expect(admitAt(211_000_000, CLOCK + certificate.sourceMaxAgeSec + 1)).toMatchObject({ state: "unavailable", reason: "execution-source-stale" });
  });
  it("re-admits the original measured receipt at compilation and scores its lower bound against current stress", async () => {
    const envelope = loadPolicy(CLOCK);
    const observation = (await observeRoutes({ envelope })).observations[0]!;
    const certificate = observation.executionCertificate!;
    const compileAt = (circulatingUsd: number, clockSec = CLOCK) => compileObservedRoute(observation, {
      circulatingUsd, clockSec, updatedAtSec: CLOCK, redemptionMaxAgeSec: certificate.sourceMaxAgeSec + 1,
      withChainSupply: true, withDynamicProfile: true,
    });
    const { route } = compileAt(211_000_000);
    expect(route).toMatchObject({ scoreEligible: true, coverageClass: "exact-complete", status: { observationState: "known" } });
    const evaluateAt = (circulatingUsd: number, clockSec = CLOCK) => evaluateV9Exit({
      assetId: "fixture-vault", clockSec, circulatingUsd, routes: [projectV9ExitEvaluationRoute(route)],
    }, envelope);
    expect(evaluateAt(212_000_000).routes[0]!.included).toBe(true);
    expect(evaluateAt(200_000_000).routes[0]).toMatchObject({ included: true, capacityPoint: { requestedNotionalUsd: 10_000_000, executableUsd: 10_000_000, completionRatio: 1 } });
    expect(evaluateAt(212_000_000).routes[0]!.capacityPoint).toMatchObject({ requestedNotionalUsd: 10_600_000, executableUsd: 10_500_000 });
    expect(compileAt(200_000_000).route).toMatchObject({ scoreEligible: true, status: { observationState: "known" } });
    expect(evaluateAt(212_000_000, CLOCK + certificate.sourceMaxAgeSec + 1).routes[0]!.included).toBe(false);

    const expectRejected = ({ route: rejected, asset }: ReturnType<typeof compileAt>, code: string) => {
      expect(rejected).toMatchObject({ scoreEligible: false, status: { observationState: "unsupported" } });
      expect(asset.evidence.find(({ evidenceId }) => rejected.status.evidenceRefIds.includes(evidenceId)))
        .toMatchObject({ disposition: "rejected", rejection: { code } });
    };
    expectRejected(compileAt(211_000_000, CLOCK + certificate.sourceMaxAgeSec + 1), "execution-source-stale");

    certificate.points[0]!.outputs[0]!.observedAtSec = CLOCK - certificate.priceMaxAgeSec - 1;
    const priceStale = compileAt(211_000_000);
    expectRejected(priceStale, "execution-price-stale");
    expect(evaluateV9Exit({ assetId: "fixture-vault", clockSec: CLOCK, circulatingUsd: 211_000_000, routes: [priceStale.projected] }, envelope).routes[0]!.included).toBe(false);
  });
  it.each(["steakusdg-steakhouse", "krusdc-keyrock", "steakeurcv-steakhouse", "susdc-spark-v1"])("keeps %s scheduled baseline capacity unquantified without an execution receipt", async (assetId) => {
    const config = getRedemptionBackstopConfig(assetId)!;
    expect(RedemptionBackstopConfigSchema.safeParse(config).success).toBe(true);
    const db = { prepare() { throw new Error("unquantified baseline must not read an invented capacity"); } } as unknown as D1Database;
    const capacity = await resolveRedemptionCapacity(db, assetId, config.capacityModel, 1_000_000_000, CLOCK);
    expect(resolveCapacityBasis(config.routeFamily, config.capacityModel, capacity.capacityConfidence)).toBeUndefined();
    expect(capacity).toMatchObject({
      immediateCapacityUsd: null, immediateCapacityRatio: null, scoringCapacityUsd: null, scoringCapacityRatio: null,
      eventualCapacityUsd: null, eventualCapacityRatio: null, resolutionState: "missing-capacity",
      capacityProfile: { immediateUsd: null, eventualUsd: null, scoringUsd: null, scoringHorizon: "unknown" },
    });
  });
  it("keeps legacy Spark's measured USDC endpoint distinct from its alternate sUSDS exit", () => {
    expect(validateRedemptionOutputIdentity("susdc-spark-v1", { kind: "tracked-stablecoin", assetKeys: ["usdc-circle"], trackedAssetIds: ["usdc-circle"] })).toEqual([]);
    expect(validateRedemptionOutputIdentity("susdc-spark-v1", { kind: "tracked-stablecoin", assetKeys: ["susds-sky"], trackedAssetIds: ["susds-sky"] })).toContainEqual({ code: "output-identity-mismatch" });
  });
  it("uses observed prices or independently pinned NAV without admitting a nominal underlying reference", async () => {
    const cache: StablecoinsCacheLoadOk = {
      kind: "ok", updatedAt: CLOCK - 60,
      payload: { peggedAssets: [
        makeAsset({ id: "fixture-vault", price: 1, priceSource: "coingecko", priceObservedAt: CLOCK }),
        makeAsset({ id: "fixture-underlying", price: 1, priceSource: "coingecko", priceObservedAt: CLOCK }),
      ] },
    };
    const db = { prepare() { throw new Error("preloaded cache must not trigger another read"); } } as unknown as D1Database;
    const call = { db, stablecoinsCache: cache };
    const admitted = await observeRoutes(call);
    expect(admitted.failures).toEqual([]);
    expect(admitted.observations[0]).toMatchObject({ scoreEligible: true, completionRatio: 1 });
    expect(admitted.observations[0]!.executionCertificate!.inputReference.sourceGenerationId).toBe(`stablecoins:${CLOCK - 60}`);
    cache.payload.peggedAssets[0]!.priceSource = "protocol-par";
    const fromNav = await observeRoutes(call);
    expect(fromNav.failures).toEqual([]);
    expect(fromNav.observations[0]!.executionCertificate!.inputReference.sourceId).toBe("erc4626-nav:coingecko");
    cache.payload.peggedAssets[1]!.priceSource = "protocol-par";
    expect((await observeRoutes(call)).failures).toContainEqual(expect.objectContaining({
      modelId: "erc4626-instant", reason: "execution-price-reference-unavailable", responsibility: "producer-failed",
      priceLeg: expect.objectContaining({ leg: "output", observedAtSec: CLOCK }),
    }));
  });
  it("admits svZCHF against CHF and withholds missing or stale references", async () => {
    const call = makeFxEnv(CLOCK, CLOCK - 90, { chf: true, underlyingPrice: 1.14, fxRate: 1.2 });
    const result = await observeReviewed(call);
    expect(result.failures).toEqual([]);
    const obs = result.observations[0]!;
    expect(obs.executionCertificate!.points[0]!.outputs[0]).toMatchObject({
      sourceId: "coingecko+fx-rates:peggedCHF", expectedUnitValueUsd: 1.2, observedAtSec: CLOCK - 90,
    });
    const { evaluated, projected } = compileObservedRoute(obs);
    expect(evaluated.routes[0]?.included).toBe(true);
    expect(projected.outputValueRetention).toBeCloseTo(0.95);
    obs.executionCertificate!.points[0]!.outputs[0]!.sourceId = "coingecko";
    expect(compileObservedRoute(obs).evaluated.routes[0]?.included).toBe(false);
    for (const fxRateState of [null, makeFxEnv(CLOCK, CLOCK - 86400, { chf: true }).fxRateState]) {
      expect((await observeReviewed({ ...call, fxRateState })).observations).toEqual([]);
    }
  });

  it("admits a full in-kind EUR vault receipt at a 3% market premium to a closed-session fixing", async () => {
    const clockSec = Date.parse("2026-10-04T12:00:00Z") / 1000;
    vi.setSystemTime(clockSec * 1000);
    state.blockTimestamp = clockSec;
    const db = { prepare() { throw new Error("preloaded price and FX state must not read D1"); } } as unknown as D1Database;
    const call = makeFxEnv(clockSec, clockSec - 30, {
      tokenQuoteSec: clockSec, vaultPrice: 1.2, vaultPriceObservedAt: clockSec - 86_400,
      underlyingPrice: 1.236, fxRate: 1.2, cacheAgeSec: 60, db,
    });
    const result = await observeReviewed(call);
    expect(result.failures).toEqual([]);
    expect(result.observations[0]).toMatchObject({ scoreEligible: true, completionRatio: 1, executionCostBps: 0, allInCostBps: 0 });
    expect(result.observations[0]!.executionCertificate!.points[0]!.outputs[0]).toMatchObject({
      unitValueUsd: 1.236, expectedUnitValueUsd: 1.2, sourceId: "coingecko+fx-rates:peggedEUR", observedAtSec: clockSec - 30,
    });
    const certificate = structuredClone(result.observations[0]!.executionCertificate!);
    const verify = () => admitExitExecutionCertificate({
      certificate, envelope: loadPolicy(clockSec), assetId: "fixture-vault",
      clockSec, inputGenerationId: certificate.inputGenerationId,
      observationGenerationId: certificate.observationGenerationId, request: certificate.points[0]!, reviews: [review],
    });
    expect(verify()).toMatchObject({ state: "observed" });
    certificate.reviewDigest = exitExecutionReviewDigest(review);
    expect(verify()).toMatchObject({ state: "unavailable", reason: "execution-cost-understated" });
    expect((await observeReviewed({ ...call, fxRateState: null })).failures)
      .toContainEqual(expect.objectContaining({ reason: "execution-price-reference-unavailable" }));
    call.stablecoinsCache.payload.fxReferenceObservations = {};
    const missingAdmission = await observeReviewed(call);
    expect(missingAdmission.observations[0]).toMatchObject({ scoreEligible: true, outputUnitValueUsd: 1.236 });
    expect(missingAdmission.observations[0]?.outputExpectedUnitValueUsd).toBeUndefined();
    call.stablecoinsCache.payload.peggedAssets[1]!.priceSource = "protocol-par";
    expect((await observeReviewed(call)).failures)
      .toContainEqual(expect.objectContaining({ modelId: "erc4626-instant", reason: "execution-price-reference-unavailable", responsibility: "producer-failed" }));
  });

  it.each(["admitted", "empty", "aliased", "stripped", "CHF"] as const)("keeps FX payout retention separate from execution cost (%s)", async (mode) => {
    const model = mode === "CHF" ? chfReview : review;
    const payout = makeAsset({ id: model.identity.outputAssetKeys[0]!, pegType: mode === "CHF" ? "peggedCHF" : "peggedEUR", price: 0.99, priceSource: "coingecko", priceObservedAt: CLOCK });
    if (mode !== "empty") Object.assign(payout, { currentPeg: {
      pegReference: { valueUsd: 1.1, source: "fx", contributorCount: 1, asOf: CLOCK - 30 },
      referenceAdmission: { status: "admitted", reason: "live-reference", kind: "fx", source: "openExchangeRates",
        cadence: "intraday", referenceObservedAtSec: CLOCK - 30, quoteObservedAtSec: CLOCK,
        decisionAtSec: CLOCK, budgetSec: 21_600, sessionOpenedAtSec: null, generation: "fx-fixture", policyVersion: 1 },
    } });
    const produced = await observeRoutes({
      assetId: model.identity.assetId, reviews: [model],
      stablecoinsCache: {
        kind: "ok", updatedAt: CLOCK,
        ...(mode === "aliased" ? { missingPriceObservedAtIds: new Set([payout.id]) } : {}),
        payload: { peggedAssets: [payout], ...(mode === "empty" ? { fxReferenceObservations: {} } : {}) },
      },
    });
    expect(produced.failures).toEqual([]);
    const observation = produced.observations[0]!;
    expect(observation).toMatchObject({ executionCostBps: 0, completionRatio: 1 });
    expect(observation.outputExpectedUnitValueUsd).toBe(mode === "admitted" || mode === "stripped" ? 1.1 : undefined);
    if (mode === "stripped") {
      delete observation.outputUnitValueUsd;
      delete observation.outputExpectedUnitValueUsd;
      delete observation.outputUnitValueSourceId;
      delete observation.outputUnitValueObservedAt;
    }
    const hasBasis = mode === "admitted" || mode === "CHF";
    const certificate = ExitExecutionCertificateSchema.parse(JSON.parse(JSON.stringify(observation.executionCertificate)));
    const previousReviewDigest = exitExecutionReviewDigest(model);
    expect(certificate.reviewDigest).not.toBe(previousReviewDigest);
    expect(observation.routeId).toBe(`execution:${previousReviewDigest}`);
    const { asset, route, projected, evaluated } = compileObservedRoute(observation);
    expect(projected.outputResolved).toBe(hasBasis);
    if (hasBasis) expect(projected.outputValueRetention).toBeCloseTo(0.9);
    else {
      expect(route.output).toMatchObject({ kind: "tracked-stablecoin", valuation: null });
      expect(asset.gaps).toContainEqual(expect.objectContaining({ reasonCode: "unresolved-exit-output" }));
    }
    expect(evaluated.routes[0]?.included).toBe(hasBasis);
    const held = { ...observation, executionCertificate: { ...certificate, sourceMaxAgeSec: 46_800 } };
    expect(compileObservedRoute(held, { clockSec: CLOCK + 46_800 }).evaluated.routes[0]?.included).toBe(hasBasis);
  });

  it("applies FX-closure freshness across capture, compile, output valuation and exit evaluation for EUR FX legs", async () => {
    const parseSec = (iso: string) => Date.parse(iso) / 1000;
    const setClock = (sec: number) => { state.blockTimestamp = sec; vi.setSystemTime(sec * 1000); };
    const expectStale = async (env: ReturnType<typeof makeFxEnv>, priceLeg: object = { capturePriceMaxAgeSec: 10_800 }) =>
      expect((await observeReviewed(env)).failures)
        .toContainEqual(expect.objectContaining({ reason: "execution-price-leg-stale:output", priceLeg: expect.objectContaining(priceLeg) }));
    const expectRoute = ({ route, evaluated }: ReturnType<typeof compileObservedRoute>, scoreEligible: boolean) => {
      expect(route).toMatchObject(scoreEligible
        ? { scoreEligible, status: { observationState: "known" }, output: { status: { observationState: "known" }, valuation: { freshness: { state: "current", maxAgeSec: 21_600 } } } }
        : { scoreEligible, status: { observationState: "unsupported" } });
      expect(evaluated.routes[0]?.included).toBe(scoreEligible);
    };
    const captureSec = parseSec("2026-10-03T08:14:00Z");
    const fxPrintSec = parseSec("2026-10-03T07:04:00Z");
    const evalSec = parseSec("2026-10-03T12:16:00Z");
    setClock(captureSec);
    expect((await observeReviewed(makeFxEnv(captureSec, captureSec - 11_400))).failures).toEqual([]);
    await expectStale(makeFxEnv(captureSec, captureSec - 14_401), { capturePriceMaxAgeSec: 14_400 });
    await expectStale(makeFxEnv(captureSec, captureSec - 60, { tokenQuoteSec: captureSec - 11_400 }), { capturePriceMaxAgeSec: 10_800, sourceId: "coingecko" });

    const earlyClosureSec = parseSec("2026-10-03T00:00:00Z");
    setClock(earlyClosureSec);
    await expectStale(makeFxEnv(earlyClosureSec, parseSec("2026-10-02T20:50:00Z")));
    const weekdaySec = parseSec("2026-10-06T08:14:00Z");
    setClock(weekdaySec);
    await expectStale(makeFxEnv(weekdaySec, weekdaySec - 11_400));

    setClock(captureSec);
    const produced = await observeReviewed(makeFxEnv(captureSec, fxPrintSec));
    expect(produced.failures).toEqual([]);
    const evalEur = (obs: (typeof produced.observations)[number], atSec: number, updatedAtSec = captureSec) =>
      compileObservedRoute(obs, { clockSec: atSec, updatedAtSec, generationId: "redemption:fixture-eur-closure", redemptionMaxAgeSec: 21_600 });

    expectRoute(evalEur(produced.observations[0]!, evalSec), true);

    const graceCaptureSec = parseSec("2026-10-04T20:18:54Z");
    setClock(graceCaptureSec);
    const graceObs = (await observeReviewed(makeFxEnv(graceCaptureSec, parseSec("2026-10-04T19:05:27Z")))).observations[0]!;
    expectRoute(evalEur(graceObs, parseSec("2026-10-05T00:17:44Z"), graceCaptureSec), true);

    const lateClosureCaptureSec = parseSec("2026-10-04T20:59:59Z");
    setClock(lateClosureCaptureSec);
    const lateClosureObs = (await observeReviewed(makeFxEnv(lateClosureCaptureSec, parseSec("2026-10-04T20:00:00Z")))).observations[0]!;
    expectRoute(evalEur(lateClosureObs, parseSec("2026-10-05T01:00:01Z"), lateClosureCaptureSec), false);

    const postReopenCaptureSec = parseSec("2026-10-04T21:15:00Z");
    setClock(postReopenCaptureSec);
    await expectStale(makeFxEnv(postReopenCaptureSec, postReopenCaptureSec - 11_400));
    const postReopenObs = (await observeReviewed(makeFxEnv(postReopenCaptureSec, parseSec("2026-10-04T21:05:00Z")))).observations[0]!;
    expectRoute(evalEur(postReopenObs, parseSec("2026-10-05T02:05:01Z"), postReopenCaptureSec), false);
  });
});
