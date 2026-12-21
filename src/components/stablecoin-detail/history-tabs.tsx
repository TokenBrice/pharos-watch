"use client";

import dynamic from "next/dynamic";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import type { DepegHistory as DepegHistoryComponent } from "@/components/depeg/depeg-history";
import type { LiveGrade } from "@/components/stablecoin-detail/safety-score-history-section";
import { Skeleton } from "@/components/ui/skeleton";
import { useDepegResolverReview, useSafetyScoreHistoryV2 } from "@/hooks/api-hooks";
import { HISTORY_PANEL_ANCHORS, readLocationHashId, TAB_PANEL_REVEAL_EVENT } from "@/lib/anchor-reveal";
import { isDepegResolverEnabled, isDepegResolverReviewerEnabled } from "@/lib/feature-flags";
import { evaluateDdrTrackRecordAvailability } from "./ddr-track-record-availability";
import { cn } from "@/lib/utils";

type DepegHistoryProps = Omit<
  ComponentProps<typeof DepegHistoryComponent>,
  "stablecoinId" | "embeddedPreview" | "onDisplayStateChange"
>;

type HistoryTabsProps = DepegHistoryProps & {
  stablecoinId: string;
  isNavToken: boolean;
  /** The route's History viewport gate; no live module mounts before it. */
  historyActive: boolean;
  /** Server-rendered retained-ledger preview for the pilot profiles, otherwise null. */
  depegHistoryPreview?: ReactNode;
  /** The view to select first; the route's loading and list-error branches open Depeg. */
  initialTab?: HistoryTabKey;
  /** Whether the asset carries a grade in the current publication (`null` = unknown). */
  currentlyRated?: boolean | null;
  /** The live Safety Score card's grade, compared with the latest daily close. */
  liveGrade?: LiveGrade | null;
};

type HistoryTabKey = keyof typeof HISTORY_PANEL_ANCHORS;

interface HistoryTab {
  key: HistoryTabKey;
  label: string;
  content: ReactNode;
}

interface HistoryTabAvailability {
  grade: boolean;
  ddr: boolean;
}

interface HistorySwitcherSlotValue {
  node: ReactNode;
  /** Registers a mounted header slot; returns its release. */
  claim: () => () => void;
}

const HistorySwitcherContext = createContext<HistorySwitcherSlotValue | null>(null);

/**
 * The History view switcher, drawn inside the active panel's card header. A
 * panel card renders this in its header; while the active panel renders none,
 * the shell draws the switcher above the card instead, so it is never lost.
 */
export function HistorySwitcherSlot() {
  const slot = useContext(HistorySwitcherContext);
  const claim = slot?.claim;
  // A layout effect, so the shell drops its fallback copy before paint.
  useLayoutEffect(() => claim?.(), [claim]);
  return slot?.node ?? null;
}

const LiveSafetyScoreHistorySection = dynamic(
  () => import("@/components/stablecoin-detail/safety-score-history-section").then((mod) => mod.SafetyScoreHistorySection),
  { loading: () => <Skeleton className="h-40 w-full rounded-xl" /> },
);

const LiveDepegHistory = dynamic(
  () => import("@/components/depeg/depeg-history").then((mod) => mod.DepegHistory),
  { loading: () => <Skeleton className="h-40 w-full rounded-xl" /> },
);

// With a retained ledger preview the shell already fills the panel, so a
// chunk-load skeleton would stack a second loading surface under it.
const PreviewedLiveDepegHistory = dynamic(
  () => import("@/components/depeg/depeg-history").then((mod) => mod.DepegHistory),
  { loading: () => null },
);

const LiveDdrTrackRecordSection = dynamic(
  () => import("@/components/stablecoin-detail/ddr-track-record-section").then((mod) => mod.DdrTrackRecordSection),
  { loading: () => <Skeleton className="h-40 w-full rounded-xl" /> },
);

/**
 * Availability reads live behind the History viewport gate, not in the shell.
 * The initial grade tab is therefore a deterministic loading state instead of
 * an eager grade-history query, and no DDR tab is speculated before its source
 * answers. One identity-aware read covers both series: a body that omits
 * `legacyHistory` (an older Worker or edge-cached copy) leaves pre-V2 history
 * unknown, never empty, so the tab stays.
 */
