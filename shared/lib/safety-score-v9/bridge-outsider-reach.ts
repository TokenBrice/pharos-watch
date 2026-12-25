import type {
  BridgeIssuerSigner,
  BridgeRouteControl,
  BridgeRouteRiskProfile,
} from "../../types/stablecoin-meta-control-schemas";
import type { V9BridgeReachV1 } from "../../types/safety-score-v9-facts";
import { normalizeDeploymentId } from "../../types/deployment-id";

/** Limits, signer sets and escrow balances can change at any block, so one reading lowers the counted share for 90 days only. */
export const BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC = 90 * 24 * 60 * 60;

/** Limits refill on different clocks. One full limit plus this much refill puts them on the same one. */
const REFILL_WINDOW_SEC = 24 * 60 * 60;

/**
 * One name per bridge network. Records name the same network by module, product
 * or verifier, which would hide that the coins share it.
 */
const BRIDGE_NETWORK_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "protocol:layerzero-v2": [
    "bridge:layerzero",
    "config:layerzero-v2-dvn-executor",
    "layerzero-v2-usat",
    "layerzero:oft:pht-pht",
    "layerzero:oft:stargate-usdc",
    "layerzero:oft:susdai-usd-ai",
    "layerzero:oft:tgbp-tokenised",
    "layerzero:oft:usdtb-ethena",
    "messaging:layerzero-v2:usdsm",
    "platform:solana-layerzero-endpoint",
    "program:solana:layerzero-endpoint",
    "program:solana:layerzero-oapp",
    "protocol:brix-layerzero",
    "protocol:frax-oft",
    "protocol:layerzero",
    "protocol:layerzero-dvns",
    "protocol:layerzero-endpoint",
    "protocol:layerzero-endpoint-v2",
    "protocol:layerzero-executor",
    "protocol:layerzero-oft",
    "protocol:layerzero-oft-v2",
    "protocol:layerzero-ovault",
    "protocol:layerzero-peers",
    "protocol:layerzero-stargate",
    "protocol:layerzero-stargate-paxg",
    "protocol:layerzero-v2-dvns",
    "protocol:layerzero-v2-endpoint",
    "protocol:layerzero-v2-executor",
    "protocol:layerzero-verifier",
    "protocol:layerzero-vta-stargate-v2",
    "protocol:layerzero-wab",
    "protocol:nest-solana-cctp-layerzero",
    "protocol:stargate",
    "protocol:stargate-hydra-pyusd0",
    "protocol:stargate-hydra-usdc",
    "protocol:xaut0-omnichain",
  ],
  // V1 has its own endpoints and verification, so it is not the same network as V2.
  "protocol:layerzero-v1": ["protocol:curve-xdao-layerzero-v1", "protocol:layerzero-oft-v1"],
  "protocol:chainlink-ccip": [
    "bridge:chainlink-ccip",
    "bridge:chainlink-ccip-strusd",
    "bridge:chainlink-ccip-trusd",
    "messaging:chainlink-ccip:frnt",
    "protocol:backed-ccip-receiver",
    "protocol:chainlink-ccip-don",
    "protocol:chainlink-ccip-rmn",
  ],
  "protocol:wormhole": [
    "bridge:brz-ntt",
    "bridge:rlusd-ntt",
    "bridge:wormhole-guardians",
    "protocol:m0-portal-ntt",
    "protocol:wormhole-guardian-set",
    "protocol:wormhole-ntt",
    "protocol:wormhole-portal",
    "protocol:wormhole-token-bridge",
    "protocol:wormhole-transceiver",
    "wormhole:ntt:chfm",
    "wormhole:ntt:eurm",
  ],
  "protocol:hyperlane": [
    "protocol:hyperlane-ism",
    "protocol:hyperlane-mailbox",
    "protocol:hyperlane-nexus",
    "protocol:hyperlane-v2",
    "protocol:hyperlane-warp-route",
    "protocol:m0-portal-lite-hyperlane",
    "protocol:m0-portal-v2-hyperlane",
  ],
  "protocol:axelar": ["protocol:axelar-gmp", "protocol:axelar-network"],
};

const NETWORK_BY_ALIAS = new Map(
  Object.entries(BRIDGE_NETWORK_ALIASES).flatMap(([network, aliases]) => aliases.map((alias) => [alias, network] as const)),
);

export function bridgeNetworkKey(failureDomainKey: string): string {
  return NETWORK_BY_ALIAS.get(failureDomainKey) ?? failureDomainKey;
}

/** The shared network behind a name, or null for a contract, a Safe or a bridge of its own. */
export function sharedBridgeNetwork(failureDomainKey: string): string | null {
  const key = bridgeNetworkKey(failureDomainKey);
  return Object.hasOwn(BRIDGE_NETWORK_ALIASES, key) ? key : null;
}

/** Reviewed links from a bridge signer to the coins the same company issues. A shared label is not a link. */
export const BRIDGE_ISSUER_SIGNERS: Readonly<Record<BridgeIssuerSigner, {
  assetIds: readonly string[];
  reviewedAt: string;
  sourceUrl: string;
}>> = {
  paxos: {
    assetIds: ["paxg-paxos", "pyusd-paypal", "usdg-paxos"],
    reviewedAt: "2026-12-24",
    sourceUrl: "https://docs.paxos.com/guides/path/how-it-works.md",
  },
};

type OutsiderReachRecord = NonNullable<BridgeRouteControl["outsiderReach"]>[number];

