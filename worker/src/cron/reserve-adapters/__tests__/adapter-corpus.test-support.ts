/**
 * Happy-path corpus for the adapter replay gate.
 *
 * One entry per adapter key: the coin it replays, the upstream payload fixture
 * (`network`; provenance is noted per entry), and one shape-drift mutation. The gate in
 * `adapter-corpus.test.ts` asserts the happy path validates under the adapter's
 * own descriptor policy and that the mutation surfaces as an adapter error or a
 * `degraded` warning — never as a silently wrong snapshot.
 *
 * Adapter keys with no entry MUST appear in `CORPUS_NOT_REPLAYABLE` (structurally
 * non-replayable: hash-pinned issuer reports, adapters with no bound catalog coin)
 * or `CORPUS_BACKLOG` (a committed wire capture is still owed) with a reason; the
 * gate fails on any key that is in neither map.
 */
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { vi } from "vitest";
import type { LiveReserveAdapterKey } from "@shared/types/live-reserves";
import SOLOMON_CHANCERY_CAPTURE from "./fixtures/solomon-chancery-token-backing.json";
import QCAD_BALANCES_CAPTURE from "./fixtures/qcad-balances-2026-10-07.json";
import TETHER_TRANSPARENCY_CAPTURE from "./fixtures/tether-transparency.json";
import { FOREST_ACCOUNTING_NETWORK, FOREST_MANAGER, SPARK_BALANCE_CALL, SPARK_INVENTORY_NETWORK, SPARK_SUSDS } from "./fixtures/identity-bound-reserve-readers";
import { resolveAdapterCoin, runAdapter, type AdapterNetworkSpec, type AdapterRpcValue, type AdapterRun } from "./reserve-adapter.test-support";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { BTCFI_HANDLER_ROWS, BTCFI_MARKET_ROWS } from "./reserve-adapter-payloads.test-support";
import { MAKINA_ALLOCATIONS_FIXTURE, makinaNetworkSpec } from "./makina-strategy.test-support";
import { JPMORGAN_JLTXX_PUBLISHER_URL } from "../jpmorgan-nav";
import { FRNT_LEDGERLENS_URL } from "../frnt-ledgerlens";
import { AXIS_TRANSPARENCY_API_URL } from "../axis-issuer-classes";
import { MEGAUSD_CUSTODY_DISCOVERY_URL } from "../megausd-custody-onchain";
import { encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import COINBASE_ONED_CAPTURE from "./fixtures/coinbase-oned-por.json";

export interface AdapterCorpusDrift {
  /** What the upstream changed, in the words of the failure it must produce. */
  label: string;
  /** The mutated payload table, replacing the happy-path one. */
  network: AdapterNetworkSpec;
  /**
   * `error`: the adapter must throw. `degraded`: it must publish with a
   * degrading warning. `info`: an optional sidecar the adapter must not let
   * blank the snapshot, so it publishes with an informational warning naming
   * `warningCode`. Anything else is the E3 silent-constant defect class.
   */
  outcome: "error" | "degraded" | "info";
  /** Required when `outcome` is `info`: the warning code that names the omitted feed. */
  warningCode?: string;
}

export interface AdapterCorpusCase {
  coinId: string;
  coin?: ReturnType<typeof resolveAdapterCoin>["coin"];
  network: AdapterNetworkSpec;
  /** Replay clock, normally just after the capture's own publication instant. */
  nowSec?: number;
  drift: AdapterCorpusDrift;
}

function reasonsFromNames(
  names: readonly string[],
  reasonFor: (name: string) => string,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, overrides[name] ?? reasonFor(name)]));
}

const INDEPENDENT_ASSURANCE_REASON = "Hash-pinned issuer report: the replayable capture is the byte-pinned PDF plus its discovery index, not a JSON/HTML wire payload; owned by independent-assurance.test.ts.";

const CORPUS_NOT_REPLAYABLE_NAMES = [
  "anchorage-independent-assurance", "agora-independent-assurance", "attestation-pdf-index",
  "audd-independent-assurance", "audx-independent-assurance", "brla-independent-assurance", "cadd-independent-assurance",
  "europ-independent-assurance", "fdusd-independent-assurance", "fidd-independent-assurance", "gemini-independent-assurance",
  "issuer-attested-report", "rlusd-independent-assurance", "sbc-independent-assurance",
  "straitsx-independent-assurance", "paxos-independent-assurance", "myrc-independent-assurance",
] as const;
export const CORPUS_NOT_REPLAYABLE = reasonsFromNames(
  CORPUS_NOT_REPLAYABLE_NAMES,
  (name) => `Hash-pinned issuer report: the replayable capture is the byte-pinned PDF plus its discovery index, not a JSON/HTML wire payload; owned by ${name}.test.ts.`,
  {
    "agora-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "anchorage-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "audd-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "brla-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "cadd-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "audx-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
    "europ-independent-assurance": "Hash-pinned issuer report: the replayable capture is the byte-pinned PDF plus its discovery index, not a JSON/HTML wire payload; owned by its adapter test file.",
    "straitsx-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
  },
);

