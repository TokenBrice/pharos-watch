import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { buildDexMeasuredExecutionTargetId, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { AERO_DEPLOYMENTS } from "@shared/lib/dex-aero-deployments";
import { SLIPSTREAM_COLLECTION_DEPLOYMENTS } from "@shared/lib/dex-slipstream-deployments";
import { keccak256 } from "viem/utils";
import {
  getDexExecutionCapabilityRegistration,
  isDexExecutionProfileAdmittedForScoring,
} from "@shared/lib/p4-exit-route-capability-policy";

import type { ChainRpcConfig } from "../../lib/chain-registry";
import { fetchEvmCodeStatusAtBlock } from "../../lib/evm-rpc";
import {
  DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
  type DexMeasuredExecutionRpcBudget,
} from "./profiles";

export interface DexMeasuredExecutionDeployment {
  adapterProfileId:
    | "uniswap-v3-quoter-v2"
    | "pancakeswap-v3-quoter-v2"
    | "aerodrome-slipstream-quoter-v2"
    | "hyperswap-v3-quoter-v2"
    | "kodiak-v3-quoter-v2"
    | "aero-slipstream-metaquoter";
  protocol: "uniswap-v3" | "pancakeswap" | "aerodrome-slipstream" | "hyperswap-v3" | "kodiak-v3" | "aero-slipstream";
  chain:
    | "ethereum" | "arbitrum" | "base" | "polygon" | "bsc" | "celo" | "xlayer" | "hyperevm" | "berachain" | "monad"
    | "optimism" | "robinhood" | "arc" | "ink";
  endpointAddress: `0x${string}`;
  expectedCodeHash: `0x${string}`;
  factoryAddress: `0x${string}`;
  expectedFactoryCodeHash: `0x${string}`;
}


/**
 * Reviewed against the protocols' official deployment registries. Bytecode
 * hashes were pinned from the deployed runtime code and are checked again at
 * the exact quote block before an adapter can publish measured evidence.
 */
const DEX_MEASURED_EXECUTION_DEPLOYMENTS: readonly DexMeasuredExecutionDeployment[] = [
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "ethereum",
    endpointAddress: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    expectedCodeHash: "0x06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b",
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    expectedFactoryCodeHash: "0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "arbitrum",
    endpointAddress: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    expectedCodeHash: "0xd8162b13ba57ce21a146063b10658bda0a3fd15c99f768c86283fce6640858a5",
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    expectedFactoryCodeHash: "0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "polygon",
    endpointAddress: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    expectedCodeHash: "0x67d7cce806743d638e191025ab4233f44e99469f1bcda4c2b4b964b8af9099d9",
    factoryAddress: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    expectedFactoryCodeHash: "0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "base",
    endpointAddress: "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a",
    expectedCodeHash: "0xceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e",
    factoryAddress: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
    expectedFactoryCodeHash: "0x95707a4ac71f20181a63ef7d180e3c625be5d20fc8f6f980befa966bad568132",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "celo",
    endpointAddress: "0x82825d0554fa07f7fc52ab63c961f330fdefa8e8",
    expectedCodeHash: "0x557b5bc80c7000c05bac66693aff2264927a0a22ea1f80d590449b52d515aa34",
    factoryAddress: "0xafe208a311b21f13ef87e33a90049fc17a7acdec",
    expectedFactoryCodeHash: "0x5960f2f785dd273f0eeb9624f32a9f93bd1560dc1335171d22411d48296d79b3",
  },
  // Official Uniswap Monad deployment list (https://docs.uniswap.org/contracts/v3/reference/deployments/monad-deployments);
  // collection only via shadowChains (absent from ACTIVE_QUOTER_V2_DEPLOYMENT_KEYS).
  // Runtime/factory linkage pinned 2026-10-21 at Monad 115358664.
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "monad",
    endpointAddress: "0x661e93cca42afacb172121ef892830ca3b70f08d",
    expectedCodeHash: "0xad90650112df6d1329f20af88a7ad67de8249cae2092e2660ced24e647a9a5be",
    factoryAddress: "0x204faca1764b154221e35c0d20abb3c525710498",
    expectedFactoryCodeHash: "0x343475d01b14fa838452aebbc1b600ef871a46233c97effb3260bb9a2597d519",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "bsc",
    endpointAddress: "0x78d78e420da98ad378d7799be8f4af69033eb077",
    expectedCodeHash: "0xb6652d71ca265e7b2b5f066661fec38c8c22eb9a9c17b8a5c0fae62ec401bc55",
    factoryAddress: "0xdb1d10011ad0ff90774d0c6bb92e5c5c8b4461f7",
    expectedFactoryCodeHash: "0x34b1009d0f004e58da791225992645e2df7697ac71ac89dc5e80469c4ef7e322",
  },
  {
    adapterProfileId: "aerodrome-slipstream-quoter-v2",
    protocol: "aerodrome-slipstream",
    chain: "base",
    endpointAddress: "0x254cf9e1e6e233aa1ac962cb9b05b2cfeaae15b0",
    expectedCodeHash: "0xfb0ab713266d089d5b6ac48d50455c4fadc9cd49a1efcc83a091e7c2e48dad0e",
    factoryAddress: SLIPSTREAM_COLLECTION_DEPLOYMENTS["aerodrome-slipstream"].clFactoryAddress.toLowerCase() as `0x${string}`,
    expectedFactoryCodeHash: "0x7340cf80843bd721bcaefbfc050e38304cb4174c239e6e914e3056f27f39b11c",
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2",
    protocol: "pancakeswap",
    chain: "bsc",
    endpointAddress: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
    expectedCodeHash: "0x2734833b7d2a656d4797f4a7d959314654749a7424ec473267613ff26424138a",
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    expectedFactoryCodeHash: "0x8191d3ab1d55d3da9822199f28865415c99566b6f1aee4a4b16713f57930678c",
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2",
    protocol: "pancakeswap",
    chain: "ethereum",
    endpointAddress: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
    expectedCodeHash: "0x236f9c811f95d29670d777304ba6f074edc006c568917b48b33cd78abd736d7e",
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    expectedFactoryCodeHash: "0x8191d3ab1d55d3da9822199f28865415c99566b6f1aee4a4b16713f57930678c",
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2",
    protocol: "pancakeswap",
    chain: "base",
    endpointAddress: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
    expectedCodeHash: "0x945e158b4d4b58c41ade0a10f7e6df0a3c631468fcd762eced1b3fe38fe1f812",
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    expectedFactoryCodeHash: "0x8191d3ab1d55d3da9822199f28865415c99566b6f1aee4a4b16713f57930678c",
  },
  // Official Pancake v3 addresses + verified MonadScan QuoterV2 ABI.
  // Runtime pins: Monad 112315133, 2026-10-10T23:36:10Z. Collection only.
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2",
    protocol: "pancakeswap",
    chain: "monad",
    endpointAddress: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
    expectedCodeHash: "0x66711e04817b6da9499b9320b3c61c2d492ca4d78c58a798a7b453ba65feb5a6",
    factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
    expectedFactoryCodeHash: "0xf6105f5817b3f67dd0f060fa27c1e23a14d9fca13c6ebd695545ca4d5c0fbe06",
  },
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "xlayer",
    endpointAddress: "0xd1b797d92d87b688193a2b976efc8d577d204343",
    expectedCodeHash: "0xfd872b486699c79a91db9b977e6e271edfed3535fb624a6973bb05d6dac2a277",
    factoryAddress: "0x4b2ab38dbf28d31d467aa8993f6c2585981d6804",
    expectedFactoryCodeHash: "0x98cde3564f540d7529feb2c697e2d79b85e3bc864d088ebe09fd5dcfc60a5c0e",
  },
  // Wave 4 reviewed V3-fork shadow collection (2026-10-05); collection only in daily EVM shadow.
  // Official provenance: HyperSwap (https://docs.hyperswap.exchange/docs/amm/contracts/hyper-evm/v3/)
  // and Kodiak (https://documentation.kodiak.finance/overview/kodiak-contracts).
  {
    adapterProfileId: "hyperswap-v3-quoter-v2",
    protocol: "hyperswap-v3",
    chain: "hyperevm",
    endpointAddress: "0x03a918028f22d9e1473b7959c927ad7425a45c7c",
    expectedCodeHash: "0x8e057a51d14a83e3c529f3cd2769726f049de16be42694c04270154ff0b5dde9",
    factoryAddress: "0xb1c0fa0b789320044a6f623cfe5ebda9562602e3",
    expectedFactoryCodeHash: "0xd668a05940a3aa339b641289658f88c6ef124b1cfcdfb4e1e129199a99e3ef08",
  },
  {
    adapterProfileId: "kodiak-v3-quoter-v2",
    protocol: "kodiak-v3",
    chain: "berachain",
    endpointAddress: "0x644c8d6e501f7c994b74f5cea96abe65d0ba662b",
    expectedCodeHash: "0xf5ac082a04ee0dd92707a357e28096bd71e5569acadedc46458841225a16f05b",
    factoryAddress: "0xd84cbf0b02636e7f53db9e5e45a616e05d710990",
    expectedFactoryCodeHash: "0x890bf10c470ed585d15232302989f948304f2b2dac33807ed242746faab9eac3",
  },
  // Aero (dromos-labs/metadex-slipstream-public deployment-addresses/cl-*.json);
  // collection only (2026-10-23 shadow enrollment; enrichment excludes Aero to preserve P4 coverage).
  // Runtime pins 2026-10-23 at base 52996232, ethereum 26257261, optimism 158591517, arbitrum 517619170, robinhood 96164301, arc 27499592.
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "base",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0x8f9a9051a4509af163d400db3221d612d37656bb07753d71dfe78bf2016259b0",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "base")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x6c09090837ace0aefe6bfa24a3bc772d13a9775b7e3109c9fece534a0ce053a6",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "ethereum",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0xc5dbfcdb4f63bd38fcc4b08dcc619c508ba24521cc689e1e409824ae592f8774",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "ethereum")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x3e53af145d8106d91fad73c6dbbbfe3229c5aa96aab1e18a4bf49a705c773ef5",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "optimism",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0x711e97d5880c2f8db7b33e5a83db08d2f1de4753b2fbb99a22d16484a825926b",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "optimism")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x68e96345f7fdc80c927fd25a04f6f5846cdd00173f031eae7517722a67103c7a",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "arbitrum",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0x439eef0a6e5161206328a5947518b7b51d9d6c3e99473bb3b6c0e1ddb08b4a11",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "arbitrum")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x4cb82764ba4fd4a80c986952190a6052747a816a6dc5c7be3fc3a7a7b1bd0af4",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "robinhood",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0xc5dbfcdb4f63bd38fcc4b08dcc619c508ba24521cc689e1e409824ae592f8774",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "robinhood")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x3e53af145d8106d91fad73c6dbbbfe3229c5aa96aab1e18a4bf49a705c773ef5",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    protocol: "aero-slipstream",
    chain: "arc",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0x3350f0a36527b7cf341caef29258e314f148c04cbaf8dfdfaf3940ab2a6fba30",
    factoryAddress: AERO_DEPLOYMENTS.find((deployment) => deployment.chain === "arc")!.clFactories[0]!,
    expectedFactoryCodeHash: "0xa1e59904fa067e5c6dd0fb484a46a61a49eb583dac80777bb51c9544d551af77",
  },
] as const;


