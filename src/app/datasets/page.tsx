import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight, Database, FileSpreadsheet, FileText } from "lucide-react";
import { CemeteryDatasetCopyCitation } from "@/components/cemetery/cemetery-dataset-copy";
import { CiteThisPage } from "@/components/cite-this-page";
import { CopyButton } from "@/components/copy-button";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import {
  buildPublicDatasetCitation,
  buildPublicDatasetMirrorJsonLd,
  PHAROS_DATA_LICENSE_URL,
  PUBLIC_DATASET_AS_OF_UNAVAILABLE,
  PUBLIC_DATASET_JSON_LD_DESCRIPTORS,
  PUBLIC_DATASET_METHODOLOGY_UNAVAILABLE,
} from "@/lib/analytics-dataset-json-ld";
import { CEMETERY_DATASET_META } from "@/lib/cemetery-dataset-meta";
import { buildCemeteryDatasetJsonLd } from "@/lib/cemetery-json-ld";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { buildPharosOrganizationSummaryNode, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";

const DATASETS_PATH = "/datasets/";
const DATASETS_TITLE = "Public Stablecoin Datasets (MIT): Scores & Depegs";
const DATASETS_DESCRIPTION =
  "Download MIT-licensed stablecoin datasets for Safety Scores, supply, depeg history, mechanism distribution, and defunct coins in JSON, CSV, NDJSON, and Sheets.";

export const metadata: Metadata = buildPageMetadata({
  title: DATASETS_TITLE,
  description: DATASETS_DESCRIPTION,
  canonical: DATASETS_PATH,
});

const RELATED_HUBS = [
  {
    label: "Pharos API",
    href: "/api/",
    detail: "Live keyless grades, SVG badges, supporter keys, and MCP server.",
  },
  {
    label: "API Reference",
    href: "/api/reference/",
    detail: "Full HTTP contract, OpenAPI 3.1 spec, and endpoint schemas.",
  },
  {
    label: "Methodology",
    href: "/methodology/",
    detail: "Versioned Safety Score, DEWS, liquidity, and depeg definitions.",
  },
  {
    label: "Safety Scores",
    href: "/safety-scores/",
    detail: "Interactive V10 Safety Score rankings and pillar breakdowns.",
  },
] as const;

const ARCHIVE_FORMATS = ["json", "csv", "ndjson"] as const;

function buildCemeteryCitation(): string {
  const latest = CEMETERY_DATASET_META.updatedAt
    ? `, latest record added ${CEMETERY_DATASET_META.updatedAt}`
    : "";
  return `Pharos, "Stablecoin Cemetery Dataset," schema ${CEMETERY_DATASET_META.schemaVersion}, ${CEMETERY_DATASET_META.rowCount} records${latest}. ${SITE_ORIGIN}${CEMETERY_DATASET_META.jsonUrl} (${CEMETERY_DATASET_META.license}).`;
}

function buildDatasetsHubJsonLd() {
  const catalogId = `${SITE_ORIGIN}${DATASETS_PATH}#data-catalog`;
  const catalogUrl = `${SITE_ORIGIN}${DATASETS_PATH}`;
  const organization = buildPharosOrganizationSummaryNode();
  const catalogReference = {
    "@type": "DataCatalog",
    "@id": catalogId,
    name: "Pharos Public Stablecoin Datasets",
    url: catalogUrl,
  };
  const rollingDatasets = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((descriptor) => ({
    ...buildPublicDatasetMirrorJsonLd(descriptor.slug),
    includedInDataCatalog: catalogReference,
  }));
  const cemeteryDataset = {
    ...buildCemeteryDatasetJsonLd(),
    includedInDataCatalog: catalogReference,
  };

  return [
    {
      "@context": "https://schema.org",
      "@type": "DataCatalog",
      "@id": catalogId,
      name: "Pharos Public Stablecoin Datasets",
      description: DATASETS_DESCRIPTION,
      url: catalogUrl,
      inLanguage: "en",
      license: PHAROS_DATA_LICENSE_URL,
      isAccessibleForFree: true,
      creator: organization,
      publisher: organization,
      dataset: [
        ...rollingDatasets.map((node) => ({ "@id": node["@id"] })),
        { "@id": cemeteryDataset["@id"] },
      ],
    },
    ...rollingDatasets,
    cemeteryDataset,
  ];
}

function SheetsFormulaRow({ formula, datasetName }: { formula: string; datasetName: string }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Google Sheets formula</span>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/60 bg-[var(--code-surface-bg)] px-2.5 py-1.5 text-[var(--code-surface-fg)]">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">
          {formula}
        </code>
        <CopyButton
          text={formula}
          ariaLabel={`Copy Google Sheets formula for ${datasetName}`}
          className="scheme-dark size-11 shrink-0 text-[var(--code-surface-fg)]/80 hover:bg-[var(--code-surface-fg)]/10 hover:text-[var(--code-surface-fg)] sm:size-8"
        />
      </div>
    </div>
  );
}

