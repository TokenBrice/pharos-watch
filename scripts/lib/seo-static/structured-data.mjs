import fs from "node:fs";
import path from "node:path";
import { getFaqEntries, hasMeaningfulPathValue, nodeHasSchemaType, normalizeTextForSearch } from "../seo-html-parse.mjs";
import { isIndexable } from "./robots.mjs";
import { PHAROS_HOSTNAME } from "./routes.mjs";

const DATASET_DATA_CATALOG_REFERENCE_PATHS = [
  "includedInDataCatalog.@id",
  "includedInDataCatalog.name",
  "includedInDataCatalog.url",
];
const DATASET_BASE_REQUIRED_PATHS = [
  "name",
  "description",
  "url",
  "creator.@type",
  "creator.name",
  "publisher.@type",
  "publisher.name",
  "license",
  "identifier.0.value",
];

// FAQ structured data is retained as content-understanding markup that mirrors
// visible Q&A. FAQ rich results ended (2026-05-07) and HowTo rich results are
// retired, so the FAQPage rows below are a markup-to-copy consistency guard,
// not rich-result coverage. Do not add FAQ or HowTo nodes to win SERP space.
function catalogDataset() {
  return {
    type: "Dataset",
    requiredPaths: [...DATASET_BASE_REQUIRED_PATHS, "sameAs", "distribution.0.contentUrl", ...DATASET_DATA_CATALOG_REFERENCE_PATHS],
  };
}

