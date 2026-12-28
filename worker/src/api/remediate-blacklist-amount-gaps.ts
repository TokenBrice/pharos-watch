import { BLACKLIST_STABLECOINS, type BlacklistStablecoin } from "@shared/types/blacklist";
import { runTrustedAdminMutation } from "../lib/route-wrappers";
import { errorResponse, jsonResponse } from "../lib/api-response";
import {
  parseBooleanInput,
  parseQueryParams,
  readBodyOrQueryParam,
  readBodyOrQueryStringParam,
} from "../lib/api-params";
import { parseOptionalRequestJsonObject } from "../lib/api-json-body";
import { executeAtomicBatch, buildInClause } from "../lib/db";
import { D1_BATCH_SIZE } from "../lib/constants";
import {
  CONTRACT_CONFIGS,
  getBlacklistConfigByContract,
  getBlacklistConfigByKey,
  getBlacklistConfigsForSymbolAndChain,
  type ContractEventConfig,
} from "../lib/blacklist-contracts";
import { createBudget, createRateLimiter } from "../lib/evm-logs";
import { recoverBlacklistAmountForRow } from "../lib/blacklist/amount-recovery";
import { CELO_L2_FIRST_BLOCK } from "../lib/blacklist/shared";
import {
  buildBlacklistAmountAttemptUpdate, buildRecoveredBlacklistAmountPersistence,
  type BlacklistAmountSelectedState,
} from "../lib/blacklist/amount-persistence";
import { buildBlacklistAmountRepairQueueUpdate } from "../lib/blacklist/amount-repair-queue";
import {
  blacklistRuntimeBudgetReached,
  blacklistSubrequestBudgetReached,
  type BlacklistRunBudget,
} from "../lib/blacklist/run-budget";
import { invalidateBlacklistDerivedCaches } from "../lib/blacklist-cache-invalidation";
import { DWELLIR_ONLY_REGISTRY_CHAINS, getChainRpc, logScanRpcEndpoints, type ChainRpcConfig } from "../lib/chain-registry";

const VALID_STABLECOINS = new Set<BlacklistStablecoin>(BLACKLIST_STABLECOINS);
const RECOVERABLE_GAP_STATUSES = ["recoverable_pending", "provider_failed", "ambiguous"] as const;
const RUNTIME_BUDGET_MS = 8 * 60_000;

type GapRow = BlacklistAmountSelectedState & {
  id: string;
  stablecoin: string;
  chain_id: string;
  event_type: string;
  address: string;
  tx_hash: string;
  block_number: number;
  timestamp: number;
  amount_status: string;
  amount_attempt_count: number | null;
  amount_last_attempted_at: number | null;
  contract_address: string | null;
  config_key: string | null;
};

type ResolvedCandidate =
  | { row: GapRow; kind: "resolved"; config: ContractEventConfig }
  | { row: GapRow; kind: "missing_config" | "ambiguous_config" };

const GAP_COLUMNS = `id, stablecoin, chain_id, event_type, address, tx_hash, block_number, timestamp, amount_status,
                amount_attempt_count, amount_last_attempted_at, contract_address, config_key,
                amount_last_error_class,
                amount_native, amount_usd_at_event, amount_source, provenance_source, provenance_observed_at`;
// Destroy receipts and pre-L2 Celo transfer logs both require the scheduled explorer lane.
const SUPPORTED_GAP_SQL = `event_type != 'destroy' AND (chain_id != 'celo' OR block_number >= ${CELO_L2_FIRST_BLOCK})
  AND chain_id NOT IN (SELECT value FROM json_each(?))`;

function lacksLogScanRpc(chainId: string, chainRpcs?: Map<string, ChainRpcConfig>): boolean {
  return chainRpcs != null && logScanRpcEndpoints(getChainRpc(chainRpcs, chainId)).length === 0;
}

