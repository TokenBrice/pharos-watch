import { logWorkerEvent } from "./structured-log";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "./abort";
import {
  D1_HEAVY_STATEMENT_IDLE_RATIO, D1_RESOURCE_WINDOW_MS, d1RetryDisposition, isD1ResourceWindowError, runWithOverloadRetry,
  type OverloadRetryOptions,
} from "./d1-overload-retry";
import { runBoundedPrune, runBoundedPruneGroup, UnknownPruneOutcomeError } from "./bounded-prune";
import { toErrorMessage } from "@shared/lib/error-utils";
import { retentionDeleteStatement, type WindowedRetentionPolicy } from "@shared/lib/retention-policy";

export interface CappedDeleteResult {
  pruned: number;
  cappedAtLimit: boolean;
}

// D1's change count can include triggers and cascades. RETURNING emits one
// constant per direct mutation, so those extra writes never spend the row budget.
function directChanges(result: D1Result): number | undefined {
  const total = result?.meta?.changes;
  if (!result?.success || !Number.isSafeInteger(total) || !Array.isArray(result.results)) return undefined;
  const count = result.results.length;
  return total >= count && (count > 0 || total === 0) ? count : undefined;
}

/**
 * Runs one capped `DELETE` repeatedly until a batch comes back short (nothing
 * left to prune) or the run budget is exhausted.
 *
 * `bindsForLimit` receives the batch limit and returns the full bind list, so
 * every call site keeps its own cutoff/bind order without this helper knowing
 * the statement shape. `batchLimit` (D1's 30-second per-statement budget) and
 * `runLimit` (the per-run row budget) stay call-site arguments because only the
 * caller knows how expensive its table is.
 */
export async function deleteCapped(
  db: D1Database,
  sql: string,
  bindsForLimit: (limit: number) => unknown[],
  batchLimit: number,
  runLimit: number,
  signal?: AbortSignal,
  retry?: OverloadRetryOptions,
): Promise<CappedDeleteResult> {
  const result = await runBoundedPrune({
    batchLimit,
    runLimit,
    signal,
    retry,
    deleteBatch: async (limit) => directChanges(await db.prepare(`${sql} RETURNING 1`).bind(...bindsForLimit(limit)).run()),
  });
  return { pruned: result.deleted, cappedAtLimit: result.truncated };
}

/** Every retention envelope publishes the same bounded failure text. */
const PRUNE_ERROR_TEXT_LIMIT = 500;

/** One retention entry; its ordered windows share the batch size and run budget. */
export interface CappedPruneStatement {
  key?: string;
  sql: string;
  bindsForLimit: (limit: number) => unknown[];
  batchLimit: number;
  runLimit: number;
  windows?: readonly (Pick<CappedPruneStatement, "sql" | "bindsForLimit"> & { window: string })[];
}

type GenerationPruneStatement = Pick<CappedPruneStatement, "sql" | "bindsForLimit"> & {
  generationLimit: number;
};

// The SQL LIMIT selects whole generations. Count distinct IDs against that
// budget, but report every deleted child row to the caller.
async function deleteGenerationBatch(
  db: D1Database,
  statement: GenerationPruneStatement,
  signal?: AbortSignal,
  retry?: OverloadRetryOptions,
): Promise<CappedDeleteResult> {
  let pruned = 0;
  const pass = await runBoundedPrune({
    batchLimit: statement.generationLimit,
    runLimit: statement.generationLimit,
    signal,
    retry,
    deleteBatch: async (limit) => {
      const result = await db.prepare(`${statement.sql} RETURNING generation_id`)
        .bind(...statement.bindsForLimit(limit)).run<{ generation_id: string }>();
      const rows = directChanges(result);
      if (rows == null) return undefined;
      const generations = new Set<string>();
      for (const row of result.results) {
        if (typeof row?.generation_id !== "string" || !row.generation_id) return undefined;
        generations.add(row.generation_id);
      }
      pruned = rows;
      return generations.size;
    },
  });
  return { pruned, cappedAtLimit: pass.truncated };
}

