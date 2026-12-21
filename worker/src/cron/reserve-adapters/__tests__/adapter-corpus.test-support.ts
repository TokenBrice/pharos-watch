import { readGzipJsonFixture, readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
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
import { toFunctionSelector } from "viem/utils";
import type { LiveReserveAdapterKey } from "@shared/types/live-reserves";
import SOLOMON_CHANCERY_CAPTURE from "./fixtures/solomon-chancery-token-backing.json";
import QCAD_BALANCES_CAPTURE from "./fixtures/qcad-balances-2026-10-07.json";
import { FOREST_ACCOUNTING_NETWORK, FOREST_MANAGER, SPARK_BALANCE_CALL, SPARK_INVENTORY_NETWORK, SPARK_SUSDS } from "./fixtures/identity-bound-reserve-readers";
import { resolveAdapterCoin, runAdapter, type AdapterNetworkSpec, type AdapterRpcValue, type AdapterRun } from "./reserve-adapter.test-support";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { BTCFI_HANDLER_ROWS, BTCFI_MARKET_ROWS } from "./reserve-adapter-payloads.test-support";
import { JPMORGAN_JLTXX_PUBLISHER_URL } from "../jpmorgan-nav";
import { FRNT_LEDGERLENS_URL } from "../frnt-ledgerlens";
import { AXIS_TRANSPARENCY_API_URL } from "../axis-issuer-classes";
import { MEGAUSD_CUSTODY_DISCOVERY_URL } from "../megausd-custody-onchain";
import { EIP1967_BEACON_SLOT } from "../../../lib/reserve-observation/onchain-identity";
import { encodeAddressCallData, encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import COINBASE_ONED_CAPTURE from "./fixtures/coinbase-oned-por.json";
import type { TetherTransparencyResponse } from "../tether-transparency";

const TETHER_TRANSPARENCY_CAPTURE = readGzipJsonFixture<Required<TetherTransparencyResponse>>(new URL("./fixtures/tether-transparency.json.gz", import.meta.url));
interface AlchemixMytCapture {
  capturedAt: string;
  chains: Record<string, {
    block: { hash: string; number: number; timestamp: number };
    calls: Record<string, string>;
  }>;
}
const ALCHEMIX_MYT_CAPTURE = readGzipJsonFixture<AlchemixMytCapture>(new URL("./fixtures/alchemix-myt-2026-12-02.json.gz", import.meta.url));
// Captured 2026-12-08 at Base block 67749883: every Alchemist, VaultV2 and strategy
// read the adapter makes for alusdb-alchemix, including the MorphoBlueMarketStrategy
// morpho()/marketId() pins (collateralToken() is savUSD 0xa6ef20fe…848ff).
export const ALCHEMIX_BASE_MYT_CAPTURE = readGzipJsonFixture<AlchemixMytCapture>(new URL("./fixtures/alchemix-myt-base-2026-12-08.json.gz", import.meta.url));
export const ALCHEMIX_BASE_MORPHO_STRATEGY = "0x688af26bb164fda2c9c87fcb9066e38ef28fc3ef";
export const ALCHEMIX_BASE_MORPHO_MARKET = "0x4217fed63c853537fb818f4ba4416bc708c3d7534913532feb34c3511ce2aba6";
export function alchemixBaseMytNetwork(overrides: Record<string, AdapterRpcValue> = {}): AdapterNetworkSpec {
  const capture = ALCHEMIX_BASE_MYT_CAPTURE.chains.base!;
  const rpc: Record<string, AdapterRpcValue> = { "base:eth_getBlockByNumber": capture.block };
  for (const [call, answer] of Object.entries(capture.calls)) rpc[`base:${call}`] = answer;
  return { rpc: { ...rpc, ...overrides } };
}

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

type ReplayOptions = Pick<AdapterCorpusCase, "coin" | "nowSec"> & { outcome?: AdapterCorpusDrift["outcome"] };

function replayCase(
  coinId: string,
  network: AdapterNetworkSpec,
  label: string,
  driftNetwork: AdapterNetworkSpec,
  { outcome = "error", ...options }: ReplayOptions = {},
): AdapterCorpusCase {
  return { coinId, ...options, network, drift: { label, network: driftNetwork, outcome } };
}

function jsonReplay(
  coinId: string,
  url: string,
  payload: unknown,
  label: string,
  driftPayload: unknown,
  { shared = {}, ...options }: ReplayOptions & { shared?: AdapterNetworkSpec } = {},
): AdapterCorpusCase {
  return replayCase(
    coinId,
    { ...shared, json: { [url]: payload, ...shared.json } },
    label,
    { ...shared, json: { [url]: driftPayload, ...shared.json } },
    options,
  );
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
  "usda-independent-assurance",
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
    "usda-independent-assurance": INDEPENDENT_ASSURANCE_REASON,
  },
);

const CORPUS_BACKLOG_NAMES = [
  "money-llamma", "hylo-solana", "3jane-usd3", "accountable", "anzen-usdz", "moc-doc", "moc-v3-buckets",
  "astherus-earn-wrapper", "bridge-transparency", "cap-vault", "chainlink-nav",
  "chronicle-nav", "chainlink-por", "circle-transparency", "collateral-positions-api", "crvusd", "curated-validated",
  "usdai-hub", "dola-inverse", "erc4626-single-asset", "escrow-balance", "evm-branch-balances", "parallelizer-balances",
  "xdai-bridge", "xpr-account-balances", "flying-tulip-ftusd", "frax-balance-sheet", "fx",
  "sodax-sonic", "gho", "hive-hbd-protocol", "idle-cdo-epoch-variant", "infinifi", "initia-wrapper-vault",
  "kava-cdp", "hliquity-hedera", "krwq-custodian", "liquity-v1", "liquity-native-active-pool", "liquity-v2-branches",
  "m0", "m0-wrapper-underlying", "megausd-custody", "mento", "origin-vault-balances",
  "quantoz-transparency", "re-metrics", "reserve-protocol-dtf", "sgforge-coinvertible",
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
    "hylo-solana": "The atomic Solana account census, separate price response and failure mutations are replayed by hylo-solana.test.ts using hylo-solana-account-census.json.gz.",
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

// RA-3b USDC/USDtb balances at block 26300177 with geo-blocked discovery.
const { coin: megausd, config: megausdConfig } = resolveAdapterCoin("megausd-custody-onchain", "usdm-mega");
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
  "ethereum:0xf6e72db5454dd049d0788e411b06cfaf16853042:0x568d4b6f": null,
  "ethereum:0xf6e72db5454dd049d0788e411b06cfaf16853042:0xfae036d5": null,
  "0x7bd2bea7": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0xcccef9e2": "0x37305b1cd40574e4c5ce33f8e8306be057fd7341",
  "balanceOf(address)": 123_456_000000n,
};

const SINGLE_ASSET_ENDPOINT = "https://api.sdc.stablecorp.ca/reports/balances?type=unformatted_json";
// Full issuer capture: ETH/Base/ARC inventory deliberately does not establish
// the catalog's Ethereum/Base/Solana perimeter or a reserve-accounting clock.
const SINGLE_ASSET_FIXTURE = QCAD_BALANCES_CAPTURE;

const BTCFI_MARKET_ENDPOINT = "https://www.btcfi.one/api/getBtcfiMarket?isTestnet=false";
const BTCFI_HANDLERS_ENDPOINT = "https://www.btcfi.one/api/getAvailableBtcfiHandlers?isTestnet=false";

// Trimmed happy path from usdd-data-platform.test.ts (USDD data-platform capture
// values). The coin's real config is the chain=tron feed, so the replay also
// answers the same-run TronGrid PSM probe from the adapter test's pinned words.
const USDD_LATEST_ENDPOINT = "https://app-api.usdd.io/data-platform/latest-collateral?chain=tron";
const USDD_TRON_GRID_ENDPOINT = "https://api.trongrid.io/walletsolidity/triggerconstantcontract";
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
const USDD_PSM_WORDS: Record<string, string> = {
  "gemJoin()": USDD_PSM_GEM_JOIN_WORD,
  "usdd()": USDD_PSM_USDD_WORD,
  "buyEnabled()": abiWord(1n),
  "tout()": abiWord(0n),
  "balanceOf(address)": abiWord(33_195_883_987_282n),
};
const respondToUsddTronGrid = async (request: Request) => {
  const body = await request.clone().json() as { function_selector?: string };
  const word = USDD_PSM_WORDS[body.function_selector ?? ""];
  return word == null
    ? { result: { result: false } }
    : { result: { result: true }, constant_result: [word] };
};

/**
 * Shared makina-strategy wire fixtures for fetch-level tests.
 *
 * The strategy and allocations payloads are committed wire captures (see
 * `fixtures/makina-strategy.json`, `fixtures/makina-allocations.json`). The RPC
 * table answers the adapter's same-block AsyncRedeemer route reads: one
 * Multicall3 `aggregate3` batch over the redeemer/Machine/USDC/DUSD identities,
 * counters and balances, the EIP-1967 beacon slot storage read, the beacon
 * `implementation()` call, the reviewed implementation's runtime code, and the
 * `convertToAssets(lockedShares)` queue-depth call.
 */
export const MAKINA_STRATEGY_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/makina-strategy.json", import.meta.url), "utf8"),
);
export const MAKINA_ALLOCATIONS_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/makina-allocations.json", import.meta.url), "utf8"),
);

