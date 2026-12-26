import type { ChainConfig } from "./chain-config";

export type MintBurnDirection = "mint" | "burn";
export type MintBurnTier = "critical" | "extended";
export type MintBurnType = "effective_burn" | "bridge_burn" | "review_required";
export type MintBurnAdapterKind = "transfer-zero-address" | "custom-events" | "mixed";
export type MintBurnStartBlockConfidence = "high" | "medium" | "low";

/** Conditional source law; a required guard is never an implicit implementation approval. */
export interface MintBurnSupplyRangeProof {
  law: "paired-supply-zero-transfers-v1";
  mintEvidence: "source-only" | "require-empty";
  guard?: {
    kind: "implementation" | "delegate";
    status: "required-unavailable";
    reason: string;
  } | {
    kind: "implementation" | "delegate";
    status: "pinned";
    slot: string;
    expected: string;
    changeTopic: string;
  };
}

/** Source-reviewed evidence needed before a burn-shaped Transfer changes supply. */
export interface MintBurnSupplyBurnProof {
  range?: MintBurnSupplyRangeProof;
  receiptEvent?: {
    /** External reviewed emitter address; defaults to the configured token address. */
    emitter?: string;
    signature: string;
    topicHash: string;
    topicArity: number;
    dataWords: number;
    accountTopic: number;
    /** Raw-amount 32-byte word index in `log.data` (mutually exclusive with `amountTopic`). */
    amountSlot?: number;
    /** Raw-amount indexed topic slot (mutually exclusive with `amountSlot`). */
    amountTopic?: number;
    /** Require the proof event at the immediate next receipt log in `logIndex` order. */
    adjacency?: "next-log";
  };
  directCalls?: Array<{
    signature: string;
    selector: string;
    dataWords: number;
    amountSlot: number;
    account: "sender" | number;
  }>;
}

export interface MintBurnCcipBridgeDetectionConfig {
  protocol: "ccip";
  tokenAddress: string;
  knownBridgePoolAddresses: string[];
  externalMinterAddress?: string;
  nativeEvents?: {
    mint: "NativeMint(address,address,uint256)";
    burn: "NativeBurn(address,address,uint256)";
  };
  poolKind?: "usdo";
}

export interface MintBurnLayerZeroOftBridgeDetectionConfig {
  protocol: "layerzero-oft";
  tokenAddress: string;
  knownBridgeContractAddresses: string[];
  endpointAddress: string;
  /** Endpoint receiver/sender can be a shared messenger distinct from the token OFT. */
  oappAddress: string;
  endpointId: number;
  zeroRecipientAddress?: string;
  /** Reviewed outbound debit model: direct `from -> 0x0` burn (default) or `from -> emitter` then `emitter -> 0x0`. */
  debitMode?: "direct" | "pull-then-burn";
}

export interface MintBurnCctpBridgeDetectionConfig {
  protocol: "cctp";
  tokenAddress: string;
  knownBridgePoolAddresses: string[];
  deployments: Array<{
    version: 1 | 2;
    tokenMessenger: string;
    tokenMinter: string;
    messageTransmitter: string;
  }>;
}

export interface MintBurnWormholeNttBridgeDetectionConfig {
  protocol: "wormhole-ntt";
  tokenAddress: string;
  nttManagerAddress: string;
  transceiverAddresses: string[];
  knownBridgePoolAddresses: string[];
}

export interface MintBurnPaxosPathBridgeDetectionConfig {
  protocol: "paxos-path";
  tokenAddress: string;
  messengerAddress: string;
  assetDomainId: number;
  /** Maximum accepted receive fee (gross - net in raw token units) for fee-bearing PATH mints. */
  maxFeeRaw: string;
  knownBridgePoolAddresses: string[];
}

export interface MintBurnSecuritizeWormholeBridgeDetectionConfig {
  protocol: "securitize-wormhole";
  tokenAddress: string;
  bridgeAddresses: string[];
  wormholeCoreAddress: string;
  knownBridgePoolAddresses: string[];
}

