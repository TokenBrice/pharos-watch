export function validSeconds(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Response assessment clock (seconds): `_meta.assessedAt`, else the query receipt. */
export function resolveYieldSourceAssessedAt(meta: object | null | undefined, dataUpdatedAt: number): number | null {
  const assessedAt = meta != null && "assessedAt" in meta && typeof meta.assessedAt === "number" ? meta.assessedAt : null;
  return validSeconds(assessedAt) ?? (dataUpdatedAt > 0 ? dataUpdatedAt / 1000 : null);
}
