import type { HomepageHistory } from "@shared/types/homepage";
import { formatLongDate } from "@shared/lib/format";
import { MARKET_PERIMETER_MARKERS } from "@shared/lib/supply-perimeter-changes";
import { HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS } from "@/lib/homepage-hero-snapshot";
import { HomeAltHeroChartFallback } from "@/components/homepage/home-alt-hero-chart-fallback";
import { CHART_BLUE } from "@/lib/chart-colors";
import { buildLinePath, buildTotalAreaPath, HeroChartAxes, HeroPerimeterMarkers } from "./home-alt-hero-svg";
import { niceTicks, niceTimeTicks } from "@/lib/chart-ticks";

const VIEW_WIDTH = 640;
const VIEW_HEIGHT = 216;
const PLOT_X0 = 62;
const PLOT_X1 = 622;
const PLOT_Y0 = 14;
const PLOT_Y1 = 184;

const DATE_TICK_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "2-digit",
  timeZone: "UTC",
});

/** A bounded dated preview, never a live query seed or a replacement census. */
export function HomeAltHeroStaticChart({
  history,
  nowMs,
  settled = false,
}: {
  history?: HomepageHistory;
  nowMs: number;
  settled?: boolean;
}): React.JSX.Element {
  const updatedAt = history?.sources.total.updatedAt;
  if (!history || updatedAt == null || updatedAt * 1000 > nowMs || nowMs - updatedAt * 1000 > HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS) {
    return <HomeAltHeroChartFallback settled={settled} />;
  }
  const rows = history.rows;
  const observed = rows.filter((row) => row.total !== null);
  if (rows.length < 2 || observed.length < 2) return <HomeAltHeroChartFallback settled={settled} />;

  const start = rows[0]!.ts;
  const end = rows[rows.length - 1]!.ts;
  const span = Math.max(1, end - start);
  const maxVal = Math.max(1, ...observed.map((row) => row.total!));
  const { domain: yDomain, ticks: yTicks } = niceTicks(0, maxVal, { kind: "currency", includeZero: true, count: 4 });
  const ySpan = Math.max(1, yDomain[1] - yDomain[0]);
  const xScale = (ts: number) => PLOT_X0 + ((ts - start) / span) * (PLOT_X1 - PLOT_X0);
  const yScale = (value: number) => PLOT_Y1 - ((value - yDomain[0]) / ySpan) * (PLOT_Y1 - PLOT_Y0);
  const xTicks = niceTimeTicks(start, end, 4);

  const scales = { x: xScale, y: yScale };
  const bounds = { x0: PLOT_X0, x1: PLOT_X1, y0: PLOT_Y0, y1: PLOT_Y1 };
  const strokePath = buildLinePath({ rows, key: "total", scales });
  const fillPath = buildTotalAreaPath({ rows, scales, baselineY: PLOT_Y1 });
  const visibleMarkers = MARKET_PERIMETER_MARKERS.filter((marker) => marker.tsMs > start && marker.tsMs <= end);

  return (
    <figure className="flex h-[268px] flex-col justify-between gap-2 p-4 sm:h-[296px] sm:p-5 lg:h-full">
      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        role="img"
        aria-label="Recent total stablecoin market cap history"
        className="min-h-0 w-full flex-1"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <linearGradient id="home-alt-static-total-fill" x1={0} y1={0} x2={0} y2={1}>
            <stop offset="5%" stopColor={CHART_BLUE} stopOpacity={0.22} />
            <stop offset="95%" stopColor={CHART_BLUE} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <g aria-hidden="true">
          <HeroChartAxes bounds={bounds} scales={scales} yTicks={yTicks} xTicks={xTicks.ticks}
            dateFormat={DATE_TICK_FORMATTER} labelOffset={12} />
        </g>
        <path
          d={strokePath}
          fill="none"
          stroke={CHART_BLUE}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {fillPath ? <path d={fillPath} fill="url(#home-alt-static-total-fill)" /> : null}
        <HeroPerimeterMarkers markers={visibleMarkers} bounds={bounds} xScale={xScale} />
      </svg>
      <figcaption className="pharos-meta">
        <span>Total market cap history · as of {formatLongDate(new Date(updatedAt * 1000), { utc: true })}</span>
        {visibleMarkers.map((marker) => (
          <span key={marker.id} data-perimeter-note={marker.id} className="block">
            {marker.note}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
