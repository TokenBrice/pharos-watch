import { readFileSync } from "node:fs";
import { join } from "node:path";
import aiSummaries from "../../data/ai-summaries.json";
import { DIGEST_ENTRIES, isDigestIndexable, isStaticDigestEdition } from "../../src/lib/digest-registry";
import { CHANGELOG_MONTH_ARCHIVES, isIndexableChangelogMonth, RECENT_CHANGELOGS } from "../../src/lib/changelog-history";
import { isChainProfileIndexable } from "../../src/lib/chain-indexing";
import type { ChangelogEntry } from "@shared/types/editorial-content";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import {
  BACKING_LABELS,
  BACKING_LABELS_SHORT,
  CUSTODY_MODEL_LABELS,
  GOVERNANCE_LABELS,
  GOVERNANCE_LABELS_SHORT,
  MECHANISM_ARCHETYPE_LABELS,
  getMechanismExplainerPath,
  getProfilePegLabel,
  lacksVerifiedReserveReport,
} from "@shared/lib/classification";
import failureScenarios from "../../data/failure-scenarios.json";
import { getActiveChainIds } from "@shared/lib/chains";
import {
  FAILURE_SCENARIO_WITHDRAWN_NOTICE,
  failureScenarioDossierDescription,
  failureScenarioDossierPath,
  failureScenarioDossierTitle,
  groupFailureScenariosByEntry,
  partitionFailureScenarioDossiers,
} from "@shared/lib/failure-scenarios";
import { GENIUS_REGIME_STATE } from "@shared/lib/compliance-regime-state";
import { GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES, GENIUS_ISSUER_PATHWAY_LABELS } from "@shared/lib/genius";
import { MICA_AUTHORIZATION_TYPE_LABELS, MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import {
  CHAIN_HEALTH_METHODOLOGY_CHANGELOG_PATH,
  CHAIN_HEALTH_METHODOLOGY_VERSION,
} from "@shared/lib/methodology-versions/chain-health.generated";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { FailureScenario, FailureScenariosById, FailureScenarioStage } from "@shared/types/failure-scenarios";
import { MECHANISM_ARCHETYPE_VALUES, type MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import { BLOG_POSTS } from "../../src/data/blog";
import {
  getChainDirectoryEntries,
  SCROLL_PUBLIC_ACCESS_NOTICE,
  getRelatedChainTaxonomyLinks,
  getTrackedDeploymentsForChain,
  rankChainDeployments,
  type ChainTrackedDeployment,
} from "../../src/app/chains/static-chain-content";
import { CASE_STUDY_HUB, CASE_STUDY_LIST, CASE_STUDY_OUTCOME_COUNTS } from "../../src/lib/case-studies";
import {
  DEFENDER_VERDICT_LABEL,
  EVIDENCE_LABEL,
  formatChainName,
} from "../../src/components/stablecoin-detail/failure-scenario/scenario-model";
import { buildComparePrefillUrl } from "../../src/lib/compare-links";
import {
  buildComparisonAtAGlanceRows,
  buildComparisonFaqItems,
  buildComparisonSnippetAnswer,
  getStaticComparisonPagesForCoin,
  hasComparisonEvidenceRows,
  STATIC_COMPARISON_PAGES,
} from "../../src/lib/compare-pages";
import {
  buildComplianceLifecyclePartition,
  buildComplianceStatusDistribution,
  buildComplianceSummary,
  countGeniusSignals,
  GENIUS_STATUS_DISPLAY_ORDER,
  MICA_STATUS_DISPLAY_ORDER,
  type GeniusComplianceRow,
  type MicaComplianceRow,
} from "../../src/lib/compliance-model";
import { MECHANISM_EXPLAINER_TITLES } from "../../src/lib/mechanism-explainer-registry";
import { ARCHETYPE_CONTENT } from "../../src/lib/mechanism-explainers";
import {
  getPegLaunchFaq,
  getRelatedPegHubs,
  partitionPegLaunches,
  PEG_HUB_PAGES,
  PEG_TAXONOMY_PAGES,
  PRE_LAUNCH_PEG_TAXONOMY_PAGES,
} from "../../src/lib/peg-taxonomy";
import {
  BACKING_TAXONOMY_PAGES,
  getStablecoinTaxonomyHubTotal,
  GOVERNANCE_TAXONOMY_PAGES,
  INFRASTRUCTURE_TAXONOMY_PAGES,
  STABLECOIN_TAXONOMY_HUB_ROUTES,
  type StablecoinTaxonomyHubRouteConfig,
} from "../../src/lib/stablecoin-taxonomy";
import { HEADLINE_STABLECOIN_COUNT } from "../../src/lib/universe-vocabulary";
import {
  DOC_GROUPS,
  PUBLIC_DOCS,
  preparePublicDocMarkdown,
  type PublicDoc,
} from "@shared/lib/public-docs";
import { TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getPublicListingStatusReason, LISTING_POLICY_PATH } from "@shared/lib/metadata-copy";
import {
  AI_SUMMARY_UNAVAILABLE_NOTICE,
  buildStaticAiSummaryClaimValues,
  hasAvailableAiSummaryClaims,
  resolveAiSummaryClaims,
} from "@shared/lib/ai-summary-claims";
import { stripTermMarkup } from "../../src/lib/term-markup";
import { dateScore, formatFuzzyDate, isWithinPostLaunchRetentionWindow } from "../../src/lib/pre-launch";
import { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_CURRENT_EXPORTS } from "../../src/lib/datasets/public-dataset-current";
import { PHAROS_EDITORIAL_LICENSE_URL } from "../../src/lib/stablecoin-detail-json-ld";
import { buildStablecoinDetailDescription } from "../../src/lib/stablecoin-profile-metadata";
import { resolveRedemptionFacts } from "../../src/lib/redemption-facts";
import { buildRegulatoryStandingView } from "../../src/lib/regulatory-standing";
import {
  formatSafetyQualifierSuffix,
  formatSafetyScoreCell,
  formatSnapshotSafetyScoreLabel,
  getSnapshotSafetyAssessment,
  SAFETY_SCORES_PREVIEW_MAX_ROWS,
  type SnapshotReleasePin,
} from "../../src/lib/safety-grade-snapshot";
import { buildCurrentSafetyScoresPreview } from "../../src/lib/peg-hub-content";
import { buildFreezeControlDescriptor, describeFreezeControl } from "../../src/lib/stablecoin-detail-blacklistability-client";
import { buildAiDisclosureLine } from "../../src/components/ai-summary/ai-disclosure";
import { buildStablecoinFaqItems } from "../../src/lib/stablecoin-profile-copy";
import { getFreezeExposureQualification, getFreezeFreeStablecoins } from "../../src/lib/freezewatch-subhubs";
import { isActiveStablecoinMeta, isQuarantinedStablecoinMeta } from "@shared/lib/stablecoins/status";
import type {
  DigestContentEntry,
} from "@shared/types/digest";
import type {
  StablecoinAiSummariesById,
} from "@shared/types/editorial";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import {
  absolutizeMarkdownLinks,
  coinLink,
  escapeMarkdownLinkLabel,
  familyFrontMatter,
  finishMarkdown,
  frontMatterBlock,
  mdLink,
  NOINDEX_FOLLOW,
  renderMarkdownLink,
  renderTable,
  REPO_ROOT,
  robotsFrontMatter,
  STATIC_CONTEXT_NOTE,
  type MarkdownRoute,
  type MarkdownSourceLink,
} from "./markdown-format-helpers";
import {
  iterateDepegRoutes,
  iterateFreezeWatchRoutes,
  iterateStaticPageRoutes,
} from "./markdown-static-renderers";

export { absolutizeMarkdownLinks, frontMatterBlock, type MarkdownRoute };

const summaries = aiSummaries as StablecoinAiSummariesById;

function cleanMarkdownText(value: string | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function dedupeSourceLinks(links: readonly MarkdownSourceLink[]): MarkdownSourceLink[] {
  const seen = new Set<string>();
  return links.filter((link) => {
    if (seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
}

/** Reviewed reserve evidence, in source order; the transparency page is the labelled fallback. */
function buildReserveSourceLinks(coin: StablecoinMeta): MarkdownSourceLink[] {
  // An unverified proof record is not a citable reserve source (ADR-29).
  const proof = lacksVerifiedReserveReport(coin.proofOfReserves) ? undefined : coin.proofOfReserves;
  return dedupeSourceLinks([
    ...(coin.reserveReview?.sources ?? []),
    ...(proof?.latestReport?.sources ?? []),
    ...(proof?.url ? [{ label: "Reserve source", url: proof.url }] : []),
  ]);
}

/**
 * Reviewed redemption documents only while the same route is current for the
 * FAQ: an expired or absent review contributes no source group.
 */
function buildRedemptionSourceLinks(coin: StablecoinMeta): MarkdownSourceLink[] {
  if (!isActiveStablecoinMeta(coin)) return [];
  const { config, eligibility, minimum, feeBasis } = resolveRedemptionFacts(coin);
  if (!config) return [];
  const citations = [eligibility, minimum, feeBasis].flatMap((fact) => fact?.sources ?? []);
  return dedupeSourceLinks([
    ...(config.routeStatus === "suspended" ? [] : config.docs ?? []),
    ...citations.map(({ label, href }) => ({ label, url: href })),
  ]);
}

function renderSourcesSection(coin: StablecoinMeta): string | null {
  const reserveLinks = buildReserveSourceLinks(coin);
  const redemptionLinks = buildRedemptionSourceLinks(coin);
  if (reserveLinks.length === 0 && redemptionLinks.length === 0) return null;
  return [
    "## Sources",
    ...(reserveLinks.length > 0 ? ["### Reserve sources", reserveLinks.map(renderMarkdownLink).join("\n")] : []),
    ...(redemptionLinks.length > 0 ? ["### Redemption sources", redemptionLinks.map(renderMarkdownLink).join("\n")] : []),
  ].join("\n\n");
}

function renderRegulatoryStanding(coin: StablecoinMeta): string | null {
  const standing = buildRegulatoryStandingView(coin);
  if (!standing) return null;
  const rows = standing.regimes.map((regime) => {
    const facts = regime.facts.map((fact) => `${fact.label}: ${fact.title ?? fact.value}`);
    return `- **${regime.regimeLabel}:** ${[regime.status.label, regime.caption, ...facts].filter(Boolean).join(" · ")}`;
  });
  return [
    "## Regulatory standing",
    rows.join("\n"),
    ...(standing.sources.length ? ["### Sources", standing.sources.map(renderMarkdownLink).join("\n")] : []),
  ].filter(Boolean).join("\n\n");
}

function renderControl(coin: StablecoinMeta): string | null {
  const rows: string[] = [];
  if (coin.mintAuthority) {
    const { headline, review, summary } = coin.mintAuthority;
    rows.push(`- **Mint authority (reviewed ${review.reviewedAt}):** ${headline ?? summary}`);
  }
  if (coin.blacklistabilityReview) {
    const freeze = describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id)));
    rows.push(`- **Freeze control:** ${freeze.sentence}.`);
  }
  return rows.length > 0 ? `## Control\n\n${rows.join("\n")}` : null;
}

/**
 * Public snapshot handoff for active and frozen profiles. The filename date is
 * the generated release label, not an observation clock; each file carries its
 * own source dates. Bounded datasets may omit the asset, so this never
 * promises live analytics.
 */
function renderPublicSnapshotsSection(releaseDate: string): string {
  return [
    "## Public snapshots",
    `Public release snapshots (${releaseDate}); each file records its own source dates and coverage.`,
    [
      `- [Top stablecoins](https://pharos.watch/datasets/top-stablecoins/${releaseDate}.json)`,
      `- [Safety Scores](https://pharos.watch/datasets/scores-latest/${releaseDate}.json)`,
      `- [Depeg history](https://pharos.watch/datasets/depeg-history/${releaseDate}.json)`,
    ].join("\n"),
    "These bounded datasets can omit this asset and do not replace authenticated live analytics. See [API access](https://pharos.watch/api/) and [API reference](https://pharos.watch/api/reference/).",
  ].join("\n\n");
}

const EDITORIAL_POLICY_LINK = mdLink("Editorial AI policy", "/about/#editorial-ai-policy");

export function renderStablecoinDetail(
  id: string,
  summariesById: StablecoinAiSummariesById = summaries,
  release?: SnapshotReleasePin,
): string {
  const coin = TRACKED_META_BY_ID.get(id);
  if (!coin) throw new Error(`Unknown stablecoin id: ${id}`);

  const active = isActiveStablecoinMeta(coin);
  const activeTokenizedFund = active && isTokenizedFundId(id);
  const summary = summariesById[id];
  const canonical = `https://pharos.watch${buildStablecoinUrl(id)}`;
  const urn = formatPharosUrn("coin", id);
  const retainedLaunchDate = isWithinPostLaunchRetentionWindow(coin, release?.snapshotDate ?? PUBLIC_DATASET_CURRENT_DATE)
    ? coin.launchDate : undefined;
  const parts: string[] = [
    frontMatterBlock({
      title: activeTokenizedFund
        ? `${coin.name} (${coin.symbol}) Tokenized Fund Profile`
        : `${coin.name} (${coin.symbol}) Stablecoin Analytics`,
      canonical,
      description: buildStablecoinDetailDescription(coin),
      license: PHAROS_EDITORIAL_LICENSE_URL,
      urn,
      ...(summary?.updatedAt ? { dateModified: summary.updatedAt } : {}),
    }),
    `# ${coin.name} (${coin.symbol})`,
    [
      ...(activeTokenizedFund ? ["**Classification:** Tokenized fund — not a stablecoin; not Safety-graded"] : []),
      `**${coin.flags.navToken ? "NAV reference" : "Peg"}:** ${coinPegLabel(coin)}`,
      `**Backing:** ${BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing}`,
      `**Governance:** ${GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance}`,
      `**Status:** ${coin.status ?? "active"}`,
      // The HTML profile's retained launch fact, on the same pinned edition clock.
      ...(retainedLaunchDate ? [`**Launched:** ${formatFuzzyDate(retainedLaunchDate)}`] : []),
    ].join("\n\n"),
  ];
  // The Scroll transition is a holder-actionable exception to the static
  // overview; share the exact curated dossier notice and its sources.
  const scrollNotice = coin.notices?.find((notice) =>
    notice.title === SCROLL_PUBLIC_ACCESS_NOTICE.title && !notice.chainPagesOnly);
  if (scrollNotice) {
    const sourceLinks = scrollNotice.sources?.map(({ label, url }) => mdLink(label, url)).join(", ");
    parts.push(`## ${scrollNotice.title}\n\n${scrollNotice.message}\n\nUpdated ${scrollNotice.asOf} · Sources: ${sourceLinks}`);
  }

  if (retainedLaunchDate && coin.milestones?.length) {
    const ordered = [...coin.milestones].sort((left, right) => dateScore(left.date) - dateScore(right.date));
    parts.push(`## Launch timeline\n\n${ordered.map((milestone) =>
      `- ${formatFuzzyDate(milestone.date)}: ${milestone.sourceUrl ? mdLink(milestone.title, milestone.sourceUrl) : milestone.title}${milestone.description ? `. ${milestone.description}` : ""}`).join("\n")}`);
  }

  // Markdown shares the FAQ's release pin. It has no admitted supply input.
  const eligible = active && !activeTokenizedFund;
  const assessment = eligible
    ? release ? release.assessments[id] ?? null : getSnapshotSafetyAssessment(id)
    : null;
  const values = {
    ...buildStaticAiSummaryClaimValues(coin),
    "report-card.grade": assessment?.grade,
    "report-card.score": assessment?.score,
  };
  const scoreLabel = assessment ? formatSnapshotSafetyScoreLabel(id, release) : null;
  const gradeSentence = scoreLabel ? `${coin.symbol} held ${scoreLabel} in Pharos's scores-latest release dataset.` : null;
  const resolvedSummary = summary?.text && hasAvailableAiSummaryClaims(summary.text, summary.claimTokens, values)
    ? stripTermMarkup(resolveAiSummaryClaims(summary.text, summary.claimTokens, values).text)
    : null;
  if (activeTokenizedFund) {
    const overview = [
      "Tokenized fund — not a stablecoin; not Safety-graded. Tracked because it backs stablecoins Pharos follows.",
      resolvedSummary,
    ].filter(Boolean).join(" ");
    parts.push(`## Overview\n\n${overview}`);
  } else if (gradeSentence || resolvedSummary || (active && summary?.text)) {
    const overview = [
      gradeSentence,
      resolvedSummary ?? (active ? AI_SUMMARY_UNAVAILABLE_NOTICE : null),
    ].filter(Boolean).join("\n\n");
    parts.push(`## Overview\n\n${overview}`);
  }

  const disclosure = resolvedSummary && summary && buildAiDisclosureLine(summary, { dateFormat: "iso" });
  if (disclosure) parts.push(`${disclosure} · ${EDITORIAL_POLICY_LINK}`);

  const collateral = cleanMarkdownText(coin.collateral);
  if (collateral) parts.push(`## Collateral\n\n${collateral}`);

  const pegMechanism = cleanMarkdownText(coin.pegMechanism);
  if (pegMechanism) parts.push(`## Peg Mechanism\n\n${pegMechanism}`);

  if (coin.jurisdiction) {
    parts.push(
      [
        "## Jurisdiction",
        "",
        "| Country | Regulator | License |",
        "| --- | --- | --- |",
        `| ${coin.jurisdiction.country} | ${coin.jurisdiction.regulator ?? "N/A"} | ${coin.jurisdiction.license ?? "N/A"} |`,
      ].join("\n"),
    );
  }

  const standing = renderRegulatoryStanding(coin);
  if (standing) parts.push(standing);
  const control = renderControl(coin);
  if (control) parts.push(control);

  if (coin.status !== "pre-launch") {
    parts.push(
      [
        "## Quick answers",
        ...buildStablecoinFaqItems(coin, release).map(
          (item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`,
        ),
      ].join("\n\n"),
    );
  }

  const sources = renderSourcesSection(coin);
  if (sources) parts.push(sources);

  if (coin.contracts?.length) {
    parts.push(
      [
        "## Contracts",
        "",
        "| Chain | Address | Decimals |",
        "| --- | --- | --- |",
        ...coin.contracts.map((contract) =>
          `| ${contract.chain} | \`${contract.address}\` | ${contract.amountEncoding?.kind === "xrpl-issued-currency" ? "XRPL issued-currency decimal string" : contract.decimals} |`
        ),
      ].join("\n"),
    );
  }

  if (coin.status === "pre-launch" && coin.launchPhase === "launched") {
    parts.push(
      `## Live Data\n\nThis stablecoin has launched, but Pharos has not yet admitted a price and supply source.${coin.listingStatusReview ? ` ${coin.listingStatusReview.reason}` : ""} Live API data is unavailable, not zero, until both can be verified.`,
    );
  } else if (coin.status === "pre-launch") {
    parts.push("## Live Data\n\nThis is a pre-launch stablecoin profile. Live API data is not available until launch.");
  } else if (coin.status === "quarantined" || coin.status === "delisted") {
    parts.push(
      `## Listing Status\n\n${coin.listingStatusReview ? getPublicListingStatusReason(coin.listingStatusReview.reason) : "This record is outside Pharos's active universe."} Current live monitoring is disabled; the canonical profile remains available for historical reference. See the [listing policy](https://pharos.watch${LISTING_POLICY_PATH}).`,
    );
  } else {
    parts.push(renderPublicSnapshotsSection(release?.snapshotDate ?? PUBLIC_DATASET_CURRENT_DATE));
  }

  const citationLabel = escapeMarkdownLinkLabel(`${coin.name} (${coin.symbol})`);
  parts.push(`**Cite as:** Pharos Watch, [${citationLabel}](${canonical}), \`${urn}\`.`);
  return `${parts.join("\n\n")}\n`;
}

export function* iterateStablecoinRoutes(): Generator<MarkdownRoute> {
  for (const [id] of TRACKED_META_BY_ID.entries()) {
    yield { path: buildStablecoinUrl(id), body: renderStablecoinDetail(id) };
  }
}

export function renderChangelogIndex(entries: readonly ChangelogEntry[] = RECENT_CHANGELOGS, path = "/changelog/"): string {
  const sections = entries
    .map((entry) => {
      const summary = entry.summary
        .map((item) => `- **${item.label}**: ${item.description}`)
        .join("\n");
      const headline = entry.headline ? `\n\n${entry.headline}` : "";
      return `<a id="week-${entry.dateRange.to}"></a>\n<a id="${entry.dateRange.to}"></a>\n\n## ${entry.dateRange.from} to ${entry.dateRange.to}${headline}\n\n${summary}`;
    })
    .join("\n\n");

  const archive = CHANGELOG_MONTH_ARCHIVES.find((candidate) => candidate.path === path);
  const archiveMonth = archive?.month ?? /^\/changelog\/(?:archive\/)?(\d{4}-\d{2})\/$/.exec(path)?.[1];
  const urn = formatPharosUrn("page", archiveMonth ? `changelog-${archiveMonth}` : "changelog");
  return (
    frontMatterBlock({
      title: "Changelog: What's New on Pharos",
      canonical: `https://pharos.watch${path}`,
      description: "Weekly release notes for Pharos.",
      urn,
      robots: robotsFrontMatter(!archive || isIndexableChangelogMonth(archive.month)),
    }) +
    `# Changelog\n\n${sections}\n` +
    (path === "/changelog/" ? `\n## Monthly archives\n\n${CHANGELOG_MONTH_ARCHIVES.map((archive) =>
      `- [${archive.label}](https://pharos.watch${archive.path})\n${archive.entries.map((entry) => `  - [${entry.dateRange.to}: ${entry.headline ?? "Weekly release notes"}](https://pharos.watch${archive.path}#week-${entry.dateRange.to})`).join("\n")}`).join("\n")}\n` : "\n[Latest releases and all archives](https://pharos.watch/changelog/)\n")
  );
}

export function renderDigestDetail(digest: DigestContentEntry): string {
  const iso = new Date(digest.generatedAt * 1000).toISOString();
  return (
    frontMatterBlock({
      title: digest.title,
      canonical: `https://pharos.watch/digest/${digest.date}/`,
      datePublished: iso,
      description: digest.text.slice(0, 160),
      urn: formatPharosUrn("digest", digest.date),
      robots: robotsFrontMatter(isDigestIndexable(digest)),
    }) +
    `# ${digest.title}\n\n## Executive Summary\n\n${digest.text}\n\n## Extended\n\n${digest.extended}\n`
  );
}

export function* iterateDigestRoutes(): Generator<MarkdownRoute> {
  for (const digest of DIGEST_ENTRIES) {
    if (!isStaticDigestEdition(digest.date)) continue;
    yield { path: `/digest/${digest.date}/`, body: renderDigestDetail(digest) };
  }
}

export function renderDocMarkdown(doc: PublicDoc): string {
  const source = readFileSync(join(REPO_ROOT, "docs", doc.source), "utf-8");
  return (
    frontMatterBlock({
      title: doc.title,
      canonical: `https://pharos.watch/docs/${doc.slug}/`,
      description: doc.summary,
      urn: formatPharosUrn("methodology", doc.slug),
    }) +
    absolutizeMarkdownLinks(preparePublicDocMarkdown(source, { absoluteLinks: true }))
  );
}

export function renderDocsIndexMarkdown(): string {
  const sections = DOC_GROUPS.map((group) => {
    const docs = PUBLIC_DOCS.filter((doc) => doc.group === group)
      .map((doc) => `- [${doc.title}](https://pharos.watch/docs/${doc.slug}/): ${doc.summary}`)
      .join("\n");
    return `## ${group}\n\n${docs}`;
  }).join("\n\n");

  return (
    frontMatterBlock({
      title: "Documentation",
      canonical: "https://pharos.watch/docs/",
      description: "Architectural, methodology, and design documentation for Pharos.",
      urn: formatPharosUrn("page", "docs"),
    }) +
    `# Documentation\n\n${sections}\n`
  );
}

export function* iterateDocRoutes(): Generator<MarkdownRoute> {
  yield { path: "/docs/", body: renderDocsIndexMarkdown() };
  for (const doc of PUBLIC_DOCS) {
    yield { path: `/docs/${doc.slug}/`, body: renderDocMarkdown(doc) };
  }
}

// ---------------------------------------------------------------------------
// Exported route families (`EXPORTED_MARKDOWN_ROUTE_PREFIXES`): one twin per
// statically exported HTML route. Each iterator enumerates the same registry
// its page's `generateStaticParams` reads; `npm run seo:check` proves the 1:1
// parity in `out/`. Twins carry build-time registry and editorial facts only:
// live supply, prices and Chain Health stay on the HTML route and the API.
// ---------------------------------------------------------------------------

function routeUrnSlug(path: string): string {
  return path.replace(/^\/+|\/+$/g, "").replaceAll("/", "-").toLowerCase();
}

function coinPegLabel(coin: Pick<StablecoinMeta, "flags" | "pegReferenceId">): string {
  return getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
}

function coinLine(coin: Pick<StablecoinMeta, "id" | "name" | "symbol" | "flags" | "pegReferenceId">): string {
  return `- ${coinLink(coin)}: ${coinPegLabel(coin)} · ${BACKING_LABELS_SHORT[coin.flags.backing]} · ${GOVERNANCE_LABELS_SHORT[coin.flags.governance]}`;
}

// /compare/ -----------------------------------------------------------------

type StaticComparisonPage = (typeof STATIC_COMPARISON_PAGES)[number];

export function renderCompareHubMarkdown(): string {
  return finishMarkdown([
    familyFrontMatter({
      title: "Compare Stablecoins: Side-by-Side Analysis",
      path: "/compare/",
      description: `Compare ${HEADLINE_STABLECOIN_COUNT} stablecoins side by side across peg stability, liquidity depth, Safety Scores, supply history, mint/burn flows, and structural risk using Pharos live data.`,
      urn: formatPharosUrn("page", "compare"),
    }),
    "# Compare Stablecoins",
    `The live compare tool puts two to five of the ${HEADLINE_STABLECOIN_COUNT} active stablecoins in one view. The ${STATIC_COMPARISON_PAGES.length} static briefs below explain structural differences for selected pairs; open the live tool for current market data.`,
    "## Comparison briefs",
    STATIC_COMPARISON_PAGES.map((page) => `- ${mdLink(page.shortTitle, page.href)}: ${page.description}`).join("\n"),
  ]);
}

function renderComparisonRowCell(text: string, sources: readonly { label: string; href: string }[] | undefined): string {
  if (!sources?.length) return text;
  return `${text} (${sources.map((source) => mdLink(source.label, source.href)).join(", ")})`;
}

export function renderComparisonMarkdown(page: StaticComparisonPage, nowSec?: number): string {
  const { left, right, editorial } = page;
  const rows = buildComparisonAtAGlanceRows(page, nowSec);
  const snippet = buildComparisonSnippetAnswer(page);
  const related = [left, right].flatMap((coin) =>
    getStaticComparisonPagesForCoin(coin.id).filter((candidate) => candidate.slug !== page.slug),
  ).filter((candidate, index, all) => all.findIndex((other) => other.slug === candidate.slug) === index);

  return finishMarkdown([
    familyFrontMatter({
      title: page.title,
      path: page.href,
      description: page.description,
      urn: formatPharosUrn("page", `compare-${page.slug}`),
      ...(editorial ? { dateModified: editorial.updatedAt } : {}),
    }),
    `# ${left.name} (${left.symbol}) vs ${right.name} (${right.symbol})`,
    page.intro,
    `## Comparison brief\n\n${page.summary}`,
    `## Short answer\n\n### ${snippet.question}\n\n${snippet.answer}\n\n${snippet.caveat}`,
    editorial && [
      "## What differs in practice",
      ...editorial.sections.map((section) =>
        `### ${section.question}\n\n${section.answer}\n\n${section.sources.map((source) => renderMarkdownLink({ label: source.label, url: source.href })).join("\n")}`,
      ),
      `Issuer sources checked ${editorial.sourcesCheckedAt}. These describe product mechanics and terms, not an independent audit or a live reserve snapshot.`,
    ].join("\n\n"),
    [
      "## At a glance",
      renderTable(
        ["Metric", left.symbol, right.symbol],
        rows.map((row) => [
          row.label,
          renderComparisonRowCell(row.left, row.leftSources),
          renderComparisonRowCell(row.right, row.rightSources),
        ]),
      ),
      hasComparisonEvidenceRows(rows)
        ? "Report periods and redemption review dates refer to the linked evidence. Fees describe issuer or protocol charges; bank, network and delivery costs may apply."
        : "Source: checked-in StablecoinMeta profile fields in the current Pharos build. Deployment counts and reserve-provider labels are structural context, not current market data.",
    ].join("\n\n"),
    [
      "## FAQ",
      ...buildComparisonFaqItems(page).map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
    [
      "## Research links",
      [
        `- ${coinLink(left)} (\`${formatPharosUrn("coin", left.id)}\`)`,
        `- ${coinLink(right)} (\`${formatPharosUrn("coin", right.id)}\`)`,
        `- ${mdLink(`Live ${page.shortTitle} comparison`, buildComparePrefillUrl([left.id, right.id]))}`,
      ].join("\n"),
    ].join("\n\n"),
    related.length > 0 && `## Related comparisons\n\n${related.map((candidate) => `- ${mdLink(candidate.shortTitle, candidate.href)}`).join("\n")}`,
  ]);
}

export function* iterateCompareRoutes(): Generator<MarkdownRoute> {
  yield { path: "/compare/", body: renderCompareHubMarkdown() };
  const nowSec = Math.floor(Date.now() / 1_000);
  for (const page of STATIC_COMPARISON_PAGES) {
    yield { path: page.href, body: renderComparisonMarkdown(page, nowSec) };
  }
}

// /stablecoins/ ---------------------------------------------------------------

type CohortPage = { href: string; title: string; description: string; coins: readonly { id: string }[] };

function cohortLine(page: CohortPage, noun = "active"): string {
  return `- ${mdLink(page.title, page.href)} (${page.coins.length} ${noun}): ${page.description}`;
}

export function renderStablecoinsDirectoryMarkdown(): string {
  const profiles = [...CLIENT_TRACKED_STABLECOINS].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const axes: { label: string; href?: string; pages: readonly CohortPage[]; upcoming?: readonly CohortPage[]; note?: string }[] = [
    { label: "By peg currency", pages: PEG_TAXONOMY_PAGES, upcoming: PRE_LAUNCH_PEG_TAXONOMY_PAGES },
    { label: "By backing type", href: STABLECOIN_TAXONOMY_HUB_ROUTES.backing.path, pages: BACKING_TAXONOMY_PAGES },
    { label: "By governance model", href: STABLECOIN_TAXONOMY_HUB_ROUTES.governance.path, pages: GOVERNANCE_TAXONOMY_PAGES },
    {
      label: "By shared infrastructure",
      href: STABLECOIN_TAXONOMY_HUB_ROUTES.infrastructure.path,
      pages: INFRASTRUCTURE_TAXONOMY_PAGES,
      note: "A coin can sit in several infrastructure cohorts, so these counts do not add up to the universe.",
    },
  ];
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoins by Peg, Backing, Governance & Infrastructure",
      path: "/stablecoins/",
      description: `Browse ${HEADLINE_STABLECOIN_COUNT} active stablecoins sorted by peg currency, collateral backing, governance model, and shared infrastructure.`,
      urn: formatPharosUrn("page", "stablecoins"),
    }),
    "# Stablecoins",
    `Every stablecoin profile Pharos tracks, and the ${HEADLINE_STABLECOIN_COUNT} active stablecoins grouped by peg currency, backing type, governance model and shared infrastructure. For how each design keeps its peg, see the ${mdLink("mechanism explainers", "/learn/mechanisms/")}.`,
    ...axes.map((axis) => [
      `## ${axis.href ? mdLink(axis.label, axis.href) : axis.label}`,
      ...(axis.note ? [axis.note] : []),
      [
        ...axis.pages.map((page) => cohortLine(page)),
        ...(axis.upcoming ?? []).map((page) => cohortLine(page, "pre-launch")),
      ].join("\n"),
    ].join("\n\n")),
    `## Stablecoin list\n\n${profiles.length} tracked profiles, including pre-launch, frozen and historical records.\n\n${profiles.map((coin) => `- ${coinLink(coin)}`).join("\n")}`,
  ]);
}

function renderTaxonomyHubMarkdown(route: StablecoinTaxonomyHubRouteConfig): string {
  return finishMarkdown([
    familyFrontMatter({
      title: route.title,
      path: route.path,
      description: route.description(getStablecoinTaxonomyHubTotal(route)),
      urn: formatPharosUrn("page", routeUrnSlug(route.path)),
    }),
    `# ${route.title}`,
    ...route.leadParagraphs,
    `## ${route.itemListName}\n\n${route.pages.map((page) => cohortLine(page)).join("\n")}`,
    `${mdLink("All stablecoin taxonomies", "/stablecoins/")}`,
  ]);
}

function renderTaxonomyCohortMarkdown(page: StablecoinTaxonomyHubRouteConfig["pages"][number]): string {
  return finishMarkdown([
    familyFrontMatter({
      title: page.title,
      path: page.href,
      description: page.description,
      urn: formatPharosUrn("page", routeUrnSlug(page.href)),
    }),
    `# ${page.title}`,
    page.intro,
    `## Tracked stablecoins (${page.coins.length})\n\n${page.coins.map(coinLine).join("\n")}`,
    STATIC_CONTEXT_NOTE,
  ]);
}

const PEG_REGIME_HUBS: Partial<Record<string, readonly { href: string; title: string }[]>> = {
  EUR: [{ href: "/compliance/mica/", title: "MiCA-Authorized Stablecoins" }],
  USD: [
    { href: "/compliance/genius-act/", title: "GENIUS Act Stablecoin Tracker" },
    { href: "/compliance/mica/", title: "MiCA-Authorized Stablecoins" },
  ],
};

function renderPegHubMarkdown(page: (typeof PEG_HUB_PAGES)[number]): string {
  const cohortIds = new Set(page.coins.map((coin) => coin.id));
  const comparisons = STATIC_COMPARISON_PAGES.filter((comparison) =>
    cohortIds.has(comparison.left.id) && cohortIds.has(comparison.right.id));
  const { launched, announced } = partitionPegLaunches(page.upcomingCoins);
  const related = [...(PEG_REGIME_HUBS[page.value] ?? []), ...getRelatedPegHubs(page)];
  return finishMarkdown([
    familyFrontMatter({
      title: page.title,
      path: page.href,
      description: page.description,
      urn: formatPharosUrn("page", routeUrnSlug(page.href)),
    }),
    `# ${page.title}`,
    page.intro,
    !page.preLaunchOnly && page.riskSummary,
    !page.preLaunchOnly && `## Active stablecoins (${page.coins.length})\n\n${page.coins.map(coinLine).join("\n")}`,
    page.trackedFunds.length > 0 &&
      `## Tracked tokenized funds (${page.trackedFunds.length})\n\nTokenized funds on this peg are listed beside the hub; they are not stablecoins and are not counted as cohort members.\n\n${page.trackedFunds.map((coin) => `- ${coinLink(coin)}`).join("\n")}`,
    announced.length > 0 && `## Announced projects (${announced.length})\n\n${announced.map(coinLine).join("\n")}`,
    launched.length > 0 && `## Launched (awaiting tracking) (${launched.length})\n\n${launched.map(coinLine).join("\n")}`,
    ...(page.preLaunchOnly ? getPegLaunchFaq(page).map(({ question, answer }) => `## ${question}\n\n${answer}`) : []),
    comparisons.length > 0 && `## Comparisons\n\n${comparisons.map((comparison) => `- ${mdLink(comparison.shortTitle, comparison.href)}`).join("\n")}`,
    related.length > 0 && `## Related hubs\n\n${related.map((hub) => `- ${mdLink(hub.title, hub.href)}`).join("\n")}`,
    STATIC_CONTEXT_NOTE,
  ]);
}

/**
 * Safety cells for the freeze-free cohort through the peg hubs' current
 * publication admission: provisional and held grades keep their qualifier, and
 * a publication that fails admission withholds both the grade and its date.
 */
function admitFreezeFreeSafetyScores(coins: readonly StablecoinMeta[], assessedAtSec: number) {
  const cells = new Map<string, string>();
  let snapshotDate: string | null = null;
  for (let index = 0; index < coins.length; index += SAFETY_SCORES_PREVIEW_MAX_ROWS) {
    const preview = buildCurrentSafetyScoresPreview(
      PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"],
      coins.slice(index, index + SAFETY_SCORES_PREVIEW_MAX_ROWS),
      assessedAtSec,
    );
    if (!preview) continue;
    snapshotDate = preview.snapshotDate;
    for (const row of preview.rows) {
      cells.set(row.id, `${row.grade} (${row.score}/100${formatSafetyQualifierSuffix(row)})`);
    }
  }
  return { cells, snapshotDate };
}

function renderFreezeFreeStablecoinsMarkdown(nowSec = Math.floor(Date.now() / 1_000)): string {
  const coins = getFreezeFreeStablecoins().sort((left, right) => left.name.localeCompare(right.name));
  const safety = admitFreezeFreeSafetyScores(coins, nowSec);
  const openReviews = coins.filter((coin) => getFreezeExposureQualification(coin) !== null);
  const rows = coins.map((coin) => [
    coinLink(coin),
    coinPegLabel(coin),
    GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance,
    BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing,
    getFreezeExposureQualification(coin)
      ? "No exposure established; low-confidence or unresolved"
      : "No exposure established",
    safety.cells.get(coin.id) ?? "Unavailable",
    `${coin.collateral ?? "Reserve composition not recorded"} · Custody: ${coin.custodyModel ? CUSTODY_MODEL_LABELS[coin.custodyModel] : "not recorded"}`,
  ]);
  return finishMarkdown([
    familyFrontMatter({
      title: "Freeze-Free Stablecoins",
      path: "/stablecoins/freeze-free/",
      description: `${coins.length} active stablecoins with no direct holder-freeze control and no reserve-majority (>50%) upstream freeze exposure established in Pharos's review. Not a censorship-resistance guarantee.`,
      urn: formatPharosUrn("page", "stablecoins-freeze-free"),
    }),
    "# Freeze-Free Stablecoins",
    `Pharos lists ${coins.length} active stablecoins whose freeze-control review established no direct holder-freeze control and no reserve-majority (strictly more than 50% of measured backing) upstream freeze exposure. That is not a finding of zero exposure: collateral below the majority threshold can still sit with freezable issuers or custodians, and incomplete reserve visibility can leave the question open. Unknown or unreviewed assets, pre-launch and retired assets, and tokenized funds are excluded.`,
    "A negative review is not a censorship-resistance guarantee. Governance upgrades, oracle dependencies and faults in the underlying protocol can still interrupt access, transfers or redemption; Pharos evaluates those separately through Safety Scores and each profile.",
    renderTable(
      ["Stablecoin", "Peg", "Governance", "Backing", "Freeze review", safety.snapshotDate ? `Safety Score (as of ${safety.snapshotDate})` : "Safety Score", "Reserves and custody"],
      rows,
    ),
    openReviews.length > 0
      && `Review posture: the reviews for ${openReviews.map((coin) => coin.symbol).join(", ")} keep a No verdict only because no qualifying exposure could be established; their own evidence records the exposure as low-confidence or unresolved, not as zero.`,
    !safety.snapshotDate && "Safety Scores are withheld: the current Safety publication did not pass admission for this build.",
    `Related: ${mdLink("FreezeWatch address checker", "/freezewatch/")} · ${mdLink("Stablecoin directory", "/stablecoins/")} · ${mdLink("Safety Scores", "/safety-scores/")}`,
    STATIC_CONTEXT_NOTE,
  ]);
}

export function* iterateStablecoinsDirectoryRoutes(): Generator<MarkdownRoute> {
  yield { path: "/stablecoins/", body: renderStablecoinsDirectoryMarkdown() };
  yield { path: "/stablecoins/freeze-free/", body: renderFreezeFreeStablecoinsMarkdown() };
  for (const page of PEG_HUB_PAGES) yield { path: page.href, body: renderPegHubMarkdown(page) };
  for (const route of Object.values(STABLECOIN_TAXONOMY_HUB_ROUTES)) {
    yield { path: route.path, body: renderTaxonomyHubMarkdown(route) };
    for (const page of route.pages) yield { path: page.href, body: renderTaxonomyCohortMarkdown(page) };
  }
}

// /compliance/ ------------------------------------------------------------------

const COMPLIANCE_DISCLAIMER =
  "Informational, not legal advice. Statuses are editorial assignments against public registers, regulator notices and issuer disclosures, and may lag real-world authorizations or restrictions.";

function formatSafetyCell(id: string): string {
  const assessment = getSnapshotSafetyAssessment(id);
  return assessment ? formatSafetyScoreCell(assessment) : "Not rated";
}

function micaRegisterReference(row: MicaComplianceRow): string {
  const reference = row.references[0];
  return reference ? mdLink(reference.label, reference.url) : "Not recorded";
}

function renderMicaTable(rows: readonly MicaComplianceRow[]): string {
  return renderTable(
    ["Stablecoin", "Status", "Token type", "Issuer entity", "Competent authority", "Evidence", `Safety Score (${PUBLIC_DATASET_CURRENT_DATE})`],
    rows.map((row) => [
      coinLink(row),
      MICA_STATUS_BADGE_STYLES[row.status].label,
      `${row.tokenType ?? "Not recorded"}${row.significant ? " (significant)" : ""}`,
      `${row.authorizedEntity ?? "Not recorded"}${row.authorizationType ? ` (${MICA_AUTHORIZATION_TYPE_LABELS[row.authorizationType]})` : ""}`,
      row.competentAuthority ?? "Not recorded",
      micaRegisterReference(row),
      formatSafetyCell(row.id),
    ]),
  );
}

function geniusFinding(value: boolean | undefined): string {
  return value === undefined ? "Not recorded" : value ? "Published" : "Not found";
}

function renderGeniusTable(rows: readonly GeniusComplianceRow[], watchIds: ReadonlySet<string>): string {
  return renderTable(
    ["Stablecoin", "Status", "Issuer pathway", "Issuer entity", "Regulator", "Reserve disclosure", "Redemption policy", "Monthly attestation", "Reviewed"],
    rows.map((row) => {
      const regulator = row.primaryFederalRegulator && row.primaryFederalRegulator !== "Unknown"
        ? row.primaryFederalRegulator
        : row.licensingRegulator ?? row.stateRegulator;
      return [
        coinLink(row),
        `${GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[row.status].label}${watchIds.has(row.id) ? " (Implementation Watch)" : ""}`,
        GENIUS_ISSUER_PATHWAY_LABELS[row.issuerPathway],
        row.issuerEntity ?? "Not recorded",
        regulator ?? "Not recorded",
        row.reserveDisclosureUrl && row.reserveDisclosurePresent
          ? mdLink("Published", row.reserveDisclosureUrl)
          : geniusFinding(row.reserveDisclosurePresent),
        geniusFinding(row.redemptionPolicyRecorded),
        geniusFinding(row.monthlyAttestationRecorded),
        row.reviewedAt ?? "Not recorded",
      ];
    }),
  );
}

function renderRegimeSources(): string {
  const references = GENIUS_REGIME_STATE.sourceReferences ?? [];
  return [
    renderMarkdownLink({ label: GENIUS_REGIME_STATE.sourceLabel, url: GENIUS_REGIME_STATE.sourceUrl }),
    ...references.map((reference) => renderMarkdownLink({ label: reference.label, url: reference.url })),
  ].join("\n");
}

export function renderComplianceMarkdown(): MarkdownRoute[] {
  const summary = buildComplianceSummary();
  const partition = buildComplianceLifecyclePartition();
  const micaInScope = partition.mica.active.filter((row) => row.status !== "out-of-scope");
  const micaOutOfScope = partition.mica.active.filter((row) => row.status === "out-of-scope");
  const micaOutOfScopeFunds = micaOutOfScope.filter((row) => isTokenizedFundId(row.id)).length;
  const micaAuthorized = partition.mica.active.filter((row) => row.status === "authorized");
  const geniusRows = [...partition.genius.main, ...partition.genius.watch];
  const watchIds = new Set(partition.genius.watch.map((row) => row.id));
  const signals = countGeniusSignals(geniusRows);
  const effective = partition.genius.isGeniusEffective;
  const phaseClause = effective ? "under the effective regime" : `before the ${GENIUS_REGIME_STATE.statutoryFallbackEffectiveDate} effective date`;
  const latestReviewedAt = geniusRows.reduce<string | null>(
    (latest, row) => (row.reviewedAt && (!latest || row.reviewedAt > latest) ? row.reviewedAt : latest),
    null,
  );
  const geniusDetail = geniusRows
    .filter((row) => row.status !== "no-public-authorization-found" && row.status !== "not-applicable")
    .sort((a, b) => GENIUS_STATUS_DISPLAY_ORDER.indexOf(a.status) - GENIUS_STATUS_DISPLAY_ORDER.indexOf(b.status));
  const distribution = buildComplianceStatusDistribution();
  // The hub mirrors its HTML counts: every assessed MiCA row, not only active ones.
  const hubMicaOutOfScope = distribution.mica.find((band) => band.status === "out-of-scope")?.count ?? 0;
  const hubMicaInScope = Math.max(summary.micaAssessed - hubMicaOutOfScope, 0);

  const hub = finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Compliance Tracker: MiCA & GENIUS Act",
      path: "/compliance/",
      description: `${summary.micaAuthorized} of ${hubMicaInScope} in-scope active stablecoins (${summary.micaAssessed} assessed) hold MiCA authorization. GENIUS Act: ${signals.approved} approved, ${signals.intent} issuer or filing signals across ${summary.geniusTracked} tracked coins${effective ? "" : ` (effective ${GENIUS_REGIME_STATE.effectiveDate})`}.`,
      urn: formatPharosUrn("page", "compliance"),
    }),
    "# Compliance Tracker",
    "Where each assessed stablecoin stands under EU MiCA and the U.S. GENIUS Act, sourced from public registers, regulator notices, and issuer disclosures.",
    `## ${mdLink("MiCA-authorized stablecoins", "/compliance/mica/")}\n\n${summary.micaAuthorized} of ${hubMicaInScope} in-scope active stablecoins hold MiCA authorization (${summary.micaAssessed} assessed).\n\n${renderTable(["MiCA status", "Assessed rows"], distribution.mica.map((band) => [MICA_STATUS_BADGE_STYLES[band.status].label, String(band.count)]))}`,
    `## ${mdLink("GENIUS Act implementation signals", "/compliance/genius-act/")}\n\n${signals.approved} of ${summary.geniusTracked} reviewed stablecoins hold a reviewed PPSI approval or state qualification; ${signals.intent} more show an issuer or filing signal${effective ? "" : " while the regime is pre-effective"}.\n\n${renderTable(["GENIUS status", "Reviewed rows"], distribution.genius.map((band) => [GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[band.status].label, String(band.count)]))}`,
    `## Sources\n\n${renderRegimeSources()}`,
    COMPLIANCE_DISCLAIMER,
  ]);

  const mica = finishMarkdown([
    familyFrontMatter({
      title: "MiCA-Authorized Stablecoins: EU EMT & ART",
      path: "/compliance/mica/",
      description: `${micaAuthorized.length} of ${micaInScope.length} in-scope active stablecoins hold MiCA authorization (${partition.mica.active.length} assessed). Issuer, regulator, white paper and Safety Score per EMT and ART.`,
      urn: formatPharosUrn("dataset", "compliance-mica"),
    }),
    "# MiCA-Authorized Stablecoins",
    `${micaAuthorized.length} of ${micaInScope.length} in-scope active stablecoins hold MiCA authorization; ${micaOutOfScope.length - micaOutOfScopeFunds} assessed active stablecoins${micaOutOfScopeFunds > 0 ? ` and ${micaOutOfScopeFunds} tokenized funds (not stablecoins)` : ""} are out of scope. Safety Scores come from the ${PUBLIC_DATASET_CURRENT_DATE} release dataset.`,
    `## In-scope active stablecoins (${micaInScope.length})\n\n${renderMicaTable(MICA_STATUS_DISPLAY_ORDER.flatMap((status) => micaInScope.filter((row) => row.status === status)))}`,
    partition.mica.preLaunch.length > 0 &&
      `## Pre-launch (${partition.mica.preLaunch.length})\n\nOutside the active counts.\n\n${partition.mica.preLaunch.map((row) => `- ${coinLink(row)}: ${MICA_STATUS_BADGE_STYLES[row.status].label}`).join("\n")}`,
    partition.mica.inactive.length > 0 &&
      `## Frozen or delisted (${partition.mica.inactive.length})\n\nOutside the active counts.\n\n${partition.mica.inactive.map((row) => `- ${coinLink(row)}: ${MICA_STATUS_BADGE_STYLES[row.status].label}`).join("\n")}`,
    COMPLIANCE_DISCLAIMER,
  ]);

  const genius = finishMarkdown([
    familyFrontMatter({
      title: "GENIUS Act Stablecoin Compliance Tracker",
      path: "/compliance/genius-act/",
      description: `${signals.approved} GENIUS Act approvals and ${signals.intent} issuer or filing signals across ${geniusRows.length} reviewed stablecoins: issuer pathway, regulator and reserve disclosures ${phaseClause}.`,
      urn: formatPharosUrn("dataset", "compliance-genius-act"),
      ...(latestReviewedAt ? { dateModified: latestReviewedAt } : {}),
    }),
    "# GENIUS Act Stablecoin Tracker",
    `${signals.approved} reviewed approvals and ${signals.intent} issuer or filing signals across ${geniusRows.length} reviewed stablecoins ${phaseClause}. These are implementation signals, not legal approvals.`,
    [
      "## Regime timeline",
      [
        `- Public law: ${GENIUS_REGIME_STATE.publicLawDate}`,
        ...(GENIUS_REGIME_STATE.finalRulesIssuedAt ? [`- Final rules issued: ${GENIUS_REGIME_STATE.finalRulesIssuedAt}`] : []),
        `- Statutory fallback effective date: ${GENIUS_REGIME_STATE.statutoryFallbackEffectiveDate}`,
        `- Regime state reviewed: ${GENIUS_REGIME_STATE.reviewedAt}`,
      ].join("\n"),
    ].join("\n\n"),
    `## Implementation signals (${geniusDetail.length})\n\n${geniusDetail.length > 0 ? renderGeniusTable(geniusDetail, watchIds) : "No reviewed stablecoin shows an approval or filing signal yet."}`,
    `${geniusRows.length - geniusDetail.length} further reviewed stablecoins have no public authorization found or are not applicable; see the ${mdLink("compliance workbench", "/compliance/")}.`,
    `## Sources\n\n${renderRegimeSources()}`,
    COMPLIANCE_DISCLAIMER,
  ]);

  return [
    { path: "/compliance/", body: hub },
    { path: "/compliance/mica/", body: mica },
    { path: "/compliance/genius-act/", body: genius },
  ];
}

