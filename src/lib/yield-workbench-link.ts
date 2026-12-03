import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { hasExpectedYieldCoverage } from "@shared/lib/yield-auto-lending";
import { YIELD_SOURCE_FACT_LABELS } from "@/lib/yield-presentation";

export function hasYieldWorkbenchCoverage(id: string): boolean {
  const coin = CLIENT_TRACKED_META_BY_ID.get(id);
  return coin !== undefined && hasExpectedYieldCoverage(coin);
}

export function getYieldWorkbenchLink(id: string, sourceKey?: string | null) {
  const isWorkbench = hasYieldWorkbenchCoverage(id);
  const search = sourceKey ? new URLSearchParams({ sources: sourceKey }).toString() : "";
  return {
    isWorkbench,
    href: isWorkbench ? buildYieldWorkbenchUrl(id, search) : "/yield/",
    label: isWorkbench ? "View full yield analysis" : YIELD_SOURCE_FACT_LABELS.fallbackLink,
  };
}

export function resolveYieldTapeHref(href: string): string {
  const id = /^\/stablecoin\/([a-z0-9-]+)\/yield\/?$/.exec(href.split(/[?#]/, 1)[0])?.[1];
  if (!id || !CLIENT_TRACKED_META_BY_ID.has(id)) return href;

  const { search, hash } = new URL(href, "https://pharos.watch");
  return buildYieldWorkbenchUrl(id, search, hash);
}
