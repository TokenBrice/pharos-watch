import Link from "next/link";
import { getCuratedAnnotations } from "@shared/data/annotations/curated-annotations";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { getClientEntityLinksForCoin } from "@shared/lib/entities/client-registry";
import { formatCompactUsd, formatUtcDateOnly } from "@shared/lib/format";
import { CORE_AGGREGATE_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/aggregate-registry";
import { readHubSupply } from "@/lib/hub-static-snapshots";
import { buildBlacklistStatusBuckets } from "@shared/lib/blacklist-status-buckets";
import {
  BLACKLIST_CONTRACT_SPECS,
  BLACKLIST_RETIRED_LEDGER_SPECS,
  BLACKLIST_TRACKED_STABLECOIN_ID_LIST,
  getBlacklistStablecoinById,
} from "@shared/lib/blacklist-contract-specs";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import {
  FREEZEWATCH_BUCKET_DESCRIPTIONS,
  FREEZEWATCH_BUCKET_LABELS,
} from "@/components/freezewatch/bucket-display";
import { FREEZEWATCH_SUBHUBS } from "@/lib/freezewatch-subhubs";

export function FreezeWatchRelatedLinks({ current }: { current?: string }) {
  return (
    <nav aria-label="Related freeze research" className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
      {FREEZEWATCH_SUBHUBS.filter(({ slug }) => slug !== current).map(({ href, symbol }) => (
        <Link key={href} href={href} className="pharos-prose-link">{symbol} freeze history</Link>
      ))}
      <Link href="/stablecoins/freeze-free/" className="pharos-prose-link">Freeze-free stablecoins</Link>
    </nav>
  );
}

export function FreezeWatchPreview() {
  const supply = readHubSupply();
  const direct = new Set(CORE_AGGREGATE_ACTIVE_STABLECOINS
    .filter(({ id }) => getResolvedBlacklistStatus(id) === true).map(({ id }) => id));
  const rows = supply?.ranked.filter(({ id }) => direct.has(id));
  const issuers = new Set(BLACKLIST_TRACKED_STABLECOIN_ID_LIST.flatMap((id) =>
    getClientEntityLinksForCoin(id)
      .filter((link) => link.exposureLayer === "direct" && link.roles.includes("issuer"))
      .map((link) => link.entityId)));
  const chains = new Set(BLACKLIST_CONTRACT_SPECS.map((spec) => spec.chainId));
  const highlights = FREEZEWATCH_SUBHUBS.flatMap(({ id }) =>
    getCuratedAnnotations(id).filter((entry) => entry.kind === "blacklist-surge" && entry.href)
      .sort((a, b) => b.ts - a.ts).slice(0, 1));
  return (
    <section aria-labelledby="freeze-preview" className="pharos-card-shell space-y-3 p-4 text-sm">
      <h2 id="freeze-preview" className="pharos-section-title">Issuer freeze coverage</h2>
      <p>
        The event registry covers {BLACKLIST_TRACKED_STABLECOIN_ID_LIST.length} assets across {chains.size} chains.
        Pharos links these assets to {issuers.size} distinct named issuers in its entity registry.
      </p>
      {supply && rows?.length ? (
        <>
          <p>
            Supply as of <time dateTime={supply.date}>{supply.date}</time> across {rows.length} of {direct.size} core stablecoins with direct freeze controls
            totaled <strong>{formatCompactUsd(rows.reduce((sum, row) => sum + row.supplyUsd, 0))}</strong>.
            This measures exposure to freeze powers. The ledger tracks amounts actually frozen.
          </p>
          <p className="pharos-meta">Top {Math.min(5, rows.length)} of {rows.length} by observed supply</p>
          <ul className="flex flex-wrap gap-x-5 gap-y-2" aria-label="Largest stablecoins with direct freeze controls">
            {rows.slice(0, 5).map(({ coin, href, supplyUsd }) => (
              <li key={coin.id}>
                <Link href={href} prefetch={false} className="pharos-prose-link">{coin.symbol}</Link>{" "}
                <span className="pharos-numeric">{formatCompactUsd(supplyUsd)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {highlights.length > 0 && (
        <ul className="space-y-1">
          {highlights.map(({ label, href, ts }) => {
            const date = formatUtcDateOnly(new Date(ts));
            return (
              <li key={href}>
                <time dateTime={date} className="pharos-meta">{date}</time>{" "}
                <a href={href} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">{label}</a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Registry-only facts (no live data): reviewed exposure classes and event-tracked assets. */
export function FreezeWatchRegistryBlock() {
  const buckets = buildBlacklistStatusBuckets(undefined);
  return (
    <section aria-label="Reviewed freeze exposure and tracked assets" className="space-y-4">
      <div className="space-y-1">
        <p className="pharos-label">Registry</p>
        <h2 className="pharos-section-title">Reviewed exposure classes and tracked assets</h2>
        <p className="pharos-meta max-w-3xl">
          Can the issuer or an admin freeze holder balances? Reviewed answers for active coins; these are classifications, not observed freezes.
        </p>
      </div>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {buckets.map((bucket) => (
          <div key={bucket.key} className="space-y-1">
            <dt className="text-sm font-medium text-foreground">
              {FREEZEWATCH_BUCKET_LABELS[bucket.key]}: {bucket.count} active {bucket.count === 1 ? "coin" : "coins"}
            </dt>
            <dd className="pharos-meta">{FREEZEWATCH_BUCKET_DESCRIPTIONS[bucket.key]}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">Assets with event tracking</h3>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {BLACKLIST_TRACKED_STABLECOIN_ID_LIST.map((id) => {
            const label = CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? getBlacklistStablecoinById(id) ?? id;
            return (
              <li key={id}>
                <Link href={buildStablecoinUrl(id)} className="underline">{label}</Link>
              </li>
            );
          })}
        </ul>
        <p className="pharos-meta">
          Retired archives (historical ledger only):{" "}
          {BLACKLIST_RETIRED_LEDGER_SPECS.map((entry, index) => (
            <span key={entry.stablecoinId}>
              {index > 0 ? ", " : null}
              <Link href={buildStablecoinUrl(entry.stablecoinId)} className="underline">
                {CLIENT_TRACKED_META_BY_ID.get(entry.stablecoinId)?.symbol ?? entry.stablecoin}
              </Link>
            </span>
          ))}
        </p>
      </div>
    </section>
  );
}
