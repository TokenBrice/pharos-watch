import type {
  AliasConfidence,
  AliasSurface,
  CanonicalEntity,
  CorporateGroup,
  EntityAliasBinding,
  EntityShareBasis,
  ExposureLayer,
  NonEntityDisposition,
} from "../../types/entities";
import { normalizeAliasRaw } from "./normalize";

export const SCORING_CUSTODIAN_ROLES: ReadonlySet<string> = new Set(["custodian", "subcustodian", "bank"]);

type EntityIdentity = Pick<CanonicalEntity, "id" | "roles" | "corporateGroupId">;
type DispositionKey = Pick<NonEntityDisposition, "raw" | "surfaces" | "scopeCoinIds" | "disposition">;

interface EntityRegistryDataset<E = CanonicalEntity, D = NonEntityDisposition> {
  readonly groups: readonly CorporateGroup[];
  readonly entities: readonly E[];
  readonly aliases: readonly EntityAliasBinding[];
  readonly dispositions: readonly D[];
}

interface ResolveEntityOptions {
  /** Coin ID for coin-scoped alias/disposition lookup. */
  readonly coinId?: string;
  /**
   * When true, only `confidence === "verified"` AND `exposureLayer === "direct"`
   * bindings may resolve to a canonical entity. Probable, look-through, and
   * borrower-collateral bindings return `{ status: "ineligible-for-scoring" }`.
   */
  readonly scoringEligibleOnly?: boolean;
  /** Optional explicit filter on exposureLayer (e.g. `"direct"` for direct custodian maps). */
  readonly allowedExposureLayers?: readonly ExposureLayer[];
}

type EntityResolutionResult<E, D> =
  | {
      readonly status: "entity";
      readonly entity: E;
      readonly binding: EntityAliasBinding;
      readonly exposureLayer: ExposureLayer;
      readonly confidence: AliasConfidence;
    }
  | {
      readonly status: "non-entity";
      readonly disposition: D;
    }
  | {
      readonly status: "ineligible-for-scoring";
      readonly entity: E;
      readonly binding: EntityAliasBinding;
      readonly reason: "unverified-confidence" | "non-direct-exposure-layer";
    }
  | {
      readonly status: "unresolved";
    };

interface CustodyShareInput {
  readonly providerSharePct: number | null | undefined;
  readonly totalProvidersCount: number;
  readonly knownUnknownExposurePct: number | null | undefined;
}

interface CustodyShareClassification {
  readonly sharePct: number | null;
  readonly shareBasis: EntityShareBasis;
  readonly wholeBookSingleProvider: boolean;
}

/**
 * ADR-28 no-invented-shares classification for a custody provider row.
 *
 * Rules:
 * - Explicit numeric `providerSharePct` -> preserves exact share; `wholeBookSingleProvider`
 *   holds iff `providerSharePct >= 99.5`.
 * - Missing `providerSharePct` -> `sharePct` ALWAYS stays `null` (never `100 / N`, never `0`).
 * - `wholeBookSingleProvider: true` without explicit `providerSharePct` requires
 *   `totalProvidersCount === 1` AND explicit `knownUnknownExposurePct === 0`
 *   (NEVER `knownUnknownExposurePct ?? 0 === 0`).
 */
export function classifyCustodyShare(input: CustodyShareInput): CustodyShareClassification {
  const { providerSharePct, totalProvidersCount, knownUnknownExposurePct } = input;
  if (typeof providerSharePct === "number" && Number.isFinite(providerSharePct)) {
    return {
      sharePct: providerSharePct,
      shareBasis: "explicit-provider-share",
      wholeBookSingleProvider: providerSharePct >= 99.5,
    };
  }
  if (totalProvidersCount === 1 && knownUnknownExposurePct === 0) {
    return {
      sharePct: null,
      shareBasis: "single-named-provider-no-explicit-pct",
      wholeBookSingleProvider: true,
    };
  }
  return {
    sharePct: null,
    shareBasis: "unmeasured",
    wholeBookSingleProvider: false,
  };
}

interface EntityResolver<E, D> {
  readonly entitiesById: ReadonlyMap<string, E>;
  readonly groupsById: ReadonlyMap<string, CorporateGroup>;
  readonly entitiesByGroupId: ReadonlyMap<string, readonly E[]>;
  resolve(surface: AliasSurface, raw: string, options?: ResolveEntityOptions): EntityResolutionResult<E, D>;
  resolveCustodyProvider(raw: string, coinId: string, options?: { scoringEligibleOnly?: boolean }): EntityResolutionResult<E, D>;
  resolveDirectCustodyProvider(raw: string, coinId: string): EntityResolutionResult<E, D>;
  resolveForScoring(surface: AliasSurface, raw: string, coinId?: string): EntityResolutionResult<E, D>;
}

function scopedKey(surface: AliasSurface, normalizedRaw: string, coinId: string): string {
  return `${surface}\0${normalizedRaw}\0${coinId}`;
}

function unscopedKey(surface: AliasSurface, normalizedRaw: string): string {
  return `${surface}\0${normalizedRaw}`;
}

