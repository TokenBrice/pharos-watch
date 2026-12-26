"use client";

import Link from "next/link";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { FeatureHeroSplit, HeroMetricRow } from "@/components/feature-hero-split";
import type {
  BulkheadCompartment,
  BulkheadCrate,
  BulkheadDeck,
  BulkheadPlanModel,
} from "@/lib/entities/bulkhead-model";
import type { RegulatoryPerimeter } from "@shared/types/entities";
import { cn } from "@/lib/utils";

interface EntityBulkheadHeroProps {
  bulkhead: BulkheadPlanModel;
  activePerimeter: RegulatoryPerimeter | "all";
  onSelectPerimeter: (perimeter: RegulatoryPerimeter | "all") => void;
}

type CompartmentRun =
  | {
      readonly kind: "solo";
      readonly compartment: BulkheadCompartment;
    }
  | {
      readonly kind: "group";
      readonly groupId: string;
      readonly groupName: string;
      readonly compartments: readonly BulkheadCompartment[];
    };

const SOLID_CRATE_CLASS =
  "inline-block h-3 w-3 shrink-0 rounded-xs border border-foreground/80 bg-foreground/75";
const HOLLOW_CRATE_CLASS =
  "inline-block h-3 w-3 shrink-0 rounded-xs border-2 border-foreground/75 bg-background";
const HATCHED_CRATE_CLASS =
  "inline-block h-3 w-3 shrink-0 rounded-xs border border-foreground/65 bg-muted-foreground/45 bg-[image:repeating-linear-gradient(135deg,var(--color-card)_0_1.5px,transparent_1.5px_4px)]";

function buildCompartmentRuns(compartments: readonly BulkheadCompartment[]): CompartmentRun[] {
  const runs: CompartmentRun[] = [];
  let index = 0;

  while (index < compartments.length) {
    const current = compartments[index]!;
    if (current.corporateGroupId && current.corporateGroupName) {
      let end = index + 1;
      while (
        end < compartments.length &&
        compartments[end]!.corporateGroupId === current.corporateGroupId
      ) {
        end += 1;
      }
      if (end - index >= 2) {
        runs.push({
          kind: "group",
          groupId: current.corporateGroupId,
          groupName: current.corporateGroupName,
          compartments: compartments.slice(index, end),
        });
        index = end;
        continue;
      }
    }
    runs.push({ kind: "solo", compartment: current });
    index += 1;
  }

  return runs;
}

function formatCrateTitle(crate: BulkheadCrate): string {
  if (crate.explicitShare && crate.sharePct === 0) {
    return `${crate.symbol}: 0.0% (dust / nominal)`;
  }
  return `${crate.symbol}: ${crate.sharePct != null ? `${crate.sharePct.toFixed(1)}%` : "share undisclosed"}`;
}

function CrateSquare({ crate }: { crate: BulkheadCrate }) {
  const title = formatCrateTitle(crate);
  const isZeroShare = crate.explicitShare && crate.sharePct === 0;
  const crateClass = isZeroShare
    ? HOLLOW_CRATE_CLASS
    : crate.explicitShare
      ? SOLID_CRATE_CLASS
      : HATCHED_CRATE_CLASS;
  return (
    <span
      title={title}
      aria-label={title}
      className={crateClass}
    />
  );
}

function CompartmentBay({
  compartment,
  inGroup = false,
}: {
  compartment: BulkheadCompartment;
  inGroup?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-w-[8.25rem] flex-1 flex-col justify-between border-r-2 border-b-2 border-foreground/55 px-2.5 py-2 transition-colors hover:bg-muted/35",
        inGroup ? "max-w-none" : "max-w-[13rem]",
      )}
    >
      <Link
        href={compartment.href}
        prefetch={false}
        className="pharos-focus-ring group block space-y-1.5 rounded-sm"
      >
        <div className="flex items-baseline justify-between gap-1.5">
          <span
            className="min-w-0 truncate text-2xs font-medium text-foreground group-hover:underline"
            title={compartment.displayName}
          >
            {compartment.displayName}
          </span>
          <span className="pharos-numeric shrink-0 text-3xs text-muted-foreground">
            {compartment.jurisdiction}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {compartment.crates.map((crate) => (
            <CrateSquare key={crate.coinId} crate={crate} />
          ))}
        </div>
      </Link>
    </div>
  );
}

