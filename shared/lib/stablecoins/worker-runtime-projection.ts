// One authority for the Worker runtime projection slices that are narrower than
// "copy the field": the registry generator writes them and Worker readers rely
// on them, so neither side may keep its own copy of these lists.
import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";
import { isRecord as isPlainObject } from "../type-guards";
import { STABLECOIN_META_FIELD_AUDIENCE, type WorkerRuntimeAudienceField } from "./field-audience";
import type { WorkerRuntimeStablecoinMeta } from "./worker-runtime-registry";

/** Assets whose reviewed V9 route inventories or reserve adapters read registry routes. */
export const WORKER_RUNTIME_ROUTE_ASSET_IDS: ReadonlySet<string> = new Set([
  "jtrsy-anemoy",
  "usdc-circle",
  "wm-m0",
  "xaut-tether",
]);

/** Route fields those inventories, their validators, and their digests read. */
export const WORKER_RUNTIME_ROUTE_FIELDS = [
  "id", "destinationChain", "contractAddress", "controllerAddress", "canonicalChain", "routeClass",
  "issuanceModel", "semantics", "riskTier", "representationId", "reviewDisposition", "failureDomainKeys",
] as const;

/** Link labels Worker readers select; the first authored link is always kept as their fallback. */
export const WORKER_RUNTIME_LINK_LABELS: ReadonlySet<string> = new Set([
  "App", "Dashboard", "Docs", "Earn", "Mint", "Portal", "Proof of Reserve", "Stake", "Transparency", "Website",
]);

/** Compact `reserveReview` slice projected for readable curated-only coins without a live-reserve feed. */
export const WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS = [
  "reviewedAt",
  "compositionAsOf",
  "scope",
  "nonLinkDispositions",
] as const;

type WorkerRuntimeFieldProjector = (coin: StablecoinMeta, projected: WorkerRuntimeStablecoinMeta) => void;

function copyOwnField<K extends WorkerRuntimeAudienceField>(key: K): WorkerRuntimeFieldProjector {
  return (coin, projected) => {
    if (Object.hasOwn(coin, key)) Object.assign(projected, { [key]: coin[key] });
  };
}

function copyNonEmptyStringField<K extends "llamaId" | "geckoId" | "cmcSlug" | "detailProvider">(
  key: K,
): WorkerRuntimeFieldProjector {
  return (coin, projected) => {
    const value = coin[key];
    if (typeof value === "string" && value.length > 0) Object.assign(projected, { [key]: value });
  };
}

function projectDeployments(
  deployments: StablecoinMeta["contracts"],
): WorkerRuntimeStablecoinMeta["contracts"] {
  return deployments?.map(({ kind, chain, address, decimals, amountEncoding }) => ({
    ...(kind != null ? { kind } : {}),
    chain,
    address,
    decimals,
    ...(amountEncoding != null ? { amountEncoding } : {}),
  }));
}

/**
 * Compile-time exhaustive over every `workerRuntime: true` field in
 * `STABLECOIN_META_FIELD_AUDIENCE`. Adding a Worker-runtime field to
 * `StablecoinMeta` without a projector fails typechecking.
 */
