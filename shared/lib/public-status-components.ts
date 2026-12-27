import { CACHE_FRESHNESS_LANES } from "./data-surface-descriptors";
import { CACHE_AVAILABILITY_MAX_AGE_SEC } from "./api-freshness";
import { getCacheFreshnessRatio, getCacheImpactStatus } from "./cache-health";
import { PUBLIC_COMPONENT_LABEL } from "./classification/operational-status";
import {
  countPublicImpactOpenCircuits,
  getCircuitImpactStatus,
  getPublicProducerGraceBudget,
  isPublicImpactCircuitKey,
  PUBLIC_COMPONENT_OUTAGE_GRACE_MULTIPLIER,
  PUBLIC_PRODUCER_INTERVAL_SEC,
} from "./public-health";
import { formatRelativeAgeSeconds } from "./relative-time";
import {
  countActivePriceBreadthGaps,
  getActivePriceCoverageBreadthStatus,
  getBlacklistGapStatus,
  getCacheRatioThresholds,
  getStablecoinPublicationImpactStatus,
} from "./status-thresholds";
import {
  PUBLIC_COMPONENT_STATES,
  PUBLIC_STATUS_COMPONENT_IDS,
  type HealthResponse,
  type PublicComponentBudget,
  type PublicComponentHeld,
  type PublicComponentState,
  type PublicStatusComponent,
  type PublicStatusComponentId,
  type PublicStatusHeadline,
  type PublicStatusTransitionComponent,
} from "../types/status";
import type { StatusHealthValue } from "../types/status/core";

/**
 * Public status projection (ADR-32: one authority). Maps the public health
 * inputs onto reader-facing components and derives the headline from those
 * components instead of from the worst raw input:
 *
 * - age-graded inputs (cache ages, scheduler delivery, mint/burn sync, Safety
 *   Score publication) are `delayed` past their first band, `degraded` past
 *   their stale band, and an `outage` only once the age reaches
 *   PUBLIC_COMPONENT_OUTAGE_GRACE_MULTIPLIER times the stale band (the stale
 *   state has persisted for a further full budget). Yield, Safety Scores and
 *   mint/burn use the producer grace rule (3×/6×/12× the producer interval).
 *   Every age verdict carries its budget (R3).
 * - coverage inputs are `degraded` at most: the data is served, some of it is
 *   incomplete. Producer input quality is a notice (ADR-42): the generation is
 *   published and its age alone grades the component.
 * - missing, malformed or future-dated evidence is `degraded` with a named
 *   reason, never operational (R2).
 * - evidence whose read failed colours nothing (ADR-42): its finding is a
 *   notice and the component is marked `held`; the writer keeps its last
 *   confirmed state, labelled "not confirmed" once the hold outlives its bound.
 * - a failed database health check is an unreadable evaluation, never an
 *   outage: the self-check holds the published state and `/api/health` answers
 *   503. Every outage is age-graded.
 */

const PUBLIC_CORE_COMPONENT_IDS: readonly PublicStatusComponentId[] = ["website-api", "stablecoin-data"];

/**
 * Every cache lane in the availability registry belongs to exactly one
 * component; `public-status-components.test.ts` iterates the registry.
 */
const PUBLIC_CACHE_LANES = Object.values(CACHE_FRESHNESS_LANES).sort((a, b) => a.publicStatusOrder - b.publicStatusOrder);
export const PUBLIC_CACHE_COMPONENT: Readonly<Record<string, PublicStatusComponentId>> = Object.fromEntries(
  PUBLIC_CACHE_LANES.map((lane) => [lane.cacheKey, lane.publicComponent]),
);

/** Plain-language consequence per cache lane, used when that lane leads its component. */
const CACHE_IMPACT_SUMMARY: Readonly<Record<string, string>> = Object.fromEntries(
  PUBLIC_CACHE_LANES.map((lane) => [lane.cacheKey, lane.publicImpactSummary]),
);

const STATE_RANK: Record<PublicComponentState, number> = Object.fromEntries(
  PUBLIC_COMPONENT_STATES.map((state, index) => [state, index]),
) as Record<PublicComponentState, number>;

export function getPublicComponentStateRank(state: PublicComponentState): number {
  return STATE_RANK[state];
}

interface ComponentFinding {
  state: PublicComponentState;
  summary: string;
  reason: string;
  ageSeconds?: number | null;
  budget?: PublicComponentBudget | null;
  /** The evidence sections whose failed read neutralises this finding (`PUBLIC_EVIDENCE_SECTIONS`). */
  sections?: readonly string[];
}

function formatSpan(seconds: number): string {
  return formatRelativeAgeSeconds(seconds, { suffix: "", unitStyle: "short", invalidFallback: "unknown" });
}

