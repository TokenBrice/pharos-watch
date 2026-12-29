import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKING_PROSE_LABELS,
  GOVERNANCE_PROSE_LABELS,
  PEG_LABELS_SHORT,
  getProfilePegLabel,
} from "@shared/lib/classification";
import { CEMETERY_ENTRIES } from "@shared/lib/cemetery-merged";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE,
  API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
  API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE,
  API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE,
  DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
  DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
} from "@shared/lib/ops-limits";
import {
  COMMERCIAL_API_KEY_EVAL_DAYS,
  COMMERCIAL_API_KEY_USD_PER_MONTH,
  COMMERCIAL_API_KEY_USD_PER_QUARTER,
  COMMERCIAL_API_KEY_USD_PER_YEAR,
  INSTITUTIONAL_API_KEY_USD_PER_MONTH,
  INSTITUTIONAL_API_KEY_USD_PER_YEAR,
} from "@shared/lib/public-api-contract";
import {
  WORKER_ACTIVE_STABLECOINS as ACTIVE_STABLECOINS,
  WORKER_TRACKED_META_BY_ID as TRACKED_META_BY_ID,
  WORKER_TRACKED_STABLECOINS as TRACKED_STABLECOINS,
  type WorkerRuntimeStablecoinMeta,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { FREEZEWATCH_SUBHUBS, getFreezeFreeStablecoins } from "../../src/lib/freezewatch-subhubs";
import { failureScenarioDossierPath, failureScenarioDossierTitle, partitionFailureScenarioDossiers } from "@shared/lib/failure-scenarios";
import type { FailureScenariosById } from "@shared/types/failure-scenarios";
import failureScenarios from "../../data/failure-scenarios.json";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { PUBLIC_DOCS } from "@shared/lib/public-docs";
import { METHODOLOGY_CHANGELOG_REGISTRY } from "@shared/lib/methodology-versions/registry.generated";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import {
  DigestStoredSnapshotSchema,
  type DigestContentEntry,
} from "@shared/types/digest";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { MARKDOWN_ROUTE_PREFIXES } from "@shared/lib/markdown-route-policy";
import { CHAIN_META } from "@shared/types/chain-identity";
import { BLOG_POSTS } from "../../src/data/blog";
import { CASE_STUDY_LIST } from "../../src/lib/case-studies";
import { getIndexableChainIds } from "../../src/lib/chain-indexing";
import { STATIC_COMPARE_PAIRS, buildStaticComparisonSlug } from "../../src/lib/compare-links";
import { PUBLIC_DATASET_CURRENT_DATE } from "../../src/lib/datasets/public-dataset-current";
import { PEG_HUB_PAGES } from "../../src/lib/peg-taxonomy";
import { STABLECOIN_TAXONOMY_HUB_ROUTES } from "../../src/lib/stablecoin-taxonomy";
import { DEFINITIONS_PATH, getListedDefinitions } from "../../src/lib/definitions";
import { ARCHETYPE_CONTENT } from "../../src/lib/mechanism-explainers";
import { formatSafetyQualifierSuffix, formatSnapshotSafetyScoreLabel, getSnapshotSafetyAssessment } from "../../src/lib/safety-grade-snapshot";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIGESTS_PATH = join(__dirname, "../../data/digests.json");
const OUTPUT_PATH = join(__dirname, "../../public/llms.txt");
const DIGEST_LIMIT = 20;
const CHECK_MODE = process.argv.includes("--check");

function absolute(path: string): string {
  return `${SITE_ORIGIN}${path.startsWith("/") ? path : `/${path}`}`;
}

function escapeMarkdown(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]").replace(/\s+/g, " ").trim();
}

const ACTIVE_STABLECOIN_LIST = ACTIVE_STABLECOINS.filter((coin) => !isTokenizedFundId(coin.id));
const ACTIVE_TOKENIZED_FUND_LIST = ACTIVE_STABLECOINS.filter((coin) => isTokenizedFundId(coin.id));

