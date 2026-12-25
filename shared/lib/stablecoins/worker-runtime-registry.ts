import workerRuntimeAsset from "../../data/stablecoins/coins.worker-runtime.generated.json";
import type { BridgeRouteDeployment } from "../../types/stablecoin-meta-control-schemas";
import type { ContractDeployment } from "../../types/stablecoin-meta-primitives";
import type { PegCurrency } from "../../types/core";
import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";
import type { StablecoinStatus } from "../../types/stablecoin-taxonomy";
import { buildStablecoinRegistryIndexes } from "./registry-indexes";
import type {
  WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS,
  WORKER_RUNTIME_ROUTE_FIELDS,
} from "./worker-runtime-projection";
import {
  isActiveStablecoinMeta,
  isDelistedStablecoinMeta,
  isFrozenStablecoinMeta,
  isPreLaunchStablecoinMeta,
  isQuarantinedStablecoinMeta,
  isReadableStablecoinMeta,
} from "./status";

type WorkerRuntimeBridgeRoute = Pick<BridgeRouteDeployment, (typeof WORKER_RUNTIME_ROUTE_FIELDS)[number]>;
type WorkerRuntimeReserveReview = Pick<
  NonNullable<StablecoinMeta["reserveReview"]>,
  (typeof WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS)[number]
> & Partial<NonNullable<StablecoinMeta["reserveReview"]>>;

export interface WorkerRuntimeStablecoinMeta {
  id: string;
  symbol: string;
  name: string;
  llamaId?: string;
  geckoId?: string;
  cmcSlug?: string;
  detailProvider?: StablecoinMeta["detailProvider"];
  pegCurrency: PegCurrency;
  governance: string;
  navToken?: boolean;
  commodityOunces?: number;
  status?: StablecoinStatus;
  contracts?: ContractDeployment[];
  tradedContracts?: ContractDeployment[];
  liveReserveCircuitSource?: string;
  liveReservesConfig?: StablecoinMeta["liveReservesConfig"];
  /** Full review for configured/suspended live feeds; compact slice for readable curated-only coins. */
  reserveReview?: WorkerRuntimeReserveReview;
  variantOf?: StablecoinMeta["variantOf"];
  variantKind?: StablecoinMeta["variantKind"];
  yieldConfig?: StablecoinMeta["yieldConfig"];
  pegReferenceId?: StablecoinMeta["pegReferenceId"];
  protocolSlug?: StablecoinMeta["protocolSlug"];
  launchDate?: StablecoinMeta["launchDate"];
  listingStatusReview?: Pick<NonNullable<StablecoinMeta["listingStatusReview"]>, "changedAt">;
  pegScoreCoverage?: Pick<NonNullable<StablecoinMeta["pegScoreCoverage"]>, "startDate">;
  /** `attestorTier` is present only when it records that no verified reserve report exists. */
  proofOfReserves?: Pick<NonNullable<StablecoinMeta["proofOfReserves"]>, "url" | "provider">
    & Partial<Pick<NonNullable<StablecoinMeta["proofOfReserves"]>, "attestorTier">>;
  /** The first authored link plus `WORKER_RUNTIME_LINK_LABELS`, in authored order. */
  links?: Pick<NonNullable<StablecoinMeta["links"]>[number], "label" | "url">[];
  flags: StablecoinMeta["flags"];
  mechanismArchetype?: StablecoinMeta["mechanismArchetype"];
  windDownAnnouncedAt?: string;
  collateralQuality?: StablecoinMeta["collateralQuality"];
  custodyModel?: StablecoinMeta["custodyModel"];
  mintAuthority?: Pick<NonNullable<StablecoinMeta["mintAuthority"]>, "mintPath" | "authorityPosture"> & {
    mintIncidents?: Pick<NonNullable<NonNullable<StablecoinMeta["mintAuthority"]>["mintIncidents"]>[number],
      "date" | "status" | "resolvedAt">[];
  };
  reserves?: StablecoinMeta["reserves"];
  blacklistabilityReview?: Pick<NonNullable<StablecoinMeta["blacklistabilityReview"]>, "reviewedStatus">;
  /** Present for `WORKER_RUNTIME_ROUTE_ASSET_IDS` only. */
  bridgeRouteRisk?: { routes?: WorkerRuntimeBridgeRoute[] };
  dependencies?: Pick<NonNullable<StablecoinMeta["dependencies"]>[number], "id" | "weight">[];
  frozenAt?: string;
  obituary?: StablecoinMeta["obituary"];
}