// Runtime code of the reviewed AsyncRedeemer implementation
// 0x18a68a9ef93960c27894b5661b510980a6a93baf (beacon-repointed successor of
// 0x49c4...74511 with a line-identical verified main source), captured from a
// public Ethereum RPC. Its keccak256 is the adapter's reviewed
// implementation-code pin, so serving the real bytes exercises the real
// identity check.
export const MAKINA_REVIEWED_IMPLEMENTATION_RUNTIME_CODE = readGzipTextFixture(new URL("./fixtures/makina-async-redeemer-runtime-code.txt.gz", import.meta.url)).trim();

export const MAKINA_STRATEGY_URL =
  "https://api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721";
export const MAKINA_ALLOCATIONS_URL = `${MAKINA_STRATEGY_URL}/allocations`;

export const MAKINA_MACHINE = "0x6b006870c83b1cd49e766ac9209f8d68763df721";
export const MAKINA_ASYNC_REDEEMER = "0x1303c26cfe06bac5bfee29907f37919643def75c";
export const MAKINA_DUSD = "0x1e33e98af620f1d563fcd3cfd3c75ace841204ef";
export const MAKINA_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
export const MAKINA_BEACON = "0x1f20cdfa19b860f0dd78fefbb052be5aa5003dd9";
export const MAKINA_REVIEWED_IMPLEMENTATION = "0x18a68a9ef93960c27894b5661b510980a6a93baf";
export const MAKINA_REVIEWED_IMPLEMENTATION_CODE_HASH =
  "0x16650c691f2c846f529f23c1050d07ceb4919bfacae4f71e83b54f55837fb5e2";
