import Link from "next/link";
import { Radio } from "lucide-react";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { CanonicalOracleFeedEntry } from "@shared/types/entities";

const MAX_DISPLAY_FEEDS = 15;

export function EntityOracleFeedsSection({
  entityName,
  feeds,
}: {
  entityName: string;
  feeds: readonly CanonicalOracleFeedEntry[];
}) {
  if (feeds.length === 0) return null;

  const visibleFeeds = feeds.slice(0, MAX_DISPLAY_FEEDS);
  const truncated = feeds.length > visibleFeeds.length;

  return (
    <section className="pharos-card-shell space-y-3 p-5" aria-label="Shared oracle feeds">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <Radio className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="pharos-section-title text-base">Shared oracle feeds</h2>
        </div>
        <span className="pharos-meta">
          {truncated
            ? `Showing top ${visibleFeeds.length} of ${feeds.length} shared feeds`
            : `${feeds.length} shared ${feeds.length === 1 ? "feed" : "feeds"}`}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        Canonical on-chain feed contracts attributed to {entityName} and referenced by two or more tracked stablecoins.
      </p>

      <ul className="divide-y divide-border/50">
        {visibleFeeds.map((feed) => {
          const chainName = CHAIN_META[feed.chain]?.name ?? feed.chain;
          const shortAddress = `${feed.address.slice(0, 10)}…${feed.address.slice(-6)}`;
          const displayedCoins = feed.activeCoinIds.slice(0, 8);
          const hiddenCoinCount = feed.activeCoinIds.length - displayedCoins.length;

          return (
            <li key={feed.feedKey} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-0.5">
                <p className="pharos-numeric text-xs font-medium text-foreground" title={feed.address}>
                  {chainName} · {shortAddress}
                </p>
                <p className="pharos-meta">
                  {feed.activeCoinIds.length} active {feed.activeCoinIds.length === 1 ? "coin" : "coins"} ({feed.coinIds.length} tracked)
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {displayedCoins.map((coinId) => {
                  const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
                  return (
                    <Link
                      key={coinId}
                      href={buildStablecoinUrl(coinId)}
                      prefetch={false}
                      className="pharos-focus-ring inline-flex min-h-7 items-center rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs font-medium text-foreground hover:bg-accent"
                    >
                      {meta?.symbol ?? coinId}
                    </Link>
                  );
                })}
                {hiddenCoinCount > 0 ? (
                  <span className="rounded-full border border-border/60 bg-background px-2 py-0.5 text-2xs text-muted-foreground">
                    +{hiddenCoinCount} more
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