export function* iterateComplianceRoutes(): Generator<MarkdownRoute> {
  yield* renderComplianceMarkdown();
}

// /chains/ --------------------------------------------------------------------

export function renderChainsDirectoryMarkdown(): string {
  const entries = getChainDirectoryEntries();
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Distribution by Chain",
      path: "/chains/",
      description: "Ranking blockchain networks by stablecoin supply, health score, and composition. Explore per-chain stablecoin analytics on Pharos.",
      urn: formatPharosUrn("page", "chains"),
    }),
    "# Chains",
    `Pharos profiles ${entries.length} blockchain networks. Deployment counts are checked-in registry contracts for active stablecoins, not supply. The live leaderboard ranks chains by supply and Chain Health Score (${mdLink(`methodology ${CHAIN_HEALTH_METHODOLOGY_VERSION}`, CHAIN_HEALTH_METHODOLOGY_CHANGELOG_PATH)}).`,
    `## Chain profiles\n\n${renderTable(
      ["Chain", "Type", "Mapped contracts"],
      entries.map((entry) => [mdLink(entry.name, entry.href), entry.type, String(entry.deploymentCount)]),
    )}`,
    STATIC_CONTEXT_NOTE,
  ]);
}

function renderChainDeploymentTable(label: string, deployments: readonly ChainTrackedDeployment[]): string {
  return renderTable(
    [label, "Peg", "Backing", "Governance", "Contracts"],
    rankChainDeployments(deployments).map((deployment) => [
      mdLink(`${deployment.name} (${deployment.symbol})`, deployment.href),
      deployment.pegLabel,
      deployment.backingLabel,
      deployment.governanceLabel,
      String(deployment.contractCount),
    ]),
  );
}

