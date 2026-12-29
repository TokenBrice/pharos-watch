import Link from "next/link";
import { IntentLink } from "@/components/intent-link";
import { Fragment, type ReactNode } from "react";
import { ArrowRight, Bell, Code2, Rss } from "lucide-react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import {
  BACKING_LABELS,
  GOVERNANCE_LABELS,
  STABLECOIN_STATUS_LABELS,
  getProfilePegLabel,
  getProofOfReservesLabel,
  lacksVerifiedReserveReport,
} from "@shared/lib/classification";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getInfrastructureLabel } from "@shared/lib/infrastructure";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { StablecoinAiSummary } from "@shared/types/editorial";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  AI_SUMMARY_UNAVAILABLE_NOTICE,
  buildStaticAiSummaryClaimValues,
  hasAvailableAiSummaryClaims,
  resolveAiSummaryClaims,
} from "@shared/lib/ai-summary-claims";
import { buildAiDisclosureLine, formatAiSummaryDate } from "@/components/ai-summary/ai-disclosure";
import { formatCoinDisplayLabel } from "@shared/lib/metadata-copy";
import { buildStaticCompareHref } from "@/lib/compare-links";
import { buildContractDeploymentParts } from "@/lib/contract-deployment-summary";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { dateScore, formatFuzzyDate, isWithinPostLaunchRetentionWindow } from "@/lib/pre-launch";
import { STABLECOIN_HISTORICAL_CONTEXT } from "@/lib/stablecoin-detail-historical-context";
import { buildPegLandingUrl } from "@/lib/peg-landing";
import {
  buildBackingTaxonomyUrl,
  buildGovernanceTaxonomyUrl,
  buildInfrastructureTaxonomyUrl,
} from "@/lib/stablecoin-taxonomy-urls";
import { DETAIL_MODULE_TITLE_CLASS } from "@/components/stablecoin-detail/section-title-class";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getVariantAccessibleLabel, getVariantDisplay } from "@shared/lib/variant-display";
import { ListingStateBanner, type ActivePeerOfframp } from "@/components/stablecoin-detail/listing-state-banner";
import { getDisplayedVariantSiblings, getSameTickerStablecoins } from "@/lib/stablecoin-profile-peers";
import { SameTickerStablecoins } from "@/components/stablecoin-detail/same-ticker-stablecoins";
import {
  summarizeText,
  formatJurisdiction,
  describeReserveEvidence,
  buildFirstFoldSafetySummary,
  formatFaqQuestionSubject,
  formatSameTickerPeerLabel,
  buildAlertCommand,
  buildStablecoinFaqItems,
} from "@/lib/stablecoin-profile-copy";

export { buildStablecoinFaqItems };

interface StablecoinDetailSeoContentProps {
  coin: StablecoinMeta;
  includeHeading?: boolean;
  /** Rendered after the dossier: skip the blocks the dossier and the FAQ below already carry. */
  afterDossier?: boolean;
  summary?: StablecoinAiSummary | null;
  /** Active cohort peers surfaced as an off-ramp on quarantined profiles. */
  activePeers?: readonly ActivePeerOfframp[];
  logos?: Record<string, string>;
}

const LINK_PILL_CLASS =
  "pharos-focus-ring inline-flex min-h-9 items-center rounded-full border border-border/60 bg-background/60 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground";
const STATIC_PILL_CLASS =
  "inline-flex min-h-9 items-center rounded-full border border-border/60 bg-background/60 px-3 py-1 text-xs font-medium text-muted-foreground";
const ACTION_LINK_CLASS =
  "pharos-focus-ring inline-flex min-h-10 items-center gap-2 rounded-full border border-border/60 bg-background/70 px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:border-foreground/30 hover:bg-accent";

const FACT_LABEL_CLASS = "pharos-label";
const FACT_VALUE_CLASS = "mt-1 text-sm leading-relaxed text-foreground";
const ACTION_ICON_CLASS = "h-3.5 w-3.5 shrink-0 text-muted-foreground";
const INLINE_LINK_CLASS = "pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline";

