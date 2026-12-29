import { resolvePublicDocHref } from "@shared/lib/public-docs";
import type { ComponentProps } from "react";
import { Globe, KeyRound, ShieldCheck } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/copy-button";
import { CemeteryDatasetCopyCitation } from "@/components/cemetery/cemetery-dataset-copy";
import { FaqSection } from "@/components/faq-section";
import { JsonLdScript } from "@/components/json-ld-script";
import { markdownLinkComponent } from "@/components/markdown-link";
import { ApiReferenceLayout } from "@/components/api-reference/api-reference-layout";
import type { SidebarSection } from "@/components/api-reference/api-reference-sidebar";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import type { FaqItem } from "@/lib/faq";
import { safeJsonLd } from "@/lib/json-ld";
import { buildApiArtifactCatalogJsonLd } from "@/lib/api-artifact-json-ld";
import {
  buildPublicDatasetCitation,
  PHAROS_DATA_LICENSE_URL,
  PUBLIC_DATASET_AS_OF_UNAVAILABLE,
  PUBLIC_DATASET_JSON_LD_DESCRIPTORS,
  PUBLIC_DATASET_METHODOLOGY_UNAVAILABLE,
} from "@/lib/analytics-dataset-json-ld";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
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
  API_BREAKING_CHANGE_NOTICE_DAYS,
  API_PAGE_ANCHORS,
  API_PARTNER_ACCESS_URL,
  buildPublicApiCurlCommand,
  COMMERCIAL_API_KEY_EVAL_DAYS,
  COMMERCIAL_API_KEY_USD_PER_MONTH,
  COMMERCIAL_API_KEY_USD_PER_QUARTER,
  COMMERCIAL_API_KEY_USD_PER_YEAR,
  INSTITUTIONAL_API_KEY_USD_PER_MONTH,
  INSTITUTIONAL_API_KEY_USD_PER_YEAR,
  PUBLIC_API_ARTIFACTS,
  PUBLIC_API_HOST,
  PUBLIC_API_KEY_HEADER,
} from "@shared/lib/public-api-contract";
import { formatLongDate } from "@shared/lib/format";
import {
  getPublicApiEndpointSummaries,
  loadApiReferenceDocument,
  type ApiReferenceEndpointSummary,
  type MarkdownBlock,
  type ApiReferenceSection,
} from "@/lib/api-reference-doc";
import { HTTP_METHOD_BADGE_CLASSES } from "@shared/lib/classification";

const HERO_LANES = [
  {
    title: "External API",
    icon: KeyRound,
    eyebrow: "For integrations",
    description:
      `Call \`${PUBLIC_API_HOST}\` directly. \`GET ${API_PATHS.safetyGrades()}\` needs no key; other non-exempt \`/api/*\` requests require a valid \`${PUBLIC_API_KEY_HEADER}\`, and missing or invalid keys return \`401\`. Access options are on the [Access tab](/api/#access).`,
  },
  {
    title: "Website lane",
    icon: Globe,
    eyebrow: "Same-origin only",
    description:
      "Browsers on `pharos.watch`, `ops.pharos.watch`, and Pages previews use same-origin `/_site-data/*`. The lane accepts only requests whose `Origin` or `Referer` maps to an allowed site hostname; external integrations should use the public API lane.",
  },
  {
    title: "Ops lane",
    icon: ShieldCheck,
    eyebrow: "For operators",
    description:
      "Admin routes live behind Cloudflare Access on `ops.pharos.watch` and `ops-api.pharos.watch`. They do not use public API keys.",
  },
] as const;

