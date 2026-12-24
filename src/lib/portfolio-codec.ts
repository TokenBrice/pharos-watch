import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import {
  decodeStablecoinUrlToken,
  encodeStablecoinUrlToken,
} from "@/lib/stablecoin-url-codec";

export interface PortfolioHolding {
  coinId: string;
  amount: number;
}

function normalizePortfolioAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function canonicalPortfolioCoinId(coinId: string): string | null {
  return CLIENT_TRACKED_META_BY_ID.get(coinId)?.id ?? null;
}

export function normalizePortfolioHolding(value: unknown): PortfolioHolding | null {
  if (
    typeof value !== "object"
    || value === null
    || typeof (value as PortfolioHolding).coinId !== "string"
  ) {
    return null;
  }

  const amount = normalizePortfolioAmount((value as PortfolioHolding).amount);
  if (amount === null) return null;

  const coinId = canonicalPortfolioCoinId((value as PortfolioHolding).coinId);
  return coinId ? { coinId, amount } : null;
}

export function parsePortfolioUrlParam(param: string): PortfolioHolding[] {
  if (!param) return [];

  const holdings: PortfolioHolding[] = [];
  for (const part of param.split(",")) {
    const pieces = part.split(":");
    if (pieces.length !== 2) continue;
    const [token, amountRaw] = pieces;
    if (!token || !amountRaw?.trim()) continue;

    const coinId = decodeStablecoinUrlToken(token);
    if (!coinId) continue;
    const amount = Number(amountRaw);
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (holding) holdings.push(holding);
  }

  return migratePortfolioIds(holdings);
}

export function encodePortfolioHoldings(
  holdings: readonly PortfolioHolding[],
): string {
  return migratePortfolioIds(holdings)
    .map((holding) => `${encodeStablecoinUrlToken(holding.coinId)}:${holding.amount}`)
    .join(",");
}

export function migratePortfolioIds(
  holdings: readonly PortfolioHolding[],
): PortfolioHolding[] {
  const overflowed = new Set<string>();
  let changed = false;
  const migrated: PortfolioHolding[] = [];

  for (const holding of holdings) {
    const normalized = normalizePortfolioHolding(holding);
    if (!normalized || overflowed.has(normalized.coinId)) {
      changed = true;
      continue;
    }

    if (normalized.coinId !== holding.coinId || normalized.amount !== holding.amount) {
      changed = true;
    }

    const existingIndex = migrated.findIndex(
      (migratedHolding) => migratedHolding.coinId === normalized.coinId,
    );
    if (existingIndex >= 0) {
      const existing = migrated[existingIndex]!;
      const amount = existing.amount + normalized.amount;
      changed = true;
      if (!Number.isFinite(amount)) {
        // An overflowed accumulation can no longer satisfy the finite-amount
        // invariant; drop the coin rather than emit an unrepresentable holding.
        overflowed.add(normalized.coinId);
        migrated.splice(existingIndex, 1);
        continue;
      }
      existing.amount = amount;
      continue;
    }

    migrated.push(normalized);
  }

  return changed ? migrated : [...holdings];
}

export function isPortfolioHolding(value: unknown): value is PortfolioHolding {
  return normalizePortfolioHolding(value) !== null;
}

/**
 * `coins` is the shared coin-list URL param (e.g. screener handoff); coins with no
 * amount in `p` become zero-amount holdings instead of being silently dropped.
 */
export function mergeCoinsParam(p: string | null | undefined, coins: string | null | undefined): string | undefined {
  if (!coins) return p ?? undefined;
  const held = new Set(parsePortfolioUrlParam(p ?? "").map((holding) => holding.coinId));
  const extra = coins.split(",").filter((token) => token && !held.has(token)).map((token) => `${token}:0`);
  return [p, ...extra].filter(Boolean).join(",") || undefined;
}

/**
 * Build a `/portfolio/` handoff URL from canonical coin IDs, validated through
 * `mergeCoinsParam` + `parsePortfolioUrlParam` so unknown or duplicate tokens
 * are never emitted.
 */
export function buildPortfolioCoinsHref(
  coinIds: readonly string[],
  existingPortfolioParam?: string | null,
): string {
  const encodedTokens = coinIds.map(encodeStablecoinUrlToken);
  const merged = mergeCoinsParam(existingPortfolioParam, encodedTokens.join(","));
  if (!merged) return "/portfolio/";

  if (existingPortfolioParam) {
    const normalized = encodePortfolioHoldings(parsePortfolioUrlParam(merged));
    return normalized ? `/portfolio/?p=${encodeURIComponent(normalized)}` : "/portfolio/";
  }

  const validTokens = parsePortfolioUrlParam(merged)
    .map((holding) => encodeStablecoinUrlToken(holding.coinId));
  return validTokens.length > 0
    ? `/portfolio/?coins=${validTokens.map((token) => encodeURIComponent(token)).join(",")}`
    : "/portfolio/";
}
