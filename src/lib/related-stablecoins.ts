import { resolveMechanismArchetype } from "@shared/lib/classification";
import { fnv1a32 } from "@shared/lib/fnv1a";
import {
  CLIENT_ACTIVE_STABLECOINS,
  CLIENT_TRACKED_META_BY_ID,
  CLIENT_TRACKED_STABLECOINS,
} from "@shared/lib/stablecoins/client-registry";
import { isPreLaunchStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { StablecoinClientListMeta } from "@shared/types/stablecoin-client-meta";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { listMechanismArchetype } from "@/lib/list-mechanism-archetype";

type RelatedCurrent = Pick<StablecoinMeta, "id" | "flags" | "mechanismArchetype" | "archetypeOverride" | "variantOf">;

interface RankedRelatedCoin {
  coin: StablecoinClientListMeta;
  score: number;
  sameCurrency: boolean;
  sameArchetype: boolean;
  rank: number;
}

/** Canonical market-cap order; ids outside it (fixtures) rank after it in caller order. */
const CANONICAL_RANK: ReadonlyMap<string, number> = new Map(
  CLIENT_TRACKED_STABLECOINS.map((coin, index) => [coin.id, index]),
);
const PRE_LAUNCH_STABLECOINS = CLIENT_TRACKED_STABLECOINS.filter(isPreLaunchStablecoinMeta);

/**
 * Two rotated leader slots draw from the top quarter of the tier (at least
 * two), so a 39-coin tier spreads its leader links over ten coins instead of
 * handing the same two leaders every profile in the cohort.
 */
const LEADER_POOL_DIVISOR = 4;
/** Balanced slots per group (leaders, adjacent-rank neighbors, rotated peers). */
const SLOTS_PER_GROUP = 2;

/**
 * Peg identity for peer matching. `OTHER` is a catch-all bucket (GEL, ILS,
 * SEK, RON...), not a currency, and the registry records no verified
 * underlying code, so an `OTHER` peg only ever matches itself.
 */
function pegKey(coin: Pick<StablecoinMeta, "id" | "flags">): string {
  return coin.flags.pegCurrency === "OTHER" ? `OTHER:${coin.id}` : coin.flags.pegCurrency;
}

function scoreRelatedStablecoin(
  candidate: Pick<StablecoinMeta, "id" | "flags">,
  current: Pick<StablecoinMeta, "id" | "flags">,
): number {
  let score = 0;
  if (candidate.flags.governance === current.flags.governance) score += 3;
  if (candidate.flags.backing === current.flags.backing) score += 2;
  if (pegKey(candidate) === pegKey(current)) score += 1;
  return score;
}

/** Parent, sibling wrapper, or own wrapper: the only wrappers a profile recommends. */
function isVariantFamily(current: Pick<StablecoinMeta, "id" | "variantOf">, candidate: Pick<StablecoinMeta, "id" | "variantOf">): boolean {
  return (current.variantOf != null && current.variantOf === candidate.variantOf)
    || current.id === candidate.variantOf
    || candidate.id === current.variantOf;
}

/** Hash rotation keyed by the source:candidate pair, so each profile hands out a different, stable order. */
function rotate<T extends { coin: { id: string } }>(sourceId: string, entries: readonly T[]): T[] {
  const hashes = new Map(entries.map((entry) => [entry.coin.id, fnv1a32(`${sourceId}:${entry.coin.id}`)]));
  return [...entries].sort((left, right) =>
    hashes.get(left.coin.id)! - hashes.get(right.coin.id)! || left.coin.id.localeCompare(right.coin.id));
}

/**
 * Nearest entries by canonical rank, walking outward (previous, next, then
 * further). Every member of a rank-ordered cohort is thereby someone's
 * neighbor, so no member is left without an inbound peer link.
 */
function adjacentByRank<T extends { rank: number }>(ordered: readonly T[], currentRank: number, count: number): T[] {
  const insertAt = ordered.findIndex((entry) => entry.rank > currentRank);
  const pivot = insertAt === -1 ? ordered.length : insertAt;
  const picked: T[] = [];
  for (let distance = 0; picked.length < count && distance < ordered.length; distance += 1) {
    const before = ordered[pivot - 1 - distance];
    const after = ordered[pivot + distance];
    if (before) picked.push(before);
    if (after && picked.length < count) picked.push(after);
  }
  return picked;
}

/**
 * Adjacent-rank neighbors drawn from the strongest relevance tier first; a
 * weaker tier contributes only the slots the stronger ones cannot fill.
 */
function adjacentByTier<T extends RankedRelatedCoin>(
  entries: readonly T[],
  tierOf: ReadonlyMap<string, number>,
  currentRank: number,
  count: number,
): T[] {
  const byTier = new Map<number, T[]>();
  for (const entry of entries) {
    const tier = tierOf.get(entry.coin.id) ?? Number.MAX_SAFE_INTEGER;
    byTier.set(tier, [...(byTier.get(tier) ?? []), entry]);
  }
  const picked: T[] = [];
  for (const tier of [...byTier.keys()].sort((left, right) => left - right)) {
    if (picked.length >= count) break;
    const ordered = byTier.get(tier)!.sort((left, right) => left.rank - right.rank);
    picked.push(...adjacentByRank(ordered, currentRank, count - picked.length));
  }
  return picked;
}

/**
 * Peer recommendations for a profile. The preference order interleaves three
 * groups so any `limit` takes a balanced, stable prefix of the same list:
 * - adjacent-rank neighbors in the coin's peg + mechanism cohort (coins alone in
 *   theirs share one per-peg cohort), taken from the strongest relevance tier
 *   first, so every cohort member is linked without promoting a weaker tier
 *   (except that an immediate same-backing neighbor with no exact-tier peer of
 *   its own is surfaced in the rotated group so tier singletons stay linked);
 * - two leaders rotated from the top of the relevance tier;
 * - rotated tier peers, where a parent reserves the first slot for one of its
 *   wrappers.
 * A coin outside `candidates` (a pre-launch profile choosing active
 * benchmarks) has no rank among them, so it skips the neighbor group rather
 * than linking the registry tail. A wrapper instead takes its parent's tier,
 * links its active parent first, and spends its neighbor and leader slots on
 * sibling wrappers. Unrelated wrappers never appear; `OTHER` pegs never match
 * each other; sparse cohorts fall back to the full relevance ranking.
 */
export function getRelatedStablecoins(
  current: RelatedCurrent,
  options: {
    limit?: number;
    candidates?: readonly StablecoinClientListMeta[];
  } = {},
): StablecoinClientListMeta[] {
  const { limit = 6, candidates = CLIENT_ACTIVE_STABLECOINS } = options;
  const parent = current.variantOf ? CLIENT_TRACKED_META_BY_ID.get(current.variantOf) : undefined;
  const basis: RelatedCurrent = parent ?? current;
  // Full metadata (the profile and its parent basis) resolves inheritance; compact
  // candidates already carry their build-resolved archetype.
  const archetypeOf = (coin: Parameters<typeof resolveMechanismArchetype>[0]) =>
    resolveMechanismArchetype(coin, CLIENT_TRACKED_META_BY_ID);
  const basisArchetype = archetypeOf(basis);
  const callerOrder = new Map(candidates.map((candidate, index) => [candidate.id, index]));
  const rankOf = (id: string) =>
    CANONICAL_RANK.get(id) ?? CANONICAL_RANK.size + (callerOrder.get(id) ?? candidates.length);

  const eligible: (RankedRelatedCoin & { cohortKey: string })[] = candidates
    .filter((candidate) => candidate.id !== current.id && (!candidate.variantOf || isVariantFamily(current, candidate)))
    .map((candidate) => {
      const archetype = listMechanismArchetype(candidate);
      return {
        coin: candidate,
        score: scoreRelatedStablecoin(candidate, basis),
        sameCurrency: pegKey(candidate) === pegKey(basis),
        sameArchetype: basisArchetype !== null && archetype === basisArchetype,
        rank: rankOf(candidate.id),
        cohortKey: `${pegKey(candidate)}|${archetype}`,
      };
    });
  const family = eligible.filter((entry) => isVariantFamily(current, entry.coin)).sort((left, right) => left.rank - right.rank);
  // Family wrappers enter only through their reserved slots, never the tier.
  const unwrapped = eligible.filter((entry) => !entry.coin.variantOf);
  const ranked = unwrapped
    .filter((entry) => entry.score > 0 || entry.sameArchetype)
    .sort((left, right) =>
      Number(right.sameCurrency) - Number(left.sameCurrency)
      || Number(right.sameArchetype) - Number(left.sameArchetype)
      || right.score - left.score
      || left.rank - right.rank,
    );

  // Relevance tiers in ranked order; each is rotated so a sparse cohort's
  // overflow spreads across the next tier instead of always its first coins.
  const tiers: RankedRelatedCoin[][] = [];
  for (const entry of ranked) {
    const last = tiers.at(-1)?.[0];
    if (last && last.sameCurrency === entry.sameCurrency && last.sameArchetype === entry.sameArchetype && last.score === entry.score) {
      tiers.at(-1)!.push(entry);
    } else {
      tiers.push([entry]);
    }
  }
  const tier = tiers[0] ?? [];
  const rotatedTier = rotate(current.id, tier);
  const tierOf = new Map(tiers.flatMap((entries, index) => entries.map((entry) => [entry.coin.id, index] as const)));
  let groups: RankedRelatedCoin[][];
  if (current.variantOf && family.length > 0) {
    // The parent link is structural: it leads the family slots, and siblings rotate behind it.
    const parentEntry = family.find((entry) => entry.coin.id === current.variantOf);
    const siblings = family.filter((entry) => entry !== parentEntry);
    groups = [
      [...(parentEntry ? [parentEntry] : []), ...adjacentByRank(siblings, rankOf(current.id), SLOTS_PER_GROUP)],
      rotate(current.id, siblings),
      rotatedTier,
    ];
  } else {
    const ownKey = `${pegKey(current)}|${archetypeOf(current)}`;
    const cohortSize = new Map<string, number>([[ownKey, 1]]);
    const exactTierKeyOf = (coin: Pick<StablecoinMeta, "id" | "flags">, archetype: string | null) =>
      `${pegKey(coin)}|${archetype}|${coin.flags.governance}|${coin.flags.backing}`;
    const exactTierSize = new Map<string, number>([[exactTierKeyOf(current, archetypeOf(current)), 1]]);
    for (const entry of unwrapped) {
      cohortSize.set(entry.cohortKey, (cohortSize.get(entry.cohortKey) ?? 0) + 1);
      const key = `${entry.cohortKey}|${entry.coin.flags.governance}|${entry.coin.flags.backing}`;
      exactTierSize.set(key, (exactTierSize.get(key) ?? 0) + 1);
    }
    const cohort = cohortSize.get(ownKey)! > 1
      ? unwrapped.filter((entry) => entry.cohortKey === ownKey)
      : unwrapped.filter((entry) =>
        pegKey(entry.coin) === pegKey(current) && cohortSize.get(entry.cohortKey) === 1);
    // A cohort member with no exact-tier peer of its own (e.g., sole centralized
    // USD CDP) would otherwise be skipped by every exact-tier neighbor; surface an
    // immediate same-backing cohort singleton in the rotated group without displacing
    // exact-tier rank neighbors.
    const sameBackingCohort = cohort
      .filter((entry) => entry.coin.flags.backing === current.flags.backing)
      .sort((left, right) => left.rank - right.rank);
    const singletonNeighbor = adjacentByRank(sameBackingCohort, rankOf(current.id), SLOTS_PER_GROUP).filter((entry) =>
      exactTierSize.get(`${entry.cohortKey}|${entry.coin.flags.governance}|${entry.coin.flags.backing}`) === 1);
    const leaderPool = tier.slice(0, Math.max(SLOTS_PER_GROUP, Math.ceil(tier.length / LEADER_POOL_DIVISOR)));
    groups = [
      ...(callerOrder.has(current.id) ? [adjacentByTier(cohort, tierOf, rankOf(current.id), SLOTS_PER_GROUP)] : []),
      rotate(current.id, leaderPool),
      [...rotate(current.id, family).slice(0, 1), ...(callerOrder.has(current.id) ? singletonNeighbor : []), ...rotatedTier],
    ];
  }

  const taken = new Set<string>();
  const picked: StablecoinClientListMeta[] = [];
  const take = (entry: RankedRelatedCoin | undefined) => {
    if (!entry || taken.has(entry.coin.id)) return false;
    taken.add(entry.coin.id);
    picked.push(entry.coin);
    return true;
  };
  const cursors = groups.map(() => 0);
  for (let round = 0; round < SLOTS_PER_GROUP; round += 1) {
    groups.forEach((group, index) => {
      while (cursors[index] < group.length && !take(group[cursors[index]++]));
    });
  }
  for (const entry of [...tiers.flatMap((entries) => rotate(current.id, entries)), ...family]) {
    if (picked.length >= limit) break;
    take(entry);
  }
  return picked.slice(0, limit);
}

/** Issuer slug by the id convention (`<ticker>-<issuer slug>`). */
function issuerSlug(id: string): string {
  return id.slice(id.indexOf("-") + 1);
}

/**
 * Pre-launch siblings for a profile: same-issuer launches first, then same-peg
 * launches (an `OTHER` peg has no same-peg sibling). A pre-launch profile links the next same-peg launch by canonical
 * rank (wrapping), so every launch with a same-peg sibling is linked by one;
 * the rest rotate per source profile.
 */
export function getPreLaunchSiblings(
  current: Pick<StablecoinMeta, "id" | "flags">,
  limit = 3,
): StablecoinClientListMeta[] {
  const issuer = issuerSlug(current.id);
  const sameIssuer = PRE_LAUNCH_STABLECOINS.filter((coin) => coin.id !== current.id && issuerSlug(coin.id) === issuer);
  const samePeg = PRE_LAUNCH_STABLECOINS.filter((coin) =>
    coin.id !== current.id && pegKey(coin) === pegKey(current) && issuerSlug(coin.id) !== issuer);
  const ownIndex = PRE_LAUNCH_STABLECOINS.findIndex((coin) => coin.id === current.id);
  const successor = ownIndex === -1
    ? undefined
    : [...PRE_LAUNCH_STABLECOINS.slice(ownIndex + 1), ...PRE_LAUNCH_STABLECOINS.slice(0, ownIndex)]
      .find((coin) => samePeg.includes(coin));
  const rotated = rotate(current.id, samePeg.map((coin) => ({ coin }))).map((entry) => entry.coin);
  return [...new Set([...sameIssuer, ...(successor ? [successor] : []), ...rotated])].slice(0, limit);
}
