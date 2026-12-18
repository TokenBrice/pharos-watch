import { describe, expect, it } from "vitest";
import YIELD_RISK_RATIONALES from "@shared/data/yield-source-risk-rationales.json";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import YIELD_RISK_EVIDENCE from "@shared/data/yield-source-risk-evidence.json";
import {
  YIELD_DEPENDENCY_CONCENTRATION,
  YIELD_RISK_CONFIG,
  YIELD_RISK_CONFIG_PROTOCOLS,
  YIELD_VARIANT_CHILD_VENUE_PROTOCOLS,
  findStaleVenueRiskScoresByEntries,
  resolveDependencyConcentration,
  resolveReviewedYieldRiskConfig,
  venueRiskTierOf,
} from "@shared/lib/yield-source-risk-registry";

// Structural-integrity gate for the canonical shared/lib registry. Worker
// publication code and the frontend both consume these reviewed values, so
// registry shape, evidence coverage, and resolver behavior are checked here rather
// than through a worker re-export shim. [Q-254]
describe("yield-source-risk-registry (shared/lib structural integrity)", () => {
  it("has a config entry for every enrolled protocol with 5 finite 1..5 category scores", () => {
    expect(YIELD_RISK_CONFIG_PROTOCOLS.length).toBeGreaterThan(0);
    for (const protocol of YIELD_RISK_CONFIG_PROTOCOLS) {
      const config = YIELD_RISK_CONFIG[protocol];
      expect(config, protocol).toBeDefined();
      for (const category of ["audits", "centralization", "fundsManagement", "liquidity", "operational"] as const) {
        const score = config.scores[category];
        expect(Number.isFinite(score), `${protocol}.${category}`).toBe(true);
        expect(score, `${protocol}.${category}`).toBeGreaterThanOrEqual(1);
        expect(score, `${protocol}.${category}`).toBeLessThanOrEqual(5);
      }
      expect(config).not.toHaveProperty("rationale");
      expect(YIELD_RISK_RATIONALES[protocol].trim().length, protocol).toBeGreaterThan(0);
      expect("evidence" in config, protocol).toBe(false);
      expect("reviewCadence" in config, protocol).toBe(false);
    }
  });

  it("keeps review evidence in 1:1 key lockstep with the runtime registry", () => {
    expect(Object.keys(YIELD_RISK_EVIDENCE)).toEqual([...YIELD_RISK_CONFIG_PROTOCOLS]);
    for (const protocol of YIELD_RISK_CONFIG_PROTOCOLS) {
      expect(YIELD_RISK_EVIDENCE[protocol].length, protocol).toBeGreaterThan(0);
    }
  });


  it("derives the expected tier for representative calibration anchors", () => {
    // aave-v3: blue-chip money market → low. morpho-blue: shared Morpho scores → medium.
    expect(venueRiskTierOf(YIELD_RISK_CONFIG["aave-v3"])).toBe("low");
    expect(venueRiskTierOf(YIELD_RISK_CONFIG["morpho-blue"])).toBe("medium");
    expect(resolveReviewedYieldRiskConfig("aave-v3")).toBe(YIELD_RISK_CONFIG["aave-v3"]);
    expect(resolveReviewedYieldRiskConfig("compound")).toBe(YIELD_RISK_CONFIG["compound-v3"]);
    expect(resolveReviewedYieldRiskConfig("unreviewed-protocol")).toBeNull();
    expect(resolveReviewedYieldRiskConfig(null)).toBeNull();
  });

  it("resolves every variant child identity to a reviewed lending venue", () => {
    // Venues whose review has not landed yet publish their issuing protocol and
    // stay `unknown` (PYS-neutral) until the coverage queue clears them. The
    // 2026-12-06 Y4a review cleared `frax` (sfrxUSD), so the set is empty.
    const UNREVIEWED_VENUES = new Set<string>();
    const children = Object.entries(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS);
    expect(children.length).toBeGreaterThan(0);
    for (const [childId, venue] of children) {
      expect(venue, childId).not.toBe("");
      const config = resolveReviewedYieldRiskConfig(venue);
      if (UNREVIEWED_VENUES.has(venue)) {
        // No reviewed config yet: the row publishes its issuing protocol, and the
        // venue tier stays PYS-neutral instead of borrowing a curated score.
        expect(config, childId).toBeNull();
      } else {
        expect(config, `${childId} -> ${venue}`).not.toBeNull();
        expect(venueRiskTierOf(config!), childId).not.toBe("unknown");
      }
    }
    // October wave anchors: the curator/brand is not the lending venue.
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["senpyusdmain-sentora"]).toBe("morpho-blue");
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["syrupusdg-maple"]).toBe("maple");
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["susdat-saturn"]).toBeUndefined();
  });

  it("resolves the A8 venue slugs and every variant child id", () => {
    // DeFiLlama project slugs that name an already-reviewed venue: the 11
    // `pendle-v2` rows and the legacy sDAI pool otherwise publish unknown tiers.
    expect(resolveReviewedYieldRiskConfig("pendle-v2")).toBe(YIELD_RISK_CONFIG.pendle);
    expect(resolveReviewedYieldRiskConfig("sdai")).toBe(YIELD_RISK_CONFIG["spark-savings"]);
    expect(resolveReviewedYieldRiskConfig("centrifuge-protocol")).toBe(YIELD_RISK_CONFIG.centrifuge);
    expect(venueRiskTierOf(resolveReviewedYieldRiskConfig("centrifuge-protocol")!)).toBe("medium");

    // Child wrappers whose `onchain:<childId>` / `linked-variant:<childId>` rows
    // carry no venue in the key: the child-id map is their only venue source.
    for (const childId of [
      "stusds-sky",
      "susds-sky",
      "stcusd-cap",
      "scrvusd-curve",
      "savusd-avant",
      "sfrxusd-frax",
      "susn-noon",
      "susde-ethena",
      "wsrusd-reservoir",
    ]) {
      const venue = YIELD_VARIANT_CHILD_VENUE_PROTOCOLS[childId];
      expect(venue, childId).toBeTruthy();
      const reviewed = resolveReviewedYieldRiskConfig(venue);
      // A reviewed venue must derive a real tier; an unreviewed one stays unknown
      // (never backfilled) but still publishes a venue instead of null.
      if (reviewed) expect(venueRiskTierOf(reviewed), childId).not.toBe("unknown");
    }
    expect(resolveReviewedYieldRiskConfig(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["susds-sky"]))
      .toBe(YIELD_RISK_CONFIG["spark-savings"]);
    expect(resolveReviewedYieldRiskConfig(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["stcusd-cap"]))
      .toBe(YIELD_RISK_CONFIG.cap);
  });

  it("resolves the 2026-12-06 coverage-audit venues to their calibrated tiers", () => {
    // Wave 3B Packet Y4a: the ten largest `venue-risk-config-missing` projects.
    // HyperCore lending (no public audit, Foundation validator plurality), the
    // uncollateralized Accountable borrower vaults, Apyx's unverified STRC-backed
    // apxUSD, infiniFi's fractional-reserve farms, Lagoon's curator-controlled
    // async vaults and Aegis's admin-Safe custody stack land in `high`; the Aave
    // fork, tokenized MMF, Fluid Lite and Frax land in `medium`.
    const expectedTiers = {
      tydro: "medium",
      "hyperliquid-earn": "high",
      accountable: "high",
      "apyx-protocol": "high",
      spiko: "medium",
      infinifi: "high",
      "fluid-lite": "medium",
      lagoon: "high",
      frax: "medium",
      "aegis-yusd": "high",
    } as const;
    for (const protocol of Object.keys(expectedTiers) as (keyof typeof expectedTiers)[]) {
      const config = resolveReviewedYieldRiskConfig(protocol);
      expect(config, protocol).toBe(YIELD_RISK_CONFIG[protocol]);
      expect(venueRiskTierOf(config!), protocol).toBe(expectedTiers[protocol]);
    }
    // `frax` is now reviewed, so sfrxUSD derives a real venue tier instead of
    // publishing PYS-neutral unknown; Wave 3B Tier-1 children also map to their
    // reviewed venues.
    for (const [childId, expectedVenue, expectedTier] of [
      ["sfrxusd-frax", "frax", "medium"],
      ["sfrax-frax", "frax", "medium"],
      ["aa-falconx-mev-capital", "pareto-credit", "high"],
      ["syusd-aegis", "aegis-yusd", "high"],
      ["autousd-auto-finance", "autofinance", "medium"],
      ["cusdo-openeden", "openeden-usdo", "medium"],
      ["fxsave-f-x-protocol", "fx-protocol", "medium"],
      ["siusd-infinifi", "infinifi", "high"],
      ["fliteusd-fluid", "fluid-lite", "medium"],
    ] as const) {
      const venue = YIELD_VARIANT_CHILD_VENUE_PROTOCOLS[childId];
      expect(venue, childId).toBe(expectedVenue);
      const config = resolveReviewedYieldRiskConfig(venue);
      expect(config, childId).toBe(YIELD_RISK_CONFIG[expectedVenue]);
      expect(venueRiskTierOf(config!), childId).toBe(expectedTier);
    }
  });

  it("resolves the 2026-12-07 coverage-audit venues to their calibrated tiers", () => {
    // Wave 3B Packet Y4b: the remaining coverage-audit venues plus mellow-core.
    // Mystic's single-key Morpho vault control and GAIB's issuer-NAV financing
    // vault land in `high`; the tokenized funds, the f(x) stability pool, the
    // Sui/Solana lending venues, the Autopool and the Mellow MetaVault land in
    // `medium`.
    const expectedTiers = {
      "circle-usyc": "medium",
      "fx-protocol": "medium",
      "vaneck-treasury-fund": "medium",
      current: "medium",
      "openeden-tbill": "medium",
      "mystic-finance-lending": "high",
      gaib: "high",
      autofinance: "medium",
      save: "medium",
      "mellow-core": "medium",
    } as const;
    for (const protocol of Object.keys(expectedTiers) as (keyof typeof expectedTiers)[]) {
      const config = resolveReviewedYieldRiskConfig(protocol);
      expect(config, protocol).toBe(YIELD_RISK_CONFIG[protocol]);
      expect(venueRiskTierOf(config!), protocol).toBe(expectedTiers[protocol]);
    }
  });

  it("resolves the Wave 4-YR Batch 1 newly surfaced venues and Dolomite tier update", () => {
    const expectedTiers = {
      concentrator: "medium",
      "flying-tulip-ftusd": "high",
      "midas-rwa": "medium",
      onre: "high",
      dolomite: "high",
    } as const;
    for (const protocol of Object.keys(expectedTiers) as (keyof typeof expectedTiers)[]) {
      const config = resolveReviewedYieldRiskConfig(protocol);
      expect(config, protocol).toBe(YIELD_RISK_CONFIG[protocol]);
      expect(venueRiskTierOf(config!), protocol).toBe(expectedTiers[protocol]);
    }
  });

  it("resolves reviewer-set dependency concentration by stablecoin id", () => {
    // Sky remains yvUSDC's largest ecosystem after allocation diversification.
    const yvusdc = resolveDependencyConcentration("yvusdc-yearn");
    expect(yvusdc?.ecosystem).toBe("Sky");
    expect(yvusdc?.severity).toBe("low");
    expect(resolveDependencyConcentration("usdc-circle")).toBeNull();
    expect(resolveDependencyConcentration(null)).toBeNull();
  });

  it("requires real, non-future UTC review dates for both registries", () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const registry of [YIELD_RISK_CONFIG, YIELD_DEPENDENCY_CONCENTRATION]) {
      for (const [id, { reviewedAt }] of Object.entries(registry)) {
        expect(isValidIsoDateOnly(reviewedAt) && reviewedAt <= today, id).toBe(true);
      }
    }
    for (const reviewedAt of ["2026-02-29", "2026-1-01", "2026-01-01T00:00:00Z"]) {
      expect(() => findStaleVenueRiskScoresByEntries({ test: { reviewedAt } }, Date.now())).toThrow(/review date/);
    }
  });

  it("flags entries strictly older than the quarterly 90-day bound, most-stale first", () => {
    const baseMs = Date.parse("2026-01-01T00:00:00Z");
    const reviewedAt = (daysOld: number) =>
      new Date(baseMs - daysOld * 86_400_000).toISOString().slice(0, 10);
    const stale = findStaleVenueRiskScoresByEntries(
      // Deliberately unsorted to require the sort, not the input order.
      {
        "controlled-90d": { reviewedAt: reviewedAt(90) },
        "controlled-120d": { reviewedAt: reviewedAt(120) },
        "controlled-91d": { reviewedAt: reviewedAt(91) },
        "controlled-100d": { reviewedAt: reviewedAt(100) },
      },
      baseMs,
    );
    expect(stale.map((entry) => [entry.protocol, entry.ageDays])).toEqual([
      ["controlled-120d", 120],
      ["controlled-100d", 100],
      ["controlled-91d", 91],
    ]);
  });

});
