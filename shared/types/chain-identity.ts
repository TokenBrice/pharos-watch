/** Canonical chain registry and identity primitives shared by schemas and runtime consumers. */
export interface ChainProviders {
  coingecko?: string;
  dexscreener?: string;
  geckoTerminal?: string;
  alchemy?: string;
  moralis?: string;
  dexpaprika?: string;
  birdeye?: string;
}

export interface ChainMeta {
  name: string;
  explorerUrl: string;
  evmChainId: number | null;
  type: "evm" | "tron" | "other";
  logoPath: string;
  darkInvert?: boolean;
  /** Additional Cosmos bank rail; never changes the chain's EVM classification. */
  nativeDenomRail?: { ledgerChainId: string; bech32Prefix: string };
  /** Provider network slugs (CoinGecko onchain, DexScreener, etc.). Present when the chain is wired into price/liquidity discovery. */
  providers?: ChainProviders;
  /**
   * Reviewed nominal seconds between canonical blocks, for head-relative block
   * arithmetic (safe-head margins, lag tolerances and the grandfathered
   * mint/burn cursor estimate). Never evidence of a block timestamp or of
   * historical scan coverage. Omitted when unreviewed;
   * each consumer keeps its own unknown-chain fallback.
   */
  nominalBlockIntervalSec?: number;
}

/** Provider surface names only; consumers separately own capability and admission rosters. */
export const ALCHEMY_RPC_NAMES = {
  ethereum: "eth-mainnet",
  arbitrum: "arb-mainnet",
  base: "base-mainnet",
  optimism: "opt-mainnet",
  polygon: "polygon-mainnet",
  avalanche: "avax-mainnet",
  bsc: "bnb-mainnet",
  hyperevm: "hyperliquid-mainnet",
  linea: "linea-mainnet",
  scroll: "scroll-mainnet",
  zksync: "zksync-mainnet",
  abstract: "abstract-mainnet",
  unichain: "unichain-mainnet",
  worldchain: "worldchain-mainnet",
  megaeth: "megaeth-mainnet",
  stable: "stable-mainnet",
  monad: "monad-mainnet",
  ink: "ink-mainnet",
  berachain: "berachain-mainnet",
  xlayer: "xlayer-mainnet",
  fraxtal: "frax-mainnet",
  rootstock: "rootstock-mainnet",
  arc: "arc-mainnet",
  tempo: "tempo-mainnet",
  solana: "solana-mainnet",
  tron: "tron-mainnet",
} as const;

/** Solana discovery uses a different Alchemy surface from JSON-RPC / Account Archive. */
const ALCHEMY_SOLANA_DISCOVERY_NAME = "sol-mainnet";

export const DRPC_NETWORK_NAMES = {
  ethereum: "ethereum",
  arbitrum: "arbitrum",
  base: "base",
  optimism: "optimism",
  polygon: "polygon",
  avalanche: "avalanche",
  bsc: "bsc",
  gnosis: "gnosis",
  fantom: "fantom",
  celo: "celo",
  solana: "solana",
} as const;

/** Direct public hosts are distinct from paid network= aliases. */
export const DRPC_PUBLIC_HOST_NAMES: Partial<Record<string, string>> = {
  fraxtal: "fraxtal", klaytn: "klaytn", hemi: "hemi", plume: "plume",
  filecoin: "filecoin", rootstock: "rootstock", etherlink: "etherlink",
  arc: "arc", tempo: "tempo-mainnet",
};

