import { assertScore, compareText, domainKey, uniqueSorted } from "./primitives";
import type { V9DeploymentControlFactV2 } from "../../types/safety-score-v9-facts";
import type { V9StructuralSignal } from "../../types/safety-score-v9";
import type { V9ControlComponent } from "./control-primitives";

/**
 * Holding slices published after a bridge review lapsed can carry a prefix:
 * - `upper-bound:` places part of an unlocated share inside one supply row. The
 *   share itself stays unmeasured and keeps its price.
 * - `lapsed:` marks a measured row that a network lists only because of the lapse.
 */
const BOUNDED_HOLDING_PREFIX = "upper-bound:";
const LAPSED_HOLDING_PREFIX = "lapsed:";
export const boundedV9HoldingKey = (rowKey: string): string => `${BOUNDED_HOLDING_PREFIX}${rowKey}`;
export const lapsedV9HoldingKey = (rowKey: string): string => `${LAPSED_HOLDING_PREFIX}${rowKey}`;
export const isBoundedV9HoldingKey = (key: string): boolean => key.startsWith(BOUNDED_HOLDING_PREFIX);
export const v9HoldingRowKey = (key: string): string =>
  [BOUNDED_HOLDING_PREFIX, LAPSED_HOLDING_PREFIX].reduce((row, prefix) =>
    row.startsWith(prefix) ? row.slice(prefix.length) : row, key);

export type V9EconomicLossScope = "access-only" | "deployment" | "reserve-claim" | "global-claim";

/** Compiled authority/contributor keys identify controllers; deployment and asset labels do not. */
export function effectiveV9ControllerKeys(
  control: Pick<V9DeploymentControlFactV2, "authority" | "executionScopeContributors">,
): readonly string[] {
  if (control.executionScopeContributors !== undefined) {
    return uniqueSorted(control.executionScopeContributors.map((contributor) => contributor.authorityKey));
  }
  return control.authority !== null && control.authority.model !== "none"
    ? [control.authority.authorityKey] : [];
}

/** Shared potential authority is already priced; distinct measured slice risks remain additive. */
export function isV9DeploymentControllerAlreadyPriced(
  sliceControllerKeys: readonly string[],
  pricedControllerKeys: ReadonlySet<string>,
  measuredSliceRisk: boolean,
): boolean {
  return !measuredSliceRisk && sliceControllerKeys.length > 0 &&
    sliceControllerKeys.every((key) => pricedControllerKeys.has(key));
}

/** Binding Control and the local-authority lane jointly own their controller roots. */
export function pricedV9ControllerKeys(
  controls: readonly V9DeploymentControlFactV2[],
  components: readonly V9ControlComponent[],
  authorityControllerKeys: readonly string[] = [],
): ReadonlySet<string> {
  return new Set([...authorityControllerKeys, ...components
    .filter((component) => component.binding && component.kind === "mint" && component.score !== null)
    .flatMap((component) => component.controlKeys)
    .flatMap((key) => {
      const control = controls.find((candidate) => candidate.controlKey === key);
      return control === undefined ? [] : effectiveV9ControllerKeys(control);
    })]);
}

/** Common-mode controller domains cannot charge a root already priced by Control. */
export function isV9SharedControllerSignalAlreadyPriced(
  signal: V9StructuralSignal,
  controls: readonly V9DeploymentControlFactV2[],
  pricedControllerKeys: ReadonlySet<string>,
): boolean {
  return signal.kind === "critical-dependency" && signal.economicLossScope === "deployment" &&
    signal.failureDomainKeys.length > 0 && signal.failureDomainKeys.every((key) => {
      if (!key.startsWith("mint-control:") && !key.startsWith("upgrade-control:")) return false;
      // Domain prefixes preserve the exact chain-qualified authority identity.
      if (pricedControllerKeys.has(key.slice(key.indexOf(":") + 1))) return true;
      const members = controls.filter((control) => control.failureDomains.some((domain) => domainKey(domain) === key));
      return members.length > 0 && members.every((control) =>
        isV9DeploymentControllerAlreadyPriced(effectiveV9ControllerKeys(control), pricedControllerKeys, false));
    });
}