export function createEntityResolver(dataset: EntityRegistryDataset) {
  return createResolver(dataset);
}

export function createCustodyEntityResolver(dataset: Omit<EntityRegistryDataset<EntityIdentity, DispositionKey>, "groups">) {
  return createResolver({ ...dataset, groups: [] });
}

function createResolver<E extends EntityIdentity, D extends DispositionKey>(
  dataset: EntityRegistryDataset<E, D>,
): EntityResolver<E, D> {
  const entitiesById = new Map<string, E>();
  for (const entity of dataset.entities) {
    entitiesById.set(entity.id, entity);
  }

  const groupsById = new Map<string, CorporateGroup>();
  for (const group of dataset.groups) {
    groupsById.set(group.groupId, group);
  }

  const entitiesByGroupId = new Map<string, E[]>();
  for (const entity of dataset.entities) {
    if (!entity.corporateGroupId) continue;
    const list = entitiesByGroupId.get(entity.corporateGroupId) ?? [];
    list.push(entity);
    entitiesByGroupId.set(entity.corporateGroupId, list);
  }

  const scopedAliases = new Map<string, EntityAliasBinding>();
  const unscopedAliases = new Map<string, EntityAliasBinding>();
  for (const binding of dataset.aliases) {
    const normalized = normalizeAliasRaw(binding.raw);
    for (const surface of binding.surfaces) {
      if (binding.scopeCoinIds && binding.scopeCoinIds.length > 0) {
        for (const coinId of binding.scopeCoinIds) {
          scopedAliases.set(scopedKey(surface, normalized, coinId), binding);
        }
      } else {
        unscopedAliases.set(unscopedKey(surface, normalized), binding);
      }
    }
  }

  const scopedDispositions = new Map<string, D>();
  const unscopedDispositions = new Map<string, D>();
  for (const disposition of dataset.dispositions) {
    const normalized = normalizeAliasRaw(disposition.raw);
    for (const surface of disposition.surfaces) {
      if (disposition.scopeCoinIds && disposition.scopeCoinIds.length > 0) {
        for (const coinId of disposition.scopeCoinIds) {
          scopedDispositions.set(scopedKey(surface, normalized, coinId), disposition);
        }
      } else {
        unscopedDispositions.set(unscopedKey(surface, normalized), disposition);
      }
    }
  }

  function applyBindingFilters(
    binding: EntityAliasBinding,
    options: ResolveEntityOptions | undefined,
  ): EntityResolutionResult<E, D> {
    const entity = entitiesById.get(binding.entityId);
    if (!entity) return { status: "unresolved" };
    if (options?.scoringEligibleOnly) {
      if (binding.exposureLayer !== "direct") {
        return {
          status: "ineligible-for-scoring",
          entity,
          binding,
          reason: "non-direct-exposure-layer",
        };
      }
      if (binding.confidence !== "verified") {
        return {
          status: "ineligible-for-scoring",
          entity,
          binding,
          reason: "unverified-confidence",
        };
      }
    }
    if (
      options?.allowedExposureLayers &&
      !options.allowedExposureLayers.includes(binding.exposureLayer)
    ) {
      return {
        status: "ineligible-for-scoring",
        entity,
        binding,
        reason: "non-direct-exposure-layer",
      };
    }
    return {
      status: "entity",
      entity,
      binding,
      exposureLayer: binding.exposureLayer,
      confidence: binding.confidence,
    };
  }

  function resolve(
    surface: AliasSurface,
    raw: string,
    options?: ResolveEntityOptions,
  ): EntityResolutionResult<E, D> {
    const normalized = normalizeAliasRaw(raw);
    if (!normalized) return { status: "unresolved" };

    if (options?.coinId) {
      const scopedAlias = scopedAliases.get(scopedKey(surface, normalized, options.coinId));
      if (scopedAlias) return applyBindingFilters(scopedAlias, options);
      const scopedDisposition = scopedDispositions.get(scopedKey(surface, normalized, options.coinId));
      if (scopedDisposition) return { status: "non-entity", disposition: scopedDisposition };
    }

    const unscopedAlias = unscopedAliases.get(unscopedKey(surface, normalized));
    if (unscopedAlias) return applyBindingFilters(unscopedAlias, options);

    const unscopedDisposition = unscopedDispositions.get(unscopedKey(surface, normalized));
    if (unscopedDisposition) return { status: "non-entity", disposition: unscopedDisposition };

    return { status: "unresolved" };
  }

  return {
    entitiesById,
    groupsById,
    entitiesByGroupId,
    resolve,
    resolveCustodyProvider(raw, coinId, options) {
      return resolve("custody-provider", raw, {
        coinId,
        scoringEligibleOnly: options?.scoringEligibleOnly,
      });
    },
    resolveDirectCustodyProvider(raw, coinId) {
      return resolve("custody-provider", raw, {
        coinId,
        allowedExposureLayers: ["direct"],
      });
    },
    resolveForScoring(surface, raw, coinId) {
      return resolve(surface, raw, {
        coinId,
        scoringEligibleOnly: true,
      });
    },
  };
}
