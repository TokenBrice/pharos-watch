import { describe, expect, it } from "vitest";
import {
  computeCostsTotal,
  buildMonthlyFunding,
  summarizeDonations,
} from "../helpers";
import type { CostLineItem, Donation } from "../schema";
import { makeDonation } from "./funding.test-support";

const COSTS: CostLineItem[] = [
  { label: "Contractor", category: "team", usd_per_month: 1500 },
  { label: "Brice", category: "team", usd_per_month: 0, note: "Volunteer" },
  { label: "CoinGecko API", category: "infra", usd_per_month: 129 },
  { label: "Alchemy", category: "infra", usd_per_month: 40 },
  { label: "Cloudflare Workers", category: "infra", usd_per_month: 5 },
  { label: "Domain", category: "infra", usd_per_month: 2.85 },
];

const D = (ts: number, kind: Donation["kind"], usd: number, from = "a"): Donation => makeDonation({
  tx_hash: `0x${ts}`,
  block_timestamp: ts,
  from_address: `0x${from.padStart(40, "0")}`,
  display: from,
  kind,
  usd_at_receipt: usd,
});

describe("computeCostsTotal", () => {
  it("sums usd_per_month to two decimal places", () => {
    expect(computeCostsTotal(COSTS)).toBeCloseTo(1676.85, 2);
  });

  it("rejects non-finite cost values before summing", () => {
    expect(() => computeCostsTotal([{ label: "bad", category: "team", usd_per_month: Number.NaN }])).toThrow();
  });
});

describe("summarizeDonations", () => {
  const apr = Date.UTC(2026, 3, 15) / 1000;
  const mar = Date.UTC(2026, 2, 15) / 1000;
  const feb = Date.UTC(2026, 1, 15) / 1000;

  it("splits community from founder and counts distinct community donors", () => {
    const rows: Donation[] = [
      D(apr, "community", 100, "a"),
      D(apr, "community", 50, "b"),
      D(apr, "founder", 1000, "f"),
      D(apr, "revenue", 250, "r"),
      D(mar, "community", 200, "a"),
      D(feb, "pool", 25, "d"),
    ];
    const s = summarizeDonations(rows, apr);
    expect(s.currentMonthCommunityUsd).toBe(150);
    expect(s.currentMonthFounderUsd).toBe(1000);
    expect(s.lifetimeCommunityUsd).toBe(375); // 100 + 50 + 200 + 25
    expect(s.lifetimeFounderUsd).toBe(1000);
    expect(s.lifetimeRevenueUsd).toBe(250);
    // Distinct community senders across lifetime: a, b, d.
    expect(s.lifetimeCommunityDonorCount).toBe(3);
  });

  it("returns zeros when donations is empty", () => {
    const s = summarizeDonations([], apr);
    expect(s.lifetimeCommunityUsd).toBe(0);
    expect(s.lifetimeCommunityDonorCount).toBe(0);
    expect(s.currentMonthCommunityUsd).toBe(0);
    expect(s.currentMonthFounderUsd).toBe(0);
  });

  it("rejects non-finite donation amounts before summing", () => {
    expect(() => summarizeDonations([D(apr, "community", Number.NaN)], apr)).toThrow();
  });
});

describe("buildMonthlyFunding", () => {
  const [feb, apr, may] = [1, 3, 4].map((m) => Date.UTC(2026, m, 15) / 1000);
  const costs = { items: COSTS, monthly_totals: [{ month: "2026-02", usd: 1709 }, { month: "2026-04", usd: 1709 }] };
  const view = (rows: Donation[], max?: number) => buildMonthlyFunding(rows, costs, may, max).map((m) => [m.monthKey, m.communityUsd, m.revenueUsd, m.costUsd, m.isCurrent]);

  it("lists every month oldest first, stacking revenue beside donations against each month's own recorded cost", () => {
    expect(view([D(may, "community", 5), D(may, "revenue", 150, "r"), D(apr, "community", 100), D(apr, "community", 50, "b"), D(apr, "founder", 999, "f"), D(feb, "community", 25)])).toEqual([
      ["2026-02", 25, 0, 1709, false],
      ["2026-03", 0, 0, null, false], // no recorded total: unavailable, not today's cost
      ["2026-04", 150, 0, 1709, false],
      ["2026-05", 5, 150, computeCostsTotal(COSTS), true],
    ]);
    expect(view([D(feb, "community", 25)], 2).map(([key]) => key)).toEqual(["2026-04", "2026-05"]);
    expect(view([D(apr, "founder", 999, "f")])).toEqual([]);
    expect(view([D(apr, "revenue", 250, "r")])).toEqual([
      ["2026-04", 0, 250, 1709, false],
      ["2026-05", 0, 0, computeCostsTotal(COSTS), true],
    ]);
    const withCurrentRecorded = { items: COSTS, monthly_totals: [...costs.monthly_totals, { month: "2026-05", usd: 1678.21 }] };
    expect(buildMonthlyFunding([D(may, "community", 5)], withCurrentRecorded, may)[0].costUsd).toBe(1678.21);
  });
});
