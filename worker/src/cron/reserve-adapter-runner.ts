import { ReserveAdapterError } from "./reserve-adapters/errors";
import { logWorkerEventArgs } from "../lib/structured-log";
import { toErrorMessage } from "@shared/lib/error-utils";
import { mergeAbortSignals } from "@shared/lib/abort-signals";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { throwIfAborted } from "../lib/abort";
import { retainUntilDeadline } from "../lib/cron-abort-settlement";
import {
  RedemptionHoldBlockedError,
  RedemptionHoldLimitedError,
  type AdapterContext,
  type AdapterResult,
  type ReserveAdapterDefinition,
} from "./reserve-adapters/types";
import { mergeRedemptionHoldLimits, type RedemptionHoldLimits } from "../lib/redemption-backstop/reserve-reading";
import type { AdapterLatencyCollector, AdapterLatencyStage } from "./adapter-latency";
import {
  buildSharedSourceCacheKey,
  buildReserveAdapterAttemptChainError,
  type ConfiguredCoin,
  type LiveReserveConfig,
} from "./sync-live-reserves-shared";
import { createAdapterIoLimiter, RESERVE_ADAPTER_MAX_PARALLEL_IO } from "../lib/reserve-observation/concurrency";

/** Stamped by the fallback runner on a result read from `inputs.fallbacks` after the primary failed. */
export const PRIMARY_FALLBACK_USED_WARNING_CODE = "primary-fallback-used";

const ADAPTER_IO_DRAIN_MS = 100;

function createAbortableAttemptSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
  reason = "adapter-timeout",
) {
  const controller = new AbortController();
  const parent = mergeAbortSignals([parentSignal, controller.signal]);
  const timeout = createTimeoutSignal({
    timeoutMs,
    timeoutReason: new ReserveAdapterError(reason === "run-budget-exhausted" ? reason : "network", reason),
    parentSignal: parent.signal,
  });
  const cleanup = async (failed: boolean, pendingIo: Set<Promise<unknown>>) => {
    if (failed || pendingIo.size > 0) controller.abort();
    timeout.dispose();
    parent.dispose();
    // An early return or rejection can leave sibling reads holding connections.
    // Bound settlement even when a transport ignores cancellation.
    if (pendingIo.size > 0) {
      await retainUntilDeadline(Promise.allSettled(pendingIo), Date.now() + ADAPTER_IO_DRAIN_MS);
    }
  };

  return { signal: timeout.signal, cleanup };
}

function abortReason(signal: AbortSignal, fallback: string): Error | DOMException {
  const reason: unknown = signal.reason;
  if (reason instanceof Error || reason instanceof DOMException) return reason;
  if (typeof reason === "string") return new Error(reason);
  return new Error(fallback);
}

async function raceWithAbortSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  fallbackReason: string,
): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    throw abortReason(signal, fallbackReason);
  }

  let cleanup = () => {};
  const abortPromise = new Promise<T>((_resolve, reject) => {
    const abort = () => reject(abortReason(signal, fallbackReason));
    cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
  });

  try {
    return await Promise.race([operation, abortPromise]);
  } finally {
    cleanup();
  }
}

function classifyAdapterAttemptChain(config: LiveReserveConfig): string {
  const chains = new Set<string>();
  const input = config.inputs.primary;
  if (input.kind === "onchain-evm") chains.add(input.chain);
  if (input.kind === "onchain-solana") chains.add("solana");

  const visit = (value: unknown, key?: string, depth = 0): void => {
    if (depth > 8 || value == null) return;
    if (key === "chain" && typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (/^[a-z0-9._-]+$/.test(normalized)) chains.add(normalized.slice(0, 80));
      return;
    }
    if (Array.isArray(value)) {
      for (const nested of value) visit(nested, undefined, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [nestedKey, nested] of Object.entries(value as Record<string, unknown>)) {
        visit(nested, nestedKey, depth + 1);
      }
    }
  };
  visit(config.params);

  if (chains.size > 1) return "multi";
  if (chains.size === 1) return chains.values().next().value!;
  return input.kind === "http-json" || input.kind === "http-html" || input.kind === "indexer"
    ? "offchain"
    : "multi";
}