export default function DatasetsPage() {
  const cemeteryUrn = formatPharosUrn("dataset", "stablecoin-cemetery");
  const cemeteryFormula = `=IMPORTDATA("${SITE_ORIGIN}${CEMETERY_DATASET_META.csvUrl}")`;
  const cemeteryCitation = buildCemeteryCitation();

  return (
    <FeaturePageShell
      breadcrumbName="Datasets"
      path={DATASETS_PATH}
      title="Public Stablecoin Datasets"
      leadParagraphs={[
        "MIT-licensed stablecoin snapshots you can download, import into spreadsheets, and cite without an API key. Every rolling dataset ships in JSON, CSV, NDJSON, and Google Sheets CSV alongside permanent dated editions.",
      ]}
      headerSupplement={
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <li>
            <span className="pharos-numeric font-semibold text-foreground">
              {PUBLIC_DATASET_JSON_LD_DESCRIPTORS.length + 1}
            </span>{" "}
            public datasets
          </li>
          <li>
            Current edition{" "}
            <time dateTime={PUBLIC_DATASET_CURRENT_DATE} className="pharos-numeric font-semibold text-foreground">
              {PUBLIC_DATASET_CURRENT_DATE}
            </time>
          </li>
          <li>
            License:{" "}
            <a href={PHAROS_DATA_LICENSE_URL} className="pharos-prose-link inline-flex min-h-11 min-w-6 items-center justify-center px-1 font-medium text-foreground sm:min-h-0 sm:min-w-0 sm:px-0">
              MIT
            </a>
          </li>
          <li>
            Live endpoints:{" "}
            <Link href="/api/" prefetch={false} className="pharos-prose-link inline-flex min-h-11 items-center font-medium text-foreground sm:min-h-0">
              Pharos API
            </Link>
          </li>
        </ul>
      }
    >
      <JsonLdScript json={safeJsonLd(buildDatasetsHubJsonLd())} />

      <section aria-labelledby="rolling-datasets-heading" className="space-y-4">
        <div className="space-y-1">
          <p className="pharos-label">Rolling daily editions</p>
          <h2 id="rolling-datasets-heading" className="text-2xl font-semibold tracking-tight text-foreground">
            Core analytics snapshots
          </h2>
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
            These files are published snapshots, not live API responses. Each JSON header records its observation clock
            (<code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">_meta.asOfISO</code>),
            row count, and methodology version; unavailable fields stay null or empty rather than zero.
          </p>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          {PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((descriptor) => {
            const meta = descriptor.export._meta;
            const asOfISO = meta.asOfISO;
            const urn = formatPharosUrn("dataset", descriptor.slug);
            const sheetsFormula = `=IMPORTDATA("${SITE_ORIGIN}/sheets/${descriptor.slug}.csv")`;
            const rowCount = typeof meta.rowCount === "number" && Number.isFinite(meta.rowCount)
              ? meta.rowCount.toLocaleString("en-US")
              : null;

            return (
              <article
                key={descriptor.slug}
                id={`dataset-${descriptor.slug}`}
                className="pharos-card-shell flex min-w-0 flex-col justify-between gap-4 px-5 py-5"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <h3 className="text-lg font-semibold tracking-tight text-foreground">{descriptor.name}</h3>
                      <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{urn}</p>
                    </div>
                    <Database className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </div>

                  <p className="text-sm leading-relaxed text-muted-foreground">{descriptor.description}</p>

                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-2.5 text-xs sm:grid-cols-3">
                    <div>
                      <dt className="pharos-label">As of</dt>
                      <dd className="mt-0.5 font-mono text-foreground">
                        {asOfISO ? (
                          <time dateTime={asOfISO}>{asOfISO.slice(0, 10)}</time>
                        ) : (
                          PUBLIC_DATASET_AS_OF_UNAVAILABLE
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="pharos-label">Edition</dt>
                      <dd className="mt-0.5 font-mono text-foreground">
                        <time dateTime={PUBLIC_DATASET_CURRENT_DATE}>{PUBLIC_DATASET_CURRENT_DATE}</time>
                      </dd>
                    </div>
                    <div>
                      <dt className="pharos-label">Rows</dt>
                      <dd className="mt-0.5 font-mono text-foreground">{rowCount ?? "Unavailable"}</dd>
                    </div>
                    <div className="col-span-2 sm:col-span-3">
                      <dt className="pharos-label">Methodology &amp; license</dt>
                      <dd className="mt-0.5 text-muted-foreground">
                        {meta.methodologyLabel?.split(" | ").join(", ") ?? PUBLIC_DATASET_METHODOLOGY_UNAVAILABLE}
                        {" · "}
                        <a href={PHAROS_DATA_LICENSE_URL} className="pharos-prose-link inline-flex min-h-11 min-w-6 items-center justify-center px-1 text-foreground sm:min-h-0 sm:min-w-0 sm:px-0">
                          MIT
                        </a>
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="space-y-3 border-t border-border/50 pt-3">
                  <div className="space-y-1.5">
                    <p className="pharos-label">Latest downloads</p>
                    <ul className="flex flex-wrap gap-2 text-xs">
                      {ARCHIVE_FORMATS.map((format) => (
                        <li key={format}>
                          <a
                            href={`/datasets/${descriptor.slug}/latest.${format}`}
                            className="pharos-control-pill pharos-focus-ring"
                          >
                            {format.toUpperCase()}
                          </a>
                        </li>
                      ))}
                      <li>
                        <a
                          href={`/sheets/${descriptor.slug}.csv`}
                          className="pharos-control-pill pharos-focus-ring"
                        >
                          Sheets CSV
                        </a>
                      </li>
                    </ul>
                  </div>

                  <div className="space-y-1">
                    <p className="pharos-label">Permanent dated edition ({PUBLIC_DATASET_CURRENT_DATE})</p>
                    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                      {ARCHIVE_FORMATS.map((format) => (
                        <li key={format}>
                          <a
                            href={`/datasets/${descriptor.slug}/${PUBLIC_DATASET_CURRENT_DATE}.${format}`}
                            className="pharos-prose-link inline-flex min-h-11 items-center font-mono sm:min-h-0"
                          >
                            {PUBLIC_DATASET_CURRENT_DATE}.{format}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <SheetsFormulaRow formula={sheetsFormula} datasetName={descriptor.name} />

                  <CemeteryDatasetCopyCitation
                    citation={buildPublicDatasetCitation(descriptor)}
                    ariaLabel={`Copy citation for ${descriptor.name}`}
                  />
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="cemetery-dataset-heading" className="space-y-4">
        <div className="space-y-1">
          <p className="pharos-label">Curated archive dataset</p>
          <h2 id="cemetery-dataset-heading" className="text-2xl font-semibold tracking-tight text-foreground">
            Stablecoin Cemetery Dataset
          </h2>
        </div>

        <article id="dataset-stablecoin-cemetery" className="pharos-card-shell grid gap-5 px-5 py-5 lg:grid-cols-2">
          <div className="min-w-0 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <h3 className="text-lg font-semibold tracking-tight text-foreground">
                  Pharos Stablecoin Cemetery Dataset
                </h3>
                <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{cemeteryUrn}</p>
              </div>
              <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </div>

            <p className="text-sm leading-relaxed text-muted-foreground">
              Merged, citation-ready ledger of failed, discontinued, abandoned, and frozen stablecoins with primary
              causes, death dates, recorded peak market caps (unavailable where unrecorded, never zero), mechanism
              archetypes, and public sources.
            </p>

            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-2.5 text-xs sm:grid-cols-4">
              <div>
                <dt className="pharos-label">Records</dt>
                <dd className="mt-0.5 font-mono text-foreground">
                  {CEMETERY_DATASET_META.rowCount.toLocaleString("en-US")}
                </dd>
              </div>
              <div>
                <dt className="pharos-label">Latest added</dt>
                <dd className="mt-0.5 font-mono text-foreground">
                  {CEMETERY_DATASET_META.updatedAt ? (
                    <time dateTime={CEMETERY_DATASET_META.updatedAt}>{CEMETERY_DATASET_META.updatedAt}</time>
                  ) : (
                    PUBLIC_DATASET_AS_OF_UNAVAILABLE
                  )}
                </dd>
              </div>
              <div>
                <dt className="pharos-label">Schema</dt>
                <dd className="mt-0.5 font-mono text-foreground">{CEMETERY_DATASET_META.schemaVersion}</dd>
              </div>
              <div>
                <dt className="pharos-label">Checksum</dt>
                <dd className="mt-0.5 font-mono text-foreground">{CEMETERY_DATASET_META.sourceChecksumShort}</dd>
              </div>
            </dl>
          </div>

          <div className="min-w-0 space-y-3 border-t border-border/50 pt-4 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
            <div className="space-y-1.5">
              <p className="pharos-label">Downloads &amp; feeds</p>
              <ul className="flex flex-wrap gap-2 text-xs">
                <li>
                  <a href={CEMETERY_DATASET_META.jsonUrl} className="pharos-control-pill pharos-focus-ring">
                    JSON
                  </a>
                </li>
                <li>
                  <a href={CEMETERY_DATASET_META.csvUrl} className="pharos-control-pill pharos-focus-ring">
                    CSV
                  </a>
                </li>
                <li>
                  <a href={CEMETERY_DATASET_META.rssUrl} className="pharos-control-pill pharos-focus-ring">
                    RSS feed
                  </a>
                </li>
                <li>
                  <Link href="/cemetery/" prefetch={false} className="pharos-control-pill pharos-focus-ring">
                    Interactive Cemetery
                  </Link>
                </li>
              </ul>
            </div>

            <SheetsFormulaRow formula={cemeteryFormula} datasetName="Stablecoin Cemetery" />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <CemeteryDatasetCopyCitation
                citation={cemeteryCitation}
                ariaLabel="Copy citation for Pharos Stablecoin Cemetery Dataset"
              />
              <a href={PHAROS_DATA_LICENSE_URL} className="pharos-prose-link inline-flex min-h-11 items-center text-xs text-muted-foreground sm:min-h-0">
                MIT License
              </a>
            </div>
          </div>
        </article>
      </section>

      <section aria-labelledby="archive-pattern-heading" className="pharos-card-shell space-y-4 px-5 py-5">
        <div className="space-y-1">
          <p className="pharos-label">Reproducible research &amp; citation</p>
          <h2 id="archive-pattern-heading" className="text-xl font-semibold tracking-tight text-foreground">
            Permanent dated archive URLs &amp; license
          </h2>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="pharos-inset space-y-2 px-4 py-4">
            <h3 className="text-sm font-semibold text-foreground">URL pattern</h3>
            <ul className="space-y-1.5 font-mono text-xs text-muted-foreground">
              <li>
                <span className="text-foreground">/datasets/&lt;topic&gt;/latest.&#123;json,csv,ndjson&#125;</span>
                {" — rolling latest edition"}
              </li>
              <li>
                <span className="text-foreground">/datasets/&lt;topic&gt;/&lt;YYYY-MM-DD&gt;.&#123;json,csv,ndjson&#125;</span>
                {" — immutable dated archive"}
              </li>
              <li>
                <span className="text-foreground">/sheets/&lt;topic&gt;.csv</span>
                {" — spreadsheet-ready CSV"}
              </li>
            </ul>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Permanent dated editions are archived on publication so cited URLs keep identical bytes across later
              releases. Rolling <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-foreground">latest.*</code>{" "}
              paths resolve to the newest published snapshot.
            </p>
          </div>

          <div className="pharos-inset space-y-2 px-4 py-4">
            <h3 className="text-sm font-semibold text-foreground">Reuse &amp; attribution</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              All dataset files and code on Pharos are{" "}
              <a href={PHAROS_DATA_LICENSE_URL} className="pharos-prose-link inline-flex min-h-11 items-center text-foreground sm:min-h-0">
                MIT-licensed
              </a>{" "}
              for commercial, academic, and open-source use with attribution to Pharos Watch (pharos.watch). Editorial
              prose and methodology essays use CC BY 4.0. Cite a dated edition URL and URN whenever reproducing figures.
            </p>
            <CiteThisPage
              title="Pharos Public Stablecoin Datasets"
              path={DATASETS_PATH}
              date={PUBLIC_DATASET_CURRENT_DATE}
              dateLabel="Updated"
              urn={formatPharosUrn("page", "datasets")}
            />
          </div>
        </div>
      </section>

      <nav aria-label="Related data surfaces" className="space-y-3 border-t border-border/55 pt-6">
        <p className="pharos-label">Explore next</p>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {RELATED_HUBS.map((hub) => (
            <li key={hub.href}>
              <Link
                href={hub.href}
                prefetch={false}
                className="pharos-focus-ring pharos-card-shell flex h-full flex-col justify-between gap-2 px-4 py-3.5 transition-colors hover:bg-muted/40"
              >
                <span className="inline-flex items-center justify-between gap-2 text-sm font-semibold text-foreground">
                  {hub.label}
                  <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">{hub.detail}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </FeaturePageShell>
  );
}
