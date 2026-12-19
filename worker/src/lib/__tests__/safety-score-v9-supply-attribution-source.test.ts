import { describe, expect, it, vi } from "vitest";
import { safetyScoreV9SupplyAttributionExpectedAssetIds } from "../safety-score-v9/supply-attribution";
import { buildSafetyScoreV9InputIdentity } from "@shared/lib/safety-score-v9-input-identity";
import { buildNativeV9InputCacheEntry } from "../safety-score-v9/native-input";
import {
  deploymentSupplyCensusSourceView,
  parseSafetyScoreV9SupplyAttributionSource,
  serializeSafetyScoreV9SupplyAttributionSource,
} from "../safety-score-v9/supply-attribution-source-contract";
import { buildSafetyScoreV9SupplyAttributionSource } from "../safety-score-v9/supply-attribution-source";
import { createNativeSafetyScoreV9FullRegistryInput } from "./fixtures/safety-score-v9-full-registry-input";
import type * as SupplyAttributionContract from "../safety-score-v9/supply-attribution-contract";

const FULL_REGISTRY_INPUT = createNativeSafetyScoreV9FullRegistryInput();

describe("Safety Score V9 supply-attribution source", () => {
  it("projects the exact input to a bounded identity-linked source", async () => {
    const input = FULL_REGISTRY_INPUT;
    const source = buildSafetyScoreV9SupplyAttributionSource(input);
    const value = serializeSafetyScoreV9SupplyAttributionSource(source);
    const parsed = parseSafetyScoreV9SupplyAttributionSource(value);
    const exactEntry = await buildNativeV9InputCacheEntry(
      input,
      buildSafetyScoreV9InputIdentity({
        methodologyVersion: input.methodologyVersion,
        baseInputGenerationId: input.baseInputGenerationId,
        publicationGenerationId: input.sourceGeneration,
      }),
    );

    expect(parsed).toEqual(source);
    expect(safetyScoreV9SupplyAttributionExpectedAssetIds(parsed)).not.toContain("syrupusdt-maple");
    const legacy = { ...parsed, updatedAt: undefined };
    expect(safetyScoreV9SupplyAttributionExpectedAssetIds(legacy)).toContain("syrupusdt-maple");
    expect(parsed).toMatchObject({
      baseInputGenerationId: input.baseInputGenerationId,
      sourceGeneration: input.sourceGeneration,
      registryFingerprint: input.registryFingerprint,
      clockSec: input.clockSec,
    });
    expect(Object.keys(parsed.aggregateCirculatingById).sort()).toEqual(
      parsed.activeAssetIds.filter(
        (assetId) => input.aggregateCirculatingById[assetId] !== undefined,
      ).sort(),
    );
    expect(new TextEncoder().encode(value).byteLength).toBeLessThan(
      exactEntry.uncompressedBytes / 20,
    );
  });

  it("selects the census population only from a projection, never the attribution allowlist", () => {
    const input = FULL_REGISTRY_INPUT;
    const source = buildSafetyScoreV9SupplyAttributionSource(input);
    const projected = parseSafetyScoreV9SupplyAttributionSource({
      ...source,
      censusProjection: {
        activeAssetIds: ["cngn-compliant-naira"],
        aggregateCirculatingById: {
          "cngn-compliant-naira": { circulating: { peggedUSD: 1_000_000 }, observedAtSec: input.clockSec - 60 },
        },
        chainCirculatingById: { "cngn-compliant-naira": {} },
        navPriceById: {},
        pegReferenceById: { "cngn-compliant-naira": { valueUsd: 1.02, asOf: input.clockSec - 30 } },
      },
    });

    const view = deploymentSupplyCensusSourceView(projected);
    expect(view).not.toBeNull();
    expect(view!.activeAssetIds).toEqual(["cngn-compliant-naira"]);
    expect(view!.pegReferenceById).toEqual({ "cngn-compliant-naira": { valueUsd: 1.02, asOf: input.clockSec - 30 } });

    // A source that predates the projection has no population data: the lane
    // must skip by name, not measure the 10-asset attribution allowlist.
    const { censusProjection: _projection, ...legacy } = projected;
    expect(deploymentSupplyCensusSourceView(legacy as typeof projected)).toBeNull();
  });

  it("travels only admissible census peg references and drops unusable rows by name", () => {
    const input = structuredClone(FULL_REGISTRY_INPUT);
    const [validAssetId, nonFiniteAssetId, negativeAsOfAssetId] = input.activeAssetIds;
    const clockSec = input.clockSec;
    const censusRow = {
      circulating: { peggedUSD: 1_000_000 },
      observedAtSec: clockSec - 30,
    };
    input.aggregateCirculatingById = {
      [validAssetId]: censusRow,
      [nonFiniteAssetId]: censusRow,
      [negativeAsOfAssetId]: censusRow,
    };
    input.pegDataById[validAssetId]!.pegReference = {
      valueUsd: 1.02, asOf: clockSec - 10, source: "fx", contributorCount: 0,
    };
    input.pegDataById[nonFiniteAssetId]!.pegReference = {
      valueUsd: Number.NaN, asOf: clockSec - 10, source: "fx", contributorCount: 0,
    };
    input.pegDataById[negativeAsOfAssetId]!.pegReference = {
      valueUsd: 1, asOf: -1, source: "fx", contributorCount: 0,
    };

    const source = buildSafetyScoreV9SupplyAttributionSource(input);

    // Absence stays absence: a malformed reference is unavailable, never 1.
    expect(source.censusProjection?.pegReferenceById).toEqual({
      [validAssetId]: { valueUsd: 1.02, asOf: clockSec - 10 },
    });
  });

  it("rejects malformed serialized and object source payloads", () => {
    expect(() =>
      parseSafetyScoreV9SupplyAttributionSource("{not-json"),
    ).toThrow("Malformed V9 supply-attribution source");
    expect(() =>
      parseSafetyScoreV9SupplyAttributionSource({
        schemaVersion: 1,
        kind: "safety-score-v9-supply-attribution-source",
      }),
    ).toThrow();
  });

  it.each(["overlapping proof lane", "oversized cohort"])(
    "rejects a reviewed registry with an %s before publishing a source",
    async (failure) => {
      const assetIds = failure === "overlapping proof lane"
        ? ["wm-m0"]
        : Array.from({ length: 100 }, (_, index) => `economic-${index}`);
      vi.resetModules();
      // The cohort is checked during module initialization, so each registry needs a fresh import.
      vi.doMock("../safety-score-v9/supply-attribution-contract", async (importOriginal) => ({
        ...await importOriginal<typeof SupplyAttributionContract>(),
        REVIEWED_ECONOMIC_SUPPLY_PLANS: new Map(assetIds.map(assetId => [assetId, {}])),
      }));
      try {
        await expect(import("../safety-score-v9/supply-attribution-source")).rejects.toThrow(
          "Supply attribution reviewed registry exceeds the bounded cohort or overlaps an existing proof lane",
        );
      } finally {
        vi.doUnmock("../safety-score-v9/supply-attribution-contract");
        vi.resetModules();
      }
    },
  );

  it("rejects a runtime route-asset projection that omits a supply-attribution route inventory asset", async () => {
    vi.resetModules();
    vi.doMock("@shared/lib/stablecoins/worker-runtime-projection", async (importOriginal) => ({
      ...await importOriginal<typeof import("@shared/lib/stablecoins/worker-runtime-projection")>(),
      WORKER_RUNTIME_ROUTE_ASSET_IDS: new Set<string>(),
    }));
    try {
      await expect(import("../safety-score-v9/supply-attribution")).rejects.toThrow(
        "Supply attribution route inventory asset is missing from WORKER_RUNTIME_ROUTE_ASSET_IDS",
      );
    } finally {
      vi.doUnmock("@shared/lib/stablecoins/worker-runtime-projection");
      vi.resetModules();
    }
  });
});