function HistoryTabAvailabilityProbe({
  stablecoinId,
  isNavToken,
  onAvailabilityChange,
}: {
  stablecoinId: string;
  isNavToken: boolean;
  onAvailabilityChange: (availability: HistoryTabAvailability) => void;
}) {
  const grades = useSafetyScoreHistoryV2(stablecoinId);
  const gradeData = grades.data;
  const ddrEnabled = !isNavToken && isDepegResolverEnabled() && isDepegResolverReviewerEnabled();
  const ddrQuery = useDepegResolverReview({ enabled: ddrEnabled });
  const ddrData = ddrQuery.data;

  const grade = grades.isLoading
    || (grades.error != null && gradeData == null)
    || (gradeData != null && (
      gradeData.legacyHistory === undefined
      || (gradeData.malformedRows ?? 0) > 0
      || gradeData.legacyHistory.length > 0
      || gradeData.history.length > 0
    ));
  const ddr = ddrEnabled && evaluateDdrTrackRecordAvailability(ddrData, ddrQuery.error, stablecoinId).shouldShow;

  useEffect(() => {
    onAvailabilityChange({ grade, ddr });
  }, [ddr, grade, onAvailabilityChange]);

  return null;
}

/**
 * Grade history, depeg history and the Depeg Duration Resolver's forecast
 * record share one tabbed module:
 * three stacked cards cost ~1,400px for what readers scan one at a time.
 *
 * The shell itself is synchronous for pilots so the retained-ledger depeg
 * preview is in the initial HTML even while its panel is inactive; every other
 * profile keeps the lazy wrapper in `detail-lazy-sections.tsx`. Every live
 * module (and every availability query) stays behind the route's History
 * viewport gate and the active-tab gate; inactive panels keep their anchor id
 * and reveal on a hash jump.
 */
