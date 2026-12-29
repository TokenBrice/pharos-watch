import Link from "next/link";
import { DEPEG_THRESHOLD_BPS, DEPEG_THRESHOLD_BPS_NON_USD } from "@shared/lib/depeg-config";
import {
  DEPEG_LONG_RUNNING_AGE_DAYS,
  DEPEG_RECOVERY_THRESHOLD_RATIO,
  DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC,
  DEPEG_REESCALATION_MAX_STEP_BPS,
  DEPEG_REESCALATION_MIN_STEP_BPS,
  DEPEG_REESCALATION_STEP_RATIO,
  DEPEG_REESCALATION_WINDOW_DAYS,
} from "@shared/lib/depeg-operational-config";
import {
  DEWS_SIGNAL_DESCRIPTIONS,
  DEWS_SIGNAL_LABELS,
  DEWS_SIGNAL_SHORT_LABELS,
  DEWS_SIGNAL_WEIGHTS,
  DEWS_THREAT_BANDS,
  EVIDENCE_STRESS_THRESHOLD,
  SEVERE_ISSUER_CONTROL_THRESHOLD,
  WATCH_MAX_SCORE,
  type DewsSignalKey,
} from "@shared/lib/dews-config";
import {
  THREAT_BAND_STYLES,
  type ThreatBand,
} from "@shared/lib/classification";
import { ContentTable } from "@/components/table";
import {
  METHODOLOGY_LINK_CLASS,
  MethodologyDetails,
  MethodologyDiagramFlow,
  MethodologyFormula,
  ResponsiveMethodologyPipeline,
  type ResponsiveMethodologyPipelineCard,
  type ResponsiveMethodologyPipelineProps,
} from "../../methodology-shared";

const DEWS_SIGNAL_KEYS = Object.keys(DEWS_SIGNAL_WEIGHTS) as DewsSignalKey[];

const DEWS_THREAT_BAND_DESCRIPTIONS: Record<ThreatBand, string> = {
  CALM: "no stress signals detected",
  WATCH: "mild stress on 1-2 indicators",
  ALERT: "multiple indicators elevated",
  WARNING: "strong stress signals, depeg plausible",
  DANGER: "severe stress across available weighted signals",
};

function formatDewsWeight(key: DewsSignalKey): string {
  return DEWS_SIGNAL_WEIGHTS[key].toFixed(2);
}

function getThreatBandLowerBound(index: number): number {
  return index === 0 ? 0 : DEWS_THREAT_BANDS[index - 1].upper + 1;
}

const DEWS_CARD_CLASS_NAMES = ["pharos-inset p-2 text-center", "text-xs font-medium text-foreground", "text-xs text-muted-foreground"] as const;

function dewsSignalCards(compact = false): ResponsiveMethodologyPipelineCard[] {
  return DEWS_SIGNAL_KEYS.map((key) => ({
    title: compact ? DEWS_SIGNAL_SHORT_LABELS[key] : DEWS_SIGNAL_LABELS[key],
    subtitle: formatDewsWeight(key),
  }));
}

function dewsThreatBandCards(compact = false): ResponsiveMethodologyPipelineCard[] {
  return DEWS_THREAT_BANDS.map(({ band, upper }, index) => ({
    title: compact && band === "WARNING" ? "WARN" : band,
    subtitle: <>{getThreatBandLowerBound(index)}&ndash;{upper}</>,
    exactClassNames: [DEWS_CARD_CLASS_NAMES[0], `${THREAT_BAND_STYLES[band].textCls} font-medium text-xs`, DEWS_CARD_CLASS_NAMES[2]] as const,
  }));
}

