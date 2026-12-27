import Link from "next/link";
import { Fragment } from "react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { ContentTable, type ContentTableColumn, type ContentTableRow } from "@/components/table/content-table";
import type { buildPegAtAGlanceRows, FormerPegCoinEntry, UpcomingPegCoinEntry } from "@/lib/peg-hub-content";

/**
 * Prerendered registry facts and dated observations for `/stablecoins/<peg>/` hubs.
 */

const LINK_CLASS = "pharos-focus-ring rounded-sm font-medium text-foreground underline-offset-2 hover:underline";

function SectionHeading({ id, title, description }: { id: string; title: string; description: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h2 id={id} className="pharos-label">{title}</h2>
      <p className="text-sm text-muted-foreground">{description}</p>
    </div>
  );
}

export function PegAtAGlanceSection({
  shortLabel,
  rows,
  brlComparison,
  total,
  showMica,
  comparableCount,
  supplyAsOfISO,
  safetyPublishedAtSec,
}: ReturnType<typeof buildPegAtAGlanceRows> & { shortLabel: string }) {
  if (rows.length === 0) return null;
  const columns: ContentTableColumn[] = [
    { id: "coin", header: "Stablecoin", rowHeader: true },
    { id: "supply", header: "Dated supply rank" },
    { id: "safety", header: "Safety Score" },
    { id: "reserve", header: "Reserve evidence" },
    { id: "backing", header: "Backing" },
    { id: "governance", header: "Governance" },
    { id: "freeze", header: "Freeze capability" },
    { id: "launch", header: "Launched" },
    { id: "chains", header: "Chains" },
    ...(showMica ? [{ id: "mica", header: "MiCA status" }] : []),
  ];
  const tableRows: ContentTableRow[] = rows.map((row) => ({
    id: row.id,
    cells: {
      coin: (
        <Link href={row.href} className={LINK_CLASS}>
          {row.name} ({row.symbol})
        </Link>
      ),
      supply: row.supplyRank === null ? (
        <span>
          —
          <span className="sr-only">
            {row.supplyUnavailableReason === "partial-coverage" ? " Partial supply coverage" : " Comparable supply unavailable"}
          </span>
        </span>
      ) : `#${row.supplyRank} of ${comparableCount}`,
      safety: row.safetyScore,
      reserve: row.reserveEvidence,
      backing: row.backing,
      governance: row.governance,
      freeze: row.freeze,
      launch: row.launchYear,
      chains: row.chains,
      ...(showMica ? { mica: row.mica ?? "Not reviewed" } : {}),
    },
  }));
  const safetyPublishedISO = safetyPublishedAtSec === null ? null : new Date(safetyPublishedAtSec * 1000).toISOString();

  return (
    <section aria-labelledby="peg-at-a-glance" className="space-y-3">
      <SectionHeading
        id="peg-at-a-glance"
        title={`${shortLabel} stablecoins at a glance`}
        description={`Showing ${rows.length} of ${total} tracked ${shortLabel} stablecoins. Reserve evidence identifies a listed report, reserve review or configured live feed.`}
      />
      <div id="peg-at-a-glance-editions" className="space-y-1 text-xs text-muted-foreground">
        <p>
          Supply edition as of <time dateTime={supplyAsOfISO}>{supplyAsOfISO.slice(0, 10)}</time> UTC.
          {" "}{comparableCount} comparable observed (of {total} eligible). A dash marks unavailable or partial supply coverage.
        </p>
        <p>
          {safetyPublishedISO
            ? <>Safety Score edition published <time dateTime={safetyPublishedISO}>{safetyPublishedISO.slice(0, 10)}</time> UTC.</>
            : "Safety Score edition unavailable for the displayed coins."}
          {" "}A dash marks an unavailable or unrated score.
        </p>
        <p>A reserve evidence dash marks a profile with no listed report, review or feed.</p>
      </div>
      <ContentTable
        variant="lean"
        tableProps={{ "aria-labelledby": "peg-at-a-glance", "aria-describedby": "peg-at-a-glance-editions" }}
        viewportProps={{ mobileScrollHint: "Swipe sideways for more columns" }}
        columns={columns}
        rows={tableRows}
      />
      {brlComparison && (
        <section aria-labelledby="brl-comparison" className="space-y-2 pt-3 text-sm leading-relaxed text-muted-foreground">
          <h3 id="brl-comparison" className="font-semibold text-foreground">wBRL vs BRZ vs BRL1</h3>
          <ul className="space-y-2">
            {brlComparison.entries.map((entry) => (
              <li key={entry.id}>
                <Link href={entry.href} className={LINK_CLASS}>{entry.label}</Link>
                {" · "}{entry.detail}{" "}
                <a href={entry.url} className={LINK_CLASS}>{entry.citation}</a>
              </li>
            ))}
          </ul>
          <p>
            {brlComparison.allOnPolygon && "Pharos tracks all three on Polygon. "}
            For adoption, compare circulating supply and which payment services accept each token.
            For liquidity, compare pool depth and slippage for the same trade size on the same chain.{" "}
            <Link href={brlComparison.href} className={LINK_CLASS}>Compare all three live</Link>.
          </p>
        </section>
      )}
    </section>
  );
}

/** Labelled footnote for tokenized funds on this peg: linked dossiers, outside the stablecoin cohort. */
export function TrackedPegFundsNote({
  shortLabel,
  funds,
}: {
  shortLabel: string;
  funds: readonly { id: string; symbol: string; name: string }[];
}) {
  if (funds.length === 0) return null;
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      Tracked tokenized funds on the {shortLabel} peg, excluded from this stablecoin cohort and its counts:{" "}
      {funds.map((fund, index) => (
        <Fragment key={fund.id}>
          {index > 0 ? ", " : null}
          <Link href={buildStablecoinUrl(fund.id)} title={fund.name} className={LINK_CLASS}>
            {fund.symbol}
          </Link>
        </Fragment>
      ))}
      .
    </p>
  );
}