const ABOUT_API_FAQ: FaqItem[] = [
  {
    question: "How do I get a Pharos API key?",
    answer: `Safety Score grades are free without a key at ${PUBLIC_API_HOST}${API_PATHS.safetyGrades()} (along with 3 keyless MCP tools and 4 exempt public URN datasets on POST ${PUBLIC_API_HOST}${API_PATHS.mcp()}). Donors of $${DONOR_API_KEY_MIN_USD} or more in qualifying stablecoins can claim a supporter key for personal, non-commercial use (${DONOR_API_KEY_RATE_LIMIT_PER_MINUTE} requests per minute, ${DONOR_API_KEY_MONTHLY_REQUEST_QUOTA.toLocaleString("en-US")} requests per month, ${DONOR_API_KEY_DAYS_PER_MIN_USD} days of access per $${DONOR_API_KEY_MIN_USD} donated, core read endpoints, contract resolver, 22 MCP tools, and coin, digest, and snapshot URN resources) at ${SITE_URL}/api/#${API_PAGE_ANCHORS.supporterKey}. Teams that need higher limits, Compliance API, Risk-Gate, all 24 MCP tools and compliance URN datasets, or integration support can request a partner key at ${API_PARTNER_ACCESS_URL} by messaging @${API_ACCESS_TELEGRAM_HANDLE} on Telegram. Free partner keys cover non-commercial open-source public goods and academic research with attribution (${API_KEY_FREE_PARTNER_RATE_LIMIT_PER_MINUTE} requests per minute, ${API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA.toLocaleString("en-US")} requests per month, including 22 MCP tools and coin, digest, and snapshot URN resources). Commercial keys cost $${COMMERCIAL_API_KEY_USD_PER_MONTH} per month ($${COMMERCIAL_API_KEY_USD_PER_QUARTER} quarterly, $${COMMERCIAL_API_KEY_USD_PER_YEAR.toLocaleString("en-US")} yearly, ${COMMERCIAL_API_KEY_EVAL_DAYS}-day evaluation keys on request; ${API_KEY_COMMERCIAL_RATE_LIMIT_PER_MINUTE} requests per minute, ${API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA.toLocaleString("en-US")} requests per month). Institutional keys start at $${INSTITUTIONAL_API_KEY_USD_PER_MONTH.toLocaleString("en-US")} per month ($${INSTITUTIONAL_API_KEY_USD_PER_YEAR.toLocaleString("en-US")} yearly; ${API_KEY_INSTITUTIONAL_RATE_LIMIT_PER_MINUTE} requests per minute, ${API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA.toLocaleString("en-US")} requests per month, higher limits on request). Monthly volumes are counted per UTC calendar month from ${formatLongDate(new Date(API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC * 1000), { utc: true })}; breaking changes to keyed routes get ${API_BREAKING_CHANGE_NOTICE_DAYS} days' notice (terms at ${SITE_URL}/api/terms/).`,
  },
  {
    question: "Do I need an API key for every endpoint?",
    answer: "See [Public API Auth](/api/reference/#public-api-auth) for key requirements, no-key exceptions, and separate authentication.",
  },
  {
    question: "What is the difference between the public API lane and the website lane?",
    answer:
      `The public lane is ${PUBLIC_API_HOST} and requires a valid ${PUBLIC_API_KEY_HEADER}. The website lane is same-origin /_site-data/* for browsers on pharos.watch, ops.pharos.watch, and Pages previews; the Pages function rejects requests without an allowed Origin or Referer, so external integrations should use the public API lane.`,
  },
  {
    question: "How is admin auth handled?",
    answer:
      "Admin routes live behind Cloudflare Access on ops.pharos.watch and ops-api.pharos.watch. They do not use public API keys; access is granted through the Pharos Cloudflare Access team domain.",
  },
];

const CODE_EXAMPLES = [
  { label: "curl", code: buildPublicApiCurlCommand() },
  { label: "JavaScript", code: `const response = await fetch("${PUBLIC_API_HOST}/api/stablecoin/usdc-circle", {
  headers: { "${PUBLIC_API_KEY_HEADER}": process.env.PHAROS_API_KEY },
});

if (!response.ok) throw new Error(\`Pharos API returned \${response.status}\`);
const coin = await response.json();` },
  { label: "Python", code: `import os
import requests

response = requests.get(
    "${PUBLIC_API_HOST}/api/depeg-events",
    params={"active": "true"},
    headers={"${PUBLIC_API_KEY_HEADER}": os.environ["PHAROS_API_KEY"]},
    timeout=10,
)
response.raise_for_status()
events = response.json()` },
] as const;