function renderInlineList(items: readonly ReactNode[]): ReactNode {
  return items.map((item, index) => (
    <Fragment key={index}>
      {index > 0 ? (index === items.length - 1 ? (items.length === 2 ? " and " : ", and ") : ", ") : null}
      {item}
    </Fragment>
  ));
}

function ContractSummary({ coin }: { coin: StablecoinMeta }) {
  const { count, sample, chainNames, remaining: remainingCount, deploymentLabel } = buildContractDeploymentParts(
    coin.contracts,
  );

  const sampleChains = sample.map((contract, index) => {
    const meta = CHAIN_META[contract.chain];
    const label = chainNames[index];

    if (!meta) {
      return <span key={`${contract.chain}-${contract.address}`}>{label}</span>;
    }

    return (
      <Link
        key={`${contract.chain}-${contract.address}`}
        href={`/chains/${contract.chain}/`}
        className={INLINE_LINK_CLASS}
        aria-label={`View ${label} chain profile`}
      >
        {label}
      </Link>
    );
  });
  const remaining = remainingCount > 0 ? `, plus ${remainingCount} more` : "";

  return (
    <span>
      {count} {deploymentLabel} tracked across {renderInlineList(sampleChains)}
      {remaining}.
    </span>
  );
}

/**
 * The launch timeline a freshly promoted coin keeps from its pre-launch
 * dossier, oldest first, through its post-launch retention window. Rendered
 * only inside that window; sources link where the record carries one, and each
 * milestone keeps its reviewed description so caveats travel with the title.
 */
