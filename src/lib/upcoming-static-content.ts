import { PEG_LABELS_SHORT } from "@shared/lib/classification";
import type { LaunchMilestone } from "@shared/types/stablecoin-meta-primitives";
import type { PegCurrency } from "@shared/types/core";
import type { UpcomingLaunchPhase } from "@shared/types/stablecoin-lifecycle";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { buildPegLandingUrl } from "@/lib/peg-landing";
import { dateScore, formatFuzzyDate } from "@/lib/pre-launch";
import { stripTermMarkup } from "@/lib/term-markup";

/**
 * Static `/upcoming/` body sections built from registry metadata at build
 * time: a dated launch-news list and per-currency groups. Nothing here reads a
 * clock, so server and hydrated HTML match.
 */

export const LATEST_LAUNCH_NEWS_LIMIT = 10;

/** Longest teaser shipped to the tracker's expanded rows; the dossier carries the full summary. */
const UPCOMING_TEASER_MAX_LENGTH = 240;

const EN_SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });

/**
 * The tracker's row teaser: the summary's leading whole sentences within
 * {@link UPCOMING_TEASER_MAX_LENGTH}, term markup removed. A first sentence
 * longer than that is cut at a word boundary and marked with "…".
 */
export function buildUpcomingTeaser(text: string, maxLength = UPCOMING_TEASER_MAX_LENGTH): string {
  const plain = stripTermMarkup(text).replace(/\s+/g, " ").trim();
  if (plain.length <= maxLength) return plain;
  let kept = "";
  for (const { segment } of EN_SENTENCES.segment(plain)) {
    if (`${kept}${segment}`.trimEnd().length > maxLength) break;
    kept += segment;
  }
  if (kept.trim()) return kept.trimEnd();
  const cut = plain.lastIndexOf(" ", maxLength - 1);
  return `${plain.slice(0, cut > 0 ? cut : maxLength - 1).replace(/[\s,;:]+$/, "")}…`;
}

type UpcomingClientSourceCoin = Pick<
  StablecoinMeta,
  "id" | "name" | "symbol" | "flags" | "expectedLaunchDate" | "announcedDate" | "dateHistory" | "milestones"
> & { launchPhase?: UpcomingLaunchPhase };

/**
 * The tracker's client projection: only what filtering, sorting, drift and
 * the row cells read. Milestone bodies, sources and descriptions stay on the
 * server (dossiers and the launch-news list), so the row carries a count.
 */
export function toUpcomingClientCoin(coin: UpcomingClientSourceCoin) {
  return {
    id: coin.id,
    name: coin.name,
    symbol: coin.symbol,
    flags: {
      pegCurrency: coin.flags.pegCurrency,
      backing: coin.flags.backing,
      governance: coin.flags.governance,
    },
    launchPhase: coin.launchPhase,
    expectedLaunchDate: coin.expectedLaunchDate,
    announcedDate: coin.announcedDate,
    dateHistory: coin.dateHistory,
    milestoneCount: coin.milestones?.length ?? 0,
  };
}

type UpcomingStaticCoin = Pick<StablecoinMeta, "id" | "name" | "symbol" | "flags" | "milestones">;

export interface LaunchNewsItem {
  key: string;
  /** Registry date verbatim, for `<time dateTime>`. */
  date: string;
  /** "Sep 25, 2026", or the recorded precision ("Mar 2026"). */
  dateLabel: string;
  symbol: string;
  title: string;
  href: string;
}

/** The newest milestones across every pre-launch coin, newest first; equal dates keep registry order. */
export function buildLatestLaunchNews(
  coins: readonly UpcomingStaticCoin[],
  limit = LATEST_LAUNCH_NEWS_LIMIT,
): LaunchNewsItem[] {
  return coins
    .flatMap((coin) =>
      (coin.milestones ?? []).map((milestone: LaunchMilestone) => ({ coin, milestone, score: dateScore(milestone.date) })),
    )
    .filter((entry) => Number.isFinite(entry.score))
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map(({ coin, milestone }) => ({
      key: `${coin.id}-${milestone.date}-${milestone.title}`,
      date: milestone.date,
      dateLabel: formatFuzzyDate(milestone.date),
      symbol: coin.symbol,
      title: milestone.title,
      href: buildStablecoinUrl(coin.id),
    }));
}

