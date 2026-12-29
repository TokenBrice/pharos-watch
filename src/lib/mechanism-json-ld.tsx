import sitemapDates from "@/generated/sitemap-dates.json";
import {
  getMechanismArchetypeLabel,
  getMechanismArchetypeOneLiner,
  getMechanismExplainerPath,
} from "@shared/lib/classification";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { MECHANISM_ARCHETYPE_VALUES, type MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import { JsonLdScript } from "@/components/json-ld-script";
import { buildArticleJsonLd, PHAROS_PERSON_TOKENBRICE_NODE, safeJsonLd } from "@/lib/json-ld";
import { ARCHETYPE_CONTENT } from "@/lib/mechanism-explainers";
import { getPageSocialPreview } from "@/lib/page-metadata";

/**
 * Build a `DefinedTermSet` document describing the tracked mechanism
 * archetypes. Emitted on the `/learn/mechanisms/` hub so search engines see
 * the page as a glossary of mechanism designs.
 */
export function buildDefinedTermSetJsonLd(): Record<string, unknown> {
  const hubUrl = `${SITE_ORIGIN}/learn/mechanisms/`;
  return {
    "@context": "https://schema.org",
    "@type": "DefinedTermSet",
    "@id": hubUrl,
    name: "Stablecoin Mechanism Archetypes",
    description: `${MECHANISM_ARCHETYPE_VALUES.length} mechanism archetypes covering every stablecoin design Pharos tracks.`,
    url: hubUrl,
    hasDefinedTerm: MECHANISM_ARCHETYPE_VALUES.map((archetype: MechanismArchetype) => ({
      "@type": "DefinedTerm",
      "@id": `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}#term`,
      name: getMechanismArchetypeLabel(archetype),
      termCode: archetype,
      description: getMechanismArchetypeOneLiner(archetype),
      inDefinedTermSet: hubUrl,
      url: `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}`,
    })),
  };
}

// First-publish date for the mechanism explainer cluster (git: 9de91c809,
// the commit that added src/app/learn/mechanisms). Archetypes added later carry
// their own first-publish date so a page's `datePublished` never predates its
// route. `dateModified` comes from the git-derived sitemap date for the cluster,
// so it only moves when the explainer content actually changes — not on every build.
const MECHANISM_EXPLAINER_DATE_PUBLISHED = "2026-05-16T00:00:00Z";
const MECHANISM_ARCHETYPE_PUBLISHED_AT: Record<MechanismArchetype, string> = {
  "fiat-cash": MECHANISM_EXPLAINER_DATE_PUBLISHED,
  tbill: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  cdp: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  "synthetic-delta-neutral": MECHANISM_EXPLAINER_DATE_PUBLISHED,
  algorithmic: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  "rwa-credit-fund": "2026-05-20T00:00:00Z",
  "commodity-claim": "2026-08-08T00:00:00Z",
  "ucits-trs-fund": "2026-10-02T00:00:00Z",
  "shared-reserve": "2026-10-02T00:00:00Z",
  "protocol-position": "2026-10-02T00:00:00Z",
};

function getMechanismExplainerDateModified(archetype: MechanismArchetype): string {
  const path = getMechanismExplainerPath(archetype);
  const published = MECHANISM_ARCHETYPE_PUBLISHED_AT[archetype];
  const dates = sitemapDates as Record<string, string>;
  const candidate = dates[path] ?? dates["/learn/mechanisms/"] ?? published;
  return Date.parse(candidate) >= Date.parse(published) ? candidate : published;
}

/**
 * Build an `Article` JSON-LD document for a per-archetype explainer page.
 */
export function buildArchetypeArticleJsonLd(archetype: MechanismArchetype): Record<string, unknown> {
  const path = getMechanismExplainerPath(archetype);
  const url = `${SITE_ORIGIN}${path}`;
  // Author and publisher reference the root `#organization` node instead of an inline Organization.
  // `#article` and the hub's `#term` stay distinct nodes; the Article is about the term.
  return buildArticleJsonLd({
    id: `${url}#article`,
    headline: `${getMechanismArchetypeLabel(archetype)} stablecoins, explained`,
    description: getMechanismArchetypeOneLiner(archetype),
    url,
    mainEntityOfPage: url,
    image: `${SITE_ORIGIN}${getPageSocialPreview(path).url}`,
    inLanguage: "en",
    datePublished: MECHANISM_ARCHETYPE_PUBLISHED_AT[archetype],
    dateModified: getMechanismExplainerDateModified(archetype),
    extra: {
      editor: { "@id": PHAROS_PERSON_TOKENBRICE_NODE["@id"] },
      citation: ARCHETYPE_CONTENT[archetype].sources.map(({ label, href }) => ({
        "@type": "CreativeWork", name: label, url: href,
      })),
      isPartOf: `${SITE_ORIGIN}/learn/mechanisms/`,
      about: {
        "@type": "DefinedTerm",
        "@id": `${url}#term`,
        name: getMechanismArchetypeLabel(archetype),
        termCode: archetype,
      },
    },
  });
}

/**
 * `<script type="application/ld+json">` component for the mechanism hub
 * page. Emits the `DefinedTermSet` document covering every tracked archetype.
 */
export function MechanismJsonLd() {
  return <JsonLdScript json={safeJsonLd(buildDefinedTermSetJsonLd())} />;
}
