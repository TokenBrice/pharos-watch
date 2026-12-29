import { createHash } from "node:crypto";
import * as chainHealth from "@shared/lib/chains/health";
import * as depegConfig from "@shared/lib/depeg-config";
import * as depegOperationalConfig from "@shared/lib/depeg-operational-config";
import { HORIZON_SECONDS } from "@shared/lib/depeg-resolver/duration";
import { DDR_HASH_DOMAINS } from "@shared/lib/depeg-resolver/hash";
import * as dewsConfig from "@shared/lib/dews-config";
import { EXIT_ROUTE_SCORING_TABLES, PHYSICAL_TO_USD_EXIT_POLICY } from "@shared/lib/exit-route-scoring";
import { FREEZABLE_BLACKLIST_STATUS_BUCKETS } from "@shared/lib/freezewatch/freezable-summary";
import { BLACKLIST_STATUS_BUCKET_ORDER } from "@shared/lib/blacklist-status-buckets";
import * as liquidityWeights from "@shared/lib/liquidity-score-weights";
import { getCurrentMethodologyVersionLabel } from "@shared/lib/methodology-versions/windows.generated";
import { METHODOLOGY_LANES, type MethodologyLaneKey } from "@shared/lib/methodology-versions/metadata.mts";
import { GAUGE_BAND_RANGES } from "@shared/lib/mint-burn-gauge-bands";
import { MINT_BURN_RECONCILIATION_POLICY } from "@shared/lib/mint-burn-reconciliation-policy";
import { PRESSURE_SHIFT_MIN_BASELINE_DAYS } from "@shared/lib/mint-burn-signals";
import { FX_RATE_BOUNDS } from "@shared/lib/peg-price-bounds";
import * as pricingConstants from "@shared/lib/pricing-pipeline-constants";
import * as pricingSourcePolicy from "@shared/lib/pricing-source-policy";
import * as psiPolicy from "@shared/lib/psi-policy";
import {
  SAME_NOTIONAL_EXIT_OBSERVATION_FRESHNESS_POLICY,
  SAME_NOTIONAL_EXIT_REQUEST_POLICY,
} from "@shared/lib/redemption-backstop-scoring";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC } from "@shared/lib/yield-safety-fallback";
import * as yieldScoring from "@shared/lib/yield-scoring";
import { GT_DEX_QUALITY, QUALITY_MULTIPLIERS } from "@shared/lib/dex-quality-multipliers";

export const METHODOLOGY_LEDGER_FILE = ".ci/adr3-methodology-ledger.json";

export type { MethodologyLaneKey };

export interface MethodologyLedgerEntry {
  readonly version: string;
  readonly semanticDigest: string;
}

export interface MethodologyLedger {
  readonly schemaVersion: 1;
  readonly lanes: Readonly<Record<string, MethodologyLedgerEntry>>;
}

export interface MethodologyLedgerDrift {
  readonly lane: string;
  readonly expected: string;
  readonly found: string | null;
  readonly reason: "missing" | "unbumped-policy-change" | "unrecorded-version" | "unknown-lane";
}

/** Data exports only: copy (labels, descriptions) and functions never move a methodology digest. */
function dataExports(module: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(module).filter(([name, value]) =>
    typeof value !== "function" && !/(?:LABELS?|DESCRIPTIONS?|REASON)$/.test(name)));
}

/**
 * Score-bearing constants owned by each ADR-3 lane. Adding a constant here is
 * a recorded rebaseline, not a methodology change.
 */
const LANE_POLICY_INPUTS: Readonly<Record<MethodologyLaneKey, () => unknown>> = {
  "pricing-pipeline": () => ({
    constants: dataExports(pricingConstants),
    sourcePolicy: dataExports(pricingSourcePolicy),
    fxRateBounds: FX_RATE_BOUNDS,
  }),
  "stability-index": () => dataExports(psiPolicy),
  "redemption-backstop": () => ({
    scoring: EXIT_ROUTE_SCORING_TABLES,
    physicalToUsd: PHYSICAL_TO_USD_EXIT_POLICY,
    request: SAME_NOTIONAL_EXIT_REQUEST_POLICY,
    freshness: SAME_NOTIONAL_EXIT_OBSERVATION_FRESHNESS_POLICY,
  }),
  "mint-burn-flow": () => ({
    gaugeBands: GAUGE_BAND_RANGES,
    pressureShiftMinBaselineDays: PRESSURE_SHIFT_MIN_BASELINE_DAYS,
    reconciliation: MINT_BURN_RECONCILIATION_POLICY,
  }),
  "mint-authority": () => V9_CANDIDATE_POLICY_V1.policy.semantic.control,
  "depeg-dews": () => ({ depeg: dataExports({ ...depegConfig, ...depegOperationalConfig }), dews: dataExports(dewsConfig) }),
  "depeg-resolver": () => ({ horizons: HORIZON_SECONDS, hashDomains: DDR_HASH_DOMAINS }),
  yield: () => ({
    scoring: dataExports(yieldScoring),
    safetyStaleCoherentMaxAgeSec: YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC,
  }),
  // The validated policy envelope already owns a canonical semantic digest.
  "safety-score": () => V9_CANDIDATE_POLICY_V1.semanticDigest,
  "blacklist-tracker": () => ({
    bucketOrder: BLACKLIST_STATUS_BUCKET_ORDER,
    freezableBuckets: FREEZABLE_BLACKLIST_STATUS_BUCKETS,
  }),
  "chain-health": () => dataExports(chainHealth),
  "liquidity-score": () => ({
    weights: dataExports(liquidityWeights),
    qualityMultipliers: QUALITY_MULTIPLIERS,
    geckoTerminalQuality: GT_DEX_QUALITY,
  }),
};