const DEWS_PIPELINE = {
  desktop: {
    wrapperClassName: "hidden md:flex items-stretch gap-3",
    arrow: { className: "flex items-center text-muted-foreground", symbol: "→" },
    exactClassNames: DEWS_CARD_CLASS_NAMES,
    stages: [
      { wrapperClassName: "grid grid-cols-2 gap-2 flex-1", cards: dewsSignalCards() },
      { cards: [{
          title: "DEWS",
          subtitle: <>&Sigma;(W&sdot;S) / &Sigma;(W)</>,
          footer: { className: "text-xs text-muted-foreground pharos-numeric", content: "0–100" },
          exactClassNames: ["pharos-inset border-foreground/25 bg-muted/40 p-3 text-center w-36 flex flex-col justify-center shrink-0", "text-sm font-medium text-foreground", "mt-0.5 text-xs text-muted-foreground"],
        }] },
      { wrapperClassName: "flex flex-col gap-1.5 w-36 justify-center shrink-0", cards: dewsThreatBandCards() },
    ],
  },
  mobile: {
    wrapperClassName: "flex flex-col items-center gap-3 md:hidden",
    arrow: { className: "text-muted-foreground", symbol: "↓" },
    exactClassNames: DEWS_CARD_CLASS_NAMES,
    stages: [
      { wrapperClassName: "grid grid-cols-2 gap-2 w-full", cards: dewsSignalCards(true) },
      { cards: [{
          title: "DEWS",
          subtitle: <>&Sigma;(W&sdot;S) / &Sigma;(W) &mdash; 0–100</>,
          exactClassNames: ["pharos-inset border-foreground/25 bg-muted/40 w-full p-3 text-center", "text-sm font-medium text-foreground", "mt-0.5 text-xs text-muted-foreground"],
        }] },
      { wrapperClassName: "grid grid-cols-5 gap-1 w-full", cards: dewsThreatBandCards(true) },
    ],
  },
} satisfies ResponsiveMethodologyPipelineProps;

export function PegScoreDewsTechnicalDetails() {
  return (
    <MethodologyDetails summary="Technical details: PegScore formula, DEWS signals, weights, and threat bands">
      <PegScoreTechnicalDetails />
      <DewsTechnicalDetails />
    </MethodologyDetails>
  );
}

