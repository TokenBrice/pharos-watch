"use client";

import { useEffect, useRef } from "react";
import { IntentLink } from "@/components/intent-link";
import { Info } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { HeroPassportItemViewModel } from "@/lib/stablecoin-detail-passport";
import { alignAnchorAfterHydration } from "@/lib/anchor-reveal";
import { FigureLeadText } from "./figure-lead-text";

const ORDERED_KEYS: HeroPassportItemViewModel["key"][] = [
  "mechanism", "redeemability", "minting", "freeze", "record", "chains",
  "jurisdiction", "mica", "genius", "attestor",
];

const PENDING_CATEGORY_LABELS: Record<HeroPassportItemViewModel["key"], HeroPassportItemViewModel["category"]> = {
  mechanism: "Mechanism",
  redeemability: "Redeemability",
  minting: "Minting",
  freeze: "Freeze",
  record: "Record",
  chains: "Chains",
  jurisdiction: "Jurisdiction",
  mica: "MiCA",
  genius: "GENIUS",
  attestor: "Attestor",
};

/**
 * Desktop cell width by cell count. Every fact shares one row while the strip
 * gives each 8.5rem; past that the cells wrap into two rows as even as
 * possible (4 + 3, 4 + 4, 5 + 4), never an orphan stretched across the card.
 * Six cells always fit one row at lg and up.
 */
const DESKTOP_CELL_BASIS: Record<number, string> = {
  7: "lg:basis-1/4 lg:@[59.5rem]:basis-0",
  8: "lg:basis-1/4 lg:@[68rem]:basis-0",
  9: "lg:basis-1/5 lg:@[76.5rem]:basis-0",
};

