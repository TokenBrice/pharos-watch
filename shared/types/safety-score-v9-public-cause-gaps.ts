import { resolveV9PublicWitnessText, type V9PublicWitnessTextTable } from "./safety-score-v9-public-witness-texts";
export interface V9PublicCauseGapTable extends V9PublicWitnessTextTable {
  id: string;
  localCauseGaps: readonly string[];
  foreignCauseGapRefs: readonly number[];
}
export interface V9PublicCauseGapContext { foreignCauseGaps: readonly string[] }

/** The sole gap-ID resolver; refs address local gaps then card-selected root gaps. */
export function resolveCauseGapId(response: V9PublicCauseGapContext, card: V9PublicCauseGapTable, ref: number): string {
  if (!Number.isInteger(ref) || ref < 0) throw new Error("Cause gap reference is outside the card gap table");
  if (ref < card.localCauseGaps.length) return `${card.id}:gap:${resolveV9PublicWitnessText(card, card.localCauseGaps[ref]!)}`;
  const globalRef = card.foreignCauseGapRefs[ref - card.localCauseGaps.length];
  if (globalRef === undefined || !Number.isInteger(globalRef) || globalRef < 0 || globalRef >= response.foreignCauseGaps.length) {
    throw new Error("Cause gap reference is outside the publication gap table");
  }
  return response.foreignCauseGaps[globalRef]!;
}

/** Documentation can only name gaps in the publication or a card's decoded local table. */
export function collectV9PublicCauseGapIds(
  response: V9PublicCauseGapContext & { cards: readonly V9PublicCauseGapTable[] },
): Set<string> {
  const ids = new Set(response.foreignCauseGaps);
  for (const card of response.cards) {
    for (let ref = 0; ref < card.localCauseGaps.length; ref++) ids.add(resolveCauseGapId(response, card, ref));
  }
  return ids;
}

export function readV9PublicCausePathReference(path: string): { basePath: string; ref: number } | null {
  const suffix = /:cause:(\d+)$/u.exec(path);
  return suffix ? { basePath: path.slice(0, suffix.index), ref: Number(suffix[1]) } : null;
}