function PostLaunchTimeline({ milestones }: { milestones: NonNullable<StablecoinMeta["milestones"]> }) {
  const ordered = [...milestones].sort((left, right) => dateScore(left.date) - dateScore(right.date));
  return (
    <div className="pharos-inset px-3 py-3">
      <p className="pharos-label">Launch timeline</p>
      <ol className="mt-2 space-y-1.5 text-sm leading-relaxed text-foreground">
        {ordered.map((milestone) => (
          <li key={`${milestone.date}-${milestone.title}`}>
            <time dateTime={milestone.date} className="pharos-numeric text-xs text-muted-foreground">
              {formatFuzzyDate(milestone.date)}
            </time>
            <span aria-hidden="true" className="text-muted-foreground"> · </span>
            {milestone.sourceUrl ? (
              <a href={milestone.sourceUrl} rel="noopener noreferrer" className={INLINE_LINK_CLASS}>
                {milestone.title}
              </a>
            ) : (
              milestone.title
            )}
            {milestone.description ? (
              <span className="block text-xs text-muted-foreground">{milestone.description}</span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function VariantRelationshipSummary({ coin }: { coin: StablecoinMeta }) {
  if (!coin.variantOf || !coin.variantKind) return null;

  const parent = TRACKED_META_BY_ID.get(coin.variantOf);
  if (!parent) return null;

  const display = getVariantDisplay(coin.variantKind);
  const variantLabel = getVariantAccessibleLabel(coin.variantKind).toLowerCase();
  const siblings = getDisplayedVariantSiblings(coin);

  return (
    <div className="pharos-inset px-3 py-3">
      <p className="pharos-label">Variant relationship</p>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        {formatCoinDisplayLabel(coin)} is modeled as a {variantLabel} of{" "}
        <Link
          href={buildStablecoinUrl(parent.id)}
          className={INLINE_LINK_CLASS}
          aria-label={`View ${formatCoinDisplayLabel(parent)} parent asset`}
        >
          {formatCoinDisplayLabel(parent)}
        </Link>
        . Pharos treats parent stress, redemption, mint authority, and dependency context as relevant to this variant
        before interpreting its own live metrics.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <span
          className={`inline-flex min-h-8 items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${display.badgeClass}`}
        >
          {display.fullLabel}
        </span>
        {siblings.map((sibling) => (
          <Link
            key={sibling.id}
            href={buildStablecoinUrl(sibling.id)}
            className={LINK_PILL_CLASS}
            aria-label={`View related ${sibling.name} (${sibling.symbol}) variant`}
          >
            {sibling.name} ({sibling.symbol})
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Keep same-ticker disambiguation by the identity, independently of the safety answer. */
export function SameTickerNotice({ coin }: { coin: StablecoinMeta }) {
  const sameTicker = getSameTickerStablecoins(coin);
  if (sameTicker.length === 0) return null;
  const group = [coin, ...sameTicker];
  return (
    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
      Not to be confused with:{" "}
      {sameTicker.map((other, index) => (
        <Fragment key={other.id}>
          {index > 0 ? ", " : null}
          <Link href={buildStablecoinUrl(other.id)} className={INLINE_LINK_CLASS}>
            {formatSameTickerPeerLabel(other, group)}
          </Link>
          {/* An inactive record is never a silent substitute for a live profile. */}
          {isActiveStablecoinMeta(other) ? null : ` (${STABLECOIN_STATUS_LABELS[other.status ?? "active"].toLowerCase()})`}
        </Fragment>
      ))}
    </p>
  );
}

export function StablecoinFirstFoldAnswer({ coin, includePeers = true }: { coin: StablecoinMeta; includePeers?: boolean }) {
  const summary = buildFirstFoldSafetySummary(coin);
  const questionSubject = formatFaqQuestionSubject(coin);
  return (
    <>
      {includePeers ? <SameTickerNotice coin={coin} /> : null}
      {summary ? (
        <section aria-labelledby="stablecoin-first-fold-safety-title" className="mt-3">
          <h2 id="stablecoin-first-fold-safety-title" className="text-sm font-semibold text-foreground">
            Is {questionSubject} safe?
          </h2>
          <p className="mt-1 text-pretty text-sm leading-relaxed text-muted-foreground">{summary}</p>
        </section>
      ) : null}
    </>
  );
}

/** FAQ source links become anchors in HTML and plain labels in JSON-LD. */
export function renderStablecoinFaqAnswer(answer: string): ReactNode {
  const parts = answer.split(/\[([^\]]+)\]\((https:\/\/[^)\s]+|\/compliance\/)\)/);
  if (parts.length === 1) return answer;
  return parts.map((part, index) => {
    if (index % 3 === 2) return null;
    if (index % 3 === 0) return part;
    const href = parts[index + 1];
    return href.startsWith("/") ? (
      <IntentLink key={index} href={href} className={INLINE_LINK_CLASS}>{part}</IntentLink>
    ) : (
      <a key={index} href={href} target="_blank" rel="noopener noreferrer" className={INLINE_LINK_CLASS}>{part}</a>
    );
  });
}

/**
 * Never asserts an absence the live dossier contradicts: a coin without a
 * report but with live or reviewed reserve evidence says so and points at the
 * Reserves module; only a coin with none of the three reads "none listed".
 */
function ProofOfReservesValue({ coin, linkReserves }: { coin: StablecoinMeta; linkReserves: boolean }) {
  const proof = coin.proofOfReserves;

  if (!proof) {
    if (!coin.liveReservesConfig && !coin.reserves?.length) return <span>No proof-of-reserves report listed.</span>;
    return (
      <span>
        {`No attestation report listed; Pharos tracks ${describeReserveEvidence(coin)}`}
        {linkReserves ? (
          <>
            {" "}in{" "}
            <a href="#reserves" className={INLINE_LINK_CLASS}>
              Reserves
            </a>
          </>
        ) : null}
        .
      </span>
    );
  }

  const label = getProofOfReservesLabel(proof);
  if (lacksVerifiedReserveReport(proof)) return <span>{label}.</span>;
  const providerText = proof.provider ? `${label} by ${proof.provider}` : label;

  return (
    <span>
      {providerText}{" "}
      <a
        href={proof.url}
        target="_blank"
        rel="noopener noreferrer"
        className="pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline"
      >
        Reserve source
      </a>
    </span>
  );
}

export function StablecoinDetailSeoContent({
  coin,
  includeHeading = true,
  afterDossier = false,
  summary = null,
  activePeers,
  logos,
}: StablecoinDetailSeoContentProps) {
  const pegHref = buildPegLandingUrl(coin.flags.pegCurrency);
  const pegLabel = getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const active = isActiveStablecoinMeta(coin);
  const activeTokenizedFund = active && isTokenizedFundId(coin.id);
  const summaryUpdatedAt = summary?.updatedAt ? formatAiSummaryDate(summary.updatedAt) : null;
  // Live claims are withheld until the interactive dossier has their inputs.
  // Active tokenized funds and inactive records have no interactive Safety Score,
  // so omit a grade-claiming summary instead of promising one.
  const staticClaimValues = buildStaticAiSummaryClaimValues(coin);
  const summaryText = summary
    ? hasAvailableAiSummaryClaims(summary.text, summary.claimTokens, staticClaimValues)
      ? resolveAiSummaryClaims(summary.text, summary.claimTokens, staticClaimValues).text
      : active && !activeTokenizedFund
        ? AI_SUMMARY_UNAVAILABLE_NOTICE
        : null
    : null;
  const compareHref = buildStaticCompareHref([coin.id]);
  const alertCommand = buildAlertCommand(coin);
  const [identityAnswer, safetyAnswer] = buildStablecoinFaqItems(coin);
  const historicalContext = STABLECOIN_HISTORICAL_CONTEXT[coin.id];
  const jurisdiction = formatJurisdiction(coin);
  const hasContracts = (coin.contracts?.length ?? 0) > 0;
  // Profiles with a dossier list every address in its contract module.
  const primaryContract = afterDossier ? undefined : coin.contracts?.[0];
  // Pinned to the dataset edition, never the wall clock, so a build is reproducible.
  const retainedLaunchDate = isWithinPostLaunchRetentionWindow(coin, PUBLIC_DATASET_CURRENT_DATE) ? coin.launchDate : undefined;

  // Below the dossier the folded profile is one more module in the page's
  // run, so its title takes the module scale ("Explore next" above it), not
  // the pre-hydration card's section scale.
  const profileHeading = (
    <h2
      id="stablecoin-static-profile-title"
      className={afterDossier ? DETAIL_MODULE_TITLE_CLASS : "text-lg font-semibold tracking-tight text-foreground"}
    >
      About {coin.symbol}
    </h2>
  );
  // Facts the record actually carries; a missing field is omitted rather than
  // printed as "not specified".
  const profileBody = (
    <div className="space-y-4">
      <dl
        className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4"
        aria-label={activeTokenizedFund ? "Tokenized fund taxonomy" : "Stablecoin taxonomy"}
      >
        <div>
          <dt className={FACT_LABEL_CLASS}>Governance</dt>
          <dd className="mt-1">
            <IntentLink
              href={buildGovernanceTaxonomyUrl(coin.flags.governance)}
              className={LINK_PILL_CLASS}
              aria-label={`Browse ${governanceLabel} stablecoins`}
            >
              {governanceLabel}
            </IntentLink>
          </dd>
        </div>
        <div>
          <dt className={FACT_LABEL_CLASS}>Backing</dt>
          <dd className="mt-1">
            <IntentLink
              href={buildBackingTaxonomyUrl(coin.flags.backing)}
              className={LINK_PILL_CLASS}
              aria-label={`Browse ${backingLabel} stablecoins`}
            >
              {backingLabel}
            </IntentLink>
          </dd>
        </div>
        <div>
          <dt className={FACT_LABEL_CLASS}>{coin.flags.navToken ? "Denomination" : "Peg"}</dt>
          <dd className="mt-1">
            {pegHref ? (
              <IntentLink href={pegHref} className={LINK_PILL_CLASS} aria-label={`Browse ${pegLabel} stablecoins`}>
                {pegLabel}
              </IntentLink>
            ) : (
              <span className={STATIC_PILL_CLASS}>{pegLabel}</span>
            )}
          </dd>
        </div>
        {(coin.infrastructures ?? []).length > 0 ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Infrastructure</dt>
            <dd className="mt-1 flex flex-wrap gap-2">
              {(coin.infrastructures ?? []).map((infrastructure) => (
                <IntentLink
                  key={infrastructure}
                  href={buildInfrastructureTaxonomyUrl(infrastructure)}
                  className={LINK_PILL_CLASS}
                  aria-label={`Browse ${getInfrastructureLabel(infrastructure)} infrastructure stablecoins`}
                >
                  {getInfrastructureLabel(infrastructure)}
                </IntentLink>
              ))}
            </dd>
          </div>
        ) : null}
        {coin.collateral ? (
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>Collateral</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.collateral}</dd>
          </div>
        ) : null}
        {coin.pegMechanism ? (
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>{coin.flags.navToken ? "Accounting mechanism" : "Peg mechanism"}</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.pegMechanism}</dd>
          </div>
        ) : null}
        {jurisdiction ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Jurisdiction</dt>
            <dd className={FACT_VALUE_CLASS}>{jurisdiction}</dd>
          </div>
        ) : null}
        <div>
          <dt className={FACT_LABEL_CLASS}>Proof of reserves</dt>
          <dd className={FACT_VALUE_CLASS}>
            <ProofOfReservesValue coin={coin} linkReserves={afterDossier && active} />
          </dd>
        </div>
        {hasContracts ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Contracts</dt>
            <dd className={FACT_VALUE_CLASS}>
              <ContractSummary coin={coin} />
            </dd>
          </div>
        ) : null}
        {primaryContract ? (
          // Inactive records have no dossier contract module, so the primary
          // address is printed here in full, never truncated.
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>Primary contract</dt>
            <dd className={FACT_VALUE_CLASS}>
              {CHAIN_META[primaryContract.chain]?.name ?? primaryContract.chain}:{" "}
              <code className="break-all font-mono text-xs">{primaryContract.address}</code>
            </dd>
          </div>
        ) : null}
        {coin.identifiers?.isin ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>ISIN</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.identifiers.isin.join(", ")}</dd>
          </div>
        ) : null}
        {retainedLaunchDate ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Launched</dt>
            <dd className={FACT_VALUE_CLASS}>
              <time dateTime={retainedLaunchDate}>{formatFuzzyDate(retainedLaunchDate)}</time>
            </dd>
          </div>
        ) : null}
      </dl>

      {retainedLaunchDate && coin.milestones?.length ? <PostLaunchTimeline milestones={coin.milestones} /> : null}

      <VariantRelationshipSummary coin={coin} />

      <SameTickerStablecoins coin={coin} />

      {summary && summaryText ? (
        <div className="pharos-inset px-3 py-2.5">
          <p className="pharos-label">
            AI summary{summaryUpdatedAt ? ` / Updated ${summaryUpdatedAt}` : ""}
          </p>
          <p className="mt-1 text-sm leading-relaxed text-foreground">{summarizeText(summaryText, 520)}</p>
          {(() => {
            const disclosure = buildAiDisclosureLine(summary);
            return disclosure ? (
              <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">{disclosure}</p>
            ) : null;
          })()}
        </div>
      ) : null}

      <p className="border-t border-border/50 pt-3 text-xs leading-relaxed text-muted-foreground">
        From Pharos&apos;s reviewed {activeTokenizedFund ? "tokenized fund" : "coin"} profile.
        {active
          ? activeTokenizedFund
            ? afterDossier
              ? " Tokenized fund — not a stablecoin; not Safety-graded. Live price, supply, reserve, and liquidity data are in the dossier above"
              : " Tokenized fund — not a stablecoin; not Safety-graded. Live price, supply, reserve, and liquidity data load in the dossier on this page"
            : afterDossier
              ? " Live price, supply, reserve, liquidity and safety data are in the dossier above"
              : " Live price, supply, reserve, liquidity and safety data load in the dossier on this page"
          : " This inactive record is not part of current live monitoring"}
        {summaryText && summaryUpdatedAt ? `; the summary above was last updated ${summaryUpdatedAt}` : ""}.
      </p>
    </div>
  );

  return (
    <div className={afterDossier ? "mb-2 space-y-4" : "mb-6 space-y-4"}>
      {includeHeading && (coin.status === "delisted" || coin.status === "quarantined") ? (
        // Inactive records have no dossier hero, so this is their visible page title.
        <>
          <h1 className="pharos-page-title break-words text-xl leading-tight tracking-normal sm:text-2xl">
            {formatCoinDisplayLabel(coin)}
          </h1>
          {/* No dossier carries the first fold here, so the shared-ticker bar sits under the title. */}
          <StablecoinFirstFoldAnswer coin={coin} />
        </>
      ) : includeHeading ? (
        <h1 className="sr-only">
          {coin.status === "frozen"
            ? `${coin.name} (${coin.symbol}) frozen stablecoin archive`
            : activeTokenizedFund
                  ? `${coin.name} (${coin.symbol}) tokenized fund profile`
                  : `${coin.name} (${coin.symbol}) stablecoin analytics`}
        </h1>
      ) : null}

      <ListingStateBanner coin={coin} activePeers={activePeers} logos={logos} />

      {afterDossier ? null : (
      <section aria-labelledby="stablecoin-identity-answer-title" className="pharos-card-shell px-4 py-4 sm:px-5">
        <p className="pharos-label mb-2">Answer first</p>
        <h2 id="stablecoin-identity-answer-title" className="text-lg font-semibold tracking-tight text-foreground">
          {identityAnswer.question}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{identityAnswer.answer}</p>
        <div className="mt-4 border-t border-border/50 pt-4">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">{safetyAnswer.question}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{safetyAnswer.answer}</p>
        </div>
        {historicalContext ? (
          <div className="mt-4 border-t border-border/50 pt-4">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">{historicalContext.profileHeading}</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{historicalContext.faq.answer}</p>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm">
              {historicalContext.references.map((reference) => (
                <IntentLink key={reference.url} href={reference.url} className={INLINE_LINK_CLASS}>
                  {reference.label}
                </IntentLink>
              ))}
            </div>
          </div>
        ) : null}
      </section>
      )}

      {afterDossier ? (
        // Below the dossier the profile repeats what the modules show live, so
        // it folds closed; the facts stay in the server HTML for crawlers.
        <section aria-labelledby="stablecoin-static-profile-title" className="border-t border-border/50 pt-4">
          <DisclosurePanel
            variant="plain"
            summaryClassName="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg py-1 text-foreground sm:min-h-9"
            chevronClassName="h-4 w-4"
            contentClassName="mt-3"
            summary={
              <>
                {profileHeading}
                <span className="hidden text-sm font-normal text-muted-foreground sm:inline">
                  Classification, backing and deployments
                </span>
              </>
            }
          >
            {profileBody}
          </DisclosurePanel>
        </section>
      ) : (
        <section aria-labelledby="stablecoin-static-profile-title" className="pharos-card-shell overflow-hidden px-4 py-4 sm:px-5">
          {profileHeading}
          <div className="mt-3">{profileBody}</div>
          <div className="mt-4 border-t border-border/50 pt-4">
            <div className="pharos-inset px-3 py-3">
              <p className="pharos-label">Next actions</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <IntentLink href="/stablecoins/" className={ACTION_LINK_CLASS}>
                  <ArrowRight aria-hidden="true" className={ACTION_ICON_CLASS} />
                  All tracked stablecoins
                </IntentLink>
                {isActiveStablecoinMeta(coin) ? (
                  <IntentLink href={compareHref} className={ACTION_LINK_CLASS}>
                    <ArrowRight aria-hidden="true" className={ACTION_ICON_CLASS} />
                    Compare {coin.symbol}
                  </IntentLink>
                ) : null}
                {active && alertCommand ? (
                  <IntentLink href="/pharoswatchbot/#getting-started" className={ACTION_LINK_CLASS}>
                    <Bell aria-hidden="true" className={ACTION_ICON_CLASS} />
                    Telegram alerts
                  </IntentLink>
                ) : null}
                <a href="/feed/digest.xml" className={ACTION_LINK_CLASS}>
                  <Rss aria-hidden="true" className={ACTION_ICON_CLASS} />
                  Digest RSS
                </a>
                <IntentLink href="/api/" className={ACTION_LINK_CLASS}>
                  <Code2 aria-hidden="true" className={ACTION_ICON_CLASS} />
                  API access
                </IntentLink>
              </div>
              {active ? (
                alertCommand ? (
                  <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                    Alert command:{" "}
                    <code className="rounded-sm bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-foreground">
                      {alertCommand}
                    </code>
                  </p>
                ) : null
              ) : (
                <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                  This record preserves static and historical context; live actions are available only for active assets.
                </p>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