// Pricing can address multiple factories per chain. Never add these rows to
// the chain-only measured registry or infer a missing factory from the chain.
export const AERO_PRICING_PROFILE = "aero-slipstream-metaquoter";
const AERO_PRICING_DEPLOYMENTS: readonly DexMeasuredExecutionDeployment[] = [
  ...DEX_MEASURED_EXECUTION_DEPLOYMENTS.filter(row => row.adapterProfileId === AERO_PRICING_PROFILE),
  {
    adapterProfileId: AERO_PRICING_PROFILE, protocol: "aero-slipstream", chain: "ink",
    endpointAddress: "0x1ddfec5058180c207f55bb77d95acdd0d8227868",
    expectedCodeHash: "0xc5dbfcdb4f63bd38fcc4b08dcc619c508ba24521cc689e1e409824ae592f8774",
    factoryAddress: AERO_DEPLOYMENTS.find(row => row.chain === "ink")!.clFactories[0]!,
    expectedFactoryCodeHash: "0x3e53af145d8106d91fad73c6dbbbfe3229c5aa96aab1e18a4bf49a705c773ef5",
  },
  {
    adapterProfileId: AERO_PRICING_PROFILE, protocol: "aero-slipstream", chain: "arc",
    endpointAddress: "0x61d0aa4a814a68f3119019f9f17aca517fea6d49",
    expectedCodeHash: "0x78a04915c3192e5ed4e58f1db9ba3f257c17319eef485aa48eaa38ae29f142de",
    factoryAddress: AERO_DEPLOYMENTS.find(row => row.chain === "arc")!.clFactories[1]!,
    expectedFactoryCodeHash: "0xfcb0b3e8be0294ebf546cc52702f2d1ed8981e64071f2d2e67175f01235ea9aa",
  },
];

