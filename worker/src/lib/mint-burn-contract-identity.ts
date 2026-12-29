import type { AlchemyTopicFilter } from "./evm-log-identity";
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

/**
 * Topic filters for one event def's eth_getLogs call. Shared by the config scan and the
 * conservation admission CLI so both build identical production filters.
 */
export function eventDefTopicFilters(eventDef: { topicHash: string; filterTopic?: { index: number; value: string } }): AlchemyTopicFilter[] {
  const topics: AlchemyTopicFilter[] = [{ index: 0, value: eventDef.topicHash }];
  if (eventDef.filterTopic) {
    topics.push({ index: eventDef.filterTopic.index, value: eventDef.filterTopic.value });
  }
  return topics;
}
