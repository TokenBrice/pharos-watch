import { recordBudgetSurfaceTelemetry, type BudgetSurfaceTelemetryInput } from "../../lib/budget-surface-telemetry";
import { getRuntimeProducerIdentity, runRuntimeBudgetOnlyTask, type ScheduledRuntimeContext } from "./context";

type Observation = Omit<BudgetSurfaceTelemetryInput, "surface" | "durationMs" | "producer">;

export function recordBudgetObservation(
  runtime: ScheduledRuntimeContext,
  surface: string,
  startedMs: number,
  observation: Observation,
) {
  return recordBudgetSurfaceTelemetry(runtime.db, {
    ...observation,
    surface,
    durationMs: Date.now() - startedMs,
    producer: getRuntimeProducerIdentity(runtime, surface),
  });
}

/** Account only the task's fetches. A null observation leaves an out-of-window producer clock untouched. */
export async function runObservedBudgetTask<T>(
  runtime: ScheduledRuntimeContext,
  surface: string,
  run: (signal: AbortSignal | undefined) => Promise<T>,
  describe: (result: T) => Observation | null,
  startedMs = Date.now(),
): Promise<T> {
  const result = await runRuntimeBudgetOnlyTask(runtime, surface, run);
  const observation = describe(result);
  if (observation) await recordBudgetObservation(runtime, surface, startedMs, observation);
  return result;
}
