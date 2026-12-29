/**
 * Incident grouping + quarantine for the Stage 2 corpus.
 *
 * The raw depeg_events corpus is flapping-dominated (spike: 34k events, 98%
 * shallow, top coins 1000s of fragments). Grouping collapses same-coin,
 * same-direction fragments separated by < 6h into one incident; quarantine
 * removes pathological high-frequency detectors so they cannot dominate a
 * stratum. Outcome labels use explicit closure reasons with a recovery-price
 * fallback only for legacy rows that predate reliable reasons.
 */

import { DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC } from "../depeg-operational-config";
import { median } from "../stats";
import { classifyDepegClosure, isDepegRecovery } from "../depeg-closure";
import type { DepegDirection } from "../../types/peg";
import type { DdrHistoricalEvent } from "./inputs";
import {
  currencyClass,
  depthBucket,
  type DdrCurrencyClass,
  type DdrDepthBucket,
  type DdrStructuralClass,
} from "./strata";

const DURATION_LABEL_MERGE_GAP_SEC = 24 * 3600;
// Quarantine targets the pathological flap tail only (corpus counts sit at
// 765/412/382/334/215, then a gap to 151); ordinary high-frequency coins stay
// in the corpus because coin-dedup already bounds their band influence and
// removing them starves severe/catastrophic strata below support floors.
const QUARANTINE_MIN_INCIDENTS = 200;
const QUARANTINE_MAX_MEDIAN_DURATION_SEC = 2.01 * 3600;

export interface DdrIncidentFragment {
  offsetSec: number;
  peakDeviationBps: number;
}

export interface DdrIncident {
  stablecoinId: string;
  direction: DepegDirection;
  /** worst (largest magnitude) peak deviation across merged fragments */
  peakDeviationBps: number;
  depth: DdrDepthBucket;
  currency: DdrCurrencyClass;
  /** assigned by the caller from registry structural class; defaults fragile */
  structural: DdrStructuralClass;
  startedAt: number;
  endedAt: number | null;
  durationSec: number | null;
  /** True when the terminal union boundary has a recovery close; conflicting ties are not recovered. */
  recovered: boolean;
  /** Timed onset/severity observations relative to incident start; empty means legacy depth is unsupported. */
  fragments?: DdrIncidentFragment[];
  /** DDRv5: when the coin entered a terminal lifecycle state (epoch sec), set by the caller for unrecovered incidents. */
  terminalAt?: number | null;
}

function timedSeverityFragments(event: DdrHistoricalEvent, incidentStartedAt: number): DdrIncidentFragment[] {
  const fragments: DdrIncidentFragment[] = [];
  if (event.onsetDeviationBps != null && Number.isFinite(event.onsetDeviationBps)) {
    fragments.push({ offsetSec: event.startedAt - incidentStartedAt, peakDeviationBps: event.onsetDeviationBps });
  }
  for (const observation of event.severityObservations ?? []) {
    const availableAt = observation.availableAt ?? observation.observedAt;
    if (
      !Number.isFinite(observation.observedAt) ||
      !Number.isFinite(availableAt) ||
      !Number.isFinite(observation.deviationBps) ||
      observation.observedAt < event.startedAt ||
      availableAt < observation.observedAt ||
      (event.endedAt != null && availableAt > event.endedAt)
    ) continue;
    fragments.push({
      offsetSec: availableAt - incidentStartedAt,
      peakDeviationBps: observation.deviationBps,
    });
  }
  return fragments;
}

function recoveredEvent(event: DdrHistoricalEvent): boolean {
  const closure = classifyDepegClosure(event);
  return isDepegRecovery(closure);
}

/** Open members dominate; equal-end conflicts conservatively require both recovery labels. */
function mergeIncidentBoundary(
  current: Pick<DdrIncident, "endedAt" | "recovered">,
  nextEnd: number | null,
  nextRecovered: boolean,
): void {
  if (current.endedAt == null) {
    current.recovered = false;
  } else if (nextEnd == null || nextEnd > current.endedAt) {
    current.endedAt = nextEnd;
    current.recovered = nextEnd != null && nextRecovered;
  } else if (nextEnd === current.endedAt) {
    current.recovered = current.recovered && nextRecovered;
  }
}

/**
 * Group raw events into incidents. `currencyOf` resolves a coin's peg currency;
 * structural class is filled later (defaults "fragile") by the caller.
 */
