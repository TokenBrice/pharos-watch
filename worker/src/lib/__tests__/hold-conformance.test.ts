import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExitExecutionModelReview, ExitRouteObservation } from "@shared/types/exit-route";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { deriveLenderBookObservationIdentity, lenderBookAdmissionReason } from "@shared/lib/safety-score-v9/lender-book-registry";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeDexRouteHoldFixture } from "../../cron/__tests__/dex-liquidity-persistence.test-support";
import { selectStillFreshDexRouteSetHold } from "../../cron/dex-liquidity/persistence";
import type { PeggedAsset } from "../../cron/sync-stablecoins/enrich-prices-shared";
import { mergeSupplementalLastKnownGood } from "../../cron/sync-stablecoins/supply-restore";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import type * as VaultModule from "../exit-execution/erc4626-instant";
import { Erc4626ProviderReadError } from "../exit-execution/erc4626-instant";
import { observeReviewedExitExecutionRoutes } from "../exit-execution/runtime";
import { finalizeReserveSyncSuccess } from "../live-reserves/store-write";

const vault = vi.hoisted(() => ({ read: (_args: VaultArgs): unknown => null }));
type VaultArgs = Parameters<typeof VaultModule.observeErc4626InstantExit>[0];
vi.mock("../exit-execution/erc4626-instant", async (importOriginal) => ({
  ...(await importOriginal<typeof VaultModule>()), observeErc4626InstantExit: async (args: VaultArgs) => vault.read(args),
}));

/** What this run read, from no answer at all to a stock that is really gone. */
type Reading = "no answer" | "partial" | "contradictory" | "worse terms" | "withdrawn";
/** `held` republishes the prior reading, `current` publishes this run's own, `none` publishes neither. */
type Outcome = { row: "held" | "current" | "none"; clock?: number | null; next?: unknown };
interface Hold { limitSec: number; seed: unknown; run(prior: unknown, reading: Reading, nowSec: number): Outcome | Promise<Outcome> }

