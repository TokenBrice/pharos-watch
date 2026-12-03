import {
  BLACKLIST_CONTRACT_SPECS,
  BLACKLIST_TRACKED_STABLECOIN_ID_LIST,
  type BlacklistEventFamilyId,
} from "@shared/lib/blacklist-contract-specs";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { resolveTrackedContractConfigCore } from "@shared/lib/stablecoins/tracked-contract-selection";
import type { BlacklistEventType } from "@shared/types/blacklist";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

const CURATED_SUBHUBS = [
  ["usdt-tether", "usdt"],
  ["usdc-circle", "usdc"],
  ["paxg-paxos", "paxg"],
] as const;

const FREEZE_RELEASE_WIPE = ["blacklist", "unblacklist", "destroy"] as const;
const EVENTS_BY_FAMILY: Partial<Record<BlacklistEventFamilyId, readonly BlacklistEventType[]>> = {
  usdt: FREEZE_RELEASE_WIPE,
  usdt0: FREEZE_RELEASE_WIPE,
  "usdt-upgraded": FREEZE_RELEASE_WIPE,
  usdc: ["blacklist", "unblacklist"],
  paxg: FREEZE_RELEASE_WIPE,
};

export const FREEZEWATCH_SUBHUBS = CURATED_SUBHUBS.flatMap(([id, slug]) => {
  if (!BLACKLIST_TRACKED_STABLECOIN_ID_LIST.includes(id)) return [];
  const coin = TRACKED_META_BY_ID.get(id);
  const specs = BLACKLIST_CONTRACT_SPECS.filter((spec) => spec.stablecoinId === id);
  const symbol = specs[0]?.stablecoin;
  if (!coin || !symbol) throw new Error(`Missing FreezeWatch registry entry for ${id}`);

  const contracts = specs.map((spec) => {
    const resolved = resolveTrackedContractConfigCore(coin, spec.chainId, {
      source: spec.contractSource,
      addressOverride: spec.contractAddressOverride,
      decimalsOverride: spec.decimalsOverride,
    });
    const events = EVENTS_BY_FAMILY[spec.eventFamily];
    if (!resolved || !events) throw new Error(`Missing FreezeWatch sub-hub coverage for ${id} on ${spec.chainId}`);

    return {
      chainId: spec.chainId,
      chainName: CHAIN_META[spec.chainId].name,
      address: resolved.contractAddress,
      events,
    };
  });

  return [{ id, slug, href: `/freezewatch/${slug}/` as const, symbol, coin, contracts }];
});

export function getFreezeFreeStablecoins() {
  return TRACKED_STABLECOINS.filter(
    (coin) => isActiveStablecoinMeta(coin) && !isTokenizedFundId(coin.id) && getResolvedBlacklistStatus(coin.id) === false,
  );
}

export function getFreezeExposureQualification(coin: StablecoinMeta): string | null {
  const evidence = coin.blacklistabilityReview?.evidence ?? "";
  // shortcut: confidence lives in the review prose, use a structured field when the sidecar has one.
  return /UNRESOLVED-RESERVE:|low-confidence and unresolved|full-book exposure remains unknown/i.test(evidence)
    ? "Unresolved / low-confidence"
    : null;
}