export function groupIncidents(
  events: DdrHistoricalEvent[],
  currencyOf: (stablecoinId: string) => string,
): DdrIncident[] {
  const byKey = new Map<string, DdrHistoricalEvent[]>();
  for (const ev of events) {
    const key = `${ev.stablecoinId}|${ev.direction}`;
    const list = byKey.get(key);
    if (list) list.push(ev);
    else byKey.set(key, [ev]);
  }

  const incidents: DdrIncident[] = [];
  for (const [key, list] of byKey) {
    const [stablecoinId, direction] = key.split("|") as [string, DepegDirection];
    list.sort((a, b) => a.startedAt - b.startedAt);

    let cur: {
      startedAt: number;
      endedAt: number | null;
      worstBps: number;
      recovered: boolean;
      fragments: DdrIncidentFragment[];
    } | null = null;

    const flush = () => {
      if (!cur) return;
      const durationSec = cur.endedAt != null ? Math.max(0, cur.endedAt - cur.startedAt) : null;
      incidents.push({
        stablecoinId,
        direction,
        peakDeviationBps: cur.worstBps,
        depth: depthBucket(cur.worstBps),
        currency: currencyClass(currencyOf(stablecoinId)),
        structural: "fragile",
        startedAt: cur.startedAt,
        endedAt: cur.endedAt,
        durationSec,
        recovered: cur.endedAt != null && cur.recovered,
        fragments: cur.fragments,
      });
      cur = null;
    };

    for (const ev of list) {
      if (!cur) {
        cur = {
          startedAt: ev.startedAt,
          endedAt: ev.endedAt,
          worstBps: ev.peakDeviationBps,
          recovered: recoveredEvent(ev),
          fragments: timedSeverityFragments(ev, ev.startedAt),
        };
        continue;
      }
      // An open fragment keeps the incident open; otherwise check the gap.
      const prevEnd = cur.endedAt;
      const contiguous = prevEnd == null || ev.startedAt - prevEnd < DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC;
      if (contiguous) {
        if (Math.abs(ev.peakDeviationBps) > Math.abs(cur.worstBps)) cur.worstBps = ev.peakDeviationBps;
        mergeIncidentBoundary(cur, ev.endedAt, recoveredEvent(ev));
        cur.fragments.push(...timedSeverityFragments(ev, cur.startedAt));
      } else {
        flush();
        cur = {
          startedAt: ev.startedAt,
          endedAt: ev.endedAt,
          worstBps: ev.peakDeviationBps,
          recovered: recoveredEvent(ev),
          fragments: timedSeverityFragments(ev, ev.startedAt),
        };
      }
    }
    flush();
  }

  return incidents;
}

/**
 * Regroup live 6h incidents into the sticky labels used only by Stage 2.
 */
export function groupDurationLabelIncidents(incidents: DdrIncident[]): DdrIncident[] {
  const byKey = new Map<string, DdrIncident[]>();
  for (const incident of incidents) {
    const key = `${incident.stablecoinId}|${incident.direction}`;
    const list = byKey.get(key);
    if (list) list.push(incident);
    else byKey.set(key, [incident]);
  }

  const grouped: DdrIncident[] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => a.startedAt - b.startedAt);
    let current: DdrIncident | null = null;

    const startGroup = (incident: DdrIncident): DdrIncident => ({
      ...incident,
      endedAt: incident.endedAt,
      durationSec: incident.endedAt == null ? null : Math.max(0, incident.endedAt - incident.startedAt),
      recovered: incident.endedAt != null && incident.recovered,
      fragments: incident.fragments?.map((fragment) => ({ ...fragment })) ?? [],
    });

    for (const incident of list) {
      if (!current) {
        current = startGroup(incident);
        continue;
      }

      const previousEnd = current.endedAt;
      const contiguous =
        previousEnd == null || incident.startedAt - previousEnd < DURATION_LABEL_MERGE_GAP_SEC;
      if (!contiguous) {
        grouped.push(current);
        current = startGroup(incident);
        continue;
      }

      if (Math.abs(incident.peakDeviationBps) > Math.abs(current.peakDeviationBps)) {
        current.peakDeviationBps = incident.peakDeviationBps;
        current.depth = depthBucket(incident.peakDeviationBps);
      }
      mergeIncidentBoundary(current, incident.endedAt, incident.recovered);
      current.durationSec =
        current.endedAt == null ? null : Math.max(0, current.endedAt - current.startedAt);
      const offsetSec = Math.max(0, incident.startedAt - current.startedAt);
      current.fragments!.push(
        ...(incident.fragments ?? []).map((fragment) => ({
          offsetSec: offsetSec + fragment.offsetSec,
          peakDeviationBps: fragment.peakDeviationBps,
        })),
      );
    }

    if (current) grouped.push(current);
  }

  return grouped;
}

/**
 * Coins whose history is too fragmented/noisy to inform duration. Excluded from
 * the Stage 2 training set (the >30-incidents, <2.01h-median detector rule).
 */
export function quarantinedCoins(incidents: DdrIncident[]): Set<string> {
  const byCoin = new Map<string, number[]>();
  for (const inc of incidents) {
    if (inc.durationSec == null) continue;
    const list = byCoin.get(inc.stablecoinId);
    if (list) list.push(inc.durationSec);
    else byCoin.set(inc.stablecoinId, [inc.durationSec]);
  }
  const out = new Set<string>();
  for (const [coin, durations] of byCoin) {
    // Quarantine uses the conventional average-of-middle median; Stage 2 uses
    // interpolated percentiles for its public estimates.
    if (
      durations.length > QUARANTINE_MIN_INCIDENTS &&
      (median(durations) ?? 0) < QUARANTINE_MAX_MEDIAN_DURATION_SEC
    ) {
      out.add(coin);
    }
  }
  return out;
}