const CORPUS_BACKLOG_NAMES = [
  "money-llamma", "hylo-solana", "3jane-usd3", "accountable", "anzen-usdz", "moc-doc", "moc-v3-buckets",
  "astherus-earn-wrapper", "blast-usdb-yield-manager", "bridge-transparency", "cap-vault", "chainlink-nav",
  "chronicle-nav", "chainlink-por", "circle-transparency", "collateral-positions-api", "crvusd", "curated-validated",
  "usdai-hub", "dola-inverse", "erc4626-single-asset", "escrow-balance", "evm-branch-balances", "parallelizer-balances",
  "xdai-bridge", "xpr-account-balances", "flying-tulip-ftusd", "frax-balance-sheet", "fx",
  "sodax-sonic", "gho", "hive-hbd-protocol", "idle-cdo-epoch-variant", "infinifi", "initia-wrapper-vault",
  "kava-cdp", "hliquity-hedera", "krwq-custodian", "liquity-v1", "liquity-native-active-pool", "liquity-v2-branches",
  "m0", "m0-wrapper-underlying", "megausd-custody", "mento", "origin-vault-balances",
  "quantoz-transparency", "re-metrics", "reserve-protocol-dtf", "sgforge-coinvertible", "saturn-pyusdx",
  "solstice-attestation", "superstate-liquidity", "united-por", "usdgo-transparency",
  "usdai-proof-of-reserves", "usd1-bundle-oracle", "yamato", "youves-tezos", "zephyr-scanner", "djed-cardano",
  "dgld-gold-mapper", "matrixdock-frs", "icp-gldt", "avant-reserves-api", "onre-holdings-csv",
  "kerne-signed-por", "leverup-lvusd",
] as const;
const GENERIC_BACKLOG_OWNERS: Record<string, true> = {
  "moc-v3-buckets": true, "frax-balance-sheet": true, "sodax-sonic": true,
  "djed-cardano": true, "onre-holdings-csv": true, "avant-reserves-api": true,
};
export const CORPUS_BACKLOG = reasonsFromNames(
  CORPUS_BACKLOG_NAMES,
  (name) => GENERIC_BACKLOG_OWNERS[name]
    ? "No committed wire capture yet; the happy path and its failure modes are owned by its adapter test file."
    : `No committed wire capture yet; the happy path and its failure modes are owned by ${name}.test.ts.`,
  {
    "money-llamma": "On-chain LLAMMA census; the adapter test mocks fetchOnchainMulticall3/fetchDefiLlamaPrices/pinnedBlockPlan directly and no wire capture is committed yet (owner: P4HedgecoreMoneySpusd).",
    "hylo-solana": "The atomic Solana account census, separate price response and failure mutations are replayed by hylo-solana.test.ts using hylo-solana-account-census.json.",
    "icp-gldt": "On-chain ICP canister reads; the committed capture covers the swap canister's get_swap_configs candid reply only, and the balance/ledger-supply reads are owned by icp-gldt.test.ts (owner: P4GldtFinish).",
    "kerne-signed-por": "Pre-launch kUSD adapter; the signed payload is synthetic test data rather than a committed wire capture, so replay remains owned by kerne-signed-por.test.ts.",
    "leverup-lvusd": "Six captured Monad state responses at block 111423307 replay through the real RPC/price network boundary in leverup-lvusd.test.ts, including the severe designated-reserve deficit. A score-grade happy-path corpus capture is unavailable: the real book is undercollateralized and the historical market quote has no retained timestamp/confidence.",
  },
);

const TETHER_ENDPOINT = "https://app.tether.to/transparency.json";
const TETHER_MXNT_CAPTURE = {
  data_formatted: TETHER_TRANSPARENCY_CAPTURE.data_formatted.filter((entry) => entry.iso === "mxnt"),
};
// Captured 2026-07-09 from GET https://app.tether.to/transparency.json, trimmed
// to the fields the adapter reads for the USDT entry.
const TETHER_CAPTURE = {
  data_formatted: [
    {
      iso: "usdt",
      id: 1_783_555_140,
      total_assets: "189761994736.8062",
      total_liabilities: "184211219230.290086",
      chains: [{ name: "Ethereum", value: 100_000_000, quarantined: 0 }],
    },
  ],
};

// Verbatim official publisher capture; this http-html input is text/markdown.
const JPMORGAN_NAV_CAPTURE = readFileSync(new URL("./fixtures/jpmorgan-nav.html", import.meta.url), "utf8");

// Captured 2026-11-03 from the issuer transparency dashboard API
// (NEXT_PUBLIC_TRANSPARENCY_API_URL) — the payload the geo-restricted page
// embeds. Trimmed to the fields the adapter reads.
const AXIS_TRANSPARENCY_CAPTURE: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/axis-transparency-api-2026-11-02.json", import.meta.url), "utf8"),
);
const AXIS_DASHBOARD_BREAKDOWN = "dashboard_details";