const WORKER_RUNTIME_FIELD_PROJECTORS = {
  blacklistabilityReview(coin, projected) {
    if (coin.blacklistabilityReview) {
      projected.blacklistabilityReview = { reviewedStatus: coin.blacklistabilityReview.reviewedStatus };
    }
  },
  bridgeRouteRisk(coin, projected) {
    if (WORKER_RUNTIME_ROUTE_ASSET_IDS.has(coin.id) && coin.bridgeRouteRisk?.routes) {
      projected.bridgeRouteRisk = {
        routes: coin.bridgeRouteRisk.routes.map((route) => Object.fromEntries(
          WORKER_RUNTIME_ROUTE_FIELDS.filter((field) => route[field] !== undefined).map((field) => [field, route[field]]),
        )) as NonNullable<WorkerRuntimeStablecoinMeta["bridgeRouteRisk"]>["routes"],
      };
    }
  },
  cmcSlug: copyNonEmptyStringField("cmcSlug"),
  collateralQuality: copyOwnField("collateralQuality"),
  commodityOunces(coin, projected) {
    if (typeof coin.commodityOunces === "number") projected.commodityOunces = coin.commodityOunces;
  },
  contracts(coin, projected) {
    if (Array.isArray(coin.contracts)) projected.contracts = projectDeployments(coin.contracts);
  },
  custodyModel: copyOwnField("custodyModel"),
  dependencies(coin, projected) {
    if (coin.dependencies) projected.dependencies = coin.dependencies.map(({ id, weight }) => ({ id, weight }));
  },
  detailProvider: copyNonEmptyStringField("detailProvider"),
  flags(coin, projected) {
    if (coin.flags.navToken === true) projected.navToken = true;
  },
  frozenAt: copyOwnField("frozenAt"),
  geckoId: copyNonEmptyStringField("geckoId"),
  id() {
    // Validated and initialized on `projected` before table dispatch.
  },
  launchDate: copyOwnField("launchDate"),
  links(coin, projected) {
    if (coin.links) {
      projected.links = coin.links
        .filter(({ label }, index) => index === 0 || WORKER_RUNTIME_LINK_LABELS.has(label))
        .map(({ label, url }) => ({ label, url }));
    }
  },
  listingStatusReview(coin, projected) {
    if (coin.listingStatusReview) projected.listingStatusReview = { changedAt: coin.listingStatusReview.changedAt };
  },
  liveReservesConfig(coin, projected) {
    if (!isPlainObject(coin.liveReservesConfig) || coin.liveReservesConfig.suspended) return;
    projected.liveReservesConfig = coin.liveReservesConfig;
    if (coin.status == null || coin.status === "active") {
      const { adapter, breakerScope } = coin.liveReservesConfig;
      if (typeof adapter === "string" && adapter.length > 0) {
        projected.liveReserveCircuitSource = `live-reserves:${
          typeof breakerScope === "string" && breakerScope.length > 0 ? breakerScope : adapter
        }`;
      }
    }
  },
  llamaId: copyNonEmptyStringField("llamaId"),
  mechanismArchetype: copyOwnField("mechanismArchetype"),
  mintAuthority(coin, projected) {
    if (!coin.mintAuthority) return;
    projected.mintAuthority = {
      mintPath: coin.mintAuthority.mintPath,
      authorityPosture: coin.mintAuthority.authorityPosture,
      ...(coin.mintAuthority.mintIncidents == null ? {} : {
        mintIncidents: coin.mintAuthority.mintIncidents.map(({ date, status, resolvedAt }) => ({
          date, status, ...(resolvedAt == null ? {} : { resolvedAt }),
        })),
      }),
    };
  },
  name() {
    // Validated and initialized on `projected` before table dispatch.
  },
  obituary(coin, projected) {
    // Cemetery, digest, and tape readers publish the complete authored obituary.
    if (coin.obituary) projected.obituary = coin.obituary;
  },
  pegReferenceId: copyOwnField("pegReferenceId"),
  pegScoreCoverage(coin, projected) {
    if (coin.pegScoreCoverage) projected.pegScoreCoverage = { startDate: coin.pegScoreCoverage.startDate };
  },
  proofOfReserves(coin, projected) {
    if (!coin.proofOfReserves) return;
    projected.proofOfReserves = {
      url: coin.proofOfReserves.url,
      ...(coin.proofOfReserves.provider == null ? {} : { provider: coin.proofOfReserves.provider }),
      // Only the tiers that name no verified report, so redemption docs never cite one as a reserve feed.
      ...(["none", "undisclosed"].includes(coin.proofOfReserves.attestorTier ?? "")
        ? { attestorTier: coin.proofOfReserves.attestorTier } : {}),
    };
  },
  protocolSlug: copyOwnField("protocolSlug"),
  reserveReview(coin, projected) {
    // Configured, non-suspended feeds need complete adapter inputs; suspended
    // feeds keep their full review so curated fallbacks stay complete. Readable
    // curated-only coins project the compact reserveReview slice needed for
    // curated reserve fallbacks and composition freshness checks.
    if (isPlainObject(coin.liveReservesConfig)) {
      if (coin.reserveReview) projected.reserveReview = coin.reserveReview;
      return;
    }
    if (
      coin.status !== "pre-launch"
      && Array.isArray(coin.reserves)
      && coin.reserves.length > 0
      && isPlainObject(coin.reserveReview)
    ) {
      const curated: Record<string, unknown> = {};
      for (const field of WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS) {
        if (Object.hasOwn(coin.reserveReview, field)) curated[field] = coin.reserveReview[field];
      }
      projected.reserveReview = curated as WorkerRuntimeStablecoinMeta["reserveReview"];
    }
  },
  reserves(coin, projected) {
    // Curated reserve fallbacks publish complete slices, not only DDR's risk mix.
    if (coin.reserves) projected.reserves = coin.reserves;
  },
  status: copyOwnField("status"),
  symbol() {
    // Validated and initialized on `projected` before table dispatch.
  },
  tradedContracts(coin, projected) {
    if (Array.isArray(coin.tradedContracts)) projected.tradedContracts = projectDeployments(coin.tradedContracts);
  },
  variantKind: copyOwnField("variantKind"),
  variantOf: copyOwnField("variantOf"),
  windDownAnnouncedAt: copyOwnField("windDownAnnouncedAt"),
  yieldConfig: copyOwnField("yieldConfig"),
} satisfies Record<WorkerRuntimeAudienceField, WorkerRuntimeFieldProjector>;

const WORKER_RUNTIME_AUDIENCE_FIELDS = (
  Object.keys(STABLECOIN_META_FIELD_AUDIENCE) as (keyof StablecoinMeta)[]
).filter((field): field is WorkerRuntimeAudienceField => STABLECOIN_META_FIELD_AUDIENCE[field].workerRuntime);

export function projectWorkerRuntimeCoin(coin: StablecoinMeta, index: number): WorkerRuntimeStablecoinMeta {
  if (typeof coin?.id !== "string" || coin.id.length === 0) {
    throw new Error(`[client-registry] Worker runtime entry ${index}: invalid or missing id`);
  }
  if (typeof coin.symbol !== "string" || coin.symbol.length === 0) {
    throw new Error(`[client-registry] Worker runtime entry ${index} (${coin.id}): invalid or missing symbol`);
  }
  if (typeof coin.name !== "string" || coin.name.length === 0) {
    throw new Error(`[client-registry] Worker runtime entry ${index} (${coin.id}): invalid or missing name`);
  }
  if (typeof coin.flags?.pegCurrency !== "string" || coin.flags.pegCurrency.length === 0) {
    throw new Error(`[client-registry] Worker runtime entry ${index} (${coin.id}): invalid or missing flags.pegCurrency`);
  }

  // Telegram alert/preset/recap modules read name and peg currency; keeping
  // them here lets the five-minute Telegram lane run without the full registry.
  const projected: WorkerRuntimeStablecoinMeta = {
    id: coin.id,
    symbol: coin.symbol,
    name: coin.name,
    pegCurrency: coin.flags.pegCurrency,
    governance: coin.flags.governance,
    flags: coin.flags,
  };
  for (const field of WORKER_RUNTIME_AUDIENCE_FIELDS) {
    WORKER_RUNTIME_FIELD_PROJECTORS[field](coin, projected);
  }
  return projected;
}
