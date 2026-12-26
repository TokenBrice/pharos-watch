"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Activity, ArrowUpRight, BookOpenCheck, Code2, Fingerprint } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { useSafetyScoreClock } from "@/hooks/use-safety-score-freshness";
import { cn } from "@/lib/utils";
import { API_PATHS } from "@shared/lib/api-endpoints";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { API_BREAKING_CHANGE_NOTICE_DAYS, API_PAGE_ANCHORS, PUBLIC_API_HOST } from "@shared/lib/public-api-contract";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  formatSafetyBadgeAsOfDate,
  renderSafetyBadgeSvg,
  type SafetyBadgeState,
} from "@shared/lib/safety-badge-svg";
import {
  assessSafetyScoreAcceptedEvidence,
  type SafetyScoreAcceptedEvidenceAssessment,
} from "@shared/lib/safety-score-publication";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { ApiCoverageFacts, ApiPreviewExamples } from "./api-landing-data";

const formatCount = (value: number): string => value.toLocaleString("en-US");
const SECTION_TITLE_CLASS_NAME = "text-2xl font-semibold tracking-tight text-foreground";
const ITEM_TITLE_CLASS_NAME = "text-sm font-semibold text-foreground";
const ITEM_BODY_CLASS_NAME = "mt-1 text-sm leading-relaxed text-muted-foreground";
const FREE_GRADES_CURL = `curl ${PUBLIC_API_HOST}${API_PATHS.safetyGrades()}`;
const REPOSITORY_URL = "https://github.com/TokenBrice/pharos-watch";

/** Header facts row: what the API covers, counted from release data. Shares the line with "Used by". */
export function ApiCoverageFactsRow({ facts }: { facts: ApiCoverageFacts }) {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <li>
        <span className="pharos-numeric font-semibold text-foreground">{formatCount(facts.stablecoins)}</span> stablecoins
        tracked
      </li>
      <li>
        <span className="pharos-numeric font-semibold text-foreground">{formatCount(facts.deployments)}</span> contracts on{" "}
        <span className="pharos-numeric font-semibold text-foreground">{formatCount(facts.chains)}</span> chains
      </li>
      <li>
        <span className="pharos-numeric font-semibold text-foreground">{formatCount(facts.complianceDossiers)}</span> MiCA
        and GENIUS dossiers
      </li>
      <li>
        <Link href="/methodology/#safety-scores-methodology" className="pharos-prose-link">
          Safety Score methodology {facts.methodologyLabel}
        </Link>
      </li>
    </ul>
  );
}

/** Everything usable without a key, including the citable MIT datasets. */
export function ApiFreeAccess() {
  return (
    <section aria-labelledby="api-free-title" className="pharos-subtle-band space-y-4">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
        <h2 id="api-free-title" className="text-base font-semibold text-foreground">
          Free, no key
        </h2>
        <p className="pharos-meta">Data and code are MIT licensed. Credit Pharos (pharos.watch) when you cite it.</p>
      </div>
      <ul className="grid gap-4 md:grid-cols-3">
        <li className="min-w-0">
          <h3 className={ITEM_TITLE_CLASS_NAME}>Safety Score grades &amp; MCP trial</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Current grade and score for every tracked stablecoin via REST, plus 3 keyless MCP tools (
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">get_safety_grades</code>,{" "}
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">get_dependency_graph</code>,{" "}
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">get_dependency_scenarios</code>
            ) and 4 exempt URN datasets on{" "}
            <a href={`#${API_PAGE_ANCHORS.integrationPreview}`} className="pharos-prose-link text-foreground">/api/mcp</a>.
          </p>
          <div className="mt-2 flex min-w-0 items-center gap-1">
            <code className="min-w-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]">{FREE_GRADES_CURL}</code>
            <CopyButton text={FREE_GRADES_CURL} className="size-11 shrink-0 sm:size-8" />
          </div>
        </li>
        <li className="min-w-0">
          <h3 className={ITEM_TITLE_CLASS_NAME}>Datasets you can cite</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Dated daily files for scores, supply, depeg history, and defunct coins, with ready-made citations.
          </p>
          <Link href="/datasets/" className="pharos-prose-link mt-2 inline-block text-sm text-foreground">
            Browse the datasets
          </Link>
        </li>
        <li className="min-w-0">
          <h3 className={ITEM_TITLE_CLASS_NAME}>Live grade badges</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Embed a stablecoin&apos;s current grade in a README, docs page or app. It shows Unavailable, never a stale grade.
          </p>
          <a href={`#${API_PAGE_ANCHORS.badges}`} className="pharos-prose-link mt-2 inline-block text-sm text-foreground">
            Get a badge
          </a>
        </li>
      </ul>
    </section>
  );
}

