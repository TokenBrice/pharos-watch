import type { Metadata } from "next";
import Link from "next/link";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { FaqSection } from "@/components/faq-section";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { SeeAlsoFooter } from "@/components/see-also-footer";
import { ShareButton } from "@/components/share-button";
import {
  buildEntityDirectoryJsonLd,
  getEntityDirectoryPayload,
  isEntityHubIndexable,
} from "@/lib/entities/hub-model";
import type { FaqItem } from "@/lib/faq";
import { safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { EntitiesDirectoryClient } from "./client";

export const metadata: Metadata = buildPageMetadata({
  title: "Issuers, Custodians & Stablecoin Infrastructure",
  description:
    "Explore ring-fenced custodians, regulated issuers, attestors, oracle networks, bridge rails, and lending protocols across tracked stablecoins.",
  canonical: "/entities/",
});

const ENTITIES_FAQ_ITEMS: readonly FaqItem[] = [
  {
    question: "Why are subsidiaries of the same corporate group kept as separate rows?",
    answer:
      "Legal ring-fencing, insolvency remoteness, and regulatory oversight attach to the specific legal subsidiary and charter, not the parent brand. Merging a US national trust bank with a Luxembourg EMI or an offshore affiliate would erase different legal claims and failure domains. Corporate groups appear only as informational navigation rollups.",
  },
  {
    question: "What does \"Exposed coin supply\" measure?",
    answer:
      "Exposed coin supply is the combined live circulating supply of active stablecoins with a direct registry link to that entity. It is non-additive across rows and never represents the entity's custody share or dollar balance held; a coin with three named custodians contributes its full circulating supply to each row.",
  },
  {
    question: "Why are many custody shares listed as undisclosed?",
    answer:
      "Under Pharos's ADR-28 rule, unavailable data is never coerced to zero or split equally (1/N) across named providers. Unless an issuer publishes an explicit per-custodian percentage or confirms a sole custodian with zero undisclosed remainder, Pharos records the custody share as undisclosed and draws equal-sized hatched crates.",
  },
  {
    question: "Why do borrow-market collateral disclosures stay non-scoring?",
    answer:
      "Lending protocols such as Morpho, Aave, Euler, and Pendle list stablecoins in borrower-collateral or money-market books that differ from reserve custody or issuer obligation. Pharos surfaces those protocol records for informational visibility while keeping them firewalled from Safety Score v9 and dependency-graph derivation.",
  },
];

export default function EntitiesPage() {
  const payload = getEntityDirectoryPayload();
  const jsonLd = buildEntityDirectoryJsonLd(payload.entries);
  const indexableEntries = [...payload.entries]
    .filter((entry) => isEntityHubIndexable(entry.id))
    .sort((left, right) => left.displayName.localeCompare(right.displayName));

  return (
    <FeaturePageShell
      breadcrumbName="Issuers & Custodians"
      path="/entities/"
      title="Issuers & Custodians"
      header="instrument"
      headerActions={<ShareButton />}
      leadParagraphs={[
        "Who holds, issues, attests, and connects tracked stablecoins — with every legal entity kept separate.",
        "Distinct legal subsidiaries remain ring-fenced across jurisdictions and regulatory perimeters; corporate groups appear for navigation and informational rollups only. Unmeasured custody shares stay explicitly undisclosed rather than estimated, and borrow-market collateral disclosures on lending protocols remain non-scoring and firewalled from Safety Score v9.",
      ]}
      preface={<JsonLdScript json={safeJsonLd(jsonLd)} />}
    >
      <EntitiesDirectoryClient payload={payload} />

      <section
        aria-labelledby="entity-directory-hubs-heading"
        className="pharos-card-shell space-y-3 px-4 py-4 sm:px-5"
      >
        <div className="space-y-1">
          <h2 id="entity-directory-hubs-heading" className="pharos-label">
            Primary issuers, custodians &amp; shared protocol hubs ({indexableEntries.length})
          </h2>
          <p className="text-xs text-muted-foreground">
            Direct links to regulated primary issuers, multi-family custodians, and shared infrastructure hubs. Use the
            directory filters above to search all {payload.entries.length} tracked entities and protocols.
          </p>
        </div>
        <ul className="flex flex-wrap gap-1.5 text-xs">
          {indexableEntries.map((entry) => (
            <li key={entry.id}>
              <Link
                href={entry.href}
                prefetch={false}
                className="pharos-focus-ring inline-flex min-h-11 items-center rounded-md border border-border/55 bg-muted/30 px-2.5 text-muted-foreground transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground sm:min-h-7 sm:px-2"
              >
                {entry.displayName}
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <DisclosurePanel
        variant="inset"
        summary="FAQ: ring-fencing, undisclosed shares & perimeter buckets"
      >
        <FaqSection
          items={ENTITIES_FAQ_ITEMS}
          title="Issuers & custodians FAQ"
          includeJsonLd
        />
      </DisclosurePanel>

      <p className="pharos-meta">
        Registry reviewed {payload.latestReviewedAt}. Live circulating supply and Safety Scores
        refresh from the Pharos API.
      </p>

      <SeeAlsoFooter route="/entities/" />
    </FeaturePageShell>
  );
}
