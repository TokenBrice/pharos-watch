import { isEvmAddress } from "@shared/lib/evm-address";
import { CHAIN_META } from "@shared/types/chain-identity";
import { MINT_BURN_CONFIG_SPECS } from "./mint-burn-contracts-data";
export type {
  MintBurnBridgeDetection,
  MintBurnBridgeDetectionConfig,
  MintBurnCcipBridgeDetectionConfig,
  MintBurnCctpBridgeDetectionConfig,
  MintBurnCircleGatewayBridgeDetectionConfig,
  MintBurnContractConfig,
  MintBurnEventDef,
  MintBurnLayerZeroOftBridgeDetectionConfig,
  MintBurnPaxosPathBridgeDetectionConfig,
  MintBurnSecuritizeWormholeBridgeDetectionConfig,
  MintBurnTier,
  MintBurnType,
  MintBurnWormholeNttBridgeDetectionConfig,
} from "./mint-burn-contracts-types";
import {
  isMintBurnBridgeDetectionList,
  type MintBurnBridgeDetection,
  type MintBurnBridgeDetectionConfig,
  type MintBurnContractConfig,
} from "./mint-burn-contracts-types";
import {
  cctpBridgeDetection,
  resolveMintBurnContractConfig,
  uniqueChainIds,
} from "./mint-burn-contracts-helpers";

function bridgeAddressFields(d: MintBurnBridgeDetectionConfig): string[][] {
  switch (d.protocol) {
    case "ccip":
      return [[d.tokenAddress, ...(d.externalMinterAddress ? [d.externalMinterAddress] : [])], d.knownBridgePoolAddresses];
    case "cctp":
      return [[d.tokenAddress], d.knownBridgePoolAddresses, ...d.deployments.map((entry) =>
        [entry.tokenMessenger, entry.tokenMinter, entry.messageTransmitter])];
    case "layerzero-oft":
      return [[d.tokenAddress, d.endpointAddress, d.oappAddress, ...(d.zeroRecipientAddress ? [d.zeroRecipientAddress] : [])], d.knownBridgeContractAddresses];
    case "wormhole-ntt":
      return [[d.tokenAddress, d.nttManagerAddress], d.transceiverAddresses, d.knownBridgePoolAddresses];
    case "paxos-path":
      return [[d.tokenAddress, d.messengerAddress], d.knownBridgePoolAddresses];
    case "securitize-wormhole":
      return [[d.tokenAddress, d.wormholeCoreAddress], d.bridgeAddresses, d.knownBridgePoolAddresses];
    case "circle-gateway":
      return [[d.tokenAddress, d.gatewayMinterAddress, d.gatewayWalletAddress], d.knownBridgePoolAddresses];
  }
}

function validateSingleMintBurnBridgeDetection(d: MintBurnBridgeDetectionConfig): void {
  if (d.protocol === "ccip" && d.nativeEvents !== undefined && (!d.externalMinterAddress
    || d.nativeEvents?.mint !== "NativeMint(address,address,uint256)"
    || d.nativeEvents?.burn !== "NativeBurn(address,address,uint256)")) {
    throw new Error("mint-burn bridge config: invalid native governor events or missing external minter");
  }
  if (d.protocol === "layerzero-oft" && (!Number.isSafeInteger(d.endpointId) || d.endpointId <= 0)) {
    throw new Error("mint-burn bridge config: invalid LayerZero endpoint id");
  }
  if (d.protocol === "layerzero-oft" && d.debitMode !== undefined && d.debitMode !== "direct" && d.debitMode !== "pull-then-burn") {
    throw new Error("mint-burn bridge config: invalid LayerZero OFT debitMode");
  }
  if (d.protocol === "cctp" && (d.deployments.length === 0
    || d.deployments.some((entry) => entry.version !== 1 && entry.version !== 2))) {
    throw new Error("mint-burn bridge config: invalid CCTP deployment version");
  }
  if (d.protocol === "wormhole-ntt" && d.transceiverAddresses.length === 0) {
    throw new Error("mint-burn bridge config: wormhole-ntt requires at least one transceiver address");
  }
  if (d.protocol === "paxos-path" && (!Number.isSafeInteger(d.assetDomainId) || d.assetDomainId <= 0)) {
    throw new Error("mint-burn bridge config: invalid Paxos PATH assetDomainId");
  }
  if (d.protocol === "paxos-path" && !/^[0-9]+$/.test(d.maxFeeRaw)) {
    throw new Error("mint-burn bridge config: invalid Paxos PATH maxFeeRaw");
  }
  if (d.protocol === "securitize-wormhole" && d.bridgeAddresses.length === 0) {
    throw new Error("mint-burn bridge config: securitize-wormhole requires at least one bridge address");
  }
  if (d.protocol === "circle-gateway"
    && d.gatewayMinterAddress.toLowerCase() === d.gatewayWalletAddress.toLowerCase()) {
    throw new Error("mint-burn bridge config: circle-gateway minter and wallet addresses must be distinct");
  }
  for (const values of bridgeAddressFields(d)) {
    for (const v of values) {
      if (!isEvmAddress(v)) {
        throw new Error(`mint-burn bridge config: invalid address "${v}" for protocol ${d.protocol}`);
      }
    }
  }
}

