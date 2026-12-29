import {
  METHODOLOGY_LINK_CLASS,
  MethodologyDetails,
  MethodologyFacts,
  MethodologyPreconditions,
  WorkedExample,
} from "../../methodology-shared";
import {
  DEPEG_LONG_RUNNING_AGE_DAYS,
  DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC,
  DEPEG_REESCALATION_MAX_STEP_BPS,
  DEPEG_REESCALATION_MIN_STEP_BPS,
  DEPEG_REESCALATION_STEP_RATIO,
  DEPEG_REESCALATION_WINDOW_DAYS,
} from "@shared/lib/depeg-operational-config";
import {
  DEPEG_BINANCE_CONFIRMATION_DESCRIPTION,
  DEPEG_INCIDENT_PEAK_DESCRIPTION,
  DEPEG_PEER_DIVERGENCE_DESCRIPTION,
  DEPEG_REFERENCE_SESSION_DESCRIPTION,
} from "@/lib/methodology-content";

export function PegScoreDewsOverview() {
  return (
    <>
      <p>PegScore observes the past and present by scoring realized peg behavior, while DEWS is forward-looking and scores pre-price and live-market depeg stress signals.</p>
      <p>
        Depeg Tracker combines live event detection with a universal 15-minute onset confirmation window,
        source-trust rules, and a per-coin peg score that penalizes time off peg, event severity, active depegs,
        and unstable event spread. Pending depeg confirmation checks sustained same-direction observations,
        independent CoinGecko evidence when the primary does not already use CoinGecko, supported native-peg quotes, Binance tickers,
        trusted aggregate DEX prices, and large challenger pools before promoting or rejecting candidates.
      </p>
      <p>
        Native and USD event peaks retain comparable quote identities through confirmation, updates and recovery.
        When a promoted DEX price contributes to consensus, its original observation time governs ordering.
        Polling the same quote again cannot establish recovery. Fresh contradictory evidence can still interrupt it.
        Rejected pool evidence cannot supply a promoted peak, and even the single-$5M-pool confirmation exception
        must satisfy the opposing-group vote. Historical supply floors use timestamp-valued USD supply; displayed
        at-peg status follows raw trigger precision rather than rounded deviations. Complete eligible archives
        underpin Worst Depeg, while failed canonical projections withhold recomputation instead of replacing the
        accepted event universe.
      </p>
      <MethodologyDetails summary="Depeg confirmation & trust gates">
        <div className="space-y-3">
          <p>
            A live event changes direction only on an authoritative primary input or fresh trusted aggregate DEX
            corroboration of the new direction from at least two protocol groups: the old row closes as{" "}
            <code>superseded-direction</code> and the replacement move waits in pending
            confirmation. A <code>confirm_required</code> opposite reading — cached, fallback,
            low-confidence or stale primary — keeps the existing old-direction lifecycle open, adds it to the{" "}
            <code>seen</code> set, and logs a warning, with no pending row. An admitted native-domain quote can drive direction
            replacement for a native-origin row.
          </p>
          <p>
            Pending incidents are no longer write-once snapshots. While a candidate is waiting for confirmation,
            Pharos now preserves the original first-seen timestamp, refreshes the current last-seen state, tracks the
            worst same-direction move, and resets the pending row cleanly if the market flips to the opposite side of
            the peg.
          </p>
          <p>
            DEX medians use plausible contributors younger than the existing 75-minute depeg budget, followed by outlier filtering. Count, TVL and protocol provenance describe the selected median inputs, dated by their oldest original clock. With none in budget, the full blend retains its old clock for conservative vetoes. DEX cross-validation uses explicit trust gates: affirmative detection and pending confirmation require both original aggregate and publication ages below 75 minutes with at least $1M aggregate source TVL. The public DEX Price Check UI uses its existing freshness window of two hourly producer intervals plus the stage lead and $250K floor. The shared reader validates the original aggregate clock before protocol filtering, including an independent clock envelope when no display lane qualifies. Missing, invalid or future clock evidence cannot borrow publication time; absent protocol lanes leave the public source list empty. Raw aggregates and challengers retain their separate conservative veto policies. Old same-direction pending evidence may veto rejection but cannot confirm, recover or contradict a candidate, so rejecting affirmative evidence cannot create recovery or confirmation. Aggregate DEX rows also need deeper corroboration before they can mutate live event state: recoveries/suppression and pending confirmation now require at least two protocol-level DEX groups, and ambiguous-primary recoveries are vetoed when a large challenger pool still shows the old depeg direction. Pool challenger confirmation counts distinct protocol/source-family groups, with the documented $5M single-pool exception preserved. For already-open depegs, same-direction aggregate DEX disagreement is advisory rather than a synthetic recovery signal, so events stay continuous until the normal recovery path confirms the coin is back inside threshold.
          </p>
          <p>
            Every onset waits beyond the full trigger threshold for at least 15 minutes, even when multiple sources already agree. Pending confirmation chooses off-chain confirmers by source family from the primary <code>agreeSources</code> set. CoinGecko-family primary evidence cannot be confirmed by CoinGecko again, and Pharos does not treat DefiLlama&apos;s <code>coingecko:&#123;id&#125;</code> mirror as independent. A native CoinGecko quote may initiate a pending non-USD candidate, but it cannot confirm itself: promotion also requires a fresh canonical USD price from a non-CoinGecko family to agree after normalization through the authoritative FX reference. Promoted rows store canonical keys such as <code>temporal:15m</code>, <code>primary:defillama</code>, and <code>dex:curve</code> for auditability.
          </p>
          <p>{DEPEG_BINANCE_CONFIRMATION_DESCRIPTION}</p>
          <p>
            Extreme moves of 50% or more, small-cap assets, and fresh multi-source clusters all use the same minimum 15-minute onset window. Independent source agreement can satisfy the source rule after that window, but it never bypasses temporal confirmation.
          </p>
          <p>
            Those 15-minute windows are continuous-observation windows, not endpoint-age checks. Onset and recovery both require consecutive qualifying observations no more than 1200 seconds apart, and a longer gap resets the window to the new observation rather than counting the blind interval toward confirmation. The tolerance is deliberately wider than the 900-second producer cadence: measured start-to-start gaps for the producing job run 868&ndash;932 seconds, so a tolerance equal to one interval would reset almost every observation and suppress confirmation entirely. It stays below two intervals, so a fully missed run still resets the episode. A depeg therefore cannot be promoted with a start time backdated across an interval nobody observed, and missing data leaves an event open rather than proving recovery.
          </p>
          <p>
            Non-USD fiat pegs use the live fiat FX rate as their primary reference whenever it is available, even when three or more same-peg assets are tracked. A fiat peer median is only a fallback and must contain at least three contributors. Commodity references may use a peer median once at least three same-metal coins contribute; a direct gold or silver spot reference needs no peers. Thinner peer groups or an empty peer set fail closed. The same authority gate covers the displayed deviation: while no trustworthy reference is available, peg surfaces report the current deviation as reference unavailable instead of quoting a self-referential number. Once a live row is already open, a fresh non-cached multi-source primary cluster can retire it after recovery even if that source mix is still too soft to open brand-new events directly.
          </p>
          <p>{DEPEG_REFERENCE_SESSION_DESCRIPTION}</p>
          <p>{DEPEG_PEER_DIVERGENCE_DESCRIPTION}</p>
          <p>
            When the cache supplies FX reference evidence, DEWS evaluates primary and DEX comparisons at
            their original quote times. Only newly admitted divergence can escalate a scheduled peg on
            market-price evidence. When the publisher omits FX evidence, DEWS uses the published
            reference and carries the previous divergence through a closure unless a price move reaches
            the severe threshold.
          </p>
          <p>
            An event whose price comes from a single source that can never confirm a depeg on its own (for example CoinGecko alone) now recovers once that source has stayed inside the recovery band for 24 continuous hours with no contradicting DEX or pool evidence; trusted sources keep the 15-minute rule.
          </p>
          <p>
            For supported fiat pairs with a CoinGecko native-currency quote, depeg routing checks that quote before trusting a derived USD-versus-FX move. That means BRZ-style BRL reference drift can no longer open, sustain, or confirm a live depeg when the fresh <code>BRZ/BRL</code> quote is near parity; conversely, the native quote can initiate a pending candidate when the USD-versus-FX path masks the native discount. Since v6.41 a native quote at or above its peg reference band, or 50% or more from par without an independent same-direction family, is unavailable evidence that cannot open, confirm, veto or recover a depeg. DEX corroboration for extreme native admission requires a fresh original aggregate clock, while publication-fresh DEX corroboration of a native-quote veto keeps its conservative role even when the original aggregate clock is old. Historical backfill follows the same principle for supported non-USD fiat assets: when CoinGecko exposes a native fiat pair, replay prefers that native history and compares it directly to the native <code>1.0</code> peg before falling back to USD-plus-FX reconstruction. In that native-replay mode, Pharos uses daily points plus a two-point confirmation window across 36 hours so thin hourly native prints do not manufacture long false historical depeg streaks. Binary backfill replay also requires peak corroboration: a deeper sample replaces an open episode&apos;s peak only when another sample of that episode lands within 1,000 bps, so a lone wick between par readings cannot become the published peak.
          </p>
          <p>
            Resolution uses hysteresis and persistence rather than the onset boundary. A live event enters recovery only at half the trigger threshold, then must remain there for 15 minutes before closing; a move back into the deadband or depeg range resets that recovery timer. This prevents near-boundary prices from repeatedly closing and reopening one incident.
          </p>
          <p>
            How an incident closed is decided by its recorded closure reason, not by whether a recovery price happens to be stored. An explicit recovered-primary, recovered-dex, or recovered-native reason means recovered even where quote-domain policy stores no recovery price, so a genuinely recovered non-USD event is no longer misfiled as orphan-closed and excluded from duration training. Conversely, direction supersession, coverage loss, orphan cleanup, and unknown explicit closures cannot be read as recovered just because a stray recovery price is present, so they stay out of the recovered duration corpus and out of Resolver Reviewer outcomes. Legacy rows that predate recorded closure reasons keep the older price-based reading, so historical recovered labels are preserved rather than rewritten.
          </p>
          <p>
            Live depeg events still require at least $1M of current circulating supply. Historical replay applies the same floor from historical supply snapshots, or from current stablecoins-cache supply when historical supply is absent; if neither supply source exists, backfill preserves existing rows. Current observed deviation and its authoritative reference do not depend on that event floor: sub-floor assets, and priced assets with unknown supply, still receive a measured deviation in peg and Safety Score facts. Below the floor, live event coverage remains explicitly limited. Only an observed sub-floor supply (an explicit zero included) closes an open event as coverage loss; unavailable supply preserves the lifecycle without extending trusted off-peg time.
          </p>
          <p>
            Replay never re-persists an episode that has already been accounted for. A recomputed episode is skipped
            when a reviewed suppression window covers it — an operator verdict, backed by on-chain evidence, that the
            episode is a price-feed artifact rather than a market depeg — or when an existing live event for the same
            coin and direction overlaps it, since the live detector and the hourly replay read the same price series
            and would otherwise count one market episode twice. Skips keep the dry-run preview, the replay fingerprint,
            and the stored rows in agreement, and the replayed window&apos;s own delete still removes the stale
            backfill twin.
          </p>
          <p>
            PegScore begins at a reviewed replay-coverage anchor when one is curated for the asset; otherwise it uses the documented age and first-observation fallbacks. Detail and tracker surfaces distinguish projected incidents from their constituent threshold crossings and publish a recent 90-day peg view whose denominator contains only observed coverage.
          </p>
          <p>{DEPEG_INCIDENT_PEAK_DESCRIPTION}</p>
          <p>
            Since peg methodology 6.31, off-peg time stops at the last recorded trusted observation.
            Missing price/reference coverage or a missed producer run cannot extend a depeg interval;
            resumption starts a new interval rather than bridging the blind span. Unrecorded history inside
            legacy open events is unknown, not off peg or verified stability. Those spans are removed from
            the occupancy denominator and duration severity, including the recent 90-day view; occupancy
            is unavailable when no known time remains, and PegScore requires seven known days.
            Recorded historical peaks remain adverse evidence, but a stale open lifecycle alone cannot
            activate the current-depeg penalty. The Safety Score alone keeps the last such penalty until a
            trusted price returns or the depeg closes.
            A legacy incident that opened during a reference-market closure still counts if its recorded
            peak reached the severe threshold.
          </p>
          <p>
            Since peg methodology 6.49, a coin with no usable price for a full UTC day (no observed quote, a
            rejected quote, or only a nominal par reference) publishes no PegScore, time at peg or recent
            90-day view; a single missed price cycle keeps the score.
            Detection needs an observed price, so its event-free window is unobserved rather than at peg: it
            reads NR, never 100, while its recorded depeg events stay published.
          </p>
          <p>
            PegScore excludes false-positive and disputed audit verdicts, but retains events with no audit data.
            Unknown non-null verdicts are not scoreable evidence. DDR uses the stricter policy: no-data verdicts
            are also ineligible there. Legacy unaudited null verdicts remain eligible in both systems.
          </p>
          <p>
            Since peg methodology 6.56, open confirmed depegs keep their full active census while display surfaces split
            incidents whose canonical onset is older than {DEPEG_LONG_RUNNING_AGE_DAYS} days out as long-running
            (&gt;{DEPEG_LONG_RUNNING_AGE_DAYS}d). Re-escalation arms only after Day {DEPEG_LONG_RUNNING_AGE_DAYS}: the
            first trusted off-peg observation after Day {DEPEG_LONG_RUNNING_AGE_DAYS} seeds an upward-ratcheting anchor at{" "}
            <code>max(|bps|, pegThreshold)</code> (carried forward across reopenings within 6 hours), and a new escalation
            is confirmed only when two consecutive trusted primary or native observations separated by at least{" "}
            {DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC / 60} minutes cross{" "}
            <code>
              anchor + clamp({DEPEG_REESCALATION_MIN_STEP_BPS}, {DEPEG_REESCALATION_MAX_STEP_BPS}, round(anchor &times;{" "}
              {Math.round(DEPEG_REESCALATION_STEP_RATIO * 100)}%))
            </code>{" "}
            bps. Confirmed re-escalations ratchet the anchor upward only and promote the incident back into the Recent
            bucket (<code>Escalating</code>) for {DEPEG_REESCALATION_WINDOW_DAYS} days. Bounded incident lists and
            attention ordering apply two-tier materiality so confirmed off-peg and unconfirmed off-peg or unpriced rows
            rank above recovering and measured near-par rows, then by USD off-peg exposure with confirmed off-peg evidence
            as tie-break. PegScore, Safety Score, PSI, DEWS, and DDR/DDRR core scoring are unchanged.
          </p>
          <p>
            DEWS (Depeg Early Warning System) computes forward-looking stress every 30 minutes from market, liquidity,
            confidence, blacklist, flow, and yield signals, with optional PSI-based amplification during systemic stress.
            Blacklist activity is attributed through the tracker config&apos;s canonical stablecoin ID, so same-symbol
            siblings do not inherit one issuer&apos;s freeze events. Both blacklist windows exclude suppressed mirror-zero
            tracker artifacts while retaining unsuppressed events. Hourly DEX prices require both original aggregate and publication ages below 75 minutes, with source ages
            and snapshots retaining the original clock. Its divergence input reuses the live depeg DEX trust floor, so fresh-but-thin rows stay visible for analytics but do not affect the score unless they
            pass the same $1M aggregate-TVL gate. The Mint/Burn Flow signal separates 30-day baseline coverage from
            source freshness: a fully proved quiet window can be calm; a stale published window is unavailable.
            An established isolated canonical leg needs its own current-configuration 30-day scan proof, including
            the latest 24 hours, complete classification and valuation, and a fresh published watermark.
            Its outflow can contribute only when the other signals already provide sufficient coverage and its
            stress exceeds their weighted mean. Quiet, inflowing or unproved isolated evidence cannot lower stress.
            The signal labels this as isolated canonical-leg evidence rather than publishing a full-coin net.
            Divergence admits observed primary and trusted DEX legs independently; a stressed DEX-only observation remains
            market evidence when the primary is missing or nominal. Neither missing leg is a measured calm zero.
            The foundational stablecoins snapshot must fit its producer cadence plus runtime freshness budget; a stale,
            missing-clock, or invalid-clock snapshot holds the accepted generation without refreshing its timestamp.
            A late Yield Intelligence rankings generation is retained as last-good evidence for up to three yield
            producer intervals, with its generation and age recorded; beyond that it holds the generation.
            Malformed core persisted inputs quarantine the affected asset before scoring and contagion, while healthy
            peers publish an exact admitted generation. Its latest row is removed without rewriting sparse or daily
            history; optional unreadable pool detail only makes that component unavailable. Whole-source failures still
            withhold the generation, and an empty admitted cohort preserves the previous publication.
          </p>
          <p>
            Systemic amplification requires a valid PSI sample within two producer intervals. A stale or invalid
            retained sample holds accepted DEWS publication instead of silently amplifying a fresh generation.
            Historical detection diagnostics exclude unevaluable events and disclose partial coverage; missing
            signal measurements and explicitly inapplicable signals remain distinct.
          </p>
          <p>
            Historical DEWS daily snapshots do not retain the underlying DEX trust metadata needed to replay that gate
            exactly. When operators remediate the old thin-DEX window, the repair path refreshes current rows and
            prunes unrecomputable daily history back to the Mar 9, 2026 trust-floor boundary before new snapshots are
            published under the stricter rule.
          </p>
        </div>
      </MethodologyDetails>
      <p className="text-xs text-muted-foreground">
        See also:{" "}
        <a href="#mint-burn-flow-methodology" className={METHODOLOGY_LINK_CLASS}>Mint/Burn Flow</a>
        {" · "}
        <a href="#liquidity-methodology" className={METHODOLOGY_LINK_CLASS}>Liquidity Score</a>
      </p>
      <MethodologyFacts
        facts={[
          { label: "PegScore focus", value: "History: realized peg behavior" },
          { label: "DEWS focus", value: "Forward stress score" },
          { label: "Refresh", value: "Peg 15m / DEWS 30m" },
        ]}
      />
      <MethodologyPreconditions
        facts={[
            {
              label: "Minimum data",
              value:
                "PegScore requires >=7 known tracking days and a usable price within the last UTC day; DEWS requires >=2 available signals (total weight >=0.30) plus fresh core source tables",
            },
            {
              label: "Required sources",
              value:
                "Peg events + tracking window inputs; DEWS consumes supply/liquidity/price plus optional flow/blacklist/yield signals",
            },
            {
              label: "Failure behavior",
              value: "PegScore can be null; DEWS returns null below signal coverage. Malformed core asset inputs are quarantined with named quality diagnostics while healthy peers publish; unavailable cohort dependencies or no admitted rows hold the previous generation",
            },
        ]}
      />
      <WorkedExample summary="Worked examples (verified against computePegScore and computeDEWS)">
        <p className="pharos-numeric">PegScore input: 100-day tracking window, 1 event (2 days, 220 bps, inactive)</p>
        <p className="pharos-numeric">pegPct=98.0, severityScore=99.86, spread=0, activePenalty=0 &rarr; pegScore=99</p>
        <p className="pharos-numeric">
          DEWS input signals: supply=40, pool=55, liq=25, price=0, diverg=10 (others unavailable), psiScore=70
        </p>
        <p className="pharos-numeric">
          base=(0.25*40+0.2*55+0.15*25+0.15*0+0.15*10)/0.9=29.17; PSI amplifier=1.02 &rarr; DEWS=30
        </p>
        <p>
          Result: <span className="text-foreground">PegScore 99 and DEWS 30 (WATCH)</span>.
        </p>
      </WorkedExample>
    </>
  );
}
