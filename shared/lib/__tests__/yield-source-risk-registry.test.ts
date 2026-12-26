import { describe, expect, it } from "vitest";
import YIELD_RISK_RATIONALES from "@shared/data/yield-source-risk-rationales.json";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import YIELD_RISK_EVIDENCE from "@shared/data/yield-source-risk-evidence.json";
import {
  YIELD_DEPENDENCY_CONCENTRATION,
  YIELD_RISK_CONFIG,
  YIELD_VARIANT_CHILD_VENUE_PROTOCOLS,
  findStaleVenueRiskScoresByEntries,
  resolveDependencyConcentration,
  resolveReviewedYieldRiskConfig,
  venueRiskTierOf,
} from "@shared/lib/yield-source-risk-registry";

const YIELD_RISK_CONFIG_PROTOCOLS = Object.keys(YIELD_RISK_CONFIG) as (keyof typeof YIELD_RISK_CONFIG)[];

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
    const children = Object.entries(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS);
    expect(children.length).toBeGreaterThan(0);
    for (const [childId, venue] of children) {
      expect(venue, childId).not.toBe("");
      const config = resolveReviewedYieldRiskConfig(venue);
      expect(config, `${childId} -> ${venue}`).not.toBeNull();
      expect(venueRiskTierOf(config!), childId).not.toBe("unknown");
    }
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["senpyusdmain-sentora"]).toBe("morpho-blue");
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["syrupusdg-maple"]).toBe("maple");
    expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS["susdat-saturn"]).toBe("saturn-protocol");
  });

  it("resolves aliases, variant children and calibrated tiers across review waves", () => {
    for (const [alias, canonical] of [
      ["pendle-v2", "pendle"], ["sdai", "spark-savings"], ["centrifuge-protocol", "centrifuge"],
      ["hashnote", "circle-usyc"], ["usdd", "usdd-tron-dao-reserve"], ["unitas-usdu", "unitas"], ["ember", "ember-protocol"],
    ] as const) {
      expect(resolveReviewedYieldRiskConfig(alias), alias).toBe(YIELD_RISK_CONFIG[canonical]);
    }

    const expectedTiers = {
      tydro: "medium", "hyperliquid-earn": "high", accountable: "high", "apyx-protocol": "high",
      spiko: "medium", infinifi: "high", "fluid-lite": "medium", lagoon: "high", frax: "medium",
      "aegis-yusd": "high", "circle-usyc": "medium", "fx-protocol": "medium", "vaneck-treasury-fund": "medium",
      current: "medium", "openeden-tbill": "medium", "mystic-finance-lending": "high", gaib: "high",
      autofinance: "medium", save: "medium", "mellow-core": "medium", concentrator: "medium",
      "flying-tulip-ftusd": "high", "midas-rwa": "medium", onre: "high", dolomite: "high",
      "reservoir-protocol": "high", brix: "high", makina: "high", "aster-usdf": "high",
      "re-protocol": "high", "monetrix-usdm": "high", "royco-dawn": "high", hive: "high",
      jpmorgan: "medium", "strata-markets": "medium", "monolith-market": "medium", neverland: "medium",
      "tori-finance": "medium", "enosys-loans": "high", layerbank: "high", "metal-x": "high",
      somnialend: "high", bifi: "high", "smardex-usdn": "high", "venus-flux": "high",
      "lorenzo-protocol": "high", "usdd-tron-dao-reserve": "high", "axis-protocol": "high",
      "saturn-protocol": "high", unitas: "high", "zephyr-protocol": "high", "ember-protocol": "high", yieldfi: "high",
    } as const;
    for (const [protocol, tier] of Object.entries(expectedTiers) as [keyof typeof expectedTiers, string][]) {
      const config = resolveReviewedYieldRiskConfig(protocol);
      expect(config, protocol).toBe(YIELD_RISK_CONFIG[protocol]);
      expect(venueRiskTierOf(config!), protocol).toBe(tier);
    }

    for (const [childId, expectedVenue] of [
      ["susds-sky", "spark-savings"], ["stcusd-cap", "cap"], ["sfrxusd-frax", "frax"], ["sfrax-frax", "frax"],
      ["aa-falconx-mev-capital", "pareto-credit"], ["syusd-aegis", "aegis-yusd"], ["autousd-auto-finance", "autofinance"],
      ["cusdo-openeden", "openeden-usdo"], ["fxsave-f-x-protocol", "fx-protocol"], ["siusd-infinifi", "infinifi"],
      ["fliteusd-fluid", "fluid-lite"], ["susd1plus-lorenzo", "lorenzo-protocol"], ["susdd-tron-dao-reserve", "usdd-tron-dao-reserve"],
      ["susdx-axis", "axis-protocol"], ["susdat-saturn", "saturn-protocol"], ["xgld-unitas", "unitas"],
      ["zys-zephyr-protocol", "zephyr-protocol"], ["eearn-ember", "ember-protocol"], ["yusd-yieldfi", "yieldfi"],
      ["strusd-tori", "tori-finance"], ["srusde-strata", "strata-markets"], ["asusdf-astherus", "aster-usdf"],
      ["dusd-dialectic", "makina"], ["witry-brix", "brix"],
    ] as const) {
      expect(YIELD_VARIANT_CHILD_VENUE_PROTOCOLS[childId], childId).toBe(expectedVenue);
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
