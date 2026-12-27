"use client";

import { useState, useCallback, useRef, useEffect, useId } from "react";
import { ArrowUpRight, Check, Code2, Copy, Download, ImageIcon, Link, Loader2, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { copyText } from "@/lib/clipboard";
import { triggerBlobDownload } from "@/lib/exports/download";
import { RequestSequence, isRequestCancellation, requestBlob } from "@/lib/request";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { PUBLIC_API_HOST } from "@shared/lib/public-api-contract";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { dossierOgFallbackPath } from "@shared/lib/social-preview-asset";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { SocialScorecardCreated } from "@shared/types/social-scorecard";
import { trackEvent } from "@/lib/analytics";
import { postWithSiteSession } from "@/lib/site-session-request";

type Status = "idle" | "loading" | "copied" | "error";

interface ShareButtonProps {
  label?: string;
  compactAtDesktop?: boolean;
  stablecoinId?: string;
  coinSymbol?: string;
  /** False when the subject has no published grade to date, such as a not-rated coin. */
  datedScorecard?: boolean;
  depegBriefingUrl?: string;
}

async function fetchOgBlob(signal: AbortSignal, stablecoinId?: string): Promise<Blob> {
  const image = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
  if (!image) throw new Error("Page preview is unavailable");
  const preview = new URL(image, SITE_ORIGIN);
  const fallback = stablecoinId && dossierOgFallbackPath(preview, stablecoinId);
  if (fallback) return requestBlob(fallback, { signal, timeoutMs: 15_000 });
  if (preview.origin !== SITE_ORIGIN || !preview.pathname.startsWith("/og/v2/")
    || !preview.pathname.endsWith(".png") || preview.search || preview.hash) {
    throw new Error("Page preview identity is invalid");
  }
  return requestBlob(preview.pathname, { signal, timeoutMs: 15_000 });
}

async function createDatedScorecard(stablecoinId: string, signal: AbortSignal): Promise<SocialScorecardCreated> {
  const { SocialScorecardCreatedSchema } = await import("@shared/types/social-scorecard");
  return postWithSiteSession("/_site-data/scorecard", { stablecoinId }, {
    signal, timeoutMs: 20_000, schema: SocialScorecardCreatedSchema,
  });
}

const PRIVATE_SHARE_QUERY_PARAMS = new Set(["holdings", "answers"]);

function buildShareableLinkUrl(): string {
  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
  const shareUrl = new URL(canonical || window.location.pathname, SITE_ORIGIN);
  const params = new URLSearchParams(window.location.search);
  for (const key of PRIVATE_SHARE_QUERY_PARAMS) {
    params.delete(key);
  }
  const search = params.toString();
  shareUrl.search = search ? `?${search}` : "";
  shareUrl.hash = "";
  return shareUrl.toString();
}

interface LiveBadgeSnippetOptions {
  style?: "flat" | "card";
  theme?: "dark" | "light";
}

function buildLiveBadge(
  stablecoinId: string,
  symbol: string,
  format: "Markdown" | "HTML",
  options: LiveBadgeSnippetOptions = {},
): string {
  const query = new URLSearchParams();
  if (options.style === "card") query.set("style", "card");
  if (options.theme === "light") query.set("theme", "light");
  const search = query.toString();
  const baseUrl = `${PUBLIC_API_HOST}${API_PATHS.safetyBadge(stablecoinId)}`;
  const badgeUrl = search ? `${baseUrl}?${search}` : baseUrl;
  const pageUrl = `${SITE_ORIGIN}${buildStablecoinUrl(stablecoinId)}`;
  const alt = `${symbol} Safety Score on Pharos`;
  if (format === "HTML") {
    const htmlAlt = alt.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const htmlSrc = badgeUrl.replaceAll("&", "&amp;");
    return `<a href="${pageUrl}"><img src="${htmlSrc}" alt="${htmlAlt}" /></a>`;
  }
  return `[![${alt.replace(/[\\\[\]]/g, "\\$&")}](${badgeUrl})](${pageUrl})`;
}

export function EmbedBadgeButton({
  stablecoinId,
  coinSymbol,
  triggerClassName,
}: {
  stablecoinId: string;
  coinSymbol: string;
  triggerClassName?: string;
}) {
  const titleId = useId();
  const [style, setStyle] = useState<"flat" | "card">("flat");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [feedback, setFeedback] = useState<{ format: "markdown" | "html"; ok: boolean } | null>(null);
  const copyAttempt = useRef(0);
  const pendingCopies = useRef(0);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(null);

  useEffect(
    () => () => {
      copyAttempt.current++;
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const snippets = {
    markdown: buildLiveBadge(stablecoinId, coinSymbol, "Markdown", { style, theme }),
    html: buildLiveBadge(stablecoinId, coinSymbol, "HTML", { style, theme }),
  };
  const copiedFormat = feedback?.ok ? (feedback.format === "markdown" ? "Markdown" : "HTML") : null;
  const manualSnippet = feedback && !feedback.ok ? snippets[feedback.format] : null;

  function resetFeedback() {
    copyAttempt.current++;
    if (resetTimer.current) clearTimeout(resetTimer.current);
    setFeedback(null);
  }

  async function handleCopy(format: keyof typeof snippets) {
    resetFeedback();
    const attempt = copyAttempt.current;
    pendingCopies.current++;
    const result = await copyText(snippets[format]).finally(() => { pendingCopies.current--; });
    if (attempt !== copyAttempt.current) return;
    trackEvent("social_share", {
      action: "copy_badge",
      outcome: result.ok ? "success" : "error",
      surface: "stablecoin",
    });
    setFeedback({ format, ok: result.ok });
    if (result.ok) resetTimer.current = setTimeout(() => setFeedback(null), 2000);
  }

  return (
    <Popover onOpenChange={(open) => { if (!open) resetFeedback(); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "pharos-focus-ring inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 text-sm font-medium text-foreground/85 transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:min-h-9 lg:rounded-md",
            triggerClassName,
          )}
          aria-label={`Embed live ${coinSymbol} Safety Score badge`}
        >
          <Code2 className="size-4 shrink-0" aria-hidden="true" />
          <span>Embed badge</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={titleId}
        align="end"
        className="w-80 space-y-3 p-3.5"
        onFocusOutside={(event) => {
          // The clipboard fallback focuses a temporary textarea on document.body.
          if (pendingCopies.current && event.target instanceof HTMLTextAreaElement) event.preventDefault();
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="space-y-0.5">
            <p id={titleId} className="text-sm font-semibold text-foreground">Live {coinSymbol} Safety Score badge</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Keyless SVG badge for READMEs and docs. Shows Unavailable if held or stale.
            </p>
          </div>
          <a
            href="/api/#badges"
            className="pharos-focus-ring inline-flex shrink-0 items-center gap-0.5 rounded-sm text-xs font-medium text-brand-accent-text underline-offset-2 hover:underline"
          >
            API
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </a>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label="Badge style" className="inline-flex items-center gap-1">
            {(["flat", "card"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={style === option}
                onClick={() => {
                  if (style !== option) resetFeedback();
                  setStyle(option);
                }}
                className={cn(
                  "pharos-focus-ring rounded-md border px-2 py-1 text-xs font-medium capitalize transition-colors",
                  style === option
                    ? "border-border bg-muted text-foreground"
                    : "border-border/60 bg-background text-muted-foreground hover:border-border hover:text-foreground",
                )}
              >
                {option}
              </button>
            ))}
          </div>
          <div role="group" aria-label="Badge theme" className="inline-flex items-center gap-1">
            {(["dark", "light"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={theme === option}
                onClick={() => {
                  if (theme !== option) resetFeedback();
                  setTheme(option);
                }}
                className={cn(
                  "pharos-focus-ring rounded-md border px-2 py-1 text-xs font-medium capitalize transition-colors",
                  theme === option
                    ? "border-border bg-muted text-foreground"
                    : "border-border/60 bg-background text-muted-foreground hover:border-border hover:text-foreground",
                )}
              >
                {option}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="pharos-label">Markdown</span>
              <button
                type="button"
                onClick={() => void handleCopy("markdown")}
                aria-label={`Copy ${coinSymbol} badge Markdown`}
                className="pharos-focus-ring inline-flex items-center gap-1 rounded-md border border-border/60 bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-muted/60"
              >
                {copiedFormat === "Markdown" ? (
                  <Check className="size-3.5 text-state-positive" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                <span>{copiedFormat === "Markdown" ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <pre className="overflow-x-auto rounded-md border border-border/60 bg-muted/40 p-2 font-mono text-2xs leading-relaxed text-foreground">
              <code>{snippets.markdown}</code>
            </pre>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="pharos-label">HTML</span>
              <button
                type="button"
                onClick={() => void handleCopy("html")}
                aria-label={`Copy ${coinSymbol} badge HTML`}
                className="pharos-focus-ring inline-flex items-center gap-1 rounded-md border border-border/60 bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-muted/60"
              >
                {copiedFormat === "HTML" ? (
                  <Check className="size-3.5 text-state-positive" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                <span>{copiedFormat === "HTML" ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <pre className="overflow-x-auto rounded-md border border-border/60 bg-muted/40 p-2 font-mono text-2xs leading-relaxed text-foreground">
              <code>{snippets.html}</code>
            </pre>
          </div>
        </div>

        <span role="status" aria-live="polite" className="sr-only">
          {copiedFormat ? `Copied ${coinSymbol} badge ${copiedFormat}.` : ""}
        </span>

        {manualSnippet ? (
          <label className="block text-xs text-muted-foreground">
            Clipboard access is blocked. Copy manually:
            <input
              readOnly
              aria-label="Live badge snippet"
              value={manualSnippet}
              onFocus={(event) => event.currentTarget.select()}
              className="pharos-focus-ring mt-1 w-full rounded-md border bg-background px-2 py-1 font-mono text-xs text-foreground"
            />
          </label>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

export function ShareButton({ stablecoinId, coinSymbol, label = "Share", compactAtDesktop = false, datedScorecard = true, depegBriefingUrl }: ShareButtonProps) {
  const [status, setStatus] = useState<Status>("idle");
  const [datedShare, setDatedShare] = useState<SocialScorecardCreated | null>(null);
  const [manualCopyUrl, setManualCopyUrl] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const surface = stablecoinId === "safety-scores" ? "safety-scores" : stablecoinId ? "stablecoin" : "route";
  const badgeSymbol = stablecoinId && datedScorecard ? coinSymbol : undefined;
  const [canCopyImage] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof ClipboardItem !== "undefined" &&
      typeof navigator?.clipboard?.write === "function",
  );

  const resetTimer = useRef<ReturnType<typeof setTimeout>>(null);
  const requestSequence = useRef(new RequestSequence());

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
      requestSequence.current.cancel();
    },
    [],
  );

  const resetStatus = useCallback(() => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setStatus("idle"), 2000);
  }, []);

  const copyLink = useCallback(async () => {
    const url = buildShareableLinkUrl();
    try {
      const result = await requestSequence.current.run(() => copyText(url));
      setManualCopyUrl(result.ok ? null : url);
      setErrorMessage(result.ok ? null : "Clipboard access is blocked. Copy the link manually.");
      setStatus(result.ok ? "copied" : "error");
      trackEvent("social_share", { action: "copy_link", outcome: result.ok ? "success" : "error", surface });
      resetStatus();
    } catch (error) {
      if (isRequestCancellation(error)) return;
      setStatus("error");
      setErrorMessage("Could not copy the link.");
      trackEvent("social_share", { action: "copy_link", outcome: "error", surface });
      resetStatus();
    }
  }, [resetStatus, surface]);

  const copyBadge = useCallback(async (format: "Markdown" | "HTML") => {
    if (!stablecoinId || !badgeSymbol) return;
    const snippet = buildLiveBadge(stablecoinId, badgeSymbol, format);
    try {
      const result = await requestSequence.current.run(() => copyText(snippet));
      setManualCopyUrl(result.ok ? null : snippet);
      setErrorMessage(result.ok ? null : `Clipboard access is blocked. Copy the badge ${format} manually.`);
      setStatus(result.ok ? "copied" : "error");
      trackEvent("social_share", { action: "copy_badge", outcome: result.ok ? "success" : "error", surface });
      resetStatus();
    } catch (error) {
      if (isRequestCancellation(error)) return;
      setStatus("error");
      setErrorMessage(`Could not copy the badge ${format}.`);
      trackEvent("social_share", { action: "copy_badge", outcome: "error", surface });
      resetStatus();
    }
  }, [badgeSymbol, resetStatus, stablecoinId, surface]);

  const shareDatedScorecard = useCallback(async () => {
    if (!stablecoinId) return;
    clearTimeout(resetTimer.current ?? undefined);
    setStatus("loading");
    setErrorMessage(null);
    setManualCopyUrl(null);
    setDatedShare(null);
    try {
      await requestSequence.current.run(async (signal) => {
        const snapshot = await createDatedScorecard(stablecoinId, signal);
        signal.throwIfAborted();
        const url = new URL(snapshot.url);
        const imageUrl = new URL(snapshot.imageUrl);
        if (url.origin !== SITE_ORIGIN || imageUrl.origin !== SITE_ORIGIN
          || !/^\/share\/scorecard\/[a-f0-9]{64}\/$/.test(url.pathname)
          || imageUrl.pathname !== `${url.pathname.slice(0, -1)}.png`
          || url.search || url.hash || imageUrl.search || imageUrl.hash
          || url.username || url.password || imageUrl.username || imageUrl.password) {
          throw new Error("Invalid retained scorecard response");
        }
        const result = await copyText(snapshot.url);
        signal.throwIfAborted();
        setDatedShare(snapshot);
        setManualCopyUrl(result.ok ? null : snapshot.url);
        setErrorMessage(result.ok ? null : "Scorecard created. Clipboard access is blocked; copy the link manually.");
        setStatus(result.ok ? "copied" : "error");
        trackEvent("social_share", { action: "dated_scorecard", outcome: result.ok ? "success" : "error", surface });
      });
    } catch (error) {
      if (isRequestCancellation(error)) return;
      setStatus("error");
      setErrorMessage("Could not create a dated scorecard. Published data may be unavailable; try again later.");
      trackEvent("social_share", { action: "dated_scorecard", outcome: "error", surface });
    }
    resetStatus();
  }, [stablecoinId, resetStatus, surface]);

  const cancelRequest = useCallback(() => {
    requestSequence.current.cancel();
    setStatus("idle");
  }, []);

  const copyImage = useCallback(async () => {
    clearTimeout(resetTimer.current ?? undefined);
    setStatus("loading");
    setErrorMessage(null);
    try {
      await requestSequence.current.run(async (signal) => {
        // WebKit requires the clipboard write to start in the selection gesture;
        // the ClipboardItem resolves the abortable image fetch afterward.
        const blob = fetchOgBlob(signal, stablecoinId);
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      });
      setStatus("copied");
      trackEvent("social_share", { action: "copy_image", outcome: "success", surface });
    } catch (err) {
      if (isRequestCancellation(err)) return;
      console.warn("[share] image copy failed:", err instanceof Error ? err.message : String(err));
      setStatus("error");
      setErrorMessage("Could not copy the image. Try downloading the PNG.");
      trackEvent("social_share", { action: "copy_image", outcome: "error", surface });
    }
    resetStatus();
  }, [resetStatus, stablecoinId, surface]);

  const downloadPng = useCallback(async () => {
    clearTimeout(resetTimer.current ?? undefined);
    setStatus("loading");
    setErrorMessage(null);
    try {
      const blob = await requestSequence.current.run((signal) => fetchOgBlob(signal, stablecoinId));
      triggerBlobDownload(blob, `pharos-${stablecoinId ?? "preview"}.png`);
      setStatus("idle");
      trackEvent("social_share", { action: "download_png", outcome: "success", surface });
    } catch (err) {
      if (isRequestCancellation(err)) return;
      console.warn("[share] download failed:", err instanceof Error ? err.message : String(err));
      setStatus("error");
      setErrorMessage("Could not download the PNG. Try again later.");
      trackEvent("social_share", { action: "download_png", outcome: "error", surface });
      resetStatus();
    }
  }, [stablecoinId, resetStatus, surface]);

  const triggerIcon =
    status === "loading" ? <Loader2 className="animate-spin" /> : status === "copied" ? <Check /> : <Share2 />;

  const triggerLabel = status === "copied" ? "Copied!" : status === "error" ? "Failed" : label;

  return (
    <div className="relative inline-flex flex-col items-end gap-2">
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          disabled={status === "loading"}
          aria-busy={status === "loading"}
          aria-label={triggerLabel}
          className={cn(
            "min-h-11 rounded-full px-4 lg:min-h-9 lg:rounded-md",
            compactAtDesktop && "lg:size-8 lg:min-h-0 lg:px-0",
          )}
        >
          {triggerIcon}
          <span className={compactAtDesktop ? "lg:sr-only" : undefined}>{triggerLabel}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={copyLink}>
          <Link />
          Copy link
        </DropdownMenuItem>
        {stablecoinId && datedScorecard && (
          <DropdownMenuItem onSelect={shareDatedScorecard}>
            <Share2 />
            Share dated scorecard
          </DropdownMenuItem>
        )}
        {badgeSymbol && (
          <>
            <DropdownMenuItem onSelect={() => void copyBadge("Markdown")}>
              <Code2 />
              Copy live badge (Markdown)
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyBadge("HTML")}>
              <Code2 />
              Copy live badge (HTML)
            </DropdownMenuItem>
          </>
        )}
        {depegBriefingUrl && (
          <DropdownMenuItem asChild>
            <a href={depegBriefingUrl} target="_blank" rel="noopener noreferrer"><ImageIcon />Open dated depeg briefing</a>
          </DropdownMenuItem>
        )}
        {canCopyImage && (
          <DropdownMenuItem onSelect={copyImage}>
            <ImageIcon />
            Copy as image
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={downloadPng}>
          <Download />
          Download PNG
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
      {status === "loading" && <Button variant="ghost" size="sm" onClick={cancelRequest}>Cancel sharing</Button>}
      {errorMessage && <p role="alert" className="max-w-xs text-xs text-destructive">{errorMessage}</p>}
      {manualCopyUrl && (
        <label className="block max-w-xs text-xs text-muted-foreground">
          Copy this link manually
          <input readOnly aria-label="Share link" value={manualCopyUrl} onFocus={(event) => event.currentTarget.select()} className="pharos-focus-ring mt-1 w-full rounded-md border bg-background px-2 py-1 font-mono text-xs" />
        </label>
      )}
      {datedShare && (
        <div role="status" className="flex gap-3 text-xs">
          <a href={datedShare.url} className="underline">Open dated scorecard</a>
          <a href={datedShare.imageUrl} download className="underline">Download dated PNG</a>
        </div>
      )}
    </div>
  );
}
