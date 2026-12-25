"use client";

import { useState } from "react";
import Link from "next/link";
import { Building2, Network, Radio, ShieldAlert } from "lucide-react";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatUsd } from "@/lib/portfolio-workbench/format";
import { REGULATORY_PERIMETER_LABELS } from "@/lib/entities/labels";
import type { PortfolioEntityConcentrationSummary } from "@/lib/portfolio-workbench/entity-exposure";

const DEFAULT_VISIBLE_LIMIT = 8;

export function CommonModeConcentrationCard({
  summary,
  graphAsOfSec,
}: {
  summary: PortfolioEntityConcentrationSummary | null;
  graphAsOfSec?: number | null;
}) {
  const [tab, setTab] = useState<"legal" | "groups">("legal");
  const [showAllEntities, setShowAllEntities] = useState(false);

  if (!summary) return null;

  const visibleLegal = showAllEntities
    ? summary.legalEntities
    : summary.legalEntities.slice(0, DEFAULT_VISIBLE_LIMIT);
  const legalTruncated = summary.legalEntities.length > visibleLegal.length;

  const sharedFeeds = summary.sharedOracleFeeds.slice(0, 6);
  const sharedRails = summary.infraRails.slice(0, 8);
  const graphClock =
    typeof graphAsOfSec === "number" && graphAsOfSec > 0
      ? new Date(graphAsOfSec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC"
      : null;

  return (
    <Card className="pharos-card-shell pharos-print-avoid-break">
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="pharos-label">
              Shared custodian, bridge &amp; oracle concentration
            </CardTitle>
          </div>
          <div
            className="pharos-segmented pharos-no-print self-start"
            role="tablist"
            aria-label="Entity aggregation mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "legal"}
              onClick={() => setTab("legal")}
              className="pharos-focus-ring pharos-segmented-item min-h-11 px-3 sm:min-h-8"
            >
              Legal Entities (Ring-Fenced)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "groups"}
              onClick={() => setTab("groups")}
              className="pharos-focus-ring pharos-segmented-item min-h-11 px-3 sm:min-h-8"
            >
              Corporate Groups (Informational Rollup)
            </button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Direct legal-entity custody bindings (`exposureLayer === direct`). Unmeasured provider shares are never split 1/N or coerced to $0.
          {graphClock ? ` Dependency graph snapshot: ${graphClock}.` : ""}
        </p>
      </CardHeader>

      <CardContent className="space-y-5 pt-0">
        {summary.unavailableUsd > 0 ? (
          <div className="rounded-lg border border-dashed border-border/80 bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              {formatUsd(summary.unavailableUsd)} ({((summary.unavailableUsd / summary.totalUsd) * 100).toFixed(1)}%)
            </span>{" "}
            of entered holdings have no resolved direct legal-entity custodian (undisclosed, on-chain self-custody, or unmapped):{" "}
            {summary.unavailableCoinIds
              .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
              .join(", ")}
            .
          </div>
        ) : null}

        {tab === "legal" ? (
          <div className="space-y-3" role="tabpanel" aria-label="Legal Entities (Ring-Fenced)">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="pharos-label">Direct custodians &amp; banks</p>
              <span className="pharos-meta">
                {legalTruncated
                  ? `Top ${visibleLegal.length} of ${summary.legalEntities.length} legal entities`
                  : `${summary.legalEntities.length} legal ${summary.legalEntities.length === 1 ? "entity" : "entities"}`}
              </span>
            </div>

            {visibleLegal.length === 0 ? (
              <p className="pharos-empty-note border-dashed px-3.5 py-3 text-xs">
                No direct legal-entity custody bindings resolved for the entered holdings.
              </p>
            ) : (
              <ul className="divide-y divide-border/50">
                {visibleLegal.map((row) => (
                  <li
                    key={row.entityId}
                    className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/entities/${row.entityId}/`}
                          className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm text-sm font-semibold text-foreground hover:text-brand-accent-text hover:underline sm:min-h-0"
                        >
                          {row.displayName}
                        </Link>
                        <span className="pharos-numeric rounded-sm border border-border/60 bg-muted/30 px-1.5 py-0.5 text-3xs text-muted-foreground">
                          {row.jurisdiction}
                        </span>
                        <span className="text-2xs text-muted-foreground">
                          {REGULATORY_PERIMETER_LABELS[row.regulatoryPerimeter]}
                        </span>
                      </div>
                      <p className="text-2xs text-muted-foreground">
                        Holdings:{" "}
                        {row.coinIds
                          .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
                          .join(", ")}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 sm:text-right">
                      {row.knownShareUsd > 0 ? (
                        <div>
                          <p className="text-3xs text-muted-foreground">Measured share</p>
                          <p className="pharos-numeric text-xs font-semibold text-foreground">
                            {formatUsd(row.knownShareUsd)}
                          </p>
                        </div>
                      ) : null}
                      {row.wholeBookSingleProviderUsd > 0 ? (
                        <div>
                          <p className="text-3xs text-muted-foreground">Single named provider</p>
                          <p className="pharos-numeric text-xs font-semibold text-foreground">
                            {formatUsd(row.wholeBookSingleProviderUsd)}
                          </p>
                        </div>
                      ) : null}
                      {row.unmeasuredShareUsd > 0 ? (
                        <div>
                          <p className="text-3xs text-muted-foreground">Share undisclosed</p>
                          <p className="pharos-numeric text-xs font-medium text-state-warn">
                            {formatUsd(row.unmeasuredShareUsd)} holding book
                          </p>
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {summary.legalEntities.length > DEFAULT_VISIBLE_LIMIT ? (
              <button
                type="button"
                onClick={() => setShowAllEntities((prev) => !prev)}
                className="pharos-focus-ring pharos-control-pill pharos-no-print min-h-11 px-3 py-1 text-xs sm:min-h-8"
              >
                {showAllEntities
                  ? `Show top ${DEFAULT_VISIBLE_LIMIT}`
                  : `Show all ${summary.legalEntities.length} legal entities`}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3" role="tabpanel" aria-label="Corporate Groups (Informational Rollup)">
            <div className="flex items-start gap-2 rounded-lg border border-state-info bg-state-info-subtle px-3.5 py-2.5 text-xs text-state-info-strong">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <p>
                Informational corporate-group rollup only. Member legal entities hold separate regulatory licenses and
                insolvency estates and are never merged in Safety Score failure domains.
              </p>
            </div>

            {summary.corporateGroups.length === 0 ? (
              <p className="pharos-empty-note border-dashed px-3.5 py-3 text-xs">
                None of the resolved direct custodians belong to a multi-entity corporate group.
              </p>
            ) : (
              <ul className="divide-y divide-border/50">
                {summary.corporateGroups.map((group) => (
                  <li key={group.groupId} className="space-y-1.5 py-2.5 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-sm font-semibold text-foreground">{group.name}</p>
                      <div className="flex flex-wrap gap-3 text-xs">
                        {group.knownShareUsd > 0 ? (
                          <span className="pharos-numeric font-semibold text-foreground">
                            Measured: {formatUsd(group.knownShareUsd)}
                          </span>
                        ) : null}
                        {group.wholeBookSingleProviderUsd > 0 ? (
                          <span className="pharos-numeric font-semibold text-foreground">
                            Single-provider: {formatUsd(group.wholeBookSingleProviderUsd)}
                          </span>
                        ) : null}
                        {group.unmeasuredShareUsd > 0 ? (
                          <span className="pharos-numeric text-state-warn">
                            Share undisclosed: {formatUsd(group.unmeasuredShareUsd)} book
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <p className="text-2xs text-muted-foreground">{group.ringFencingNote}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {group.members.map((member) => (
                        <Link
                          key={member.id}
                          href={`/entities/${member.id}/`}
                          className="pharos-focus-ring inline-flex min-h-11 items-center rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs font-medium text-foreground hover:bg-accent sm:min-h-0 sm:px-2"
                        >
                          {member.displayName}
                        </Link>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Shared Oracle Feeds & Bridge / Infrastructure Rails */}
        <div className="grid gap-4 border-t border-border/60 pt-4 md:grid-cols-2">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Radio className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                <p className="pharos-label">Shared oracle feeds</p>
              </div>
              <span className="pharos-meta">
                {summary.sharedOracleFeeds.length > sharedFeeds.length
                  ? `Top ${sharedFeeds.length} of ${summary.sharedOracleFeeds.length}`
                  : `${summary.sharedOracleFeeds.length} feeds`}
              </span>
            </div>
            {sharedFeeds.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No shared canonical oracle feeds recorded across your entered holdings.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {sharedFeeds.map((row) => {
                  const chainName = CHAIN_META[row.feed.chain]?.name ?? row.feed.chain;
                  const shortAddr = `${row.feed.address.slice(0, 8)}…${row.feed.address.slice(-4)}`;
                  return (
                    <li
                      key={row.feed.feedKey}
                      className="pharos-inset flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="pharos-numeric truncate font-medium text-foreground" title={row.feed.address}>
                          {chainName} · {shortAddr}
                        </p>
                        <p className="text-2xs text-muted-foreground">
                          {row.heldCoinIds
                            .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
                            .join(", ")}
                        </p>
                      </div>
                      <span
                        className={
                          row.sharedAcrossHoldings
                            ? "pharos-numeric shrink-0 rounded-sm border border-state-warn bg-state-warn-subtle px-1.5 py-0.5 text-2xs font-medium text-state-warn"
                            : "pharos-numeric shrink-0 text-2xs text-muted-foreground"
                        }
                      >
                        {formatUsd(row.heldUsd)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Network className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                <p className="pharos-label">Shared bridge &amp; protocol rails</p>
              </div>
              <span className="pharos-meta">
                {summary.infraRails.length > sharedRails.length
                  ? `Top ${sharedRails.length} of ${summary.infraRails.length}`
                  : `${summary.infraRails.length} rails`}
              </span>
            </div>
            {sharedRails.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No shared bridge or infrastructure rails mapped across your entered holdings.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {sharedRails.map((rail) => (
                  <li
                    key={rail.entityId}
                    className="pharos-inset flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <Link
                        href={`/entities/${rail.entityId}/`}
                        className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline sm:min-h-0"
                      >
                        {rail.displayName}
                      </Link>
                      <p className="text-2xs text-muted-foreground">
                        {rail.heldCoinIds
                          .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
                          .join(", ")}
                      </p>
                    </div>
                    <span
                      className={
                        rail.sharedAcrossHoldings
                          ? "pharos-numeric shrink-0 rounded-sm border border-state-info bg-state-info-subtle px-1.5 py-0.5 text-2xs font-medium text-state-info"
                          : "pharos-numeric shrink-0 text-2xs text-muted-foreground"
                      }
                    >
                      {formatUsd(rail.heldUsd)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {summary.liveCommonModeGroups.length > 0 ? (
          <div className="border-t border-border/60 pt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="pharos-label">Published common-mode failure domains</p>
              <Link
                href="/dependency-map/"
                className="pharos-focus-ring pharos-no-print rounded-sm text-xs font-medium text-brand-accent-text underline-offset-4 hover:underline"
              >
                Open Dependency Map{"\u00a0\u2192"}
              </Link>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {summary.liveCommonModeGroups.slice(0, 8).map((group) => (
                <span
                  key={group.id}
                  className="inline-flex items-baseline gap-1.5 rounded-full border border-border/60 bg-muted/35 px-2.5 py-1 text-2xs text-foreground"
                >
                  <span className="font-semibold">{group.kind}</span>
                  <span className="pharos-numeric text-muted-foreground">{group.key}</span>
                  <span className="pharos-numeric font-medium">{formatUsd(group.heldUsd)}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
