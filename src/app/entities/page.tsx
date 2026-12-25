import type { Metadata } from "next";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { ShareButton } from "@/components/share-button";
import { safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import {
  buildEntityDirectoryJsonLd,
  getAllCorporateGroupFilterOptions,
  getEntityDirectoryEntries,
} from "@/lib/entities/hub-model";
import { EntitiesDirectoryClient } from "./client";

export const metadata: Metadata = buildPageMetadata({
  title: "Entities & Infrastructure Directory",
  description:
    "Explore ring-fenced custodians, regulated issuers, attestors, oracle networks, bridge rails, and lending protocols across tracked stablecoins.",
  canonical: "/entities/",
});

export default function EntitiesPage() {
  const entries = getEntityDirectoryEntries();
  const corporateGroups = getAllCorporateGroupFilterOptions();
  const jurisdictions = [...new Set(entries.map((entry) => entry.jurisdiction))].sort();
  const jsonLd = buildEntityDirectoryJsonLd(entries);

  return (
    <FeaturePageShell
      breadcrumbName="Entities"
      path="/entities/"
      title="Entities & Infrastructure"
      header="instrument"
      headerActions={<ShareButton />}
      leadParagraphs={[
        "Ring-fenced legal entities, regulated custodians, issuers, and shared infrastructure behind tracked stablecoins.",
        "Distinct legal subsidiaries across jurisdictions and regulatory perimeters stay separate. Corporate groups appear for navigation and informational rollups only, and unmeasured custody shares stay explicitly undisclosed.",
      ]}
      preface={<JsonLdScript json={safeJsonLd(jsonLd)} />}
    >
      <EntitiesDirectoryClient
        entries={entries}
        corporateGroups={corporateGroups}
        jurisdictions={jurisdictions}
      />
    </FeaturePageShell>
  );
}
