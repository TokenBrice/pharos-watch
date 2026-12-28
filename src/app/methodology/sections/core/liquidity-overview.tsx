import { DEX_VOLUME_COVERAGE_MIN } from "@shared/lib/dex-volume-availability";
import { MethodologyDetails, MethodologyFacts, MethodologyPreconditions } from "../../methodology-shared";

export function LiquidityOverview() {
  return (
    <>
      <p>
        Composite 0&ndash;100 score measuring DEX liquidity depth per stablecoin, published hourly alongside DEX-implied
        prices. The score aggregates genuine pool data across major DEXes and chains.
      </p>
      <MethodologyDetails summary="Current pool admission and measurement rules">
        <p>
          Fluid pools can still hold assets while swaps are paused. Their reserves remain in total AMM TVL.
          Effective liquidity counts usable depth from pools with verified swap availability. On Monad, Curve Lite
          supplies pool balances. A directional exit estimate also needs a verified pool model and current prices.
        </p>
        <p>
          Liquidity v7.56 generalizes v7.51&apos;s exact Curve pool-address identification across all DeFiLlama Curve
          pools, with fail-closed below-floor twin guards and a &lt;2h neutral outage hold while keeping DeFiLlama Yields
          as the measurement authority. Each physical pool contributes once, even when Curve omits a twin&apos;s
          valuation. TVL trends compare observations within the same measurement epoch so this cutover cannot appear as a
          market move. Since v7.60 the two Curve pools reviewed by hand in v7.51 also resolve only through this general
          identification.
        </p>
        <p>
          Dead or explicitly blocked DEX slugs such as Bunni are excluded upstream from crawl intake, retained pools,
          challenger snapshots, and DEX-implied price publication instead of being treated as low-quality live venues.
          The same block covers non-AMM venues whose reported &ldquo;pool&rdquo; reserves are not executable depth: NEAR
          Intents pairs are priced from the settlement contract&rsquo;s shared custody of the quote asset, so they never
          count as liquidity.
        </p>
        <p>
          Since v6.93, CoinGecko exchange tickers supply price evidence only, not TVL, pools, liquidity volume, source mix,
          coverage or orderbook depth. Legacy synthetic rows are excluded too. A ticker-only asset is liquidity-unobserved,
          not measured zero; the first publication can show a one-time policy TVL step rather than a market withdrawal.
          The 2026-10-08 registry inventory found ten ticker-only assets, with USDGO, YLDS and Gate GUSD each above $1M of
          raw ticker TVL. That inventory is not a forecast of published TVL. Safety formula is unchanged, and improved
          Safety Score stability has not been measured.
        </p>
        <p>
          Pool quality uses the same retained TVL throughout. Curve metapools count their full TVL, base-pool LP leg
          included. Balance health penalises a pool only for holding too much of the tracked coin, since extra
          counter-asset is more exit depth; an incomplete balance capture stays neutral and unmeasured. Remembered pools keep their measured imbalance penalties, and measured zero depth is never
          replaced by raw TVL. Exact EVM execution keeps its original capture clock; validated source headers for
          QuoterV2, Uniswap V4 and Curve CryptoSwap enforce the existing three-hour source-age ceiling. Malformed or
          incomplete pool censuses cannot certify deployment-wide absence or erase independently valid pools.
        </p>
        <p>
          Measured execution requires exact retained-pool identity, current admitted valuation and coherent
          canonical chain/block/hash proof. History contributes only while each original quote remains fresh at
          assessment; new publications cannot renew it. Non-USD peg fallback uses fresh non-future per-peg FX
          under its source cadence, not a diagnostic rate or global cache clock. Unsupported hash reads,
          number-only proof and unavailable method probes remain unavailable, not latest-state substitutes or
          zero capacity. Carried spots cannot manufacture current output value.
        </p>
        <p>
          Liquidity v7.75 checks a pool above $100M against its size when it was last read. It must show at least $50K
          of trading in 24 hours, from a reading less than 72 hours old. Before, a remembered pool shrank as it aged, so
          a fake one could pass once it fell below $100M. On NEAR, Ref Finance pools with three or more tokens are no
          longer mistaken for drained pools of two tokens; the largest token pair counts, which can be less than the
          whole pool. Score weights are unchanged.
        </p>
        <p>
          Liquidity v7.74 reads the last 24 hours of Aero trading from the chain on all eight Aero chains. A reading
          counts only when the pool is enrolled in Aero&apos;s onchain record of trades and that record covers exactly 24
          hours up to the block read. Other pools have no onchain volume rather than zero. Aero estimates
          the start of the 24 hours by drawing a straight line across idle gaps, so rarely traded pools can read low.
          DefiLlama&apos;s <code>aero-arc</code> name is grouped under Aero, although DefiLlama Yields listed no pools
          under it at release. Pool sizes and score weights are unchanged.
        </p>
        <p>
          Liquidity v7.71 keeps the last measured exit of a pool for up to three hours when an hourly check does not
          reach that pool. It counts only while the pool&apos;s size is within 20% and both token prices are within 2%
          of the measured values. Liquidity scores do not change; the Safety Score uses the exit.
        </p>
        <p>
          Liquidity v7.68 values pools at prices their own source did not supply. Direct-API pools and large CoinGecko
          onchain pools count for no more than their balances are worth at Pharos prices for tracked coins and
          DefiLlama prices for other tokens, and a token without one adds at most the value of the priced side. For a
          rare token the DefiLlama price can itself come from that pool. Its confidence floor limits this but does not
          rule it out. Since v7.70 a large CoinGecko pool without a trade in 24 hours also counts for no more than its own
          contract holds, on EVM exchanges that keep tokens in the pool contract. Raydium pools that leave the provider&apos;s list stop counting. Tempo exchange pairs are
          withheld because the provider credits each pair with the whole exchange balance. A pool reported by two
          sources counts once and keeps one quality class. TVL comparisons start a new period so the correction does
          not look like a withdrawal.
        </p>
        <p>
          Liquidity v7.67 checks staged reports for blocked venues before combining them. A valid observation within
          the 14-day retention window can exclude the same pool across sources. Balancer v3 requires an exact
          pool address and matching chain. This also excludes Ethereum’s paused Balancer v3 Vault. Beets on Sonic and Balancer v2
          remain eligible. TVL comparisons
          start a new period so the correction does not look like a withdrawal.
        </p>
        <p>
          Liquidity v7.66 onboards Elysium (chain 99901) to direct Aero Slipstream and basic factory enumeration over
          a keyless state-only RPC alongside Circle&apos;s canonical Orbit-bridged USDC
          deployment, with CoinGecko Onchain, GeckoTerminal, and DexScreener network mappings for volume refresh and
          deduplication. Component weights are unchanged; this starts a new retained-TVL comparison epoch so newly
          onboarded Elysium Aero depth is not read as a market move.
        </p>
        <p>
          Liquidity v7.65 stops counting a concentrated pool twice when CoinGecko onchain discovery stages the same
          pair and fee tier that DefiLlama already reports under an opaque pool ID. Admitted DefiLlama Uniswap v3 rows
          index their exact fee tier for each coin they credit, so a staged canonical Uniswap v3 pool whose name carries
          the same exact fee matches the one DefiLlama row of its pair and fee; a disagreeing, missing, or ambiguous known fee, or a
          different verified pool address, rules a derived match out (a shared verified pool address still deduplicates). Forks and other protocols, including Uniswap v4 and Aero
          Slipstream, keep the existing identity rules. This starts a new retained-TVL comparison epoch so removed duplicates are not read
          as a market move.
        </p>
        <p>
          Liquidity v7.64 enables single-sided valuation on direct Aero basic stable pools using the exact Solidly
          stable-curve marginal price (<code>(3x&sup2;y + y&sup3;) / (x&sup3; + 3xy&sup2;)</code> on max-scaled
          decimal-adjusted reserves) whenever both reserves are positive and one side is independently priced, without
          emitting new DEX price observations or weakening pricing-confidence gates. It also normalizes{" "}
          <code>aero-stable*</code> and <code>aero-volatile*</code> provider slugs into the <code>aero</code> protocol,
          starting a new retained-TVL comparison epoch so newly admitted Aero stable depth is not read as a market move.
        </p>
        <p>
          Liquidity v7.63 checks the closed-session market marks a source stage admitted at the time the stage valued
          them, as long as scoring runs in the same FX or metal closure. A mark that was fresh when the stage valued its
          pools no longer expires in the minutes before scoring and withdraws the asset&apos;s measured exit routes.
          Quotes are still judged at their own clocks, and the 30-minute mark budget is unchanged.
        </p>
        <p>
          Liquidity v7.62 added Balancer v3 venues to the blocklist on chains where the winddown paused the v3 Vault
          (Arbitrum, Avalanche, Base, Gnosis, HyperEVM, Monad, Optimism and Plasma), because swaps there revert even
          though indexers still report reserves. The
          offline Balancer API is retired as a direct source. TVL trends start a new comparison epoch so the removal is not
          read as a market move.
        </p>
        <p>
          Liquidity v7.61 makes closed-session mark eligibility self-verifying. Each current and historical mark
          qualifies on its own as multi-family hard-market consensus or a matching-peg FX reference within its allowed
          cadence, instead of requiring the same source string across the three-hour history window. Observation history
          partitions at the latest active closure start, selected closed legs keep the 2% current-mark price bound
          including retained routes, and quote failure and profile validation gates run ahead of closure carries.
        </p>
        <p>
          Liquidity v7.59 quarantines a malformed Curve or Horizon row without discarding the rest of its response.
          While a chain&apos;s Curve census is incomplete, no pool there is matched by coin-set fingerprint. Organic
          fraction uses any positive total APY. A measured quote at exactly 200 bps execution cost now passes the
          cost bound, decided in fixed point.
        </p>
        <p>
          Liquidity v7.58 requires independent token-market marks for the CJPY and KRWQ legs of the reviewed crvUSD/CJPY
          and frxUSD/KRWQ Curve pools. Without a qualifying quote, the route stays out of scoring and continuity holds.
          Uniswap V4 accounts for one raw input unit of rounding when checking execution costs across trade sizes.
        </p>
        <p>
          Methodology v6.95 adds pinned reviewed targets on already-active Pancake V3 and Uniswap V3 families.
          Active targets still need quote-time identity, freshness and execution checks; shadow pools remain
          score-ineligible. Reviewed Aquarius Soroban identities supply supplemental non-exhaustive coverage
          (CHFSAFO left active collection when delisted under listing policy 2.0).
          A missing liquidity row schedules maintenance, not a zero-liquidity observation. Component weights,
          budgets, cadence and retained-TVL basis are unchanged. Fresh producer observations and final
          fixed-clock comparison remain required. Activation: October 14, 2026 12:40 UTC (release cut; 1791981600).
        </p>
      </MethodologyDetails>
    </>
  );
}