const T = 1_795_000_000;
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`, word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const VAULT = address(1), TOKEN = address(2);
const leg = (assetKey: string, contract: string, observedAtSec: number, unitValueUsd = 1) => ({ assetKey, deployment: `ethereum:${contract}`, rawUnits: "0", decimals: 6,
  unitValueUsd, expectedUnitValueUsd: unitValueUsd, sourceId: "observed-price", sourceGenerationId: "fixture", observedAtSec });
const review = {
  modelId: "erc4626-instant", holder: "any-holder", reviewedAt: "2026-10-01T00:00:00.000Z", expiresAt: "2027-10-01T00:00:00.000Z",
  identity: { assetId: "fixture-vault", deployment: `ethereum:${VAULT}`, endpoint: `ethereum:${VAULT}`, outputAssetKeys: ["fixture-underlying"], implementationIdentity: "fixture" },
  producer: { kind: "erc4626-instant", chain: "ethereum", contract: VAULT, outputToken: TOKEN, inputDecimals: 6, outputDecimals: 6 },
} as unknown as ExitExecutionModelReview;
const paid = (share: bigint, nowSec: number) => ({ requests, inputReference, outputReference }: VaultArgs) => {
  const { requestedNotionalUsd, maxCostBps } = requests[0]!, raw = BigInt(requestedNotionalUsd * 1e6), executed = raw * share;
  return { inputReference, source: { kind: "block", number: 1, hash: "0x1", timestamp: nowSec, complete: true, truncated: false }, points: [{
    requestedNotionalUsd, maxCostBps, requestedRawInput: String(raw), executedRawInput: String(executed), executableUsd: share ? requestedNotionalUsd : 0, executionCostBps: 50, allInCostBps: 50,
    fees: [{ kind: "vault-withdrawal-haircut", rawUnits: String(executed / 200n), assetKey: "fixture-underlying" }], outputs: [{ ...outputReference, rawUnits: String(executed - executed / 200n) }],
    ...(share ? { certification: "exact-complete", reason: null } : { certification: "diagnostic", reason: "erc4626-liquidity" }),
  }] };
};
const unanswered = (seen: object = {}) => () => { throw Object.assign(new Erc4626ProviderReadError("erc4626-read-unavailable", "no-answer"), seen); };
async function readVault(previous: readonly ExitRouteObservation[] | null, nowSec: number, read: typeof vault.read, payoutUsd = 1) {
  vi.setSystemTime(nowSec * 1000);
  vault.read = read;
  return (await observeReviewedExitExecutionRoutes({ assetId: "fixture-vault", circulatingUsd: 210_000_000, clockSec: nowSec, reviews: [review],
    inputReference: leg("fixture-vault", VAULT, nowSec), outputReference: leg("fixture-underlying", TOKEN, nowSec, payoutUsd),
    loadPreviousRoutes: async () => previous })).observations;
}

const dex = makeDexRouteHoldFixture(), dexVal = { stablecoinId: "usdt-tether", rejectedAssetIds: new Set<string>(), upstreamReadFailures: ["curve-api:ethereum"] };
const routeSet = (routes: unknown) => JSON.stringify({ exitRouteAdmissionPolicyVersion: 1, exitRouteObservations: routes, exitRouteObservationCoverage: dex.coverage });
const deep = { ...dex.previousObservation, observedAt: T };

const BOOK = "kpkusdcprime-kpk", bookMeta = ACTIVE_META_BY_ID.get(BOOK)!;
const book = (acquiredAtSec: number, body: object) => {
  const value = { schemaVersion: 1, assetId: BOOK, acquiredAtSec, maxAgeSec: 28_800, ...body };
  return { ...value, ...deriveLenderBookObservationIdentity(value as never) };
};
const idleBook = (at: number, assets = "1000") => book(at, { status: "ok", censusScope: "complete-nav-accounted-current-book", deployments: [{
  chain: "ethereum", vault: bookMeta.contracts!.find(({ chain }) => chain === "ethereum")!.address.toLowerCase(), kind: "vault-v2",
  pin: { chain: "ethereum", number: 1, hash: word(1), timestampSec: at, finality: "finalized" }, loanToken: TOKEN, loanDecimals: 6,
  totalAssetsRaw: assets, totalSupplyRaw: "1000", idleAssetsRaw: assets, reconciledAssetsRaw: assets, reconciliationResidualRaw: "0",
  codeHashes: {}, selectorsRead: [], markets: [] }] });

const XAUT = "xaut-tether";
const gold = (patch: Partial<PeggedAsset>) => ({ ...makeAsset({ id: XAUT, symbol: "XAUT" }), price: null, chainCirculating: {}, supplySource: "onchain-circulating-supply", ...patch }) as PeggedAsset;

const HOLDS: Record<string, Hold> = {
  vault: {
    limitSec: 46_800, seed: null,
    async run(prior, reading, nowSec) {
      const rows = await readVault(prior as ExitRouteObservation[] | null, nowSec, {
        "no answer": unanswered(), partial: unanswered({ signs: { leastRate: { assets: 1n, shares: 1n } } }),
        contradictory: unanswered({ issuedShares: 1n }), "worse terms": unanswered(), withdrawn: paid(0n, nowSec),
      }[reading], reading === "worse terms" ? 0.984 : 1);
      const certificate = rows[0]?.executionCertificate;
      return { row: !certificate ? "none" : certificate.sourceMaxAgeSec === 46_800 ? "held" : "current", clock: certificate?.source.timestamp, next: rows };
    },
  },
  "DEX route set": {
    limitSec: 3_600, seed: routeSet([deep]),
    run(prior, reading, nowSec) {
      const thin = dex.observation(reading === "worse terms" ? deep.routeId : "thin", 1_000, nowSec);
      const poolReasons = new Map(reading === "contradictory" ? [[canonicalExitRouteScopedKey("Ethereum", deep.routeId), "token-reference-price-mismatch"]] : []);
      const held = selectStillFreshDexRouteSetHold({ ...dex.candidate, exitRouteObservations: [thin],
        ...(reading === "partial" ? { effectiveDepth: { coverage: "partial", amountUsd: 1, pausedPoolCount: 0, unknownPoolCount: 1 } } : {}),
      } as typeof dex.candidate, prior as string | null, nowSec, undefined, { ...dexVal, poolReasons, upstreamReadFailures: reading === "no answer" ? dexVal.upstreamReadFailures : [] });
      return { row: held ? "held" : "current", clock: held?.observations[0]!.observedAt ?? nowSec, next: held && routeSet(held.observations) };
    },
  },
  "lender book": {
    limitSec: 28_800, seed: JSON.stringify({ lenderBookObservation: idleBook(T) }),
    async run(prior, reading, nowSec) {
      const incoming = reading === "worse terms" ? idleBook(nowSec, "1") : book(nowSec, { status: "unavailable", failedDeploymentKey: null, deployments: null,
        reason: { "no answer": "rpc-unavailable", partial: "incomplete-census", contradictory: "unreconciled", withdrawn: "zero-nav" }[reading] });
      const db = mockD1([{ match: "SELECT metadata, config_fingerprint", rows: [{ metadata: prior, config_fingerprint: "fp" }] },
        ...["INSERT", "UPDATE"].map((match) => ({ match, rows: [], runMeta: { changes: 1 } }))]);
      const row = { stablecoinId: BOOK, attemptId: "a", configFingerprint: "fp", warningCount: 0, warnings: [], metadata: { lenderBookObservation: incoming } };
      await finalizeReserveSyncSuccess(db, { ...row, slices: bookMeta.reserves!, fetchedAt: nowSec, source: "x" } as never,
        { ...row, adapterKey: "x", breakerKey: "x", lastAttemptedAt: nowSec, lastSuccessAt: nowSec, lastStatus: "ok", lastError: null, lastAttemptId: "a" } as never, Infinity);
      const next = String(db.getHistory().find(({ sql }) => sql.includes("INSERT INTO reserve_composition ("))!.binds[5]);
      const { lenderBookObservation: stored, lenderBookLatestAttemptFailure: failure } = JSON.parse(next);
      expect(failure?.reason).toBe(failure && (incoming as { reason?: string }).reason);
      const adm = lenderBookAdmissionReason(stored, BOOK, nowSec, V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook);
      if (failure) expect([stored.acquiredAtSec, adm]).toEqual([T, nowSec - T > 28_800 ? "stale" : null]);
      return { row: failure && adm === null ? "held" : !failure && stored.status === "ok" ? "current" : "none", clock: stored.acquiredAtSec, next };
    },
  },
  "supplemental supply": {
    limitSec: SUPPLEMENTAL_RESTORE_MAX_AGE_SEC, seed: gold({ circulating: { peggedGOLD: 100 }, supplyObservedAt: T }),
    run(prior, reading, nowSec) {
      const current = gold({ supplyObservedAt: nowSec, circulating: {
        "no answer": {}, partial: { peggedGOLD: 0, peggedUSD: -1 }, contradictory: { peggedGOLD: Number.NaN }, "worse terms": { peggedGOLD: 1 }, withdrawn: { peggedGOLD: 0 },
      }[reading] as PeggedAsset["circulating"] });
      const { assets: [row] } = mergeSupplementalLastKnownGood([current], new Map(prior ? [[XAUT, prior as PeggedAsset]] : []), new Set(), nowSec);
      return { row: row!.supplyRestored ? "held" : ["worse terms", "withdrawn"].includes(reading) ? "current" : "none", clock: row!.supplyObservedAt, next: row };
    },
  },
};

describe("last-good-reading holds", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    HOLDS.vault!.seed = await readVault(null, T, paid(1n, T));
  });
  afterEach(() => vi.useRealTimers());

  // Marked cells are today's behaviour, not a goal: a lender book still stands in for an unreconciled or emptied vault.
  it.each<[string, Record<Reading, Outcome["row"]>]>([
    ["vault", { "no answer": "held", partial: "held", contradictory: "none", "worse terms": "none", withdrawn: "current" }],
    ["DEX route set", { "no answer": "held", partial: "current", contradictory: "current", "worse terms": "current", withdrawn: "current" }],
    ["lender book", { "no answer": "held", partial: "held", contradictory: "held" /* marked */, "worse terms": "current", withdrawn: "held" /* marked */ }],
    ["supplemental supply", { "no answer": "held", partial: "held", contradictory: "held", "worse terms": "current", withdrawn: "current" }],
  ])("%s tells the readings apart and keeps the original clock", async (name, expected) => {
    const { run, seed } = HOLDS[name]!;
    for (const [reading, row] of Object.entries(expected) as [Reading, Outcome["row"]][]) {
      const outcome = await run(seed, reading, T + 60);
      expect([reading, outcome.row]).toEqual([reading, row]);
      if (row === "held") expect(outcome.clock).toBe(T);
      if (row === "current") expect(outcome.clock).toBe(T + 60);
    }
  });

  it.each(Object.keys(HOLDS))("%s expires from its first reading however often it is held, and never without one", async (name) => {
    const { run, seed, limitSec } = HOLDS[name]!;
    const once = await run(seed, "no answer", T + limitSec / 2), twice = await run(once.next, "no answer", T + limitSec);
    expect([once, twice].map(({ row, clock }) => [row, clock])).toEqual([["held", T], ["held", T]]);
    for (const prior of [twice.next, seed]) expect((await run(prior, "no answer", T + limitSec + 1)).row).not.toBe("held");
    expect((await run(null, "no answer", T + 60)).row).not.toBe("held");
  });

  it("ages a held route set by its oldest carried route", () => {
    const held = (at: number, now: number) => selectStillFreshDexRouteSetHold(
      dex.candidate, routeSet([deep, dex.observation("companion", 200_000, at)]), now, undefined, dexVal,
    )?.observations.map(({ observedAt }) => observedAt);
    expect([held(T - 3_600, T + 60), held(T - 1_800, T + 60), held(T - 1_800, T + 1_801)]).toEqual([undefined, [T, T - 1_800], undefined]);
  });
});