export const STRUCTURED_DATA_ROUTE_MATRIX = [
  {
    label: "home page",
    route: "/",
    nodes: [
      { type: "WebSite", requiredPaths: ["name", "url"] },
      { type: "Organization", requiredPaths: ["name", "url"] },
      { type: "WebApplication", requiredPaths: ["name", "url", "applicationCategory"] },
      { type: "CollectionPage", requiredPaths: ["name", "url", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["name", "itemListElement.0.item.name"] },
    ],
  },
  {
    label: "active stablecoin detail",
    route: "/stablecoin/usdt-tether/",
    nodes: [
      {
        type: "Dataset",
        requiredPaths: [...DATASET_BASE_REQUIRED_PATHS, "sameAs.0", "variableMeasured.0.name"],
      },
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
    requireVisibleFaq: true,
  },
  {
    label: "pre-launch stablecoin detail",
    pattern: /^\/stablecoin\/[^/]+\/$/,
    selectTypes: ["WebPage", "Thing"],
    // Active profiles also nest a WebPage (mainEntityOfPage) and a Thing
    // (Dataset.about); only pre-launch profiles lack the Dataset node.
    excludeTypes: ["Dataset"],
    nodes: [
      { type: "WebPage", requiredPaths: ["name", "description", "url", "about"] },
      { type: "Thing", requiredPaths: ["name", "description"] },
    ],
  },
  {
    label: "cemetery",
    route: "/cemetery/",
    nodes: [
      { type: "CollectionPage", requiredPaths: ["name", "description", "url", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["name", "numberOfItems", "itemListElement.0.item.name"] },
      {
        type: "Dataset",
        requiredPaths: [...DATASET_BASE_REQUIRED_PATHS, "sameAs", "distribution.0.contentUrl"],
      },
      { type: "DataDownload", requiredPaths: ["contentUrl", "encodingFormat"] },
    ],
  },
  {
    label: "entity directory",
    route: "/entities/",
    nodes: [
      { type: "CollectionPage", requiredPaths: ["name", "url", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["numberOfItems", "itemListElement.0.url"] },
    ],
  },
  {
    label: "entity profile",
    pattern: /^\/entities\/[^/]+\/$/,
    nodes: [{ type: "WebPage", requiredPaths: ["name", "url", "about.@type", "about.name"] }],
  },
  {
    label: "chain directory",
    route: "/chains/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "CollectionPage", requiredPaths: ["name", "url", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["name", "numberOfItems", "itemListElement.0.item.url"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "chain profile",
    pattern: /^\/chains\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "CollectionPage", requiredPaths: ["name", "url", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["name", "numberOfItems", "itemListElement.0.item.url"] },
    ],
  },
  {
    label: "stablecoin taxonomy",
    route: "/stablecoins/",
    nodes: [
      { type: "CollectionPage", requiredPaths: ["name", "url"] },
      { type: "ItemList", requiredPaths: ["name", "numberOfItems", "itemListElement.0.url"] },
      catalogDataset(),
    ],
  },
  {
    label: "depeg tracker",
    route: "/depeg/",
    nodes: [
      catalogDataset(),
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "depeg event detail",
    pattern: /^\/depeg\/(?!archive\/)[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "NewsArticle", requiredPaths: ["@id", "headline", "dateModified", "mainEntityOfPage"] },
    ],
  },
  {
    label: "safety scores",
    route: "/safety-scores/",
    nodes: [
      catalogDataset(),
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "coverage matrix",
    route: "/coverage/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      {
        type: "Dataset",
        requiredPaths: [
          ...DATASET_BASE_REQUIRED_PATHS,
          "sameAs",
          "variableMeasured.0.name",
          ...DATASET_DATA_CATALOG_REFERENCE_PATHS,
        ],
      },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  ...[["MiCA compliance hub", "/compliance/mica/"], ["GENIUS Act compliance hub", "/compliance/genius-act/"]].map(([label, route]) => ({
    label,
    route,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "Dataset", requiredPaths: [...DATASET_BASE_REQUIRED_PATHS, "sameAs", "variableMeasured.0.name"] },
    ],
  })),
  {
    label: "API page",
    route: "/api/reference/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "DataCatalog", requiredPaths: ["name", "url", "dataset.0.@id"] },
      { type: "WebAPI", requiredPaths: ["name", "documentation", "availableChannel.serviceUrl"] },
      { type: "CreativeWork", requiredPaths: ["name", "url", "encodingFormat"] },
    ],
  },
  {
    label: "methodology",
    route: "/methodology/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
      { type: "TechArticle", requiredPaths: ["headline", "description", "mainEntityOfPage"] },
    ],
  },
  {
    label: "public docs detail",
    pattern: /^\/docs\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "TechArticle", requiredPaths: ["headline", "description", "dateModified", "mainEntityOfPage"] },
    ],
  },
  {
    label: "digest detail",
    pattern: /^\/digest\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "Article", requiredPaths: ["headline", "datePublished", "dateModified", "mainEntityOfPage"] },
    ],
  },
  {
    label: "failure scenarios hub",
    route: "/learn/scenarios/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "ItemList", requiredPaths: ["numberOfItems", "itemListElement.0.url"] },
    ],
  },
  {
    label: "failure scenario dossier",
    pattern: /^\/learn\/scenarios\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      {
        type: "Article",
        requiredPaths: ["@id", "headline", "image", "datePublished", "dateModified", "mainEntityOfPage", "about.@id", "license"],
      },
    ],
  },
  {
    label: "blog post",
    pattern: /^\/blog\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      {
        type: "BlogPosting",
        requiredPaths: ["headline", "description", "datePublished", "dateModified", "image", "mainEntityOfPage"],
      },
    ],
  },
  {
    label: "static comparison",
    pattern: /^\/compare\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "WebPage", requiredPaths: ["name", "description", "url", "about.0.name", "mainEntity"] },
      { type: "ItemList", requiredPaths: ["name", "numberOfItems", "itemListElement.0.item.name"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "mechanism explainer",
    pattern: /^\/learn\/mechanisms\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      {
        type: "Article",
        requiredPaths: ["@id", "headline", "description", "image", "datePublished", "dateModified", "mainEntityOfPage", "about.@id"],
      },
      { type: "DefinedTerm", requiredPaths: ["@id", "name", "termCode"] },
    ],
  },
  {
    label: "case study",
    pattern: /^\/learn\/case-studies\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      {
        type: "Article",
        requiredPaths: ["@id", "headline", "description", "image", "datePublished", "dateModified", "mainEntityOfPage"],
      },
    ],
  },
  {
    label: "FreezeWatch coin sub-hub",
    pattern: /^\/freezewatch\/[^/]+\/$/,
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "PharosWatchBot",
    route: "/pharoswatchbot/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "SoftwareApplication", requiredPaths: ["name", "operatingSystem", "applicationCategory"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
  },
  {
    label: "about FAQ",
    route: "/about/",
    nodes: [
      { type: "BreadcrumbList", requiredPaths: ["itemListElement.0.name", "itemListElement.0.item"] },
      { type: "FAQPage", requiredPaths: ["mainEntity.0.name", "mainEntity.0.acceptedAnswer.text"] },
    ],
    requireVisibleFaq: true,
  },
];