export const MAKINA_BLOCK = 25_646_765;
export const MAKINA_LOCKED_SHARES = 3_000n * 10n ** 18n;

const MAKINA_BALANCE_OF_SELECTOR = "0x70a08231";
const MAKINA_CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a";

/** 64-char ABI word body (no 0x prefix) for embedding in calldata routing keys. */
function makinaWord(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

/**
 * The same-block AsyncRedeemer route reads. Keys name the exact contract and
 * calldata the adapter sends; `overrides` swap individual answers for drift
 * cases.
 */
export function makinaRouteRpc(
  overrides: Record<string, AdapterRpcValue> = {},
): Record<string, AdapterRpcValue> {
  return {
    [`${MAKINA_MACHINE}:lastTotalAum()`]: null,
    [`${MAKINA_MACHINE}:lastGlobalAccountingTime()`]: null,
    [`${MAKINA_MACHINE}:hubCaliber()`]: null,
    [`${MAKINA_ASYNC_REDEEMER}:0x75c60225`]: MAKINA_MACHINE, // machine()
    [`${MAKINA_MACHINE}:0xda68cf8b`]: MAKINA_USDC, // accountingToken()
    [`${MAKINA_MACHINE}:0x6c9fa59e`]: MAKINA_DUSD, // shareToken()
    [`${MAKINA_USDC}:${MAKINA_BALANCE_OF_SELECTOR}${makinaWord(BigInt(MAKINA_MACHINE))}`]: 120_722_783n, // Machine idle USDC
    [`${MAKINA_DUSD}:${MAKINA_BALANCE_OF_SELECTOR}${makinaWord(BigInt(MAKINA_ASYNC_REDEEMER))}`]: MAKINA_LOCKED_SHARES, // locked DUSD
    [`${MAKINA_USDC}:${MAKINA_BALANCE_OF_SELECTOR}${makinaWord(BigInt(MAKINA_ASYNC_REDEEMER))}`]: 3_679n, // reserved unclaimed USDC
    [`${MAKINA_ASYNC_REDEEMER}:0x184d69ab`]: 0, // whitelist enabled
    [`${MAKINA_ASYNC_REDEEMER}:0x1c34eb35`]: 1, // sanctions check enabled
    [`${MAKINA_ASYNC_REDEEMER}:0xf9823a5c`]: 43_200, // minimum finalization delay
    [`${MAKINA_ASYNC_REDEEMER}:0x6a84a985`]: 344, // next request id
    [`${MAKINA_ASYNC_REDEEMER}:0x667a739e`]: 342, // last finalized request id
    [`${MAKINA_ASYNC_REDEEMER}:0x0912ae6d`]: 10n ** 18n, // minimum redeem shares
    [`eth_getStorageAt:${MAKINA_ASYNC_REDEEMER}:${EIP1967_BEACON_SLOT}`]: MAKINA_BEACON,
    [`${MAKINA_BEACON}:0x5c60da1b`]: MAKINA_REVIEWED_IMPLEMENTATION, // beacon.implementation()
    [`${MAKINA_MACHINE}:${MAKINA_CONVERT_TO_ASSETS_SELECTOR}${makinaWord(MAKINA_LOCKED_SHARES)}`]: 3_104_889_979n, // convertToAssets(locked)
    ...overrides,
  };
}

/** Full network spec for one makina-strategy fetch, with per-case overrides. */
export function makinaNetworkSpec(
  options: {
    allocations?: unknown;
    rpc?: Record<string, AdapterRpcValue>;
    code?: Record<string, string>;
  } = {},
): AdapterNetworkSpec {
  return {
    json: {
      [MAKINA_STRATEGY_URL]: MAKINA_STRATEGY_FIXTURE,
      [MAKINA_ALLOCATIONS_URL]: options.allocations ?? MAKINA_ALLOCATIONS_FIXTURE,
    },
    rpc: makinaRouteRpc(options.rpc),
    code: {
      [`ethereum:${MAKINA_REVIEWED_IMPLEMENTATION}`]: MAKINA_REVIEWED_IMPLEMENTATION_RUNTIME_CODE,
      ...options.code,
    },
    block: { number: MAKINA_BLOCK },
  };
}

const MAKINA_ALLOCATIONS_DRIFTED = structuredClone(MAKINA_ALLOCATIONS_FIXTURE);
delete MAKINA_ALLOCATIONS_DRIFTED.data.positions[0].updated_at;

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
  "ethereum:0x09d4214c03d01f49544c0448dbe3a27f768f2b34:0x313ce567": null,
  "ethereum:0x4809010926aec940b550d34a46a52739f996d75d:0x33fdbbe5": null,
  "ethereum:0x4809010926aec940b550d34a46a52739f996d75d:0xa5a4dcf7": null,
  "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48:0x313ce567": null,
  "0x4809010926aec940b550d34a46a52739f996d75d:0x6f307dc3": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0x4809010926aec940b550d34a46a52739f996d75d:0x59356c5c": 4_000000n,
  "0x4809010926aec940b550d34a46a52739f996d75d:0x5c975abb": false,
};