export interface V9ScopedRiskSignal {
  signalKey: string;
  exposureKey: string;
  riskEventKey: string;
  failureDomainKeys: readonly string[];
  economicLossScope: V9EconomicLossScope;
  exposedScore: number;
  exposureShare: number | null;
  /** Known supply rows, independent of failure identity. Omitted for an unlocated measured share. */
  holdingSlices?: V9StructuralSignal["holdingSlices"];
  /** A lapsed review is a ceiling, even when the underlying supply is measured. */
  uncertainty?: boolean;
  reason: string;
}

interface V9InfrastructureAllocation {
  method: "holding-partition" | "worst-loss-first";
  basis: "measured-adverse" | "bounded-uncertainty" | "mixed";
  measuredExposureShare: number | null;
  measuredLossShare: number;
  boundedLossShare: number;
  fullOverlapShare: number;
}

export interface V9ScopedRiskAdjustment {
  signalKey: string;
  sourceSignalKeys: readonly string[];
  exposureKey: string;
  riskEventKey: string;
  failureDomainKey: string;
  nominalExposureShare: number;
  allocation?: V9InfrastructureAllocation;
  exposureShare: number;
  exposedScore: number;
  scoreBefore: number;
  scoreAfter: number;
  adjustmentPoints: number;
  reason: string;
}

export interface V9ScopedRiskResolution {
  baseScore: number;
  finalScore: number;
  adjustments: readonly V9ScopedRiskAdjustment[];
  unresolvedDeploymentSignals: readonly V9ScopedRiskSignal[];
}

interface V9CoalescedScopedRiskSignal extends V9ScopedRiskSignal {
  sourceSignalKeys: readonly string[];
}

function compareSignal(left: V9ScopedRiskSignal, right: V9ScopedRiskSignal): number {
  return (
    compareText(left.exposureKey, right.exposureKey) ||
    compareText(left.riskEventKey, right.riskEventKey) ||
    compareText(left.failureDomainKeys.join("+"), right.failureDomainKeys.join("+")) ||
    compareText(left.signalKey, right.signalKey) ||
    left.exposedScore - right.exposedScore ||
    (right.exposureShare ?? -1) - (left.exposureShare ?? -1) ||
    compareText(left.reason, right.reason)
  );
}

function coalesceIdenticalDeploymentEvents(
  signals: readonly V9ScopedRiskSignal[],
): V9CoalescedScopedRiskSignal[] {
  const groups = new Map<string, V9ScopedRiskSignal[]>();
  const extents = new Map<string, Set<number>>();
  for (const signal of signals) {
    // A narrower observation of the same event can be more severe. Retain
    // both extents for the overlap calculation instead of choosing the
    // largest standalone loss before accounting for competing events.
    const event = [signal.exposureKey, signal.riskEventKey].join("\u0000");
    if (signal.exposureShare !== null) {
      const shares = extents.get(event) ?? new Set<number>();
      extents.set(event, shares.add(signal.exposureShare));
    }
    const key = [event, signal.exposureShare ?? "unresolved"].join("\u0000");
    groups.set(key, [...(groups.get(key) ?? []), signal]);
  }

  return [...groups.values()].map((group) => {
    const selected = [...group].sort(
      (left, right) =>
        left.exposedScore - right.exposedScore ||
        compareSignal(left, right),
    )[0]!;
    const sourceSignalKeys = uniqueSorted(group.map((signal) => signal.signalKey));
    // The public trace requires a unique adjustment key, even when one
    // source reports both extents. Keep its attribution identity intact.
    const event = [selected.exposureKey, selected.riskEventKey].join("\u0000");
    const suffix = selected.exposureShare !== null && (extents.get(event)?.size ?? 0) > 1
      ? `:share:${selected.exposureShare}` : "";
    return {
      ...selected,
      signalKey: sourceSignalKeys.join("+") + suffix,
      sourceSignalKeys,
      failureDomainKeys: [...selected.failureDomainKeys].sort(),
    };
  }).sort(compareSignal);
}