const EYEBROW_CLASS_NAME = "pharos-label";
const ICON_CLASS_NAME = "mb-2 h-5 w-5 text-muted-foreground";

/** Proof points for teams that have to justify the dependency. */
export function ApiTrustPoints({ methodologyLabel }: { methodologyLabel: string }) {
  return (
    <section aria-labelledby="api-trust-title" className="space-y-5 border-t border-border/55 pt-8">
      <div className="space-y-1.5">
        <p className={EYEBROW_CLASS_NAME}>Why teams build on it</p>
        <h2 id="api-trust-title" className={SECTION_TITLE_CLASS_NAME}>
          What you can rely on
        </h2>
      </div>
      <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
        <li>
          <BookOpenCheck className={ICON_CLASS_NAME} aria-hidden="true" />
          <h3 className={ITEM_TITLE_CLASS_NAME}>Published methodology</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Every grade follows a versioned public methodology, currently Safety Score {methodologyLabel}, and changes
            are logged.
          </p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href="/methodology/#safety-scores-methodology" className="pharos-prose-link text-foreground">
              Methodology
            </Link>
            <Link href="/methodology/scoring-changelog/" className="pharos-prose-link text-foreground">
              Scoring changelog
            </Link>
          </div>
        </li>
        <li>
          <Fingerprint className={ICON_CLASS_NAME} aria-hidden="true" />
          <h3 className={ITEM_TITLE_CLASS_NAME}>Provenance on every response</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Each response states when every source was read and the freshness budget it was judged against. A missing
            value comes with a reason; unavailable is never reported as zero.
          </p>
        </li>
        <li>
          <Code2 className={ICON_CLASS_NAME} aria-hidden="true" />
          <h3 className={ITEM_TITLE_CLASS_NAME}>Open source, MIT</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            The code and the datasets are public and MIT licensed, so your integration never depends on a closed vendor.
          </p>
          <a
            href={REPOSITORY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="pharos-prose-link mt-2 inline-flex items-center gap-1 text-sm text-foreground"
          >
            Source on GitHub
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </li>
        <li>
          <Activity className={ICON_CLASS_NAME} aria-hidden="true" />
          <h3 className={ITEM_TITLE_CLASS_NAME}>Public uptime, predictable changes</h3>
          <p className={ITEM_BODY_CLASS_NAME}>
            Uptime and incident history are public on the status page. Breaking changes to keyed routes get{" "}
            {API_BREAKING_CHANGE_NOTICE_DAYS} days&apos; notice.
          </p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href="/status/" className="pharos-prose-link text-foreground">
              Status and uptime
            </Link>
            <Link href="/api/terms/" className="pharos-prose-link text-foreground">
              API terms
            </Link>
          </div>
        </li>
      </ul>
    </section>
  );
}

interface BadgePickerCoin {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
}

const DEFAULT_BADGE_COIN_ID = "usdc-circle";

const BADGE_PICKER_COINS: readonly BadgePickerCoin[] = [
  { id: "usdc-circle", symbol: "USDC", name: "USD Coin" },
  { id: "usdt-tether", symbol: "USDT", name: "Tether" },
  { id: "usds-sky", symbol: "USDS", name: "Sky Dollar" },
  { id: "usde-ethena", symbol: "USDe", name: "Ethena USDe" },
  { id: "dai-makerdao", symbol: "DAI", name: "Dai" },
  { id: "pyusd-paypal", symbol: "PYUSD", name: "PayPal USD" },
  { id: "usdg-paxos", symbol: "USDG", name: "Global Dollar" },
  { id: "rlusd-ripple", symbol: "RLUSD", name: "Ripple USD" },
  { id: "usd1-world-liberty-financial", symbol: "USD1", name: "World Liberty Financial USD" },
  { id: "xaut-tether", symbol: "XAUT", name: "Tether Gold" },
  { id: "paxg-paxos", symbol: "PAXG", name: "PAX Gold" },
  { id: "eurc-circle", symbol: "EURC", name: "EURC" },
  { id: "fdusd-first-digital", symbol: "FDUSD", name: "First Digital USD" },
  { id: "gho-aave", symbol: "GHO", name: "GHO" },
  { id: "lusd-liquity", symbol: "LUSD", name: "Liquity USD" },
  { id: "bold-liquity", symbol: "BOLD", name: "Liquity BOLD" },
  { id: "crvusd-curve", symbol: "crvUSD", name: "crvUSD" },
  { id: "frxusd-frax", symbol: "FRXUSD", name: "Frax USD" },
  { id: "usdf-falcon", symbol: "USDf", name: "Falcon USD" },
  { id: "usdp-paxos", symbol: "USDP", name: "Pax Dollar" },
  { id: "usd0-usual", symbol: "USD0", name: "Usual USD" },
  { id: "eure-monerium", symbol: "EURE", name: "Monerium EUR emoney" },
] as const;

const QUICK_PICK_IDS = [
  "usdc-circle",
  "usdt-tether",
  "usds-sky",
  "usde-ethena",
  "dai-makerdao",
  "eurc-circle",
  "paxg-paxos",
] as const;

const BADGE_SYMBOL_COUNTS = new Map<string, number>();
for (const coin of BADGE_PICKER_COINS) {
  const key = coin.symbol.toLowerCase();
  BADGE_SYMBOL_COUNTS.set(key, (BADGE_SYMBOL_COUNTS.get(key) ?? 0) + 1);
}

function formatBadgeOptionLabel(coin: BadgePickerCoin): string {
  const colliding = (BADGE_SYMBOL_COUNTS.get(coin.symbol.toLowerCase()) ?? 0) > 1;
  const base = coin.name.trim().toLowerCase() === coin.symbol.trim().toLowerCase()
    ? coin.symbol
    : `${coin.symbol} — ${coin.name}`;
  return colliding ? `${base} (${coin.id})` : base;
}

interface LiveBadgeGradeRow {
  grade: string | null;
  score: number | null;
  ratingStatus: string;
}

interface LiveBadgeGradesState {
  status: "idle" | "ready" | "error";
  asOfDate?: string;
  updatedAt: number | null;
  publicationStatus?: "current" | "held";
  byId: ReadonlyMap<string, LiveBadgeGradeRow>;
}

const INITIAL_LIVE_BADGE_GRADES: LiveBadgeGradesState = { status: "idle", updatedAt: null, byId: new Map() };

function parseLiveBadgeGrades(payload: unknown): Omit<LiveBadgeGradesState, "status"> | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const publicationStatus = record.publicationStatus === "current" || record.publicationStatus === "held"
    ? record.publicationStatus
    : undefined;
  if (!publicationStatus) return null;
  const asOfDate = typeof record.asOfSec === "number" ? formatSafetyBadgeAsOfDate(record.asOfSec) : undefined;
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : null;
  if (!Array.isArray(record.grades)) return null;
  const byId = new Map<string, LiveBadgeGradeRow>();
  for (const item of record.grades) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.ratingStatus !== "string") continue;
    byId.set(row.id, {
      grade: typeof row.grade === "string" ? row.grade : null,
      score: typeof row.score === "number" && Number.isFinite(row.score) ? row.score : null,
      ratingStatus: row.ratingStatus,
    });
  }
  return { asOfDate, updatedAt, publicationStatus, byId };
}

