import { MORPHO_NET_YIELD_SOURCES } from "./yield-source-cadence";

/**
 * Read-only attribution for historical native rows (last full registry at d43430257b).
 * An issuer link alone never authorizes splicing two instruments' histories.
 */
export const RETIRED_NATIVE_YIELD_POOLS = {
  "aa-falconx-mev-capital": "2eb2bdf8-c3e3-5b30-8d49-8d5232294184",
  "apyusd-apyx": "cb6139f9-4a68-4efd-8245-0312a92aee55",
  "bbqusdc-steakhouse": MORPHO_NET_YIELD_SOURCES.bbqusdcMorpho.corroboratingPoolId,
  "busd0-usual": "55b0893b-1dbb-47fd-9912-5e439cd3d511",
  "dusd-dialectic": "a0387f4b-18ba-5fb5-8171-0f177254dfeb",
  "earnusd-lido": "d44f890a-3dcb-5abb-a9bf-8c4e5bb62559",
  "fliteusd-fluid": "488f06db-5a36-450e-9ba9-b4321be39c7c",
  "fxsave-f-x-protocol": "ee0b7069-f8f3-4aa2-a415-728f13e6cc3d",
  "gpyusdse-galaxy": "7fd83ff8-a794-53fc-8652-7453a856c2b9",
  "gtusdc-gauntlet": MORPHO_NET_YIELD_SOURCES.gtusdcMorpho.corroboratingPoolId,
  "jtrsy-anemoy": "99181d82-5589-4ae6-b737-594aa11ded9f",
  "mf-one-midas": "7d491f26-a03b-4eca-ae2c-e068391b15d3",
  "mglo-midas-fasanara": "70267deb-6203-537d-b013-c861e063419c",
  "mglobal-midas-fasanara": "4e11cab6-afe4-5785-ac9d-cf3b46dc67f7",
  "onyc-onre": "7083d6a5-e3cb-4eeb-8204-f1b735e4ecbb",
  "ousd-origin-protocol": "529258ee-9b27-4fcf-a32c-b82abb3fda68",
  "roxusdcy-rockawayx": "caa9ffc0-2983-4c18-9556-4e3ad4dfe6ac",
  "said-gaib": "e575606e-5642-4f87-b9ad-3e53d6f83c82",
  "savusd-avant": "c74227a1-e738-4021-bbe1-13363815aecb",
  "scrvusd-curve": "5fd328af-4203-471b-bd16-1705c726d926",
  "sdai-gnosis": "13392973-be6e-4b2f-bce9-4f7dd53d1c3a",
  "sdola-inverse-finance": "bf0f95c9-bc46-467d-9762-1d80ff50cd74",
  "sfrxusd-frax": "42523cca-14b0-44f6-95fb-4781069520a5",
  "siusd-infinifi": "8fa2e60e-365a-41fc-8d50-fadde5041f94",
  "srusd-reservoir": "402b0554-9525-40af-8703-3c59b0aa863c",
  "srusde-strata": "843be062-d836-43ef-9670-c78d6ecb60bf",
  "stcusd-cap": "bf6ca887-e357-49ec-8031-0d1a6141c455",
  "steakeurcv-steakhouse": "d3b28212-a46b-4db8-8bb7-2c946b3cbe76",
  "steakusdc-steakhouse": "931ea9be-5f4d-428e-beaf-205fc5b4e2b5",
  "steakusdc-steakhouse-base": "ba68527f-8ec2-4c55-827a-8f4673ae047c",
  "steakusdg-steakhouse": "32f586b4-5358-5aa2-88ee-c842139e7023",
  "steakusdt-steakhouse": "ef5d3acb-b974-4db1-8076-e8db9f142493",
  "susdai-usd-ai": "712ce948-bd9e-4f4a-8916-b72c447f7578",
  "susdc-spark": "c5c74dd1-995c-4445-9d84-3e710bad7d52",
  "susde-ethena": "66985a81-9c51-46ca-9977-42b4fe7bc6df",
  "susdf-falcon": "0f67a08c-3f24-4a4b-963e-541f5a5c0364",
  "susds-sky": "d8c4eff5-c8a9-46fc-a888-057c4c668e72",
  "susdt-spark": "a5d67f7e-5b51-4a9d-969d-caf051a7f5a4",
  "syrupusdc-maple": "43641cf5-a92e-416b-bce9-27113d3c0db6",
  "syrupusdt-maple": "8edfdf02-cdbb-43f7-bca6-954e5fe56813",
  "syzusd-yuzu": "6174b1d6-8212-4964-95bf-ca9c539864ba",
  "tbill-openeden": "e140f3b2-0327-46ea-93f5-88b17b0a0a16",
  "usd3-3jane": "f8cd444e-d99f-4132-b234-fd3482bf8806",
  "usdo-openeden": "85d9b9d3-3ca0-410c-bde0-d8ab07fe21c3",
  "ustb-superstate": "1910847a-f8b5-40ce-a1ab-1dafdded5fbb",
  "usyc-hashnote": "448a64ff-06fd-4e56-b63c-03662ac39010",
  "vbill-vaneck": "2f7d9d91-af21-4424-92e4-1c8aef7e8f76",
  "witry-brix": "da8c4ac9-733d-4a98-85a5-83b76b7e84d1",
  "wsrusd-reservoir": "d646f32f-d5af-4e34-a29f-8ebeea6a8520",
  "ybold-yearn": "4c29f645-12db-461f-a1d7-16900d624271",
  "yusd-aegis": "f91b2168-c279-475c-a98a-673220f4fee7",
  "yvusd-yearn": "d5959f91-86ce-4177-b234-49e1f17d8f82",
  "yvusdc-yearn": "7d89af7a-24c9-4292-aa38-7c71b05fbd6d",
} as const;

