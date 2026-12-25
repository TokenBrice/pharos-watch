import { URL } from "node:url";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { ReserveSlice } from "@shared/types/reserves";
import usdx from "@shared/data/stablecoins/coins/usdx-kava.json";
import swanusdSource from "@shared/data/stablecoins/coins/swanusd-swan.json";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import m0SolanaCapture from "./m0-solana-local-2026-10-21.json";
import type { AdapterNetworkSpec, AdapterRpcValue } from "../reserve-adapter.test-support";
import type { AdapterCorpusCase } from "../adapter-corpus.test-support";
import type { BackingAndSupplyPayload } from "../../custody-inventory";
import type {
  KavaBankSupplyPayload,
  KavaBlockPayload,
  KavaCdpParamsPayload,
  KavaCdpPrincipalPayload,
  KavaCdpTotalsPayload,
  KavaPricefeedPricesPayload,
} from "../../kava-cdp";
import type { FraxBalanceSheetResponse } from "../../frax";
import type { UnitedPorPayload } from "../../united-por";

// ---- Retired megausd-custody.test.ts payload capture ----
export const MEGAUSD_URL = "https://app.megausd.money/api/transparency/backing-and-supply/current";

export const MEGAUSD_BACKING: BackingAndSupplyPayload = {
  backingAssets: {
    USDC: [
      { amount: 1618402.389424, custodian: "0xE0406beE6D58bCd7C1cA78191b6fde9CA060F6f2" },
      { amount: 15319532.925638, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" },
      { amount: 440, custodian: "0x01b3AfeBdA3ED0E55feDb10DAdA5eF8Dbe8f8d0C" },
      { amount: 1000.109, custodian: "0x99F97f2822478f71e6ea8BD872e61DF10aE19ccd" },
      { amount: 0, custodian: "0xF6a4347Fe4F2c8D7228d3d53ab8e0d0cFC507DDC" },
    ],
    USDm: [{ amount: 0, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
    USDtb: [
      { amount: 1607.822777, custodian: "0xE0406beE6D58bCd7C1cA78191b6fde9CA060F6f2" },
      { amount: 19187.0188631, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" },
      { amount: 121, custodian: "0x01b3AfeBdA3ED0E55feDb10DAdA5eF8Dbe8f8d0C" },
    ],
  },
  lastUpdatedAt: "2026-09-09T15:55:59.000Z",
  supply: 31379.8289956866,
};

// ---- Retired liquity-v1.test.ts TroveManager fixture ----
export const TROVE_MANAGER = "0xA39739EF8b0231DbFA0DcdA07d7e29faAbCf4bb2";
const LIQUITY_PRICE_FEED = "0x4c517D4e2C851CA76d7eC94B805269Df0f2201De";
const LIQUITY_COLLATERAL_SELECTOR = "0x887105d3";
const LIQUITY_DEBT_SELECTOR = "0x795d26c3";
const LIQUITY_MCR_SELECTOR = "0x794e5724";
const LIQUITY_GET_TCR_SELECTOR = "0xb82f263d";
const LIQUITY_FETCH_PRICE_SELECTOR = "0x0fdb11cf";
const LIQUITY_REDEMPTION_RATE_SELECTOR = "0xc52861f2";
export const WAD = 10n ** 18n;
const LIQUITY_MCR_RAW = 11n * WAD / 10n;
const WETH_ETHEREUM_ADDRESS = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const ETH_PRICE_URL = `https://coins.llama.fi/prices/current/ethereum:${WETH_ETHEREUM_ADDRESS.toLowerCase()}`;
export const NOW_SEC = 1_800_000_000;

interface LiquitySystemState {
  collateral: bigint | null;
  debt: bigint | null;
  price: bigint | null;
  mcr: bigint | null;
  tcrReadable: boolean;
}

const LIQUITY_DEFAULT_STATE: LiquitySystemState = {
  collateral: 200n * WAD,
  debt: 150_000n * WAD,
  price: 2_000n * WAD,
  mcr: LIQUITY_MCR_RAW,
  tcrReadable: true,
};

export function v1Network(
  overrides: Partial<LiquitySystemState> = {},
  ethPrice: number | null = 2_000,
  rateBps: number | null = 50,
): AdapterNetworkSpec {
  const state = { ...LIQUITY_DEFAULT_STATE, ...overrides };
  const rateRaw = rateBps == null ? null : BigInt(rateBps) * WAD / 10_000n;
  const rpc: Record<string, AdapterRpcValue> = {
    [`ethereum:${LIQUITY_PRICE_FEED}:${LIQUITY_FETCH_PRICE_SELECTOR}`]: state.price,
    [`ethereum:${TROVE_MANAGER}:${LIQUITY_COLLATERAL_SELECTOR}`]: state.collateral,
    [`ethereum:${TROVE_MANAGER}:${LIQUITY_DEBT_SELECTOR}`]: state.debt,
    [`ethereum:${TROVE_MANAGER}:${LIQUITY_MCR_SELECTOR}`]: state.mcr,
    [`ethereum:${TROVE_MANAGER}:${LIQUITY_GET_TCR_SELECTOR}`]: (call) => {
      if (!state.tcrReadable || state.collateral == null || state.debt == null || state.debt === 0n) return null;
      const priceArg = BigInt(`0x${call.data.slice(LIQUITY_GET_TCR_SELECTOR.length)}`);
      return (state.collateral * priceArg) / state.debt;
    },
    [`ethereum:${TROVE_MANAGER}:${LIQUITY_REDEMPTION_RATE_SELECTOR}`]: rateRaw,
  };
  return {
    rpc,
    json: {
      [ETH_PRICE_URL]: ethPrice == null
        ? { coins: {} }
        : {
            coins: {
              [`ethereum:${WETH_ETHEREUM_ADDRESS.toLowerCase()}`]: {
                price: ethPrice,
                timestamp: NOW_SEC,
                confidence: 1,
              },
            },
          },
    },
  };
}

// ---- Retired kava-cdp.test.ts LCD captures ----
const LCD_ORIGIN = "https://api.kava.io";
const ARCHIVE_LCD_ORIGIN = "https://api.data.kava.io";
const TOTAL_COLLATERAL_URL = `${LCD_ORIGIN}/kava/cdp/v1beta1/totalCollateral`;
const ARCHIVE_TOTAL_COLLATERAL_URL = `${ARCHIVE_LCD_ORIGIN}/kava/cdp/v1beta1/totalCollateral`;

// Captured 2026-09-09 from the public Kava LCD (https://api.data.kava.io).
const TOTAL_COLLATERAL: KavaCdpTotalsPayload = {
  total_collateral: [
    { collateral_type: "bnb-a", amount: { denom: "bnb", amount: "249610005372" } },
    { collateral_type: "btcb-a", amount: { denom: "btcb", amount: "6256568578" } },
    { collateral_type: "busd-a", amount: { denom: "busd", amount: "86207769963709" } },
    { collateral_type: "busd-b", amount: { denom: "busd", amount: "10000000000" } },
    { collateral_type: "hard-a", amount: { denom: "hard", amount: "0" } },
    { collateral_type: "hbtc-a", amount: { denom: "hbtc", amount: "65000000000" } },
    { collateral_type: "swp-a", amount: { denom: "swp", amount: "0" } },
    { collateral_type: "ukava-a", amount: { denom: "ukava", amount: "40002642242977" } },
    { collateral_type: "usdt-a", amount: { denom: "erc20/tether/usdt", amount: "102797461579" } },
    { collateral_type: "xrpb-a", amount: { denom: "xrpb", amount: "172157183731604" } },
  ],
};

const TOTAL_PRINCIPAL: KavaCdpPrincipalPayload = {
  total_principal: [
    { collateral_type: "bnb-a", amount: { denom: "usdx", amount: "354264229965" } },
    { collateral_type: "btcb-a", amount: { denom: "usdx", amount: "1639014011659" } },
    { collateral_type: "busd-a", amount: { denom: "usdx", amount: "837987882801" } },
    { collateral_type: "busd-b", amount: { denom: "usdx", amount: "89533890" } },
    { collateral_type: "xrpb-a", amount: { denom: "usdx", amount: "744848610287" } },
    { collateral_type: "ukava-a", amount: { denom: "usdx", amount: "140555725875" } },
    { collateral_type: "hard-a", amount: { denom: "usdx", amount: "5804835" } },
    { collateral_type: "hbtc-a", amount: { denom: "usdx", amount: "3672104985666" } },
    { collateral_type: "swp-a", amount: { denom: "usdx", amount: "4889684" } },
    { collateral_type: "usdt-a", amount: { denom: "usdx", amount: "99397193555" } },
  ],
};

const CDP_PARAMS: KavaCdpParamsPayload = {
  params: {
    collateral_params: [
      { denom: "bnb", type: "bnb-a", spot_market_id: "bnb:usd", conversion_factor: "8", liquidation_ratio: "1.500000000000000000" },
      { denom: "btcb", type: "btcb-a", spot_market_id: "btc:usd", conversion_factor: "8", liquidation_ratio: "1.500000000000000000" },
      { denom: "busd", type: "busd-a", spot_market_id: "busd:usd", conversion_factor: "8", liquidation_ratio: "1.010000000000000000" },
      { denom: "busd", type: "busd-b", spot_market_id: "busd:usd", conversion_factor: "8", liquidation_ratio: "1.100000000000000000" },
      { denom: "xrpb", type: "xrpb-a", spot_market_id: "xrp:usd", conversion_factor: "8", liquidation_ratio: "1.500000000000000000" },
      { denom: "ukava", type: "ukava-a", spot_market_id: "kava:usd", conversion_factor: "6", liquidation_ratio: "1.500000000000000000" },
      { denom: "hard", type: "hard-a", spot_market_id: "hard:usd", conversion_factor: "6", liquidation_ratio: "1.500000000000000000" },
      { denom: "hbtc", type: "hbtc-a", spot_market_id: "btc:usd", conversion_factor: "8", liquidation_ratio: "1.500000000000000000" },
      { denom: "swp", type: "swp-a", spot_market_id: "swp:usd", conversion_factor: "6", liquidation_ratio: "1.500000000000000000" },
      { denom: "erc20/tether/usdt", type: "usdt-a", spot_market_id: "usdt:usd", conversion_factor: "6", liquidation_ratio: "1.010000000000000000" },
    ],
  },
};

const PRICEFEED_PRICES: KavaPricefeedPricesPayload = {
  prices: [
    { market_id: "bnb:usd", price: "741.384999999999977262" },
    { market_id: "btc:usd", price: "78662.295000000002910383" },
    { market_id: "busd:usd", price: "1.000000000000000000" },
    { market_id: "hard:usd", price: "0.001000000000000000" },
    { market_id: "kava:usd", price: "0.060665000000000001" },
    { market_id: "usdt:usd", price: "1.000000000000000000" },
    { market_id: "usdx:usd", price: "0.660000000000000000" },
    { market_id: "xrp:usd", price: "1.420849999999999976" },
  ],
};

const BANK_SUPPLY: KavaBankSupplyPayload = {
    amount: { denom: "usdx", amount: "10001377482335" },
};

const BLOCK_TIME_ISO = "2026-09-09T16:04:00.753265572Z";
const BLOCK_TIME_SEC = Math.floor(Date.parse(BLOCK_TIME_ISO) / 1000);

const LATEST_BLOCK: KavaBlockPayload = {
  block: { header: { chain_id: "kava_2222-10", height: "22494995", time: BLOCK_TIME_ISO } },
};
function buildKavaLcdFixtures(origin: string): Record<string, unknown> {
  return {
    [`${origin}/kava/cdp/v1beta1/totalCollateral`]: TOTAL_COLLATERAL,
    [`${origin}/kava/cdp/v1beta1/totalPrincipal`]: TOTAL_PRINCIPAL,
    [`${origin}/kava/cdp/v1beta1/params`]: CDP_PARAMS,
    [`${origin}/kava/pricefeed/v1beta1/prices`]: PRICEFEED_PRICES,
    [`${origin}/cosmos/bank/v1beta1/supply/by_denom?denom=usdx`]: BANK_SUPPLY,
    [`${origin}/cosmos/base/tendermint/v1beta1/blocks/latest`]: LATEST_BLOCK,
  };
}

const KAVA_LCD_FIXTURES: Record<string, unknown> = buildKavaLcdFixtures(LCD_ORIGIN);
const ARCHIVE_KAVA_LCD_FIXTURES: Record<string, unknown> = buildKavaLcdFixtures(ARCHIVE_LCD_ORIGIN);

function kavaNetwork(overrides: Record<string, unknown> = {}) {
  return { json: { ...KAVA_LCD_FIXTURES, ...overrides } };
}
export {
  ARCHIVE_KAVA_LCD_FIXTURES,
  ARCHIVE_LCD_ORIGIN,
  ARCHIVE_TOTAL_COLLATERAL_URL,
  BANK_SUPPLY,
  BLOCK_TIME_ISO,
  BLOCK_TIME_SEC,
  CDP_PARAMS,
  KAVA_LCD_FIXTURES,
  LATEST_BLOCK,
  LCD_ORIGIN,
  PRICEFEED_PRICES,
  TOTAL_COLLATERAL,
  TOTAL_COLLATERAL_URL,
  TOTAL_PRINCIPAL,
  kavaNetwork,
};

// ---- Frax balance-sheet capture ----
export const BALANCE_SHEET_ENDPOINT = "https://api.frax.finance/v2/lfrax/balance-sheet/latest";

// The zkEVM rows carry their terminal balances. A contra row offsets each, so that they add nothing to a test's total.
export const ferryRows = (fraxPrice = 1) => [
  ["arbitrum", "0x5a9bef8cea603aac78a523fb245c1a9264d50706", "0x17fc002b466eec40dae837fc4be5c67993ddbd6f"],
  ["avalanche", "0x5dff474cea8a1fa929ac9a3ce2550376af11d2a8", "0xd24c2ad096400b6fbcd2ad8b24e7acbc21a1da64"],
  ["boba", "0x5cba95f0c97cf281c37ca7a24d68578ea60d0dd0", "0x7562f525106f5d54e891e005867bf489b5988cd9"],
  ["bsc", "0x10ef54f944639764d2d5efa272262f06cfaf09ae", "0x90c97f71e18723b0cf0dfa30ee176ab653e89f40"],
  ...[
    "0x06fa869caa1160754c6a0b744da6454c5ea325d4",
    "0x32ddf80508cfd8fed8abe375582fc7cfd20372c4",
    "0x3ef1d856ea62a2292b8690855042095a7ac48b4b",
    "0x43959a388603dcb6b02ca084a55d4c7f3b442c57",
    "0x6ac96f65156281a9383455d704b58a74ea9c9ec4",
    "0x85c5f05ae4cb68190c695a22b292c3ba90696128",
    "0x86e71075e55f0aad27d700017e0783458310c98a",
    "0xa381d58e96ec3818c825e1fb264099448945cf8b",
    "0xdae210bfb0cf8c81edb4b459e2e0ba14d553e2d9",
    "0xfb788f9e20ef426a32a67986654750172a6c1788",
  ].map((holder) => ["ethereum", holder, "0x853d955acef822db058eb8505911ed77f175b99e"]),
  ["fantom", "0x088be716eca24b143fcc9ed06c6ae9977a469cce", "0xdc301622e621166bd8e82f2ca0a26c13ad0be355"],
  ["optimism", "0xb781fcac4b8ef06891f9bad7db9c178b1ce67967", "0x2e3d870790dc77a83dd1d18184acc7439a53f475"],
  ["polygon", "0x6f7f18c15b97dc9fac48ae7f986989f97d25dbc7", "0x45c32fa6df82ead1e2ef74d17b76547eddfaff89"],
  ["polygon_zkevm", "0xeabd7625056bbd2c260f90d0b08759c69d971a5b", "0xff8544fed5379d9ffa8d47a74ce6b91e632ac44d"],
  ["zksync", "0x31cda619b96c96bd7ed8463418e0f65c1ffc8d0a", "0xb4c1544cb4163f4c2eca1ae9ce999f63892d912a"],
  ["ethereum", "0x602ccfee6b4ba8eb5e35cf26e05fdede379e578e", "0xa663b02cf0a4b149d2ad41910cb81e23e1c41c32", "sFRAX"],
  ["polygon_zkevm", "0xe30521fe7f3beb6ad556887b50739d6c7ca667e6", "0x2c37fb628b35dfdfd515d41b0caae11b542773c3", "sFRAX"],
].flatMap(([chain, address, tokenAddress, tokenSymbol = "FRAX"]) => {
  const row = { chain, address, tokenAddress, tokenSymbol, category: "asset:owned:frax", totalValueUsd: 0, tokenQuantity: 0, tokenQuantityE18: "0" };
  if (chain !== "polygon_zkevm") return [row];
  const [tokenQuantity, tokenQuantityE18, price] = tokenSymbol === "sFRAX"
    ? [99_985, "99985000000000000000000", 1] as const : [5_603.41599996, "5603415999960000000000", fraxPrice] as const;
  const totalValueUsd = tokenQuantity * price;
  return [
    { ...row, tokenQuantity, tokenQuantityE18, totalValueUsd },
    { ...row, address: "", category: "asset:contra", tokenQuantity: -tokenQuantity, tokenQuantityE18: `-${tokenQuantityE18}`, totalValueUsd: -totalValueUsd },
  ];
});

export const BALANCE_SHEET_SAMPLE: FraxBalanceSheetResponse = {
    asOfTimestamp: "2026-04-04T13:03:47.000Z",
    totalAssets: 123_010_191, tokenPriceUsd: { FRAX: 1, sFRAX: 1 },
    assets: [
    ...ferryRows(),
    { tokenSymbol: "USDC", totalValueUsd: 415_981.93, category: "asset:owned:usd" },
    { tokenSymbol: "USTB", totalValueUsd: 17_676.98, category: "asset:owned:usd" },
    { tokenSymbol: "WTGXX", totalValueUsd: 51_149_947.74, category: "asset:owned:usd" },
    { tokenSymbol: "WTGXX", totalValueUsd: 65_022.57, category: "asset:owned:usd" },
    { tokenSymbol: "BUIDL", totalValueUsd: 10_000, category: "asset:owned:usd" },
    { tokenSymbol: "USTB", totalValueUsd: 45_504_345.53, category: "asset:owned:usd" },
    { tokenSymbol: "WTGXX", totalValueUsd: 8_265_342.81, category: "asset:owned:usd" },
    { tokenSymbol: "BUIDL", totalValueUsd: 15_581_870.39, category: "asset:owned:usd" },
    { tokenSymbol: "USDB", totalValueUsd: 2_000_003.7, category: "asset:owned:usd" },
  ],
};

// ---- Retired united-por.test.ts payload capture ----
export const UNITED_POR_ENDPOINT = "https://u.tech/u-client-api/v1/public/u/por";

// Captured 2026-07-09 from GET https://u.tech/u-client-api/v1/public/u/por
export const UNITED_POR_PAYLOAD: UnitedPorPayload = {
  accountName: "United Stables",
  totalReserve: "1038136298.86",
  totalToken: "1030959209.00",
  updatedAt: "2026-07-09T16:10:01.559Z",
  ripcord: false,
  ripcordDetails: [],
};

// ---- Existing historical scanner fixture retained from zephyr-scanner.test.ts ----
export const ZEPHYR_ENDPOINT = "https://zephyrprotocol.com/api/v1/reservesnapshots?limit=1&order=desc";
export const ZEPHYR_CAPTURE = {
    total: 580,
    limit: 1,
    order: "desc",
    results: [{
    captured_at: "2024-03-09T16:00:00.000Z",
    reserve_height: 773828,
    previous_height: 773827,
    hf_version: 11,
    on_chain: {
      zeph_reserve_atoms: "3838581055538091486",
      zeph_reserve: 3_838_581.055538091,
      zsd_circ_atoms: "385036812914440613",
      zsd_circ: 385_036.8129144406,
      reserve_ratio: 3.173356,
      reserve_ratio_ma: 3.218013,
      zsd_yield_reserve_atoms: "315747159842202047",
      zsd_yield_reserve: 315_747.159842202,
    },
    pricing_record: {
      spot: 318310060000,
      timestamp: 1710000000,
      reserve_ratio: 3173355150000,
      reserve_ratio_ma: 3218168250000,
    },
    raw: {
      assets: "1221858966103193233",
      liabilities: "385036812914440613",
      zeph_reserve: "3838581055538091486",
      num_stables: "385036812914440613",
      zyield_reserve: "315747159842202047",
      reserve_ratio: "3.173356",
      reserve_ratio_ma: "3.218013",
    },
  }],
};

/**
 * Pinned swanUSD Monolith Lender state shared by the adapter test and the
 * corpus replay.
 *
 * Every word is the verbatim return data of one block-pinned read at Ethereum
 * block 26299913 (0x511909c46dc120a98158ce2e4448efcc536f871038d22645ba2ee24e16d0eb13,
 * 2026-10-29T17:31:59Z), captured from alchemy at 2026-10-29T18:19:44Z. Raw
 * capture: agents/swanusd/research/f/pinned-batch-26299913.json. Lane R2
 * independently derived the same balances and debt from separate pinned reads.
 */
export const MONOLITH_LENDER_PIN = {
  blockNumber: 26_299_913,
  blockTimestamp: 1_793_295_119,
  blockHash: "0x511909c46dc120a98158ce2e4448efcc536f871038d22645ba2ee24e16d0eb13",
  coin: "0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e",
  lender: "0x4ed5c72816abc1b67ac31ddabe31cff4a8c56a15",
  collateral: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0",
  psmAsset: "0xdc035d45d973e3ec169d2276ddab16f1e407384f",
  psmVault: "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd",
  collateralBalance: 203_850_825_454_123_900_563n,
  collateralPrice: 2_933_735_095_033_131_387_772n,
  feedUpdatedAt: 1_793_250_227,
  stalenessThreshold: 108_000n,
  psmVaultShares: 57_608_760_096_683_371_289_431n,
  psmVaultMaxWithdraw: 64_205_640_644_318_232_649_923n,
  freePsmAssets: 64_205_193_253_000_784_236_399n,
  totalPaidDebt: 351_326_006_993_430_199_851_968n,
  totalFreeDebt: 4_561_000_000_000_000_000_000n,
  totalSupply: 420_092_200_246_430_984_088_367n,
} as const;

export const MONOLITH_LENDER_COIN = swanusdSource as unknown as StablecoinMeta;
/** Replay clock just after the pin, so the oracle still sits inside its threshold. */
export const MONOLITH_LENDER_NOW_SEC = MONOLITH_LENDER_PIN.blockTimestamp + 120;

export function monolithWord(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

export function collateralPriceWord(price: bigint, reduceOnly: boolean, allowLiquidations: boolean): string {
  return `0x${monolithWord(price)}${monolithWord(reduceOnly ? 1n : 0n)}${monolithWord(allowLiquidations ? 1n : 0n)}`;
}

export function pinnedWords(overrides: Record<string, AdapterRpcValue> = {}): Record<string, AdapterRpcValue> {
  const { lender, collateral, psmAsset, psmVault, coin } = MONOLITH_LENDER_PIN;
  const base: Record<string, AdapterRpcValue> = {
    [`ethereum:${lender}:coin()`]: MONOLITH_LENDER_PIN.coin,
    [`ethereum:${lender}:collateral()`]: MONOLITH_LENDER_PIN.collateral,
    [`ethereum:${lender}:psmAsset()`]: MONOLITH_LENDER_PIN.psmAsset,
    [`ethereum:${lender}:psmVault()`]: MONOLITH_LENDER_PIN.psmVault,
    [`ethereum:${lender}:psmAssetDecimals()`]: 18n,
    [`ethereum:${lender}:getCollateralPrice()`]: collateralPriceWord(MONOLITH_LENDER_PIN.collateralPrice, false, true),
    [`ethereum:${lender}:getFeedPrice()`]:
      `0x${monolithWord(MONOLITH_LENDER_PIN.collateralPrice)}${monolithWord(BigInt(MONOLITH_LENDER_PIN.feedUpdatedAt))}`,
    [`ethereum:${lender}:stalenessThreshold()`]: MONOLITH_LENDER_PIN.stalenessThreshold,
    [`ethereum:${lender}:getSellAmountOut(uint256)`]: 10n ** 18n,
    [`ethereum:${lender}:freePsmAssets()`]: MONOLITH_LENDER_PIN.freePsmAssets,
    [`ethereum:${lender}:totalPaidDebt()`]: MONOLITH_LENDER_PIN.totalPaidDebt,
    [`ethereum:${lender}:totalFreeDebt()`]: MONOLITH_LENDER_PIN.totalFreeDebt,
    [`ethereum:${collateral}:decimals()`]: 18n,
    [`ethereum:${collateral}:balanceOf(address)`]: MONOLITH_LENDER_PIN.collateralBalance,
    [`ethereum:${psmAsset}:decimals()`]: 18n,
    [`ethereum:${psmVault}:asset()`]: MONOLITH_LENDER_PIN.psmAsset,
    [`ethereum:${psmVault}:balanceOf(address)`]: MONOLITH_LENDER_PIN.psmVaultShares,
    [`ethereum:${psmVault}:maxWithdraw(address)`]: MONOLITH_LENDER_PIN.psmVaultMaxWithdraw,
    [`ethereum:${coin}:decimals()`]: 18n,
    [`ethereum:${coin}:totalSupply()`]: MONOLITH_LENDER_PIN.totalSupply,
  };
  for (const [key, value] of Object.entries(overrides)) base[key] = value;
  return base;
}

export function pinnedNetwork(overrides: Record<string, AdapterRpcValue> = {}): AdapterNetworkSpec {
  return {
    rpc: pinnedWords(overrides),
    block: {
      number: MONOLITH_LENDER_PIN.blockNumber,
      timestamp: MONOLITH_LENDER_PIN.blockTimestamp,
      hash: MONOLITH_LENDER_PIN.blockHash,
    },
  };
}

export const SUPERSTATE_LIQUIDITY_URL = "https://api.superstate.com/v1/funds/liquidity";
const SUPERSTATE_ORACLE = "0x289B5036cd942e619E1Ee48670F98d214E745AAC";
const SUPERSTATE_TOKEN = "0x43415eB6ff9DB7E26A15b704e7A3eDCe97d31C4e";
const SUPERSTATE_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SUPERSTATE_LATEST_ROUND = `0x${[1n, 1_015_000_000n, 1_757_000_000n, 1_757_000_000n, 1n].map((w) => w.toString(16).padStart(64, "0")).join("")}`;

// Synthetic RPC values retained from superstate-liquidity.test.ts.
function superstateNetwork(payload: unknown): AdapterNetworkSpec {
  return {
    json: { [SUPERSTATE_LIQUIDITY_URL]: payload },
    rpc: {
      [`${SUPERSTATE_TOKEN}:decimals()`]: 18n, [`${SUPERSTATE_TOKEN}:totalSupply()`]: 1_000_000n * 10n ** 18n,
      [`${SUPERSTATE_ORACLE}:decimals()`]: 8n, [`${SUPERSTATE_ORACLE}:latestRoundData()`]: SUPERSTATE_LATEST_ROUND,
      [`${SUPERSTATE_USDC}:balanceOf(address)`]: 9_310_000_000000n,
    },
    block: { number: 23_000_000, timestamp: 1_757_000_000 },
  };
}

// Replay the original finalized bank through the real registered RPC boundary.
function m0SolanaNetwork(missingGlobal = false): AdapterNetworkSpec {
  const addresses = m0SolanaCapture.request.params[0] as string[];
  const captured = new Map(addresses.map((address, i) => [address, m0SolanaCapture.response.result.value[i]] as const));
  const respond = async (request: Request) => {
    const rpc = await request.json() as { id?: number; method: string; params: unknown[] };
    if (rpc.method === "getBlockTime") return { jsonrpc: "2.0", id: rpc.id ?? 2, result: m0SolanaCapture.block.timestamp };
    if (rpc.method !== "getMultipleAccounts") throw new Error(`Unexpected captured Solana RPC: ${rpc.method}`);
    return {
      jsonrpc: "2.0",
      id: rpc.id ?? 1,
      result: {
        context: m0SolanaCapture.response.result.context,
        value: (rpc.params[0] as string[]).map((address) =>
          missingGlobal && address === "AiiXk9Rztiv9E72Ying8byGzvxnVmyaeunysYEmvG1NU" ? null : captured.get(address) ?? null),
      },
    };
  };
  return {
    chains: { solana: m0SolanaCapture.rpcUrl },
    json: Object.fromEntries([m0SolanaCapture.rpcUrl, "https://api.mainnet-beta.solana.com", "https://api.mainnet.solana.com", "https://solana-rpc.publicnode.com"].map((url) => [url, respond])),
  };
}

export type NumericCorpusFixture = Omit<AdapterCorpusCase, "coin" | "drift"> & {
  coin?: StablecoinMeta;
  drift: AdapterCorpusCase["drift"] & { error?: RegExp; nowSec?: number };
};

// Ethereum block 26613851. The independent expected weights come from Saturn's
// 2026-12-12T10:59:59Z token=susdat reserve and TVL series.
const saturn = readGzipJsonFixture<AdapterNetworkSpec>(new URL("./saturn-susdat.json.gz", import.meta.url));
const saturnConversion = Object.keys(saturn.rpc!).find((key) => key.includes(":0x07a2d13a"))!;
export const SATURN_SUSDAT_EXPECTED = {
  slices: [
    { sourceKey: "saturn-susdat:strcon", name: "STRCon note tracking Strategy Stretch Preferred (STRC)",
      pct: 93.40773915281386, risk: "high", assetClass: "tokenized-security" },
    { sourceKey: "saturn-susdat:usdat", name: "USDat cash buffer held by the Saturn sUSDat vault",
      pct: 6.59226084718614, risk: "low", assetClass: "stablecoin", coinId: "usdat-saturn", depType: "collateral" },
  ] satisfies ReserveSlice[],
  metadata: { sourceTimestamp: 1797022307, newestSourceTimestamp: 1797074855, details: { convertedSupplyRaw: "31697107495343" } },
  warnings: [], absentMetadata: ["supplyUsd", "redemption", "collateralizationRatio"],
};

// Ethereum 26663136, Alchemy eth_getStorageAt + eth_call, 2026-12-19 08:12:47 UTC.
export const saturnHub = "0x23238f20b894f29041f48d88ee91131c395aaa71";
export const pyusdx = "0xebdb0942ce16386ab90718c7bd10c91cdb66b14d";
export const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
export const legacyM = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
export const saturnSlot = `eth_getStorageAt:${saturnHub}:0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`;
export const saturnField = (selector: string, token = usdc) => `${saturnHub}:${selector}${token.slice(2).padStart(64, "0")}`;
const saturnBlock = { number: 26663136, timestamp: 1797667967, hash: "0x3bb608011cd8b6e203d96fbed6e7a8f2c8c5a84d834323a5b9436eee982b0c2a" };
const saturnBook = {
  [saturnSlot]: "0x496a4a33b6181f4536203488d9a05ac1429e702c",
  "pyusdx()": pyusdx, "M_TOKEN()": legacyM, "paused()": false, "decimals()": 6n,
  "totalSupply()": 75423019586807n, "totalAssets()": 1909279414728n,
  [saturnField("0x06b3efd6")]: 1909279414728n, [saturnField("0x98abb5ea")]: 10000000000000n,
  [saturnField("0xe366da2c")]: 6n, [saturnField("0x06b3efd6", legacyM)]: 0n, [saturnField("0x98abb5ea", legacyM)]: 0n,
  [`${usdc}:balanceOf(address)`]: 1909279414728n, [`${pyusdx}:balanceOf(address)`]: 73513740172079n,
  [`${legacyM}:balanceOf(address)`]: 0n,
};

// HyperEVM 54749738, one latest-state batch read through Alchemy and dRPC, 2026-12-24 10:51:23 UTC.
const monetrixBlock = { number: 54749738, timestamp: 1798109483 };
const monetrixWord = (value: bigint | string) => (typeof value === "bigint" ? value.toString(16) : value.slice(2)).padStart(64, "0");
const monetrixVault = "0x5586c2c8223c73ec0b41d6352748e6c173372e11";
const monetrixStrategy = "0x6e25e5d971bda9799f7a5242f4720b5b3f939200";
const hypercore = (suffix: string, ...args: (bigint | string)[]) => `0x${suffix.padStart(40, "0")}:0x${args.map(monetrixWord).join("")}`;
const hypercoreWords = (...values: bigint[]) => `0x${values.map(monetrixWord).join("")}`;
export const monetrixNetwork = (borrowed = 76455887490667n): AdapterNetworkSpec => ({ block: monetrixBlock, rpc: {
  "0xca11bde05977b3631167028862be2a173976ca11:getBlockNumber()": BigInt(monetrixBlock.number),
  "0xca11bde05977b3631167028862be2a173976ca11:getCurrentBlockTimestamp()": BigInt(monetrixBlock.timestamp),
  "0x8950a5136f3994f82b998e37e1183b8a37c12705:totalBackingSigned()": 1841717189766n,
  "0xe2d2959f89b6389deb624bf076fe7d9e5401f377:totalSupply()": 1832173248242n,
  [`0xb88339cb7199b77e23db6e890353e22632ba630f:0x70a08231${monetrixWord(monetrixVault)}`]: 61933355n,
  [`0xb88339cb7199b77e23db6e890353e22632ba630f:0x70a08231${monetrixWord("0xa118b1dbeb940944d071dbec787a2d2e8d3b6578")}`]: 77291618691n,
  [hypercore("80f", 0n, monetrixVault)]: hypercoreWords(0n, 0n, 0n, 0n),
  [hypercore("80f", 0n, monetrixStrategy)]: hypercoreWords(191921230860n, 190982726780n, 1914757184960n, 2106678415820n),
  [hypercore("801", monetrixVault, 0n)]: hypercoreWords(120113367200n, 0n, 0n),
  [hypercore("801", monetrixVault, 150n)]: hypercoreWords(9755934n, 0n, 505181760n),
  [hypercore("801", monetrixVault, 197n)]: hypercoreWords(0n, 0n, 0n),
  ...Object.fromEntries([0n, 150n, 197n].map((token) => [hypercore("801", monetrixStrategy, token), hypercoreWords(0n, 0n, 0n)])),
  [hypercore("811", monetrixVault, 0n)]: hypercoreWords(0n, 0n, 42119246261784n, 42128969432742n),
  [hypercore("811", monetrixStrategy, 0n)]: hypercoreWords(76455804819247n, borrowed, 0n, 0n),
  [hypercore("811", monetrixStrategy, 150n)]: hypercoreWords(0n, 0n, 2735423564288n, 2735423564288n),
  [hypercore("811", monetrixStrategy, 197n)]: hypercoreWords(0n, 0n, 2038131200n, 2038131200n),
  [hypercore("807", 159n)]: 696290n,
  [hypercore("807", 0n)]: 483560n,
} });

// Ethereum 26702762, publicnode and mevblocker, 2026-12-24 20:57:47 UTC.
const mapleBlock = { number: 26702762, timestamp: 1798145867, hash: "0x5a009a5982ca2d0aacc59576e92767184bdb6e1c981b434707443de2500f5306" };
const mapleStrategies = [
  ["0x083ae322f060777bcf5a2801c5c13a8e3ec54ec1", "0x331601031b6781531c3dc20e15c4c11814ae02d5", 71631393086845n, 0n],
  ["0x019b109329fb69047d2f7420b641b103306f0d4e", "0xa129ce4e20897c4ef57d1d0b24b8537109ec324b", 168080322925611n, 168034236504983n],
  ["0xe8c04874b1332a95ba15961c5e4a13f28ba65c3c", "0x973a4d8605592525f5029c3ab989304a186561df", 95067836362639n, 95038730700000n],
  ["0x32b84210deab0a44e48e4da8c98f82620df9bec2", "0x4454815d04aec6c69585aaba8373a316ebcf7649", 9000000000000n, 9000000000000n],
  ["0xfd0c3501be98a21be893fffc288fa267b41a1acc", "0x79c3461594f7c319e63b6d0227eb41c01ab1b993", 0n, 0n],
  ["0x0ba365b4059db87dda04575ebeca5ae1a9881180", "0x25d73704b0df8f84839461da0399627bec91c495", 0n, 0n],
] as const;
export const mapleNetwork = (ustb: bigint | null = 8393929504797n): AdapterNetworkSpec => ({ block: mapleBlock, rpc: {
  "asset()": usdc, "manager()": "0x7ad5ffa5fdf509e30186f4609c2f6269f4b6158f", "decimals()": 6n,
  "strategyListLength()": 7n, "strategyList(uint256)": ({ data }) => ["0x6aceb4caba81fa6a8065059f3a944fb066a10fac", ...[3, 1, 4, 2, 5, 0].map((i) => mapleStrategies[i][0])][Number(`0x${data.slice(10)}`)],
  "totalAssets()": 641515375527520n, "totalSupply()": 534769448137287n, "convertToAssets(uint256)": 641515375527520n, "unrealizedLosses()": 0n,
  "assetsUnderManagement()": 297735693143234n, [`${usdc}:balanceOf(address)`]: 130009191n,
  "0x8292bb45bf1ee4d140127049757c2e0ff06317ed:balanceOf(address)": 168545923001870000000007000n,
  "0x8292bb45bf1ee4d140127049757c2e0ff06317ed:decimals()": 18n,
  "0x43415eb6ff9db7e26a15b704e7a3edce97d31c4e:balanceOf(address)": ustb,
  "latestRoundData()": hypercoreWords(1n, 11325101n, 1798121963n, 1798121963n, 1n),
  ...Object.fromEntries(mapleStrategies.flatMap(([manager, underlying, share, deployed]) => [
    [`${manager}:underlyingStrategy()`, underlying], [`${manager}:assetsOf(address)`, share],
    [`${underlying}:totalDeployedAssets()`, deployed], [`${underlying}:deployedAssetsOf(address)`, deployed],
  ])),
} });

export const NUMERIC_CORPUS_FIXTURES = {
  "maple-syrup-pool": {
    coinId: "syrupusdc-maple", nowSec: mapleBlock.timestamp, network: mapleNetwork(),
    drift: { label: "the USTB left the wallet", outcome: "degraded" as const, network: mapleNetwork(0n) },
  },
  "monetrix-hypercore": {
    coinId: "usdm-monetrix", nowSec: monetrixBlock.timestamp, network: monetrixNetwork(),
    drift: { label: "the borrowed USDC no longer matches the accountant total", outcome: "error" as const, error: /do not add up/,
      network: monetrixNetwork(0n) },
  },
  "saturn-pyusdx": {
    coinId: "usdat-saturn", nowSec: saturnBlock.timestamp, network: { block: saturnBlock, rpc: saturnBook },
    drift: { label: "extra accounted raw unit", outcome: "error", error: /unreconciled-alternatives/,
      network: { block: saturnBlock, rpc: { ...saturnBook, "totalAssets()": 1909279414729n } } },
  },
  "saturn-susdat": {
    coinId: "susdat-saturn", nowSec: 1797075048, network: saturn,
    drift: {
      label: "full share conversion differs from recognized NAV",
      network: { ...saturn, rpc: { ...saturn.rpc, [saturnConversion]: 31697107495342n } },
      outcome: "error", error: /full-supply conversion mismatch/,
    },
  },
  "monolith-lender": {
    coinId: "swanusd-swan", coin: MONOLITH_LENDER_COIN, nowSec: MONOLITH_LENDER_NOW_SEC, network: pinnedNetwork(),
    drift: { label: "the Lender's own PSM sell accounting read is dropped", network: pinnedNetwork({ [`ethereum:${MONOLITH_LENDER_PIN.lender}:freePsmAssets()`]: null }), outcome: "error" as const, error: /free-psm-assets/ },
  },
  "m0-solana-wrapper": {
    coinId: "usdk-kast", nowSec: m0SolanaCapture.block.timestamp, network: m0SolanaNetwork(),
    drift: { label: "the identity-bound local extension global account disappears", network: m0SolanaNetwork(true), outcome: "error" as const, error: /global/ },
  },
  "megausd-custody": {
    coinId: "usdm-mega",
    coin: { id: "usdm-mega", name: "MegaUSD", ticker: "USDM", liveReservesConfig: { adapter: "megausd-custody", version: 1, semantics: "collateral-mix", inputs: { primary: { kind: "http-json", url: MEGAUSD_URL } } } } as unknown as StablecoinMeta,
    nowSec: Math.floor(Date.parse("2026-09-09T16:00:00Z") / 1000),
    network: { json: { [MEGAUSD_URL]: MEGAUSD_BACKING } },
    drift: { label: "the custody endpoint returns HTTP 500", network: { json: { [MEGAUSD_URL]: { status: 500, body: "upstream unavailable" } } }, outcome: "error" as const, error: /500/ },
  },
  "liquity-v1": {
    coinId: "lusd-liquity", nowSec: NOW_SEC, network: v1Network(),
    drift: { label: "the batched TroveManager read is unavailable", network: { ...v1Network(), multicall: false }, outcome: "error" as const },
  },
  "kava-cdp": {
    coinId: "usdx-kava",
    coin: { id: "usdx-kava", name: "USDX", symbol: "USDX", liveReservesConfig: structuredClone(usdx.liveReservesConfig) } as unknown as StablecoinMeta,
    nowSec: BLOCK_TIME_SEC, network: kavaNetwork(),
    drift: {
      label: "the required totalCollateral endpoint returns HTTP 503 on every configured LCD origin",
      network: kavaNetwork({ [TOTAL_COLLATERAL_URL]: { status: 503, body: "upstream unavailable" }, [ARCHIVE_TOTAL_COLLATERAL_URL]: { status: 503, body: "upstream unavailable" } }),
      outcome: "error" as const, error: /503/,
    },
  },
  "frax-balance-sheet": {
    coinId: "frax-frax", nowSec: 1_775_307_827 + 3_600, network: { json: { [BALANCE_SHEET_ENDPOINT]: BALANCE_SHEET_SAMPLE } },
    drift: { label: "the balance-sheet response loses its asset rows", nowSec: 1_775_657_027, network: { json: { [BALANCE_SHEET_ENDPOINT]: { ...BALANCE_SHEET_SAMPLE, assets: [] } } }, outcome: "error" as const, error: /missing or empty assets/ },
  },
  "united-por": {
    coinId: "u-united-stables", nowSec: Math.floor(Date.parse("2026-07-09T16:10:01.559Z") / 1000) + 3_600,
    network: { json: { [UNITED_POR_ENDPOINT]: UNITED_POR_PAYLOAD } },
    drift: { label: "the required catalog PoR endpoint returns HTTP 503", network: { json: { [UNITED_POR_ENDPOINT]: { status: 503, body: "upstream down" } } }, outcome: "error" as const, error: /503/ },
  },
  "superstate-liquidity": {
    coinId: "ustb-superstate", nowSec: 1_757_000_100,
    network: superstateNetwork({ USTB: { circle_usd_available_amount: "2696887.17", usdc_redemption_idle_balance: "3412248.944618" } }),
    drift: { label: "the optional liquidity payload renames circle_usd_available_amount", network: superstateNetwork({ USTB: { usdc_redemption_idle_balance: "3412248.944618" } }), outcome: "info" as const, warningCode: "superstate-liquidity-unavailable" },
  },
  "zephyr-scanner": {
    coinId: "zsd-zephyr-protocol", nowSec: 1_710_003_600, network: { json: { [ZEPHYR_ENDPOINT]: ZEPHYR_CAPTURE } },
    drift: {
      label: "the snapshot drops every circulating-supply encoding",
      network: { json: { [ZEPHYR_ENDPOINT]: { ...ZEPHYR_CAPTURE, results: [{ ...ZEPHYR_CAPTURE.results[0]!, on_chain: { ...ZEPHYR_CAPTURE.results[0]!.on_chain, zsd_circ: undefined, zsd_circ_atoms: undefined }, raw: { ...ZEPHYR_CAPTURE.results[0]!.raw, num_stables: undefined, liabilities: undefined } }] } } },
      outcome: "error" as const, error: /ZSD supply USD|zsd_circ/,
    },
  },
} satisfies Record<string, NumericCorpusFixture>;
