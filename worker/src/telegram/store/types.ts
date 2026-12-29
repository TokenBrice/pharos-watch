import type { TelegramDewsBand, TelegramSafetyMode } from "@shared/lib/telegram-alert-vocabulary";

export type ParsedSetCommand =
  | { ticker: string; setting: "dews"; enabled: boolean; minBand: TelegramDewsBand | null }
  | { ticker: string; setting: "safety"; enabled: boolean; mode: TelegramSafetyMode | null }
  | { ticker: string; setting: "launch"; enabled: boolean }
  | { ticker: string; setting: "reserve"; enabled: boolean }
  | { ticker: string; setting: "freeze"; enabled: boolean }
  | { ticker: string; setting: "depeg"; enabled: boolean }
  | { ticker: string; setting: "depeg-step"; enabled: true; step: 100 | 250 | 500 | null };

export interface PresetSubscriptionRow {
  preset_id: string;
  alert_dews: number;
  alert_depeg: number;
  alert_safety: number;
  depeg_worsening_bps_step: number | null;
}

export interface SubscriberRow {
  alert_dews: number;
  alert_depeg: number;
  alert_safety: number;
  alert_launch: number;
  alert_reserve?: number | null;
  alert_freeze?: number | null;
  global_alert_dews?: number | null;
  global_alert_depeg?: number | null;
  global_alert_safety?: number | null;
  global_alert_launch?: number | null;
  global_alert_reserve?: number | null;
  global_alert_freeze?: number | null;
  global_depeg_worsening_bps_step?: number | null;
  quiet_hours_enabled: number | null;
  quiet_hours_start_utc: number | null;
  quiet_hours_end_utc: number | null;
  timezone?: string | null;
  alert_snooze_until_ts?: number | null;
  consecutive_block_count?: number | null;
  consecutive_block_first_at?: number | null;
  preference_generation?: number | null;
}

export interface SubscriptionRow {
  stablecoin_id: string;
  alert_dews: number;
  alert_depeg: number;
  alert_safety: number;
  alert_launch: number;
  alert_reserve?: number | null;
  alert_freeze?: number | null;
  dews_min_band: string | null;
  safety_mode: string | null;
  depeg_worsening_bps_step: number | null;
  alert_snooze_until_ts?: number | null;
  alert_dews_override?: number | null;
  alert_depeg_override?: number | null;
  alert_safety_override?: number | null;
  alert_launch_override?: number | null;
  alert_reserve_override?: number | null;
  alert_freeze_override?: number | null;
}

export interface WatchlistDirectState {
  stablecoinId: string;
  alertDews: boolean;
  alertDepeg: boolean;
  alertSafety: boolean;
  alertLaunch: boolean;
  alertReserve: boolean;
  alertFreeze?: boolean;
  overrideDews: boolean;
  overrideDepeg: boolean;
  overrideSafety: boolean;
  overrideLaunch: boolean;
  overrideReserve: boolean;
  overrideFreeze?: boolean;
  dewsMinBand: "ALERT" | "WARNING" | "DANGER" | null;
  safetyMode: "all" | "downgrade-only" | "upgrade-only" | null;
  depegWorseningBpsStep: 100 | 250 | 500 | null;
}

export interface WatchlistPresetState {
  presetId: string;
  alertDews: boolean;
  alertDepeg: boolean;
  alertSafety: boolean;
  depegWorseningBpsStep: 100 | 250 | 500 | null;
}

export interface WatchlistState {
  registryVersion: string;
  direct: WatchlistDirectState[];
  presets: WatchlistPresetState[];
}
