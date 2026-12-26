"use client";

import { useCallback, useRef, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { QueryFreshnessNotices } from "@/components/query-freshness-notices";
import { FilterSearchInput } from "@/components/filter-search-input";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { UsdsStatusCard } from "@/components/freezewatch/usds-status-card";
import { EurcBlacklistCard } from "@/components/freezewatch/eurc-blacklist-card";
import { BlacklistStats } from "@/components/freezewatch/blacklist-stats";
import { BlacklistChart } from "@/components/freezewatch/blacklist-chart";
import { BlacklistStatusDrilldown } from "@/components/freezewatch/blacklist-status-drilldown";
import { BlacklistFilters } from "@/components/freezewatch/blacklist-filters";
import { BlacklistTable } from "@/components/freezewatch/blacklist-table";
import { TablePagination } from "@/components/table-pagination";
import { CoinCrossTrackerHatnote } from "@/components/coin-cross-tracker-hatnote";
import { FeatureHeroSplit } from "@/components/feature-hero-split";
import { UniverseChip } from "@/components/universe-chip";
import { RailHeroFigureTransition } from "@/components/view-transitions";
import { FreezableSupplyMeter } from "@/components/freezewatch/freezable-supply-meter";
import { computeFreezableSummary, formatShare } from "@shared/lib/freezewatch/freezable-summary";
import { InterventionSeismograph } from "@/components/freezewatch/intervention-seismograph";
import { SovereigntyLattice } from "@/components/freezewatch/sovereignty-lattice";
import { getBlacklistStablecoinIdBySymbol } from "@shared/lib/blacklist-contract-specs";
import { coinIdBySymbol } from "@/lib/coin-id-by-symbol";
import { resolveQueryViewState } from "@/lib/query-view-state";
import { formatCurrency, formatEventDate } from "@shared/lib/format";
import type { BlacklistStablecoin } from "@shared/types/blacklist";
import { isCompleteAddress, resolveAddressCheck, useFreezeWatchPageController } from "./view-model";

function FreezeWatchSection({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow: string;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3 animate-in fade-in duration-300">
      <div className="space-y-1">
        <p className="pharos-label">{eyebrow}</p>
        <h2 className="pharos-section-title">{title}</h2>
        {description ? <p className="pharos-meta max-w-3xl">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function HeroStat({ label, value, loading }: { label: string; value: string; loading: boolean }) {
  return (
    <div className="space-y-1">
      <dt className="pharos-label">{label}</dt>
      {loading ? (
        <Skeleton className="h-7 w-24" />
      ) : (
        <dd className="pharos-numeric text-xl font-semibold text-foreground sm:text-2xl">{value}</dd>
      )}
    </div>
  );
}

export default function FreezeWatchClient({
  children,
  preview,
  initialCoin,
  eventTypes = "freeze, release or wipe",
}: {
  children?: ReactNode;
  preview?: ReactNode;
  initialCoin?: BlacklistStablecoin;
  eventTypes?: string;
}) {
  const drilldownRef = useRef<HTMLDivElement>(null);
  const controller = useFreezeWatchPageController(initialCoin, drilldownRef);
  const { handleLatticeSelection } = controller;

  const focusedCoinId =
    controller.stablecoinFilter !== "all"
      ? (getBlacklistStablecoinIdBySymbol(controller.stablecoinFilter) ?? coinIdBySymbol(controller.stablecoinFilter))
      : null;

  const heroState = resolveQueryViewState({
    hasData: controller.blacklistStatusBuckets !== null,
    isLoading: controller.supportDataLoading,
    error: controller.stablecoinsError,
  });
  const heroUnavailable = heroState === "unavailable";
  const heroLoading = controller.summaryLoading || controller.supportDataLoading;
  const freezableSummary = computeFreezableSummary(controller.blacklistStatusBuckets);
  const { freezableMarketCap, freezableCount, freezableShare } = freezableSummary;
  const supplyAvailable = freezableSummary.coverage !== "unavailable";
  // Every active asset with a freeze-control bucket, including tokenized funds.
  const classifiedCount = freezableSummary.registryCount;

  const ledgerRef = useRef<HTMLElement>(null);
  const hasFullAddressScope = !controller.hasConflictingAddressFilters;
  const hasCompleteAddressQuery = isCompleteAddress(controller.searchInput);
  // A result requires a settled read for exactly the typed address across the route's contract scope.
  const addressCheck =
    hasFullAddressScope && controller.searchInput.trim() === controller.searchQuery.trim()
      ? resolveAddressCheck({
          query: controller.searchQuery,
          settled: controller.pageSettled,
          meta: controller.pageMeta,
          events: controller.events,
          total: controller.total,
          dataUpdatedAt: controller.pageUpdatedAt,
          nowMs: controller.ledgerHealthNowMs ?? (controller.pageUpdatedAt > 0 ? controller.pageUpdatedAt : undefined),
        })
      : null;

  const handleAddressSubmit = (event: FormEvent) => {
    event.preventDefault();
    controller.handleHeroAddressSubmit();
    ledgerRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const handleLatticeCellSelect = useCallback(
    (selection: { stablecoin: BlacklistStablecoin; chainId: string }) => {
      handleLatticeSelection(selection);
      ledgerRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    },
    [handleLatticeSelection],
  );

  const addressForm = (
    <form aria-labelledby="freezewatch-address-check-heading" onSubmit={handleAddressSubmit} className="space-y-2">
      <h2 id="freezewatch-address-check-heading" className="pharos-section-title">
        Check recorded {initialCoin ?? "USDT or USDC"} {eventTypes} events
      </h2>
      <label htmlFor="freezewatch-address-check" className="pharos-label">Check an address</label>
      <div className="flex flex-wrap gap-2">
        <Input
          id="freezewatch-address-check"
          value={controller.searchInput}
          onChange={(event) => controller.handleHeroAddressChange(event.target.value)}
          placeholder="0x… or T… address"
          autoComplete="off"
          spellCheck={false}
          className="h-11 w-full sm:h-9 sm:w-96"
        />
        <button
          type="submit"
          className="pharos-focus-ring h-11 rounded-md border border-border/60 px-4 text-sm transition-colors hover:bg-muted/50 sm:h-9"
        >
          Show in ledger
        </button>
      </div>
      <p className="pharos-meta max-w-3xl">
        Enter a full address. {initialCoin
          ? `This lookup covers scanned ${initialCoin} contracts.`
          : "Results include all scanned assets. Coverage is limited to the contracts Pharos scans."}
      </p>
      {controller.filtersClearedForAddressCheck ? (
        <p className="text-xs text-muted-foreground" role="status">
          Cleared active ledger filters to check this address across {initialCoin ? `scanned ${initialCoin} contracts` : "all scanned contracts"}.
        </p>
      ) : null}
      {!hasFullAddressScope && hasCompleteAddressQuery ? (
        <p className="text-xs text-muted-foreground" role="status">
          Active ledger filters narrow this lookup.{" "}
          <button
            type="button"
            onClick={controller.handleHeroAddressSubmit}
            className="pharos-focus-ring rounded-sm font-medium text-brand-accent-text underline underline-offset-4"
          >
            Clear filters to check {initialCoin ? `scanned ${initialCoin} contracts` : "all scanned contracts"}
          </button>
        </p>
      ) : null}
      <p className="pharos-meta max-w-3xl" aria-live="polite">
        {addressCheck?.kind === "found"
          ? `Pharos records ${addressCheck.count} ${eventTypes} ${addressCheck.count === 1 ? "event" : "events"} for this address. Latest: ${addressCheck.stablecoin}, ${formatEventDate(addressCheck.timestamp)}.`
          : null}
        {addressCheck?.kind === "unverified" ? "Address lookup unverified. The ledger’s update time is unavailable." : null}
        {addressCheck?.kind === "none" ? (
          <>
            {initialCoin
              ? `Pharos has no recorded ${eventTypes} event for this address on currently scanned ${initialCoin} contracts.`
              : "No freeze, release or wipe event is recorded for this address on the contracts Pharos scans."}{" "}
            <Link href="/docs/blacklist-tracker/" className="underline">
              Coverage limits
            </Link>
          </>
        ) : null}
      </p>
    </form>
  );

  return (
    <div className="space-y-6">
      {focusedCoinId ? (
        <CoinCrossTrackerHatnote
          coinId={focusedCoinId}
          coinSymbol={controller.stablecoinFilter}
          currentTracker="freezewatch"
        />
      ) : null}
      <QueryFreshnessNotices
        error={controller.error}
        hasData={controller.freshnessQueries.some((query) => query.hasData)}
        onRetry={() => {
          void controller.refetchPage();
          if (!initialCoin) {
            void controller.refetchSummary();
            controller.refetchSupport();
          }
        }}
        queries={controller.freshnessQueries}
      />

      {initialCoin ? addressForm : (
        <>
          <FeatureHeroSplit
            layout="stacked"
            ariaLabel="Freeze exposure overview"
            beamLabel="Freeze-exposed share of tracked supply"
            jump={{ href: "#event-search", label: "View events" }}
            beamValueClassName="pharos-hero-kpi"
            beamValue={
              heroLoading && !heroUnavailable ? (
                <span className="skeleton-shimmer inline-block h-10 w-32 rounded-md align-middle" aria-hidden="true" />
              ) : (
                <RailHeroFigureTransition rail="freezewatch">
                  <span>
                    {heroUnavailable || freezableShare === null || freezableSummary.coverage === "unavailable"
                      ? "—"
                      : formatShare(freezableShare)}
                  </span>
                </RailHeroFigureTransition>
              )
            }
            universe={
              heroUnavailable || heroLoading ? null : (
                <UniverseChip universe="activeAssets" value={`${classifiedCount} classified`} />
              )
            }
            sub={
              <dl className="flex flex-wrap items-end gap-x-8 gap-y-3 lg:justify-end">
                <HeroStat
                  label="Freeze-exposed value"
                  value={heroUnavailable || !supplyAvailable || freezableMarketCap === null ? "—" : formatCurrency(freezableMarketCap, 0)}
                  loading={heroLoading && !heroUnavailable}
                />
                <HeroStat
                  label="Freeze-exposed assets"
                  value={heroUnavailable ? "—" : `${freezableCount} / ${classifiedCount}`}
                  loading={heroLoading && !heroUnavailable}
                />
              </dl>
            }
            footer={addressForm}
          >
            <FreezableSupplyMeter
              buckets={controller.blacklistStatusBuckets}
              isLoading={heroLoading}
              isUnavailable={heroUnavailable}
              onRetry={controller.refetchSupport}
              selectedBucket={controller.statusBucket}
              onBucketSelect={controller.handleStatusBucketChange}
            />
          </FeatureHeroSplit>

          {(!controller.summary || heroUnavailable || heroLoading) && preview}
          <BlacklistStats
            summary={controller.summary}
            isLoading={controller.summaryLoading}
            error={controller.summaryError}
            onRetry={() => void controller.refetchSummary()}
          />

          {controller.statusBucket ? (
            <div ref={drilldownRef}>
              <BlacklistStatusDrilldown
                status={controller.statusBucket}
                stablecoins={controller.stablecoins}
                sourceGenerations={controller.sourceGenerations}
                fxFallbackRates={controller.stablecoinFxFallbackRates}
                reportCards={controller.reportCardMap}
                reportCardsMethodologyVersion={controller.reportCardsMethodologyVersion}
                error={controller.stablecoinsError}
                isLoading={controller.supportDataLoading}
                onRetry={controller.refetchSupport}
                onClear={controller.handleStatusBucketClear}
              />
            </div>
          ) : null}

          <BlacklistChart
            chart={controller.summary?.chart}
            isLoading={controller.summaryLoading}
            error={controller.summaryError}
            onRetry={() => void controller.refetchSummary()}
          />
        </>
      )}

      <FreezeWatchSection
        eyebrow="Event ledger"
        title={initialCoin ? `${initialCoin} recorded events` : "Affected addresses and transactions"}
        description={initialCoin
          ? undefined
          : "Filter by asset, chain, event type, or address to isolate the rows that matter."}
      >
        {!initialCoin && (
          <div className="pharos-table-toolbar rounded-xl border border-border/60">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <BlacklistFilters
                chains={controller.summary?.chains ?? []}
                stablecoinFilter={controller.stablecoinFilter}
                chainFilter={controller.chainFilter}
                eventTypeFilter={controller.eventTypeFilter}
                perCoinTotalEvents={controller.summary?.stats.perCoinTotalEvents}
                hasActiveFilters={controller.hasActiveLedgerFilters}
                onStablecoinChange={controller.handleStablecoinChange}
                onChainChange={controller.handleChainChange}
                onEventTypeChange={controller.handleEventTypeChange}
                onResetFilters={controller.handleResetFilters}
              />
              <div id="event-search" tabIndex={-1} className="w-full scroll-mt-24 sm:w-56">
                <FilterSearchInput
                  value={controller.searchInput}
                  onValueChange={controller.handleSearchChange}
                  placeholder="Search address..."
                  className="relative"
                  inputClassName="pl-8 h-11 sm:h-8 text-sm sm:text-xs"
                  ariaLabel="Search events by address"
                />
              </div>
            </div>
          </div>
        )}

        <section id="data" ref={ledgerRef} aria-label="Data table" tabIndex={-1} className="scroll-mt-24">
          <BlacklistTable
            events={controller.events}
            isLoading={controller.pageLoading}
            error={controller.pageError}
            page={controller.clampedPage}
            pageSize={controller.pageSize}
            sortKey={controller.sortKey}
            sortDirection={controller.sortDirection}
            onSortChange={controller.handleSortChange}
          />
        </section>

        {controller.total > 0 && (
          <TablePagination
            page={controller.clampedPage - 1} /* TablePagination expects 0-indexed page */
            totalPages={controller.totalPages}
            rangeStart={controller.rangeStart}
            rangeEnd={controller.rangeEnd}
            total={controller.total}
            onPrevious={controller.handlePreviousPage}
            onNext={controller.handleNextPage}
            previousDisabled={!controller.canPreviousPage}
            nextDisabled={!controller.canNextPage}
            noun="events"
          />
        )}

        <div className="flex justify-end">
          <Link
            href="/timeline/?type=freeze.*"
            className="pharos-focus-ring text-xs text-muted-foreground hover:text-foreground"
          >
            See all freeze events on the Timeline →
          </Link>
        </div>
      </FreezeWatchSection>

      {!initialCoin && (
        <>
          <FreezeWatchSection
            eyebrow="Coverage"
            title="Watched contracts by chain"
            description="Coverage cells show where Pharos watches issuer intervention events. Empty cells mean no tracker coverage, not no freeze risk."
          >
            <SovereigntyLattice
              coverage={controller.summary?.coverage}
              stats={controller.summary?.stats}
              chains={controller.summary?.chains ?? []}
              isLoading={controller.summaryLoading}
              error={controller.summaryError}
              onRetry={() => void controller.refetchSummary()}
              onCellSelect={handleLatticeCellSelect}
            />
          </FreezeWatchSection>

          <InterventionSeismograph
            stats={controller.summary?.stats}
            chart={controller.summary?.chart}
            totalEvents={controller.summary?.totalEvents}
            isLoading={controller.summaryLoading}
            error={controller.summaryError}
            onRetry={() => void controller.refetchSummary()}
          />

          <FreezeWatchSection
            eyebrow="Monitors"
            title="Special-case issuer controls"
            description="Known edge cases that need separate status context."
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-5">
              <UsdsStatusCard />
              <EurcBlacklistCard />
            </div>
          </FreezeWatchSection>
        </>
      )}

      {children}
    </div>
  );
}