export function renderChainMarkdown(chainId: string): string {
  const meta = CHAIN_META[chainId];
  if (!meta) throw new Error(`Unknown chain id: ${chainId}`);
  const deployments = getTrackedDeploymentsForChain(chainId);
  // Tokenized funds share the registry but are never counted or labelled as stablecoins.
  const stablecoins = deployments.filter((deployment) => !isTokenizedFundId(deployment.id));
  const funds = deployments.filter((deployment) => isTokenizedFundId(deployment.id));
  const contractCount = stablecoins.reduce((sum, deployment) => sum + deployment.contractCount, 0);
  const fundClause = funds.length > 0
    ? ` It also lists ${funds.length} tracked tokenized fund${funds.length === 1 ? "" : "s"}, which are not stablecoins.`
    : "";
  const taxonomyLinks = getRelatedChainTaxonomyLinks(deployments);
  const runtime = meta.type === "evm" && meta.evmChainId != null
    ? `an EVM network (chain ID ${meta.evmChainId})`
    : meta.type === "tron" ? "a Tron account-model network" : "a non-EVM or app-specific network";
  return finishMarkdown([
    familyFrontMatter({
      title: `${meta.name} Stablecoins`,
      path: `/chains/${chainId}/`,
      description: stablecoins.length > 0
        ? `${meta.name} stablecoin profile: ${stablecoins.length} tracked stablecoins with ${contractCount} mapped contracts in the Pharos registry.`
        : `${meta.name} stablecoin profile: no active tracked stablecoin contract is mapped in the Pharos registry yet.`,
      urn: formatPharosUrn("page", `chain-${chainId}`),
      robots: robotsFrontMatter(isChainProfileIndexable(chainId)),
    }),
    `# ${meta.name} Stablecoins`,
    (stablecoins.length > 0
      ? `${meta.name} is ${runtime}. The checked-in Pharos registry maps ${contractCount} contracts across ${stablecoins.length} tracked stablecoins to it.`
      : `${meta.name} is ${runtime}. The checked-in registry maps zero active tracked stablecoin contracts to this profile; that is a registry gap, not evidence of zero stablecoin activity.`) + fundClause,
    chainId === "scroll" &&
      `## ${SCROLL_PUBLIC_ACCESS_NOTICE.title}\n\n${SCROLL_PUBLIC_ACCESS_NOTICE.message}\n\nUpdated ${SCROLL_PUBLIC_ACCESS_NOTICE.asOf} · Sources: ${SCROLL_PUBLIC_ACCESS_NOTICE.sources.map(({ label, url }) => mdLink(label, url)).join(", ")}`,
    meta.explorerUrl && `Explorer: ${mdLink(new URL(meta.explorerUrl).hostname, meta.explorerUrl)}`,
    stablecoins.length > 0 && `## Tracked stablecoins (${stablecoins.length})\n\n${renderChainDeploymentTable("Stablecoin", stablecoins)}`,
    funds.length > 0 &&
      `## Tracked tokenized funds (${funds.length}, not stablecoins)\n\nTokenized funds deployed on ${meta.name} are listed beside its stablecoins; they are not stablecoins and are not counted above.\n\n${renderChainDeploymentTable("Tokenized fund", funds)}`,
    taxonomyLinks.length > 0 &&
      `## Related stablecoin hubs\n\n${taxonomyLinks.map((link) => `- ${mdLink(link.title, link.href)} (${link.count} on ${meta.name})`).join("\n")}`,
    STATIC_CONTEXT_NOTE,
  ]);
}

