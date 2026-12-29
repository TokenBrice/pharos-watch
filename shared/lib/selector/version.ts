/**
 * Shared Selector version stamp.
 *
 * Bump when weights, exclusion rules, or deterministic engine behavior change.
 */
export const SELECTOR_VERSION = "selector-v2.17";

const LEGACY_VERSIONS = [
  "selector-v1.0",
  "selector-v1.2",
  "selector-v1.3",
  "selector-v1.5",
  "selector-v1.6",
  "selector-v1.7",
  "selector-v1.8",
  "selector-v1.9",
  "selector-v1.91",
  "selector-v1.92",
] as const;

// v2.0 re-based the component and critical sets. Until v2.16 Treasury
// snapshots retained the bluechip slot and must replay their stored vector.
const STORED_TREASURY_VERSIONS = [
  "selector-v2.0",
  "selector-v2.1",
  "selector-v2.2",
  "selector-v2.3",
  "selector-v2.4",
  "selector-v2.5",
  "selector-v2.6",
  "selector-v2.7",
  "selector-v2.8",
  "selector-v2.9",
  "selector-v2.10",
  "selector-v2.11",
  "selector-v2.12",
  "selector-v2.13",
  "selector-v2.14",
  "selector-v2.15",
] as const;

const CURRENT_VECTOR_VERSIONS = [
  "selector-v2.16",
  SELECTOR_VERSION,
] as const;

const CURRENT_GENERATION = [...STORED_TREASURY_VERSIONS, ...CURRENT_VECTOR_VERSIONS] as const;

/** Persisted snapshot contracts in release order. */
export const SELECTOR_SNAPSHOT_SUPPORTED_ENGINE_VERSIONS = [...LEGACY_VERSIONS, ...CURRENT_GENERATION] as const;
export const CURRENT_GENERATION_ENGINE_VERSIONS: ReadonlySet<string> = new Set(CURRENT_GENERATION);
export const STORED_TREASURY_WEIGHT_ENGINE_VERSIONS: ReadonlySet<string> = new Set(STORED_TREASURY_VERSIONS);
