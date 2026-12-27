import type { MintBurnContractConfig, MintBurnEventDef } from "./mint-burn-contracts-types";

export function mintBurnConfigKey(config: MintBurnContractConfig): string {
  return `${config.chain.chainId}-${config.contractAddress}`;
}

export const MINT_BURN_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export const ZERO_ADDRESS_PADDED = `0x${"0".repeat(64)}`;

export function isCanonicalTransferPair(events: readonly MintBurnEventDef[]): boolean {
  return events.length === 2 && ["mint", "burn"].every((direction) =>
    events.some((event) => event.direction === direction &&
      event.signature === "Transfer(address,address,uint256)" && event.topicHash.toLowerCase() === MINT_BURN_TRANSFER_TOPIC &&
      event.amountEncoding === "transfer-value" && event.dataSlot == null && event.counterpartyEncoding == null &&
      event.filterTopic?.index === (direction === "mint" ? 1 : 2) && event.filterTopic.value.toLowerCase() === ZERO_ADDRESS_PADDED));
}
