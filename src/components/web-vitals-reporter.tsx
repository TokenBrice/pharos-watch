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
};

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
    });
  }, []);

  useReportWebVitals(reportWebVital);

  return null;
}
