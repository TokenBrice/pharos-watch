"use client";

import Link from "next/link";
import { AlertCircle, AlertTriangle, RefreshCw, WifiOff, Database, type LucideIcon } from "lucide-react";
import { isDatasetNotPopulatedError } from "@/lib/api";
import { NOTICE_TONE_COLORS } from "@shared/lib/classification";

interface QueryErrorNoticeProps {
  error: unknown | null | undefined;
  hasData?: boolean;
  onRetry?: () => void;
}

function getErrorDetail(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const message = error.message.trim();
  if (!message) return null;
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) return null;
  if (/^http \d+/i.test(message)) return null;
  return message.length <= 140 ? message : null;
}

const NOTICE_ICONS: Record<"unavailable" | "network" | "error", LucideIcon> = {
  unavailable: Database,
  network: WifiOff,
  error: AlertCircle,
};

export function QueryErrorNotice({ error, hasData = false, onRetry }: QueryErrorNoticeProps) {
  // A failed refresh over retained data is operator signal; age-based staleness is the health banner's job.
  if (!error || hasData) return null;

  const isUnavailable = isDatasetNotPopulatedError(error);
  const isNetworkFetchError =
    error instanceof TypeError &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(error.message);

  const type = isUnavailable ? "unavailable" : isNetworkFetchError ? "network" : "error";
  const Icon = NOTICE_ICONS[type];
  const { title, message, tone, iconBg } = NOTICE_TONE_COLORS[type];
  const detail = type === "error" ? getErrorDetail(error) : NOTICE_TONE_COLORS[type].detail;

  return (
    <div
      data-nosnippet=""
      role="status"
      aria-live="polite"
      className={`rounded-xl border px-4 py-3 ${tone}`}
    >
      <div className="flex items-start gap-3">
        <div className={`shrink-0 rounded-full ${iconBg} p-1.5`}>
          <Icon className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium">{title}</p>
          <p className="mt-1 text-sm opacity-90">{message}</p>
          {detail ? <p className="mt-1 text-xs opacity-80">{detail}</p> : null}
          <div className="mt-2.5 flex flex-wrap items-center gap-3">
            {onRetry ? (
              <button
                type="button"
                onClick={onRetry}
                className="pharos-focus-ring inline-flex items-center gap-1.5 rounded-md border border-current/20 px-2.5 py-1 text-xs font-medium transition-colors hover:bg-white/10 dark:hover:bg-black/10"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </button>
            ) : null}
            <Link
              href="/status/"
              prefetch={false}
              className="pharos-focus-ring rounded-sm text-xs underline underline-offset-2 opacity-85 hover:opacity-100"
            >
              Full breakdown on the status page
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

interface QueryStateNoticeProps {
  /** Reader-facing dataset name, e.g. "DEX liquidity data". */
  label: string;
  onRetry?: () => void;
  compact?: boolean;
}

/**
 * Inline, label-driven unavailable notice for a module whose query failed with
 * no data to show. A failed refresh over retained data is operator signal
 * (Telegram, /status), not a reader notice, so callers render this only when
 * there is nothing else to show; `QueryErrorNotice` is the error-driven page notice.
 */
export function QueryStateNotice({ label, onRetry, compact = false }: QueryStateNoticeProps): React.JSX.Element {
  const message = `${label} is temporarily unavailable. No status claim is being made.`;
  const tone = NOTICE_TONE_COLORS.unavailable;

  return (
    <div
      data-nosnippet=""
      role="alert"
      aria-live="polite"
      className={`flex items-start gap-2 rounded-md border ${tone.tone} ${
        compact ? "px-2.5 py-2 text-xs" : "px-3 py-2.5 text-sm"
      }`}
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="pharos-focus-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-sm px-2 font-medium hover:text-foreground"
          aria-label={`Retry ${label.toLowerCase()}`}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span className={compact ? "sr-only" : undefined}>Retry</span>
        </button>
      ) : null}
    </div>
  );
}
