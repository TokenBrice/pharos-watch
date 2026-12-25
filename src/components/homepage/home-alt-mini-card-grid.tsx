"use client";

import { useEffect, useRef, useState } from "react";
import { useMediaQuery } from "@/hooks/use-is-mobile";
import { useMinuteClockSec } from "@/hooks/use-minute-clock-sec";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { HomeSectionErrorBoundary } from "@/components/homepage/home-section-error-boundary";
import { ActiveDepegsCard } from "@/components/home-alt-mini-cards/active-depegs-card";
import { MintBurnCard } from "@/components/home-alt-mini-cards/mint-burn-card";
import { PegHealthCard } from "@/components/home-alt-mini-cards/peg-health-card";
import { PsiBandCard } from "@/components/home-alt-mini-cards/psi-band-card";
import { RecentFreezesCard } from "@/components/home-alt-mini-cards/recent-freezes-card";
import { SupplyMovesCard, formatSupplyMovePct } from "@/components/home-alt-mini-cards/supply-moves-card";
import { Skeleton } from "@/components/ui/skeleton";
import { useHomepageSnapshot } from "@/hooks/api-hooks";
import { usePsiBeaconState } from "@/hooks/use-psi-beacon-state";
import { formatShare } from "@shared/lib/freezewatch/freezable-summary";
import { isNearParUnconfirmedOpenIncident } from "@shared/lib/active-depegs";
import { formatScore, formatSignedCompactUsd } from "@shared/lib/format";
import {
  type ConditionBand,
  DEPEG_DIRECTION_CLASSES,
  DIRECTION_TONE_CLASSES,
  OPEN_INCIDENT_EVIDENCE_LABELS,
  PEG_DEVIATION_TONE_CLASSES,
  PSI_BAND_CLASSES,
} from "@shared/lib/classification";

function MobilePulseTile({
  href,
  label,
  isLoading,
  unavailable,
  value,
  subline,
  extra,
}: {
  href: string;
  label: React.ReactNode;
  isLoading: boolean;
  unavailable: boolean;
  value: React.ReactNode;
  subline: React.ReactNode;
  extra?: React.ReactNode;
}): React.JSX.Element {
  return (
    <Link
      prefetch={false}
      href={href}
      className="pharos-card-shell pharos-focus-ring flex min-h-[104px] flex-col justify-between gap-1.5 p-3 transition-colors hover:border-border"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="truncate text-xs font-medium text-muted-foreground">{label}</span>
        <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
      </div>
      {isLoading ? (
        <div className="space-y-1.5">
          <Skeleton className="h-6 w-16" />
          <Skeleton className="h-3 w-24" />
        </div>
      ) : unavailable ? (
        <div>
          <span className="pharos-numeric block text-2xl font-bold leading-none text-muted-foreground/50">—</span>
          <span className="pharos-meta mt-1 block">Updating</span>
        </div>
      ) : (
        <div className="space-y-1">
          <div className="pharos-numeric text-2xl font-bold leading-none tracking-tight text-foreground">{value}</div>
          <div className="truncate text-2xs text-muted-foreground">{subline}</div>
          {extra}
        </div>
      )}
    </Link>
  );
}

/**
 * Dense mobile (< md) 2x3 Pulse KPI tile grid (Q7): reads the compact
 * `/api/homepage-snapshot` `pulse` projection already fetched by the hero,
 * avoiding full-market JSON downloads on narrow viewports.
 */
