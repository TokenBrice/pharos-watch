import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";
import type { WorkerRuntimeStablecoinMeta } from "./worker-runtime-registry";

export interface FieldAudience<K extends keyof StablecoinMeta = keyof StablecoinMeta> {
  readonly v9: boolean;
  readonly pages: boolean;
  readonly workerRuntime: K extends keyof WorkerRuntimeStablecoinMeta ? true : false;
}

/**
 * Coin JSON change routing is conservative. A false flag is an explicit
 * exemption for that lane. Worker runtime includes partial/conditional slices.
 * Sidecar paths have separate routing rules.
 */
export const STABLECOIN_META_FIELD_AUDIENCE = {
  announcedDate: { v9: false, pages: true, workerRuntime: false },
  archetypeOverride: { v9: true, pages: true, workerRuntime: false },
  blacklistabilityReview: { v9: true, pages: true, workerRuntime: true },
  brand: { v9: true, pages: true, workerRuntime: false },
  bridgeRouteRisk: { v9: true, pages: true, workerRuntime: true },
  cmcSlug: { v9: false, pages: true, workerRuntime: true },
  collateral: { v9: false, pages: true, workerRuntime: false },
  collateralQuality: { v9: true, pages: true, workerRuntime: true },
  commodityOunces: { v9: true, pages: true, workerRuntime: true },
  contracts: { v9: true, pages: true, workerRuntime: true },
  custodyModel: { v9: true, pages: true, workerRuntime: true },
  custodyProfile: { v9: true, pages: true, workerRuntime: false },
  dateHistory: { v9: false, pages: true, workerRuntime: false },
  dependencies: { v9: true, pages: true, workerRuntime: true },
  dependencyReview: { v9: true, pages: true, workerRuntime: false },
  detailProvider: { v9: true, pages: true, workerRuntime: true },
  exitMechanism: { v9: false, pages: false, workerRuntime: false },
  expectedLaunchDate: { v9: false, pages: true, workerRuntime: false },
  featuredContent: { v9: false, pages: true, workerRuntime: false },
  flags: { v9: true, pages: true, workerRuntime: true },
  frozenAt: { v9: true, pages: true, workerRuntime: true },
  geckoId: { v9: false, pages: true, workerRuntime: true },
  genius: { v9: true, pages: true, workerRuntime: false },
  governanceQuality: { v9: false, pages: true, workerRuntime: false },
  id: { v9: true, pages: true, workerRuntime: true },
  identifiers: { v9: false, pages: true, workerRuntime: false },
  implementationLaunchDate: { v9: true, pages: true, workerRuntime: false },
  infrastructures: { v9: false, pages: true, workerRuntime: false },
  jurisdiction: { v9: false, pages: true, workerRuntime: false },
  launchDate: { v9: true, pages: true, workerRuntime: true },
  launchPhase: { v9: false, pages: true, workerRuntime: false },
  launchPhaseDetail: { v9: false, pages: true, workerRuntime: false },
  links: { v9: true, pages: true, workerRuntime: true },
  listingStatusReview: { v9: false, pages: true, workerRuntime: true },
  liveReservesConfig: { v9: true, pages: true, workerRuntime: true },
  llamaId: { v9: true, pages: true, workerRuntime: true },
  marketAvailability: { v9: false, pages: true, workerRuntime: false },
  mechanismArchetype: { v9: true, pages: true, workerRuntime: true },
  mechanismArchetypeReview: { v9: true, pages: true, workerRuntime: false },
  mica: { v9: true, pages: true, workerRuntime: false },
  milestones: { v9: false, pages: true, workerRuntime: false },
  mintAuthority: { v9: true, pages: true, workerRuntime: true },
  name: { v9: true, pages: true, workerRuntime: true },
  notices: { v9: false, pages: true, workerRuntime: false },
  obituary: { v9: false, pages: true, workerRuntime: true },
  oneLiner: { v9: false, pages: true, workerRuntime: false },
  oracleRisk: { v9: true, pages: true, workerRuntime: false },
  parentBackingInheritance: { v9: true, pages: false, workerRuntime: false },
  pegMechanism: { v9: false, pages: true, workerRuntime: false },
  pegReferenceId: { v9: true, pages: true, workerRuntime: true },
  pegScoreCoverage: { v9: false, pages: false, workerRuntime: true },
  priceBasis: { v9: false, pages: false, workerRuntime: false },
  proofOfReserves: { v9: true, pages: true, workerRuntime: true },
  protocolSlug: { v9: true, pages: true, workerRuntime: true },
  reserveReview: { v9: true, pages: true, workerRuntime: true },
  reserves: { v9: true, pages: true, workerRuntime: true },
  status: { v9: true, pages: true, workerRuntime: true },
  symbol: { v9: true, pages: true, workerRuntime: true },
  tradedContracts: { v9: true, pages: true, workerRuntime: true },
  variantKind: { v9: true, pages: true, workerRuntime: true },
  variantOf: { v9: true, pages: true, workerRuntime: true },
  windDownAnnouncedAt: { v9: false, pages: false, workerRuntime: true },
  windDownSourceUrl: { v9: false, pages: false, workerRuntime: false },
  wrapperOperator: { v9: true, pages: false, workerRuntime: false },
  yieldConfig: { v9: false, pages: true, workerRuntime: true },
} as const satisfies { [K in keyof StablecoinMeta]-?: FieldAudience<K> };

export type WorkerRuntimeAudienceField = {
  [K in keyof typeof STABLECOIN_META_FIELD_AUDIENCE]:
    (typeof STABLECOIN_META_FIELD_AUDIENCE)[K]["workerRuntime"] extends true ? K : never;
}[keyof typeof STABLECOIN_META_FIELD_AUDIENCE];

type PagesField = {
  [K in keyof typeof STABLECOIN_META_FIELD_AUDIENCE]: (typeof STABLECOIN_META_FIELD_AUDIENCE)[K]["pages"] extends true ? K : never
}[keyof typeof STABLECOIN_META_FIELD_AUDIENCE];

/** Browser projections may only select fields that trigger a Pages rebuild. */
export type PagesStablecoinMeta = Pick<StablecoinMeta, PagesField>;

function excludedKeys(lane: "v9" | "pages"): ReadonlySet<string> {
  return new Set(Object.entries(STABLECOIN_META_FIELD_AUDIENCE).filter(([, flags]) => !flags[lane]).map(([key]) => key));
}

export const NON_V9_SCORING_COIN_JSON_KEYS = excludedKeys("v9");
export const NON_RENDERED_COIN_JSON_KEYS = excludedKeys("pages");
