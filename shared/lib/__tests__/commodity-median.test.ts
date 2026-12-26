import { describe, expect, it } from "vitest";
import { findCommodityPeerMedian } from "../commodity-median";

describe("findCommodityPeerMedian", () => {
  it("normalizes a historical XAGm peer at its own quote before counting the quorum", () => {
    const timestamp = 123_456;
    const ozPerToken = 0.998380822;
    const peers = [29, 31].map((price, i) => ({
      assetId: `peer-${i}`, sourceId: `source-${i}`, commodityOunces: 1, prices: [{ price, timestamp }],
    }));
    const xagm = { assetId: "xagm-matrixdock", sourceId: "source-3" };
    const point = { price: ozPerToken * 30, timestamp };
    expect(findCommodityPeerMedian([...peers, { ...xagm, prices: [point] }], "subject", timestamp, 60)).toBeNull();
    const partial = { ozPerToken, observedAtSec: timestamp - 1 };
    const receipt = { ...partial, source: "matrixdock-frs" as const, generation: "ethereum:123", quoteObservedAtSec: timestamp };
    for (const commodityEntitlement of [partial, { ...receipt, generation: "unverified" }, { ...receipt, observedAtSec: timestamp + 1 }, { ...receipt, quoteObservedAtSec: timestamp + 21601 }]) {
      expect(findCommodityPeerMedian([...peers, { ...xagm, prices: [{ ...point, commodityEntitlement }] }], "subject", timestamp, 60)).toBeNull();
    }
    expect(findCommodityPeerMedian([...peers, { ...xagm, prices: [{ ...point, commodityEntitlement: { ...receipt, quoteObservedAtSec: timestamp + 60 } }] }], "subject", timestamp, 60)?.usdPerUnit).toBeCloseTo(30, 12);
    const prices = [{ ...point, commodityEntitlement: receipt }];
    const median = findCommodityPeerMedian([...peers, { ...xagm, prices }], "subject", timestamp, 60);
    expect(median?.usdPerUnit).toBeCloseTo(30, 12);
    expect(median?.contributors).toContain(xagm.assetId);
  });

  it("counts only fresh in-closure bullion quotes in the historical median and its clock", () => {
    const at = Date.parse("2026-11-13T22:05:00Z") / 1000;
    const peers = [3900, 4000, 4100, 2000].map((price, i) => ({
      assetId: `peer-${i}`, sourceId: `source-${i}`, commodityOunces: 1,
      prices: [{ price, timestamp: i === 3 ? at - 600 : at }],
    }));
    const median = findCommodityPeerMedian(peers, "paxg-paxos", at, 7200);
    expect(median).toMatchObject({ usdPerUnit: 4000, observedAtSec: at, contributors: ["peer-0", "peer-1", "peer-2"] });
    expect(findCommodityPeerMedian(peers.slice(1), "paxg-paxos", at, 7200)).toBeNull();
    expect(findCommodityPeerMedian(peers, "paxg-paxos", at + 7201, 7200)).toBeNull();
  });
});