function stablecoinDescription(coin: WorkerRuntimeStablecoinMeta): string {
  const governance = GOVERNANCE_PROSE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backing = BACKING_PROSE_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const peg = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;
  const reference = coin.flags.navToken
    ? `with a ${getProfilePegLabel(
        coin.flags,
        coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
      )}`
    : `pegged to ${peg}`;

  const scoreLabel = formatSnapshotSafetyScoreLabel(coin.id);
  return `${governance} stablecoin ${backing} ${reference}.${scoreLabel ? ` ${scoreLabel}.` : ""}`;
}

function tokenizedFundDescription(coin: WorkerRuntimeStablecoinMeta): string {
  const governance = GOVERNANCE_PROSE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backing = BACKING_PROSE_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const peg = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;

  return `${governance} tokenized fund ${backing} denominated in ${peg}. Not graded on Safety Score.`;
}

function loadDigests(): DigestContentEntry[] {
  const raw = readFileSync(DIGESTS_PATH, "utf8");
  const parsed = DigestStoredSnapshotSchema.parse(JSON.parse(raw));

  return parsed
    .sort((left, right) => right.generatedAt - left.generatedAt)
    .slice(0, DIGEST_LIMIT);
}

const coreDataLinks = [
  ["Dashboard homepage", absolute("/"), "Market overview with KPI bar, peg-score heatmap, and stablecoin list."],
  [
    "Public Stablecoin Datasets (MIT)",
    absolute("/datasets/"),
    "Four rolling daily datasets (Top Stablecoins, Safety Scores, Depeg History, and Mechanism Distribution) offer JSON, CSV, NDJSON, Google Sheets CSV, and permanent dated editions. Stablecoin Cemetery offers JSON, CSV, RSS, and Google Sheets CSV.",
  ],
  [
    "Safety Scores",
    absolute("/safety-scores/"),
    "Safety Score V10 three-pillar Backing / Exit / Economic Control model with evidence-backed grades from A+ to F.",
  ],
  [
    "Safety Scores dataset (JSON)",
    absolute("/datasets/scores-latest/latest.json"),
    "Dated release snapshot of grades and score fields; source dates and scope are recorded in the file.",
  ],
  ["Pharos Stability Index", absolute("/stability-index/"), "Aggregate market-stability gauge with history chart."],
  ["DEWS (Depeg Early Warning System)", absolute("/depeg/"), "Active depegs, watch-list, and historical DEWS bands."],
  [
    "Depeg history dataset (JSON)",
    absolute("/datasets/depeg-history/latest.json"),
    "Retrospective depeg-event snapshot with source dates and historical coverage; current depegs are shown on the Depeg Tracker.",
  ],
  ["Liquidity", absolute("/liquidity/"), "DEX liquidity scores, pool counts, TVL depth."],
  ["Yield", absolute("/yield/"), "Yield-bearing stablecoin intelligence."],
  [
    "Non-USD Stablecoins",
    absolute("/alt-pegs/"),
    "Historical and current market structure for non-USD stablecoin cohorts across EUR, GBP, JPY, gold, and regional pegs.",
  ],
  [
    "Screener",
    absolute("/screener/"),
    "Filter active stablecoins by Safety Score grade, peg currency, backing, governance and chain.",
  ],
  [
    "Safety Score Map",
    absolute("/safety-scores/map/"),
    "Every graded stablecoin placed by Safety Score grade band on one poster.",
  ],
  ["Chains", absolute("/chains/"), "Per-chain stablecoin distribution and health."],
  ["Flows", absolute("/flows/"), "Mint/burn flow dashboards."],
  ["FreezeWatch", absolute("/freezewatch/"), "Issuer freeze events and exposure."],
  ...FREEZEWATCH_SUBHUBS.map((subhub) => [
    `${subhub.symbol} Freeze History & Address Checker`,
    absolute(subhub.href),
    `Scanned ${subhub.symbol} contracts, freeze mechanism, and recorded ${
      subhub.contracts.some((contract) => contract.events.includes("destroy")) ? "freeze, release, or wipe" : "freeze or release"
    } event lookup.`,
  ] as const),
  ["Dependency Map", absolute("/dependency-map/"), "Inter-stablecoin dependency graph."],
  [
    "Issuers & Custodians",
    absolute("/entities/"),
    "Ring-fenced legal entities, banks, reserve custodians, attestors, oracles, and bridge rails behind tracked stablecoins.",
  ],
  ["Coverage", absolute("/coverage/"), "What Pharos tracks and what it does not."],
  [
    "Compliance",
    absolute("/compliance/"),
    "MiCA and GENIUS Act status, applicability, pathway and disclosure evidence from reviewed records.",
  ],
  [
    "MiCA-authorized stablecoins",
    absolute("/compliance/mica/"),
    "EU MiCA authorization status, EMT/ART type, issuer entity, competent authority and white paper per assessed stablecoin.",
  ],
  [
    "GENIUS Act stablecoin tracker",
    absolute("/compliance/genius-act/"),
    "US GENIUS Act issuer pathways, regulators and disclosure findings; implementation signals, not legal approvals.",
  ],
  ["Cemetery", absolute("/cemetery/"), `${CEMETERY_ENTRIES.length} defunct stablecoins and their causes of death.`],
  [
    "Stablecoin Cemetery dataset (JSON)",
    absolute("/datasets/stablecoin-cemetery.json"),
    "Citation-ready dataset of failed, discontinued, and abandoned stablecoins.",
  ],
  [
    "Stablecoin Cemetery dataset (CSV)",
    absolute("/datasets/stablecoin-cemetery.csv"),
    "Tabular export of the Stablecoin Cemetery dataset.",
  ],
  ["Upcoming", absolute("/upcoming/"), "Pre-launch stablecoins Pharos is tracking."],
] as const;

