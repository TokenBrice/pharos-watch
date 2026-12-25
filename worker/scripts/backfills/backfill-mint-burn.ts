import { mintBurnConfigKey } from "../../src/lib/mint-burn-contract-identity";
import { blockHashesForLogs, buildAlchemyUrl, resolveBlockTimestamps } from "../../src/lib/alchemy-logs";
import type { AlchemyLogEntry, AlchemyTopicFilter } from "../../src/lib/alchemy-logs";
import { createBudget, budgetExhausted, decodeUint256AtSlotOrNull } from "../../src/lib/evm-logs";
import { MINT_BURN_CONFIGS, type MintBurnContractConfig, type MintBurnEventDef } from "../../src/lib/mint-burn-contracts";
import type { MintBurnTxContext } from "../../src/lib/mint-burn-bridge-classifier";
import { errorResponse, jsonResponse } from "../../src/lib/api-response";
import { parseQueryParams } from "../../src/lib/api-params";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { assertActiveStablecoin } from "../../src/lib/frozen-guards";
import { classifyBridgeBurnRows } from "../../src/lib/mint-burn-pipeline/classification";
import { fetchMintBurnLogs, getMintBurnFinalizedHead, mintBurnAlchemyEndpoint } from "../../src/lib/mint-burn-pipeline/rpc";
import { loadMintBurnPriceContextBatch } from "../../src/lib/mint-burn-pipeline/context";
import { parseMintBurnLogs } from "../../src/lib/mint-burn-pipeline/parse";
import { DECODE_QUARANTINE_REASON, shouldQuarantineDecodeFailure } from "../../src/lib/mint-burn-pipeline/scan-policy";
import { mintBurnRetainedHourlyFloor } from "../../src/cron/mint-burn/repair-coverage";
import {
  persistMintBurnRows,
  recalcAffectedHours,
  collectAffectedHours,
} from "../../src/lib/mint-burn-pipeline/persistence";
import {
  ensureMintBurnSyncStateRows,
  readMintBurnSyncStateForConfig,
  readMintBurnSyncStateBatch,
  upsertMintBurnSyncState,
} from "../../src/lib/mint-burn-pipeline/sync-state";
import type { MintBurnAffectedHour, MintBurnRow } from "../../src/lib/mint-burn-pipeline/types";
import { resolveMintBurnFreshnessConfig } from "../../src/lib/mint-burn-health-config";
import { readAdminIntegerParam, readAdminStringParam, runAdminJob } from "../../src/lib/admin-job";

const ETHEREUM_CHUNK_SIZE = 50_000;

const BACKFILL_BUDGET_LIMIT = 900;
const DEFAULT_MAX_CHUNKS = 24;

type BackfillConfigResult =
  | { ok: true; config: MintBurnContractConfig; selectionMode: "explicit" | "auto"; autoSelectedReason: string | null }
  | { ok: false; response: Response };

async function resolveBackfillConfig(
  db: D1Database,
  chainHeads: Map<string, number>,
  requestedConfigKey: string | null,
): Promise<BackfillConfigResult> {
  if (requestedConfigKey) {
    const config = MINT_BURN_CONFIGS.find((entry) => mintBurnConfigKey(entry).toLowerCase() === requestedConfigKey);
    if (!config) {
      return { ok: false, response: errorResponse(404, "Unknown mint/burn configKey") };
    }
    if (config.chain.type !== "evm") {
      return { ok: false, response: errorResponse(400, `mint-burn-operator-chain-unsupported: ${config.chain.chainId}`) };
    }
    return {
      ok: true,
      config,
      selectionMode: "explicit",
      autoSelectedReason: null,
    };
  }

  const eligibleConfigs = MINT_BURN_CONFIGS.filter(
    (entry) => entry.chain.type === "evm" && entry.enabled !== false && ACTIVE_IDS.has(entry.stablecoinId),
  );
  if (eligibleConfigs.length === 0) {
    return { ok: false, response: errorResponse(400, "No eligible mint/burn configs are enabled") };
  }

  await ensureMintBurnSyncStateRows(db, eligibleConfigs);
  const syncStateByKey = await readMintBurnSyncStateBatch(db, eligibleConfigs);
  const majorSymbols = new Set(
    resolveMintBurnFreshnessConfig().majorSymbols.map((symbol) => symbol.trim().toUpperCase()),
  );

  const config = [...eligibleConfigs].sort((a, b) => {
    const aTier = a.tier === "extended" ? 1 : 0;
    const bTier = b.tier === "extended" ? 1 : 0;
    if (aTier !== bTier) return aTier - bTier;

    const aMajor = majorSymbols.has(a.symbol.toUpperCase()) ? 0 : 1;
    const bMajor = majorSymbols.has(b.symbol.toUpperCase()) ? 0 : 1;
    if (aMajor !== bMajor) return aMajor - bMajor;

    const aHead = chainHeads.get(a.chain.chainId) ?? (a.startBlock - 1);
    const bHead = chainHeads.get(b.chain.chainId) ?? (b.startBlock - 1);
    const aLag = Math.max(0, aHead - (syncStateByKey.get(mintBurnConfigKey(a)) ?? a.startBlock - 1));
    const bLag = Math.max(0, bHead - (syncStateByKey.get(mintBurnConfigKey(b)) ?? b.startBlock - 1));
    return bLag - aLag;
  })[0];
  if (!config) {
    return { ok: false, response: errorResponse(400, "No eligible mint/burn configs are enabled") };
  }

  return {
    ok: true,
    config,
    selectionMode: "auto",
    autoSelectedReason: "critical-first-most-behind",
  };
}

