import type { TelegramAlertType, TelegramMiniAppOperation } from "./telegram-mini-app-contract";

export type CoinPatch = Extract<TelegramMiniAppOperation, { kind: "set-coin" }>["patch"];

export const TUNED_COIN_FIELDS = [
  ["dews", "dewsMinBand"],
  ["depeg", "depegStepBps"],
  ["safety", "safetyMode"],
] as const;

export interface CoinPatchIntent extends Pick<CoinPatch, (typeof TUNED_COIN_FIELDS)[number][1]> {
  alertTypes: Partial<Record<TelegramAlertType, boolean>>;
  explicitFlags: Partial<Record<TelegramAlertType, true>>;
}

/**
 * An explicit off wins over tuning. Off also clears the setting, so a later
 * on in the same queue cannot revive the old tuning. An omitted tuning field
 * preserves it, while null explicitly resets it.
 */
export function interpretCoinPatch(patch: CoinPatch): CoinPatchIntent {
  const intent: CoinPatchIntent = { alertTypes: {}, explicitFlags: {} };
  for (const [family, key] of TUNED_COIN_FIELDS) {
    const flag = patch.alertTypes?.[family];
    const value = patch[key];
    if (flag !== undefined) intent.explicitFlags[family] = true;
    if (flag === undefined && value === undefined) continue;
    intent.alertTypes[family] = flag !== false;
    if (flag === false || value !== undefined) {
      Object.assign(intent, { [key]: flag === false ? null : value });
    }
  }
  // alertTypes.launch stays accepted in the patch shape; the store only persists live families.
  for (const family of ["reserve", "freeze", "launch"] as const) {
    const enabled = patch.alertTypes?.[family];
    if (enabled === undefined) continue;
    intent.alertTypes[family] = enabled;
    intent.explicitFlags[family] = true;
  }
  return intent;
}
