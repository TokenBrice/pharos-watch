import { encodeSubscribeTypes, type DepegStepChoice } from "../common/button-data";
import type { ResolvedCoin } from "../common/alerts-parser";
import { fitsCallbackData } from "./messages";

/**
 * Stateless ticker disambiguation. The button carries the action, the typed
 * ticker and a short hash of the chosen coin id (coin ids can exceed the
 * 64-byte limit); the tap re-resolves the ticker and picks the candidate whose
 * id hashes to the same value, so a registry change cannot select another coin.
 *
 *   pick:st:<ticker>:<hash>                  show one coin's status
 *   pick:un:<ticker>:<hash>                  unfollow one coin
 *   pick:su:<types>[-<step>]:<ticker>:<hash> follow one coin
 */
export type PickAction =
  | { kind: "status" }
  | { kind: "unsubscribe" }
  | { kind: "subscribe"; alertTypes: ReadonlySet<string>; depegStep: DepegStepChoice };

const MAX_PICK_CANDIDATES = 8;
export const PICK_TICKER_PATTERN = /^[A-Za-z0-9.$_-]{1,32}$/;

function pickPrefix(action: PickAction): string {
  if (action.kind === "status") return "pick:st";
  if (action.kind === "unsubscribe") return "pick:un";
  return `pick:su:${encodeSubscribeTypes(action.alertTypes, action.depegStep)}`;
}

/** 32-bit FNV-1a of the coin id as 8 hex chars. */
export function coinIdHash(id: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(id)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** One button per candidate, or `null` when the ticker cannot ride in callback data. */
export function buildPickKeyboard(
  action: PickAction,
  ticker: string,
  candidates: readonly ResolvedCoin[],
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | null {
  if (!PICK_TICKER_PATTERN.test(ticker) || candidates.length > MAX_PICK_CANDIDATES) return null;
  const rows = candidates.map((coin) => [{
    text: `${coin.symbol} · ${coin.name}`,
    callback_data: `${pickPrefix(action)}:${ticker}:${coinIdHash(coin.id)}`,
  }]);
  return rows.every(([button]) => fitsCallbackData(button!.callback_data)) ? { inline_keyboard: rows } : null;
}