/** The record that currently limits what this control counts for on one deployment. */
function currentOutsiderReach(
  assetId: string,
  control: BridgeRouteControl,
  deploymentId: string,
  clockSec: number,
): OutsiderReachRecord | null {
  const record = control.outsiderReach?.find((candidate) => normalizeDeploymentId(candidate.routeRef) === deploymentId);
  if (!record) return null;
  const ageSec = clockSec - Date.parse(record.observedAt) / 1000;
  if (!(ageSec >= 0 && ageSec <= BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC)) return null;
  return record.kind === "issuer-signature" && !BRIDGE_ISSUER_SIGNERS[record.signer].assetIds.includes(assetId) ? null : record;
}

const canMintOrRelease = (control: BridgeRouteControl) =>
  control.capabilities.includes("bridge-mint") || control.capabilities.includes("escrow");

/** A pool can be recorded under its owner, which has the reading but not the capability. */
export const reachesSupply = (control: BridgeRouteControl): boolean => canMintOrRelease(control) || control.outsiderReach !== undefined;

/** Bridges that can mint or release on a coin's native chains and have no current record, or no control at all. */
export function nativeBridgesWithoutReach(
  assetId: string,
  profile: Pick<BridgeRouteRiskProfile, "routes" | "controls"> | undefined,
  clockSec: number,
): string[] {
  const native = (profile?.routes ?? []).filter((route) => route.routeClass === "native")
    .map((route) => ({ route, id: normalizeDeploymentId(`${route.destinationChain}:${route.contractAddress}`) }));
  const nativeIds = new Set(native.map(({ id }) => id));
  const reaching = (profile?.controls ?? []).filter(reachesSupply);
  const networks = (keys: readonly string[] | undefined) => [...new Set((keys ?? []).flatMap((key) => sharedBridgeNetwork(key) ?? []))];
  return [
    ...reaching.flatMap((control) => control.routeRefs.map(normalizeDeploymentId)
      .filter((ref) => nativeIds.has(ref) && !currentOutsiderReach(assetId, control, ref, clockSec))
      .map((ref) => `${control.id} on ${ref}`)),
    // A route that names a shared network needs a control that says what the network can mint there.
    ...native.flatMap(({ route, id }) => networks(route.failureDomainKeys)
      .filter((network) => !reaching.some((control) => control.routeRefs.some((ref) => normalizeDeploymentId(ref) === id) &&
        networks(control.failureDomainKeys).includes(network)))
      .map((network) => `${network} on ${id}`)),
  ];
}

interface OutsiderReach {
  /** Null without a current record. */
  mintTokens: number | null;
  releaseTokens: number;
}

/**
 * What parties outside the issuer could make this control mint or release on
 * one deployment within a day. Undefined when the control does neither.
 */
function outsiderReach(
  assetId: string,
  control: BridgeRouteControl,
  deploymentId: string,
  clockSec: number,
): OutsiderReach | undefined {
  const record = currentOutsiderReach(assetId, control, deploymentId, clockSec);
  if (!record) {
    return canMintOrRelease(control) || control.outsiderReach?.some((candidate) => normalizeDeploymentId(candidate.routeRef) === deploymentId)
      ? { mintTokens: null, releaseTokens: 0 } : undefined;
  }
  switch (record.kind) {
    case "issuer-signature":
      return { mintTokens: 0, releaseTokens: 0 };
    case "mint-limit":
      return { mintTokens: record.capacityTokens + record.refillTokensPerSec * REFILL_WINDOW_SEC, releaseTokens: 0 };
    case "escrow":
      return { mintTokens: 0, releaseTokens: record.heldTokens };
  }
}

/**
 * Adds up every control that can mint or release on one deployment, per bridge
 * name. One control without a current record leaves the name unproven.
 */
export function compileBridgeReach(args: {
  assetId: string;
  deploymentId: string;
  controls: readonly { control: BridgeRouteControl; failureDomainKeys: readonly string[] }[];
  clockSec: number;
  /** Share of the coin's supply that this many tokens are worth, or null without a current unit value. */
  tokenShare: (tokens: number) => number | null;
}): V9BridgeReachV1[] {
  const share = (tokens: number | null) => tokens === null ? null : tokens === 0 ? 0 : args.tokenShare(tokens);
  const add = (left: number | null, right: number | null) => left === null || right === null ? null : Math.min(1, left + right);
  const reachByKey = new Map<string, V9BridgeReachV1>();
  for (const { control, failureDomainKeys } of args.controls) {
    const reach = outsiderReach(args.assetId, control, args.deploymentId, args.clockSec);
    if (!reach) continue;
    const released = share(reach.releaseTokens);
    const minted = released === null ? null : share(reach.mintTokens);
    for (const key of new Set(failureDomainKeys.map(bridgeNetworkKey))) {
      const previous = reachByKey.get(key) ?? { key, mintShare: 0, releaseShare: 0 };
      reachByKey.set(key, {
        key,
        mintShare: add(previous.mintShare, minted),
        releaseShare: add(previous.releaseShare, released ?? 0)!,
      });
    }
  }
  // A shared network that only an admin or validator record names has no reading of what it can move here.
  if (reachByKey.size > 0) {
    for (const key of args.controls.flatMap(({ failureDomainKeys }) => failureDomainKeys.map(sharedBridgeNetwork))) {
      if (key !== null && !reachByKey.has(key)) reachByKey.set(key, { key, mintShare: null, releaseShare: 0 });
    }
  }
  return [...reachByKey.values()].sort((left, right) => (left.key < right.key ? -1 : 1));
}

/**
 * The part of one deployment's supply that a bridge name counts. `backing` is
 * the escrow that only backs tokens this name already counts on other chains.
 */
export function countedBridgeShare(reach: V9BridgeReachV1 | undefined, supplyShare: number, backing = 0): number {
  if (!reach || reach.mintShare === null) return supplyShare;
  const released = Math.min(supplyShare, reach.releaseShare);
  return Math.min(supplyShare, reach.mintShare + Math.max(0, released - backing));
}
