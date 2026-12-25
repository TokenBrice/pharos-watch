import { describe, expect, it, vi } from "vitest";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import type { StablecoinData } from "@shared/types/supply";
import {
  BLACKLIST_STATUS_BUCKET_ORDER,
  buildBlacklistStatusBuckets,
  filterStablecoinsByBlacklistStatus,
  getBlacklistStatusBucketForStablecoin,
  type BlacklistStatusBucket,
} from "@shared/lib/blacklist-status-buckets";
import {
  computeFreezableSummary,
  describeFreezableSupplyCoverage,
} from "@shared/lib/freezewatch/freezable-summary";

const { TRACKED_STATUS_BY_ID } = vi.hoisted(() => ({
  TRACKED_STATUS_BY_ID: {
    "usdt-tether": true,
    "usdp-parallel": "inherited",
    "lusd-liquity": false,
    "usdn-smardex": "possible",
  } as Record<string, boolean | "possible" | "inherited">,
}));

// `runtime-only` is active without reviewed metadata; `usdn-smardex` is reviewed
// but not active. Neither may reach an active bucket total.
vi.mock("@shared/lib/stablecoins/client-registry", () => ({
  CLIENT_ACTIVE_STABLECOINS: [
    { id: "usdt-tether" },
    { id: "usdp-parallel" },
    { id: "lusd-liquity" },
    { id: "runtime-only" },
  ],
  CLIENT_TRACKED_META_BY_ID: new Map([
    ...Object.entries(TRACKED_STATUS_BY_ID).map(([id, blacklistStatus]) => [id, { blacklistStatus }] as const),
  ]),
}));

/** [key, count, marketCap, supplyUnavailableCount] per bucket. */
const bucketRows = (buckets: BlacklistStatusBucket[]) =>
  buckets.map(({ key, count, marketCap, supplyUnavailableCount }) => [key, count, marketCap, supplyUnavailableCount]);

const coinWithSupply = (id: string, usd: number) => makeStablecoin({ id, circulating: { peggedUSD: usd } });

const SUPPLIED_COINS: StablecoinData[] = [
  makeStablecoin({ id: "usdt-tether", circulating: { peggedUSD: 120, peggedEUR: 30 } }),
  coinWithSupply("usdp-parallel", 40),
  makeStablecoin({ id: "lusd-liquity", circulating: { peggedUSD: 10, peggedEUR: 5 } }),
  coinWithSupply("usdn-smardex", 9_000),
  coinWithSupply("runtime-only", 50_000),
];