// `nominalBlockIntervalSec` review (2026-12-04): BSC is 0.45 s after the
// Fermi hard fork (2026-01-14; previously 0.75 s after Maxwell, 3 s before).
// Base stays at its 2 s canonical L2 block: Flashblocks stream 200 ms
// preconfirmations, but `eth_blockNumber` and log ranges still advance per
// 2 s block, so head-relative block math keeps 2 s.
export const CHAIN_META: Record<string, ChainMeta> = {
  ethereum:  { name: "Ethereum",  explorerUrl: "https://etherscan.io",              evmChainId: 1,     type: "evm",  logoPath: "/chains/ethereum.png",  providers: { coingecko: "eth", dexscreener: "ethereum", geckoTerminal: "eth", alchemy: ALCHEMY_RPC_NAMES.ethereum, moralis: "eth", dexpaprika: "ethereum" }, nominalBlockIntervalSec: 12 },
  arbitrum:  { name: "Arbitrum",  explorerUrl: "https://arbiscan.io",               evmChainId: 42161, type: "evm",  logoPath: "/chains/arbitrum.png",  providers: { coingecko: "arbitrum", dexscreener: "arbitrum", geckoTerminal: "arbitrum", alchemy: ALCHEMY_RPC_NAMES.arbitrum, moralis: "arbitrum", dexpaprika: "arbitrum", birdeye: "arbitrum" }, nominalBlockIntervalSec: 0.25 },
  base:      { name: "Base",      explorerUrl: "https://basescan.org",              evmChainId: 8453,  type: "evm",  logoPath: "/chains/base.png",      providers: { coingecko: "base", dexscreener: "base", geckoTerminal: "base", alchemy: ALCHEMY_RPC_NAMES.base, moralis: "base", dexpaprika: "base", birdeye: "base" }, nominalBlockIntervalSec: 2 },
  optimism:  { name: "Optimism",  explorerUrl: "https://optimistic.etherscan.io",   evmChainId: 10,    type: "evm",  logoPath: "/chains/optimism.png",  providers: { coingecko: "optimism", dexscreener: "optimism", geckoTerminal: "optimism", alchemy: ALCHEMY_RPC_NAMES.optimism, moralis: "optimism", dexpaprika: "optimism", birdeye: "optimism" }, nominalBlockIntervalSec: 2 },
  polygon:   { name: "Polygon",   explorerUrl: "https://polygonscan.com",           evmChainId: 137,   type: "evm",  logoPath: "/chains/polygon.png",   providers: { coingecko: "polygon_pos", dexscreener: "polygon", geckoTerminal: "polygon_pos", alchemy: ALCHEMY_RPC_NAMES.polygon, moralis: "polygon", dexpaprika: "polygon", birdeye: "polygon" }, nominalBlockIntervalSec: 1.5 },
  avalanche: { name: "Avalanche", explorerUrl: "https://snowscan.xyz",              evmChainId: 43114, type: "evm",  logoPath: "/chains/avalanche.png", providers: { coingecko: "avax", dexscreener: "avalanche", geckoTerminal: "avax", alchemy: ALCHEMY_RPC_NAMES.avalanche, moralis: "avalanche", dexpaprika: "avalanche", birdeye: "avalanche" }, nominalBlockIntervalSec: 1.1 },
  bsc:       { name: "BSC",       explorerUrl: "https://bscscan.com",               evmChainId: 56,    type: "evm",  logoPath: "/chains/bsc.png",       providers: { coingecko: "bsc", dexscreener: "bsc", geckoTerminal: "bsc", moralis: "bsc", dexpaprika: "bsc", birdeye: "bsc" }, nominalBlockIntervalSec: 0.45 },
  gnosis:    { name: "Gnosis",    explorerUrl: "https://gnosisscan.io",             evmChainId: 100,   type: "evm",  logoPath: "/chains/gnosis.png",    providers: { coingecko: "xdai", dexscreener: "gnosis", geckoTerminal: "xdai", moralis: "gnosis" }, nominalBlockIntervalSec: 5 },
  fantom:    { name: "Fantom",    explorerUrl: "https://ftmscan.com",               evmChainId: 250,   type: "evm",  logoPath: "/chains/fantom.png",    providers: { coingecko: "ftm", dexscreener: "fantom", geckoTerminal: "ftm", moralis: "fantom" } },
  celo:      { name: "Celo",      explorerUrl: "https://celoscan.io",               evmChainId: 42220, type: "evm",  logoPath: "/chains/celo.png",      providers: { coingecko: "celo", dexscreener: "celo", geckoTerminal: "celo", dexpaprika: "celo" }, nominalBlockIntervalSec: 1 },
  citrea:    { name: "Citrea Mainnet", explorerUrl: "https://explorer.mainnet.citrea.xyz", evmChainId: 4114, type: "evm", logoPath: "/chains/citrea.svg", providers: { coingecko: "citrea", geckoTerminal: "citrea" } },
  codex:     { name: "Codex",     explorerUrl: "https://explorer.codex.xyz",        evmChainId: 81224, type: "evm",  logoPath: "/chains/codex.png"     },
  zksync:    { name: "zkSync",    explorerUrl: "https://explorer.zksync.io",       evmChainId: 324,   type: "evm",  logoPath: "/chains/zksync.png",    providers: { coingecko: "zksync", dexscreener: "zksync", geckoTerminal: "zksync", dexpaprika: "zksync", birdeye: "zksync" } },
  sonic:     { name: "Sonic",     explorerUrl: "https://sonicscan.org",            evmChainId: 146,   type: "evm",  logoPath: "/chains/sonic.png",     providers: { coingecko: "sonic", dexscreener: "sonic", geckoTerminal: "sonic" }, nominalBlockIntervalSec: 2 },
  sei:       { name: "Sei",       explorerUrl: "https://seitrace.com",             evmChainId: 1329,  type: "evm",  logoPath: "/chains/sei.png",       providers: { coingecko: "sei-network", dexscreener: "sei", geckoTerminal: "sei-network", moralis: "sei" } },
  worldchain:{ name: "World Chain",explorerUrl: "https://worldscan.org",           evmChainId: 480,   type: "evm",  logoPath: "/chains/worldchain.png",providers: { coingecko: "world-chain", dexscreener: "worldchain", geckoTerminal: "world-chain" }, nominalBlockIntervalSec: 2 },
  unichain:  { name: "Unichain",  explorerUrl: "https://uniscan.xyz",             evmChainId: 130,   type: "evm",  logoPath: "/chains/unichain.png",  providers: { coingecko: "unichain", dexscreener: "unichain", geckoTerminal: "unichain" }, nominalBlockIntervalSec: 1 },
  ink:       { name: "Ink",       explorerUrl: "https://explorer.inkonchain.com",  evmChainId: 57073, type: "evm",  logoPath: "/chains/ink.png",       providers: { coingecko: "ink", dexscreener: "ink" }, nominalBlockIntervalSec: 1 },
  moonriver: { name: "Moonriver", explorerUrl: "https://moonriver.moonscan.io",   evmChainId: 1285,  type: "evm",  logoPath: "/chains/moonriver.png", providers: { coingecko: "movr", geckoTerminal: "movr" } },
  klaytn:    { name: "Klaytn",    explorerUrl: "https://klaytnscope.com",          evmChainId: 8217,  type: "evm",  logoPath: "/chains/klaytn.png",    providers: { coingecko: "kaia", geckoTerminal: "kaia" } },
  plume:     { name: "Plume",     explorerUrl: "https://explorer.plumenetwork.xyz",evmChainId: 98866, type: "evm",  logoPath: "/chains/plume.png",     providers: { coingecko: "plume-network", dexscreener: "plume", geckoTerminal: "plume-network" } },
  hyperevm:       { name: "HyperEVM",       explorerUrl: "https://purrsec.com",                    evmChainId: 999,   type: "evm",   logoPath: "/chains/hyperevm.png",      providers: { coingecko: "hyperevm", dexscreener: "hyperevm", geckoTerminal: "hyperevm", birdeye: "hyperevm" } },
  hyperliquid:      { name: "Hyperliquid L1", explorerUrl: "https://app.hyperliquid.xyz/explorer", evmChainId: null,  type: "other", logoPath: "/chains/hyperliquid-l1.png", providers: { coingecko: "hyperliquid", dexscreener: "hyperliquid", geckoTerminal: "hyperliquid" } },
  megaeth:   { name: "MegaETH",   explorerUrl: "https://mega.etherscan.io",         evmChainId: 4326,  type: "evm",  logoPath: "/chains/megaeth.png", darkInvert: true, providers: { coingecko: "megaeth", dexscreener: "megaeth", geckoTerminal: "megaeth", birdeye: "megaeth" }, nominalBlockIntervalSec: 1 },
  monad:     { name: "Monad",     explorerUrl: "https://explorer.monad.xyz",       evmChainId: 143,   type: "evm",  logoPath: "/chains/monad.png",     providers: { coingecko: "monad", dexscreener: "monad", geckoTerminal: "monad", moralis: "monad", birdeye: "monad" } },
  pharos:    { name: "Pharos Network", explorerUrl: "https://www.pharosscan.xyz",  evmChainId: 1672,  type: "evm",  logoPath: "/chains/pharos.png",    providers: { coingecko: "pharos", geckoTerminal: "pharos" } },
  tempo:     { name: "Tempo",     explorerUrl: "https://explorer.tempo.xyz",       evmChainId: 4217,  type: "evm",  logoPath: "/chains/tempo.svg",     providers: { coingecko: "tempo", geckoTerminal: "tempo" }, nominalBlockIntervalSec: 0.5 },
  xdc:       { name: "XDC Network",explorerUrl: "https://xdcscan.io",             evmChainId: 50,    type: "evm",  logoPath: "/chains/xdc.png",       providers: { coingecko: "xdc", geckoTerminal: "xdc" } },
  redbelly:  { name: "Redbelly Network",explorerUrl: "https://redbelly.routescan.io", evmChainId: 151, type: "evm", logoPath: "/chains/redbelly.svg", providers: { coingecko: "redbelly-network" } },
  mantle:    { name: "Mantle",    explorerUrl: "https://mantlescan.xyz",           evmChainId: 5000,  type: "evm",  logoPath: "/chains/mantle.png",    providers: { coingecko: "mantle", dexscreener: "mantle", geckoTerminal: "mantle", birdeye: "mantle" }, nominalBlockIntervalSec: 2 },
  linea:     { name: "Linea",    explorerUrl: "https://lineascan.build",           evmChainId: 59144, type: "evm",  logoPath: "/chains/linea.png",     providers: { coingecko: "linea", dexscreener: "linea", geckoTerminal: "linea", moralis: "linea", dexpaprika: "linea" }, nominalBlockIntervalSec: 8 },
  scroll:    { name: "Scroll",   explorerUrl: "https://scrollscan.com",            evmChainId: 534352,type: "evm",  logoPath: "/chains/scroll.png",    providers: { coingecko: "scroll", dexscreener: "scroll", geckoTerminal: "scroll", dexpaprika: "scroll" }, nominalBlockIntervalSec: 2 },
  blast:     { name: "Blast",    explorerUrl: "https://blastscan.io",              evmChainId: 81457, type: "evm",  logoPath: "/chains/blast.png",     providers: { coingecko: "blast", dexscreener: "blast", geckoTerminal: "blast" } },
  mode:      { name: "Mode",     explorerUrl: "https://modescan.io",              evmChainId: 34443, type: "evm",  logoPath: "/chains/mode.png",      providers: { coingecko: "mode", dexscreener: "mode", geckoTerminal: "mode" } },
  manta:     { name: "Manta",    explorerUrl: "https://pacific-explorer.manta.network", evmChainId: 169, type: "evm", logoPath: "/chains/manta.png",   providers: { coingecko: "manta-pacific", dexscreener: "manta", geckoTerminal: "manta-pacific" }, nominalBlockIntervalSec: 10 },
  berachain: { name: "Berachain",explorerUrl: "https://berascan.com",             evmChainId: 80094, type: "evm",  logoPath: "/chains/berachain.png", providers: { coingecko: "berachain", dexscreener: "berachain", geckoTerminal: "berachain" }, nominalBlockIntervalSec: 2 },
  bob:       { name: "BOB",     explorerUrl: "https://explorer.gobob.xyz",        evmChainId: 60808, type: "evm",  logoPath: "/chains/bob.png",       providers: { coingecko: "bob-network", dexscreener: "bob", geckoTerminal: "bob-network" } },
  fraxtal:   { name: "Fraxtal", explorerUrl: "https://fraxscan.com",             evmChainId: 252,   type: "evm",  logoPath: "/chains/fraxtal.png",   providers: { coingecko: "fraxtal", geckoTerminal: "fraxtal" } },
  taiko:     { name: "Taiko",   explorerUrl: "https://taikoscan.io",             evmChainId: 167000,type: "evm",  logoPath: "/chains/taiko.png",     providers: { coingecko: "taiko", dexscreener: "taiko", geckoTerminal: "taiko" }, nominalBlockIntervalSec: 2 },
  "polygon-zkevm": { name: "Polygon zkEVM", explorerUrl: "https://zkevm.polygonscan.com", evmChainId: 1101, type: "evm", logoPath: "/chains/polygon-zkevm.png", providers: { coingecko: "polygon-zkevm", geckoTerminal: "polygon-zkevm" } },
  aurora:    { name: "Aurora",  explorerUrl: "https://explorer.aurora.dev",       evmChainId: 1313161554, type: "evm", logoPath: "/chains/aurora.png", providers: { coingecko: "aurora", geckoTerminal: "aurora" } },
  moonbeam:  { name: "Moonbeam",explorerUrl: "https://moonbeam.moonscan.io",     evmChainId: 1284,  type: "evm",  logoPath: "/chains/moonbeam.png",  providers: { coingecko: "glmr", geckoTerminal: "glmr" } },
  boba:      { name: "Boba",    explorerUrl: "https://bobascan.com",              evmChainId: 288,   type: "evm",  logoPath: "/chains/boba.png",      providers: { coingecko: "boba", geckoTerminal: "boba" } },
  soneium:   { name: "Soneium", explorerUrl: "https://soneium.blockscout.com",   evmChainId: 1868,  type: "evm",  logoPath: "/chains/soneium.png",   providers: { dexscreener: "soneium", geckoTerminal: "soneium" } },
  zircuit:   { name: "Zircuit", explorerUrl: "https://explorer.zircuit.com",     evmChainId: 48900, type: "evm",  logoPath: "/chains/zircuit.png",   providers: { coingecko: "zircuit", geckoTerminal: "zircuit" } },
  metis:     { name: "Metis",   explorerUrl: "https://andromeda-explorer.metis.io", evmChainId: 1088, type: "evm", logoPath: "/chains/metis.png",   providers: { coingecko: "metis", dexscreener: "metis", geckoTerminal: "metis" } },
  astar:     { name: "Astar",   explorerUrl: "https://astar.blockscout.com",     evmChainId: 592,   type: "evm",  logoPath: "/chains/astar.png",     providers: { coingecko: "astr", geckoTerminal: "astr" }, nominalBlockIntervalSec: 6 },
  plasma:    { name: "Plasma",  explorerUrl: "https://plasma-explorer.com",       evmChainId: 9745,  type: "evm",  logoPath: "/chains/plasma.png",    providers: { coingecko: "plasma", dexscreener: "plasma", geckoTerminal: "plasma" }, nominalBlockIntervalSec: 1 },
  "morph-l2":{ name: "Morph",   explorerUrl: "https://explorer.morphl2.io",      evmChainId: 2818,  type: "evm",  logoPath: "/chains/morph-l2.png",  providers: { coingecko: "morph-l2", geckoTerminal: "morph-l2" } },
  swellchain:{ name: "Swellchain",explorerUrl: "https://explorer.swellnetwork.io",evmChainId: 1923,  type: "evm",  logoPath: "/chains/swellchain.png",providers: { coingecko: "swellchain", geckoTerminal: "swellchain" }},
  xlayer:    { name: "X Layer", explorerUrl: "https://www.oklink.com/xlayer",     evmChainId: 196,   type: "evm",  logoPath: "/chains/xlayer.png",    providers: { coingecko: "x-layer", geckoTerminal: "x-layer" }, nominalBlockIntervalSec: 1 },
  robinhood: { name: "Robinhood Chain", explorerUrl: "https://robinhoodchain.blockscout.com", evmChainId: 4663, type: "evm", logoPath: "/chains/robinhood.svg", darkInvert: true, providers: { coingecko: "robinhood", dexscreener: "robinhood", geckoTerminal: "robinhood" }, nominalBlockIntervalSec: 0.125 },
  apechain:  { name: "ApeChain",explorerUrl: "https://apescan.io",               evmChainId: 33139, type: "evm",  logoPath: "/chains/apechain.png",  providers: { dexscreener: "apechain" } },
  bittorrent:{ name: "BitTorrent",explorerUrl: "https://bttcscan.com",           evmChainId: 199,   type: "evm",  logoPath: "/chains/bittorrent.png"},
  viction:   { name: "Viction", explorerUrl: "https://tomoscan.io",              evmChainId: 88,    type: "evm",  logoPath: "/chains/viction.png",   providers: { coingecko: "tomochain", geckoTerminal: "tomochain" } },
  flare:     { name: "Flare",   explorerUrl: "https://flarescan.com",            evmChainId: 14,    type: "evm",  logoPath: "/chains/flare.png",     providers: { coingecko: "flare", dexscreener: "flare", geckoTerminal: "flare" } },
  songbird:  { name: "Songbird",explorerUrl: "https://songbird-explorer.flare.network", evmChainId: 19, type: "evm", logoPath: "/chains/songbird.png"},
  bitlayer:  { name: "Bitlayer",explorerUrl: "https://www.btrscan.com",          evmChainId: 200901,type: "evm",  logoPath: "/chains/bitlayer.png",  providers: { coingecko: "bitlayer", geckoTerminal: "bitlayer" } },
  abstract:       { name: "Abstract",        explorerUrl: "https://abscan.org",                           evmChainId: 2741,     type: "evm",   logoPath: "/chains/abstract.png",       providers: { coingecko: "abstract", dexscreener: "abstract", geckoTerminal: "abstract" } },
  abcore:         { name: "AB Core",         explorerUrl: "https://explorer.core.ab.org",                 evmChainId: 36888,    type: "evm",   logoPath: "/chains/abcore.png"         },
  bifrost:        { name: "Bifrost Network", explorerUrl: "https://explorer.mainnet.bifrostnetwork.com",  evmChainId: 3068,     type: "evm",   logoPath: "/chains/bifrost.png"        },
  bsquared:       { name: "B² Network",     explorerUrl: "https://explorer.bsquared.network",            evmChainId: 223,      type: "evm",   logoPath: "/chains/bsquared.png",       providers: { coingecko: "bsquared-network", geckoTerminal: "bsquared-network" } },
  corn:           { name: "Corn",            explorerUrl: "https://cornscan.io",                          evmChainId: 21000000, type: "evm",   logoPath: "/chains/corn.png",           providers: { coingecko: "corn", geckoTerminal: "corn" } },
  cronos:         { name: "Cronos",          explorerUrl: "https://cronoscan.com",                        evmChainId: 25,       type: "evm",   logoPath: "/chains/cronos.png",         providers: { coingecko: "cro", dexscreener: "cronos", geckoTerminal: "cro" } },
  conflux:        { name: "Conflux",         explorerUrl: "https://evm.confluxscan.org",                  evmChainId: 1030,     type: "evm",   logoPath: "/chains/conflux.svg",        providers: { coingecko: "cfx", dexscreener: "conflux", geckoTerminal: "cfx" } },
  edgechain:      { name: "EDGE Chain",      explorerUrl: "https://edge-mainnet.explorer.alchemy.com",    evmChainId: 3343,     type: "evm",   logoPath: "/chains/edgechain.png"      },
  etherlink:      { name: "Etherlink",       explorerUrl: "https://explorer.etherlink.com",               evmChainId: 42793,    type: "evm",   logoPath: "/chains/etherlink.png",      providers: { coingecko: "etherlink", geckoTerminal: "etherlink" } },
  flow:           { name: "Flow",            explorerUrl: "https://evm.flowscan.io",                      evmChainId: 747,      type: "evm",   logoPath: "/chains/flow.png",           providers: { coingecko: "flow-evm", dexscreener: "flowevm", geckoTerminal: "flow-evm" } },
  harmony:        { name: "Harmony",         explorerUrl: "https://explorer.harmony.one",                 evmChainId: 1666600000, type: "evm", logoPath: "/chains/harmony.svg",        providers: { coingecko: "one", dexscreener: "harmony", geckoTerminal: "one" } },
  hemi:           { name: "Hemi",            explorerUrl: "https://explorer.hemi.xyz",                    evmChainId: 43111,    type: "evm",   logoPath: "/chains/hemi.png",           providers: { coingecko: "hemi", geckoTerminal: "hemi" } },
  "immutable-zkevm": { name: "Immutable zkEVM", explorerUrl: "https://explorer.immutable.com",           evmChainId: 13371,    type: "evm",   logoPath: "/chains/immutable-zkevm.png", providers: { coingecko: "immutable-zkevm", geckoTerminal: "immutable-zkevm" }},
  katana:         { name: "Katana",          explorerUrl: "https://katanascan.com",                       evmChainId: 747474,   type: "evm",   logoPath: "/chains/katana.png",         providers: { coingecko: "katana", dexscreener: "katana", geckoTerminal: "katana" } },
  mezo:           { name: "Mezo",            explorerUrl: "https://explorer.mezo.org",                    evmChainId: 31612,    type: "evm",   logoPath: "/chains/mezo.png",           providers: { coingecko: "mezo", geckoTerminal: "mezo" } },
  nibiru:         { name: "Nibiru",          explorerUrl: "https://explorer.nibiru.fi",                   evmChainId: 6900,     type: "evm",   logoPath: "/chains/nibiru.png",         providers: { coingecko: "nibiru", geckoTerminal: "nibiru" } },
  pulsechain:     { name: "PulseChain",      explorerUrl: "https://scan.pulsechain.com",                  evmChainId: 369,      type: "evm",   logoPath: "/chains/pulsechain.png",     providers: { coingecko: "pulsechain", dexscreener: "pulsechain", geckoTerminal: "pulsechain" }, nominalBlockIntervalSec: 10 },
  sophon:         { name: "Sophon",          explorerUrl: "https://explorer.sophon.xyz",                  evmChainId: 50104,    type: "evm",   logoPath: "/chains/sophon.png",         providers: { coingecko: "sophon", geckoTerminal: "sophon" } },
  stable:         { name: "Stable",          explorerUrl: "https://stablescan.xyz",                       evmChainId: 988,      type: "evm",   logoPath: "/chains/stable.png",         providers: { coingecko: "stable", dexscreener: "stable", geckoTerminal: "stable" }, nominalBlockIntervalSec: 0.7 },
  bevm:              { name: "BEVM",                explorerUrl: "https://scan.bevm.io",                         evmChainId: 11501,    type: "evm",   logoPath: "/chains/bevm.png"              },
  "ethereum-classic":{ name: "Ethereum Classic",    explorerUrl: "https://etc.blockscout.com",                   evmChainId: 61,       type: "evm",   logoPath: "/chains/ethereum-classic.png"  },
  tron:      { name: "Tron",      explorerUrl: "https://tronscan.org",              evmChainId: null,  type: "tron",  logoPath: "/chains/tron.png",     providers: { coingecko: "tron", dexscreener: "tron", dexpaprika: "tron" } },
  aptos:     { name: "Aptos",     explorerUrl: "https://explorer.aptoslabs.com",   evmChainId: null,  type: "other", logoPath: "/chains/aptos.png",     darkInvert: true, providers: { coingecko: "aptos", dexscreener: "aptos", geckoTerminal: "aptos" } },
  sui:       { name: "Sui",       explorerUrl: "https://suiscan.xyz",              evmChainId: null,  type: "other", logoPath: "/chains/sui.png",       providers: { coingecko: "sui-network", dexscreener: "sui", geckoTerminal: "sui-network", dexpaprika: "sui", birdeye: "sui" } },
  solana:    { name: "Solana",   explorerUrl: "https://solscan.io",               evmChainId: null,  type: "other", logoPath: "/chains/solana.svg",    providers: { coingecko: "solana", dexscreener: "solana", geckoTerminal: "solana", alchemy: ALCHEMY_SOLANA_DISCOVERY_NAME, dexpaprika: "solana", birdeye: "solana" } },
  ton:       { name: "TON",       explorerUrl: "https://tonviewer.com",            evmChainId: null,  type: "other", logoPath: "/chains/ton.png",       providers: { dexscreener: "ton", geckoTerminal: "ton" } },
  near:      { name: "NEAR",      explorerUrl: "https://nearblocks.io",            evmChainId: null,  type: "other", logoPath: "/chains/near.png",      providers: { coingecko: "near", dexscreener: "near", geckoTerminal: "near" } },
  algorand:  { name: "Algorand",  explorerUrl: "https://explorer.perawallet.app",  evmChainId: null,  type: "other", logoPath: "/chains/algorand.png",  providers: { dexscreener: "algorand" } },
  stellar:   { name: "Stellar",  explorerUrl: "https://stellar.expert",           evmChainId: null,  type: "other", logoPath: "/chains/stellar.png"  },
  starknet:  { name: "Starknet",  explorerUrl: "https://starkscan.co",             evmChainId: null,  type: "other", logoPath: "/chains/starknet.png"  },
  hedera:    { name: "Hedera",    explorerUrl: "https://hashscan.io",              evmChainId: null,  type: "other", logoPath: "/chains/hedera.png"    },
  polkadot:  { name: "Polkadot",  explorerUrl: "https://polkadot.subscan.io",     evmChainId: null,  type: "other", logoPath: "/chains/polkadot.png"  },
  xrpl:      { name: "XRP Ledger",explorerUrl: "https://xrpscan.com",             evmChainId: null,  type: "other", logoPath: "/chains/xrpl.png"      },
  liquid:    { name: "Liquid",    explorerUrl: "https://blockstream.info/liquid", evmChainId: null,  type: "other", logoPath: ""                       },
  xpr:       { name: "XPR Network",explorerUrl: "https://explorer.xprnetwork.org", evmChainId: null,  type: "other", logoPath: "/chains/xpr.png"       },
  kava:      { name: "Kava",     explorerUrl: "https://kavascan.com",             evmChainId: 2222,  type: "evm",   logoPath: "/chains/kava.png",      nativeDenomRail: { ledgerChainId: "kava_2222-10", bech32Prefix: "kava" }, providers: { coingecko: "kava", dexscreener: "kava", geckoTerminal: "kava" } },
  tezos:     { name: "Tezos",   explorerUrl: "https://tzkt.io",                  evmChainId: null,  type: "other", logoPath: "/chains/tezos.png"     },
  cardano:   { name: "Cardano", explorerUrl: "https://cardanoscan.io",           evmChainId: null,  type: "other", logoPath: "/chains/cardano.png",   providers: { coingecko: "cardano", dexscreener: "cardano", geckoTerminal: "cardano" } },
  icp:       { name: "Internet Computer", explorerUrl: "https://dashboard.internetcomputer.org", evmChainId: null, type: "other", logoPath: "/chains/icp.png", providers: { coingecko: "icp", dexscreener: "icp", geckoTerminal: "icp" } },
  iota:      { name: "IOTA",    explorerUrl: "https://iotascan.com",             evmChainId: null,  type: "other", logoPath: "/chains/iota.svg",      providers: { coingecko: "iota", geckoTerminal: "iota" } },
  "iota-evm":{ name: "IOTA EVM", explorerUrl: "https://explorer.evm.iota.org",   evmChainId: 8822,  type: "evm",   logoPath: "/chains/iota.svg",      providers: { coingecko: "iota-evm", geckoTerminal: "iota-evm" } },
  noble:     { name: "Noble",   explorerUrl: "https://www.mintscan.io/noble",    evmChainId: null,  type: "other", logoPath: "/chains/noble.png"     },
  osmosis:   { name: "Osmosis", explorerUrl: "https://www.mintscan.io/osmosis",  evmChainId: null,  type: "other", logoPath: "/chains/osmosis.png", nativeDenomRail: { ledgerChainId: "osmosis-1", bech32Prefix: "osmo" } },
  mantra:    { name: "MANTRA",  explorerUrl: "https://www.mintscan.io/mantra",   evmChainId: null,  type: "other", logoPath: "/chains/mantra.png"    },
  secret:    { name: "Secret Network", explorerUrl: "https://www.mintscan.io/secret", evmChainId: null, type: "other", logoPath: "/chains/secret.png" },
  provenance:{ name: "Provenance",explorerUrl: "https://www.mintscan.io/provenance", evmChainId: null, type: "other", logoPath: "/chains/provenance.png" },
  hydration: { name: "Hydration",explorerUrl: "https://hydration.subscan.io",    evmChainId: null,  type: "other", logoPath: "/chains/hydration.png", providers: { coingecko: "hydration", dexscreener: "polkadot", geckoTerminal: "hydration" } },
  injective:      { name: "Injective",       explorerUrl: "https://explorer.injective.network",           evmChainId: null,     type: "other", logoPath: "/chains/injective.png"      },
  movement:       { name: "Movement",        explorerUrl: "https://explorer.movementnetwork.xyz",         evmChainId: null,     type: "other", logoPath: "/chains/movement.png",       providers: { coingecko: "movement", dexscreener: "movement", geckoTerminal: "movement" } },
  stacks:         { name: "Stacks",          explorerUrl: "https://explorer.hiro.so",                     evmChainId: null,     type: "other", logoPath: "/chains/stacks.png"         },
  rootstock:      { name: "Rootstock",       explorerUrl: "https://rootstock.blockscout.com",              evmChainId: 30,       type: "evm",   logoPath: "/chains/rootstock.png",     providers: { coingecko: "rootstock" } },
  fluent:         { name: "Fluent",          explorerUrl: "https://fluentscan.xyz",                       evmChainId: 25363,    type: "evm",   logoPath: "/chains/fluent.png",         providers: { coingecko: "fluent", geckoTerminal: "fluent" } },
  initia:         { name: "Initia",          explorerUrl: "https://scan.initia.xyz",                      evmChainId: null,     type: "other", logoPath: "/chains/initia.png",         providers: { coingecko: "initia", geckoTerminal: "initia" } },
  agoric:         { name: "Agoric",          explorerUrl: "https://www.mintscan.io/agoric",               evmChainId: null,     type: "other", logoPath: "/chains/agoric.webp"        },
  // The Balanced (bnUSD) settlement triangle. bnUSD is issued on ICON and
  // bridged to Archway and Havah, and DefiLlama reports those pools under the
  // raw labels "Icon" / "Archway" / "Havah". Without these entries
  // `resolveChainId` returned null for all three, so ~98.9% of bnUSD's tracked
  // supply landed in the uncanonicalized-chain-label pool — far above the
  // common-mode materiality floor, which fails closed into
  // `unresolved-control-identity`. No `providers` block: none of the three has
  // a registered token-pool provider, so their deployments read
  // "no registered token-pool provider supports this chain" rather than
  // claiming a query that cannot run.
  icon:           { name: "ICON",            explorerUrl: "https://tracker.icon.community",               evmChainId: null,     type: "other", logoPath: "/chains/icon.png"           },
  archway:        { name: "Archway",         explorerUrl: "https://www.mintscan.io/archway",              evmChainId: null,     type: "other", logoPath: "/chains/archway.png"        },
  havah:          { name: "Havah",           explorerUrl: "https://scan.havah.io",                        evmChainId: null,     type: "other", logoPath: "/chains/havah.png"          },
  // U3 registrations for verified deployments: Asset Chain (42420) and Chiliz
  // (88888). Lisk (1135) remains a known identity after the 2026-10-31 chain
  // shutdown. Chain IDs and explorers were confirmed against each chain's
  // official RPC and documentation. No
  // `providers` block: no token-pool provider registration was sourced for
  // these chains, so their deployments read "no registered token-pool
  // provider supports this chain" rather than claiming a query that cannot
  // run.
  lisk:           { name: "Lisk",            explorerUrl: "https://blockscout.lisk.com",                  evmChainId: 1135,     type: "evm",   logoPath: "/chains/lisk.png"           },
  assetchain:     { name: "Asset Chain",     explorerUrl: "https://scan.assetchain.org",                  evmChainId: 42420,    type: "evm",   logoPath: "/chains/assetchain.png"     },
  chiliz:         { name: "Chiliz Chain",    explorerUrl: "https://scan.chiliz.com",                      evmChainId: 88888,    type: "evm",   logoPath: "/chains/chiliz.png"         },
  tac:            { name: "TAC",             explorerUrl: "https://explorer.tac.build",                    evmChainId: 239,      type: "evm",   logoPath: "/chains/tac.png"            },
  gatelayer:      { name: "Gate Layer",      explorerUrl: "https://www.gatescan.org/gatelayer",             evmChainId: 10088,    type: "evm",   logoPath: "/chains/gatelayer.png"      },
  // Arc is Circle's USDC-native L1 (chain ID 5042, mainnet live 2026-09-16).
  // The chain ID was read back live from the network's own RPC via eth_chainId
  // and the explorer comes from the chain's registry entry. GeckoTerminal's
  // network catalogue and exact-token pool endpoint use the `arc` slug.
  arc:            { name: "Arc",             explorerUrl: "https://arc.etherscan.io",                       evmChainId: 5042,     type: "evm",   logoPath: "/chains/arc.png", providers: { geckoTerminal: "arc" }, nominalBlockIntervalSec: 0.5 },
  // Mainnet IDs read from each official RPC via eth_chainId (2026-10-03).
  // RISE, Somnia and Filecoin are registered in CoinGecko onchain networks and
  // GeckoTerminal networks (RISE `rise` verified 2026-10-23 against the USDR
  // token endpoint: $3.98M reserves).
  // No DexScreener registration was verified for any of these three chains.
  rise:           { name: "RISE",            explorerUrl: "https://explorer.risechain.com",                 evmChainId: 4153,     type: "evm",   logoPath: "/chains/rise.png",            providers: { coingecko: "rise", geckoTerminal: "rise" } },
  somnia:         { name: "Somnia",          explorerUrl: "https://explorer.somnia.network",               evmChainId: 5031,     type: "evm",   logoPath: "/chains/somnia.png",          providers: { coingecko: "somnia", geckoTerminal: "somnia" } },
  filecoin:       { name: "Filecoin",        explorerUrl: "https://filecoin.blockscout.com",               evmChainId: 314,      type: "evm",   logoPath: "/chains/filecoin.svg",        providers: { coingecko: "filecoin", geckoTerminal: "filecoin" } },
  // Scilla ZRC-2 scope, not Zilliqa's separate EVM interface. No pool provider.
  zilliqa:        { name: "Zilliqa",         explorerUrl: "https://viewblock.io/zilliqa",                   evmChainId: null,     type: "other", logoPath: "/chains/zilliqa.png"          },
  // VeChainThor's official EVM proxy uses mainnet chain ID 100009. No pool
  // provider is registered here; canonical identity alone proves no token route.
  vechain:        { name: "VeChain",          explorerUrl: "https://explore.vechain.org",                   evmChainId: 100009,   type: "evm",   logoPath: "/chains/vechain.png"          },
  // exSat mainnet identity re-read from its official RPC at block 62726859.
  // Identity does not establish token-pool provider coverage or a local logo.
  exsat:          { name: "exSat",            explorerUrl: "https://scan.exsat.network",                    evmChainId: 7200,     type: "evm",   logoPath: ""                            },
  "0g":          { name: "0G",               explorerUrl: "https://chainscan.0g.ai",                     evmChainId: 16661,    type: "evm",   logoPath: "/chains/0g.png", darkInvert: true },
  // Canton Network is a Daml / CIP-0056 institutional settlement ledger whose
  // Global Synchronizer is operated by permissioned Super Validators. No
  // token-pool provider supports exact Canton instrument IDs, so `providers`
  // is intentionally omitted.
  canton:        { name: "Canton Network",   explorerUrl: "https://lighthouse.cantonloop.com",           evmChainId: null,     type: "other", logoPath: "/chains/canton.png"          },
  // Elysium is Kinetiq's Arbitrum Orbit L2 settling to HyperEVM (chain ID 99901,
  // eth_chainId verified live against https://rpc.elysium.kinetiq.xyz on 2026-12-07).
  // Explorer uses root /address/ and /tx/ paths per official contract-addresses docs.
  // CoinGecko Onchain, GeckoTerminal, and DexScreener all index Elysium under `elysium`.
  elysium:       { name: "Elysium",          explorerUrl: "https://elysium.kinetiq.xyz",                 evmChainId: 99901,    type: "evm",   logoPath: "/chains/elysium.png", providers: { coingecko: "elysium", dexscreener: "elysium", geckoTerminal: "elysium" } },
  // Chain IDs read with eth_chainId on 2026-12-24 (#2817): XRPL EVM and ADI Chain
  // on two RPC operators each, smartBCH on two, Somnia Tokyo on the only published one.
  // Identity does not claim token-pool provider coverage. The logos are the projects' own files, read 2026-12-24:
  // www.xrplevm.org/icon.png, www.adi.foundation/adi-emblem.svg and smartbch.org/favicon.png.
  "xrpl-evm":    { name: "XRPL EVM",         explorerUrl: "https://explorer.xrplevm.org",                evmChainId: 1440000,  type: "evm",   logoPath: "/chains/xrpl-evm.png"        },
  adi:           { name: "ADI Chain",        explorerUrl: "https://explorer.adifoundation.ai",           evmChainId: 36900,    type: "evm",   logoPath: "/chains/adi.svg"             },
  // Regional Subchain of Somnia with its own chain ID and validators; the explorer serves it under /tokyo.
  "somnia-tokyo": { name: "Somnia Tokyo",    explorerUrl: "https://explorer.somnia.network/tokyo",       evmChainId: 50321,    type: "evm",   logoPath: "/chains/somnia.png"          },
  smartbch:      { name: "smartBCH",         explorerUrl: "https://www.smartscout.cash",                 evmChainId: 10000,    type: "evm",   logoPath: "/chains/smartbch.png"        },
};

