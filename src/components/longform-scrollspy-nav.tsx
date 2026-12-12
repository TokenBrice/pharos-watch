"use client";

import type { ReactNode, RefObject } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { alignAnchorAfterHydration, revealAnchorId } from "@/lib/anchor-reveal";

interface LongformSection {
  id: string;
  label: string;
  icon?: LucideIcon;
  /**
   * Ids of in-flow markers that re-activate this section after a later
   * section's heading has already passed the activation line. A zone that
   * continues below an interleaved section uses one so the reader is not told
   * they are still in the interleaved one.
   */
  resumeAnchorIds?: readonly string[];
}

interface LongformScrollspyNavProps {
  sections: readonly LongformSection[];
  navAriaLabel: string;
  rightSlot?: ReactNode;
  /** Shares the sticky region and measurement with the section links. */
  summarySlot?: ReactNode;
  /** An earlier menu can use the same jump, including visible rail twins. */
  jumpRef?: RefObject<((id: string) => void) | null>;
  className?: string;
  /** Called whenever the currently-in-view section changes. */
  onActiveChange?: (id: string) => void;
  /**
   * Complete viewport offset, in pixels, for shells with sticky chrome above
   * this navigation. The same value drives sticky positioning, hash
   * alignment, and active-section detection.
   */
  stickyOffsetPx?: number;
  /** Reveal deferred content through the destination before measuring its final position. */
  onBeforeAlign?: (sectionId: string) => void;
  /**
   * `pill-tabs` renders a rounded-full group on the neutral control fill,
   * with an elevated-neutral active pill (no frost) and decorative hairlines
   * on desktop. Omit for the default horizontal sticky banner.
   */
  emphasis?: "pill-tabs";
  /**
   * Fade the right edge of the scrolling pill row at every breakpoint, so a
   * pill cut by the edge reads as "more to scroll" rather than a truncated
   * label. Use when the row cannot fit on desktop.
   */
  edgeFade?: boolean;
  /**
   * Keep `rightSlot` mounted below `sm` for compact sticky controls (such as
   * the methodology Reader/Analyst mode switcher). Defaults to `false` to
   * preserve existing `hidden sm:block` behavior for other consumers.
   */
  showRightSlotOnMobile?: boolean;
}

const SCROLLSPY_OFFSET_VAR = "--pharos-scrollspy-offset";
const JUMP_MENU_MIN_SECTIONS = 10;

function readStickyHeaderBottomPx(): number {
  if (typeof document === "undefined" || typeof window === "undefined") return 60;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue("--sticky-header-bottom").trim();
  if (!raw) return 60;
  const pxMatch = /^([\d.]+)px$/.exec(raw);
  if (pxMatch) return Number(pxMatch[1]);
  const remMatch = /^([\d.]+)rem$/.exec(raw);
  if (remMatch) {
    const rootFontSize = parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
    return Number(remMatch[1]) * rootFontSize;
  }
  return 60;
}

function getRailOffset(railNode: HTMLDivElement, height: number, stickyOffsetPx?: number) {
  // Use the rail's stuck top (`stickyOffsetPx` or computed CSS `top`), never its
  // pre-stick `railRect.top`, which inflates scrollMarginTop when the rail sits
  // beneath a hero or FactStrip.
  const computedTop = parseFloat(window.getComputedStyle(railNode).top);
  const stickyTop =
    stickyOffsetPx ??
    (Number.isFinite(computedTop) && computedTop >= 0
      ? computedTop
      : readStickyHeaderBottomPx());
  return Math.ceil(height + stickyTop + 16);
}

