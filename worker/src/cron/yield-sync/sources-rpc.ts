// Thin compatibility shim for worker/src/handlers/scheduled/__tests__/quarter-hourly.test.ts (owned by PR-7 C1).
import { fetchAaveV3SupplyRates as fetchAaveV3SupplyRatesImpl } from "./sources-aave-v3";
export { createOptionalRpcFamilyTelemetry } from "./optional-source-runtime";

export function fetchAaveV3SupplyRates(
  ...args: Parameters<typeof fetchAaveV3SupplyRatesImpl>
): ReturnType<typeof fetchAaveV3SupplyRatesImpl> {
  return fetchAaveV3SupplyRatesImpl(...args);
}