export function* iterateChainRoutes(): Generator<MarkdownRoute> {
  yield { path: "/chains/", body: renderChainsDirectoryMarkdown() };
  for (const chainId of getActiveChainIds()) {
    yield { path: `/chains/${chainId}/`, body: renderChainMarkdown(chainId) };
  }
}

// /learn/ -------------------------------------------------------------------

function cleanProse(text: string): string {
  return stripTermMarkup(text);
}

export function renderCaseStudiesHubMarkdown(): string {
  const counts = CASE_STUDY_OUTCOME_COUNTS;
  return finishMarkdown([
    familyFrontMatter({
      title: CASE_STUDY_HUB.title,
      path: "/learn/case-studies/",
      description: CASE_STUDY_HUB.description,
      urn: formatPharosUrn("page", "case-studies"),
    }),
    `# ${CASE_STUDY_HUB.heading}`,
    `${CASE_STUDY_LIST.length} long-form retrospectives on stablecoin depegs, failures and recoveries: ${counts.died} died, ${counts.wounded} wounded, ${counts.survived} survived.`,
    CASE_STUDY_LIST.map((study) =>
      `- ${mdLink(study.title, `/learn/case-studies/${study.slug}/`)} (${study.eventDateLabel}; ${MECHANISM_ARCHETYPE_LABELS[study.archetype]}; ${study.outcome}): ${cleanProse(study.subtitle)}`,
    ).join("\n"),
  ]);
}