function jsonPathSegment(key) {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function isSiteDataUrl(value) {
  if (!value.includes("/_site-data/")) return false;
  if (value.startsWith("/_site-data/")) return true;

  try {
    const parsed = new URL(value);
    return parsed.hostname === PHAROS_HOSTNAME && parsed.pathname.startsWith("/_site-data/");
  } catch {
    return false;
  }
}

export function findStructuredDataSiteDataUrls(value, jsonPath = "$", results = []) {
  if (typeof value === "string") {
    if (isSiteDataUrl(value)) {
      results.push({ path: jsonPath, value });
    }
    return results;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => findStructuredDataSiteDataUrls(item, `${jsonPath}[${index}]`, results));
    return results;
  }

  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      findStructuredDataSiteDataUrls(item, `${jsonPath}${jsonPathSegment(key)}`, results);
    }
  }

  return results;
}

function pageHasSchemaType(record, type) {
  return record.structuredDataNodes.some((node) => nodeHasSchemaType(node, type));
}

function selectStructuredDataRouteRecords(pageRecords, expectation) {
  const candidates = pageRecords
    .filter((record) => {
      if (!isIndexable(record.robotsTags)) return false;
      if (expectation.route) return record.route === expectation.route;
      return expectation.pattern?.test(record.route) ?? false;
    })
    .sort((a, b) => a.route.localeCompare(b.route));

  if (!expectation.selectTypes?.length && !expectation.excludeTypes?.length) {
    return candidates;
  }

  return candidates.filter((record) =>
    (expectation.selectTypes ?? []).every((type) => pageHasSchemaType(record, type))
    && !(expectation.excludeTypes ?? []).some((type) => pageHasSchemaType(record, type)));
}

function validateStructuredDataRouteMatrix(pageRecords, errors, matrix) {
  for (const expectation of matrix) {
    const records = selectStructuredDataRouteRecords(pageRecords, expectation);
    const selector = expectation.route ?? String(expectation.pattern);
    if (records.length === 0) {
      const typeHint = expectation.selectTypes?.length
        ? ` with ${expectation.selectTypes.join(" + ")} structured data`
        : "";
      errors.push(`structured data route matrix missing ${expectation.label}: ${selector}${typeHint}`);
      continue;
    }

    for (const record of records) {
      for (const nodeExpectation of expectation.nodes) {
        const matchingNodes = record.structuredDataNodes.filter((node) => nodeHasSchemaType(node, nodeExpectation.type));
        if (matchingNodes.length === 0) {
          errors.push(`${record.route}: ${expectation.label} missing ${nodeExpectation.type} structured data`);
          continue;
        }

        const missingPaths = matchingNodes.map((node) =>
          nodeExpectation.requiredPaths.filter((pathExpression) => !hasMeaningfulPathValue(node, pathExpression)),
        ).sort((left, right) => left.length - right.length)[0];
        for (const pathExpression of missingPaths) {
          errors.push(`${record.route}: ${expectation.label} ${nodeExpectation.type} structured data missing ${pathExpression}`);
        }
      }

      if (expectation.requireVisibleFaq) {
        const visibleText = record.normalizedVisibleText ?? "";
        for (const entry of getFaqEntries(record)) {
          const question = normalizeTextForSearch(entry.question);
          const answer = normalizeTextForSearch(entry.answer);
          if (question && !visibleText.includes(question)) {
            errors.push(`${record.route}: FAQPage question is not visible in page content: ${entry.question}`);
          }
          if (answer && !visibleText.includes(answer)) {
            errors.push(`${record.route}: FAQPage answer is not visible in page content for: ${entry.question}`);
          }
        }
      }
    }
  }
}