// RA-3b reviewed custodian roster with the packet's exact USDC/USDtb raws at
// Ethereum block 26300177 (2026-10-29T18:25:11Z). Discovery is answered with a
// geo-block, the production steady state.
const MEGAUSD_ONCHAIN_CUSTODIANS = [
  "0xe0406bee6d58bcd7c1ca78191b6fde9ca060f6f2",
  "0x343c18b0f1710b65ce33a7ce720b5d540215d343",
  "0x01b3afebda3ed0e55fedb10dada5ef8dbe8f8d0c",
  "0x99f97f2822478f71e6ea8bd872e61df10ae19ccd",
  "0xf6a4347fe4f2c8d7228d3d53ab8e0d0cfc507ddc",
] as const;
const MEGAUSD_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const MEGAUSD_USDTB = "0xc139190f447e929f090edeb554d95abb8b18ac1c";
const MEGAUSD_ONCHAIN_NOW = Math.floor(Date.parse("2026-10-29T19:25:11Z") / 1000);
const MEGAUSD_ONCHAIN_NETWORK: AdapterNetworkSpec = {
  json: { [MEGAUSD_CUSTODY_DISCOVERY_URL]: { status: 403, body: "geo-restricted" } },
  rpc: {
    [`${MEGAUSD_USDC}:decimals()`]: 6,
    [`${MEGAUSD_USDTB}:decimals()`]: 18,
    [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[0]!)}`]: 1_439_084_060_991n,
    [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[1]!)}`]: 13_906_617_077_171n,
    [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[2]!)}`]: 438_000_622n,
    [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[3]!)}`]: 1_000_109_000n,
    [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[4]!)}`]: 0n,
    [`${MEGAUSD_USDTB}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[0]!)}`]: 1_607_822_777_000_000_000_000n,
    [`${MEGAUSD_USDTB}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[1]!)}`]: 19_187_018_863_100_000_000_000n,
    [`${MEGAUSD_USDTB}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[2]!)}`]: 121_000_000_000_000_000_000n,
    [`${MEGAUSD_USDTB}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[3]!)}`]: 0n,
    [`${MEGAUSD_USDTB}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[4]!)}`]: 0n,
  },
  block: {
    number: 26_300_177,
    timestamp: Math.floor(Date.parse("2026-10-29T18:25:11Z") / 1000),
    hash: "0x1b5fbdd505a18ba64354cec733c7bf147210f62d60b1b1dbd1e0b6220aa105fe",
  },
};

export const CORPUS_CASES: Record<string, AdapterCorpusCase> = {
  "spark-usdc-v1-inventory": {
    coinId: "susdc-spark-v1",
    nowSec: 1791407717,
    network: SPARK_INVENTORY_NETWORK,
    drift: {
      label: "receipt custody is absent despite readable idle cash",
      network: { ...SPARK_INVENTORY_NETWORK, rpc: { ...SPARK_INVENTORY_NETWORK.rpc, [`${SPARK_SUSDS}:${SPARK_BALANCE_CALL}`]: null } },
      outcome: "error",
    },
  },
  "forest-road-reserve-manager": {
    coinId: "usdfr-forest-road",
    nowSec: FOREST_ACCOUNTING_NETWORK.block.timestamp + 30,
    network: FOREST_ACCOUNTING_NETWORK,
    drift: {
      label: "aggregate backing diverges from normalized cash and accrued net credit",
      network: { ...FOREST_ACCOUNTING_NETWORK, rpc: { ...FOREST_ACCOUNTING_NETWORK.rpc, [`${FOREST_MANAGER}:0x02df9274`]: 1n } },
      outcome: "error",
    },
  },
  "jpmorgan-nav": {
    coinId: "jltxx-jpmorgan",
    nowSec: Date.parse("2026-10-03T00:49:01Z") / 1000,
    network: { html: { [JPMORGAN_JLTXX_PUBLISHER_URL]: JPMORGAN_NAV_CAPTURE } },
    drift: {
      label: "transaction NAV becomes a non-numeric dollar value",
      network: {
        html: {
          [JPMORGAN_JLTXX_PUBLISHER_URL]: JPMORGAN_NAV_CAPTURE.replace(
            "- **Transaction NAV As of 10/01/2026**: $1.00",
            "- **Transaction NAV As of 10/01/2026**: $NaN",
          ),
        },
      },
      outcome: "error",
    },
  },
  "tether-transparency": {
    coinId: "usdt-tether",
    nowSec: 1_783_555_140 + 3_600,
    network: { json: { [TETHER_ENDPOINT]: TETHER_CAPTURE } },
    drift: {
      label: "total_assets becomes a non-numeric string",
      network: {
        json: {
          [TETHER_ENDPOINT]: {
            data_formatted: [{ ...TETHER_CAPTURE.data_formatted[0], total_assets: "not-a-number" }],
          },
        },
      },
      outcome: "error",
    },
  },
  "tether-transparency-mxnt": {
    coinId: "mxnt-tether",
    nowSec: 1_783_555_140 + 3_600,
    network: { json: { [TETHER_ENDPOINT]: TETHER_MXNT_CAPTURE } },
    drift: {
      label: "MXNT total_assets becomes a non-numeric string",
      network: {
        json: {
          [TETHER_ENDPOINT]: {
            data_formatted: TETHER_MXNT_CAPTURE.data_formatted.map((entry) => ({
              ...entry, total_assets: "not-a-number",
            })),
          },
        },
      },
      outcome: "error",
    },
  },
  "axis-issuer-classes": {
    coinId: "usdx-axis",
    nowSec: Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000),
    network: { json: { [AXIS_TRANSPARENCY_API_URL]: AXIS_TRANSPARENCY_CAPTURE } },
    drift: {
      label: "the issuer payload drops the asset-class breakdown",
      network: {
        json: {
          [AXIS_TRANSPARENCY_API_URL]: {
            ...(AXIS_TRANSPARENCY_CAPTURE as object),
            [AXIS_DASHBOARD_BREAKDOWN]: {},
          },
        },
      },
      outcome: "error",
    },
  },
  "megausd-custody-onchain": {
    coinId: "usdm-mega",
    nowSec: MEGAUSD_ONCHAIN_NOW,
    // Production Worker egress is geo-gated, so discovery-unavailable is the
    // steady state; the roster identities come from reviewed params.
    network: MEGAUSD_ONCHAIN_NETWORK,
    drift: {
      label: "one roster custodian balance is unreadable",
      network: {
        ...MEGAUSD_ONCHAIN_NETWORK,
        rpc: {
          ...MEGAUSD_ONCHAIN_NETWORK.rpc,
          [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[2]!)}`]: null,
        },
      },
      outcome: "error",
    },
  },
};

const WHITELABEL_ENDPOINT = "https://whitelabel.ethena.fi/api/transparency";
const USDTB_ENDPOINT = "https://usdtb.money/api/transparency/backing-and-supply/current";
const WHITELABEL_CAPTURE = {
  data: [{
    stablecoin: "suiUSDe",
    totalSupply: 100,
    totalBacking: 100,
    collateralizationRatio: 1,
    lastUpdated: 1_757_000_000_000,
    custodians: [
      { network: "sui", address: "0x1620", asset: "USDC", amount: 20 },
      { network: "ethereum", address: "0x79f876", asset: "USDe", amount: 80 },
    ],
  }],
};
const USDTB_CAPTURE = {
  assetsInMotion: 10,
  backingAssets: { BUIDL: [{ amount: 90 }] },
  lastUpdatedAt: "1757000000000",
  supply: 100,
};

CORPUS_CASES["ethena-whitelabel"] = {
  coinId: "suiusde-sui",
  nowSec: 1_757_003_600,
  network: { json: { [WHITELABEL_ENDPOINT]: WHITELABEL_CAPTURE } },
  drift: {
    label: "the stablecoin row renames totalSupply",
    network: {
      json: {
        [WHITELABEL_ENDPOINT]: {
          data: [{ ...WHITELABEL_CAPTURE.data[0], totalSupply: undefined, supply: 100 }],
        },
      },
    },
    outcome: "error",
  },
};

CORPUS_CASES["usdtb-transparency"] = {
  coinId: "usdtb-ethena",
  nowSec: 1_757_003_600,
  network: { json: { [USDTB_ENDPOINT]: USDTB_CAPTURE } },
  drift: {
    label: "the BUIDL backing key is renamed upstream",
    network: {
      json: { [USDTB_ENDPOINT]: { ...USDTB_CAPTURE, backingAssets: { BUIDLX: [{ amount: 90 }] } } },
    },
    outcome: "degraded",
  },
};

