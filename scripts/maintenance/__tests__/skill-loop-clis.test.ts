import { describe, expect, it, vi } from "vitest";
import { evaluateRuntimeGate, runGate } from "../probe-runtime-gate";
import { additionPlan, runAddition } from "../check-addition";
import { reconcileFunding, runFunding } from "../reconcile-funding";
import { collectWeek, runChangelog, weekRange } from "../collect-changelog-week";
import { runAnnotationCandidates } from "../build-annotation-candidates";
import { runSweep, sweepIssues } from "../ops-due-sweep";
import { buildStub, runStub } from "../scaffold-pre-launch-stub";
import { runSidecar, validateSidecar } from "../validate-sidecar-candidate";
import { evaluateLiveCoin, runLive } from "../verify-coin-live";
import { projectV9Detail } from "@shared/lib/report-cards-v9-projections";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { makeReportCardsV9Response } from "@/test/fixtures/safety-score-v9";
import ledger from "@shared/data/funding/donations.json";
import { DonationSchema } from "@shared/lib/funding/schema";

describe("maintenance skill loops", () => {
  it.each([runGate, runAddition, runFunding, runChangelog, runAnnotationCandidates, runSweep, runStub, runSidecar, runLive])
    ("rejects unknown flags before effects in %s", async run => {
      await expect(Promise.resolve().then(() => run(["--oops"]))).rejects.toThrow("oops");
    });
  it("requires independent price and supply evidence", () => {
    const candidate = { symbol: "USD", geckoId: "usd", peg: "USD" };
    const gecko = (cap: number, time = 2000, usd = 1) => ({
      identity: { id: "usd", name: "Token", symbol: "usd" },
      quotes: { usd: { usd, usd_market_cap: cap, last_updated_at: time, usd_24h_vol: 10 } },
    });
    const gate = (...args: Parameters<typeof gecko>) => evaluateRuntimeGate(candidate, gecko(...args), 2000).verdict;
    expect([gate(3), gate(0), gate(3,1), gate(3,2000,0.8)]).toEqual(["admit","needs-supply-plan","block","block"]);
    const row = { id: "1", name: "Test", symbol: "USD", pegType: "peggedUSD", price: 1, circulating: { peggedUSD: 100 } };
    const llama = (price: number | null, gecko_id?: string) => evaluateRuntimeGate({
      ...candidate, llamaId: "1", geckoId: gecko_id ? candidate.geckoId : undefined,
    }, { ...gecko(0), list: { peggedAssets: [{ ...row, price, gecko_id }] }, detail: { ...row, chains: ["Ethereum"] } }, 2000);
    expect([llama(1).verdict, llama(0.99).paths[0].supplyUsd]).toEqual(["block",100]);
    const mxnt = { id: "281", name: "Mexican Peso Tether", symbol: "MXNT", pegType: "peggedMXN", price: 0.05038164,
      circulating: { peggedMXN: 985586 } };
    const peerRow = (id: string, price = mxnt.price) => ({ id, name: "Peer", symbol: "PEER", pegType: "peggedMXN", price,
      circulating: { peggedMXN: 170499 } });
    const withPeer = (peer: unknown, extra: unknown[] = []) => evaluateRuntimeGate({ symbol: "MXNT", peg: "MXN", llamaId: "281" },
      { list: { peggedAssets: [mxnt, peer, ...extra] }, detail: { ...mxnt, chains: ["Ethereum"] } }, 2000).paths[0];
    expect(withPeer(peerRow("487"))).toMatchObject({ price: null, supplyUsd: 985586 });
    expect(withPeer({ id: "487", name: "tMXN", symbol: "tMXN", price: mxnt.price, circulating: { peggedMXN: 170499 } }, [null]))
      .toMatchObject({ price: null, supplyUsd: 985586 });
    for (const other of [withPeer(peerRow("281")), withPeer(peerRow("unknown")), withPeer(peerRow("50")),
      withPeer(peerRow("487", 0.05038165)), withPeer({ id: "487", price: mxnt.price })]) {
      expect(other.price).toBe(mxnt.price);
    }
    const prospective = (navToken?: boolean) => evaluateRuntimeGate({ symbol: "NMXN", peg: "MXN", llamaId: "9999", navToken },
      { list: { peggedAssets: [mxnt, { ...peerRow("9999"), symbol: "NMXN" }] },
        detail: { ...peerRow("9999"), symbol: "NMXN", chains: ["Ethereum"] } }, 2000).paths[0];
    const eurc = { id: "50", name: "EURC", symbol: "EURC", pegType: "peggedEUR", price: 1.09, circulating: { peggedEUR: 500_000 } };
    const aeur = { id: "147", name: "Anchored Coins EUR", symbol: "AEUR", pegType: "peggedEUR", price: 1.09, circulating: { peggedEUR: 100_000 } };
    const promoted = evaluateRuntimeGate({ symbol: "AEUR", peg: "EUR", llamaId: "147" },
      { list: { peggedAssets: [eurc, aeur] }, detail: { ...aeur, chains: ["Ethereum"] } }, 2000).paths[0];
    expect([prospective().price, prospective(true).price, promoted.price]).toEqual([null, mxnt.price, null]);
    expect([llama(null, "usd").verdict, llama(null, "other").verdict]).toEqual(["admit", "needs-supply-plan"]);
  });
  it("requires fresh live evidence and the rated canonical detail projection", () => {
    const coin = "usdc-circle", now = 1800000000;
    const project = (gap = false) => projectV9Detail(makeReportCardsV9Response({ updatedAt: now, asOfSec: now,
      cards: gap ? [makeReportCardsV9PipelineGapCard()] : undefined }), coin);
    const live = (extra = {}, card = project()) => evaluateLiveCoin(coin, { card, health: { status: "healthy", timestamp: now },
      detail: { price: 1, currentCirculatingUSD: { peggedUSD: 1 }, priceObservedAt: now, priceUpdatedAt: now,
        currentSupplyObservedAt: now, ...extra } }, now);
    expect(live().ok).toBe(true);
    const seen = (age: number) => live({ priceObservedAt: now - age, priceUpdatedAt: now - age, currentSupplyObservedAt: now - age });
    expect([seen(1800).ok, seen(1801).ok]).toEqual([true, false]);
    for (const extra of [{ price: 0 }, { priceObservedAt: 1 }, { currentSupplyObservedAt: 1 }]) expect(live(extra).ok).toBe(false);
    expect(live({}, project(true))).toMatchObject({ ok: false, ratingStatus: "pipeline-gap" });
    expect(live({}, { ...project(), coinId: "other" }).ok).toBe(false);
  });
  it.each([["detail-history-fallback", {}], ["upstream-stale", { detail: "Unavailable or stale HTTP 200" }]])
    ("reads a warned detail response only for %s", async (reason, errors) => {
      vi.stubGlobal("fetch", async (url: string) => new Response("{}", url.includes("/api/stablecoin/")
        ? { headers: { Warning: "110", "X-Data-Freshness-Reason": reason } } : {}));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await runLive(["--coin", "usdc-circle", "--api-origin", "http://localhost:8787", "--json"]);
        expect(JSON.parse(log.mock.calls[0][0]).errors).toEqual(errors);
      } finally {
        process.exitCode = undefined;
        vi.unstubAllGlobals();
        log.mockRestore();
      }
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
    const rows = sweepIssues([
      item,
      { ...item, labels: ["ci:nightly-red"] },
      { ...item, title: "Post-deploy first-execution failure" },
      { ...item, title: "Scheduled delivery incident" },
      { ...item, title: "Custom", body: "<!-- pharos-incident:cron-liveness -->\nStalled", labels: ["ops:followup"] },
      { ...item, title: "Custom", body: "<!-- pharos-incident:post-deploy-first-execution -->\nFailed", labels: ["ops:followup"] },
    ], "2026-03-01");
    expect(rows.map(r => r.reasons.length)).toEqual([2]);
  });
  it("uses source schemas and keeps receipts after generation for active coins only", () => {
    const coin = buildStub("usd-example","USD","Example","eur");
    expect(coin.flags.pegCurrency).toBe("EUR");
    expect(validateSidecar("compliance",{ id: coin.id }).errors[0].field).toBe("mica");
    expect(additionPlan(coin.id,false,false).at(-1)).toContain("check:generated-artifacts");
    expect(additionPlan(coin.id,true,false).at(-1)?.slice(-3)).toEqual(["--working-tree", "--expect-asset", coin.id]);
  });
});
