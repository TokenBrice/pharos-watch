import Link from "next/link";
import { buildStablecoinUrl } from "@shared/lib/urls";

/**
 * Server-only building blocks for the dedicated `/compliance/mica/` and
 * `/compliance/genius-act/` hubs. Rows render as plain static HTML (no logos,
 * no client islands) so every row and profile link is crawlable without JS
 * while the export stays small; cell spacing, row-header weight and the muted
 * secondary-line style (`<small>`) live on the table, not per cell.
 */

export interface RegimeHubCoin {
  id: string;
  name: string;
  symbol: string;
}

export function HubCoinCell({ coin }: { coin: RegimeHubCoin }) {
  return (
    <th scope="row">
      <Link href={buildStablecoinUrl(coin.id)} prefetch={false} className="pharos-prose-link font-medium">
        {coin.symbol}
      </Link>
      {coin.name !== coin.symbol ? <small>{coin.name}</small> : null}
    </th>
  );
}

/** "Not recorded" stays distinct from a reviewed absence (R1). */
export function HubEmptyCell({ label = "Not recorded" }: { label?: string }) {
  return <span className="text-muted-foreground">{label}</span>;
}

export function RegimeHubTable({
  caption,
  headers,
  children,
  tableId,
}: {
  caption: string;
  headers: readonly string[];
  children: React.ReactNode;
  tableId: string;
}) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border/60" data-table-id={tableId}>
      <table className="w-full min-w-[720px] text-left text-sm [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_th]:px-3 [&_th]:py-2 [&_th]:align-top [&_tbody_tr]:border-t [&_tbody_tr]:border-border/50 [&_th[scope=row]]:font-normal [&_small]:block [&_small]:text-xs [&_small]:text-muted-foreground">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-muted/30 text-xs text-muted-foreground">
          <tr>
            {headers.map((header) => (
              <th key={header} scope="col" className="font-medium">
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** A labelled band row inside a grouped table body. */
export function HubBandRow({ label, count, colSpan }: { label: string; count: number; colSpan: number }) {
  return (
    <tr className="bg-muted/20">
      <th scope="rowgroup" colSpan={colSpan} className="text-xs font-semibold text-foreground">
        {label} <span className="pharos-numeric font-normal text-muted-foreground">({count})</span>
      </th>
    </tr>
  );
}

/** Compact, visible profile-link list for small lifecycle groups. */
export function HubCoinLinkList({ coins, label }: { coins: readonly RegimeHubCoin[]; label: string }) {
  if (coins.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
      {coins.map((coin) => (
        <li key={coin.id}>
          <Link href={buildStablecoinUrl(coin.id)} prefetch={false} className="pharos-prose-link">
            {coin.symbol}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * Large neutral groups (hundreds of coins) stay one count and a filtered
 * workbench link: listing each would push the hub past its HTML budget, and
 * every coin's status stays on its profile.
 */
export function HubWorkbenchLink({ href, count }: { href: string; count: number }) {
  return (
    <p className="text-sm">
      <Link href={href} className="pharos-prose-link">
        Browse all {count} on the compliance workbench
      </Link>
    </p>
  );
}

export function HubSection({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="scroll-mt-24 space-y-3">
      <div className="space-y-1">
        <h2 id={`${id}-heading`} className="text-lg font-semibold tracking-tight">
          {title}
        </h2>
        {description ? <p className="text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function HubStatList({ items }: { items: readonly { label: string; value: React.ReactNode; note?: string }[] }) {
  return (
    <dl className="pharos-card-shell grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-3 sm:px-5 lg:grid-cols-6">
      {items.map((item) => (
        <div key={item.label} className="space-y-0.5">
          <dt className="pharos-label">{item.label}</dt>
          <dd className="pharos-numeric text-xl font-semibold leading-tight text-foreground">{item.value}</dd>
          {item.note ? <dd className="text-xs text-muted-foreground">{item.note}</dd> : null}
        </div>
      ))}
    </dl>
  );
}
