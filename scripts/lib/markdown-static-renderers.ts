import { readFileSync } from "node:fs";
import { join } from "node:path";
import costsData from "@shared/data/funding/costs.json";
import donationsData from "@shared/data/funding/donations.json";
import { getCuratedAnnotations } from "@shared/data/annotations/curated-annotations";
import { BLACKLIST_TRACKED_STABLECOIN_ID_LIST } from "@shared/lib/blacklist-contract-specs";
import { getResolvedBlacklistStatusLabel } from "@shared/lib/blacklist-status";
import { CAUSE_META } from "@shared/lib/cause-of-death";
import { sortCemeteryCoins } from "@shared/lib/cemetery";
import { CEMETERY_ENTRIES } from "@shared/lib/cemetery-merged";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import {
  CUSTODY_MODEL_LABELS,
  DEPEG_AUDIT_DISPUTED_BADGE,
  EVENT_LABELS,
  PEG_LABELS_SHORT,
} from "@shared/lib/classification";
import { LAUNCH_PHASE_LABELS, PRE_LAUNCH_UNPHASED_LABEL } from "@shared/lib/classification/pre-launch";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import {
  formatCurrency,
  formatDeathDate,
  formatDeviationBps,
  formatIsoDate,
  formatIsoTimestamp,
  formatLongDate,
  formatPercentFromRatio,
} from "@shared/lib/format";
import {
  buildMonthlyFunding,
  computeCostsTotal,
  isUnpricedDonation,
  summarizeDonations,
} from "@shared/lib/funding/helpers";
import { CostsFileSchema, TransferDonationsFileSchema } from "@shared/lib/funding/schema";
import { DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH } from "@shared/lib/methodology-versions/depeg-dews.generated";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import {
  API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE,
  API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
  API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE,
  API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE,
  API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC,
  DONOR_API_KEY_DAYS_PER_MIN_USD,
  DONOR_API_KEY_MIN_USD,
  DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
  DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
} from "@shared/lib/ops-limits";
import {
  API_ACCESS_TELEGRAM_HANDLE,
  API_ACCESS_TELEGRAM_URL,
  API_ACCESS_X_HANDLE,
  API_ACCESS_X_URL,
  API_BREAKING_CHANGE_NOTICE_DAYS,
  COMMERCIAL_API_KEY_EVAL_DAYS,
  COMMERCIAL_API_KEY_USD_PER_MONTH,
  COMMERCIAL_API_KEY_USD_PER_QUARTER,
  COMMERCIAL_API_KEY_USD_PER_YEAR,
  INSTITUTIONAL_API_KEY_USD_PER_MONTH,
  INSTITUTIONAL_API_KEY_USD_PER_YEAR,
  PARTNER_KEY_REPLY_BUSINESS_DAYS,
  PUBLIC_API_ARTIFACTS,
  PUBLIC_API_HOST,
} from "@shared/lib/public-api-contract";
import { preparePublicDocMarkdown } from "@shared/lib/public-docs";
import { formatApproxDurationSeconds } from "@shared/lib/relative-time";
import { PRE_LAUNCH_STABLECOINS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { PENDING_TTL_SEC, TELEGRAM_ALERT_TTL_SEC } from "@shared/lib/telegram-delivery-policy";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { ChartAnnotation } from "@shared/types/chart-annotation";
import { UPCOMING_LAUNCH_PHASE_VALUES, type UpcomingLaunchPhase } from "@shared/types/stablecoin-lifecycle";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { getApiCoverageFacts } from "../../src/app/api/api-landing-data";
import { COVERAGE_FAQ_ITEMS } from "../../src/app/coverage/coverage-faq";
import { getDepegEditorial } from "../../src/lib/depeg-event-editorials";
import {
  MINI_APP_FEATURES,
  TELEGRAM_ACTIONS,
  TELEGRAM_ALERT_EXAMPLES,
  TELEGRAM_COMMAND_GROUPS,
  TELEGRAM_COMMAND_REFERENCE_TIPS,
  TELEGRAM_COVERAGE_SENTENCE,
  TELEGRAM_FAQ,
  TELEGRAM_PAGE_DESCRIPTION,
} from "../../src/app/pharoswatchbot/telegram-content";
import {
  formatDepegCloseReason,
  formatDepegConfirmationSources,
  formatDepegPendingReason,
} from "../../src/components/depeg/depeg-provenance-badges";
import {
  DATA_PIPELINE_STEPS,
  DATA_SOURCE_GROUPS,
  getAboutFaqItems,
  TEAM_MEMBERS,
} from "../../src/lib/about-content";
import {
  PRINCIPLES_AI_POLICY,
  PRINCIPLES_AXIOMS,
  PRINCIPLES_CORRECTIONS,
} from "../../src/lib/about-principles-content";
import { CASE_STUDY_BY_DEPEG_SLUG } from "../../src/lib/case-studies";
import { getObituaryLead } from "../../src/lib/cemetery-editorial";
import { buildCemeteryFaq, buildCemeteryStats, formatCemeteryPeak } from "../../src/lib/cemetery-stats";
import { COVERAGE_FEATURES } from "../../src/lib/coverage-features";
import { hasUnverifiedDepegPeak } from "../../src/lib/depeg-event-config";
import { buildDepegEventMetaTitle } from "../../src/lib/depeg-event-meta-title";
import {
  buildDepegEventDescription,
  buildDepegEventSynopsis,
  buildDepegEventTitle,
  depegDirectionLabel,
  formatEventNavigationLabel,
  formatEventPrice,
  formatEventTimestamp,
  formatEventUtcTime,
  getDepegEventClosurePresentation,
  getDepegEventOnset,
  hasUnverifiedAnalyticRecovery,
} from "../../src/lib/depeg-event-display";
import {
  COLLIDING_DEPEG_EVENT_SLUGS,
  DEPEG_COLLISION_CONTENT_REVISED_AT_SECONDS,
  DEPEG_EVENT_ENTRIES,
  formatIncidentNumber,
  NOINDEX_DEPEG_EVENT_SLUGS,
  STATIC_DEPEG_EVENT_ENTRIES,
  type DepegEventEntry,
} from "../../src/lib/depeg-event-page-data";
import { splitDigestParagraphs } from "../../src/lib/digest";
import { FREEZEWATCH_SUBHUB_CONTENT, FREEZEWATCH_SUBHUBS } from "../../src/lib/freezewatch-subhubs";
import { formatFuzzyDate, isLaunchedAwaitingData } from "../../src/lib/pre-launch";
import {
  ACTIVE_TOKENIZED_FUND_COUNT,
  ACTIVE_VARIANT_STABLECOIN_COUNT,
  CORE_AGGREGATE_STABLECOIN_COUNT,
  DEAD_STABLECOIN_COUNT,
  PRE_LAUNCH_STABLECOIN_COUNT,
  TRACKED_STABLECOIN_COUNT,
} from "../../src/lib/stablecoin-static-data";
import { HEADLINE_STABLECOIN_COUNT, UNIVERSES } from "../../src/lib/universe-vocabulary";
import { buildLatestLaunchNews, buildLaunchedUntrackedRows } from "../../src/lib/upcoming-static-content";
import {
  absolutizeMarkdownLinks,
  coinLink,
  escapeMarkdownLinkLabel,
  familyFrontMatter,
  finishMarkdown,
  mdLink,
  renderTable,
  REPO_ROOT,
  robotsFrontMatter,
  SITE,
  STATIC_CONTEXT_NOTE,
  type MarkdownRoute,
} from "./markdown-format-helpers";

const formatQuota = (value: number): string => value.toLocaleString("en-US");

// /about/ -------------------------------------------------------------------

export function renderAboutMarkdown(): string {
  const upcomingCount = PRE_LAUNCH_STABLECOINS.filter((coin) => !isLaunchedAwaitingData(coin)).length;
  const faqItems = getAboutFaqItems({
    activeStablecoins: CORE_AGGREGATE_STABLECOIN_COUNT,
    deadStablecoins: DEAD_STABLECOIN_COUNT,
  });

  return finishMarkdown([
    familyFrontMatter({
      title: "About Pharos: Independent Stablecoin Risk Analytics",
      path: "/about/",
      description:
        "About Pharos: open stablecoin analytics for peg tracking, safety scores, liquidity, freeze monitoring, methodology, data sources, and failed-coin archives.",
      urn: formatPharosUrn("page", "about"),
    }),
    "# About Pharos",
    "Pharos Watch (pharos.watch) is an independent stablecoin analytics and risk-rating platform — it is not affiliated with Pharos Network or any blockchain token.",
    "Most trackers show price. Pharos shows risk.",
    `Every stablecoin makes two promises at once: that it will redeem at par, and that it can be redeemed at all. Pharos watches both across ${HEADLINE_STABLECOIN_COUNT} active stablecoins (${CORE_AGGREGATE_STABLECOIN_COUNT} core, ${ACTIVE_VARIANT_STABLECOIN_COUNT} tracked variants), ${ACTIVE_TOKENIZED_FUND_COUNT} tokenized funds, ${upcomingCount} upcoming launches, ${DEAD_STABLECOIN_COUNT} archived dead coins, and ${BLACKLIST_TRACKED_STABLECOIN_ID_LIST.length} FreezeWatch-tracked assets.`,
    [
      "## Principles, AI policy, and corrections",
      ...PRINCIPLES_AXIOMS.map((axiom) => `- **${axiom.title}** ${axiom.body.replaceAll("/funding/", `${SITE}/funding/`)}`),
      `### ${PRINCIPLES_AI_POLICY.title}\n\n${PRINCIPLES_AI_POLICY.body}`,
      `### ${PRINCIPLES_CORRECTIONS.title}\n\n${PRINCIPLES_CORRECTIONS.body} See the ${mdLink("funding ledger", "/funding/")} for inbound accountability.`,
    ].join("\n\n"),
    [
      "## Team",
      TEAM_MEMBERS.map((member) => `- **${member.name}** — ${member.role}`).join("\n"),
      "TokenBrice also works on Polaris, and Polaris-related coverage, like everything else on Pharos, remains purely data-driven.",
      "### AI & Open-Source Tooling",
      `${mdLink("Claude", "https://www.anthropic.com/claude-code")} and ${mdLink("Codex", "https://openai.com/codex/")} write and maintain much of the open-source code for the data pipeline, scoring engine and website. Claude also drafts the daily digest and weekly recap from Pharos data. See the ${mdLink("editorial AI policy", "/about/#editorial-ai-policy")}.`,
    ].join("\n\n"),
    [
      "## Data pipeline",
      DATA_PIPELINE_STEPS.map((step) => `${step.step}. **${step.title}:** ${step.description}`).join("\n"),
    ].join("\n\n"),
    [
      "## Data sources",
      ...DATA_SOURCE_GROUPS.map((group) => {
        const doc = "documentation" in group ? ` (${mdLink(group.documentation.label, group.documentation.href)})` : "";
        return `### ${group.label}\n\n${group.summary}\n\n${group.sources}${doc}`;
      }),
    ].join("\n\n"),
    [
      "## FAQ",
      ...faqItems.map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
    [
      "## Governance and records",
      [
        `- ${mdLink("Safety Scores", "/safety-scores/")}`,
        `- ${mdLink("Coverage Matrix", "/coverage/")}`,
        `- ${mdLink("Methodology", "/methodology/")}`,
        `- ${mdLink("Funding ledger", "/funding/")}`,
        `- ${mdLink("Listing policy", "/docs/listing-policy/")}`,
        `- ${mdLink("Documentation archive", "/docs/")}`,
        `- ${mdLink("Stablecoin Cemetery", "/cemetery/")}`,
      ].join("\n"),
    ].join("\n\n"),
  ]);
}

// /privacy/ -----------------------------------------------------------------

export function renderPrivacyMarkdown(): string {
  const riskAlertTtlHours = PENDING_TTL_SEC / 3600;
  const adminAlertTtlMinutes = TELEGRAM_ALERT_TTL_SEC.adminBroadcast / 60;

  return finishMarkdown([
    familyFrontMatter({
      title: "Privacy Policy: Analytics, API & Telegram Data",
      path: "/privacy/",
      description:
        "Pharos privacy policy for analytics, feedback, API access, Telegram subscriptions, browser-local portfolios, Picker snapshots and public dated scorecards.",
      urn: formatPharosUrn("page", "privacy"),
      dateModified: "2026-12-02",
    }),
    "# Privacy Policy",
    "Last updated: December 2, 2026.",
    [
      "## Policy summary",
      "Pharos does not ask for accounts. The only wallet interaction is the optional supporter API key claim on the API page, which stores a wallet address, key prefix, and claim time. Portfolio data and homepage shortcut preferences are stored locally by default, share links encode holdings in the URL, analytics are anonymized when enabled, support requests route through GitHub Issues, and API-access requests arrive by Telegram or X direct message.",
    ].join("\n\n"),
    [
      "## What we collect",
      "When Google Analytics 4 (GA4) is enabled, public pages on pharos.watch collect anonymized usage analytics with origin and path only (query parameters and fragments are omitted). The embedded PharosWatchBot Mini App, API key pickup page, operator pages, and preview deployments are excluded from GA4 and Web Vitals collection.",
      "Optional Telegram or X handles submitted in the feedback form are included in the resulting GitHub issue. Request throttling stores salted hashes of IP address and user-agent data. Public market and detail snapshots cached locally in IndexedDB contain no personal data and expire after 72 hours.",
      "Partner and commercial key pickup deliveries store recipient email, key configuration, delivery metadata, and a SHA-256 hash of the pickup code (never the plaintext code or API key).",
    ].join("\n\n"),
    [
      "## Stablecoin picker storage and public dated scorecards",
      "The Picker at `/screener/picker/` uses tab-scoped `sessionStorage` (`pharos.selector.sessionResult.v1`) for navigation recovery. Picker share links point to content-addressed Cloudflare Pages KV snapshots containing no IP addresses or account identifiers; unread snapshots expire after 90 days and the first successful read extends retention to five years.",
      "Shared dated scorecards save fixed public Safety Score PNG artifacts in permanent Cloudflare R2 storage without personal data; daily creation limits keep keyed IP-hash counters in D1 that are pruned on later requests.",
    ].join("\n\n"),
    [
      "## Telegram Data and Retention",
      [
        `- **Subscribers** (chat ID, optional username, alert flags, quiet hours, snooze state, last-active timestamp): auto-purged after 180 days of inactivity once no follows or pending state remain.`,
        `- **Per-coin and preset subscriptions:** retained until \`/unsubscribe all\` or \`/forget\`; inert per-coin rows expire after 180 days.`,
        `- **Queued alert deliveries:** ${riskAlertTtlHours}-hour TTL for depeg, DEWS, safety, reserve, and freeze alerts and ${adminAlertTtlMinutes}-minute TTL for admin broadcasts; message text is cleared on completion and delivery outcomes are kept for 90 days.`,
        `- **Processed-update idempotency claims:** 7-day prune.`,
        `- **Daily usage aggregates & watcher lifecycle snapshots:** aggregate-only counters with no chat ID, 400-day retention.`,
        `- **Per-chat delivery diagnostics (\`/health\`):** kept while the subscriber exists with a 90-day stale prune.`,
      ].join("\n"),
      "Signed Telegram Mini App `initData` is validated request-locally and never persisted (5-minute mutation window, 24-hour read-only launch window).",
    ].join("\n\n"),
    [
      "## No accounts, cookies, and data retention",
      `Pharos requires no user accounts. Optional supporter API key claims on the ${mdLink("API page", "/api/")} store the donating wallet address, issued key prefix, claim time, credited ledger donations, and key usage metadata. Signatures and plaintext tokens are never stored persistently; request removal via ${mdLink(`@${API_ACCESS_TELEGRAM_HANDLE}`, API_ACCESS_TELEGRAM_URL)} on Telegram or ${mdLink(`@${API_ACCESS_X_HANDLE}`, API_ACCESS_X_URL)} on X.`,
      "When Cloudflare Turnstile browser verification is enabled, Pharos sets one strictly necessary first-party 7-day security cookie holding a random session ID and expiry. When GA4 is enabled on public pages, standard GA4 cookies (`_ga`, `_ga_*`) are used; no advertising cookies are used.",
      "Pickup codes expire after 7 days for new keys and 72 hours for replacement keys; delivery records are pruned 30 days after expiry.",
    ].join("\n\n"),
    [
      "## Third-party services and contact",
      `Pharos runs on Cloudflare Pages, Cloudflare Workers, D1, R2, and Cloudflare Email Service (\`mail.pharos.watch\`), with optional GA4 analytics on public pages and GitHub Issues for feedback triage. Questions: ${mdLink("@PharosWatch", "https://x.com/PharosWatch")} or the ${mdLink("About page", "/about/")}.`,
    ].join("\n\n"),
  ]);
}

// /api/, /api/reference/, /api/terms/ ---------------------------------------

export function renderApiMarkdown(): string {
  const coverage = getApiCoverageFacts();
  const ledger = TransferDonationsFileSchema.parse(donationsData);
  const supporterCount = summarizeDonations(ledger.donations, ledger.last_updated_at).lifetimeCommunityDonorCount;
  const ledgerReconciledDate = formatIsoDate(ledger.last_updated_at);

  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin API: Free Safety Grades, Peg & Supply",
      path: "/api/",
      description: `Free Safety Score grades with no key, a supporter key for $${DONOR_API_KEY_MIN_USD}+ donors, partner keys, and the full API reference: auth, endpoints, response contracts and datasets.`,
      urn: formatPharosUrn("page", "api"),
      dateModified: ledgerReconciledDate,
    }),
    "# Pharos API",
    "Stablecoin risk data you can query, download and cite, from an independent open-source tracker. Safety grades, badges and MIT datasets are free with no key. Peg, supply, liquidity and depeg data need a key: a supporter key for personal use, or a team plan for products.",
    [
      "## Coverage snapshot",
      `- **Active stablecoins:** ${coverage.stablecoins}`,
      `- **Mapped deployments:** ${coverage.deployments} across ${coverage.chains} chains`,
      `- **Compliance dossiers:** ${coverage.complianceDossiers}`,
      `- **Safety Score methodology:** ${coverage.methodologyLabel}`,
      `- **Supporters since launch:** ${supporterCount} (donation ledger reconciled ${ledgerReconciledDate})`,
    ].join("\n"),
    [
      "## Access tiers",
      renderTable(
        ["Tier", "Price", "Per-minute limit", "Monthly quota", "Included scope"],
        [
          ["Free (no key)", "$0", "Public rate limit", "No key required", "Safety Score grades (`/api/safety-grades`), keyless MCP tools, SVG badges (`/api/badge/:id.svg`), dependency graph & scenarios, MIT datasets"],
          ["Supporter key", `$${DONOR_API_KEY_MIN_USD}+ donation (${DONOR_API_KEY_DAYS_PER_MIN_USD} days / $${DONOR_API_KEY_MIN_USD})`, `${DONOR_API_KEY_RATE_LIMIT_PER_MINUTE}/min`, `${formatQuota(DONOR_API_KEY_MONTHLY_REQUEST_QUOTA)}/month`, "Personal non-commercial use: core read endpoints, `/api/resolve`, core MCP tools"],
          ["Free partner key", "$0 (open-source public goods & academic research, attribution required)", `${API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE}/min`, `${formatQuota(API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA)}/month`, "Core read endpoints, `/api/resolve`, core MCP tools"],
          ["Commercial key", `$${COMMERCIAL_API_KEY_USD_PER_MONTH}/mo ($${COMMERCIAL_API_KEY_USD_PER_QUARTER}/qtr, $${formatQuota(COMMERCIAL_API_KEY_USD_PER_YEAR)}/yr; ${COMMERCIAL_API_KEY_EVAL_DAYS}-day eval)`, `${API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE}/min`, `${formatQuota(API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA)}/month`, "All core reads + Compliance API (`/api/compliance`), Risk-Gate (`/api/risk-check`), paid MCP tools"],
          ["Institutional key", `From $${formatQuota(INSTITUTIONAL_API_KEY_USD_PER_MONTH)}/mo ($${formatQuota(INSTITUTIONAL_API_KEY_USD_PER_YEAR)}/yr)`, `${API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE}/min`, `${formatQuota(API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA)}/month`, "Everything in Commercial + priority integration and custom coverage onboarding"],
        ],
      ),
    ].join("\n\n"),
    [
      "## Developer resources",
      [
        `- ${mdLink("API reference", "/api/reference/")}`,
        `- ${mdLink("API terms", "/api/terms/")}`,
        `- ${mdLink("OpenAPI 3.1 spec", PUBLIC_API_ARTIFACTS.openApi)}`,
        `- ${mdLink("MCP server card", "/.well-known/mcp/server-card.json")}`,
        `- ${mdLink("Postman collection", PUBLIC_API_ARTIFACTS.postmanCollection)}`,
        `- ${mdLink("Postman environment", PUBLIC_API_ARTIFACTS.postmanEnvironment)}`,
        `- ${mdLink("Service status", "/status/")}`,
      ].join("\n"),
    ].join("\n\n"),
  ]);
}

