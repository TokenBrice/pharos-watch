import { isDewsAlertBand } from "@shared/lib/classification/risk";
import { isDepegStepValue, isTelegramSafetyMode } from "@shared/lib/telegram-alert-vocabulary";
import type { WatchlistDirectState } from "../mini-app/watchlist-state";
import type { SubscriptionRow } from "../webhook/telegram-webhook-shared";

export function directFromRow(row: SubscriptionRow, flag: (value: number | null | undefined) => boolean = Boolean): WatchlistDirectState {
  return {
    stablecoinId: row.stablecoin_id,
    alertDews: flag(row.alert_dews),
    alertDepeg: flag(row.alert_depeg),
    alertSafety: flag(row.alert_safety),
    alertLaunch: flag(row.alert_launch),
    alertReserve: flag(row.alert_reserve),
    alertFreeze: flag(row.alert_freeze),
    overrideDews: flag(row.alert_dews_override),
    overrideDepeg: flag(row.alert_depeg_override),
    overrideSafety: flag(row.alert_safety_override),
    overrideLaunch: flag(row.alert_launch_override),
    overrideReserve: flag(row.alert_reserve_override),
    overrideFreeze: flag(row.alert_freeze_override),
    dewsMinBand: row.dews_min_band != null && isDewsAlertBand(row.dews_min_band) ? row.dews_min_band : null,
    safetyMode: isTelegramSafetyMode(row.safety_mode) ? row.safety_mode : null,
    depegWorseningBpsStep: isDepegStepValue(row.depeg_worsening_bps_step) ? row.depeg_worsening_bps_step : null,
  };
}
