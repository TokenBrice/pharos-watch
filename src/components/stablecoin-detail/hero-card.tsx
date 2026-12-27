"use client";

import { useEffect, useState, type ReactNode } from "react";
import { IntentLink } from "@/components/intent-link";
import {
  ArrowLeftRight,
  ArrowRight,
  ArrowUpRight,
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Flag,
  MoreHorizontal,
  Plus,
  Smartphone,
  Star,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { MethodologyHint } from "@/components/methodology-hint";
import { CoinStateChip } from "@/components/coin-state-chip";
import { EmbedBadgeButton, ShareButton } from "@/components/share-button";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { StablecoinIdentityTransition } from "@/components/view-transitions";
import { STABLECOIN_DETAIL_IDENTITY_LOGO_SIZE } from "@/components/stablecoin-detail/constants";
import { copyText } from "@/lib/clipboard";
import { buildComparePrefillUrl } from "@/lib/compare-links";
import { formatDataHealthTimestamp } from "@/lib/data-health";
import { buildPortfolioCoinsHref, encodePortfolioHoldings } from "@/lib/portfolio-codec";
import { useHydrated } from "@/hooks/use-hydrated";
import { usePortfolio } from "@/hooks/use-portfolio";
import { useWatchlist } from "@/hooks/use-watchlist";
import { formatRelativeAgeSeconds } from "@shared/lib/relative-time";
import { formatCurrency, formatShortDate } from "@shared/lib/format";
import { isBlacklistTrackedStablecoinId } from "@shared/lib/blacklist-contract-specs";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { isTelegramReservedTargetToken } from "@shared/lib/telegram-command-vocabulary";
import { formatCoinPayload } from "@shared/lib/telegram-mini-app-payloads";
import { PHAROSWATCHBOT_BOT_URL } from "@/lib/telegram-route-constants";
import { buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { hasExpectedYieldCoverage } from "@shared/lib/yield-auto-lending";
import { buildSafetyVerdictLine } from "@/lib/stablecoin-detail-hero-metrics";
import type { HeroPassportItemViewModel } from "@/lib/stablecoin-detail-passport";
import { cn } from "@/lib/utils";
import type { HeroCardViewModel, HeroTertiaryMetricViewModel } from "@/lib/stablecoin-detail-view-model";
import {
  HeroCardMetricsSection,
  HeroChipRail,
  isHeroVerdictShown,
  type HeroSectionBaseProps,
  type HeroTertiaryMetricConfig,
} from "./hero-card-sections";
import { HeroVariantChip, SafetyGradeHero } from "./hero-card-identity";
import { HeroPassportStrip } from "./hero-passport-strip";

interface HeroCardProps {
  model: HeroCardViewModel;
  /**
   * The mechanism's own headline figure (a CDP's collateral ratio), read from
   * the Backing KPI. It takes the fourth hero cell for coins without native yield.
   */
  keyMetric?: HeroTertiaryMetricConfig | null;
  /**
   * Static reviewed redeemability access model computed server-side so the
   * passport renders immediately while the live redemption lane settles.
   */
  initialRedeemability?: HeroPassportItemViewModel | null;
}

/**
 * The fourth hero figure is chosen by what the coin is, never a fixed slot:
 * 1Y vs USD for non-dollar pegs; otherwise native yield vs T-bill for
 * yield-bearing and NAV tokens; otherwise the mechanism's headline (collateral
 * ratio); otherwise the live depeg warning (hidden at `xl` where the right rail
 * owns DEWS so the desktop hero stays a clean 3-column grid). "30d Excess" on a
 * coin that pays no yield (it measured a third-party venue) is never shown in
 * the hero.
 */
function resolveFourthMetric(
  model: HeroCardViewModel,
  metrics: HeroTertiaryMetricConfig[],
  keyMetric: HeroTertiaryMetricConfig | null,
): HeroTertiaryMetricConfig | null {
  // A non-dollar peg's year against USD outranks its mechanism figure, which the
  // xl rail's Backing KPI still states.
  const performanceVsUsd = metrics.find((metric) => metric.key === "performance-vs-usd");
  if (performanceVsUsd) return performanceVsUsd;
  const nativeYield = model.coin.flags.yieldBearing === true || model.coin.flags.navToken === true;
  const excess = metrics.find((metric) => metric.key === "excess-yield");
  if (nativeYield && excess) return excess;
  if (keyMetric) return keyMetric;
  return metrics.find((metric) => metric.key === "dews") ?? null;
}

function renderMetricValue(metric: HeroTertiaryMetricViewModel): React.ReactNode {
  // A first read in flight holds the value's line box without claiming "unavailable".
  if (metric.display.pending) {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-[0.85em] w-[2.5em] animate-pulse rounded-md bg-muted align-middle motion-reduce:animate-none"
      />
    );
  }
  // The DEWS band prints as a word in its band tone, like every other figure.
  return metric.display.value;
}

// The mobile metric tiles carry the help affordance as an inline borderless
// glyph sized to the 24px minimum tap target, while desktop cells restore the
// standard frost-tinted circle; a label too long for a narrow tile truncates.
const HERO_HINT_BUTTON_CLASS =
  "h-6 w-6 border-transparent bg-transparent text-muted-foreground hover:border-transparent hover:bg-transparent hover:text-foreground dark:text-muted-foreground lg:border-frost-blue/25 lg:bg-frost-blue/10 lg:text-brand-accent-text lg:hover:border-frost-blue/45 lg:hover:bg-frost-blue/14 lg:hover:text-foreground";

function renderMetricLabel(metric: HeroTertiaryMetricViewModel, mobile = false): React.ReactNode {
  const label = mobile ? (metric.mobileLabel ?? metric.label) : metric.label;
  if (!metric.methodologyTopic) return label;
  return (
    <span className="flex min-w-0 items-center gap-1 lg:gap-1.5">
      <span className="truncate">{label}</span>
      <MethodologyHint topic={metric.methodologyTopic} buttonClassName={HERO_HINT_BUTTON_CLASS} />
    </span>
  );
}

function toMetricConfig(metric: HeroTertiaryMetricViewModel): HeroTertiaryMetricConfig {
  return {
    key: metric.key,
    label: renderMetricLabel(metric),
    ...(metric.mobileLabel ? { mobileLabel: renderMetricLabel(metric, true) } : {}),
    value: renderMetricValue(metric),
    subValue: metric.display.sub,
    colorClass: metric.display.color,
    // At xl the right rail's RailSafetySummary already displays DEWS, so the
    // desktop hero collapses cleanly to its 3-column market grid instead of
    // repeating DEWS in the same fold.
    ...(metric.key === "dews" ? { railTwin: true } : {}),
  };
}

const PORTFOLIO_PRESET_AMOUNTS = [1_000, 10_000, 50_000] as const;

function HeroPortfolioAction({
  coinId,
  coinSymbol,
  triggerClassName,
}: {
  coinId: string;
  coinSymbol: string;
  triggerClassName: string;
}) {
  const hydrated = useHydrated();
  const portfolio = usePortfolio("", true, { ignoreUrl: true });
  const [open, setOpen] = useState(false);
  const [amountInput, setAmountInput] = useState("10000");

  const hydratedHoldings = hydrated ? portfolio.holdings : [];
  const existing = hydratedHoldings.find((holding) => holding.coinId === coinId) ?? null;
  const portfolioHref = existing !== null
    ? "/portfolio/"
    : buildPortfolioCoinsHref(
        [coinId],
        hydratedHoldings.length > 0 ? encodePortfolioHoldings(hydratedHoldings) : null,
      );

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      setAmountInput(existing ? String(existing.amount) : "10000");
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = Number(amountInput.replaceAll(",", "").trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    if (existing) portfolio.setAmount(coinId, parsed);
    else portfolio.addCoin(coinId, parsed);
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={existing ? `Edit ${coinSymbol} in portfolio` : `Add ${coinSymbol} to portfolio`}
        >
          {existing ? (
            <Check className="size-4 shrink-0 text-state-positive" aria-hidden="true" />
          ) : (
            <Plus className="size-4 shrink-0" aria-hidden="true" />
          )}
          <span>{existing ? "In portfolio" : "Portfolio"}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-3 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-semibold text-foreground">
            {existing ? `${coinSymbol} in portfolio` : `Add ${coinSymbol} to portfolio`}
          </p>
          <IntentLink
            href={portfolioHref}
            className="pharos-focus-ring inline-flex items-center gap-0.5 rounded-sm text-xs font-medium text-brand-accent-text underline-offset-2 hover:underline"
          >
            Open
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </IntentLink>
        </div>
        {existing ? (
          <p className="text-xs text-muted-foreground">
            Current position: <span className="font-mono font-medium tabular-nums text-foreground">{formatCurrency(existing.amount)}</span>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            Track {coinSymbol} in your browser-local portfolio to see weighted safety and collateral exposure.
          </p>
        )}
        <div className="flex flex-wrap gap-1.5">
          {PORTFOLIO_PRESET_AMOUNTS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setAmountInput(String(preset))}
              className={cn(
                "pharos-focus-ring rounded-md border px-2 py-1 font-mono text-xs tabular-nums transition-colors",
                Number(amountInput) === preset
                  ? "border-border bg-muted text-foreground"
                  : "border-border/60 bg-background text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              ${preset >= 1000 ? `${preset / 1000}k` : preset}
            </button>
          ))}
        </div>
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <label className="block space-y-1">
            <span className="pharos-label block">USD amount</span>
            <input
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              value={amountInput}
              onChange={(event) => setAmountInput(event.target.value)}
              aria-label={`${coinSymbol} position in USD`}
              className="pharos-focus-ring h-9 w-full rounded-md border border-border/70 bg-background px-2.5 font-mono text-sm tabular-nums text-foreground"
            />
          </label>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" className="flex-1">
              {existing ? "Update holding" : "Add to portfolio"}
            </Button>
            {existing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  portfolio.removeCoin(coinId);
                  setOpen(false);
                }}
              >
                Remove
              </Button>
            ) : null}
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