/** Events on the same holding are nested. Charge only the newly covered remainder. */
function extendCoverage(covered: Map<string, number>, key: string, share: number): number {
  const previous = covered.get(key) ?? 0;
  if (previous >= share) return 0;
  covered.set(key, share);
  return share - previous;
}

// Sum the same units in the same order even when a provider is represented
// by several equal-quality signals instead of one aggregate.
function unionShare(covered: Map<string, number>): number {
  return [...covered.keys()].sort(compareText).reduce((sum, key) => sum + covered.get(key)!, 0);
}

export function unlocatedV9ExposureShare(nominal: number, located: number): number {
  const residual = nominal - located;
  return residual > Number.EPSILON * 8 * located ? residual : 0;
}

/** Rows named with a prefix, each at the widest share any event names on it. */
function lapsedRowWidths(signals: readonly V9ScopedRiskSignal[]): ReadonlyMap<string, number> {
  const slices = signals.flatMap((signal) => signal.holdingSlices ?? []);
  const tracked = new Set(slices.flatMap(({ key }) => v9HoldingRowKey(key) === key ? [] : [v9HoldingRowKey(key)]));
  const widths = new Map<string, number>();
  if (tracked.size === 0) return widths;
  for (const { key, share } of slices) {
    const row = v9HoldingRowKey(key);
    if (tracked.has(row)) extendCoverage(widths, row, share);
  }
  return widths;
}

interface V9UnlocatedEvent { share: number; within: ReadonlyMap<string, number> }

/**
 * Lapsed supply that no other event already charges. Events in one pool share
 * its capacity, so a pool covers a row only as far as the event that fills it
 * does. For one pool at a time every filling event is tried. Elsewhere only
 * cover common to the whole pool counts. The result can keep an overlap, but
 * more events or more lapsed rows never lower the total charge.
 */
function uncoveredLapsedShare(
  lapsed: ReadonlyMap<string, number>,
  charged: ReadonlyMap<string, number>,
  widths: ReadonlyMap<string, number>,
  pools: ReadonlyMap<string, readonly V9UnlocatedEvent[]>,
): number {
  const rows = [...lapsed.keys()].sort(compareText);
  const uncovered = (cover: (row: string) => number) => rows.reduce((sum, row) =>
    sum + Math.max(0, Math.min(lapsed.get(row)! - (charged.get(row) ?? 0), widths.get(row)! - cover(row))), 0);
  const within = (event: V9UnlocatedEvent, row: string) => event.within.get(row) ?? 0;
  const common = [...pools.values()].map((events) =>
    new Map(rows.map((row) => [row, Math.min(...events.map((event) => within(event, row)))])));
  const cover = (row: string, except?: number) =>
    common.reduce((most, shares, index) => index === except ? most : Math.max(most, shares.get(row)!), 0);
  return [...pools.values()].reduce((least, events, index) => {
    if (events.length === 1) return least;
    const capacity = Math.max(...events.map((event) => event.share));
    return Math.min(least, Math.max(...events.map((event) => event.share - capacity +
      uncovered((row) => Math.max(cover(row, index), within(event, row))))));
  }, uncovered(cover));
}

/**
 * At each loss threshold the known union is the sum of disjoint holding rows.
 * Unlocated exposures can nest completely (at least the largest exposure or
 * known union), or cover fresh units until supply runs out. Taking differences
 * between successive unions charges the worst event on every shared unit.
 */