export class RetentionGroupError extends Error {
  constructor(
    readonly failedRetentionGroup: { key: string; window?: string }[],
    override readonly cause: unknown,
    readonly completedResults: Record<string, CappedDeleteResult> = {},
    /** Policies not started because the run's soft deadline passed; not failures. */
    readonly deferredKeys: readonly string[] = [],
  ) {
    super(`Retention group ${failedRetentionGroup.map(({ key, window }) => window ? `${key} [${window}]` : key).join(", ")}: ${toErrorMessage(cause)}`);
  }
}

/** Up to five independent statements share one binding call per drain round. */
const RETENTION_STATEMENTS_PER_BATCH = 5;

export async function deleteCappedGroup(
  db: D1Database,
  statements: readonly CappedPruneStatement[],
  signal?: AbortSignal,
): Promise<CappedDeleteResult[]> {
  const results: CappedDeleteResult[] = [];
  for (let offset = 0; offset < statements.length; offset += RETENTION_STATEMENTS_PER_BATCH) {
    const group = statements.slice(offset, offset + RETENTION_STATEMENTS_PER_BATCH);
    const startedAtMs = Date.now();
    const completed = group.map((statement, index) => ({
      key: (statement.key ?? String(offset + index)).slice(0, 100),
      pruned: 0 as number | null,
      rowsRead: 0 as number | null,
      rowsWritten: 0 as number | null,
      d1DurationMs: 0 as number | null,
    }));
    let completedRounds = 0;
    let batchOutcomeUnknown = false;
    let status = "ok";
    let error: string | null = null;
    let failedRetentionGroup: { key: string; window?: string }[] = completed.map(({ key }) => ({ key }));
    try {
      const passes = group.map(() => ({ pruned: 0, cappedAtLimit: false }));
      const windowCount = Math.max(1, ...group.map((statement) => statement.windows?.length ?? 1));
      for (let windowIndex = 0; windowIndex < windowCount; windowIndex += 1) {
        const current = group.map((statement) => statement.windows
          ? statement.windows[windowIndex] : windowIndex === 0 ? statement : undefined);
        const windowPasses = await runBoundedPruneGroup(
          group.map((statement, index) => ({
            batchLimit: statement.batchLimit,
            runLimit: current[index] ? Math.max(0, statement.runLimit - passes[index].pruned) : 0,
          })),
          async (batches) => {
            failedRetentionGroup = batches.map(({ index }) => ({
              key: completed[index].key,
              ...(group[index].windows ? { window: group[index].windows![windowIndex].window.slice(0, 100) } : {}),
            }));
            const roundStartedAtMs = Date.now();
            const round = await db.batch(batches.map(({ index, limit }) => {
              const statement = current[index]!;
              return db.prepare(`${statement.sql} RETURNING 1`).bind(...statement.bindsForLimit(limit));
            })).catch((caught: unknown) => {
              batchOutcomeUnknown = d1RetryDisposition(caught) !== "rejected";
              throw caught;
            });
            if (round.length !== batches.length) {
              batchOutcomeUnknown = true;
              throw new Error("Retention batch result count mismatch");
            }
            completedRounds += 1;
            const counts = round.map(directChanges);
            for (let index = 0; index < batches.length; index += 1) {
              const work = completed[batches[index].index];
              const meta = round[index]?.meta;
              const add = (total: number | null, value: number | undefined) =>
                total !== null && typeof value === "number" && Number.isFinite(value) ? total + value : null;
              work.pruned = add(work.pruned, counts[index]);
              work.rowsRead = add(work.rowsRead, meta?.rows_read);
              work.rowsWritten = add(work.rowsWritten, meta?.rows_written);
              work.d1DurationMs = add(work.d1DurationMs, meta?.duration);
            }
            // Yield D1's rolling resource budget after each acknowledged round; a
            // failed attempt goes straight to the overload retry's own backoff.
            await sleepWithSignal(Math.max(0, Date.now() - roundStartedAtMs) * D1_HEAVY_STATEMENT_IDLE_RATIO, signal);
            return counts;
          },
          signal,
        );
        for (let index = 0; index < group.length; index += 1) {
          if (!current[index]) continue;
          passes[index].pruned += windowPasses[index].deleted;
          passes[index].cappedAtLimit ||= windowPasses[index].truncated;
        }
      }
      results.push(...passes);
    } catch (caught) {
      batchOutcomeUnknown ||= caught instanceof UnknownPruneOutcomeError;
      status = signal?.aborted || (typeof caught === "object" && caught !== null && "name" in caught && caught.name === "AbortError")
        ? "aborted" : "error";
      error = toErrorMessage(caught).slice(0, PRUNE_ERROR_TEXT_LIMIT);
      if (status === "aborted") throw caught;
      throw new RetentionGroupError(failedRetentionGroup, caught);
    } finally {
      // Only acknowledged rounds are costs/counts; a failed binding can have an unknown outcome.
      logWorkerEvent({
        scope: "lib",
        level: status === "ok" ? "info" : "error",
        event: "retention-group",
        message: "Retention group finished",
        status,
        metadata: {
          completed, completedRounds, batchOutcomeUnknown, error,
          ...(status === "ok" ? {} : { failedRetentionGroup }),
          durationMs: Math.max(0, Date.now() - startedAtMs),
        },
      });
    }
  }
  return results;
}