function getHashSectionId() {
  try {
    return decodeURIComponent(window.location.hash.replace(/^#/, ""));
  } catch {
    return "";
  }
}

function scrollToSection(sectionId: string, offset: number) {
  if (!offset) return null;
  const sectionNode = revealAnchorId(sectionId);
  if (!sectionNode) return null;

  const nextTop = window.scrollY + sectionNode.getBoundingClientRect().top - offset;
  window.scrollTo({ top: Math.max(0, nextTop), behavior: "instant" });
  return sectionNode;
}

function centerActivePill(scroller: HTMLElement | null, anchor: HTMLAnchorElement | null) {
  if (!scroller || !anchor) return;

  const scrollerRect = scroller.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();
  const targetLeft =
    scroller.scrollLeft + anchorRect.left - scrollerRect.left - (scroller.clientWidth - anchorRect.width) / 2;
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);

  scroller.scrollTo({
    left: Math.min(maxLeft, Math.max(0, targetLeft)),
    behavior: "auto",
  });
}

function isDocumentBottom() {
  const scrollHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
  return scrollHeight > window.innerHeight && window.scrollY + window.innerHeight >= scrollHeight - 1;
}

export function LongformScrollspyNav({
  sections,
  navAriaLabel,
  rightSlot,
  summarySlot,
  jumpRef,
  className,
  onActiveChange,
  stickyOffsetPx,
  onBeforeAlign,
  emphasis,
  edgeFade = false,
  showRightSlotOnMobile = false,
}: LongformScrollspyNavProps) {
  const [activeId, setActiveId] = useState(sections[0]?.id ?? "");
  const [scrolledLeft, setScrolledLeft] = useState(false);
  const railRef = useRef<HTMLDivElement | null>(null);
  const bannerScrollerRef = useRef<HTMLElement | null>(null);
  const activeAnchorRef = useRef<HTMLAnchorElement | null>(null);
  const pendingScrollSyncRef = useRef<(() => void) | null>(null);
  const offsetRef = useRef(0);
  const activePillSyncedRef = useRef(false);
  const hasSummary = summarySlot != null;
  const effectiveActiveId = sections.some((section) => section.id === activeId) ? activeId : (sections[0]?.id ?? "");
  // Each entry is `id` or `id>resume1,resume2`, so the detection effect
  // re-runs when either the sections or their resume markers change.
  const sectionSignature = sections
    .map((section) => (section.resumeAnchorIds?.length ? `${section.id}>${section.resumeAnchorIds.join(",")}` : section.id))
    .join("|");

  useEffect(() => {
    onActiveChange?.(effectiveActiveId);
  }, [effectiveActiveId, onActiveChange]);

  // Track horizontal pill-row scroll so the left-edge fade only appears once
  // pills have scrolled past the leading edge (`scrollLeft > 4`).
  useEffect(() => {
    const scroller = bannerScrollerRef.current;
    if (!scroller) return;

    const syncScrollEdge = () => {
      const next = scroller.scrollLeft > 4;
      setScrolledLeft((current) => (current === next ? current : next));
    };

    syncScrollEdge();
    scroller.addEventListener("scroll", syncScrollEdge, { passive: true });
    const observer = new ResizeObserver(syncScrollEdge);
    observer.observe(scroller);

    return () => {
      scroller.removeEventListener("scroll", syncScrollEdge);
      observer.disconnect();
    };
  }, [sectionSignature]);

  // Keep the lit pill visible inside the horizontally-scrolling banner row
  // (it can sit off the right edge on narrow viewports). Skip the first run so
  // hydration doesn't hijack the page's initial scroll position.
  useEffect(() => {
    if (!activePillSyncedRef.current) {
      activePillSyncedRef.current = true;
      return;
    }
    const scroller = bannerScrollerRef.current;
    centerActivePill(scroller, activeAnchorRef.current);
    if (scroller) {
      const next = scroller.scrollLeft > 4;
      setScrolledLeft((current) => (current === next ? current : next));
    }
  }, [effectiveActiveId]);

  useEffect(() => {
    const railNode = railRef.current;
    const sectionEntries = sectionSignature.length > 0 ? sectionSignature.split("|") : [];
    // Anchors in document order, each mapped to the section it activates: a
    // section's own heading, then any resume markers that return the reader
    // to it after an interleaved section.
    const anchors = sectionEntries
      .flatMap((entry) => {
        const [sectionId, resumeList] = entry.split(">");
        const ids = [sectionId, ...(resumeList ? resumeList.split(",") : [])];
        return ids.map((anchorId) => ({ sectionId, node: document.getElementById(anchorId) }));
      })
      .filter((anchor): anchor is { sectionId: string; node: HTMLElement } => anchor.node !== null)
      .sort((a, b) => a.node.getBoundingClientRect().top - b.node.getBoundingClientRect().top);
    const sectionNodes = anchors.map((anchor) => anchor.node);

    if (!railNode || sectionNodes.length === 0) return;

    const applyScrollMargins = () => {
      // A hidden instance has a zero-size bounding box. Leave scroll
      // margins to the visible navigation.
      const railRect = railNode.getBoundingClientRect();
      if (railRect.width === 0 && railRect.height === 0) {
        offsetRef.current = 0;
        return;
      }

      const offset = getRailOffset(railNode, railRect.height, stickyOffsetPx);
      offsetRef.current = offset;
      // Native fragment jumps and scrollIntoView already include the page's
      // scroll padding. window.scrollTo and scrollspy need the full offset.
      const padding = parseFloat(window.getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      const scrollMarginTop = `${Math.max(0, offset - padding)}px`;
      if (hasSummary) document.documentElement.style.setProperty(SCROLLSPY_OFFSET_VAR, scrollMarginTop);
      for (const node of sectionNodes) {
        node.style.scrollMarginTop = scrollMarginTop;
      }
    };

    // Active-section detection by scroll position rather than an
    // IntersectionObserver band. The active section is the last one whose
    // heading has scrolled up to (or past) the line just below the sticky
    // nav. Unlike a narrow observer band — which goes empty between the thin
    // heading strips and freezes the highlight on a stale section — this
    // always resolves to the section currently under the reader.
    let scrollFrame = 0;
    const computeActiveSection = () => {
      if (!offsetRef.current) return; // hidden instance
      let nextActive = anchors[0];
      if (window.scrollY <= 0) {
        nextActive = anchors[0];
      } else if (isDocumentBottom()) {
        nextActive = anchors[anchors.length - 1];
      } else {
        const activationLine = offsetRef.current + 8;
        for (const anchor of anchors) {
          if (anchor.node.getBoundingClientRect().top <= activationLine) {
            nextActive = anchor;
          }
        }
      }
      if (nextActive) setActiveId(nextActive.sectionId);
    };

    applyScrollMargins();
    computeActiveSection();

    // Recompute on layout changes, not just scroll: this page lazy-mounts
    // charts whose late render shifts section offsets, and hash jumps can land
    // the reader mid-page before that settles. Observing the document body
    // keeps the lit pill correct without waiting for the next scroll event.
    const resizeObserver = new ResizeObserver(() => {
      applyScrollMargins();
      computeActiveSection();
    });
    resizeObserver.observe(railNode);
    if (document.body) resizeObserver.observe(document.body);
    window.addEventListener("resize", applyScrollMargins);

    const handleScroll = () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        computeActiveSection();
      });
    };

    window.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      window.removeEventListener("scroll", handleScroll);
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      resizeObserver.disconnect();
      window.removeEventListener("resize", applyScrollMargins);
      if (hasSummary) document.documentElement.style.removeProperty(SCROLLSPY_OFFSET_VAR);
      for (const node of sectionNodes) {
        node.style.scrollMarginTop = "";
      }
    };
  }, [sectionSignature, stickyOffsetPx, hasSummary]);

  // The initial jump lives for the navigation's lifetime, independently of
  // the section observer. Optional zones may appear before the first frame
  // or during settling. A cancelled jump must never restart on those changes.
  const alignInitial = useEffectEvent((id: string) => {
    const section = sections.find((item) => item.id === id || item.resumeAnchorIds?.includes(id));
    if (!section || !railRef.current) return null;
    onBeforeAlign?.(id);
    return scrollToSection(id, offsetRef.current);
  });

  useEffect(() => {
    const id = getHashSectionId();
    if (id) {
      pendingScrollSyncRef.current = alignAnchorAfterHydration(id, true, { align: () => alignInitial(id) });
    }
    return () => pendingScrollSyncRef.current?.();
  }, []);

  const jumpToSection = useCallback((id: string) => {
    pendingScrollSyncRef.current?.();
    window.history.pushState(null, "", `#${id}`);
    pendingScrollSyncRef.current = alignAnchorAfterHydration(id, false, {
      beforeAlign: () => onBeforeAlign?.(id),
      align: () => scrollToSection(id, offsetRef.current),
      focus: true,
    });
    if (sections.some((section) => section.id === id)) setActiveId(id);
  }, [onBeforeAlign, sections]);
  useImperativeHandle(jumpRef, () => jumpToSection, [jumpToSection]);

  if (sections.length === 0) return null;

  const isPillTabs = emphasis === "pill-tabs";
  const showJumpSelect = !isPillTabs && sections.length >= JUMP_MENU_MIN_SECTIONS;

  return (
    <>
      <div
        ref={railRef}
        className={cn(
          "sticky top-[var(--sticky-header-bottom,3.75rem)] z-chrome md:mx-0",
          isPillTabs
            ? "@container/sections mx-0 bg-background px-0 py-1.5"
            : "-mx-4 rounded-xl border border-border/60 bg-background px-3 py-2 md:px-4 md:py-2.5",
          className,
        )}
        style={stickyOffsetPx == null ? undefined : { top: stickyOffsetPx }}
      >
        {summarySlot}
        <div className={cn("relative flex items-center", isPillTabs ? "justify-center gap-2" : "gap-2 sm:gap-3")}>
          {/* Fade masks hint at off-screen pills on narrow viewports */}
          {!isPillTabs && !edgeFade && scrolledLeft ? (
            <div
              className="pointer-events-none absolute inset-y-0 left-0 z-10 w-8 bg-gradient-to-r from-background to-transparent sm:hidden"
              aria-hidden="true"
            />
          ) : null}
          {!isPillTabs && !edgeFade ? (
            <div
              className="pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l from-background to-transparent sm:hidden"
              aria-hidden="true"
            />
          ) : null}
          {isPillTabs ? (
            <span
              aria-hidden="true"
              className="pharos-pill-tabs-rule pharos-pill-tabs-rule-left hidden h-px min-w-8 flex-1 @[60rem]/sections:block"
            />
          ) : null}
          <div
            className={cn(
              edgeFade || isPillTabs ? "relative min-w-0 overflow-hidden" : "contents",
              edgeFade && !isPillTabs && "flex-1",
              isPillTabs && "max-w-full",
            )}
          >
            {(edgeFade || isPillTabs) && scrolledLeft ? (
              <div
                className={cn(
                  "pointer-events-none absolute inset-y-0 left-0 z-10 bg-gradient-to-r from-background via-background/80 to-transparent",
                  edgeFade ? "w-12" : "inset-y-px left-px w-10 rounded-l-lg lg:hidden",
                )}
                aria-hidden="true"
              />
            ) : null}
            <nav
              ref={bannerScrollerRef}
              aria-label={navAriaLabel}
              className={cn(
                "scrollbar-none overflow-x-auto",
                isPillTabs ? "pharos-pill-tabs-group max-w-full px-0.5 py-px" : "min-w-0 flex-1 -mx-1 px-1 pb-0.5",
              )}
            >
              <div
                className={cn(
                  "flex min-w-max snap-x snap-mandatory items-center",
                  isPillTabs ? "gap-0.5" : "gap-1.5",
                  edgeFade ? "pr-16" : isPillTabs && "pr-12 lg:pr-0",
                )}
              >
                {sections.map((section) => {
                  const Icon = section.icon;
                  const isActive = effectiveActiveId === section.id;
                  return (
                    <a
                      key={section.id}
                      ref={isActive ? activeAnchorRef : undefined}
                      href={`#${section.id}`}
                      aria-current={isActive ? "true" : undefined}
                      onClick={(event) => {
                        event.preventDefault();
                        jumpToSection(section.id);
                      }}
                      className={cn(
                        "group pharos-focus-ring relative isolate inline-flex shrink-0 snap-start items-center overflow-hidden whitespace-nowrap font-medium transition-colors",
                        isPillTabs
                          ? "min-h-10 gap-1.5 rounded-md px-3 py-1 text-sm leading-none md:h-7 md:min-h-0 md:px-2 @[49rem]/sections:px-3.5"
                          : "min-h-11 gap-1.5 rounded-full px-3 py-1.5 text-xs md:min-h-8 md:text-sm",
                        isPillTabs ? "pharos-pill-tab" : "pharos-rail-tab",
                        isPillTabs && isActive && "pharos-pill-tab-active",
                        !isPillTabs && isActive && "pharos-rail-tab-active",
                      )}
                    >
                      {!isPillTabs && isActive ? <span aria-hidden className="pharos-nav-beam" /> : null}
                      {Icon ? (
                        <Icon
                          aria-hidden
                          className={cn(
                            "shrink-0",
                            isPillTabs
                              // The dossier's desktop rail narrows the main column at xl.
                              ? "hidden h-4 w-4 text-current @[55rem]/sections:block"
                              : cn(
                                  "h-3.5 w-3.5",
                                  isActive
                                    ? "text-brand-accent-text"
                                    : "text-muted-foreground/80 group-hover:text-foreground",
                                ),
                          )}
                        />
                      ) : null}
                      <span>{section.label}</span>
                    </a>
                  );
                })}
              </div>
            </nav>
            {edgeFade || isPillTabs ? (
              <div
                className={cn(
                  "pointer-events-none absolute inset-y-0 right-0 z-10 bg-gradient-to-l from-background via-background/80 to-transparent",
                  edgeFade ? "w-16" : "inset-y-px right-px w-12 rounded-r-lg lg:hidden",
                )}
                aria-hidden="true"
              />
            ) : null}
          </div>
          {isPillTabs ? (
            <span
              aria-hidden="true"
              className="pharos-pill-tabs-rule pharos-pill-tabs-rule-right hidden h-px min-w-8 flex-1 @[60rem]/sections:block"
            />
          ) : null}
          {showJumpSelect ? (
            <div className="relative shrink-0 rounded-full focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
              <span
                aria-hidden="true"
                className="pharos-control-pill pointer-events-none inline-flex min-h-10 items-center gap-1 px-2.5 py-1 text-xs text-foreground md:min-h-8"
              >
                <span>Jump</span>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </span>
              <select
                aria-label={`Jump to section (${navAriaLabel})`}
                value={effectiveActiveId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (!nextId) return;
                  jumpToSection(nextId);
                }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              >
                {sections.map((section) => (
                  <option key={section.id} value={section.id}>
                    {section.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {rightSlot && (
            <div className={cn("shrink-0", !showRightSlotOnMobile && "hidden sm:block")}>
              {rightSlot}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
