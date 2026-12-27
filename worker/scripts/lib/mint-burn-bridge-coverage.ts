import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { MINT_BURN_CONFIGS, type MintBurnContractConfig } from "../../src/lib/mint-burn-contracts";
import { normalizeMintBurnBridgeDetections } from "../../src/lib/mint-burn-contracts-types";
import { isMintBurnBridgeSpoke } from "../../src/lib/mint-burn-canonical-chain";

// Existing burn/mint gaps are not lock/release exemptions. Keep each visible until a
// receipt matcher is authorized (changing it restates flows and resets admission).
const LEGACY_BRIDGE_GAPS = new Set([
  "ussd-sonic-labs:ethereum:0x000000000eccff26b795f73fb0a70d48da657fef",
  "tgbp-tokenised:ethereum:0x27f6c8289550fce67f6b50bed1f519966afe5287",
  "pyusdx-moonpay:ethereum:0xebdb0942ce16386ab90718c7bd10c91cdb66b14d",
  "pyusdx-moonpay:arbitrum:0xebdb0942ce16386ab90718c7bd10c91cdb66b14d",
  "pyusdx-moonpay:base:0xebdb0942ce16386ab90718c7bd10c91cdb66b14d",
]);

// Evidence must show that this specific token only locks/releases on this chain.
// A remote lock-mint representation alone says nothing about the local leg.
const REVIEWED_LOCK_RELEASE = new Map<string, { routeId: string; evidence: string }>();

export function missingBridgeMatcher(coin: StablecoinMeta, config: MintBurnContractConfig): string | null {
  const { stablecoinId, chain: { chainId }, bridgeDetection } = config;
  const token = config.contractAddress.toLowerCase();
  if (isMintBurnBridgeSpoke(stablecoinId, chainId)
    || normalizeMintBurnBridgeDetections(bridgeDetection).some((matcher) => matcher.tokenAddress.toLowerCase() === token)) return null;
  const key = `${stablecoinId}:${chainId}:${token}`;
  const exemption = REVIEWED_LOCK_RELEASE.get(key);
  const uncovered = coin.bridgeRouteRisk?.routes?.some((route) => route.destinationChain === chainId
    && route.contractAddress.toLowerCase() === token && route.riskTier === "external-validated-network"
    && route.reviewDisposition !== "retired"
    && !(route.reviewDisposition === "reviewed" && exemption?.routeId === route.id && exemption.evidence.trim()));
  return uncovered ? key : null;
}

export function checkMintBurnCoverage(registry: ReadonlyMap<string, StablecoinMeta>) {
  const issues: string[] = [];
  const gaps = new Set<string>();
  for (const config of MINT_BURN_CONFIGS) {
    const coin = registry.get(config.stablecoinId);
    if (!coin) {
      issues.push(`${config.stablecoinId}: mint/burn config lacks a catalog coin`);
      continue;
    }
    const key = missingBridgeMatcher(coin, config);
    if (!key) continue;
    if (LEGACY_BRIDGE_GAPS.has(key)) gaps.add(key);
    else issues.push(`${key}: external-validated-network needs a token-bound bridge matcher or reviewed lock/release exemption`);
  }
  for (const key of LEGACY_BRIDGE_GAPS) if (!gaps.has(key)) issues.push(`${key}: remove stale mint/burn bridge gap`);
  return { issues, gaps };
}