const methodologyLinks = [
  ["Methodology Hub", absolute("/methodology/"), "Scoring methods for safety, peg, liquidity and yield; dependency limits through V10 parent and backing relationships, not a contagion simulator."],
  ...METHODOLOGY_CHANGELOG_REGISTRY.map((entry) => [
    entry.linkTitle ?? entry.markdownTitle,
    absolute(entry.publicPath),
    entry.llmsDescription,
  ] as const),
] as const;

const definitionHighlights = ["psi", "dews", "pegScore", "safetyScore", "liquidityScore", "ddr"] as const;
const listedDefinitions = getListedDefinitions();

const learnLinks = [
  [
    "Pharos Learn Hub",
    absolute("/learn/"),
    "Explore stablecoin mechanisms, depeg case studies, hypothetical failure scenarios, and blog dispatches on the Pharos API and Safety Scores.",
  ],
  [
    "Stablecoin Definitions",
    absolute(DEFINITIONS_PATH),
    `${listedDefinitions.length} citation-ready definitions for Pharos stablecoin analytics terminology.`,
  ],
  ...definitionHighlights.map((key) => {
    const entry = listedDefinitions.find((candidate) => candidate.key === key);
    if (!entry) {
      throw new Error(`Missing definition highlight: ${key}`);
    }
    return [
      `Definition: ${entry.term}`,
      absolute(`/methodology/#${entry.anchorId}`),
      entry.text,
    ] as const;
  }),
  [
    "Stablecoin Mechanisms",
    absolute("/learn/mechanisms/"),
    `${MECHANISM_ARCHETYPE_VALUES.length} plain-English explainers for the stablecoin mechanism archetypes Pharos tracks.`,
  ],
  ...MECHANISM_ARCHETYPE_VALUES.map((archetype) => {
    const content = ARCHETYPE_CONTENT[archetype];
    return [
      `Mechanism: ${content.headline}`,
      absolute(`/learn/mechanisms/${archetype}/`),
      content.subtitle,
    ] as const;
  }),
  [
    "Stablecoin Case Studies",
    absolute("/learn/case-studies/"),
    `${CASE_STUDY_LIST.length} long-form retrospectives on stablecoin depegs, failures, and recoveries.`,
  ],
  ...CASE_STUDY_LIST.map((study) => [
    `Case study: ${study.title}`,
    absolute(`/learn/case-studies/${study.slug}/`),
    study.subtitle,
  ] as const),
  [
    "Failure Scenarios",
    absolute("/learn/scenarios/"),
    "Curated hypothetical failure paths for selected stablecoins: each step, missing safeguards, stop conditions, and falsifiers. Not Safety Score inputs.",
  ],
  // Published dossiers only; a withdrawn record's noindex notice stays out.
  ...partitionFailureScenarioDossiers(failureScenarios as FailureScenariosById, TRACKED_STABLECOINS, new Date())
    .published.map(({ coin, scenario }) => [
      failureScenarioDossierTitle(coin.symbol),
      absolute(failureScenarioDossierPath(coin.id)),
      `Hypothetical, not a prediction or Safety Score input. ${scenario.thesis}`,
    ] as const),
] as const;