export interface BackfillMintBurnRouteContext {
  db: D1Database;
  url: URL;
  trustedAdmin?: boolean;
  request?: Request;
  alchemyApiKey?: string | null;
}

export async function handleBackfillMintBurn({
  db,
  url,
  request,
  alchemyApiKey = null,
}: BackfillMintBurnRouteContext): Promise<Response> {
  const executeBackfill = async (body: Record<string, unknown>): Promise<Response> => {
    const configKeyParam = readAdminStringParam(body, url.searchParams, "configKey")?.toLowerCase() ?? null;
    const explicitConfig = configKeyParam ? await resolveBackfillConfig(db, new Map(), configKeyParam) : null;
    if (explicitConfig && !explicitConfig.ok) return explicitConfig.response;
    if (!alchemyApiKey) {
      return errorResponse(500, "ALCHEMY_API_KEY is not configured");
    }

    const chunkMax = ETHEREUM_CHUNK_SIZE;
    const defaultChunkSize = chunkMax;
    const maxChunksLimit = 500;
    const numericParams = parseQueryParams(url.searchParams, {
      fromBlock: { type: "int", default: -1, min: -1, max: Number.MAX_SAFE_INTEGER },
      toBlock: { type: "int", default: -1, min: -1, max: Number.MAX_SAFE_INTEGER },
      chunkSize: { type: "int", default: defaultChunkSize, min: 1, max: chunkMax },
      maxChunks: { type: "int", default: DEFAULT_MAX_CHUNKS, min: 1, max: maxChunksLimit },
    });
    if (numericParams instanceof Response) {
      return numericParams;
    }
    const {
      fromBlock: parsedFromBlock,
      toBlock: parsedToBlock,
      chunkSize: parsedChunkSize,
      maxChunks: parsedMaxChunks,
    } = numericParams;

    const fromBlockParam = readAdminIntegerParam(body, url.searchParams, "fromBlock") ?? parsedFromBlock;
    const toBlockParam = readAdminIntegerParam(body, url.searchParams, "toBlock") ?? parsedToBlock;
    const chunkSizeParam = readAdminIntegerParam(body, url.searchParams, "chunkSize") ?? parsedChunkSize;
    // Re-clamp: readAdminIntegerParam only digit-checks, so a body-supplied
    // maxChunks bypasses the parseQueryParams max bound (see audit Q-234).
    const maxChunks = Math.max(
      1,
      Math.min(readAdminIntegerParam(body, url.searchParams, "maxChunks") ?? parsedMaxChunks, maxChunksLimit),
    );

    const budget = createBudget(BACKFILL_BUDGET_LIMIT);
    const chainHeads = new Map<string, number>();
    for (const chainId of [...new Set(MINT_BURN_CONFIGS.filter((config) => config.chain.type === "evm")
      .map((config) => config.chain.chainId))]) {
      const alchemyUrl = buildAlchemyUrl(chainId, alchemyApiKey);
      if (!alchemyUrl) {
        return errorResponse(400, `Alchemy URL is not configured for chain ${chainId}`);
      }
      const finalized = await getMintBurnFinalizedHead(chainId, [mintBurnAlchemyEndpoint(alchemyUrl)], budget);
      if (finalized == null) {
        return errorResponse(502, `finality-head-unavailable: ${chainId}`);
      }
      chainHeads.set(chainId, finalized.number);
    }

    const selectedConfig = explicitConfig ?? await resolveBackfillConfig(db, chainHeads, null);
    if (!selectedConfig.ok) return selectedConfig.response;

    const { config, selectionMode, autoSelectedReason } = selectedConfig;
    const inactiveRejection = assertActiveStablecoin(config.stablecoinId);
    if (inactiveRejection) return inactiveRejection;
    const alchemyUrl = buildAlchemyUrl(config.chain.chainId, alchemyApiKey);
    if (!alchemyUrl) {
      return errorResponse(400, `Alchemy URL is not configured for chain ${config.chain.chainId}`);
    }
    const chainHead = chainHeads.get(config.chain.chainId);
    if (chainHead == null) {
      return errorResponse(502, `Failed to fetch chain head for chain ${config.chain.chainId}`);
    }

    const currentLastBlock = await readMintBurnSyncStateForConfig(db, config);
    const nextUnscannedBlock = (currentLastBlock ?? config.startBlock - 1) + 1;
    const fromBlock = fromBlockParam >= 0 ? fromBlockParam : nextUnscannedBlock;
    const toBlock = toBlockParam >= 0 ? Math.min(toBlockParam, chainHead) : chainHead;
    if (toBlock < fromBlock) {
      return jsonResponse({
        configKey: mintBurnConfigKey(config),
        selectedSymbol: config.symbol,
        selectionMode,
        autoSelectedReason,
        fromBlock,
        toBlock,
        done: true,
        rowsParsed: 0,
        rowsInserted: 0,
        rowsIgnored: 0,
        rowsDropped: 0,
        effectiveBurns: 0,
        rowsDroppedDecode: 0,
        rowsQuarantinedDecode: 0,
        earliestDecodeFailureBlock: null,
        decodeQuarantines: [],
        bridgeBurns: 0,
        reviewBurns: 0,
        txContextShortfalls: 0,
        rowsReclassified: 0,
        reclassified: { flowTypeChanges: 0, burnTypeChanges: 0 },
        chunksProcessed: 0,
        budgetUsed: budget.count,
      });
    }

    const chunkSize = Math.max(1, Math.min(chunkSizeParam, chunkMax));
    const priceContext = await loadMintBurnPriceContextBatch(db, [config.stablecoinId]);
    const localTimestampCache = new Map<string, number>();

    let cursor = fromBlock;
    let chunksProcessed = 0;
    let rowsParsed = 0;
    let rowsInserted = 0;
    let rowsIgnored = 0;
    let rowsDropped = 0;
    let rowsDroppedDecode = 0;
    let rowsQuarantinedDecode = 0;
    let earliestDecodeFailureBlock: number | null = null;
    const decodeQuarantines: Array<{ blockNumber: number; transactionHash: string; logIndex: string;
      reason: typeof DECODE_QUARANTINE_REASON; attempts: number }> = [];
    let effectiveBurns = 0;
    let bridgeBurns = 0;
    let reviewBurns = 0;
    let txContextShortfalls = 0;
    let flowTypeChanges = 0;
    let burnTypeChanges = 0;
    let rowsReclassifiedUnique = 0;
    const txContextCache = new Map<string, MintBurnTxContext | null>();
    const affectedHours = new Map<string, MintBurnAffectedHour>();
    const jobRows: MintBurnRow[] = [];
    let scanStartTimestamp: number | null = null;
    let scanEndTimestamp: number | null = null;
    let incompleteRange = false;

    while (cursor <= toBlock && chunksProcessed < maxChunks && !budgetExhausted(budget)) {
      const scanTo = Math.min(cursor + chunkSize - 1, toBlock);

      const collectedLogs: Array<{ eventDef: MintBurnEventDef; logs: AlchemyLogEntry[] }> = [];
      const failedEventDefs: string[] = [];

      for (const eventDef of config.events) {
        if (budgetExhausted(budget)) {
          failedEventDefs.push(`${eventDef.signature}:${eventDef.direction}:budget`);
          continue;
        }

        const topics: AlchemyTopicFilter[] = [{ index: 0, value: eventDef.topicHash }];
        if (eventDef.filterTopic) {
          topics.push({ index: eventDef.filterTopic.index, value: eventDef.filterTopic.value });
        }

        const fetched = await fetchMintBurnLogs([mintBurnAlchemyEndpoint(alchemyUrl)], config.contractAddress, topics, cursor, scanTo, budget, undefined,
          { priorLogs: collectedLogs.flatMap(({ logs }) => logs) });
        if (!fetched || !fetched.complete || fetched.scannedToBlock < scanTo) {
          failedEventDefs.push(`${eventDef.signature}:${eventDef.direction}:fetch-failed`);
          continue;
        }

        if (fetched.logs.length > 0) {
          collectedLogs.push({ eventDef, logs: fetched.logs });
        }
      }

      if (failedEventDefs.length > 0) {
        return errorResponse(
          502,
          `Backfill failed for ${mintBurnConfigKey(config)} at ${cursor}-${scanTo}: ${failedEventDefs.join(", ")}`,
        );
      }

      const uniqueBlocks = [...new Set([cursor, scanTo,
        ...collectedLogs.flatMap(({ logs }) => logs.map((log) => parseInt(log.blockNumber, 16)))])];
      const blockTimestamps =
        uniqueBlocks.length > 0
          ? await resolveBlockTimestamps(alchemyUrl, uniqueBlocks, budget, {
              localCache: localTimestampCache,
              blockHashes: blockHashesForLogs(collectedLogs.flatMap(({ logs }) => logs)),
              persistentCache: { db, chainId: config.chain.chainId },
            })
          : new Map<number, number>();

      if (uniqueBlocks.some((block) => !Number.isSafeInteger(blockTimestamps.get(block))
        || (blockTimestamps.get(block) ?? 0) <= 0)) {
        return errorResponse(
          502,
          `Backfill failed for ${mintBurnConfigKey(config)} at ${cursor}-${scanTo}: missing block timestamps`,
        );
      }

      const allParsedRows: MintBurnRow[] = [];
      let chunkDecodeFailureBlock: number | null = null;

      for (const { eventDef, logs } of collectedLogs) {
        const parseableLogs: AlchemyLogEntry[] = [];
        for (const log of logs) {
          const slot = eventDef.amountEncoding === "nth-data-uint256" ? (eventDef.dataSlot ?? 0) : 0;
          if (decodeUint256AtSlotOrNull(log.data, slot, config.decimals) == null) {
            collectAffectedHours([{ stablecoin_id: config.stablecoinId, chain_id: config.chain.chainId,
              timestamp: blockTimestamps.get(parseInt(log.blockNumber, 16))! }], affectedHours);
            const retry = await shouldQuarantineDecodeFailure(db, mintBurnConfigKey(config), log, Math.floor(Date.now() / 1000),
              blockTimestamps.get(parseInt(log.blockNumber, 16)) ?? null);
            if (retry.quarantined) {
              chunkDecodeFailureBlock = Math.min(chunkDecodeFailureBlock ?? Infinity, parseInt(log.blockNumber, 16));
              earliestDecodeFailureBlock = Math.min(earliestDecodeFailureBlock ?? Infinity, chunkDecodeFailureBlock);
              rowsDropped++;
              rowsDroppedDecode++;
              rowsQuarantinedDecode++;
              decodeQuarantines.push({ blockNumber: parseInt(log.blockNumber, 16),
                transactionHash: log.transactionHash, logIndex: log.logIndex,
                reason: DECODE_QUARANTINE_REASON, attempts: retry.attempts });
              continue;
            }
          }
          parseableLogs.push(log);
        }
        const parsed = parseMintBurnLogs(config, eventDef, parseableLogs, blockTimestamps, priceContext);

        rowsDropped += parsed.dropped + parsed.droppedDecode;
        rowsDroppedDecode += parsed.droppedDecode;
        if (parsed.earliestDecodeFailureBlock != null) {
          chunkDecodeFailureBlock = Math.min(chunkDecodeFailureBlock ?? Infinity, parsed.earliestDecodeFailureBlock);
          earliestDecodeFailureBlock = Math.min(earliestDecodeFailureBlock ?? Infinity, parsed.earliestDecodeFailureBlock);
        }
        rowsParsed += parsed.rows.length;

        allParsedRows.push(...parsed.rows);
      }

      const burnCounts = await classifyBridgeBurnRows(
        allParsedRows,
        config,
        [mintBurnAlchemyEndpoint(alchemyUrl)],
        budget,
        txContextCache,
        undefined,
        { scannedLogs: collectedLogs.flatMap(({ logs }) => logs) },
      );
      const contextShortfalls = burnCounts.txContextShortfalls + (burnCounts.supplyProofContextShortfalls ?? 0);
      if (contextShortfalls > 0) {
        txContextShortfalls += contextShortfalls;
        return errorResponse(
          502,
          `Backfill failed for ${mintBurnConfigKey(config)} at ${cursor}-${scanTo}: ` +
            `${contextShortfalls} transaction context lookup(s) unavailable`,
        );
      }
      effectiveBurns += burnCounts.effectiveBurns;
      bridgeBurns += burnCounts.bridgeBurns;
      reviewBurns += burnCounts.reviewBurns;

      jobRows.push(...allParsedRows);
      collectAffectedHours(allParsedRows, affectedHours);

      chunksProcessed++;
      if (chunkDecodeFailureBlock != null) {
        incompleteRange = true;
        break;
      }
      scanStartTimestamp ??= blockTimestamps.get(cursor)!;
      scanEndTimestamp = blockTimestamps.get(scanTo)!;
      cursor = scanTo + 1;
    }

    const now = Math.floor(Date.now() / 1000);
    const retainedFloor = mintBurnRetainedHourlyFloor(now);
    // This operator selects one config, so a shared historical bucket cannot
    // establish every constituent in one invocation.
    const singleConfigBucket = MINT_BURN_CONFIGS.filter((entry) => entry.stablecoinId === config.stablecoinId
      && entry.chain.chainId === config.chain.chainId).length === 1;
    const rebuildHours = new Map<string, MintBurnAffectedHour>();
    const skippedHours: Array<MintBurnAffectedHour & { reason: string }> = [];
    for (const [key, hour] of affectedHours) {
      const retained = hour.hourTs >= retainedFloor && hour.hourTs + 3600 <= now;
      const scanned = singleConfigBucket && scanStartTimestamp != null && scanEndTimestamp != null
        && hour.hourTs > scanStartTimestamp && hour.hourTs + 3600 <= scanEndTimestamp;
      const reason = incompleteRange ? "scan-range-incomplete" : retained || scanned ? null
        : !singleConfigBucket ? "shared-bucket-configs-not-scanned" : "raw-hour-incomplete";
      if (reason) skippedHours.push({ ...hour, reason });
      else rebuildHours.set(key, hour);
    }
    // Persistence also queues automatic rebuilds. Refuse the whole write phase
    // when any hour is unsafe, rather than leaving destructive deferred debt.
    const scannedToBlock = cursor - 1;
    if (skippedHours.length > 0 || incompleteRange) {
      for (const hour of rebuildHours.values()) skippedHours.push({ ...hour, reason: "job-write-refused" });
      cursor = fromBlock;
    } else {
      const persisted = await persistMintBurnRows(db, jobRows, rebuildHours, { returnAffectedHours: false });
      rowsInserted = persisted.inserted;
      rowsIgnored = persisted.ignored;
      flowTypeChanges = persisted.flowTypeChanges;
      burnTypeChanges = persisted.burnTypeChanges;
      rowsReclassifiedUnique = persisted.rowsUpdated;
      await recalcAffectedHours(db, rebuildHours);
      if (cursor > fromBlock && fromBlock <= nextUnscannedBlock) {
        await upsertMintBurnSyncState(db, mintBurnConfigKey(config), cursor - 1, "monotonic-max");
      }
    }

    return jsonResponse({
      configKey: mintBurnConfigKey(config),
      selectedSymbol: config.symbol,
      selectionMode,
      autoSelectedReason,
      fromBlock,
      toBlock,
      chunkSize,
      maxChunks,
      chunksProcessed,
      done: cursor > toBlock,
      nextFromBlock: cursor <= toBlock ? cursor : null,
      rowsParsed,
      rowsInserted,
      rowsIgnored,
      rowsDropped,
      rowsDroppedDecode,
      rowsQuarantinedDecode,
      earliestDecodeFailureBlock,
      decodeQuarantines,
      incompleteRange,
      scannedToBlock,
      hoursRebuilt: skippedHours.length > 0 || incompleteRange ? 0 : rebuildHours.size,
      skippedHours,
      effectiveBurns,
      bridgeBurns,
      reviewBurns,
      txContextShortfalls,
      // Legacy scalar: unique rows that had any classification column rewritten.
      // Exact per-column counts live in `reclassified` below.
      rowsReclassified: rowsReclassifiedUnique,
      reclassified: { flowTypeChanges, burnTypeChanges },
      budgetUsed: budget.count,
      budgetLimit: budget.limit,
    });
  };

  return runAdminJob({ request, url, parseBody: true }, (context) => executeBackfill(context.body));
}
