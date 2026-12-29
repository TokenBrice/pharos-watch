import { REDEMPTION_BACKSTOP_NOTES } from "@shared/lib/redemption-backstop-configs/notes";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { describe, expect, it, vi } from "vitest";
import models from "../../data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { buildRedemptionBackstopRegistry, type RedemptionBackstopConfigManifestEntry } from "@shared/lib/redemption-backstop-configs/manifest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveReviewedRedemptionSettlementDelay } from "@shared/lib/redemption-backstop-configs/settlement";
import { resolveRedemptionCostBpsAtNotional, resolveRedemptionPercentageFeeBps } from "@shared/lib/redemption-backstop-configs/shared";
import { REDEMPTION_BACKSTOP_CONFIGS, getRedemptionBackstopConfig, resolveReviewedRedemptionSettlement } from "@shared/lib/redemption-backstops";

const entries = Object.entries(REDEMPTION_BACKSTOP_CONFIGS);
const CLOCK_SEC = Date.UTC(2026, 9, 31) / 1_000;

describe("redemption backstop config consistency", () => {
  it("keeps the display note registry aligned with every configured route", () => {
    expect(Object.keys(REDEMPTION_BACKSTOP_NOTES).sort()).toEqual(Object.keys(REDEMPTION_BACKSTOP_CONFIGS).sort());
    expect(entries.filter(([, config]) => "notes" in config)).toEqual([]);
  });

  // Canonical projections from 4fbdc197 before splitting the display copy from the registry.
  it("preserves the reviewed values and ordered note strings for every coin", { tags: ["nightly"] }, () => {
    expect(sha256Hex(stableJsonStringifyV1(REDEMPTION_BACKSTOP_CONFIGS)))
      .toBe("91d13d15aac4f18b783760b0579f9b5d6ae5fcfef9bb619b4844219ed73dda91");
    expect(sha256Hex(stableJsonStringifyV1(REDEMPTION_BACKSTOP_NOTES)))
      .toBe("3dc6f1e38069cd8964cad50368b6c393082564f5d53ff778f404d02a51f6a42a");
  });

  // PR coverage retains the settlement and route consistency guards below.
  it("preserves every registry entry and its JSON bytes with the original family spreads", { tags: ["nightly"] }, async () => {
    const rebuilt = vi.fn();
    vi.resetModules();
    vi.doMock("../redemption-backstop-configs/factory", async (original) => {
      const { documentedBoundSupplyFull } = await import("../redemption-backstop-configs/shared");
      return {
        ...await original<typeof import("../redemption-backstop-configs/factory")>(),
        createRedemptionConfigBuilders: (base: typeof entries[number][1]) => ({
          define: (row: object) => { rebuilt(); return { ...base, ...row }; },
          reviewed: (date: string, row: object) => ({ ...base, ...documentedBoundSupplyFull(date), ...row }),
        }),
      };
    });
    try {
      const legacy = (await import("../redemption-backstop-configs")).REDEMPTION_BACKSTOP_CONFIGS;
      expect(rebuilt).toHaveBeenCalled();
      expect(Object.keys(legacy)).toEqual(Object.keys(REDEMPTION_BACKSTOP_CONFIGS));
      for (const [id, config] of entries) {
        expect(config, id).toStrictEqual(legacy[id]);
        expect(JSON.stringify(config), id).toBe(JSON.stringify(legacy[id]));
      }
    } finally {
      vi.doUnmock("../redemption-backstop-configs/factory");
      vi.resetModules();
    }
  });

  it("uses every reviewed settlement override as the canonical public model", () => {
    const clockSec = Date.UTC(2026, 9, 8) / 1_000;
    const reviewed = entries.filter(([, config]) => config.v9RouteReviewTerms?.settlementModel != null);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const [id, config] of reviewed) {
      expect(resolveReviewedRedemptionSettlement(config, clockSec), id).toBe(config.v9RouteReviewTerms?.settlementModel);
    }
  });

  it("does not apply a dated completion review override before its evidence date", () => {
    const config = getRedemptionBackstopConfig("kgst-kyrgyz-som")!;
    const reviewed = config.v9RouteReviewTerms!;
    const reviewClockSec = Date.parse(`${reviewed.reviewedAt}T00:00:00Z`) / 1_000;
    for (const clockSec of [reviewClockSec - 1, reviewClockSec + 86_400]) {
      expect(resolveReviewedRedemptionSettlement(config, clockSec)).toBe("days");
      expect(resolveReviewedRedemptionSettlementDelay(reviewed, clockSec)).toBeUndefined();
    }
    const datedCompletionFixture = {
      ...config,
      v9RouteReviewTerms: {
        ...reviewed,
        settlementModel: "atomic" as const,
        settlementDelaySec: 0,
        docs: [...(reviewed.docs ?? []), { label: "settlement", url: "https://example.com", supports: ["settlement" as const] }],
        missingScoringFields: reviewed.missingScoringFields!.filter((field) => field !== "settlement"),
      },
    };
    expect(resolveReviewedRedemptionSettlement(datedCompletionFixture, reviewClockSec - 1)).toBe("days");
    expect(resolveReviewedRedemptionSettlement(datedCompletionFixture, reviewClockSec + 86_400)).toBe("atomic");
  });

  it.each([
    ["unknown", "wars-argentine-peso"],
    ["whitelisted-primary", "axcnh-anchorx vbill-vaneck jaaa-janus-henderson-anemoy"],
    ["verified-customer", "qcad-stablecorp sbc-brale brla-brla-digital xo-exodus mxnb-juno"],
  ])("retains %s access and withheld settlement", (eligibility, ids) => {
    for (const id of ids.split(" ")) {
      const config = REDEMPTION_BACKSTOP_CONFIGS[id]!;
      expect(config.v9RouteReviewTerms?.missingScoringFields).toContain("settlement");
      expect(resolveReviewedRedemptionSettlement(config, CLOCK_SEC)).toBe("days");
      expect(config.holderEligibility).toBe(eligibility);
    }
  });

  it("keeps withheld settlement reviews off every faster-than-days issuer default", () => {
    const violations = entries
      .filter(([, c]) =>
        c.routeFamily === "offchain-issuer" &&
        c.v9RouteReviewTerms?.settlementModel == null &&
        c.v9RouteReviewTerms?.missingScoringFields?.includes("settlement") === true &&
        c.settlementModel !== "days" &&
        c.settlementModel !== "queued")
      .map(([id]) => id);
    expect(violations).toEqual([]);
  });

  it("does not publish USSD's owner-settable BrandedCustodian fee as a fixed zero", () => {
    const config = REDEMPTION_BACKSTOP_CONFIGS["ussd-sonic-labs"]!;
    expect(config.costModel).toMatchObject({ kind: "dynamic-or-unclear", confidence: "formula" });
    expect(resolveRedemptionPercentageFeeBps(config.costModel)).toBeNull();
    expect(resolveRedemptionCostBpsAtNotional(config.costModel, 1_000_000)).toBeNull();
  });

  it("algorithmic backing excludes offchain-issuer route", () => {
    const violations = entries
      .filter(([id, c]) => {
        const meta = TRACKED_META_BY_ID.get(id);
        return meta?.flags.backing === "algorithmic" && c.routeFamily === "offchain-issuer";
      })
      .map(([id]) => id);
    expect(violations).toEqual([]);
  });

  it("delta-neutral protocols must not use supply-full capacity", () => {
    const DELTA_NEUTRAL_KEYWORDS = ["delta-neutral", "delta neutral", "funding rate arbitrage", "COIN-M perpetual short"];

    const violations = entries
      .filter(([id, c]) => {
        const meta = TRACKED_META_BY_ID.get(id);
        if (!meta?.pegMechanism || c.capacityModel.kind !== "supply-full") return false;
        const peg = meta.pegMechanism.toLowerCase();
        return DELTA_NEUTRAL_KEYWORDS.some((kw) => peg.includes(kw.toLowerCase()));
      })
      .map(([id]) => id);
    expect(violations).toEqual([]);
  });

  it("rejects an injected wrong-family manifest before exposing a registry", () => {
    const config = getRedemptionBackstopConfig("usdc-circle")!;
    const manifest: RedemptionBackstopConfigManifestEntry[] = [{
      name: "fixture-queue", filePath: "shared/fixture-queue.ts",
      allowedRouteFamilies: ["queue-redeem"],
      entries: [{ id: "alpha", config, sourceFilePath: "shared/fixture-row.ts" }],
    }];
    expect(() => buildRedemptionBackstopRegistry(manifest)).toThrow();
    expect(buildRedemptionBackstopRegistry([{ ...manifest[0]!, allowedRouteFamilies: [config.routeFamily] }])["alpha"]).toEqual(config);
  });

  it("rejects same-family and cross-family shadowing without mutating source metadata", () => {
    const config = getRedemptionBackstopConfig("usdc-circle")!;
    const replacement = { ...config, settlementModel: "days" as const };
    const manifest: RedemptionBackstopConfigManifestEntry[] = [{
      name: "fixture-issuer", filePath: "shared/fixture-issuer.ts", allowedRouteFamilies: [config.routeFamily],
      entries: [{ id: "alpha", config, sourceFilePath: "shared/base-source.ts" }, { id: "alpha", config: replacement, sourceFilePath: "shared/reviewed-source.ts" }],
    }];
    const authored = structuredClone(manifest);
    expect(() => buildRedemptionBackstopRegistry(manifest)).toThrow(/alpha/);
    expect(manifest).toEqual(authored);
    expect(() => buildRedemptionBackstopRegistry([
      { ...manifest[0]!, entries: [manifest[0]!.entries[0]!] },
      { ...manifest[0]!, name: "other-owner", filePath: "shared/other-owner.ts", entries: [manifest[0]!.entries[1]!] },
    ])).toThrow();
  });

  // --- Cross-family invariants (TG-3) ---

  it("stablecoin-redeem and psm-swap should not use opaque execution", () => {
    const violations = entries.filter(([, c]) => (c.routeFamily === "stablecoin-redeem" || c.routeFamily === "psm-swap") && c.executionModel === "opaque")
      .map(([id, c]) => `${id}: ${c.routeFamily} + opaque`);
    expect(violations).toEqual([]);
  });

  it("expanded shared configs receive per-coin reviewed docs instead of shared first-id docs", () => {
    // Each group is one `defineBatch` in offchain-issuer/documented-entitlements.ts whose
    // members carry their own reviewed sources. Inheriting the batch's first-id
    // docs would repeat one URL across siblings.
    const expandedDocGroups = [
      ["usyc-hashnote", "a7a5-old-vector"],
      ["zarp-zarp", "cetes-etherfuse"],
      ["audx-aussie-dollar-token", "brl1-brl1", "cngn-compliant-naira", "reur-royal-euro", "wars-argentine-peso", "eusd-telcoin", "rusd-royal-dollar"],
    ] as const;

    for (const group of expandedDocGroups) {
      const urls = group.map((id) => REDEMPTION_BACKSTOP_CONFIGS[id]?.docs?.[0]?.url);
      for (const [index, url] of urls.entries()) {
        expect(url, group[index]).toMatch(/^https:\/\/\S+$/);
      }
      expect(new Set(urls).size, group.join(",")).toBe(group.length);
    }
  });

  // Registry-derived invariants cannot catch a curation edit that swaps a coin
  // onto another family the same module also allows (psm-and-basket permits
  // both). These reviewed rows pin the published route shape by value.
  it.each([
    ["usdc-circle", "offchain-issuer", "supply-full", "dynamic-or-unclear"],
    ["usdcv-societe-generale-forge", "offchain-issuer", "supply-full", "dynamic-or-unclear"],
    ["chfau-allunity", "offchain-issuer", "supply-full", "fee-bps"],
    ["m-m0", "offchain-issuer", "supply-full", "dynamic-or-unclear"],
    ["usdcx-movement", "queue-redeem", "unquantified", "dynamic-or-unclear"],
    ["usdon-ondo", "psm-swap", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["swanusd-swan", "psm-swap", "reserve-sync-metadata", "fee-bps"],
    ["dai-makerdao", "psm-swap", "reserve-sync-metadata", "fee-bps"],
    ["usds-sky", "psm-swap", "reserve-sync-metadata", "fee-bps"],
    ["gho-aave", "psm-swap", "reserve-sync-metadata", "fee-bps"],
    ["lisusd-lista", "psm-swap", "supply-ratio", "fee-bps"],
    ["usdd-tron-dao-reserve", "psm-swap", "reserve-sync-metadata", "fee-bps"],
    ["honey-berachain", "basket-redeem", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["eusd-electronic-usd", "basket-redeem", "reserve-sync-metadata", "fee-bps"],
    ["usde-ethena", "stablecoin-redeem", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["ousd-origin-protocol", "stablecoin-redeem", "supply-full", "fee-bps"],
    ["frxusd-frax", "stablecoin-redeem", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["nusd-nexus", "stablecoin-redeem", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["usdxl-last", "psm-swap", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["usdn-smardex", "collateral-redeem", "reserve-sync-metadata", "dynamic-or-unclear"],
    ["pusd-polymarket", "stablecoin-redeem", "unquantified", "fee-bps"],
    // RD-2b (2026-12-07): the erc4626-instant execution certificates are consumed
    // only by the V9 exit lane; no executable-observer registry entry exists for
    // that model, and policies.ts withholds each adapter's reserve telemetry, so
    // the standalone route stays unquantified rather than inheriting either.
    ["fliteusd-fluid", "stablecoin-redeem", "unquantified", "dynamic-or-unclear"],
    ["krusdc-keyrock", "stablecoin-redeem", "unquantified", "dynamic-or-unclear"],
    ["steakusdg-steakhouse", "stablecoin-redeem", "unquantified", "dynamic-or-unclear"],
    ["steakeurcv-steakhouse", "stablecoin-redeem", "unquantified", "dynamic-or-unclear"],
    ["svzchf-frankencoin", "stablecoin-redeem", "unquantified", "dynamic-or-unclear"],
  ] as const)("%s keeps its reviewed route shape (%s / %s / %s)", (id, routeFamily, capacityKind, costKind) => {
    const config = REDEMPTION_BACKSTOP_CONFIGS[id];
    expect(config?.routeFamily).toBe(routeFamily);
    expect(config?.capacityModel.kind).toBe(capacityKind);
    expect(config?.costModel.kind).toBe(costKind);
  });

  it("binds frxUSD to the reviewed primary custodian payout", () => {
    const id = "frxusd-frax";
    const review = models.reviews.find((r) => r.identity.assetId === id)!;
    expect(review.producer.externalShareToken?.primaryRedemptionRouteId).toBe("redemption:frxusd-frax:stablecoin-redeem");
    expect(review.identity.outputAssetKeys).toEqual(["usdc-circle"]);
    expect(getRedemptionBackstopConfig(id)?.capacityModel).toEqual({ kind: "reserve-sync-metadata", requiredOutputAssetKeys: review.identity.outputAssetKeys });
  });

  it("keeps the two iUSD pool choices diagnostic", () => {
    expect(getRedemptionBackstopConfig("iusd-indigo-protocol")).toMatchObject({
      unresolvedOutputAssetKeys: ["usdc-circle", "usdrf-realfi"],
      capacityModel: { kind: "supply-ratio", confidence: "heuristic" },
      costModel: { feeBps: 50 },
    });
  });

  it("binds swanUSD's PSM exit to the same-run freePsmAssets telemetry, never to supply", () => {
    const config = REDEMPTION_BACKSTOP_CONFIGS["swanusd-swan"]!;
    expect(config.outputAssets).toEqual(["usds-sky"]);
    expect(config.capacityModel).toEqual({ kind: "reserve-sync-metadata", basis: "live-direct-telemetry", requiredOutputAssetKeys: ["usds-sky"] });
    expect(config.v9RouteReviewTerms).toBeUndefined();
    expect(config.capacityModel).not.toHaveProperty("fallbackRatio");
    expect(config.capacityModel).not.toHaveProperty("fallbackUsd");
    for (const doc of config.docs ?? []) expect(doc.supports?.length, doc.url).toBeGreaterThan(0);
    expect(REDEMPTION_BACKSTOP_NOTES["swanusd-swan"]?.some((note) => note.includes("redeem(borrower"))).toBe(true);
  });

  it("non-issuer documented supply-full routes do not force issuer-term capacity basis", () => {
    const violations = entries
      .filter(([, c]) => c.capacityModel.kind === "supply-full" && c.capacityModel.basis === "issuer-term-redemption" && c.routeFamily !== "offchain-issuer" && c.routeFamily !== "stablecoin-redeem")
      .map(([id, c]) => `${id}: ${c.routeFamily}`);
    expect(violations).toEqual([]);
  });

  it("pins pusd-polymarket unresolved USDC.e output and susdf-falcon cooldownQueue", () => {
    const pusd = REDEMPTION_BACKSTOP_CONFIGS["pusd-polymarket"]!;
    expect(pusd.outputAssets).toBeUndefined();
    expect(pusd).toMatchObject({ routeStatus: "unknown", unresolvedOutputAssetKeys: ["asset:polygon:usdc-e", "usdc-circle"], capacityModel: { kind: "unquantified" } });
    expect(REDEMPTION_BACKSTOP_CONFIGS["susdf-falcon"]?.cooldownQueue).toBe(true);
  });

});