function resolveCandidate(row: GapRow): ResolvedCandidate {
  const stablecoin = row.stablecoin.toUpperCase() as BlacklistStablecoin;
  if (!VALID_STABLECOINS.has(stablecoin)) {
    return { row, kind: "missing_config" };
  }

  const config = row.config_key
    ? getBlacklistConfigByKey(row.config_key)
    : row.contract_address
      ? getBlacklistConfigByContract(row.chain_id, row.contract_address)
      : (() => {
          const matches = getBlacklistConfigsForSymbolAndChain(stablecoin, row.chain_id);
          return matches.length === 1 ? matches[0] : undefined;
        })();
  if (config) return { row, kind: "resolved", config };

  const matches = getBlacklistConfigsForSymbolAndChain(stablecoin, row.chain_id);
  return { row, kind: matches.length > 1 ? "ambiguous_config" : "missing_config" };
}

export interface RemediateBlacklistAmountGapsRouteContext {
  db: D1Database;
  url: URL;
  request?: Request;
  chainRpcs?: Map<string, ChainRpcConfig>;
}

export async function handleRemediateBlacklistAmountGapsTrusted({
  db,
  url,
  request,
  chainRpcs,
}: RemediateBlacklistAmountGapsRouteContext): Promise<Response> {
  return runTrustedAdminMutation(async () => {
    const body = await parseOptionalRequestJsonObject(request);
    if (body instanceof Response) return body;
    const dryRun = parseBooleanInput(readBodyOrQueryParam(body, url.searchParams, "dryRun"), true);
    const onlyMissingProvenance = parseBooleanInput(
      readBodyOrQueryParam(body, url.searchParams, "onlyMissingProvenance"),
      false,
    );

    const numericParams = parseQueryParams(url.searchParams, {
      limit: { type: "int", default: 25, min: 1, max: 200 },
      maxAttempts: { type: "int", default: 25, min: 0, max: 10_000 },
    });
    if (numericParams instanceof Response) return numericParams;
    const { limit: limitParam, maxAttempts: maxAttemptsParam } = numericParams;
    const limit = typeof body.limit === "number" ? Math.trunc(body.limit) : limitParam;
    if (!Number.isFinite(limit) || limit < 1 || limit > 200) {
      return errorResponse(400, "Invalid limit parameter");
    }

    // Dry-run only inspects, so it keeps the full 200 survey window. Write mode commits one
    // atomic batch (see below), so its candidate set must fit inside D1_BATCH_SIZE.
    if (!dryRun && limit > D1_BATCH_SIZE) {
      return errorResponse(
        400,
        `Write-mode limit must not exceed ${D1_BATCH_SIZE} so updates commit in one atomic batch (requested ${limit})`,
      );
    }

    // Clamp the body override to the same 0..10000 bounds the query path enforces
    // so a negative/out-of-range body value cannot disable the attempt-count filter.
    const maxAttempts =
      typeof body.maxAttempts === "number" && Number.isFinite(body.maxAttempts)
        ? Math.min(10_000, Math.max(0, Math.trunc(body.maxAttempts)))
        : maxAttemptsParam;

    const chainId = readBodyOrQueryStringParam(body, url.searchParams, "chainId")?.toLowerCase() ?? null;
    const stablecoinInput = readBodyOrQueryStringParam(body, url.searchParams, "stablecoin")?.toUpperCase() ?? null;
    if (stablecoinInput && !VALID_STABLECOINS.has(stablecoinInput as BlacklistStablecoin)) {
      return errorResponse(400, "Invalid stablecoin parameter");
    }
    if (chainId === "tron") {
      return errorResponse(400, "Tron event amounts require confirmed transfer replay, not EVM historical-balance remediation");
    }
    if (chainId && DWELLIR_ONLY_REGISTRY_CHAINS.has(chainId) && lacksLogScanRpc(chainId, chainRpcs)) {
      return errorResponse(
        400,
        `chainId=${chainId} relies on scheduled-only Dwellir RPC. Leave these gaps to scheduled sync-blacklist repair.`,
      );
    }

    // Match the scheduled EVM repair lane: Tron has its own receipt/ledger
    // completeness proof and must not lose that evidence to provider_unsupported.
    const conditions = [
      `amount_status IN (${RECOVERABLE_GAP_STATUSES.map(() => "?").join(", ")})`,
      "chain_id != 'tron'",
      "suppression_reason IS NULL",
    ];
    const binds: Array<string | number> = [...RECOVERABLE_GAP_STATUSES];
    if (onlyMissingProvenance) {
      conditions.push("(contract_address IS NULL OR config_key IS NULL)");
    }
    if (chainId) {
      conditions.push("chain_id = ?");
      binds.push(chainId);
    }
    if (stablecoinInput) {
      conditions.push("stablecoin = ?");
      binds.push(stablecoinInput);
    }
    if (maxAttempts > 0) {
      conditions.push("COALESCE(amount_attempt_count, 0) <= ?");
      binds.push(maxAttempts);
    }

    // Exclude rows this route cannot prove before the limit so they never crowd out actionable gaps.
    const where = conditions.join(" AND ");
    const unsupportedChains = JSON.stringify([...new Set(CONTRACT_CONFIGS.map((config) => config.chain.chainId))]
      .filter((id) => lacksLogScanRpc(id, chainRpcs)));
    const rows = await db
      .prepare(
        `SELECT ${GAP_COLUMNS}
         FROM blacklist_events
         WHERE ${where} AND ${SUPPORTED_GAP_SQL}
         ORDER BY timestamp ASC, id ASC
         LIMIT ?`,
      )
      .bind(...binds, unsupportedChains, limit + 1)
      .all<GapRow>();
    const skipped = await db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE event_type = 'destroy') AS unsupported,
                COUNT(*) FILTER (WHERE event_type != 'destroy') AS unsupported_rpc
         FROM blacklist_events
         WHERE ${where} AND NOT (${SUPPORTED_GAP_SQL})`,
      )
      .bind(...binds, unsupportedChains)
      .first<{ unsupported: number; unsupported_rpc: number }>();

    const selectedRows = rows.results ?? [];
    const truncated = selectedRows.length > limit;
    const candidates = selectedRows.slice(0, limit).map(resolveCandidate);
    const resolutionCounts = candidates.reduce<Record<ResolvedCandidate["kind"] | "unsupported" | "unsupported_rpc", number>>(
      (acc, candidate) => {
        acc[candidate.kind]++;
        return acc;
      },
      { resolved: 0, missing_config: 0, ambiguous_config: 0,
        unsupported: skipped?.unsupported ?? 0, unsupported_rpc: skipped?.unsupported_rpc ?? 0 },
    );

    if (dryRun) {
      const sampleRoom = 10 - candidates.length;
      const skippedSample = sampleRoom > 0 && resolutionCounts.unsupported + resolutionCounts.unsupported_rpc > 0
        ? (await db
          .prepare(
            `SELECT ${GAP_COLUMNS}
             FROM blacklist_events
             WHERE ${where} AND NOT (${SUPPORTED_GAP_SQL})
             ORDER BY timestamp ASC, id ASC
             LIMIT ?`,
          )
          .bind(...binds, unsupportedChains, sampleRoom)
          .all<GapRow>()).results.map((row) => ({
            ...resolveCandidate(row),
            kind: row.event_type === "destroy" ? "unsupported" as const : "unsupported_rpc" as const,
          }))
        : [];
      return jsonResponse({
        ok: true,
        dryRun: true,
        filters: {
          chainId,
          stablecoin: stablecoinInput,
          onlyMissingProvenance,
          maxAttempts,
          limit,
        },
        candidateCount: candidates.length,
        resolutionCounts,
        truncated,
        budgetExhausted: false,
        skippedDueBudget: 0,
        budgetUsed: 0,
        budgetLimit: 900,
        sample: [...candidates.slice(0, 10), ...skippedSample].map((candidate) => ({
          id: candidate.row.id,
          chainId: candidate.row.chain_id,
          stablecoin: candidate.row.stablecoin,
          eventType: candidate.row.event_type,
          timestamp: candidate.row.timestamp,
          attemptCount: candidate.row.amount_attempt_count ?? 0,
          resolution: candidate.kind,
          configKey: "config" in candidate ? candidate.config.configKey : null,
        })),
      });
    }

    const budget = createBudget(900);
    const limiter = createRateLimiter(4);
    const runBudget = {
      subrequestBudget: budget,
      deadlineMs: Date.now() + RUNTIME_BUDGET_MS,
      minimumConfigWindowMs: 0,
    } satisfies BlacklistRunBudget;
    const updates: D1PreparedStatement[] = [];
    const outcomes: Array<"resolved" | "providerFailed" | "configMissing" | "configAmbiguous" | null> = [];
    const zeroAmounts: boolean[] = [];
    // Event id per statement, so a CAS no-op can be checked against the committed state.
    const statementEventIds: Array<string | null> = [];
    const attemptAt = Math.floor(Date.now() / 1000);
    let resolved = 0;
    let resolvedZero = 0;
    let providerFailed = 0;
    let configMissing = 0;
    let configAmbiguous = 0;
    let budgetExhausted = false;
    let skippedDueBudget = 0;

    for (let index = 0; index < candidates.length; index++) {
      if (blacklistRuntimeBudgetReached(runBudget) || blacklistSubrequestBudgetReached(runBudget)
        || updates.length + 2 > D1_BATCH_SIZE) {
        budgetExhausted = true;
        skippedDueBudget = candidates.length - index;
        break;
      }

      const candidate = candidates[index]!;
      if (candidate.kind !== "resolved") {
        const errorClass = candidate.kind === "ambiguous_config" ? "ambiguous_config" : "config_missing";
        outcomes.push(candidate.kind === "ambiguous_config" ? "configAmbiguous" : "configMissing");
        zeroAmounts.push(false);
        statementEventIds.push(candidate.row.id);
        updates.push(
          buildBlacklistAmountAttemptUpdate(db, {
            eventId: candidate.row.id,
            attemptedAt: attemptAt,
            errorClass,
            lastProvider: "none",
          }, { selectedState: candidate.row }),
        );
        continue;
      }

      const { row, config } = candidate;
      const recovery = await recoverBlacklistAmountForRow(row, config, {
        etherscanApiKey: null,
        etherscanLimiter: limiter,
        runBudget,
        chainRpcs,
      });
      if (recovery.lastErrorClass === "runtime_budget" || recovery.lastErrorClass === "budget_exhausted") {
        budgetExhausted = true;
        skippedDueBudget = candidates.length - index;
        break;
      }

      if (recovery.amount == null) {
        outcomes.push("providerFailed");
        zeroAmounts.push(false);
        statementEventIds.push(row.id);
        updates.push(
          buildBlacklistAmountAttemptUpdate(db, {
            eventId: row.id,
            attemptedAt: attemptAt,
            errorClass: recovery.lastErrorClass ?? "provider_null",
            lastProvider: recovery.lastProvider,
            amountStatus: recovery.amountStatus,
          }, { selectedState: row }),
        );
        if (recovery.amountStatus === "permanently_unavailable") {
          updates.push(buildBlacklistAmountRepairQueueUpdate(db, {
            eventId: row.id, outcome: "unrecoverable", attemptedAt: attemptAt,
            priorAttempts: 0, errorClass: recovery.lastErrorClass, requireChangedEvent: true,
          }));
          outcomes.push(null);
          zeroAmounts.push(false);
          statementEventIds.push(null);
        }
        continue;
      }

      outcomes.push("resolved");
      zeroAmounts.push(recovery.amount === 0);
      statementEventIds.push(row.id);
      updates.push(
        buildRecoveredBlacklistAmountPersistence(db, {
          eventId: row.id,
          eventType: row.event_type,
          config,
          amount: recovery.amount,
          amountUsd: recovery.amountUsd,
          amountSource: recovery.amountSource,
          amountStatus: "resolved",
          attemptedAt: attemptAt,
          lastErrorClass: recovery.lastErrorClass,
          lastProvider: recovery.lastProvider,
        }, { selectedState: row }).statement,
      );
    }

    if (updates.length > 0) {
      // One atomic batch, never chunked. This route is wrapped by
      // makeIdempotentAdminRoute (worker/src/routes/admin-routes.ts:87), which persists
      // EXECUTION_UNKNOWN when the handler throws mid-flight and answers same-key retries
      // from that record. A chunked write that failed after an earlier chunk committed
      // would therefore strand partial status/attempt mutations behind stale derived
      // caches, with no retry path to finish the job. Write-mode candidates are capped at
      // D1_BATCH_SIZE above and the per-candidate statement guard keep this one transaction.
      const results = await executeAtomicBatch(db, updates, { returnResults: true });
      // A retry after an ambiguous commit replays the same CAS-fenced statements against
      // the committed state, so every row reports 0 changes. Recheck those rows against
      // the attempt clock this run used: a prior ambiguous attempt that landed leaves it
      // set, while a concurrent writer's CAS conflict leaves a different clock.
      const replayCandidates = results
        .map((result, index) => (Number(result.meta?.changes ?? 0) === 0 && outcomes[index] != null ? index : -1))
        .filter((index) => index >= 0);
      let landedByReplay = new Set<number>();
      if (replayCandidates.length > 0) {
        const eventIds = [
          ...new Set(replayCandidates
            .map((index) => statementEventIds[index])
            .filter((id): id is string => id != null)),
        ];
        if (eventIds.length > 0) {
          const clause = buildInClause(eventIds);
          const committed = await db
            .prepare(
              `SELECT id FROM blacklist_events WHERE amount_last_attempted_at = ? AND id IN (${clause.sql})`,
            )
            .bind(attemptAt, ...clause.binds)
            .all<{ id: string }>();
          const committedIds = new Set((committed.results ?? []).map((row) => row.id));
          landedByReplay = new Set(
            replayCandidates.filter((index) => committedIds.has(statementEventIds[index]!)),
          );
        }
      }
      for (const [index, result] of results.entries()) {
        if (Number(result.meta?.changes ?? 0) === 0 && !landedByReplay.has(index)) continue;
        switch (outcomes[index]) {
          case "resolved": resolved++; if (zeroAmounts[index]) resolvedZero++; break;
          case "providerFailed": providerFailed++; break;
          case "configMissing": configMissing++; break;
          case "configAmbiguous": configAmbiguous++; break;
        }
      }
    }
    // Counters include rows whose CAS-guarded write landed under an ambiguous retry,
    // so a remediation invalidates the derived summary/gap-metric rows even when the
    // replay itself reported 0 changes.
    const cacheInvalidation = resolved + providerFailed + configMissing + configAmbiguous > 0
      ? await invalidateBlacklistDerivedCaches(db)
      : { attempted: 0, deleted: 0, failed: 0 };

    return jsonResponse({
      ok: true,
      dryRun: false,
      filters: {
        chainId,
        stablecoin: stablecoinInput,
        onlyMissingProvenance,
        maxAttempts,
        limit,
      },
      candidateCount: candidates.length,
      resolutionCounts,
      truncated,
      budgetExhausted,
      skippedDueBudget,
      applied: {
        resolved,
        resolvedZero,
        providerFailed,
        configMissing,
        configAmbiguous,
        skippedUnsupported: resolutionCounts.unsupported,
        skippedUnsupportedRpc: resolutionCounts.unsupported_rpc,
        budgetUsed: budget.count,
        budgetLimit: budget.limit,
      },
      cacheInvalidation,
    });
  });
}
