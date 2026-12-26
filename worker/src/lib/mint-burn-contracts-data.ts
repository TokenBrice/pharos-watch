import { requireChainConfig } from "./chain-config";
import type {
  MintBurnBridgeDetectionConfig,
  MintBurnContractConfigSpec,
} from "./mint-burn-contracts-types";
import {
  ccipBridgeDetection,
  cctpBridgeDetection,
  circleGatewayBridgeDetection,
  layerZeroOftBridgeDetection,
  paxosPathBridgeDetection,
  securitizeWormholeBridgeDetection,
  transferMintBurn,
  wormholeNttBridgeDetection,
} from "./mint-burn-contracts-helpers";

const ETHEREUM = requireChainConfig("ethereum");
const ARBITRUM = requireChainConfig("arbitrum");
const AVALANCHE = requireChainConfig("avalanche");
const BASE = requireChainConfig("base");
const BSC = requireChainConfig("bsc");
const TRON = requireChainConfig("tron");
const POLYGON = requireChainConfig("polygon");

// Forward-seeded finalized heads pinned 2026-12-25 UTC for Wave 2 T1 native EVM legs.
const WAVE2_T1_BSC_START_BLOCK = 141_469_257;
const WAVE2_T1_AVALANCHE_START_BLOCK = 104_086_654;
const WAVE2_T1_ARBITRUM_START_BLOCK = 536_672_939;
const PAXOS_PATH_ETHEREUM_MESSENGER = "0x40d16a860e295fb4e096cdb5e99c32721194add4";
const PAXOS_PATH_ARBITRUM_MESSENGER = "0x9db353112a0b78cc12aead618f792c826d5c679a";

// USDT custom issuance events on Ethereum and Tron.
const USDT_ISSUE_TOPIC = "0xcb8241adb0c3fdb35b70c24ce35c5eb0c17af7431c99f827d44a445ca624176a";
const USDT_REDEEM_TOPIC = "0x702d5967f45f6513a38ffc42d6ba9bf230bd40e8f53b16363c7eb4fd2deb9a44";

// Reviewed Arbitrum deployment bound: the USDai proxy is live by block
// 336,209,932 (2025-05-13), with first observed contract activity the next day.
const USD_AI_ARBITRUM_DEPLOY_BLOCK = 336_209_932;

// Default Ethereum coverage-floor block: roughly 2025-01-13, the lower bound
// for mint/burn coverage on assets without a reviewed deploy block.
const ETHEREUM_COVERAGE_FLOOR_BLOCK = 21_900_000;

// Observed 2026-07-28 00:00:00 UTC boundary (predecessor 23:59:57), reviewed
// 2026-10-28: 92d22h before planned activation, covering the 90-day admission floor.
const TRON_USDT_COVERAGE_FLOOR_BLOCK = 84_842_059;

