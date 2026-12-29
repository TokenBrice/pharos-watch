import { BACKING_LABELS, GOVERNANCE_LABELS, LAUNCH_PHASE_LABELS, PEG_LABELS_SHORT, getProfilePegLabel, lacksVerifiedReserveReport } from "@shared/lib/classification";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { formatCoinDisplayLabel, getPublicListingStatusReason } from "@shared/lib/metadata-copy";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { getListingClass, isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { buildPharosOrganizationSummaryNode, resolveJsonLdRasterImageUrl } from "@/lib/json-ld";
import { getPageSocialPreview } from "@/lib/page-metadata";
import {
  buildStablecoinDetailDescription,
  getLatestDatedMilestoneDate,
} from "@/lib/stablecoin-profile-metadata";
import { formatFuzzyDate, isLaunchedAwaitingData } from "@/lib/pre-launch";
import { buildPegLandingUrl } from "@/lib/peg-landing";

type BreadcrumbItem = { name: string; url: string };

import { PHAROS_EDITORIAL_LICENSE_URL } from "@shared/lib/urls";

export { PHAROS_EDITORIAL_LICENSE_URL };

/** Wikidata "stablecoin" class; never asserted for tokenized funds or out-of-scope records. */
const WIKIDATA_STABLECOIN_CLASS_URL = "https://www.wikidata.org/wiki/Q55582088";
const CONTRACT_IDENTIFIER_JSON_LD_LIMIT = 8;
const STABLECOIN_IDENTIFIER_FIELD_KEYS = [
  "llamaId",
  "geckoId",
  "cmcSlug",
  "variantOf",
  "variantKind",
] as const;

type StablecoinIdentifierFieldKey = (typeof STABLECOIN_IDENTIFIER_FIELD_KEYS)[number];

function compactStrings(values: readonly (string | null | undefined)[]): string[] {
  return values.filter((value): value is string => Boolean(value));
}

function buildStablecoinSameAs(coin: StablecoinMeta): string[] {
  // Only asset-identity pages: provider listings and a reviewed Wikidata item.
  // Catalog `links[]` mix issuer homepages, documentation, social accounts and
  // other tokens; nothing reviewed says they identify this asset, so they stay
  // visible references rather than structured identity claims.
  return compactStrings([
    coin.geckoId ? `https://www.coingecko.com/en/coins/${coin.geckoId}` : null,
    coin.llamaId ? `https://defillama.com/stablecoin/${coin.llamaId}` : null,
    coin.cmcSlug ? `https://coinmarketcap.com/currencies/${coin.cmcSlug}/` : null,
    coin.identifiers?.wikidata ? `https://www.wikidata.org/wiki/${coin.identifiers.wikidata}` : null,
  ]);
}

/**
 * The Wikidata stablecoin class applies only to active core stablecoins and
 * variants: never to tokenized funds, review-hold or excluded listings, nor to
 * frozen, pre-launch, quarantined or delisted records.
 */
function isStablecoinClassEligible(coin: StablecoinMeta): boolean {
  const listingClass = getListingClass(coin.id);
  return isActiveStablecoinMeta(coin) && (listingClass === "core-stablecoin" || listingClass === "stablecoin-variant");
}

/** A reviewed `issuerEntity` kept only as a protocol, DAO or governance descriptor, not a legal entity. */
const NON_LEGAL_ISSUER_DESCRIPTOR = /\b(?:DAO|protocol|governance)\b/i;
const LEGAL_FORM_SUFFIX = /\b(?:LLC|Ltd|Limited|Inc|GmbH|S\.A\.)(?:\W|$)/i;

function issuerNameKey(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+(?:sas|sa|ehf|hf)$/, "")
    .replace(/\s+/g, "");
}

/**
 * Reviewed legal issuers of record: the GENIUS issuer, unless the sidecar keeps
 * it only as a protocol/DAO/governance descriptor, plus the MiCA-authorized EMT
 * or ART issuer (USDG's Paxos Issuance Europe Oy beside Paxos Digital Singapore).
 */