function PegScoreTechnicalDetails() {
  return (
    <>
      <div className="space-y-2">
        <h3 className="text-foreground font-medium">PegScore</h3>
        <p>
          Composite 0&ndash;100 score measuring how faithfully a stablecoin holds its peg. The tracking window
          spans up to 4 years and first honors a reviewed replay-coverage anchor when one is curated for the asset.
          Without that verified anchor, PegScore prefers a curated launch date, then the earliest supply snapshot,
          then the first durable Pharos valid-price observation for priced assets without supply-history coverage.
          Young coins are not diluted across history they didn&apos;t exist for, and unobserved pre-coverage days are not
          silently treated as stable. Requires at least 7 days of tracking data; returns null otherwise. The API additionally publishes a
          coverage-aware 90-day view with observed days, incidents, constituent threshold crossings, and peg percentage.
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">PegScore Formula</h3>
        <MethodologyFormula>
          pegScore = 0.5 &times; pegPct + 0.5 &times; severityScore &minus; activeDepegPenalty &minus;
          spreadPenalty
        </MethodologyFormula>
      </div>

      <MethodologyDiagramFlow
        inputCols={2}
        inputGridClassName="md:max-w-md"
        inputs={[
          { title: "Time-at-Peg", subtitle: "50%" },
          { title: "Event severity", subtitle: "50%" },
        ]}
        steps={[
          { title: <>&minus; Penalties</>, subtitle: "active depeg + spread", className: "md:w-64" },
          { title: "PegScore", subtitle: <>0&ndash;100</>, emphasis: "output", className: "md:w-64" },
        ]}
      />

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">PegScore Components</h3>
        <ContentTable
          chrome="embedded"
          tableId="pegscore-components"
          testId="pegscore-components-table"
          tableClassName="min-w-[720px]"
          tableProps={{ "aria-label": "PegScore components" }}
          viewportProps={{ mobileScrollHint: "Swipe sideways for more columns" }}
          columns={[
            { id: "component", header: "Component", cellClassName: "font-medium text-foreground whitespace-normal" },
            { id: "weight", header: "Weight", cellClassName: "pharos-numeric whitespace-nowrap" },
            { id: "range", header: "Range", cellClassName: "pharos-numeric whitespace-nowrap" },
            { id: "description", header: "How it works", cellClassName: "whitespace-normal" },
          ]}
          rows={[
            {
              id: "time-at-peg",
              className: "align-top",
              cells: {
                component: "Time-at-Peg (pegPct)",
                weight: "50%",
                range: <>0&ndash;100</>,
                description:
                  "Percentage of time spent at peg. Overlapping depeg intervals are merged to avoid double-counting",
              },
            },
            {
              id: "event-severity",
              className: "align-top",
              cells: {
                component: "Event severity",
                weight: "50%",
                range: <>0&ndash;100</>,
                description: (
                  <>
                    Penalizes magnitude, duration, and recency of each depeg event. Per-event penalty:
                    max(durationPenalty, magnitudeFloor), where durationPenalty = (peakBps&nbsp;/&nbsp;100) &times;
                    (durationDays&nbsp;/&nbsp;30) &times; recencyWeight, magnitudeFloor = (peakBps&nbsp;/&nbsp;2000)
                    &times; recencyWeight. The floor ensures even brief depegs carry a minimum penalty proportional
                    to their severity. Recency weight = 1&nbsp;/&nbsp;(1&nbsp;+&nbsp;yearsAgo) so recent events
                    count more. Duration capped at 90 days
                  </>
                ),
              },
            },
            {
              id: "active-depeg-penalty",
              className: "align-top",
              cells: {
                component: "Active Depeg Penalty",
                weight: "subtracted",
                range: <>5&ndash;50</>,
                description: (
                  <>
                    Applied only if an ongoing depeg exists (no end date). Scales with severity:
                    clamp(absBps&nbsp;/&nbsp;50, 5, 50)
                  </>
                ),
              },
            },
            {
              id: "spread-penalty",
              className: "align-top",
              cells: {
                component: "Spread Penalty",
                weight: "subtracted",
                range: <>0&ndash;15</>,
                description: (
                  <>
                    Confidence-weighted standard deviation of below-peg peak deviations (mean and variance divide by the weight sum), scaled. Penalizes erratic, unpredictable
                    depeg behavior. Only applies when &ge;2 below-peg events exist
                  </>
                ),
              },
            },
          ]}
        />
      </div>

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">Open-Incident Horizon Split &amp; Re-Escalation (v6.56)</h3>
        <p>
          Open confirmed incidents remain in the full active census (<code>activeDepegCount</code>), while live views
          partition them against one assessment clock into <strong>Recent</strong> (canonical onset &le;{" "}
          {DEPEG_LONG_RUNNING_AGE_DAYS} days, or confirmed re-escalated within {DEPEG_REESCALATION_WINDOW_DAYS} days)
          and <strong>Long-running (&gt;{DEPEG_LONG_RUNNING_AGE_DAYS}d)</strong>. Missing or future-dated onset metadata
          fails closed to the unsplit view rather than inventing fresh age.
        </p>
        <MethodologyFormula>
          stepBps = clamp({DEPEG_REESCALATION_MIN_STEP_BPS}, {DEPEG_REESCALATION_MAX_STEP_BPS}, round(anchorBps &times;{" "}
          {DEPEG_REESCALATION_STEP_RATIO.toFixed(2)})); confirm when consecutive trusted primary/native ticks spanning
          &ge;{DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC / 60}m reach |bps| &ge; anchorBps + stepBps
        </MethodologyFormula>
        <p>
          Re-escalation arms strictly after canonical age exceeds {DEPEG_LONG_RUNNING_AGE_DAYS} days, seeding{" "}
          <code>anchorBps = max(|bps|, pegThreshold)</code> on the first trusted off-peg observation after Day{" "}
          {DEPEG_LONG_RUNNING_AGE_DAYS} (and carrying the anchor forward across same-direction reopenings within 6
          hours). Single-tick wicks clear the candidate clock without moving the anchor; confirmed crossings ratchet{" "}
          <code>anchorBps</code> upward only and badge the row <code>Escalating</code> in Recent for{" "}
          {DEPEG_REESCALATION_WINDOW_DAYS} days.
        </p>
        <p>
          Two-tier materiality ranks confirmed off-peg (<code>outside</code>) and unconfirmed rows with{" "}
          <code>|bps| &gt; recoveryBand</code> ({Math.round(DEPEG_THRESHOLD_BPS * DEPEG_RECOVERY_THRESHOLD_RATIO)} bps
          USD / {Math.round(DEPEG_THRESHOLD_BPS_NON_USD * DEPEG_RECOVERY_THRESHOLD_RATIO)} bps non-USD) or unavailable
          deviation ahead of confirmed recovering (<code>inside</code>) and measured near-par rows (
          <code>|bps| &le; recoveryBand</code>), then orders by USD off-peg holder exposure with confirmed{" "}
          <code>outside</code> evidence as tie-break. PegScore, Safety Score, PSI, DEWS, and DDR/DDRR core scoring are
          unaffected.
        </p>
      </div>
    </>
  );
}

