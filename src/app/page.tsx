import type { Metadata } from "next";
import { HomeAltClient } from "@/components/homepage/home-alt-client";
import { HomeBlogBanner } from "@/components/homepage/home-blog-banner";
import { HomeAltHero } from "@/components/homepage/home-alt-hero";
import { HomeApiStrip } from "@/components/homepage/home-api-strip";
import { HomeMediaStrip } from "@/components/homepage/home-media-strip";
import { JsonLdScript } from "@/components/json-ld-script";
import { buildCollectionItemListJsonLd, buildStablecoinItemListEntries, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getLogoSrc, logosById } from "@/lib/logos";
import { getHomepageHeroSnapshot, getHomepageOverviewPreview } from "@/lib/homepage-static-snapshot";
import { DATA_BOOTSTRAP_SCRIPT_SRC, getHomepageDataBootstrapJson } from "@/lib/data-bootstrap-script";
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

export default async function HomePage() {
  const total = CORE_AGGREGATE_STABLECOIN_COUNT;
  const heroSnapshot = await getHomepageHeroSnapshot();

  // First 20 core stablecoins in curated order for ItemList schema
  const itemListEntries = buildStablecoinItemListEntries(HOMEPAGE_TOP_CORE_STABLECOINS, {
    resolveUrl: (coin) => `${SITE_URL}${buildStablecoinUrl(coin.id)}`,
    resolveImage: (coin) => {
      const logoSrc = getLogoSrc(logosById, coin.id);
      return logoSrc ? `${SITE_URL}${logoSrc}` : undefined;
    },
  });

  return (
    <div className="space-y-5 sm:space-y-6">
      <script
        id="pharos-home-data-bootstrap"
        type="application/json"
        dangerouslySetInnerHTML={{ __html: getHomepageDataBootstrapJson() }}
      />
      <script src={DATA_BOOTSTRAP_SCRIPT_SRC} data-bootstrap-target="pharos-home-data-bootstrap" defer />
      <JsonLdScript
        json={safeJsonLd(
            buildCollectionItemListJsonLd({
              url: SITE_URL,
              collectionId: `${SITE_URL}/#collection`,
              itemListId: `${SITE_URL}/#homepage-itemlist`,
              name: "Pharos - Stablecoin Analytics Dashboard",
              description: `${total} core stablecoins tracked by Pharos across supported chains.`,
              itemListName: "20 Core Stablecoins Tracked by Pharos",
              itemListDescription: `20 of ${total} core stablecoins tracked by Pharos, in Pharos display order.`,
              itemListOrder: "https://schema.org/ItemListUnordered",
              entries: itemListEntries,
            }),
          )}
      />
      <HomepageEvidenceProvider>
        <HomeAltHero snapshot={heroSnapshot} fallbackSelectedAtMs={HERO_FALLBACK_SELECTED_AT_MS} />
      </HomepageEvidenceProvider>
      <HomeAltClient blogBanner={<HomeBlogBanner />} overviewPreview={getHomepageOverviewPreview()}>
        <div className="mt-3 grid gap-3 sm:mt-4 lg:flex lg:gap-4">
          <HomeMediaStrip />
          <HomeApiStrip />
        </div>
      </HomeAltClient>
    </div>
  );
}