const HERO_TELEGRAM_TARGET_PATTERN = /^[A-Za-z0-9_-]+$/;
const HERO_SYMBOL_COUNT = new Map<string, number>();
for (const entry of CLIENT_TRACKED_STABLECOINS) {
  const key = entry.symbol.toLowerCase();
  HERO_SYMBOL_COUNT.set(key, (HERO_SYMBOL_COUNT.get(key) ?? 0) + 1);
}

function resolveHeroAlertTargetToken(coinId: string, coinSymbol: string): string {
  const trimmed = coinSymbol.trim();
  if (
    HERO_TELEGRAM_TARGET_PATTERN.test(trimmed)
    && !isTelegramReservedTargetToken(trimmed)
    && (HERO_SYMBOL_COUNT.get(trimmed.toLowerCase()) ?? 0) === 1
  ) {
    return trimmed;
  }
  return coinId;
}

interface HeroAlertRecommendation {
  command: string;
  description: string;
  ariaLabel: string;
}

function resolveHeroAlertRecommendation({
  coinId,
  coinSymbol,
  tokenizedFund,
  navToken,
  reserveDriftAlertEligible,
}: {
  coinId: string;
  coinSymbol: string;
  tokenizedFund: boolean;
  navToken: boolean;
  reserveDriftAlertEligible: boolean;
}): HeroAlertRecommendation | null {
  const types: Array<"dews" | "depeg" | "safety" | "reserve" | "freeze"> = [];
  if (!navToken) {
    types.push("dews", "depeg");
  }
  if (!tokenizedFund) {
    types.push("safety");
  }
  if ((tokenizedFund || navToken) && reserveDriftAlertEligible) {
    types.push("reserve");
  }
  if (types.length === 0 && isBlacklistTrackedStablecoinId(coinId)) {
    types.push("freeze");
  }
  if (types.length === 0) return null;

  const key = types.join(",");
  let description: string;
  switch (key) {
    case "dews,depeg,safety":
      description = "Get DEWS stress, depeg, and safety grade changes directly in @PharosWatchBot.";
      break;
    case "dews,depeg,reserve":
      description = "Get DEWS stress, depeg, and live reserve-mix drift alerts directly in @PharosWatchBot.";
      break;
    case "dews,depeg":
      description = "Get DEWS stress and depeg alerts directly in @PharosWatchBot.";
      break;
    case "safety,reserve":
      description = "Get safety grade and live reserve-mix drift alerts directly in @PharosWatchBot.";
      break;
    case "safety":
      description = "Get safety grade changes directly in @PharosWatchBot.";
      break;
    case "reserve":
      description = "Get live reserve-mix drift alerts directly in @PharosWatchBot.";
      break;
    default:
      description = "Get issuer freeze and blacklist alerts directly in @PharosWatchBot.";
      break;
  }

  return {
    command: `/subscribe ${types.join(", ")} ${resolveHeroAlertTargetToken(coinId, coinSymbol)}`,
    description,
    ariaLabel: types.includes("depeg")
      ? `Alerts: get Telegram alerts for ${coinSymbol} depegs and risk changes`
      : `Alerts: get Telegram alerts for ${coinSymbol} risk changes`,
  };
}

