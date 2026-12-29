import type { AlchemyLogEntry } from "../alchemy-logs";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { decodeAddress, decodeUint256AtSlotOrNull, readDataWord } from "../evm-logs";
import type { MintBurnContractConfig, MintBurnEventDef } from "../mint-burn-contracts";
import { requiresReviewedSupplyBurnProof } from "../mint-burn-conservation";
import { resolveEventTimePrice } from "../event-time-price";
import type { MintBurnPriceContext, MintBurnRow } from "./types";

const PARSE_PRICE_SOURCE_BY_EVIDENCE = {
  "supply-history": "supply-history-daily",
  "price-cache": "price-cache-event-window",
} as const;

export function parseMintBurnLogs(
  config: MintBurnContractConfig,
  eventDef: MintBurnEventDef,
  logs: AlchemyLogEntry[],
  blockTimestamps: Map<number, number>,
  priceContext: MintBurnPriceContext,
): {
  rows: MintBurnRow[];
  dropped: number;
  /** Decodable, positive logs without a usable event identity (block/log index). */
  droppedMalformed: number;
  droppedDecode: number;
  earliestDecodeFailureBlock: number | null;
} {
  const rows: MintBurnRow[] = [];
  const direction = eventDef.direction;
  const requiresSupplyProof = direction === "burn" && requiresReviewedSupplyBurnProof(config);
  let dropped = 0;
  let droppedMalformed = 0;
  let droppedDecode = 0;
  let earliestDecodeFailureBlock: number | null = null;
  const displayThresholdRaw = BigInt(config.dustThreshold) * 10n ** BigInt(config.decimals);

  for (const log of logs) {
    const slot = eventDef.amountEncoding === "nth-data-uint256" ? (eventDef.dataSlot ?? 0) : 0;
    const amount = decodeUint256AtSlotOrNull(log.data, slot, config.decimals);
    if (amount == null) {
      droppedDecode++;
      const blockNum = parseInt(log.blockNumber, 16);
      if (Number.isFinite(blockNum)) {
        earliestDecodeFailureBlock = earliestDecodeFailureBlock == null
          ? blockNum
          : Math.min(earliestDecodeFailureBlock, blockNum);
      }
      continue;
    }
    if (amount <= 0) {
      dropped++;
      continue;
    }

    const blockNum = parseInt(log.blockNumber, 16);
    const logIndex = parseInt(log.logIndex, 16);
    if (isNaN(blockNum) || isNaN(logIndex)) {
      dropped++;
      droppedMalformed++;
      continue;
    }
    const timestamp = blockTimestamps.get(blockNum) ?? 0;
    if (!timestamp) {
      dropped++;
      continue;
    }

    const id = `${config.chain.chainId}-${log.transactionHash}-${logIndex}`;
    let counterparty: string | null = null;
    if (eventDef.counterpartyEncoding) {
      const enc = eventDef.counterpartyEncoding;
      if (enc.source === "topic") {
        const word = log.topics[enc.index];
        counterparty = word ? decodeAddress(word) : null;
      } else {
        const word = readDataWord(log.data, enc.slot);
        counterparty = word ? decodeAddress(word) : null;
      }
    } else {
      const counterpartyTopic = direction === "mint" ? log.topics[2] : log.topics[1];
      counterparty = counterpartyTopic ? decodeAddress(counterpartyTopic) : null;
    }

    const eventPrice = resolveEventTimePrice(config.stablecoinId, timestamp, priceContext);
    const amountUsd = eventPrice ? amount * eventPrice.price : null;

    const rawAmount = BigInt(readDataWord(log.data, slot)!);
    rows.push({
      id,
      stablecoin_id: config.stablecoinId,
      symbol: config.symbol,
      chain_id: config.chain.chainId,
      direction,
      amount,
      amount_raw: rawAmount.toString(),
      below_display_threshold: rawAmount < displayThresholdRaw ? 1 : 0,
      amount_usd: amountUsd,
      price_used: eventPrice?.price ?? null,
      price_timestamp: eventPrice?.priceTimestamp ?? null,
      price_source: eventPrice ? PARSE_PRICE_SOURCE_BY_EVIDENCE[eventPrice.evidence] : null,
      burn_type: direction === "burn" ? (requiresSupplyProof ? "review_required" : "effective_burn") : null,
      burn_review_reason: requiresSupplyProof ? "unproven-supply-destruction" : null,
      flow_type: "standard",
      counterparty,
      tx_hash: log.transactionHash,
      block_number: blockNum,
      timestamp,
      explorer_tx_url: buildExplorerUrl({
        chainType: config.chain.type,
        explorerUrl: config.chain.explorerUrl,
        entityType: "tx",
        value: config.chain.type === "tron" ? log.transactionHash.replace(/^0x/, "") : log.transactionHash,
      }) ?? `${config.chain.explorerUrl}/tx/${log.transactionHash}`,
    });
  }

  return { rows, dropped, droppedMalformed, droppedDecode, earliestDecodeFailureBlock };
}
