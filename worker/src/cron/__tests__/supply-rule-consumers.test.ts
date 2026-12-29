import { describe, expect, it } from "vitest";
import * as probe from "@shared/lib/onchain-supply-probe";
import { ACTIVE_STABLECOINS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { StablecoinMeta as Meta } from "@shared/types/stablecoin-meta-schemas";
import { safetyScoreV9ChainAllocation } from "../../lib/safety-score-v9/supply-attribution";
import { snapshotChainSupply } from "../snapshot-chain-supply";
import { mergeSupplementalLastKnownGood, restorePreferredNativeSupply } from "../sync-stablecoins/supply-restore";

const RULES: Record<string, (meta: Meta) => unknown> = {
  plan: ({ id }) => probe.REVIEWED_ONCHAIN_SUPPLY_PLANS[id], hold: ({ id }) => probe.getOnchainSupplyHoldReason(id), mcap: probe.prefersOnChainSupplyMcap,
  clock: ({ id }) => probe.requiresOnchainSupplyStateClock(id), rate: ({ id }) => probe.shareRateQuoteChain(id), shares: probe.isPinnedNativeSharesWorkflow,
  native: probe.requiresCanonicalNativeSupply, original: probe.requiresOriginalSupplyObservedAt, bucket: probe.getStrictCanonicalNativePegBucket,
  out: ({ id }) => probe.leavesOutReviewedStock(id), fiat: probe.prefersReviewedNativeFiatSupply, missing: ({ id }) => probe.reviewedMissingLegs(id).length,
  canonical: ({ id }) => probe.CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[id], escrow: ({ id }) => probe.CURATED_AGGREGATE_ESCROW_RESIDUALS[id],
  kinesis: ({ id }) => probe.isKinesisWrapperSupplyId(id), zephyr: ({ id }) => probe.isZephyrScannerSupplyId(id),
};
/**
 * Every combination of supply rules among active coins, one coin that has it, and what its consumers do:
 * intake carry of a total, circulating, provider and unmarked total packet; the preferred-read carry of a total and
 * circulating packet; daily history without a supply clock (`stale`); scoring once every chain row is lost (`unlocated`).
 * Two rows record gaps, not goals: intake still carries a gross total for `out` plans, and history dates an unclocked JLTXX.
 */
const SIGNATURES: [rules: string, id: string, consumers: string][] = [
  ["plan", "ftusd-flying-tulip", "YYYY unlocated"],
  ["plan mcap clock native original fiat", "susdc-spark-v1", "YY-- YY stale unlocated"],
  ["plan mcap clock native original fiat", "buidl-blackrock", "YY-Y YY stale unlocated"],
  ["plan canonical", "sdai-sky", "YYYY unlocated"],
  ["plan mcap native fiat", "usyc-hashnote", "YY-Y YY unlocated"],
  ["plan mcap clock native original out fiat", "eurc-circle", "YY-Y -Y stale unlocated"],
  ["plan mcap clock native original fiat canonical escrow", "m-m0", "YY-- YY stale unlocated"],
  ["plan canonical escrow", "susde-ethena", "YYYY unlocated"],
  ["plan mcap clock native original fiat canonical", "cusd-cap", "YY-- YY stale unlocated"],
  ["plan missing", "frxusd-frax", "-YY- unlocated"],
  ["plan rate", "susdt-spark", "YYYY unlocated"],
  ["plan mcap clock native original bucket fiat", "wtgxx-wisdomtree", "Y--Y Y- stale unlocated"],
  ["plan mcap clock native original out fiat canonical", "meusd-mezo", "YY-- -Y stale unlocated"],
  ["plan mcap clock kinesis", "kau-kinesis", "-YY- stale"],
  ["plan zephyr", "zsd-zephyr-protocol", "----"],
  ["plan clock canonical escrow", "susds-sky", "YYYY stale unlocated"],
  ["plan shares native original bucket", "jltxx-jpmorgan", "Y--Y Y-"],
  ["plan hold mcap native fiat", "sfrax-frax", "---- --"],
  ["plan mcap native fiat canonical", "usd3-3jane", "YY-Y YY unlocated"],
  ["hold", "sbold-k3-capital", "----"],
  ["plan clock", "paxg-paxos", "YYYY stale unlocated"],
  ["plan mcap clock native original canonical", "gldy-streamex", "YY-- YY stale unlocated"],
  ["plan mcap clock native original out", "xaum-matrixdock", "YY-- -Y stale unlocated"],
  ["plan mcap clock native original out canonical", "ggbr-goldfish-gold", "YY-- -Y stale unlocated"],
  ["plan mcap native canonical", "gldt-gold-dao", "YY-Y YY unlocated"],
];

describe("supply rule signatures and their consumers", () => {
  const NOW = 1_795_000_000;
  const metaOf = (id: string) => TRACKED_META_BY_ID.get(id)!;
  const packet = (id: string, patch: object = {}) => {
    const chains = new Set((probe.selectCuratedAggregateOnchainSupplyProbeContracts(metaOf(id)) ?? (metaOf(id).contracts ?? []).map((contract) => ({ contract }))).map(({ contract }) => contract.chain));
    const residual = probe.CURATED_AGGREGATE_ESCROW_RESIDUALS[id]?.unattributedChainLabel;
    const chainCirculating = { ...Object.fromEntries([...chains].map((chainId) => [CHAIN_META[chainId]!.name, { chainId, current: 100 }])), ...(residual ? { [residual]: { current: 100 } } : {}) };
    const total = 100 * Object.keys(chainCirculating).length;
    return { id, name: id, symbol: id, pegType: "peggedUSD", price: null, priceSource: "missing", chains: [], chainCirculating, supplySource: "onchain-total-supply",
      circulating: { [probe.getStrictCanonicalNativePegBucket({ id }) ?? "peggedUSD"]: total }, circulatingNative: total, valuationPriceUsd: 1,
      supplyObservedAt: NOW - 60, supplyObservedAtKind: "pinned-state", ...patch } as unknown as Parameters<typeof restorePreferredNativeSupply>[0];
  };
  const yes = (value: unknown) => value ? "Y" : "-";

  it("covers every rule combination in the registry", () => {
    const signature = (meta: Meta) => Object.keys(RULES).filter((rule) => RULES[rule]!(meta)).join(" ");
    expect(SIGNATURES.map(([, id]) => signature(metaOf(id)))).toEqual(SIGNATURES.map(([rules]) => rules));
    const known = new Set(SIGNATURES.map(([rules]) => rules));
    expect(ACTIVE_STABLECOINS.filter((meta) => !known.has(signature(meta)) && signature(meta)).map(({ id }) => id), "new rule combination: add a row").toEqual([]);
  });

  it("drives intake, history and scoring", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const ids = SIGNATURES.map(([, id]) => id);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)")
      .run(JSON.stringify({ peggedAssets: ids.map((id) => packet(id, { supplyObservedAt: undefined })) }), NOW);
    const { staleSupplyIds } = JSON.parse((await snapshotChainSupply(db, undefined, { nowSec: NOW, requiredActiveIds: ids })).metadata!);
    sqlite.close();
    expect(ids.map((id) => {
      const unread = packet(id, { supplySource: undefined, circulating: {}, chainCirculating: {}, supplyObservedAt: undefined });
      const carry = [{}, { supplySource: "onchain-circulating-supply" }, { supplySource: "coingecko-fallback" }, { supplyObservedAtKind: undefined }]
        .map((patch) => yes(mergeSupplementalLastKnownGood([unread], new Map([[id, packet(id, patch)]]), new Set(), NOW).restoredCount));
      const preferred = probe.requiresCanonicalNativeSupply({ id }) ? ["onchain-total-supply", "onchain-circulating-supply"]
        .map((supplySource) => yes(restorePreferredNativeSupply(unread, packet(id, { supplySource }), NOW).supplyRestored)) : [];
      const { chainRows } = safetyScoreV9ChainAllocation({ chainCirculatingById: {}, aggregateCirculatingById: { [id]: { circulating: { peggedUSD: 1e6 }, observedAtSec: NOW } } } as never, id);
      return [carry.join(""), preferred.join(""), staleSupplyIds.includes(id) ? "stale" : "", "unlocated-supply" in chainRows ? "unlocated" : ""].filter(Boolean).join(" ");
    })).toEqual(SIGNATURES.map(([, , consumers]) => consumers));
  });
});
