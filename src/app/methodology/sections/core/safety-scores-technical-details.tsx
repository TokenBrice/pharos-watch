import { lapsedBridgeReviewFloor, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { DEPEG_SEVERITY_BPS } from "@shared/lib/depeg-config";
import { V9_PROVISIONAL_UNKNOWN_WEIGHT_THRESHOLD } from "@shared/types/safety-score-v9-public";
import Link from "next/link";
import { METHODOLOGY_LINK_CLASS, MethodologyDetails, MethodologyFacts, MethodologyFormula } from "../../methodology-shared";

export function SafetyScoresTechnicalDetails() {
  const { releaseVersion, semantic } = V9_CANDIDATE_POLICY_V1.policy;
  const { formula } = semantic;
  const { authorityLadder } = semantic.control;
  const { stressRequest } = semantic.exit;
  const gradeThresholds = formula.gradeThresholds
    .map((threshold) => `${threshold.grade} ${threshold.minScore}+`)
    .join(", ");
  const activeDepegCaps = formula.activeDepegCaps
    .map((cap) => `≥${cap.minimumBps / 100}% → ${cap.limit}`)
    .join(" · ");
  const trackRecordCeilings = formula.trackRecordCeilings
    .filter((ceiling) => ceiling.limit !== null)
    .map((ceiling) => `<${ceiling.maxMonthsExclusive}m → ${ceiling.limit}`)
    .join(" · ");
  const rounding = "Apply any asset premium before rounding the own score to the nearest integer. Floor each ceiling once and take the minimum. Parents pass on no premium.";

  return (
    <>
      <MethodologyDetails summary="Current Safety Score technical contract" primary>
        <p>
          The checked policy normally uses Backing {formula.pillarWeights.backing * 100}%, Exit{" "}
          {formula.pillarWeights.exit * 100}%, and Economic Control {formula.pillarWeights.control * 100}%.
          Retain all three original weights. With at least two usable pillars, an unavailable third is priced at
          its cause-keyed unknown quality, not omitted or renormalized. The weakest of all three priced pillars
          sets bounded headroom above that minimum; missing-pillar pricing is uncertainty, not usable evidence.
          Fewer than two usable pillars means Pipeline gap without an aggregate or grade. Peg behavior applies with
          exponent {formula.pegExponent}. Five whole-score limit families remain: active depeg, known age
          under 24 months, required parents/wrappers, realized holder loss and speculative-credit residual.
          The broad structural-cap matrix and duplicate evidence ceilings are retired.
        </p>
        <p>
          Policy owns score-bearing values and evidence-expiry budgets; the semantic digest rotates when they change.
          Cause-keyed unknown pricing applies only to genuinely missing subfactors, never as a floor on measured
          adverse values. LEVER-1, its hazard exception and grade-based D/F NR guards are retired. A low score,
          open question or active incident does not withhold an otherwise evidenced rating. Publication quarantine
          and accepted-state holds remain separate from rating availability.
        </p>
        <p>
          {`Verified worse facts score lower than unresolved ones: proving an opaque controller is a single key lowers its authority base from ${authorityLadder.opaqueController} to ${authorityLadder.singleSigner}. Unknown is priced as uncertainty, not as safety. Research can lower a score. When a previously reviewed bridge profile expires or is explicitly retired, unknown bridge pricing is capped at ${lapsedBridgeReviewFloor(semantic)} (the external-lock-mint floor) alongside an additive downward-only deployment-share ceiling so lapsed bridge reviews do not earn higher unknown bridge credit or drop bridge deployment deductions, while never-reviewed assets keep ordinary unknown pricing and active bridge compromise incidents remain retained. The overall Economic Control pillar is clamped at ${authorityLadder.maxComponentQuality}, including non-authority paths; supervision is not required above 80.`}
        </p>
        <p>
          {`Provisional labels identify rated cards with more than ${V9_PROVISIONAL_UNKNOWN_WEIGHT_THRESHOLD * 100}% of original scoring weight priced at unknown constants. They disclose uncertainty without changing the score, grade or availability. Older archives without the fields remain unlabeled. Exit sizes a continuous ${stressRequest.supplyRatio * 100}% of usable supply within $${stressRequest.floorUsd / 1_000_000}m–$${stressRequest.capUsd / 1_000_000}m; smaller execution receipts remain lower bounds, not proof of full-request completion. Gated-NAV shares where peg tracking is not applicable sit outside the peg multiplier and active-depeg cap; secondary-market discounts on those tokens are a documented model limitation.`}
        </p>
        <MethodologyFormula>
          candidate = weakestPriced + {formula.compensabilityHeadroom} × tanh((weightedQuality − weakestPriced) /{" "}
          {formula.compensabilityHeadroom})
        </MethodologyFormula>
        <MethodologyFacts
          layout="list"
          facts={[
            { label: "Pillar weights", value: `${formula.pillarWeights.backing * 100}/${formula.pillarWeights.exit * 100}/${formula.pillarWeights.control * 100} across all three priced pillars; no missing-pillar renormalization` },
            { label: "Peg adjustment", value: `(pegScore / 100)^${formula.pegExponent}` },
            { label: "Peg observation freshness", value: "1,800 s (sync-stablecoins × 2); registered daily/business-day issuer NAV oracles (Chainlink NAV, Superstate NAV, JPMorgan NAV) use their pricing-registry maxTrustedAgeSec (4–6 days) when standalone or paired with ≤1,800 s legs" },
            { label: "Peg premium weight", value: `${formula.pegPremiumWeight}× on premium off-peg time, severity and active penalty; spread below-only` },
            { label: "Active-depeg caps (open below-peg peak)", value: activeDepegCaps },
            { label: "Track-record ceilings", value: trackRecordCeilings },
            { label: "Rounding", value: rounding },
            { label: "Equal-cap priority", value: formula.capTiePriority.join(" → ") },
            { label: "Grade thresholds", value: gradeThresholds },
            { label: "Rating availability", value: "At least two usable pillars; no cause, low-score or D/F NR gate" },
            { label: "Publication", value: "Global failures hold; proven local technical gaps preserve pipeline-gap status" },
            { label: "Unknown Backing / Exit / Control (C)", value: `${semantic.unknownQuality.backing.C} / ${semantic.unknownQuality.exit.C} / ${semantic.unknownQuality.control.C}` },
            { label: "Unknown Backing / Exit / Control (U or unclassified)", value: `${semantic.unknownQuality.backing.U} / ${semantic.unknownQuality.exit.U} / ${semantic.unknownQuality.control.U}` },
            { label: "Lapsed bridge review ceiling", value: `Expired or retired bridge reviews cap unknown bridge pricing at ${lapsedBridgeReviewFloor(semantic)} with an additive downward-only deployment-share ceiling; never-reviewed assets unchanged` },
            { label: "Parent Backing inheritance & serial-wrapper expiry", value: "Direct parent Backing inheritance requires admitted live parent-token exposures (or a complete admitted live lender book); empty or unadmitted curated envelopes never inherit, and age-expired serial-wrapper curated books stay capped by their admitted reserve score" },
            { label: "Exit unknown cause labels", value: `Presentation-only C/U labels; both price uncertainty at ${semantic.unknownQuality.exit.C}, never overwrite measured Exit` },
            { label: "Wrapper pillar dominance & form deductions", value: `Serial wrappers inherit downward Backing, Control, and parent-paying Exit ceilings from required serial parents (including excluded/U50 monotonicity bounds), plus residual deductions on the premium-free parent limit: pure ${formula.wrapperStrategyCap.pure} · senior-tranche ${formula.wrapperStrategyCap.seniorTranche} · native-staked ${formula.wrapperStrategyCap.staked} · immutable strategy-vault ${formula.wrapperStrategyCap.immutableVault} · strategy-vault ${formula.wrapperStrategyCap.vault} · bond-maturity ${formula.wrapperStrategyCap.bondMaturity} · risk-absorption ${formula.wrapperStrategyCap.riskAbsorption} · concentrated-collateral ${formula.wrapperStrategyCap.concentratedCollateral}` },
            { label: "Realized holder loss", value: `≥${DEPEG_SEVERITY_BPS.severe / 100}% → ${formula.realizedHolderLoss.initialLimits.severe}; ≥${DEPEG_SEVERITY_BPS.offPeg / 100}% → ${formula.realizedHolderLoss.initialLimits.offPeg}; hold ${formula.realizedHolderLoss.holdDays} days, then linear recovery to 100 over ${formula.realizedHolderLoss.recoveryDays} days` },
            { label: "Speculative-credit residual", value: `High admitted reserve/global-claim measured-adverse credit signal → ${formula.speculativeCreditResidualLimit}; admitted legacy unscoped proof retained; no deployment/access-only cap` },
            {
              label: "Policy provenance",
              value: `Policy v${releaseVersion}; authority maximum ${authorityLadder.maxComponentQuality}; material-bridge share ${semantic.control.materialBridgeHighShareThreshold * 100}%`,
            },
          ]}
        />
        <p>
          If two hazards affect the same holdings, only the larger loss applies to those holdings. When we know
          the shares but cannot establish their overlap, we estimate the largest plausible loss by counting the
          most exposed units first, up to the total supply. This is a conservative estimate. An unknown share
          stays unknown.
        </p>
        <p>
          For assets with a required deployment inventory, Pharos checks when it measured the chain split
          and whether the amounts still match the original observation. Refreshing the total cannot refresh
          that split. If no independent allocation qualifies, the affected rating is unavailable.
        </p>
        <p>
          A collateral basket and a required parent affect a score differently. Saturn USDat uses measured
          shares of PYUSDx and USDC for Backing. Staked USDat remains a claim on USDat, so its parent can
          limit the final score. Neither balance establishes how much a holder can redeem immediately.
        </p>
        <p>
          An expired oracle review earns no credit. If it documented a weakness, its last assessment can limit
          the fallback score until new evidence supersedes it. Expiry alone cannot make the oracle safer.
        </p>
        <p>
          Exit counts payout impairment once alongside fees. A known cost above the budget rules out that
          redemption amount, even if the holder can wait. Two routes need evidence of independence to earn a
          diversification benefit.
        </p>
        <p>
          A disclosure the redemption run admitted as fresh is carried forward until that run&apos;s own budget (the
          next scheduled refresh plus one retry) expires, keeping its original observation time, so a source budget
          lapsing between runs does not drop the route.
        </p>
        <p>
          A DEX route whose measured observation ages past its freshness window is derated rather than discarded: it
          keeps its place in the exit capacity denominator at reduced credit, because an expired producer window is
          weaker evidence rather than absent evidence. A route with no retained observation at all still fails closed,
          as does a stale non-atomic redemption route. Dropping expired routes outright previously let an ordinary
          producer-schedule delay move a score with no market event behind it, and propagated that move to every asset
          backed by the affected one.
        </p>
        <div className="space-y-2">
          <h3 className="text-foreground font-medium">Grade stability</h3>
          <p>
            A published letter grade changes only after two consecutive publications compute the same new band. Until
            then the card keeps its previous grade beside the raw score and discloses the computed band
            (<code>gradeHold</code>). Scores are never held or smoothed, and moves into or out of NR
            or a pipeline gap publish immediately. When a run&apos;s deployment-supply attribution misses an asset, the
            last admitted attribution is reused for one further 30-minute cycle, keeping its original observation time;
            after that the existing unavailable-supply treatment applies. Likewise, when the stablecoin supply sync has not
            re-observed an asset, its last observed circulating supply stays usable for one further hour beyond the
            30-minute supply budget, keeping its original observation time; a fresh observation always replaces it.
          </p>
        </div>
      </MethodologyDetails>
      <p className="text-xs text-muted-foreground" data-testid="safety-scores-retired-models">
        Retired scoring models, including the V8.17 dimensions, weights and grade bands, are kept in the{" "}
        <Link href="/methodology/scoring-changelog/" className={METHODOLOGY_LINK_CLASS}>Safety Score changelog</Link>
        {" "}(<Link href="/methodology/scoring-changelog/archive/v8/#scoring-v8-17" className={METHODOLOGY_LINK_CLASS}>V8 release history</Link>).
      </p>
    </>
  );
}