export function renderApiReferenceMarkdown(): string {
  const source = readFileSync(join(REPO_ROOT, "docs", "api-reference.md"), "utf-8");
  const prepared = absolutizeMarkdownLinks(
    preparePublicDocMarkdown(source, { absoluteLinks: true }).replace(/^> \*\*Agent navigation\*\*.*$/gm, "").trim(),
  );
  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin API Reference: Endpoints & Responses",
      path: "/api/reference/",
      description:
        "Public Pharos API authentication, endpoints, response contracts, datasets, OpenAPI and Postman integration resources.",
      urn: formatPharosUrn("page", "api-reference"),
    }),
    `Artifacts: ${mdLink("OpenAPI 3.1", PUBLIC_API_ARTIFACTS.openApi)} · ${mdLink("MCP server card", "/.well-known/mcp/server-card.json")} · ${mdLink("Postman collection", PUBLIC_API_ARTIFACTS.postmanCollection)} · ${mdLink("API Access", "/api/")} · ${mdLink("API Terms", "/api/terms/")}`,
    prepared,
  ]);
}

export function renderApiTermsMarkdown(): string {
  const quotaEffectiveDate = formatLongDate(new Date(API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC * 1000), { utc: true });
  return finishMarkdown([
    familyFrontMatter({
      title: "API Terms: Keys, Limits And Notice",
      path: "/api/terms/",
      description:
        "Terms for Pharos API keys: scope, data license and attribution, key handling, per-minute and monthly limits, change notice, payment in stablecoins, suspension and contact.",
      urn: formatPharosUrn("page", "api-terms"),
      dateModified: "2026-12-01",
    }),
    "# API terms",
    "Last updated: December 1, 2026.",
    [
      "## Scope",
      `These terms apply to Pharos API keys (supporter, free partner, commercial and institutional) used on \`${PUBLIC_API_HOST}\`. The free Safety grades lane (including keyless \`get_safety_grades\` on \`/api/mcp\`), embeddable SVG safety badges, and the ${mdLink("published datasets", "/api/reference/#public-datasets")} need no key and are outside these terms.`,
    ].join("\n\n"),
    [
      "## Data license and attribution",
      `Pharos code, data and data exports are MIT-licensed, and editorial content is licensed under CC BY 4.0. Credit "Pharos (pharos.watch)" when you republish what the API returns, and where a response carries third-party market data, also credit upstream sources listed on the ${mdLink("About page", "/about/")}.`,
    ].join("\n\n"),
    [
      "## Keys",
      `A key is issued to one holder. Keep it secret and use it from servers and scripts only, never in browser code or public repositories. Do not share or resell access. Supporter keys are for personal use; commercial and institutional keys carry no republication restriction beyond attribution. Report leaked keys privately via ${mdLink(`@${API_ACCESS_TELEGRAM_HANDLE} on Telegram`, API_ACCESS_TELEGRAM_URL)}.`,
    ].join("\n\n"),
    [
      "## Limits",
      [
        `- **Supporter key:** ${DONOR_API_KEY_RATE_LIMIT_PER_MINUTE} requests/min, ${formatQuota(DONOR_API_KEY_MONTHLY_REQUEST_QUOTA)} requests/month.`,
        `- **Free partner key** (non-commercial open-source public goods & academic research, attribution required): ${API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE} requests/min, ${formatQuota(API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA)} requests/month.`,
        `- **Commercial key:** ${API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE} requests/min, ${formatQuota(API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA)} requests/month (Compliance API, Risk-Gate, paid MCP tools).`,
        `- **Institutional key:** ${API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE} requests/min, ${formatQuota(API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA)} requests/month (Commercial scope + priority integration and custom coverage onboarding).`,
      ].join("\n"),
      `Rate limits use fixed 60-second windows (\`429\` with \`Retry-After\`). Calling a paid-plan REST endpoint without entitlement returns \`403\` with \`reason: "plan_upgrade_required"\` (and on \`/api/mcp\`, \`isError: true\`, \`_meta.httpStatus: 403\`). Monthly quotas count per UTC calendar month from ${quotaEffectiveDate}.`,
    ].join("\n\n"),
    [
      "## Changes, payment, suspension, and contact",
      `Breaking changes to keyed routes get ${API_BREAKING_CHANGE_NOTICE_DAYS} days' notice in the ${mdLink("API reference", "/api/reference/")} and ${mdLink("changelog", "/changelog/")}. Commercial ($${COMMERCIAL_API_KEY_USD_PER_MONTH}/mo, $${COMMERCIAL_API_KEY_USD_PER_QUARTER}/qtr, $${formatQuota(COMMERCIAL_API_KEY_USD_PER_YEAR)}/yr; ${COMMERCIAL_API_KEY_EVAL_DAYS}-day eval) and institutional (from $${formatQuota(INSTITUTIONAL_API_KEY_USD_PER_MONTH)}/mo, $${formatQuota(INSTITUTIONAL_API_KEY_USD_PER_YEAR)}/yr) keys are paid in stablecoins only to the addresses published on the ${mdLink("funding page", "/funding/")}.`,
      `Access may be suspended for abuse, sharing/reselling, or non-payment. Data is informational, not investment advice, with no uptime warranty; key-holder requests receive a human reply within ${PARTNER_KEY_REPLY_BUSINESS_DAYS} business days. Contact ${mdLink(`@${API_ACCESS_TELEGRAM_HANDLE}`, API_ACCESS_TELEGRAM_URL)} on Telegram or ${mdLink(`@${API_ACCESS_X_HANDLE}`, API_ACCESS_X_URL)} on X.`,
    ].join("\n\n"),
  ]);
}

