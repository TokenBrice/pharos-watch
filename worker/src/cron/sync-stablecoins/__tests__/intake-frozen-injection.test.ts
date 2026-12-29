import { describe, expect, it } from "vitest";
import { FROZEN_SNAPSHOTS_BY_ID } from "@shared/lib/stablecoins/frozen-snapshots";
import { mergeFrozenSnapshots } from "../intake";
import { applyTrackedAssetOverrides, filterStructurallyValidAssets } from "../phase-helpers";
import { applyConsensusResults, createValidationContextResolver } from "../pricing";
import { normalizeStablecoinsPayload } from "../payload-normalize";
import { makePeggedAsset } from "./_fixtures";

const syncStartSec = Date.parse("2026-10-30T12:00:00Z") / 1_000;

describe("mergeFrozenSnapshots", () => {
  const snapshot = FROZEN_SNAPSHOTS_BY_ID.get("fpi-frax")!;
  const upstream = [makePeggedAsset()];

  it("preserves the input without snapshots", () => {
    expect(mergeFrozenSnapshots(upstream, [], syncStartSec)).toBe(upstream);
  });

  it.each([[], [snapshot.id], ["66"], ["66", snapshot.id]].map(ids => ({ ids })))(
    "publishes one independent archive over $ids", ({ ids }) => {
      const rows = [...upstream, ...ids.map(id => makePeggedAsset({ id, price: 5.874 }))];
      const original = structuredClone(snapshot.peggedAssetRow);
      const merged = mergeFrozenSnapshots(rows, [snapshot, snapshot], Date.parse(snapshot.capturedAt) / 1000);
      expect(merged).toEqual([...upstream, { ...original, frozen: true }]);
      expect(merged[1].chainCirculating).not.toBe(snapshot.peggedAssetRow.chainCirculating);
      expect(snapshot.peggedAssetRow).toEqual(original);
    },
  );
});

describe("frozen-snapshot price provenance", () => {
  it("does not republish a captured snapshot price as this run's DefiLlama observation", () => {
    const snapshot = FROZEN_SNAPSHOTS_BY_ID.get("aeur-anchored-coins");
    if (!snapshot) throw new Error("expected the checked-in AEUR frozen snapshot");
    expect(snapshot.capturedAt).toBe("2026-07-08T08:00:33.000Z");
    expect(snapshot.peggedAssetRow).toMatchObject({ price: 1.117990454919679, priceSource: "defillama" });
    expect(snapshot.peggedAssetRow).not.toHaveProperty("priceObservedAt");
    expect(snapshot.peggedAssetRow).not.toHaveProperty("priceUpdatedAt");

    const [captured] = mergeFrozenSnapshots([], [snapshot], Date.parse(snapshot.capturedAt) / 1_000);
    expect(captured?.price).toBe(snapshot.peggedAssetRow.price);
    expect(captured?.priceObservedAt).toBe(Date.parse(snapshot.capturedAt) / 1_000);

    // Intake retains the archive row after its price has aged out.
    const merged = mergeFrozenSnapshots([makePeggedAsset({ price: 1, circulating: { peggedUSD: 1 } })], [snapshot], syncStartSec);
    expect(snapshot.peggedAssetRow.price).toBe(1.117990454919679);
    const { validAssets } = filterStructurallyValidAssets(merged);
    applyTrackedAssetOverrides(validAssets);
    const frozenRow = validAssets.find((asset) => asset.id === "aeur-anchored-coins");
    if (!frozenRow) throw new Error("expected the injected AEUR row to pass structural admission");
    expect(frozenRow.geckoId).toBeUndefined();
    expect(frozenRow.price).toBeNull();

    applyConsensusResults({
      assets: validAssets,
      primaryPriceResults: new Map(),
      validationContexts: createValidationContextResolver(),
      syncStartSec,
      reason: "primary",
    });

    const [published] = normalizeStablecoinsPayload({ peggedAssets: [frozenRow] }, syncStartSec).peggedAssets;

    // R6: the 2026-07-08 captured value was not read from DefiLlama this run, so
    // publication must not claim it as a DefiLlama consensus observation nor date
    // it to the run clock (docs/pricing-pipeline.md#timestamp-semantics).
    expect(published?.price).toBeNull();
    expect(published?.consensusSources ?? []).not.toContain("defillama");
    expect(published?.agreeSources ?? []).not.toContain("defillama");
    expect(published?.priceObservedAt ?? null).not.toBe(syncStartSec);
    expect(published?.priceUpdatedAt ?? null).not.toBe(syncStartSec);
  });
});
