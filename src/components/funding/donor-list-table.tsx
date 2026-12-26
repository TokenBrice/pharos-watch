"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import { ArrowUpRight } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ControlPillToggle } from "@/components/control-pill-toggle";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/table";
import { resolveCompactLogoSrc } from "@/lib/logo-variants";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { formatAddress, formatDecimal, formatEventDate } from "@shared/lib/format";
import { isUnpricedDonation } from "@shared/lib/funding/helpers";
import { fundingTransferId, type Donation } from "@shared/lib/funding/schema";
import { CHAIN_META } from "@shared/types/chain-identity";

type DonorSortMode = "recent" | "largest";

const SORT_OPTIONS = [
  { value: "recent", label: "Recent" },
  { value: "largest", label: "Largest" },
] as const;

/** Donor-wall receipts: provenance says whether the receipt was priced; zero is a value. */
function formatDonationUsd(value: number, priceNote: string): string {
  if (isUnpricedDonation(priceNote)) return "—";
  // A priced gift below one cent would round to "$0.00"; print the bound instead.
  if (value > 0 && value < 0.01) return "<$0.01";
  if (value < 1) return `$${formatDecimal(value, 2, 2)}`;
  return `$${formatDecimal(value, 0, 0)}`;
}

function sortDonations(rows: readonly Donation[], mode: DonorSortMode): Donation[] {
  const copy = [...rows];
  if (mode === "largest") {
    return copy.sort((a, b) => {
      const aVal = isUnpricedDonation(a.price_note) ? -1 : a.usd_at_receipt;
      const bVal = isUnpricedDonation(b.price_note) ? -1 : b.usd_at_receipt;
      if (bVal !== aVal) return bVal - aVal;
      return b.block_timestamp - a.block_timestamp;
    });
  }
  return copy.sort((a, b) => b.block_timestamp - a.block_timestamp);
}

function DonationTable({ rows, label }: { rows: readonly Donation[]; label: string }) {
  return (
    <TableFrame
      tableId={`funding-donations-${label.toLowerCase().replace(/\W+/g, "-")}`}
      chrome="bare"
      className="overflow-hidden rounded-lg border border-border/60"
      tableClassName="text-sm"
      tableProps={{ "aria-label": label }}
    >
      <TableHeader className="bg-muted/35">
        <TableRow rowIntent="static" className="hover:bg-transparent">
          <TableHead scope="col" className="h-9 px-3 text-xs font-medium">Supporter</TableHead>
          <TableHead scope="col" className="h-9 px-3 text-xs font-medium">Date</TableHead>
          <TableHead scope="col" className="h-9 px-3 text-xs font-medium">Sent</TableHead>
          <TableHead scope="col" className="h-9 px-3 text-right text-xs font-medium">Amount</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((d) => {
          const explorerUrl = buildExplorerUrl({ chainKey: d.chain, entityType: "tx", value: d.tx_hash });
          const displayText = d.display || formatAddress(d.from_address);
          const chain = CHAIN_META[d.chain];
          const amount = formatDonationUsd(d.usd_at_receipt, d.price_note);
          return (
            <TableRow key={fundingTransferId(d.chain, d.tx_hash, d.transfer_discriminator)} rowIntent="static" className="hover:bg-muted/20">
              <TableHead scope="row" className="h-auto max-w-56 truncate px-3 py-2 font-mono text-xs font-normal text-foreground">
                {displayText}
              </TableHead>
              <TableCell className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                {formatEventDate(d.block_timestamp)}
              </TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  {chain?.logoPath ? (
                    <Image src={resolveCompactLogoSrc(chain.logoPath, 12)!} alt="" width={12} height={12} />
                  ) : null}
                  {d.asset_symbol} on {chain?.name ?? d.chain}
                </span>
              </TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 text-right">
                {explorerUrl ? (
                  <a
                    href={explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`${amount} from ${displayText}: view the transaction`}
                    className="pharos-numeric inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
                  >
                    {amount}
                    <ArrowUpRight aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                  </a>
                ) : (
                  <span className="pharos-numeric text-foreground">{amount}</span>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </TableFrame>
  );
}

export function DonorListCard({
  community,
  lastUpdatedAt,
  limit = 10,
}: {
  community: readonly Donation[];
  lastUpdatedAt: number;
  limit?: number;
}) {
  const [sortMode, setSortMode] = useState<DonorSortMode>("recent");
  const sorted = useMemo(() => sortDonations(community, sortMode), [community, sortMode]);
  const visible = sorted.slice(0, limit);
  const rest = sorted.slice(limit);

  return (
    <Card id="supporters" variant="shell">
      <CardHeader
        kicker="Where it comes from"
        heading="Supporters"
        actions={
          community.length > 1 ? (
            <ControlPillToggle
              variant="segmented"
              ariaLabel="Sort donations"
              options={SORT_OPTIONS}
              value={sortMode}
              onChange={setSortMode}
            />
          ) : undefined
        }
        freshness={lastUpdatedAt > 0 ? `Ledger updated ${formatEventDate(lastUpdatedAt)}, every Sunday` : undefined}
      />
      <CardContent className="space-y-3">
        {visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">No community donations yet.</p>
        ) : (
          <>
            <DonationTable
              rows={visible}
              label={sortMode === "largest" ? "Largest donations" : "Most recent donations"}
            />
            {rest.length > 0 ? (
              <DisclosurePanel
                variant="plain"
                className="space-y-3"
                summary={
                  sortMode === "largest"
                    ? `Show ${rest.length} more donations`
                    : `Show ${rest.length} earlier donations`
                }
                summaryClassName="text-sm font-normal text-muted-foreground hover:text-foreground"
                contentClassName="mt-0 pt-3"
              >
                <DonationTable
                  rows={rest}
                  label={sortMode === "largest" ? "Additional donations" : "Earlier donations"}
                />
              </DisclosurePanel>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {community.length} donations in the public ledger, {sortMode === "largest" ? "largest first" : "newest first"}.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
