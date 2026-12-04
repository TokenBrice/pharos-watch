import type { StablecoinClientListMeta } from "@shared/types/stablecoin-client-meta";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";

/**
 * Effective mechanism archetype of a compact client-list entry.
 *
 * The client-list build already resolves variant inheritance (including
 * `archetypeOverride`) and drops the override flag, so re-running
 * `resolveMechanismArchetype` on a list entry re-inherits the parent's
 * archetype and misclassifies every overriding variant. Read the projected
 * value directly; full metadata callers keep using the resolver.
 */
export function listMechanismArchetype(
  coin: Pick<StablecoinClientListMeta, "mechanismArchetype">,
): MechanismArchetype | null {
  return coin.mechanismArchetype ?? null;
}
