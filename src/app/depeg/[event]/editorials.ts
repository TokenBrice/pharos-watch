/**
 * Authored editorial briefings for confirmed depeg events.
 *
 * Keyed by the event slug emitted by `scripts/maintenance/sync-depeg-events.ts`
 * (`<symbol-lowercase>-<YYYY-MM-DD>` with optional `-up`/`-down`). The slug
 * derivation is stable across rebuilds, so authored entries persist as long as
 * the event remains confirmed.
 *
 * Routing rules — see `src/app/depeg/[event]/page.tsx`:
 *
 *   1. **Author with conviction.** Every entry is practitioner-grade, anchored
 *      in the actual recorded peg deviation, duration, and recovery. Never
 *      speculative. Numbers should match the event record.
 *
 *   2. **Lede ≤ 240 chars.** One sentence, Newsreader serif, sets the scene
 *      in the register of a wire-service first paragraph. Lead with the cause,
 *      not the consequence. Treat the lede as the briefing's standfirst.
 *
 *   3. **Timeline: two paragraphs.** Courier-italic, Digest editorial body
 *      style. Paragraph one traces the descent — what happened, in what order,
 *      with the actual numbers. Paragraph two traces the recovery — what
 *      restored confidence and what was left changed.
 *
 *   4. **Watchpoints: 2–3 sentences.** Same Courier-italic register. Forward-
 *      looking risks that this incident exposed — never advice, never prediction,
 *      always "what to monitor if this pattern recurs."
 *
 *   5. **No proprietary names without the band.** When referring to Pharos
 *      grades or signals, use the proper-noun form (PegScore, DEWS).
 */

export interface DepegEditorial {
  lede: string;
  timeline: string;
  watchpoints: string;
}