/**
 * Declaration order, optionally rotated so a soft deadline cannot defer the same
 * tail every run. A budget group rotates as one unit, so its members stay
 * contiguous and keep their declared priority over the shared ceiling.
 */
function retentionPolicyOrder<Key extends string>(policies: Record<Key, WindowedRetentionPolicy>, rotation?: number): Key[] {
  const keys = Object.keys(policies) as Key[];
  if (rotation == null || keys.length === 0) return keys;
  const units: Key[][] = [];
  const groupUnits = new Map<string, Key[]>();
  for (const key of keys) {
    const group = policies[key].budgetGroup;
    const unit = group ? groupUnits.get(group) : undefined;
    if (unit) unit.push(key);
    else {
      units.push([key]);
      if (group) groupUnits.set(group, units[units.length - 1]!);
    }
  }
  const start = ((Math.trunc(rotation) % units.length) + units.length) % units.length;
  return [...units.slice(start), ...units.slice(0, start)].flat();
}

/** Drain policies serially; isolate failures while preserving shared-budget priority. */
export async function runRetentionPolicies<Key extends string>(
  db: D1Database,
  policies: Record<Key, WindowedRetentionPolicy>,
  nowSec: number,
  signal?: AbortSignal,
  /** `rotation` opts into a rotated start unit, e.g. the UTC day index. */
  options: { deadlineMs?: number; rotation?: number } = {},
): Promise<Record<Key, CappedDeleteResult>> {
  const results = {} as Record<Key, CappedDeleteResult>;
  const used = new Map<string, number>();
  const failures: RetentionGroupError[] = [];
  const failedBudgets = new Set<string>();
  const deferredKeys: Key[] = [];
  for (const key of retentionPolicyOrder(policies, options.rotation)) {
    throwIfAborted(signal);
    // Past the soft deadline, leave the remaining backlog to the next run.
    if (options.deadlineMs != null && Date.now() >= options.deadlineMs) {
      deferredKeys.push(key);
      continue;
    }
    const policy = policies[key];
    const budget = policy.budgetGroup;
    if (budget && failedBudgets.has(budget)) {
      failures.push(new RetentionGroupError([{ key }], new Error("Shared retention budget has an unconfirmed outcome")));
      continue;
    }
    try {
      const statement = retentionDeleteStatement(policy, nowSec);
      if (budget) statement.runLimit = Math.max(0, policy.runLimit - (used.get(budget) ?? 0));
      const [pass] = await deleteCappedGroup(db, [{
        ...statement, key,
        windows: policy.windows?.map((window) => ({
          ...retentionDeleteStatement(policy, nowSec, window), window: window.predicate,
        })),
      }], signal);
      results[key] = pass;
      if (budget) used.set(budget, (used.get(budget) ?? 0) + pass.pruned);
    } catch (caught) {
      if (signal?.aborted || (typeof caught === "object" && caught !== null && "name" in caught && caught.name === "AbortError")) throw caught;
      const failure = caught instanceof RetentionGroupError ? caught : new RetentionGroupError([{ key }], caught);
      failures.push(failure);
      if (budget) failedBudgets.add(budget);
      // An exhausted window must expire before admitting an independent policy.
      if (isD1ResourceWindowError(failure.cause)) {
        await sleepWithSignal(D1_RESOURCE_WINDOW_MS, signal);
      }
    }
  }
  if (failures.length > 0 || deferredKeys.length > 0) {
    throw new RetentionGroupError(
      [...failures.flatMap((failure) => failure.failedRetentionGroup), ...deferredKeys.map((key) => ({ key }))],
      failures[0]?.cause ?? new Error("Retention run soft deadline reached"), results, deferredKeys,
    );
  }
  return results;
}

