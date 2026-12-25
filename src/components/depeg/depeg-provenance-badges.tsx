import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

interface DepegProvenanceBadgesProps {
  pendingReason: string | null;
  confirmationSources: string | null;
  source?: "live" | "backfill";
  reasonLeadingClass?: string;
  /** Disable focusable tooltip triggers when rendered inside an interactive ancestor such as a link. */
  interactive?: boolean;
}

const BADGE_CLASS =
  "rounded-sm bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground";

const REASON_LABELS: Record<string, string> = {
  "large-cap": "large cap",
  "low-confidence": "price needs verification",
  "extreme-move": "extreme move",
  "stale-primary": "stale primary price",
  "confirm-required": "secondary confirmation required",
  "native-origin": "native peg quote origin",
};

const CLOSE_REASON_LABELS: Record<string, string> = {
  "recovered-primary": "recovered on primary price feed",
  "recovered-dex": "recovered on DEX price check",
  "recovered-native": "recovered on native peg quote",
  "coverage-lost-supply": "tracking closed after supply fell below floor",
  "superseded-direction": "tracking closed when deviation reversed direction",
  "orphan-tracking-removed": "tracking closed after asset left catalog",
};

const SOURCE_LABELS: Record<string, string> = {
  "cex:binance": "Binance",
  "coingecko-confirm": "CoinGecko",
  "defillama-confirm": "DefiLlama",
  "dex:curve": "Curve DEX",
  "dex:uniswap": "Uniswap DEX",
  "dex:aerodrome": "Aerodrome DEX",
  "dex:velodrome": "Velodrome DEX",
  "dex:aero": "Aero DEX",
  "dex:balancer": "Balancer DEX",
  "pool:curve:geckoterminal": "Curve pool",
};

export function formatDepegPendingReason(reason: string): string {
  return reason
    .split("+")
    .map((part) => REASON_LABELS[part] ?? part.replaceAll("-", " ").replaceAll("_", " "))
    .join(", ");
}

export function formatDepegCloseReason(reason: string): string {
  return CLOSE_REASON_LABELS[reason] ?? reason.replaceAll("-", " ").replaceAll("_", " ");
}

function labelConfirmationSource(source: string): string {
  if (SOURCE_LABELS[source]) return SOURCE_LABELS[source];
  const temporal = /^temporal:(\d+[smhd])$/.exec(source);
  if (temporal) return `${temporal[1]} persistence`;
  if (source.startsWith("primary:protocol:")) return `${source.slice("primary:protocol:".length)} protocol`;
  if (source.startsWith("primary:")) return labelConfirmationSource(source.slice("primary:".length));
  if (source === "coingecko") return "CoinGecko";
  if (source.startsWith("native:")) return `native ${source.slice("native:".length).toUpperCase()} quote`;
  if (source.startsWith("dex:")) return `${source.slice("dex:".length)} DEX`;
  if (source.startsWith("pool:")) {
    const [, protocol] = source.split(":");
    return protocol ? `${protocol} pool` : "DEX pool";
  }
  return source.replaceAll("-", " ").replaceAll("_", " ");
}

export function formatDepegConfirmationSources(sources: string): string {
  const parts = sources.includes("+") ? sources.split("+") : sources.split(",");
  return parts.map((part) => labelConfirmationSource(part.trim())).filter(Boolean).join(", ");
}

export function DepegProvenanceBadges({
  pendingReason,
  confirmationSources,
  source,
  reasonLeadingClass = "",
  interactive = true,
}: DepegProvenanceBadgesProps) {
  if (!pendingReason && !confirmationSources && !source) return null;
  const sourceTooltip = source === "live"
    ? "Detected by the live depeg pipeline."
    : "Inserted by historical backfill.";
  if (!interactive) {
    return (
      <>
        {source ? (
          <span
            data-testid="event-source"
            className={cn(reasonLeadingClass, BADGE_CLASS)}
            title={sourceTooltip}
          >
            {source}
          </span>
        ) : null}
        {pendingReason ? (
          <span
            data-testid="event-pending-reason"
            className={cn(source ? "ml-1" : reasonLeadingClass, BADGE_CLASS)}
            title="Reason this incident used the pending-confirmation path."
          >
            {formatDepegPendingReason(pendingReason)}
          </span>
        ) : null}
        {confirmationSources ? (
          <span
            data-testid="event-confirmed-by"
            className={cn(pendingReason || source ? "ml-1" : reasonLeadingClass, BADGE_CLASS)}
            title="Sources that corroborated the pending incident."
          >
            confirmed: {formatDepegConfirmationSources(confirmationSources)}
          </span>
        ) : null}
      </>
    );
  }
  return (
    <TooltipProvider delayDuration={220}>
      {source ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              data-testid="event-source"
              className={cn(reasonLeadingClass, BADGE_CLASS, "pharos-focus-ring cursor-help")}
              aria-label={sourceTooltip}
            >
              {source}
            </span>
          </TooltipTrigger>
          <TooltipContent className="text-2xs">{sourceTooltip}</TooltipContent>
        </Tooltip>
      ) : null}
      {pendingReason ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              data-testid="event-pending-reason"
              className={cn(source ? "ml-1" : reasonLeadingClass, BADGE_CLASS, "pharos-focus-ring cursor-help")}
              aria-label="Reason this incident used the pending-confirmation path."
            >
              {formatDepegPendingReason(pendingReason)}
            </span>
          </TooltipTrigger>
          <TooltipContent className="text-2xs">
            Reason this incident used the pending-confirmation path.
          </TooltipContent>
        </Tooltip>
      ) : null}
      {confirmationSources ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              data-testid="event-confirmed-by"
              className={cn(pendingReason || source ? "ml-1" : reasonLeadingClass, BADGE_CLASS, "pharos-focus-ring cursor-help")}
              aria-label="Sources that corroborated the pending incident."
            >
              confirmed: {formatDepegConfirmationSources(confirmationSources)}
            </span>
          </TooltipTrigger>
          <TooltipContent className="text-2xs">
            Sources that corroborated the pending incident.
          </TooltipContent>
        </Tooltip>
      ) : null}
    </TooltipProvider>
  );
}
