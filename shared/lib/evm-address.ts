const ZERO_EVM_ADDRESS = `0x${"0".repeat(40)}` as const;

/** Check the wire address without normalizing its prefix or whitespace. */
export function isEvmAddress(value: unknown): value is `0x${string}` {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** Canonicalize a 20-byte EVM address without throwing. */
export function canonicalEvmAddress(
  value: unknown,
  { allowZero = true }: { allowZero?: boolean } = {},
): `0x${string}` | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!isEvmAddress(normalized)) return null;
  if (!allowZero && normalized === ZERO_EVM_ADDRESS) return null;
  return normalized;
}