function allocateInfrastructure(signals: V9CoalescedScopedRiskSignal[]) {
  const holdings = new Map<string, number>();
  const unlocated = new Map<string, number>();
  // A lapsed row costs what other events at its loss or worse leave uncharged.
  // Without a named lapsed row every map below stays out of the arithmetic.
  const widths = lapsedRowWidths(signals);
  const charged = widths.size === 0 ? holdings : new Map<string, number>();
  const lapsed = new Map<string, number>();
  const pools = new Map<string, V9UnlocatedEvent[]>();
  let potentialUnion = 0;
  let fullOverlapUnion = 0;
  let upperUnion = 0;
  return signals.sort((a, b) => a.exposedScore - b.exposedScore || compareSignal(a, b)).map((signal) => {
    const nominalExposureShare = signal.exposureShare!;
    let located = 0;
    let added = 0;
    let bounded = 0;
    const within = new Map<string, number>();
    for (const { key, share } of signal.holdingSlices ?? []) {
      const row = v9HoldingRowKey(key);
      if (isBoundedV9HoldingKey(key)) {
        if (signal.uncertainty) {
          bounded += share;
          extendCoverage(lapsed, row, share);
        } else within.set(row, share);
        continue;
      }
      located += share;
      added += extendCoverage(holdings, row, share);
      if (charged !== holdings) {
        extendCoverage(widths.has(row) && (signal.uncertainty || row !== key) ? lapsed : charged, row, share);
      }
    }
    const knownUnion = unionShare(holdings);
    if (knownUnion > 1 + 1e-6) throw new Error("Safety Score v9 holding partition exceeds supply");
    const unlocatedShare = unlocatedV9ExposureShare(nominalExposureShare, located + bounded);
    const newResidual = extendCoverage(unlocated, signal.exposureKey, unlocatedShare);
    if (unlocatedShare > 0 && charged !== holdings) {
      pools.set(signal.exposureKey, [...(pools.get(signal.exposureKey) ?? []), { share: unlocatedShare, within }]);
    }
    // One event never adds more than its own share, whatever overlap the bound resolves elsewhere.
    const potential = charged === holdings ? added + newResidual : Math.min(nominalExposureShare, Math.max(0,
      unionShare(charged) + unionShare(unlocated) + uncoveredLapsedShare(lapsed, charged, widths, pools) - potentialUnion));
    potentialUnion = charged === holdings ? knownUnion + unionShare(unlocated) : potentialUnion + potential;
    const exposureShare = Math.min(1 - upperUnion, nominalExposureShare, potential);
    upperUnion = Math.min(1, potentialUnion);
    const lowerUnion = Math.min(upperUnion, Math.max(fullOverlapUnion, knownUnion, nominalExposureShare));
    const fullOverlapShare = lowerUnion - fullOverlapUnion;
    fullOverlapUnion = lowerUnion;
    const measuredExposureShare = signal.holdingSlices === undefined
      ? nominalExposureShare
      : located > 0 || nominalExposureShare === 0 ? Math.min(located, nominalExposureShare) : null;
    // The full-overlap alternative can nest a prior residual on top of a
    // newly located holding. A shared pool already charged cannot do that.
    const reusedResidual = unlocatedShare - newResidual;
    const supported = signal.uncertainty ? 0 : signal.holdingSlices === undefined
      ? fullOverlapShare : Math.min(added, fullOverlapShare + reusedResidual);
    const boundedLossShare = unlocatedV9ExposureShare(exposureShare, supported);
    const measuredLossShare = boundedLossShare === 0 ? exposureShare : supported;
    const allocation: V9InfrastructureAllocation = {
      method: unlocated.size === 0 ? "holding-partition" : "worst-loss-first",
      basis: measuredLossShare === 0 ? "bounded-uncertainty" : boundedLossShare > 0 ? "mixed" : "measured-adverse",
      measuredExposureShare,
      measuredLossShare,
      boundedLossShare,
      fullOverlapShare,
    };
    return { signal, nominalExposureShare, exposureShare, allocation, upperUnion, lowerUnion };
  });
}

/**
 * Resolve claim scope before final caps. Deployment-local failures affect the
 * average holder in proportion to measured supply exposure. Reserve signals
 * remain owned by backing, access-only signals remain owned by access/exit,
 * and global-claim signals are returned as hard-cap candidates.
 */
