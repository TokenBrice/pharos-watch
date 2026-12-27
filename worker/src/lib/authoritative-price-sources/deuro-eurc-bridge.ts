import { encodeFunctionData, parseAbi } from "viem/utils";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { CIRCUIT_SOURCE } from "../constants";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import {
  buildParentDerivedLiveOverride,
  PROTOCOL_REDEEM_SOURCE,
  resolveTrustedOverrideParent,
  selectOldestObservedClock,
  type CurrentPriceOverride,
  type LivePriceContext,
  type PriceSourceProvider,
  type TrustedOverrideParent,
} from "./helpers";
import { fetchCanonicalPinnedEthereumState, fetchRedemptionHead, type RedemptionHead } from "./pinned-ethereum-runtime";

const EURC_BRIDGE = "0xdcc4835b34b4c05eb28b8defac4d03d00842c2df";
const EURS_BRIDGE = "0x73f38ca06b27eaefb1612d062d885f58924f5897";
const DEURO = "0xba3f535bbcccca2a154b573ca6c5a49baae0a3ea";
const EURC = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c";
const EURS = "0xdb25f211ab05b1c97d595516f45794528a807ad8";
const EURS_DELEGATE = "0x25d772b21b0e5197f2dc8169e3aa976b16be04ac";
const EURC_BRIDGE_CODE_HASH = "0x75a8dc0a1730fad5f5bf7565618ccc67043d8ae5ce714fcd2268b2f5e819ffa3";
const EURS_BRIDGE_CODE_HASH = "0xa108d72cb40f3776ca20ded14055f96efcaeaf645d41a10fb90d48ec285e6b60";
const DEURO_CODE_HASH = "0x0459afd840c25376c3c5991883bc81af8642bc044b4b4563b014e20f5a53b9cc";
const EURS_CODE_HASH = "0x8dddfd3c077268d84f636f0f57baf71053dabedc11a1c98cd4b49b6205f99aa8";
const EURS_DELEGATE_CODE_HASH = "0x932e0d74598f20e7e0372c207540ee26f2d16a164e2248436547829cc3925401";
const EURS_FROZEN_SLOT = "0x5";
const EURS_DELEGATE_SLOT = "0xc";
const EURS_BLACK_LIST_FLAG = 1n;
const MIN_EXIT_DEURO = 1_000n * 10n ** 18n;
const EURS_FEE_PROBE_RAW = 100_000n;
const ABI = parseAbi([
  "function eur() view returns (address)",
  "function dEURO() view returns (address)",
  "function minted() view returns (uint256)",
  "function isMinter(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address) view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function flags(address) view returns (uint256)",
  "function calculateFee(uint256) view returns (uint256)",
]);
const addressWord = (address: string) => `0x${address.slice(2).padStart(64, "0")}`;

async function evaluateEurcBridgeLane(
  parent: TrustedOverrideParent,
  head: RedemptionHead,
  reject: (lane: string, reason: string) => null,
): Promise<CurrentPriceOverride | null> {
  const lane = "deuro-eurc-bridge";
  const pinned = await fetchCanonicalPinnedEthereumState({
    mode: "redemption",
    head,
    reject: (reason) => reject(lane, reason),
    reviewedCodeHashes: [
      [EURC_BRIDGE, EURC_BRIDGE_CODE_HASH],
      [DEURO, DEURO_CODE_HASH],
    ],
    buildCalls: (_block, call) => [
      call(EURC_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "eur" })),
      call(EURC_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "dEURO" })),
      call(EURC_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "minted" })),
      call(DEURO, encodeFunctionData({ abi: ABI, functionName: "isMinter", args: [EURC_BRIDGE] })),
      call(EURC, encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [EURC_BRIDGE] })),
      call(EURC, encodeFunctionData({ abi: ABI, functionName: "decimals" })),
      call(EURC, encodeFunctionData({ abi: ABI, functionName: "paused" })),
      call(EURC, encodeFunctionData({ abi: ABI, functionName: "isBlacklisted", args: [EURC_BRIDGE] })),
    ],
  });
  if (!pinned) return null;
  const [eur, deuro, mintedHex, minterHex, balanceHex, decimalsHex, pausedHex, blacklistedHex] = pinned.callResults;
  if (eur.toLowerCase() !== addressWord(EURC) || deuro.toLowerCase() !== addressWord(DEURO) ||
      BigInt(minterHex) !== 1n || BigInt(decimalsHex) !== 6n || BigInt(pausedHex) !== 0n ||
      BigInt(blacklistedHex) !== 0n) return reject(lane, "identity-or-redemption-disabled");
  const minted = BigInt(mintedHex);
  const balance = BigInt(balanceHex);
  // Deployed immutable burn ignores the mint horizon, but requires minter permission,
  // allowance and minted capacity. Require 1,000 EUR exit depth and full bridge coverage.
  if (minted < MIN_EXIT_DEURO || balance * 10n ** 12n < minted) return reject(lane, "capacity-insufficient");
  if (!(await pinned.verifyCanonical())) return null;
  return buildParentDerivedLiveOverride(parent, 1, pinned.blockTs);
}

