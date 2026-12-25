import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CANONICAL_ENTITIES, CANONICAL_ENTITY_BY_ID } from "@shared/lib/entities";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { ShareButton } from "@/components/share-button";
import { ModuleDisclosure } from "@/components/stablecoin-detail/module-disclosure";
import { EntityBorrowMarketsSection } from "@/components/entities/entity-borrow-markets-section";
import { EntityExposuresTable } from "@/components/entities/entity-exposures-table";
import { EntityHeaderCard } from "@/components/entities/entity-header-card";
import { EntityOracleFeedsSection } from "@/components/entities/entity-oracle-feeds-section";
import { safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import {
  ENTITY_KIND_LABELS,
  REGULATORY_PERIMETER_LABELS,
  buildEntityHubData,
  buildEntityHubJsonLd,
  buildEntityUrl,
  isEntityHubIndexable,
} from "@/lib/entities/hub-model";

export function generateStaticParams() {
  return CANONICAL_ENTITIES.map((entity) => ({ slug: entity.id }));
}

function buildEntityPageTitle(displayName: string, kindLabel: string): string {
  const candidates = [
    `${displayName}: Stablecoin Counterparty & Exposure Hub`,
    `${displayName}: Stablecoin Exposure Hub`,
    `${displayName} (${kindLabel})`,
    displayName,
  ];
  return candidates.find((candidate) => candidate.length <= 61) ?? displayName.slice(0, 61);
}

function buildEntityDescription(
  legalName: string,
  perimeterLabel: string,
  activeCoinCount: number,
  borrowCount: number,
): string {
  const coinClause =
    activeCoinCount > 0
      ? `${activeCoinCount} active tracked ${activeCoinCount === 1 ? "stablecoin" : "stablecoins"}`
      : "tracked stablecoin registry records";
  const borrowClause =
    borrowCount > 0
      ? ` Includes ${borrowCount} informational non-scoring borrow-market records.`
      : "";
  const full = `${legalName} (${perimeterLabel}): ring-fenced stablecoin custody, issuer, and infrastructure exposure across ${coinClause}.${borrowClause}`;
  return full.length <= 160 ? full : full.slice(0, 157).trimEnd() + "...";
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = buildEntityHubData(slug);
  if (!data) {
    return {
      title: "Entity Not Found",
      robots: { index: false },
    };
  }
  const perimeterLabel = REGULATORY_PERIMETER_LABELS[data.entity.regulatoryPerimeter];
  const kindLabel = ENTITY_KIND_LABELS[data.entity.kind];
  return buildPageMetadata({
    title: buildEntityPageTitle(data.entity.displayName, kindLabel),
    description: buildEntityDescription(
      data.entity.legalName,
      perimeterLabel,
      data.activeCoinCount,
      data.borrowMarketRows.length,
    ),
    canonical: buildEntityUrl(slug),
    robots: isEntityHubIndexable(slug) ? undefined : { index: false, follow: true },
  });
}

export default async function EntityHubPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const data = buildEntityHubData(slug);
  const fullEntity = CANONICAL_ENTITY_BY_ID.get(slug);
  if (!data || !fullEntity) notFound();

  const perimeterLabel = REGULATORY_PERIMETER_LABELS[data.entity.regulatoryPerimeter];
  const jsonLd = buildEntityHubJsonLd(data);
  const screenerHref = data.directCustodianCoinCount > 0
    ? `/screener/?custodians=${encodeURIComponent(data.entity.id)}`
    : `/screener/?entities=${encodeURIComponent(data.entity.id)}`;

  return (
    <>
      <FeaturePageShell
        breadcrumbName={data.entity.displayName}
        path={buildEntityUrl(slug)}
        breadcrumbItems={[
          { name: "Home", url: "/" },
          { name: "Entities", url: "/entities/" },
          { name: data.entity.displayName, url: buildEntityUrl(slug) },
        ]}
        title={data.entity.displayName}
        header="instrument"
        headerActions={<ShareButton />}
        leadParagraphs={[
          `${data.entity.legalName} (${perimeterLabel}) counterparty and infrastructure hub.`,
          `Exposures are matched by exact canonical legal-entity and protocol bindings. Distinct legal subsidiaries remain ring-fenced, unmeasured custody shares stay explicitly undisclosed, and borrow-market collateral records remain informational and non-scoring.`,
        ]}
      >
        <EntityHeaderCard data={data} />

        <EntityExposuresTable entityName={data.entity.displayName} roleGroups={data.roleGroups} />

        <EntityOracleFeedsSection entityName={data.entity.displayName} feeds={data.sharedOracleFeeds} />

        <EntityBorrowMarketsSection entityName={data.entity.displayName} rows={data.borrowMarketRows} />

        <section className="rounded-xl border border-border/60 bg-muted/20 px-4 py-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="pharos-label">Cross-surface checks</p>
              <p className="text-sm text-muted-foreground">
                Filter these exposed stablecoins in the Screener or inspect your own holdings&apos; entity concentration in Portfolio.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                href={screenerHref}
                className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
              >
                Open in Screener
              </Link>
              <Link
                href="/portfolio/"
                className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
              >
                Check Portfolio exposure
              </Link>
              <Link
                href="/entities/"
                className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
              >
                All entities
              </Link>
            </div>
          </div>
        </section>

        <ModuleDisclosure label="Registry provenance & sources" count={fullEntity.sources.length}>
          <div className="mt-2 space-y-2 text-xs text-muted-foreground">
            <p>
              Reviewed <span className="pharos-numeric text-foreground">{fullEntity.reviewedAt}</span> by{" "}
              <span className="text-foreground">{fullEntity.reviewer}</span>.
            </p>
            <ul className="pharos-source-list space-y-1">
              {fullEntity.sources.map((source) => (
                <li key={source.url}>
                  <a href={source.url} target="_blank" rel="noopener noreferrer">
                    {source.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </ModuleDisclosure>
      </FeaturePageShell>
      <JsonLdScript json={safeJsonLd(jsonLd)} />
    </>
  );
}
