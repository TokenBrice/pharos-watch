import Link from "next/link";
import { SafetyGradeQualifierLabels } from "@/components/safety-scores/safety-grade-qualifier-labels";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { getSafetyGradeBadgeClassName } from "@/lib/report-card-ui";
import type { SafetyScoresPreview, SafetyScoresPreviewRow } from "@/lib/safety-grade-snapshot";
import { cn } from "@/lib/utils";

const PREVIEW_GRID_CLASS =
  "grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6";

function PreviewCard({ row }: { row: SafetyScoresPreviewRow }) {
  return (
    <Link
      href={row.href}
      prefetch={false}
      title={`${row.name} (${row.symbol})`}
      className="pharos-focus-ring block h-full rounded-xl transition-transform active:scale-[0.995]"
    >
      <Card className="pharos-card-shell pharos-interactive-card h-full min-h-36 cursor-pointer gap-0 py-0">
        <CardContent className="relative flex flex-1 flex-col items-center justify-center gap-2.5 px-2 pb-3 pt-3 sm:px-4">
          <div className="flex min-w-0 max-w-full items-center gap-2">
            <span className="truncate text-sm font-medium" title={row.name}>{row.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{row.symbol}</span>
          </div>
          {/* SafetyGradeBadge's `lg` pill without its methodology wrappers: their client
              modules would join this server-rendered first flush's eager JS. */}
          <Badge
            variant="outline"
            className={cn("px-3 py-1 font-mono tabular-nums text-xl font-bold", getSafetyGradeBadgeClassName(row.grade))}
            aria-label={`Safety grade ${row.grade}`}
          >
            {row.grade}
          </Badge>
          <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
            <span className="pharos-numeric text-sm font-semibold text-foreground">{row.score}/100</span>
            <SafetyGradeQualifierLabels provisional={row.provisional} gradeHoldRawGrade={row.gradeHoldRawGrade} />
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

/**
 * Static, bounded result set for the build-time preview. It is the same
 * component in the dynamic loader fallback and the query-pending branch, so
 * the dated facts survive hydration unchanged.
 */
export function StaticSafetyScoresPreview({ preview }: { preview: SafetyScoresPreview }) {
  const publishedIso = new Date(preview.publishedAtSec * 1000).toISOString();
  // The visible date names the publication clock the <time> carries, not the
  // dataset's calendar date: a late publication can land on the next UTC day.
  const publishedDate = publishedIso.slice(0, 10);
  return (
    <>
      <section id="data" aria-label="Safety score cards" tabIndex={-1}>
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <Link
            href={`/datasets/scores-latest/${preview.snapshotDate}.json`}
            prefetch={false}
            className="pharos-focus-ring rounded-sm text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            <time dateTime={publishedIso}>Grades as of {publishedDate}</time>
          </Link>
          <span className="text-xs text-muted-foreground">
            Top {preview.shownCount} of {preview.eligibleRatedCount} rated active stablecoins by Safety Score
          </span>
        </div>
        <div className={PREVIEW_GRID_CLASS}>
          {preview.rows.map((row) => (
            <PreviewCard key={row.id} row={row} />
          ))}
        </div>
      </section>
      {preview.relatedProfiles?.length ? (
        <nav className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="More rated profiles">
          <span className="text-muted-foreground">Other scores by rank on {publishedDate}</span>
          {preview.relatedProfiles.map(({ symbol, href, rank }) => (
            <Link key={href} href={href} prefetch={false} className="pharos-prose-link">{symbol} (#{rank})</Link>
          ))}
        </nav>
      ) : null}
    </>
  );
}
