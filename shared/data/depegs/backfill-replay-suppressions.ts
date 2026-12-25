/**
 * Reviewed depeg backfill replay-suppression registry (ADR-32 guarded).
 *
 * An entry records an operator verdict that a recomputed backfill episode is a
 * price-feed artifact, not a market depeg: backfill replay (the
 * buildBackfillPlan -> executeBackfillForCoin -> applyBackfillEvents pipeline)
 * must never persist episodes whose window overlaps a matching entry. This is
 * what keeps reviewed artifact deletions durable against future admin replays,
 * which otherwise delete + recompute every `source='backfill'` row.
 *
 * Entries are reviewed data: each one cites the primary evidence behind the
 * verdict. The corpus is validated at module initialization (fail closed, the
 * `shared/data/annotations/curated-annotations.ts` precedent) and the
 * registry-integrity vitest suite in `__tests__/` guards coin ids and
 * cross-entry overlap against the stablecoin catalog.
 */
import canonicalOrderAsset from "../stablecoins/canonical-order.json";
import { DepegDirectionSchema } from "@shared/types/market";
import type { DepegDirection } from "@shared/types/market";

export interface BackfillReplaySuppression {
  /** Tracked stablecoin id whose recomputed backfill episodes are suppressed. */
  readonly coinId: string;
  /** Depeg side the verdict applies to (existing DepegDirection vocabulary). */
  readonly direction: DepegDirection;
  /** Inclusive UTC window bounds, Unix seconds. */
  readonly windowStart: number;
  /** Inclusive UTC window bounds, Unix seconds. */
  readonly windowEnd: number;
  /** Reviewed verdict, stated as the artifact conclusion. */
  readonly reason: string;
  /** Primary evidence (on-chain forensics + price-feed pages) behind the verdict. */
  readonly evidenceUrls: readonly string[];
  /** Date the evidence was reviewed (YYYY-MM-DD, UTC). */
  readonly reviewedAt: string;
}

const REVIEWED_AT = "2026-09-22";
const REASON =
  "CoinGecko last-trade print artifact: no economic-size on-chain USN trade executed above 1.0011 in the window; pool mids stayed ~$1.000.";

/**
 * Reviewed suppression windows for Noon USN upside and DOLA two-sided artifacts. Windows span
 * the union of the stored episode, its dust/recovery transactions, and a ±2h
 * margin: CoinGecko's current history has already moved episode edges and peaks
 * by up to ~1h versus the captured samples (see evidence), and hourly sample
 * granularity means one revised sample shifts an episode edge by 3600s.
 */
