import type { CronScheduleKey } from "@shared/lib/cron-jobs";
import type { SlotRunnerLoader } from "./runner-types";
import { waitForV9MemoryLaneRelease } from "../../lib/v9-slot-window";

const admitCatalog: NonNullable<SlotRunnerLoader["admit"]> = async (runtime, signal) => {
  const { loadWorkerCatalogExtensions } = await import("../../lib/full-stablecoin-catalog");
  await loadWorkerCatalogExtensions(runtime.env, signal);
};

// Keep compute/charts cold until the slot fence admits this invocation. Load
// verified evidence before importing any synchronous registry consumers.
export const HEAVY_SLOT_RUNNER_LOADERS = {
  v9SupplyAttributionOffset: Object.assign(
    () => import("./v9-supply-attribution").then((mod) => mod.runV9SupplyAttributionSlot),
    { admit: admitCatalog },
  ),
  v9PublicationOffset: Object.assign(
    () => import("./v9-publication").then((mod) => mod.runV9PublicationSlot),
    { admit: admitCatalog },
  ),
  halfHourlyChartsOffset: Object.assign(
    () => import("./half-hourly-charts").then((mod) => mod.runHalfHourlyChartsSlot),
    { admit: async (runtime, signal) => {
      await waitForV9MemoryLaneRelease(runtime.db, signal);
      await admitCatalog(runtime, signal);
    } } satisfies Pick<SlotRunnerLoader, "admit">,
  ),
} satisfies Partial<Record<CronScheduleKey, SlotRunnerLoader>>;
