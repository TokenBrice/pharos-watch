import Link from "next/link";
import { CANONICAL_ENTITIES, CANONICAL_ENTITY_BY_ID } from "@shared/lib/entities";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { LOAN_COLLATERAL_DISCLAIMER } from "@shared/lib/loan-collateral-exposure";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { canonicalTronAddress } from "@shared/lib/tron-address";
import { CHAIN_META } from "@shared/types/chain-identity";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { SeeAlsoFooter, type SeeAlsoLink } from "@/components/see-also-footer";
import { ShareButton } from "@/components/share-button";
import {
  EntityBorrowMarketsSection,
  type EntityBorrowMarketDisplayRow,
} from "@/components/entities/entity-borrow-markets-section";
import { EntityExposuresTable } from "@/components/entities/entity-exposures-table";
import { EntityHeaderCard } from "@/components/entities/entity-header-card";
import { EntityIndirectExposuresSection } from "@/components/entities/entity-indirect-exposures-section";
import { EntityOracleFeedsSection } from "@/components/entities/entity-oracle-feeds-section";
import { safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata, composeDescription } from "@/lib/page-metadata";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  REGULATORY_PERIMETER_LABELS,
  buildEntityHubData,
  buildEntityHubJsonLd,
  buildEntityUrl,
  formatJurisdictionName,
  isEntityHubIndexable,
  type EntityBorrowMarketRow,
  type EntityHubData,
} from "@/lib/entities/hub-model";

type SectionId = "exposures" | "indirect-exposures" | "oracle-feeds" | "borrow-markets";

const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const TRON_BASE58_PATTERN = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

function resolveBorrowMarketDisplayRow(row: EntityBorrowMarketRow): EntityBorrowMarketDisplayRow {
  const chainName = CHAIN_META[row.record.chain]?.name ?? row.record.chain;
  const contractRoleLabel: "Vault contract" | "Coin contract" =
    row.record.exposureKind === "lender-vault-collateral-book" ? "Vault contract" : "Coin contract";
  const address = row.record.vaultOrMarketAddress?.trim();
  if (!address) {
    return { ...row, chainName, explorerUrl: null, contractRoleLabel };
  }

  const chainType = CHAIN_META[row.record.chain]?.type;
  if (chainType === "evm" && !EVM_ADDRESS_PATTERN.test(address)) {
    return { ...row, chainName, explorerUrl: null, contractRoleLabel };
  }
  if (
    chainType === "tron" &&
    (!TRON_BASE58_PATTERN.test(address) || canonicalTronAddress(address) === null)
  ) {
    return { ...row, chainName, explorerUrl: null, contractRoleLabel };
  }

  const coinMeta = TRACKED_META_BY_ID.get(row.coinId);
  if (coinMeta) {
    const deployments = [...(coinMeta.contracts ?? []), ...(coinMeta.tradedContracts ?? [])];
    const matchingChains = deployments
      .filter((deployment) =>
        chainType === "tron"
          ? deployment.address === address
          : deployment.address.toLowerCase() === address.toLowerCase(),
      )
      .map((deployment) => deployment.chain);
    if (matchingChains.length > 0 && !matchingChains.includes(row.record.chain)) {
      return { ...row, chainName, explorerUrl: null, contractRoleLabel };
    }
  }

  const explorerUrl = buildExplorerUrl({
    chainKey: row.record.chain,
    entityType: "contract",
    value: address,
  });
  return { ...row, chainName, explorerUrl, contractRoleLabel };
}

const SEE_ALSO_LINKS: readonly SeeAlsoLink[] = [
  {
    href: "/portfolio/",
    label: "Portfolio",
    description: "Inspect entity and custody concentration across your own stablecoin holdings.",
  },
  {
    href: "/dependency-map/",
    label: "Dependency Map",
    description: "Trace upstream collateral and protocol linkages across tracked stablecoins.",
  },
  {
    href: "/compliance/",
    label: "Compliance",
    description: "Compare EU MiCA and US GENIUS Act regulatory posture across issuers.",
  },
  {
    href: "/entities/",
    label: "All Issuers & Custodians",
    description: "Browse every tracked legal entity, custodian, attestor, and infrastructure network.",
  },
];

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
  const borrowSentence =
    borrowCount > 0
      ? `Includes ${borrowCount} informational non-scoring borrow-market ${borrowCount === 1 ? "record" : "records"}.`
      : null;
  return composeDescription(
    [
      [
        `${legalName} (${perimeterLabel}): ring-fenced stablecoin custody, issuer, and infrastructure exposure across ${coinClause}.`,
        `${legalName} (${perimeterLabel}): stablecoin custody, issuer, and infrastructure exposure across ${coinClause}.`,
        `${legalName} (${perimeterLabel}): stablecoin counterparty exposure across ${coinClause}.`,
        `${legalName}: ring-fenced stablecoin custody, issuer, and infrastructure exposure across ${coinClause}.`,
        `${legalName}: stablecoin custody, issuer, and counterparty exposure across ${coinClause}.`,
        `${legalName}: ring-fenced stablecoin exposure across ${coinClause}.`,
        `${legalName}: stablecoin exposure across ${coinClause}.`,
      ],
      borrowSentence,
      "Inspect tracked reserves, issuer roles, and counterparty exposure on Pharos.",
    ],
    160,
  );
}