export function getAeroPricingDeployment(adapterProfileId: string, chain: string, factoryAddress?: string) {
  return AERO_PRICING_DEPLOYMENTS.find(row => row.adapterProfileId === adapterProfileId &&
    row.chain === chain && row.factoryAddress === factoryAddress) ?? null;
}

export function validAeroTickSpacing(value?: number): value is number {
  return value != null && Number.isInteger(value) && value > 0 && value <= 32_767;
}

export function resolveAeroPricingDeployment(target: DexMeasuredExecutionTarget) {
  const pool = canonicalEvmAddress(target.poolId.slice(target.chain.length + 1), { allowZero: false });
  if (!pool || target.poolId !== `${target.chain}:${pool}` || target.protocol !== "aero-slipstream" ||
      !validAeroTickSpacing(target.tickSpacing) || target.feePips != null || target.hookAddress != null ||
      target.carriedFromSnapshot) return null;
  return getAeroPricingDeployment(target.adapterProfileId, target.chain, target.pricingFactoryAddress);
}

export function validPricingIdentity(target: DexMeasuredExecutionTarget) {
  const { tokenIn, tokenOut, poolTokenAddresses: tokens } = target;
  return resolveAeroPricingDeployment(target) != null && target.retainedTvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD &&
    target.capturedAt > 0 && target.stablecoinId === tokenIn.trackedAssetId && !tokenIn.marketMark &&
    (tokenOut.trackedAssetId === "usdc-circle" || tokenOut.trackedAssetId === "usdt-tether") &&
    tokenIn.trackedAssetId !== tokenOut.trackedAssetId && tokenIn.address !== tokenOut.address &&
    tokens?.length === 2 && tokens[0] < tokens[1] && tokens.includes(tokenIn.address) && tokens.includes(tokenOut.address) &&
    target.targetId === buildDexMeasuredExecutionTargetId({
      ...target, tokenInAddress: tokenIn.address, tokenOutAddress: tokenOut.address,
    });
}

