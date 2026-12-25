import { DEX_MEASURED_ADAPTER_PROFILE_IDS } from "../types/measured-execution";

export const CURVE_STABLESWAP_DEPLOYMENT = {
  adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwap,
  chain: "ethereum",
  poolAddress: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
  poolCodeHash: "0x954a1e212c557c85043985931498ffa3e2fcbe7dfe9cd61513f36eb47d6f4dfc",
  registryAddress: "0x90e00ace148ca3b23ac1bc8c240c2a7dd9c2d7f5",
  registryCodeHash: "0x13d7cfcf1cef4bf310fa544567a427771c9be2c16bbf2c6be845d3d5f4cc5f22",
  lpTokenAddress: "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490",
  poolTokens: [
    { address: "0x6b175474e89094c44da98b954eedeac495271d0f", symbol: "DAI", decimals: 18, trackedAssetId: "dai-makerdao" },
    { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
    { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", decimals: 6, trackedAssetId: "usdt-tether" },
  ],
} as const;

export const CURVE_STABLESWAP_NG_FACTORY_DEPLOYMENT = {
  address: "0x6a8cbed756804b16e05e741edabd5cb544ae21bf",
  codeHash: "0xb78c1b32cd364260f3fa497ccc7e98c73cdc26bdae2d3635e763ee8b59a1d6fd",
} as const;

export const CURVE_STABLESWAP_NG_DEPLOYMENTS = [
  {
    adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwapNg,
    chain: "ethereum",
    stablecoinId: "usdg-paxos",
    poolAddress: "0xc061caa073f3d95f80f8e5428d32d2d76f5e1622",
    poolCodeHash: "0x1c7b77a94bb42408ab6d5cfd76223f0c794db9b119bb6035db91d8b09da65512",
    factoryPoolIndex: 563,
    poolTokens: [
      { address: "0xe343167631d89b6ffc58b88d6b7fb0228795491d", symbol: "USDG", decimals: 6, trackedAssetId: "usdg-paxos" },
      { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
    ],
    inputIndex: 0,
    outputIndex: 1,
  },
  {
    adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwapNg,
    chain: "ethereum",
    stablecoinId: "dusd-dialectic",
    poolAddress: "0x32e616f4f17d43f9a5cd9be0e294727187064cb3",
    poolCodeHash: "0x1fb319d2b11164fe6584bf44ed640436ce07baa68c65e5b3b2338aa4ad8b6ac7",
    factoryPoolIndex: 580,
    poolTokens: [
      { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
      { address: "0x1e33e98af620f1d563fcd3cfd3c75ace841204ef", symbol: "DUSD", decimals: 18, trackedAssetId: "dusd-dialectic" },
    ],
    inputIndex: 1,
    outputIndex: 0,
  },
] as const;

export const UNISWAP_V4_DEPLOYMENT = {
  adapterProfileId: "uniswap-v4-hook-free-quoter-v1",
  protocol: "uniswap-v4",
  chain: "ethereum",
  hookFreeAddress: "0x0000000000000000000000000000000000000000",
  poolManagerAddress: "0x000000000004444c5dc75cb358380d2e3de08a90",
  poolManagerCodeHash: "0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293",
  stateViewAddress: "0x7ffe42c4a5deea5b0fec41c94c136cf115597227",
  stateViewCodeHash: "0xd7947778589cf4aac9a092a4451292a2056380941635ab7006d3c691d8dfd878",
  quoterAddress: "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203",
  quoterCodeHash: "0x06de58fa119c5deaa7a667fb92d3894e25d9160e62fb82c8d86d43b47eefe441",
} as const;

/** Reviewed hook-free identities. Lifecycle changes require the independent admission packet. */
export const UNISWAP_V4_REVIEWED_DEPLOYMENTS = [
  { ...UNISWAP_V4_DEPLOYMENT, mode: "active", scoreEligible: true },
  {
    ...UNISWAP_V4_DEPLOYMENT,
    mode: "shadow",
    scoreEligible: false,
    chain: "bsc",
    poolManagerAddress: "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df",
    poolManagerCodeHash: "0x48752321ee7abf0d2a17c30679df9a1ddd14dc75d28b26e2509b76396145a005",
    stateViewAddress: "0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4",
    stateViewCodeHash: "0x5bbb9e82e49709fea04b2f873a6ad149a983ddf7eafc86f0fe79ad0a8c512d2b",
    quoterAddress: "0x9f75dd27d6664c475b90e105573e550ff69437b0",
    quoterCodeHash: "0xaa14bdb3b2246fb3d795e19c7ca78e8908539f593344b9ff971ce3bdf2d06d08",
  },
  {
    ...UNISWAP_V4_DEPLOYMENT,
    mode: "shadow",
    scoreEligible: false,
    chain: "base",
    poolManagerAddress: "0x498581ff718922c3f8e6a244956af099b2652b2b",
    poolManagerCodeHash: "0x83b2af6e9f3158defc2811cbcb0db71ecf8b2ba2abea39c39e370ac5c6f43eb6",
    stateViewAddress: "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71",
    stateViewCodeHash: "0xbbd5859677ef5491143133e8ed2b8faa0272f6fc2cbae94c53e79cc8c0538545",
    quoterAddress: "0x0d5e0f971ed27fbff6c2837bf31316121532048d",
    quoterCodeHash: "0x9a5c0cdd56325bef0e48cdab071a4b6a7f877e1271c2e08510998d724a038bb3",
  },
  {
    ...UNISWAP_V4_DEPLOYMENT,
    mode: "shadow",
    scoreEligible: false,
    chain: "arbitrum",
    poolManagerAddress: "0x360e68faccca8ca495c1b759fd9eee466db9fb32",
    poolManagerCodeHash: "0xe4b2759e456c9c4ef763e3b4e257c5105e1ba283d7de8b131dd321197de794a4",
    stateViewAddress: "0x76fd297e2d437cd7f76d50f01afe6160f86e9990",
    stateViewCodeHash: "0x4c0e823a0cd44b6b2d9485e774c421cf929db3996096d9b84ee6b23525184b9e",
    quoterAddress: "0x3972c00f7ed4885e145823eb7c655375d275a1c5",
    quoterCodeHash: "0x98305ebcd33e8989a8e941072ffe9bc6dac7912ccb9d097befa2d17696da37ff",
  },
  {
    ...UNISWAP_V4_DEPLOYMENT,
    mode: "shadow",
    scoreEligible: false,
    chain: "polygon",
    poolManagerAddress: "0x67366782805870060151383f4bbff9dab53e5cd6",
    poolManagerCodeHash: "0xcfd0bc71e4f75b0c3e078e53baad950360d3e9f62b55c48b556f9de967aa80f7",
    stateViewAddress: "0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a",
    stateViewCodeHash: "0x7dc64bb4b52657a626a2cc9589d5db335ac6e51eea0d15fef3822d0293c21098",
    quoterAddress: "0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9",
    quoterCodeHash: "0x57943bde684fc70aff2a90a730bea2d5cd19031ac2abf488ae9ff827f55000e1",
  },
  // Tempo runtime hashes and both PoolManager bindings verified on
  // 2026-10-05 at block 42,695,467. Collection remains shadow only.
  {
    ...UNISWAP_V4_DEPLOYMENT,
    mode: "shadow",
    scoreEligible: false,
    chain: "tempo",
    poolManagerAddress: "0x33620f62c5b9b2086dd6b62f4a297a9f30347029",
    poolManagerCodeHash: "0xa799e0b85df402e6122bf76fdd94a910b8c509fd882ce3c567e00f0ba020dfa7",
    stateViewAddress: "0x21b954fba3f5ddebe77ef2d47a3100c066908b2a",
    stateViewCodeHash: "0x2e4425fd8fae84a292cca288b5f859ea91574922b1723d7c69b7a5d8360f8a1c",
    quoterAddress: "0x20e6487c371a2086f841ef453f85378223df4f4e",
    quoterCodeHash: "0x688bcc0400bd279bad6eed0bcbe66cc2ef97ae0b558dacc925a9004370607ed8",
  },
] as const;

export type ReviewedUniswapV4Deployment = typeof UNISWAP_V4_REVIEWED_DEPLOYMENTS[number];

/** Identity validation accepts reviewed shadow pins; scoring admission is separate. */
export function getReviewedUniswapV4Deployment(chain: string): ReviewedUniswapV4Deployment | null {
  const normalized = chain.trim().toLowerCase();
  return UNISWAP_V4_REVIEWED_DEPLOYMENTS.find((deployment) => deployment.chain === normalized) ?? null;
}

/**
 * Official Fluid DexResolver, DexReservesResolver, DexFactory, and Liquidity
 * Layer contracts from Instadapp/fluid-contracts-public (`deployments/deployments.md`).
 * Runtime bytecode hashes and immutable FACTORY()/LIQUIDITY() bindings were
 * verified live on 2026-12-25 across Ethereum, Arbitrum, Base, and Polygon
 * (CREATE2-identical across all 4 chains).
 */
export const FLUID_DEX_DEPLOYMENT = {
  adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.fluidDex,
  protocol: "fluid",
  resolverAddress: "0x11d80cff056cef4f9e6d23da8672fe9873e5cc07",
  resolverCodeHash: "0x557f7395cba4ac1d126998cdc8b97d7ec3a120197bf31c5322c5dc9a8b1c2bd2",
  reservesResolverAddress: "0x05bd8269a20c472b148246de20e6852091bf16ff",
  reservesResolverCodeHash: "0x82b347361ebc80c598f1d26382c14beec81f53d6419773c8497204e4f71b37e1",
  factoryAddress: "0x91716c4eda1fb55e84bf8b4c7085f84285c19085",
  factoryCodeHash: "0x8127914bfb42dfaa98726e2a2dcd90b67480bab16a197926b19d3142754153d2",
  liquidityLayerAddress: "0x52aa899454998be5b000ad077a46bbe360f4e497",
  liquidityLayerCodeHash: "0xb3a458c72a3a0b3aa773f2c3e21d0eadfb06dacdc4568f447d9019d1c1451c35",
} as const;

export const FLUID_DEX_REVIEWED_DEPLOYMENTS = [
  { ...FLUID_DEX_DEPLOYMENT, chain: "ethereum" },
  { ...FLUID_DEX_DEPLOYMENT, chain: "arbitrum" },
  { ...FLUID_DEX_DEPLOYMENT, chain: "base" },
  { ...FLUID_DEX_DEPLOYMENT, chain: "polygon" },
] as const;

export type ReviewedFluidDexDeployment = typeof FLUID_DEX_REVIEWED_DEPLOYMENTS[number];

export function getReviewedFluidDexDeployment(chain: string): ReviewedFluidDexDeployment | null {
  const normalized = chain.trim().toLowerCase();
  return FLUID_DEX_REVIEWED_DEPLOYMENTS.find((deployment) => deployment.chain === normalized) ?? null;
}

/**
 * Shared physical resource key for Fluid's per-chain Liquidity Layer contract.
 * Co-located Fluid DEX pools draw from the same Liquidity Layer, so sharing
 * this resource key prevents V9 Exit capacity and diversification from
 * double-counting overlapping pools on the same chain.
 */
export function buildFluidLiquidityLayerResourceKey(chain: string): string | null {
  const deployment = getReviewedFluidDexDeployment(chain);
  return deployment
    ? `fluid-liquidity-layer:${deployment.chain}:${deployment.liquidityLayerAddress}`
    : null;
}

/**
 * Exact retained-pool recovery within already-active QuoterV2 deployments.
 * Ordered tokens, decimals, fee, factory() and factory getPool() were checked
 * on 2026-10-14 at Ethereum 26189504, BSC 127562072 and Celo 80065279.
 * These are identity policies, not liquidity observations or new activations.
 */
export const QUOTER_V2_REVIEWED_RETAINED_POOLS = [
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2", protocol: "pancakeswap", chain: "bsc",
    poolAddress: "0x78ad546ab1fdab49ce912f793edae23d438b6200", feePips: 100,
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    inputAssetIds: ["usdf-astherus"],
    poolTokens: [
      { address: "0x55d398326f99059ff775485246999027b3197955", symbol: "USDT", decimals: 18, trackedAssetId: "usdt-tether" },
      { address: "0x5a110fc00474038f6c02e89c707d638602ea44b5", symbol: "USDF", decimals: 18, trackedAssetId: "usdf-astherus" },
    ],
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "ethereum",
    poolAddress: "0x75a5a265d21bc89ec130f18edde2b49a4b200dac", feePips: 3000,
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    inputAssetIds: ["ggbr-goldfish-gold"],
    poolTokens: [
      { address: "0x7e2ac793f3e692f388e66c7dc28f739d13b0b71a", symbol: "GGBR", decimals: 18, trackedAssetId: "ggbr-goldfish-gold" },
      { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", decimals: 6, trackedAssetId: "usdt-tether" },
    ],
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2", protocol: "pancakeswap", chain: "bsc",
    poolAddress: "0x027176e1e37a26d47e0031e6d1540ef2cc07c49f", feePips: 500,
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    inputAssetIds: ["usdf-astherus", "asusdf-astherus"],
    poolTokens: [
      { address: "0x5a110fc00474038f6c02e89c707d638602ea44b5", symbol: "USDF", decimals: 18, trackedAssetId: "usdf-astherus" },
      { address: "0x917af46b3c3c6e1bb7286b9f59637fb7c65851fb", symbol: "asUSDF", decimals: 18, trackedAssetId: "asusdf-astherus" },
    ],
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2", protocol: "pancakeswap", chain: "bsc",
    poolAddress: "0x9b006c42939c567dd691f42db5ad74589c79d643", feePips: 500,
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    inputAssetIds: ["asusdf-astherus"],
    poolTokens: [
      { address: "0x55d398326f99059ff775485246999027b3197955", symbol: "USDT", decimals: 18, trackedAssetId: "usdt-tether" },
      { address: "0x917af46b3c3c6e1bb7286b9f59637fb7c65851fb", symbol: "asUSDF", decimals: 18, trackedAssetId: "asusdf-astherus" },
    ],
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "ethereum",
    poolAddress: "0x5e1ea25a1cd7e94adeb18221b94efe7fd7ff0d23", feePips: 100,
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    inputAssetIds: ["rusd-reservoir"],
    poolTokens: [
      { address: "0x09d4214c03d01f49544c0448dbe3a27f768f2b34", symbol: "rUSD", decimals: 18, trackedAssetId: "rusd-reservoir" },
      { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
    ],
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "ethereum",
    poolAddress: "0xb0acd8dcd962bee729bda18d3c287547482ddf3e", feePips: 100,
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    inputAssetIds: ["eur0-usual"],
    poolTokens: [
      { address: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", symbol: "EURC", decimals: 6, trackedAssetId: "eurc-circle" },
      { address: "0x3c89cd1884e7bef73ca3ef08d2ef6ec338fd8e49", symbol: "EUR0", decimals: 18, trackedAssetId: "eur0-usual" },
    ],
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "celo",
    poolAddress: "0xb793ff8031fce64b3f553dbf40a70370fdeac1c7", feePips: 100,
    factoryAddress: "0xafe208a311b21f13ef87e33a90049fc17a7acdec",
    inputAssetIds: ["zarm-mento"],
    poolTokens: [
      { address: "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", symbol: "USDT", decimals: 6, trackedAssetId: "usdt-tether" },
      { address: "0x4c35853a3b4e647fd266f4de678dcc8fec410bf6", symbol: "ZARm", decimals: 18, trackedAssetId: "zarm-mento" },
    ],
  },
  {
    // Issuer-listed pool; ordered tokens/decimals/fee/factory/getPool verified
    // 2026-10-21 at Ethereum 26237409 (0xd9d34af0fb1c08313deef877e5f1a8285b63de645129b1cbbbc3f055ac5c57cd).
    // https://raw.githubusercontent.com/homecoin-finance/gitbook/live/resources/dex-pools.md
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "ethereum",
    poolAddress: "0xd89278702e8221555b5d7d6a202551caffb7c50b", feePips: 100,
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    inputAssetIds: ["home-homecoin"],
    poolTokens: [
      { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
      { address: "0xb8919522331c59f5c16bdfaa6a121a6e03a91f62", symbol: "HOME", decimals: 6, trackedAssetId: "home-homecoin" },
    ],
  },
] as const;

/**
 * Collection-only physical identities; never an active deployment admission.
 * Source aliases are reviewed against the provider's pool_old mapping, not
 * inferred from a token-pair fingerprint. Runtime membership is rechecked.
 */
export const QUOTER_V2_REVIEWED_SHADOW_POOLS = [
  {
    lifecycle: "shadow",
    reviewedAt: "2026-10-21",
    reviewedBlockNumber: 115358664,
    reviewedBlockHash: "0x2eacfe9e714807a6486e75bff345a69d260087e2a2f7a5ac19158f58e9fbf331",
    sourceUrls: [
      "https://docs.uniswap.org/contracts/v3/reference/deployments/monad-deployments",
      "https://yields.llama.fi/poolsPro?project=uniswap-v3",
    ],
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "monad",
    poolAddress: "0xe153201e40f50ebc9da7be3aa9c419f185c97f44", feePips: 100,
    factoryAddress: "0x204faca1764b154221e35c0d20abb3c525710498",
    defillamaPoolId: "c57840e5-a0e1-5b7c-9627-3afbfbd33bcd",
    poolTokens: [
      { address: "0x1111b3ded9f1fe1801ad4ebef8e2788183a24111", symbol: "EURW", decimals: 6, trackedAssetId: "eurw-newrails" },
      { address: "0x754704bc059f8c67012fed69bc8a327a5aafb603", symbol: "USDC", decimals: 6, trackedAssetId: "usdc-circle" },
    ],
  },
] as const;