function buildBudget(delayedAfterSec: number, degradedAfterSec: number): PublicComponentBudget {
  return {
    delayedAfterSec,
    degradedAfterSec,
    outageAfterSec: degradedAfterSec * PUBLIC_COMPONENT_OUTAGE_GRACE_MULTIPLIER,
  };
}

export function getPublicAgeBandState(ageSeconds: number, budget: PublicComponentBudget): PublicComponentState {
  if (ageSeconds > budget.outageAfterSec) return "outage";
  if (ageSeconds > budget.degradedAfterSec) return "degraded";
  if (ageSeconds > budget.delayedAfterSec) return "delayed";
  return "operational";
}

/** Grade an age against named bands; `subject` is the plain-language thing that went quiet. */
function gradeAge(
  subject: string,
  ageSeconds: number,
  budget: PublicComponentBudget,
  reasonPrefix: string,
): ComponentFinding | null {
  if (ageSeconds <= budget.delayedAfterSec) return null;
  const age = formatSpan(ageSeconds);
  const state = getPublicAgeBandState(ageSeconds, budget);
  if (state === "outage") {
    return {
      state: "outage",
      summary: `${subject} last updated ${age} ago. Outage declared after ${formatSpan(budget.outageAfterSec)} without an update.`,
      reason: `${reasonPrefix}:outage`,
      ageSeconds,
      budget,
    };
  }
  if (state === "degraded") {
    return {
      state: "degraded",
      summary: `${subject} last updated ${age} ago, past the ${formatSpan(budget.degradedAfterSec)} limit. The last good data is still served.`,
      reason: `${reasonPrefix}:stale`,
      ageSeconds,
      budget,
    };
  }
  return {
    state: "delayed",
    summary: `${subject} last updated ${age} ago, later than the usual ${formatSpan(budget.delayedAfterSec)}. The last good data is still served.`,
    reason: `${reasonPrefix}:delayed`,
    ageSeconds,
    budget,
  };
}

function cacheFindings(key: string, cache: HealthResponse["caches"][string]): ComponentFinding[] {
  const subject = CACHE_IMPACT_SUMMARY[key] ?? `The ${key} data`;
  const findings: ComponentFinding[] = [];
  const ratio = getCacheFreshnessRatio(cache);
  if (ratio == null || cache.ageSeconds == null) {
    findings.push({
      state: "degraded",
      summary: `${subject}: update time is unavailable, so freshness cannot be confirmed.`,
      reason: `cache:${key}:age-unavailable`,
    });
  } else {
    const thresholds = getCacheRatioThresholds(key);
    const graded = gradeAge(
      subject,
      cache.ageSeconds,
      buildBudget(cache.maxAge * thresholds.degraded, cache.maxAge * thresholds.stale),
      `cache:${key}`,
    );
    if (graded) findings.push(graded);
  }
  if (cache.mode === "cached-fallback") {
    findings.push({
      state: "degraded",
      summary: `${subject} are served from a fallback copy while the primary source recovers.`,
      reason: `cache:${key}:cached-fallback`,
    });
  }
  if (cache.degraded === true) {
    // Owner rule (2026-11-11, ADR-42): producer input quality is a notice. The
    // generation is published, so the age bands alone colour the component.
    findings.push({
      state: "operational",
      summary: `${subject}: the latest update reported incomplete inputs.`,
      reason: `cache:${key}:quality:${cache.degradedReason ?? "unknown"}`,
    });
  } else if (cache.degraded === null) {
    // Evidence-plane fault: quality is unknown, not clean (R2), but the age
    // bands still grade the served data, so this is a notice, not orange.
    findings.push({
      state: "operational",
      summary: `${subject}: input quality for the latest update could not be read, so it is unknown.`,
      reason: `cache:${key}:quality-unknown`,
    });
  }
  return findings;
}

export function projectPublicCacheStatus(key: string, cache: HealthResponse["caches"][string]) {
  const findings = cacheFindings(key, cache);
  const state = findings.reduce<PublicComponentState>(
    (worst, finding) => STATE_RANK[finding.state] > STATE_RANK[worst] ? finding.state : worst,
    "operational",
  );
  return { state, findings };
}

/** The sync warning texts that only restate freshness, which the age grade already covers. */
function isMintBurnFreshnessWarning(warning: string): boolean {
  return warning.startsWith("Mint/burn sync freshness is ");
}

function hasWarning(health: HealthResponse, predicate: (warning: string) => boolean): string | undefined {
  return health.warnings.find(predicate);
}