export interface UpcomingCurrencyGroup {
  peg: PegCurrency;
  /** Section id for the jump navigation, e.g. `upcoming-hkd`. */
  anchorId: string;
  /** Jump-link label: the ISO code, or the short label for uncoded pegs. */
  navLabel: string;
  /** "Upcoming Hong Kong Dollar (HKD) stablecoins" */
  heading: string;
  /** The peg's `/stablecoins/<peg>/` hub, when one exists, and its link label. */
  hubHref: string | null;
  hubLabel: string;
  coins: { id: string; name: string; symbol: string; href: string }[];
}

const UNCODED_PEGS: ReadonlySet<PegCurrency> = new Set<PegCurrency>(["GOLD", "SILVER", "VAR"]);

function groupHeading(peg: PegCurrency): string {
  if (peg === "OTHER") return "Upcoming stablecoins on other pegs";
  const label = PEG_LABELS_SHORT[peg] ?? peg;
  return UNCODED_PEGS.has(peg) ? `Upcoming ${label} stablecoins` : `Upcoming ${label} (${peg}) stablecoins`;
}

/** Pre-launch coins grouped by peg, largest group first (ties by first appearance); "other" pegs last. */
export function buildUpcomingCurrencyGroups(coins: readonly UpcomingStaticCoin[]): UpcomingCurrencyGroup[] {
  const groups = new Map<PegCurrency, UpcomingCurrencyGroup>();
  for (const coin of coins) {
    const peg = coin.flags.pegCurrency;
    let group = groups.get(peg);
    if (!group) {
      group = {
        peg,
        anchorId: `upcoming-${peg.toLowerCase()}`,
        navLabel: peg === "OTHER" ? "Other pegs" : UNCODED_PEGS.has(peg) ? (PEG_LABELS_SHORT[peg] ?? peg) : peg,
        heading: groupHeading(peg),
        hubHref: buildPegLandingUrl(peg),
        hubLabel: `All ${UNCODED_PEGS.has(peg) ? PEG_LABELS_SHORT[peg] : peg} stablecoins`,
        coins: [],
      };
      groups.set(peg, group);
    }
    group.coins.push({ id: coin.id, name: coin.name, symbol: coin.symbol, href: buildStablecoinUrl(coin.id) });
  }
  return [...groups.values()].sort(
    (left, right) =>
      Number(left.peg === "OTHER") - Number(right.peg === "OTHER") || right.coins.length - left.coins.length,
  );
}

export interface UpcomingTargetGroup {
  /** Section id for the jump navigation, e.g. `upcoming-target-2026-q4`. */
  anchorId: string;
  /** "Q4 2026"; coarser stated targets keep their own precision ("H1 2027", "2027"). */
  label: string;
  heading: string;
  coins: { id: string; name: string; symbol: string; href: string }[];
}

interface TargetBucket {
  key: string;
  label: string;
  heading: string;
  /** Period start, then precision rank, so finer periods lead coarser ones that start together. */
  score: number;
}

const NO_TARGET_BUCKET: TargetBucket = {
  key: "none",
  label: "No target",
  heading: "Upcoming stablecoins with no stated target",
  score: Number.POSITIVE_INFINITY,
};

