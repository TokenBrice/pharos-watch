import { resolveRequiredTrackedContractConfig } from "./tracked-contract-resolution";
import type {
  MintBurnAdapterKind,
  MintBurnCcipBridgeDetectionConfig,
  MintBurnCctpBridgeDetectionConfig,
  MintBurnCircleGatewayBridgeDetectionConfig,
  MintBurnContractConfig,
  MintBurnContractConfigSpec,
  MintBurnEventDef,
  MintBurnLayerZeroOftBridgeDetectionConfig,
  MintBurnPaxosPathBridgeDetectionConfig,
  MintBurnSecuritizeWormholeBridgeDetectionConfig,
  MintBurnWormholeNttBridgeDetectionConfig,
} from "./mint-burn-contracts-types";

const ZERO_ADDRESS_PADDED = "0x0000000000000000000000000000000000000000000000000000000000000000";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export function transferMintBurn(): MintBurnEventDef[] {
  return [
    {
      signature: "Transfer(address,address,uint256)",
      topicHash: TRANSFER_TOPIC,
      direction: "mint",
      amountEncoding: "transfer-value",
      filterTopic: { index: 1, value: ZERO_ADDRESS_PADDED }, // from = zero
    },
    {
      signature: "Transfer(address,address,uint256)",
      topicHash: TRANSFER_TOPIC,
      direction: "burn",
      amountEncoding: "transfer-value",
      filterTopic: { index: 2, value: ZERO_ADDRESS_PADDED }, // to = zero
    },
  ];
}

// Circle's verified EVM CCTP V1 + V2 deployments:
// https://developers.circle.com/cctp/v1/evm-smart-contracts
// https://developers.circle.com/cctp/evm-smart-contracts
const CCTP_V2_STANDARD_DEPLOYMENT = {
  version: 2 as const,
  tokenMessenger: "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
  tokenMinter: "0xfd78ee919681417d192449715b2594ab58f5d002",
  messageTransmitter: "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
};