function DesktopBulkheadDeckRow({
  deck,
  isActive,
  onSelectPerimeter,
}: {
  deck: BulkheadDeck;
  isActive: boolean;
  onSelectPerimeter: (perimeter: RegulatoryPerimeter | "all") => void;
}) {
  const runs = buildCompartmentRuns(deck.compartments);

  return (
    <div
      className={cn(
        "flex items-stretch border-b border-border/60 last:border-b-0",
        isActive && "bg-foreground/[0.03] ring-2 ring-inset ring-foreground/45",
      )}
    >
      <button
        type="button"
        aria-pressed={isActive}
        onClick={() => onSelectPerimeter(isActive ? "all" : deck.perimeter)}
        className={cn(
          "pharos-focus-ring flex w-44 shrink-0 flex-col justify-between gap-1 border-r-2 border-foreground/55 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:ring-inset focus-visible:ring-offset-0 lg:w-52",
          isActive && "bg-foreground/[0.06]",
        )}
      >
        <span className="text-xs font-medium leading-snug text-foreground">{deck.label}</span>
        <span className="pharos-numeric text-3xs text-muted-foreground">
          {deck.compartments.length}{" "}
          {deck.compartments.length === 1 ? "verified custodian" : "verified custodians"} &middot;{" "}
          {deck.totalCrateCount} {deck.totalCrateCount === 1 ? "link" : "links"}
        </span>
      </button>

      <div className="min-w-0 flex-1 overflow-hidden">
        <div className="-mb-0.5 -mr-0.5 flex flex-wrap items-stretch">
          {runs.map((run) => {
            if (run.kind === "group") {
              return (
                <div
                  key={`group:${run.groupId}`}
                  className="flex min-w-[16.5rem] flex-[2_1_17rem] flex-col"
                >
                  <div className="border-r-2 border-foreground/55 px-2 pt-1.5">
                    <p
                      className="truncate text-center text-3xs font-medium text-muted-foreground"
                      title={`${run.groupName} (corporate group — informational only; legal entities remain ring-fenced)`}
                    >
                      {run.groupName}
                    </p>
                    <div
                      aria-hidden="true"
                      className="mx-1.5 mt-0.5 h-1.5 rounded-t-xs border-l-2 border-r-2 border-t-2 border-foreground/55"
                    />
                  </div>
                  <div className="flex flex-1 items-stretch">
                    {run.compartments.map((comp) => (
                      <CompartmentBay
                        key={comp.entityId}
                        compartment={comp}
                        inGroup
                      />
                    ))}
                  </div>
                </div>
              );
            }

            return (
              <CompartmentBay
                key={run.compartment.entityId}
                compartment={run.compartment}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function MobileCompartmentChip({ compartment }: { compartment: BulkheadCompartment }) {
  return (
    <Link
      href={compartment.href}
      prefetch={false}
      className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-md border border-border/70 bg-background px-2.5 py-1 text-2xs text-foreground hover:border-foreground/40 sm:min-h-8"
    >
      <span className="max-w-[11rem] truncate font-medium">{compartment.displayName}</span>
      <span className="pharos-numeric text-muted-foreground">({compartment.crates.length})</span>
    </Link>
  );
}

export function EntityBulkheadHero({
  bulkhead,
  activePerimeter,
  onSelectPerimeter,
}: EntityBulkheadHeroProps) {
  return (
    <FeatureHeroSplit
      layout="stacked"
      ariaLabel="Verified direct custody bulkhead plan"
      beamLabel="Active assets sharing a verified direct custodian"
      beamValue={`${bulkhead.sharedActiveCoinCount} of ${bulkhead.verifiedCustodyActiveCoinCount}`}
      universe={
        <p className="text-xs text-muted-foreground">
          Verified direct custody only &middot;{" "}
          <span className="pharos-numeric font-medium text-foreground">
            {bulkhead.verifiedCustodianCount}
          </span>{" "}
          custodians (
          <span className="pharos-numeric font-medium text-foreground">
            {bulkhead.sharedCustodianCount}
          </span>{" "}
          hold 2+ active assets)
        </p>
      }
      jump={{ href: "#data", label: "Browse directory" }}
      subKicker="Custody disclosure census"
      sub={
        <div className="divide-y divide-border/50">
          <HeroMetricRow
            label="Verified direct custodians"
            value={bulkhead.verifiedCustodianCount}
            detail={`${bulkhead.sharedCustodianCount} shared`}
          />
          <HeroMetricRow
            label="Undisclosed custody shares"
            value={`${bulkhead.undisclosedShareLinkCount} of ${bulkhead.verifiedLinkCount}`}
            detail={`${bulkhead.explicitShareLinkCount} explicit`}
          />
          <HeroMetricRow
            label="Outside verified census"
            value={`${bulkhead.probableOnlyActiveCoinCount} probable-only · ${bulkhead.unresolvedActiveCoinCount} no named link`}
            detail={`of ${bulkhead.totalActiveAssetCount} active`}
          />
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground">
          <p className="max-w-3xl">
            Non-scoring registry census of verified direct custody bindings across active tracked assets.
            Undisclosed shares remain equal-sized and are never split 1/N or coerced to 0%.
          </p>
          <Link
            href="/dependency-map/"
            prefetch={false}
            className="pharos-focus-ring whitespace-nowrap rounded-sm font-medium text-brand-accent-text hover:underline"
          >
            Shared failure domains &rarr;
          </Link>
        </div>
      }
    >
      {/* Desktop / tablet architectural Bulkhead Plan */}
      <div className="hidden sm:block">
        <div className="px-5 pb-4 pt-4 sm:px-6 lg:px-7">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <p className="pharos-label">
              Bulkhead plan &middot; click a regulatory deck to filter the directory
            </p>
            {activePerimeter !== "all" ? (
              <button
                type="button"
                onClick={() => onSelectPerimeter("all")}
                className="pharos-focus-ring pharos-control-pill min-h-7 px-2.5 text-2xs"
              >
                Clear deck filter
              </button>
            ) : null}
          </div>

          <div className="overflow-hidden rounded-lg border-2 border-foreground/55 bg-background/60">
            {bulkhead.decks.map((deck) => (
              <DesktopBulkheadDeckRow
                key={deck.perimeter}
                deck={deck}
                isActive={activePerimeter === deck.perimeter}
                onSelectPerimeter={onSelectPerimeter}
              />
            ))}
          </div>

          <ul
            className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5"
            aria-label="Bulkhead plan legend"
          >
            <li className="pharos-chart-legend-chip">
              <span aria-hidden="true" className={SOLID_CRATE_CLASS} />
              <span>Solid crate = explicit &gt;0% share (not sized by %)</span>
            </li>
            <li className="pharos-chart-legend-chip">
              <span aria-hidden="true" className={HOLLOW_CRATE_CLASS} />
              <span>Hollow crate = 0% explicit</span>
            </li>
            <li className="pharos-chart-legend-chip">
              <span aria-hidden="true" className={HATCHED_CRATE_CLASS} />
              <span>Hatched crate = share undisclosed (equal-sized, no share implied)</span>
            </li>
            <li className="pharos-chart-legend-chip">
              <span aria-hidden="true" className="inline-block h-3.5 w-0.5 shrink-0 bg-foreground/55" />
              <span>Vertical wall = ring-fenced legal boundary</span>
            </li>
            <li className="pharos-chart-legend-chip">
              <span
                aria-hidden="true"
                className="inline-block h-2 w-4 shrink-0 rounded-t-xs border-l-2 border-r-2 border-t-2 border-foreground/55"
              />
              <span>Top bracket = corporate group (informational)</span>
            </li>
          </ul>
        </div>
      </div>

      {/* Mobile compact deck list */}
      <div className="divide-y divide-border/50 sm:hidden">
        {bulkhead.decks.map((deck) => {
          const isActive = activePerimeter === deck.perimeter;
          const preview = deck.compartments.slice(0, 3);
          const remaining = deck.compartments.slice(3);
          let explicitCount = 0;
          for (const comp of deck.compartments) {
            for (const crate of comp.crates) {
              if (crate.explicitShare) explicitCount += 1;
            }
          }
          const undisclosedCount = deck.totalCrateCount - explicitCount;

          return (
            <div
              key={deck.perimeter}
              className={cn("space-y-2 px-4 py-3", isActive && "bg-foreground/[0.04]")}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">{deck.label}</p>
                  <p className="pharos-numeric text-2xs text-muted-foreground">
                    {deck.compartments.length}{" "}
                    {deck.compartments.length === 1 ? "verified custodian" : "verified custodians"} &middot;{" "}
                    {deck.totalCrateCount} verified {deck.totalCrateCount === 1 ? "link" : "links"}
                  </p>
                  <p className="pharos-numeric text-2xs text-muted-foreground">
                    {explicitCount} explicit &middot; {undisclosedCount} undisclosed
                  </p>
                </div>
                <button
                  type="button"
                  aria-pressed={isActive}
                  aria-label={`Filter directory by ${deck.label}`}
                  onClick={() => onSelectPerimeter(isActive ? "all" : deck.perimeter)}
                  className={cn(
                    "pharos-focus-ring pharos-control-pill min-h-11 shrink-0 px-3 text-xs",
                    isActive && "pharos-control-pill-active",
                  )}
                >
                  {isActive ? "Filtered" : "Filter"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {preview.map((comp) => (
                  <MobileCompartmentChip key={comp.entityId} compartment={comp} />
                ))}
              </div>
              {remaining.length > 0 ? (
                <DisclosurePanel
                  variant="plain"
                  summary={`+${remaining.length} more`}
                  summaryClassName="pharos-numeric text-2xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {remaining.map((comp) => (
                      <MobileCompartmentChip key={comp.entityId} compartment={comp} />
                    ))}
                  </div>
                </DisclosurePanel>
              ) : null}
            </div>
          );
        })}
      </div>
    </FeatureHeroSplit>
  );
}
