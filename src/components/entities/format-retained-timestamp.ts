import { formatDateTimeLocale } from "@shared/lib/format";

export function formatRetainedTimestamp(updatedAtMs: number | undefined): string | null {
  if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
    return null;
  }
  return `${formatDateTimeLocale(Math.floor(updatedAtMs / 1000))} UTC`;
}
