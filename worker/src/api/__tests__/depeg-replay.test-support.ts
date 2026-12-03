import type { DepegRow } from "../../lib/depeg-helpers";
import type { HistoricalMarketSourceDiagnostics } from "../../lib/historical-market-prices";
import { makeDepegRow } from "../../test-helpers/__shared/fixtures";

export function makeAuditEvent(overrides: Partial<DepegRow> = {}): DepegRow & Record<string, unknown> {
  const row = makeDepegRow({
    started_at: 1_800_000_000,
    ended_at: 1_800_003_600,
    recovery_price: 0.999,
  });
  return {
    ...row,
    confirmation_sources: null,
    pending_reason: null,
    ...overrides,
  };
}

export function makeReplayDiagnostics(finalPointCount: number): HistoricalMarketSourceDiagnostics {
  return {
    granularity: "hourly",
    sourcesUsed: ["coingecko"],
    quoteMode: "usd",
    quoteCurrency: "usd",
    mergeReasons: [],
    perSourceStats: [],
    policyAdjustments: [],
    finalPointCount,
  };
}