function formatRoleList(roles: EntityHubData["entity"]["roles"]): string {
  const labels = roles.slice(0, 3).map((role) => ENTITY_ROLE_LABELS[role].toLowerCase());
  if (labels.length === 0) return "counterparty";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function buildEntityDeck(data: EntityHubData): string {
  const { entity } = data;
  const jurisdictionName = formatJurisdictionName(entity.jurisdiction);
  const rolePhrase = formatRoleList(entity.roles);

  let subject: string;
  if (entity.kind === "protocol-network") {
    subject = `Multi-chain ${rolePhrase}`;
  } else if (entity.kind === "sovereign-issuer") {
    subject =
      entity.jurisdiction !== "unknown" && entity.jurisdiction !== "multi-chain"
        ? `${jurisdictionName} sovereign issuer`
        : "Sovereign issuer";
  } else if (entity.jurisdiction !== "unknown" && entity.jurisdiction !== "multi-chain") {
    subject = `${jurisdictionName}-based ${rolePhrase}`;
  } else {
    subject = `${ENTITY_KIND_LABELS[entity.kind]} acting as ${rolePhrase}`;
  }

  const reachParts: string[] = [];
  if (data.activeDirectCoinCount > 0) {
    reachParts.push(
      `${data.activeDirectCoinCount} active tracked ${data.activeDirectCoinCount === 1 ? "stablecoin" : "stablecoins"}`,
    );
  } else if (data.totalDirectCoinCount > 0) {
    reachParts.push(
      `${data.totalDirectCoinCount} tracked ${data.totalDirectCoinCount === 1 ? "stablecoin record" : "stablecoin records"}`,
    );
  }
  if (data.sharedOracleFeedCount > 0) {
    reachParts.push(
      `${data.sharedOracleFeedCount} shared oracle ${data.sharedOracleFeedCount === 1 ? "feed" : "feeds"}`,
    );
  }
  if (data.totalBorrowMarketRecordCount > 0) {
    reachParts.push(
      `${data.totalBorrowMarketRecordCount} non-scoring borrow-market ${data.totalBorrowMarketRecordCount === 1 ? "record" : "records"}`,
    );
  }
  if (data.indirectCoinCount > 0 && reachParts.length === 0) {
    reachParts.push(
      `${data.indirectCoinCount} indirect look-through ${data.indirectCoinCount === 1 ? "reference" : "references"}`,
    );
  }

  if (reachParts.length === 0) {
    return `${subject} tracked in the ring-fenced Pharos entity registry.`;
  }
  const reachPhrase =
    reachParts.length === 1
      ? reachParts[0]
      : reachParts.length === 2
        ? `${reachParts[0]} and ${reachParts[1]}`
        : `${reachParts.slice(0, -1).join(", ")}, and ${reachParts[reachParts.length - 1]}`;

  return `${subject} linked to ${reachPhrase}.`;
}

function getSectionOrder(primarySection: EntityHubData["primarySection"]): readonly SectionId[] {
  if (primarySection === "borrow-markets") {
    return ["borrow-markets", "exposures", "indirect-exposures", "oracle-feeds"];
  }
  if (primarySection === "oracle-feeds") {
    return ["oracle-feeds", "exposures", "indirect-exposures", "borrow-markets"];
  }
  return ["exposures", "indirect-exposures", "oracle-feeds", "borrow-markets"];
}

function renderEntityHubPage(
  { data, fullEntity }: { data: EntityHubData; fullEntity: NonNullable<ReturnType<typeof CANONICAL_ENTITY_BY_ID.get>> },
  slug: string,
) {
  const jsonLd = buildEntityHubJsonLd(data);
  const sectionOrder = getSectionOrder(data.primarySection);
  const hasOtherSections =
    data.indirectRows.length > 0 ||
    data.sharedOracleFeeds.length > 0 ||
    data.borrowMarketRows.length > 0;

  const jumpMeta: Record<SectionId, { label: string; count: number }> = {
    exposures: { label: "Direct exposures", count: data.unifiedDirectRows.length },
    "indirect-exposures": { label: "Indirect references", count: data.indirectRows.length },
    "oracle-feeds": { label: "Shared oracle feeds", count: data.sharedOracleFeeds.length },
    "borrow-markets": { label: "Borrow markets", count: data.borrowMarketRows.length },
  };
  const nonEmptyJumpSections = sectionOrder
    .map((id) => ({ id, ...jumpMeta[id] }))
    .filter((section) => section.count > 0);
  const showJumpLinks = nonEmptyJumpSections.length >= 2;
  const showProtocolScreenerCta =
    data.entity.kind === "protocol-network" && Boolean(data.screenerHref);
  const borrowMarketDisplayRows = data.borrowMarketRows.map(resolveBorrowMarketDisplayRow);

  return (
    <>
      <FeaturePageShell
        breadcrumbName={data.entity.displayName}
        path={buildEntityUrl(slug)}
        breadcrumbItems={[
          { name: "Home", url: "/" },
          { name: "Issuers & Custodians", url: "/entities/" },
          { name: data.entity.displayName, url: buildEntityUrl(slug) },
        ]}
        backLink={{ href: "/entities/", label: "All issuers & custodians" }}
        title={data.entity.displayName}
        header="instrument"
        headerActions={<ShareButton />}
        leadParagraphs={[
          buildEntityDeck(data),
          "Exposures reflect exact canonical legal-entity and protocol bindings. Distinct legal subsidiaries remain ring-fenced, unmeasured custody shares stay explicitly undisclosed, and borrow-market collateral records remain informational and non-scoring.",
        ]}
      >
        <EntityHeaderCard data={data} />

        {showJumpLinks || showProtocolScreenerCta ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {showJumpLinks ? (
              <nav aria-label="Jump to section" className="flex flex-wrap items-center gap-2">
                <span className="pharos-label mr-1">Jump to</span>
                {nonEmptyJumpSections.map((section) => (
                  <a
                    key={section.id}
                    href={`#${section.id}`}
                    className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center gap-1.5 px-3 text-xs font-medium sm:min-h-8"
                  >
                    <span>{section.label}</span>
                    <span className="pharos-numeric text-2xs text-muted-foreground">
                      ({section.count})
                    </span>
                  </a>
                ))}
              </nav>
            ) : (
              <div />
            )}

            {showProtocolScreenerCta && data.screenerHref ? (
              <Link
                href={data.screenerHref}
                prefetch={false}
                className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
              >
                All linked coins in Screener
              </Link>
            ) : null}
          </div>
        ) : null}

        {sectionOrder.map((sectionId) => {
          if (sectionId === "exposures") {
            return (
              <EntityExposuresTable
                key={sectionId}
                entityName={data.entity.displayName}
                entityRoles={data.entity.roles}
                entityKind={data.entity.kind}
                rows={data.unifiedDirectRows}
                screenerHref={data.screenerHref}
                screenerCustodyHref={data.screenerCustodyHref}
                hasOtherSections={hasOtherSections}
              />
            );
          }
          if (sectionId === "indirect-exposures") {
            return (
              <EntityIndirectExposuresSection
                key={sectionId}
                entityName={data.entity.displayName}
                rows={data.indirectRows}
              />
            );
          }
          if (sectionId === "oracle-feeds") {
            return (
              <EntityOracleFeedsSection
                key={sectionId}
                entityName={data.entity.displayName}
                feeds={data.sharedOracleFeeds}
              />
            );
          }
          return (
            <EntityBorrowMarketsSection
              key={sectionId}
              entityName={data.entity.displayName}
              rows={borrowMarketDisplayRows}
              disclaimer={LOAN_COLLATERAL_DISCLAIMER}
            />
          );
        })}

        <DisclosurePanel
          variant="inset"
          summary={`Registry provenance & sources (${fullEntity.sources.length})`}
        >
          <div className="space-y-2 text-xs text-muted-foreground">
            <p>
              Reviewed <span className="pharos-numeric text-foreground">{data.reviewedAt}</span>.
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
        </DisclosurePanel>

        <SeeAlsoFooter links={SEE_ALSO_LINKS} />
      </FeaturePageShell>
      <JsonLdScript json={safeJsonLd(jsonLd)} />
    </>
  );
}

const route = createStaticSlugRoute({
  paramKey: "slug",
  pages: CANONICAL_ENTITIES,
  getSlug: (entity) => entity.id,
  getPage: (slug) => {
    const data = buildEntityHubData(slug);
    const fullEntity = CANONICAL_ENTITY_BY_ID.get(slug);
    return data && fullEntity ? { data, fullEntity } : undefined;
  },
  metadata: ({ data }, slug) => {
    const perimeterLabel = REGULATORY_PERIMETER_LABELS[data.entity.regulatoryPerimeter];
    const kindLabel = ENTITY_KIND_LABELS[data.entity.kind];
    return buildPageMetadata({
      title: buildEntityPageTitle(data.entity.displayName, kindLabel),
      description: buildEntityDescription(
        data.entity.legalName,
        perimeterLabel,
        data.activeDirectCoinCount,
        data.borrowMarketRows.length,
      ),
      canonical: buildEntityUrl(slug),
      robots: isEntityHubIndexable(slug) ? undefined : { index: false, follow: true },
    });
  },
  missingTitle: "Entity Not Found",
  render: renderEntityHubPage,
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