const EXTENDED_ETHEREUM_TRANSFER_EXPANSION_SPECS: Array<{
  stablecoinId: string;
  dustThreshold: number;
  bridgeDetection?: MintBurnBridgeDetectionConfig;
  originDollarRebaseVault?: string;
  enabled?: boolean;
}> = [
  { stablecoinId: "u-united-stables", dustThreshold: 10_000 },
  { stablecoinId: "a7a5-old-vector", dustThreshold: 10_000 },
  { stablecoinId: "brz-transfero", dustThreshold: 10_000 },
  { stablecoinId: "kag-kinesis", dustThreshold: 10 },
  {
    stablecoinId: "satusd-river",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0x1958853a8be062dc4f401750eb233f5850f0d0d2",
    ], "satusd-river", "ethereum"),
  },
  { stablecoinId: "usdq-quantoz", dustThreshold: 10_000 },
  {
    stablecoinId: "usdx-hex-trust",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0xf8750b54d86be7ae9e32b4a0c826811198d63313",
    ], "usdx-hex-trust", "ethereum"),
  },
  { stablecoinId: "usat-tether", dustThreshold: 10_000 },
  { stablecoinId: "ggbr-goldfish-gold", dustThreshold: 10 },
  {
    stablecoinId: "xsgd-straitsx",
    dustThreshold: 10_000,
    bridgeDetection: ccipBridgeDetection([
      "0xf545802e523c0caa3aaaf8449870a0aeb13b6a69",
    ], "xsgd-straitsx"),
  },
  { stablecoinId: "idrt-rupiah-token", dustThreshold: 10_000 },
  { stablecoinId: "tryb-bilira", dustThreshold: 10_000 },
  { stablecoinId: "eurs-stasis", dustThreshold: 10_000 },
  { stablecoinId: "pusd-plume", dustThreshold: 10_000 },
  { stablecoinId: "usbd-bima", dustThreshold: 10_000 },
  { stablecoinId: "dgld-gold-token-sa", dustThreshold: 10 },
  { stablecoinId: "axcnh-anchorx", dustThreshold: 10_000 },
  { stablecoinId: "eurq-quantoz", dustThreshold: 10_000 },
  { stablecoinId: "usdu-usdu-finance", dustThreshold: 10_000 },
  { stablecoinId: "zarp-zarp", dustThreshold: 10_000 },
  { stablecoinId: "usdp-parallel", dustThreshold: 10_000 },
  { stablecoinId: "vchf-vnx", dustThreshold: 10_000 },
  { stablecoinId: "ussd-sonic-labs", dustThreshold: 10_000 },
  { stablecoinId: "cadc-cad-coin", dustThreshold: 10_000 },
  { stablecoinId: "cadd-cad-digital", dustThreshold: 10_000 },
  { stablecoinId: "usdaf-asymmetry", dustThreshold: 10_000 },
  { stablecoinId: "eurau-allunity", dustThreshold: 10_000 },
  { stablecoinId: "dusd-alto", dustThreshold: 10_000 },
  { stablecoinId: "ftusd-flying-tulip", dustThreshold: 10_000 },
  { stablecoinId: "chfau-allunity", dustThreshold: 10_000 },
  {
    stablecoinId: "mxnb-juno",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0xeb53dcd00cb466f11158870a89cdaa1bea3159b3",
    ], "mxnb-juno", "ethereum", undefined, undefined, "pull-then-burn"),
  },
  { stablecoinId: "cjpy-yamato", dustThreshold: 10_000 },
  { stablecoinId: "stusds-sky", dustThreshold: 10_000 },
  { stablecoinId: "busd0-usual", dustThreshold: 10_000 },
  { stablecoinId: "stkgho-umbrella-aave", dustThreshold: 10_000 },
  { stablecoinId: "stcusd-cap", dustThreshold: 10_000 },
  { stablecoinId: "sbold-k3-capital", dustThreshold: 10_000 },
  { stablecoinId: "ybold-yearn", dustThreshold: 10_000 },
  { stablecoinId: "yusd-yieldfi", dustThreshold: 10_000 },
  { stablecoinId: "said-gaib", dustThreshold: 10_000 },
  // --- Top-50 supported expansion (Ethereum only) ---
  { stablecoinId: "usdf-falcon", dustThreshold: 10_000 },
  { stablecoinId: "usyc-hashnote", dustThreshold: 10_000 },
  {
    stablecoinId: "rlusd-ripple",
    dustThreshold: 10_000,
    bridgeDetection: wormholeNttBridgeDetection(
      "0x2a71afb11f4633a2681eaa19a01c47990f67e938",
      ["0x7b17afd3a51ca042cb70a8a334bc4f171fd74089"],
      "rlusd-ripple",
    ),
  },
  {
    stablecoinId: "buidl-blackrock",
    dustThreshold: 10_000,
    bridgeDetection: securitizeWormholeBridgeDetection(
      ["0xe9d419d61935bb511dd6b59c495ca16d5e084e76"],
      "buidl-blackrock",
      "ethereum",
    ),
  },
  { stablecoinId: "usdd-tron-dao-reserve", dustThreshold: 10_000 },
  { stablecoinId: "usdtb-ethena", dustThreshold: 10_000 },
  { stablecoinId: "m-m0", dustThreshold: 10_000 },
  { stablecoinId: "usd0-usual", dustThreshold: 10_000 },
  { stablecoinId: "tusd-trueusd", dustThreshold: 10_000 },
  { stablecoinId: "cusd-cap", dustThreshold: 10_000 },
  { stablecoinId: "frax-frax", dustThreshold: 10_000 },
  { stablecoinId: "dola-inverse-finance", dustThreshold: 10_000 },
  { stablecoinId: "iusd-infinifi", dustThreshold: 10_000 },
  {
    stablecoinId: "avusd-avant",
    dustThreshold: 10_000,
    bridgeDetection: ccipBridgeDetection([
      "0x81b72171642fab457aa815c0b8412a22b63a6af8",
    ], "avusd-avant"),
  },
  { stablecoinId: "tbill-openeden", dustThreshold: 10_000 },
  // --- Top-100 supported expansion (Ethereum only) ---
  {
    stablecoinId: "usdo-openeden",
    dustThreshold: 10_000,
    bridgeDetection: ccipBridgeDetection([
      "0x500d4882938020e939a5666c1b4200873da7efd3",
    ], "usdo-openeden", undefined, "usdo"),
  },
  { stablecoinId: "eurcv-societe-generale-forge", dustThreshold: 10_000 },
  { stablecoinId: "reusd-resupply", dustThreshold: 10_000 },
  { stablecoinId: "euri-banking-circle", dustThreshold: 10_000 },
  { stablecoinId: "gusd-gemini", dustThreshold: 10_000 },
  { stablecoinId: "usdp-paxos", dustThreshold: 10_000 },
  {
    stablecoinId: "xusd-straitsx",
    dustThreshold: 10_000,
    bridgeDetection: ccipBridgeDetection([
      "0xbf9661c40b9462400f81b0d8fde5941e2137be28",
    ], "xusd-straitsx"),
  },
  { stablecoinId: "musd-metamask", dustThreshold: 10_000 },
  {
    stablecoinId: "yusd-aegis",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0xaf12b0ae5a72d7b8a8ec675f3e76e2db56143565",
    ], "yusd-aegis", "ethereum", undefined, undefined, "pull-then-burn"),
  },
  { stablecoinId: "lusd-liquity", dustThreshold: 10_000 },
  { stablecoinId: "usdcv-societe-generale-forge", dustThreshold: 10_000 },
  { stablecoinId: "eure-monerium", dustThreshold: 10_000 },
  { stablecoinId: "usn-noon", dustThreshold: 10_000 },
  { stablecoinId: "eusd-electronic-usd", dustThreshold: 10_000 },
  { stablecoinId: "meusd-mezo", dustThreshold: 10_000 },
  { stablecoinId: "msusd-metronome", dustThreshold: 10_000 },
  { stablecoinId: "nusd-neutrl", dustThreshold: 10_000 },
  { stablecoinId: "alusd-alchemix", dustThreshold: 10_000 },
  { stablecoinId: "fidd-fidelity", dustThreshold: 10_000 },
  // --- Top-150 supported expansion (Ethereum only) ---
  { stablecoinId: "sbc-brale", dustThreshold: 10_000 },
  {
    stablecoinId: "ousd-origin-protocol",
    dustThreshold: 10_000,
    originDollarRebaseVault: "0xe75d77b1865ae93c7eaa3040b038d7aa7bc02f70",
  },
  { stablecoinId: "ustb-superstate", dustThreshold: 1_000 },
  { stablecoinId: "thbill-theo", dustThreshold: 10_000 },
  { stablecoinId: "thusd-theo", dustThreshold: 10_000 },
  { stablecoinId: "wsrusd-reservoir", dustThreshold: 10_000 },
  { stablecoinId: "audd-novatti", dustThreshold: 10_000 },
  { stablecoinId: "jpyc-jpyc", dustThreshold: 10_000 },
  { stablecoinId: "xaum-matrixdock", dustThreshold: 10 },
  {
    stablecoinId: "europ-schuman",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0xde1a8a3f0d2bba8a4d0454c1eb5ace2239b221be",
    ], "europ-schuman", "ethereum"),
  },
  { stablecoinId: "deuro-deuro", dustThreshold: 10_000 },
  { stablecoinId: "tgbp-tokenised", dustThreshold: 10_000 },
  { stablecoinId: "syrupusdc-maple", dustThreshold: 10_000 },
  { stablecoinId: "syrupusdt-maple", dustThreshold: 10_000 },
  {
    stablecoinId: "aid-gaib",
    dustThreshold: 10_000,
    bridgeDetection: layerZeroOftBridgeDetection([
      "0x1ba86bb13d635290cc77dc8446ca86afe9e41da1",
    ], "aid-gaib", "ethereum"),
  },
  { stablecoinId: "apxusd-apyx", dustThreshold: 10_000 },
];