/** A read issued after the statements, reporting what the pass left behind. */
export interface CappedPruneProbe {
  sql: string;
  binds?: readonly unknown[];
}

/** Probe columns are `MIN(...)`-style timestamps: a number, or NULL once drained. */
export type CappedPruneProbeRow = Record<string, number | null>;

export interface CappedPruneFamilyResult<StatementKey extends string, ProbeKey extends string> {
  changedRows: number;
  changed: Record<StatementKey, number>;
  cappedAtLimit: boolean;
  retentionTruncated: Record<StatementKey, boolean>;
  probes: Record<ProbeKey, CappedPruneProbeRow>;
  durationMs: number;
  error: string | null;
}

/**
 * The lifecycle every capped prune shares: run each capped statement in
 * declaration order, then each backlog probe, and report the pass instead of
 * throwing.
 *
 * A shutdown abort is always rethrown; any other failure ends the pass and is
 * captured as bounded text alongside the counts collected so far, so a caller
 * can still publish a partial pass. Table-specific SQL, binds, limits and probe
 * semantics stay caller data: this owns only timing, sequencing, abort handling
 * and the error envelope. Retention work that clears a payload column or
 * backfills a missing aggregate is a capped statement like any delete.
 */
export async function runCappedPruneFamily<StatementKey extends string, ProbeKey extends string = never>(input: {
  db: D1Database;
  signal?: AbortSignal;
  statements: Record<StatementKey, CappedPruneStatement | GenerationPruneStatement>;
  probes?: Record<ProbeKey, CappedPruneProbe>;
  /** Applied to every statement and probe; omitted, an overload gets only the short backoff. */
  retry?: OverloadRetryOptions;
}): Promise<CappedPruneFamilyResult<StatementKey, ProbeKey>> {
  const startedAtMs = Date.now();
  const changed = {} as Record<StatementKey, number>;
  const retentionTruncated = {} as Record<StatementKey, boolean>;
  const probes = {} as Record<ProbeKey, CappedPruneProbeRow>;
  for (const key of Object.keys(input.statements) as StatementKey[]) {
    changed[key] = 0;
    retentionTruncated[key] = false;
  }
  for (const key of Object.keys(input.probes ?? {}) as ProbeKey[]) probes[key] = {};
  let changedRows = 0;
  let cappedAtLimit = false;
  let error: string | null = null;
  try {
    for (const key of Object.keys(changed) as StatementKey[]) {
      const statement = input.statements[key];
      const pass = "generationLimit" in statement
        ? await deleteGenerationBatch(input.db, statement, input.signal, input.retry)
        : await deleteCapped(
            input.db, statement.sql, statement.bindsForLimit, statement.batchLimit, statement.runLimit, input.signal, input.retry,
          );
      changed[key] = pass.pruned;
      retentionTruncated[key] = pass.cappedAtLimit;
      changedRows += pass.pruned;
      cappedAtLimit ||= pass.cappedAtLimit;
      throwIfAborted(input.signal);
    }
    for (const key of Object.keys(probes) as ProbeKey[]) {
      const probe = (input.probes as Record<ProbeKey, CappedPruneProbe>)[key];
      const row = await runWithOverloadRetry(
        () => {
          const prepared = input.db.prepare(probe.sql);
          return (probe.binds && probe.binds.length > 0 ? prepared.bind(...probe.binds) : prepared)
            .first<CappedPruneProbeRow>();
        },
        3,
        input.signal,
        input.retry,
      );
      probes[key] = row ?? {};
    }
  } catch (caught) {
    rethrowIfAborted(caught, input.signal);
    error = toErrorMessage(caught).slice(0, PRUNE_ERROR_TEXT_LIMIT);
  }
  return {
    changedRows,
    changed,
    cappedAtLimit,
    retentionTruncated,
    probes,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    error,
  };
}
