"use client";

import { useState, type ReactNode } from "react";
import type { PublicStatusHistoryBoundary, PublicStatusTransition } from "@shared/types/status/public-health";
import { PUBLIC_COMPONENT_LABEL, PUBLIC_COMPONENT_STATE_TONE } from "@shared/lib/classification";
import { formatElapsedSeconds } from "@shared/lib/format";
import { ComponentStatePill, TechnicalDetail, Timestamp } from "@/components/status/page-primitives";
import {
  foldLegacyIncidents,
  foldPublicIncidents,
  type LegacyIncident,
  type PublicIncident,
} from "@/lib/status/public-status-timeline";

const INITIAL_VISIBLE_INCIDENTS = 10;

function IncidentTechnicalDetail({ reasons }: { reasons: readonly string[] }) {
  if (reasons.length === 0) return null;
  return (
    <TechnicalDetail className="mt-1">
      <ul className="space-y-0.5">
        {reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    </TechnicalDetail>
  );
}

function IncidentTimes({
  startedAt,
  startKnown,
  resolvedAt,
  handedOff = false,
  nowSec,
  liveRecovered = false,
}: {
  startedAt: number;
  startKnown: boolean;
  resolvedAt: number | null;
  /** The operator log stopped at the cutover; the component log carries on from `resolvedAt`. */
  handedOff?: boolean;
  nowSec: number;
  /** The live verdict is operational before the next persisted check records the recovery. */
  liveRecovered?: boolean;
}) {
  const end = resolvedAt ?? nowSec;
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      <span>
        {startKnown ? "Started" : "Open before"} <Timestamp epochSec={startedAt} nowSec={nowSec} />
      </span>
      <span>
        {resolvedAt != null
          ? handedOff
            ? <>Handed off to the component log <Timestamp epochSec={resolvedAt} nowSec={nowSec} /></>
            : <>Resolved <Timestamp epochSec={resolvedAt} nowSec={nowSec} /></>
          : liveRecovered ? "Recovered; the next check records the end time" : "Ongoing"}
      </span>
      <span className="pharos-numeric">
        {startKnown ? "" : "At least "}
        {formatElapsedSeconds(Math.max(0, end - startedAt))}
      </span>
    </p>
  );
}

function PublicIncidentItem({
  incident,
  nowSec,
  liveRecovered,
}: {
  incident: PublicIncident;
  nowSec: number;
  liveRecovered: boolean;
}) {
  // An ongoing incident reads as what it is now; a resolved one as its peak.
  const ongoing = incident.resolvedAt == null;
  const affected = ongoing ? incident.current : incident.components.map(({ id, worstState }) => ({ id, state: worstState }));
  const state = ongoing ? incident.currentState : incident.worstState;
  const names = affected.map((component) => PUBLIC_COMPONENT_LABEL[component.id]);
  return (
    <li className="border-b border-border/60 py-3 last:border-0">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 text-sm font-medium text-foreground">
          {names.length > 0 ? names.join(", ") : "Public status not operational"}
        </h3>
        <ComponentStatePill state={state} className="shrink-0" />
      </div>
      <IncidentTimes {...incident} nowSec={nowSec} liveRecovered={liveRecovered} />
      {affected.length > 1 ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {affected
            .map((component) => `${PUBLIC_COMPONENT_LABEL[component.id]}: ${PUBLIC_COMPONENT_STATE_TONE[component.state].label}`)
            .join(" · ")}
        </p>
      ) : null}
      {state !== incident.worstState ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Peaked at {PUBLIC_COMPONENT_STATE_TONE[incident.worstState].label.toLowerCase()} earlier in this incident.
        </p>
      ) : null}
      <IncidentTechnicalDetail reasons={incident.reasons} />
    </li>
  );
}

function LegacyIncidentItem({ incident, nowSec }: { incident: LegacyIncident; nowSec: number }) {
  return (
    <li className="border-b border-border/60 py-3 last:border-0">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 text-sm font-medium text-foreground">Earlier incident (overall state only)</h3>
        <ComponentStatePill state={incident.worstStatus === "stale" ? "outage" : "degraded"} className="shrink-0" />
      </div>
      <IncidentTimes {...incident} nowSec={nowSec} />
      <IncidentTechnicalDetail reasons={incident.reasons} />
    </li>
  );
}

function BoundedList<T extends { id: number }>({
  items,
  noun,
  render,
}: {
  items: readonly T[];
  noun: string;
  render: (item: T) => ReactNode;
}) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? items : items.slice(0, INITIAL_VISIBLE_INCIDENTS);
  return (
    <>
      <ol>{visible.map(render)}</ol>
      {items.length > INITIAL_VISIBLE_INCIDENTS ? (
        <button
          type="button"
          className="pharos-focus-ring mt-2 inline-flex min-h-11 items-center rounded-sm text-xs text-muted-foreground underline hover:text-foreground sm:min-h-8"
          onClick={() => setShowAll((value) => !value)}
        >
          {showAll ? `Show the latest ${INITIAL_VISIBLE_INCIDENTS} ${noun}` : `Show all ${items.length} ${noun}`}
        </button>
      ) : null}
    </>
  );
}

interface PublicIncidentListProps {
  transitions: readonly PublicStatusTransition[];
  /** History sample time (epoch seconds). */
  nowSec: number;
  historyDays: number;
  /** True when the window held more rows than were loaded (R7). */
  hasMore: boolean;
  /** True when the live headline is operational; closes the newest open incident's wording. */
  liveOperational?: boolean;
  /** When per-component history began; bounds which rows count as legacy. */
  publicHistoryStartedAt?: number | null;
  /** Admitted state at the start of the window, used to seed boundary-spanning incidents. */
  boundary?: PublicStatusHistoryBoundary | null;
}

/** Incidents folded from the public log; legacy operator rows are kept apart and labelled as such. */
export function PublicIncidentList({
  transitions,
  nowSec,
  historyDays,
  hasMore,
  liveOperational = false,
  publicHistoryStartedAt = null,
  boundary = null,
}: PublicIncidentListProps) {
  const incidents = foldPublicIncidents(transitions, { boundary, truncated: hasMore });
  const legacy = foldLegacyIncidents(transitions, publicHistoryStartedAt);
  return (
    <div className="space-y-4">
      {incidents.length === 0 ? (
        <p className="text-sm text-muted-foreground">No incidents recorded in the last {historyDays} days.</p>
      ) : (
        <BoundedList
          items={incidents}
          noun="incidents"
          render={(incident) => (
            <PublicIncidentItem
              key={incident.id}
              incident={incident}
              nowSec={nowSec}
              liveRecovered={liveOperational && incident.resolvedAt == null && incident.id === incidents[0]?.id}
            />
          )}
        />
      )}
      {legacy.length > 0 ? (
        <section aria-labelledby="legacy-incidents-title">
          <h3 id="legacy-incidents-title" className="text-sm font-medium text-foreground">
            Earlier incidents
          </h3>
          <p className="text-xs text-muted-foreground">
            Recorded before per-component history began. The operator log tracks one overall state, so affected
            components are not known for these entries.
          </p>
          <BoundedList
            items={legacy}
            noun="earlier incidents"
            render={(incident) => <LegacyIncidentItem key={incident.id} incident={incident} nowSec={nowSec} />}
          />
        </section>
      ) : null}
      {hasMore ? (
        <p className="text-xs text-muted-foreground">
          Showing the latest {transitions.length} status changes; older changes in this window were not loaded.
        </p>
      ) : null}
    </div>
  );
}