function formatGrade(id: string): string | null {
  const assessment = getSnapshotSafetyAssessment(id);
  if (!assessment) return null;
  const score = assessment.score !== null ? ` ${assessment.score}/100` : "";
  return `${assessment.grade}${score}${formatSafetyQualifierSuffix(assessment)}`;
}

/** Grades come from one dated Safety Score release; a pair missing either grade stays structural. */
const comparisonLinks = [
  ["Compare stablecoins", absolute("/compare/"), "Live side-by-side tool for two to five tracked stablecoins, plus every static comparison brief."],
  // `src/lib/compare-pages.ts` reaches post-build outputs through page metadata,
  // so the brief list is rebuilt from its pair registry.
  ...STATIC_COMPARE_PAIRS.map(([leftId, rightId]) => {
    const [left, right] = [leftId, rightId].map((id) => {
      const coin = TRACKED_META_BY_ID.get(id);
      if (!coin) throw new Error(`Unknown comparison coin: ${id}`);
      return { symbol: coin.symbol, grade: formatGrade(id) };
    });
    return [
      `${left.symbol} vs ${right.symbol}`,
      absolute(`/compare/${buildStaticComparisonSlug(leftId, rightId)}/`),
      left.grade && right.grade
        ? `${left.symbol} ${left.grade} vs ${right.symbol} ${right.grade} in the ${PUBLIC_DATASET_CURRENT_DATE} Safety Score release.`
        : `Structural comparison; at least one coin has no grade in the ${PUBLIC_DATASET_CURRENT_DATE} Safety Score release.`,
    ] as const;
  }),
] as const;

const stablecoinHubLinks = [
  ["Stablecoin directory", absolute("/stablecoins/"), "Every tracked profile, grouped by peg currency, backing, governance and shared infrastructure."],
  [
    "Freeze-free stablecoins",
    absolute("/stablecoins/freeze-free/"),
    `${getFreezeFreeStablecoins().length} active stablecoins with no direct holder-freeze control and no reserve-majority (>50%) upstream freeze exposure established in Pharos's review; some reviews remain low-confidence or unresolved, and sub-threshold exposure can exist.`,
  ],
  ...PEG_HUB_PAGES.map((page) => [page.title, absolute(page.href), page.description] as const),
  ...Object.values(STABLECOIN_TAXONOMY_HUB_ROUTES).flatMap((route) => [
    [route.title, absolute(route.path), route.leadParagraphs[0] ?? ""] as const,
    ...route.pages.map((page) => [page.title, absolute(page.href), page.description] as const),
  ]),
] as const;

const chainLinks = getIndexableChainIds().map((chainId) => [
  `${CHAIN_META[chainId]?.name ?? chainId} stablecoins`,
  absolute(`/chains/${chainId}/`),
  "Tracked stablecoin deployments, supply and Chain Health on this network.",
] as const);

const blogLinks = [
  ["Blog", absolute("/blog/"), "Product updates and research notes from Pharos."],
  ...BLOG_POSTS.map((post) => [post.title, absolute(`/blog/${post.slug}/`), `${post.datePublished}. ${post.description}`] as const),
] as const;

