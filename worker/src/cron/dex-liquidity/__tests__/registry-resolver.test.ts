import { describe, expect, it } from "vitest";
import type { StagedPool } from "../../dex-discovery/types";
import { resolveRegistryPools } from "../registry-resolver";

const NOW = 1_800_000_000;
function row(overrides: Partial<StagedPool> = {}): StagedPool {
  return {
    stablecoinId: "usdt-tether", poolId: "solana:MixedCasePool", source: "direct_api",
    chain: "solana", protocol: "orca", dexId: "orca", symbol: "USDT/USDC",
    tvlUsd: 100_000, volume24h: 500, qualityMultiplier: null, poolType: null,
    feeTier: null, balanceRatio: null, isStable: null, baseToken: null,
    quoteToken: null, quoteSymbol: null, priceUsd: null, lockedLiqPct: null,
    rawJson: null, discoveredAt: NOW - 86400, refreshedAt: NOW, ...overrides,
  };
}

describe("resolveRegistryPools", () => {
  it("ignores retired rows even in a mixed-source registry view", () => {
    const legacy = row({ source: "dl", priceUsd: 1, volume24h: 1000 });
    const current = row({ source: "cg_onchain", priceUsd: null, volume24h: null });
    expect(resolveRegistryPools([legacy], NOW)).toEqual([]);
    expect(resolveRegistryPools([legacy, current], NOW)).toMatchObject([
      { value: current, price: null, volume: null, sources: ["cg_onchain"] },
    ]);
  });

  it("prefers trust through the inclusive 24h boundary, then the fresh source", () => {
    const trusted = row({ refreshedAt: NOW - 86400 });
    const secondary = row({ source: "cg_onchain", tvlUsd: 200_000 });
    expect(resolveRegistryPools([secondary, trusted], NOW)[0].value).toBe(trusted);
    expect(resolveRegistryPools([secondary, trusted], NOW + 1)[0].value).toBe(secondary);
  });

  it("falls back to freshness rather than trust when all values are aged", () => {
    const old = row({ refreshedAt: NOW - 100_000 });
    const newer = row({ source: "dexscreener", refreshedAt: NOW - 90_000 });
    expect(resolveRegistryPools([old, newer], NOW)[0].value).toBe(newer);
  });

  it("does not let a trusted NULL suppress a fresh value, and leaves NULL-only pools unvalued", () => {
    const nullValue = row({ tvlUsd: null });
    const measured = row({ source: "cg_onchain", refreshedAt: NOW - 60 });
    expect(resolveRegistryPools([nullValue, measured], NOW)[0].value).toBe(measured);
    const freshestNull = row({ source: "dexscreener", tvlUsd: null, refreshedAt: NOW + 1 });
    expect(resolveRegistryPools([nullValue, freshestNull], NOW + 1)[0].value).toBe(freshestNull);
  });

  it("selects price independently with its original source and its own day-fresh fence", () => {
    const value = row();
    const price = row({ source: "cg_onchain", priceUsd: 0.999, refreshedAt: NOW - 86400 });
    const view = resolveRegistryPools([price, value], NOW)[0];
    expect(view.value).toBe(value);
    expect(view.price).toBe(price);
    expect(view.price?.source).toBe("cg_onchain");
    expect(resolveRegistryPools([price, value], NOW + 1)[0].price).toBeNull();
  });

  it("takes volume from the most trusted day-fresh reading, then the 72h admission window, then the freshest", () => {
    const trustedAged = row({ refreshedAt: NOW - 60 * 3600 });
    const secondaryFresh = row({ source: "cg_onchain", refreshedAt: NOW - 2 * 3600 });
    const unreadTrusted = row({ source: "direct_api", volume24h: null });
    expect(resolveRegistryPools([trustedAged, secondaryFresh, unreadTrusted], NOW)[0].volume).toBe(secondaryFresh);
    const secondaryAdmitted = row({ source: "cg_onchain", refreshedAt: NOW - 72 * 3600 });
    expect(resolveRegistryPools([secondaryAdmitted, trustedAged], NOW)[0].volume).toBe(trustedAged);
    const stale = row({ refreshedAt: NOW - 100 * 3600 });
    const staleNewer = row({ source: "dexscreener", refreshedAt: NOW - 80 * 3600 });
    expect(resolveRegistryPools([stale, staleNewer], NOW)[0].volume).toBe(staleNewer);
  });

  it("rejects future rows whole rather than accepting their TVL, price or metadata", () => {
    const future = row({ refreshedAt: NOW + 240, priceUsd: 999, baseToken: "future-token" });
    const valid = row({ source: "dexscreener", refreshedAt: NOW - 3600 });
    const view = resolveRegistryPools([future, valid], NOW)[0];
    expect(view.value).toBe(valid);
    expect(view.volume).toBe(valid);
    expect(view.price).toBeNull();
    expect(view.metadata.baseToken).toBeNull();
    expect(view.sources).toEqual(["dexscreener"]);
    expect(view.lastSeenAt).toBe(valid.refreshedAt);
    expect(resolveRegistryPools([future], NOW)).toEqual([]);
  });

  it("keeps current explicit zeros measured while absent readings stay unavailable", () => {
    const missing = row({ volume24h: null });
    const zero = row({ source: "cg_onchain", volume24h: 0, refreshedAt: NOW - 1 });
    expect(resolveRegistryPools([missing], NOW)[0].volume).toBeNull();
    expect(resolveRegistryPools([missing, zero], NOW)[0].volume).toBe(zero);
    expect(resolveRegistryPools([row({ volume24h: 0 })], NOW)[0].volume?.volume24h).toBe(0);
  });

  it("does not let a stale September zero displace a current explicit zero", () => {
    const stale = row({ volume24h: 0, refreshedAt: 1_790_580_553 });
    const current = row({ source: "dexscreener", volume24h: 0, refreshedAt: NOW - 3600 });
    expect(resolveRegistryPools([stale, current], NOW)[0].volume).toBe(current);
    expect(resolveRegistryPools([stale], NOW)[0].volume).toBe(stale);
  });

  it("borrows the token tuple from one complete witness, not opposite partial orientations", () => {
    const view = resolveRegistryPools([
      row({ baseToken: "A", quoteSymbol: "WRONG" }),
      row({ source: "cg_onchain", baseToken: "B", quoteToken: "A", quoteSymbol: "TOKEN_A" }),
      row({ source: "dexscreener", baseToken: "A", quoteToken: "B", quoteSymbol: "TOKEN_B" }),
    ], NOW)[0];
    expect(view.metadata).toMatchObject({ baseToken: "B", quoteToken: "A", quoteSymbol: "TOKEN_A" });
  });

  it("resolves ties and output order independently of input order without lowercasing native ids", () => {
    const rows = [
      row({ source: "gecko_terminal", priceUsd: 1 }),
      row({ source: "cg_onchain", priceUsd: 0.999 }),
      row({ poolId: "solana:mixedcasepool" }),
      row({ stablecoinId: "aaa", poolId: "solana:Other" }),
    ];
    const resolved = resolveRegistryPools(rows, NOW);
    expect(resolveRegistryPools([...rows].reverse(), NOW)).toEqual(resolved);
    expect(resolved.map((view) => [view.stablecoinId, view.poolId])).toEqual([
      ["aaa", "solana:Other"], ["usdt-tether", "solana:MixedCasePool"], ["usdt-tether", "solana:mixedcasepool"],
    ]);
    expect(resolved[1].value.source).toBe("cg_onchain");
    expect(resolved[1].price?.source).toBe("cg_onchain");
    expect(resolveRegistryPools([rows[0], { ...rows[1], refreshedAt: NOW - 1 }], NOW)[0].value.source).toBe("gecko_terminal");
  });
});
