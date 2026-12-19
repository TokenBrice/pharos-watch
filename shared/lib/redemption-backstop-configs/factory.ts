import { redemptionRouteId } from "../redemption-route-identity";
import {
  cloneRedemptionBackstopConfig,
  documentedBoundSupplyFull,
  type RedemptionBackstopConfig,
  withTrackedReviewedDocs,
} from "./shared";

export interface RedemptionBackstopRegistryEntry {
  id: string;
  config: RedemptionBackstopConfig;
  sourceFilePath?: string;
}

export interface RedemptionBackstopReviewedDocsPatch {
  stablecoinIds: readonly string[];
  reviewedAt?: string;
}

export interface FinalizedRedemptionBackstopRegistry { entries: readonly RedemptionBackstopRegistryEntry[] }

export function defineBackstopRegistry(
  entries: readonly RedemptionBackstopRegistryEntry[],
): Record<string, RedemptionBackstopConfig> {
  const configs: Record<string, RedemptionBackstopConfig> = {};

  for (const entry of entries) {
    const hasExistingConfig = Object.prototype.hasOwnProperty.call(configs, entry.id);
    if (hasExistingConfig) {
      throw new Error(`Redemption backstop config "${entry.id}" is duplicated.`);
    }
    if (entry.config.routeSuspension &&
        entry.config.routeSuspension.routeId !== redemptionRouteId(entry.id, entry.config.routeFamily)) {
      throw new Error(`Redemption suspension for "${entry.id}" must name its exact configured route.`);
    }

    configs[entry.id] = cloneRedemptionBackstopConfig(entry.config);
  }

  return configs;
}

/** Finish reviewed-doc defaults before exposing either entries or their registry. */
export function finalizeBackstopRegistry(
  entries: readonly RedemptionBackstopRegistryEntry[],
  reviewedDocsPatches: readonly RedemptionBackstopReviewedDocsPatch[] = [],
): FinalizedRedemptionBackstopRegistry {
  const reviewedAtById = new Map<string, string | undefined>();
  for (const patch of reviewedDocsPatches) {
    for (const stablecoinId of patch.stablecoinIds) reviewedAtById.set(stablecoinId, patch.reviewedAt);
  }

  const configs = defineBackstopRegistry(entries.map((entry) => ({
    ...entry,
    config: reviewedAtById.has(entry.id)
      ? withTrackedReviewedDocs(entry.config, entry.id, reviewedAtById.get(entry.id))
      : entry.config,
  })));

  for (const stablecoinId of reviewedAtById.keys()) {
    if (!configs[stablecoinId]) {
      throw new Error(
        `Missing redemption backstop config for stablecoin id "${stablecoinId}" while applying tracked reviewed docs`,
      );
    }
  }

  return {
    entries: entries.map((entry) => ({ ...entry, config: configs[entry.id]! })),
  };
}

export function configsFromBackstopEntries(
  entries: readonly RedemptionBackstopRegistryEntry[],
): Record<string, RedemptionBackstopConfig> {
  const configs = new Map<string, RedemptionBackstopConfig>();
  for (const entry of entries) {
    if (configs.has(entry.id)) {
      throw new Error(`Redemption backstop config "${entry.id}" is duplicated.`);
    }
    configs.set(entry.id, entry.config);
  }
  return Object.fromEntries(configs);
}

/**
 * Fan out one base config to an array of RedemptionBackstopRegistryEntry values.
 * Use this inside defineBackstopRegistry to register multiple ids sharing the same config.
 * For plain-object merges outside the registry, use expandIds() in shared.ts instead.
 */
export function defineBatch(
  ids: readonly string[],
  config: RedemptionBackstopConfig,
  options?: { sourceFilePath?: string },
): RedemptionBackstopRegistryEntry[] {
  return ids.map((id) => ({
    id,
    config,
    ...(options?.sourceFilePath ? { sourceFilePath: options.sourceFilePath } : {}),
  }));
}

/** Family defaults, then reviewed terms, then route-specific overrides, in wire order. */
export function createRedemptionConfigBuilders(base: RedemptionBackstopConfig) {
  function define(overrides: Partial<RedemptionBackstopConfig>): RedemptionBackstopConfig {
    return { ...base, ...overrides };
  }
  function reviewed(reviewedAt: string, overrides: Partial<RedemptionBackstopConfig>): RedemptionBackstopConfig {
    return define({ ...documentedBoundSupplyFull(reviewedAt), ...overrides });
  }
  return { define, reviewed };
}

/** Build a plain config map from explicit per-id family rows. */
export function defineConfigFamily<Row extends { id: string }>(
  rows: readonly Row[],
  build: (row: Row) => RedemptionBackstopConfig,
): Record<string, RedemptionBackstopConfig> {
  const configs = new Map<string, RedemptionBackstopConfig>();
  for (const row of rows) {
    if (configs.has(row.id)) {
      throw new Error(`Redemption backstop config "${row.id}" is duplicated in family rows.`);
    }
    configs.set(row.id, cloneRedemptionBackstopConfig(build(row)));
  }
  return Object.fromEntries(configs);
}

/**
 * Build registry entries from a `Record<id, config>`, optionally attaching a
 * `sourceFilePath`. Omit it when entries live in the manifest module's own file.
 */
export function defineRecordEntries(
  configs: Record<string, RedemptionBackstopConfig>,
  options: {
    sourceFilePath?: string;
  } = {},
): RedemptionBackstopRegistryEntry[] {
  return Object.entries(configs).map(([id, config]) => ({
    id,
    config,
    ...(options.sourceFilePath ? { sourceFilePath: options.sourceFilePath } : {}),
  }));
}
