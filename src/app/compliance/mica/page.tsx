import Link from "next/link";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { Term } from "@/components/term";
import {
  HubBandRow,
  HubCoinCell,
  HubCoinLinkList,
  HubEmptyCell,
  HubSection,
  HubStatList,
  HubWorkbenchLink,
  RegimeHubTable,
} from "@/components/compliance/regime-hub-sections";
import { PHAROS_DATA_LICENSE_URL } from "@/lib/analytics-dataset-json-ld";
import {
  MICA_STATUS_DISPLAY_ORDER,
  buildComplianceLifecyclePartition,
  type MicaComplianceRow,
} from "@/lib/compliance-model";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { buildPharosOrganizationSummaryNode, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { formatSafetyScoreCell, getSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { MICA_CLIFF_EVENT_DATE } from "@shared/lib/compliance-regime-state";
import { MICA_AUTHORIZATION_TYPE_LABELS, MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";

const PATH = "/compliance/mica/";
const PARTITION = buildComplianceLifecyclePartition().mica;

const isInScope = (row: MicaComplianceRow) => row.status !== "out-of-scope";
const countStatus = (rows: readonly MicaComplianceRow[], status: MicaComplianceRow["status"]) =>
  rows.filter((row) => row.status === status).length;

const ACTIVE_IN_SCOPE = PARTITION.active.filter(isInScope);
const ACTIVE_OUT_OF_SCOPE = PARTITION.active.filter((row) => !isInScope(row));
const AUTHORIZED = countStatus(PARTITION.active, "authorized");

const TABLE_HEADERS = [
  "Stablecoin",
  "Status",
  "Token type",
  "Issuer entity",
  "Competent authority",
  "White paper",
  "Evidence",
  `Safety Score (${PUBLIC_DATASET_CURRENT_DATE})`,
] as const;

type MicaReference = MicaComplianceRow["references"][number];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const referenceHost = (url: string) => /^https?:\/\/([^/?#:]+)/i.exec(url)?.[1]?.toLowerCase() ?? "";

/** Register listings (ESMA pages, CSV extracts) are evidence even when their label names the white paper. */
function isRegisterReference({ url }: MicaReference): boolean {
  const host = referenceHost(url);
  return host === "esma.europa.eu" || host.endsWith(".esma.europa.eu") || /\.csv(?:[?#]|$)/i.test(url);
}

/** Sortable publication key from `2026-09-30`, `/2026/09/` or `September 2026`; "" when undated. */
function referenceDateKey({ url, label }: MicaReference): string {
  const text = `${url} ${label}`;
  const iso = /(20\d{2})[-_.](\d{2})[-_.](\d{2})/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const path = /\/(20\d{2})\/(\d{2})\//.exec(url);
  if (path) return `${path[1]}-${path[2]}`;
  const named = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (20\d{2})\b/i.exec(label);
  return named ? `${named[2]}-${String(MONTHS.indexOf(named[1]!.slice(0, 3).toLowerCase()) + 1).padStart(2, "0")}` : "";
}

/** The most recent non-register white paper; list order breaks ties, so a later superseding entry wins. */
function findWhitePaper(row: MicaComplianceRow): MicaReference | undefined {
  return row.references
    .filter((reference) => /white ?-?paper/i.test(reference.label) && !isRegisterReference(reference))
    .reduce<MicaReference | undefined>(
      (latest, reference) => (!latest || referenceDateKey(reference) >= referenceDateKey(latest) ? reference : latest),
      undefined,
    );
}

/** The evidence cell names its source host; the full label lives on the coin profile. */
function evidenceSource({ url }: MicaReference): string {
  return referenceHost(url).replace(/^www\./, "") || "Source";
}

function MicaRow({ row }: { row: MicaComplianceRow }) {
  const whitePaper = findWhitePaper(row);
  const evidence = row.references.find((reference) => reference !== whitePaper);
  const safety = getSnapshotSafetyAssessment(row.id);
  return (
    <tr>
      <HubCoinCell coin={row} />
      <td>{MICA_STATUS_BADGE_STYLES[row.status].label}</td>
      <td>
        {row.tokenType ?? <HubEmptyCell />}
        {row.significant ? <small>Significant</small> : null}
      </td>
      <td>
        {row.authorizedEntity ? (
          row.authorizedEntityId ? (
            <Link
              href={`/entities/${row.authorizedEntityId}/`}
              prefetch={false}
              className="pharos-focus-ring rounded-sm underline decoration-border/80 underline-offset-4 hover:text-brand-accent-text hover:decoration-current"
            >
              {row.authorizedEntity}
            </Link>
          ) : (
            row.authorizedEntity
          )
        ) : (
          <HubEmptyCell />
        )}
        {row.authorizationType ? (
          <small>{MICA_AUTHORIZATION_TYPE_LABELS[row.authorizationType]}</small>
        ) : null}
      </td>
      <td>{row.competentAuthority ?? <HubEmptyCell />}</td>
      <td>
        {whitePaper ? (
          <a href={whitePaper.url} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">
            White paper
          </a>
        ) : (
          <HubEmptyCell />
        )}
      </td>
      <td>
        {evidence ? (
          <a href={evidence.url} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">
            {evidenceSource(evidence)}
          </a>
        ) : (
          <HubEmptyCell />
        )}
      </td>
      <td className="pharos-numeric">
        {safety ? formatSafetyScoreCell(safety) : <HubEmptyCell label="Not rated" />}
      </td>
    </tr>
  );
}

function MicaStatusTable({ rows, caption, tableId }: { rows: readonly MicaComplianceRow[]; caption: string; tableId: string }) {
  return (
    <RegimeHubTable caption={caption} headers={TABLE_HEADERS} tableId={tableId}>
      {MICA_STATUS_DISPLAY_ORDER.filter((status) => status !== "out-of-scope").flatMap((status) => {
        const band = rows.filter((row) => row.status === status);
        if (band.length === 0) return [];
        return [
          <HubBandRow key={`${status}-band`} label={MICA_STATUS_BADGE_STYLES[status].label} count={band.length} colSpan={TABLE_HEADERS.length} />,
          ...band.map((row) => <MicaRow key={row.id} row={row} />),
        ];
      })}
    </RegimeHubTable>
  );
}

/** Lifecycle groups sit outside the active counts, so they list profiles by status instead of full rows. */
function LifecycleGroup({ id, title, description, rows }: { id: string; title: string; description: string; rows: readonly MicaComplianceRow[] }) {
  return (
    <HubSection id={id} title={`${title} (${rows.length})`} description={description}>
      {MICA_STATUS_DISPLAY_ORDER.map((status) => {
        const band = rows.filter((row) => row.status === status);
        if (band.length === 0) return null;
        const label = `${title}: ${MICA_STATUS_BADGE_STYLES[status].label}`;
        return (
          <div key={status} className="space-y-1.5">
            <p className="text-xs text-muted-foreground">
              {MICA_STATUS_BADGE_STYLES[status].label} ({band.length})
            </p>
            <HubCoinLinkList coins={band} label={label} />
          </div>
        );
      })}
    </HubSection>
  );
}

const description = `${AUTHORIZED} of ${ACTIVE_IN_SCOPE.length} in-scope active stablecoins hold MiCA authorization (${PARTITION.active.length} assessed). Issuer, regulator, white paper and Safety Score per EMT and ART.`;

export const metadata = buildPageMetadata({
  title: "MiCA-Authorized Stablecoins: EU EMT & ART",
  description,
  canonical: PATH,
});

/** MiCA sidecars carry no review date, so the Dataset names no `dateModified` (ADR-28). */
const DATASET_JSON_LD = safeJsonLd({
  "@context": "https://schema.org",
  "@type": "Dataset",
  "@id": `${SITE_URL}${PATH}#dataset`,
  name: "Pharos MiCA Stablecoin Authorization Dataset",
  description:
    "Source-backed MiCA status for assessed stablecoins: authorization status, EMT or ART token type, issuer entity, competent authority, white paper and register references. Informational, not legal advice.",
  url: `${SITE_URL}${PATH}`,
  inLanguage: "en",
  creator: buildPharosOrganizationSummaryNode(),
  publisher: buildPharosOrganizationSummaryNode(),
  isAccessibleForFree: true,
  license: PHAROS_DATA_LICENSE_URL,
  identifier: [buildPharosUrnJsonLdIdentifier("dataset", "compliance-mica")],
  sameAs: `${SITE_URL}${PATH}`,
  keywords: ["MiCA", "stablecoin regulation", "e-money token", "asset-referenced token", "EU stablecoins"],
  variableMeasured: ["status", "tokenType", "authorizedEntity", "competentAuthority", "references"].map((name) => ({
    "@type": "PropertyValue",
    name,
  })),
});

export default function MicaCompliancePage() {
  return (
    <FeaturePageShell
      path={PATH}
      breadcrumbName="MiCA"
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Compliance", url: "/compliance/" },
        { name: "MiCA", url: PATH },
      ]}
      backLink={{ href: "/compliance/", label: "Compliance Tracker" }}
      title="MiCA-Authorized Stablecoins"
      leadParagraphs={[
        <>
          Where each assessed stablecoin stands under the EU <Term slug="mica">MiCA</Term> regulation: authorization
          status, e-money token (EMT) or asset-referenced token (ART) type, issuing entity, competent authority, and the
          register or white-paper evidence behind each status. Informational and source-backed, not legal advice.
          {" "}ESMA set {MICA_CLIFF_EVENT_DATE} as the deadline for crypto-asset service providers to address legacy exposure to non-compliant tokens.
        </>,
      ]}
      preface={<JsonLdScript json={DATASET_JSON_LD} />}
    >
      <HubStatList
        items={[
          { label: "Authorized", value: AUTHORIZED, note: "active, in scope" },
          { label: "Pending", value: countStatus(PARTITION.active, "pending") },
          { label: "Non-compliant", value: countStatus(PARTITION.active, "non-compliant") },
          { label: "In scope", value: ACTIVE_IN_SCOPE.length, note: "active stablecoins" },
          { label: "Out of scope", value: ACTIVE_OUT_OF_SCOPE.length },
          { label: "Assessed", value: PARTITION.active.length, note: "active stablecoins" },
        ]}
      />

      <HubSection
        id="authorized"
        title="Active stablecoins in MiCA scope"
        description={
          <>
            Active stablecoins whose MiCA status is authorized, pending, transitional or non-compliant. Safety Scores come
            from the {PUBLIC_DATASET_CURRENT_DATE} release snapshot; a missing value means not rated, not zero.
          </>
        }
      >
        <MicaStatusTable rows={ACTIVE_IN_SCOPE} caption="Active in-scope MiCA statuses" tableId="compliance-mica-authorization" />
      </HubSection>

      <HubSection
        id="out-of-scope"
        title={`Active, assessed out of scope (${ACTIVE_OUT_OF_SCOPE.length})`}
        description="Reviewed as not offered or admitted in the EU, or outside EMT/ART issuer rules. Unassessed coins are not counted."
      >
        <HubWorkbenchLink href="/compliance/?regime=mica&status=out-of-scope" count={ACTIVE_OUT_OF_SCOPE.length} />
      </HubSection>

      <LifecycleGroup
        id="pre-launch"
        title="Pre-launch watch"
        description="Announced or awaiting data; not yet trading in Pharos coverage. Not counted in the active totals above."
        rows={PARTITION.preLaunch}
      />
      <LifecycleGroup
        id="historical"
        title="Frozen and delisted"
        description="Historical MiCA records for coins no longer in active coverage. Not counted in the active totals above."
        rows={PARTITION.inactive}
      />

      <p className="text-sm leading-relaxed text-muted-foreground">
        Filter and search every regime row on the{" "}
        <Link href="/compliance/?regime=mica" className="pharos-prose-link">
          compliance workbench
        </Link>
        , or compare the US regime on the{" "}
        <Link href="/compliance/genius-act/" className="pharos-prose-link">
          GENIUS Act tracker
        </Link>
        . For context, read the{" "}
        <Link href="/learn/case-studies/eurt-mica-exit-2024/" className="pharos-prose-link">
          EURT MiCA exit case study
        </Link>{" "}
        or browse the{" "}
        <Link href="/stablecoins/eur/" className="pharos-prose-link">
          EUR stablecoin hub
        </Link>
        .
      </p>
    </FeaturePageShell>
  );
}