// Trimmed happy-path fixtures from the six adapter tests (not new live captures).
// Each drift removes a denominator field while leaving plausible holdings intact.
const ETHENA_ENDPOINT = "https://app.ethena.fi/api/positions/current/collateral";
const ETHENA_STATUS_ENDPOINT = "https://app.ethena.fi/api/collateralization/status";
const SKY_ENDPOINT = "https://info-sky.blockanalitica.com/groups/?days_ago=1&order=-debt";
const FALCON_ENDPOINT = "https://api.falcon.finance/api/v1/transparency";
const JUPUSD_ENDPOINT = "https://api.jupusd.money/api/data";
const ETHENA_FIXTURE = {
  totalBackingAssetsInUsd: 100,
  collateral: [
    { asset: "Liquid Cash", exchange: "Binance", timestamp: 1_757_000_000, usdAmount: 35 },
    { asset: "BTC", exchange: "Binance", timestamp: 1_757_000_000, usdAmount: 20 },
    { asset: "ETH", exchange: "Binance", timestamp: 1_757_000_000, usdAmount: 45 },
  ],
};
// The second issuer surface the adapter reconciles the positions total against.
const ETHENA_STATUS_FIXTURE = {
  timestamp: "2025-09-04T15:33:20.000000Z",
  totalBackingAssetsInUsd: 100,
};
const SKY_FIXTURE = {
  count: 2,
  results: [
    { group: "stablecoins", group_name: "Stablecoins", debt: "400", collateral: "400", datetime: "1757000000000" },
    { group: "spark", group_name: "Spark", debt: "300", collateral: "300", datetime: "1757000000000" },
  ],
};
const FALCON_FIXTURE = {
  snapshot_date: 1_757_000_000,
  tvl: "95",
  usdf: {
    supply: "100",
    insurance_fund: "5",
    breakdown: { assets: [{ label: "USDC", ceffu: "30" }, { label: "BTC", multisig: "65" }] },
  },
};
const JUPUSD_FIXTURE = {
  totalSupply: "100000000",
  holdings: [
    { name: "USDC", amount: "60000000", decimals: 6, type: "program" },
    { name: "USDtb", amount: "40000000", decimals: 6, type: "anchorage" },
  ],
};
const JUPUSD_AUXILIARY = {
  "https://api.jupusd.money/api/snapshots": { snapshots: [{ timestamp: 1_757_000_000 }] },
  "https://api.jupusd.money/api/oracle": { ripcord: false },
};
const abiWord = (value: bigint) => value.toString(16).padStart(64, "0");
const ETHENA_RPC = {
  "0x0fd761e0": "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",
  "0xa7c1abe0": `0x${abiWord(200_000_000n * 10n ** 18n)}${abiWord(10_000_000n * 10n ** 18n)}`,
  "0xfe136c4e": `0x${abiWord(0n)}${abiWord(1n)}${abiWord(200_000_000n * 10n ** 18n)}${abiWord(10_000_000n * 10n ** 18n)}`,
  "balanceOf(address)": 1_000_000_000n,
};
const SKY_RPC = {
  "0x7bd2bea7": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0xcccef9e2": "0x37305b1cd40574e4c5ce33f8e8306be057fd7341",
  "balanceOf(address)": 123_456_000000n,
};

CORPUS_CASES.ethena = {
  coinId: "usde-ethena",
  nowSec: 1_757_003_600,
  network: {
    json: { [ETHENA_ENDPOINT]: ETHENA_FIXTURE, [ETHENA_STATUS_ENDPOINT]: ETHENA_STATUS_FIXTURE },
    rpc: ETHENA_RPC,
  },
  drift: {
    label: "totalBackingAssetsInUsd is dropped",
    network: {
      json: {
        [ETHENA_ENDPOINT]: { ...ETHENA_FIXTURE, totalBackingAssetsInUsd: undefined },
        [ETHENA_STATUS_ENDPOINT]: ETHENA_STATUS_FIXTURE,
      },
      rpc: ETHENA_RPC,
    },
    outcome: "error",
  },
};
CORPUS_CASES["sky-makercore"] = {
  coinId: "usds-sky",
  nowSec: 1_757_003_600,
  network: { json: { [SKY_ENDPOINT]: SKY_FIXTURE }, rpc: SKY_RPC },
  drift: {
    label: "stablecoins.collateral is dropped",
    network: {
      json: { [SKY_ENDPOINT]: {
        ...SKY_FIXTURE,
        results: [{ ...SKY_FIXTURE.results[0], collateral: undefined }, SKY_FIXTURE.results[1]],
      } },
      rpc: SKY_RPC,
    },
    outcome: "error",
  },
};
CORPUS_CASES.falcon = {
  coinId: "usdf-falcon",
  nowSec: 1_757_003_600,
  network: { json: { [FALCON_ENDPOINT]: FALCON_FIXTURE } },
  drift: {
    label: "usdf.supply is dropped",
    network: { json: { [FALCON_ENDPOINT]: { ...FALCON_FIXTURE, usdf: { ...FALCON_FIXTURE.usdf, supply: undefined } } } },
    outcome: "error",
  },
};
CORPUS_CASES.jupusd = {
  coinId: "jupusd-jupiter",
  nowSec: 1_757_003_600,
  network: { json: { [JUPUSD_ENDPOINT]: JUPUSD_FIXTURE, ...JUPUSD_AUXILIARY } },
  drift: {
    label: "totalSupply is dropped",
    network: { json: { [JUPUSD_ENDPOINT]: { ...JUPUSD_FIXTURE, totalSupply: undefined }, ...JUPUSD_AUXILIARY } },
    outcome: "error",
  },
};

const SINGLE_ASSET_ENDPOINT = "https://api.sdc.stablecorp.ca/reports/balances?type=unformatted_json";
// Full issuer capture: ETH/Base/ARC inventory deliberately does not establish
// the catalog's Ethereum/Base/Solana perimeter or a reserve-accounting clock.
const SINGLE_ASSET_FIXTURE = QCAD_BALANCES_CAPTURE;
CORPUS_CASES["single-asset"] = {
  coinId: "qcad-stablecorp",
  nowSec: Date.parse("2026-10-07T21:01:00Z") / 1000,
  network: { json: { [SINGLE_ASSET_ENDPOINT]: SINGLE_ASSET_FIXTURE } },
  drift: {
    label: "a native liability component identity is absent",
    network: {
      json: {
        [SINGLE_ASSET_ENDPOINT]: {
          ...SINGLE_ASSET_FIXTURE,
          chains: SINGLE_ASSET_FIXTURE.chains.map(({ chain: _chain, ...row }) => row),
        },
      },
    },
    outcome: "error",
  },
};

