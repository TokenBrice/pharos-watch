import { PAR_ROUNDOFF_BPS, getDepegThresholdBps, getDepegThresholdBpsForPegCurrency } from "@shared/lib/depeg-config";
import { getDepegRecoveryThresholdBps } from "@shared/lib/depeg-operational-config";

/** Admission ceiling for new events. Recovery must see every existing open row. */
export const MAX_OPEN_DEPEG_EVENTS = 500;

export {
  getDepegThresholdBps,
  getDepegThresholdBpsForPegCurrency,
  getDepegRecoveryThresholdBps,
};

export function isWithinRecoveryBand(absRawBps: number, recoveryThresholdBps: number): boolean {
  return absRawBps <= recoveryThresholdBps + PAR_ROUNDOFF_BPS;
}
