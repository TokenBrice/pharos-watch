import { describe, expect, it } from "vitest";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import type { StablecoinMeta } from "../../../types/stablecoin-meta-schemas";
import { STABLECOIN_META_FIELD_AUDIENCE } from "../field-audience";
import {
  projectWorkerRuntimeCoin,
  WORKER_RUNTIME_ROUTE_ASSET_IDS,
} from "../worker-runtime-projection";
import { WORKER_TRACKED_META_BY_ID } from "../worker-runtime-registry";

describe("worker-runtime projection driven by STABLECOIN_META_FIELD_AUDIENCE", () => {
  it("excludes every workerRuntime: false field from projected output even when populated", () => {
    const excludedFields = (Object.entries(STABLECOIN_META_FIELD_AUDIENCE) as [Extract<keyof StablecoinMeta, string>, { workerRuntime: boolean }][])
      .filter(([, audience]) => !audience.workerRuntime)
      .map(([field]) => field);
    expect(excludedFields.length).toBeGreaterThan(20);

    const synthetic: Record<string, unknown> = {
      ...makeStablecoinMeta({
        id: "fixture-usd",
        symbol: "FUSD",
        name: "Fixture USD",
      }),
    };
    for (const field of excludedFields) {
      synthetic[field] = `synthetic-${field}`;
    }
    const projected = projectWorkerRuntimeCoin(synthetic as StablecoinMeta, 0);
    for (const field of excludedFields) {
      expect(Object.hasOwn(projected, field), `excluded field ${field} leaked into Worker runtime projection`).toBe(false);
    }
  });

  it("includes usdc-circle in WORKER_RUNTIME_ROUTE_ASSET_IDS and projects its native routes", () => {
    expect(WORKER_RUNTIME_ROUTE_ASSET_IDS.has("usdc-circle")).toBe(true);
    const usdc = WORKER_TRACKED_META_BY_ID.get("usdc-circle");
    expect(usdc?.bridgeRouteRisk?.routes?.length).toBeGreaterThan(0);
    const ethNative = usdc?.bridgeRouteRisk?.routes?.find(
      (route) => route.destinationChain === "ethereum" && route.issuanceModel === "native-issuance",
    );
    expect(ethNative).toMatchObject({
      destinationChain: "ethereum",
      reviewDisposition: "reviewed",
      issuanceModel: "native-issuance",
      routeClass: "native",
      semantics: "native-mint",
    });
  });

  it("validates required identity fields fail-closed", () => {
    expect(() => projectWorkerRuntimeCoin({} as StablecoinMeta, 0)).toThrow(/invalid or missing id/);
    expect(() => projectWorkerRuntimeCoin({ id: "x" } as StablecoinMeta, 1)).toThrow(/invalid or missing symbol/);
    expect(() => projectWorkerRuntimeCoin({ id: "x", symbol: "X" } as StablecoinMeta, 2)).toThrow(/invalid or missing name/);
    expect(() => projectWorkerRuntimeCoin({ id: "x", symbol: "X", name: "X" } as StablecoinMeta, 3)).toThrow(/invalid or missing flags\.pegCurrency/);
  });
});