function usdtIssueRedeem(): MintBurnContractConfigSpec["events"] {
  return [
    {
      signature: "Issue(uint256)",
      topicHash: USDT_ISSUE_TOPIC,
      direction: "mint",
      amountEncoding: "first-data-uint256",
      topicArity: 1,
    },
    {
      signature: "Redeem(uint256)",
      topicHash: USDT_REDEEM_TOPIC,
      direction: "burn",
      amountEncoding: "first-data-uint256",
      topicArity: 1,
    },
  ];
}

function ethereumTransfer(stablecoinId: string, dustThreshold: number, startBlock: number): MintBurnContractConfigSpec {
  return { chain: ETHEREUM, stablecoinId, dustThreshold, startBlock, events: transferMintBurn() };
}

function extendedTransfer(stablecoinId: string, dustThreshold: number, startBlock: number): MintBurnContractConfigSpec {
  return { ...ethereumTransfer(stablecoinId, dustThreshold, startBlock), tier: "extended" };
}

function defaultFloorTransfer(stablecoinId: string): MintBurnContractConfigSpec {
  return { ...extendedTransfer(stablecoinId, 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK), isDefaultStartBlock: true };
}

export const MINT_BURN_CONFIG_SPECS: MintBurnContractConfigSpec[] = [
  {
    chain: ETHEREUM,
    stablecoinId: "usdt-tether",
    dustThreshold: 10_000,
    startBlock: ETHEREUM_COVERAGE_FLOOR_BLOCK,
    // Ethereum USDT issue()/redeem() emit only Issue/Redeem, not Transfer.
    // No zero-address Transfer events are produced.
    events: usdtIssueRedeem(),
  },
  {
    chain: TRON,
    stablecoinId: "usdt-tether",
    dustThreshold: 10_000,
    startBlock: TRON_USDT_COVERAGE_FLOOR_BLOCK,
    startBlockSource: "dwellir-tron-header-2026-07-28-reviewed-2026-10-28",
    startBlockConfidence: "high",
    // Issue/Redeem also emit paired zero-address Transfers on Tron. Consume
    // the custom events alone so each supply change is counted exactly once.
    events: usdtIssueRedeem(),
  },
  {
    chain: ETHEREUM,
    stablecoinId: "usdc-circle",
    dustThreshold: 10_000,
    startBlock: ETHEREUM_COVERAGE_FLOOR_BLOCK,
    events: transferMintBurn(),
    bridgeDetection: [
      cctpBridgeDetection([
        "0xfd78ee919681417d192449715b2594ab58f5d002",
      ], "usdc-circle"),
      circleGatewayBridgeDetection("usdc-circle", "ethereum"),
    ],
  },
  {
    chain: ETHEREUM,
    stablecoinId: "itry-brix",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 24_637_760,
    tier: "extended",
    startBlockSource: "ethereum-creation-receipt-0x53179a8beec0f2c914984fe2a8d551d9f4eda068d72bd686ee2876d8bdce1296-reviewed-2026-11-15",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  defaultFloorTransfer("fdusd-first-digital"),
  {
    ...defaultFloorTransfer("pyusd-paypal"),
    bridgeDetection: [
      layerZeroOftBridgeDetection(["0xa2c323fe5a74adffad2bf3e007e36bb029606444"], "pyusd-paypal", "ethereum"),
      paxosPathBridgeDetection(PAXOS_PATH_ETHEREUM_MESSENGER, 2, "pyusd-paypal", "ethereum"),
    ],
  },

  {
    // 3Jane USD3 TransparentUpgradeableProxy, verified Blockscout deployment tx
    // 0xa50b1bacaceebe52c33a9815fa9e0eb8549f2c38218f41745647b881a7008243.
    chain: ETHEREUM,
    stablecoinId: "usd3-3jane",
    dustThreshold: 10_000,
    startBlock: 23_214_680,
    tier: "extended",
    startBlockSource: "blockscout-ethereum-proxy-deployment-2025-08-25",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  ethereumTransfer("dai-makerdao", 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK),
  ethereumTransfer("gho-aave", 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK),
  defaultFloorTransfer("usde-ethena"),
  ethereumTransfer("usds-sky", 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK),
  {
    ...ethereumTransfer("frxusd-frax", 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK),
    bridgeDetection: layerZeroOftBridgeDetection([
      "0x566a6442a5a6e9895b9dca97cc7879d632c6e4b0",
    ], "frxusd-frax", "ethereum"),
  },
  ethereumTransfer("bold-liquity", 10_000, ETHEREUM_COVERAGE_FLOOR_BLOCK),
  {
    // SwanDAO swanUSD: Monolith V2 Factory deployment index 2. The Coin is a
    // plain Solmate ERC20 whose only minter is its Lender, so every supply
    // change is `_mint`/`_burn` with the canonical zero-address Transfer. The
    // Factory `Deployed` log and the Coin's first code are both in block
    // 26249209 (creation tx 0xfc70d1…); no code is present at block 26249208.
    // minDebt is 1,000 swanUSD: 500 keeps every borrower-sized mint and all
    // observed burns (1,320-20,000) while excluding the sub-economic interest
    // mints the Lender sends to the Vault and the reserve pulls to the router.
    chain: ETHEREUM,
    stablecoinId: "swanusd-swan",
    dustThreshold: 500,
    startBlock: 26_249_209,
    tier: "extended",
    startBlockSource: "ethereum-creation-receipt-0xfc70d106fba81de4179012dbc0497cb77301b8e5bfdf6217e0bcce6bae05274b-reviewed-2026-10-29",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  extendedTransfer("fxusd-f-x-protocol", 10_000, 19_287_523),
  extendedTransfer("crvusd-curve", 10_000, 17_257_952),
  {
    ...extendedTransfer("ausd-agora", 10_000, 20_257_620),
    bridgeDetection: layerZeroOftBridgeDetection([
      "0x9cab7ede13dc56652e44d2404e969c212f22689b",
    ], "ausd-agora", "ethereum"),
  },
  {
    chain: ETHEREUM,
    stablecoinId: "zchf-frankencoin",
    dustThreshold: 10_000,
    startBlock: 18_451_518,
    tier: "extended",
    events: transferMintBurn(),
    bridgeDetection: ccipBridgeDetection([
      "0x9359cd75549dae00cdd8d22297bc9b13fbbe4b79",
    ], "zchf-frankencoin"),
  },
  {
    chain: ETHEREUM,
    stablecoinId: "eurc-circle",
    dustThreshold: 10_000,
    startBlock: 14_807_227,
    tier: "extended",
    events: transferMintBurn(),
    bridgeDetection: cctpBridgeDetection([
      "0xfd78ee919681417d192449715b2594ab58f5d002",
    ], "eurc-circle"),
  },
  extendedTransfer("paxg-paxos", 10, 8_426_430),
  // The verified implementation emits canonical zero-address Transfer rows
  // from _mint/_burn alongside its custom Mint/Redeem events. Track only the
  // canonical pair so each issuer action is counted once.
  extendedTransfer("xaut-tether", 10, 13_524_498),
  {
    ...extendedTransfer("usdg-paxos", 10_000, 20_915_336),
    bridgeDetection: [
      layerZeroOftBridgeDetection(["0x147bde4f997f0d4c7544ed0c55eacf1e5e6bf9c4"], "usdg-paxos", "ethereum"),
      paxosPathBridgeDetection(PAXOS_PATH_ETHEREUM_MESSENGER, 3, "usdg-paxos", "ethereum"),
    ],
  },
  {
    chain: ETHEREUM,
    stablecoinId: "usd1-world-liberty-financial",
    dustThreshold: 10_000,
    startBlock: 21_720_503,
    tier: "extended",
    events: transferMintBurn(),
    bridgeDetection: ccipBridgeDetection([
      "0x36a72ed0096b414521c45e3ddc9ed657d1d9c141",
    ], "usd1-world-liberty-financial", "0xee9b1a09aedaced9dcda74964ea447feb93861c2", undefined, {
      mint: "NativeMint(address,address,uint256)",
      burn: "NativeBurn(address,address,uint256)",
    }),
  },

  // --- Top-50 supported expansion (Ethereum only) ---
  // Saturn USDat — proxy 0x23238f20b894f29041f48d88ee91131c395aaa71, deployed 2026-03-10
  extendedTransfer("usdat-saturn", 10_000, 24_629_431),
  // Tangent USD (USG) — verified ERC-20 deployed by tangent-finance.eth in tx
  // 0xeae86c6a45b049ab20cb3d7e13b6dcd39e2a5b4b47ac05d79a35cf7c2018a1ed.
  extendedTransfer("usg-tangent", 10_000, 24_442_033),
  // Wrapped M (wM) — WrappedMToken proxy 0x437cc33344a0b27a429f795ff6b469c72698b291, deployed ~Aug 2024
  // startBlock bisected via eth_getCode: contract absent at 20_527_909, present at 20_527_947
  extendedTransfer("wm-m0", 10_000, 20_527_947),
  // Nerona USD (USDnr) — proxy 0xd48e565561416de59da1050ed70b8d75e8ef28f9
  // Default start block (deploy block unresolved without Etherscan API key); ~$50M supply
  defaultFloorTransfer("usdnr-nerona"),

  // --- Top-50/100/150 supported expansion (Ethereum only) ---
  // Mechanical default-block entries live in EXTENDED_ETHEREUM_TRANSFER_EXPANSION_SPECS.
  ...EXTENDED_ETHEREUM_TRANSFER_EXPANSION_SPECS.map(
    ({ stablecoinId, dustThreshold, bridgeDetection, originDollarRebaseVault, enabled }): MintBurnContractConfigSpec => ({
      chain: ETHEREUM,
      stablecoinId,
      dustThreshold,
      bridgeDetection,
      originDollarRebaseVault,
      ...(enabled === false ? { enabled } : {}),
      startBlock: ETHEREUM_COVERAGE_FLOOR_BLOCK,
      tier: "extended",
      isDefaultStartBlock: true,
      events: transferMintBurn(),
    }),
  ),
  // DefiLlama's Ethereum BUIDL supply sums both registered share-class tokens.
  // Keep the second token explicit: default identity resolution selects the first.
  {
    chain: ETHEREUM,
    stablecoinId: "buidl-blackrock",
    contractAddressOverride: "0x6a9da2d710bb9b700acde7cb81f10f1ff8c89041",
    decimalsOverride: 6,
    dustThreshold: 10_000,
    startBlock: ETHEREUM_COVERAGE_FLOOR_BLOCK,
    tier: "extended",
    isDefaultStartBlock: true,
    events: transferMintBurn(),
    bridgeDetection: securitizeWormholeBridgeDetection(
      ["0x56cf2ea9a980e55b197703219bffbbb8206527fe"],
      "buidl-blackrock",
      "ethereum",
      undefined,
      "0x6a9da2d710bb9b700acde7cb81f10f1ff8c89041",
    ),
  },
  {
    chain: ARBITRUM,
    stablecoinId: "usdai-usd-ai",
    dustThreshold: 10_000,
    startBlock: USD_AI_ARBITRUM_DEPLOY_BLOCK,
    tier: "extended",
    bridgeDetection: layerZeroOftBridgeDetection([
      "0xffa10065ce1d1c42fabc46e06b84ed8ffeb4bae5",
    ], "usdai-usd-ai", "arbitrum"),
    startBlockSource: "reviewed-arbitrum-deployment-2025-05-13",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // Archive eth_getCode bisection, 2026-12-18: no code at each preceding block.
  {
    chain: ETHEREUM,
    stablecoinId: "sofid-sofi",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 23_973_115,
    tier: "extended",
    startBlockSource: "archive-ethereum-code-deployment-reviewed-2026-12-18",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: ETHEREUM,
    stablecoinId: "usdx-axis",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 25_597_984,
    tier: "extended",
    startBlockSource: "archive-ethereum-code-deployment-reviewed-2026-12-18",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: ETHEREUM,
    stablecoinId: "pyusdx-moonpay",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 25_232_728,
    tier: "extended",
    startBlockSource: "archive-ethereum-code-deployment-reviewed-2026-12-18",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: ARBITRUM,
    stablecoinId: "pyusdx-moonpay",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 469_436_026,
    tier: "extended",
    startBlockSource: "archive-arbitrum-code-deployment-reviewed-2026-12-18",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: BASE,
    stablecoinId: "pyusdx-moonpay",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 50_744_702,
    tier: "extended",
    startBlockSource: "archive-base-code-deployment-reviewed-2026-12-18",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // Open USD (Bridge), distinct from Origin Dollar. Archive eth_getCode
  // bisection reviewed 2026-09-30: absent at startBlock - 1, present at startBlock.
  // Both deployments emit zero-address Transfers; do not double-count issuer events.
  {
    chain: ETHEREUM,
    stablecoinId: "ousd-open-standard",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 25_137_271,
    tier: "extended",
    startBlockSource: "alchemy-ethereum-code-deployment-2026-05-20-reviewed-2026-09-30",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: BASE,
    stablecoinId: "ousd-open-standard",
    contractSource: "primary",
    dustThreshold: 10_000,
    startBlock: 48_631_941,
    tier: "extended",
    startBlockSource: "alchemy-base-code-deployment-2026-07-14-reviewed-2026-09-30",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // STT starts after the reviewed opening supply pin, covering 97+ days at review
  // without replaying July issuance outside the valuation baseline.
  {
    chain: ETHEREUM,
    stablecoinId: "stt-silvertimes",
    contractSource: "primary",
    dustThreshold: 10,
    startBlock: 25_913_715,
    tier: "extended",
    startBlockSource: "alchemy-ethereum-coverage-floor-2026-09-05-reviewed-2026-12-12",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // XAUH Ethereum only. Keep the reviewed law available to the admission audit
  // while historical mint prices and extended-lane capacity remain unresolved.
  {
    chain: ETHEREUM,
    stablecoinId: "xauh-herculis",
    contractSource: "primary",
    enabled: false,
    dustThreshold: 10,
    startBlock: 25_904_429,
    tier: "extended",
    startBlockSource: "alchemy-ethereum-coverage-floor-2026-09-04-reviewed-2026-12-19",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // alUSDb (Alchemix V3, Base only). Archive code reads are empty at block
  // 50,552,481 and nonempty at 50,552,482, where the deployer mints 10 alUSDb.
  {
    chain: BASE,
    stablecoinId: "alusdb-alchemix",
    dustThreshold: 10_000,
    startBlock: 50_552_482,
    tier: "extended",
    startBlockSource: "base-rpc-code-deployment-2026-08-28-reviewed-2026-12-02",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // COPM native issuance. Archive code reads are empty at block 47,747,144
  // and nonempty at 47,747,145; the factory receipt matches that deployment.
  {
    chain: POLYGON,
    stablecoinId: "copm-minteo",
    dustThreshold: 10_000,
    startBlock: 47_747_145,
    tier: "extended",
    startBlockSource: "alchemy-polygon-code-deployment-2023-09-19-reviewed-2026-11-15",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },

  // --- reUSD (Re Protocol, ID 339) — Ethereum only ---
  // Track the reUSD token's canonical zero-address Transfers. The vault
  // Deposited event reports deposited collateral units, so USDC/USDT mints
  // are not valid 18-decimal reUSD issuance amounts.
  {
    ...extendedTransfer("reusd-re-protocol", 10_000, 21_675_000),
    bridgeDetection: ccipBridgeDetection([
      "0xf00b3b06690bc7e2bc6a9ccae55d17b7cd818465",
    ], "reusd-re-protocol"),
  },

  // --- Multi-chain Wave 2 T1 native EVM activations (forward-seeded 2026-12-25) ---
  // BSC: finalized head 141,469,257 (0x1ad16fdc...d4e, 2026-12-25T20:03:59Z).
  {
    chain: BSC,
    stablecoinId: "u-united-stables",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_BSC_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-bsc-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: BSC,
    stablecoinId: "usd1-world-liberty-financial",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_BSC_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-bsc-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
    bridgeDetection: ccipBridgeDetection(
      ["0xce3f7378ae409e1ce0dd6ffa70ab683326b73f04"],
      "usd1-world-liberty-financial",
      "0xee9b1a09aedaced9dcda74964ea447feb93861c2",
      undefined,
      {
        mint: "NativeMint(address,address,uint256)",
        burn: "NativeBurn(address,address,uint256)",
      },
      "bsc",
    ),
  },
  {
    chain: BSC,
    stablecoinId: "tbill-openeden",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_BSC_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-bsc-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: BSC,
    stablecoinId: "fdusd-first-digital",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_BSC_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-bsc-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: BSC,
    stablecoinId: "buidl-blackrock",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_BSC_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-bsc-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
    bridgeDetection: securitizeWormholeBridgeDetection(
      ["0x5ca7e5e00c16f8a1ad05da9651312a6f354ede0e"],
      "buidl-blackrock",
      "bsc",
    ),
  },

  // Avalanche: finalized head 104,086,654 (0x1fd00cc0...b47, 2026-12-25T20:03:51Z).
  // Avalanche USDt is OZ 0.8.4 ERC20PermitUpgradeable emitting canonical zero-address Transfers (no Issue event).
  {
    chain: AVALANCHE,
    stablecoinId: "usdt-tether",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_AVALANCHE_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-avalanche-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: AVALANCHE,
    stablecoinId: "avusd-avant",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_AVALANCHE_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-avalanche-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
  },
  {
    chain: AVALANCHE,
    stablecoinId: "buidl-blackrock",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_AVALANCHE_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-avalanche-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
    bridgeDetection: securitizeWormholeBridgeDetection(
      ["0x5170ecb03ea2bf8c25b3233627fbf488a0620eb8"],
      "buidl-blackrock",
      "avalanche",
    ),
  },

  // Arbitrum: finalized head 536,672,939 (0x0ba02d00...ff0, 2026-12-25T19:44:14Z).
  {
    chain: ARBITRUM,
    stablecoinId: "usdg-paxos",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_ARBITRUM_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-arbitrum-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
    bridgeDetection: [
      layerZeroOftBridgeDetection(["0xc3274ec3f772d8534575eaad5231cf250a48b6b6"], "usdg-paxos", "arbitrum"),
      paxosPathBridgeDetection(PAXOS_PATH_ARBITRUM_MESSENGER, 3, "usdg-paxos", "arbitrum"),
    ],
  },
  {
    chain: ARBITRUM,
    stablecoinId: "pyusd-paypal",
    dustThreshold: 10_000,
    startBlock: WAVE2_T1_ARBITRUM_START_BLOCK,
    tier: "extended",
    startBlockSource: "alchemy-arbitrum-finalized-head-2026-12-25-wave2-t1",
    startBlockConfidence: "high",
    events: transferMintBurn(),
    bridgeDetection: [
      layerZeroOftBridgeDetection(["0xfab5891ed867a1195303251912013b92c4fc3a1d"], "pyusd-paypal", "arbitrum"),
      paxosPathBridgeDetection(PAXOS_PATH_ARBITRUM_MESSENGER, 2, "pyusd-paypal", "arbitrum"),
    ],
  },
];