const BTCFI_MARKET_ENDPOINT = "https://www.btcfi.one/api/getBtcfiMarket?isTestnet=false";
const BTCFI_HANDLERS_ENDPOINT = "https://www.btcfi.one/api/getAvailableBtcfiHandlers?isTestnet=false";
CORPUS_CASES.btcfi = {
  coinId: "btcusd-btcfi",
  network: { json: { [BTCFI_MARKET_ENDPOINT]: BTCFI_MARKET_ROWS, [BTCFI_HANDLERS_ENDPOINT]: BTCFI_HANDLER_ROWS } },
  drift: {
    label: "a collateral row deposit_value is dropped",
    network: { json: {
      [BTCFI_MARKET_ENDPOINT]: BTCFI_MARKET_ROWS.map((row, index) => index === 0 ? { ...row, deposit_value: undefined } : row),
      [BTCFI_HANDLERS_ENDPOINT]: BTCFI_HANDLER_ROWS,
    } },
    outcome: "error",
  },
};

// Trimmed happy path from usdd-data-platform.test.ts (USDD data-platform capture
// values). The coin's real config is the chain=tron feed, so the replay also
// answers the same-run TronGrid PSM probe from the adapter test's pinned words.
const USDD_LATEST_ENDPOINT = "https://app-api.usdd.io/data-platform/latest-collateral?chain=tron";
const USDD_TRON_GRID_ENDPOINT = "https://api.trongrid.io/wallet/triggerconstantcontract";
const USDD_NOW_SEC = 1_774_281_600 + 3_600;
const USDD_HISTORY_ENDPOINT = "https://app-api.usdd.io/data-platform/collateral-history?chain=tron"
  + `&startTime=${USDD_NOW_SEC * 1000 - 86_400_000}&endTime=${USDD_NOW_SEC * 1000}`;
const USDD_TOTALS = { totalCollateralValue: 1_031_304_586.32, totalSupplyValue: 700_123_456.78 };
const USDD_ADDITIONAL_FEEDS = {
  "https://app-api.usdd.io/data-platform/latest-collateral?chain=eth":
    { code: 0, data: { items: [], totalCollateralValue: 0, totalSupplyValue: 0 } },
  "https://app-api.usdd.io/data-platform/latest-collateral?chain=bsc":
    { code: 0, data: { items: [], totalCollateralValue: 0, totalSupplyValue: 0 } },
};
const USDD_LATEST_ITEMS = [
  { vaultType: "TRX-A", lockedValue: 201_173_223.24 },
  { vaultType: "TRX-B", lockedValue: 100_178_816.93 },
  { vaultType: "TRX-C", lockedValue: 108_374_409.0 },
  { vaultType: "USDT-A", lockedValue: 672_966.59 },
  { vaultType: "STRX-A", lockedValue: 18_896_312.13 },
  { vaultType: "PSM-USDT-A", lockedValue: 82_309_862.43 },
  { vaultType: "SA001-A", lockedValue: 519_698_996.0 },
];
const USDD_PSM_GEM_JOIN_WORD = "000000000000000000000000b50eb419ebeba06c80df5e9aaec494cef4297879";
const USDD_PSM_USDD_WORD = "000000000000000000000000e91a7411e56ce79e83570570f49b9fc35b7727c5";
const USDD_PSM_WORD = (value: bigint): string => value.toString(16).padStart(64, "0");
const USDD_PSM_WORDS: Record<string, string> = {
  "gemJoin()": USDD_PSM_GEM_JOIN_WORD,
  "usdd()": USDD_PSM_USDD_WORD,
  "buyEnabled()": USDD_PSM_WORD(1n),
  "tout()": USDD_PSM_WORD(0n),
  "balanceOf(address)": USDD_PSM_WORD(33_195_883_987_282n),
};
const respondToUsddTronGrid = async (request: Request) => {
  const body = await request.clone().json() as { function_selector?: string };
  const word = USDD_PSM_WORDS[body.function_selector ?? ""];
  return word == null
    ? { result: { result: false } }
    : { result: { result: true }, constant_result: [word] };
};

CORPUS_CASES["usdd-data-platform"] = {
  coinId: "usdd-tron-dao-reserve",
  nowSec: USDD_NOW_SEC,
  network: {
    json: {
      [USDD_LATEST_ENDPOINT]: { code: 0, data: { items: USDD_LATEST_ITEMS, ...USDD_TOTALS } },
      ...USDD_ADDITIONAL_FEEDS,
      // The open bucket's statisticTime is its UTC+8 day start.
      [USDD_HISTORY_ENDPOINT]: { code: 0, data: { items: [{
        collateralValue: USDD_TOTALS.totalCollateralValue,
        totalSupplyValue: USDD_TOTALS.totalSupplyValue,
        statisticTime: (1_774_281_600 - 8 * 3_600) * 1000,
      }] } },
      [USDD_TRON_GRID_ENDPOINT]: respondToUsddTronGrid,
    },
  },
  drift: {
    label: "a TRX-C vault row's lockedValue arrives as a formatted string",
    network: {
      json: {
        [USDD_LATEST_ENDPOINT]: {
          code: 0,
          data: {
            items: USDD_LATEST_ITEMS.map((row, index) =>
              index === 2 ? { vaultType: row.vaultType, lockedValue: "108,374,409.00" } : row),
          },
        },
        ...USDD_ADDITIONAL_FEEDS,
        [USDD_TRON_GRID_ENDPOINT]: respondToUsddTronGrid,
      },
    },
    outcome: "error",
  },
};

const MAKINA_ALLOCATIONS_DRIFTED = structuredClone(MAKINA_ALLOCATIONS_FIXTURE);
delete MAKINA_ALLOCATIONS_DRIFTED.data.positions[0].updated_at;

CORPUS_CASES["makina-strategy"] = {
  coinId: "dusd-dialectic",
  // Just after the oldest captured position update, which bounds the result's
  // freshness below both envelope generated_at instants.
  nowSec: 1_785_265_103 + 600,
  network: makinaNetworkSpec(),
  drift: {
    label: "a position's updated_at timestamp is dropped",
    network: makinaNetworkSpec({ allocations: MAKINA_ALLOCATIONS_DRIFTED }),
    outcome: "degraded",
  },
};