/**
 * The metadata view both catalogs satisfy: shared readers typed with it accept
 * full `StablecoinMeta` rows and Worker runtime rows without widening either.
 */
export type WorkerStablecoinMetaView = Omit<
  WorkerRuntimeStablecoinMeta,
  "pegCurrency" | "governance" | "navToken" | "liveReserveCircuitSource"
>;

/** Configured feeds retain the complete adapter input slice and full reserveReview in the projection. */
export type WorkerLiveReserveStablecoinMeta = Omit<WorkerRuntimeStablecoinMeta, "liveReservesConfig" | "reserveReview">
  & {
    liveReservesConfig: NonNullable<StablecoinMeta["liveReservesConfig"]>;
    reserveReview?: StablecoinMeta["reserveReview"];
  };

export function hasWorkerLiveReserves(
  coin: WorkerRuntimeStablecoinMeta,
): coin is WorkerLiveReserveStablecoinMeta {
  return coin.liveReservesConfig != null;
}

const registry = buildStablecoinRegistryIndexes(workerRuntimeAsset as WorkerRuntimeStablecoinMeta[], {
  isActive: isActiveStablecoinMeta,
  lifecyclePredicates: {
    preLaunch: isPreLaunchStablecoinMeta,
    frozen: isFrozenStablecoinMeta,
    quarantined: isQuarantinedStablecoinMeta,
    delisted: isDelistedStablecoinMeta,
    readable: isReadableStablecoinMeta,
  },
});

export const WORKER_TRACKED_STABLECOINS = registry.tracked.stablecoins as WorkerRuntimeStablecoinMeta[];

export const WORKER_TRACKED_META_BY_ID: ReadonlyMap<string, WorkerRuntimeStablecoinMeta> = registry.tracked.metaById;

export const WORKER_TRACKED_IDS: ReadonlySet<string> = registry.tracked.ids;

export const WORKER_ACTIVE_STABLECOINS: readonly WorkerRuntimeStablecoinMeta[] = registry.active.stablecoins;

export const WORKER_ACTIVE_IDS: ReadonlySet<string> = registry.active.ids;

export const WORKER_ACTIVE_META_BY_ID: ReadonlyMap<string, WorkerRuntimeStablecoinMeta> = registry.active.metaById;

export const WORKER_PRE_LAUNCH_STABLECOINS: readonly WorkerRuntimeStablecoinMeta[] =
  registry.lifecycle.preLaunch.stablecoins;

export const WORKER_FROZEN_STABLECOINS: readonly WorkerRuntimeStablecoinMeta[] = registry.lifecycle.frozen.stablecoins;

export const WORKER_FROZEN_IDS: ReadonlySet<string> = registry.lifecycle.frozen.ids;

export const WORKER_FROZEN_META_BY_ID: ReadonlyMap<string, WorkerRuntimeStablecoinMeta> =
  registry.lifecycle.frozen.metaById;

export const WORKER_READABLE_IDS: ReadonlySet<string> = registry.lifecycle.readable.ids;

export const WORKER_READABLE_META_BY_ID: ReadonlyMap<string, WorkerRuntimeStablecoinMeta> =
  registry.lifecycle.readable.metaById;

export const WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES: readonly string[] = [
  ...new Set(
    WORKER_ACTIVE_STABLECOINS
      .map((stablecoin) => stablecoin.liveReserveCircuitSource)
      .filter((source): source is string => source != null),
  ),
];