function canonical(value: unknown, path: string): unknown {
  if (value instanceof Set) return [...value].map((entry, index) => canonical(entry, `${path}[${index}]`)).sort(compareJson);
  if (value instanceof Map) return canonical(Object.fromEntries(value), path);
  if (Array.isArray(value)) return value.map((entry, index) => canonical(entry, `${path}[${index}]`));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().flatMap((key) => {
      const entry = (value as Record<string, unknown>)[key];
      return entry === undefined || typeof entry === "function" ? [] : [[key, canonical(entry, `${path}.${key}`)]];
    }));
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(`${path}: non-finite policy number`);
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    throw new TypeError(`${path}: ${typeof value} is not a policy value`);
  }
  return value;
}

function compareJson(left: unknown, right: unknown): number {
  const a = JSON.stringify(left);
  const b = JSON.stringify(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function methodologySemanticDigest(lane: MethodologyLaneKey): string {
  const payload = JSON.stringify(canonical({ domain: "pharos.adr3.methodology-policy.v1", lane, policy: LANE_POLICY_INPUTS[lane]() }, lane));
  return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
}

export function currentMethodologyLedger(): MethodologyLedger {
  return {
    schemaVersion: 1,
    lanes: Object.fromEntries(METHODOLOGY_LANES.map((lane) => [lane.key, {
      version: getCurrentMethodologyVersionLabel(lane.key),
      semanticDigest: methodologySemanticDigest(lane.key),
    }])),
  };
}

export function parseMethodologyLedger(text: string): MethodologyLedger {
  const parsed = JSON.parse(text) as Partial<MethodologyLedger>;
  if (parsed.schemaVersion !== 1 || parsed.lanes === null || typeof parsed.lanes !== "object") {
    throw new Error(`${METHODOLOGY_LEDGER_FILE}: expected { schemaVersion: 1, lanes }`);
  }
  return parsed as MethodologyLedger;
}

/** A policy change under an unchanged version is drift; a new version must be recorded. */
export function findMethodologyLedgerDrift(
  recorded: MethodologyLedger,
  current: MethodologyLedger = currentMethodologyLedger(),
): MethodologyLedgerDrift[] {
  const drift: MethodologyLedgerDrift[] = [];
  for (const [lane, entry] of Object.entries(current.lanes)) {
    const prior = recorded.lanes[lane];
    const expected = `${entry.version} ${entry.semanticDigest}`;
    if (!prior) drift.push({ lane, expected, found: null, reason: "missing" });
    else if (prior.version !== entry.version) drift.push({ lane, expected, found: `${prior.version} ${prior.semanticDigest}`, reason: "unrecorded-version" });
    else if (prior.semanticDigest !== entry.semanticDigest) drift.push({ lane, expected, found: `${prior.version} ${prior.semanticDigest}`, reason: "unbumped-policy-change" });
  }
  for (const lane of Object.keys(recorded.lanes)) {
    if (!current.lanes[lane]) drift.push({ lane, expected: "no entry", found: lane, reason: "unknown-lane" });
  }
  return drift;
}

/**
 * Records new versions only. An unchanged version keeps its digest unless the
 * lane is explicitly accepted as a non-semantic rebaseline.
 */
export function recordMethodologyLedger(
  recorded: MethodologyLedger | null,
  acceptedLanes: readonly string[] = [],
  current: MethodologyLedger = currentMethodologyLedger(),
): MethodologyLedger {
  const unknown = acceptedLanes.filter((lane) => !current.lanes[lane]);
  if (unknown.length > 0) throw new Error(`Unknown methodology lane: ${unknown.join(", ")}`);
  const refused = recorded === null ? [] : findMethodologyLedgerDrift(recorded, current)
    .filter(({ lane, reason }) => reason === "unbumped-policy-change" && !acceptedLanes.includes(lane));
  if (refused.length > 0) {
    throw new Error(`Policy changed without a methodology version bump: ${refused.map(({ lane }) => lane).join(", ")}. `
      + "Bump the lane version under ADR-3, or pass --accept-methodology-digest=<lane> for a reviewed non-semantic change.");
  }
  return current;
}

export function serializeMethodologyLedger(ledger: MethodologyLedger): string {
  return `${JSON.stringify(ledger, null, 2)}\n`;
}
