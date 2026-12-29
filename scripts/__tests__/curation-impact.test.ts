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