export interface MintBurnCircleGatewayBridgeDetectionConfig {
  protocol: "circle-gateway";
  tokenAddress: string;
  gatewayMinterAddress: string;
  gatewayWalletAddress: string;
  knownBridgePoolAddresses: string[];
}

export type MintBurnBridgeDetectionConfig =
  | MintBurnCcipBridgeDetectionConfig
  | MintBurnLayerZeroOftBridgeDetectionConfig
  | MintBurnCctpBridgeDetectionConfig
  | MintBurnWormholeNttBridgeDetectionConfig
  | MintBurnPaxosPathBridgeDetectionConfig
  | MintBurnSecuritizeWormholeBridgeDetectionConfig
  | MintBurnCircleGatewayBridgeDetectionConfig;

export type MintBurnBridgeDetection =
  | MintBurnBridgeDetectionConfig
  | readonly MintBurnBridgeDetectionConfig[];

export function isMintBurnBridgeDetectionList(
  detection: MintBurnBridgeDetection,
): detection is readonly MintBurnBridgeDetectionConfig[] {
  return Array.isArray(detection);
}

export function normalizeMintBurnBridgeDetections(
  detection: MintBurnBridgeDetection | undefined,
): readonly MintBurnBridgeDetectionConfig[] {
  if (!detection) return [];
  return isMintBurnBridgeDetectionList(detection) ? detection : [detection];
}

export interface MintBurnEventDef {
  signature: string;
  topicHash: string;
  direction: MintBurnDirection;
  amountEncoding: "transfer-value" | "first-data-uint256" | "nth-data-uint256";
  dataSlot?: number; // Required when amountEncoding = "nth-data-uint256"; 0-indexed slot in ABI-encoded data
  filterTopic?: {
    index: number;
    value: string;
  };
  /**
   * Expected topics.length including topic0. Defaults to the Transfer convention (3) in the
   * conservation audit; non-indexed custom events (e.g. USDT Issue/Redeem) declare 1.
   */
  topicArity?: number;
  /**
   * Override counterparty extraction. When omitted, defaults to:
   *   mint  → topics[2] (Transfer recipient)
   *   burn  → topics[1] (Transfer sender)
   *
   * Use this for non-Transfer custom events where the relevant address is
   * unindexed (data) or located in a non-default topic slot.
   *
   * `source: "topic"` reads `log.topics[index]` (must be ≥1).
   * `source: "data"` reads a 32-byte word from `log.data` at `slot * 32`
   * (the address is the low-20 bytes of that word).
   */
  counterpartyEncoding?:
    | { source: "topic"; index: number }
    | { source: "data"; slot: number };
}

export interface MintBurnContractConfig {
  chain: ChainConfig;
  stablecoinId: string;
  symbol: string;
  contractAddress: string;
  decimals: number;
  dustThreshold: number;
  startBlock: number;
  events: MintBurnEventDef[];
  enabled?: boolean;
  tier?: MintBurnTier;
  bridgeDetection?: MintBurnBridgeDetection;
  originDollarRebaseVault?: string;
  adapterKind: MintBurnAdapterKind;
  startBlockSource: string;
  startBlockConfidence: MintBurnStartBlockConfidence;
}

export interface MintBurnContractConfigSpec {
  chain: ChainConfig;
  stablecoinId: string;
  contractSource?: "primary" | "traded";
  contractAddressOverride?: string;
  decimalsOverride?: number;
  dustThreshold: number;
  startBlock: number;
  events: MintBurnEventDef[];
  enabled?: boolean;
  tier?: MintBurnTier;
  bridgeDetection?: MintBurnBridgeDetection;
  originDollarRebaseVault?: string;
  adapterKind?: MintBurnAdapterKind;
  startBlockSource?: string;
  startBlockConfidence?: MintBurnStartBlockConfidence;
  isDefaultStartBlock?: boolean;
}