export function HistoryTabs({
  stablecoinId,
  isNavToken,
  historyActive,
  depegHistoryPreview = null,
  initialTab,
  currentlyRated,
  liveGrade = null,
  ...depegProps
}: HistoryTabsProps) {
  const [selected, setSelected] = useState<HistoryTabKey | null>(null);
  const [availability, setAvailability] = useState<HistoryTabAvailability | null>(null);
  const [liveHistoryDisplayed, setLiveHistoryDisplayed] = useState(false);
  const [headerSlots, setHeaderSlots] = useState(0);
  const claimHeaderSlot = useCallback(() => {
    setHeaderSlots((count) => count + 1);
    return () => setHeaderSlots((count) => count - 1);
  }, []);
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFocusTabRef = useRef<HistoryTabKey | null>(null);

  const handleAvailabilityChange = useCallback((next: HistoryTabAvailability) => {
    setAvailability((previous) =>
      previous && previous.grade === next.grade && previous.ddr === next.ddr ? previous : next,
    );
  }, []);

  const previousStablecoinId = useRef(stablecoinId);
  useEffect(() => {
    if (previousStablecoinId.current === stablecoinId) return;
    previousStablecoinId.current = stablecoinId;
    setAvailability(null);
    setLiveHistoryDisplayed(false);
  }, [stablecoinId]);

  const tabs: HistoryTab[] = [];
  if (availability == null || availability.grade) {
    tabs.push({
      key: "grade",
      label: "Grade",
      content: (
        <LiveSafetyScoreHistorySection stablecoinId={stablecoinId} currentlyRated={currentlyRated} liveGrade={liveGrade} />
      ),
    });
  }
  if (!isNavToken) {
    tabs.push({
      key: "depeg",
      label: "Depeg",
      content: depegHistoryPreview ? (
        <PreviewedLiveDepegHistory
          stablecoinId={stablecoinId}
          {...depegProps}
          embeddedPreview
          onDisplayStateChange={setLiveHistoryDisplayed}
        />
      ) : (
        <LiveDepegHistory stablecoinId={stablecoinId} {...depegProps} />
      ),
    });
  }
  if (availability?.ddr) {
    tabs.push({
      key: "ddr",
      label: "Forecast record",
      content: <LiveDdrTrackRecordSection stablecoinId={stablecoinId} />,
    });
  }
  const active = tabs.find((tab) => tab.key === selected)
    ?? tabs.find((tab) => tab.key === initialTab)
    ?? tabs[0];

  // A hash naming a panel (or anything inside it) selects that tab: on load,
  // on `hashchange`, and synchronously when `revealAnchorId` asks before scrolling.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const selectFor = (target: Element | null) => {
      const panel = target?.closest<HTMLElement>("[data-history-tab]");
      if (panel && root.contains(panel)) setSelected(panel.dataset.historyTab as HistoryTabKey);
    };
    const onHash = () => {
      const id = readLocationHashId();
      if (id) selectFor(document.getElementById(id));
    };
    const onReveal = (event: Event) => {
      const panel = (event.target as HTMLElement).dataset.historyTab as HistoryTabKey | undefined;
      if (panel) flushSync(() => setSelected(panel));
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    root.addEventListener(TAB_PANEL_REVEAL_EVENT, onReveal);
    return () => {
      window.removeEventListener("hashchange", onHash);
      root.removeEventListener(TAB_PANEL_REVEAL_EVENT, onReveal);
    };
  }, []);

  const selectTabWithFocus = useCallback((key: HistoryTabKey) => {
    pendingFocusTabRef.current = key;
    setSelected(key);
  }, []);

  // Switching between tabs with and without a header slot relocates the tablist;
  // restore focus to the newly selected tab so keyboard users do not drop to BODY.
  useLayoutEffect(() => {
    const targetKey = pendingFocusTabRef.current;
    if (!targetKey || active?.key !== targetKey) return;
    const tabButton = rootRef.current?.querySelector<HTMLButtonElement>(`#history-tab-${targetKey}`);
    if (tabButton && document.activeElement !== tabButton) {
      tabButton.focus();
    }
    if (tabButton) {
      pendingFocusTabRef.current = null;
    }
  }, [active?.key, headerSlots]);

  const switcher = tabs.length > 1 ? (
    <div
      role="tablist"
      aria-label="History views"
      className="flex flex-wrap gap-1"
      onKeyDown={(event) => {
        const currentIndex = tabs.findIndex((tab) => tab.key === active?.key);
        if (currentIndex < 0) return;
        let nextIndex = -1;
        if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
        else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = tabs.length - 1;
        if (nextIndex < 0) return;
        event.preventDefault();
        selectTabWithFocus(tabs[nextIndex]!.key);
      }}
    >
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          id={`history-tab-${tab.key}`}
          tabIndex={tab.key === active?.key ? 0 : -1}
          aria-selected={tab.key === active?.key}
          aria-controls={HISTORY_PANEL_ANCHORS[tab.key]}
          onClick={() => selectTabWithFocus(tab.key)}
          className={cn(
            "pharos-focus-ring pharos-control-pill shrink-0 px-3 sm:px-2.5 sm:py-1",
            tab.key === active?.key && "pharos-control-pill-active",
          )}
        >
          {tab.label}
        </button>
      ))}
    </div>
  ) : null;
  const switcherSlot = { node: switcher, claim: claimHeaderSlot };

  return (
    <div
      ref={rootRef}
      data-tab-group=""
      hidden={!active}
      className="space-y-3 scroll-mt-[var(--pharos-scrollspy-offset,10rem)]"
      // The removed LazySection reserved 390px until mount; keep that reserve
      // while the live portion is still gated so the page does not jump.
      style={historyActive ? undefined : { minHeight: 390 }}
    >
      {historyActive ? (
        <HistoryTabAvailabilityProbe
          stablecoinId={stablecoinId}
          isNavToken={isNavToken}
          onAvailabilityChange={handleAvailabilityChange}
        />
      ) : null}
      {headerSlots === 0 ? switcher : null}
      {tabs.map((tab) => {
        const showLive = historyActive && tab.key === active?.key;
        return (
          <div
            key={tab.key}
            id={HISTORY_PANEL_ANCHORS[tab.key]}
            role={tabs.length > 1 ? "tabpanel" : undefined}
            aria-labelledby={tabs.length > 1 ? `history-tab-${tab.key}` : undefined}
            data-history-tab={tab.key}
            data-tab-panel=""
            hidden={tab.key !== active?.key}
            className="scroll-mt-[var(--pharos-scrollspy-offset,10rem)]"
          >
            {tab.key === "depeg" && depegHistoryPreview ? (
              <div hidden={liveHistoryDisplayed}>{depegHistoryPreview}</div>
            ) : null}
            {showLive ? (
              <HistorySwitcherContext.Provider value={switcherSlot}>{tab.content}</HistorySwitcherContext.Provider>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