function CodeExampleCard({ example }: { example: (typeof CODE_EXAMPLES)[number] }) {
  return (
    <article className="overflow-hidden rounded-xl border border-border/60 bg-[var(--code-surface-bg)] text-[var(--code-surface-fg)]">
      <div className="flex items-center justify-between border-b border-[var(--code-surface-border)] px-3 py-2">
        <span className="text-2xs font-semibold text-[var(--code-surface-muted)]">{example.label}</span>
        <CopyButton text={example.code} />
      </div>
      <pre className="overflow-x-auto px-3 py-3 text-xs leading-relaxed">
        <code>{example.code}</code>
      </pre>
    </article>
  );
}

const INLINE_CODE_CLASS = "rounded-sm bg-muted px-1.5 py-0.5 font-mono tabular-nums text-[0.92em] text-foreground [overflow-wrap:anywhere]";
const METHOD_BADGE_CLASS =
  "inline-flex shrink-0 rounded-full border px-2 py-0.5 font-mono tabular-nums text-2xs font-bold leading-tight";

function stripMarkdownHeadingFormatting(text: string) {
  return text.replaceAll("`", "");
}

function InlineCode({ children }: ComponentProps<"code">) {
  return <code className={INLINE_CODE_CLASS}>{children}</code>;
}

function MethodBadge({ method }: { method: "GET" | "POST" }) {
  return <span className={cn(METHOD_BADGE_CLASS, HTTP_METHOD_BADGE_CLASSES[method])}>{method}</span>;
}