function HeroAlertsAction({
  coinId,
  coinSymbol,
  recommendation,
  triggerClassName,
}: {
  coinId: string;
  coinSymbol: string;
  recommendation: HeroAlertRecommendation;
  triggerClassName: string;
}) {
  const [copied, setCopied] = useState(false);
  const subscribeCommand = recommendation.command;
  const deepLink = `${PHAROSWATCHBOT_BOT_URL}?startapp=${formatCoinPayload(coinId)}`;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    const result = await copyText(subscribeCommand);
    if (result.ok) setCopied(true);
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={recommendation.ariaLabel}
        >
          <Bell className="size-4 shrink-0" aria-hidden="true" />
          <span>Alerts</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 p-3.5">
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">Telegram alerts for {coinSymbol}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {recommendation.description}
          </p>
        </div>
        <Button asChild size="sm" className="w-full gap-1.5">
          <a href={deepLink} target="_blank" rel="noopener noreferrer">
            <Smartphone className="size-3.5" aria-hidden="true" />
            <span>Follow {coinSymbol} in Mini App</span>
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </Button>
        <div className="space-y-1.5 border-t border-border/55 pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="pharos-label">Or paste in chat / group</span>
            <IntentLink
              href="/pharoswatchbot/#getting-started"
              className="pharos-focus-ring rounded-sm text-xs font-medium text-brand-accent-text underline-offset-2 hover:underline"
            >
              Setup guide
            </IntentLink>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 p-2">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground">
              {subscribeCommand}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy()}
              aria-label={copied ? "Copied subscribe command" : "Copy subscribe command"}
              className="pharos-focus-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-card text-muted-foreground transition-colors hover:border-border hover:text-foreground"
            >
              {copied ? (
                <Check className="size-3.5 text-state-positive" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Neutral provenance for the dossier: when the detail snapshot was produced. Never
 * colored; material staleness is the page's public health banner, not this stamp.
 * A designed daily-history fallback names its day instead of an age: it is a daily
 * snapshot, not a refresh that ran hours ago (ADR-42).
 */
function HeroUpdatedStamp({ updatedAtMs, dailySnapshot = false, className }: {
  updatedAtMs: number;
  dailySnapshot?: boolean;
  className?: string;
}) {
  const hydrated = useHydrated();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (updatedAtMs <= 0) return null;
  // Keep the stamp's row while the relative age awaits the reader's clock.
  const text = dailySnapshot
    ? `Daily snapshot of ${formatShortDate(new Date(updatedAtMs), { utc: true })}`
    : `Snapshot · Updated ${hydrated ? formatRelativeAgeSeconds((nowMs - updatedAtMs) / 1000, { nowLabel: "just now" }) : "—"}`;
  return (
    <p
      className={cn("min-w-0 truncate text-xs text-muted-foreground", className)}
      title={formatDataHealthTimestamp(updatedAtMs, hydrated ? undefined : "en-US", hydrated ? undefined : "UTC")}
    >
      <span data-nosnippet={dailySnapshot ? undefined : true}>{text}</span>
    </p>
  );
}

/** Identity gets its own line when the complete action bar cannot fit beside it. */
export function HeroIdentityHeader({
  heading,
  model,
  onOpenFeedback,
  gradeRead = "settled",
  updatedAtMs = 0,
  dailySnapshot = false,
  liveAsOf,
  sectionPicker,
  opsStatusSlot = null,
}: {
  /** The page's h1 text: `{name} ({SYMBOL})`, or the name alone when they match. */
  heading?: string;
  model: HeroCardViewModel;
  onOpenFeedback: () => void;
  /** The report-card read behind the mobile grade: placeholder while pending, "Grade unavailable" on failure. */
  gradeRead?: "settled" | "pending" | "failed";
  /** Detail snapshot generation (ms); 0 hides the stamp. */
  updatedAtMs?: number;
  /** The generation is the designed daily-history fallback; the stamp names its day. */
  dailySnapshot?: boolean;
  liveAsOf?: string | null;
  sectionPicker?: ReactNode;
  /** Consolidated secondary refresh-status chip rendered beside the update stamp. */
  opsStatusSlot?: ReactNode;
}) {
  const { coin, logoSrc, header, reportCard, verdict, variantParent, variantChipClass } = model;
  const hydrated = useHydrated();
  const [expanded, setExpanded] = useState(false);
  const watchlist = useWatchlist();
  const watched = hydrated && watchlist.has(coin.id);
  const activeCoin = isActiveStablecoinMeta(coin);
  const isTokenizedFund = activeCoin && isClientTokenizedFundId(coin.id);
  const reserveDriftAlertEligible = "reserveDriftAlertEligible" in coin && coin.reserveDriftAlertEligible === true;
  const alertRecommendation = activeCoin
    ? resolveHeroAlertRecommendation({
        coinId: coin.id,
        coinSymbol: coin.symbol,
        tokenizedFund: isTokenizedFund,
        navToken: coin.flags.navToken === true,
        reserveDriftAlertEligible,
      })
    : null;
  const showYieldWorkbench = hasExpectedYieldCoverage(coin);
  const showSavedGrade = !reportCard && gradeRead !== "settled" && Boolean(model.savedGrade?.grade);
  const hasDatedMobileGrade = !isTokenizedFund && (reportCard?.ratingStatus === "rated" || showSavedGrade);
  const showEmbedBadge = activeCoin && !isTokenizedFund && (reportCard ? reportCard.ratingStatus === "rated" : showSavedGrade);
  const verdictId = model.state || isHeroVerdictShown(verdict) ? `hero-verdict-${coin.id}` : null;
  const verdictLine = isTokenizedFund ? null : buildSafetyVerdictLine(reportCard);
  const comparePrefillHref = buildComparePrefillUrl([coin.id]);
  // Holder action pills share one border, surface and height across the bar.
  const labelledActionClass =
    "pharos-focus-ring inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 text-sm font-medium text-foreground/85 transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:min-h-9 lg:rounded-md";
  const splitCompareLeadClass =
    "pharos-focus-ring inline-flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-l-full border border-border/70 bg-card px-2 sm:flex-initial sm:justify-start sm:pl-3 sm:pr-2.5 text-sm font-medium text-foreground/85 transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:min-h-9 lg:rounded-l-md";
  const splitCompareCaretClass =
    "pharos-focus-ring inline-flex min-h-11 w-10 shrink-0 items-center justify-center rounded-r-full border border-l-0 border-border/70 bg-card text-muted-foreground transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:min-h-9 lg:w-8 lg:rounded-r-md";
  const iconActionClass =
    "pharos-focus-ring inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-border/70 bg-card text-muted-foreground transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:size-9 lg:rounded-md";

  return (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
      <div className="grid min-w-0 flex-[1_1_25rem] grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3">
        <div className="min-w-0">
          {/* Content-sized (no flex-grow) so the morph from a linking row
              lands on the identity itself, not on the full header width. */}
          <StablecoinIdentityTransition id={coin.id}>
            <div className="flex min-w-0 items-center gap-3">
              <StablecoinLogo src={logoSrc} name={coin.name} size={STABLECOIN_DETAIL_IDENTITY_LOGO_SIZE} />
              <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-3">
                {coin.name.trim().toLowerCase() === coin.symbol.trim().toLowerCase() ? null : (
                  <span className="pharos-label shrink-0">
                    {coin.symbol}
                  </span>
                )}
                <h1
                  className="pharos-page-title min-w-0 break-words text-xl leading-tight tracking-normal sm:text-2xl"
                  {...(verdictId ? { "aria-describedby": verdictId } : {})}
                >
                  {coin.name}
                  {/* The symbol label sits beside the heading, so the
                      "(SYMBOL)" part of the page heading stays screen-reader only. */}
                  {heading && heading !== coin.name ? <span className="sr-only"> ({coin.symbol})</span> : null}
                </h1>
              </div>
            </div>
          </StablecoinIdentityTransition>
          {model.state ? (
            <div id={verdictId ?? undefined} data-hero-verdict-lane className="mt-1.5">
              <CoinStateChip state={model.state} showDetail className="text-xs" />
            </div>
          ) : null}
        </div>
        {/* Below xl the summary rail is absent, so the grade sits beside the name. Keep loading/unavailable chrome out of snippets, not the dated grade. */}
        <div data-nosnippet={hasDatedMobileGrade ? undefined : true} className="sm:row-span-3 xl:hidden">
          <SafetyGradeHero liveAsOf={liveAsOf} reportCard={reportCard} savedGrade={model.savedGrade} read={gradeRead} mobile tokenizedFund={isTokenizedFund} />
        </div>
        {variantParent && variantChipClass ? (
          <div className="col-start-1 col-end-3 mt-1.5 sm:col-end-auto">
            <HeroVariantChip variantParent={variantParent} variantChipClass={variantChipClass} />
          </div>
        ) : null}
        {verdictLine ? (
          // The grade's reason, beside it wherever the rail is absent. Inline
          // text with the separator bound by no-break spaces, so a wrap never
          // leaves it at a line's end or start.
          <p className="col-start-1 col-end-3 mt-1.5 text-sm leading-snug sm:col-end-auto xl:hidden" data-safety-verdict-line>
            <span className="font-medium text-foreground">{verdictLine.lead}</span>
            <span aria-hidden="true" className="text-muted-foreground/60">{"\u00a0·\u00a0"}</span>
            <span className="text-muted-foreground">{verdictLine.detail}</span>
          </p>
        ) : !isTokenizedFund && model.savedGrade != null && gradeRead === "pending" ? (
          // Reserve the mobile verdict line's height while the live report card
          // settles over a saved release grade, matching RailSafetySummary on xl.
          <p
            aria-hidden="true"
            data-safety-verdict-pending=""
            className="col-start-1 col-end-3 mt-1.5 h-5 w-48 animate-pulse rounded-sm bg-muted sm:col-end-auto xl:hidden motion-reduce:animate-none"
          />
        ) : null}
      </div>
      <div className="flex w-full min-w-0 flex-col gap-1 lg:w-auto lg:max-w-full lg:gap-2">
        <div data-nosnippet className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => watchlist.toggle(coin.id)}
            aria-pressed={watched}
            aria-label={watched ? `Remove ${coin.symbol} from watchlist` : `Watch ${coin.symbol}`}
            className={cn(labelledActionClass, "w-11 justify-center px-0 sm:w-auto sm:px-3")}
          >
            <Star
              className={cn("size-4 shrink-0", watched && "fill-state-warn-solid text-state-warn-solid")}
              aria-hidden="true"
            />
            <span className="sr-only sm:not-sr-only">{watched ? "Watching" : "Watch"}</span>
          </button>
          <div className="inline-flex min-w-0 flex-1 items-center sm:flex-initial">
            <IntentLink
              href={header.compareHref}
              className={splitCompareLeadClass}
              aria-label={header.benchmarkSymbol ? `Compare ${coin.symbol} vs ${header.benchmarkSymbol}` : `Compare ${coin.symbol}`}
            >
              <ArrowLeftRight className="hidden size-4 shrink-0 sm:block" aria-hidden="true" />
              <span className="hidden truncate sm:inline">{header.benchmarkSymbol ? `vs ${header.benchmarkSymbol}` : "Compare"}</span>
              <span className="sm:hidden">Compare</span>
            </IntentLink>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={splitCompareCaretClass}
                  aria-label={`More compare options for ${coin.symbol}`}
                >
                  <ChevronDown className="size-4" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {header.benchmarkSymbol ? (
                  <DropdownMenuItem asChild>
                    <IntentLink href={header.compareHref}>
                      Compare {coin.symbol} vs {header.benchmarkSymbol}
                    </IntentLink>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem asChild>
                  <IntentLink href={comparePrefillHref}>
                    Live compare with…
                  </IntentLink>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {sectionPicker}
          <button
            type="button"
            className={cn(iconActionClass, "lg:hidden")}
            aria-expanded={expanded}
            aria-label="More actions"
            onClick={() => setExpanded(!expanded)}
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </button>
          <div className={cn("basis-full flex-wrap items-center gap-1.5 sm:gap-2 lg:contents", expanded ? "flex" : "hidden")}>
            {activeCoin ? (
              <HeroPortfolioAction coinId={coin.id} coinSymbol={coin.symbol} triggerClassName={labelledActionClass} />
            ) : null}
            {alertRecommendation ? (
              <HeroAlertsAction
                coinId={coin.id}
                coinSymbol={coin.symbol}
                recommendation={alertRecommendation}
                triggerClassName={labelledActionClass}
              />
            ) : null}
            {showYieldWorkbench ? (
              <IntentLink
                href={buildYieldWorkbenchUrl(coin.id)}
                className={labelledActionClass}
                aria-label={`Open ${coin.symbol} yield workbench`}
              >
                <span>Yield workbench</span>
                <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
              </IntentLink>
            ) : null}
            {showEmbedBadge ? (
              <EmbedBadgeButton
                stablecoinId={header.coinId}
                coinSymbol={coin.symbol}
                triggerClassName={labelledActionClass}
              />
            ) : null}
            <ShareButton stablecoinId={header.coinId} coinSymbol={coin.symbol} label="Share" datedScorecard={!isTokenizedFund && reportCard?.ratingStatus === "rated"} />
            <button
              type="button"
              className={iconActionClass}
              aria-label="Report a data issue"
              title="Report a data issue"
              onClick={onOpenFeedback}
            >
              <Flag className="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>
        {/* Always reserve the status/stamp row from SSR so live timestamps or
            secondary refresh chips settle in place without shifting the hero. */}
        <div data-hero-status-row="" className="flex min-h-6 items-center gap-2 sm:flex-wrap lg:min-h-5 lg:justify-end">
          {opsStatusSlot}
          <HeroUpdatedStamp updatedAtMs={updatedAtMs} dailySnapshot={dailySnapshot} className="lg:text-right" />
        </div>
      </div>
    </div>
  );
}

export function HeroCaseStudyCallout({ callout }: { callout: NonNullable<HeroCardViewModel["caseStudyCallout"]> }) {
  return (
    // One row at every width: on a phone the label stacks over a title of at
    // most two lines; from sm the title truncates to one.
    <IntentLink
      href={callout.href}
      aria-label={`Read the case study: ${callout.title} (outcome: ${callout.outcomeLabel})`}
      className="pharos-focus-ring group flex items-center gap-3 rounded-lg border border-border/60 bg-card px-4 py-3 transition-colors hover:bg-muted/45 sm:px-5"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        <BookOpen aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2.5">
          <span className="pharos-label shrink-0">Case study</span>
          <span aria-hidden="true" className="hidden h-3 w-px shrink-0 bg-border sm:block" />
          <span className="line-clamp-2 min-w-0 text-sm font-medium leading-snug text-foreground sm:line-clamp-1">{callout.title}</span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <Badge
          variant="outline"
          className={`px-1.5 py-0 text-3xs font-semibold uppercase ${callout.outcomeChipClass}`}
        >
          {callout.outcomeLabel}
        </Badge>
        <ArrowRight
          aria-hidden="true"
          className="h-4 w-4 text-muted-foreground transition-all group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none motion-reduce:group-hover:translate-x-0"
        />
      </span>
    </IntentLink>
  );
}

export function HeroCard({ model, keyMetric = null, initialRedeemability = null }: HeroCardProps) {
  const {
    coin,
    coinData,
    verdict,
    price,
    market,
    peg,
  } = model;
  // Keep structurally applicable active signal tiles mounted (rendering "—"
  // when unavailable per ADR-28) so pending reads never delete DOM boxes after
  // hydration and shift content below. Structurally inapplicable tiles (NAV
  // DEWS/Peg, frozen unavailable tiles) stay omitted from initial render.
  const isActiveFixedPeg = coin.status !== "frozen" && !price.isNavToken;
  const allMetrics = model.tertiaryMetrics
    .filter((metric) => {
      if (metric.display.pending || metric.display.value !== "—") return true;
      if (coin.status === "frozen") return false;
      if (metric.key === "liquidity") return true;
      return isActiveFixedPeg && (metric.key === "dews" || metric.key === "peg-score");
    })
    .map(toMetricConfig);
  const fourth = resolveFourthMetric(model, allMetrics, keyMetric);
  // Signals first (DEWS, Peg, Liquidity), then the coin's fourth figure.
  const signalKeys = new Set(["dews", "peg-score", "liquidity"]);
  const tertiaryMetrics = [
    ...allMetrics.filter((metric) => signalKeys.has(metric.key)),
    ...(fourth && !signalKeys.has(fourth.key) ? [fourth] : []),
  ];
  const sectionBaseProps: HeroSectionBaseProps = {
    coin,
    coinData,
    price,
    market,
    peg,
  };
  const hasLiveRedeemability = model.passportItems.some((item) => item.key === "redeemability");
  // Retain the reviewed static redeemability fallback whenever live redemption
  // is absent so the passport strip keeps a stable slot count after hydration.
  const useInitialRedeemability = !hasLiveRedeemability && initialRedeemability != null;
  const passportItems = useInitialRedeemability
    ? model.passportItems.length > 0 && model.passportItems[0]!.key === "mechanism"
      ? [model.passportItems[0]!, initialRedeemability, ...model.passportItems.slice(1)]
      : [initialRedeemability, ...model.passportItems]
    : initialRedeemability?.routeStatus === "suspended"
      ? model.passportItems.map((item) =>
          item.key === "redeemability" && item.routeStatus === "unknown" ? initialRedeemability : item,
        )
      : model.passportItems;
  const passportPendingKeys = useInitialRedeemability
    ? model.passportPendingKeys.filter((key) => key !== "redeemability")
    : model.passportPendingKeys;

  return (
    <Card className="pharos-card-shell gap-0 py-0">
      <HeroCardMetricsSection {...sectionBaseProps} tertiaryMetrics={tertiaryMetrics} fourthMetric={fourth} />
      <HeroChipRail coin={coin} verdict={model.state ? null : verdict} />
      <HeroPassportStrip items={passportItems} pendingKeys={passportPendingKeys} compactDesktop />
    </Card>
  );
}