describe("blacklist status buckets", () => {
  it("reads the reviewed registry status, or none", () => {
    expect(["usdp-parallel", "runtime-only"].map(getBlacklistStatusBucketForStablecoin)).toEqual(["upstream", null]);
  });

  it("sums every circulating denomination of reviewed active coins only", () => {
    const buckets = buildBlacklistStatusBuckets(SUPPLIED_COINS);
    expect(bucketRows(buckets)).toEqual([["yes", 1, 150, 0], ["upstream", 1, 40, 0], ["possible", 0, 0, 0], ["no", 1, 15, 0]]);
    expect(computeFreezableSummary(buckets)).toMatchObject({
      coverage: "complete", supplyUnavailableCount: 0, freezableCount: 2, freezableMarketCap: 190, totalMarketCap: 205,
    });
  });

  it("keeps registry counts but excludes reviewed coins without runtime supply from every total", () => {
    // Empty and wholly invalid buckets are unavailable, not a confirmed zero.
    const buckets = buildBlacklistStatusBuckets([coinWithSupply("usdp-parallel", 40), makeStablecoin({ id: "lusd-liquity", circulating: {} })]);
    expect(bucketRows(buckets)).toEqual([["yes", 1, 0, 1], ["upstream", 1, 40, 0], ["possible", 0, 0, 0], ["no", 1, 0, 1]]);
    // Only one small asset is observed: the share is explicitly partial, not a full-market 100%.
    const summary = computeFreezableSummary(buckets);
    expect(summary).toMatchObject({ coverage: "partial", supplyUnavailableCount: 2, freezableCount: 2, freezableShare: 100 });
    expect(describeFreezableSupplyCoverage(summary)).toBe("Observed supply only · 2 assets without supply data excluded");
  });

  // An observed non-freezable coin must not turn a missing exposed subset into $0 / 0%; an explicit zero stays a zero.
  it.each<[string, Record<string, number | null>, Record<string, unknown>]>([
    ["no exposed row", { "lusd-liquity": 10 }, { coverage: "partial", freezableCount: 2, freezableMarketCap: null, freezableShare: null, totalMarketCap: 10 }],
    ["only unreadable exposed supply", { "usdt-tether": null, "usdp-parallel": Number.NaN, "lusd-liquity": 10 }, { coverage: "partial", freezableMarketCap: null, freezableShare: null, totalMarketCap: 10 }],
    ["a partly observed exposed subset", { "usdt-tether": null, "usdp-parallel": 40, "lusd-liquity": 10 }, { coverage: "partial", freezableMarketCap: 40, freezableShare: 80 }],
    ["an explicit zero exposed subset", { "usdt-tether": 0, "usdp-parallel": 0, "lusd-liquity": 10 }, { coverage: "complete", freezableMarketCap: 0, freezableShare: 0 }],
    ["an explicit zero beside observed supply", { "usdt-tether": 100, "usdp-parallel": 0, "lusd-liquity": 0 }, { coverage: "complete", supplyUnavailableCount: 0, freezableShare: 100 }],
  ])("summarizes %s", (_name, supply, expected) => {
    const coins = Object.entries(supply).map(([id, usd]) => makeStablecoin({ id, circulating: usd === null ? {} : { peggedUSD: usd } }));
    expect(computeFreezableSummary(buildBlacklistStatusBuckets(coins))).toMatchObject(expected);
  });

  it("keeps a genuinely empty exposed subset at zero and globally unavailable input null", () => {
    const bucket = (key: "yes" | "upstream" | "possible" | "no", count: number, marketCap: number, supplyUnavailableCount: number) =>
      ({ status: key, key, count, marketCap, supplyUnavailableCount });
    expect(computeFreezableSummary([
      bucket("yes", 0, 0, 0), bucket("upstream", 0, 0, 0), bucket("possible", 0, 0, 0), bucket("no", 1, 10, 0),
    ])).toMatchObject({ freezableCount: 0, freezableMarketCap: 0, freezableShare: 0 });
    expect(computeFreezableSummary(buildBlacklistStatusBuckets([]))).toMatchObject({
      coverage: "unavailable", freezableMarketCap: null, freezableShare: null,
    });
  });

  it("publishes no supply share for a schema-valid empty or missing list while keeping registry counts", () => {
    for (const buckets of [buildBlacklistStatusBuckets([]), buildBlacklistStatusBuckets(undefined)]) {
      expect(buckets.map((bucket) => bucket.key)).toEqual(BLACKLIST_STATUS_BUCKET_ORDER);
      // Counts come from the reviewed registry, not the runtime supply snapshot.
      expect(buckets.map((bucket) => [bucket.count, bucket.supplyUnavailableCount])).toEqual([[1, 1], [1, 1], [0, 0], [1, 1]]);
      expect(computeFreezableSummary(buckets)).toMatchObject({ coverage: "unavailable", freezableCount: 2, freezableShare: null });
    }
  });

  it("filters stablecoins by the selected blacklistability bucket", () => {
    const idsFor = (status: Parameters<typeof filterStablecoinsByBlacklistStatus>[1]) =>
      filterStablecoinsByBlacklistStatus(SUPPLIED_COINS, status).map((coin) => coin.id);

    expect(idsFor("yes")).toEqual(["usdt-tether"]);
    expect(idsFor("upstream")).toEqual(["usdp-parallel"]);
    expect(idsFor("no")).toEqual(["lusd-liquity"]);
    expect(idsFor("possible")).toEqual(["usdn-smardex"]);
    expect(filterStablecoinsByBlacklistStatus(undefined, "yes")).toEqual([]);
  });
});
