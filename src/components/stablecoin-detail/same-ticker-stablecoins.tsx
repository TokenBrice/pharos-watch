import { getSameTickerStablecoins } from "@/lib/stablecoin-profile-peers";
import Link from "next/link";
import { PEG_LABELS_SHORT, STABLECOIN_STATUS_LABELS } from "@shared/lib/classification";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { formatCoinDisplayLabel, normalizeWhitespace } from "@shared/lib/metadata-copy";
import { stripTermMarkup } from "@/lib/term-markup";

const INLINE_LINK_CLASS = "pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline";

/** First clause of the one-liner: text before the first comma, semicolon or colon. */
export function firstOneLinerClause(oneLiner: string | undefined): string | null {
  if (!oneLiner) return null;
  const text = normalizeWhitespace(stripTermMarkup(oneLiner));
  const clause = text.split(/[,;:](?=\s)/)[0]!.trim().replace(/\.$/, "");
  return clause || null;
}

export function SameTickerStablecoins({ coin }: { coin: StablecoinMeta }) {
  const others = getSameTickerStablecoins(coin);
  if (others.length === 0) return null;

  return (
    <section aria-labelledby={`same-ticker-${coin.id}`} className="pharos-inset px-3 py-3">
      <h3 id={`same-ticker-${coin.id}`} className="pharos-label">
        Other coins using the {coin.symbol} ticker
      </h3>
      <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-muted-foreground">
        {others.map((other) => {
          const clause = firstOneLinerClause(other.oneLiner);
          return (
            <li key={other.id}>
              <Link href={buildStablecoinUrl(other.id)} className={INLINE_LINK_CLASS}>
                {formatCoinDisplayLabel(other)}
              </Link>
              {` · ${STABLECOIN_STATUS_LABELS[other.status ?? "active"]} · ${
                PEG_LABELS_SHORT[other.flags.pegCurrency] ?? other.flags.pegCurrency
              }`}
              {clause ? `. ${clause}.` : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
