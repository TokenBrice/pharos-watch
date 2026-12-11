import type {
  StablecoinClientListMeta,
} from "../../types/stablecoin-client-meta";
import clientListAsset from "../../data/stablecoins/coins.client.list.generated.json";
import { decodeClientList } from "./client-list";
import { buildStablecoinRegistryIndexes } from "./registry-indexes";
import { isActiveStablecoinMeta } from "./status";

/**
 * Eager client-side stablecoin list.
 *
 * The list contains identity, lifecycle, filter, chain, and compact badge
 * fields only. Reserve, compliance, yield, and review evidence is emitted as
 * one JSON file per coin and loaded through `client-detail.ts`.
 */

// Generation verifies canonical order, so the client needs no second copy of every ID.
const registry = buildStablecoinRegistryIndexes(decodeClientList(clientListAsset), {
  isActive: isActiveStablecoinMeta,
});

/** Tracked stablecoins in canonical market-cap order (compact list projection). */
export const CLIENT_TRACKED_STABLECOINS: readonly StablecoinClientListMeta[] = registry.tracked.stablecoins;

export const CLIENT_TRACKED_META_BY_ID: ReadonlyMap<string, StablecoinClientListMeta> = registry.tracked.metaById;

/** Set of all tracked stablecoin IDs, across every lifecycle state. */
export const CLIENT_TRACKED_IDS: ReadonlySet<string> = registry.tracked.ids;

/** Active stablecoins (excludes every non-active lifecycle state). */
export const CLIENT_ACTIVE_STABLECOINS: readonly StablecoinClientListMeta[] = registry.active.stablecoins;

export const CLIENT_ACTIVE_IDS: ReadonlySet<string> = registry.active.ids;

export const CLIENT_ACTIVE_META_BY_ID: ReadonlyMap<string, StablecoinClientListMeta> = registry.active.metaById;


export type {
  StablecoinClientDetailMeta,
  StablecoinClientListMeta,
  StablecoinClientMeta,
} from "../../types/stablecoin-client-meta";