// Trimmed happy-path fixture from reservoir.test.ts plus the same-run PSM
// reads (underlying()/underlyingBalance()/paused() at the reviewed PSM).
const RESERVOIR_ENDPOINT = "https://fireworks-git-master-fortunafi.vercel.app/api/reserves/raw";
const RESERVOIR_CAPTURE = {
  assets: [
    { label: "Dolomite - USD1", totalBalanceValue: "30" },
    { label: "Morpho - Sentora PYUSD Main V2", totalBalanceValue: "30" },
    { label: "USDC", totalBalanceValue: "40" },
  ],
  liabilities: [],
  totalAssets: "100",
  totalLiabilities: "95",
  equity: "5",
};
const RESERVOIR_RPC: Record<string, AdapterRpcValue> = {
  "0x4809010926aec940b550d34a46a52739f996d75d:0x6f307dc3": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0x4809010926aec940b550d34a46a52739f996d75d:0x59356c5c": 4_000000n,
  "0x4809010926aec940b550d34a46a52739f996d75d:0x5c975abb": false,
};
CORPUS_CASES.reservoir = {
  coinId: "rusd-reservoir",
  network: { json: { [RESERVOIR_ENDPOINT]: RESERVOIR_CAPTURE }, rpc: RESERVOIR_RPC },
  drift: {
    label: "the balance-sheet assets array is dropped",
    network: { json: { [RESERVOIR_ENDPOINT]: { ...RESERVOIR_CAPTURE, assets: undefined } }, rpc: RESERVOIR_RPC },
    outcome: "error",
  },
};

// Trimmed happy path from resupply-pairs.test.ts replayed against the coin's
// real 11-pair catalog config; every pair's collateral vault is answered
// synthetically with asset() round-tripping to the reviewed underlying.
const RESUPPLY_HANDLER = "0x5eeb063d0abefbbc78f576e28d762a16b637a025";
const RESUPPLY_CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e";
const RESUPPLY_FRXUSD = "0xcacd6fd266af91b8aed52accc382b4e165586e29";
const resupplyCorpusWord = (value: bigint) => value.toString(16).padStart(64, "0");
const resupplyCorpusRpc = (mismatchedVault = false): Record<string, AdapterRpcValue> => {
  const rpc: Record<string, AdapterRpcValue> = {
    [`${RESUPPLY_HANDLER}:0x901654fc`]: true,
    [`${RESUPPLY_HANDLER}:0x0e3d9f3c`]: 985_000_000_000_000_000n,
    [`${RESUPPLY_HANDLER}:0xc6af1dda`]: 970_000_000_000_000_000n,
    [`${RESUPPLY_HANDLER}:0x43bad45b`]: 0n,
    [`${RESUPPLY_CRVUSD}:0x313ce567`]: 18n,
    [`${RESUPPLY_FRXUSD}:0x313ce567`]: 18n,
  };
  const { config } = resolveAdapterCoin("resupply-pairs", "reusd-resupply");
  const pairs = parseLiveReserveAdapterParams("resupply-pairs", config.params).pairs ?? [];
  pairs.forEach((pair, index) => {
    const underlying = pair.key.startsWith("PAIR_CURVELEND") ? RESUPPLY_CRVUSD : RESUPPLY_FRXUSD;
    const collateral = `0x${(index + 1).toString(16).padStart(40, "0")}`;
    const borrow = BigInt(index + 1) * 10n ** 23n;
    const shares = 10n ** 24n;
    rpc[`${pair.address}:0x6f307dc3`] = underlying;
    rpc[`${pair.address}:0xd8dfeb45`] = collateral;
    rpc[`${pair.address}:0xcdd72d52`] =
      `0x${resupplyCorpusWord(0n)}${resupplyCorpusWord(borrow)}${resupplyCorpusWord(borrow)}${resupplyCorpusWord(shares)}`;
    rpc[`${collateral}:0x07a2d13a`] = borrow;
    rpc[`${collateral}:0x38d52e0f`] = mismatchedVault && index === 0 ? RESUPPLY_FRXUSD : underlying;
  });
  return rpc;
};
CORPUS_CASES["resupply-pairs"] = {
  coinId: "reusd-resupply",
  network: { rpc: resupplyCorpusRpc() },
  drift: {
    label: "a Curve-Lend collateral vault reports the wrong asset()",
    network: { rpc: resupplyCorpusRpc(true) },
    outcome: "error",
  },
};

// Trimmed happy path from river-protocol-info.test.ts: the protocol-info JSON
// payload plus same-run Satoshi app and branch reads for every pinned chain.
const RIVER_ENDPOINT = "https://api.riverai.inc/protocol-info";
const RIVER_CAPTURE = {
  tvl: 250_000_000,
  circulatingSupply: 159_000_000,
  tvlData: [{ timestamp: 1_776_290_400, value: 250_000_000 }],
  circulatingData: [{ timestamp: 1_776_290_400, value: 159_000_000 }],
};
const RIVER_WORD = (value: bigint) => value.toString(16).padStart(64, "0");
const RIVER_APP_BY_CHAIN: Record<string, string> = {
  ethereum: "0xb8374e4dff99202292da2fe34425e1de665b67e6",
  arbitrum: "0x07bbc5a83b83a5c440d1caedbf1081426d0aa4ec",
  base: "0x9a3c724ee9603a7550499be73dc743b371811dd3",
  bsc: "0x07bbc5a83b83a5c440d1caedbf1081426d0aa4ec",
};
const riverCorpusRpc = (): Record<string, AdapterRpcValue> => {
  const { coin } = resolveAdapterCoin("river-protocol-info", "satusd-river");
  const rpc: Record<string, AdapterRpcValue> = {};
  Object.entries(RIVER_APP_BY_CHAIN).forEach(([chain, app], index) => {
    const satUsd = coin.contracts?.find((contract) => contract.chain === chain)?.address.toLowerCase() ?? "";
    const manager = `0x${(index + 1).toString(16).padStart(40, "0")}`;
    const debt = (chain === "ethereum" ? 100_000n : 50_000n) * 10n ** 18n;
    rpc[`${app}:0xf8d89898`] = satUsd;
    rpc[`${app}:0x716c53c2`] = `0x${RIVER_WORD(10n ** 18n)}${RIVER_WORD(debt)}`;
    rpc[`${app}:0xb620115d`] = 3n * 10n ** 18n;
    rpc[`${app}:0x679df0d9`] = 1n;
    rpc[`${app}:0x3b707478`] = ({ data }) => (Number(BigInt(`0x${data.slice(10)}`)) === 0 ? manager : null);
    rpc[`${manager}:0xf8d89898`] = satUsd;
    rpc[`${manager}:0xc52861f2`] = 10n ** 18n / 200n;
    rpc[`${manager}:0x794e5724`] = 11n * 10n ** 17n;
    rpc[`${manager}:0x9484fb8e`] = false;
  });
  return rpc;
};
CORPUS_CASES["river-protocol-info"] = {
  coinId: "satusd-river",
  nowSec: 1_776_290_400 + 3_600,
  network: { json: { [RIVER_ENDPOINT]: RIVER_CAPTURE }, rpc: riverCorpusRpc() },
  drift: {
    label: "the payload tvl field is dropped",
    network: { json: { [RIVER_ENDPOINT]: { ...RIVER_CAPTURE, tvl: undefined } }, rpc: riverCorpusRpc() },
    outcome: "error",
  },
};