/** The target's quarter, or its own stated period when that is coarser than a quarter. Clock-free. */
function targetBucket(raw: string | undefined): TargetBucket {
  if (!raw) return NO_TARGET_BUCKET;
  const monthly = /^\d{4}-\d{2}$|^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw.match(/^(\d{4})-(\d{2})/) : null;
  const quarterly = raw.match(/^(\d{4})-Q([1-4])$/);
  if (monthly || quarterly) {
    const year = Number((monthly ?? quarterly)![1]);
    const quarter = monthly ? Math.ceil(Number(monthly[2]) / 3) : Number(quarterly![2]);
    const label = `Q${quarter} ${year}`;
    return { key: `${year}-q${quarter}`, label, heading: `Upcoming stablecoins targeting ${label}`, score: Date.UTC(year, (quarter - 1) * 3, 1) };
  }
  const half = raw.match(/^(\d{4})-H([1-2])$/);
  if (half) {
    const label = `H${half[2]} ${half[1]}`;
    return {
      key: `${half[1]}-h${half[2]}`,
      label,
      heading: `Upcoming stablecoins targeting ${label} (no quarter stated)`,
      score: Date.UTC(Number(half[1]), (Number(half[2]) - 1) * 6, 1) + 1,
    };
  }
  const year = raw.match(/^(\d{4})$/);
  if (year) {
    return {
      key: year[1],
      label: year[1],
      heading: `Upcoming stablecoins targeting ${year[1]} (no quarter stated)`,
      score: Date.UTC(Number(year[1]), 0, 1) + 2,
    };
  }
  return NO_TARGET_BUCKET;
}

/** Upcoming coins grouped by stated target period, earliest first; "no stated target" last. */
export function buildUpcomingTargetGroups(
  coins: readonly Pick<StablecoinMeta, "id" | "name" | "symbol" | "expectedLaunchDate">[],
): UpcomingTargetGroup[] {
  const groups = new Map<string, { bucket: TargetBucket; group: UpcomingTargetGroup }>();
  for (const coin of coins) {
    const bucket = targetBucket(coin.expectedLaunchDate);
    let entry = groups.get(bucket.key);
    if (!entry) {
      entry = {
        bucket,
        group: { anchorId: `upcoming-target-${bucket.key}`, label: bucket.label, heading: bucket.heading, coins: [] },
      };
      groups.set(bucket.key, entry);
    }
    entry.group.coins.push({ id: coin.id, name: coin.name, symbol: coin.symbol, href: buildStablecoinUrl(coin.id) });
  }
  return [...groups.values()].sort((left, right) => left.bucket.score - right.bucket.score).map(({ group }) => group);
}

export interface LaunchedUntrackedRow {
  id: string;
  name: string;
  symbol: string;
  href: string;
  /** Registry `launchDate` verbatim, for `<time dateTime>`; null when unrecorded. */
  launchDate: string | null;
  launchLabel: string | null;
  /** The review's named missing lane (price, supply or scope). */
  reason: string | null;
  reviewByLabel: string | null;
}

type LaunchedStaticCoin = Pick<StablecoinMeta, "id" | "name" | "symbol" | "launchDate" | "listingStatusReview">;

/** Newest launch first; an unrecorded launch date sorts last. */
function compareLaunchDesc(left: LaunchedStaticCoin, right: LaunchedStaticCoin): number {
  const a = dateScore(left.launchDate);
  const b = dateScore(right.launchDate);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(!Number.isFinite(a)) - Number(!Number.isFinite(b));
  return b - a;
}

/** `launched` pre-launch rows: live, awaiting admissible data, never counted as upcoming. */
export function buildLaunchedUntrackedRows(coins: readonly LaunchedStaticCoin[]): LaunchedUntrackedRow[] {
  return [...coins]
    .sort((left, right) => compareLaunchDesc(left, right) || left.name.localeCompare(right.name))
    .map((coin) => ({
      id: coin.id,
      name: coin.name,
      symbol: coin.symbol,
      href: buildStablecoinUrl(coin.id),
      launchDate: coin.launchDate ?? null,
      launchLabel: coin.launchDate ? formatFuzzyDate(coin.launchDate) : null,
      reason: coin.listingStatusReview?.reason ?? null,
      reviewByLabel: coin.listingStatusReview?.reviewBy ? formatFuzzyDate(coin.listingStatusReview.reviewBy) : null,
    }));
}
