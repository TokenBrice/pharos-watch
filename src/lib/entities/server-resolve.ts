import aliasesFile from "@shared/data/entities/aliases.json";
import corporateGroupsFile from "@shared/data/entities/corporate-groups.json";
import entitiesFile from "@shared/data/entities/entities.json";
import dispositionsFile from "@shared/data/entities/non-entity-dispositions.json";
import {
  CLIENT_ENTITY_BY_ID,
  getClientEntityLinksForCoin,
} from "@shared/lib/entities/client-registry";
import { createEntityResolver } from "@shared/lib/entities/resolve";
import { isEntityHubIndexable } from "@/lib/entities/entity-indexing";
import type {
  AliasSurface,
  CanonicalEntity,
  CorporateGroup,
  EntityAliasBinding,
  NonEntityDisposition,
} from "@shared/types/entities";

/**
 * Server-only exact entity resolver for detail-page projections.
 *
 * NEVER import this module from a `"use client"` component or any shared module
 * bundled into client chunks: it loads the full `entities.json` and `aliases.json`
 * registries so server projections can pass compact `entityId` strings to the client.
 */
export interface ResolvedDirectEntity {
  readonly id: string;
  readonly displayName: string;
}

let cachedResolver: ReturnType<typeof createEntityResolver> | null = null;

function getServerEntityResolver(): ReturnType<typeof createEntityResolver> {
  if (!cachedResolver) {
    cachedResolver = createEntityResolver({
      groups: corporateGroupsFile.groups as readonly CorporateGroup[],
      entities: entitiesFile.entities as readonly CanonicalEntity[],
      aliases: aliasesFile.aliases as readonly EntityAliasBinding[],
      dispositions: dispositionsFile.dispositions as readonly NonEntityDisposition[],
    });
  }
  return cachedResolver;
}

/**
 * Exact, coin-scoped, direct-exposure-only entity lookup.
 *
 * Admits only `status === "entity"` bindings whose `exposureLayer === "direct"`.
 * Look-through/borrower-collateral bindings, non-entity dispositions, and
 * unresolved strings always return `undefined` (zero fuzzy matching, zero
 * ring-fencing leaks).
 */
export function resolveDirectEntity(
  surface: AliasSurface,
  raw: string | null | undefined,
  coinId: string,
): ResolvedDirectEntity | undefined {
  if (!raw) return undefined;
  const result = getServerEntityResolver().resolve(surface, raw, {
    coinId,
    allowedExposureLayers: ["direct"],
  });
  if (result.status !== "entity" || result.exposureLayer !== "direct") return undefined;
  return {
    id: result.entity.id,
    displayName: result.entity.displayName,
  };
}

export function resolveDirectEntityId(
  surface: AliasSurface,
  raw: string | null | undefined,
  coinId: string,
): string | undefined {
  return resolveDirectEntity(surface, raw, coinId)?.id;
}

/**
 * Direct GENIUS/MiCA issuer entities for a coin whose `/entities/[slug]/` hub is
 * indexable. Resolved server-side so client detail cards never pull the entity
 * or loan-collateral registries into browser bundles.
 */
export function resolveIndexableIssuerEntities(coinId: string): readonly ResolvedDirectEntity[] {
  const seen = new Set<string>();
  const issuers: ResolvedDirectEntity[] = [];
  for (const link of getClientEntityLinksForCoin(coinId)) {
    if (link.exposureLayer !== "direct") continue;
    if (!link.surfaces.includes("genius-issuer") && !link.surfaces.includes("mica-issuer")) continue;
    if (seen.has(link.entityId) || !isEntityHubIndexable(link.entityId)) continue;
    const entity = CLIENT_ENTITY_BY_ID.get(link.entityId);
    if (!entity) continue;
    seen.add(link.entityId);
    issuers.push({ id: entity.id, displayName: entity.displayName });
  }
  return issuers;
}