function MobilePulseKpiGrid(): React.JSX.Element {
  const snapshotQuery = useHomepageSnapshot();
  const snapshot = snapshotQuery.data;
  const isInitialLoading = snapshotQuery.isLoading && !snapshot;
  const pulse = snapshot?.pulse;
  const nowSec = useMinuteClockSec();
  const [expiryClockMs, setExpiryClockMs] = useState(0);
  const nowMs = Math.max(nowSec > 0 ? nowSec * 1000 : 0, expiryClockMs);

  const nextExpiryAtMs = pulse?.nextExpiryAtMs ?? null;
  const pulseObservedAtSec = pulse?.observedAtSec ?? null;
  const revalidatedKeyRef = useRef<string | null>(null);
  const refetchSnapshot = snapshotQuery.refetch;

  // Revalidate once and immediately advance the local expiry clock when any
  // server-projected horizon, coverage, or FX reference expiry passes.
  useEffect(() => {
    if (nextExpiryAtMs == null) return;
    const key = `${pulseObservedAtSec ?? "none"}:${nextExpiryAtMs}`;
    if (revalidatedKeyRef.current === key) return;
    const delayMs = Math.max(0, nextExpiryAtMs - Date.now());
    const timer = setTimeout(() => {
      if (revalidatedKeyRef.current === key) return;
      revalidatedKeyRef.current = key;
      setExpiryClockMs(Date.now());
      if (refetchSnapshot) {
        void Promise.resolve(refetchSnapshot({ cancelRefetch: false })).catch(() => undefined);
      }
    }, Math.min(delayMs, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [nextExpiryAtMs, pulseObservedAtSec, refetchSnapshot]);

  // An earlier lead or horizon expiry can own the timer above. Peg health still expires on
  // time and stays withheld until a post-boundary observation arrives.
  const pegReferenceExpiryAtMs = pulse?.pegHealth?.referenceExpiryAtMs ?? null;
  const [crossedPegExpiryAtMs, setCrossedPegExpiryAtMs] = useState<number | null>(null);
  useEffect(() => {
    if (pegReferenceExpiryAtMs == null) return;
    const timer = setTimeout(() => {
      setExpiryClockMs((clockMs) => Math.max(clockMs, Date.now()));
      setCrossedPegExpiryAtMs((prev) => (prev == null ? pegReferenceExpiryAtMs : Math.max(prev, pegReferenceExpiryAtMs)));
    }, Math.min(Math.max(0, pegReferenceExpiryAtMs - Date.now()), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [pegReferenceExpiryAtMs]);

  const activeDepegs = pulse?.activeDepegs ?? null;
  const horizonExpired =
    nowMs > 0
    && activeDepegs?.horizonExpiryAtMs != null
    && nowMs >= activeDepegs.horizonExpiryAtMs;
  const fallbackIncidents = snapshot?.incidents.data ?? null;
  const activeCount = activeDepegs?.activeCount ?? fallbackIncidents?.activeDepegCount ?? null;
  const hasLongRunning = horizonExpired
    ? false
    : activeDepegs
      ? activeDepegs.hasLongRunning
      : (fallbackIncidents?.longRunningActiveDepegCount ?? 0) > 0;
  const recentCount = horizonExpired
    ? null
    : activeDepegs
      ? activeDepegs.recentCount
      : (fallbackIncidents?.recentActiveDepegCount ?? null);
  const rawLead = horizonExpired ? null : (activeDepegs?.lead ?? null);
  const leadReferenceExpired =
    nowMs > 0
    && rawLead?.referenceExpiryAtMs != null
    && nowMs >= rawLead.referenceExpiryAtMs;
  const leadEvidenceExpired =
    nowMs > 0
    && rawLead?.evidenceExpiryAtMs != null
    && nowMs >= rawLead.evidenceExpiryAtMs;
  const lead = rawLead
    ? {
        ...rawLead,
        bps: leadReferenceExpired ? null : rawLead.bps,
        referenceNote: leadReferenceExpired ? "Reference not yet updated" : rawLead.referenceNote,
        evidence: leadEvidenceExpired ? ("unconfirmed" as const) : rawLead.evidence,
      }
    : null;
  const hasOpenIncidents = activeDepegs?.hasOpenIncidents ?? false;

  // Every peg-health figure depends on the same references, so expiry withholds the whole
  // tile until an unexpired observation at or after the crossed boundary arrives.
  const observedAtMs = pulseObservedAtSec != null ? pulseObservedAtSec * 1000 : null;
  const pegHealthExpired =
    (pegReferenceExpiryAtMs != null && nowMs >= pegReferenceExpiryAtMs)
    || (crossedPegExpiryAtMs != null && (observedAtMs == null || observedAtMs < crossedPegExpiryAtMs));
  const pegHealth = pegHealthExpired ? null : (pulse?.pegHealth ?? null);
  const pegBuckets = pegHealth?.buckets;
  const pegBucketTotal = pegBuckets
    ? pegBuckets.healthy + pegBuckets.mild + pegBuckets.moderate + pegBuckets.severe
    : 0;

  const displayedPsi = snapshot?.psi.data ?? null;
  const beacon = usePsiBeaconState({
    current: displayedPsi,
    meta: snapshot?.psi.meta ?? null,
    dataUpdatedAt: snapshotQuery.dataUpdatedAt,
    error: snapshotQuery.error,
    isLoading: snapshotQuery.isLoading,
  });
  const psiBand = displayedPsi?.band as ConditionBand | undefined;
  const psiBandLabel = psiBand ? psiBand.charAt(0) + psiBand.slice(1).toLowerCase() : null;
  const psiBandClass = psiBand && beacon.isCurrent ? (PSI_BAND_CLASSES[psiBand] ?? "text-foreground") : "text-muted-foreground";

  const mintBurn = pulse?.mintBurn.data ?? null;
  const flowBand = mintBurn?.band;
  const flowBandLabel = flowBand ? flowBand.charAt(0) + flowBand.slice(1).toLowerCase() : "—";

  const supplyMoves = pulse?.supplyMoves ?? null;
  const supplyMovePeak = supplyMoves?.peak ?? null;

  const freezable = pulse?.freezable ?? null;
  const freezableShareAvailable = freezable != null && freezable.freezableShare != null && freezable.coverage !== "unavailable";
  const freezeCount24h = freezable?.freezeCount24h ?? null;

  return (
    <div className="grid grid-cols-2 gap-2.5 md:hidden" data-testid="mobile-pulse-kpi-grid">
      <MobilePulseTile
        href="/depeg/"
        label="Active depegs"
        isLoading={isInitialLoading}
        unavailable={activeCount === null}
        value={
          activeCount !== null ? (
            hasLongRunning ? (
              <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
                <span>{activeCount}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {recentCount != null && recentCount > 0
                    ? `· ${recentCount} recent`
                    : "· all >30d"}
                </span>
              </span>
            ) : (
              activeCount
            )
          ) : (
            "—"
          )
        }
        subline={
          activeCount === 0 ? (
            <span className={DIRECTION_TONE_CLASSES.up}>No open incidents</span>
          ) : lead ? (
            <span>
              {lead.isLongRunning ? ">30d · " : null}
              {lead.symbol}{" "}
              {lead.bps != null ? (
                <>
                  <span className={lead.bps < 0 ? DEPEG_DIRECTION_CLASSES.below.text : DEPEG_DIRECTION_CLASSES.above.text}>
                    {lead.bps < 0 ? "↓" : "↑"}{Math.abs(Math.round(lead.bps))} bps
                  </span>
                  {hasOpenIncidents && isNearParUnconfirmedOpenIncident(
                    lead.evidence,
                    lead.bps,
                    lead.pegCurrency,
                  ) ? (
                    <span className="text-muted-foreground"> · Near par</span>
                  ) : null}
                </>
              ) : (
                <span className="text-muted-foreground">
                  {lead.referenceNote ?? "Current deviation unavailable"}
                </span>
              )}
            </span>
          ) : hasLongRunning && recentCount === 0 ? (
            "All >30d open"
          ) : (
            "Confirmed incidents"
          )
        }
        extra={activeCount !== null && activeCount > 0 && hasOpenIncidents && lead?.evidence === "unconfirmed" ? (
          <span className="block text-2xs text-muted-foreground">{OPEN_INCIDENT_EVIDENCE_LABELS.unconfirmed}</span>
        ) : null}
      />

      <MobilePulseTile
        href="/depeg/"
        label="Peg health"
        isLoading={isInitialLoading}
        unavailable={!pegHealth}
        value={
          pegHealth ? (
            <>
              {pegHealth.coinsAtPeg}
              <span className="mx-0.5 text-base font-normal text-muted-foreground/60">/</span>
              <span className="text-lg font-semibold text-muted-foreground">{pegHealth.totalTracked}</span>
            </>
          ) : "—"
        }
        subline={
          pegHealth?.medianDeviationBps != null
            ? `${pegHealth.medianDeviationBps.toFixed(0)} bps median`
            : "Priced non-NAV"
        }
        extra={
          pegBuckets && pegBucketTotal > 0 ? (
            <div className="mt-1 flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60" aria-hidden="true">
              {(["healthy", "mild", "moderate", "severe"] as const).map((level) => {
                const count = pegBuckets[level];
                if (count === 0) return null;
                return (
                  <span
                    key={level}
                    className={PEG_DEVIATION_TONE_CLASSES[level].bar}
                    style={{ width: `${(count / pegBucketTotal) * 100}%` }}
                  />
                );
              })}
            </div>
          ) : null
        }
      />

      <MobilePulseTile
        href="/stability-index/"
        label="Stability Index"
        isLoading={isInitialLoading}
        unavailable={!displayedPsi}
        value={displayedPsi ? formatScore(displayedPsi.score) : "—"}
        subline={
          psiBandLabel ? (
            <span className={`font-medium ${psiBandClass}`}>{psiBandLabel}</span>
          ) : "PSI regime"
        }
      />

      <MobilePulseTile
        href="/flows/"
        label="Mint / Burn"
        isLoading={isInitialLoading}
        unavailable={!mintBurn}
        value={flowBandLabel}
        subline={
          mintBurn?.has24hActivity === false
            ? "No 24h activity"
            : mintBurn?.has24hActivity === null
              ? "Activity unavailable"
              : mintBurn?.netFlow24hUsd != null
                ? `Net ${formatSignedCompactUsd(mintBurn.netFlow24hUsd)}`
                : mintBurn?.netFlow24hSubtotal != null
                  ? `Net ${formatSignedCompactUsd(mintBurn.netFlow24hSubtotal.valueUsd)}${mintBurn.netFlow24hSubtotal.coverageUnknown ? "*" : ""} (${mintBurn.netFlow24hSubtotal.included}/${mintBurn.netFlow24hSubtotal.total})`
                  : "Net flows unavailable"
        }
      />

      <MobilePulseTile
        href="/flows/"
        label="Biggest move (7d)"
        isLoading={isInitialLoading}
        unavailable={!supplyMoves || !supplyMoves.evaluated}
        value={
          supplyMovePeak ? (
            <span className={supplyMovePeak.pctChange >= 0 ? DIRECTION_TONE_CLASSES.up : DIRECTION_TONE_CLASSES.down}>
              {formatSupplyMovePct(supplyMovePeak.pctChange)}
            </span>
          ) : (
            "0%"
          )
        }
        subline={
          supplyMovePeak && supplyMoves ? (
            <span>
              {supplyMovePeak.symbol}
              {" · "}
              {supplyMoves.upCount}↑ {supplyMoves.downCount}↓
            </span>
          ) : (
            "No 7d moves"
          )
        }
      />

      <MobilePulseTile
        href="/freezewatch/"
        label="Freezable supply"
        isLoading={isInitialLoading}
        unavailable={!freezableShareAvailable}
        value={freezableShareAvailable ? formatShare(freezable.freezableShare!) : "—"}
        subline={
          freezeCount24h != null
            ? `${freezeCount24h.toLocaleString("en-US")} ${freezeCount24h === 1 ? "freeze" : "freezes"} 24h`
            : freezable?.coverage === "partial"
              ? "Observed supply"
              : "Tracked supply"
        }
      />
    </div>
  );
}

// Locked Market Pulse bento (Q6, Q7):
// - Desktop/tablet (md+): Row 1 permanently leads with Active depegs, Peg health,
//   and the stacked PSI + Mint/Burn pair (no Row-2 swap, no clipped Digest slot).
//   Row 2 holds Supply moves and FreezeWatch side by side.
// - Mobile (< md): dense 2x3 Pulse KPI tile grid.
export function HomeAltMiniCardGrid(): React.JSX.Element {
  const desktop = useMediaQuery("(min-width: 48rem)");
  return (
    <HomeSectionErrorBoundary name="mini-card grid">
      {!desktop ? <MobilePulseKpiGrid /> : (
        <div className="@container hidden space-y-3 md:block" data-testid="desktop-pulse-bento">
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:auto-rows-[minmax(322px,auto)] @4xl:grid-cols-3">
            <ActiveDepegsCard />
            <PegHealthCard />
            <div className="pharos-card-shell grid h-full grid-rows-[1fr_1fr] overflow-hidden">
              <div className="min-h-0 border-b border-border/50">
                <PsiBandCard embedded />
              </div>
              <div className="min-h-0">
                <MintBurnCard embedded />
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            <SupplyMovesCard />
            <RecentFreezesCard />
          </div>
        </div>
      )}
    </HomeSectionErrorBoundary>
  );
}