const inlineMarkdownComponents = {
  p: ({ children }: ComponentProps<"p">) => <>{children}</>,
  // Blocks render inside a <p>; a markdown blockquote must not nest a block element.
  blockquote: ({ children }: ComponentProps<"blockquote">) => <>{children}</>,
  a: markdownLinkComponent({
    resolveHref: (href) => href?.startsWith("#")
      ? href.replace(/^#get-api/, "#get-api-").replace("_meta", "meta")
      : href?.startsWith("./")
      ? resolvePublicDocHref(href) ?? `https://github.com/TokenBrice/pharos-watch/blob/main/docs/${href.slice(2)}`
      : href && /^(https?:|#|\/)/.test(href) ? href : undefined,
  }),
  code: InlineCode,
  strong: ({ children }: ComponentProps<"strong">) => (
    <strong className="font-semibold text-foreground">{children}</strong>
  ),
};

function InlineMarkdown({ text }: { text: string }) {
  return (
    <ReactMarkdown components={inlineMarkdownComponents} remarkPlugins={[remarkGfm]}>
      {text}
    </ReactMarkdown>
  );
}

function MarkdownBlockRenderer({
  block,
  tableId,
  tableLabel = "API reference table",
}: {
  block: MarkdownBlock;
  tableId?: string;
  tableLabel?: string;
}) {
  if (block.type === "paragraph") {
    return <p className="text-sm leading-relaxed text-muted-foreground"><InlineMarkdown text={block.text} /></p>;
  }

  if (block.type === "list") {
    const ListTag = block.ordered ? "ol" : "ul";

    return (
      <ListTag className={`space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground ${block.ordered ? "list-decimal" : "list-disc"}`}>
        {block.items.map((item, index) => (
          <li key={`${index}-${item}`}><InlineMarkdown text={item} /></li>
        ))}
      </ListTag>
    );
  }

  if (block.type === "table") {
    return (
      <TableFrame
        tableId={tableId}
        testId={tableId ? `${tableId}-table` : undefined}
        chrome="content"
        density="compact"
        className="bg-background/35"
        tableClassName="min-w-full border-collapse text-left text-sm"
        tableProps={{ "aria-label": tableLabel }}
        viewportProps={{ compactBottomPadding: false, mobileScrollHint: false }}
      >
        <TableHeader className="bg-muted/35">
          <TableRow className="hover:bg-transparent">
            {block.headers.map((header, index) => (
              <TableHead
                key={`${index}-${header}`}
                scope="col"
                className="h-auto whitespace-normal border-b border-border/60 px-3 py-2 font-semibold text-foreground"
              >
                <InlineMarkdown text={header} />
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {block.rows.map((row, rowIndex) => (
            <TableRow key={`row-${rowIndex}`} className="align-top hover:bg-transparent">
              {row.map((cell, cellIndex) => (
                <TableCell
                  key={`${rowIndex}-${cellIndex}`}
                  className="whitespace-normal border-t border-border/50 px-3 py-2 text-muted-foreground"
                >
                  <InlineMarkdown text={cell} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </TableFrame>
    );
  }

  if (block.type === "code") {
    return (
      <div className="overflow-hidden rounded-xl border border-border/60 bg-[var(--code-surface-bg)] text-[var(--code-surface-fg)]">
        <div className="flex items-center justify-between border-b border-[var(--code-surface-border)] px-3 py-2">
          {block.language ? (
            <span className="text-2xs font-semibold text-[var(--code-surface-muted)]">
              {block.language}
            </span>
          ) : (
            <span />
          )}
          <CopyButton text={block.code} />
        </div>
        <pre className="overflow-x-auto px-3 py-3 text-xs leading-relaxed">
          <code>{block.code}</code>
        </pre>
      </div>
    );
  }

  return <div className="h-px bg-border/60" aria-hidden="true" />;
}

function SectionRenderer({ section }: { section: ApiReferenceSection }) {
  return (
    <section id={section.id} className="pharos-card-shell space-y-5 px-4 py-5 sm:px-5 sm:py-6">
      <div className="space-y-2">
        <p className="pharos-label">Reference section</p>
        <h2 className="text-2xl font-semibold tracking-tight text-foreground"><InlineMarkdown text={section.title} /></h2>
      </div>

      {section.blocks.length > 0 ? (
        <div className="space-y-4">
          {section.blocks.map((block, index) => (
            <MarkdownBlockRenderer
              key={`${section.id}-block-${index}`}
              block={block}
              tableId={`api-reference-${section.id}-table-${index}`}
              tableLabel={`${stripMarkdownHeadingFormatting(section.title)} table`}
            />
          ))}
        </div>
      ) : null}

      {section.subsections.length > 0 ? (
        <div className="space-y-4">
          {section.subsections.map((subsection) => (
            <article
              key={subsection.id}
              id={subsection.id}
              className="pharos-inset px-4 py-4"
            >
              <h3 className="mb-4 flex items-center gap-2 text-base font-semibold tracking-tight text-foreground">
                {subsection.method ? <MethodBadge method={subsection.method} /> : null}
                <code className="font-mono tabular-nums text-[0.92rem]">
                  {stripMarkdownHeadingFormatting(subsection.title).replace(/^(GET|POST)\s+/, "")}
                </code>
              </h3>
              <div className="space-y-4">
                {subsection.blocks.map((block, index) => (
                  <MarkdownBlockRenderer
                    key={`${subsection.id}-block-${index}`}
                    block={block}
                    tableId={`api-reference-${subsection.id}-table-${index}`}
                    tableLabel={`${stripMarkdownHeadingFormatting(subsection.title)} table`}
                  />
                ))}
              </div>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}

const HIDDEN_SECTIONS = new Set(["admin-auth-and-idempotency", "admin-endpoints"]);

function EndpointDirectory({ endpoints }: { endpoints: ApiReferenceEndpointSummary[] }) {
  return (
    <section className="pharos-card-shell px-4 py-5 sm:px-5 sm:py-6">
      <div className="space-y-2">
        <p className="pharos-label">Endpoint directory</p>
        <h2 className="text-2xl font-semibold tracking-tight text-foreground">Public API routes</h2>
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
          Every public route on one screen. Each links to its field tables, examples, and edge-case contract below.
        </p>
      </div>

      <div className="mt-5 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {endpoints.map((endpoint) => (
          <a
            key={endpoint.id}
            href={`#${endpoint.id}`}
            className="pharos-focus-ring flex min-w-0 items-center gap-2 rounded-xl border border-border/55 bg-background/45 px-3 py-2 text-sm hover:bg-muted/45"
          >
            {endpoint.method ? <MethodBadge method={endpoint.method} /> : null}
            <code className="truncate font-mono tabular-nums text-[0.82rem] text-foreground">{endpoint.path}</code>
          </a>
        ))}
      </div>
    </section>
  );
}

/**
 * Reference tab of /api/: the HTTP contract rendered from the canonical
 * docs/api-reference.md (single source; also the markdown agents read).
 */
export async function ApiReferencePanel() {
  const document = await loadApiReferenceDocument();
  const referenceSections = document.sections.filter((s) => !HIDDEN_SECTIONS.has(s.id));
  const endpoints = getPublicApiEndpointSummaries(document);
  const [externalLane, ...internalLanes] = HERO_LANES;
  const ExternalLaneIcon = externalLane.icon;
  const sidebarSections: SidebarSection[] = [
    { id: "quickstart", label: "Quickstart", subsections: [] },
    { id: "endpoint-directory", label: "Endpoint directory", subsections: [] },
    { id: "public-datasets", label: "Public datasets", subsections: [] },
    ...referenceSections.map((section) => ({
      id: section.id,
      label: stripMarkdownHeadingFormatting(section.title),
      subsections: section.subsections.map((sub) => ({
        id: sub.id,
        label: stripMarkdownHeadingFormatting(sub.title).replace(/^(GET|POST)\s+/, ""),
        method: sub.method,
      })),
    })),
  ];

  return (
    <div className="space-y-8">
      <JsonLdScript json={safeJsonLd(buildApiArtifactCatalogJsonLd())} />
      <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
        <p>
          The public integration lane is <InlineCode>{PUBLIC_API_HOST}</InlineCode>. In production, protected public
          routes require <InlineCode>{PUBLIC_API_KEY_HEADER}</InlineCode>. The website itself does not use that lane
          directly; it talks to the internal site-data proxy instead.
        </p>
        <p>
          Prefer machine-readable tooling? Download the 100% documented{" "}
          <a href={PUBLIC_API_ARTIFACTS.openApi} className="pharos-prose-link">
            OpenAPI 3.1 specification
          </a>
          , or import the{" "}
          <a href={PUBLIC_API_ARTIFACTS.postmanCollection} className="pharos-prose-link">
            Pharos API collection
          </a>{" "}
          with the{" "}
          <a href={PUBLIC_API_ARTIFACTS.postmanEnvironment} className="pharos-prose-link">
            production environment template
          </a>
          .
        </p>
      </div>

      <div className="space-y-3">
        <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <section className="pharos-card-shell px-4 py-4 sm:px-5">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1.5">
                <p className="pharos-label">{externalLane.eyebrow}</p>
                <h2 className="text-lg font-semibold tracking-tight text-foreground">{externalLane.title}</h2>
              </div>
              <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background/75 text-foreground">
                <ExternalLaneIcon className="h-4 w-4" aria-hidden="true" />
              </span>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
              <InlineMarkdown text={externalLane.description} />
            </p>
          </section>

          <div className="pharos-card-shell px-4 py-4">
            <p className="pharos-label">Quick facts</p>
            <ul className="mt-3 space-y-2 text-sm leading-relaxed text-muted-foreground">
              <li>
                <span className="font-semibold text-foreground">Public auth:</span> <InlineCode>{PUBLIC_API_KEY_HEADER}</InlineCode>
              </li>
              <li>
                <span className="font-semibold text-foreground">Admin auth:</span> Cloudflare Access on the ops hosts
              </li>
            </ul>
          </div>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          {internalLanes.map((lane) => {
            const Icon = lane.icon;
            return (
              <section key={lane.title} className="pharos-inset px-4 py-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <h2 className="text-sm font-semibold tracking-tight text-foreground">{lane.title}</h2>
                    <span className="pharos-label">{lane.eyebrow}</span>
                  </div>
                  <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  <InlineMarkdown text={lane.description} />
                </p>
              </section>
            );
          })}
        </div>
      </div>

      <section id="quickstart" className="pharos-card-shell scroll-mt-24 space-y-4 px-4 py-5 sm:px-5 sm:py-6">
        <div className="space-y-2">
          <p className="pharos-label">Quickstart</p>
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">Call Pharos from your stack</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Send your key in the <InlineCode>{PUBLIC_API_KEY_HEADER}</InlineCode> header and call the API from a
            server or script, never from browser code.
          </p>
        </div>
        <div className="grid gap-3 lg:grid-cols-3">
          {CODE_EXAMPLES.map((example) => (
            <CodeExampleCard key={example.label} example={example} />
          ))}
        </div>
      </section>

      <div id="endpoint-directory" className="scroll-mt-24">
        <EndpointDirectory endpoints={endpoints} />
      </div>

      <section id="public-datasets" className="pharos-card-shell scroll-mt-24 space-y-5 px-4 py-5 sm:px-5 sm:py-6">
        <div className="space-y-2">
          <p className="pharos-label">No API key required</p>
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">Public dataset downloads</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            These exports are published snapshots, not live API responses. Check the JSON metadata for the snapshot
            time, row count and methodology; the latest download can be older than today.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((dataset) => {
            const asOfISO = dataset.export._meta.asOfISO;
            return (
              <article key={dataset.slug} id={`dataset-${dataset.slug}`} className="space-y-2 rounded-xl border border-border/60 px-4 py-4">
                <h3 className="font-semibold text-foreground">{dataset.name}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">{dataset.description}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <a href={PHAROS_DATA_LICENSE_URL} className="pharos-prose-link">MIT</a>
                  {" · As of "}
                  {asOfISO ? <time dateTime={asOfISO}>{asOfISO.slice(0, 10)}</time> : PUBLIC_DATASET_AS_OF_UNAVAILABLE}
                  {" · Methodology "}
                  {dataset.export._meta.methodologyLabel?.split(" | ").join(", ") ?? PUBLIC_DATASET_METHODOLOGY_UNAVAILABLE}
                </p>
                <ul className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                  {(["json", "csv", "ndjson"] as const).map((format) => (
                    <li key={format}>
                      <a className="pharos-prose-link" href={`/datasets/${dataset.slug}/latest.${format}`}>
                        {format.toUpperCase()}
                      </a>
                    </li>
                  ))}
                  <li><a className="pharos-prose-link" href={`/sheets/${dataset.slug}.csv`}>Sheets CSV</a></li>
                </ul>
                <CemeteryDatasetCopyCitation
                  citation={buildPublicDatasetCitation(dataset)}
                  ariaLabel={`Copy citation for ${dataset.name}`}
                />
              </article>
            );
          })}
        </div>
      </section>

      <FaqSection items={ABOUT_API_FAQ} title="API Access FAQ" includeJsonLd renderAnswer={(answer) => <InlineMarkdown text={answer} />} />

      {document.introBlocks.length > 0 ? (
        <section className="pharos-card-shell px-4 py-5 sm:px-5 sm:py-6">
          <div className="space-y-2">
            <p className="pharos-label">Getting started</p>
            <h2 className="text-2xl font-semibold tracking-tight text-foreground">Before You Call The API</h2>
          </div>
          <div className="mt-4 space-y-4">
            {document.introBlocks.map((block, index) => (
              <MarkdownBlockRenderer
                key={`intro-${index}`}
                block={block}
                tableId={`api-reference-intro-table-${index}`}
                tableLabel="API reference introduction table"
              />
            ))}
          </div>
        </section>
      ) : null}

      {/* Zone 2: Two-column reference body */}
      <ApiReferenceLayout sections={sidebarSections}>
        {referenceSections.map((section) => (
          <SectionRenderer key={section.id} section={section} />
        ))}
      </ApiReferenceLayout>
    </div>
  );
}