export function isDexMeasuredExecutionDeploymentScoreEligible(adapterProfileId: string, chain: string): boolean {
  const registration = getDexExecutionCapabilityRegistration(adapterProfileId);
  return registration != null && isDexExecutionProfileAdmittedForScoring(
    { adapterProfileId, chain },
    registration,
  );
}

export function getDexMeasuredExecutionDeployment(
  adapterProfileId: string,
  chain: string,
): DexMeasuredExecutionDeployment | null {
  const normalizedAdapterProfileId = adapterProfileId.trim().toLowerCase();
  const normalizedChain = chain.trim().toLowerCase();
  return (
    DEX_MEASURED_EXECUTION_DEPLOYMENTS.find(
      (deployment) =>
        deployment.adapterProfileId === normalizedAdapterProfileId &&
        deployment.chain === normalizedChain,
    ) ?? null
  );
}

/** Reviewed Slipstream-compatible tuples key identity by int24 tick spacing. */
export function isTickSpacingQuoterV2Profile(adapterProfileId: string): boolean {
  return adapterProfileId === "aerodrome-slipstream-quoter-v2" || isMetaquoterProfile(adapterProfileId);
}

/** Aero's Metaquoter quotes by pool address; factory membership still keys by tick spacing. */
export function isMetaquoterProfile(adapterProfileId: string): boolean {
  return adapterProfileId === AERO_PRICING_PROFILE;
}