export function resolveV9ScopedRisk(
  baseScore: number,
  rawSignals: readonly V9ScopedRiskSignal[],
): V9ScopedRiskResolution & { fullOverlapScore: number } {
  assertScore(baseScore, "base score");
  for (const signal of rawSignals) {
    assertScore(signal.exposedScore, `exposed score for ${signal.signalKey}`);
    if (
      signal.exposureShare !== null &&
      (!Number.isFinite(signal.exposureShare) || signal.exposureShare < 0 || signal.exposureShare > 1)
    ) {
      throw new Error(`Safety Score v9 exposure share for ${signal.signalKey} must be between 0 and 1`);
    }
    const seen = new Set<string>();
    let located = 0;
    for (const { key, share } of signal.holdingSlices ?? []) {
      if (!key || seen.has(key) || !Number.isFinite(share) || share < 0 || share > 1) {
        throw new Error(`Safety Score v9 invalid holding slice for ${signal.signalKey}`);
      }
      seen.add(key);
      located += share;
    }
    if (located > (signal.exposureShare ?? 0) + 1e-6) {
      throw new Error(`Safety Score v9 holding slices exceed exposure for ${signal.signalKey}`);
    }
  }

  const signals = [...rawSignals].sort(compareSignal);
  const deploymentSignals: V9ScopedRiskSignal[] = [];
  const unresolvedDeploymentSignals: V9ScopedRiskSignal[] = [];

  for (const signal of signals) {
    if (signal.failureDomainKeys.length === 0) {
      throw new Error(`Safety Score v9 scoped signal ${signal.signalKey} requires a failure domain`);
    }
    if (signal.economicLossScope === "deployment") deploymentSignals.push(signal);
  }

  const coalescedDeploymentSignals = coalesceIdenticalDeploymentEvents(deploymentSignals);
  const knownDeploymentSignals = coalescedDeploymentSignals.filter((signal) => {
    if (signal.exposureShare === null) {
      const { sourceSignalKeys: _sourceSignalKeys, ...unresolvedSignal } = signal;
      unresolvedDeploymentSignals.push(unresolvedSignal);
      return false;
    }
    return true;
  });
  const adjustments: V9ScopedRiskAdjustment[] = [];
  let score = baseScore;
  let fullOverlapScore = baseScore;
  let start = { score, fullOverlapScore, upperUnion: 0, lowerUnion: 0 };
  const allocated = allocateInfrastructure(knownDeploymentSignals);
  for (const [index, { signal, nominalExposureShare, exposureShare, allocation, upperUnion, lowerUnion }] of allocated.entries()) {
    // Apply each severity to its entire band once. Splitting or merging a
    // signal must not introduce intermediate rounding at a grade boundary.
    const severity = Math.max(0, baseScore - signal.exposedScore);
    const adjustmentPoints = severity * exposureShare;
    const scoreAfter = Math.max(0, start.score - severity * (upperUnion - start.upperUnion));
    fullOverlapScore = Math.max(0, start.fullOverlapScore - severity * (lowerUnion - start.lowerUnion));
    adjustments.push({
      signalKey: signal.signalKey,
      sourceSignalKeys: signal.sourceSignalKeys,
      exposureKey: signal.exposureKey,
      riskEventKey: signal.riskEventKey,
      failureDomainKey: signal.failureDomainKeys.join("+"),
      nominalExposureShare,
      allocation,
      exposureShare,
      exposedScore: signal.exposedScore,
      scoreBefore: score,
      scoreAfter,
      adjustmentPoints,
      reason: signal.reason,
    });
    score = scoreAfter;
    if (signal.exposedScore !== allocated[index + 1]?.signal.exposedScore) {
      start = { score, fullOverlapScore, upperUnion, lowerUnion };
    }
  }

  return {
    baseScore,
    finalScore: score,
    fullOverlapScore,
    adjustments,
    unresolvedDeploymentSignals,
  };
}