export function renderCaseStudyMarkdown(study: (typeof CASE_STUDY_LIST)[number]): string {
  const path = `/learn/case-studies/${study.slug}/`;
  const relatedCoins = (study.relatedCoins ?? []).flatMap((related) => {
    const coin = TRACKED_META_BY_ID.get(related.coinId);
    return coin ? [`- ${coinLink(coin)}: ${cleanProse(related.note)}`] : [];
  });
  return finishMarkdown([
    familyFrontMatter({
      title: study.metaTitle ?? study.title,
      path,
      description: study.metaDescription,
      urn: formatPharosUrn("page", `case-study-${study.slug}`),
      datePublished: study.datePublished,
    }),
    `# ${study.title}`,
    `**${study.eyebrow}** · ${study.eventDateLabel} · Mechanism: ${mdLink(MECHANISM_ARCHETYPE_LABELS[study.archetype], getMechanismExplainerPath(study.archetype))} · Outcome: ${study.outcome}`,
    cleanProse(study.subtitle),
    ...study.lead.map(cleanProse),
    (study.takeaways?.length ?? 0) > 0 && `## Key takeaways\n\n${(study.takeaways ?? []).map((item) => `- ${cleanProse(item)}`).join("\n")}`,
    `## Timeline\n\n${study.timeline.map((item) => `- **${item.dateISO.slice(0, 10)} — ${item.headline}:** ${cleanProse(item.body)}`).join("\n")}`,
    ...study.sections.map((section) => `## ${section.heading}\n\n${section.paragraphs.map(cleanProse).join("\n\n")}`),
    `## What to watch\n\n${study.watchpoints.map((item) => `- ${cleanProse(item)}`).join("\n")}`,
    relatedCoins.length > 0 && `## Related stablecoins\n\n${relatedCoins.join("\n")}`,
    study.crossLinks.length > 0 && `## Related pages\n\n${study.crossLinks.map((link) => `- ${mdLink(link.label, link.href)}`).join("\n")}`,
    `## Sources\n\n${study.sources.map((source) => renderMarkdownLink({ label: source.label, url: source.href })).join("\n")}`,
  ]);
}

