import type { Metadata } from "next";
import { HomeAltClient } from "@/components/homepage/home-alt-client";
import { HomeBlogBanner } from "@/components/homepage/home-blog-banner";
import { HomeAltHero } from "@/components/homepage/home-alt-hero";
import { HomeApiStrip } from "@/components/homepage/home-media-strip";
import { HomeMediaStrip } from "@/components/homepage/home-media-strip";
import { JsonLdScript } from "@/components/json-ld-script";
import {
  buildCollectionItemListJsonLd,
  buildStablecoinItemListEntries,
  resolveJsonLdRasterImageUrl,
  safeJsonLd,
  type StablecoinItemListEntryInput,
} from "@/lib/json-ld";
import { buildPageMetadata, getPageSocialPreview } from "@/lib/page-metadata";
import { SITE_ALTERNATE_NAMES, SITE_NAME } from "@/lib/site-identity";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getLogoSrc, logosById } from "@/lib/logos";
import { DataBootstrapScript } from "@/components/data-bootstrap-script";
import { getHomepageHeroSnapshot, getHomepageOverviewPreview } from "@/lib/homepage-static-snapshot";
import { getHomepageDataBootstrapJson } from "@/lib/data-bootstrap-script";
import { HomepageEvidenceProvider } from "@/lib/homepage-evidence";
import {
  CORE_AGGREGATE_STABLECOIN_COUNT,
  DEAD_STABLECOIN_COUNT,
  HOMEPAGE_TOP_CORE_STABLECOINS,
} from "@/lib/stablecoin-static-data";
import { HEADLINE_STABLECOIN_COUNT, HEADLINE_STABLECOIN_LABEL } from "@/lib/universe-vocabulary";

// Build-time reference clock for the hero's static-fallback age gate. The
// statically exported page renders once at build; the client re-evaluates
// expiry with its own clock after hydration (see HomeAltHero).
const HERO_FALLBACK_SELECTED_AT_MS = Date.now();

export const metadata: Metadata = buildPageMetadata({
  title: "Pharos Watch: Stablecoin Analytics & Safety Scores",
  titleAbsolute: true,
  description: `Live peg, Safety Score, liquidity and freeze data for ${HEADLINE_STABLECOIN_COUNT} ${HEADLINE_STABLECOIN_LABEL}, with depeg alerts, reserve evidence and a record of ${DEAD_STABLECOIN_COUNT} failed coins.`,
  canonical: "/",
});

const HOMEPAGE_WEBAPP_DESCRIPTION =
  "Independent stablecoin intelligence: inspect backing, exit liquidity, control and shared risks, follow peg incidents, and learn from historical failures.";

function resolveHomepageCoinImage(coinId: string): string | undefined {
  const logoSrc = getLogoSrc(logosById, coinId);
  if (!logoSrc) return undefined;
  let previewUrl: string | undefined;
  try {
    previewUrl = getPageSocialPreview(buildStablecoinUrl(coinId)).url;
  } catch {
    previewUrl = undefined;
  }
  return resolveJsonLdRasterImageUrl(logoSrc, previewUrl);
}

export default async function HomePage() {
  const total = CORE_AGGREGATE_STABLECOIN_COUNT;
  const heroSnapshot = await getHomepageHeroSnapshot();
  const overviewPreview = getHomepageOverviewPreview();

  // Align ItemList entries with the actual SSR preview links (or the 8-coin
  // static profile directory when the dated preview is withheld) so zero items
  // lack a rendered static link on the page.
  const itemListCoins: readonly StablecoinItemListEntryInput[] = overviewPreview
    ? overviewPreview.rows
    : HOMEPAGE_TOP_CORE_STABLECOINS.slice(0, 8);
  const itemListEntries = buildStablecoinItemListEntries(itemListCoins, {
    resolveUrl: (coin) => `${SITE_URL}${buildStablecoinUrl(coin.id)}`,
    resolveImage: (coin) => resolveHomepageCoinImage(coin.id),
  });

  return (
    <div className="space-y-5 sm:space-y-6">
      <DataBootstrapScript targetId="pharos-home-data-bootstrap" json={getHomepageDataBootstrapJson()} />
      <JsonLdScript
        json={safeJsonLd([
          ...buildCollectionItemListJsonLd({
            url: `${SITE_URL}/`,
            collectionId: `${SITE_URL}/#collection`,
            itemListId: `${SITE_URL}/#homepage-itemlist`,
            name: SITE_NAME,
            description: `${total} core stablecoins tracked by Pharos across supported chains.`,
            itemListName: `${itemListCoins.length} Core Stablecoins Tracked by Pharos`,
            itemListDescription: `${itemListCoins.length} of ${total} core stablecoins tracked by Pharos, in Pharos display order.`,
            itemListOrder: "https://schema.org/ItemListUnordered",
            entries: itemListEntries,
          }),
          {
            "@context": "https://schema.org",
            "@type": "WebApplication",
            "@id": `${SITE_URL}#webapp`,
            name: SITE_NAME,
            alternateName: SITE_ALTERNATE_NAMES,
            url: `${SITE_URL}/`,
            applicationCategory: "FinanceApplication",
            operatingSystem: "Web",
            description: HOMEPAGE_WEBAPP_DESCRIPTION,
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
            creator: { "@id": `${SITE_URL}#person-tokenbrice` },
          },
        ])}
      />
      <HomepageEvidenceProvider>
        <HomeAltHero snapshot={heroSnapshot} fallbackSelectedAtMs={HERO_FALLBACK_SELECTED_AT_MS} />
      </HomepageEvidenceProvider>
      <HomeAltClient blogBanner={<HomeBlogBanner />} overviewPreview={overviewPreview}>
        <div className="mt-3 grid gap-3 sm:mt-4 lg:flex lg:gap-4">
          <HomeMediaStrip />
          <HomeApiStrip />
        </div>
      </HomeAltClient>
    </div>
  );
}