/**
 * Labels that differ from both a chain's canonical key and its `CHAIN_META`
 * display name. A label whose lowercase form already matches one of those is
 * resolved by `CHAIN_NAME_TO_ID`; listing it here is dead weight.
 */
const CHAIN_ALIASES: Record<string, string> = {
  "hyperliquid-l1": "hyperliquid",
  "canton-network": "canton",
  // DL display names that differ from our CHAIN_META names
  "OP Mainnet": "optimism",
  "Plume Mainnet": "plume",
  "zkSync Era": "zksync",
  "ZKsync Era": "zksync",
  "Kaia": "klaytn",  // Klaytn rebranded to Kaia
  "edgeX L1": "edgechain",
  "Echelon Initia": "initia",
  "Elysium Kinetiq": "elysium",
};
/** Reviewed nominal block interval for a canonical chain ID, or null when unreviewed. */
export function getNominalBlockIntervalSec(chainId: string): number | null {
  const value = Object.prototype.hasOwnProperty.call(CHAIN_META, chainId) ? CHAIN_META[chainId].nominalBlockIntervalSec : undefined;
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/* ─── DL Chain Name Resolution ─────────────────────────────── */

/** Reverse lookup: DL display name (lowercase) → canonical chain ID. */
const CHAIN_NAME_TO_ID = new Map<string, string>();
const CHAIN_ALIAS_TO_ID = new Map<string, string>();
const EVM_CHAIN_ID_TO_ID = new Map<number, string>();
for (const [id, meta] of Object.entries(CHAIN_META)) {
  CHAIN_NAME_TO_ID.set(id.toLowerCase(), id);
  CHAIN_NAME_TO_ID.set(meta.name.toLowerCase(), id);
  if (meta.evmChainId != null && !EVM_CHAIN_ID_TO_ID.has(meta.evmChainId)) {
    EVM_CHAIN_ID_TO_ID.set(meta.evmChainId, id);
  }
}
for (const [alias, id] of Object.entries(CHAIN_ALIASES)) {
  CHAIN_ALIAS_TO_ID.set(alias.toLowerCase(), id);
}

/**
 * Resolve a raw chain key (as it appears in DefiLlama data) to its
 * canonical CHAIN_META id, or null if unknown.
 *
 * Handles: exact ID match, alias resolution, and case-insensitive display-name lookup.
 */
export function resolveChainId(raw: string | number): string | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) ? (EVM_CHAIN_ID_TO_ID.get(raw) ?? null) : null;
  }

  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  return CHAIN_ALIAS_TO_ID.get(normalized) ?? CHAIN_NAME_TO_ID.get(normalized) ?? null;
}

/**
 * Resolve a chain to its registry ID, retaining unknown labels as trimmed lowercase keys.
 * Nullish/blank inputs remain null; unknown numeric IDs become their decimal string.
 */
export function normalizeChainId(raw: string | number | null | undefined): string | null {
  if (raw == null) return null;
  const resolved = resolveChainId(raw);
  if (resolved) return resolved;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : null;
  const normalized = raw.trim().toLowerCase();
  return normalized || null;
}
