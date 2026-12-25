/**
 * Deterministic whitespace and Unicode NFKC normalization for exact alias lookup.
 *
 * Never performs fuzzy matching, substring guessing, or case-folding across
 * unrelated legal entities; callers match exact normalized strings only.
 */
export function normalizeAliasRaw(raw: string): string {
  return raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/**
 * Normalize a legal entity name for exact legal-name equality checks (RF-2).
 * Collapses Unicode compatibility forms, whitespace, and punctuation variance
 * (commas/periods) while preserving every lexical token in order.
 */
export function normalizeLegalNameForComparison(name: string): string {
  return normalizeAliasRaw(name)
    .toLowerCase()
    .replace(/[.,]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Normalize a lowercased token for brand-token matching in RF-2 ring-fencing checks.
 */
export function normalizeBrandToken(value: string): string {
  return normalizeAliasRaw(value)
    .toLowerCase()
    .replace(/[’']/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}
