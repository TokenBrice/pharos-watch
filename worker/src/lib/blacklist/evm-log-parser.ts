import { getBlacklistEventByTopic, type ContractEventConfig } from "../blacklist-contracts";
import { createLogAdmission, type EvmLogLike } from "../evm-log-identity";
import { logWorkerEventArgs } from "../structured-log";
import { BlacklistDecodeError, quarantineBlacklistDecodeFailure } from "./decode-quarantine";
import { decodeBlacklistEvmPayload } from "./evm-payload";
import type { BlacklistRunBudget } from "./run-budget";
import { buildBlacklistRow, type BlacklistRow } from "./shared";

type ParsedEvmLogs = {
  rows: BlacklistRow[];
  coverageCeiling: number | null;
  failures: { log: EvmLogLike; reason: BlacklistDecodeError["reason"] }[];
};

export function parseEvmLogsWithCoverage(
  config: ContractEventConfig,
  logs: EvmLogLike[],
  blockTimestamps?: Map<number, number>,
): ParsedEvmLogs {
  const admitted = createLogAdmission(config.contractAddress).admit(logs);
  if (admitted.invalid) {
    return { rows: [], coverageCeiling: -1, failures: [{ log: admitted.invalid, reason: "invalid-log-identity" }] };
  }
  return decodeEvmLogs(config, admitted.logs, blockTimestamps);
}

function decodeEvmLogs(
  config: ContractEventConfig, logs: EvmLogLike[], blockTimestamps?: Map<number, number>,
): ParsedEvmLogs {
  const rows: BlacklistRow[] = [];
  const failures: ParsedEvmLogs["failures"] = [];
  let droppedForTimestamp = 0;
  let coverageCeiling: number | null = null;
  for (const log of logs) {
    const topic0 = log.topics[0]?.toLowerCase();
    const eventDef = getBlacklistEventByTopic(config, topic0, log.topics);
    if (!eventDef) {
      const hasMissingOrMalformedIndexedFilter = topic0 != null && config.events.some((event) => {
        if (event.topicHash !== topic0 || !event.indexedTopicFilter) return false;
        const actual = log.topics[event.indexedTopicFilter.index];
        return typeof actual !== "string" || !/^0x[0-9a-f]{64}$/i.test(actual);
      });
      if (!hasMissingOrMalformedIndexedFilter) continue;
      failures.push({ log, reason: "invalid-log-identity" });
      const block = Number(log.blockNumber);
      const ceiling = Number.isSafeInteger(block) ? block - 1 : -1;
      coverageCeiling = coverageCeiling == null ? ceiling : Math.min(coverageCeiling, ceiling);
      continue;
    }
    try {
      const blockNumber = Number(log.blockNumber);
      const timestamp = blockTimestamps ? blockTimestamps.get(blockNumber) : Number(log.timeStamp);
      if (timestamp == null || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
        droppedForTimestamp++;
        coverageCeiling = Math.min(coverageCeiling ?? Infinity, blockNumber - 1);
        continue;
      }

      const payload = decodeBlacklistEvmPayload(eventDef, log, config.decimals);
      const txHash = log.transactionHash.toLowerCase();
      const id = `${config.chain.chainId}-${txHash}-0x${Number(log.logIndex).toString(16)}`;
      const addresses = Array.isArray(payload.address) ? payload.address : [payload.address];
      addresses.forEach((address, index) => {
        rows.push(buildBlacklistRow({
          id: Array.isArray(payload.address) ? `${id}-${index}` : id,
          stablecoin: config.stablecoin,
          chain: config.chain,
          eventType: payload.eventType,
          address,
          amount: payload.amount,
          txHash,
          blockNumber,
          timestamp,
          contractAddress: config.contractAddress,
          configKey: config.configKey,
          eventSignature: eventDef.signature,
          eventTopic0: log.topics[0] ?? null,
        }));
      });
    } catch (error) {
      if (!(error instanceof BlacklistDecodeError)) throw error;
      failures.push({ log, reason: error.reason });
      const block = Number(log.blockNumber);
      const ceiling = Number.isSafeInteger(block) ? block - 1 : -1;
      coverageCeiling = coverageCeiling == null ? ceiling : Math.min(coverageCeiling, ceiling);
    }
  }
  if (droppedForTimestamp > 0) {
    logWorkerEventArgs("handler", "warn",
      `[blacklist] parseEvmLogs for ${config.configKey}: dropped ${droppedForTimestamp} log(s) due to missing block/timestamp`,
    );
  }
  return { rows, coverageCeiling, failures };
}

export async function parseEvmLogsWithRetry(
  db: D1Database,
  config: ContractEventConfig,
  logs: EvmLogLike[],
  runBudget: BlacklistRunBudget,
  blockTimestamps?: Map<number, number>,
): Promise<ParsedEvmLogs> {
  const parsed = decodeEvmLogs(config, logs, blockTimestamps);
  if (parsed.failures.length === 0) return parsed;
  const quarantined = new Set<EvmLogLike>();
  for (const failure of parsed.failures) {
    const log = failure.log;
    if (await quarantineBlacklistDecodeFailure(db, config.configKey,
      `${log.blockNumber}:${log.transactionHash}:${log.logIndex}`, failure.reason, log,
      runBudget.deadlineMs, runBudget.windowWaitLimitMs)) {
      quarantined.add(log);
    }
  }
  return quarantined.size === 0 ? parsed
    : decodeEvmLogs(config, logs.filter((log) => !quarantined.has(log)), blockTimestamps);
}