export function UpcomingPegCoinsSection({
  shortLabel,
  entries,
}: {
  shortLabel: string;
  entries: readonly UpcomingPegCoinEntry[];
}) {
  if (entries.length === 0) return null;
  const upcoming = entries.filter((entry) => !entry.launched);
  const launched = entries.filter((entry) => entry.launched);
  const LaunchedHeading = upcoming.length > 0 ? "h3" : "h2";
  return (
    <section
      aria-labelledby={upcoming.length > 0 ? "peg-upcoming" : "peg-launched"}
      className="space-y-3"
    >
      {upcoming.length > 0 ? (
        <>
          <SectionHeading
            id="peg-upcoming"
            title={`Upcoming ${shortLabel} stablecoins`}
            description={
              <>
                Announced coins Pharos tracks before launch, with each issuer&apos;s launch phase and current target. See
                every launch on{" "}
                <Link href="/upcoming/" className={LINK_CLASS}>
                  Upcoming stablecoins
                </Link>
                .
              </>
            }
          />
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {upcoming.map((entry) => (
              <li key={entry.id} className="rounded-xl border border-border/60 bg-background/60 px-3 py-3 text-sm">
                <Link href={entry.href} className={LINK_CLASS}>
                  {entry.name} ({entry.symbol})
                </Link>
                <span className="mt-1 block text-xs text-muted-foreground">{entry.status}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {launched.length > 0 ? (
        <div className="space-y-2">
          <LaunchedHeading id="peg-launched" className="pharos-label">
            Launched (awaiting tracking)
          </LaunchedHeading>
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {launched.map((entry) => (
              <li key={entry.id} className="rounded-xl border border-border/60 bg-background/60 px-3 py-3 text-sm">
                <Link href={entry.href} className={LINK_CLASS}>
                  {entry.name} ({entry.symbol})
                </Link>
                <span className="mt-1 block text-xs text-muted-foreground">{entry.status}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

const COMPARISON_PREVIEW_COUNT = 12;
const COMPARISON_CHIP_CLASS =
  "pharos-focus-ring inline-flex min-h-9 items-center rounded-full border border-border/60 bg-background px-3 py-1 text-xs font-medium transition-colors hover:bg-accent";

function ComparisonChips({ pages }: { pages: readonly { href: string; shortTitle: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {pages.map((page) => (
        <li key={page.href}>
          <Link href={page.href} prefetch={false} className={COMPARISON_CHIP_CLASS}>
            {page.shortTitle}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Static head-to-head briefs whose two coins both belong to this peg cohort. */
export function PegComparisonsSection({
  shortLabel,
  pages,
}: {
  shortLabel: string;
  pages: readonly { href: string; shortTitle: string }[];
}) {
  if (pages.length === 0) return null;
  return (
    <section aria-labelledby="peg-comparisons" className="space-y-3">
      <SectionHeading
        id="peg-comparisons"
        title="Head-to-head comparisons"
        description={
          <>
            Static briefs comparing two tracked {shortLabel} stablecoins on reserves, control and exit. Browse every
            pair on{" "}
            <Link href="/compare/" className={LINK_CLASS}>
              Compare
            </Link>
            .
          </>
        }
      />
      <ComparisonChips pages={pages.slice(0, COMPARISON_PREVIEW_COUNT)} />
      {pages.length > COMPARISON_PREVIEW_COUNT ? (
        <DisclosurePanel
          variant="band"
          className="bg-muted/20"
          summary={`Show the remaining ${pages.length - COMPARISON_PREVIEW_COUNT} ${shortLabel} comparisons`}
          contentClassName="border-t-0 px-4 pb-4 pt-0"
        >
          <ComparisonChips pages={pages.slice(COMPARISON_PREVIEW_COUNT)} />
        </DisclosurePanel>
      ) : null}
    </section>
  );
}

const FORMER_PREVIEW_COUNT = 24;

function FormerCoinChips({ entries }: { entries: readonly FormerPegCoinEntry[] }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {entries.map((entry) => (
        <li key={entry.id}>
          <Link
            href={entry.href}
            className="pharos-focus-ring inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
          >
            {entry.name} ({entry.symbol})
            <span className="font-normal text-muted-foreground">{entry.note}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function FormerPegCoinsSection({
  shortLabel,
  entries,
}: {
  shortLabel: string;
  entries: readonly FormerPegCoinEntry[];
}) {
  if (entries.length === 0) return null;
  return (
    <section aria-labelledby="peg-former" className="space-y-3">
      <SectionHeading
        id="peg-former"
        title={`Former ${shortLabel} stablecoins`}
        description={
          <>
            Frozen profiles and{" "}
            <Link href="/cemetery/" className={LINK_CLASS}>
              cemetery
            </Link>{" "}
            records for this peg, newest first.
          </>
        }
      />
      <FormerCoinChips entries={entries.slice(0, FORMER_PREVIEW_COUNT)} />
      {entries.length > FORMER_PREVIEW_COUNT ? (
        <DisclosurePanel
          variant="band"
          className="bg-muted/20"
          summary={`Show the remaining ${entries.length - FORMER_PREVIEW_COUNT} former ${shortLabel} stablecoins`}
          contentClassName="border-t-0 px-4 pb-4 pt-0"
        >
          <FormerCoinChips entries={entries.slice(FORMER_PREVIEW_COUNT)} />
        </DisclosurePanel>
      ) : null}
    </section>
  );
}