export function renderMechanismsHubMarkdown(): string {
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Mechanism Explainers",
      path: "/learn/mechanisms/",
      description: "Learn how every stablecoin mechanism holds its peg: fiat-backed, tokenized Treasuries, CDP, delta-neutral, algorithmic, tokenized credit funds, and commodity claims.",
      urn: formatPharosUrn("page", "mechanisms"),
    }),
    "# How a stablecoin holds its peg",
    "The mechanism a coin uses determines how it survives stress. These explainers map every tracked design: what produces the peg, where it tends to fail, and which Pharos signals fire first when it does.",
    `${MECHANISM_ARCHETYPE_VALUES.length} plain-English explainers for the stablecoin mechanism archetypes Pharos tracks.`,
    MECHANISM_ARCHETYPE_VALUES.map((archetype) =>
      `- ${mdLink(ARCHETYPE_CONTENT[archetype].headline, getMechanismExplainerPath(archetype))}: ${cleanProse(ARCHETYPE_CONTENT[archetype].subtitle)}`,
    ).join("\n"),
  ]);
}

export function renderMechanismMarkdown(archetype: MechanismArchetype): string {
  const content = ARCHETYPE_CONTENT[archetype];
  // Mirrors the HTML examples (quarantined coins drop out); tokenized funds are listed apart, never as stablecoins.
  const examples = content.representativeCoins.flatMap((entry) => {
    const coin = TRACKED_META_BY_ID.get(entry.coinId);
    return coin && !isQuarantinedStablecoinMeta(coin)
      ? [{ fund: isTokenizedFundId(coin.id), line: `- ${coinLink(coin)}: ${cleanProse(entry.note)}` }]
      : [];
  });
  const coins = examples.filter((example) => !example.fund).map((example) => example.line);
  const funds = examples.filter((example) => example.fund).map((example) => example.line);
  return finishMarkdown([
    familyFrontMatter({
      title: MECHANISM_EXPLAINER_TITLES[archetype],
      path: getMechanismExplainerPath(archetype),
      description: cleanProse(content.subtitle),
      urn: formatPharosUrn("page", `mechanism-${archetype}`),
    }),
    `# ${content.headline}`,
    `Edited by ${mdLink("TokenBrice", "/about/#team")} for Pharos · ${EDITORIAL_POLICY_LINK} · Sources checked ${content.lastChecked}`,
    cleanProse(content.subtitle),
    ...content.lead.map(cleanProse),
    `## How it works\n\n${content.howItWorks.map((step, index) => `${index + 1}. **${step.title}.** ${cleanProse(step.body)}`).join("\n")}`,
    `## Risk profile\n\n${content.riskProfile.map((risk) => `- **${risk.headline}:** ${cleanProse(risk.body)}`).join("\n")}`,
    coins.length > 0 && `## Representative stablecoins\n\n${coins.join("\n")}`,
    funds.length > 0 && `## Representative tokenized funds (not stablecoins)\n\n${funds.join("\n")}`,
    content.variations.length > 0 && `## Variations\n\n${content.variations.map((variation) => `### ${variation.title}\n\n${cleanProse(variation.body)}`).join("\n\n")}`,
    `## What to watch\n\n${content.whatToWatch.map((item) => `- ${cleanProse(item)}`).join("\n")}`,
    (content.decommissioned?.length ?? 0) > 0 &&
      `## Decommissioned\n\n${(content.decommissioned ?? []).map((entry) => `- **${entry.name} (${entry.date}):** ${cleanProse(entry.obituary)}`).join("\n")}`,
    `## Primary sources\n\n${content.sources.map(({ label, href }, index) => `${index + 1}. ${mdLink(label, href)}`).join("\n")}`,
    content.crossLinks.length > 0 && `## Related pages\n\n${content.crossLinks.map((link) => `- ${mdLink(link.label, link.href)}`).join("\n")}`,
  ]);
}

