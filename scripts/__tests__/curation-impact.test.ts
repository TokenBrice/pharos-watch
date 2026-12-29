import { describe, expect, it } from "vitest";
import { buildImpact, renderMarkdown } from "../maintenance/curation-impact.ts";

describe("curation-impact global.json reverse indexing", () => {
  const ROOT = "shared/data/safety-score-v9/";

  it("reverse-indexes provider negativeReviews in incident-reviews/global.json to covered coins", () => {
    const globalPath = `${ROOT}incident-reviews/global.json`;
    const before = new Map<string, unknown>([
      [globalPath, {
        incidents: [],
        negativeReviews: [
          {
            reviewId: "provider-ccip-20261029",
            scope: {
              kind: "provider",
              providerKey: "chainlink-ccip",
              coveredRoutes: [
                { assetId: "coin-a", routeId: "eth:0x1" },
                { assetId: "coin-b", routeId: "base:0x2" },
              ],
            },
            summary: "initial",
          },
        ],
      }],
    ]);
    const after = new Map<string, unknown>([
      [globalPath, {
        incidents: [],
        negativeReviews: [
          {
            reviewId: "provider-ccip-20261029",
            scope: {
              kind: "provider",
              providerKey: "chainlink-ccip",
              coveredRoutes: [
                { assetId: "coin-a", routeId: "eth:0x1" },
                { assetId: "coin-b", routeId: "base:0x2" },
                { assetId: "coin-c", routeId: "arb:0x3" },
              ],
            },
            summary: "expanded",
          },
        ],
      }],
    ]);

    const impact = buildImpact(before, after, new Set([globalPath]), null);
    expect(impact.assets.map((a) => a.id)).toEqual(["coin-a", "coin-b", "coin-c"]);
    expect(impact.registries).toEqual([
      expect.objectContaining({
        path: globalPath,
        affected: ["coin-a", "coin-b", "coin-c"],
        sharedObservations: true,
      }),
    ]);
    const md = renderMarkdown(impact);
    expect(md).toContain("coin-a");
    expect(md).toContain("coin-c");
    expect(md).toContain("incident reviews (shared provider review) updated");
  });

  it("reverse-indexes changed sourceObservations/searchedSurfaceObservations in global.json to referencing shards only", () => {
    const globalPath = `${ROOT}evidence-gap-classifications/global.json`;
    const shardA = `${ROOT}evidence-gap-classifications/coin-a.json`;
    const shardB = `${ROOT}evidence-gap-classifications/coin-b.json`;

    const coinAShard = {
      entries: [{ id: "gap-1", assetId: "coin-a", sourceObservationIds: ["source:shared-obs-1"] }],
    };
    const coinBShard = {
      entries: [{ id: "gap-2", assetId: "coin-b", sourceObservationIds: ["source:other-obs-2"] }],
    };

    const before = new Map<string, unknown>([
      [globalPath, {
        entries: [],
        sourceObservations: [{ id: "source:shared-obs-1", value: { excerpt: "old" } }],
        searchedSurfaceObservations: [],
      }],
      [shardA, coinAShard],
      [shardB, coinBShard],
    ]);
    const after = new Map<string, unknown>([
      [globalPath, {
        entries: [],
        sourceObservations: [{ id: "source:shared-obs-1", value: { excerpt: "updated" } }],
        searchedSurfaceObservations: [],
      }],
      [shardA, coinAShard],
      [shardB, coinBShard],
    ]);

    const impact = buildImpact(before, after, new Set([globalPath]), null);
    expect(impact.assets.map((a) => a.id)).toEqual(["coin-a"]);
    expect(impact.registries[0]?.affected).toEqual(["coin-a"]);
    expect(impact.assets[0]?.changes[0]?.summary).toBe("evidence gap classifications (shared observations) updated");
  });

  it("reverse-indexes unchanged global.json provider reviews referencing a changed shared observation", () => {
    const globalPath = `${ROOT}incident-reviews/global.json`;
    const unchangedReview = {
      reviewId: "provider:wormhole:bridge",
      scope: { kind: "provider", coveredRoutes: [{ assetId: "coin-p" }] },
      sourceObservationIds: ["source:obs-shared"],
    };
    const before = new Map<string, unknown>([
      [globalPath, {
        negativeReviews: [unchangedReview],
        sourceObservations: [{ id: "source:obs-shared", value: { excerpt: "v1" } }],
        searchedSurfaceObservations: [],
      }],
    ]);
    const after = new Map<string, unknown>([
      [globalPath, {
        negativeReviews: [unchangedReview],
        sourceObservations: [{ id: "source:obs-shared", value: { excerpt: "v2" } }],
        searchedSurfaceObservations: [],
      }],
    ]);

    const impact = buildImpact(before, after, new Set([globalPath]), null);
    expect(impact.assets.map((a) => a.id)).toEqual(["coin-p"]);
  });
});