export const BACKFILL_REPLAY_SUPPRESSIONS: readonly BackfillReplaySuppression[] = [
  {
    coinId: "usn-noon",
    direction: "above",
    windowStart: 1_759_849_487, // 2025-10-07T15:04:47Z
    windowEnd: 1_759_878_119, // 2025-10-07T23:01:59Z
    reason: REASON,
    evidenceUrls: [
      "https://etherscan.io/tx/0xb7de18d338721b6d57f429239ed8b0a1f4b9347aff114823db559206f932d2c1",
      "https://etherscan.io/tx/0x4d6f52b8fad9a6878155dc8e3f18a0995c33f76e16b532cdca19e277da60d971",
      "https://etherscan.io/tx/0x159e87e14969caafd667b27944a8d9b72b9296f0ad1ca77b67867dcb045d8c9b",
      "https://www.coingecko.com/en/coins/noon-usn",
    ],
    reviewedAt: REVIEWED_AT,
  },
  {
    coinId: "usn-noon",
    direction: "above",
    windowStart: 1_766_853_587, // 2025-12-27T16:39:47Z
    windowEnd: 1_766_894_494, // 2025-12-28T04:01:34Z
    reason: REASON,
    evidenceUrls: [
      "https://etherscan.io/tx/0x7014ed8ca2b1537276bd37058cb54c3ebdc44c998714c59b203097b72a56966f",
      "https://etherscan.io/tx/0x9e0b9b3f05d4a40aadd0528666b878fcc0a222e7ddb4ad1700658ec0730bd363",
      "https://www.coingecko.com/en/coins/noon-usn",
    ],
    reviewedAt: REVIEWED_AT,
  },
  {
    coinId: "usn-noon",
    direction: "above",
    windowStart: 1_771_065_524, // 2026-02-14T10:38:44Z
    windowEnd: 1_771_104_920, // 2026-02-14T21:35:20Z
    reason: REASON,
    evidenceUrls: [
      "https://starkscan.co/tx/0x07d34fc678b61239d32725b01bfd2bb6d7669b58d2f782e98e6631b0315106c9",
      "https://starkscan.co/tx/0x0273de25b5c85ca7d851b3cbf1824565506632b03cf4f9818d4b356fa86ddea3",
      "https://www.coingecko.com/en/coins/noon-usn",
    ],
    reviewedAt: REVIEWED_AT,
  },
  {
    coinId: "usn-noon",
    direction: "above",
    windowStart: 1_772_453_730, // 2026-03-02T12:15:30Z
    windowEnd: 1_772_471_721, // 2026-03-02T17:15:21Z
    reason: REASON,
    evidenceUrls: [
      "https://starkscan.co/tx/0x04c69b971c345f9774d24495062f50d7eda09d661ca67e8517e0ccafcded9b31",
      "https://starkscan.co/tx/0x04fdf45b0020118046ec7de859377cfe968910de8361644ab2afbabc3eb2ac93",
      "https://www.coingecko.com/en/coins/noon-usn",
    ],
    reviewedAt: REVIEWED_AT,
  },
  {
    coinId: "dola-inverse-finance",
    direction: "below",
    windowStart: 1_707_602_628, // 2024-02-10T22:03:48Z (stored start − 2h)
    windowEnd: 1_707_660_185, // 2024-02-11T14:03:05Z (stored end + 2h)
    reason:
      "CoinGecko last-trade print artifact: one 0.101649 DOLA sample with no further sample for ~12h; no observed venue printed below 0.96 in the window and a 44,133 DOLA Curve DOLA/FRAXBP trade executed at 0.995317 (block 19201299).",
    evidenceUrls: [
      "https://etherscan.io/tx/0xd993da53705884ec3fab6b6262f52ebbab570858bcf345830b7f387a5de12474",
      "https://www.coingecko.com/en/coins/dola-usd",
    ],
    reviewedAt: "2026-10-17",
  },
  {
    coinId: "dola-inverse-finance",
    direction: "above",
    windowStart: 1_678_780_927, // 2023-03-14T08:02:07Z (stored start − 2h)
    windowEnd: 1_678_806_236, // 2023-03-14T15:03:56Z (stored end + 2h)
    reason:
      "CoinGecko last-trade print artifact: 1.540/1.568/1.645 DOLA samples between 09:57Z and 12:01Z; executed Curve trades in the same window printed 0.9953-0.9965 (20,000 DOLA -> 19,910.22 USDC at block 16826133).",
    evidenceUrls: [
      "https://etherscan.io/tx/0x47a9e16ccb59edd396a26ca5ef15978db8c6074393f0e4e3611e79cf6fbdedb1",
      "https://www.coingecko.com/en/coins/dola-usd",
    ],
    reviewedAt: "2026-10-17",
  },
  // 2026-10-30 verified plausibility review (t5). These windows record the
  // reviewed artifact conclusion so a later bounded replay cannot recreate the
  // removed rows. Venue forensics and the sealed-DDR check remain deletion
  // preconditions in the runbook; a registry entry alone does not authorize it.
  {
    coinId: "alusd-alchemix",
    direction: "below",
    windowStart: 1_616_187_644, // 2021-03-19T21:00:44Z
    windowEnd: 1_621_680_956, // 2021-05-22T10:55:56Z
    reason:
      "CoinGecko/DefiLlama alUSD 2021 series is one degenerate feed: a 0.0602 all-time low on a ~$200M 1:1-redeemable CDP token, whipsawing 30-65% per day while DAI, USDC, LUSD, FRAX and USDP stayed within ~1.6% of par; no economic-size trade printed at the stored discounts.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:alchemix-usd?start=1615500000&span=70&period=1d",
      "https://defillama.com/token/alusd",
      "https://www.coingecko.com/en/coins/alchemix-usd",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "alusd-alchemix",
    direction: "above",
    windowStart: 1_616_191_262, // 2021-03-19T22:01:02Z
    windowEnd: 1_617_946_447, // 2021-04-09T05:34:07Z
    reason:
      "Same alUSD feed printing 2.1274 and 1.8815 against par for a token mintable at ~$1; the prints also sit above Pharos's own 1.19 USD ceiling and no venue traded at the premium.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:alchemix-usd?start=1616351380&span=20&period=1h",
      "https://www.gate.io/zh/price/alchemix-usd-alusd",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "cadc-cad-coin",
    direction: "above",
    windowStart: 1_637_618_400, // 2021-11-22T22:00:00Z
    windowEnd: 1_664_676_000, // 2022-10-02T02:00:00Z
    reason:
      "CoinGecko's cad-coin native series alternates between the USD print and an FX-scaled print (USD/CAD applied twice); CADC redeems 1:1 for CAD at ATB Financial, so the 38-86% premium for eleven months is impossible and every stored row divides back to DefiLlama's same-day USD print within 0.4%.",
    evidenceUrls: [
      "https://api.frankfurter.app/2021-11-01..2022-10-14?from=USD&to=CAD",
      "https://coins.llama.fi/chart/coingecko:cad-coin?start=1636848000&span=340&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "dgld-gold-token-sa",
    direction: "above",
    windowStart: 1_771_879_557, // 2026-02-23T20:45:57Z
    windowEnd: 1_772_051_457, // 2026-02-25T20:30:57Z
    reason:
      "Upstream DGLD quote printed ~2.03-2.06x gold spot (10,591 vs 5,140-5,227 USD/oz) on 2026-02-23/24 while the token count stayed at 1,603.69; a 1-oz claim cannot trade at twice spot and the issuer's 2026-02-23 exploit produced downside prints, not a premium.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1771886757/coingecko:gold-token-sa-dgld-tokenized-gold",
      "https://dgld.ch/news/post-incident-report-february-2026-exploit",
      "https://congthuong.vn/gia-vang-hom-nay-ngay-24-2-lap-dinh-3-tuan-qua-444035.media",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "dgld-gold-token-sa",
    direction: "below",
    windowStart: 1_771_826_531, // 2026-02-23T06:02:11Z
    windowEnd: 1_771_894_974, // 2026-02-24T01:02:54Z
    reason:
      "Companion 0.5037x/0.7950x prints from the same broken DGLD provider series on 2026-02-23; gold spot and peer tokens (PAXG 5,257, XAUT 5,216, XNK 5,239) never printed there.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1771886757/coingecko:gold-token-sa-dgld-tokenized-gold",
      "https://dgld.ch/news/post-incident-report-february-2026-exploit",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "idrt-rupiah-token",
    direction: "above",
    windowStart: 1_597_269_600, // 2020-08-12T22:00:00Z
    windowEnd: 1_597_370_400, // 2020-08-14T02:00:00Z
    reason:
      "CoinGecko IDR tape printed 1.70 IDR against a 1.0 peg for one day and reverted; CMC's day series tops out near 1.007 IDR and no IDRT pool printed the premium.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=4702&convertId=2781&timeStart=1597104000&timeEnd=1597449600",
      "https://coins.llama.fi/chart/coingecko:rupiah-token?start=1597100000&span=40&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "idrt-rupiah-token",
    direction: "above",
    windowStart: 1_615_240_800, // 2021-03-08T22:00:00Z
    windowEnd: 1_615_341_600, // 2021-03-10T02:00:00Z
    reason:
      "The same IDRT IDR tape printed 1.798 IDR for one day (2021-03-09) and reverted; CMC's day series shows no print near the implied 0.000124 USD.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=4702&convertId=2781&timeStart=1615075200&timeEnd=1615420800",
      "https://coins.llama.fi/chart/coingecko:rupiah-token?start=1614900000&span=30&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "idrt-rupiah-token",
    direction: "below",
    windowStart: 1_763_416_800, // 2025-11-17T22:00:00Z
    windowEnd: 1_764_381_600, // 2025-11-29T02:00:00Z
    reason:
      "CoinGecko's IDR tape printed 0.1527, 0.0291 and 0.0756 against a 1.0 peg and reverted within hours; every aggregatable IDRT pool held $4.90-$46 and the Uniswap-v4 BSC pool that fed the tape was created at the exact onset, while market cap moved only with the price leg and circulating supply stayed at 173,856,905,811 tokens.",
    evidenceUrls: [
      "https://api.coingecko.com/api/v3/coins/rupiah-token/market_chart/range?vs_currency=idr&from=1763251200&to=1764201600",
      "https://api.geckoterminal.com/api/v2/networks/bsc/tokens/0x66207e39bb77e6b99aab56795c7c340c08520d83/pools",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "gusd-gemini",
    direction: "above",
    windowStart: 1_539_243_835, // 2018-10-11T07:43:55Z
    windowEnd: 1_540_828_107, // 2018-10-29T15:48:27Z
    reason:
      "Gemini Dollar 2018 single prints of 1.7254 and 1.3578 against a 1.0 peg, absent from the Yahoo/aggregator daily series and reverting immediately; no venue traded at the premium.",
    evidenceUrls: [
      "https://query1.finance.yahoo.com/v8/finance/chart/GUSD-USD?period1=1539043200&period2=1540944000&interval=1d",
      "https://coincodex.com/crypto/gemini-dollar/",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "mim-abracadabra",
    direction: "below",
    windowStart: 1_723_599_067, // 2024-08-14T01:31:07Z
    windowEnd: 1_723_714_343, // 2024-08-15T09:32:23Z
    reason:
      "MIM single wick prints of 0.5432 and 0.2497 on 2024-08-14/15 reverted within an hour; CoinGecko hourly series for both MIM contracts prints par around them and no pool traded at the discount.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/ethereum:0x99d8a9c45b2eca8864373a26d1459e3dff1e17f3?start=1723507200&span=72&period=1h",
      "https://coins.llama.fi/chart/arbitrum:0xFEa7a6a0B346362BF88A9e4A88416B77a57D6c2A?start=1723593600&span=30&period=1h",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "susd-synthetix",
    direction: "above",
    windowStart: 1_570_158_017, // 2019-10-04T03:00:17Z
    windowEnd: 1_570_179_730, // 2019-10-04T09:02:10Z
    reason:
      "sUSD 2019-10-04 single 1.9504 print against a 1.0 peg; the hourly sUSD/NUSD series and the historical price endpoint print ~par around it.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:nusd?period=1h&start=1570140000&span=40",
      "https://coins.llama.fi/prices/historical/1570165217/ethereum:0x57Ab1ec28D129707052df4dF418D58a2D46d5f51",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "dola-inverse-finance",
    direction: "above",
    windowStart: 1_636_795_459, // 2021-11-13T09:24:19Z
    windowEnd: 1_636_820_694, // 2021-11-13T16:24:54Z
    reason:
      "DOLA 2021-11-13 single 1.8710 print against a 1.0 peg; DefiLlama historical samples around it are ~1.00 and the reviewed 2023/2024 DOLA windows establish the same CoinGecko last-trade artifact class.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1636802659/",
      "https://coins.llama.fi/chart/ethereum:0x865377367054516e17014CcdED1e7d814EDC9ce4?start=1636588800&span=7&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "usdg-paxos",
    direction: "above",
    windowStart: 1_738_188_231, // 2025-01-29T22:03:51Z
    windowEnd: 1_738_206_230, // 2025-01-30T03:03:50Z
    reason:
      "USDG 2025-01-30 single 1.6544 print against a 1.0 peg; the DefiLlama 1h series prints par either side and the neighboring 1.2960 row is the same provider glitch.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:global-dollar?start=1738191600&span=30&period=1h&searchWidth=1h",
      "https://investors.defillama.com/token/USDG",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "a7a5-old-vector",
    direction: "below",
    windowStart: 1_755_208_800, // 2025-08-14T22:00:00Z
    windowEnd: 1_756_778_400, // 2025-09-02T02:00:00Z
    reason:
      "A7A5 printed 0.000844 against its 1.0 native reference during the 2025-08 sanction volatility while the provider's daily series and independent marks stayed near $0.012; the stored -9992 bps is a single-feed artifact, not a real depeg.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:a7a5?start=1754006400&span=70&period=1d",
      "https://www.coindesk.com/policy/2025/08/14/ofac-sanctions-crypto-network-behind-ruble-backed-stablecoin-and-shuttered-exchange-garantex",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "uusd-youves",
    direction: "above",
    windowStart: 1_687_294_886, // 2023-06-20T21:01:26Z
    windowEnd: 1_687_312_879, // 2023-06-21T02:01:19Z
    reason:
      "youves uUSD's 2023-06-20 single 1.8890 print against a 1.0 peg; the hourly series prints ~1.00 adjacent and no pool traded at the premium.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:youves-uusd?start=1687219200&span=24&period=1h",
      "https://www.coinlore.com/coin/youves-uusd/historical-data",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "eurc-circle",
    direction: "below",
    windowStart: 1_670_623_200, // 2022-12-09T22:00:00Z
    windowEnd: 1_670_896_800, // 2022-12-13T02:00:00Z
    reason:
      "EURC's 2022-12-10 single 0.0501 print against a 1.0 EUR peg (EUR/USD 1.05); the daily EURC series prints ~1.00 and the ECB reference confirms 1.05, so the print is a provider artifact rather than an economic depeg.",
    evidenceUrls: [
      "https://api.frankfurter.app/2022-12-09?from=EUR&to=USD",
      "https://coins.llama.fi/chart/coingecko:euro-coin?start=1670457600&span=10&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "usdo-openeden",
    direction: "above",
    windowStart: 1_745_201_079, // 2025-04-21T02:04:39Z
    windowEnd: 1_745_226_280, // 2025-04-21T09:04:40Z
    reason:
      "OpenEden USDO's 2025-04-21 single 2.6798 print against a 1.0 peg; CoinGecko/CMC daily series print ~1.00 and the pool set shows no premium.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=36067&convertId=2781&timeStart=1745000000&timeEnd=1745330000",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x8238884ec9668ef77b90c6dff4d1a9f4f4823bfe/pools",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "tryb-bilira",
    direction: "below",
    windowStart: 1_742_594_400, // 2025-03-21T22:00:00Z
    windowEnd: 1_743_040_800, // 2025-03-27T02:00:00Z
    reason:
      "BiLira's 2025-03-22 native TRY print of 0.0662 against a 1.0 TRY peg (0.00037 USD vs a 0.0252 USD CMC close); the ECB USD/TRY reference and the provider's own daily series show a single-feed artifact, not a -93% discount.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=5181&convertId=2781&timeStart=1742515200&timeEnd=1743033600&interval=1d",
      "https://api.frankfurter.app/2025-03-22?from=USD&to=TRY",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "tryb-bilira",
    direction: "above",
    windowStart: 1_751_666_400, // 2025-07-04T22:00:00Z
    windowEnd: 1_751_853_600, // 2025-07-07T02:00:00Z
    reason:
      "BiLira's 2025-07-05 +26.95% print on a TRY peg; CMC's daily close is flat at 0.0251 and the native/USD series never leaves the FX band.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=5181&convertId=2781&timeStart=1751500800&timeEnd=1751932800&interval=1d",
      "https://api.frankfurter.app/2025-07-05?from=USD&to=TRY",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "msusd-metronome",
    direction: "above",
    windowStart: 1_755_169_258, // 2025-08-14T11:00:58Z
    windowEnd: 1_755_187_264, // 2025-08-14T16:01:04Z
    reason:
      "msUSD's 2025-08-14 single-hour 1.4825 sample appears as an isolated tick between parity readings in the provider's own series; the row lasts exactly one interval.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1755176404/ethereum:0xab5eb14c09d416f0ac63661e57edb7aecdb9befa",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "msusd-metronome",
    direction: "above",
    windowStart: 1_760_605_389, // 2025-10-16T09:03:09Z
    windowEnd: 1_760_623_372, // 2025-10-16T14:02:52Z
    reason:
      "msUSD's 2025-10-16 single-hour 3.4314 sample is an isolated provider tick between parity readings; the 1h series prints par either side.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/ethereum:0xab5eb14c09d416f0ac63661e57edb7aecdb9befa?start=1760580000&span=60&period=1h",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "xnk-kinka",
    direction: "above",
    windowStart: 1_735_733_336, // 2025-01-01T12:08:56Z
    windowEnd: 1_735_751_063, // 2025-01-01T17:04:23Z
    reason:
      "XNK's 2025-01-01 55-minute 1.8413x gold-spot print (4,846.93 vs 2,632.29 per token) while the provider's own daily series placed XNK at 2,619.54 that day; no pool or peer corroborated the spike.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:kinka?start=1735516800&span=3&period=1d",
      "https://coins.llama.fi/chart/coingecko:pax-gold?start=1735603200&span=3&period=1d",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "eurs-stasis",
    direction: "above",
    windowStart: 1_737_237_600, // 2025-01-18T22:00:00Z
    windowEnd: 1_737_424_800, // 2025-01-21T02:00:00Z
    reason:
      "EURS's 2025-01-19 native print of 1.2322 against a 1.0 EUR peg while the published USD price was 1.031; a single CoinGecko soft quote, not an economic +23% premium.",
    evidenceUrls: [
      "https://api.coingecko.com/api/v3/coins/stasis-eurs/market_chart/range?vs_currency=usd&from=1737244800&to=1737374400",
    ],
    reviewedAt: "2026-10-30",
  },
  // 2026-10-30 t5-w3 verified plausibility review (second wave). The four
  // tracked-coin entries below record reviewed artifact verdicts; the
  // untracked RAI/IRON/RUBT/GOLD-VRO rows cannot be registered here because
  // the corpus rejects ids absent from canonical-order.json.
  {
    coinId: "axcnh-anchorx",
    direction: "below",
    windowStart: 1_785_808_966, // 2026-08-04T02:02:46Z (stored start − 2h)
    windowEnd: 1_785_844_983, // 2026-08-04T12:03:03Z (stored end + 2h)
    reason:
      "CoinGecko native-CNY quote artifact: vs_currencies=cny returned 0.4717-0.4714 while the same provider's USD feed pinned AxCNH at $0.1438-0.1453 (=0.985 CNH, −148 bps) through 04:02-10:03 UTC; no supply change (5,627,925 -> 5,685,720 USD) and a 346-day USD range of 0.1363-0.1505.",
    evidenceUrls: [
      "https://pharos.watch/depeg/axcnh-2026-08-04/",
      "https://coinmarketcap.com/currencies/axcnh/",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "satusd-river",
    direction: "below",
    windowStart: 1_764_201_687, // 2025-11-27T00:01:27Z (stored start − 2h)
    windowEnd: 1_764_237_693, // 2025-11-27T10:01:33Z (stored end + 2h)
    reason:
      "CoinGecko satUSD hourly series carries one 0.6488937042791159 sample at 07:00Z bracketed by 0.9759037 and 0.9950772; the episode is a routine ~2% discount that the single-point backfill peak raised to −3511 bps.",
    evidenceUrls: [
      "https://api.coingecko.com/api/v3/coins/satoshi-stablecoin/market_chart/range?vs_currency=usd&from=1764201600&to=1764288000",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "jpyc-jpyc",
    direction: "above",
    windowStart: 1_778_552_331, // 2026-05-12T02:18:51Z (stored start − 2h)
    windowEnd: 1_780_075_277, // 2026-05-29T17:21:17Z (stored end + 2h)
    reason:
      "Catalog mis-attribution: from 2026-05-11 to 2026-05-29 the current JPYC row carried the deprecated JPYC v2 geckoId 'jpy-coin', so the primary CoinGecko lane published that token's ~$0.0076 quote against the current coin's 0.00634 peg reference for 17.5 days; the coin's own contract held par and the +2102 bps 'recovery' is the catalog revert.",
    evidenceUrls: [
      "https://www.coingecko.com/en/coins/jpy-coin",
      "https://coins.llama.fi/prices/historical/1778803200/ethereum:0xe7c3d8c9a439fede00d2600032d5db0be71c3c29",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "usdt-tether",
    direction: "below",
    windowStart: 1_533_490_538, // 2018-08-05T17:35:38Z (cluster start − 2h)
    windowEnd: 1_534_238_686, // 2018-08-14T09:24:46Z (cluster end + 2h)
    reason:
      "USDT's 2018-08-05..08-14 hourly CoinGecko series prints 0.7518-0.9850 against a $1 peg while the verified 2018 low was $0.9251 and the same hours print TUSD 1.2346 / sUSD 0.8255; the two-point confirmation was satisfied by two consecutive corrupted samples, not a market depeg.",
    evidenceUrls: [
      "https://www.coinlore.com/coin/tether/historical-data",
      "https://www.caixinglobal.com/2018-10-16/dollar-pegged-cryptocurrency-drops-to18-month-low-on-transparency-concerns-101335654.html",
    ],
    reviewedAt: "2026-10-30",
  },
  // 2026-10-30 t5-w4 verified plausibility review (fourth lane). Below-peg
  // single-feed episodes the current backfill replay would otherwise recreate.
  {
    coinId: "gusd-gemini",
    direction: "below",
    windowStart: 1_538_134_511, // 2018-09-28T11:35:11Z (stored cluster start − 2h)
    windowEnd: 1_538_192_117, // 2018-09-29T03:35:17Z (stored cluster end + 2h)
    reason:
      "GUSD's 2018-09-28 hourly series flips 0.78↔1.00 three times in 12 hours while the daily series closes near par and CoinCodex's GUSD low carries the same 0.7805 print; an 18-day-old 1:1 redeemable dollar had no venue-level 22% discount.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:gemini-dollar?start=1538092800&span=72&period=1h",
      "https://coincodex.com/crypto/gemini-dollar/",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "idrt-rupiah-token",
    direction: "below",
    windowStart: 1_596_319_200, // 2020-08-01T22:00:00Z (stored start − 2h)
    windowEnd: 1_596_506_400, // 2020-08-04T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko's IDR tape oscillated hourly between two discrete levels (4.5e-05 ↔ 6.9e-05) around the 2020-08-02/03 print; CoinMarketCap's day series stays near the 1.0 IDR peg and no IDRT pool printed the discount.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=4702&convertId=2781&timeStart=1596326400&timeEnd=1596499200",
      "https://coins.llama.fi/chart/coingecko:rupiah-token?start=1596240000&span=72&period=1h",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "idrt-rupiah-token",
    direction: "below",
    windowStart: 1_620_079_200, // 2021-05-03T22:00:00Z (stored start − 2h)
    windowEnd: 1_622_080_800, // 2021-05-27T02:00:00Z (stored end + 2h)
    reason:
      "The 2021-05-18 IDR print (4.8779e-05) is one day between two par closes; the hourly tape interleaves 4.8-5.4e-05 with 6.70-6.90e-05 before reverting permanently to peg, so the −3003 bps peak is a feed step, not a market discount.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3/cryptocurrency/historical?id=4702&convertId=2781&timeStart=1620086400&timeEnd=1622073600",
      "https://coins.llama.fi/chart/coingecko:rupiah-token?start=1620000000&span=200&period=1h",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "msusd-metronome",
    direction: "below",
    windowStart: 1_759_975_374, // 2025-10-09T02:02:54Z (stored start − 2h)
    windowEnd: 1_759_993_382, // 2025-10-09T07:03:02Z (stored end + 2h)
    reason:
      "One isolated 0.427908 msUSD provider sample between 0.997375 and 0.998349 readings; the day's own aggregate never left par (0.9984137) and there was no redemption run or issuer report.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:metronome-synth-usd?start=1759953600&span=12&period=1h",
      "https://coins.llama.fi/prices/historical/1759982343/ethereum:0xab5eb14c09d416f0ac63661e57edb7aecdb9befa",
    ],
    reviewedAt: "2026-10-30",
  },
  {
    coinId: "susd-synthetix",
    direction: "below",
    windowStart: 1_584_479_265, // 2020-03-17T21:07:45Z (stored start − 2h)
    windowEnd: 1_584_547_736, // 2020-03-18T16:08:56Z (stored end + 2h)
    reason:
      "sUSD's 2020-03-17/18 hourly series is a 0.44↔0.98 square wave while the daily closes are 1.02-1.06; the stored −5701 bps peak is one step of that feed, not a sustained 57% discount.",
    evidenceUrls: [
      "https://coins.llama.fi/chart/coingecko:nusd?period=1h&start=1584400000&span=72",
      "https://coins.llama.fi/prices/historical/1584518944/coingecko:nusd",
    ],
    reviewedAt: "2026-10-30",
  },
  // 2026-10-31 #1802 held-row review (owner go). Windows are the stored
  // episode union plus the runbook's ±2h edge-drift margin; the reviewed rows
  // are deleted only after this registry deploys.
  {
    coinId: "usdc-circle",
    direction: "below",
    windowStart: 1_538_659_882, // 2018-10-04T13:31:22Z (cluster start − 2h)
    windowEnd: 1_538_780_623, // 2018-10-05T23:03:43Z (cluster end + 2h)
    reason:
      "CoinGecko/DefiLlama USDC coverage-start series: the first 2018-10-04/05 hourly samples print 0.7859, 0.8964 and 0.8650 against a $1 peg for an eight-day-old 1:1 mint; the 0.7859 trough is a single sample bracketed by ~0.94-0.98, the daily series closes at 1.00624, and no 2018 USDC history records a sub-$0.88 print.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1538685090/coingecko:usd-coin",
      "https://coins.llama.fi/prices/historical/1538706690/coingecko:usd-coin",
      "https://www.coingecko.com/en/coins/usd-coin",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "usdc-circle",
    direction: "above",
    windowStart: 1_538_695_885, // 2018-10-04T23:31:25Z (cluster start − 2h)
    windowEnd: 1_538_759_015, // 2018-10-05T17:03:35Z (cluster end + 2h)
    reason:
      "Same 2018-10-04/05 coverage-start feed oscillates 1.0100 -> 0.8964 -> 1.0735 -> 0.8650 within a day; the 1.0735 print is one unreconfirmed sample between two below-peg artifacts, the daily series stays near $1, and contemporaneous press records only a modest premium, not a 7.35% spike.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1538703085/coingecko:usd-coin",
      "https://coins.llama.fi/prices/historical/1538751815/coingecko:usd-coin",
      "https://www.coingecko.com/en/coins/usd-coin",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "usda-avalon",
    direction: "below",
    windowStart: 1_733_461_282, // 2024-12-06T05:01:22Z (stored start − 2h)
    windowEnd: 1_733_479_308, // 2024-12-06T10:01:48Z (stored end + 2h)
    reason:
      "CoinGecko hourly single-sample artifact: USDA prints 0.753758 for one 60-minute sample on 2024-12-06 (startPrice == peakPrice) and recovers to 1.001046; CoinMarketCap's daily bar that day never traded below 1.000534 and Pharos's own daily series prints 1.00232, so no market recorded a 25% discount.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=35368&convertId=2781&interval=1d&timeStart=1733270400&timeEnd=1733788800",
      "https://coins.llama.fi/chart/ethereum:0x8a60e489004ca22d775c5f2c657598278d17d9c2?start=1733270400&span=7&period=1d",
      "https://www.coingecko.com/en/coins/usda-2",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "brz-transfero",
    direction: "below",
    windowStart: 1_685_829_600, // 2023-06-03T22:00:00Z (stored start − 2h)
    windowEnd: 1_686_448_800, // 2023-06-11T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko native-BRL backfill artifact: 0.4349 -> 0.0577 (-9423 bps) on 2023-06-04..11 while CoinMarketCap's daily low is 0.19183 USD and the implied 3.06 BRL/USD start is outside the 4.87-5.21 band; the row recovers to 0.9988.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=4139&convertId=2781&interval=1d&timeStart=1675209600&timeEnd=1698796800",
      "https://coins.llama.fi/prices/historical/1685836800/ethereum:0x01d33fd36ec67c6ada32cf36b31e88ee190b1839",
      "https://www.coingecko.com/en/coins/brz",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "brz-transfero",
    direction: "above",
    windowStart: 1_692_050_400, // 2023-08-14T22:00:00Z (stored start − 2h)
    windowEnd: 1_692_324_000, // 2023-08-18T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko native-BRL backfill artifact: the 1.2060 (+2060 bps) peak on 2023-08-15..16 is not present in CoinMarketCap's 0.20-0.21 USD range, and the provider series itself returns to 0.9882.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=4139&convertId=2781&interval=1d&timeStart=1675209600&timeEnd=1698796800",
      "https://coins.llama.fi/prices/historical/1692057600/ethereum:0x01d33fd36ec67c6ada32cf36b31e88ee190b1839",
      "https://www.coingecko.com/en/coins/brz",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "brz-transfero",
    direction: "above",
    windowStart: 1_693_087_200, // 2023-08-26T22:00:00Z (stored start − 2h)
    windowEnd: 1_694_311_200, // 2023-09-10T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko native-BRL backfill artifact: 1.5450 -> 1.7845 (+7845 bps) on 2023-08-27..09-10 while CoinMarketCap's daily bars stay at 0.2030-0.2043 USD; the 4.87 implied FX places the print in the BRL band but the premium has no venue support.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=4139&convertId=2781&interval=1d&timeStart=1675209600&timeEnd=1698796800",
      "https://coins.llama.fi/prices/historical/1693094400/ethereum:0x01d33fd36ec67c6ada32cf36b31e88ee190b1839",
      "https://www.coingecko.com/en/coins/brz",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "brz-transfero",
    direction: "above",
    windowStart: 1_694_642_400, // 2023-09-13T22:00:00Z (stored start − 2h)
    windowEnd: 1_695_348_000, // 2023-09-22T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko native-BRL backfill artifact: 1.1534 -> 1.3961 (+3961 bps) on 2023-09-14..22 while CoinMarketCap's 2023-09-20 bar is 0.20444-0.20499 USD; no economic-size trade printed at the stored premium.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=4139&convertId=2781&interval=1d&timeStart=1675209600&timeEnd=1698796800",
      "https://coins.llama.fi/prices/historical/1694649600/ethereum:0x01d33fd36ec67c6ada32cf36b31e88ee190b1839",
      "https://www.coingecko.com/en/coins/brz",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "brz-transfero",
    direction: "above",
    windowStart: 1_696_284_000, // 2023-10-02T22:00:00Z (stored start − 2h)
    windowEnd: 1_696_903_200, // 2023-10-10T02:00:00Z (stored end + 2h)
    reason:
      "CoinGecko native-BRL backfill artifact: 1.0577 -> 1.4952 (+4952 bps) on 2023-10-03..09 while CoinMarketCap's daily range is 0.192-0.198 USD every day and the row recovers to 0.9938.",
    evidenceUrls: [
      "https://api.coinmarketcap.com/data-api/v3.1/cryptocurrency/historical?id=4139&convertId=2781&interval=1d&timeStart=1675209600&timeEnd=1698796800",
      "https://coins.llama.fi/prices/historical/1696291200/ethereum:0x01d33fd36ec67c6ada32cf36b31e88ee190b1839",
      "https://www.coingecko.com/en/coins/brz",
    ],
    reviewedAt: "2026-10-31",
  },
  // cgUSD row 36826 (2024-05-05) is a real episode and is deliberately left out.
  {
    coinId: "cgusd-cygnus-finance",
    direction: "below",
    windowStart: 1_714_061_376, // 2024-04-25T16:09:36Z (stored start − 2h)
    windowEnd: 1_714_090_165, // 2024-04-26T00:09:25Z (stored end + 2h)
    reason:
      "CoinGecko hourly dust-pool print: cgUSD's 0.784300 low on 2024-04-25 is a 4-hour quote from a Uniswap V2 pool with 1 LP and ~$0.027 reserve; the only nearby swap was 5.42 cgUSD an hour before the print, the daily close is 0.99512, and the token mints 1:1 for USDC.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1714068576/base:0xca72827a3d211cfd8f6b00ac98824872b72cab49",
      "https://base.blockscout.com/block/13637662",
      "https://p.cash/en/coins/cygnus-finance-global-usd",
      "https://lbank.info/price/cygnus-finance-global-usd/historical-data",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "cgusd-cygnus-finance",
    direction: "below",
    windowStart: 1_759_158_200, // 2025-09-29T15:03:20Z (stored start − 2h)
    windowEnd: 1_759_176_160, // 2025-09-29T20:02:40Z (stored end + 1h, capped before row 37214)
    reason:
      "CoinGecko hourly stale/dust-pool print: cgUSD's 0.724326 low on 2025-09-29 sits in a 16:29-17:29Z window with zero cgUSD transfers on Base; the same dust pool took a 0.000410 cgUSD swap 22 minutes before CoinGecko's all-time-low timestamp, the real Curve pool traded 0.9925-0.9927 that afternoon, and the daily close is 0.98917.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1759165136/base:0xca72827a3d211cfd8f6b00ac98824872b72cab49",
      "https://base.blockscout.com/block/36173204",
      "https://base.blockscout.com/block/36187894",
      "https://p.cash/en/coins/cygnus-finance-global-usd",
    ],
    reviewedAt: "2026-10-31",
  },
  {
    coinId: "usdx-hex-trust",
    direction: "below",
    windowStart: 1_749_222_075, // 2025-06-06T15:01:15Z (stored start − 2h)
    windowEnd: 1_749_272_471, // 2025-06-07T05:01:11Z (stored end + 2h)
    reason:
      "CoinGecko pool-only feed artifact: USDX's 0.5355 (-4645 bps) peak is four hourly samples (0.5409 -> 0.5355) from two Enosys V3 pools whose 24h volume was $172/$27 and are flagged stale/anomaly; no economic-size trade printed at the discount and the price snaps back to 0.9966 in the next sample.",
    evidenceUrls: [
      "https://coins.llama.fi/prices/historical/1749257945/coingecko:hex-trust-usdx",
      "https://flare-explorer.flare.network/address/0x0319e3068d6597abb57d23a00bb3620549001b8d",
      "https://flare-explorer.flare.network/address/0x081a6ff0621cae3bba91b73d786d2907e43da22a",
      "https://www.coingecko.com/en/coins/hex-trust-usdx/tickers",
    ],
    reviewedAt: "2026-10-31",
  },
  // 2026-12-25 Operator-approved (DEC-20261225-5, D9) multi-reviewer Path-A
  // artifact suppressions (44 Opus+Neon dual-verified + 2 Astra tie-break
  // confirmed = 46 events across 16 non-overlapping ±2h windows).
  {
    coinId: "alusd-alchemix",
    direction: "below",
    windowStart: 1_621_769_810, // 2021-05-23T11:36:50Z (#55427 start − 2h)
    windowEnd: 1_621_786_385, // 2021-05-23T16:13:05Z (#55427 end + 2h)
    reason:
      "CoinGecko alUSD 2021 feed artifact (#55427, -300 bps): alUSD was Ethereum-only in May 2021 and full on-chain Transfer/Swap decoding across blocks 12490302..12491573 found 19 Curve swaps ($15.22M) clearing 0.9972-1.0001 with zero trades below 0.9900.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x5c76b5f9b6996bfa4593b8648391718aae7aad5d88e5e4903fa28fe963e4ed0f",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "alusd-alchemix",
    direction: "above",
    windowStart: 1_621_789_684, // 2021-05-23T17:08:04Z (#55430 start − 2h)
    windowEnd: 1_621_807_348, // 2021-05-23T22:02:28Z (#55430 end + 2h)
    reason:
      "CoinGecko alUSD 2021 feed artifact (#55430, +176 bps): alUSD was Ethereum-only in May 2021 and full on-chain decoding across blocks 12491844..12493192 found 26 swaps ($2.78M) topping out at 0.9998 with zero upside trades above 1.0100.",
    evidenceUrls: [
      "https://etherscan.io/tx/0xb703afd232e8bbba095b2a707ca498d38283a80d1695b31f5bf9db6072f0a2be",
      "https://etherscan.io/tx/0xaf7e4747ed15f82f1ef83880097b7855050d2a962dddcaa29d3666ff506ca1dd",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "alusd-alchemix",
    direction: "above",
    windowStart: 1_621_833_761, // 2021-05-24T05:22:41Z (#55432 start − 2h)
    windowEnd: 1_621_872_068, // 2021-05-24T16:01:08Z (#55433 end + 2h, merged adjacent ±2h windows)
    reason:
      "CoinGecko alUSD 2021 feed artifacts (#55432 +261 bps, #55433 +296 bps): alUSD was Ethereum-only in May 2021 and full on-chain decoding across overlapping blocks 12495126..12497974 found 36 swaps ($829k) topping out at 1.0008 with zero upside trades above 1.0100.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x7d00f33488d1c872cd1499373a6e3bba600502f18587d8f514bcf998e83ce049",
      "https://etherscan.io/tx/0x0f8eafc3212ce32a4e227172f514d15652054c841367f32cdb9e59b304a8f217",
      "https://etherscan.io/tx/0x1a1bddaf86a55c6822e6e799c5f1bc9c576936eb17a65887ea1028686c9fa112",
      "https://etherscan.io/tx/0xd63a8e30ba2fc81c4ddee48ccdd708be596fa273adc42f5028a0dd4c20494101",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "alusd-alchemix",
    direction: "below",
    windowStart: 1_624_633_338, // 2021-06-25T15:02:18Z (#55492 start − 2h)
    windowEnd: 1_624_651_376, // 2021-06-25T20:02:56Z (#55492 end + 2h)
    reason:
      "CoinGecko alUSD 2021 feed artifact (#55492, -307 bps): alUSD was Ethereum-only in June 2021 and full on-chain decoding across blocks 12703921..12705234 found 9 swaps ($14.5k) clearing >=0.9925 (0.9904 even at 1m Binance ETH low) with zero trades below 0.9900.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x1e489a68e10f795e9cf88abe47bd89210c63f29d2976c7de63c69c67e200fff7",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "alusd-alchemix",
    direction: "above",
    windowStart: 1_631_534_847, // 2021-09-13T12:07:27Z (#55611 start − 2h)
    windowEnd: 1_631_552_855, // 2021-09-13T17:07:35Z (#55611 end + 2h)
    reason:
      "CoinGecko alUSD 2021 feed artifact (#55611, +335 bps): alUSD was Ethereum-only in September 2021 and full on-chain decoding across blocks 13217258..13218623 found 2 swaps ($300k) clearing 0.9990-0.9994 with zero upside trades above 1.0100.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x1c41dad2847663cf7fb3cf3f6ebac5ca102e6369913f176c45b38cac62bed46f",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "alusd-alchemix",
    direction: "below",
    windowStart: 1_643_300_336, // 2022-01-27T16:18:56Z (#55753 start − 2h)
    windowEnd: 1_643_318_305, // 2022-01-27T21:18:25Z (#55753 end + 2h)
    reason:
      "CoinGecko alUSD 2022 feed artifact (#55753, -517 bps): alUSD was Ethereum-only in January 2022 and full on-chain decoding across blocks 14088719..14090101 found 3 Curve swaps ($934k) clearing 0.9987-0.9996 with zero trades below 0.9900.",
    evidenceUrls: [
      "https://etherscan.io/tx/0xfccd97de51a3e00de70d50702dc2e4229b185e3b88fe01149c873cd3df37f461",
      "https://etherscan.io/address/0x43b4fdfd4ff969587185cdb6f0bd875c5fc83f8c",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "gho-aave",
    direction: "below",
    windowStart: 1_706_724_452, // 2024-01-31T18:07:32Z (#27316 start − 2h)
    windowEnd: 1_706_742_471, // 2024-01-31T23:07:51Z (#27316 end + 2h)
    reason:
      "CoinGecko GHO feed artifact (#27316, -130 bps): GHO was Ethereum-only in January 2024 with no active CEX markets; all 15 in-window Ethereum swaps (and all 47 swaps in the 24h lookback) cleared >=0.9960 with zero trades below 0.9900.",
    evidenceUrls: [
      "https://etherscan.io/tx/0xe302fae81c91f62f0c9d96b528a4683b9fe4409ac9a4c943927e2eefe63d2430",
      "https://etherscan.io/tx/0x6173800935474091b1ed80a887ac3b67b82728dbeaada123fcd6f68bc4854740",
      "https://etherscan.io/tx/0x803bb1a1068a305d2c573d98509fe888e3c5d2497b012874331d831374fa0f20",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "gho-aave",
    direction: "below",
    windowStart: 1_711_541_624, // 2024-03-27T12:13:44Z (#27414 start − 2h)
    windowEnd: 1_711_559_643, // 2024-03-27T17:14:03Z (#27414 end + 2h)
    reason:
      "CoinGecko GHO feed artifact (#27414, -119 bps): GHO was Ethereum-only in March 2024; the only 2 in-window swaps cleared 0.9943-0.9970 and the 24h lookback GHO/GYD swap cleared at 0.9960 using contemporaneous Balancer GYD/USDC ($1.000020), with zero trades below 0.9900.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x3fa78d6c607b5b9ae1fe76aa357c6969a9f02fd8594f695a1fb1ae42a8f8981f",
      "https://etherscan.io/tx/0x678c700c88380547d5c99ea40d75c31ff75c171f471aa9264670d6adbb0d2d2d",
      "https://etherscan.io/tx/0x2218355545415de2cd0131e4ccd3fe15fd5220f52678bf406c70dfd34668469c",
      "https://etherscan.io/tx/0x68a83913f10e638731634e33a690cac3dd775128f19e54fb9dd5b8f7b6333812",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "reusd-resupply",
    direction: "below",
    windowStart: 1_773_733_566, // 2026-03-17T07:46:06Z (#87707 start − 2h)
    windowEnd: 1_773_878_471, // 2026-03-19T00:01:11Z (#87852 end + 2h, contiguous span covering 30 events #87707..#87852)
    reason:
      "CoinGecko scrvUSD mispricing artifact (30 live reUSD episodes #87707..#87852, -356 to -583 bps): reUSD had zero CEX listings and zero Uniswap v4 swaps across Ethereum blocks 24675813..24687815; all 41 Curve swaps cleared 0.9969-1.0038 and all 5 CoW swaps cleared 0.9942-1.0053 using verified ERC-4626 counter-asset NAVs.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x3d1d347b9e5f29a0a92055a093d10d49a2f353b99e072d8ce513a6fd169eb6e2",
      "https://etherscan.io/tx/0x0c21adc4581b58bbde0f594e2a423e91fe7651335b8cd1651a6f345cf24216d3",
      "https://etherscan.io/address/0xc522a6606bba746d7960404f22a3db936b6f4f50",
      "https://etherscan.io/address/0xed785af60bed688baa8990cd5c4166221599a441",
      "https://etherscan.io/address/0x48d670d189b4b48757992d36897bca6e3f889040",
      "https://etherscan.io/address/0xb0ef04ace97d350e24efa5139d2590d26a61a8dc",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "rlusd-ripple",
    direction: "below",
    windowStart: 1_759_302_096, // 2025-10-01T07:01:36Z (#26703 start − 2h)
    windowEnd: 1_759_320_140, // 2025-10-01T12:02:20Z (#26703 end + 2h)
    reason:
      "CoinGecko 2025-10-01T09:00Z batch conversion glitch (#26703, -107 bps): Ethereum swaps cleared 0.9998-1.0004 (85 swaps), Kraken/Bitstamp/Bybit/Bitget stayed >=0.9992, and XRPL had zero in-episode trades below 0.9900; CoinGecko retroactively scrubbed 09:00Z to 0.99949.",
    evidenceUrls: [
      "https://www.bitstamp.net/api/v2/ohlc/rlusdusd/?step=300&limit=80&start=1759302000",
      "https://api.kraken.com/0/public/Trades?pair=RLUSDUSD&since=1759305600000000000",
      "https://etherscan.io/tx/0x3c2c9c6b4e83e205752c6d8ca9b5904b110aa2c8f7546370e2b1c15e9e561213",
      "https://etherscan.io/tx/0x4f4fcbac3db19004f506a52578c28e5e4fc9cc50cd21a82ac6ff3bb6f6c96e35",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "usdo-openeden",
    direction: "below",
    windowStart: 1_759_302_136, // 2025-10-01T07:02:16Z (#36789 start − 2h)
    windowEnd: 1_759_320_136, // 2025-10-01T12:02:16Z (#36789 end + 2h)
    reason:
      "CoinGecko 2025-10-01T09:00Z batch conversion glitch (#36789, -209 bps): all 8 Ethereum USDO swaps executed at 0.9999-1.0002 USDC (0.9975 net of router fees) with zero Base or BSC swaps.",
    evidenceUrls: [
      "https://etherscan.io/tx/0x075fb8d3a7f75dbf34bc5a4d721f7f6e479fb372e7e872dbb06587ffb91f6d99",
      "https://etherscan.io/tx/0xc382f25eda802eb4a212ba9c121e301b45ff0237d898b24095f9531f5293af61",
      "https://www.coingecko.com/en/coins/openeden-open-dollar",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "usdp-paxos",
    direction: "below",
    windowStart: 1_710_900_098, // 2024-03-20T02:01:38Z (#41047 start − 2h)
    windowEnd: 1_710_918_110, // 2024-03-20T07:01:50Z (#41047 end + 2h)
    reason:
      "CoinGecko 2024-03-20T04:00Z single-bar BTC-lag glitch (#41047, -129 bps): all Ethereum swaps cleared 0.9994-1.0000 raw (>=0.9970 conservative USD bound), Binance USDPUSDT stayed 1.0000-1.0009 (implied USD >=0.9992), and Solana had zero trades.",
    evidenceUrls: [
      "https://api.binance.com/api/v3/klines?symbol=USDPUSDT&interval=5m&startTime=1710903600000&endTime=1710918000000",
      "https://api.exchange.coinbase.com/products/USDT-USD/candles?granularity=300&start=2024-03-20T03:00:00Z&end=2024-03-20T07:00:00Z",
      "https://etherscan.io/tx/0xcdab8f32767e16c03aa3537218347e4b0c876667ce8e5b6e6c71a0a9ce1c44d9",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "gusd-gemini",
    direction: "below",
    windowStart: 1_710_900_071, // 2024-03-20T02:01:11Z (#40576 start − 2h)
    windowEnd: 1_710_918_092, // 2024-03-20T07:01:32Z (#40576 end + 2h)
    reason:
      "CoinGecko 2024-03-20T04:00Z single-bar BTC-lag glitch (#40576, -124 bps): all 38 Ethereum transactions cleared 0.9992-1.0019 and Coinbase GUSD-USD traded 0.9980-1.0000 with zero trades below 0.9900.",
    evidenceUrls: [
      "https://api.exchange.coinbase.com/products/GUSD-USD/candles?granularity=300&start=2024-03-20T03:00:00Z&end=2024-03-20T07:00:00Z",
      "https://etherscan.io/tx/0x7333b606211196eba57c09ac6acc5b46cde3c21ee36a2587b3469e9fd1e7e469",
      "https://etherscan.io/tx/0x7c37fef208a23c747f2c02fdbe1398161b287b05b452543f4967f34c1f7db2cc",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "usd0-usual",
    direction: "above",
    windowStart: 1_736_795_015, // 2025-01-13T19:03:35Z (#27266 start − 2h)
    windowEnd: 1_736_813_017, // 2025-01-14T00:03:37Z (#27266 end + 2h)
    reason:
      "CoinGecko 2025-01-13T21:00Z single-bar BTC-lag glitch (#27266, +151 bps): all 89 Ethereum transactions (including 10 Curve USD0/USDC swaps at 0.9994-0.9999) cleared 0.9983-1.0002 with zero Arbitrum/Base/BSC upside trades above 1.0100.",
    evidenceUrls: [
      "https://etherscan.io/address/0x14100f81e33C33Ecc7CDac70181Fb45B6E78569F",
      "https://etherscan.io/tx/0x9c65865298b8fc9a5f426315d74189cd153e481be99426990fbfd4fbded4603f",
      "https://etherscan.io/tx/0xf327c6a69199bdf5ceedefe4c3f116a6eac4c4ecf9f8233284506844a6835697",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "pyusd-paypal",
    direction: "below",
    windowStart: 1_710_900_087, // 2024-03-20T02:01:27Z (#26590 start − 2h)
    windowEnd: 1_710_918_105, // 2024-03-20T07:01:45Z (#26590 end + 2h)
    reason:
      "CoinGecko 2024-03-20T04:00Z single-bar BTC-lag glitch (#26590, -132 bps, Astra tie-break confirmed): in-episode lows stayed >=0.9942 across Ethereum (0.9983), Coinbase (1.0000), Kraken PYUSDUSD (0.9993), Crypto.com (0.9995), and KuCoin (0.9942); the sole off-peg Kraken ETH/PYUSD print occurred 43m after episode closure.",
    evidenceUrls: [
      "https://api.exchange.coinbase.com/products/PYUSD-USD/candles?granularity=300&start=2024-03-20T03:00:00Z&end=2024-03-20T07:00:00Z",
      "https://api.kraken.com/0/public/Trades?pair=PYUSDUSD&since=1710903600000000000",
    ],
    reviewedAt: "2026-12-25",
  },
  {
    coinId: "usdp-paxos",
    direction: "above",
    windowStart: 1_634_956_168, // 2021-10-23T02:29:28Z (#40971 start − 2h)
    windowEnd: 1_634_974_273, // 2021-10-23T07:31:13Z (#40971 end + 2h)
    reason:
      "CoinGecko 2021-10-23T04:29Z single-bar artifact (#40971, +112 bps, Astra tie-break confirmed): Coinbase PAX-USDT printed 1.01 on a 0.01 tick while USDT/USD traded 0.9998-0.9999 (+98 to +99 bps USD, below 100 bps threshold), and Coinbase PAX-USD (<=1.0000) and Binance USDPUSDT (<=1.0004) stayed at par.",
    evidenceUrls: [
      "https://api.exchange.coinbase.com/products/PAX-USD/candles?granularity=300&start=2021-10-23T03:00:00Z&end=2021-10-23T07:00:00Z",
      "https://api.binance.com/api/v3/klines?symbol=USDPUSDT&interval=5m&startTime=1634958000000&endTime=1634972400000",
      "https://api.exchange.coinbase.com/products/PAX-USDT/trades?after=2971",
    ],
    reviewedAt: "2026-12-25",
  },
];

const KNOWN_STABLECOIN_IDS = new Set(canonicalOrderAsset as readonly string[]);
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function invalid(index: number, message: string): never {
  throw new Error(`Invalid backfill replay suppression [${index}]: ${message}`);
}

function validateRegistry(entries: readonly BackfillReplaySuppression[]): void {
  entries.forEach((entry, index) => {
    if (!KNOWN_STABLECOIN_IDS.has(entry.coinId)) {
      invalid(index, `unknown stablecoin id ${entry.coinId}`);
    }
    if (!DepegDirectionSchema.options.includes(entry.direction)) {
      invalid(index, `direction must be one of ${DepegDirectionSchema.options.join(", ")}`);
    }
    if (!Number.isInteger(entry.windowStart) || !Number.isInteger(entry.windowEnd)) {
      invalid(index, "window bounds must be integer Unix seconds");
    }
    if (entry.windowStart >= entry.windowEnd) {
      invalid(index, "windowStart must be before windowEnd");
    }
    if (entry.reason.trim().length === 0) {
      invalid(index, "reason must be non-empty");
    }
    if (!DATE_ONLY_RE.test(entry.reviewedAt) || Number.isNaN(Date.parse(entry.reviewedAt))) {
      invalid(index, "reviewedAt must be a YYYY-MM-DD date");
    }
    if (entry.evidenceUrls.length === 0) {
      invalid(index, "at least one evidence URL is required");
    }
    entry.evidenceUrls.forEach((url, urlIndex) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        invalid(index, `evidenceUrls[${urlIndex}] is not a valid URL: ${url}`);
      }
      if (parsed.protocol !== "https:") {
        invalid(index, `evidenceUrls[${urlIndex}] must use https: ${url}`);
      }
    });
  });
}

validateRegistry(BACKFILL_REPLAY_SUPPRESSIONS);

/**
 * Interval-overlap test between a recomputed backfill episode and a suppression
 * window. Both bounds are inclusive: an episode shares at least one second with
 * the window iff `episodeStart <= windowEnd && windowStart <= episodeEnd`.
 * Open episodes (endedAt null) are treated as point-in-time intervals at their
 * start, matching how the live/open rows are compared elsewhere.
 */
export function backfillEpisodeInSuppressionWindow(
  episode: { startedAt: number; endedAt: number | null },
  entry: Pick<BackfillReplaySuppression, "windowStart" | "windowEnd">,
): boolean {
  const episodeEnd = episode.endedAt ?? episode.startedAt;
  return episode.startedAt <= entry.windowEnd && entry.windowStart <= episodeEnd;
}

/**
 * Returns the reviewed suppression covering a recomputed backfill episode for
 * this coin and direction, or null when the episode is not suppressed.
 */
export function findBackfillReplaySuppression(
  coinId: string,
  direction: string,
  episode: { startedAt: number; endedAt: number | null },
): BackfillReplaySuppression | null {
  return BACKFILL_REPLAY_SUPPRESSIONS.find(
    (entry) =>
      entry.coinId === coinId &&
      entry.direction === direction &&
      backfillEpisodeInSuppressionWindow(episode, entry),
  ) ?? null;
}

export { BRZ_UNVERIFIED_PEAK_EVENT_IDS } from "./brz-unverified-peak-event-ids";