export function LiquidityPreconditions() {
  return (
    <>
      <MethodologyFacts
        facts={[
          { label: "Update cadence", value: "Score, source stage and DEX-implied prices: hourly" },
          { label: "Signal mix", value: "5 weighted liquidity components" },
          { label: "Output", value: "0-100 DEX depth score" },
        ]}
      />
      <MethodologyPreconditions
        facts={[
          {
            label: "Minimum data",
            value: `Volume Activity requires a complete 24h window or at least ${DEX_VOLUME_COVERAGE_MIN * 100}% retained-TVL coverage (inclusive); otherwise the composite is not rated`,
          },
          {
            label: "Durability history",
            value: "Missing stability history defaults to neutral 50 sub-scores; this does not bypass the volume-coverage requirement",
          },
          {
            label: "Required sources",
            value: "Pool TVL/volume/chain data plus mechanism and pair-quality metadata",
          },
          {
            label: "Failure behavior",
            value:
              "Standalone DEX rows can be unavailable. In Safety Score Exit, missing or unsupported comparable-route evidence receives the bounded floor and exit-unverified ceiling; a reviewed-complete portfolio with no viable route scores Exit 0, except that an open route with an unproven settlement bound takes the bounded floor and exit-unverified ceiling.",
          },
        ]}
      />
    </>
  );
}