// Trimmed happy path from resupply-pairs.test.ts replayed against the coin's
// real 11-pair catalog config; every pair's collateral vault is answered
// synthetically with asset() round-tripping to the reviewed underlying.
const RESUPPLY_HANDLER = "0x5eeb063d0abefbbc78f576e28d762a16b637a025";
const RESUPPLY_CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e";
const RESUPPLY_FRXUSD = "0xcacd6fd266af91b8aed52accc382b4e165586e29";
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
      `0x${abiWord(0n)}${abiWord(borrow)}${abiWord(borrow)}${abiWord(shares)}`;
    rpc[`${collateral}:0x07a2d13a`] = borrow;
    rpc[`${collateral}:0x38d52e0f`] = mismatchedVault && index === 0 ? RESUPPLY_FRXUSD : underlying;
  });
  return rpc;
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
    rpc[`${app}:0x716c53c2`] = `0x${abiWord(10n ** 18n)}${abiWord(debt)}`;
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

// Reviewed Ethereum block 26088429 (2026-09-30); the `theo-thusd-redemption
// invariants` describe in adapter-corpus.test.ts replays this same table. The
// allowance-limited float is min(360760.446791, 200400) USDC +
// min(20000, 400300) USDT = 220400 USD; the positive 200000 thUSD per-block cap
// is throughput context, not a float cap.
export const THEO_MINTER = "0x2d99ac801dc0edadd53f5688fef2317932e8696e";
export const THEO_THUSD = "0xa3fe5c7596024e6811e14f029937d5bd8ae485b3";
const THEO_CASH_WALLET = "0xec417ccb6dd26868cca993a92f37217b1d4b3c2f";
export const THEO_ASSETS = {
  USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7",
} as const;
const THEO_SUPPORTED_ASSETS_SELECTOR = toFunctionSelector("supportedAssets(address)");
export const THEO_BLOCK = { number: 26_088_429, timestamp: 1_790_748_096 };
function contractReads(address: string, methods: Record<string, AdapterRpcValue>) {
  return Object.fromEntries(Object.entries(methods).map(([method, value]) => [`${address}:${method}`, value]));
}