describe("curation-impact mint-authority-proofs and V9 transfer/reserve-bound shards", () => {
  const DOMAINS = "shared/data/stablecoins/domains";
  const COINS = "shared/data/stablecoins/coins";
  const V9 = "shared/data/safety-score-v9";

  it("attributes proof-only edits to the owning coin and dependents, never misattributing sharedBookRef", () => {
    const daiCoin = `${COINS}/dai-makerdao.json`;
    const usdsCoin = `${COINS}/usds-sky.json`;
    const susdsCoin = `${COINS}/susds-sky.json`;
    const daiMint = `${DOMAINS}/mint-authority/dai-makerdao.json`;
    const daiProof = `${DOMAINS}/mint-authority-proofs/dai-makerdao.json`;
    const usdsMint = `${DOMAINS}/mint-authority/usds-sky.json`;
    const usdsProof = `${DOMAINS}/mint-authority-proofs/usds-sky.json`;

    const baseEntries: Array<[string, unknown]> = [
      [daiCoin, { id: "dai-makerdao", symbol: "DAI" }],
      [usdsCoin, { id: "usds-sky", symbol: "USDS" }],
      [susdsCoin, { id: "susds-sky", symbol: "sUSDS", variantOf: "usds-sky" }],
      [daiMint, { id: "dai-makerdao", mintAuthority: { authorityPosture: "unbounded-adverse" }, mintAuthorityProofs: "mint-authority-proofs/dai-makerdao.json" }],
      [daiProof, { id: "dai-makerdao", mintAuthority: { operationalIssuance: { reviewer: "alice" } } }],
      [usdsMint, { id: "usds-sky", mintAuthority: { authorityPosture: "unbounded-adverse" }, mintAuthorityProofs: "mint-authority-proofs/usds-sky.json" }],
      [usdsProof, { id: "usds-sky", mintAuthority: { sharedBookRef: { assetId: "dai-makerdao", sha256: "aaaa" } } }],
    ];

    const daiBefore = new Map(baseEntries);
    const daiAfter = new Map(baseEntries);
    daiAfter.set(daiProof, { id: "dai-makerdao", mintAuthority: { operationalIssuance: { reviewer: "bob" } } });
    const daiImpact = buildImpact(daiBefore, daiAfter, new Set([daiProof]), null);
    expect(daiImpact.assets.map((a) => a.id)).toEqual(["dai-makerdao"]);
    expect(daiImpact.assets[0]?.changes).toEqual([
      expect.objectContaining({ summary: expect.stringContaining("Mint authority · operational issuance · reviewer: alice → bob") }),
    ]);

    const usdsBefore = new Map(baseEntries);
    const usdsAfter = new Map(baseEntries);
    usdsAfter.set(usdsProof, { id: "usds-sky", mintAuthority: { sharedBookRef: { assetId: "dai-makerdao", sha256: "bbbb" } } });
    const usdsImpact = buildImpact(usdsBefore, usdsAfter, new Set([usdsProof]), null);
    expect(usdsImpact.assets.map((a) => a.id)).toEqual(["usds-sky"]);
    expect(usdsImpact.assets[0]?.dependents.map((d) => d.id)).toEqual(["susds-sky"]);
    expect(usdsImpact.assets[0]?.changes).toEqual([
      expect.objectContaining({ summary: expect.stringContaining("Mint authority · shared book ref · sha256: aaaa → bbbb") }),
    ]);
  });

  it("labels transfer-review-overlays and reserve-bound-facts shard edits accurately", () => {
    const transferPath = `${V9}/transfer-review-overlays/dai-makerdao.json`;
    const reservePath = `${V9}/reserve-bound-facts/usdg-paxos.json`;
    const globalTransferPath = `${V9}/transfer-review-overlays/global.json`;
    const before = new Map<string, unknown>([
      [transferPath, { reviews: [{ assetId: "dai-makerdao", reviewer: "a" }] }],
      [reservePath, { assetId: "usdg-paxos", facts: [{ factKey: "k1", publisher: "old" }] }],
      [globalTransferPath, { note: "old", legacyAssetOrder: ["dai-makerdao"] }],
    ]);
    const after = new Map<string, unknown>([
      [transferPath, { reviews: [{ assetId: "dai-makerdao", reviewer: "b" }] }],
      [reservePath, { assetId: "usdg-paxos", facts: [{ factKey: "k1", publisher: "new" }] }],
      [globalTransferPath, { note: "new", legacyAssetOrder: ["dai-makerdao"] }],
    ]);

    const impact = buildImpact(before, after, new Set([transferPath, reservePath, globalTransferPath]), null);
    expect(impact.assets.map((a) => a.id)).toEqual(["dai-makerdao", "usdg-paxos"]);
    expect(impact.assets[0]?.changes[0]?.summary).toBe("transfer review overlays updated");
    expect(impact.assets[1]?.changes[0]?.summary).toBe("reserve bound facts updated");
    expect(impact.registries.find((r) => r.path === `${V9}/transfer-review-overlays`)?.sharedObservations).toBe(false);
    expect(impact.registries.find((r) => r.path === reservePath)?.sharedObservations).toBe(false);
  });

  it("produces zero diff across byte-identical V9 monolith-to-shard splits and attributes OUSD nested-assetId edits to OUSD only", () => {
    const transferMonolith = `${V9}/transfer-review-overlays-v1.json`;
    const reserveMonolith = `${V9}/reserve-bound-facts-v1.json`;
    const transferGlobal = `${V9}/transfer-review-overlays/global.json`;
    const transferDai = `${V9}/transfer-review-overlays/dai-makerdao.json`;
    const reserveGlobal = `${V9}/reserve-bound-facts/global.json`;
    const reserveOusd = `${V9}/reserve-bound-facts/ousd-origin-protocol.json`;
    const reserveUsdg = `${V9}/reserve-bound-facts/usdg-paxos.json`;

    const ousdFact = { factKey: "ousd-usdc-leg", scope: { kind: "underlying", assetId: "usdc-circle" }, publisher: "origin" };
    const usdgFact = { factKey: "usdg-agg", publisher: "paxos" };
    const usdgPres = { aggregate: "usdg-agg", positions: ["p1", "p2"] };
    const daiReview = { assetId: "dai-makerdao", reviewer: "alice" };

    const before = new Map<string, unknown>([
      [transferMonolith, { schemaVersion: 1, note: "shared note", reviews: [daiReview] }],
      [reserveMonolith, {
        schemaVersion: 1,
        maturityPresentations: { "usdg-paxos": usdgPres },
        assets: { "ousd-origin-protocol": [ousdFact], "usdg-paxos": [usdgFact] },
      }],
    ]);
    const afterIdentical = new Map<string, unknown>([
      [transferGlobal, { note: "shared note", legacyAssetOrder: ["dai-makerdao"] }],
      [transferDai, { reviews: [daiReview] }],
      [reserveGlobal, { legacyAssetOrder: ["ousd-origin-protocol", "usdg-paxos"] }],
      [reserveOusd, { assetId: "ousd-origin-protocol", facts: [ousdFact] }],
      [reserveUsdg, { assetId: "usdg-paxos", maturityPresentation: usdgPres, facts: [usdgFact] }],
    ]);
    const changed = new Set([transferMonolith, reserveMonolith, transferGlobal, transferDai, reserveGlobal, reserveOusd, reserveUsdg]);

    const identicalImpact = buildImpact(before, afterIdentical, changed, null);
    expect(identicalImpact.assets).toEqual([]);
    expect(identicalImpact.registries).toEqual([]);

    const afterOusdEdited = new Map(afterIdentical);
    afterOusdEdited.set(reserveOusd, {
      assetId: "ousd-origin-protocol",
      facts: [{ ...ousdFact, publisher: "origin-updated" }],
    });
    const editedImpact = buildImpact(before, afterOusdEdited, changed, null);
    expect(editedImpact.assets.map((a) => a.id)).toEqual(["ousd-origin-protocol"]);
    expect(editedImpact.assets[0]?.changes).toEqual([
      expect.objectContaining({ summary: "reserve bound facts updated" }),
    ]);

    // Removing or mutating authored assetId inside a reserve shard still attributes to the shard's owner
    const afterAssetIdRemoved = new Map(afterIdentical);
    afterAssetIdRemoved.set(reserveOusd, { facts: [ousdFact] });
    const assetIdRemovedImpact = buildImpact(afterIdentical, afterAssetIdRemoved, new Set([reserveOusd]), null);
    expect(assetIdRemovedImpact.assets.map((a) => a.id)).toEqual(["ousd-origin-protocol"]);
    expect(assetIdRemovedImpact.registries).toHaveLength(1);
  });
});
