import { createContext } from "react";
import Link from "next/link";

import {
  TableBody,
  TableCaption,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import type { HomepageOverviewPreview } from "@/lib/homepage-static-snapshot";
import { formatCompactUsdOrSubDollar, formatIsoTimestamp } from "@shared/lib/format";
import { buildStablecoinUrl } from "@shared/lib/urls";

// The lazy section and both dynamic loading boundaries render the same dated rows.
export const HomeOverviewPreviewContext = createContext<HomepageOverviewPreview | null>(null);

/** "2026-11-07 08:00 UTC": deterministic on server and client, so hydration never rewrites it. */
function formatUtcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Build-time Overview rows in the shape of `StablecoinOverviewSkeleton`
 * (toolbar row, 20 compact rows, footer), so the live table replaces it
 * without moving the footer. Supply and grades keep their own dated captions;
 * live prices and 24h/7d moves are left to the hydrated table.
 */
export function HomeOverviewStaticTable({ preview }: { preview: HomepageOverviewPreview }) {
  const supplyIso = new Date(preview.supplyAsOfISO).toISOString();
  const safetyIso = preview.safetyPublishedAtSec === null ? null : formatIsoTimestamp(preview.safetyPublishedAtSec);
  return (
    <div className="space-y-3" data-testid="homepage-overview-static">
      {/* Same height as the skeleton toolbar: two wrapped 44px rows on phones, one 32px row from sm. */}
      <p className="flex h-24 items-center text-xs text-muted-foreground sm:h-8">
        Dated snapshot · Top {preview.rows.length} of {preview.rankedCount} core stablecoins with observed supply, by circulating supply
      </p>
      <TableFrame
        tableId="stablecoin-overview-static"
        chrome="default"
        density="compact"
        striped="indexed"
        stickyHeader
        stickyMode="page"
        mobileScrollHint={false}
        viewportProps={{ horizontal: false, scrollShadow: false, overscrollX: false, compactBottomPadding: false }}
        tableClassName="w-full table-fixed"
        footerSlot={
          <div className="flex flex-col gap-3 border-t px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
            <p className="h-4">
              Supply as of <time dateTime={supplyIso}>{formatUtcMinute(supplyIso)}</time>
            </p>
            <p className="flex h-8 items-center">
              {safetyIso ? (
                <>
                  Safety Grades as of&nbsp;<time dateTime={safetyIso}>{formatUtcMinute(safetyIso)}</time>
                </>
              ) : null}
            </p>
          </div>
        }
      >
        <TableCaption className="sr-only">Top core stablecoins by circulating supply</TableCaption>
        <TableHeader className="bg-card">
          <TableRow rowIntent="static">
            <TableHead scope="col" className="w-10 text-right">#</TableHead>
            <TableHead scope="col">Name</TableHead>
            <TableHead scope="col" className="w-28 text-right">Supply</TableHead>
            <TableHead scope="col" className="w-20 text-center">Grade</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {preview.rows.map((row, index) => (
            <TableRow key={row.id} rowIntent="static">
              <TableCell className="text-right text-muted-foreground">{index + 1}</TableCell>
              <TableCell>
                <Link href={buildStablecoinUrl(row.id)} prefetch={false} className="pharos-focus-ring font-medium hover:underline">
                  {row.name} <span className="text-muted-foreground">{row.symbol}</span>
                </Link>
              </TableCell>
              <TableCell className="pharos-numeric text-right">{formatCompactUsdOrSubDollar(row.supplyUsd)}</TableCell>
              <TableCell className="text-center">
                {row.grade ?? "—"}
                {row.provisional ? <span className="text-muted-foreground"> prov.</span> : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </TableFrame>
    </div>
  );
}