export const THEO_RPC = {
  ...contractReads(THEO_MINTER, {
    "thusd()": THEO_THUSD,
    "redeemDestination()": THEO_CASH_WALLET,
    "paused()": false,
    "maxRedeemPerBlock()": 200_000_000000n,
    "redeemedPerBlock(uint256)": 0n,
    "redeemFeeBps()": 5n,
    "MAX_FEE_BPS()": 10n,
    "supportedAssets(address)": true,
  }),
  ...contractReads(THEO_THUSD, {
    "decimals()": 6n,
    "totalSupply()": 132_370_676_056526n,
  }),
  ...contractReads(THEO_ASSETS.USDC, {
    "decimals()": 6n,
    "balanceOf(address)": 360_760_446791n,
    "allowance(address,address)": 200_400_000000n,
  }),
  ...contractReads(THEO_ASSETS.USDT, {
    "decimals()": 6n,
    "balanceOf(address)": 20_000_000000n,
    "allowance(address,address)": 400_300_000000n,
  }),
};

/**
 * Full-calldata route for one reviewed output asset's `supportedAssets(address)`
 * answer. The selector-keyed default in `THEO_RPC` answers both assets, so a
 * per-asset drift (USDT unsupported while USDC stays supported) must key the
 * exact calldata.
 */
export function theoSupportedAssetsRoute(asset: keyof typeof THEO_ASSETS): string {
  return `${THEO_MINTER}:${encodeAddressCallData(THEO_SUPPORTED_ASSETS_SELECTOR, THEO_ASSETS[asset])}`;
}

// Captured 2026-12-02 at one block per chain (Ethereum 26544636, Optimism
// 160321100, Arbitrum 529547854): every Alchemist, VaultV2 and strategy read
// the adapter makes, plus each chain's own block header.
export { ALCHEMIX_MYT_CAPTURE };
export function alchemixMytNetwork(overrides: Record<string, AdapterRpcValue> = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {};
  for (const [chain, capture] of Object.entries(ALCHEMIX_MYT_CAPTURE.chains)) {
    rpc[`${chain}:eth_getBlockByNumber`] = capture.block;
    for (const [call, answer] of Object.entries(capture.calls)) rpc[`${chain}:${call}`] = answer;
  }
  return { rpc: { ...rpc, ...overrides } };
}
const ALCHEMIX_MYT_SIUSD_STRATEGY = "0x688af26bb164fda2c9c87fcb9066e38ef28fc3ef";