/**
 * The publication split `src/lib/failure-scenario-index.ts` also uses (that
 * module is `server-only` and cannot load under tsx).
 */
function selectScenarioDossiers(now = new Date()) {
  return partitionFailureScenarioDossiers(failureScenarios as FailureScenariosById, TRACKED_STABLECOINS, now);
}

function selectPublishedScenarios(now?: Date) {
  return selectScenarioDossiers(now).published;
}

const SCENARIO_EVIDENCE_LABELS = {
  "verified-onchain": "verified onchain", documented: "documented", inferred: "inferred", unverified: "unverified",
} as const;

function scenarioStageLine(stage: FailureScenarioStage, number: number): string {
  const action = stage.actionIsCode ? `\`${stage.action}\`` : cleanProse(stage.action);
  return [
    `${number}. **${stage.title}** (${SCENARIO_EVIDENCE_LABELS[stage.evidence]}). ${cleanProse(stage.explanation)}`,
    `   Actor: ${cleanProse(stage.actor)}. Action: ${action}. Elapsed: ${cleanProse(stage.elapsed)}. Cost: ${cleanProse(stage.cost)}.`,
    stage.missingDefense ? `   Missing defense: ${cleanProse(stage.missingDefense)}` : null,
  ].filter(Boolean).join("\n");
}

function scenarioSequenceMarkdown(scenario: FailureScenario): string {
  const branchAfter = scenario.branchPoint?.afterStageId;
  const lines: string[] = [];
  let number = 0;
  for (const stage of scenario.stages) {
    lines.push(scenarioStageLine(stage, ++number));
    if (stage.id !== branchAfter || !scenario.branchPoint) continue;
    // Alternatives share the next position; they never run one after another.
    const forkAt = number;
    let longest = 0;
    for (const branch of scenario.branchPoint.branches) {
      lines.push(`Alternative route: **${branch.label}** (keys: ${cleanProse(branch.keys)}). ${cleanProse(branch.premise)}`);
      branch.stages.forEach((branchStage, index) => lines.push(scenarioStageLine(branchStage, forkAt + index + 1)));
      longest = Math.max(longest, branch.stages.length);
    }
    number = forkAt + longest;
  }
  return lines.join("\n\n");
}