export interface RetiredDlToOnChainTransition {
  stablecoinId: string;
  fromSourceKey: string;
  toSourceKey: string;
}

function dlToOnChainTransition(
  ...pool: [keyof typeof RETIRED_NATIVE_YIELD_POOLS] | [string, string]
): RetiredDlToOnChainTransition {
  const stablecoinId = pool[0];
  return {
    stablecoinId,
    fromSourceKey: pool.length === 2 ? pool[1] : RETIRED_NATIVE_YIELD_POOLS[pool[0]],
    toSourceKey: `onchain:${stablecoinId}`,
  };
}

/**
 * Retired DeFiLlama pool UUIDs replaced by first-party on-chain readers for
 * the same underlying yield instrument (#2936 PR 2 / PR 4).
 * Keeps historical `defillama` rows readable while avoiding false 30-day
 * source-switch penalties, chart switch markers, and attribution labels across cutover.
 */
export const RETIRED_DL_TO_ONCHAIN_TRANSITIONS: readonly RetiredDlToOnChainTransition[] = [
  // The eight Dec 25 readers share the pinned instrument. sUSDai remains
  // intentionally unspliced (DEC-20261225-5).
  dlToOnChainTransition("steakusdc-steakhouse"),
  dlToOnChainTransition("steakusdt-steakhouse"),
  dlToOnChainTransition("apyusd-apyx"),
  dlToOnChainTransition("syzusd-yuzu"),
  dlToOnChainTransition("sdola-inverse-finance"),
  dlToOnChainTransition("said-gaib"),
  dlToOnChainTransition("srusde-strata"),
  dlToOnChainTransition("witry-brix"),
  // PR 2 direct on-chain holder vault readers
  dlToOnChainTransition("steakusdg-steakhouse"),
  dlToOnChainTransition("usd3-3jane"),
  dlToOnChainTransition("dusd-dialectic"),
  dlToOnChainTransition("srusd-reservoir"),
  dlToOnChainTransition("ousd-origin-protocol"),
  dlToOnChainTransition("usdo-openeden"),
  dlToOnChainTransition("usdo-openeden", "f083596e-032d-4d6b-a7a8-1836d3f99bcd"),
  // PR 2 direct staking-vault readers
  dlToOnChainTransition("usdp-parallel", "ca014c85-aeac-58df-8652-ec90e8bccf00"),
  dlToOnChainTransition("invusd-inverse-finance", "991373f8-624f-4490-a8b4-7c772bd4a184"),
  dlToOnChainTransition("xaut-tether", "653c3979-83bc-40c9-aba0-f01a5ba0d118"),
  // PR 2 custom on-chain readers
  dlToOnChainTransition("earnusd-lido"),
  dlToOnChainTransition("aa-falconx-mev-capital"),
  dlToOnChainTransition("usdm-monetrix", "7bc0e89a-cec0-50e9-b371-e6cb66a80098"),
  // PR 2 Chainlink NAV on-chain readers replacing DL native pools
  dlToOnChainTransition("ustb-superstate"),
  dlToOnChainTransition("tbill-openeden"),
  dlToOnChainTransition("mf-one-midas"),
  dlToOnChainTransition("mglobal-midas-fasanara"),
  dlToOnChainTransition("mglo-midas-fasanara"),
  dlToOnChainTransition("jtrsy-anemoy"),
];

export function resolveLinkedVariantOwnerId(
  stablecoinId: string,
  sourceKey: string | null | undefined,
  getVariantOf: (ownerId: string) => string | undefined,
): string | null {
  const prefix = "linked-variant:";
  if (!sourceKey?.startsWith(prefix)) return null;

  const ownerId = sourceKey.slice(prefix.length).split(":", 1)[0];
  if (!ownerId) return null;
  return getVariantOf(ownerId) === stablecoinId ? ownerId : null;
}

/**
 * Maps a retired DeFiLlama UUID to its replacement on-chain source key for
 * source-switch continuity comparisons without mutating the stored historical key.
 */
export function canonicalizeYieldSourceSwitchIdentity(
  stablecoinId: string,
  sourceKey: string,
  getVariantOf: (ownerId: string) => string | undefined,
): string {
  const childId = resolveLinkedVariantOwnerId(stablecoinId, sourceKey, getVariantOf);
  const prefix = childId ? `linked-variant:${childId}:` : "";
  const instrument = sourceKey.slice(prefix.length);
  const match = RETIRED_DL_TO_ONCHAIN_TRANSITIONS.find(
    (entry) => entry.stablecoinId === (childId ?? stablecoinId) && entry.fromSourceKey === instrument,
  );
  return match ? prefix + match.toSourceKey : sourceKey;
}