const CCTP_DEPLOYMENTS_BY_CHAIN: Readonly<Record<string, readonly MintBurnCctpBridgeDetectionConfig["deployments"][number][]>> = {
  ethereum: [
    { version: 1, tokenMessenger: "0xbd3fa81b58ba92a82136038b25adec7066af3155",
      tokenMinter: "0xc4922d64a24675e16e1586e3e3aa56c06fabe907", messageTransmitter: "0x0a992d191deec32afe36203ad87d7d289a738f81" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  avalanche: [
    { version: 1, tokenMessenger: "0x6b25532e1060ce10cc3b0a99e5683b91bfde6982",
      tokenMinter: "0x420f5035fd5dc62a167e7e7f08b604335ae272b8", messageTransmitter: "0x8186359af5f57fbb40c6b14a588d2a59c0c29880" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  optimism: [
    { version: 1, tokenMessenger: "0x2b4069517957735be00cee0fadae88a26365528f",
      tokenMinter: "0x33e76c5c31cb928dc6fe6487ab3b2c0769b1a1e3", messageTransmitter: "0x4d41f22c5a0e5c74090899e5a8fb597a8842b3e8" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  arbitrum: [
    { version: 1, tokenMessenger: "0x19330d10d9cc8751218eaf51e8885d058642e08a",
      tokenMinter: "0xe7ed1fa7f45d05c508232aa32649d89b73b8ba48", messageTransmitter: "0xc30362313fbba5cf9163f0bb16a0e01f01a896ca" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  base: [
    { version: 1, tokenMessenger: "0x1682ae6375c4e4a97e4b583bc394c861a46d8962",
      tokenMinter: "0xe45b133ddc64be80252b0e9c75a8e74ef280eed6", messageTransmitter: "0xad09780d193884d503182ad4588450c416d6f9d4" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  polygon: [
    { version: 1, tokenMessenger: "0x9daf8c91aefae50b9c0e69629d3f6ca40ca3b3fe",
      tokenMinter: "0x10f7835f827d6cf035115e10c50a853d7fb2d2ec", messageTransmitter: "0xf3be9355363857f3e001be68856a2f96b4c39ba9" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  unichain: [
    { version: 1, tokenMessenger: "0x4e744b28e787c3ad0e810ed65a24461d4ac5a762",
      tokenMinter: "0x726bfef3cbb3f8af7d8cb141e78f86ae43c34163", messageTransmitter: "0x353be9e2e38ab1d19104534e4edc21c643df86f4" },
    CCTP_V2_STANDARD_DEPLOYMENT,
  ],
  linea: [CCTP_V2_STANDARD_DEPLOYMENT],
  sonic: [CCTP_V2_STANDARD_DEPLOYMENT],
  worldchain: [CCTP_V2_STANDARD_DEPLOYMENT],
  ink: [CCTP_V2_STANDARD_DEPLOYMENT],
  xlayer: [CCTP_V2_STANDARD_DEPLOYMENT],
  arc: [CCTP_V2_STANDARD_DEPLOYMENT],
  plasma: [CCTP_V2_STANDARD_DEPLOYMENT],
};

export function cctpBridgeDetection(
  knownBridgePoolAddresses: string[],
  stablecoinId: string,
  chainId = "ethereum",
): MintBurnCctpBridgeDetectionConfig {
  const configured = CCTP_DEPLOYMENTS_BY_CHAIN[chainId];
  if (!configured || configured.length === 0) {
    throw new Error(`Unreviewed CCTP chain: ${chainId}`);
  }
  const deployments = configured.map((entry) => ({ ...entry }));
  return {
    protocol: "cctp",
    tokenAddress: resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    knownBridgePoolAddresses: [...new Set([...knownBridgePoolAddresses, ...deployments.map((entry) => entry.tokenMinter)])],
    deployments,
  };
}

export function ccipBridgeDetection(
  knownBridgePoolAddresses: string[],
  stablecoinId: string,
  externalMinterAddress?: string,
  poolKind?: "usdo",
  nativeEvents?: MintBurnCcipBridgeDetectionConfig["nativeEvents"],
  chainId = "ethereum",
): MintBurnCcipBridgeDetectionConfig {
  return {
    protocol: "ccip",
    tokenAddress: resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    knownBridgePoolAddresses,
    ...(externalMinterAddress ? { externalMinterAddress } : {}),
    ...(poolKind ? { poolKind } : {}),
    ...(nativeEvents ? { nativeEvents } : {}),
  };
}

// Verified LayerZero V2 EndpointV2 deployments (https://metadata.layerzero-api.com/v1/metadata/deployments).
const LAYERZERO_V2_ENDPOINT_LEGACY = "0x1a44076050125825900e736c501f859c50fe728c";
const LAYERZERO_V2_ENDPOINT_CREATE3 = "0x6f475642a6e85809b1c36fa62763669b1b48dd5b";

const LAYERZERO_V2_ENDPOINTS_BY_CHAIN: Readonly<Record<string, { readonly eid: number; readonly endpointAddress: string }>> = {
  ethereum: { eid: 30101, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  bsc: { eid: 30102, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  avalanche: { eid: 30106, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  polygon: { eid: 30109, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  arbitrum: { eid: 30110, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  optimism: { eid: 30111, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  celo: { eid: 30125, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  gnosis: { eid: 30145, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  mantle: { eid: 30181, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  linea: { eid: 30183, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  base: { eid: 30184, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  scroll: { eid: 30214, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  fraxtal: { eid: 30255, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  xlayer: { eid: 30274, endpointAddress: LAYERZERO_V2_ENDPOINT_LEGACY },
  worldchain: { eid: 30319, endpointAddress: LAYERZERO_V2_ENDPOINT_CREATE3 },
  unichain: { eid: 30320, endpointAddress: LAYERZERO_V2_ENDPOINT_CREATE3 },
  sonic: { eid: 30332, endpointAddress: LAYERZERO_V2_ENDPOINT_CREATE3 },
  ink: { eid: 30339, endpointAddress: "0xca29f3a6f966cb2fc0de625f8f325c0c46dbe958" },
  berachain: { eid: 30362, endpointAddress: LAYERZERO_V2_ENDPOINT_CREATE3 },
};

export function layerZeroOftBridgeDetection(
  knownBridgeContractAddresses: string[],
  stablecoinId: string,
  chainId: string,
  oappAddress = knownBridgeContractAddresses[0],
  zeroRecipientAddress?: string,
  debitMode?: "direct" | "pull-then-burn",
): MintBurnLayerZeroOftBridgeDetectionConfig {
  const endpoint = LAYERZERO_V2_ENDPOINTS_BY_CHAIN[chainId];
  if (!endpoint) throw new Error(`Unreviewed LayerZero endpoint id for ${chainId}`);
  return {
    protocol: "layerzero-oft",
    tokenAddress: resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    knownBridgeContractAddresses,
    endpointAddress: endpoint.endpointAddress,
    oappAddress,
    endpointId: endpoint.eid,
    ...(zeroRecipientAddress ? { zeroRecipientAddress } : {}),
    ...(debitMode ? { debitMode } : {}),
  };
}

export function wormholeNttBridgeDetection(
  nttManagerAddress: string,
  transceiverAddresses: string[],
  stablecoinId: string,
  chainId = "ethereum",
  knownBridgePoolAddresses: string[] = [],
): MintBurnWormholeNttBridgeDetectionConfig {
  return {
    protocol: "wormhole-ntt",
    tokenAddress: resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    nttManagerAddress,
    transceiverAddresses,
    knownBridgePoolAddresses: [...new Set([nttManagerAddress, ...knownBridgePoolAddresses])],
  };
}

// Conservative default cap on Paxos PATH fee-bearing receives (1.00 token unit = 10^decimals).
// Measured fees: 20,000 raw ($0.02) on Arbitrum/X Layer and 100,000 raw ($0.10) on Ethereum.
export function paxosPathBridgeDetection(
  messengerAddress: string,
  assetDomainId: number,
  stablecoinId: string,
  chainId: string,
  maxFeeRaw?: string,
): MintBurnPaxosPathBridgeDetectionConfig {
  const resolved = resolveRequiredTrackedContractConfig(stablecoinId, chainId);
  return {
    protocol: "paxos-path",
    tokenAddress: resolved.contractAddress,
    messengerAddress,
    assetDomainId,
    maxFeeRaw: maxFeeRaw ?? (10n ** BigInt(resolved.decimals)).toString(),
    knownBridgePoolAddresses: [messengerAddress],
  };
}

// Verified Wormhole Core contracts (pinned from live SecuritizeBridge.wormholeCore() reads).
const WORMHOLE_CORE_BY_CHAIN: Readonly<Record<string, string>> = {
  ethereum: "0x98f3c9e6e3face36baad05fe09d375ef1464288b",
  bsc: "0x98f3c9e6e3face36baad05fe09d375ef1464288b",
  avalanche: "0x54a8e5f9c4cba08f9943965859f6c34eaf03e26c",
};

export function securitizeWormholeBridgeDetection(
  bridgeAddresses: string[],
  stablecoinId: string,
  chainId: string,
  wormholeCoreAddress?: string,
  tokenAddressOverride?: string,
): MintBurnSecuritizeWormholeBridgeDetectionConfig {
  const core = wormholeCoreAddress ?? WORMHOLE_CORE_BY_CHAIN[chainId];
  if (!core) throw new Error(`Unreviewed Wormhole Core address for ${chainId}`);
  const uniqueBridges = [...new Set(bridgeAddresses)];
  return {
    protocol: "securitize-wormhole",
    tokenAddress: tokenAddressOverride ?? resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    bridgeAddresses: uniqueBridges,
    wormholeCoreAddress: core,
    knownBridgePoolAddresses: uniqueBridges,
  };
}

// Verified Circle Gateway CREATE2 deployments (Sourcify exact_match on Ethereum, Optimism, Avalanche, Polygon).
const CIRCLE_GATEWAY_STANDARD_DEPLOYMENT = {
  gatewayMinterAddress: "0x2222222d7164433c4c09b0b0d809a9b52c04c205",
  gatewayWalletAddress: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee",
} as const;

const CIRCLE_GATEWAY_DEPLOYMENTS_BY_CHAIN: Readonly<Record<string, {
  readonly gatewayMinterAddress: string;
  readonly gatewayWalletAddress: string;
}>> = {
  ethereum: CIRCLE_GATEWAY_STANDARD_DEPLOYMENT,
  avalanche: CIRCLE_GATEWAY_STANDARD_DEPLOYMENT,
  optimism: CIRCLE_GATEWAY_STANDARD_DEPLOYMENT,
  polygon: CIRCLE_GATEWAY_STANDARD_DEPLOYMENT,
};

export function circleGatewayBridgeDetection(
  stablecoinId: string,
  chainId = "ethereum",
  knownBridgePoolAddresses: string[] = [],
): MintBurnCircleGatewayBridgeDetectionConfig {
  const deployment = CIRCLE_GATEWAY_DEPLOYMENTS_BY_CHAIN[chainId];
  if (!deployment) throw new Error(`Unreviewed Circle Gateway chain: ${chainId}`);
  return {
    protocol: "circle-gateway",
    tokenAddress: resolveRequiredTrackedContractConfig(stablecoinId, chainId).contractAddress,
    gatewayMinterAddress: deployment.gatewayMinterAddress,
    gatewayWalletAddress: deployment.gatewayWalletAddress,
    knownBridgePoolAddresses: [...new Set([
      deployment.gatewayMinterAddress,
      deployment.gatewayWalletAddress,
      ...knownBridgePoolAddresses,
    ])],
  };
}

function inferAdapterKind(events: MintBurnEventDef[]): MintBurnAdapterKind {
  const hasTransferZeroAddressOnly = events.length === 2
    && events.every((event) =>
      event.signature === "Transfer(address,address,uint256)"
      && event.amountEncoding === "transfer-value"
      && (
        (event.direction === "mint" && event.filterTopic?.index === 1 && event.filterTopic.value === ZERO_ADDRESS_PADDED)
        || (event.direction === "burn" && event.filterTopic?.index === 2 && event.filterTopic.value === ZERO_ADDRESS_PADDED)
      ),
    );
  if (hasTransferZeroAddressOnly) return "transfer-zero-address";

  const hasTransfer = events.some((event) => event.signature === "Transfer(address,address,uint256)");
  return hasTransfer ? "mixed" : "custom-events";
}

export function resolveMintBurnContractConfig(
  spec: MintBurnContractConfigSpec,
): MintBurnContractConfig {
  const resolvedContract = resolveRequiredTrackedContractConfig(spec.stablecoinId, spec.chain.chainId, {
    source: spec.contractSource,
    addressOverride: spec.contractAddressOverride,
    decimalsOverride: spec.decimalsOverride,
  });

  const adapterKind = spec.adapterKind ?? inferAdapterKind(spec.events);
  const defaultedStartBlock = spec.isDefaultStartBlock === true;

  return {
    chain: spec.chain,
    stablecoinId: spec.stablecoinId,
    symbol: resolvedContract.stablecoin.symbol,
    contractAddress: resolvedContract.contractAddress,
    decimals: resolvedContract.decimals,
    dustThreshold: spec.dustThreshold,
    startBlock: spec.startBlock,
    events: spec.events,
    enabled: spec.enabled,
    tier: spec.tier,
    bridgeDetection: spec.bridgeDetection,
    ...(spec.originDollarRebaseVault ? { originDollarRebaseVault: spec.originDollarRebaseVault } : {}),
    adapterKind,
    startBlockSource: spec.startBlockSource ?? (
      defaultedStartBlock ? "default-coverage-floor-2026-03-24" : "reviewed-contract-specific"
    ),
    startBlockConfidence: spec.startBlockConfidence ?? (defaultedStartBlock ? "low" : "high"),
  };
}

export function uniqueChainIds(configs: MintBurnContractConfig[]): string[] {
  return [...new Set(configs.map((config) => config.chain.chainId))];
}