function PassportItemValue({ item, valueClassName }: { item: HeroPassportItemViewModel; valueClassName: string }) {
  const toneClass = item.valueClass ?? "text-foreground";
  const valueNode = (
    <span className={`${valueClassName} underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 group-hover:decoration-solid group-hover:decoration-current ${toneClass}`}><FigureLeadText text={item.value} /></span>
  );
  if (!item.tooltipLines) return valueNode;
  return (
    <span className="inline-flex items-center gap-1">
      {valueNode}
      <Info className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}

/** Hover detail for items carrying an authority stack (jurisdiction). */
function withPassportTooltip(item: HeroPassportItemViewModel, trigger: React.ReactElement) {
  if (!item.tooltipLines) return trigger;
  return (
    <Tooltip key={item.key}>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="bottom" className="text-left">
        {item.tooltipLines.map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Dossier "passport": the verification facts (mechanism, attestor,
 * jurisdiction, redeemability, minting, freeze powers, chain count) rendered
 * as identity-document fields docked at the bottom of the hero card — the
 * field name in small letters above, the entry in mono all-caps below. Each
 * field links to the section that proves it. Dotted underlines keep these
 * links discoverable without hover.
 * Values come from a bounded authored vocabulary — never CSS-truncated.
 */
function PassportLink({
  item,
  className,
  valueClassName,
  onJump,
}: {
  item: HeroPassportItemViewModel;
  className: string;
  valueClassName: string;
  onJump: (sectionId: string) => void;
}) {
  const isHashJump = item.href.startsWith("#");
  return withPassportTooltip(
    item,
    <IntentLink
      key={item.key}
      href={item.href}
      aria-label={item.ariaLabel}
      onClick={
        isHashJump
          ? (event) => {
              event.preventDefault();
              onJump(item.href.slice(1));
            }
          : undefined
      }
      className={className}
    >
      <span className="pharos-label leading-tight">{item.category}</span>
      <span className="flex lg:mt-0.5"><PassportItemValue item={item} valueClassName={valueClassName} /></span>
    </IntentLink>,
  );
}

export function HeroPassportStrip({
  items,
  pendingKeys = [],
  compactDesktop = false,
}: {
  items: HeroPassportItemViewModel[];
  /** Facts whose read is in flight: each keeps its slot, so nothing reflows when it lands. */
  pendingKeys?: readonly HeroPassportItemViewModel["key"][];
  compactDesktop?: boolean;
}) {
  const stopScrollSyncRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => stopScrollSyncRef.current?.(),
    [],
  );

  // A fact still being read owns its slot before the read settles. An empty
  // slot makes no evidence claim and never links to an unavailable section; a
  // fact that never resolves (no depeg record for a NAV token) has no slot.
  const resolvedByKey = new Map(items.map((item) => [item.key, item]));
  const slots = ORDERED_KEYS
    .filter((key) => resolvedByKey.has(key) || pendingKeys.includes(key))
    .map((key) => ({ key, item: resolvedByKey.get(key) }));
  if (slots.length < 3) return null;

  // Keep the click's CSS-controlled smooth jump, then use the shared bounded
  // correction lifecycle so reader input always takes over navigation.
  function jumpToSection(sectionId: string) {
    stopScrollSyncRef.current?.();
    window.history.pushState(null, "", `#${sectionId}`);
    stopScrollSyncRef.current = alignAnchorAfterHydration(sectionId, false, { focus: true });
  }

  // The compact desktop grid omits the mechanism; only the scrolling row lists it.
  const desktopSlots = slots.filter(({ key }) => key !== "mechanism");
  const desktopCellBasis = DESKTOP_CELL_BASIS[desktopSlots.length] ?? "lg:basis-0";

  return (
    <TooltipProvider>
      {/* Docked last in the card, the strip clips to the card's bottom corners. */}
      <div
        className={
          compactDesktop
            ? "relative overflow-hidden border-t border-border/40 px-4 py-2.5 last:rounded-b-xl sm:px-5 lg:px-0 lg:py-0"
            : "relative overflow-hidden border-t border-border/30 px-4 py-2.5 last:rounded-b-xl sm:px-5"
        }
        role="group"
        aria-label="Verification passport"
      >
        {/* Scroll affordance for the mobile row; from lg the facts wrap. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l from-card to-transparent lg:hidden"
        />
        {/* One entry per fact at every width: a scrolling row below lg, then a
            grid that wraps instead of scrolling. Grid cells draw right/bottom
            hairlines and the wrapper clips the outer ones, so a short last row
            never shows a stray rule. */}
        <div
          className={`scrollbar-none @container snap-x overflow-x-auto ${
            compactDesktop ? "lg:overflow-hidden" : "lg:overflow-visible"
          }`}
        >
          <div
            className={`flex min-h-11 items-start gap-x-6 gap-y-1.5 lg:flex-wrap ${
              compactDesktop ? "lg:-mb-px lg:-mr-px lg:min-h-0 lg:items-stretch lg:gap-0" : "lg:gap-x-4"
            }`}
          >
            {slots.map(({ key, item }) => {
              if (!item) {
                return compactDesktop ? (
                  <span
                    key={key}
                    aria-hidden="true"
                    data-passport-reserve={key}
                    className={`hidden min-h-[4.5rem] grow flex-col justify-center border-b border-r border-border/40 px-4 py-3 lg:flex ${desktopCellBasis}`}
                  >
                    <span className="pharos-label leading-tight">{PENDING_CATEGORY_LABELS[key]}</span>
                    <span className="mt-1.5 block h-3.5 w-20 animate-pulse rounded-sm bg-muted motion-reduce:animate-none" />
                  </span>
                ) : null;
              }
              const desktopClass = !compactDesktop
                ? "lg:min-h-0"
                : key === "mechanism"
                  ? "lg:hidden"
                  : `lg:min-h-[4.5rem] lg:shrink lg:grow lg:rounded-none lg:border-b lg:border-r lg:border-border/40 lg:px-4 lg:py-3 lg:hover:bg-muted/30 ${desktopCellBasis}`;
              return (
                <PassportLink
                  key={key}
                  item={item}
                  onJump={jumpToSection}
                  className={`pharos-focus-ring group flex min-h-11 shrink-0 snap-start flex-col justify-center rounded-sm ${desktopClass}`}
                  valueClassName={`whitespace-nowrap text-xs font-semibold leading-snug ${compactDesktop ? "lg:whitespace-normal lg:break-words" : ""}`}
                />
              );
            })}
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