function getReviewedIssuerEntities(coin: StablecoinMeta): string[] {
  const genius = coin.genius?.issuerEntity;
  const candidates = [
    genius && (!NON_LEGAL_ISSUER_DESCRIPTOR.test(genius) || LEGAL_FORM_SUFFIX.test(genius)) ? genius : null,
    coin.mica?.status === "authorized" ? coin.mica.authorizedEntity : null,
  ];
  const seen = new Set<string>();
  return compactStrings(candidates).filter((name) => {
    const key = issuerNameKey(name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatNameList(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function buildStablecoinIdentifierProperties(coin: StablecoinMeta): Array<Record<string, unknown>> {
  const values: Record<StablecoinIdentifierFieldKey, string | undefined> = {
    llamaId: coin.llamaId,
    geckoId: coin.geckoId,
    cmcSlug: coin.cmcSlug,
    variantOf: coin.variantOf,
    variantKind: coin.variantKind,
  };

  return STABLECOIN_IDENTIFIER_FIELD_KEYS.flatMap((propertyID) => {
    const value = values[propertyID];
    return value ? [{ "@type": "PropertyValue", propertyID, value }] : [];
  });
}

function buildStablecoinThingJsonLd({
  coin,
  detailUrl,
  sameAs,
  image,
}: {
  coin: StablecoinMeta;
  detailUrl: string;
  sameAs: readonly string[];
  image?: string;
}): Record<string, unknown> {
  const issuers = getReviewedIssuerEntities(coin);
  return {
    "@type": "Thing",
    "@id": `${detailUrl}#stablecoin`,
    ...(isStablecoinClassEligible(coin) ? { additionalType: WIKIDATA_STABLECOIN_CLASS_URL } : {}),
    name: coin.name,
    alternateName: coin.symbol,
    // The coin's own snippet copy; the Dataset node keeps its dataset description.
    description: buildStablecoinDetailDescription(coin),
    // Reviewed issuers of record: separates same-ticker assets (USDP, USDG, ...).
    ...(issuers.length > 0
      ? { disambiguatingDescription: `${coin.symbol} issued by ${formatNameList(issuers).replace(/\.$/, "")}.` }
      : {}),
    url: detailUrl,
    ...(image ? { image } : {}),
    ...(sameAs.length > 0 ? { sameAs } : {}),
    identifier: [
      buildPharosUrnJsonLdIdentifier("coin", coin.id),
      ...buildStablecoinIdentifierProperties(coin),
      // The ISIN and contract addresses name the token itself, so they stay on the coin entity, not the Dataset.
      ...(coin.identifiers?.isin ?? []).map((value) => ({ "@type": "PropertyValue", propertyID: "ISIN", value })),
      ...(coin.contracts ?? []).slice(0, CONTRACT_IDENTIFIER_JSON_LD_LIMIT).map((contract) => ({
        "@type": "PropertyValue",
        propertyID: `contract:${contract.chain}`,
        value: contract.address,
      })),
    ],
  };
}

/** Reviewed legal issuers of record as Organizations the profile mentions; empty when unreviewed. */
function buildIssuerOrganizationNodes(coin: StablecoinMeta): Array<Record<string, unknown>> {
  return getReviewedIssuerEntities(coin).map((name) => ({
    "@type": "Organization",
    name,
    description: `Issuer of record for ${coin.symbol}.`,
  }));
}

function resolveStablecoinJsonLdImage(coinId: string, logoPath: string | undefined): string | undefined {
  if (!logoPath) return undefined;
  let previewUrl: string | undefined;
  try {
    previewUrl = getPageSocialPreview(buildStablecoinUrl(coinId)).url;
  } catch {
    previewUrl = undefined;
  }
  return resolveJsonLdRasterImageUrl(logoPath, previewUrl);
}

/**
 * Profile BreadcrumbList: Home, the coin's peg hub (or the Stablecoins index
 * when no hub is built), then the coin. Google shows the middle crumb on the
 * desktop result URL line. Pre-launch profiles sit under Upcoming; a launched
 * profile still awaiting data names its published phase instead.
 */
export function buildStablecoinBreadcrumbItems(coin: StablecoinMeta): BreadcrumbItem[] {
  const pegHubUrl = buildPegLandingUrl(coin.flags.pegCurrency);
  const pegLabel = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;
  const middle: BreadcrumbItem = coin.status === "pre-launch"
    ? {
        name: isLaunchedAwaitingData(coin) ? LAUNCH_PHASE_LABELS.launched : "Upcoming",
        url: "/upcoming/",
      }
    : pegHubUrl
      ? { name: `${pegLabel} Stablecoins`, url: pegHubUrl }
      : { name: "Stablecoins", url: "/stablecoins/" };
  return [
    { name: "Home", url: "/" },
    middle,
    { name: `${coin.name} (${coin.symbol})`, url: buildStablecoinUrl(coin.id) },
  ];
}

/**
 * The profile WebPage: its main entity is the stablecoin, and the coin logo,
 * at its original (largest) source, is the page's preferred image (a mobile
 * result thumbnail candidate). The og:image stays the text share card.
 */
function buildProfileWebPageNode(detailUrl: string, image: string | undefined): Record<string, unknown> {
  return {
    "@type": "WebPage",
    "@id": `${detailUrl}#webpage`,
    url: detailUrl,
    mainEntity: { "@id": `${detailUrl}#stablecoin` },
    ...(image ? { primaryImageOfPage: { "@type": "ImageObject", contentUrl: image, url: image } } : {}),
  };
}

export function buildStablecoinDatasetJsonLd(
  coin: StablecoinMeta,
  options: { dateModified?: string; logoPath?: string } = {},
) {
  const detailUrl = `${SITE_URL}${buildStablecoinUrl(coin.id)}`;
  const image = resolveStablecoinJsonLdImage(coin.id, options.logoPath);
  const pegLabel = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;
  const profilePegLabel = getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  // Provider asset-identity pages (CoinGecko, DefiLlama, CMC) describe the
  // STABLECOIN, so they belong on the nested `about` Thing. Putting them on the
  // Dataset would claim those sites host copies of the Pharos dataset.
  const stablecoinIdentityUrls = buildStablecoinSameAs(coin);
  const organization = buildPharosOrganizationSummaryNode();
  const issuerOrganizations = buildIssuerOrganizationNodes(coin);

  // Active tokenized fund shares are tracked beside stablecoins, never as one.
  const tokenizedFund = isActiveStablecoinMeta(coin) && isTokenizedFundId(coin.id);
  const statusCopy =
    coin.status === "frozen"
      ? {
          name: `${coin.name} Frozen Stablecoin Archive`,
          description: `Historical archive for ${coin.name} (${coin.symbol}), a now-defunct stablecoin. ${governanceLabel} stablecoin, ${backingLabel}, pegged to ${pegLabel}. Static profile, historical context, chain deployments, and archived risk metadata.`,
          keywords: ["stablecoin archive", "frozen stablecoin", "historical stablecoin data"],
          variableMeasured: [
            { "@type": "PropertyValue", name: "archivedStatus" },
            { "@type": "PropertyValue", name: "historicalPegContext" },
            { "@type": "PropertyValue", name: "historicalChainDeployments" },
            { "@type": "PropertyValue", name: "archivedRiskProfile" },
          ],
          measurementTechnique:
            "Checked-in stablecoin metadata, archived Pharos observations, and historical source references preserved for now-defunct assets.",
        }
      : coin.status === "quarantined" || coin.status === "delisted"
        ? {
            name: `${coin.name} Inactive Listing Record`,
            description: `Static catalog record for ${formatCoinDisplayLabel(coin)}. This asset is outside Pharos's active monitoring universe. ${coin.listingStatusReview ? getPublicListingStatusReason(coin.listingStatusReview.reason) : "The lifecycle record is retained for historical reference."}`,
            keywords: ["stablecoin catalog", "inactive listing", "historical reference"],
            variableMeasured: [
              { "@type": "PropertyValue", name: "listingStatus", value: coin.status },
              { "@type": "PropertyValue", name: "staticProfile" },
            ],
            measurementTechnique: "Checked-in catalog metadata and reviewed listing-policy decisions.",
          }
      : tokenizedFund
        ? {
            name: `${coin.name} Tokenized Fund Profile`,
            description: `Build-time profile for ${coin.name} (${coin.symbol}), a ${governanceLabel} ${backingLabel} tokenized fund ${coin.flags.navToken ? `with ${profilePegLabel}` : `denominated in ${pegLabel}`}. Pharos tracks it for reserve and dependency transparency; it is not a stablecoin and carries no Safety Score. The markdown download contains catalog metadata and available editorial context, not live prices or NAV.`,
            keywords: ["tokenized fund profile", "catalog metadata"],
            variableMeasured: [
              { "@type": "PropertyValue", name: "denomination", value: pegLabel },
              { "@type": "PropertyValue", name: "backing", value: backingLabel },
              { "@type": "PropertyValue", name: "governance", value: governanceLabel },
              { "@type": "PropertyValue", name: "listingStatus", value: coin.status ?? "active" },
            ],
            measurementTechnique:
              "Checked-in tokenized fund catalog metadata and available editorial summaries exported at build time. dateModified, when present, is the editorial summary update date, not a live metric observation time.",
          }
      : {
          name: `${coin.name} Stablecoin Profile`,
          description: coin.flags.navToken
            ? `Build-time profile for ${coin.name} (${coin.symbol}). ${governanceLabel} ${backingLabel} yield-bearing token with ${profilePegLabel}. The markdown download contains catalog metadata and available editorial context, not live prices or scores.`
            : `Build-time profile for ${coin.name} (${coin.symbol}). ${governanceLabel} stablecoin, ${backingLabel}, pegged to ${pegLabel}. The markdown download contains catalog metadata and available editorial context, not live prices or scores.`,
          keywords: ["stablecoin profile", "catalog metadata"],
          variableMeasured: [
            { "@type": "PropertyValue", name: "pegReference", value: pegLabel },
            { "@type": "PropertyValue", name: "backing", value: backingLabel },
            { "@type": "PropertyValue", name: "governance", value: governanceLabel },
            { "@type": "PropertyValue", name: "listingStatus", value: coin.status ?? "active" },
          ],
          measurementTechnique:
            "Checked-in stablecoin catalog metadata and available editorial summaries exported at build time. dateModified, when present, is the editorial summary update date, not a live metric observation time.",
        };
  const stablecoinThing = buildStablecoinThingJsonLd({
    coin,
    detailUrl,
    sameAs: stablecoinIdentityUrls,
    image,
  });

  return {
    "@context": "https://schema.org",
    "@type": "Dataset",
    "@id": `${detailUrl}#dataset`,
    name: statusCopy.name,
    description: statusCopy.description,
    url: detailUrl,
    inLanguage: "en",
    // The profile WebPage carries the coin as its mainEntity and the raster logo as primaryImageOfPage.
    // Dataset.isPartOf only accepts Dataset or DataCatalog in Google Dataset Search, never WebPage.
    mainEntityOfPage: buildProfileWebPageNode(detailUrl, image),
    // Google defines Dataset.sameAs as a reference page that unambiguously
    // identifies the dataset. For a per-coin dataset that is its canonical
    // Pharos page — not the third-party pages that describe the coin itself.
    sameAs: [detailUrl],
    about: stablecoinThing,
    ...(issuerOrganizations.length > 0 ? { mentions: issuerOrganizations } : {}),
    ...(image ? { image } : {}),
    creator: organization,
    ...(coin.proofOfReserves?.url && !lacksVerifiedReserveReport(coin.proofOfReserves) ? { citation: [coin.proofOfReserves.url] } : {}),
    publisher: organization,
    isAccessibleForFree: true,
    license: PHAROS_EDITORIAL_LICENSE_URL,
    keywords: [
      coin.symbol,
      coin.name,
      ...(coin.identifiers?.isin ?? []),
      tokenizedFund ? "tokenized fund" : "stablecoin",
      ...(coin.variantKind ? [coin.variantKind, "stablecoin variant"] : []),
      governanceLabel,
      backingLabel,
      pegLabel,
      ...statusCopy.keywords,
    ],
    identifier: [
      buildPharosUrnJsonLdIdentifier("coin", coin.id),
      ...buildStablecoinIdentifierProperties(coin),
    ],
    variableMeasured: statusCopy.variableMeasured,
    distribution: [
      {
        "@type": "DataDownload",
        name: `${coin.name} (${coin.symbol}) markdown profile`,
        encodingFormat: "text/markdown",
        contentUrl: `${detailUrl}index.md`,
      },
    ],
    ...(options.dateModified ? { dateModified: options.dateModified } : {}),
    spatialCoverage: { "@type": "Place", name: "Global" },
    measurementTechnique: statusCopy.measurementTechnique,
  };
}

export function buildPreLaunchStablecoinJsonLd(coin: StablecoinMeta, options: { logoPath?: string } = {}) {
  const detailUrl = `${SITE_URL}${buildStablecoinUrl(coin.id)}`;
  const image = resolveStablecoinJsonLdImage(coin.id, options.logoPath);
  const pegLabel = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const launched = isLaunchedAwaitingData(coin);
  const description = launched
    ? `Status profile for ${coin.name} (${coin.symbol}). ${pegLabel} stablecoin with ${governanceLabel} governance and ${backingLabel} backing, launched${coin.launchDate ? ` ${formatFuzzyDate(coin.launchDate)}` : ""}. Pharos has not yet admitted a price and supply source, so market, peg, liquidity, and safety data are unavailable, not zero.`
    : `Pre-launch profile for ${coin.name} (${coin.symbol}). Planned ${pegLabel} stablecoin with ${governanceLabel} governance and ${backingLabel} backing. Live market, peg, liquidity, and safety data begin only after launch.`;
  const sameAs = buildStablecoinSameAs(coin);
  const latestMilestoneDate = getLatestDatedMilestoneDate(coin);

  return [
    {
      "@context": "https://schema.org",
      ...buildProfileWebPageNode(detailUrl, image),
      name: launched
        ? `${coin.name} (${coin.symbol}) Stablecoin Status & Tracking`
        : `${coin.name} (${coin.symbol}) Pre-launch Stablecoin Tracker`,
      description,
      ...(latestMilestoneDate ? { dateModified: latestMilestoneDate } : {}),
      isPartOf: { "@id": `${SITE_URL}#website` },
      about: { "@id": `${detailUrl}#stablecoin` },
    },
    {
      "@context": "https://schema.org",
      "@type": "Thing",
      "@id": `${detailUrl}#stablecoin`,
      ...(isStablecoinClassEligible(coin) ? { additionalType: WIKIDATA_STABLECOIN_CLASS_URL } : {}),
      name: coin.name,
      alternateName: coin.symbol,
      description: buildStablecoinDetailDescription(coin),
      ...(image ? { image } : {}),
      ...(sameAs.length > 0 ? { sameAs } : {}),
    },
  ];
}
