import { describe, expect, it } from "vitest";
import { evaluateRuntimeGate, runGate } from "../probe-runtime-gate";
import { additionPlan, runAddition } from "../check-addition";
import { reconcileFunding, runFunding } from "../reconcile-funding";
import { collectWeek, runChangelog, weekRange } from "../collect-changelog-week";
import { runAnnotationCandidates } from "../build-annotation-candidates";
import { runSweep, sweepIssues } from "../ops-due-sweep";
import { buildStub, runStub } from "../scaffold-pre-launch-stub";
import { runSidecar, validateSidecar } from "../validate-sidecar-candidate";
import { evaluateLiveCoin, runLive } from "../verify-coin-live";
import ledger from "@shared/data/funding/donations.json";
import { DonationSchema } from "@shared/lib/funding/schema";

describe("maintenance skill loops", () => {
  it.each([runGate, runAddition, runFunding, runChangelog, runAnnotationCandidates, runSweep, runStub, runSidecar, runLive])
    ("rejects unknown flags before effects in %s", async run => {
      await expect(Promise.resolve().then(() => run(["--oops"]))).rejects.toThrow("oops");
    });
  it("requires independent price and supply evidence", () => {
    const candidate = { symbol: "USD", geckoId: "usd", peg: "USD" };
    const gate = (cap: number, time = 2000, usd = 1) => evaluateRuntimeGate(candidate, {
      identity: { id: "usd", name: "Token", symbol: "usd" },
      quotes: { usd: { usd, usd_market_cap: cap, last_updated_at: time, usd_24h_vol: 10 } },
    }, 2000).verdict;
    expect([gate(3), gate(0), gate(3,1), gate(3,2000,0.8)]).toEqual(["admit","needs-supply-plan","block","block"]);
    const row = { id: "1", name: "Test", symbol: "USD", pegType: "peggedUSD", price: 1, circulating: { peggedUSD: 100 } };
    const llama = (price: number) => evaluateRuntimeGate({ symbol: "USD", llamaId: "1", peg: "USD" }, {
      list: { peggedAssets: [{ ...row, price }] }, detail: { ...row, chains: ["Ethereum"] },
    }, 2000);
    expect([llama(1).verdict, llama(0.99).paths[0].supplyUsd]).toEqual(["block",100]);
    const live = (price: number) => evaluateLiveCoin("usd", { detail: { price, currentCirculatingUSD: row.circulating },
      card: { projection: "detail", coinId: "usd", cards: [{ id: "usd" }] }, health: { status: "healthy" } });
    expect([live(1).ok, live(0).ok]).toEqual([true,false]);
  });
  it("replays earlier transfers and fences the legacy transaction", () => {
    const donation = DonationSchema.parse(ledger.donations[0]);
    const legacy = { chain: donation.chain, tx_hash: donation.tx_hash, block_timestamp: donation.block_timestamp,
      from_address: donation.from_address, to_address: "0x5d698362edb8aea1c2b2483096bdee3265d860db",
      token_address: null, asset_symbol: "ETH", amount_decimal: 1, transfer_discriminator: "native",
      outbound: false, safeExecution: false, receiptVerified: true };
    const earlier = { ...legacy, tx_hash: "0x" + "b".repeat(64), block_timestamp: donation.block_timestamp - 1 };
    const { findings } = reconcileFunding([donation],[legacy,earlier,earlier,{ ...earlier, transfer_discriminator: "trace:1", outbound: true }]);
    expect(findings.map(item => item.reason)).toEqual(["Review","Self-activity","Legacy transaction credit"]);
  });
  it("bounds ISO weeks and keeps the full count beyond the manifest", () => {
    expect(() => weekRange("2025-W53")).toThrow();
    const range = weekRange("2026-W01");
    expect(range.from).toBe("2025-12-29");
    expect(collectWeek(range,Array(22).fill({ hash: "12345678",message: "feat: coverage" })).draft)
      .toMatchObject({ stats: { totalCommits: 22 }, commits: { length: 20 } });
  });
  it("excludes monitor owners before flagging invalid dates and decisions", () => {
    const item = { number: 1, title: "Review", body: "Due: 2026-02-29", createdAt: "2026-02-25T00:00:00Z", labels: ["ops:decision"] };
    const rows = sweepIssues([item,{ ...item, labels: ["ci:nightly-red"] },{ ...item, title: "Post-deploy first-execution failure" }],"2026-03-01");
    expect(rows.map(r => r.reasons.length)).toEqual([2]);
  });
  it("uses source schemas and keeps receipts after generation for active coins only", () => {
    const coin = buildStub("usd-example","USD","Example","eur");
    expect(coin.flags.pegCurrency).toBe("EUR");
    expect(validateSidecar("compliance",{ id: coin.id }).errors[0].field).toBe("mica");
    expect(additionPlan(coin.id,false,false).at(-1)).toContain("check:generated-artifacts");
    expect(additionPlan(coin.id,true,false).at(-1)).toContain("check:new-asset-evidence-packet");
  });
});
