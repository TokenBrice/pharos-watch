import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { describe, expect, it } from "vitest";
import { buildPegAtAGlanceRows, buildUpcomingPegCoinEntries } from "../peg-hub-content";

describe("buildUpcomingPegCoinEntries", () => {
  it("marks launched-awaiting-data coins apart from upcoming entries", () => {
    const entries = buildUpcomingPegCoinEntries([
      {
        id: "alpha-pre",
        name: "Alpha",
        symbol: "ALP",
        launchPhase: "testnet",
        expectedLaunchDate: "2026-12-01",
        launchDate: undefined,
      },
      {
        id: "beta-live",
        name: "Beta",
        symbol: "BET",
        launchPhase: "launched",
        expectedLaunchDate: undefined,
        launchDate: "2026-10-01",
      },
    ]);

    expect(entries.map((entry) => [entry.id, entry.launched])).toEqual([
      ["alpha-pre", false],
      ["beta-live", true],
    ]);
  });
});

it("ranks an observed zero with valid evidence", () => {
  const coin = { ...TRACKED_META_BY_ID.get("dai-makerdao")!, chainIds: [] };
  const source = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"].rows.find(({ id }) => id === coin.id)!;
  const saved = { ...source };
  try {
    Object.assign(source, { circulatingUsd: 0 });
    expect(buildPegAtAGlanceRows("USD", [coin]).rows[0]).toMatchObject({ supplyRank: 1, reserveEvidence: "Live reserve feed" });
    for (const fields of [{ supplyProvenance: {} }, { supplyUnavailableReason: "missing" }]) {
      Object.assign(source, saved, { circulatingUsd: 0 }, fields);
      expect(buildPegAtAGlanceRows("USD", [coin]).rows[0].supplyRank).toBeNull();
    }
  } finally {
    Object.assign(source, saved);
  }
});
