/**
 * Canonical link builder for cross-tracker hatnotes.
 *
 * Each tracker is keyed by `TrackerKind`. The helper encodes which URL pattern
 * a given tracker expects so callers (e.g. `CoinCrossTrackerHatnote`) don't
 * have to know per-surface filter conventions. Trackers that don't yet support
 * coin filtering fall back to the canonical stablecoin profile route, so the
 * lateral graph stays unbroken.
 */
import { getBlacklistLedgerStablecoinById } from "@shared/lib/blacklist-contract-specs";
import { buildStablecoinUrl, buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { FREEZEWATCH_SUBHUB_ROUTES } from "@/lib/freezewatch-subhub-routes";
import { hasYieldWorkbenchCoverage } from "@/lib/yield-workbench-link";

export type TrackerKind =
  | "stablecoin-profile"
  | "safety-score"
  | "liquidity"
  | "depeg-history"
  | "yield"
  | "flows"
  | "freezewatch"
  | "timeline";

export interface CoinTrackerLink {
  tracker: TrackerKind;
  label: string;
  href: string;
}

const TRACKER_LABELS: Record<TrackerKind, string> = {
  "stablecoin-profile": "Stablecoin profile",
  "safety-score": "Safety Score",
  liquidity: "Liquidity",
  "depeg-history": "Depeg history",
  yield: "Yield",
  flows: "Flows",
  freezewatch: "FreezeWatch",
  timeline: "Tape",
};

/**
 * Route coins with a dedicated FreezeWatch sub-hub directly to `/freezewatch/<coin>/`;
 * other tracked blacklist symbols fall back to `/freezewatch/?stablecoin=<SYMBOL>`.
 */
export function buildFreezeWatchSymbolHref(symbol: string): string {
  const normalized = symbol.toUpperCase();
  const subhub = FREEZEWATCH_SUBHUB_ROUTES.find((route) => route.symbol === normalized);
  return subhub?.href ?? `/freezewatch/?stablecoin=${encodeURIComponent(symbol)}`;
}

/**
 * Build the canonical link for a coin in a given tracker.
 *
 * URL patterns:
 * - `stablecoin-profile` → `/stablecoin/<id>/`
 * - `safety-score` → `/stablecoin/<id>/#overview`
 * - `liquidity` → `/stablecoin/<id>/#liquidity`
 * - `depeg-history` → `/stablecoin/<id>/#history`
 * - `yield` → `/yield/coin/?id=<id>` for coins with expected yield coverage, otherwise `/yield/`
 * - `flows` → `/flows/`
 * - `freezewatch` → `/freezewatch/<coin>/` for dedicated coin sub-hubs, `/freezewatch/?stablecoin=<SYMBOL>` for other tracked ledger coins, otherwise `/freezewatch/`
 * - `timeline` → `/timeline/?coin=<id>`
 */
export function buildCoinTrackerLink(
  coinId: string,
  tracker: TrackerKind,
  _coinSymbol?: string,
): CoinTrackerLink {
  const label = TRACKER_LABELS[tracker];
  const profileHref = buildStablecoinUrl(coinId);

  switch (tracker) {
    case "stablecoin-profile":
      return { tracker, label, href: profileHref };
    case "freezewatch": {
      const subhubHref = FREEZEWATCH_SUBHUB_ROUTES.find(({ id }) => id === coinId)?.href;
      if (subhubHref) {
        return { tracker, label, href: subhubHref };
      }
      const symbol = getBlacklistLedgerStablecoinById(coinId);
      return {
        tracker,
        label,
        href: symbol ? `/freezewatch/?stablecoin=${encodeURIComponent(symbol)}` : "/freezewatch/",
      };
    }
    case "timeline":
      return { tracker, label, href: `/timeline/?coin=${encodeURIComponent(coinId)}` };
    case "safety-score":
      return { tracker, label, href: `${profileHref}#overview` };
    case "liquidity":
      return { tracker, label, href: `${profileHref}#liquidity` };
    case "depeg-history":
      return { tracker, label, href: `${profileHref}#history` };
    case "yield": {
      const href = hasYieldWorkbenchCoverage(coinId) ? buildYieldWorkbenchUrl(coinId) : "/yield/";
      return { tracker, label, href };
    }
    case "flows":
      return { tracker, label, href: "/flows/" };
  }
}

const ALL_TRACKERS: readonly TrackerKind[] = [
  "stablecoin-profile",
  "safety-score",
  "liquidity",
  "depeg-history",
  "yield",
  "flows",
  "freezewatch",
  "timeline",
] as const;

export function buildAllCoinTrackerLinks(
  coinId: string,
  excludeCurrent?: TrackerKind,
  coinSymbol?: string,
): CoinTrackerLink[] {
  return ALL_TRACKERS.filter((t) => t !== excludeCurrent).map((t) =>
    buildCoinTrackerLink(coinId, t, coinSymbol),
  );
}
