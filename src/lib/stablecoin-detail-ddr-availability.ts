import type { DdrrResponse } from "@shared/types/depeg-resolver-review";

// The synchronous History shell needs only the publication count. Keep the
// incident projection and its display vocabulary in the live panel chunk.
export function readDdrTrackRecord(data: DdrrResponse | undefined, stablecoinId: string) {
  if (!data || !Array.isArray(data.rows) || !stablecoinId) return null;

  const authoritative = data.summary.byStablecoin?.find((coin) => coin.stablecoinId === stablecoinId);
  if (!authoritative || authoritative.reviewedRowCount <= authoritative.notCalledCount) return null;
  return authoritative;
}