function DewsTechnicalDetails() {
  return (
    <>
      <div className="space-y-2">
        <h3 className="text-foreground font-medium">DEWS</h3>
        <p>
          DEWS is a per-coin, forward-looking stress score (0&ndash;100) for depeg stress. It is not a
          calibrated probability. It is
          computed every 30 minutes from 8 sub-signals. Only signals with available data participate; weights are
          redistributed proportionally across available signals.
        </p>
        <p>
          Supply Velocity blends its readable 0.6/0.4 legs and Liquidity Erosion its readable 0.5/0.5 legs,
          dividing by the sum of available leg weights rather than counting missing deltas as calm. Coverage is
          1 for full evidence, 0.6 or 0.4 for one supply leg, 0.5 for one liquidity leg, and 0 with a tagged
          unavailable result when neither is readable. Historical missing coverage remains unknown. Curves,
          dampening, signal-family weights and detector thresholds are unchanged.
        </p>
        <p>
          Current DEX corroboration and recovery use original observations: family quotes must fit 35 minutes
          and aggregate contributors 75 minutes. Republishing an aggregate cannot renew undated, future or
          expired quotes. Conservative pool warnings remain negative-only evidence, not fresh recovery proof.
        </p>
        <p>
          Bootstrap tolerance is one-time only. Missing optional tables can be ignored before the first successful
          publication. After that, stale or missing core liquidity inputs are recorded as source failures. The cron
          still writes rows that meet signal coverage, then marks the run degraded instead of treating the missing input as startup noise.
        </p>
        <p>
          Mint/Burn Flow requires complete 24-hour and 30-day coverage at the published common closed-hour
          watermark, including explicitly admitted legacy pre-cutover windows with their weaker assurance.
          Both windows and dirty-hour checks share that end; freshness uses the actual window end, not its
          publication time. Existing freshness and valuation gates remain. An admitted fully valued zero-volume
          window is calm; absent or stale evidence is unavailable, with its signal weight redistributed.
          Restored inputs can move scores and bands in either direction; formulas and weights are unchanged.
        </p>
        <p>
          Pool Balance Drift blends 40% balance stress, 35% average pool stress, and 25% worst single-pool imbalance
          among pools of at least $100K. When the top-pool detail is missing or unreadable, or no eligible pool carries
          a balance measurement, the worst-pool component is unavailable and the blend is renormalized over the two
          readable components with its coverage published, rather than counting the missing pool as perfectly
          balanced. A readable list with no eligible pool is an observed zero. Smoothing averages only with a previous
          reading built from the same components; one asset&apos;s unreadable detail never holds the whole run.
        </p>
        <p>
          Liquidity Erosion selects the nearest positive-TVL daily observation with coverage confidence at least
          0.5, within an inclusive 36 hours of the seven-day target, preserving the historical score and its date.
          The TVL anchor additionally requires the same liquidity-measurement epoch as the stored current
          observation; same-epoch minor releases remain comparable. Historical reconstruction uses its selected
          historical current anchor, not today&apos;s runtime version. Cross-epoch or missing-version-projection TVL
          evidence stays unavailable without discarding the independently eligible score. Without either historical
          anchor the signal is unavailable, not calm; weak public history remains visible. Corrected input
          availability can change new scores or bands, but retained scores are not rewritten and no replay result is claimed.
        </p>
        <p>
          The Yield Anomaly sub-signal combines legacy warning strings with populated Yield Intelligence source-risk,
          source-switch, and rank-attribution stress evidence. Neutral, missing, or malformed structured yield rows
          remain unavailable rather than adding zero-stress signal weight.
        </p>
      </div>

      <ResponsiveMethodologyPipeline {...DEWS_PIPELINE} />

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">Score formula</h3>
        <MethodologyFormula>
          base = sum(W_i &times; S_i) / sum(W_i); psiAmp = PSI &lt; 75 ? 1 + ((75 - PSI) / 75) &times; 0.3 : 1; contagionAmp = same-peg first-pass bump, clamped to 1.2; preliminaryScore = round(clamp(0, 100, base &times; psiAmp &times; contagionAmp))
        </MethodologyFormula>
        <p>
          At least 2 available signal sources (total weight &ge; 0.30) are required; otherwise DEWS returns null.
        </p>
        <p>
          Final DEWS is capped at WATCH ({WATCH_MAX_SCORE}) unless there is qualifying market-price or DEX-liquidity
          stress evidence: an available Cross-Source Divergence, Pool Balance Drift, or Liquidity Erosion sub-signal
          at least {EVIDENCE_STRESS_THRESHOLD}. An available Blacklist Activity sub-signal at least{" "}
          {SEVERE_ISSUER_CONTROL_THRESHOLD} also bypasses the cap as severe issuer-control evidence. Mere source
          availability does not qualify. With either bypass the preliminary score is final; without either,
          finalScore = min(preliminaryScore, {WATCH_MAX_SCORE}). The final score sets the band. A lone Mento Broker leg cannot supply market-price escalation evidence; independent observed confirmation is required. Its raw price and divergence remain unchanged.
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">Sub-Signals &amp; Weights</h3>
        <ul className="list-disc list-inside space-y-1">
          {DEWS_SIGNAL_KEYS.map((key) => (
            <li key={key}>
              <span className="text-foreground">
                {DEWS_SIGNAL_LABELS[key]} ({formatDewsWeight(key)})
              </span>{" "}
              &mdash; {DEWS_SIGNAL_DESCRIPTIONS[key]}
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">Threat Bands</h3>
        <ul className="list-disc list-inside space-y-1">
          {DEWS_THREAT_BANDS.map(({ band, upper }, index) => {
            const lower = getThreatBandLowerBound(index);
            return (
              <li key={band}>
                <span className={`${THREAT_BAND_STYLES[band].textCls} font-medium`}>
                  {band} ({lower}&ndash;{upper})
                </span>{" "}
                &mdash; {DEWS_THREAT_BAND_DESCRIPTIONS[band]}
              </li>
            );
          })}
        </ul>
      </div>

      <div className="space-y-2">
        <h3 className="text-foreground font-medium">Edge cases</h3>
        <ul className="list-disc list-inside space-y-1">
          <li>
            <Link
              href="/learn/mechanisms/tbill/"
              className={METHODOLOGY_LINK_CLASS}
            >
              NAV tokens
            </Link>
            {" "}are excluded entirely (price appreciates, not pegged)
          </li>
          <li>Non-USD pegs: cross-source divergence is dampened by 0.7 (noisier FX pricing)</li>
          <li>Nominal par is not an observed price: without observed primary or DEX evidence, divergence stays unavailable rather than calm</li>
          <li>Small coins (&lt;$1B): supply velocity is dampened via a logarithmic size factor</li>
          <li>Missing or stale DEX and mint/burn freshness stays unavailable; zero-current rows retire; aggregate freshness uses the newest current row while the body exposes oldest-row lag</li>
        </ul>
      </div>
    </>
  );
}