const formatQuota = (value: number): string => value.toLocaleString("en-US");

const apiAccessDescription = `Keyed REST API and stateless Streamable HTTP MCP server (/api/mcp) with optional X-API-Key authentication. Free without a key: Safety Score grades (/api/safety-grades), embeddable SVG safety badges (/api/badge/:id.svg), dependency graph, published datasets, 3 keyless MCP tools (get_safety_grades, get_dependency_graph, get_dependency_scenarios), and 4 exempt URN dataset resources. Supporter keys for donors: ${DONOR_API_KEY_RATE_LIMIT_PER_MINUTE} requests/min, ${formatQuota(DONOR_API_KEY_MONTHLY_REQUEST_QUOTA)}/month (core reads, /api/resolve, keyed URN resources, and 22 MCP tools). Free partner keys (non-commercial open-source public goods and academic research): ${API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE}/min, ${formatQuota(API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA)}/month (core reads, /api/resolve, keyed URN resources, and 22 MCP tools). Commercial keys: $${COMMERCIAL_API_KEY_USD_PER_MONTH}/month ($${COMMERCIAL_API_KEY_USD_PER_QUARTER}/quarter, $${COMMERCIAL_API_KEY_USD_PER_YEAR.toLocaleString("en-US")}/year; ${COMMERCIAL_API_KEY_EVAL_DAYS}-day evaluation on request), ${API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE}/min, ${formatQuota(API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA)}/month, adding Compliance API (/api/compliance), Risk-Gate (/api/risk-check), and all 24 MCP tools (adding get_risk_check and get_compliance). Institutional keys: from $${INSTITUTIONAL_API_KEY_USD_PER_MONTH.toLocaleString("en-US")}/month ($${INSTITUTIONAL_API_KEY_USD_PER_YEAR.toLocaleString("en-US")}/year), ${API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE}/min, ${formatQuota(API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA)}/month.`;

const apiLinks = [
  ["API Access", absolute("/api/"), apiAccessDescription],
  ["API Terms", absolute("/api/terms/"), "Terms of use for Pharos API keys: scope, attribution, key handling, limits, change notice and payment."],
  ["Status", absolute("/status/"), "Live Pharos service health and data-freshness status."],
  ["API Reference", absolute("/api/reference/"), "Public and ops lanes, auth model, response contracts, and every public endpoint."],
  ["MCP Server Card", absolute("/.well-known/mcp/server-card.json"), "Machine-readable Streamable HTTP MCP discovery card for https://api.pharos.watch/api/mcp."],
  ["OpenAPI spec", absolute("/openapi.json"), "Machine-readable OpenAPI 3.1 endpoint catalogue for the Pharos API."],
  [
    "Postman collection",
    absolute("/postman/pharos-api.postman_collection.json"),
    "Importable Pharos API collection for external integrations.",
  ],
  [
    "Postman environment",
    absolute("/postman/pharos-api.postman_environment.json"),
    "Production environment template with API key placeholder.",
  ],
  ["Funding", absolute("/funding/"), "Public ledger of Pharos running costs, donations, and sustainability path."],
  ["About", absolute("/about/"), "Project context and data sources."],
] as const;

const feedLinks = [
  ["Digest feed (RSS 2.0)", absolute("/feed/digest.xml"), "Daily and weekly digests."],
  ["Depeg feed (RSS 2.0)", absolute("/feed/depeg.xml"), "Confirmed depeg events."],
  ["Methodology feed (RSS 2.0)", absolute("/feed/methodology.xml"), `Unified methodology changelog across ${METHODOLOGY_CHANGELOG_REGISTRY.length} datasets.`],
  ["Cemetery feed (RSS 2.0)", absolute("/feed/cemetery.xml"), "Newly archived defunct stablecoins."],
  ["Blog feed (RSS 2.0)", absolute("/feed/blog.xml"), "Product updates and research notes."],
] as const;

