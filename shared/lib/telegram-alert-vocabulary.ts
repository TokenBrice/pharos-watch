import {
  TELEGRAM_ALERT_TYPES,
  TELEGRAM_DEPEG_STEPS,
  TELEGRAM_RETIRED_ALERT_TYPES,
  TELEGRAM_SAFETY_MODES,
  type TelegramAlertType,
  type TelegramDepegStepBps,
  type TelegramLiveAlertType,
  type TelegramRetiredAlertType,
  type TelegramSafetyMode,
} from "../types/telegram-alert-primitives";

export * from "../types/telegram-alert-primitives";

export function isTelegramRetiredAlertType(value: unknown): value is TelegramRetiredAlertType {
  return (TELEGRAM_RETIRED_ALERT_TYPES as readonly unknown[]).includes(value);
}
export const TELEGRAM_LIVE_ALERT_TYPES = TELEGRAM_ALERT_TYPES.filter(
  (type): type is TelegramLiveAlertType => !isTelegramRetiredAlertType(type),
);

export function isTelegramAlertType(value: unknown): value is TelegramAlertType {
  return (TELEGRAM_ALERT_TYPES as readonly string[]).includes(value as string);
}

export function isDepegStepValue(value: unknown): value is TelegramDepegStepBps {
  return typeof value === "number" && (TELEGRAM_DEPEG_STEPS as readonly number[]).includes(value);
}

export function isTelegramSafetyMode(value: unknown): value is TelegramSafetyMode {
  return typeof value === "string" && (TELEGRAM_SAFETY_MODES as readonly string[]).includes(value);
}
