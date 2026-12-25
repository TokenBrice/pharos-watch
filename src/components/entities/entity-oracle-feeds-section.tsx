import Link from "next/link";
import { ExternalLink, Radio } from "lucide-react";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { CanonicalOracleFeedEntry } from "@shared/types/entities";
import { DisclosurePanel } from "@/components/disclosure-panel";

const MAX_DISPLAY_FEEDS = 15;
const MAX_INLINE_COINS = 8;

function OracleFeedRow({ feed }: { feed: CanonicalOracleFeedEntry }) {
  const chainName = CHAIN_META[feed.chain]?.name ?? feed.chain;
  const shortAddress = `${feed.address.slice(0, 10)}…${feed.address.slice(-6)}`;
  const explorerUrl = buildExplorerUrl({
    chainKey: feed.chain,
    entityType: "contract",
    value: feed.address,
  });
  const displayedCoins = feed.activeCoinIds.slice(0, MAX_INLINE_COINS);
  const overflowCoins = feed.activeCoinIds.slice(MAX_INLINE_COINS);

  return (
    <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          {feed.pairLabel ? (
            <span className="font-semibold text-foreground">{feed.pairLabel}</span>
          ) : null}
          <span className="text-muted-foreground">{chainName}</span>
          {explorerUrl ? (
            <a
              href={explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={feed.address}
              className="pharos-focus-ring pharos-numeric inline-flex items-center gap-1 rounded-sm font-medium text-brand-accent-text underline-offset-4 hover:underline"
            >
              <span>{shortAddress}</span>
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            </a>
          ) : (
            <span className="pharos-numeric font-medium text-foreground" title={feed.address}>
              {shortAddress}
            </span>
          )}
        </div>
        <p className="pharos-meta">
          {feed.activeCoinIds.length} active {feed.activeCoinIds.length === 1 ? "coin" : "coins"} (
          {feed.coinIds.length} tracked)
        </p>
      </div>

      <div className="flex flex-col items-start gap-1.5 sm:max-w-md sm:items-end">
        <div className="flex flex-wrap gap-1.5 sm:justify-end">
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
        </div>

        {overflowCoins.length > 0 ? (
          <DisclosurePanel
            variant="plain"
            summary={`+${overflowCoins.length} more ${overflowCoins.length === 1 ? "coin" : "coins"}`}
            summaryClassName="min-h-7 py-0.5 text-2xs"
            contentClassName="mt-1.5"
          >
            <div className="flex flex-wrap gap-1.5 sm:justify-end">
              {overflowCoins.map((coinId) => {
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
            </div>
          </DisclosurePanel>
        ) : null}
      </div>
    </li>
  );
}

export function EntityOracleFeedsSection({
  entityName,
  feeds,
}: {
  entityName: string;
  feeds: readonly CanonicalOracleFeedEntry[];
}) {
  if (feeds.length === 0) return null;

  const visibleFeeds = feeds.slice(0, MAX_DISPLAY_FEEDS);
  const hiddenFeeds = feeds.slice(MAX_DISPLAY_FEEDS);
  const hiddenCount = hiddenFeeds.length;

  return (
    <section
      id="oracle-feeds"
      className="pharos-card-shell scroll-mt-20 space-y-3 p-5"
      aria-label="Shared oracle feeds"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <Radio className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="pharos-section-title text-base">Shared oracle feeds</h2>
        </div>
        <span className="pharos-meta">
          {hiddenCount > 0
            ? `Showing top ${visibleFeeds.length} of ${feeds.length} shared feeds`
            : `${feeds.length} shared ${feeds.length === 1 ? "feed" : "feeds"}`}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        Canonical on-chain feed contracts attributed to {entityName} and referenced by two or more tracked stablecoins.
      </p>

      <ul className="divide-y divide-border/50">
        {visibleFeeds.map((feed) => (
          <OracleFeedRow key={feed.feedKey} feed={feed} />
        ))}
      </ul>

      {hiddenCount > 0 ? (
        <DisclosurePanel
          variant="plain"
          summary={`Show ${hiddenCount} more shared ${hiddenCount === 1 ? "feed" : "feeds"}`}
          className="border-t border-border/50 pt-3"
          contentClassName="mt-3"
        >
          <ul className="divide-y divide-border/50">
            {hiddenFeeds.map((feed) => (
              <OracleFeedRow key={feed.feedKey} feed={feed} />
            ))}
          </ul>
        </DisclosurePanel>
      ) : null}
    </section>
  );
}