/** QuoterV2/Slipstream adapters that live price probes can bind and quote. */
export function isPricingProbeQuoterDeployment(
  protocol: string,
  chain: string,
  adapterProfileId: string,
  allowPricingTargets = false,
): boolean {
  return protocol === "uniswap-v3" || protocol === "pancakeswap" ||
    (protocol === "aerodrome-slipstream" && chain === "base") ||
    (allowPricingTargets && protocol === "aero-slipstream" && isMetaquoterProfile(adapterProfileId));
}

export async function verifyDexMeasuredExecutionDeployment(input: {
  deployment: DexMeasuredExecutionDeployment;
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}): Promise<
  | { ok: true; codeHash: `0x${string}`; factoryCodeHash: `0x${string}` }
  | {
      ok: false;
      reason:
        | "code-unavailable"
        | "code-absent"
        | "code-hash-mismatch"
        | "factory-code-unavailable"
        | "factory-code-absent"
        | "factory-code-hash-mismatch";
    }
> {
  if (input.rpcBudget && !input.rpcBudget.canRequestChain(input.deployment.chain)) {
    return { ok: false, reason: "code-unavailable" };
  }
  const code = await fetchEvmCodeStatusAtBlock(input.deployment.chain, input.deployment.endpointAddress, input.blockNumber, {
    chainRpcs: input.chainRpcs,
    stateBlockHash: input.blockHash,
    signal: input.signal,
    timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
    ...input.rpcBudget?.requestOptions,
    ...(input.rpcBudget ? { deadlineMs: input.rpcBudget.deadlineMs } : {}),
    ...(input.rpcBudget ? { beforeRequest: () => input.rpcBudget!.tryConsume() } : {}),
    maxRetries: 0,
  });
  // A successful `0x` read is positive evidence, not an RPC failure.
  input.rpcBudget?.recordChainResult(input.deployment.chain, code.status !== "unavailable");
  if (code.status !== "available") {
    return { ok: false, reason: code.status === "absent" ? "code-absent" : "code-unavailable" };
  }
  const codeHash = keccak256(code.code).toLowerCase() as `0x${string}`;
  if (codeHash !== input.deployment.expectedCodeHash) return { ok: false, reason: "code-hash-mismatch" };
  if (input.rpcBudget && !input.rpcBudget.canRequestChain(input.deployment.chain)) {
    return { ok: false, reason: "factory-code-unavailable" };
  }
  const factoryCode = await fetchEvmCodeStatusAtBlock(
    input.deployment.chain,
    input.deployment.factoryAddress,
    input.blockNumber,
    {
      chainRpcs: input.chainRpcs,
      stateBlockHash: input.blockHash,
      signal: input.signal,
      timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
      ...input.rpcBudget?.requestOptions,
      ...(input.rpcBudget ? { deadlineMs: input.rpcBudget.deadlineMs } : {}),
      ...(input.rpcBudget ? { beforeRequest: () => input.rpcBudget!.tryConsume() } : {}),
      maxRetries: 0,
    },
  );
  input.rpcBudget?.recordChainResult(input.deployment.chain, factoryCode.status !== "unavailable");
  if (factoryCode.status !== "available") {
    return { ok: false, reason: factoryCode.status === "absent" ? "factory-code-absent" : "factory-code-unavailable" };
  }
  const factoryCodeHash = keccak256(factoryCode.code).toLowerCase() as `0x${string}`;
  if (factoryCodeHash !== input.deployment.expectedFactoryCodeHash) {
    return { ok: false, reason: "factory-code-hash-mismatch" };
  }
  return { ok: true, codeHash, factoryCodeHash };
}