function validateSchemaProperties(record, errors) {
  const issues = new Set();
  const asList = (value) => Array.isArray(value) ? value : [value];
  for (const node of record.structuredDataNodes) {
    if (nodeHasSchemaType(node, "Dataset") && asList(node.isPartOf).some((part) => nodeHasSchemaType(part, "WebPage"))) {
      issues.add("Dataset.isPartOf must not reference a WebPage");
    }
    if (nodeHasSchemaType(node, "ProfilePage") && asList(node.mainEntity).some((entity) => nodeHasSchemaType(entity, "SoftwareApplication"))) {
      issues.add("ProfilePage.mainEntity must not be a SoftwareApplication");
    }
    if (Object.hasOwn(node, "additionalType") && asList(node.additionalType).some((value) =>
      typeof value !== "string" || !/^https?:\/\//i.test(value) || !URL.canParse(value))) {
      issues.add("additionalType must contain absolute HTTP(S) URLs");
    }
    for (const key of ["image", "primaryImageOfPage"]) {
      for (const image of asList(node[key])) {
        const urls = typeof image === "string" ? [image] : [image?.url, image?.contentUrl, image?.["@id"]];
        if (urls.flat().some((url) => typeof url === "string" && /\.svg(?:[?#]|$)/i.test(url.trim()))) {
          issues.add(`${key} must not use an SVG URL`);
        }
      }
    }
  }
  for (const issue of issues) errors.push(`${record.route}: JSON-LD ${issue}`);
}

export function validateStructuredData(pageRecords, outDir, structuredDataRouteMatrix, errors) {
  validateStructuredDataRouteMatrix(pageRecords, errors, structuredDataRouteMatrix);
  const apiReferenceAnchorIds = new Set(pageRecords.find((record) => record.route === "/api/reference/")?.datasetAnchorIds ?? []);
  for (const record of pageRecords) {
    validateSchemaProperties(record, errors);
    if (/^\/learn\/mechanisms\/[^/]+\/$/.test(record.route)) {
      const termIds = new Set(
        record.structuredDataNodes
          .filter((node) => nodeHasSchemaType(node, "DefinedTerm") && typeof node["@id"] === "string")
          .map((node) => node["@id"]),
      );
      for (const article of record.structuredDataNodes.filter((node) => nodeHasSchemaType(node, "Article"))) {
        if (typeof article["@id"] === "string" && termIds.has(article["@id"])) {
          errors.push(`${record.route}: mechanism Article shares @id with DefinedTerm (${article["@id"]})`);
        }
        if (!hasMeaningfulPathValue(article, "image")) {
          errors.push(`${record.route}: mechanism Article structured data missing image`);
        }
      }
    }
    if (record.route === "/api/reference/") {
      const datasetIds = new Set(
        record.structuredDataNodes
          .filter((node) => nodeHasSchemaType(node, "Dataset") && typeof node["@id"] === "string")
          .map((node) => node["@id"]),
      );
      for (const catalog of record.structuredDataNodes.filter((node) => nodeHasSchemaType(node, "DataCatalog"))) {
        const entries = Array.isArray(catalog.dataset) ? catalog.dataset : [];
        for (const entry of entries) {
          const id = typeof entry?.["@id"] === "string" ? entry["@id"] : null;
          if (!id || !datasetIds.has(id)) {
            errors.push(`/api/reference/: DataCatalog.dataset entry does not resolve to a Dataset node (${id ?? "missing @id"})`);
          }
        }
      }
    }
    for (const dataset of record.structuredDataNodes.filter((node) => nodeHasSchemaType(node, "Dataset"))) {
      const references = Array.isArray(dataset.sameAs) ? dataset.sameAs : [dataset.sameAs];
      if (!dataset.url || !references.length || references.some((url) => url !== dataset.url)) {
        errors.push(`${record.route}: Dataset.sameAs must match the canonical HTML url (${dataset.url})`);
      }
      // Public mirrors resolve to rendered /api/reference/ anchors.
      const slug = /^https:\/\/pharos\.watch\/datasets\/([a-z0-9-]+)\/#dataset$/.exec(String(dataset["@id"] ?? ""))?.[1];
      if (!slug) continue;
      if (dataset.url !== `https://pharos.watch/api/reference/#dataset-${slug}`) {
        errors.push(`${record.route}: ${slug} mirror Dataset url must be https://pharos.watch/api/reference/#dataset-${slug} (got ${String(dataset.url ?? "")})`);
      }
      if (!apiReferenceAnchorIds.has(`dataset-${slug}`)) {
        errors.push(`${record.route}: ${slug} mirror Dataset anchor id="dataset-${slug}" is missing from /api/reference/`);
      }
    }
  }
  const mcpCardPath = path.join(outDir, ".well-known", "mcp", "server-card.json");
  if (fs.existsSync(mcpCardPath)) {
    try {
      const card = JSON.parse(fs.readFileSync(mcpCardPath, "utf8"));
      if (!card.repository || typeof card.repository !== "object" || typeof card.repository.url !== "string") {
        errors.push("/.well-known/mcp/server-card.json: repository must be an object with url");
      }
      const remotes = Array.isArray(card.remotes) ? card.remotes : [];
      for (const remote of remotes) {
        if (remote.headers !== undefined && (!Array.isArray(remote.headers) || remote.headers.some((h) => typeof h?.name !== "string" || typeof h?.isSecret !== "boolean"))) {
          errors.push("/.well-known/mcp/server-card.json: remotes[].headers must be an array of { name, isSecret }");
        }
      }
    } catch (error) {
      errors.push(`/.well-known/mcp/server-card.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}
