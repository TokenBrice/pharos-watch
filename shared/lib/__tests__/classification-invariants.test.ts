import { describe, it, expect } from "vitest";
import { TRACKED_STABLECOINS, ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { computeCentralizedCustodyFraction } from "./classification-invariants.test-support";
import { INFRASTRUCTURE_VALUES } from "@shared/types/stablecoin-taxonomy";
import { LAUNCH_PHASE_VALUES, LAUNCH_MILESTONE_TYPE_VALUES } from "@shared/types/stablecoin-lifecycle";
import { ReserveRiskSchema } from "@shared/types/reserves";
import { TAPE_EVENT_SEVERITY_VALUES, SEVERITY_RANK } from "@shared/types/tape-event-constants";
import { INFRASTRUCTURE_LABELS } from "@shared/lib/classification/domain";
import { getInfrastructureLabel } from "@shared/lib/infrastructure";
import { LAUNCH_PHASE_LABELS, MILESTONE_TYPE_LABELS, PRE_LAUNCH_PHASE_CLASSES, PRE_LAUNCH_MILESTONE_BADGE_CLASSES } from "@shared/lib/classification/pre-launch";
import { RESERVE_RISK_PRESENTATION } from "@shared/lib/classification/reserve-risk";
import { SEVERITY_LABEL, SEVERITY_LABEL_INCLUSIVE, SEVERITY_TEXT_CLASS, SEVERITY_DOT_CLASS, TAPE_SEVERITY_PRESENTATION } from "@shared/lib/classification/tape";
import {
  getPysColor,
  getPysBarColor,
  STATUS_TONE,
  MINT_AUTHORITY_FILTER_VALUES,
  MINT_AUTHORITY_STATUS_CONFIG,
  MINT_AUTHORITY_SCORE_FILTER_VALUES,
  MINT_AUTHORITY_SCORE_FILTER_CONFIG,
  MINT_AUTHORITY_SCORE_DESCRIPTORS,
} from "@shared/lib/classification";
import { getPegDeviationLevel } from "../classification/peg-severity";
import {
  PEG_METADATA,
} from "@shared/lib/classification/pegs";
import type { PegCurrency } from "../../types/core";
import { HealthBandSchema } from "../../types/chains";
import {
  CHAIN_HEALTH_BADGE_CLASSES,
  CHAIN_HEALTH_BAND_ORDER,
  CHAIN_HEALTH_FILL_CLASSES,
  CHAIN_HEALTH_HEX,
  CHAIN_HEALTH_LABELS,
  CHAIN_HEALTH_PENNANTS,
  CHAIN_HEALTH_TEXT_CLASSES,
} from "../classification/chain-health";
import {
  DEPEG_CLOSURE_LABELS,
  getDepegClosureSnapshotLabel,
} from "../classification/depeg";
import type { DepegClosureClassification } from "../depeg-closure";

const MAJORITY_THRESHOLD = 0.50;

// C11 retires the runtime warning, not the catalog's custody invariant.
describe("classification invariants", () => {
  it("does not allow decentralized coins with >50% centralized-custody exposure", () => {
    const warnings: string[] = [];

    const defiCoins = TRACKED_STABLECOINS.filter(
      (c) => c.flags.governance === "decentralized",
    );

    for (const coin of defiCoins) {
      const fraction = computeCentralizedCustodyFraction(
        coin.id, TRACKED_STABLECOINS,
      );
      if (fraction > MAJORITY_THRESHOLD) {
        warnings.push(
          `${coin.id}: classified "decentralized" but ${(fraction * 100).toFixed(1)}% ` +
          `centralized-custody exposure (threshold: ${MAJORITY_THRESHOLD * 100}%)`,
        );
      }
    }

    expect(warnings).toEqual([]);
  });
});

describe("classification display completeness", () => {
  it("labels every launch phase and milestone alongside its presentation", () => {
    expect(Object.keys(LAUNCH_PHASE_LABELS).sort()).toEqual([...LAUNCH_PHASE_VALUES].sort());
    for (const phase of LAUNCH_PHASE_VALUES) {
      expect(LAUNCH_PHASE_LABELS[phase]).toBeTruthy();
      expect(PRE_LAUNCH_PHASE_CLASSES[phase]).toBeDefined();
    }
    expect(Object.keys(MILESTONE_TYPE_LABELS).sort()).toEqual([...LAUNCH_MILESTONE_TYPE_VALUES].sort());
    for (const milestone of LAUNCH_MILESTONE_TYPE_VALUES) {
      expect(MILESTONE_TYPE_LABELS[milestone]).toBeTruthy();
      expect(PRE_LAUNCH_MILESTONE_BADGE_CLASSES[milestone]).toBeTruthy();
    }
  });

  it("resolves every infrastructure through the classification authority", () => {
    expect(Object.keys(INFRASTRUCTURE_LABELS).sort()).toEqual([...INFRASTRUCTURE_VALUES].sort());
    for (const infrastructure of INFRASTRUCTURE_VALUES) {
      expect(getInfrastructureLabel(infrastructure)).toBe(INFRASTRUCTURE_LABELS[infrastructure]);
      expect(getInfrastructureLabel(infrastructure)).toBeTruthy();
    }
  });

  it("keeps standalone tape labels distinct from inclusive severity floors", () => {
    const highestRank = Math.max(...Object.values(SEVERITY_RANK));
    expect(Object.keys(TAPE_SEVERITY_PRESENTATION).sort()).toEqual([...TAPE_EVENT_SEVERITY_VALUES].sort());
    for (const severity of TAPE_EVENT_SEVERITY_VALUES) {
      const tier = TAPE_SEVERITY_PRESENTATION[severity];
      expect(SEVERITY_LABEL[severity]).toBe(tier.label);
      expect(SEVERITY_LABEL_INCLUSIVE[severity]).toBe(
        SEVERITY_RANK[severity] === highestRank ? tier.label : `${tier.label}+`,
      );
      expect(SEVERITY_TEXT_CLASS[severity]).toBe(tier.textClass);
      expect(SEVERITY_DOT_CLASS[severity]).toBe(tier.dotClass);
    }
  });

  it("pairs each reserve tier's labels with the same hue for tile fills and accents", () => {
    expect(Object.keys(RESERVE_RISK_PRESENTATION).sort()).toEqual([...ReserveRiskSchema.options].sort());
    for (const risk of ReserveRiskSchema.options) {
      const tier = RESERVE_RISK_PRESENTATION[risk];
      expect(tier.shortLabel).toBeTruthy();
      expect(tier.longLabel.toLowerCase()).toBe(`${tier.shortLabel} risk`.toLowerCase());
      expect(tier.fillColor).toBe(`${tier.accentColor}3d`);
    }
  });
});

describe("classification descriptor semantics", () => {
  it.each([
    [20, "red"], [21, "amber"], [40, "amber"], [41, "emerald"],
  ] as const)("projects PYS %s text and gauge from the same band", (score, color) => {
    expect(getPysColor(score)).toBe(`text-${color}-700 dark:text-${color}-400`);
    expect(getPysBarColor(score)).toBe(`bg-${color}-500`);
  });

  it.each([null, undefined])("keeps unavailable PYS %s neutral", (score) => {
    expect(getPysColor(score)).toBe("text-muted-foreground");
    expect(getPysBarColor(score)).toBe("bg-muted-foreground/40");
  });

  it("keeps operational labels distinct and no probe separate from health", () => {
    expect([STATUS_TONE.healthy.label, STATUS_TONE.degraded.label, STATUS_TONE.stale.label])
      .toEqual(["Healthy", "Degraded", "Stale"]);
    expect(STATUS_TONE.unknown.label).toBe("No probe.");
  });

  it("covers every mint filter and projects its score descriptor", () => {
    expect(Object.keys(MINT_AUTHORITY_STATUS_CONFIG)).toEqual([...MINT_AUTHORITY_FILTER_VALUES]);
    expect(Object.keys(MINT_AUTHORITY_SCORE_DESCRIPTORS)).toEqual([...MINT_AUTHORITY_SCORE_FILTER_VALUES]);
    for (const key of MINT_AUTHORITY_SCORE_FILTER_VALUES) {
      const { label, detail } = MINT_AUTHORITY_SCORE_DESCRIPTORS[key];
      expect(MINT_AUTHORITY_SCORE_FILTER_CONFIG[key]).toEqual({ label, detail });
    }
  });

  it("buckets peg deviation on the engine's 50/200/500 bps cut-offs", () => {
    expect([0, 49.9, 50, 199, 200, 499, 500, 5000].map(getPegDeviationLevel)).toEqual([
      "healthy",
      "healthy",
      "mild",
      "mild",
      "moderate",
      "moderate",
      "severe",
      "severe",
    ]);
  });
});

describe("classification-pegs", () => {
  it("every active coin's pegCurrency maps to a known PEG_METADATA key", () => {
    const knownPegs = new Set(Object.keys(PEG_METADATA) as PegCurrency[]);
    const offending: string[] = [];

    for (const [id, coin] of ACTIVE_META_BY_ID) {
      const peg = coin.flags.pegCurrency;
      if (!knownPegs.has(peg as PegCurrency)) {
        offending.push(`${id}: unknown pegCurrency "${peg}"`);
      }
    }

    expect(
      offending,
      `Coins with unknown pegCurrency:\n${offending.join("\n")}`,
    ).toHaveLength(0);
  });

  it("describes the shared VAR category as a variable reference", () => {
    expect(PEG_METADATA.VAR).toMatchObject({
      label: "a variable reference", shortLabel: "Variable", filterLabel: "Variable",
      badge: { label: "Variable Peg" }, chart: { label: "Variable" },
    });
  });
});

describe("chain health band descriptors", () => {
  it("covers every HealthBandSchema value exactly once, in order", () => {
    expect([...CHAIN_HEALTH_BAND_ORDER].sort()).toEqual([...HealthBandSchema.options].sort());
    for (const map of [CHAIN_HEALTH_LABELS, CHAIN_HEALTH_HEX, CHAIN_HEALTH_PENNANTS, CHAIN_HEALTH_BADGE_CLASSES, CHAIN_HEALTH_TEXT_CLASSES, CHAIN_HEALTH_FILL_CLASSES]) {
      expect(Object.keys(map).sort()).toEqual([...HealthBandSchema.options].sort());
    }
  });

});

const CLOSURE_CLASSES: readonly DepegClosureClassification[] = [
  "open",
  "recovered",
  "legacy_recovered",
  "coverage_lost",
  "superseded",
  "orphan",
  "unknown_closed",
];

describe("depeg closure presentation labels", () => {
  it("owns a base label for every closure classification", () => {
    expect(Object.keys(DEPEG_CLOSURE_LABELS).sort()).toEqual([...CLOSURE_CLASSES].sort());
    for (const closure of CLOSURE_CLASSES) {
      expect(DEPEG_CLOSURE_LABELS[closure].trim().length).toBeGreaterThan(0);
    }
  });

  it("time-qualifies only the two clock-dependent snapshot labels", () => {
    const overrides = {
      open: "Open at capture",
      legacy_recovered: "Legacy recovery",
    } as const;
    for (const closure of CLOSURE_CLASSES) {
      const expected = closure in overrides
        ? overrides[closure as keyof typeof overrides]
        : DEPEG_CLOSURE_LABELS[closure];
      expect(getDepegClosureSnapshotLabel(closure)).toBe(expected);
    }
  });
});
