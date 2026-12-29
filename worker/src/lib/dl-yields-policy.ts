import { DAY_SECONDS } from "@shared/lib/time-constants";

/** Shared by the DEX cache producer, Yield and the coverage audit. */
export function dlYieldsDisabled(value?: string): boolean {
  return /^(true|1)$/i.test(value?.trim() ?? "");
}

/** /pools is retired or requires payment. Probe once daily in case access returns. */
export function dlYieldsCutoff(status: number | undefined) {
  return status === 402 || status === 410
    ? { openImmediately: true, cooldownSec: DAY_SECONDS }
    : undefined;
}
