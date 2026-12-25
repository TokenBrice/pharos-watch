import type { DetailsHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface DisclosureChevronProps {
  className?: string;
}

/**
 * Shared rotating chevron for native `<details>` disclosures. The glyph
 * and styling live in `.pharos-disclosure-chevron` (a CSS mask, like
 * `.pharos-source-list`): list pages repeat it per row, so utilities or a client
 * icon would inflate the RSC flight each time.
 */
export function DisclosureChevron({ className }: DisclosureChevronProps) {
  return <span aria-hidden="true" className={cn("pharos-disclosure-chevron", className)} />;
}

export const DISCLOSURE_SUMMARY_RESET_CLASS =
  "pharos-focus-ring pharos-disclosure-summary";

export interface DisclosurePanelProps extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, "children"> {
  /** Content rendered inside the clickable `<summary>` row. */
  summary: ReactNode;
  /** Surface framing: `inset` (`rounded-lg`, inside a card), `band` (muted tinted inset), `outline` (hairline row, used by FAQ lists), or `plain` (inline). */
  variant?: "inset" | "band" | "outline" | "plain";
  /** Chevron placement relative to the summary content (`none` when summary renders its own indicator). */
  chevronPosition?: "end" | "start" | "none";
  /** Optional `aria-label` on `<summary>`. */
  summaryAriaLabel?: string;
  /** Optional class override on `<summary>`. */
  summaryClassName?: string;
  /** Optional class override on the expanded content container. */
  contentClassName?: string;
  /** Optional class override on the chevron icon. */
  chevronClassName?: string;
  /** Set `false` to render `children` directly without an extra wrapper `<div>`. */
  wrapContent?: boolean;
  children: ReactNode;
}

const FRAME_VARIANT_CLASS: Record<NonNullable<DisclosurePanelProps["variant"]>, string> = {
  inset: "pharos-inset overflow-hidden",
  band: "overflow-hidden rounded-lg border border-border/60 bg-muted/25",
  outline: "rounded-lg border border-border/50",
  plain: "",
};

const SUMMARY_VARIANT_CLASS: Record<NonNullable<DisclosurePanelProps["variant"]>, string> = {
  inset:
    "flex min-h-11 items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm font-medium text-foreground transition-colors hover:bg-muted/35 focus-visible:ring-inset focus-visible:ring-offset-0 sm:min-h-10",
  band:
    "flex min-h-11 items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm font-medium text-foreground transition-colors hover:bg-muted/40 focus-visible:ring-inset focus-visible:ring-offset-0 sm:min-h-10",
  outline: "pharos-disclosure-row",
  plain:
    "inline-flex min-h-11 w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground sm:min-h-8",
};

const CONTENT_VARIANT_CLASS: Record<NonNullable<DisclosurePanelProps["variant"]>, string> = {
  inset: "border-t border-border/50 px-4 py-3.5",
  band: "border-t border-border/50 px-4 py-3.5",
  outline: "px-4 pb-4",
  plain: "mt-2",
};

/**
 * Server-safe native `<details>` disclosure following Pharos's chevron
 * disclosure grammar (`docs/design-language.md`). Keeps hidden content in
 * static HTML for crawlability and find-in-page while eliminating raw browser
 * disclosure triangles and nested `rounded-xl` cards.
 */
export function DisclosurePanel({
  summary,
  variant = "inset",
  chevronPosition = "end",
  summaryAriaLabel,
  className,
  summaryClassName,
  contentClassName,
  chevronClassName,
  wrapContent = true,
  children,
  ...detailsProps
}: DisclosurePanelProps) {
  const chevron = chevronPosition === "none" ? null : (
    <DisclosureChevron
      className={cn(variant === "plain" && "h-3.5 w-3.5", chevronClassName)}
    />
  );

  return (
    <details
      className={cn(FRAME_VARIANT_CLASS[variant], className, "group/disclosure")}
      {...detailsProps}
    >
      <summary
        {...(summaryAriaLabel ? { "aria-label": summaryAriaLabel } : null)}
        className={cn(
          DISCLOSURE_SUMMARY_RESET_CLASS,
          SUMMARY_VARIANT_CLASS[variant],
          summaryClassName,
        )}
      >
        {chevronPosition === "start" ? chevron : null}
        {variant === "plain" || variant === "outline" || chevronPosition === "none" ? (
          summary
        ) : (
          <span className="min-w-0 flex-1">{summary}</span>
        )}
        {chevronPosition === "end" ? chevron : null}
      </summary>
      {wrapContent ? (
        <div className={cn(CONTENT_VARIANT_CLASS[variant], contentClassName)}>
          {children}
        </div>
      ) : (
        children
      )}
    </details>
  );
}