// Reviewed Ethereum block 26088429 (2026-09-30), using the same raw six-decimal
// observations as theo-thusd-redemption.test.ts. The allowance-limited float is
// min(360760.446791, 200400) USDC + min(20000, 400300) USDT = 220400 USD;
// the positive 200000 thUSD per-block cap is throughput context, not a float cap.
const THEO_MINTER = "0x2d99ac801dc0edadd53f5688fef2317932e8696e";
const THEO_THUSD = "0xa3fe5c7596024e6811e14f029937d5bd8ae485b3";
const THEO_CASH_WALLET = "0xec417ccb6dd26868cca993a92f37217b1d4b3c2f";
const THEO_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const THEO_USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const THEO_BLOCK = { number: 26_088_429, timestamp: 1_790_748_096 };
const THEO_RPC: Record<string, AdapterRpcValue> = {
  [`${THEO_MINTER}:thusd()`]: THEO_THUSD,
  [`${THEO_MINTER}:redeemDestination()`]: THEO_CASH_WALLET,
  [`${THEO_MINTER}:paused()`]: false,
  [`${THEO_MINTER}:maxRedeemPerBlock()`]: 200_000_000000n,
  [`${THEO_MINTER}:redeemedPerBlock(uint256)`]: 0n,
  [`${THEO_MINTER}:redeemFeeBps()`]: 5n,
  [`${THEO_MINTER}:MAX_FEE_BPS()`]: 10n,
  [`${THEO_MINTER}:supportedAssets(address)`]: true,
  [`${THEO_THUSD}:decimals()`]: 6n,
  [`${THEO_THUSD}:totalSupply()`]: 132_370_676_056526n,
  [`${THEO_USDC}:decimals()`]: 6n,
  [`${THEO_USDC}:balanceOf(address)`]: 360_760_446791n,
  [`${THEO_USDC}:allowance(address,address)`]: 200_400_000000n,
  [`${THEO_USDT}:decimals()`]: 6n,
  [`${THEO_USDT}:balanceOf(address)`]: 20_000_000000n,
  [`${THEO_USDT}:allowance(address,address)`]: 400_300_000000n,
};
CORPUS_CASES["theo-thusd-redemption"] = {
  coinId: "thusd-theo",
  nowSec: THEO_BLOCK.timestamp + 60,
  network: { block: THEO_BLOCK, rpc: THEO_RPC },
  drift: {
    label: "USDT decimals drift from the reviewed six-decimal units",
    network: { block: THEO_BLOCK, rpc: { ...THEO_RPC, [`${THEO_USDT}:decimals()`]: 18n } },
    outcome: "error",
  },
};

// Captured 2026-10-02 from the issuer token-backing API; apart from the capture
// stamp, copied unchanged from agents/2026-10-01-curation-pass/nr/scratch/usdv-solomon-v2/live-probe-validated.json.
// Use an explicit HTTP envelope because the issuer's own `status` field would
// otherwise be interpreted as the harness response status.
const SOLOMON_CHANCERY_ENDPOINT = "https://data.solomonlabs.io/api/solomon-protocol/token-backing";
CORPUS_CASES["solomon-chancery"] = {
  coinId: "usdv-solomon-v2",
  nowSec: Math.floor(Date.parse(SOLOMON_CHANCERY_CAPTURE.sourceAt) / 1000) + 120,
  network: { json: { [SOLOMON_CHANCERY_ENDPOINT]: { status: 200, json: SOLOMON_CHANCERY_CAPTURE } } },
  drift: {
    label: "the issuer reserve total is dropped while plausible holdings remain",
    network: {
      json: {
        [SOLOMON_CHANCERY_ENDPOINT]: {
          status: 200,
          json: {
            ...SOLOMON_CHANCERY_CAPTURE,
            data: { ...SOLOMON_CHANCERY_CAPTURE.data, totalUsd: undefined },
          },
        },
      },
    },
    outcome: "error",
  },
};

const FRNT_LEDGERLENS_CAPTURE = JSON.parse(
  readFileSync(new URL("./fixtures/frnt-ledgerlens.txt", import.meta.url), "utf8")
    .replace(/<!--[^]*?-->\s*/g, ""),
);
CORPUS_CASES["frnt-ledgerlens"] = {
  coinId: "frnt-wyoming",
  nowSec: Date.parse("2026-10-03T06:35:30Z") / 1000,
  network: { json: { [FRNT_LEDGERLENS_URL]: FRNT_LEDGERLENS_CAPTURE } },
  drift: {
    label: "FBO cash summary loses its measured amount",
    network: {
      json: {
        [FRNT_LEDGERLENS_URL]: JSON.parse(
          JSON.stringify(FRNT_LEDGERLENS_CAPTURE).replace('"s":51230.78', '"s":null'),
        ),
      },
    },
    outcome: "error",
  },
};

CORPUS_CASES["coinbase-oned-por"] = {
  coinId: "oned-gennius",
  nowSec: Date.parse("2026-10-03T07:21:00Z") / 1000,
  network: { json: { [COINBASE_ONED_CAPTURE.capture.sourceUrl]: COINBASE_ONED_CAPTURE.capture.payload } },
  drift: {
    label: "persisted query hash is no longer recognized",
    outcome: "error",
    network: {
      json: {
        [COINBASE_ONED_CAPTURE.capture.sourceUrl]: {
          errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }],
        },
      },
    },
  },
};

export type G6FaultVector = "data-less-200" | "numeric-leaf-na" | "second-response-503";
export interface G6CleanBaseline { result: AdapterRun["result"]; degradedCodes: Set<string>; distinctHttpUrls: string[]; }
export interface G6FaultExecution { targetUrl: string; injectedHits: number; ok: boolean; run?: AdapterRun; error?: unknown; }
interface HttpEnvelope { status?: number; body?: string; json?: unknown; headers?: Record<string, string>; }

const isHttpEnvelope = (v: unknown): v is HttpEnvelope =>
  typeof v === "object" && v !== null && !Array.isArray(v) && ("status" in v || "body" in v || "json" in v || "headers" in v);
