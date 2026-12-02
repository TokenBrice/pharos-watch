import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import aiSummaries from "../../data/ai-summaries.json";
import digestsData from "../../data/digests.json";
import { CHANGELOG_MONTH_ARCHIVES, RECENT_CHANGELOGS } from "../../src/lib/changelog-history";
import type { ChangelogEntry } from "@shared/types/editorial-content";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import {
  BACKING_LABELS,
  GOVERNANCE_LABELS,
  PEG_LABELS_SHORT,
} from "@shared/lib/classification";
import {
  DOC_GROUPS,
  PUBLIC_DOCS,
  preparePublicDocMarkdown,
  type PublicDoc,
} from "@shared/lib/public-docs";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getPublicListingStatusReason, LISTING_POLICY_PATH } from "@shared/lib/metadata-copy";
import {
  AI_SUMMARY_UNAVAILABLE_NOTICE,
  hasAvailableAiSummaryClaims,
  resolveAiSummaryClaims,
} from "@shared/lib/ai-summary-claims";
import { stripTermMarkup } from "../../src/lib/term-markup";
import { PUBLIC_DATASET_CURRENT_DATE } from "../../src/lib/datasets/public-dataset-current";
import { PHAROS_EDITORIAL_LICENSE_URL } from "../../src/lib/stablecoin-detail-json-ld";
import { buildStablecoinDetailDescription } from "../../src/lib/page-metadata";
import { getCurrentRedemptionConfig } from "../../src/lib/redemption-review-currency";
import { buildRegulatoryStandingView } from "../../src/lib/regulatory-standing";
import { formatSnapshotSafetyScoreLabel, getSnapshotSafetyAssessment, type SnapshotReleasePin } from "../../src/lib/safety-grade-snapshot";
import { buildFreezeControlDescriptor, describeFreezeControl } from "../../src/lib/stablecoin-detail-blacklistability-client";
import { buildStablecoinFaqItems } from "../../src/components/stablecoin-detail/static-seo-content";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type {
  DigestContentEntry,
} from "@shared/types/digest";
import type {
  StablecoinAiSummariesById,
} from "@shared/types/editorial";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import { DigestStoredSnapshotSchema } from "@shared/types/digest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface MarkdownRoute {
  /** Route path beginning and ending with slash, e.g. `/stablecoin/usdt-tether/`. */
  path: string;
  /** Fully rendered markdown body including YAML front matter. */
  body: string;
}

const summaries = aiSummaries as StablecoinAiSummariesById;
const digests = DigestStoredSnapshotSchema.parse(digestsData);

export function frontMatterBlock(attrs: Record<string, string>): string {
  return (
    "---\n" +
    Object.entries(attrs)
      .filter(([, value]) => value.length > 0)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n") +
    "\n---\n\n"
  );
}

function cleanMarkdownText(value: string | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

type MarkdownSourceLink = { label: string; url: string };

/** Keep a quoted source label on one line and inside its link text. */
function escapeMarkdownLinkLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Angle-delimited destinations keep parentheses and fragments intact; the two
 * characters that would close or confuse that delimiter are percent-encoded.
 */
function safeMarkdownDestination(url: string): string {
  return url.replaceAll("<", "%3C").replaceAll(">", "%3E");
}

function renderMarkdownLink(link: MarkdownSourceLink): string {
  return `- [${escapeMarkdownLinkLabel(link.label)}](<${safeMarkdownDestination(link.url)}>)`;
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
  return dedupeSourceLinks([
    ...(coin.reserveReview?.sources ?? []),
    ...(coin.proofOfReserves?.latestReport?.sources ?? []),
    ...(coin.proofOfReserves?.url ? [{ label: "Reserve source", url: coin.proofOfReserves.url }] : []),
  ]);
}

/**
 * Reviewed redemption documents only while the same route is current for the
 * FAQ: an expired or absent review contributes no source group.
 */
function buildRedemptionSourceLinks(coin: StablecoinMeta): MarkdownSourceLink[] {
  if (!isActiveStablecoinMeta(coin)) return [];
  const config = getCurrentRedemptionConfig(coin.id);
  if (!config?.reviewedAt) return [];
  return dedupeSourceLinks(config.docs ?? []);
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
      `**Peg:** ${PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency}`,
      `**Backing:** ${BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing}`,
      `**Governance:** ${GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance}`,
      `**Status:** ${coin.status ?? "active"}`,
    ].join("\n\n"),
  ];

  // Markdown shares the FAQ's release pin. It has no admitted supply input.
  const eligible = active && !activeTokenizedFund;
  const assessment = eligible
    ? release ? release.assessments[id] ?? null : getSnapshotSafetyAssessment(id)
    : null;
  const values = { "report-card.grade": assessment?.grade, "report-card.score": assessment?.score };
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
        ...buildStablecoinFaqItems(coin, release).map((item) => `### ${item.question}\n\n${item.answer}`),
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

  return (
    frontMatterBlock({
      title: "Changelog: What's New on Pharos",
      canonical: `https://pharos.watch${path}`,
      description: "Weekly release notes for Pharos.",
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
    }) +
    `# ${digest.title}\n\n## Executive Summary\n\n${digest.text}\n\n## Extended\n\n${digest.extended}\n`
  );
}

export function* iterateDigestRoutes(): Generator<MarkdownRoute> {
  for (const digest of digests) {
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
    }) +
    preparePublicDocMarkdown(source, { absoluteLinks: true })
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