// /coverage/ ----------------------------------------------------------------

export function renderCoverageMarkdown(): string {
  return finishMarkdown([
    familyFrontMatter({
      title: "Coverage Matrix: Stablecoin Feature Coverage",
      path: "/coverage/",
      description:
        "See per-coin Pharos coverage for depeg tracking, DEX liquidity, reserves, redemption, yield, flows, FreezeWatch, compliance, dependency maps, and mint authority.",
      urn: formatPharosUrn("page", "coverage"),
    }),
    "# Coverage Matrix",
    `What Pharos can show for each of the ${UNIVERSES.active.count} active stablecoins and ${UNIVERSES.tokenizedFunds.count} tokenized funds across the ${TRACKED_STABLECOIN_COUNT}-asset tracked catalog. ${PRE_LAUNCH_STABLECOIN_COUNT} ${mdLink("pre-launch stablecoins", "/upcoming/")} are excluded until they enter active tracking. A blank or unavailable state is a data boundary, not an implied risk grade.`,
    [
      `## Coverage surfaces (${COVERAGE_FEATURES.length})`,
      renderTable(
        ["Surface", "Description", "Route"],
        COVERAGE_FEATURES.map((feature) => [
          feature.label,
          feature.description,
          feature.href ? mdLink(feature.href, feature.href) : "Per-coin profile",
        ]),
      ),
    ].join("\n\n"),
    [
      "## Coverage FAQ",
      ...COVERAGE_FAQ_ITEMS.map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
    STATIC_CONTEXT_NOTE,
  ]);
}

// /funding/ -----------------------------------------------------------------

export function renderFundingMarkdown(): string {
  const costs = CostsFileSchema.parse(costsData);
  const donations = TransferDonationsFileSchema.parse(donationsData);
  const anchorSec = donations.last_updated_at;
  const summary = summarizeDonations(donations.donations, anchorSec);
  const months = buildMonthlyFunding(donations.donations, costs, anchorSec);
  const monthlyCostUsd = computeCostsTotal(costs.items);
  const founderOneTimeUsd = costs.one_time
    .filter((cost) => cost.paid_by === "founder")
    .reduce((sum, cost) => sum + cost.usd, 0);
  const updatedIso = formatIsoDate(anchorSec);

  return finishMarkdown([
    familyFrontMatter({
      title: "Funding: Costs, Donations & Public Ledger",
      path: "/funding/",
      description:
        "See Pharos running costs, on-chain donations, monthly funding progress, donor ledger, and the path to keeping stablecoin risk analytics freely accessible.",
      urn: formatPharosUrn("page", "funding"),
      dateModified: updatedIso,
    }),
    "# Funding",
    `An honest ledger of what Pharos costs to run, what supporters cover, and how each donation helps keep stablecoin risk analytics freely accessible. Ledger last updated ${updatedIso}; costs last reviewed ${formatIsoDate(costs.last_reviewed_at)}.`,
    [
      "## Summary",
      `- **Current monthly running cost:** ${formatCurrency(monthlyCostUsd, 2)}/month`,
      `- **Lifetime community donations:** ${formatCurrency(summary.lifetimeCommunityUsd, 2)} from ${summary.lifetimeCommunityDonorCount} unique supporters`,
      `- **Lifetime partner-key revenue (separate from donations):** ${formatCurrency(summary.lifetimeRevenueUsd, 2)}`,
      `- **Lifetime founder contributions (transfers + one-time costs):** ${formatCurrency(summary.lifetimeFounderUsd + founderOneTimeUsd, 2)}`,
    ].join("\n"),
    [
      "## Monthly running costs",
      renderTable(
        ["Item", "Category", "USD / month", "Notes"],
        costs.items.map((item) => [
          item.label,
          item.category,
          item.usd_per_month === 0 ? "$0 (sponsored / free tier)" : formatCurrency(item.usd_per_month, 2),
          item.note ?? "",
        ]),
      ),
    ].join("\n\n"),
    months.length > 0 && [
      "## Monthly funding progress",
      renderTable(
        ["Month", "Community donations", "Partner-key revenue", "Published monthly cost"],
        months.map((row) => [
          row.label,
          formatCurrency(row.communityUsd, 2),
          formatCurrency(row.revenueUsd, 2),
          row.costUsd !== null ? formatCurrency(row.costUsd, 2) : "Unavailable",
        ]),
      ),
    ].join("\n\n"),
    [
      `## Recorded ledger transfers (${donations.donations.length})`,
      renderTable(
        ["Date", "Kind", "Chain", "Asset", "USD at receipt", "Sender / label"],
        [...donations.donations]
          .sort((a, b) => b.block_timestamp - a.block_timestamp)
          .map((row) => [
            formatIsoDate(row.block_timestamp),
            row.kind,
            CHAIN_META[row.chain]?.name ?? row.chain,
            row.asset_symbol,
            isUnpricedDonation(row.price_note) ? "Unpriced" : formatCurrency(row.usd_at_receipt, 2),
            row.display,
          ]),
      ),
    ].join("\n\n"),
  ]);
}

// /cemetery/ ----------------------------------------------------------------

export function renderCemeteryMarkdown(): string {
  const stats = buildCemeteryStats(CEMETERY_ENTRIES);
  const causeTally = stats.causes
    .filter(({ count }) => count > 0)
    .map(({ cause, count }) => `${CAUSE_META[cause].label} ${count}`)
    .join(", ");
  const description = `${stats.total} failed or discontinued stablecoins since ${stats.firstYear}, documented by Pharos, by cause: ${causeTally}.`;
  const sorted = sortCemeteryCoins(CEMETERY_ENTRIES, "newest");

  return finishMarkdown([
    familyFrontMatter({
      title: `Stablecoin Cemetery: ${stats.total} Documented Coin Deaths`,
      path: "/cemetery/",
      description,
      urn: formatPharosUrn("dataset", "stablecoin-cemetery"),
      ...(stats.updatedAt ? { dateModified: stats.updatedAt } : {}),
    }),
    "# Stablecoin Cemetery",
    `${stats.total} defunct, depegged, and discontinued stablecoins documented between ${stats.firstYear} and ${stats.latestYear} (${stats.curatedCount} curated records and ${stats.trackedCount} formerly live Pharos-tracked archives; latest recorded death ${stats.asOf.label}).`,
    [
      "## Dataset downloads (MIT)",
      [
        `- ${mdLink("Stablecoin Cemetery JSON", "/datasets/stablecoin-cemetery.json")}`,
        `- ${mdLink("Stablecoin Cemetery CSV", "/datasets/stablecoin-cemetery.csv")}`,
      ].join("\n"),
    ].join("\n\n"),
    [
      "## Causes of death",
      renderTable(
        ["Cause", "Coins", "Share", "Median recorded peak"],
        stats.causes
          .filter((entry) => entry.count > 0)
          .map((entry) => [
            CAUSE_META[entry.cause].label,
            String(entry.count),
            formatPercentFromRatio(entry.share, 0),
            entry.medianPeak !== null ? formatCemeteryPeak(entry.medianPeak) : "Not recorded",
          ]),
      ),
    ].join("\n\n"),
    [
      `## Complete register (${sorted.length} records)`,
      renderTable(
        ["Coin", "Peg", "Cause", "Ended", "Peak mcap", "Obituary"],
        sorted.map((entry) => {
          const tracked = TRACKED_META_BY_ID.get(entry.id);
          const label = tracked ? coinLink(tracked) : `${entry.name} (${entry.symbol})`;
          const peak = typeof entry.peakMcap === "number" && Number.isFinite(entry.peakMcap) && entry.peakMcap > 0
            ? formatCemeteryPeak(entry.peakMcap)
            : "Not recorded";
          return [
            label,
            entry.pegCurrency,
            CAUSE_META[entry.causeOfDeath].label,
            formatDeathDate(entry.deathDate.slice(0, 7)),
            peak,
            getObituaryLead(entry.obituary),
          ];
        }),
      ),
    ].join("\n\n"),
    [
      "## FAQ",
      ...buildCemeteryFaq(stats).map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
  ]);
}

// /upcoming/ ----------------------------------------------------------------

export function renderUpcomingMarkdown(): string {
  const upcomingCoins = PRE_LAUNCH_STABLECOINS.filter(
    (coin): coin is StablecoinMeta & { launchPhase?: UpcomingLaunchPhase } => !isLaunchedAwaitingData(coin),
  );
  const launchedCoins = PRE_LAUNCH_STABLECOINS.filter(isLaunchedAwaitingData);
  const unphasedCount = upcomingCoins.filter((coin) => !coin.launchPhase).length;
  const phaseTally = [
    ...UPCOMING_LAUNCH_PHASE_VALUES
      .map((phase) => [phase, upcomingCoins.filter((coin) => coin.launchPhase === phase).length] as const)
      .filter(([, count]) => count > 0)
      .map(([phase, count]) => `${LAUNCH_PHASE_LABELS[phase]} ${count}`),
    ...(unphasedCount > 0 ? [`${PRE_LAUNCH_UNPHASED_LABEL} ${unphasedCount}`] : []),
  ].join(", ");
  const launchedRows = buildLaunchedUntrackedRows(launchedCoins);
  const latestNews = buildLatestLaunchNews(PRE_LAUNCH_STABLECOINS);

  const phaseSections: string[] = [];
  for (const phase of UPCOMING_LAUNCH_PHASE_VALUES) {
    const coins = upcomingCoins.filter((coin) => coin.launchPhase === phase);
    if (coins.length === 0) continue;
    phaseSections.push([
      `### ${LAUNCH_PHASE_LABELS[phase]} (${coins.length})`,
      renderTable(
        ["Coin", "Peg", "Expected launch", "Announced"],
        coins.map((coin) => [
          coinLink(coin),
          PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency,
          coin.expectedLaunchDate ? formatFuzzyDate(coin.expectedLaunchDate) : "Not stated",
          coin.announcedDate ? formatFuzzyDate(coin.announcedDate) : "Not recorded",
        ]),
      ),
    ].join("\n\n"));
  }
  const unphased = upcomingCoins.filter((coin) => !coin.launchPhase);
  if (unphased.length > 0) {
    phaseSections.push([
      `### ${PRE_LAUNCH_UNPHASED_LABEL} (${unphased.length})`,
      unphased.map((coin) => `- ${coinLink(coin)} (${PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency})`).join("\n"),
    ].join("\n\n"));
  }

  return finishMarkdown([
    familyFrontMatter({
      title: `Upcoming Stablecoin Launches: ${upcomingCoins.length} Tracked`,
      path: "/upcoming/",
      description: `${upcomingCoins.length} stablecoins announced but not yet live. By phase: ${phaseTally}. Targets and sourced milestones.`,
      urn: formatPharosUrn("page", "upcoming"),
    }),
    "# Upcoming Stablecoins",
    `Pre-launch stablecoins Pharos tracks, by phase, target date and milestones (${upcomingCoins.length} upcoming; ${launchedRows.length} launched and awaiting admissible price/supply coverage). Coins move to the live universe once Pharos verifies both a price and a supply source.`,
    [
      `## Upcoming by launch phase (${upcomingCoins.length})`,
      ...phaseSections,
    ].join("\n\n"),
    launchedRows.length > 0 && [
      `## Launched, awaiting live data (${launchedRows.length})`,
      renderTable(
        ["Coin", "Launched", "Pending coverage reason", "Review by"],
        launchedRows.map((row) => [
          mdLink(`${row.name} (${row.symbol})`, row.href),
          row.launchLabel ?? "Not recorded",
          row.reason ?? "Pending runtime admission",
          row.reviewByLabel ?? "Not set",
        ]),
      ),
    ].join("\n\n"),
    latestNews.length > 0 && [
      "## Latest milestones",
      latestNews.map((item) => `- ${item.dateLabel} — ${mdLink(item.symbol, item.href)}: ${item.title}`).join("\n"),
    ].join("\n\n"),
  ]);
}

// /pharoswatchbot/ ----------------------------------------------------------

export function renderPharosWatchBotMarkdown(): string {
  return finishMarkdown([
    familyFrontMatter({
      title: "Free Stablecoin Depeg Alerts on Telegram | PharosWatchBot",
      path: "/pharoswatchbot/",
      description: TELEGRAM_PAGE_DESCRIPTION,
      urn: formatPharosUrn("page", "pharoswatchbot"),
    }),
    "# PharosWatchBot",
    TELEGRAM_COVERAGE_SENTENCE,
    [
      "## Channels",
      TELEGRAM_ACTIONS.map((action) => `- **${action.title}** (${mdLink(action.handle, action.href)}): ${action.description}`).join("\n"),
    ].join("\n\n"),
    [
      "## Alert types",
      TELEGRAM_ALERT_EXAMPLES.map((example) => `- **${example.label}:** ${example.tagline}`).join("\n"),
    ].join("\n\n"),
    [
      "## Mini App",
      MINI_APP_FEATURES.map((feature) => `- **${feature.title}:** ${feature.detail}`).join("\n"),
    ].join("\n\n"),
    [
      "## Command reference",
      ...TELEGRAM_COMMAND_GROUPS.map((group) => [
        `### ${group.label}`,
        renderTable(
          ["Command", "Description", "Example"],
          group.commands.map((cmd) => [`\`${cmd.command}\``, cmd.description, cmd.example ? `\`${cmd.example}\`` : "—"]),
        ),
      ].join("\n\n")),
      ...TELEGRAM_COMMAND_REFERENCE_TIPS,
    ].join("\n\n"),
    [
      "## Frequently asked questions",
      ...TELEGRAM_FAQ.map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
  ]);
}

// /freezewatch/<coin>/ ------------------------------------------------------

export function renderFreezeWatchSubhubMarkdown(subhub: (typeof FREEZEWATCH_SUBHUBS)[number]): string {
  const { coin, contracts, href, id, slug, symbol } = subhub;
  const content = FREEZEWATCH_SUBHUB_CONTENT[slug];
  const eventTypes = contracts.some(({ events }) => events.includes("destroy"))
    ? "freeze, release or wipe"
    : "freeze or release";
  const reviewedAt = coin.blacklistabilityReview?.reviewedAt;
  const reserveReport = coin.proofOfReserves;
  const reserveDate = reserveReport?.latestReport?.periodEnd;
  const siblings = FREEZEWATCH_SUBHUBS.filter((candidate) => candidate.slug !== slug);

  return finishMarkdown([
    familyFrontMatter({
      title: `${symbol} Freeze History & Address Checker`,
      path: href,
      description: content.description,
      urn: formatPharosUrn("page", `freezewatch-${slug}`),
      ...(reviewedAt ? { dateModified: reviewedAt } : {}),
    }),
    `# ${symbol} Freeze History & Address Checker`,
    `Check recorded ${symbol} ${eventTypes} events on the scanned contracts below. Use the ${mdLink("FreezeWatch address checker", "/freezewatch/")} to search live recorded events across scanned assets.`,
    [
      `## ${content.heading}`,
      `Reviewed address-freeze exposure for ${coin.name}: ${getResolvedBlacklistStatusLabel(id) ?? "Unknown"}${reviewedAt ? ` (reviewed ${reviewedAt})` : ""}.`,
      ...content.facts,
      `A verified empty address lookup means Pharos has no recorded ${eventTypes} events on currently scanned contracts for ${symbol}. Unsupported chains, non-emitting contracts and future actions fall outside that history.`,
      [
        `- ${mdLink(`${coin.name} profile and review sources`, buildStablecoinUrl(id))}`,
        ...(coin.custodyModel ? [`- Custody model: ${CUSTODY_MODEL_LABELS[coin.custodyModel]}`] : []),
        ...(reserveReport && reserveDate ? [`- Reserve report: ${mdLink(`${reserveReport.provider} (${reserveDate})`, reserveReport.url)}`] : []),
      ].join("\n"),
    ].join("\n\n"),
    [
      `## Scanned ${symbol} contracts`,
      renderTable(
        ["Chain", "Contract address", "Events scanned"],
        contracts.map(({ chainName, address, events }) => [
          chainName,
          `\`${address.startsWith("0x") ? address.toLowerCase() : address}\``,
          events.map((event) => EVENT_LABELS[event]).join(", "),
        ]),
      ),
    ].join("\n\n"),
    [
      "## FAQ",
      ...content.faq.map((item) => `### ${item.question}\n\n${absolutizeMarkdownLinks(item.answer)}`),
    ].join("\n\n"),
    [
      "## Related FreezeWatch pages",
      [
        `- ${mdLink("FreezeWatch cross-contract address checker", "/freezewatch/")}`,
        `- ${mdLink("Freeze-Free Stablecoins", "/stablecoins/freeze-free/")}`,
        ...siblings.map((sibling) => `- ${mdLink(`${sibling.symbol} Freeze History & Address Checker`, sibling.href)}`),
      ].join("\n"),
    ].join("\n\n"),
  ]);
}

// /depeg/archive/ & /depeg/<slug>/ ------------------------------------------

const CURATED_MATCH_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

function findCuratedAnnotation(event: DepegEventEntry): { label: string; href?: string; ts: number } | null {
  const annotations = getCuratedAnnotations(event.stablecoinId);
  if (annotations.length === 0) return null;
  const eventMs = event.startedAt * 1000;
  const candidates = annotations
    .filter((annotation) => annotation.kind === "depeg")
    .filter((annotation) => Math.abs(annotation.ts - eventMs) <= CURATED_MATCH_WINDOW_MS);
  if (candidates.length === 0) return null;
  const severityRank: Record<NonNullable<ChartAnnotation["severity"]>, number> = { high: 3, med: 2, low: 1 };
  const top = [...candidates].sort((a, b) => {
    const rankDiff = (b.severity ? severityRank[b.severity] : 0) - (a.severity ? severityRank[a.severity] : 0);
    return rankDiff !== 0 ? rankDiff : Math.abs(a.ts - eventMs) - Math.abs(b.ts - eventMs);
  })[0]!;
  return { label: top.label, href: top.href, ts: top.ts };
}

function monthLabelUtc(startedAt: number): string {
  return new Date(startedAt * 1000).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function renderDepegArchiveMarkdown(): string {
  const groups = new Map<string, DepegEventEntry[]>();
  for (const event of DEPEG_EVENT_ENTRIES) {
    const label = monthLabelUtc(event.startedAt);
    const list = groups.get(label);
    if (list) list.push(event);
    else groups.set(label, [event]);
  }
  const latest = DEPEG_EVENT_ENTRIES[0];

  return finishMarkdown([
    familyFrontMatter({
      title: "Stablecoin Depeg Event Archive",
      path: "/depeg/archive/",
      description:
        "Browse every permanent Pharos depeg event page, grouped by month with dates, peak deviations, and links to the complete incident record.",
      urn: formatPharosUrn("page", "depeg-archive"),
      ...(latest ? { dateModified: formatIsoDate(latest.endedAt ?? latest.startedAt) } : {}),
    }),
    "# Depeg Event Archive",
    `The permanent record of ${DEPEG_EVENT_ENTRIES.length} confirmed depeg events tracked by Pharos, grouped by month and ordered newest first. Open the ${mdLink("Depeg Tracker", "/depeg/")} for live status or download the ${mdLink("depeg history dataset (JSON)", "/datasets/depeg-history/latest.json")}.`,
    ...[...groups.entries()].map(([month, events]) => [
      `## ${month} (${events.length})`,
      events
        .map((event) => {
          const peakText = hasUnverifiedDepegPeak(event)
            ? "Peak unverified"
            : `${formatDeviationBps(event.peakDeviationBps)} ${depegDirectionLabel(event.direction, event.peakBasis)}`;
          const flags = [
            event.peakBasis ? "lower confidence" : null,
            isDisputedAuditVerdict(event.provenance?.auditVerdict) ? DEPEG_AUDIT_DISPUTED_BADGE.label : null,
          ].filter(Boolean);
          const suffix = flags.length > 0 ? ` (${flags.join("; ")})` : "";
          return `- ${formatIsoDate(event.startedAt)} — ${mdLink(`${event.symbol} depeg`, `/depeg/${event.slug}/`)}: ${peakText}${suffix}`;
        })
        .join("\n"),
    ].join("\n\n")),
  ]);
}

export function renderDepegEventMarkdown(event: DepegEventEntry): string {
  const coin = TRACKED_META_BY_ID.get(event.stablecoinId);
  const curated = findCuratedAnnotation(event);
  const isCollision = COLLIDING_DEPEG_EVENT_SLUGS.has(event.slug);
  const { firstAdmissible, qualified } = getDepegEventOnset(event);
  const { closure, label: closureLabel, isRecovery, end } = getDepegEventClosurePresentation(event);
  const baseHeroTitle = buildDepegEventTitle(event, isCollision);
  const closedCurated = curated && closure !== "open";
  const heroTitle = closedCurated
    ? `${baseHeroTitle} · ${closureLabel}`
    : curated
      ? `${curated.label}${isCollision ? ` · ${formatEventUtcTime(event.startedAt)}` : ""}`
      : baseHeroTitle;
  const metaTitle = buildDepegEventMetaTitle(event, isCollision);
  const description = buildDepegEventDescription(event, isCollision, coin?.name ?? null);
  const synopsis = buildDepegEventSynopsis(event);
  const versionLabel = toMethodologyVersionLabel(getMethodologyVersionAt("depeg-dews", event.startedAt));
  const provenance = event.provenance ?? null;
  const disputed = isDisputedAuditVerdict(provenance?.auditVerdict);
  const provenanceParts: string[] = [`Detected under ${versionLabel}`];
  if (disputed) provenanceParts.unshift(DEPEG_AUDIT_DISPUTED_BADGE.label);
  if (provenance?.confidenceTier) provenanceParts.push(`${provenance.confidenceTier} confidence`);
  if (provenance?.auditVerdict && !disputed) provenanceParts.push(`audit: ${provenance.auditVerdict}`);
  if (event.confirmationSources) provenanceParts.push(`confirmed via ${formatDepegConfirmationSources(event.confirmationSources)}`);

  const startPrice = formatEventPrice(event.startPrice, event, "start");
  const peakPrice = formatEventPrice(event.peakPrice, event, "peak");
  const recoveryPrice = isRecovery ? formatEventPrice(event.recoveryPrice, event, "recovery") : null;
  const pegReference = formatEventPrice(event.pegReference, event, "reference");
  const affectedSec = event.admittedCoverage?.reduce((seconds, interval) => seconds + interval.toSec - interval.fromSec, 0);
  const showAdmissibleObservation = qualified || firstAdmissible != null;
  const showRecordedDuration = qualified || affectedSec !== undefined || (!isRecovery && event.analyticRecoveryAt === null);
  const durationEnd = showRecordedDuration ? event.endedAt : end;
  const durationSec = durationEnd != null ? durationEnd - event.startedAt : null;

  const summaryRows: Array<[string, string]> = [
    ["Direction", depegDirectionLabel(event.direction, event.peakBasis)],
    [
      "Peak deviation",
      `${formatDeviationBps(event.peakDeviationBps)}${event.peakBasis ? " from peer median · Lower confidence" : ""}${hasUnverifiedDepegPeak(event) ? " · Peak unverified" : ""}`,
    ],
    [showAdmissibleObservation ? "Recorded detector start" : "Started", formatEventTimestamp(event.startedAt, isCollision || showAdmissibleObservation)],
    ...(showAdmissibleObservation
      ? [["First admissible observation", firstAdmissible == null ? "Not documented" : formatEventTimestamp(firstAdmissible, true)] as [string, string]]
      : []),
    [
      isRecovery ? "Recovered" : closure === "open" ? "Ended" : hasUnverifiedAnalyticRecovery(event) ? "Recorded detector close" : "Tracking closed",
      end != null ? formatEventTimestamp(end, isCollision) : "Ongoing",
    ],
    ["Outcome", closureLabel],
    [showRecordedDuration ? "Recorded duration" : "Duration", durationSec != null ? formatApproxDurationSeconds(durationSec, { style: "long" }) : "Unavailable"],
    ...(affectedSec !== undefined ? [["Admitted affected time", formatApproxDurationSeconds(affectedSec, { style: "long" })] as [string, string]] : []),
    [`${event.onsetQuoteFromLaterFragment ? "Later" : "Opening"} ${event.onsetBasis ? "peer median" : "peg reference"}`, pegReference ?? "Unavailable"],
    ...(startPrice ? [[event.onsetQuoteFromLaterFragment ? "Later price" : "Start price", startPrice] as [string, string]] : []),
    ...(peakPrice ? [["Peak price", peakPrice] as [string, string]] : []),
    ...(recoveryPrice ? [["Recovery price", recoveryPrice] as [string, string]] : []),
    ...(event.pendingReason ? [["Quality flag", formatDepegPendingReason(event.pendingReason)] as [string, string]] : []),
    ...(event.closeReason ? [["Close reason", formatDepegCloseReason(event.closeReason)] as [string, string]] : []),
  ];

  const editorial = getDepegEditorial(event.slug);
  const timelineParagraphs = editorial ? splitDigestParagraphs(editorial.timeline) : [];
  const incidentNumber = formatIncidentNumber(event.slug);
  const sameCoin = DEPEG_EVENT_ENTRIES.filter((candidate) => candidate.stablecoinId === event.stablecoinId);
  const sameCoinIdx = sameCoin.findIndex((candidate) => candidate.slug === event.slug);
  const newer = sameCoinIdx > 0 ? sameCoin[sameCoinIdx - 1] : null;
  const older = sameCoinIdx >= 0 && sameCoinIdx < sameCoin.length - 1 ? sameCoin[sameCoinIdx + 1] : null;
  const caseStudy = CASE_STUDY_BY_DEPEG_SLUG[event.slug];

  const modifiedAtSeconds = isCollision
    ? Math.max(event.endedAt ?? event.startedAt, DEPEG_COLLISION_CONTENT_REVISED_AT_SECONDS)
    : (event.endedAt ?? event.startedAt);
  const urn = formatPharosUrn("depeg-event", event.slug);
  const path = `/depeg/${event.slug}/`;
  const indexable = !NOINDEX_DEPEG_EVENT_SLUGS.has(event.slug);

  return finishMarkdown([
    familyFrontMatter({
      title: metaTitle,
      path,
      description,
      urn,
      dateModified: formatIsoTimestamp(modifiedAtSeconds),
      robots: robotsFrontMatter(indexable),
    }),
    `# ${heroTitle}`,
    [
      incidentNumber ? `Incident ${incidentNumber} · ${event.symbol} · ${formatEventTimestamp(event.startedAt, isCollision)}` : null,
      provenanceParts.join(" · "),
    ].filter(Boolean).join("\n\n"),
    editorial ? editorial.lede : null,
    synopsis,
    editorial && timelineParagraphs.length > 0 && [
      "## Briefing",
      ...timelineParagraphs,
      `### What to watch next time\n\n${editorial.watchpoints}`,
    ].join("\n\n"),
    `## Event summary\n\n${renderTable(["Field", "Recorded value"], summaryRows)}`,
    [
      "## Related links",
      [
        ...(coin ? [`- Stablecoin profile: ${coinLink(coin)}`] : []),
        ...(caseStudy ? [`- Deep dive: ${mdLink(`${caseStudy.title}: full case study`, `/learn/case-studies/${caseStudy.slug}/`)}`] : []),
        ...(curated?.href ? [`- Primary source: ${mdLink(curated.label, curated.href)}`] : []),
        ...(older ? [`- Older ${event.symbol} event: ${mdLink(formatEventNavigationLabel(older, COLLIDING_DEPEG_EVENT_SLUGS.has(older.slug)), `/depeg/${older.slug}/`)}`] : []),
        ...(newer ? [`- Newer ${event.symbol} event: ${mdLink(formatEventNavigationLabel(newer, COLLIDING_DEPEG_EVENT_SLUGS.has(newer.slug)), `/depeg/${newer.slug}/`)}`] : []),
        `- ${mdLink("Depeg Event Archive", "/depeg/archive/")}`,
        `- ${mdLink("Live Depeg Tracker", "/depeg/")}`,
        `- ${mdLink(`Methodology pin (${versionLabel})`, DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH)}`,
      ].join("\n"),
    ].join("\n\n"),
    `**Cite as:** Pharos Watch, [${escapeMarkdownLinkLabel(heroTitle)}](${SITE}${path}), \`${urn}\`.`,
  ]);
}

// Route iterators -----------------------------------------------------------

export function* iterateStaticPageRoutes(): Generator<MarkdownRoute> {
  yield { path: "/about/", body: renderAboutMarkdown() };
  yield { path: "/privacy/", body: renderPrivacyMarkdown() };
  yield { path: "/api/", body: renderApiMarkdown() };
  yield { path: "/api/reference/", body: renderApiReferenceMarkdown() };
  yield { path: "/api/terms/", body: renderApiTermsMarkdown() };
  yield { path: "/coverage/", body: renderCoverageMarkdown() };
  yield { path: "/funding/", body: renderFundingMarkdown() };
  yield { path: "/cemetery/", body: renderCemeteryMarkdown() };
  yield { path: "/upcoming/", body: renderUpcomingMarkdown() };
  yield { path: "/pharoswatchbot/", body: renderPharosWatchBotMarkdown() };
}

export function* iterateFreezeWatchRoutes(): Generator<MarkdownRoute> {
  for (const subhub of FREEZEWATCH_SUBHUBS) {
    yield { path: subhub.href, body: renderFreezeWatchSubhubMarkdown(subhub) };
  }
}

export function* iterateDepegRoutes(): Generator<MarkdownRoute> {
  yield { path: "/depeg/archive/", body: renderDepegArchiveMarkdown() };
  for (const event of STATIC_DEPEG_EVENT_ENTRIES) {
    yield { path: `/depeg/${event.slug}/`, body: renderDepegEventMarkdown(event) };
  }
}