function badgeDataUri(state: SafetyBadgeState, style: "flat" | "card", theme: "dark" | "light"): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(renderSafetyBadgeSvg(state, { style, theme }))}`;
}

function Snippet({ label, code }: { label: string; code: string }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-[var(--code-surface-bg)] text-[var(--code-surface-fg)]">
      <div className="flex items-center justify-between border-b border-[var(--code-surface-border)] px-3 py-2">
        <span className="text-2xs font-semibold text-[var(--code-surface-muted)]">{label}</span>
        <CopyButton
          text={code}
          ariaLabel={`Copy ${label} snippet`}
          className="size-11 shrink-0 text-[var(--code-surface-fg)]/80 hover:text-[var(--code-surface-fg)] sm:size-8"
        />
      </div>
      <pre className="whitespace-pre-wrap px-3 py-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function escapeHtmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildApiBadgeSnippets(coin: BadgePickerCoin): { markdown: string; html: string } {
  const badgeUrl = `${PUBLIC_API_HOST}${API_PATHS.safetyBadge(coin.id)}`;
  const pageUrl = `${SITE_ORIGIN}${buildStablecoinUrl(coin.id)}`;
  const alt = `${coin.symbol} Safety Score on Pharos`;
  const markdown = `[![${alt.replace(/[\\\[\]]/g, "\\$&")}](${badgeUrl})](${pageUrl})`;
  const html = `<a href="${pageUrl}"><img src="${badgeUrl}?style=card&amp;theme=dark" alt="${escapeHtmlAttr(alt)}" /></a>`;
  return { markdown, html };
}

function resolvePreviewBadgeState(
  coin: BadgePickerCoin,
  defaultBadge: ApiPreviewExamples["badge"],
  liveGrades: LiveBadgeGradesState,
  freshness: SafetyScoreAcceptedEvidenceAssessment | null,
): { state: SafetyBadgeState | null; caption: string; canRetry: boolean } | null {
  if (coin.id === DEFAULT_BADGE_COIN_ID) {
    if (!defaultBadge) return null;
    return {
      state: { kind: "rated", ...defaultBadge },
      caption: "",
      canRetry: false,
    };
  }

  if (liveGrades.status === "idle") {
    return {
      state: { kind: "unavailable", symbol: coin.symbol, name: coin.name },
      caption: "Loading live preview grade; the live SVG badge serves the current grade while fresh, or Unavailable if held or stale.",
      canRetry: false,
    };
  }

  if (liveGrades.status === "error") {
    return {
      state: { kind: "unavailable", symbol: coin.symbol, name: coin.name },
      caption: "Could not load the live grade preview; the live SVG badge serves the current grade while fresh, or Unavailable if held or stale.",
      canRetry: true,
    };
  }

  if (freshness?.held) {
    return {
      state: { kind: "unavailable", symbol: coin.symbol, name: coin.name },
      caption: "Safety Score publication is currently held; the live SVG badge serves Unavailable until a fresh publication resumes.",
      canRetry: false,
    };
  }

  if (!freshness?.withinBudget) {
    return {
      state: { kind: "unavailable", symbol: coin.symbol, name: coin.name },
      caption: "Safety Score publication is stale or outside its freshness budget; the live SVG badge serves Unavailable until a fresh publication lands.",
      canRetry: false,
    };
  }

  const row = liveGrades.byId.get(coin.id);
  if (row?.ratingStatus === "rated" && row.grade && row.score !== null) {
    return {
      state: {
        kind: "rated",
        symbol: coin.symbol,
        name: coin.name,
        grade: row.grade,
        score: row.score,
        ...(liveGrades.asOfDate ? { asOfDate: liveGrades.asOfDate } : {}),
      },
      caption: liveGrades.asOfDate
        ? `Shown with the live ${liveGrades.asOfDate} grade; the live SVG badge serves the current grade while fresh, or Unavailable if held or stale.`
        : "Shown with the current live grade; the live SVG badge serves the current grade while fresh, or Unavailable if held or stale.",
      canRetry: false,
    };
  }

  if (row?.ratingStatus === "not-rated") {
    return {
      state: {
        kind: "not-rated",
        symbol: coin.symbol,
        name: coin.name,
        ...(liveGrades.asOfDate ? { asOfDate: liveGrades.asOfDate } : {}),
      },
      caption: "Currently not rated; the live SVG badge updates automatically once graded.",
      canRetry: false,
    };
  }

  return {
    state: { kind: "unavailable", symbol: coin.symbol, name: coin.name },
    caption: "Grade is currently unavailable for this stablecoin; the live SVG badge serves Unavailable until it is published.",
    canRetry: false,
  };
}

/** Free embeddable grade badges: their own section, so they never read as part of a paid plan. */
export function ApiBadgeSection({ badge, asOfDate }: { badge: ApiPreviewExamples["badge"]; asOfDate: string }) {
  const [selectedCoinId, setSelectedCoinId] = useState<string>(DEFAULT_BADGE_COIN_ID);
  const [liveGrades, setLiveGrades] = useState<LiveBadgeGradesState>(INITIAL_LIVE_BADGE_GRADES);

  const selectedCoin = BADGE_PICKER_COINS.find((coin) => coin.id === selectedCoinId) ?? BADGE_PICKER_COINS[0]!;
  const snippets = buildApiBadgeSnippets(selectedCoin);
  const nowSec = useSafetyScoreClock(liveGrades.status === "ready" ? liveGrades.updatedAt ?? undefined : undefined);

  useEffect(() => {
    if (selectedCoinId === DEFAULT_BADGE_COIN_ID || liveGrades.status !== "idle") return;
    const controller = new AbortController();
    void fetch(`${PUBLIC_API_HOST}${API_PATHS.safetyGrades()}`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((payload) => {
        const parsed = parseLiveBadgeGrades(payload);
        if (!parsed) throw new Error("Invalid safety-grades payload");
        setLiveGrades({ status: "ready", ...parsed });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
        setLiveGrades({ status: "error", updatedAt: null, byId: new Map() });
      });
    return () => controller.abort();
  }, [selectedCoinId, liveGrades.status]);

  const freshness = liveGrades.status === "ready"
    ? assessSafetyScoreAcceptedEvidence({
        acceptedAtSec: liveGrades.updatedAt,
        health: liveGrades.publicationStatus ? { status: liveGrades.publicationStatus } : null,
        nowSec,
        maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.reportCards,
      })
    : null;
  const preview = resolvePreviewBadgeState(selectedCoin, badge, liveGrades, freshness);
  const previewCaption = selectedCoin.id === DEFAULT_BADGE_COIN_ID
    ? `Shown with the ${asOfDate} grade; the live SVG badge serves the current grade while fresh, or Unavailable if held or stale.`
    : preview?.caption ?? "";

  return (
    <section id={API_PAGE_ANCHORS.badges} aria-labelledby="api-badges-title" className="scroll-mt-20 space-y-5 border-t border-border/55 pt-8">
      <div className="space-y-1.5">
        <p className={EYEBROW_CLASS_NAME}>Free, no key</p>
        <h2 id="api-badges-title" className={SECTION_TITLE_CLASS_NAME}>
          Safety Score badges
        </h2>
        <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
          Show a stablecoin&apos;s current grade in a README, docs page or app. Pick a tracked stablecoin below or replace
          the canonical ID in the URL; add{" "}
          <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">style=card</code> or{" "}
          <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">theme=light</code> to change
          the look. When a grade is held or stale, the badge shows Unavailable instead of an old grade.
        </p>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
        <label
          htmlFor="api-badge-coin-select"
          className="flex min-w-0 max-w-full flex-1 items-center gap-2 text-xs font-medium text-muted-foreground sm:flex-initial"
        >
          <span className="pharos-label shrink-0">Coin</span>
          <select
            id="api-badge-coin-select"
            aria-label="Select stablecoin for live badge"
            value={selectedCoin.id}
            onChange={(event) => setSelectedCoinId(event.target.value)}
            className="pharos-focus-ring min-h-11 w-full min-w-0 max-w-full truncate rounded-md border border-border/70 bg-card px-2.5 py-1.5 text-sm font-medium text-foreground sm:min-h-9 sm:w-auto"
          >
            {BADGE_PICKER_COINS.map((coin) => (
              <option key={coin.id} value={coin.id}>
                {formatBadgeOptionLabel(coin)}
              </option>
            ))}
          </select>
        </label>
        <div role="group" aria-label="Popular badge coins" className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {QUICK_PICK_IDS.map((coinId) => {
            const coin = BADGE_PICKER_COINS.find((entry) => entry.id === coinId);
            if (!coin) return null;
            const active = coin.id === selectedCoin.id;
            return (
              <button
                key={coin.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedCoinId(coin.id)}
                className={cn(
                  "pharos-control-pill pharos-focus-ring cursor-pointer text-xs",
                  active && "border-foreground/40 bg-foreground text-background hover:bg-foreground/90",
                )}
              >
                {coin.symbol}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-start">
        {preview?.state ? (
          <div className="pharos-inset flex min-w-0 max-w-full flex-col items-start gap-4 p-5">
            <div className="flex max-w-full flex-wrap items-center gap-3">
              <img src={badgeDataUri(preview.state, "flat", "dark")} alt={`Flat dark Safety Score badge for ${selectedCoin.symbol}`} height={26} className="max-w-full" />
              <img src={badgeDataUri(preview.state, "flat", "light")} alt={`Flat light Safety Score badge for ${selectedCoin.symbol}`} height={26} className="max-w-full" />
            </div>
            <div className="flex max-w-full flex-wrap items-start gap-3">
              <img src={badgeDataUri(preview.state, "card", "dark")} alt={`Card dark Safety Score badge for ${selectedCoin.symbol}`} height={84} className="max-w-full" />
              <img src={badgeDataUri(preview.state, "card", "light")} alt={`Card light Safety Score badge for ${selectedCoin.symbol}`} height={84} className="max-w-full" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="pharos-meta">{previewCaption}</p>
              {preview.canRetry ? (
                <button
                  type="button"
                  onClick={() => setLiveGrades(INITIAL_LIVE_BADGE_GRADES)}
                  className="pharos-control-pill pharos-focus-ring min-h-11 cursor-pointer text-xs sm:min-h-8"
                >
                  Retry preview
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="min-w-0 space-y-3">
          <Snippet label="Markdown" code={snippets.markdown} />
          <Snippet label="HTML (card style)" code={snippets.html} />
        </div>
      </div>
    </section>
  );
}