const changelogLinks = [
  ["Weekly Changelog", absolute("/changelog/"), "Release notes."],
  ["Daily Digest Archive", absolute("/digest/"), "Daily market recaps."],
] as const;

const docsLinks = [
  ["Documentation Archive", absolute("/docs/"), "Methodology and API reference documentation."],
  ...PUBLIC_DOCS.map((doc) => [doc.title, absolute(`/docs/${doc.slug}/`), doc.summary] as const),
] as const;

function renderLinkList(links: readonly (readonly [string, string, string])[]): string[] {
  return links.map(([title, url, description]) => {
    const suffix = description ? `: ${description}` : "";
    return `- [${escapeMarkdown(title)}](${url})${suffix}`;
  });
}

export function renderLlmsTxt(): string {
  const digests = loadDigests();
  const lines: string[] = [
    "# Pharos",
    "",
    `> Pharos tracks ${ACTIVE_STABLECOIN_LIST.length} active stablecoins and ${ACTIVE_TOKENIZED_FUND_LIST.length} tokenized funds across major chains with depeg alerts, liquidity scores, on-chain safety signals, dependency-risk scoring, and report-card-style risk summaries. Data refreshes multiple times per day from the Pharos Cloudflare Worker API.`,
    "",
    `Pages under ${MARKDOWN_ROUTE_PREFIXES.map((prefix) => `\`${prefix}\``).join(", ")} support \`Accept: text/markdown\` content negotiation for agent consumption, falling back to HTML where a page has no Markdown twin; twins are also served directly at \`<page>index.md\`.`,
    "",
    "## Core Data",
    "",
    ...renderLinkList(coreDataLinks),
    "",
    "## Methodology",
    "",
    ...renderLinkList(methodologyLinks),
    "",
    "## Comparisons",
    "",
    ...renderLinkList(comparisonLinks),
    "",
    "## Stablecoin Hubs",
    "",
    ...renderLinkList(stablecoinHubLinks),
    "",
    "## Chains",
    "",
    ...renderLinkList(chainLinks),
    "",
    "## Learn",
    "",
    ...renderLinkList(learnLinks),
    "",
    "## Blog",
    "",
    ...renderLinkList(blogLinks),
    "",
    "## API",
    "",
    ...renderLinkList(apiLinks),
    "",
    "## Feeds",
    "",
    ...renderLinkList(feedLinks),
    "",
    "## Changelog",
    "",
    ...renderLinkList(changelogLinks),
    "",
    "## Docs",
    "",
    ...renderLinkList(docsLinks),
    "",
    "## Digest",
    "",
    ...digests.map(
      (entry) =>
        `- [${escapeMarkdown(entry.title)}](${absolute(`/digest/${entry.date}/`)}): ${escapeMarkdown(entry.text)}`,
    ),
    "",
    "## Stablecoins Index",
    "",
    ...ACTIVE_STABLECOIN_LIST.map(
      (coin) =>
        `- [${escapeMarkdown(`${coin.name} (${coin.symbol})`)}](${absolute(buildStablecoinUrl(coin.id))}): ${stablecoinDescription(coin)}`,
    ),
    "",
    "## Tokenized Funds Index",
    "",
    ...ACTIVE_TOKENIZED_FUND_LIST.map(
      (coin) =>
        `- [${escapeMarkdown(`${coin.name} (${coin.symbol})`)}](${absolute(buildStablecoinUrl(coin.id))}): ${tokenizedFundDescription(coin)}`,
    ),
    "",
  ];

  return lines.join("\n");
}

const isEntrypoint = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const output = renderLlmsTxt();

  syncGeneratedArtifacts({
    artifacts: [{ path: OUTPUT_PATH, contents: output }],
    check: CHECK_MODE,
    staleMessage: "public/llms.txt is out of date. Run `npm run prebuild` and commit the generated file.",
    currentMessage: "public/llms.txt is current",
    writtenMessage: `Generated llms.txt for ${ACTIVE_STABLECOIN_LIST.length} active stablecoins and ${ACTIVE_TOKENIZED_FUND_LIST.length} tokenized funds`,
  });
}