// Captured 2026-10-02 from the issuer token-backing API; apart from the capture
// stamp, copied unchanged from agents/2026-10-01-curation-pass/nr/scratch/usdv-solomon-v2/live-probe-validated.json.
// Use an explicit HTTP envelope because the issuer's own `status` field would
// otherwise be interpreted as the harness response status.
const SOLOMON_CHANCERY_ENDPOINT = "https://data.solomonlabs.io/api/solomon-protocol/token-backing";

const FRNT_LEDGERLENS_CAPTURE = JSON.parse(
  readGzipTextFixture(new URL("./fixtures/frnt-ledgerlens.txt.gz", import.meta.url))
    .replace(/<!--[^]*?-->\s*/g, ""),
);

export const CORPUS_CASES: Record<string, AdapterCorpusCase> = {
  "spark-usdc-v1-inventory": replayCase(
    "susdc-spark-v1",
    SPARK_INVENTORY_NETWORK,
    "receipt custody is absent despite readable idle cash",
    { ...SPARK_INVENTORY_NETWORK, rpc: { ...SPARK_INVENTORY_NETWORK.rpc, [`${SPARK_SUSDS}:${SPARK_BALANCE_CALL}`]: null } },
    { nowSec: 1791407717 },
  ),
  "forest-road-reserve-manager": replayCase(
    "usdfr-forest-road",
    FOREST_ACCOUNTING_NETWORK,
    "aggregate backing diverges from normalized cash and accrued net credit",
    { ...FOREST_ACCOUNTING_NETWORK, rpc: { ...FOREST_ACCOUNTING_NETWORK.rpc, [`${FOREST_MANAGER}:0x02df9274`]: 1n } },
    { nowSec: FOREST_ACCOUNTING_NETWORK.block.timestamp + 30 },
  ),
  "jpmorgan-nav": replayCase(
    "jltxx-jpmorgan",
    { html: { [JPMORGAN_JLTXX_PUBLISHER_URL]: JPMORGAN_NAV_CAPTURE } },
    "transaction NAV becomes a non-numeric dollar value",
    {
      html: {
        [JPMORGAN_JLTXX_PUBLISHER_URL]: JPMORGAN_NAV_CAPTURE.replace(
          "- **Transaction NAV As of 10/01/2026**: $1.00",
          "- **Transaction NAV As of 10/01/2026**: $NaN",
        ),
      },
    },
    { nowSec: Date.parse("2026-10-03T00:49:01Z") / 1000 },
  ),
  "tether-transparency": jsonReplay(
    "usdt-tether",
    TETHER_ENDPOINT,
    TETHER_CAPTURE,
    "total_assets becomes a non-numeric string",
    {
      data_formatted: [{ ...TETHER_CAPTURE.data_formatted[0], total_assets: "not-a-number" }],
    },
    { nowSec: 1_783_555_140 + 3_600 },
  ),
  "tether-transparency-mxnt": jsonReplay(
    "mxnt-tether",
    TETHER_ENDPOINT,
    TETHER_MXNT_CAPTURE,
    "MXNT total_assets becomes a non-numeric string",
    {
      data_formatted: TETHER_MXNT_CAPTURE.data_formatted.map((entry) => ({
        ...entry, total_assets: "not-a-number",
      })),
    },
    { nowSec: 1_783_555_140 + 3_600 },
  ),
  "axis-issuer-classes": jsonReplay(
    "usdx-axis",
    AXIS_TRANSPARENCY_API_URL,
    AXIS_TRANSPARENCY_CAPTURE,
    "the issuer payload drops the asset-class breakdown",
    {
      ...(AXIS_TRANSPARENCY_CAPTURE as object),
      [AXIS_DASHBOARD_BREAKDOWN]: {},
    },
    { nowSec: Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000) },
  ),
  "megausd-custody-onchain": replayCase(
    "usdm-mega",
    MEGAUSD_ONCHAIN_NETWORK,
    "one roster custodian balance is unreadable",
    {
      ...MEGAUSD_ONCHAIN_NETWORK,
      rpc: {
        ...MEGAUSD_ONCHAIN_NETWORK.rpc,
        [`${MEGAUSD_USDC}:${encodeBalanceOfCallData(MEGAUSD_ONCHAIN_CUSTODIANS[2]!)}`]: null,
      },
    },
    { nowSec: MEGAUSD_ONCHAIN_NOW, coin: { ...megausd, liveReservesConfig: {
      ...megausdConfig, params: { ...megausdConfig.params, rosterReviewedAt: "2026-10-29T18:25:11Z" },
    } } },
  ),
  "ethena-whitelabel": jsonReplay(
    "suiusde-sui",
    WHITELABEL_ENDPOINT,
    WHITELABEL_CAPTURE,
    "the stablecoin row renames totalSupply",
    {
      data: [{ ...WHITELABEL_CAPTURE.data[0], totalSupply: undefined, supply: 100 }],
    },
    { nowSec: 1_757_003_600 },
  ),
  "usdtb-transparency": jsonReplay(
    "usdtb-ethena",
    USDTB_ENDPOINT,
    USDTB_CAPTURE,
    "the BUIDL backing key is renamed upstream",
    { ...USDTB_CAPTURE, backingAssets: { BUIDLX: [{ amount: 90 }] } },
    { nowSec: 1_757_003_600, outcome: "degraded" },
  ),
  ethena: jsonReplay(
    "usde-ethena",
    ETHENA_ENDPOINT,
    ETHENA_FIXTURE,
    "totalBackingAssetsInUsd is dropped",
    { ...ETHENA_FIXTURE, totalBackingAssetsInUsd: undefined },
    { nowSec: 1_757_003_600, shared: { rpc: ETHENA_RPC, json: { [ETHENA_STATUS_ENDPOINT]: ETHENA_STATUS_FIXTURE } } },
  ),
  "sky-makercore": jsonReplay(
    "usds-sky",
    SKY_ENDPOINT,
    SKY_FIXTURE,
    "stablecoins.collateral is dropped",
    {
      ...SKY_FIXTURE,
      results: [{ ...SKY_FIXTURE.results[0], collateral: undefined }, SKY_FIXTURE.results[1]],
    },
    { nowSec: 1_757_003_600, shared: { rpc: SKY_RPC } },
  ),
  falcon: jsonReplay(
    "usdf-falcon",
    FALCON_ENDPOINT,
    FALCON_FIXTURE,
    "usdf.supply is dropped",
    { ...FALCON_FIXTURE, usdf: { ...FALCON_FIXTURE.usdf, supply: undefined } },
    { nowSec: 1_757_003_600 },
  ),
  jupusd: jsonReplay(
    "jupusd-jupiter",
    JUPUSD_ENDPOINT,
    JUPUSD_FIXTURE,
    "totalSupply is dropped",
    { ...JUPUSD_FIXTURE, totalSupply: undefined },
    { nowSec: 1_757_003_600, shared: { json: { ...JUPUSD_AUXILIARY } } },
  ),
  "single-asset": jsonReplay(
    "qcad-stablecorp",
    SINGLE_ASSET_ENDPOINT,
    SINGLE_ASSET_FIXTURE,
    "a native liability component identity is absent",
    {
      ...SINGLE_ASSET_FIXTURE,
      chains: SINGLE_ASSET_FIXTURE.chains.map(({ chain: _chain, ...row }) => row),
    },
    { nowSec: Date.parse("2026-10-07T21:01:00Z") / 1000 },
  ),
  btcfi: jsonReplay(
    "btcusd-btcfi",
    BTCFI_MARKET_ENDPOINT,
    BTCFI_MARKET_ROWS,
    "a collateral row deposit_value is dropped",
    BTCFI_MARKET_ROWS.map((row, index) => index === 0 ? { ...row, deposit_value: undefined } : row),
    { shared: { json: { [BTCFI_HANDLERS_ENDPOINT]: BTCFI_HANDLER_ROWS } } },
  ),
  "usdd-data-platform": replayCase(
    "usdd-tron-dao-reserve",
    {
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
    "a TRX-C vault row's lockedValue arrives as a formatted string",
    {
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
    { nowSec: USDD_NOW_SEC },
  ),
  "makina-strategy": replayCase(
    "dusd-dialectic",
    makinaNetworkSpec(),
    "a position's updated_at timestamp is dropped",
    makinaNetworkSpec({ allocations: MAKINA_ALLOCATIONS_DRIFTED }),
    // Replay after both generated_at instants. The oldest position still bounds freshness.
    { nowSec: 1_785_317_301, outcome: "degraded" },
  ),
  reservoir: jsonReplay(
    "rusd-reservoir",
    RESERVOIR_ENDPOINT,
    RESERVOIR_CAPTURE,
    "the balance-sheet assets array is dropped",
    { ...RESERVOIR_CAPTURE, assets: undefined },
    { shared: { rpc: RESERVOIR_RPC } },
  ),
  "resupply-pairs": replayCase(
    "reusd-resupply",
    { rpc: resupplyCorpusRpc() },
    "a Curve-Lend collateral vault reports the wrong asset()",
    { rpc: resupplyCorpusRpc(true) },
  ),
  "river-protocol-info": replayCase(
    "satusd-river",
    { json: { [RIVER_ENDPOINT]: RIVER_CAPTURE }, rpc: riverCorpusRpc() },
    "the payload tvl field is dropped",
    { json: { [RIVER_ENDPOINT]: { ...RIVER_CAPTURE, tvl: undefined } }, rpc: riverCorpusRpc() },
    { nowSec: 1_776_290_400 + 3_600 },
  ),
  "theo-thusd-redemption": replayCase(
    "thusd-theo",
    { block: THEO_BLOCK, rpc: THEO_RPC },
    "USDT decimals drift from the reviewed six-decimal units",
    { block: THEO_BLOCK, rpc: { ...THEO_RPC, [`${THEO_ASSETS.USDT}:decimals()`]: 18n } },
    { nowSec: THEO_BLOCK.timestamp + 60 },
  ),
  "alchemix-myt": {
    coinId: "alusd-alchemix",
    nowSec: Math.floor(Date.parse(ALCHEMIX_MYT_CAPTURE.capturedAt) / 1000),
    network: alchemixMytNetwork(),
    drift: {
      label: "a reviewed strategy adapter reports a target other than its reviewed siUSD position",
      network: alchemixMytNetwork({
        [`ethereum:${ALCHEMIX_MYT_SIUSD_STRATEGY}:siUSD()`]: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      }),
      outcome: "error",
    },
  },
  "solomon-chancery": jsonReplay(
    "usdv-solomon-v2",
    SOLOMON_CHANCERY_ENDPOINT,
    { status: 200, json: SOLOMON_CHANCERY_CAPTURE },
    "the issuer reserve total is dropped while plausible holdings remain",
    {
      status: 200,
      json: {
        ...SOLOMON_CHANCERY_CAPTURE,
        data: { ...SOLOMON_CHANCERY_CAPTURE.data, totalUsd: undefined },
      },
    },
    { nowSec: Math.floor(Date.parse(SOLOMON_CHANCERY_CAPTURE.sourceAt) / 1000) + 120 },
  ),
  "frnt-ledgerlens": jsonReplay(
    "frnt-wyoming",
    FRNT_LEDGERLENS_URL,
    FRNT_LEDGERLENS_CAPTURE,
    "FBO cash summary loses its measured amount",
    JSON.parse(
      JSON.stringify(FRNT_LEDGERLENS_CAPTURE).replace('"s":51230.78', '"s":null'),
    ),
    { nowSec: Date.parse("2026-10-03T06:35:30Z") / 1000 },
  ),
  "coinbase-oned-por": jsonReplay(
    "oned-gennius",
    COINBASE_ONED_CAPTURE.capture.sourceUrl,
    COINBASE_ONED_CAPTURE.capture.payload,
    "persisted query hash is no longer recognized",
    {
      errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }],
    },
    { nowSec: Date.parse("2026-10-03T07:21:00Z") / 1000 },
  ),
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