async function runAdapterAttempt(
  coin: ConfiguredCoin,
  config: LiveReserveConfig,
  adapter: ReserveAdapterDefinition,
  signal: AbortSignal,
  adapterTimeoutMs: number,
  stage: AdapterLatencyStage,
  cacheHit: boolean,
  telemetry: AdapterLatencyCollector,
  adapterCtx?: AdapterContext,
  deadlineMs?: number,
): Promise<AdapterResult> {
  const startedMs = Date.now();
  const remainingMs = (deadlineMs ?? Infinity) - startedMs;
  if (remainingMs <= 0) throw new ReserveAdapterError("run-budget-exhausted", "run-budget-exhausted");
  const attemptDeadlineMs = Math.min(startedMs + adapterTimeoutMs, deadlineMs ?? Infinity);
  const { signal: attemptSignal, cleanup } = createAbortableAttemptSignal(
    signal, attemptDeadlineMs - startedMs,
    remainingMs < adapterTimeoutMs ? "run-budget-exhausted" : "adapter-timeout",
  );
  let ioCallCount = 0;
  let ioActivityBurstCount = 0;
  let activeIo = 0;
  const pendingIo = new Set<Promise<unknown>>();
  let attemptErrored = true;
  const limiter = createAdapterIoLimiter(RESERVE_ADAPTER_MAX_PARALLEL_IO);
  const instrumentedLimiter = {
    run<T>(label: string, factory: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T> {
      ioCallCount += 1;
      const operation = limiter.run(label, async () => {
        throwIfAborted(attemptSignal);
        if (activeIo === 0) ioActivityBurstCount += 1;
        activeIo += 1;
        try {
          return await factory();
        } finally {
          activeIo -= 1;
        }
      }, { signal: options?.signal ?? attemptSignal });
      pendingIo.add(operation);
      const settled = () => pendingIo.delete(operation);
      void operation.then(settled, settled);
      return operation;
    },
  };
  let measuredBlocked = false;
  let measuredLimits: RedemptionHoldLimits | undefined;
  const recordRedemptionHoldConstraint = (constraint: { blocked?: boolean; limits?: RedemptionHoldLimits }) => {
    if (constraint.blocked) measuredBlocked = true;
    if (constraint.limits) measuredLimits = mergeRedemptionHoldLimits([measuredLimits, constraint.limits]);
  };
  try {
    throwIfAborted(attemptSignal);
    const result = await raceWithAbortSignal(
      adapter.fetch(coin, config, attemptSignal, Object.assign({}, adapterCtx, {
        nowSec: Math.floor(startedMs / 1_000),
        abortSignal: attemptSignal,
        attemptDeadlineMs,
        ioLimiter: instrumentedLimiter,
        recordRedemptionHoldConstraint,
      })),
      attemptSignal,
      "adapter-timeout",
    );
    attemptErrored = false;
    return result;
  } catch (error) {
    if (signal.aborted || error instanceof RedemptionHoldBlockedError) throw error;
    if (measuredBlocked) throw new RedemptionHoldBlockedError(toErrorMessage(error), { cause: error });
    if (measuredLimits) {
      const merged = mergeRedemptionHoldLimits([
        measuredLimits,
        error instanceof RedemptionHoldLimitedError ? error.limits : undefined,
      ])!;
      const cause = error instanceof RedemptionHoldLimitedError ? error.cause : error;
      throw new RedemptionHoldLimitedError(toErrorMessage(error), merged, { cause });
    }
    throw error;
  } finally {
    await cleanup(attemptErrored, pendingIo);
    telemetry.recordAttempt({
      adapterKey: adapter.key,
      chain: classifyAdapterAttemptChain(config),
      stage,
      cacheHit,
      ioCallCount,
      ioActivityBurstCount,
      elapsedMs: Date.now() - startedMs,
      error: attemptErrored,
    });
  }
}

function observeSharedAdapterResult(
  promise: Promise<AdapterResult>,
  input: {
    adapterKey: string;
    chain: string;
    telemetry: AdapterLatencyCollector;
  },
): Promise<AdapterResult> {
  const startedMs = Date.now();
  return promise.then(
    (result) => {
      input.telemetry.recordAttempt({
        adapterKey: input.adapterKey,
        chain: input.chain,
        stage: "primary",
        cacheHit: true,
        ioCallCount: 0,
        ioActivityBurstCount: 0,
        elapsedMs: Date.now() - startedMs,
        error: false,
      });
      return result;
    },
    (error) => {
      input.telemetry.recordAttempt({
        adapterKey: input.adapterKey,
        chain: input.chain,
        stage: "primary",
        cacheHit: true,
        ioCallCount: 0,
        ioActivityBurstCount: 0,
        elapsedMs: Date.now() - startedMs,
        error: true,
      });
      throw error;
    },
  );
}

export function createReserveAdapterRunner(args: {
  signal: AbortSignal;
  adapterCtx: AdapterContext;
  adapterTimeoutMs: number;
  telemetry: AdapterLatencyCollector;
}): (
  coin: ConfiguredCoin,
  config: LiveReserveConfig,
  adapter: ReserveAdapterDefinition,
  deadlineMs?: number,
) => Promise<AdapterResult> {
  const sharedSourceResults = new Map<string, Promise<AdapterResult>>();

  const tryPrimary = (
    coin: ConfiguredCoin,
    config: LiveReserveConfig,
    adapter: ReserveAdapterDefinition,
    deadlineMs?: number,
  ): Promise<AdapterResult> => {
    const cacheKey = buildSharedSourceCacheKey(config, adapter);
    if (!cacheKey) {
      return runAdapterAttempt(
        coin,
        config,
        adapter,
        args.signal,
        args.adapterTimeoutMs,
        "primary",
        false,
        args.telemetry,
        args.adapterCtx,
        deadlineMs,
      );
    }

    const cached = sharedSourceResults.get(cacheKey);
    if (cached) {
      return observeSharedAdapterResult(cached, {
        adapterKey: adapter.key,
        chain: classifyAdapterAttemptChain(config),
        telemetry: args.telemetry,
      });
    }

    // Retain the promise (including rejections) for the remainder of the run
    // so every coin sharing this source sees a single fetch outcome. The
    // circuit breaker handles cross-run retry suppression.
    const resultPromise = runAdapterAttempt(
      coin,
      config,
      adapter,
      args.signal,
      args.adapterTimeoutMs,
      "primary",
      false,
      args.telemetry,
      args.adapterCtx,
      deadlineMs,
    );
    sharedSourceResults.set(cacheKey, resultPromise);
    return resultPromise;
  };

  return async (
    coin: ConfiguredCoin,
    config: LiveReserveConfig,
    adapter: ReserveAdapterDefinition,
    deadlineMs?: number,
  ): Promise<AdapterResult> => {
    try {
      if (Date.now() >= (deadlineMs ?? Infinity)) throw new ReserveAdapterError("run-budget-exhausted", "run-budget-exhausted");
      return await tryPrimary(coin, config, adapter, deadlineMs);
    } catch (primaryError) {
      const fallbackAttempts: Array<{
        input: LiveReserveConfig["inputs"]["primary"];
        error: unknown;
        index: number;
      }> = [];
      // Hive's second node corroborates the first; substituting it as primary
      // would falsely turn a failed two-node proof into a one-node success.
      const fallbackInputs = adapter.fallbackInputRole === "corroboration" ? [] : config.inputs.fallbacks ?? [];
      for (const fb of fallbackInputs) {
        throwIfAborted(args.signal);
        if (Date.now() >= (deadlineMs ?? Infinity)) throw new ReserveAdapterError("run-budget-exhausted", "run-budget-exhausted");
        try {
          const fbConfig = { ...config, inputs: { ...config.inputs, primary: fb } };
          const fallbackResult = await runAdapterAttempt(
            coin,
            fbConfig,
            adapter,
            args.signal,
            args.adapterTimeoutMs,
            "fallback",
            false,
            args.telemetry,
            args.adapterCtx,
            deadlineMs,
          );
          const primaryMessage = toErrorMessage(primaryError);
          const truncated = primaryMessage.length > 200
            ? `${primaryMessage.slice(0, 200)}…`
            : primaryMessage;
          const fallbackWarning = {
            code: PRIMARY_FALLBACK_USED_WARNING_CODE,
            message: `Primary reserve source failed; fell through to fallback. Primary error: ${truncated}`,
            severity: "info" as const,
            effect: "info" as const,
          };
          const mergedLimits = mergeRedemptionHoldLimits([
            primaryError instanceof RedemptionHoldLimitedError ? primaryError.limits : undefined,
            ...fallbackAttempts.map(({ error }) => (error instanceof RedemptionHoldLimitedError ? error.limits : undefined)),
            fallbackResult.redemptionHoldLimits,
          ]);
          return {
            ...fallbackResult,
            ...(primaryError instanceof RedemptionHoldBlockedError ||
              fallbackAttempts.some(({ error }) => error instanceof RedemptionHoldBlockedError)
              ? { redemptionHoldBlocked: true } : {}),
            ...(mergedLimits ? { redemptionHoldLimits: mergedLimits } : {}),
            warnings: [...(fallbackResult.warnings ?? []), fallbackWarning],
          };
        } catch (error) {
          fallbackAttempts.push({ input: fb, error, index: fallbackAttempts.length });
          logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Fallback failed for ${coin.id}:`, error);
        }
      }
      throw buildReserveAdapterAttemptChainError(config, primaryError, fallbackAttempts);
    }
  };
}