function collectFindings(health: HealthResponse, blacklistImpactStatus?: StatusHealthValue): Map<PublicStatusComponentId, ComponentFinding[]> {
  const findings = new Map<PublicStatusComponentId, ComponentFinding[]>(
    PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, []]),
  );
  const add = (id: PublicStatusComponentId, finding: ComponentFinding | null, ...sections: string[]) => {
    if (finding) findings.get(id)!.push(sections.length > 0 ? { ...finding, sections } : finding);
  };

  // A failed database health check read nothing, so nothing is confirmed (R2),
  // and one failed read is not an outage: ten were published as major outages
  // on 2026-11-03..11 while the API probes of the same runs passed. Callers
  // hold the published state or answer 503 instead of projecting this payload.
  if (health.warnings.includes("db-unhealthy")) {
    for (const id of PUBLIC_STATUS_COMPONENT_IDS) {
      add(id, {
        state: "degraded",
        summary: id === "website-api"
          ? "The database health check failed. Pages and API responses may fail."
          : "Cannot be confirmed while the database health check is failing.",
        reason: "db-unavailable",
      });
    }
    return findings;
  }

  // `d1-capacity-watch` is informational (the worker scores it healthy); only
  // warning/critical capacity degrades (ADR-32). Unreadable or invalid-clock
  // capacity evidence is an evidence-plane fault: a named notice, never
  // healthy evidence and never public orange (R2; 2026-10-23).
  const d1Warning = hasWarning(health, (warning) =>
    warning.startsWith("d1-capacity-") && warning !== "d1-capacity-watch" && warning !== "d1-capacity-normal");
  if (d1Warning) {
    const capacityPressure = d1Warning === "d1-capacity-critical" || d1Warning === "d1-capacity-warning";
    add("website-api", {
      state: capacityPressure ? "degraded" : "operational",
      summary: capacityPressure
        ? "Database storage is close to its limit. Reads continue; some writes may be deferred."
        : "Database capacity evidence is unavailable, so capacity is unknown. Reads and writes are unaffected.",
      reason: d1Warning,
    });
  }

  for (const [key, cache] of Object.entries(health.caches)) {
    // Mirror the shared cache impact floor exactly; findings only explain it.
    if (getCacheImpactStatus(cache, key) === "healthy" && cache.degraded !== true && cache.degraded !== null) continue;
    for (const finding of projectPublicCacheStatus(key, cache).findings) add(PUBLIC_CACHE_COMPONENT[key] ?? "stablecoin-data", finding, `cache:${key}`);
  }

  const publication = health.stablecoinPublication;
  const coverage = health.activePriceCoverage;
  if (publication && publication.status !== "complete") {
    const impact = getStablecoinPublicationImpactStatus(publication);
    add("stablecoin-data", {
      state: impact !== "healthy" ? "degraded" : "operational",
      summary: publication.status === "unknown"
        ? "Listing coverage cannot be verified right now."
        : `${publication.missingActiveIds.length || "Some"} tracked stablecoin${publication.missingActiveIds.length === 1 ? " is" : "s are"} missing from published listings.`,
      reason: publication.status === "unknown" ? "publication-unknown"
        : impact === "healthy" ? "publication-incomplete:asset-scoped" : "publication-incomplete",
    }, "stablecoin-coverage");
  }
  if (coverage) {
    if (coverage.status === "unknown") {
      add("stablecoin-data", {
        state: "degraded",
        summary: "Live price coverage cannot be verified right now.",
        reason: "price-coverage-unknown",
      }, "stablecoin-coverage");
    } else if (getActivePriceCoverageBreadthStatus(
      coverage,
      publication?.status === "incomplete" ? publication.missingActiveIds : [],
    ) !== "healthy") {
      const publicationMissingIds = publication?.status === "incomplete" ? publication.missingActiveIds : [];
      const breadthGaps = countActivePriceBreadthGaps(coverage, publicationMissingIds);
      const totalMissing = coverage.missingPriceCount;
      // Breadth counts undocumented gaps only; the total keeps every missing price visible.
      const thresholdDetail = breadthGaps != null && totalMissing != null && totalMissing > breadthGaps
        ? ` (${breadthGaps} count toward the threshold)` : "";
      add("stablecoin-data", {
        state: "degraded",
        summary: `${totalMissing ?? "Many"} of ${coverage.expectedActiveCount} tracked stablecoins have no live price${thresholdDetail}.`,
        reason: "price-coverage-breadth",
      }, "stablecoin-coverage");
    } else if (coverage.status === "incomplete") {
      add("stablecoin-data", {
        state: "operational",
        summary: `${coverage.missingPriceCount ?? "Some"} tracked assets have no live price. Other listings and prices remain available.`,
        reason: "price-coverage-incomplete:asset-scoped",
      }, "stablecoin-coverage");
    }
  }

  const safety = health.safetyScorePublication;
  if (!safety || health.safetyScorePublicationUnavailableReason) {
    add("safety-scores", {
      state: "degraded",
      summary: "Safety Score publication health is unavailable, so current scores cannot be confirmed.",
      reason: health.safetyScorePublicationUnavailableReason ?? "safety-score-publication-unavailable",
    }, "safety-score-publication");
  } else {
    const budget = getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores);
    const ageSeconds = safety.acceptedAtSec == null ? null : Math.max(0, health.timestamp - safety.acceptedAtSec);
    if (ageSeconds == null) {
      add("safety-scores", {
        state: "degraded",
        summary: "No accepted Safety Score publication is available.",
        reason: "safety-score-publication-missing",
        budget,
      });
    } else {
      add("safety-scores", gradeAge("Safety Scores", ageSeconds, budget, "safety-score-publication"));
    }
    if (safety.status === "held") {
      // Ratings-held disclosure lives here only; rating surfaces no longer carry a notice.
      // A hold is a notice: the accepted scores' age alone grades the component.
      const heldSince = safety.heldSinceSec != null
        ? ` since ${new Date(safety.heldSinceSec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "";
      add("safety-scores", {
        state: "operational",
        summary: `Ratings are held at the last verified snapshot${heldSince} while required inputs recover. The last accepted scores are still served when available.`,
        reason: "safety-score-publication-held",
        ageSeconds,
        budget,
      });
      for (const reason of safety.reasons) {
        add("safety-scores", {
          state: "operational",
          summary: "Safety Score publication is held while required inputs recover.",
          reason: `safety-score-publication-held:${reason.code}`,
          ageSeconds,
          budget,
        });
      }
    }
  }

  const yieldWarning = hasWarning(health, (warning) =>
    warning.startsWith("yield-safety-unrated-serving") || warning === "yield-safety-availability-unknown");
  if (yieldWarning) {
    add("yield", {
      state: "degraded",
      summary: yieldWarning === "yield-safety-availability-unknown"
        ? "Safety ratings on yield rankings cannot be verified right now."
        : "Yield rankings are served without current safety ratings.",
      reason: yieldWarning,
      // Only "availability unknown" can come from a failed read; the unrated
      // verdict needs every yield read to have succeeded.
    }, ...(yieldWarning === "yield-safety-availability-unknown"
      ? ["yield-safety", "yield-safety-live-identity", "safety-score-publication"] : []));
  }

  // Graded by success age only; the worker's run-level freshness band is not
  // a second public authority (R5). Partial or failed runs are notices.
  const mintBurnSync = health.mintBurn.sync;
  const mintBurnAgeSeconds = mintBurnSync.lastSuccessfulSyncAt == null
    ? null
    : Math.max(0, health.timestamp - mintBurnSync.lastSuccessfulSyncAt);
  if (mintBurnSync.freshnessStatus == null || mintBurnSync.criticalLaneHealthy == null || mintBurnAgeSeconds == null) {
    add("mint-burn", {
      state: "degraded",
      summary: "Mint and burn sync evidence is unavailable.",
      reason: health.mintBurn.unavailableReason ?? "mint-burn-evidence-unavailable",
    }, "mint-burn");
  } else {
    add("mint-burn", gradeAge("Mint and burn events", mintBurnAgeSeconds,
      getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.mintBurn), "mint-burn-sync"));
    if (!mintBurnSync.criticalLaneHealthy || (mintBurnSync.warning != null && !isMintBurnFreshnessWarning(mintBurnSync.warning))) {
      add("mint-burn", {
        state: "operational",
        summary: mintBurnSync.criticalLaneHealthy
          ? "Critical mint and burn data is fresh. The latest run reported an execution notice."
          : "The latest mint and burn run failed. The last successful update is still served.",
        reason: mintBurnSync.criticalLaneHealthy ? "mint-burn-run-degraded" : "mint-burn-run-failed",
      });
    }
  }

  const retainedBlacklist = health.components?.find((component) => component.id === "blacklist");
  const blacklistStatus = health.blacklist.missingRatio == null
    ? getBlacklistGapStatus({ missingRatio: null })
    : blacklistImpactStatus
      ?? (retainedBlacklist ? (retainedBlacklist.state === "operational" ? "healthy" : "degraded") : null)
      ?? getBlacklistGapStatus({ missingRatio: health.blacklist.missingRatio });
  if (blacklistStatus !== "healthy") {
    add("blacklist", {
      state: "degraded",
      summary: health.blacklist.missingRatio == null
        ? "Freeze and blacklist event totals cannot be verified right now."
        : "Some freeze and blacklist events are missing amounts, so frozen totals are incomplete.",
      reason: health.blacklist.missingRatio == null
        ? health.blacklist.unavailableReason ?? "blacklist-evidence-unavailable"
        : "blacklist-amounts-missing",
    }, "blacklist");
  }

  const scheduler = health.schedulerLiveness;
  if (scheduler) {
    const lanes = [
      {
        subject: "Scheduled data refresh",
        ageSeconds: scheduler.ageSeconds,
        status: scheduler.status,
        warningAfterSec: scheduler.warningAfterSec,
        staleAfterSec: scheduler.staleAfterSec,
        reason: "scheduler",
        unavailableReason: scheduler.unavailableReason,
      },
      {
        subject: "Background computation",
        ageSeconds: scheduler.heavy.ageSeconds,
        status: scheduler.heavy.status,
        warningAfterSec: scheduler.heavy.warningAfterSec,
        staleAfterSec: scheduler.heavy.staleAfterSec,
        reason: "heavy-scheduler",
        unavailableReason: scheduler.heavy.unavailableReason,
      },
    ];
    for (const lane of lanes) {
      if (lane.status === "unavailable" || lane.ageSeconds == null) {
        if (lane.status === "healthy") continue;
        add("data-refresh", {
          state: "degraded",
          summary: `${lane.subject} evidence is unavailable, so delivery cannot be confirmed.`,
          reason: `${lane.reason}:unavailable:${(lane.unavailableReason ?? "unknown").slice(0, 80)}`,
        }, lane.reason);
        continue;
      }
      add("data-refresh", gradeAge(
        lane.subject, lane.ageSeconds, buildBudget(lane.warningAfterSec, lane.staleAfterSec), lane.reason,
      ));
    }
  }

  const openCircuits = health.circuits ? countPublicImpactOpenCircuits(health.circuits) : null;
  if (getCircuitImpactStatus(openCircuits) !== "healthy") {
    const sources = Object.entries(health.circuits ?? {})
      .filter(([key, circuit]) => isPublicImpactCircuitKey(key) && circuit.state === "open")
      .map(([key]) => key).sort().slice(0, 12).map((key) => key.slice(0, 80));
    add("data-refresh", {
      state: "degraded",
      summary: openCircuits == null
        ? "Upstream source health cannot be read right now."
        : `${openCircuits} upstream data providers are paused after repeated failures. Affected data keeps its last good value.`,
      reason: openCircuits == null ? `circuits-unavailable:${health.circuitsUnavailableReason ?? "unknown"}`
        : `upstream-circuits-open:${openCircuits}:${sources.join(",")}`,
    }, "circuits");
  }

  return findings;
}

/** Previous persisted state per component, used to carry `since` forward. */
export type PublicComponentSinceMap = Partial<Record<PublicStatusComponentId, { state: PublicComponentState; since: number | null }>>;

export interface PublicStatusProjection {
  headline: PublicStatusHeadline;
  components: PublicStatusComponent[];
}

export function buildPublicHeadline(
  components: readonly (Pick<PublicStatusComponent, "id" | "state"> & Partial<Pick<PublicStatusComponent, "reasons" | "held">>)[],
): PublicStatusHeadline {
  const affected = components
    .filter((component) => component.state !== "operational"
      && !(component.reasons?.length && component.reasons.every((reason) =>
        reason === "publication-incomplete:asset-scoped" || reason === "price-coverage-incomplete:asset-scoped")))
    .sort((a, b) => STATE_RANK[b.state] - STATE_RANK[a.state]
      || PUBLIC_STATUS_COMPONENT_IDS.indexOf(a.id) - PUBLIC_STATUS_COMPONENT_IDS.indexOf(b.id));
  const outages = affected.filter((component) => component.state === "outage");
  const names = (items: readonly { id: PublicStatusComponentId }[]) =>
    items.map((item) => PUBLIC_COMPONENT_LABEL[item.id]).join(", ");
  const ids = affected.map((component) => component.id);

  if (outages.length >= 2 || outages.some((component) => PUBLIC_CORE_COMPONENT_IDS.includes(component.id))) {
    return { state: "major-outage", title: `Major outage: ${names(outages)}`, affected: ids };
  }
  if (outages.length === 1) {
    return { state: "partial-outage", title: `Partial outage: ${names(outages)}`, affected: ids };
  }
  const degraded = affected.filter((component) => component.state === "degraded");
  if (degraded.length > 0) {
    return { state: "degraded", title: `Degraded: ${names(degraded)}`, affected: ids };
  }
  if (affected.length > 0) {
    return { state: "delayed", title: `Updates delayed: ${names(affected)}`, affected: ids };
  }
  // A held component (ADR-42) republishes its last state and reasons, so its
  // failed read is a notice even when those reasons are empty (R2).
  const notices = components.filter((component) => component.reasons?.length || component.held);
  return {
    state: "operational",
    title: notices.length > 0 ? "Systems operational with notices" : "All systems operational",
    affected: notices.map((component) => component.id),
  };
}

/**
 * Project a public health payload onto components and a headline. `previous`
 * carries persisted `since` values forward while a component keeps its state.
 * Fresh classification is internal; subsequent projections retain its component,
 * because public gap counts deliberately include queued proofs.
 *
 * Every component with evidence that could not be read carries `held`
 * (ADR-42). `holdable` names the components whose last publication the caller
 * applies over the result: only for those does a finding from an unreadable
 * section become a notice; every other component keeps the R2 colour of the
 * failed read. Default: none.
 */
export function projectPublicStatus(
  health: HealthResponse,
  previous: PublicComponentSinceMap = {},
  blacklistImpactStatus?: StatusHealthValue,
  options: { holdable?: (id: PublicStatusComponentId) => boolean } = {},
): PublicStatusProjection {
  const findings = collectFindings(health, blacklistImpactStatus);
  const unreadable = new Set(health.warnings.includes("db-unhealthy") ? [] : classifyUnreadablePublicSections(health));
  let neutralised = false;
  for (const [id, list] of findings) {
    if (!options.holdable?.(id)) continue;
    list.forEach((finding, index) => {
      if (!finding.sections?.some((section) => unreadable.has(section))) return;
      list[index] = { ...finding, state: "operational" };
      neutralised = true;
    });
  }

  // R2 fail-safe: surface a raw failure only when no non-operational finding
  // explains it. Asset-scoped findings still attribute the raw verdict; their
  // service-wide severity is decided separately by buildPublicHeadline. A held
  // read failure also explains it.
  const anyFinding = [...findings.values()].some((list) => list.some((finding) =>
    finding.state !== "operational"));
  if (!anyFinding && !neutralised && health.status !== "healthy") {
    findings.get("website-api")!.push({
      state: "degraded",
      summary: "Some public health checks are not passing.",
      reason: `unattributed-public-health:${health.status}`,
    });
  }

  const components = PUBLIC_STATUS_COMPONENT_IDS.map((id): PublicStatusComponent => {
    const list = findings.get(id)!;
    const worst = list.reduce<ComponentFinding | null>(
      (lead, finding) => (lead == null || STATE_RANK[finding.state] > STATE_RANK[lead.state] ? finding : lead),
      null,
    );
    const state = worst?.state ?? "operational";
    const prior = previous[id];
    const sections = [...unreadable].filter((section) => PUBLIC_EVIDENCE_SECTIONS[section]?.includes(id));
    return {
      id,
      state,
      summary: worst?.summary ?? "",
      reasons: [...new Set(list.map((finding) => finding.reason))],
      ageSeconds: worst?.ageSeconds ?? null,
      budget: worst?.budget ?? null,
      since: prior && prior.state === state ? prior.since : null,
      // No clock is known here; the writer and the snapshot reader supply it.
      ...(sections.length > 0 ? { held: { since: health.timestamp, confirmedAt: null, sections, expired: true } } : {}),
    };
  });

  return { headline: buildPublicHeadline(components), components };
}

/**
 * Public transition hysteresis (WS1.2, 2026-10-23): a component's published
 * state changes only after this many consecutive evaluations agree on a
 * change in the same direction, entering or clearing. An outage (age past the
 * outage band, already a full further budget of grace) bypasses it on entry.
 */
const PUBLIC_STATUS_HYSTERESIS_EVALUATIONS = 2;

/** A raw state change waiting for confirmation: latest raw state, streak length, first-seen time. */
export interface PublicComponentPending {
  state: PublicComponentState;
  count: number;
  firstSeenAt: number;
}

/** The previously published component plus its unconfirmed raw change and hold clock. */
export type PublicComponentPublished = Pick<PublicStatusComponent, "state" | "since" | "reasons">
  & Partial<Pick<PublicStatusComponent, "summary" | "ageSeconds" | "budget" | "held">>
  & { pending?: PublicComponentPending | null; confirmedAt?: number | null };

function direction(from: PublicComponentState, to: PublicComponentState): number {
  return Math.sign(STATE_RANK[to] - STATE_RANK[from]);
}

/** A hold is "not confirmed" once its clock is unknown or older than `maxHoldSec`. */
function withHoldClock(held: PublicComponentHeld, confirmedAt: number | null, now: number, maxHoldSec: number): PublicComponentHeld {
  return { ...held, confirmedAt, expired: confirmedAt == null || now - confirmedAt > maxHoldSec };
}

/**
 * Publish a raw projection through hysteresis. Unchanged, newly enrolled and
 * outage components publish at once; any other change is held at the prior
 * published state until it repeats in the same direction, then publishes with
 * `since` at the streak's first observation. A prior record without a summary
 * (written before hysteresis) cannot be held faithfully and publishes at once.
 *
 * With `maxHoldSec`, a component marked `held` (ADR-42) is component-level
 * like every other run: a run counts toward a pending worsening when evidence
 * read in that run proves the worse state, and the evidence may differ between
 * the two runs. No failed read contributes, because its finding is
 * neutralised. A held run that is not worse republishes the published state
 * and drops the pending change, worsening or clear, so a held run whose
 * readable evidence is clear resets it. `confirmedAt` (the last run that read
 * every section) is renewed only without a hold; `held.expired` is set past
 * `maxHoldSec`, and expiry changes the label only.
 */
export function applyPublicStatusHysteresis(
  raw: PublicStatusProjection,
  previous: ReadonlyMap<PublicStatusComponentId, PublicComponentPublished>,
  now: number,
  maxHoldSec?: number,
): {
  projection: PublicStatusProjection;
  pending: Partial<Record<PublicStatusComponentId, PublicComponentPending>>;
  confirmedAt: Partial<Record<PublicStatusComponentId, number | null>>;
} {
  const pending: Partial<Record<PublicStatusComponentId, PublicComponentPending>> = {};
  const confirmedAt: Partial<Record<PublicStatusComponentId, number | null>> = {};
  const components = raw.components.map((component): PublicStatusComponent => {
    const prior = previous.get(component.id);
    const held = maxHoldSec == null ? undefined : component.held;
    confirmedAt[component.id] = held ? prior?.confirmedAt ?? null : now;
    if (held) {
      const hold = withHoldClock({ ...held, since: prior?.held?.since ?? now }, prior?.confirmedAt ?? null, now, maxHoldSec!);
      const worse = prior && STATE_RANK[component.state] > STATE_RANK[prior.state];
      if (prior && !worse && !prior.reasons.includes("db-unavailable")) {
        return {
          id: component.id, state: prior.state, summary: prior.summary ?? "", reasons: prior.reasons,
          ageSeconds: prior.ageSeconds ?? null, budget: prior.budget ?? null, since: prior.since, held: hold,
        };
      }
      component = { ...component, held: hold };
    }
    if (!prior || prior.state === component.state) return component;
    // A stored `db-unavailable` state was an unreadable evaluation, not a
    // verdict to hold (written before 2026-11-11): this evaluation replaces it.
    if (prior.reasons.includes("db-unavailable")) return component;
    if (component.state === "outage") return { ...component, since: now };
    const dir = direction(prior.state, component.state);
    const streak = prior.pending && direction(prior.state, prior.pending.state) === dir ? prior.pending : null;
    const next = { state: component.state, count: (streak?.count ?? 0) + 1, firstSeenAt: streak?.firstSeenAt ?? now };
    if (next.count >= PUBLIC_STATUS_HYSTERESIS_EVALUATIONS) return { ...component, since: next.firstSeenAt };
    if (prior.summary === undefined) return { ...component, since: now };
    pending[component.id] = next;
    return {
      id: component.id,
      state: prior.state,
      summary: prior.summary,
      reasons: prior.reasons,
      ageSeconds: prior.ageSeconds ?? null,
      budget: prior.budget ?? null,
      since: prior.since,
      ...(component.held ? { held: component.held } : {}),
    };
  });
  return { projection: { headline: buildPublicHeadline(components), components }, pending, confirmedAt };
}

/**
 * Read-time hold for `/api/health`: a live re-projection may not publish a
 * worse, unconfirmed state ahead of the persisted hysteresis (outage excepted),
 * and may not clear a state the snapshot is still confirming. A recovery that
 * appears only at read time (a producer published since the snapshot) clears
 * at once: clearing on fresh data is honest.
 * A held live component (ADR-42) keeps the published one, outage excepted, with
 * the published hold clock (or `hold.confirmedAt(id)`, null when the
 * publication could not read that component either) re-dated for `hold.now`.
 * With `rawAtSnapshot` null (a live fallback) only that hold applies, and not
 * over a worse live state, which readable evidence proved.
 */
export function holdPublicStatusAtReadTime(
  live: PublicStatusProjection,
  published: readonly PublicStatusComponent[],
  rawAtSnapshot: PublicStatusProjection | null,
  hold?: { now: number; maxHoldSec: number; confirmedAt: (id: PublicStatusComponentId) => number | null },
): PublicStatusProjection {
  const publishedById = new Map(published.map((component) => [component.id, component]));
  const rawById = new Map(rawAtSnapshot?.components.map((component) => [component.id, component.state]));
  const components = live.components.map((component) => {
    const snap = publishedById.get(component.id);
    const chosen = component.held && snap && component.state !== "outage"
      && (rawAtSnapshot || STATE_RANK[component.state] <= STATE_RANK[snap.state]) ? snap
      : !snap || !rawAtSnapshot || snap.state === component.state || component.state === "outage"
        || !(STATE_RANK[component.state] > STATE_RANK[snap.state] || rawById.get(component.id) !== snap.state)
        ? component : snap;
    // The label follows the live read: a fully read component sheds the published hold.
    const { held: _held, ...rest } = chosen;
    if (!component.held) return rest;
    return { ...rest, held: !hold ? component.held : withHoldClock({ ...component.held, since: snap?.held?.since ?? component.held.since },
      snap?.held ? snap.held.confirmedAt : hold.confirmedAt(component.id), hold.now, hold.maxHoldSec) };
  });
  return { headline: buildPublicHeadline(components), components };
}

/** Compact per-component record persisted with public transitions (non-operational only). */
export function toPublicTransitionComponents(
  components: readonly PublicStatusComponent[],
): PublicStatusTransitionComponent[] {
  return components
    .filter((component) => component.state !== "operational")
    .map((component) => ({ id: component.id, state: component.state, reasons: component.reasons }));
}

/**
 * Stored public history is served under the current colouring rule (owner
 * ruling 2026-11-11): a component whose every stored reason is producer input
 * quality, a notice now, reads as operational and leaves the row.
 */
export function dropNoticeOnlyTransitionComponents(
  components: readonly PublicStatusTransitionComponent[],
): PublicStatusTransitionComponent[] {
  return components.filter((component) => component.reasons.length === 0
    || !component.reasons.every((reason) => /^cache:[^:]+:quality(?::|-unknown$)/.test(reason)));
}

/** Legacy three-level projection of a headline, for the `status_transitions` level columns. */
export function headlineToStatusLevel(state: PublicStatusHeadline["state"]): "healthy" | "degraded" | "stale" {
  if (state === "operational") return "healthy";
  if (state === "partial-outage" || state === "major-outage") return "stale";
  return "degraded";
}

/**
 * Public evidence sections (ADR-32: one authority): each independently read
 * section of the public health body and the components it feeds. One read
 * can feed two components (Safety publication health feeds Safety Scores and
 * yield); `public-status-components.test.ts` iterates both registries.
 * Evidence that colours no component stays outside: the mint/burn row count
 * (operator diagnostics only), `operatorAlerts` and `telegramSummary`.
 * A scheduler lane counts only with `readFailed`, set for a rejected query:
 * `slot-start-query-failed` also names an invalid observation clock, which
 * was read.
 */
export const PUBLIC_EVIDENCE_SECTIONS: Readonly<Record<string, readonly PublicStatusComponentId[]>> = {
  database: PUBLIC_STATUS_COMPONENT_IDS,
  "d1-capacity": ["website-api"],
  "stablecoin-coverage": ["stablecoin-data"],
  "safety-score-publication": ["safety-scores", "yield"],
  "yield-safety": ["yield"],
  "yield-safety-live-identity": ["yield"],
  "mint-burn": ["mint-burn"],
  blacklist: ["blacklist"],
  scheduler: ["data-refresh"],
  "heavy-scheduler": ["data-refresh"],
  circuits: ["data-refresh"],
  ...Object.fromEntries(PUBLIC_CACHE_LANES.map((lane) => [`cache:${lane.cacheKey}`, [lane.publicComponent]])),
};

/**
 * The evidence sections whose read failed in a stored public health body, in
 * registry order. Only named read failures count: missing, malformed, invalid
 * or future-dated evidence is a finding, not a read failure (R2). A cache lane
 * counts only when its age is also unavailable, since a fallback read may
 * still have graded it.
 */
export function classifyUnreadablePublicSections(health: Pick<HealthResponse, "warnings" | "activePriceCoverage"
  | "mintBurn" | "blacklist" | "schedulerLiveness" | "circuitsUnavailableReason" | "caches">): string[] {
  const has = (warning: string) => health.warnings.includes(warning);
  const unreadable = new Set<string>();
  const mark = (section: string, failed: boolean) => {
    if (failed) unreadable.add(section);
  };
  mark("database", has("db-unhealthy"));
  mark("d1-capacity", has("d1-capacity-query-failed"));
  mark("stablecoin-coverage", health.activePriceCoverage?.unavailableReason === "coverage-read-failed");
  // Their `*-read-failed` reasons also name rows that were read but failed to
  // decode, so only the `read-failed:<section>` marker of a rejected read counts.
  for (const section of ["safety-score-publication", "yield-safety", "yield-safety-live-identity"]) {
    mark(section, has(`read-failed:${section}`));
  }
  mark("mint-burn", health.mintBurn.unavailableReason === "mint-burn-read-failed"
    || health.mintBurn.unavailableReason === "mint-burn-output-read-failed");
  mark("blacklist", health.blacklist.unavailableReason === "blacklist-read-failed");
  mark("scheduler", health.schedulerLiveness?.readFailed === true);
  mark("heavy-scheduler", health.schedulerLiveness?.heavy.readFailed === true);
  mark("circuits", health.circuitsUnavailableReason === "circuits-read-failed");
  // `cache-freshness-query-failed` also names a missing, malformed or future
  // DEWS pointer that was read, so only the rejected-read markers count.
  for (const lane of PUBLIC_CACHE_LANES) {
    mark(`cache:${lane.cacheKey}`, (has(`read-failed:cache:${lane.cacheKey}`) || has("read-failed:cache:__cache__"))
      && health.caches[lane.cacheKey]?.ageSeconds == null);
  }
  return Object.keys(PUBLIC_EVIDENCE_SECTIONS).filter((section) => unreadable.has(section));
}

/** The registry the cache mapping must cover (exported for the completeness test). */
export const PUBLIC_STATUS_CACHE_REGISTRY_KEYS: readonly string[] = Object.keys(CACHE_AVAILABILITY_MAX_AGE_SEC);
