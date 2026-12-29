"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import {
  TableFrame,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import { cn } from "@/lib/utils";
import {
  groupComplianceRowsIntoBands,
  type ComplianceRow,
} from "@/lib/compliance-view-model";
import { loadGeniusComplianceEvidence, type GeniusComplianceEvidence } from "@/lib/compliance-evidence";
import {
  GeniusAuthorityCell,
  GeniusPathwayCell,
  GeniusReserveCell,
  GeniusReviewDetails,
  GeniusStatusCell,
} from "./genius-compliance-cells";
import {
  MicaAuthorityCell,
  MicaPathwayCell,
  MicaStatusCell,
} from "./mica-compliance-cells";
import {
  CoinLink,
  ComplianceStatusBadge,
  EmptyCell,
  SourceLinks,
} from "./compliance-row-primitives";

const COMPLIANCE_TEXT_CELL_CLASS = "whitespace-normal break-words align-top leading-snug";

export function ComplianceTable({
  rows,
  regime,
  logos,
  tableId,
  testId,
  ariaLabel,
  forceCollapsedBandsOpen,
}: {
  rows: ComplianceRow[];
  regime: "mica" | "genius";
  logos: Record<string, string> | undefined;
  tableId: string;
  testId: string;
  ariaLabel: string;
  forceCollapsedBandsOpen: boolean;
}) {
  const bands = groupComplianceRowsIntoBands(rows, regime);
  const [expandedBands, setExpandedBands] = useState<Record<string, boolean>>({});

  return (
    <TableFrame
      tableId={tableId}
      testId={testId}
      chrome="bare"
      className="pharos-table-shell"
      tableClassName="table-fixed min-w-[1020px]"
      tableProps={{ "aria-label": ariaLabel }}
      viewportClassName="relative w-full"
      viewportProps={{ compactBottomPadding: false }}
    >
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="w-[170px]">Coin</TableHead>
          <TableHead className="w-[210px]">Status</TableHead>
          <TableHead className="w-[190px]">Pathway / Type</TableHead>
          <TableHead className="w-[230px]">Authority</TableHead>
          <TableHead>Issuer entity</TableHead>
          <TableHead className="w-12"><span className="sr-only">Details</span></TableHead>
        </TableRow>
      </TableHeader>
      {/* A collapsed detail row can be the last child, so the last visible row
          drops its border too; the frame already draws the bottom edge. */}
      <TableBody className="[&_tr:has(+tr[hidden]:last-child)]:border-0">
        {bands.map((band) => {
          const canCollapse = band.collapsedByDefault && !forceCollapsedBandsOpen;
          const isExpanded = canCollapse ? (expandedBands[band.status] ?? false) : true;
          return (
            <ComplianceBand
              key={band.status}
              band={band}
              logos={logos}
              tableId={tableId}
              canCollapse={canCollapse}
              isExpanded={isExpanded}
              onToggle={() => {
                setExpandedBands((current) => ({ ...current, [band.status]: !isExpanded }));
              }}
            />
          );
        })}
      </TableBody>
    </TableFrame>
  );
}

