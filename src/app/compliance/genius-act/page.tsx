import Link from "next/link";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { Term } from "@/components/term";
import {
  HubBandRow,
  HubCoinCell,
  HubEmptyCell,
  HubSection,
  HubStatList,
  HubWorkbenchLink,
  RegimeHubTable,
} from "@/components/compliance/regime-hub-sections";
import { PHAROS_DATA_LICENSE_URL } from "@/lib/analytics-dataset-json-ld";
import {
  GENIUS_STATUS_DISPLAY_ORDER,
  buildComplianceLifecyclePartition,
  countGeniusSignals,
  type GeniusComplianceRow,
} from "@/lib/compliance-model";
import { buildPharosOrganizationSummaryNode, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { GENIUS_REGIME_STATE } from "@shared/lib/compliance-regime-state";
import { GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES, GENIUS_ISSUER_PATHWAY_LABELS } from "@shared/lib/genius";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import {
  GENIUS_ISSUER_PATHWAY_VALUES,
  type GeniusAuthorizationStatus,
} from "@shared/types/compliance-vocabulary";

const PATH = "/compliance/genius-act/";
const PARTITION = buildComplianceLifecyclePartition().genius;
const ALL_ROWS = [...PARTITION.main, ...PARTITION.watch];
const WATCH_IDS = new Set(PARTITION.watch.map((row) => row.id));

/** Neutral review outcomes: counted and linked to the workbench, never detailed as implementation signals. */
const NEUTRAL_STATUSES: ReadonlySet<GeniusAuthorizationStatus> = new Set(["no-public-authorization-found", "not-applicable"]);
/** Detail rows keep status order inside each issuer-pathway band (stable sort over the lifecycle order). */
const DETAIL_ROWS = ALL_ROWS.filter((row) => !NEUTRAL_STATUSES.has(row.status))
  .sort((a, b) => GENIUS_STATUS_DISPLAY_ORDER.indexOf(a.status) - GENIUS_STATUS_DISPLAY_ORDER.indexOf(b.status));
const POPULATED_STATUSES = GENIUS_STATUS_DISPLAY_ORDER.filter((status) => ALL_ROWS.some((row) => row.status === status));
const DETAIL_PATHWAYS = GENIUS_ISSUER_PATHWAY_VALUES.filter((pathway) => DETAIL_ROWS.some((row) => row.issuerPathway === pathway));
const SIGNALS = countGeniusSignals(ALL_ROWS);
const EFFECTIVE = PARTITION.isGeniusEffective;

/** Newest recorded review date among rendered rows; absent when no row records one (ADR-28). */
const LATEST_REVIEWED_AT = ALL_ROWS.reduce<string | null>(
  (latest, row) => (row.reviewedAt && (!latest || row.reviewedAt > latest) ? row.reviewedAt : latest),
  null,
);

const TABLE_HEADERS = [
  "Stablecoin",
  "Status",
  "Issuer entity",
  "Regulator",
  "Reserve disclosure",
  "Redemption policy",
  "Monthly attestation",
  "Reviewed",
] as const;

function Finding({ value }: { value: boolean | undefined }) {
  if (value === undefined) return <HubEmptyCell />;
  return <>{value ? "Published" : "Not found"}</>;
}

function GeniusRow({ row }: { row: GeniusComplianceRow }) {
  const regulator = row.primaryFederalRegulator && row.primaryFederalRegulator !== "Unknown"
    ? row.primaryFederalRegulator
    : row.licensingRegulator ?? row.stateRegulator;
  return (
    <tr>
      <HubCoinCell coin={row} />
      <td>
        {GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[row.status].label}
        {WATCH_IDS.has(row.id) ? <small>Implementation Watch</small> : null}
      </td>
      <td>
        {row.issuerEntity ? (
          row.issuerEntityId ? (
            <Link
              href={`/entities/${row.issuerEntityId}/`}
              prefetch={false}
              className="pharos-focus-ring rounded-sm underline decoration-border/80 underline-offset-4 hover:text-brand-accent-text hover:decoration-current"
            >
              {row.issuerEntity}
            </Link>
          ) : (
            row.issuerEntity
          )
        ) : (
          <HubEmptyCell />
        )}
      </td>
      <td>{regulator ?? <HubEmptyCell />}</td>
      <td>
        {row.reserveDisclosureUrl && row.reserveDisclosurePresent ? (
          <a href={row.reserveDisclosureUrl} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">
            Published
          </a>
        ) : (
          <Finding value={row.reserveDisclosurePresent} />
        )}
      </td>
      <td><Finding value={row.redemptionPolicyRecorded} /></td>
      <td><Finding value={row.monthlyAttestationRecorded} /></td>
      <td className="pharos-numeric whitespace-nowrap">{row.reviewedAt ? `Reviewed ${row.reviewedAt}` : <HubEmptyCell />}</td>
    </tr>
  );
}

/** Reviewed approvals and intent signals are counted apart; phase wording follows the reviewed regime state. */
const description = `${SIGNALS.approved} GENIUS Act approvals and ${SIGNALS.intent} issuer or filing signals across ${ALL_ROWS.length} reviewed stablecoins: issuer pathway, regulator and reserve disclosures ${
  EFFECTIVE ? "under the effective regime" : `before the ${GENIUS_REGIME_STATE.statutoryFallbackEffectiveDate} effective date`
}.`;

export const metadata = buildPageMetadata({
  title: "GENIUS Act Stablecoin Compliance Tracker",
  description,
  canonical: PATH,
});

const DATASET_JSON_LD = safeJsonLd({
  "@context": "https://schema.org",
  "@type": "Dataset",
  "@id": `${SITE_URL}${PATH}#dataset`,
  name: "Pharos GENIUS Act Stablecoin Implementation Dataset",
  description:
    "Source-backed GENIUS Act posture for reviewed stablecoins: authorization status, issuer pathway, regulator and reserve, redemption and attestation disclosure findings. Implementation signals, not legal approvals.",
  url: `${SITE_URL}${PATH}`,
  inLanguage: "en",
  creator: buildPharosOrganizationSummaryNode(),
  publisher: buildPharosOrganizationSummaryNode(),
  isAccessibleForFree: true,
  license: PHAROS_DATA_LICENSE_URL,
  identifier: [buildPharosUrnJsonLdIdentifier("dataset", "compliance-genius-act")],
  sameAs: `${SITE_URL}${PATH}`,
  ...(LATEST_REVIEWED_AT ? { dateModified: LATEST_REVIEWED_AT } : {}),
  keywords: ["GENIUS Act", "payment stablecoin", "PPSI", "stablecoin regulation", "US stablecoins"],
  variableMeasured: ["authorizationStatus", "issuerPathway", "primaryFederalRegulator", "reserveDisclosurePresent", "reviewedAt"].map((name) => ({
    "@type": "PropertyValue",
    name,
  })),
});

export default function GeniusActCompliancePage() {
  const phase = GENIUS_REGIME_STATE.rulemakingPhase.replace(/-/g, " ");
  return (
    <FeaturePageShell
      path={PATH}
      breadcrumbName="GENIUS Act"
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Compliance", url: "/compliance/" },
        { name: "GENIUS Act", url: PATH },
      ]}
      backLink={{ href: "/compliance/", label: "Compliance Tracker" }}
      title="GENIUS Act Stablecoin Tracker"
      leadParagraphs={[
        <>
          Reviewed public posture of tracked stablecoins under the U.S. <Term slug="genius">GENIUS Act</Term>: issuer
          pathway, regulator, and reserve, redemption and attestation disclosures.{" "}
          {EFFECTIVE
            ? "The regime is effective: active rows sit in the main table and pre-launch rows stay in Implementation Watch."
            : "While the regime is pre-effective every row sits in Implementation Watch."}{" "}
          An issuer signal is not a <Term slug="ppsi">PPSI</Term> approval, and no date changes a status by itself; only
          a reviewed release does. Informational and source-backed, not legal advice.
        </>,
      ]}
      preface={<JsonLdScript json={DATASET_JSON_LD} />}
    >
      <HubStatList
        items={[
          { label: "Approvals", value: SIGNALS.approved, note: "PPSI or state qualified" },
          { label: "Intent signals", value: SIGNALS.intent, note: "issuer intent or official filings" },
          { label: "Reviewed", value: ALL_ROWS.length, note: "active and pre-launch" },
          { label: "Main table", value: PARTITION.main.length, note: PARTITION.isGeniusEffective ? "regime effective" : "regime not yet effective" },
          { label: "Implementation Watch", value: PARTITION.watch.length },
          { label: "Effective", value: <span className="text-base">{GENIUS_REGIME_STATE.effectiveDate}</span>, note: `${phase}; statutory fallback` },
        ]}
      />

      <HubSection
        id="timeline"
        title="Regime timeline"
        description="Dates come from the reviewed regime state; the statutory fallback applies if final rules do not set an earlier date."
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Public law</dt>
          <dd className="pharos-numeric">{GENIUS_REGIME_STATE.publicLawDate}</dd>
          {GENIUS_REGIME_STATE.finalRulesIssuedAt ? (
            <>
              <dt className="text-muted-foreground">First final rule</dt>
              <dd className="pharos-numeric">{GENIUS_REGIME_STATE.finalRulesIssuedAt}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Statutory fallback effective date</dt>
          <dd className="pharos-numeric">{GENIUS_REGIME_STATE.statutoryFallbackEffectiveDate}</dd>
          <dt className="text-muted-foreground">Regime state reviewed</dt>
          <dd className="pharos-numeric">{GENIUS_REGIME_STATE.reviewedAt}</dd>
        </dl>
        <p className="text-sm">
          <a href={GENIUS_REGIME_STATE.sourceUrl} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">
            {GENIUS_REGIME_STATE.sourceLabel}
          </a>
        </p>
      </HubSection>

      <HubSection
        id="pathways"
        title="Issuer pathways"
        description="Reviewed issuer pathways across every listed row. An empty statutory pathway means no reviewed primary evidence places a tracked issuer there yet."
      >
        <RegimeHubTable caption="GENIUS issuer pathway counts" headers={["Pathway", "Reviewed rows"]} tableId="compliance-genius-pathways">
          {GENIUS_ISSUER_PATHWAY_VALUES.map((pathway) => {
            const count = ALL_ROWS.filter((row) => row.issuerPathway === pathway).length;
            return (
              <tr key={pathway}>
                <th scope="row">{GENIUS_ISSUER_PATHWAY_LABELS[pathway]}</th>
                <td className="pharos-numeric">
                  {count}
                  {count === 0 ? <small>No reviewed issuer recorded on this pathway yet</small> : null}
                </td>
              </tr>
            );
          })}
        </RegimeHubTable>
      </HubSection>

      <HubSection
        id="implementation-watch"
        title={EFFECTIVE ? "Approvals, signals and unresolved reviews" : "Implementation signals and unresolved reviews"}
        description="Rows with an approval, issuer or regulator signal, plus reviews whose posture is still unresolved, grouped by issuer pathway. Disclosure findings read Published, Not found, or Not recorded; Not recorded is never a reviewed absence."
      >
        {DETAIL_ROWS.length > 0 ? (
          <RegimeHubTable caption="GENIUS signals by issuer pathway" headers={TABLE_HEADERS} tableId="compliance-genius-watch">
            {DETAIL_PATHWAYS.flatMap((pathway) => {
              const band = DETAIL_ROWS.filter((row) => row.issuerPathway === pathway);
              return [
                <HubBandRow key={`${pathway}-band`} label={GENIUS_ISSUER_PATHWAY_LABELS[pathway]} count={band.length} colSpan={TABLE_HEADERS.length} />,
                ...band.map((row) => <GeniusRow key={row.id} row={row} />),
              ];
            })}
          </RegimeHubTable>
        ) : (
          <p className="text-sm text-muted-foreground">No reviewed row records an approval, signal or unresolved review yet.</p>
        )}
      </HubSection>

      {POPULATED_STATUSES.filter((status) => NEUTRAL_STATUSES.has(status)).map((status) => {
        const rows = ALL_ROWS.filter((row) => row.status === status);
        const { label } = GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[status];
        return (
          <HubSection
            key={status}
            id={status}
            title={`${label} (${rows.length})`}
            description={
              status === "not-applicable"
                ? "Reviewed as outside the payment-stablecoin authorization posture, for example deposits, securities or non-payment tokens."
                : "A dated negative-evidence review found no qualifying public approval, application or registration source."
            }
          >
            <HubWorkbenchLink href={`/compliance/?regime=genius&status=${status}`} count={rows.length} />
          </HubSection>
        );
      })}

      <p className="text-sm leading-relaxed text-muted-foreground">
        Filter and search every row on the{" "}
        <Link href="/compliance/?regime=genius" className="pharos-prose-link">
          compliance workbench
        </Link>
        , compare the EU regime on the{" "}
        <Link href="/compliance/mica/" className="pharos-prose-link">
          MiCA tracker
        </Link>
        , or browse the{" "}
        <Link href="/stablecoins/usd/" className="pharos-prose-link">
          USD stablecoin hub
        </Link>
        .
      </p>
    </FeaturePageShell>
  );
}
