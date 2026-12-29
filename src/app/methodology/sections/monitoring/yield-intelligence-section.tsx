import Link from "next/link";
import {
  YIELD_METHODOLOGY_CHANGELOG_PATH,
  YIELD_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/yield.generated";
import {
  METHODOLOGY_LINK_CLASS,
  MethodologyDetails,
  MethodologyFacts,
  MethodologyFormula,
  MethodologyPreconditions,
  MethodologySectionShell,
  ResponsiveMethodologyPipeline,
  type ResponsiveMethodologyPipelineProps,
  WorkedExample,
} from "../../methodology-shared";
import { MORPHO_NET_YIELD_DESCRIPTION, YIELD_POOL_DELIVERY_PARAGRAPH, YIELD_REVIEWED_HOLD_DESCRIPTION, YIELD_SECTION_CONTENT } from "@/lib/methodology-content";
import { YieldMethodologyRelatedLinks, YieldNavTokenMechanismLinks } from "./yield-mechanism-links";
import { METHODOLOGY_SECTION_ACCENT_CLASSES } from "@shared/lib/classification";
import {
  PYS_APY_SANITY_MAX, PYS_BENCHMARK_SPREAD_WEIGHT, PYS_MAX_SOURCE_RISK_PENALTY,
  PYS_RISK_PENALTY_EXPONENT, PYS_RISK_PENALTY_FLOOR, PYS_SUSTAINABILITY_FLOOR,
} from "@shared/lib/yield-scoring";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";

const YIELD_PUBLISH_HOURS = CRON_SCHEDULE_CADENCES.hourlyYieldSync.intervalSec / 3600;
const YIELD_SUPPLEMENTAL_HOURS = CRON_SCHEDULE_CADENCES.fourHourlyYieldSupplemental.intervalSec / 3600;
const EFFECTIVE_YIELD_LABEL = `APY + ${PYS_BENCHMARK_SPREAD_WEIGHT * 100}% spread, USD-rebased hurdle`;

const YIELD_OVERVIEW_PARAGRAPH =
  `Pharos tracks native stablecoin yield plus reviewed lending and structured opportunities, then computes a risk-adjusted ranking through the Pharos Yield Score (PYS). Core rankings publish every ${YIELD_PUBLISH_HOURS} hours; slower supplemental families refresh every ${YIELD_SUPPLEMENTAL_HOURS} hours. Source resolution is identity-first and confidence-weighted, preserves valid alternatives, and keeps quarantined or pre-launch coverage visible without admitting it to the live leaderboard. Published external opportunities must pass source-quality, size, measured venue-TVL, benchmark-freshness, and exposure-identity gates. Opportunity-level risk can affect PYS for that market, but it never rewrites the underlying stablecoin's Safety Score. The typed adapter, allowlist, exact-pool, source-risk, and lifecycle registries own the changing venue and asset inventories.`;

const YIELD_PIPELINE = {
  desktop: {
    wrapperClassName: "hidden md:flex items-stretch gap-3",
    arrow: { className: "flex items-center text-muted-foreground", symbol: "→", ariaHidden: true },
    stages: [
      { wrapperClassName: "flex flex-col gap-2 flex-1", cards: [
          { className: "flex-1", title: "Tier 1", subtitle: "Direct on-chain reads" },
          { className: "flex-1", title: "Tier 2", subtitle: "Curated pools + protocol APIs" },
          { className: "flex-1", title: "Tier 3 / 4", subtitle: "Price- or rate-derived fallback" },
        ] },
      { cards: [{ className: "w-32 flex shrink-0 flex-col justify-center", title: "Effective Yield", subtitle: EFFECTIVE_YIELD_LABEL }] },
      { wrapperClassName: "flex flex-col gap-2 flex-1", cards: [
          { className: "flex-1", title: "Row utility", subtitle: "Effective yield ÷ source risk" },
          { className: "flex-1", title: "Yield efficiency", subtitle: "Row utility ÷ curved safety penalty" },
          { className: "flex-1", title: "Sustainability", subtitle: "penalizes high variance" },
        ] },
      { cards: [{ className: "w-32 flex shrink-0 flex-col justify-center", emphasis: "output", title: "PYS Score", subtitle: "0–100" }] },
    ],
  },
  mobile: {
    wrapperClassName: "flex flex-col items-center gap-3 md:hidden",
    arrow: { className: "text-muted-foreground", symbol: "↓", ariaHidden: true },
    stages: [
      { wrapperClassName: "grid grid-cols-3 gap-2 w-full", cards: [
          { title: "Tier 1", titleClassName: "text-xs text-foreground font-medium", subtitle: "On-chain reads", subtitleClassName: "text-xs text-muted-foreground" },
          { title: "Tier 2", titleClassName: "text-xs text-foreground font-medium", subtitle: "Curated venues", subtitleClassName: "text-xs text-muted-foreground" },
          { title: "Tier 3 / 4", titleClassName: "text-xs text-foreground font-medium", subtitle: "Fallbacks", subtitleClassName: "text-xs text-muted-foreground" },
        ] },
      { cards: [{ className: "w-full", title: "Effective Yield", subtitle: EFFECTIVE_YIELD_LABEL }] },
      { wrapperClassName: "grid grid-cols-3 gap-2 w-full", cards: [
          { title: "Row utility", titleClassName: "text-xs text-foreground font-medium", subtitle: "yield ÷ source risk", subtitleClassName: "text-xs text-muted-foreground" },
          { title: "Efficiency", titleClassName: "text-xs text-foreground font-medium", subtitle: "utility ÷ safety", subtitleClassName: "text-xs text-muted-foreground" },
          { title: "Sustainability", titleClassName: "text-xs text-foreground font-medium", subtitle: "penalizes variance", subtitleClassName: "text-xs text-muted-foreground" },
        ] },
      { cards: [{ className: "w-full", emphasis: "output", title: "PYS Score", subtitle: "0–100" }] },
    ],
  },
} satisfies ResponsiveMethodologyPipelineProps;

export function YieldIntelligenceMethodologySection() {
  return (
          <MethodologySectionShell
            id={YIELD_SECTION_CONTENT.id}
            title={YIELD_SECTION_CONTENT.title}
            versionBadge={{ label: YIELD_METHODOLOGY_VERSION_LABEL }}
            changelogPath={YIELD_METHODOLOGY_CHANGELOG_PATH}
            liveHref="/yield/"
            liveLabel="Yield Intelligence"
            docsPath="/docs/yield-intelligence/"
            versionNote="Version increments when APY source resolution, source arbitration, history semantics, PYS scoring logic, or eligibility rules for discovered yield sources change."
            changelogClassName={METHODOLOGY_SECTION_ACCENT_CLASSES.yieldIntelligence.changelogHover}
          >
              <p>{YIELD_OVERVIEW_PARAGRAPH}</p>
              <p>{MORPHO_NET_YIELD_DESCRIPTION}</p>
              <p>
                Source-family and benchmark freshness are eligibility rules applied before confidence arbitration.
                Expired evidence remains visible as NR context, but it cannot carry an exact current PYS. Every benchmark
                used by a published row is evaluated independently so a healthy USD lane cannot mask a stale local-currency
                benchmark.
              </p>
              <p>{YIELD_POOL_DELIVERY_PARAGRAPH}</p>
              <p>
                A deposit-address match alone does not establish wrapper receipt ownership: the receipt symbol must
                match too, PT/LP markets cannot borrow the wrapper label, and contradictory underlying addresses
                fail closed. Royco needs critical market, venue-review and measured-size evidence to publish a
                tranche score, and cannot turn an unrated underlying asset into a rated one. Missing critical
                evidence leaves observed APY visible with NR and no PYS.
              </p>
              <p>
                Valid negative holder returns stay measured, including losing constituents in a TVL-weighted group.
                Midas annualization uses oracle observation intervals rather than publication delays; Zephyr counts
                each hourly source observation once across publication and backfill. Unknown legacy clocks cannot
                manufacture history, and Hashnote reports beyond the five-minute future-skew allowance are excluded.
                Benchmark fallback selection is separate from feed health and never renews an old observation.
              </p>
              <YieldMethodologyRelatedLinks />
              <MethodologyFacts
                facts={[
                  { label: "Update cadence", value: `${YIELD_PUBLISH_HOURS}h publish / ${YIELD_SUPPLEMENTAL_HOURS}h supplemental` },
                  { label: "APY priority", value: "Confidence-weighted across deterministic, curated, and fallback sources" },
                  { label: "Output", value: "PYS (0-100)" },
                ]}
              />
              <MethodologyPreconditions
                facts={[
                    {
                      label: "Minimum data",
                      value:
                        "Need one resolved APY source; deterministic exchange-rate rows can publish from current state, but need prior source-specific history for a nonzero exchange-rate-derived APY",
                    },
                    {
                      label: "Required sources",
                      value:
                        "Direct on-chain reads, curated DeFiLlama pools, curated protocol-native APIs, rate-derived benchmark inputs, or 7-45d price history",
                    },
                    {
                      label: "Failure behavior",
                      value:
                        "No resolved source means no published yield row. Non-positive APY or effective yield, unavailable consistency, invalid score inputs, stale source evidence, unknown freshness with no eligible delivery clock, stale benchmarks, and missing critical opportunity evidence publish PYS NR with a reason. Fresh rows using the conservative 40 / NR safety fallback may retain an estimated PYS. Missing source-risk penalty resolves to neutral 1.",
                    },
                ]}
              />
              <div className="space-y-2">
                <h3 className="text-foreground font-medium">Adapter manifest</h3>
                <p>
                  The adapter manifest is the canonical machine-readable source list for every yield-bearing
                  asset Pharos tracks. It enumerates the deterministic on-chain readers, curated DeFiLlama
                  pools, protocol-API venues, rate-derived benchmark fallbacks, price-derived NAV
                  fallbacks, auto-discovery lending overrides, and intentional coverage gaps that feed the
                  ranking pipeline, along with each entry&apos;s lifecycle (<code>active</code>, <code>quarantined</code>,{" "}
                  <code>intentional-gap</code>, <code>experimental</code>). The manifest is published at{" "}
                  <Link
                    href="/api/reference/#get-api-yield-adapter-manifest"
                    className={METHODOLOGY_LINK_CLASS}
                  >
                    <code>/api/yield-adapter-manifest</code>
                  </Link>
                  {" "}with a 5-minute cache, stamped with the current methodology version on every entry.
                </p>
              </div>
              <WorkedExample summary="Worked example (verified against computePYS)">
                <p className="pharos-numeric">Inputs: apy30d=8.4, benchmarkRate=4.25, usdBenchmarkRate=4.25, safetyScore=72, sourceRisk.sourceRiskPenalty=1.2, apyVarianceScore=0.18, scalingFactor=8</p>
                <p className="pharos-numeric">
                  benchmarkSpread=8.4-4.25=4.15; hurdleRebase=4.25-4.25=0; effectiveYield=max(0,8.4+0.25*4.15+0)=9.44; riskPenalty=max(0.5,(101-72)/20)=1.45;
                  sourceRiskPenalty=1.2; rowUtility=9.44/1.2=7.87; adjustedPenalty=1.45^1.75=1.92; yieldEfficiency=7.87/1.92=4.10; sustainability=1-0.18=0.82
                </p>
                <p className="pharos-numeric">PYS=clamp(round(4.10*0.82*8),0,100)=27</p>
                <p>
                  Result: <span className="text-foreground">PYS 27</span>. A TRY row with the same +4.15 spread over a 36.86% TLREF
                  hurdle would carry hurdleRebase=4.25-36.86=-32.61 and score the same 27, not the 100 its 41% nominal APY would imply.
                </p>
              </WorkedExample>
              <MethodologyDetails summary="Technical details: APY source resolution, confidence arbitration, PYS formula, NAV handling, and limits">
                <ResponsiveMethodologyPipeline {...YIELD_PIPELINE} />
                {/* APY Resolution tiers */}
                <div className="space-y-2">
                  <h3 className="text-foreground font-medium">APY Resolution and Source Arbitration</h3>
                  <ul className="list-disc list-inside space-y-1">
                    <li>
                      <span className="text-foreground">Tier 1 &mdash; Direct on-chain reads</span>: reads protocol state
                      directly, either as an exchange-rate delta (e.g.&nbsp;sUSDe), a conservative reward-only estimator
                      (e.g.&nbsp;LUSD B.Protocol Stability Pool, LQTY only), a multi-branch interest-only estimator
                      (e.g.&nbsp;Base Dollar Liquity V2 Stability Pools), or scrvUSD&apos;s Yearn V3 profit-unlock current-rate reader.
                      XGLD&apos;s reviewed exchange-rate provider measures XAUt per XGLD, separating gold-denominated
                      NAV changes from gold&apos;s USD price. This is issuer-administered NAV, not reconciled strategy
                      profit; it supplies no measured TVL and still needs a valid historical comparison anchor.
                      Initial and re-anchor observations remain durable history anchors, including protocol NAV
                      readers, but enter no current yield row, ranking, alternative or rolling sample until a return
                      is measured. They never publish synthetic zero APY; genuine zero and negative returns remain.
                    </li>
                    <li>
                      <span className="text-foreground">Tier 2 &mdash; DeFiLlama pools</span>: matches the coin to a
                      DeFiLlama yield pool via static mapping, chain-scoped wrapper rules, and address-first fallback
                      matching, while explicitly preserving wrapper pools that upstream marks as non-stablecoin when they
                      are configured as relevant yield sources, allowing exact-pool curated overrides for assets such as
                      XAUT and Frankencoin Savings for ZCHF, and TVL-weighting exact pool groups when one tracked asset maps
                      to chain-isolated wrapper vaults. Supplied contradictory addresses fail closed, missing native pins
                      cannot borrow a generic venue&apos;s APY, and ambiguous same-chain receipts require curated pool identity.
                      A curated pool whose reward is an eligibility-gated campaign that a general depositor cannot claim
                      publishes its base APY only
                    </li>
                    <li>
                      <span className="text-foreground">Tier 2.5 &mdash; Protocol-native venues</span>: ingests curated
                      protocol-owned APIs and protocol-specific on-chain venue readers when the canonical savings path is
                      not representable as a reliable DeFiLlama pool; these rows stay in the curated tier rather than
                      inheriting Tier 1 deterministic precedence reserved for native wrapper readers. Royco Dawn senior
                      and junior tranches publish here as <code>structured-tranche</code>{" "}
                      rows keyed by <code>royco-dawn:&lt;chainId&gt;:&lt;marketId&gt;:&lt;side&gt;</code>{" "}
                      (the former Midas mMEV NAV-oracle row retired when mMEV was delisted under listing policy 2.0)
                    </li>
                    <li>
                      <span className="text-foreground">Tier 3 &mdash; Price-derived</span>: derives APY from 7-45 day
                      USD price appreciation only for explicitly catalogued NAV-appreciation or lending-vault mechanisms
                      with an actual USD return reference and no intentional holder-return gap. Unreviewed
                      variable-peg assets are never implicitly USD-return eligible (the former FPI and ISC exceptions
                      retired when FPI froze and ISC was delisted). XGLD has no USD-price fallback:
                      gold&apos;s USD appreciation is not its XAUt return. USD drift also cannot measure distributed
                      rewards or rebasing yield
                    </li>
                    <li>
                      <span className="text-foreground">Tier 4 &mdash; Rate-derived</span>: for dividend-distributing and
                      Treasury-tracking tokens, derives APY from the selected benchmark registry entry net of known fee
                      spreads, using USD by default, product-specific EFFR where configured, 3-month compounded €STR for EUR pegs, 3-month compounded SARON
                      for Swiss-franc pegs, the CBR key rate for RUB pegs, and BIST TLREF for TRY pegs. Product-input
                      freshness is checked independently of the PYS comparison hurdle: fresh EFFR cannot refresh a stale
                      T-bill product input, and a hardcoded fallback cannot produce a product APY candidate.
                      Non-USD products independently require the USD normalization reference.
                      These dependencies are assessed consistently at publication and on API reads
                    </li>
                  </ul>
                  <p>
                    Weighted pool groups use one complete TVL universe for total, base, and reward APY. A missing reward
                    is zero only when that pool&apos;s base already covers its total; otherwise an unresolved component
                    stays unavailable without discarding the measured total. Rewards from a small pool are never
                    attributed to the entire group.
                  </p>
                  <p>
                    Deterministic and curated paths can all contribute rows, then a confidence-weighted arbitration layer
                    chooses the best row. Divergent discovered or fallback sources can be demoted or rejected when an
                    eligible canonical source disagrees materially; rejected evidence cannot veto a fresh source.
                    Protocol-native lending venues do not outrank native wrapper yields merely by querying on-chain state.
                    Evidence quality precedes confidence; fixed-yield alternatives are demoted before those comparisons.
                    A non-rejected curated explicit pool takes precedence over auto-discovered candidates of the same asset
                    and yield type, including an incumbent; discovery remains available as an alternative.
                    Within a tied tier, risk-adjusted utility is compared when either source has an operator-provided
                    penalty, otherwise APY and TVL break ties. Resolv / USR-linked lending-opportunity venues
                    are excluded from publication entirely. Published <code>lending-opportunity</code>,{" "}
                    <code>fixed-yield</code>, and <code>structured-tranche</code> rows must also pass a final
                    resolve-stage measured venue-TVL gate after tracked, explicit, auto-discovered, supplemental, and
                    linked-variant candidates are assembled. <code>sourceTvlUsd</code> must clear the higher of the
                    chain floor or 0.1% of current tracked supply; null or non-finite TVL fails closed, and
                    structured-tranche floors augment Royco&apos;s bespoke market/vault floors. The supply-relative floor
                    applies to every peg currency, including GOLD/SILVER, because tracked supply is USD-denominated.
                    Discovery needs a valid supply publication no more than 30 minutes old to apply that floor.
                    Holder-versus-deposit typing is assigned before this gate. Curated receipt sources retain holder yield;
                    auto-discovered pools remain lending opportunities because symbol and deployment matches do not
                    establish receipt ownership. A base-symbol fallback that resolves to an authored lending venue is
                    skipped: a deposit market is neither the coin&apos;s own yield nor a venue opportunity until lending
                    discovery admits it under its own rules. An issuer&apos;s own pool in such a project must be pinned,
                    and a skipped pool does not suppress the coin&apos;s price-derived fallback. A parent-token projection
                    is a deposit opportunity, not passive yield on plain holdings.
                    An underlying-address match alone identifies the deposit asset, not ownership of a differently named
                    receipt: native fallback also requires the tracked instrument&apos;s exact symbol, so Royco&apos;s
                    senior tranche is not promoted into apyUSD holder yield. ZCHF&apos;s Frankencoin Savings row likewise
                    requires a savings deposit; the curated Ethereum venue wins over auto-discovered Gnosis, which stays
                    an alternative. Third-party opportunities stay with the asset that owns the venue, and explicit
                    lending overrides publish only for active assets.
                  </p>
                  <p>
                    Yield-bearing coverage is now explicitly inventoried per asset. If no reliable runtime source exists,
                    the asset is marked as an intentional gap with a machine-readable reason and review date in the
                    adapter manifest rather than silently disappearing from audit coverage (former gaps for delisted
                    assets such as HedgeCore sUSD retired when those assets left the active catalog).
                  </p>
                  <p>
                    Royco Dawn tranche rows are opportunity rows, not stablecoin registry additions. Senior rows are capped
                    at or below the underlying Safety Score; junior rows receive first-loss, utilization, coverage,
                    market-status, drawdown, TVL, withdrawal, explicit access, and venue-posture penalties. These tranche scores are
                    used by PYS for the opportunity row only.
                  </p>
                  <p>
                    Deterministic rows keep their own source identity (<code>onchain:&lt;stablecoinId&gt;</code>) rather than sharing
                    a pool UUID with curated sources, so source-aware history and previous-rate lookups stay isolated when
                    both paths coexist. Linked variants and protocol-specific on-chain rows also preserve their exact modern
                    keys; only pre-source-key history and the named LUSD legacy alias normalize to a parent deterministic key.
                  </p>
                  <p>
                    Trailing APY metrics are computed from source-specific history rather than a mixed coin-level series, so
                    source switches no longer contaminate the displayed 7d/30d averages. For a source read from an on-chain
                    exchange rate with at least seven days of rate history, the 7-day and 30-day APYs are the annualized
                    change of that share price over the window, not an average of samples. They are the return a holder
                    earned, and they are negative when the share price fell. A vault that settles once a month needs a
                    source that spans whole settlements; without one it shows no current APY.
                  </p>
                  <p>
                    When the coin itself earns the yield, its TVL is the coin&apos;s full published supply on all chains.
                    It is blank when that supply is unavailable, and rates inferred from the coin&apos;s price show none.
                    For a lending market, stability pool or other deposit, TVL is what the venue holds: a vault&apos;s own
                    assets at their observed USD price, or a curated pool&apos;s size when that read is unavailable. The yBOLD rate is the 7-day return
                    of staked yBOLD (ysyBOLD), and its score uses Yearn&apos;s 30-day return; unstaked yBOLD earns 0%.
                  </p>
                  <p>{YIELD_REVIEWED_HOLD_DESCRIPTION}</p>
                  <p>
                    Read-time <code>data-stale</code> warnings are also
                    cadence-aware: core families attach only after three missed <code>sync-yield-data</code>{" "}
                    intervals (about {3 * YIELD_PUBLISH_HOURS} hours at the current publisher), while <code>price-derived</code>{" "}
                    rows wait 30 hours because they are backed by daily <code>supply_history</code>{" "}
                    snapshots and <code>rate-derived</code> rows wait 36 hours
                    for the daily benchmark producer. Each source class also emits a midpoint <code>aging</code>{" "}
                    warning (27h price-derived, 30h rate-derived) once an observation misses its refresh slot but has not
                    reached the stale bound. The JLTXX row ages after 84 hours and expires after six days. Ordinary exchange-rate anchors expire after 14 days; price-derived and
                    slow NAV anchors remain valid through their configured 45-day comparison window.
                  </p>
                  <p>
                    Freshness eligibility is applied before confidence arbitration. A stale deterministic candidate cannot
                    beat a fresh curated candidate, and every benchmark used by a published row is evaluated independently.
                    Retained market benchmarks can remain score-bearing but degraded within their freshness bounds;
                    expired source or benchmark evidence is NR. Missing critical venue, market-size, or tranche evidence
                    also withholds PYS without hiding an otherwise eligible opportunity.
                  </p>
                  <p>
                    Calculation mode and evidence class are separate. Exchange-rate math can be deterministic while the
                    product estimate remains a modeled proxy; fresh direct first-party, on-chain, and curated observations
                    therefore outrank a modeled proxy on evidence quality. Rankings label evidence as rated, estimated,
                    partial, or NR. Missing critical freshness or Safety evidence cannot produce an exact PYS.
                  </p>
                </div>
                {/* PYS formula */}
                <div className="space-y-2">
                  <h3 className="text-foreground font-medium">Pharos Yield Score (PYS)</h3>
                  <MethodologyFormula>
                    benchmarkSpread = apy30d &minus; benchmarkRate
                    <br />
                    hurdleRebase = usdBenchmarkRate &minus; benchmarkRate (0 for USD-currency rows or missing rates)
                    <br />
                    effectiveYield = max(0, apy30d + benchmarkSpread &times; {PYS_BENCHMARK_SPREAD_WEIGHT} + hurdleRebase)
                    <br />
                    sourceRiskPenalty = deriveOrResolve(sourceRisk, neutral=1, max={PYS_MAX_SOURCE_RISK_PENALTY})
                    <br />
                    rowUtility = effectiveYield / sourceRiskPenalty
                    <br />
                    riskPenalty = max({PYS_RISK_PENALTY_FLOOR}, (101 &minus; safetyScore) / 20)
                    <br />
                    yieldEfficiency = rowUtility / (riskPenalty ^ {PYS_RISK_PENALTY_EXPONENT})
                    <br />
                    sustainability = max({PYS_SUSTAINABILITY_FLOOR}, 1.0 &minus; apyVarianceScore)
                    <br />
                    PYS = clamp(round(yieldEfficiency &times; sustainability &times; scalingFactor), 0, 100)
                  </MethodologyFormula>
                  <p>
                    APY above the {PYS_APY_SANITY_MAX}% scoring envelope or non-finite effective yield is unavailable, not a zero score.
                    Every withheld score carries an NR reason; a valid score that rounds to zero remains a measured 0.
                  </p>
                  <ul className="list-disc list-inside space-y-1">
                    <li>
                      <span className="text-foreground">Effective yield</span> keeps raw APY as the anchor and adds {PYS_BENCHMARK_SPREAD_WEIGHT * 100}%
                      of the row&apos;s benchmark spread, then swaps the local hurdle for the USD risk-free rate (v8.43). A
                      peg that only pays its own central-bank rate scores like a USD row holding the T-bill rate, and equal
                      benchmark-relative excess scores equally in every currency. This is the covered-interest-parity
                      reading of excess yield: it assumes a frictionless hedge and ignores FX basis. The rebase term is
                      zero for USD-currency rows, including EFFR comparisons, or when either required rate is unavailable
                    </li>
                    <li>
                      <span className="text-foreground">Source-risk penalty</span> uses nested source-risk evidence from
                      measured reward share, source depth, freshness, source switching, bootstrap history, and sourced
                      venue tier where available. History maturity counts distinct UTC observation days rather than raw
                      hourly samples, then clamps the combined penalty to 1&ndash;{PYS_MAX_SOURCE_RISK_PENALTY} while treating missing evidence as neutral
                    </li>
                    <li>
                      <span className="text-foreground">Yield efficiency</span> rewards higher APY relative to the
                      opportunity and coin risk profile: source-risk-adjusted row utility is divided by the curved
                      safety penalty so weaker safety grades need much more effective yield to compete
                    </li>
                    <li>
                      <span className="text-foreground">Consistency</span> penalizes volatile trailing yields while
                      favoring measured consistent returns. It is unavailable, and PYS is NR, until at least two trailing
                      observations exist; a near-zero mean or non-finite variation also withholds the score. Measured zero
                      variance keeps full credit
                    </li>
                    <li>
                      <span className="text-foreground">Scaling factor</span> is a global constant that normalizes scores
                      into a readable 0&ndash;100 range after the steeper safety curve is applied
                    </li>
                  </ul>
                </div>
                {/* NAV token note */}
                <div className="space-y-2">
                  <h3 className="text-foreground font-medium">NAV Token Handling</h3>
                  <p>
                    NAV-appreciating tokens (e.g.&nbsp;sDAI, wUSDM, BUIDL) use live report-card scores when the safety
                    framework has enough data for them, including NAV-aware report-card coverage. The default safety baseline
                    of 40 (NR) is a conservative missing-safety fallback with an explicit provenance reason; fresh rows
                    retain an estimated PYS until report-card hydration supplies a full safety assessment.
                  </p>
                  <YieldNavTokenMechanismLinks />
                </div>
                {/* Limitations */}
                <div className="space-y-2">
                  <h3 className="text-foreground font-medium">Limitations</h3>
                  <ul className="list-disc list-inside space-y-1">
                    <li>
                      Trailing averages require sufficient history &mdash; newly tracked coins retain a limited-history
                      penalty until 7 distinct UTC observation days accumulate
                    </li>
                    <li>
                      History before v8.31 lacks the full benchmark, source-risk, and scaling input snapshot and is labeled
                      legacy-partial; later points store versioned inputs for exact PYS recomputation
                    </li>
                    <li>
                      Rows whose per-coin report card is unrated keep the 40/NR fallback and publish null PYS with
                      `safety-unrated`; an unavailable common safety snapshot publishes PYS NR with the same reason;
                      rows carrying `opportunity-evidence-missing` publish PYS NR with no score until the missing
                      market-risk evidence is supplied; stale source and benchmark evidence remains PYS NR
                    </li>
                    <li>
                      Some DeFiLlama and protocol-native surfaces still depend on upstream asset metadata completeness; the
                      resolver now drops ambiguous candidates rather than guessing across duplicate symbols
                    </li>
                    <li>
                      The LUSD B.Protocol Stability Pool row is conservative by design: it includes projected LQTY
                      incentives only and excludes ETH liquidation gains
                    </li>
                    <li>
                      The Base Dollar Liquity V2 Stability Pool row is conservative by design: it includes 75% of
                      accrued borrower interest only, requires complete five-branch reads, and excludes upfront
                      borrowing fees and liquidation collateral gains
                    </li>
                    <li>Price-derived APY (Tier 3) can be noisy for low-liquidity NAV tokens</li>
                  </ul>
                </div>
              </MethodologyDetails>
          </MethodologySectionShell>
  );
}