const normalizeHttpUrl = (url: string) => url.replace(/\/$/, "");
const healthyHttpEntries = (spec: AdapterNetworkSpec) =>
  [...Object.entries(spec.json ?? {}), ...Object.entries(spec.html ?? {})].filter(([, r]) => !(isHttpEnvelope(r) && (r.status ?? 200) >= 400));

export function buildG6FaultRows<T extends AdapterCorpusCase>(entries: ReadonlyArray<readonly [LiveReserveAdapterKey, T]>) {
  const rows: Array<readonly [LiveReserveAdapterKey, G6FaultVector, T]> = [];
  for (const [key, corpusCase] of entries) {
    const healthy = healthyHttpEntries(corpusCase.network);
    if (healthy.length === 0) continue;
    rows.push([key, "data-less-200", corpusCase], [key, "numeric-leaf-na", corpusCase]);
    // Distinct responders separate genuine multi-endpoint reads from failover mirrors of one RPC endpoint.
    if (new Set(healthy.map(([, r]) => r)).size >= 2) rows.push([key, "second-response-503", corpusCase]);
  }
  return rows;
}

function isNumericLeafString(value: string): boolean {
  const s = value.trim();
  return /^-?\d+$/.test(s) || /^-?\d+\.\d+$/.test(s);
}

function corruptNumericLeaves(value: unknown, isRoot = true): unknown {
  if (value == null) return value;
  if (typeof value === "number" || (typeof value === "string" && isNumericLeafString(value))) return "n/a";
  if (Array.isArray(value)) return value.map((item) => corruptNumericLeaves(item, false));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, isRoot && k === "code" && v === 0 ? v : corruptNumericLeaves(v, false)]));
  }
  return value;
}

export function createG6CleanBaselineLoader<T extends AdapterCorpusCase>() {
  const cache = new Map<string, Promise<G6CleanBaseline>>();
  return (key: LiveReserveAdapterKey, corpusCase: T): Promise<G6CleanBaseline> => {
    let pending = cache.get(key);
    if (!pending) {
      pending = runAdapter(key, corpusCase.coin ?? corpusCase.coinId, { network: corpusCase.network, nowSec: corpusCase.nowSec, validate: false }).then(({ result, report, network }) => {
        const healthyUrls = new Set(healthyHttpEntries(corpusCase.network).map(([u]) => normalizeHttpUrl(u)));
        const distinctHttpUrls: string[] = [];
        for (const req of network.requests) {
          const norm = normalizeHttpUrl(req.url);
          if (healthyUrls.has(norm) && !distinctHttpUrls.includes(norm)) distinctHttpUrls.push(norm);
        }
        const degradedCodes = new Set([...(result.warnings ?? []), ...report.warnings].filter((w) => w.effect === "degraded" || w.effect === "fatal").map((w) => w.code));
        return { result, degradedCodes, distinctHttpUrls };
      });
      cache.set(key, pending);
    }
    return pending;
  };
}

function mutateNetworkForUrl(spec: AdapterNetworkSpec, fault: G6FaultVector, targetUrl: string, tracker: { injectedHits: number }): AdapterNetworkSpec {
  const targetResp = healthyHttpEntries(spec).find(([u]) => normalizeHttpUrl(u) === targetUrl)?.[1];
  const wrap = (table: Record<string, unknown> | undefined, html: boolean) =>
    table && Object.fromEntries(Object.entries(table).map(([url, resp]) => {
      const norm = normalizeHttpUrl(url);
      // Mirror RPC pools share one responder; fault the whole pool for payload vectors,
      // while second-response-503 strictly targets only the selected secondary URL and its retries.
      const isTarget = fault === "second-response-503" ? norm === targetUrl : norm === targetUrl || (typeof targetResp === "function" && resp === targetResp);
      return [url, async (req: Request) => {
        const raw = typeof resp === "function" ? await (resp as (r: Request) => unknown)(req) : resp;
        const env = isHttpEnvelope(raw);
        if ((env && (raw.status ?? 200) >= 400) || !isTarget) return raw;
        tracker.injectedHits += 1;
        if (fault === "second-response-503") return { status: 503, body: "upstream unavailable" };
        if (html) {
          const text = env ? (raw.body ?? "") : String(raw);
          const next = fault === "data-less-200" ? "" : text.replace(/<!--[\s\S]*?-->|\d+\.\d+|\d+/g, (m) => (m.startsWith("<!--") ? m : "n/a"));
          return env ? { ...raw, body: next } : next;
        }
        const payload = env ? raw.json : raw;
        const zeroCode = typeof payload === "object" && payload !== null && !Array.isArray(payload) && (payload as Record<string, unknown>).code === 0;
        const next = fault === "data-less-200" ? (zeroCode ? { code: 0 } : {}) : corruptNumericLeaves(payload);
        return env ? { ...raw, json: next } : next;
      }];
    }));
  return { ...spec, json: wrap(spec.json, false), html: wrap(spec.html, true) as AdapterNetworkSpec["html"] };
}

export async function runG6FaultTargets<T extends AdapterCorpusCase>(
  key: LiveReserveAdapterKey, fault: G6FaultVector, corpusCase: T, clean: G6CleanBaseline,
): Promise<G6FaultExecution[]> {
  const targetUrls = fault === "second-response-503"
    ? [clean.distinctHttpUrls[1]!]
    : fault === "data-less-200" && clean.distinctHttpUrls.length >= 2
      ? [clean.distinctHttpUrls[0]!, clean.distinctHttpUrls[1]!]
      : [clean.distinctHttpUrls[0]!];
  const executions: G6FaultExecution[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const targetUrl of targetUrls) {
      const tracker = { injectedHits: 0 };
      let settled = false;
      const promise = runAdapter(key, corpusCase.coin ?? corpusCase.coinId, {
        network: mutateNetworkForUrl(corpusCase.network, fault, targetUrl, tracker),
        nowSec: corpusCase.nowSec, validate: false, allowUnmatched: true,
      }).then((run) => ({ ok: true as const, run }), (error: unknown) => ({ ok: false as const, error })).finally(() => { settled = true; });
      while (!settled) await vi.advanceTimersByTimeAsync(500);
      const outcome = await promise;
      executions.push({ targetUrl, injectedHits: tracker.injectedHits, ok: outcome.ok, ...(outcome.ok ? { run: outcome.run } : { error: outcome.error }) });
    }
  } finally {
    vi.useRealTimers();
  }
  return executions;
}
