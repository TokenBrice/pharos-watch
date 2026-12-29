import { resolve } from "node:path";
import Link from "next/link";
import { IntentLink } from "@/components/intent-link";
import { TRACKED_STABLECOINS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { CLIENT_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { FROZEN_SNAPSHOTS_BY_ID } from "@shared/lib/stablecoins/frozen-snapshots";
import { BreadcrumbJsonLd } from "@/components/breadcrumb-json-ld";
import { CiteThisPage } from "@/components/cite-this-page";
import { JsonLdScript } from "@/components/json-ld-script";
import sitemapDates from "@/generated/sitemap-dates.json";
import { getStaticComparisonPagesForCoin } from "@/lib/compare-pages";
import { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { DEPEG_EVENT_ENTRIES, buildExploreDepegEventLinks } from "@/lib/depeg-event-page-data";
import { buildStablecoinDetailHistorySnapshot } from "@/lib/stablecoin-detail-history-snapshot";
import { DepegHistoryPreview } from "@/components/stablecoin-detail/depeg-history-preview";
import { hasRedundantName } from "@/lib/page-metadata";
import { buildStablecoinDetailMetadata } from "@/lib/stablecoin-profile-metadata";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { safeJsonLd } from "@/lib/json-ld";
import { getRelatedStablecoins } from "@/lib/related-stablecoins";
import StablecoinDetailClient from "./client";
import { ExploreNextSection } from "@/components/stablecoin-detail/explore-next-section";
import { PreLaunchDetail } from "@/components/upcoming/pre-launch-detail";
import aiSummaries from "@data/ai-summaries.json";
import failureScenarios from "@data/failure-scenarios.json";
import { getLogoSrc, logosById } from "@/lib/logos";
import {
  buildPreLaunchStablecoinJsonLd,
  buildStablecoinBreadcrumbItems,
  buildStablecoinDatasetJsonLd,
} from "@/lib/stablecoin-detail-json-ld";
import { buildStablecoinStaticMeta } from "@/lib/stablecoin-static-meta";
import {
  buildStablecoinFaqItems,
  renderStablecoinFaqAnswer,
  StablecoinDetailSeoContent,
  SameTickerNotice,
  StablecoinFirstFoldAnswer,
} from "@/components/stablecoin-detail/static-seo-content";
import { FaqSection } from "@/components/faq-section";
import { buildStablecoinDetailClientCoin } from "@/lib/stablecoin-detail-client-coin";
import { buildMechanismBackingView } from "@/lib/mechanism-backing";
import { buildMechanismCollateralizationView } from "@/lib/mechanism-collateralization";
import { buildMechanismReviewView } from "@/lib/mechanism-review";
import { buildTransferReviewView } from "@/lib/transfer-review";
import { projectOracleRiskClientSummary } from "@/lib/stablecoin-detail-oracle-client";
import type { BackingMetricsInput } from "@/components/stablecoin-detail/backing-metrics-card";
import { deriveLiquidationEngine } from "@/components/stablecoin-detail/mechanism-diagrams/mechanism-template";
import { readDetailSnapshot } from "@/lib/stablecoin-detail-snapshot-reader";
import { getSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { DataBootstrapScript } from "@/components/data-bootstrap-script";
import { projectFrozenSnapshotLiveSummary } from "@/lib/frozen-snapshot-live-summary";
import { getStablecoinDetailDataBootstrapJson } from "@/lib/data-bootstrap-script";
import { getCurrentRedemptionConfig } from "@/lib/redemption-review-currency";
import type { HeroPassportItemViewModel } from "@/lib/stablecoin-detail-passport";
import { resolveDirectEntityId, resolveIndexableIssuerEntities } from "@/lib/entities/server-resolve";
import {
  formatRedemptionRouteStatus,
  lacksVerifiedReserveReport,
  REDEMPTION_ACCESS_LABELS,
  REDEMPTION_ACCESS_PASSPORT_LABELS,
} from "@shared/lib/classification";
import type { StablecoinAiSummariesById } from "@shared/types/editorial";
import type { FailureScenariosById } from "@shared/types/failure-scenarios";
import { selectFailureScenario } from "@shared/lib/failure-scenarios";
import { projectFailureScenarioPreview } from "@/components/stablecoin-detail/failure-scenario/scenario-preview";
import type { DetailFailureScenario } from "./detail-risk-context-sections";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import { formatCoinDisplayLabel } from "@shared/lib/metadata-copy";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { buildStablecoinUrl } from "@shared/lib/urls";

const typedSummaries = aiSummaries as StablecoinAiSummariesById;
const typedFailureScenarios = failureScenarios as FailureScenariosById;
/**
 * Only the preview fields (thesis, summary premise, key figures, map stages
 * and pin/approval stamp) cross into the client tree for a published record;
 * stage explanations, defenders, exposure, falsifiers and sources stay on the
 * standalone dossier (`/learn/scenarios/<id>/`).
 */
function toDetailFailureScenario(selection: ReturnType<typeof selectFailureScenario>): DetailFailureScenario | null {
  if (!selection) return null;
  const { scenario } = selection;
  if (scenario.review.status !== "approved") return { scenario, isDraft: true };
  return projectFailureScenarioPreview(scenario);
}

/** Only a permanent event page may take a preview row's link. */
const PERMANENT_DEPEG_EVENT_SLUGS: ReadonlySet<string> = new Set(DEPEG_EVENT_ENTRIES.map((event) => event.slug));

function buildInitialRedeemability(id: string): HeroPassportItemViewModel | null {
  const config = getCurrentRedemptionConfig(id);
  if (!config) return null;
  const accessLabel = REDEMPTION_ACCESS_LABELS[config.accessModel];
  const routeStatus = config.routeStatus ?? (config.routeSuspension ? "suspended" : "open");
  const stopped = routeStatus === "suspended";
  const statusLabel = formatRedemptionRouteStatus(routeStatus);
  return {
    key: "redeemability",
    category: "Redeemability",
    routeStatus,
    value: stopped
      ? `${statusLabel.charAt(0).toUpperCase()}${statusLabel.slice(1)}`
      : REDEMPTION_ACCESS_PASSPORT_LABELS[config.accessModel],
    href: "#redemption",
    ...(stopped ? { valueClass: "text-state-warn" } : {}),
    ariaLabel: stopped
      ? `Redeemability: ${accessLabel} route ${statusLabel} - jump to redemption route`
      : `Redeemability: ${accessLabel} - jump to redemption route`,
  };
}

function StablecoinResearchContext({
  symbol,
  staticComparisonLinks,
}: {
  symbol: string;
  staticComparisonLinks: Array<{ href: string; shortTitle: string }>;
}) {
  const researchLinks = [
    { href: "/depeg/", label: "Depeg tracker" },
    { href: "/digest/", label: "Research digest" },
    { href: "/safety-scores/", label: "Safety Scores" },
    { href: "/liquidity/", label: "Liquidity monitor" },
    { href: "/flows/", label: "Mint and burn flows" },
  ];

  return (
    <nav aria-labelledby="stablecoin-research-context-title" className="pharos-card-shell px-4 py-3 sm:px-5">
      <h2 id="stablecoin-research-context-title" className="text-sm font-semibold tracking-tight text-foreground">
        Research context for {symbol}
      </h2>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-2 text-sm">
        {researchLinks.map((link) => (
          <li key={link.href}>
            <IntentLink
              href={link.href}
              className="pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline"
            >
              {link.label}
            </IntentLink>
          </li>
        ))}
        {staticComparisonLinks.map((link) => (
          <li key={link.href}>
            <IntentLink
              href={link.href}
              className="pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline"
            >
              {link.shortTitle}
            </IntentLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

const stablecoinRoute = createStaticSlugRoute({
  paramKey: "id",
  pages: TRACKED_STABLECOINS,
  pageBySlug: TRACKED_META_BY_ID,
  getSlug: (coin) => coin.id,
  metadata: (coin) => buildStablecoinDetailMetadata(coin),
  missingTitle: "Stablecoin Not Found",
  renderMissing: (id) => (
    <div className="space-y-4 py-12 text-center">
      <h1 className="text-3xl font-extrabold tracking-tighter">Stablecoin Not Found</h1>
      <p className="text-muted-foreground">No stablecoin found with ID &ldquo;{id}&rdquo;.</p>
      <Link
        href="/"
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        &larr; Back to Dashboard
      </Link>
    </div>
  ),
  render: renderStablecoinDetailPage,
});

export const generateStaticParams = stablecoinRoute.generateStaticParams;
export const generateMetadata = stablecoinRoute.generateMetadata;
export default stablecoinRoute.Page;

function renderStablecoinDetailPage(coin: StablecoinMeta, id: string) {

  const summary = typedSummaries[id] ?? null;
  const heading = hasRedundantName(coin) ? coin.name : `${coin.name} (${coin.symbol})`;
  const canonicalPath = buildStablecoinUrl(id);
  const frozenSnapshot = coin.status === "frozen" ? FROZEN_SNAPSHOTS_BY_ID.get(id) : undefined;
  const frozenDate = coin.status === "frozen" ? frozenSnapshot?.capturedAt.slice(0, 10) ?? coin.frozenAt : undefined;
  const listingReviewDate = !isActiveStablecoinMeta(coin) ? coin.listingStatusReview?.changedAt : undefined;
  const hasDatedGrade = isActiveStablecoinMeta(coin) && Boolean(getSnapshotSafetyAssessment(id));
  const citation = (
    <CiteThisPage
      title={formatCoinDisplayLabel(coin)}
      path={canonicalPath}
      date={hasDatedGrade
        ? PUBLIC_DATASET_CURRENT_DATE
        : frozenDate ?? listingReviewDate ?? summary?.updatedAt ?? (sitemapDates as Record<string, string>)[canonicalPath]}
      dateLabel={hasDatedGrade ? "Safety Score edition" : frozenSnapshot ? "Archive snapshot" : frozenDate ? "Frozen" : "Updated"}
      methodologyVersion={hasDatedGrade
        ? PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]._meta.methodologyLabel?.match(/safety-score (v[\d.]+)/)?.[1]
        : undefined}
      urn={formatPharosUrn("coin", id, frozenDate)}
    />
  );

  if (coin.status === "pre-launch") {
    const attestorEntityId =
      coin.proofOfReserves && !lacksVerifiedReserveReport(coin.proofOfReserves)
        ? resolveDirectEntityId("attestor", coin.proofOfReserves.provider, coin.id)
        : undefined;
    const issuerEntities = resolveIndexableIssuerEntities(coin.id);
    return (
      <>
        {/* The pre-launch dossier has no first-fold slot; a shared ticker is disambiguated before it. */}
        <StablecoinFirstFoldAnswer coin={coin} />
        <PreLaunchDetail
          coin={coin}
          logoSrc={getLogoSrc(logosById, coin.id)}
          summary={summary}
          attestorEntityId={attestorEntityId}
          issuerEntities={issuerEntities}
        />
        {citation}
        <BreadcrumbJsonLd items={buildStablecoinBreadcrumbItems(coin)} />
        <JsonLdScript json={safeJsonLd(buildPreLaunchStablecoinJsonLd(coin, { logoPath: getLogoSrc(logosById, coin.id) }))} />
      </>
    );
  }

  const staticComparisonPages = getStaticComparisonPagesForCoin(id);

  if (coin.status === "quarantined" || coin.status === "delisted") {
    const faqItems = buildStablecoinFaqItems(coin);
    // A delisted record offers only same-peg active peers, so the off-ramp never swaps currency.
    const activePeers = getRelatedStablecoins(coin, {
      candidates: coin.status === "quarantined"
        ? CLIENT_ACTIVE_STABLECOINS
        : CLIENT_ACTIVE_STABLECOINS.filter((candidate) => candidate.flags.pegCurrency === coin.flags.pegCurrency),
    });
    return (
      <>
        <div className="space-y-6">
          <StablecoinDetailSeoContent
            coin={coin}
            summary={summary}
            activePeers={activePeers}
            logos={logosById}
          />
          <FaqSection items={faqItems} title={`${coin.symbol} quick answers`} includeJsonLd renderAnswer={renderStablecoinFaqAnswer} />
          <StablecoinResearchContext
            symbol={coin.symbol}
            staticComparisonLinks={staticComparisonPages.map((page) => ({
              href: page.href,
              shortTitle: page.shortTitle,
            }))}
          />
          {citation}
        </div>
        <BreadcrumbJsonLd items={buildStablecoinBreadcrumbItems(coin)} />
        <JsonLdScript
          json={safeJsonLd(buildStablecoinDatasetJsonLd(coin, {
            dateModified: summary?.updatedAt,
            logoPath: getLogoSrc(logosById, coin.id),
          }))}
        />
      </>
    );
  }

  const related = getRelatedStablecoins(coin, { candidates: CLIENT_ACTIVE_STABLECOINS });
  const staticCoin = buildStablecoinStaticMeta(coin);
  const clientCoin = buildStablecoinDetailClientCoin(coin, { parentById: TRACKED_META_BY_ID });
  // The ID comes from the closed tracked-stablecoin registry above.
  const { snapshot: detailSnapshot } = readDetailSnapshot(
    resolve(process.cwd(), "data/generated/stablecoin-detail-snapshots", `${id}.json`),
  );
  // A wrapper's Mechanism flow draws its parent's design; whether that parent
  // has a liquidation engine needs the parent's server-only backing review.
  const variantParent = coin.variantOf ? TRACKED_META_BY_ID.get(coin.variantOf) : undefined;
  const parentMechanismBacking = variantParent ? buildMechanismBackingView(variantParent.id) : null;
  const parentLiquidationEngine = variantParent
    ? deriveLiquidationEngine(parentMechanismBacking, projectOracleRiskClientSummary(variantParent)?.role)
    : null;
  // A pure or savings pass-through wrapper runs no backing of its own: its
  // Backing KPI reads the parent's system ("via USDe"). Strategy vaults and
  // archetype overrides keep their own figures.
  const backingParent: NonNullable<BackingMetricsInput["parent"]> | null = variantParent
    && !coin.archetypeOverride
    && (coin.variantKind === "pure-wrapper" || coin.variantKind === "savings-passthrough")
    ? { symbol: variantParent.symbol, backing: parentMechanismBacking }
    : null;
  // Frozen coins never refresh provider detail, so their archived list row backs the hero
  // whenever the live detail row is unavailable.
  const archivedLiveSummary = frozenSnapshot ? projectFrozenSnapshotLiveSummary(frozenSnapshot) : null;
  const initialRedeemability = coin.status === "frozen" ? null : buildInitialRedeemability(id);
  // Only an approved, hash-bound, unexpired, unfalsified record publishes; a
  // local dev server also previews drafts, marked as such. The static export
  // is a production build, so it never ships a draft.
  const failureScenario = toDetailFailureScenario(selectFailureScenario(typedFailureScenarios, id, {
    allowDrafts: process.env.NODE_ENV === "development",
    now: new Date(),
  }));
  const structuredDataDateModified = summary?.updatedAt ?? coin.frozenAt;
  // C1: the retained ledger is read once per build; only the bounded rendered
  // projection crosses into the client tree, never the ledger itself.
  const depegHistorySnapshot = buildStablecoinDetailHistorySnapshot({
    coin,
    permanentPageSlugs: PERMANENT_DEPEG_EVENT_SLUGS,
  });
  const depegHistoryPreview = depegHistorySnapshot ? <DepegHistoryPreview snapshot={depegHistorySnapshot} /> : null;

  return (
    <>
      {coin.status !== "frozen" ? (
        <DataBootstrapScript targetId="pharos-detail-data-bootstrap" json={getStablecoinDetailDataBootstrapJson(id)} />
      ) : null}
      {/* No page-level Suspense: a boundary here made static export emit a
          throwaway skeleton into <main> and outline the entire dossier into a
          hidden streamed segment. Nothing below uses useSearchParams or
          suspense queries; lazy charts and modals own their own boundaries. */}
      <StablecoinDetailClient
        key={id}
        id={id}
        coin={clientCoin}
        summary={summary}
        heading={heading}
        staticCoin={staticCoin}
        logoSrc={getLogoSrc(logosById, coin.id)}
        staticEvidence={{
          mechanismBacking: buildMechanismBackingView(id),
          mechanismCollateralization: buildMechanismCollateralizationView(id),
          mechanismReview: buildMechanismReviewView(id),
          parentLiquidationEngine,
          backingParent,
          transferReview: buildTransferReviewView(id),
          failureScenario,
        }}
        depegHistoryPreview={depegHistoryPreview}
        sameTickerNotice={<SameTickerNotice coin={coin} />}
        firstFoldContent={<StablecoinFirstFoldAnswer coin={coin} includePeers={false} />}
        exploreNextContent={
          <ExploreNextSection
            coin={coin}
            related={related}
            staticComparisonPages={staticComparisonPages.map((page) => {
              const counterpart = page.left.id === coin.id ? page.right : page.left;
              return {
                href: page.href,
                shortTitle: page.shortTitle,
                leftId: page.left.id,
                rightId: page.right.id,
                counterpartId: counterpart.id,
                counterpartSymbol: counterpart.symbol,
                counterpartName: counterpart.name,
              };
            })}
            depegEvents={buildExploreDepegEventLinks(id, coin.symbol)}
            logos={logosById}
          />
        }
        // Zero volatile artifact provenance across the RSC boundary so unchanged snapshots emit identical HTML/RSC bytes.
        snapshot={detailSnapshot ? { ...detailSnapshot, generatedAt: 0 } : detailSnapshot}
        archivedLiveSummary={archivedLiveSummary}
        initialRedeemability={initialRedeemability}
      />
      {/* Outside the client dossier, so the static profile and the FAQ (with
          its FAQPage JSON-LD, once) are plain HTML for every crawler and
          survive the dossier's hydration. The FAQ renders visibly unfolded
          with individual collapsible questions (not double-folded behind an
          outer disclosure). The dossier already renders the AI summary and
          next actions, and the FAQ below repeats the answer-first questions,
          so neither repeats here. */}
      <div className="mt-6">
        <StablecoinDetailSeoContent coin={coin} summary={null} includeHeading={false} afterDossier />
        <FaqSection
          items={buildStablecoinFaqItems(coin)}
          title={`${coin.symbol} quick answers`}
          includeJsonLd
          renderAnswer={renderStablecoinFaqAnswer}
        />
        {citation}
      </div>
      <BreadcrumbJsonLd items={buildStablecoinBreadcrumbItems(coin)} />
      <JsonLdScript
        json={safeJsonLd(
            buildStablecoinDatasetJsonLd(coin, {
              dateModified: structuredDataDateModified,
              logoPath: getLogoSrc(logosById, coin.id),
            }),
          )}
      />
    </>
  );
}
