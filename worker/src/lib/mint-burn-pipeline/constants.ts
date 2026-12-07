import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";

/**
 * Expected window for one complete extended pass, expressed in the lane's own
 * trigger intervals (the cadence authority owns the seconds).
 *
 * MB-1 (2026-10-18): the extended roster is 129 configs and the 200-request
 * global budget lets a run attempt only 39–44 of them, so a pass needs
 * ceil(129/39) = 4 run intervals; the observed start-to-finish span was ~96 min
 * at 30-minute runs. Four intervals keeps ~25 % margin over that measurement at
 * either cadence (240 min once the lane became hourly, ~192 min expected),
 * including the ~132 s/run slowdown regime, without a per-config clock.
 */
const EXTENDED_PASS_INTERVALS = 4;
export const MINT_BURN_EXTENDED_COVERAGE_WINDOW_SEC =
  EXTENDED_PASS_INTERVALS * CRON_SCHEDULE_CADENCES.halfHourlyMintBurnExtended.intervalSec;
