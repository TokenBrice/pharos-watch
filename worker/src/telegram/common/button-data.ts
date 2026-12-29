import { TELEGRAM_ALERT_TYPES } from "@shared/lib/telegram-alert-vocabulary";
import { unixNowSec as unixNow } from "@shared/lib/time-constants";

/**
 * `undefined` leaves the stored depeg tuning untouched; `null` is an explicit
 * `depeg-step off` (follow depeg without a step); a number sets the step.
 */
export type DepegStepChoice = 100 | 250 | 500 | null | undefined;

const DEPEG_STEPS = new Set([100, 250, 500]);

/** Alert types as a base-36 bit mask over `TELEGRAM_ALERT_TYPES`. */
export function encodeAlertTypes(alertTypes: ReadonlySet<string>): string {
  return TELEGRAM_ALERT_TYPES.reduce((mask, type, bit) => (alertTypes.has(type) ? mask | (1 << bit) : mask), 0).toString(36);
}

export function decodeAlertTypes(code: string | undefined): Set<string> | null {
  if (!code || !/^[0-9a-z]{1,2}$/.test(code)) return null;
  const mask = parseInt(code, 36);
  if (mask <= 0 || mask >= 1 << TELEGRAM_ALERT_TYPES.length) return null;
  return new Set(TELEGRAM_ALERT_TYPES.filter((_, bit) => (mask & (1 << bit)) !== 0));
}

/** Omitted tuning has no suffix; an explicit `off` is `-0`; a step is `-<bps>`. */
export function encodeSubscribeTypes(alertTypes: ReadonlySet<string>, depegStep: DepegStepChoice): string {
  return `${encodeAlertTypes(alertTypes)}${depegStep === undefined ? "" : `-${depegStep ?? 0}`}`;
}

export function decodeSubscribeTypes(
  code: string | undefined,
): { alertTypes: Set<string>; depegStep: DepegStepChoice } | null {
  const [typesCode, stepCode, extra] = (code ?? "").split("-");
  const alertTypes = decodeAlertTypes(typesCode);
  if (!alertTypes || extra !== undefined) return null;
  if (stepCode === undefined) return { alertTypes, depegStep: undefined };
  if (stepCode === "0") return { alertTypes, depegStep: null };
  const step = Number(stepCode);
  return DEPEG_STEPS.has(step) ? { alertTypes, depegStep: step as 100 | 250 | 500 } : null;
}

export function isUnexpired(code: string | undefined): boolean {
  if (!code || !/^[0-9a-z]{1,8}$/.test(code)) return false;
  return parseInt(code, 36) > unixNow();
}
