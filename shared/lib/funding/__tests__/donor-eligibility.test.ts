import { describe, expect, it } from "vitest";
import { makeDonation as row } from "./funding.test-support";
import {
  classifyDonorKeyDonation as classify,
  creditDonorKey,
  isEligibleDonor as eligible,
  resolveDonorKeyCreditIds,
  resolveDonorKeyQualifyingStablecoin as resolveCoin,
  summarizeDonorKeyEligibility as summarize,
} from "../donor-eligibility";
import type { Donation } from "../schema";
import type { ReportCardGrade } from "../../../types/report-card-grade";

const sumByAddr = (list: readonly Donation[], grades: ReadonlyMap<string, ReportCardGrade>) => {
  const totals = new Map<string, number>();
  for (const address of new Set(list.map((row) => row.from_address.toLowerCase()))) {
    const summary = summarize(address, list, grades);
    if (summary.rows.some((entry) => entry.status === "counted")) totals.set(address, summary.qualifyingUsd);
  }
  return totals;
};

const GRADES = new Map<string, ReportCardGrade>([
  ["usdc-circle", "A"], ["usdt-tether", "A"], ["dai-makerdao", "B+"], ["usdglo-glo", "B-"],
]);
const addr = (hex: string) => `0x${hex.padStart(40, "0")}`;
const [A, B, POOL] = [addr("aa"), addr("bb"), addr("cc")];
const ETH_TOK = {
  USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7",
  DAI: "0x6b175474e89094c44da98b954eedeac495271d0f",
  USDGLO: "0x4f604735c1cf31399c6e711d5962b2b3e0225ad3",
  CRVUSD: "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e",
} as const;
const USDP_PAXOS = "0x8e870d67f660d95d5be530380d0ec0bd388289e1";
const USDP_PAR = "0x9b3a8f7cec208e247d97dee13313690977e24459";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ARB_USDC_E = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";
const tok = (s: keyof typeof ETH_TOK, p: Partial<Donation> = {}) => row({ asset_symbol: s, token_address: ETH_TOK[s], ...p });

describe("donor eligibility", () => {
  it("sums reviewed stablecoins across chains, excludes pools/revenue/other assets, includes founder rows", () => {
    const totals = sumByAddr([
      row({ usd_at_receipt: 4 }),
      row({ chain: "base", tx_hash: "0x02", token_address: BASE_USDC, usd_at_receipt: 6 }),
      row({ from_address: B, tx_hash: "0x03", kind: "founder", usd_at_receipt: 10 }),
      row({ from_address: POOL, tx_hash: "0x04", kind: "pool", usd_at_receipt: 500 }),
      row({ asset_symbol: "ETH", token_address: null, usd_at_receipt: 100 }),
      row({ asset_symbol: "GIV", token_address: addr("ee"), usd_at_receipt: 100 }),
      row({ asset_symbol: "UNKNOWN", token_address: addr("ef"), usd_at_receipt: 100 }),
      row({ kind: "revenue", tx_hash: "0x05", usd_at_receipt: 500 }),
    ], GRADES);
    expect([totals.get(A), totals.get(B), totals.has(POOL)]).toEqual([10, 10, false]);
  });

  it("applies threshold at boundary and ignores address case", () => {
    const totals = sumByAddr([
      row({ usd_at_receipt: 9.99 }),
      row({ from_address: B, tx_hash: "0x02", usd_at_receipt: 0.1 }),
      row({ from_address: B, tx_hash: "0x03", usd_at_receipt: 9.9 }),
    ], GRADES);
    expect([eligible(A, totals, 10), eligible(B, totals, 10)]).toEqual([false, true]);
    totals.set(B, 10.01);
    expect([eligible(B.toUpperCase().replace("0X", "0x"), totals, 10), eligible(addr("0"), totals, 10)]).toEqual([true, false]);
  });

  it.each([
    ["both receipts", false, false, [], [0, 1]],
    ["resolved legacy receipt", true, true, [], [1]],
    ["resolved legacy receipt and exact credit", true, true, ["log:1"], []],
    ["unresolved legacy receipt", true, false, [], []],
  ] as const)("credits %s at most once", (_label, legacy, alias, exact, expected) => {
    const tx_hash = `0x${"ab".repeat(32)}`;
    const list = [
      tok("USDC", { tx_hash, usd_at_receipt: 6, transfer_discriminator: "log:0", ...(alias ? { legacy_credit: true } : {}) }),
      tok("DAI", { tx_hash, usd_at_receipt: 6, transfer_discriminator: "log:1" }),
    ];
    const base = { chain: "ethereum", tx_hash };
    const credits = [...(legacy ? [base] : []), ...exact.map((transfer_discriminator) => ({ ...base, transfer_discriminator }))];
    const s = summarize(A, list, GRADES);
    expect(s.qualifyingUsd).toBe(12);
    expect(creditDonorKey(s.rows, resolveDonorKeyCreditIds(list, credits), 1_800_000_000).newlyCounted).toEqual(expected.map((i) => list[i]));
  });

  it("handles floating-point drift at $10", () => {
    const totals = sumByAddr(Array.from({ length: 100 }, () => row({ usd_at_receipt: 0.1 })), GRADES);
    expect(eligible(A, totals, 10)).toBe(true);
  });

  it.each(["USDC", "USDT", "DAI", "USDGLO"] as const)("counts %s", (s) => {
    expect(eligible(A, sumByAddr([tok(s, { usd_at_receipt: 10.01 })], GRADES), 10)).toBe(true);
  });

  it.each<ReportCardGrade>(["A+", "A", "A-", "B+", "B", "B-"])("counts grade %s", (g) => {
    expect(eligible(A, sumByAddr([row({ usd_at_receipt: 11 })], new Map([["usdc-circle", g]])), 10)).toBe(true);
  });

  it.each<ReportCardGrade>(["C+", "C", "C-", "D", "F", "NR"])("excludes grade %s", (g) => {
    expect(eligible(A, sumByAddr([row({ usd_at_receipt: 100 })], new Map([["usdc-circle", g]])), 10)).toBe(false);
  });

  it("fails closed for absent grades and sums only qualifying portions", () => {
    const list = [row({ usd_at_receipt: 6 }), tok("DAI", { usd_at_receipt: 100 })];
    expect(sumByAddr(list, new Map()).size).toBe(0);
    const totals = sumByAddr(list, new Map([["usdc-circle", "A"], ["dai-makerdao", "C"]]));
    expect([totals.get(A), eligible(A, totals, 10)]).toEqual([6, false]);
  });
});

