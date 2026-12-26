"use client";

import { useCallback, useEffect, useRef } from "react";
import { useReportWebVitals } from "next/web-vitals";
import { usePathname } from "next/navigation";
import { beginAnalyticsNavigation, isAnalyticsAllowed, trackEvent } from "@/lib/analytics";

type WebVitalMetric = {
  name: "CLS" | "FCP" | "INP" | "LCP" | "TTFB" | "FID" | "Next.js-hydration" | "Next.js-route-change-to-render" | "Next.js-render";
  value: number;
  id: string;
  rating?: "good" | "needs-improvement" | "poor";
  navigationType?: string;
  navigationURL?: string;
  entries?: readonly PerformanceEntry[];
};

type LayoutShiftSource = { node?: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly };
type LayoutShiftEntry = PerformanceEntry & { value?: number; sources?: readonly LayoutShiftSource[] };

/**
 * Closed vocabulary, first match wins. Never report an id, class or text: those
 * vary per coin and would push GA4 into its `(other)` row.
 */
const CLS_TARGET_SELECTORS = [
  ["footer", "footer"],
  ["site-chrome", "header.sticky, nav.fixed"],
  ["health-banner", "[data-health-state]"],
  ["passport", '[aria-label="Verification passport"]'],
  ["chart", "[data-chart-skeleton-variant], .recharts-wrapper"],
  ["table", "[data-table-id], table"],
  ["disclosure", "details"],
  ["card", "[data-slot='card'], .pharos-card-shell"],
  ["section", "main section"],
  ["main", "main"],
] as const;

type ClsTarget = (typeof CLS_TARGET_SELECTORS)[number][0] | "detached" | "other" | "unknown";

function rectArea(rect: DOMRectReadOnly): number {
  return rect.width * rect.height;
}

/** Names the region that moved the most in the worst single shift. */
function classifyClsTarget(entries: readonly PerformanceEntry[] | undefined): ClsTarget {
  let worst: LayoutShiftEntry | undefined;
  for (const entry of (entries ?? []) as readonly LayoutShiftEntry[]) {
    if (!worst || (entry.value ?? 0) > (worst.value ?? 0)) worst = entry;
  }
  let source: LayoutShiftSource | undefined;
  let largestArea = -1;
  for (const candidate of worst?.sources ?? []) {
    const area = Math.max(rectArea(candidate.previousRect), rectArea(candidate.currentRect));
    if (area > largestArea) {
      source = candidate;
      largestArea = area;
    }
  }
  if (!source) return "unknown";
  const node = source.node;
  if (!node) return "detached";
  const element = node instanceof Element ? node : node.parentElement;
  return CLS_TARGET_SELECTORS.find(([, selector]) => element?.closest(selector))?.[0] ?? "other";
}

function measuredPath(href?: string): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, window.location.origin);
    return url.origin === window.location.origin ? url.pathname : null;
  } catch {
    return null;
  }
}

export function WebVitalsReporter() {
  const pathname = usePathname();
  const landingPath = useRef<string | null>(null);
  const restoredPath = useRef<string | null>(null);

  useEffect(() => {
    landingPath.current = measuredPath(performance.getEntriesByType("navigation")[0]?.name ?? window.location.href);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) restoredPath.current = window.location.pathname;
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (pathname) beginAnalyticsNavigation(pathname);
  }, [pathname]);

  // Keep one subscription across routes. BFCache metrics can retain the URL
  // from before the restore, so capture the restored URL at pageshow.
  const reportWebVital = useCallback((metric: WebVitalMetric) => {
    const navigation = metric.navigationType ?? "navigate";
    const path = navigation === "soft-navigation" ? measuredPath(metric.navigationURL)
      : navigation === "back-forward-cache" ? restoredPath.current : landingPath.current;
    if (!path || !isAnalyticsAllowed(path)) return;

    trackEvent("web_vital", {
      name: metric.name,
      value: metric.value,
      id: metric.id,
      rating: metric.rating ?? "unknown",
      navigation_type: navigation,
      page_path: path,
      page_location: window.location.origin + path,
      ...(metric.name === "CLS" ? { cls_target: classifyClsTarget(metric.entries) } : {}),
    });
  }, []);

  useReportWebVitals(reportWebVital);

  return null;
}
