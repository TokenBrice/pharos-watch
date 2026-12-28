import { formatChartDate } from "@shared/lib/format";

export type TimeRangeOption = "7d" | "30d" | "90d" | "1y" | "all";

export const RANGE_MS: Record<string, number> = {
  "7d": 7 * 86400000,
  "30d": 30 * 86400000,
  "90d": 90 * 86400000,
  "1y": 365 * 86400000,
};

/** Short windows need day-level labels; longer windows stay month-oriented. */
export function formatRangeTickDate(timestamp: number, range: TimeRangeOption): string {
  switch (range) {
    case "7d":
    case "30d":
      return formatChartDate(timestamp, "short");
    default:
      return formatChartDate(timestamp, "compact");
  }
}