async function evaluateEursBridgeLane(
  parent: TrustedOverrideParent,
  head: RedemptionHead,
  reject: (lane: string, reason: string) => null,
): Promise<CurrentPriceOverride | null> {
  const lane = "deuro-eurs-bridge";
  // StablecoinBridge._burn is fee-less (18 -> 2 decimal truncation via 10^16);
  // EURSToken has no paused()/isBlacklisted(), so pin its active zero-fee delegate,
  // frozen slot, address flags and calculateFee(1000 EURS) == 0 alongside bridge coverage.
  const pinned = await fetchCanonicalPinnedEthereumState({
    mode: "redemption",
    head,
    reject: (reason) => reject(lane, reason),
    reviewedCodeHashes: [
      [EURS_BRIDGE, EURS_BRIDGE_CODE_HASH],
      [DEURO, DEURO_CODE_HASH],
      [EURS, EURS_CODE_HASH],
      [EURS_DELEGATE, EURS_DELEGATE_CODE_HASH],
    ],
    buildCalls: (block, call) => [
      { method: "eth_getStorageAt", params: [EURS, EURS_DELEGATE_SLOT, block] },
      { method: "eth_getStorageAt", params: [EURS, EURS_FROZEN_SLOT, block] },
      call(EURS_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "eur" })),
      call(EURS_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "dEURO" })),
      call(EURS_BRIDGE, encodeFunctionData({ abi: ABI, functionName: "minted" })),
      call(DEURO, encodeFunctionData({ abi: ABI, functionName: "isMinter", args: [EURS_BRIDGE] })),
      call(EURS, encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [EURS_BRIDGE] })),
      call(EURS, encodeFunctionData({ abi: ABI, functionName: "decimals" })),
      call(EURS, encodeFunctionData({ abi: ABI, functionName: "flags", args: [EURS_BRIDGE] })),
      call(EURS, encodeFunctionData({ abi: ABI, functionName: "calculateFee", args: [EURS_FEE_PROBE_RAW] })),
    ],
  });
  if (!pinned) return null;
  const [delegateSlotHex, frozenSlotHex, eur, deuro, mintedHex, minterHex, balanceHex, decimalsHex, flagsHex, feeHex] = pinned.callResults;
  if (delegateSlotHex.toLowerCase() !== addressWord(EURS_DELEGATE) ||
      BigInt(frozenSlotHex) !== 0n ||
      eur.toLowerCase() !== addressWord(EURS) || deuro.toLowerCase() !== addressWord(DEURO) ||
      BigInt(minterHex) !== 1n || BigInt(decimalsHex) !== 2n ||
      (BigInt(flagsHex) & EURS_BLACK_LIST_FLAG) !== 0n ||
      BigInt(feeHex) !== 0n) return reject(lane, "identity-or-redemption-disabled");
  const minted = BigInt(mintedHex);
  const balance = BigInt(balanceHex);
  if (minted < MIN_EXIT_DEURO || balance * 10n ** 16n < minted) return reject(lane, "capacity-insufficient");
  if (!(await pinned.verifyCanonical())) return null;
  const price = parent.trustedParent.price;
  const { observedAt, observedAtMode } = selectOldestObservedClock([
    parent.trustedParent, { observedAt: pinned.blockTs, observedAtMode: "upstream" },
  ]);
  const maxAgeSec = getPricingSourceRegistryEntry(PROTOCOL_REDEEM_SOURCE)?.maxTrustedAgeSec;
  if (maxAgeSec == null || Math.floor(Date.now() / 1000) - observedAt > maxAgeSec) return reject(lane, "dependency-age");
  // Explicit source + fallback confidence prevents a single-source CoinGecko parent's
  // label from carrying over while keeping a thin-surplus lane non-replay-safe and non-authoritative.
  return {
    price,
    source: PROTOCOL_REDEEM_SOURCE,
    confidence: "fallback",
    observedAt,
    observedAtMode,
    metadata: {
      inheritedFrom: parent.parentId,
      parentSource: parent.parentAsset.priceSource ?? null,
      parentConfidence: parent.parentAsset.priceConfidence ?? null,
      parentObservedAt: parent.parentAsset.priceObservedAt ?? parent.parentAsset.priceUpdatedAt ?? null,
      parentObservedAtMode: parent.parentAsset.priceObservedAtMode ?? null,
      parentReplaySafe: parent.trustedParent.replaySafe,
    },
  };
}

