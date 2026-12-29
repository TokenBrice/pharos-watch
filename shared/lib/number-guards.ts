/** Narrow a measurement without accepting zero, coercions or non-finite values. */
export function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