export function renderFailureScenarioDossierMarkdown(entry: ReturnType<typeof selectPublishedScenarios>[number]): string {
  const { coin, scenario, reviewedAt } = entry;
  const pin = scenario.evidencePin;
  const sources = scenario.sources.map((source, index) =>
    `${index + 1}. ${mdLink(source.label, source.url)}${source.observedAt ? ` (observed ${source.observedAt.slice(0, 10)})` : ""}${source.block != null ? ` (block ${source.block})` : ""}`);
  const approved = reviewedAt.slice(0, 10);
  const pinned = pin.observedAt.slice(0, 10);
  return finishMarkdown([
    familyFrontMatter({
      title: failureScenarioDossierTitle(coin.symbol),
      path: failureScenarioDossierPath(coin.id),
      description: failureScenarioDossierDescription(coin.symbol),
      urn: formatPharosUrn("page", `scenario-${coin.id}`, approved),
      datePublished: approved,
      dateModified: approved > pinned ? approved : pinned,
    }),
    `# How could ${coin.symbol} break?`,
    cleanProse(scenario.thesis),
    `This is a curated, hypothetical stress analysis: not a prediction that ${coin.symbol} will fail, not an observed compromise, and not a Safety Score input. Content approved ${approved}; evidence pinned ${pinned} at ${formatChainName(pin.chainId)} (chain ID ${pin.chainId}) block ${pin.block}.`,
    `## Premise\n\n${cleanProse(scenario.premise)}`,
    scenario.keyFigures.length > 0 &&
      `## Key figures\n\n${scenario.keyFigures.map((figure) => `- **${figure.value}**: ${cleanProse(figure.label)} (${SCENARIO_EVIDENCE_LABELS[figure.evidence]})`).join("\n")}`,
    `## The failure sequence\n\n${scenario.window ? `${scenario.window.label}: ${scenario.window.duration}. ${cleanProse(scenario.window.note)}\n\n` : ""}${scenarioSequenceMarkdown(scenario)}`,
    scenario.defenders.length > 0 &&
      `## Who could stop it?\n\n${scenario.defenders.map((defender) =>
        `- **${defender.name}** (${DEFENDER_VERDICT_LABEL[defender.verdict]}; evidence: ${EVIDENCE_LABEL[defender.evidence]}): ${cleanProse(defender.why)}`).join("\n")}`,
    scenario.exposure.length > 0 &&
      `## Who holds the loss?\n\n${scenario.exposure.map((item) =>
        `- **${item.label}** (evidence: ${EVIDENCE_LABEL[item.evidence]}): ${cleanProse(item.detail)}`).join("\n")}`,
    `## What would invalidate this scenario?\n\nStatuses are as recorded in this approved version, not live readings.\n\n${scenario.falsifiers.map((falsifier) =>
      `- ${cleanProse(falsifier.condition)} (${falsifier.effect}; status ${falsifier.status}${falsifier.checkedAtBlock != null ? `, checked at block ${falsifier.checkedAtBlock}` : ""})`).join("\n")}`,
    `## Sources\n\n${sources.join("\n")}`,
    `## Related pages\n\n${[
      mdLink(`This scenario on the ${coin.symbol} profile`, `${buildStablecoinUrl(coin.id)}#how-it-breaks`),
      coinLink(coin),
      ...CASE_STUDY_LIST.filter((study) => study.primaryCoinId === coin.id).map((study) => mdLink(`Case study: ${study.title}`, `/learn/case-studies/${study.slug}/`)),
      mdLink("All published failure scenarios", "/learn/scenarios/"),
    ].map((link) => `- ${link}`).join("\n")}`,
  ]);
}

export function renderWithdrawnFailureScenarioMarkdown(coin: Pick<StablecoinMeta, "id" | "name" | "symbol">): string {
  return finishMarkdown([
    familyFrontMatter({
      title: `${coin.symbol} Failure Scenario Withdrawn or Under Review`,
      path: failureScenarioDossierPath(coin.id),
      description: `The ${coin.symbol} failure scenario is withdrawn or awaiting maintainer re-approval.`,
      urn: formatPharosUrn("page", `scenario-${coin.id}`),
      robots: NOINDEX_FOLLOW,
    }),
    `# ${coin.symbol} failure scenario: withdrawn or under review`,
    FAILURE_SCENARIO_WITHDRAWN_NOTICE,
    `- ${coinLink(coin)}\n- ${mdLink("All published failure scenarios", "/learn/scenarios/")}`,
  ]);
}

export function renderScenariosHubMarkdown(now?: Date): string {
  const scenarios = selectPublishedScenarios(now);
  const latest = scenarios.reduce<string | null>(
    (max, entry) => (!max || entry.reviewedAt > max ? entry.reviewedAt : max),
    null,
  );
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Failure Scenarios: How They Could Break",
      path: "/learn/scenarios/",
      description: "Curated hypothetical failure paths for selected stablecoins: each step, missing safeguards, who could stop it, and falsifiers. Not a Safety Score input.",
      urn: formatPharosUrn("page", "scenarios"),
      ...(latest ? { dateModified: latest.slice(0, 10) } : {}),
    }),
    "# How stablecoins could break",
    "Curated hypothetical stress analyses grouped by what gives way first. A maintainer approves each scenario's exact text; none is a prediction, an observed compromise, or a Safety Score input.",
    scenarios.length === 0
      ? "None published. Approved failure scenarios appear here once maintainer review passes."
      : groupFailureScenariosByEntry(scenarios)
          .map(({ group, entries }) =>
            [
              `## ${group.label} (${entries.length})`,
              group.description,
              entries
                .map(({ coin, scenario, reviewedAt }) =>
                  `- ${mdLink(`${coin.symbol}: ${scenario.title}`, failureScenarioDossierPath(coin.id))} (evidence pinned ${scenario.evidencePin.observedAt.slice(0, 10)}; content approved ${reviewedAt.slice(0, 10)}; ${mdLink("on the profile", `${buildStablecoinUrl(coin.id)}#how-it-breaks`)}): ${cleanProse(scenario.thesis)}`,
                )
                .join("\n"),
            ].join("\n\n"),
          )
          .join("\n\n"),
  ]);
}

export function renderLearnHubMarkdown(now?: Date): string {
  const scenarios = selectPublishedScenarios(now);
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Research, Mechanisms & Case Studies",
      path: "/learn/",
      description:
        "Explore stablecoin mechanisms, depeg case studies, hypothetical failure scenarios, and blog dispatches on the Pharos API and Safety Scores.",
      urn: formatPharosUrn("page", "learn"),
    }),
    "# Pharos Learn",
    "Learn how stablecoins hold their pegs, study past depegs, explore hypothetical failures, and follow updates from the Pharos team.",
    [
      "## Knowledge tracks",
      [
        `- ${mdLink("Mechanism Explainers", "/learn/mechanisms/")} (${MECHANISM_ARCHETYPE_VALUES.length} explainers): How each tracked stablecoin design maintains its peg and where it can fail.`,
        `- ${mdLink("Depeg & Failure Case Studies", "/learn/case-studies/")} (${CASE_STUDY_LIST.length} case studies: ${CASE_STUDY_OUTCOME_COUNTS.survived} survived, ${CASE_STUDY_OUTCOME_COUNTS.wounded} wounded, ${CASE_STUDY_OUTCOME_COUNTS.died} died): Chronological retrospectives anchored to primary sources and Pharos archive data.`,
        `- ${mdLink("Failure Scenarios", "/learn/scenarios/")} (${scenarios.length} published dossiers): Curated hypothetical stress analyses with pinned evidence and falsifiers; not Safety Score inputs.`,
        `- ${mdLink("Pharos Blog", "/blog/")} (${BLOG_POSTS.length} dispatches): How teams use the Pharos API, what changed in the Safety Score methodology, and how Pharos funds its infrastructure.`,
      ].join("\n"),
    ].join("\n\n"),
    [
      "## Related references",
      [
        `- ${mdLink("Methodology", "/methodology/")}`,
        `- ${mdLink("Documentation", "/docs/")}`,
      ].join("\n"),
    ].join("\n\n"),
  ]);
}

export function* iterateLearnRoutes(): Generator<MarkdownRoute> {
  yield { path: "/learn/", body: renderLearnHubMarkdown() };
  yield { path: "/learn/case-studies/", body: renderCaseStudiesHubMarkdown() };
  for (const study of CASE_STUDY_LIST) {
    yield { path: `/learn/case-studies/${study.slug}/`, body: renderCaseStudyMarkdown(study) };
  }
  yield { path: "/learn/mechanisms/", body: renderMechanismsHubMarkdown() };
  for (const archetype of MECHANISM_ARCHETYPE_VALUES) {
    yield { path: getMechanismExplainerPath(archetype), body: renderMechanismMarkdown(archetype) };
  }
  yield { path: "/learn/scenarios/", body: renderScenariosHubMarkdown() };
  const dossiers = selectScenarioDossiers();
  for (const entry of dossiers.published) {
    yield { path: failureScenarioDossierPath(entry.coin.id), body: renderFailureScenarioDossierMarkdown(entry) };
  }
  for (const coin of dossiers.withdrawn) {
    yield { path: failureScenarioDossierPath(coin.id), body: renderWithdrawnFailureScenarioMarkdown(coin) };
  }
}

// /blog/ --------------------------------------------------------------------

const BLOG_DESCRIPTION =
  "Product updates and the story of Pharos: what shipped, what's next, and why we build stablecoin risk tooling in the open.";

export function renderBlogIndexMarkdown(): string {
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Research & Product Updates",
      path: "/blog/",
      description: BLOG_DESCRIPTION,
      urn: formatPharosUrn("page", "blog"),
    }),
    "# Blog",
    BLOG_DESCRIPTION,
    BLOG_POSTS.map((post) => `- ${post.datePublished}: ${mdLink(post.title, `/blog/${post.slug}/`)}: ${post.description}`).join("\n"),
    `RSS: ${mdLink("Blog feed", "/feed/blog.xml")}`,
  ]);
}

export function renderBlogPostMarkdown(post: (typeof BLOG_POSTS)[number]): string {
  const source = readFileSync(join(REPO_ROOT, "src", "data", "blog", "posts", `${post.slug}.md`), "utf-8");
  return finishMarkdown([
    familyFrontMatter({
      title: post.title,
      path: `/blog/${post.slug}/`,
      description: post.description,
      urn: formatPharosUrn("page", `blog-${post.slug}`),
      datePublished: post.datePublished,
    }),
    `# ${post.title}`,
    `Published ${post.datePublished}.`,
    absolutizeMarkdownLinks(source.trim()),
  ]);
}

export function* iterateBlogRoutes(): Generator<MarkdownRoute> {
  yield { path: "/blog/", body: renderBlogIndexMarkdown() };
  for (const post of BLOG_POSTS) yield { path: `/blog/${post.slug}/`, body: renderBlogPostMarkdown(post) };
}

/** Every exported-family and exact static route, in a stable order. */
export function* iterateExportedFamilyRoutes(): Generator<MarkdownRoute> {
  yield* iterateCompareRoutes();
  yield* iterateStablecoinsDirectoryRoutes();
  yield* iterateComplianceRoutes();
  yield* iterateChainRoutes();
  yield* iterateLearnRoutes();
  yield* iterateBlogRoutes();
  yield* iterateStaticPageRoutes();
  yield* iterateFreezeWatchRoutes();
  yield* iterateDepegRoutes();
}
