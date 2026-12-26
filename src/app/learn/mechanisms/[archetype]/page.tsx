import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import {
  getMechanismArchetypeLabel,
  getMechanismExplainerPath,
} from "@shared/lib/classification";
import { JsonLdScript } from "@/components/json-ld-script";
import { PHAROS_PERSON_TOKENBRICE_NODE, safeJsonLd } from "@/lib/json-ld";
import { buildArchetypeArticleJsonLd, buildPageMetadata } from "@/lib/page-metadata";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { MECHANISM_EXPLAINER_TITLES } from "@/lib/mechanism-explainer-registry";
import { LearnPageShell } from "../../_shared/learn-page-shell";
import { ARCHETYPE_CONTENT } from "@/lib/mechanism-explainers";
import { LearnEditorByline } from "../../case-studies/case-study-meta";
import { ArchetypeExplainerBody } from "../explainer-shell";
import { stripEngineVersionPrefixes } from "../explainer-prose";

const ARCHETYPE_BY_SLUG = new Map<string, MechanismArchetype>(
  MECHANISM_ARCHETYPE_VALUES.map((archetype) => [archetype, archetype]),
);

const DESCRIPTION_BY_ARCHETYPE: Record<MechanismArchetype, string> = {
  "fiat-cash":
    "Fiat-backed stablecoins hold cash, Treasury bills, and short-term debt off-chain and mint 1:1 against deposits. See how the model works and which coins use it.",
  tbill:
    "Treasury-backed tokens use rising-NAV shares or stable $1 units with separate yield distribution. Learn both price models, redemption rails, and tracked examples.",
  cdp:
    "CDP stablecoins are minted as debt against onchain collateral, then kept on peg through liquidations and rate fees. Read how the design works and where it breaks.",
  "synthetic-delta-neutral":
    "Delta-neutral stablecoins offset economic exposures through perp-short or on-chain borrow-and-stake strategies. Read how each variant works and where its risks differ.",
  algorithmic:
    "Algorithmic mechanisms use programmatic peg defense with design-specific collateral. Compare current collateralized variants with historical UST-style mint/burn.",
  "rwa-credit-fund":
    "Tokenized credit funds wrap private credit and CLO portfolios in an on-chain fund share. Learn the NAV mechanics, redemption gates, and credit risks.",
  "commodity-claim":
    "Gold and silver tokens are claims on specific vaulted bars, not on dollars. Learn how allocation, title, vault custody, bar-list audits, and physical redemption work.",
  "ucits-trs-fund":
    "UCITS fund tokens combine physical securities and total-return swaps. Learn how proportional fund claims, NAV reconciliation, collateral and default recovery differ from cash.",
  "shared-reserve":
    "Shared reserve stablecoins issue several liabilities against one pool. Learn why exchange access does not prove exclusive backing, liability coverage or legal priority.",
  "protocol-position":
    "Protocol position dollars rely on bridge, vault or module claims. Learn how local custody, circular exposures and recovery remain distinct from underlying stablecoin reserves.",
};

function renderArchetypeExplainer(slug: MechanismArchetype) {
  const content = ARCHETYPE_CONTENT[slug];
  const label = getMechanismArchetypeLabel(slug);
  const explainerPath = getMechanismExplainerPath(slug);
  const article = {
    ...buildArchetypeArticleJsonLd(slug),
    editor: { "@id": PHAROS_PERSON_TOKENBRICE_NODE["@id"] },
    dateModified: content.lastChecked,
    citation: content.sources.map(({ label, href }) => ({ "@type": "CreativeWork", name: label, url: href })),
  };

  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Mechanisms", url: "/learn/mechanisms/" },
        { name: label, url: explainerPath },
      ]}
      backLink={{ href: "/learn/mechanisms/", label: "All mechanisms" }}
      eyebrow="Mechanism explainer"
      title={content.headline}
      subtitle={stripEngineVersionPrefixes(content.subtitle)}
      headerMeta={
        <p className="pharos-meta">
          <LearnEditorByline />
          {" · Sources checked "}
          <time dateTime={content.lastChecked}>{content.lastChecked}</time>
        </p>
      }
      leadParagraphs={content.lead.map(stripEngineVersionPrefixes)}
    >
      <JsonLdScript json={safeJsonLd(article)} />
      <ArchetypeExplainerBody content={content} />
    </LearnPageShell>
  );
}

const route = createStaticSlugRoute({
  paramKey: "archetype",
  pages: MECHANISM_ARCHETYPE_VALUES,
  pageBySlug: ARCHETYPE_BY_SLUG,
  getSlug: (archetype) => archetype,
  metadata: (slug) => buildPageMetadata({
    title: MECHANISM_EXPLAINER_TITLES[slug],
    description: DESCRIPTION_BY_ARCHETYPE[slug],
    canonical: getMechanismExplainerPath(slug),
  }),
  missingMetadata: { title: "Not Found", robots: { index: false } },
  render: renderArchetypeExplainer,
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
