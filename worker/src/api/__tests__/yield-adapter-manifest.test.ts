import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleYieldAdapterManifest } from "../yield-adapter-manifest";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { YIELD_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/yield.generated";
import { METHODOLOGY_HISTORIES } from "@shared/lib/methodology-versions/registry.generated";
import { YIELD_ADAPTER_MANIFEST } from "../../lib/yield-config/yield-config";
import {
  CHAINLINK_NAV_YIELD_CONFIGS,
  CHAINLINK_NAV_YIELD_ENABLED_IDS,
  RATE_DERIVED_CONFIGS,
} from "../../lib/yield-config/yield-config-rate-sources";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import {
  YieldAdapterManifestResponseSchema,
  type YieldAdapterManifestResponse,
} from "@shared/types/yield";

describe("handleYieldAdapterManifest", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 200 JSON with the typed manifest payload", async () => {
    const res = await handleYieldAdapterManifest();
    expect(res.headers.get("Content-Type")).toContain("application/json");

    const body = (await readJsonResponse(res, 200)) as YieldAdapterManifestResponse;
    expect(() => YieldAdapterManifestResponseSchema.parse(body)).not.toThrow();
    // Same plain methodology version as yield rankings.
    expect(body.methodologyVersion).toBe(YIELD_METHODOLOGY_VERSION);
    expect(body.methodologyVersion).not.toContain("v");
    expect(typeof body.updatedAt).toBe("number");
    expect(Array.isArray(body.entries)).toBe(true);
    expect(body.entries.length).toBeGreaterThan(0);
    expect(body.entries.find((entry) =>
      entry.stablecoinId === "sbold-k3-capital" && entry.sourceKey === "price-derived",
    )).toMatchObject({ lifecycle: "quarantined", quarantineReason: expect.stringContaining("verified vault reopening") });

    // C18: the stamp is registry evidence, never the epoch, and it is at least the
    // newest adapter lifecycle review the registry carries.
    const newestReviewSec = Math.max(
      ...YIELD_ADAPTER_MANIFEST.flatMap((entry) => entry.strategies
        .map((strategy) => strategy.lifecycleReason?.since)
        .filter((since): since is string => typeof since === "string")
        .map((since) => Math.floor(Date.parse(`${since}T00:00:00Z`) / 1000))),
    );
    expect(body.updatedAt).toBeGreaterThanOrEqual(newestReviewSec);
    expect(body.updatedAt).toBeGreaterThan(1_700_000_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const newestMethodologySec = Math.max(
      ...METHODOLOGY_HISTORIES["yield"].changelog
        .filter((entry) => entry.effectiveAt <= nowSec)
        .map((entry) => entry.effectiveAt),
    );
    expect(body.updatedAt).toBe(Math.max(newestReviewSec, newestMethodologySec));
  });

  it("serves freshness headers derived from the registry revision", async () => {
    vi.useFakeTimers({ now: 1793750460000 });
    const res = await handleYieldAdapterManifest();
    expect(res.headers.get("X-Data-Age")).toBe("60");
    expect(res.headers.get("Warning")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe(CACHE_PROFILES.standard);
  });

  it("ignores a future methodology revision until its serve-clock activation boundary", async () => {
    const latestEntry = METHODOLOGY_HISTORIES["yield"].changelog.reduce(
      (latest, entry) => entry.effectiveAt > latest.effectiveAt ? entry : latest,
    );
    const priorRevisionSec = Math.max(
      ...METHODOLOGY_HISTORIES["yield"].changelog
        .filter((entry) => entry.effectiveAt < latestEntry.effectiveAt)
        .map((entry) => entry.effectiveAt),
    );
    // Reviews dated after the serve clock are not yet registry revisions.
    const newestReviewSec = Math.max(0,
      ...YIELD_ADAPTER_MANIFEST.flatMap((entry) => entry.strategies
        .map((strategy) => strategy.lifecycleReason?.since)
        .filter((since): since is string => typeof since === "string")
        .map((since) => Math.floor(Date.parse(`${since}T00:00:00Z`) / 1000))
        .filter((since) => since < latestEntry.effectiveAt)),
    );
    vi.useFakeTimers();
    vi.setSystemTime((latestEntry.effectiveAt - 1) * 1000);

    const before = await handleYieldAdapterManifest();
    const beforeBody = (await before.json()) as YieldAdapterManifestResponse;
    expect(beforeBody.updatedAt).toBe(Math.max(newestReviewSec, priorRevisionSec));
    expect(beforeBody.updatedAt).toBeLessThan(latestEntry.effectiveAt);
    expect(Number(before.headers.get("X-Data-Age"))).toBe(latestEntry.effectiveAt - 1 - beforeBody.updatedAt);
    expect(before.headers.get("Warning")).toBeNull();
    expect(before.headers.get("Cache-Control")).toBe(CACHE_PROFILES.standard);

    vi.setSystemTime(latestEntry.effectiveAt * 1000);
    const activated = await handleYieldAdapterManifest();
    const activatedBody = (await activated.json()) as YieldAdapterManifestResponse;
    expect(activatedBody.updatedAt).toBe(Math.max(newestReviewSec, latestEntry.effectiveAt));
    expect(activated.headers.get("X-Data-Age")).toBe("0");
  });

  it("publishes runtime source keys for exact sources instead of synthetic ids", async () => {
    const res = await handleYieldAdapterManifest();
    const body = (await res.json()) as YieldAdapterManifestResponse;

    expect(
      body.entries.find((entry) =>
        entry.stablecoinId === "susde-ethena" &&
        entry.family === "defillama" &&
        entry.sourceKey === YIELD_POOL_MAP["susde-ethena"]
      ),
    ).toBeTruthy();
    expect(
      body.entries.some((entry) => entry.stablecoinId === "susde-ethena" && entry.sourceKey === "defillama:susde-ethena"),
    ).toBe(false);

    for (const stablecoinId of ["buidl-blackrock", "cetes-etherfuse"]) {
      expect(RATE_DERIVED_CONFIGS.some((config) => config.stablecoinId === stablecoinId)).toBe(true);
      expect(
        body.entries.find((entry) =>
          entry.stablecoinId === stablecoinId &&
          entry.family === "rate-derived" &&
          entry.sourceKey === "rate-derived"
        ),
      ).toBeTruthy();
      expect(
        body.entries.some((entry) => entry.stablecoinId === stablecoinId && entry.sourceKey === `rate-derived:${stablecoinId}`),
      ).toBe(false);
    }

    expect(body.entries.some((entry) => entry.stablecoinId === "sdusd-dtrinity")).toBe(false);
  });

  it("keeps disabled and runtime-resolved strategies from pretending to be joinable history keys", async () => {
    const res = await handleYieldAdapterManifest();
    const body = (await res.json()) as YieldAdapterManifestResponse;

    const scrvusdCurrentRate = body.entries.find((entry) =>
      entry.stablecoinId === "scrvusd-curve" &&
      entry.sourceKey === "onchain:scrvusd-curve:scrvusd-current-rate"
    );
    expect(scrvusdCurrentRate).toMatchObject({
      family: "onchain",
      lifecycle: "active",
    });

    const scrvusdQuarantined = body.entries.find((entry) =>
      entry.stablecoinId === "scrvusd-curve" &&
      entry.lifecycle === "quarantined"
    );
    expect(scrvusdQuarantined).toBeUndefined();

    expect(YIELD_VARIANT_MAP["thusd-theo"]).toMatchObject({
      variantSymbol: "sthUSD",
    });
    expect(body.entries.some((entry) => entry.stablecoinId === "thusd-theo")).toBe(false);

    for (const baseAssetId of ["dola-inverse-finance", "gho-aave", "reusd-re-protocol"]) {
      expect(
        body.entries.some((entry) =>
          entry.stablecoinId === baseAssetId &&
          entry.family === "defillama" &&
          entry.sourceKeyPattern === "defillama:<runtime-pool-uuid>"
        ),
      ).toBe(false);
    }
  });

  it("advertises enabled on-chain NAV strategies for all nine CHAINLINK_NAV_YIELD_ENABLED_IDS coins", async () => {
    const res = await handleYieldAdapterManifest();
    const body = (await res.json()) as YieldAdapterManifestResponse;

    expect(CHAINLINK_NAV_YIELD_ENABLED_IDS.size).toBe(9);
    for (const id of CHAINLINK_NAV_YIELD_ENABLED_IDS) {
      const config = CHAINLINK_NAV_YIELD_CONFIGS.find((entry) => entry.stablecoinId === id)!;
      const onchainEntry = body.entries.find(
        (entry) => entry.stablecoinId === id && entry.family === "onchain" && entry.sourceKey === `onchain:${id}`,
      );
      expect(onchainEntry, id).toMatchObject({
        family: "onchain",
        sourceKey: `onchain:${id}`,
        lifecycle: "active",
        project: config.venueProtocol,
        chain: id === "mglo-midas-fasanara" ? "base" : "ethereum",
      });
    }

    // eutbl-spiko advertises BOTH its enabled Chainlink NAV strategy and its EUR rate-derived fallback.
    const eutblStrategies = body.entries.filter((entry) => entry.stablecoinId === "eutbl-spiko");
    expect(eutblStrategies.map((entry) => entry.sourceKey)).toEqual(
      expect.arrayContaining(["onchain:eutbl-spiko", "rate-derived"]),
    );
  });
});