const EDITORIALS: Record<string, DepegEditorial> = {
  // USDC depeg, March 11, 2023.
  //
  // Recorded (event 83750): peak deviation -1,211 bps (12.1%) below peg; low
  // $0.8789; start $0.9841; recorded recovery $0.9937. Parity-return context
  // from Circle and the Federal Reserve is sourced separately and never
  // substituted for the recorded figures. Confirmed depeg event, backfill,
  // single curated SVB-exposure annotation.
  "usdc-2023-03-11": {
    lede:
      "After Circle disclosed $3.3 billion of reserves at Silicon Valley Bank, USDC fell 12.1% below peg in Pharos\u2019s record.",
    timeline:
      "Circle disclosed on March 10, 2023 that $3.3 billion, about 8% of USDC reserves, was held at Silicon Valley Bank. Pharos\u2019s record of the event opens at $0.9841, reaches a low of $0.8789 and closes at $0.9937.\n\nOn March 12, the Federal Reserve, FDIC and Treasury announced that SVB depositors would have access to all their money beginning March 13. Circle\u2019s own release describes the reserve risk as removed and the dollar depeg as closing.",
    watchpoints:
      "Banking-channel concentration risk on regulated USD stablecoins remains a structural exposure, not a one-off. Watch the disclosure cadence around quarterly attestations and the named-bank composition of cash reserves, particularly for issuers with a single primary settlement bank. A federal backstop is not the base case; the recovery here was contingent on a specific policy decision over a specific weekend.",
  },
  "usr-2026-03-22": {
    lede:
      "After attackers compromised Resolv's off-chain signing infrastructure and minted 80 million unbacked USR, the token fell 90.3% below peg in Pharos's record.",
    timeline:
      "On March 22, 2026, attackers accessed Resolv's signing infrastructure and executed two Counter-contract transactions that minted 80 million unbacked USR against nominal USDC collateral, extracting roughly $25 million in ETH through decentralized exchanges. Pharos's record opens at $0.9995 at 02:04 UTC and drops to a peak low of $0.0975, a -9,025 bps deviation below the $0.9998 reference.\n\nResolv paused protocol operations, revoked compromised credentials, and neutralized roughly 46 million unbacked USR via burns and blacklisting, followed by a further burn in April while routing pre-exploit holders to a 1:1 redemption allowlist. Because open-market liquidity never returned to par, Pharos's event record remains open with no recovery print and USR was frozen on April 27, 2026.",
    watchpoints:
      "Delta-neutral collateral and real-time reserve feeds protect asset quality, not issuance integrity, when a single signing key can finalize mints without an oracle check, per-transaction limit, or supply cap. Monitor how synthetic-dollar issuers partition mint authority across multisigs, timelocks, and hard on-chain rate limits, and whether junior insurance tranches like RLP cover only market risk rather than unbacked supply dilution. Lending markets that price synthetic dollars at a fixed $1 can turn one issuer's key compromise into downstream bad debt before secondary markets finish repricing.",
  },
  "apxusd-2026-06-02": {
    lede:
      "When a June 2026 Bitcoin selloff dragged Strategy's STRC preferred shares below par, preferred-equity-backed apxUSD fell 31.6% below peg in Pharos's record.",
    timeline:
      "Apyx backed roughly 62% of apxUSD reserves with Strategy's variable-rate STRC preferred equity alongside a cash and Treasury buffer under 40%. As Bitcoin and STRC weakened in early June, Pharos's record opened at $0.9893 on June 2, 2026 and slid to a recorded low of $0.6839, a -3,159 bps deviation, while whitelist-only direct redemptions left non-whitelisted holders exiting through secondary Curve pools.\n\nApyx maintained that reserve-linked price movement reflected its Capitalization Framework, where redemptions clear at a floating Redemption Value tied to the preferred-share and cash basket rather than a fixed $1 claim. The depeg persisted across 119.1 days (2,859.2 hours) before Pharos recorded a primary recovery at $0.9955 on September 30, 2026, leaving collateral correlation and gated arbitrage as enduring constraints.",
    watchpoints:
      "Collateral labeled as real-world assets can still move in lockstep with crypto when the dominant reserve leg is preferred equity issued by a corporate Bitcoin treasury. Watch the ratio between liquid cash or Treasury bills and preferred-equity holdings, alongside how Apyx sets Redemption Value relative to secondary Curve depth during weekend equity-market closures. Whitelisted direct redemption gates peg arbitrage to approved counterparties whose willingness to absorb inventory narrows when the underlying equity falls.",
  },
  "usdr-2026-05-24": {
    lede:
      "After an unauthorised external compromise let an attacker mint unbacked USDR outside StablR's issuance process, USDR fell 75.5% below peg in Pharos's record.",
    timeline:
      "Between May 23 and May 24, 2026, an unauthorised third party breached StablR infrastructure and minted unbacked USDR and EURR against no payment, leaving approximately 14.33 million unauthorised USDR in circulation according to StablR's August 25 forensic notice. Pharos's event record opened at $0.3136 on May 24, 2026 and hit a peak low of $0.2454, a -7,546 bps deviation below the $0.9998 reference.\n\nStablR immediately suspended minting and redemption, asked exchanges to halt trading, and activated its MiCAR Recovery Plan with the Malta Financial Services Authority on May 29. Secondary-market quotes returned to $0.9900 on May 26 after 47.5 hours to close this legacy record, yet primary minting and redemption stayed suspended through StablR's November 6 update, USDR broke peg again in June, and Pharos archived the token as frozen.",
    watchpoints:
      "MiCAR authorisation and segregated reserve accounts protect lawfully deposited backing, yet an unguarded mint path can still dilute circulating supply faster than an issuer can halt exchanges. Track issuer-level mint controls, multi-party signing thresholds, and per-period issuance caps on regulated e-money tokens alongside formal reserve attestations. Secondary price rebounds during suspended primary redemptions can reverse abruptly once thin venues reprice suspended tokens.",
  },
  "eurr-2026-05-24": {
    lede:
      "Following the May 2026 compromise of StablR's issuance infrastructure that minted unbacked EURR alongside USDR, EURR dropped 39.8% below its euro peg in Pharos's record.",
    timeline:
      "During the May 23 to May 24, 2026 cyber-attack on StablR, an external attacker minted unbacked EURR without payment, leaving roughly 6.41 million unauthorised EURR in circulation per StablR's August 25 forensic update. Pharos's detector opened the record on May 24, 2026 at €0.9823 ($1.1395 USD against a $1.16 per EUR reference) during the weekend FX session closure and logged a legacy USD peak low of $0.7008 USD, a -3,980 bps deviation below peg.\n\nStablR immediately suspended EURR minting and redemption, requested venue trading halts, and activated its MiCAR Recovery Plan with the Malta Financial Services Authority on May 29 while stating that segregated reserves for lawfully issued tokens remained intact. Because minting and redemption stayed suspended through StablR's November 6 notice with no confirmed restoration of 1:1 backing across circulating supply, Pharos's event record remains open and EURR is archived as frozen.",
    watchpoints:
      "Shared minting infrastructure across multi-currency e-money tokens couples euro and dollar liabilities to a single operational-security boundary. Monitor whether multi-currency issuers isolate mint keys, enforce independent per-currency supply caps, and publish reconciled circulating-supply checks against safeguarded reserves. Weekend FX reference closures also delay reliable price discovery when an incident hits non-USD tokens outside weekday currency sessions.",
  },
  "msusd-2026-07-23": {
    lede:
      "After MEV bots exploited stale Chainlink oracle prices in Metronome's synth swap module and created unbacked float, msUSD fell 55.6% below peg in Pharos's record.",
    timeline:
      "Metronome's July 30, 2026 post-mortem attributed roughly 4.57 million unbacked msUSD and 6,367 unbacked msETH to MEV arbitrage against Chainlink ETH/USD price latency on Base, an underbacking of roughly $16 million at disclosure that grew past $20 million in August. Pharos opened the depeg record on July 23, 2026 at $0.9898 and recorded a peak trough of $0.4439, a -5,561 bps deviation below the $0.9999 reference.\n\nMetronome paused primary synth swaps and funded market buybacks through defensive looped positions and an $8 million USDC loan against treasury wstETH, reporting on September 16 that the underbacking was closed with a 281,774 msUSD surplus. Even after that treasury update, Metronome described primary synth swaps as closed, no independent reserve reconciliation was published and secondary trading remained below par, leaving Pharos's event record open with no recovery print.",
    watchpoints:
      "Oracle-priced zero-slippage swap modules convert feed latency into protocol insolvency whenever dynamic swap fees fail to price worst-case staleness on high-throughput L2s. Watch swap-module reopening terms, independent proof-of-reserve reconciliation, and whether oracle checks compare multiple feeds or enforce tighter staleness bounds before restoring primary mint and burn paths. Until direct par arbitrage reopens, treasury buybacks alone cannot anchor secondary markets to $1.",
  },
  "mim-2026-06-08": {
    lede:
      "After three cauldron exploits and years of thinning liquidity hollowed out Abracadabra's backing, MIM fell 92.0% below peg in Pharos's record and never recovered.",
    timeline:
      "Three cauldron exploits between January 2024 and October 2025 left Abracadabra with mounting bad debt and no par-redemption window, forcing MIM's peg to depend on borrowers buying discounted tokens to repay loans. Pharos's record opens on June 8, 2026 at $0.9895 against a $0.9999 reference and slides to a low of $0.0799 (-9,201 bps); on June 8 and June 11, Abracadabra's Ethereum Safe also sold 500,000 MIM into Curve for roughly $489,000.\n\nAbracadabra raised borrow rates across cauldrons, offered SPELL incentives and suspended Curve bribes, but secondary liquidity never returned and the event remains open in Pharos's ledger. On July 14, Abracadabra-controlled Safes transferred roughly $8.3 million in treasury assets with no public explanation found by Pharos, and Pharos froze MIM on July 26. A September 29 wind-down proposal put actionable backing near four cents per MIM, and an October 15 revote missed Snapshot's 3 billion SPELL quorum.",
    watchpoints:
      "CDP stablecoins without a funded redemption module rely entirely on borrower repayment demand and solvent collateral to defend par. Monitor active cauldron bad-debt ratios, governance treasury transfers and secondary-pool depth alongside borrowing-rate hikes, because rate increases alone cannot clear debt backed by impaired collateral. Once treasury reserves move without an audited repayment commitment, governance wind-down terms become the sole remaining claim.",
  },
  "msusd-2026-06-21": {
    lede:
      "After verification provider Accountable terminated its reserve-verification agreement with Main Street Finance on June 20, 2026, msUSD fell 82.0% below peg in Pharos's record.",
    timeline:
      "Accountable announced on June 20, 2026 that it had ended its agreement with Main Street Finance because the protocol did not meet its verification standards, switching off the real-time proof-of-reserves feed. Pharos's June 21 record opens at $0.3775 against a $0.9998 reference and drops to a low of $0.1795 (-8,204 bps), while Morpho lending markets linked to msUSD and msY hit full utilization.\n\nMain Street disputed the reserve-failure characterization and described the disruption as an infrastructure and reporting issue, stating that underlying positions remained backed. Because msUSD's documented USDC redemption path was capacity-managed and cooldown-bound, with no verified segregation between unstaked msUSD and msY strategy liquidity, secondary markets stayed deeply discounted and the event remains open. Pharos archived msUSD as a frozen asset with no independent verifier in place.",
    watchpoints:
      "Synthetic stablecoins that pair off-chain or strategy-managed collateral with gated redemption queues rely heavily on continuous third-party attestation to anchor secondary pricing. Track whether unstaked stablecoin liabilities are legally and technically segregated from yield-vault positions, and verify how much liquid USDC sits immediately available outside cooldown windows. A terminated attestation feed paired with full lending-market utilization signals that secondary exits can gap far below par before redemption queues clear.",
  },
  "usx-2026-06-21": {
    lede:
      "Stranded legacy debt on dForce and Unitus with no par-redemption route left USX trading 57.8% below peg in Pharos's open June 21, 2026 record.",
    timeline:
      "USX never restored durable parity after the 2022 bear market because legacy lending positions on the dForce and Unitus protocol left circulating supply without a functioning par-redemption channel. In March 2026, dForce governance passed DIP079 to adjust USX risk parameters and decommission the sUSX savings rate, while on-chain liquidity shrank to tens of thousands of dollars and daily volume fell under $10. Pharos's June 21, 2026 event opens at $0.4216 against a $0.9998 reference, recording a peak deviation of -5,783 bps at $0.4216.\n\nNo remediation plan or funded redemption facility emerged to close the discount, and the event remains open in Pharos's record with no recovery. Pharos froze USX on July 18, 2026 as a read-only archive asset after on-chain liquidity evaporated and the DF governance token traded near zero.",
    watchpoints:
      "Nominal overcollateralization on a lending ledger does not defend a dollar peg if holders cannot convert tokens into underlying collateral at par. Monitor whether CDP protocols maintain an active, funded redemption or liquidation path rather than relying on dormant legacy debt books. When governance disables savings incentives while DEX liquidity drops into five figures, secondary prices can settle permanently at a steep discount.",
  },
  "pmusd-2026-05-02": {
    lede:
      "With its one-directional sUSDS Peg Stability Module unable to absorb selling and its Chainlink proof-of-reserve feed stale since January, pmUSD broke into a sustained open depeg from May 2, 2026.",
    timeline:
      "RAAC's pmUSD is backed by I-ON Digital's ION.au in-situ gold claims and relies on a one-way Peg Stability Module that swaps pmUSD into Sky's sUSDS at $1 internally, pausing whenever sUSDS falls below 20% of module assets with no wired rebalancer. Its Chainlink proof-of-reserve feed stopped updating in January 2026, and Pharos's open event opened on May 2, 2026 at $0.9884 against a $1.0000 reference before sliding past $0.31 and later deepening below $0.29 in continuing live tracking.\n\nOn May 19, 2026, RAAC announced physical-redemption agreements with APMEX and Kitco targeted to launch in July 2026, but Pharos has not confirmed the program live and the event remains open with no recorded recovery. Secondary liquidity remains deeply discounted while legal enforceability and recovery liquidity for the underlying in-situ mineral claims stay unverified.",
    watchpoints:
      "Tokenized commodity dollars backed by unmined or illiquid claims cannot rely on a one-way Peg Stability Module funded by another protocol's stablecoin once that buffer drains. Track live proof-of-reserve heartbeat freshness, actual sUSDS balances inside the module relative to its 20% pause threshold, and verifiable on-chain execution of any announced third-party dealer redemptions. Announced redemption partnerships do not restore par until holders can test settlement directly.",
  },
  "gyen-2026-06-21": {
    lede:
      "After GMO-Z.com Trust Company placed GYEN into an orderly wind-down and disabled purchases on May 15, 2026, secondary prices fell more than 64% below yen parity in Pharos's open June 21 record.",
    timeline:
      "On May 15, 2026, NYDFS-chartered issuer GMO-Z.com Trust Company announced an orderly wind-down of GYEN and ZUSD under voluntary dissolution, halting new purchases while keeping direct redemption open for eligible account holders through November 11, 2026. Secondary markets had long suffered from thin liquidity, and without active issuance or market makers bridging non-account holders to the redemption desk, exchange quotes broke sharply below yen parity. Pharos's open June 21, 2026 event opens at $0.002808 against a $0.006192 yen reference and deepens more than 64% below yen parity in live tracking.\n\nBecause GMO Trust terminated issuance permanently rather than defending secondary-market parity, the open event records no recovery. Pharos froze GYEN on July 8, 2026 as an archived wind-down asset, leaving direct redemption during the issuer's closing window as the sole par exit.",
    watchpoints:
      "Even full cash and Treasury custody under a regulated trust charter does not prevent severe secondary-market discounts once an issuer enters wind-down and disables minting. Monitor issuer redemption deadlines, KYC eligibility cutoffs and secondary-venue order book depth immediately after any sunset notice. Holders who lack direct issuer onboarding face steep exit haircuts on public venues whenever market makers step away from a retiring token.",
  },
};

export function getDepegEditorial(slug: string): DepegEditorial | null {
  return EDITORIALS[slug] ?? null;
}