/**
 * Signatures are code-owned; every configurable deployment identity fails closed.
 */
export function validateMintBurnBridgeDetection(d: MintBurnBridgeDetection): void {
  if (isMintBurnBridgeDetectionList(d)) {
    if (d.length === 0) {
      throw new Error("mint-burn bridge config: composite bridge detection cannot be empty");
    }
    const tokenAddresses = new Set<string>();
    for (const entry of d) {
      validateSingleMintBurnBridgeDetection(entry);
      tokenAddresses.add(entry.tokenAddress.toLowerCase());
    }
    if (tokenAddresses.size > 1) {
      throw new Error("mint-burn bridge config: composite bridge detections must share one tokenAddress");
    }
    return;
  }
  validateSingleMintBurnBridgeDetection(d);
}

const usycCctp = cctpBridgeDetection([], "usyc-hashnote");
const usycCctpV2 = usycCctp.protocol === "cctp" && usycCctp.deployments.find(({ version }) => version === 2);
if (!usycCctpV2) throw new Error("Expected Ethereum CCTP v2 deployment for USYC");

export const USYC_ETHEREUM_RECEIPT_PROOF = {
  decoderVersion: 1,
  token: "0x136471a34f6ef19fe571effc1ca711fdb8e49f2b",
  router: "0x231d51f23dad8a58b867c47884e88e6e122f3f12",
  teller: "0xee35f963bfc71b51ec95147f26c030d674ea30e6",
  priceReporter: "0x9fde717a21c5b272b8956d3aa0c3551e1ffd23d7",
  feeRecipient: "0xed96e247655361031aee6514cd1b89c7141b59d5",
  cctp: usycCctpV2,
  destinationDomain: 17,
} as const;

export function usesUsycEthereumReceiptProof(config: MintBurnContractConfig): boolean {
  return config.stablecoinId === "usyc-hashnote" && config.chain.chainId === "ethereum" && config.decimals === 6
    && config.contractAddress.toLowerCase() === USYC_ETHEREUM_RECEIPT_PROOF.token;
}

export const MINT_BURN_CONFIGS: MintBurnContractConfig[] = MINT_BURN_CONFIG_SPECS.map((spec) => {
  const config = resolveMintBurnContractConfig(spec);
  // Include the receipt decoder identity in just this deployment's scan fingerprint.
  return usesUsycEthereumReceiptProof(config) ? { ...config, usycReceiptProof: USYC_ETHEREUM_RECEIPT_PROOF } : config;
});

export function collectMintBurnBridgeValidationErrors(
  configs: readonly MintBurnContractConfig[],
): string[] {
  const errors: string[] = [];
  for (const cfg of configs) {
    if (!cfg.bridgeDetection) continue;
    try {
      validateMintBurnBridgeDetection(cfg.bridgeDetection);
    } catch (e) {
      errors.push(
        `${cfg.chain.chainId}/${cfg.stablecoinId}: ${(e as Error).message}`,
      );
    }
  }
  return errors;
}

export const MINT_BURN_BRIDGE_VALIDATION_ERRORS =
  collectMintBurnBridgeValidationErrors(MINT_BURN_CONFIGS);

if (MINT_BURN_BRIDGE_VALIDATION_ERRORS.length > 0) {
  throw new Error(
    "[mint-burn-contracts] BRIDGE CONFIG VALIDATION ERRORS:\n" +
      MINT_BURN_BRIDGE_VALIDATION_ERRORS.join("\n"),
  );
}

export function getMintBurnConfigsForStablecoin(stablecoinId: string): MintBurnContractConfig[] {
  return MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === stablecoinId);
}

export function getMintBurnTrackedPairs(configs: MintBurnContractConfig[] = MINT_BURN_CONFIGS): Set<string> {
  return new Set(
    configs.map((config) => `${config.stablecoinId}|${config.chain.chainId}`),
  );
}

export function buildMintBurnScope(configs: MintBurnContractConfig[] = MINT_BURN_CONFIGS): {
  chainIds: string[];
  label: string;
} {
  const chainIds = uniqueChainIds(configs);
  if (chainIds.length === 0) {
    return { chainIds, label: "No tracked chains" };
  }
  if (chainIds.length === 1) {
    const chainId = chainIds[0]!;
    const chainName = CHAIN_META[chainId]?.name ?? chainId;
    return { chainIds, label: `${chainName}-only` };
  }
  return { chainIds, label: "Configured issuance chains" };
}