describe("donor key contract resolution", () => {
  const g = new Map<string, ReportCardGrade>([["usdc-circle", "A"], ["usdp-paxos", "A"]]);

  it("resolves by exact (chain, contract) case-insensitively and ignores ticker spoofs", () => {
    const parallel = row({ asset_symbol: "USDP", token_address: USDP_PAR, usd_at_receipt: 50 });
    expect(classify(parallel, g)).toMatchObject({ status: "not-qualifying", stablecoin: null });
    expect(sumByAddr([parallel], g).size).toBe(0);
    const paxos = row({ asset_symbol: "USDP.OLD", token_address: USDP_PAXOS, usd_at_receipt: 10 });
    expect(classify(paxos, g)).toMatchObject({ status: "counted", stablecoin: { symbol: "USDP", stablecoinId: "usdp-paxos" } });
    expect(summarize(A, [paxos], g).countedAssets).toEqual(["USDP"]);
    expect(classify(row({ chain: "arbitrum", asset_symbol: "USDC", token_address: ARB_USDC_E, usd_at_receipt: 50 }), g).status).toBe("not-qualifying");
    expect(resolveCoin("base", ETH_TOK.USDC)).toBeNull();
    expect(resolveCoin("base", BASE_USDC)?.stablecoinId).toBe("usdc-circle");
    expect(resolveCoin("ethereum", null)).toBeNull();
    expect(classify(row({ token_address: null, usd_at_receipt: 50 }), g).status).toBe("not-qualifying");
    expect(resolveCoin("ethereum", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")?.symbol).toBe("USDC");
    expect(classify(row({ token_address: ETH_TOK.USDC.toUpperCase().replace("0X", "0x") }), g).status).toBe("counted");
  });
});

describe("donor key donation classification", () => {
  it("separates pool, revenue, non-qualifying, out-of-band, and unavailable grades", () => {
    const g = new Map<string, ReportCardGrade>([["usdc-circle", "A-"], ["dai-makerdao", "NR"], ["usdt-tether", "C"]]);
    expect([
      classify(row({ kind: "pool" }), g).status,
      classify(row({ kind: "revenue" }), g).status,
      classify(row({ asset_symbol: "ETH", token_address: null }), g).status,
      classify(row({ asset_symbol: "constructor", token_address: addr("ee") }), g).status,
      classify(tok("USDT"), g).status,
      classify(tok("DAI"), g).status,
    ]).toEqual(["pool", "revenue", "not-qualifying", "not-qualifying", "grade-outside-band", "grade-outside-band"]);
    expect(classify(tok("CRVUSD"), g)).toMatchObject({ status: "grade-unavailable", grade: null, stablecoin: { label: "crvUSD", stablecoinId: "crvusd-curve" } });
    expect(classify(row(), g)).toMatchObject({ status: "counted", grade: "A-" });
  });

  it("summarizes one address and ignores other senders", () => {
    const list = [
      row({ usd_at_receipt: 6 }),
      tok("DAI", { tx_hash: "0x02", usd_at_receipt: 4 }),
      row({ tx_hash: "0x03", asset_symbol: "ETH", token_address: null, usd_at_receipt: 50 }),
      row({ tx_hash: "0x04", from_address: B, usd_at_receipt: 100 }),
    ];
    const s = summarize(A.toUpperCase().replace("0X", "0x"), list, GRADES);
    expect([s.qualifyingUsd, s.countedAssets, s.rows.map((e) => e.status)]).toEqual([10, ["USDC", "DAI"], ["counted", "counted", "not-qualifying"]]);
    expect(summarize(POOL, list, GRADES)).toMatchObject({ qualifyingUsd: 0, countedAssets: [], rows: [] });
  });
});