function ComplianceBand({
  band,
  logos,
  tableId,
  canCollapse,
  isExpanded,
  onToggle,
}: {
  band: ReturnType<typeof groupComplianceRowsIntoBands>[number];
  logos: Record<string, string> | undefined;
  tableId: string;
  canCollapse: boolean;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const countLabel = `${band.rows.length.toLocaleString()} ${band.rows.length === 1 ? "stablecoin" : "stablecoins"}`;

  return (
    <>
      <TableRow rowIntent="static" className="bg-muted/25 hover:bg-muted/25">
        <TableCell colSpan={6} className="p-0">
          {canCollapse ? (
            <button
              type="button"
              aria-expanded={isExpanded}
              onClick={onToggle}
              className="pharos-focus-ring flex min-h-11 w-full items-center justify-between gap-3 rounded-sm px-3 py-2 text-left text-sm font-medium text-foreground"
            >
              <span>
                {band.label} <span className="font-normal text-muted-foreground">· {countLabel}, {isExpanded ? "collapse" : "expand"}</span>
              </span>
              <ChevronDown
                className={cn("h-4 w-4 shrink-0 transition-transform", isExpanded && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          ) : (
            <div className="flex min-h-11 items-center gap-2 px-3 py-2">
              <ComplianceStatusBadge regime={band.rows[0].regime} status={band.status} />
              <span className="pharos-numeric text-xs text-muted-foreground">{countLabel}</span>
            </div>
          )}
        </TableCell>
      </TableRow>
      {isExpanded
        ? band.rows.map((row) => (
            <ComplianceTableRow key={`${row.regime}:${row.id}`} row={row} logo={logos?.[row.id]} tableId={tableId} />
          ))
        : null}
    </>
  );
}

function ComplianceTableRow({
  row,
  logo,
  tableId,
}: {
  row: ComplianceRow;
  logo: string | undefined;
  tableId: string;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const hasExtraDetail = hasComplianceRowDetails(row);
  const detailId = `${tableId}-${row.regime}-${row.id}-details`;

  return (
    <>
      <TableRow>
        <TableCell className="align-top">
          <CoinLink row={row} logo={logo} />
        </TableCell>
        <TableCell className="align-top">{row.regime === "mica" ? <MicaStatusCell row={row} /> : <GeniusStatusCell row={row} />}</TableCell>
        <TableCell className={COMPLIANCE_TEXT_CELL_CLASS}>
          {row.regime === "mica" ? <MicaPathwayCell row={row} /> : <GeniusPathwayCell row={row} />}
        </TableCell>
        <TableCell className={COMPLIANCE_TEXT_CELL_CLASS}>
          {row.regime === "mica" ? <MicaAuthorityCell row={row} /> : <GeniusAuthorityCell row={row} />}
        </TableCell>
        <TableCell className={COMPLIANCE_TEXT_CELL_CLASS}>
          {row.regime === "mica" ? (
            row.authorizedEntity ? (
              row.authorizedEntityId ? (
                <Link
                  href={`/entities/${row.authorizedEntityId}/`}
                  prefetch={false}
                  className="pharos-focus-ring rounded-sm text-sm underline decoration-border/80 underline-offset-4 hover:text-brand-accent-text hover:decoration-current"
                >
                  {row.authorizedEntity}
                </Link>
              ) : (
                <span className="text-sm">{row.authorizedEntity}</span>
              )
            ) : (
              <EmptyCell />
            )
          ) : row.issuerEntity ? (
            <span className="text-sm">
              {row.issuerEntityId ? (
                <Link
                  href={`/entities/${row.issuerEntityId}/`}
                  prefetch={false}
                  className="pharos-focus-ring rounded-sm underline decoration-border/80 underline-offset-4 hover:text-brand-accent-text hover:decoration-current"
                >
                  {row.issuerEntity}
                </Link>
              ) : (
                row.issuerEntity
              )}
              {row.issuerDomicile ? <span className="block text-xs text-muted-foreground">{row.issuerDomicile}</span> : null}
            </span>
          ) : (
            <EmptyCell />
          )}
        </TableCell>
        <TableCell className="px-1 text-right align-top">
          {hasExtraDetail ? (
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-controls={detailId}
              aria-label={`${isExpanded ? "Collapse" : "Expand"} details for ${row.symbol}`}
              onClick={() => setIsExpanded((open) => !open)}
              className="pharos-focus-ring inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground md:min-h-8 md:min-w-8"
            >
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", isExpanded && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          ) : null}
        </TableCell>
      </TableRow>
      {hasExtraDetail ? (
        <TableRow id={detailId} rowIntent="static" hidden={!isExpanded} className="bg-muted/15 hover:bg-muted/15">
          <TableCell colSpan={6} className="whitespace-normal px-4 py-4">
            {row.regime === "genius" ? (
              <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
                {/* Summary-owned fold content stays mounted while collapsed so the
                    static HTML carries the reviewed date and disclosure facts. */}
                {row.reviewedAt ? (
                  <p className="min-w-0 text-xs text-muted-foreground md:col-span-full">Reviewed {row.reviewedAt}</p>
                ) : null}
                {row.hasAnyDisclosure ? (
                  <div className="min-w-0 space-y-2">
                    <p className="pharos-label">Reserve disclosure</p>
                    <GeniusReserveCell row={row} />
                  </div>
                ) : null}
                {/* Full evidence imports only when the row is actually open. */}
                {isExpanded ? <GeniusRowDetails row={row} /> : null}
              </div>
            ) : (
              <ComplianceRowDetails row={row} />
            )}
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}

function hasGeniusReviewDetails(row: GeniusComplianceEvidence): boolean {
  return Boolean(
    row.notes ||
      row.applicabilitySummary ||
      row.foreignExceptionSummary ||
      row.negativeEvidenceSummary ||
      row.negativeEvidenceSourcesChecked.length > 0 ||
      row.reviewer,
  );
}

function hasComplianceRowDetails(row: ComplianceRow): boolean {
  // GENIUS evidence is lazy, so its presence cannot be decided from the summary.
  return row.regime === "genius" || row.references.length > 0;
}

function ComplianceRowDetails({ row }: { row: ComplianceRow }) {
  if (row.regime === "genius") return <GeniusRowDetails row={row} />;
  return (
    <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
      {row.references.length > 0 ? (
        <div className="min-w-0 space-y-2">
          <p className="pharos-label">Sources</p>
          <SourceLinks references={row.references} />
        </div>
      ) : null}
    </div>
  );
}

type EvidenceState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "loaded"; evidence: GeniusComplianceEvidence };

function GeniusRowDetails({ row }: { row: Extract<ComplianceRow, { regime: "genius" }> }) {
  const [state, setState] = useState<EvidenceState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    loadGeniusComplianceEvidence(row.id).then(
      (evidence) => {
        if (active) setState({ status: "loaded", evidence });
      },
      () => {
        if (active) setState({ status: "error" });
      },
    );
    return () => { active = false; };
  }, [row.id, attempt]);

  return (
    <>
      {state.status === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">Loading evidence…</p>
      ) : state.status === "error" ? (
        <div className="space-y-2 text-sm">
          <p role="alert" className="text-muted-foreground">Evidence could not be loaded. Please try again.</p>
          <button
            type="button"
            className="pharos-focus-ring min-h-8 rounded-sm px-2 text-sm font-medium hover:bg-muted"
            onClick={() => {
              setState({ status: "loading" });
              setAttempt((current) => current + 1);
            }}
          >
            Retry loading evidence
          </button>
        </div>
      ) : (
        <>
          {state.evidence.references.length > 0 ? (
            <div className="min-w-0 space-y-2">
              <p className="pharos-label">Sources</p>
              <SourceLinks references={state.evidence.references} />
            </div>
          ) : null}
          {hasGeniusReviewDetails(state.evidence) ? <GeniusReviewDetails evidence={state.evidence} /> : null}
        </>
      )}
    </>
  );
}
