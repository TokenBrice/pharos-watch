import entitiesFile from "../../data/entities/entities.json";
import type { CanonicalEntitiesFile, CanonicalEntity } from "../../types/entities";

const ENTITIES_DATA = entitiesFile as unknown as CanonicalEntitiesFile;

export const CANONICAL_ENTITIES: readonly CanonicalEntity[] = ENTITIES_DATA.entities;

export const CANONICAL_ENTITY_BY_ID: ReadonlyMap<string, CanonicalEntity> = new Map(
  CANONICAL_ENTITIES.map((entity) => [entity.id, entity]),
);