function formatUntrustedParent(
  lane: string,
  untrusted: NonNullable<LivePriceContext["lastUntrustedParent"]>,
): string {
  return `${lane}:untrusted-parent:${untrusted.parentId}:${untrusted.reason}`;
}

export async function fetchDeuroEurcBridgePrice(context: LivePriceContext, signal?: AbortSignal) {
  let laneRejection: string | null = null;
  const reject = (lane: string, reason: string): null => {
    laneRejection = `${lane}:${reason}`;
    context.lastRejectionReason = laneRejection;
    return null;
  };
  const eurcParent = resolveTrustedOverrideParent(context, "eurc-circle", () =>
    "[authoritative-price-sources] deuro-deuro: trusted EURC dependency unavailable", {
    allowFreshNonReplaySafeParent: true,
  });
  const eurcUntrustedParent = context.lastUntrustedParent ?? null;
  context.lastUntrustedParent = null;
  const eursParent = resolveTrustedOverrideParent(context, "eurs-stasis", () =>
    "[authoritative-price-sources] deuro-deuro: trusted EURS dependency unavailable", {
    allowFreshNonReplaySafeParent: true,
    allowFreshReplaySafeSingleSourceParent: true,
  });
  const eursUntrustedParent = context.lastUntrustedParent ?? null;
  context.lastUntrustedParent = null;
  if (!eurcParent && !eursParent) {
    const reasons = [
      eurcUntrustedParent ? formatUntrustedParent("deuro-eurc-bridge", eurcUntrustedParent) : null,
      eursUntrustedParent ? formatUntrustedParent("deuro-eurs-bridge", eursUntrustedParent) : null,
    ].filter((reason): reason is string => reason !== null);
    context.lastRejectionReason = reasons.length > 0 ? reasons.join("+") : null;
    return null;
  }

  const headLane = eurcParent ? "deuro-eurc-bridge" : "deuro-eurs-bridge";
  const head = await fetchRedemptionHead(context, (reason) => reject(headLane, reason), signal);
  if (!head) return null;

  // Preserve both lane refusals in lastRejectionReason (with lastUntrustedParent cleared)
  // so the attempt ledger never drops either EURC bridge failure or EURS parent refusal (R4).
  const rejections: string[] = [];
  if (eurcParent) {
    laneRejection = null;
    const eurcResult = await evaluateEurcBridgeLane(eurcParent, head, reject);
    if (eurcResult) {
      context.lastRejectionReason = null;
      return eurcResult;
    }
    if (laneRejection) rejections.push(laneRejection);
  } else if (eurcUntrustedParent) {
    rejections.push(formatUntrustedParent("deuro-eurc-bridge", eurcUntrustedParent));
  }
  if (eursParent) {
    laneRejection = null;
    const eursResult = await evaluateEursBridgeLane(eursParent, head, reject);
    if (eursResult) {
      context.lastRejectionReason = null;
      return eursResult;
    }
    if (laneRejection) rejections.push(laneRejection);
  } else if (eursUntrustedParent) {
    rejections.push(formatUntrustedParent("deuro-eurs-bridge", eursUntrustedParent));
  }
  context.lastRejectionReason = rejections.length > 0 ? rejections.join("+") : null;
  return null;
}

export const deuroEurcBridgeProvider: PriceSourceProvider = {
  source: PROTOCOL_REDEEM_SOURCE,
  liveMissingOnly: true,
  liveCircuitSource: CIRCUIT_SOURCE.PROTOCOL_REDEEM,
  liveTimeoutMs: 6_000,
  liveParentByAssetId: { "deuro-deuro": "eurc-circle" },
  matches: (id) => id === "deuro-deuro",
  fetchLivePrice: (asset, context, signal) =>
    hasPublishableCurrentPrice(asset) ? Promise.resolve(null) : fetchDeuroEurcBridgePrice(context, signal),
};
