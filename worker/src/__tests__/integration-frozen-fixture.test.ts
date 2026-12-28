import { describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeApiRequest } from "../test-helpers/__shared/auth";
import type * as MintBurnRpc from "../lib/mint-burn-pipeline/rpc";

// Keep the real registry derivation and lifecycle predicates; replace only its input catalog.
vi.mock("@shared/data/stablecoins/canonical-order.json", () => ({ default: ["fixture-active", "fixture-frozen"] }));
vi.mock("@shared/data/stablecoins/coins.generated.json", async () => {
  // The hoisted catalog mock must load its builder before static test imports initialize.
  const { makeStablecoinMeta } = await import("@shared/test-utils/stablecoin");
  return { default: [
    makeStablecoinMeta({ id: "fixture-active", status: "active" }),
    makeStablecoinMeta({
      id: "fixture-frozen",
      status: "frozen",
      reserves: [{ name: "Archived Treasury holdings", pct: 100, risk: "low" }],
      liveReservesConfig: {
        adapter: "infinifi", version: 1, semantics: "protocol-reserve",
        inputs: { primary: { kind: "http-json", url: "https://example.com/reserves" } },
      },
    }),
  ] };
});
vi.mock("@shared/data/stablecoins/coins.worker-runtime.generated.json", async () => {
  // Both real registry derivations must see the same lifecycle fixture. Live
  // feeds retain full flags/config/display reserves in the Worker projection.
  const { default: catalog } = await import("@shared/data/stablecoins/coins.generated.json");
  return { default: catalog };
});
vi.mock("../lib/mint-burn-contracts", () => ({
  MINT_BURN_CONFIGS: [{
    stablecoinId: "fixture-frozen",
    chain: { chainId: "ethereum", type: "evm" },
    contractAddress: "0x0000000000000000000000000000000000000001",
  }],
}));
// Backfills now require an admitted finalized head, not the raw chain tip.
vi.mock("../lib/mint-burn-pipeline/rpc", async (importOriginal) => ({
  ...await importOriginal<typeof MintBurnRpc>(),
  getMintBurnFinalizedHead: vi.fn(async () => ({
    number: 22_000_000,
    timestamp: 1_700_000_000,
    hash: `0x${"a".repeat(64)}`,
  })),
}));

import { shouldCloseOrphanedDepeg } from "../cron/depeg-detection/repair";
import { computeDexPruneSet } from "../cron/dex-liquidity/persistence";
import { computeStressSignalPruneIds } from "../lib/dews/persistence";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";
import { WORKER_ACTIVE_IDS, WORKER_READABLE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { handleStablecoinReserves } from "../api/stablecoin-reserves";
import { handleBackfillMintBurn } from "../../scripts/backfills/backfill-mint-burn";

describe("frozen lifecycle consumers", () => {
  it("orphan-close policy preserves frozen coins but closes missing active coins", () => {
    expect(shouldCloseOrphanedDepeg("fixture-frozen", new Set())).toBe(false);
    expect(shouldCloseOrphanedDepeg("fixture-active", new Set())).toBe(true);
  });

  it("backfill handler rejects a frozen configured coin without database writes", async () => {
    const request = makeApiRequest("https://operator.invalid/jobs/backfill-mint-burn", {
      method: "POST",
      adminKey: "operator",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configKey: "ethereum-0x0000000000000000000000000000000000000001" }),
    });
    const db = mockD1([]);
    const response = await handleBackfillMintBurn({
      db, request, url: new URL(request.url), trustedAdmin: true, alchemyApiKey: "alchemy-key",
    });
    expect(response.status).toBe(403);
    expect(db.getHistory()).toEqual([]);
  });

  it("DEX prune policy preserves frozen coins and removes unknown coins", () => {
    expect(computeDexPruneSet(new Set(["fixture-frozen", "zombie-coin"]))).toEqual(new Set(["zombie-coin"]));
  });

  it("DEWS prune policy preserves frozen coins and removes unknown coins", () => {
    expect(computeStressSignalPruneIds(new Set(["fixture-frozen", "zombie"]), new Set())).toEqual(new Set(["zombie"]));
  });

  it("PSI eligibility includes the active control and excludes the frozen control", () => {
    expect(PSI_ELIGIBLE_META_BY_ID.has("fixture-active")).toBe(true);
    expect(PSI_ELIGIBLE_META_BY_ID.has("fixture-frozen")).toBe(false);
  });

  it("reserves handler reads preserved reserve data for a frozen coin", async () => {
    expect(WORKER_READABLE_IDS.has("fixture-frozen")).toBe(true);
    expect(WORKER_ACTIVE_IDS.has("fixture-frozen")).toBe(false);
    const db = mockD1([
      { match: "FROM reserve_composition", matchBinds: ["fixture-frozen"], rows: [] },
      { match: "FROM reserve_sync_state", matchBinds: ["fixture-frozen"], rows: [] },
    ]);
    const response = await handleStablecoinReserves(db, "fixture-frozen");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      stablecoinId: "fixture-frozen",
      mode: "curated-fallback",
      reserves: [{ name: "Archived Treasury holdings", pct: 100, risk: "low" }],
    });
  });
});

describe("dex-liquidity prune set", () => {
  it("preserves explicitly tracked ids and the __global__ aggregate", () => {
    const allDbIds = new Set(["usdt-tether", "usr-resolv", "zombie-coin", "__global__"]);
    const trackedIds = new Set(["usdt-tether", "usr-resolv"]);
    const prune = computeDexPruneSet(allDbIds, trackedIds);
    expect(prune).toEqual(new Set(["zombie-coin"]));
    expect(prune.has("usr-resolv")).toBe(false);
    expect(prune.has("__global__")).toBe(false);
  });
});
