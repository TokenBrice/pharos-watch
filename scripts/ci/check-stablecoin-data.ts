import { reportViolations, sourceViolation } from "../lib/report-violations.mts";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { resolveMechanismArchetype } from "@shared/lib/classification/resolve-mechanism-archetype";
import { PRICING_SOURCE_REGISTRY } from "@shared/lib/pricing-source-registry";
import { DATA_SOURCE_GROUPS } from "../../src/lib/about-content";
import { DEAD_STABLECOINS } from "@shared/lib/dead-stablecoins";
import { CHAIN_META } from "@shared/types/chain-identity";
import { normalizeDeploymentAddress } from "@shared/lib/deployment-resolver";
import { COMMODITY_PEG_CURRENCIES, isCommodityPeg } from "@shared/lib/filter-tags";
import { DEDICATED_SINGLE_TOKEN_GOLD_PROTOCOL_SLUGS, isDedicatedSingleTokenGoldProtocolSlug } from "@shared/lib/commodity-protocols";
import { CanonicalOrderAssetSchema } from "@shared/lib/stablecoins/schema";
import { LISTING_POLICY_VERSION, type ListingDecisionRegistry } from "@shared/lib/stablecoins/listing-governance";
import { isActiveStablecoinMeta, isFrozenStablecoinMeta, isPreLaunchStablecoinMeta, isReadableStablecoinMeta } from "@shared/lib/stablecoins/status";
import { BRIDGE_ISSUER_SIGNERS, sharedBridgeNetwork } from "@shared/lib/safety-score-v9/bridge-outsider-reach";
import { validateMintBridgeOwnership } from "@shared/lib/stablecoins/mint-bridge-ownership";
import { validateVariantRelationships } from "@shared/lib/stablecoins/validate-variants";
import { findCollateralProseReserveDriftFindings } from "@shared/lib/stablecoins/collateral-prose-reserve-drift";
import { classifyPegClass, normalizePegTypeFromCurrency } from "@shared/lib/peg-price-bounds";
import { checkMintBurnCoverage } from "../../worker/scripts/lib/mint-burn-bridge-coverage";
import reviewedDeployments from "../lib/reviewed-supply-deployments.json";
import { hasRuntimeOnchainSupplyPath, REVIEWED_ONCHAIN_SUPPLY_PLANS, selectCuratedAggregateOnchainSupplyProbeContracts } from "@shared/lib/onchain-supply-probe";
import type { DeadStablecoin } from "@shared/types/cemetery";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { LISTING_CLASS_VALUES } from "@shared/types/stablecoin-taxonomy";
import { NativeBankDenomSchema } from "@shared/types/stablecoin-meta-primitives";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { MANIFEST_SOURCES } from "@shared/data/live-reserves/independent-assurance";
import listingDecisionsAsset from "@shared/data/stablecoins/listing-decisions.json";
import { RESERVE_COMPOSITION_TOTAL_TOLERANCE_PCT, validateReserveCompositionTotal } from "@shared/types/reserves";
import { MechanismArchetypeReviewSchema } from "@shared/types/stablecoin-meta-primitives";
import { DependencyTypeSchema, defaultV9DependencyEconomicRole } from "@shared/types/dependency-types";
import { findBlacklistabilityReviewIssues } from "../lib/blacklistability-review";
import { analyzeOracleRiskCoverage, isBlockingOracleRiskCoverageFinding } from "../lib/oracle-risk-coverage";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { getTrackedAlgorithmicBackingIssue } from "../lib/stablecoin-data-gate-issues";
import {
  CANONICAL_ORDER_ASSET_FILE,
  findCanonicalOrderIssues,
  findDuplicateStablecoinIds,
  findRecreatedRetiredStablecoinAssetFiles,
  formatRecreatedRetiredAssetFileIssue,
  GENERATED_PER_COIN_ASSET_FILE,
  loadGeneratedPerCoinCoins,
  loadPerCoinStablecoinEntries,
  STABLECOIN_DATA_DIR,
  syncGeneratedPerCoinAsset,
  type StablecoinSourceEntry,
} from "../lib/stablecoin-catalog-sources";
import { validateReviewedRedemptionDispositionRows } from "../maintenance/generate-redemption-coverage-audit";
import { ALL_PEG_SLUGS, selectPegHubCurrencies } from "../../src/lib/stablecoin-taxonomy-urls";
import { REMOVED_STABLECOINS, type RemovedStablecoin } from "../../src/lib/removed-stablecoins";

const INDEPENDENT_ASSURANCE_MANIFEST_DIR = "shared/data/live-reserves/independent-assurance";
const INDEPENDENT_ASSURANCE_MANIFEST_PRODUCTS = new Set(Object.keys(MANIFEST_SOURCES));
// These product enum members intentionally have no reviewed manifest yet.
// They remain valid adapter vocabulary, but cannot be referenced by a live
// independent-assurance config until a manifest is wired.
const UNWIRED_INDEPENDENT_ASSURANCE_PRODUCTS: Record<string, true> = {
  TRYB: true,
  TGBP: true,
  PGOLD: true,
  USX: true,
};
const BASE58_PATTERN = /^[1-9A-HJ-NP-Za-km-z]+$/;
const XRPL_COMPOSITE_PATTERN = /^[A-Za-z0-9]{3,40}[.-]r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

const SAFETY_SCORE_V9_PUBLIC_BACKING_COMPONENT_LABEL_MAX_LENGTH = 160;
const ACTIVE_DEAD_LLAMA_ID_OVERLAP_ALLOWLIST = new Set([
  // Kava USDX remains a live tracked feed while the cemetery keeps the 2022
  // UST-collateral depeg incident as a separate historical row.
  "42::usdx-kava::usdx-kava-usdx-2022-06",
  // Hubble USDH remains readable for active/frozen surfaces while the cemetery
  // keeps its historical May 2026 assessment distinct from Native Markets/Hermetica USDH.
  "65::usdh-hubble::usdh-hubble-2026-05",
]);

const ListingDecisionRegistrySchema: z.ZodType<ListingDecisionRegistry> = z
  .object({
    schemaVersion: z.literal(1),
    policyVersion: z.literal(LISTING_POLICY_VERSION),
    listingClassById: z.record(z.string().trim().min(1), z.enum(LISTING_CLASS_VALUES)),
  })
  .strict();

const LOGOS_FILE = "data/logos.json";

const errors: string[] = [];
const warnings: string[] = [];

/** An issuer signature takes the whole bridge share away, so the signer must be a reviewed link to this coin. */
export function getBridgeIssuerSignatureIssues(
  coins: readonly Pick<StablecoinMeta, "id" | "bridgeRouteRisk">[],
): string[] {
  return coins.flatMap((coin) => (coin.bridgeRouteRisk?.controls ?? []).flatMap((control) =>
    (control.outsiderReach ?? []).flatMap((reach) =>
      reach.kind === "issuer-signature" && !BRIDGE_ISSUER_SIGNERS[reach.signer].assetIds.includes(coin.id)
        ? [`${coin.id}: ${control.id} names ${reach.signer} as issuer signer, but BRIDGE_ISSUER_SIGNERS has no reviewed link to this coin`]
        : [])));
}

const BRIDGE_NETWORK_HINT = /layer-?zero|stargate|-oft|ccip|wormhole|-ntt|hyperlane|axelar/;

/** A record that names a shared network only by an unknown name hides that other coins share it. */
export function getUnsharedBridgeNameIssues(
  coins: readonly Pick<StablecoinMeta, "id" | "bridgeRouteRisk">[],
): string[] {
  return coins.flatMap((coin) => [...(coin.bridgeRouteRisk?.routes ?? []), ...(coin.bridgeRouteRisk?.controls ?? [])]
    .flatMap(({ id, failureDomainKeys: names = [] }) => names.some((name) => sharedBridgeNetwork(name) !== null)
      ? []
      : names.filter((name) => !name.includes("0x") && BRIDGE_NETWORK_HINT.test(name))
        .map((name) => `${coin.id}: ${id} names its bridge network only as ${name}; add the name to BRIDGE_NETWORK_ALIASES`)));
}

function reportError(message: string): void {
  errors.push(message);
}

/**
 * Advisory lane. Curation-quality findings that a human should read but that
 * must never block a release — the prose surfaces they cover carry legitimate
 * exceptions the detector cannot distinguish from defects.
 */
function reportWarning(message: string): void {
  warnings.push(message);
}

function readCanonicalOrder(): string[] {
  const path = join(STABLECOIN_DATA_DIR, CANONICAL_ORDER_ASSET_FILE);
  try {
    const result = CanonicalOrderAssetSchema.safeParse(
      // Repo-owned validation only reads the checked-in canonical-order asset.
      JSON.parse(readFileSync(path, "utf8")) as unknown,
    );
    if (result.success) {
      return result.data;
    }

    const issues = result.error.issues.slice(0, 8).map((issue) => {
      const issuePath = issue.path.length > 0 ? `[${issue.path.join(".")}]` : "";
      return `${path}${issuePath}: ${issue.message}`;
    });
    for (const issue of issues) {
      reportError(issue);
    }
    return [];
  } catch (error) {
    reportError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

function getRuntimeAdmissionIssue(coin: StablecoinMeta): string | null {
  if (!isActiveStablecoinMeta(coin)) return null;
  if (coin.llamaId) return null;

  const isCommodity = isCommodityPeg(coin.flags.pegCurrency);
  if (isCommodity && coin.geckoId) return null;

  if (coin.detailProvider === "coingecko") {
    if (coin.geckoId || hasRuntimeOnchainSupplyPath(coin)) return null;

    return (
      "active detailProvider=coingecko asset needs geckoId, Zephyr Scanner support, a curated aggregate supply path, " +
      "or one unambiguous supported on-chain supply contract " +
      "so sync-stablecoins can admit it into /api/stablecoins"
    );
  }

  if (coin.detailProvider === "defillama") {
    return "active detailProvider=defillama asset needs llamaId for /api/stablecoins cache admission";
  }

  if (coin.detailProvider === "commodity") {
    return "active commodity detailProvider asset needs geckoId for /api/stablecoins cache admission";
  }

  return (
    "active asset lacks a /api/stablecoins cache admission path; add llamaId, or mark detailProvider=coingecko " +
    "with geckoId or a runtime-supported on-chain supply path"
  );
}

function getCommodityOuncesIssue(coin: StablecoinMeta): string | null {
  if (!isActiveStablecoinMeta(coin)) return null;
  if (!isCommodityPeg(coin.flags.pegCurrency)) return null;
  if (coin.commodityOunces != null && coin.commodityOunces > 0) return null;

  return (
    "GOLD/SILVER-pegged asset must declare commodityOunces (troy ounces per token); " +
    "without it peg-rates silently treats the price as per-troy-ounce, fabricating peg deviation " +
    "for non-1oz denominations and contaminating the commodity peer median"
  );
}

export function getCommodityProtocolSlugIssue(coin: StablecoinMeta): string | null {
  if (!isCommodityPeg(coin.flags.pegCurrency) || !coin.protocolSlug) return null;
  if (isDedicatedSingleTokenGoldProtocolSlug(coin.protocolSlug)) return null;

  return (
    `${coin.flags.pegCurrency}-pegged commodity asset has non-dedicated protocolSlug "${coin.protocolSlug}" ` +
    `(allowlisted for protocol-mcap supply: ${Object.keys(DEDICATED_SINGLE_TOKEN_GOLD_PROTOCOL_SLUGS).join(", ")}); the gold supply lane ignores it, ` +
    "but confirm the slug is intentional for TVL history / selector concentration grouping"
  );
}

export function getPegRuntimeSupportIssue(coin: Pick<StablecoinMeta, "flags" | "status">): string | null {
  if (!isActiveStablecoinMeta(coin)) return null;

  const pegCurrency = coin.flags.pegCurrency;
  if (pegCurrency === "OTHER" && !coin.flags.navToken) {
    return "active non-NAV asset cannot use pegCurrency OTHER: add its canonical peg currency and wire an " +
      "independent same-unit reference before promotion; a token's own price is not its peg reference";
  }

  const pegType = normalizePegTypeFromCurrency(pegCurrency);
  const pegClass = classifyPegClass(pegCurrency, pegType, Boolean(coin.flags.navToken));
  if (pegClass !== "unknown") return null;

  return (
    `pegCurrency ${pegCurrency} classifies as "unknown" peg class at runtime: price validation accepts any ` +
    "price under $100k with no peg band, no FX reference, and no depeg coverage. Before activating a coin " +
    "on this peg, add it to classifyPegClass + FX_RATE_BOUNDS + PEG_HARDCODED_PRICE_BOUNDS and wire its FX rate " +
    "(see the GELT/GEL promotion checklist pattern)"
  );
}

function getReserveTotalIssue(coin: StablecoinMeta): string | null {
  if (!coin.reserves || coin.reserves.length === 0) return null;

  const total = coin.reserves.reduce((sum, reserve) => sum + reserve.pct, 0);
  if (total <= 0) {
    return "reserve pct total must be greater than 0";
  }

  if (!validateReserveCompositionTotal(coin.reserves, "full")) {
    return `reserve pct total ${total} is outside 100 +/- ${RESERVE_COMPOSITION_TOTAL_TOLERANCE_PCT}`;
  }

  return null;
}

export function getReservePublicLabelIssues(coin: StablecoinMeta): string[] {
  const issues: string[] = [];

  (coin.reserves ?? []).forEach((reserve, index) => {
    const publicLabelLength = reserve.name.trim().length;
    if (publicLabelLength <= SAFETY_SCORE_V9_PUBLIC_BACKING_COMPONENT_LABEL_MAX_LENGTH) return;
    issues.push(
      `reserves[${index}] "${reserve.name}" is ${publicLabelLength} characters; ` +
        `Safety Score V9 public backing component labels are capped at ` +
        `${SAFETY_SCORE_V9_PUBLIC_BACKING_COMPONENT_LABEL_MAX_LENGTH} characters`,
    );
  });

  return issues;
}

// D2 honesty guard (owner ruling 2026-07-23): the privileged commodity-allocated
// reserve class (quality 90, maturity N/A) is admissible only when the coin's peg
// IS the vaulted metal — USD-pegged metal reserves must stay on their risk class.

export function getCommodityAllocatedPegMatchIssues(
  coin: Pick<StablecoinMeta, "flags" | "reserves">,
): string[] {
  const issues: string[] = [];
  (coin.reserves ?? []).forEach((reserve, index) => {
    if (reserve.assetClass === "commodity-allocated" && !isCommodityPeg(coin.flags.pegCurrency)) {
      issues.push(
        `reserves[${index}] "${reserve.name}" uses assetClass commodity-allocated but pegCurrency ` +
          `${coin.flags.pegCurrency} is not a matching metal peg (allowed: ${COMMODITY_PEG_CURRENCIES.join(", ")})`,
      );
    }
  });
  return issues;
}

function getDependencyTotalIssue(coin: StablecoinMeta): string | null {
  if (!coin.dependencies || coin.dependencies.length === 0) return null;

  const total = coin.dependencies.reduce((sum, dependency) => sum + dependency.weight, 0);
  // Downstream composition treats an over-committed basket as a defect
  // (`overLeveragedComposition`, `totalWeight > 1 + 1e-9`), so authoring it must
  // fail here rather than silently null the V9 backing inputs.
  if (total > 1 + 1e-9) return "dependency weight total must not exceed 1";
  return total > 0 ? null : "dependency weight total must be greater than 0";
}

function dependencyKey(dependency: { id: string; type?: string }): string {
  return `${dependency.id}::${dependency.type ?? "collateral"}`;
}

export function getDependencyReserveOverlapIssues(
  coin: Pick<StablecoinMeta, "dependencies" | "reserves" | "dependencyReview">,
): string[] {
  const dependencies = coin.dependencies ?? [];
  const linkedReserves = (coin.reserves ?? []).filter((reserve) => reserve.coinId && reserve.pct > 0);
  if (dependencies.length === 0 || linkedReserves.length === 0) return [];

  const reserveKeys = new Set(
    linkedReserves.map((reserve) => dependencyKey({ id: reserve.coinId!, type: reserve.depType })),
  );
  const redundantKeys = dependencies.flatMap((dependency) => {
    const key = dependencyKey(dependency);
    if (!reserveKeys.has(key)) return [];
    const reviewedRoles = coin.dependencyReview?.sources.length
      ? coin.dependencyReview.relationships.filter((relationship) =>
          dependencyKey(relationship) === key && Math.abs(relationship.weight - dependency.weight) <= 1e-6,
        )
      : [];
    const hasDistinctRole = reviewedRoles.some((relationship) =>
      relationship.economicRole != null &&
      relationship.economicRole !== defaultV9DependencyEconomicRole(relationship.type),
    );
    const hasDefaultRole = reviewedRoles.some((relationship) =>
      (relationship.economicRole ?? defaultV9DependencyEconomicRole(relationship.type)) ===
        defaultV9DependencyEconomicRole(relationship.type),
    );
    return hasDistinctRole && !hasDefaultRole ? [] : [key];
  });
  return [...new Set(redundantKeys)].map(
    (key) =>
      `${key} is authored in both dependencies and linked reserves; keep reserve-backed relationships only in reserves`,
  );
}

export function getReserveDependencyTypeLinkIssues(coin: Pick<StablecoinMeta, "reserves">): string[] {
  const issues: string[] = [];

  (coin.reserves ?? []).forEach((reserve, index) => {
    if (reserve.coinId && !reserve.depType) {
      issues.push(`reserves[${index}] "${reserve.name}" sets coinId="${reserve.coinId}" without depType; linked reserve slices require an explicit dependency type`);
    }
    if (!reserve.depType || reserve.coinId) return;
    issues.push(
      `reserves[${index}] "${reserve.name}" sets depType="${reserve.depType}" without coinId; depType only applies to stablecoin-linked reserve slices`,
    );
  });

  return issues;
}

export function getTerminalLiveReserveConfigIssue(
  coin: Pick<StablecoinMeta, "status" | "liveReservesConfig">,
): string | null {
  return (coin.status === "frozen" || coin.status === "delisted")
    && coin.liveReservesConfig != null && !coin.liveReservesConfig.suspended
    ? `${coin.status} assets must not retain an unsuspended liveReservesConfig`
    : null;
}

/**
 * Advisory: a quarantined row, or a launched pre-launch row, past its decision
 * date. Quarantine stays enforced; this only surfaces the manual follow-up.
 */
export function getOverdueListingStatusReviewIssue(
  coin: Pick<StablecoinMeta, "status" | "launchPhase" | "listingStatusReview">,
  nowMs = Date.now(),
): string | null {
  const launchedPreLaunch = coin.status === "pre-launch" && coin.launchPhase === "launched";
  if (coin.status !== "quarantined" && !launchedPreLaunch) return null;
  const reviewBy = coin.listingStatusReview?.reviewBy;
  if (reviewBy == null || !isValidIsoDateOnly(reviewBy) || Date.parse(`${reviewBy}T00:00:00Z`) > nowMs) return null;
  return launchedPreLaunch
    ? `launched pre-launch row passed listingStatusReview.reviewBy ${reviewBy}; promote it, record a listing decision, or renew the dated review`
    : `quarantined row passed listingStatusReview.reviewBy ${reviewBy}; fresh evidence is required for a manual continued-hold or admission decision (quarantine remains enforced)`;
}

export function getLiveReserveDependencyTypeLinkIssues(
  params: unknown,
  path = "liveReservesConfig.params",
): string[] {
  if (Array.isArray(params)) {
    return params.flatMap((entry, index) => getLiveReserveDependencyTypeLinkIssues(entry, `${path}[${index}]`));
  }
  if (params === null || typeof params !== "object") return [];
  const issues: string[] = [];
  const hasCoinId = "coinId" in params && typeof params.coinId === "string" && params.coinId.length > 0;
  const depType = "depType" in params ? params.depType : undefined;
  const hasDepType = depType != null;
  if (hasCoinId && (!hasDepType || !DependencyTypeSchema.safeParse(depType).success)) {
    issues.push(`${path}.coinId requires a valid depType declaration`);
  }
  if (hasDepType && !hasCoinId) issues.push(`${path}.depType requires a coinId declaration`);
  for (const [key, value] of Object.entries(params)) {
    issues.push(...getLiveReserveDependencyTypeLinkIssues(value, `${path}.${key}`));
  }
  return issues;
}

function walkCoinIdParams(
  value: unknown,
  path = "liveReservesConfig.params",
): Array<{ path: string; coinId: string }> {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => walkCoinIdParams(item, `${path}[${index}]`));
  }
  if (value === null || typeof value !== "object") return [];

  const references: Array<{ path: string; coinId: string }> = [];
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (key === "coinId" && typeof child === "string") {
      references.push({ path: childPath, coinId: child });
    }
    references.push(...walkCoinIdParams(child, childPath));
  }
  return references;
}

function getReferenceIssues(coin: StablecoinMeta, knownIds: ReadonlySet<string>): string[] {
  const issues: string[] = [];

  for (const dependency of coin.dependencies ?? []) {
    if (!knownIds.has(dependency.id)) {
      issues.push(`dependencies references unknown stablecoin ID "${dependency.id}"`);
    }
  }

  for (const reserve of coin.reserves ?? []) {
    if (reserve.coinId && !knownIds.has(reserve.coinId)) {
      issues.push(`reserves references unknown stablecoin ID "${reserve.coinId}"`);
    }
  }

  for (const relationship of coin.dependencyReview?.relationships ?? []) {
    if (!knownIds.has(relationship.id)) {
      issues.push(`dependencyReview references unknown stablecoin ID "${relationship.id}"`);
    }
  }

  for (const disposition of coin.reserveReview?.nonLinkDispositions ?? []) {
    for (const candidateId of disposition.candidateCoinIds ?? []) {
      if (!knownIds.has(candidateId)) {
        issues.push(`reserveReview references unknown candidate stablecoin ID "${candidateId}"`);
      }
    }
  }

  if (coin.pegReferenceId && !knownIds.has(coin.pegReferenceId)) {
    issues.push(`pegReferenceId references unknown stablecoin ID "${coin.pegReferenceId}"`);
  }

  for (const reference of walkCoinIdParams(coin.liveReservesConfig?.params)) {
    if (!knownIds.has(reference.coinId)) {
      issues.push(`${reference.path} references unknown stablecoin ID "${reference.coinId}"`);
    }
  }

  const config = coin.liveReservesConfig;
  if (config?.adapter.endsWith("-independent-assurance")) {
    const params = config.params as Record<string, unknown> | undefined;
    const product = params?.product;
    if (typeof product === "string" && !INDEPENDENT_ASSURANCE_MANIFEST_PRODUCTS.has(product)) {
      const detail = UNWIRED_INDEPENDENT_ASSURANCE_PRODUCTS[product]
        ? " is intentionally unwired until a reviewed manifest is added"
        : " has no manifest imported by independent-assurance/index.ts";
      issues.push(`liveReservesConfig.params.product "${product}"${detail}`);
    }
  }

  return issues;
}

/**
 * A review cannot predate the composition it reviewed. The V9 curated-admission
 * guard silently drops such compositions, so catch the inversion at authoring
 * time instead of losing the backing evidence at scoring time.
 */
function getReserveReviewDateOrderIssue(coin: StablecoinMeta): string | null {
  const review = coin.reserveReview;
  if (!review?.reviewedAt || !review.compositionAsOf) return null;
  if (review.reviewedAt >= review.compositionAsOf) return null;
  return `reserveReview.reviewedAt (${review.reviewedAt}) predates compositionAsOf (${review.compositionAsOf}); the curated reserve composition would be silently discarded`;
}

function contractDeploymentKey(contract: { chain: string; address: string; kind?: "contract" | "native-denom" }): string {
  const address = contract.kind !== "native-denom" && CHAIN_META[contract.chain]?.type === "evm"
    ? contract.address.toLowerCase()
    : contract.address;
  return `${contract.chain}:${address}`;
}

function getContractAddressIssue(chain: string, address: string, kind?: "contract" | "native-denom"): string | null {
  if (kind === "native-denom") {
    return CHAIN_META[chain]?.nativeDenomRail && NativeBankDenomSchema.safeParse(address).success
      ? null : `has invalid native bank denom "${address}"`;
  }
  if (CHAIN_META[chain]?.type === "evm") {
    return /^0x[0-9a-fA-F]{40}$/.test(address) ? null : `has invalid EVM address "${address}"`;
  }
  if (chain === "solana") {
    return address.length >= 32 && address.length <= 44 && BASE58_PATTERN.test(address)
      ? null
      : `has invalid Solana base58 address "${address}"`;
  }
  if (chain === "xrpl") {
    return XRPL_COMPOSITE_PATTERN.test(address)
      ? null
      : `has invalid XRPL currency.issuer composite address "${address}"`;
  }
  if (chain === "tron") {
    return address.length === 34 && address.startsWith("T") && BASE58_PATTERN.test(address)
      ? null
      : `has invalid Tron T-prefixed base58 address "${address}"`;
  }
  if (address.length === 0 || /\s/.test(address)) {
    return `has invalid ${chain} address "${address}" (must be non-empty and whitespace-free)`;
  }
  return null;
}

function getContractDeploymentIssues(coin: StablecoinMeta): string[] {
  const issues: string[] = [];
  const seen = new Map<string, string>();

  for (const listName of ["contracts", "tradedContracts"] as const) {
    const contracts = coin[listName] ?? [];

    contracts.forEach((contract, index) => {
      const path = `${listName}[${index}]`;
      const chainMeta = CHAIN_META[contract.chain];
      if (!chainMeta) {
        issues.push(`${path} uses unknown chain "${contract.chain}"`);
      }
      const addressIssue = getContractAddressIssue(contract.chain, contract.address, contract.kind);
      if (addressIssue) {
        issues.push(`${path} ${addressIssue}`);
      }

      const key = contractDeploymentKey(contract);
      const previousPath = seen.get(key);
      if (previousPath) {
        issues.push(`${path} duplicates ${previousPath} (${key})`);
      } else {
        seen.set(key, path);
      }
    });
  }

  return issues;
}

/** Two distinct coins must never share one chain deployment: /api/resolve maps chain+address to exactly one coin. */
function getCrossCoinDeploymentCollisionIssues(coins: readonly StablecoinMeta[]): string[] {
  const owners = new Map<string, string>();
  const issues: string[] = [];
  for (const coin of coins) {
    for (const contract of [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])]) {
      const key = `${contract.chain}:${normalizeDeploymentAddress(contract.chain, contract.address)}`;
      const owner = owners.get(key);
      if (owner && owner !== coin.id) {
        issues.push(`${coin.id} and ${owner} share the deployment ${key}`);
      } else if (!owner) {
        owners.set(key, coin.id);
      }
    }
  }
  return issues;
}

function isTrackedRuntimeCoin(coin: StablecoinMeta): boolean {
  return isReadableStablecoinMeta(coin);
}

/**
 * A symbol shared by several active coins needs a deployment footprint so address-based
 * routing can tell the namesakes apart. External provider ids disambiguate a coin with no
 * contract footprint of its own.
 */
export function getCollidingSymbolContractIssues(coins: readonly StablecoinMeta[]): string[] {
  const bySymbol = new Map<string, StablecoinMeta[]>();
  for (const coin of coins) {
    const symbol = coin.symbol.toUpperCase();
    const namesakes = bySymbol.get(symbol);
    if (namesakes) namesakes.push(coin);
    else bySymbol.set(symbol, [coin]);
  }
  const issues: string[] = [];
  for (const [symbol, namesakes] of bySymbol) {
    if (namesakes.length <= 1) continue;
    for (const coin of namesakes) {
      if (coin.contracts?.length || coin.tradedContracts?.length) continue;
      if (coin.geckoId || coin.cmcSlug) continue;
      issues.push(`${coin.id}: symbol "${symbol}" is shared but the coin has no contract for address-based disambiguation`);
    }
  }
  return issues;
}

export function getListingGovernanceIssues(
  coins: readonly StablecoinMeta[],
  listingDecisions: unknown = listingDecisionsAsset,
): string[] {
  const issues: string[] = [];
  const decisionsResult = ListingDecisionRegistrySchema.safeParse(listingDecisions);
  if (!decisionsResult.success) {
    return decisionsResult.error.issues.map((issue) =>
      `listing-decisions.json[${issue.path.join(".")}]: ${issue.message}`
    );
  }

  const coinById = new Map(coins.map((coin) => [coin.id, coin]));
  const deadCoinIds = new Set(DEAD_STABLECOINS.map((coin) => coin.id));
  const listingClassById = new Map(Object.entries(decisionsResult.data.listingClassById));
  for (const [id, listingClass] of listingClassById) {
    if (!coinById.has(id) && !deadCoinIds.has(id)) {
      issues.push(`listing-decisions.json references unknown catalog ID "${id}"`);
    } else if (!coinById.has(id) && listingClass !== "excluded") {
      issues.push(`listing-decisions.json must classify cemetery ID "${id}" as excluded`);
    }
  }

  for (const coin of coins) {
    const listingClass = listingClassById.get(coin.id);
    if (!listingClass) {
      issues.push(`listing-decisions.json is missing catalog ID "${coin.id}"`);
      continue;
    }

    // Withdrawing an unsupported archetype must not promote the asset into
    // monetary aggregates while its exact identity/mechanism is under review.
    const holdListingClass = coin.mechanismArchetype == null
      && coin.mechanismArchetypeReview?.disposition === "unresolved"
      && MechanismArchetypeReviewSchema.safeParse(coin.mechanismArchetypeReview).success;

    if (coin.status === "delisted") {
      if (listingClass !== "excluded") {
        issues.push(
          `listing-decisions.json class for "${coin.id}" is ${listingClass}; delisted assets must be excluded`,
        );
      }
      continue;
    }

    if (coin.priceBasis != null) {
      issues.push(`priceBasis is reserved for sourced delisting records; remove it from "${coin.id}"`);
    }
    if (coin.exitMechanism != null) {
      issues.push(`exitMechanism is reserved for sourced delisting records; remove it from "${coin.id}"`);
    }

    if (listingClass === "excluded") {
      issues.push(`listing-decisions.json marks non-delisted "${coin.id}" as excluded`);
      continue;
    }

    if (coin.variantOf) {
      if (listingClass !== "stablecoin-variant") {
        issues.push(
          `listing-decisions.json class for "${coin.id}" is ${listingClass}; expected stablecoin-variant (variantOf "${coin.variantOf}")`,
        );
      }
      continue;
    }

    if (holdListingClass) {
      if (listingClass !== "review-hold") {
        issues.push(
          `listing-decisions.json class for "${coin.id}" is ${listingClass}; expected review-hold (unresolved mechanism review)`,
        );
      }
      continue;
    }

    if (listingClass !== "core-stablecoin" && listingClass !== "tokenized-fund") {
      const reason = listingClass === "stablecoin-variant"
        ? "variantOf is absent"
        : "no valid unresolved mechanism review with null mechanismArchetype";
      issues.push(
        `listing-decisions.json class for "${coin.id}" is ${listingClass} (${reason}); expected core-stablecoin or tokenized-fund`,
      );
    }
  }

  return issues;
}

export interface ReviewedLiveAdapterTokenizedFundLink {
  linkerCoinId: string;
  adapter: string;
  adapterFile: string;
  mapName: string;
}

/**
 * Reviewed active `tokenized-fund` listings whose sole active non-fund linker
 * lives in a live reserve adapter's `coinId` map rather than static coin or
 * reserve sidecar data. Bound to the adapter map and active linker coin below;
 * remove an entry when the adapter link retires.
 */
export const REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS: Readonly<
  Record<string, ReviewedLiveAdapterTokenizedFundLink>
> = {
  "jaaa-janus-henderson-anemoy": {
    linkerCoinId: "usdf-falcon",
    adapter: "falcon",
    adapterFile: "worker/src/cron/reserve-adapters/falcon.ts",
    mapName: "FALCON_TRACKED_RWA_ASSETS",
  },
  "jtrsy-anemoy": {
    linkerCoinId: "usdf-falcon",
    adapter: "falcon",
    adapterFile: "worker/src/cron/reserve-adapters/falcon.ts",
    mapName: "FALCON_TRACKED_RWA_ASSETS",
  },
};

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return null;
}

export function extractAdapterMappedCoinIds(
  adapterFile: string,
  mapName: string,
  repoRoot = process.cwd(),
): Set<string> {
  const filePath = join(repoRoot, adapterFile);
  const source = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
  const coinIds = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === mapName &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const entry = unwrapExpression(prop.initializer);
          if (!ts.isObjectLiteralExpression(entry)) continue;
          for (const entryProp of entry.properties) {
            if (!ts.isPropertyAssignment(entryProp) || propertyNameText(entryProp.name) !== "coinId") continue;
            const value = unwrapExpression(entryProp.initializer);
            if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
              coinIds.add(value.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return coinIds;
}

/**
 * Advisory policy 2.0 retention check: every active `tokenized-fund` must be
 * linked by at least one active non-fund asset in static dependencies, reserve
 * sidecar `coinId` slices, or `dependencyReview.relationships` (or appear in
 * `REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS` backed by an active linker
 * coin and matching adapter `coinId` entry). `nonLinkDispositions` do not
 * qualify.
 */
export function getUnlinkedActiveTokenizedFundWarnings(
  coins: readonly StablecoinMeta[],
  listingDecisions: unknown = listingDecisionsAsset,
  liveAdapterOnlyLinks: Readonly<
    Record<string, ReviewedLiveAdapterTokenizedFundLink>
  > = REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
  resolveAdapterCoinIds: (adapterFile: string, mapName: string) => ReadonlySet<string> = (adapterFile, mapName) =>
    extractAdapterMappedCoinIds(adapterFile, mapName),
): string[] {
  const decisionsResult = ListingDecisionRegistrySchema.safeParse(listingDecisions);
  if (!decisionsResult.success) return [];

  const { listingClassById } = decisionsResult.data;
  const activeNonFundById = new Map<string, StablecoinMeta>();
  const linkedByActiveNonFund = new Set<string>();
  for (const coin of coins) {
    if (!isActiveStablecoinMeta(coin)) continue;
    const coinClass = listingClassById[coin.id];
    if (coinClass === "tokenized-fund" || coinClass === "excluded") continue;

    activeNonFundById.set(coin.id, coin);
    for (const dependency of coin.dependencies ?? []) {
      linkedByActiveNonFund.add(dependency.id);
    }
    for (const reserve of coin.reserves ?? []) {
      if (reserve.coinId) {
        linkedByActiveNonFund.add(reserve.coinId);
      }
    }
    for (const relationship of coin.dependencyReview?.relationships ?? []) {
      linkedByActiveNonFund.add(relationship.id);
    }
  }

  const adapterCoinIdsCache = new Map<string, ReadonlySet<string>>();
  const getAdapterCoinIds = (adapterFile: string, mapName: string): ReadonlySet<string> => {
    const cacheKey = `${adapterFile}::${mapName}`;
    let cached = adapterCoinIdsCache.get(cacheKey);
    if (!cached) {
      cached = resolveAdapterCoinIds(adapterFile, mapName);
      adapterCoinIdsCache.set(cacheKey, cached);
    }
    return cached;
  };

  const warnings: string[] = [];
  for (const coin of coins) {
    if (!isActiveStablecoinMeta(coin)) continue;
    if (listingClassById[coin.id] !== "tokenized-fund") continue;
    if (linkedByActiveNonFund.has(coin.id)) continue;
    const adapterLink = Object.prototype.hasOwnProperty.call(liveAdapterOnlyLinks, coin.id)
      ? liveAdapterOnlyLinks[coin.id]
      : undefined;
    if (adapterLink) {
      const linker = activeNonFundById.get(adapterLink.linkerCoinId);
      const linkerUsesAdapter =
        linker?.liveReservesConfig?.adapter === adapterLink.adapter &&
        linker.liveReservesConfig.suspended == null;
      if (linkerUsesAdapter && getAdapterCoinIds(adapterLink.adapterFile, adapterLink.mapName).has(coin.id)) {
        continue;
      }
      warnings.push(
        `active tokenized-fund "${coin.id}" has a stale reviewed live-adapter link (${adapterLink.linkerCoinId} via ${adapterLink.adapterFile}#${adapterLink.mapName})`,
      );
      continue;
    }
    warnings.push(
      `active tokenized-fund "${coin.id}" has no active non-fund linker in static dependencies, reserves, or dependencyReview (delist at next review or record a reviewed live-adapter link)`,
    );
  }
  return warnings;
}

function getDeadStablecoinRegistryIssues(deadCoins: readonly DeadStablecoin[]): string[] {
  const issues: string[] = [];
  const seenIds = new Map<string, string>();
  const seenLlamaIds = new Map<string, string>();
  const seenContracts = new Map<string, string>();

  for (const dead of deadCoins) {
    const existingId = seenIds.get(dead.id);
    if (existingId) {
      issues.push(`duplicate cemetery id "${dead.id}" found in ${existingId} and ${dead.name}`);
    } else {
      seenIds.set(dead.id, dead.name);
    }

    if (dead.llamaId) {
      const existingLlamaId = seenLlamaIds.get(dead.llamaId);
      if (existingLlamaId) {
        issues.push(`duplicate cemetery llamaId "${dead.llamaId}" found in ${existingLlamaId} and ${dead.id}`);
      } else {
        seenLlamaIds.set(dead.llamaId, dead.id);
      }
    }

    for (const contract of dead.contracts ?? []) {
      const key = contractDeploymentKey(contract);
      const existingContract = seenContracts.get(key);
      if (existingContract) {
        issues.push(`duplicate cemetery contract "${key}" found in ${existingContract} and ${dead.id}`);
      } else {
        seenContracts.set(key, dead.id);
      }
    }
  }

  return issues;
}

function getTrackedDeadLlamaIdOverlapIssues(
  entries: readonly StablecoinSourceEntry[],
  deadCoins: readonly DeadStablecoin[],
): string[] {
  const issues: string[] = [];
  const deadByLlamaId = new Map<string, DeadStablecoin[]>();

  for (const dead of deadCoins) {
    if (!dead.llamaId) continue;
    const existing = deadByLlamaId.get(dead.llamaId);
    if (existing) {
      existing.push(dead);
    } else {
      deadByLlamaId.set(dead.llamaId, [dead]);
    }
  }

  for (const entry of entries) {
    if (!entry.coin.llamaId || !isTrackedRuntimeCoin(entry.coin)) continue;
    const deadMatches = deadByLlamaId.get(entry.coin.llamaId) ?? [];
    for (const dead of deadMatches) {
      const waiverKey = `${entry.coin.llamaId}::${entry.coin.id}::${dead.id}`;
      if (ACTIVE_DEAD_LLAMA_ID_OVERLAP_ALLOWLIST.has(waiverKey)) continue;
      issues.push(
        `${entry.file} (${entry.coin.id}): tracked runtime llamaId "${entry.coin.llamaId}" also appears in cemetery row "${dead.id}"`,
      );
    }
  }

  return issues;
}

// Chain-only plan legs inherit the catalog address and scale. Pin the entire roster, including
// excluded deployments, so an edit cannot silently redirect a reviewed read or change its units.
export function supplyDeploymentDigest(coin: Pick<StablecoinMeta, "contracts">): string {
  const legs = (coin.contracts ?? []).map(({ chain, address, decimals }) =>
    JSON.stringify([chain, normalizeDeploymentAddress(chain, address), decimals])).sort();
  return createHash("sha256").update(JSON.stringify(legs)).digest("hex");
}

function getSupplyPlanIssues(registry: ReadonlyMap<string, StablecoinMeta>): string[] {
  const issues: string[] = [];
  const pins = new Map<string, string>();
  for (const { id, sha256 } of reviewedDeployments) {
    if (pins.has(id)) issues.push(`${id}: duplicate reviewed deployment pin`);
    pins.set(id, sha256);
  }
  for (const id of new Set([...pins.keys(), ...Object.keys(REVIEWED_ONCHAIN_SUPPLY_PLANS)])) {
    const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[id];
    const coin = registry.get(id);
    if (!coin || !plan) {
      issues.push(`${id}: reviewed deployment pin lacks a catalog coin or supply plan`);
      continue;
    }
    const digest = supplyDeploymentDigest(coin);
    if (pins.get(id) !== digest) issues.push(`${id}: review supply plan addresses and decimals before updating reviewed-supply-deployments.json (${digest})`);
    if (plan.aggregateContracts && !selectCuratedAggregateOnchainSupplyProbeContracts(coin)) {
      issues.push(`${id}: aggregate supply plan no longer resolves against the catalog`);
    }
  }
  return issues;
}

function getLogoRegistryIssues(entries: readonly StablecoinSourceEntry[]): string[] {
  let logoMap: unknown;
  try {
    logoMap = JSON.parse(readFileSync(LOGOS_FILE, "utf8")) as unknown;
  } catch (error) {
    return [`${LOGOS_FILE}: ${error instanceof Error ? error.message : String(error)}`];
  }

  if (!logoMap || typeof logoMap !== "object" || Array.isArray(logoMap)) {
    return [`${LOGOS_FILE}: expected object keyed by canonical stablecoin id`];
  }

  const issues = Object.keys(logoMap)
    .filter((key) => /^\d+$/.test(key))
    .map((key) => `${LOGOS_FILE}: raw numeric DefiLlama logo key "${key}" must be migrated to a canonical id`);
  for (const { coin } of entries) {
    if (!isActiveStablecoinMeta(coin) && !isFrozenStablecoinMeta(coin)) continue;
    const logo = (logoMap as Record<string, unknown>)[coin.id];
    if (typeof logo !== "string" || !logo.startsWith("/logos/") || logo.includes("..")
      || !statSync(join("public", logo), { throwIfNoEntry: false })?.isFile()) {
      issues.push(`${LOGOS_FILE}: ${coin.id} needs an existing local logo (found ${String(logo)})`);
    }
  }
  return issues;
}

function getIndependentAssuranceManifestWiringIssues(): string[] {
  const diskProducts = readdirSync(INDEPENDENT_ASSURANCE_MANIFEST_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => ({ file, product: file.slice(0, -".json".length).toUpperCase() }));
  const issues: string[] = [];

  for (const { file, product } of diskProducts) {
    if (!INDEPENDENT_ASSURANCE_MANIFEST_PRODUCTS.has(product)) {
      issues.push(
        `${INDEPENDENT_ASSURANCE_MANIFEST_DIR}/${file}: manifest is not imported by independent-assurance/index.ts`,
      );
    }
  }
  for (const product of INDEPENDENT_ASSURANCE_MANIFEST_PRODUCTS) {
    if (!diskProducts.some((entry) => entry.product === product)) {
      issues.push(
        `${INDEPENDENT_ASSURANCE_MANIFEST_DIR}/index.ts: imports ${product} without a matching JSON manifest`,
      );
    }
  }

  return issues;
}

export {
  getContractDeploymentIssues,
  getCrossCoinDeploymentCollisionIssues,
  getIndependentAssuranceManifestWiringIssues,
  getReferenceIssues,
};

const REMOVED_REDIRECT_FILE = "public/_redirects";

interface RedirectRule {
  source: string;
  destination: string;
  status: string;
}

function parseRedirectRules(source: string): RedirectRule[] {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [sourcePath, destination, status] = line.split(/\s+/);
      return { source: sourcePath!, destination: destination!, status: status! };
    });
}

/**
 * Retired `/stablecoin/<id>/` profiles keep a hand-maintained 301 to their
 * cemetery record, built peg hub or `/coverage/`; conversely no redirect may
 * point at a retired ID the removal list does not name.
 */
export function getRemovedStablecoinRedirectIssues(
  redirectsSource: string,
  {
    removed = REMOVED_STABLECOINS,
    pegHubs = new Set<string>(),
    trackedIds = new Set<string>(),
    cemeteryIds = new Set(DEAD_STABLECOINS.map((entry) => entry.id)),
  }: {
    removed?: readonly RemovedStablecoin[];
    pegHubs?: ReadonlySet<string>;
    trackedIds?: ReadonlySet<string>;
    cemeteryIds?: ReadonlySet<string>;
  } = {},
): string[] {
  const issues: string[] = [];
  // Fail closed on an empty removal list: both loops below would otherwise pass
  // vacuously while every retired profile URL rots.
  if (removed.length === 0) {
    issues.push("removed-stablecoin list is empty, so no retired profile redirect can be verified");
  }
  const rules = parseRedirectRules(redirectsSource);
  const listed = new Set<string>();
  for (const coin of removed) {
    if (trackedIds.has(coin.id)) issues.push(`${coin.id}: removed stablecoin is still in the tracked registry`);
    if (listed.has(coin.id)) issues.push(`${coin.id}: duplicate removed stablecoin entry`);
    listed.add(coin.id);
    if (coin.cemeteryId != null && !cemeteryIds.has(coin.cemeteryId)) {
      issues.push(`${coin.id}: cemetery record "${coin.cemeteryId}" does not exist`);
    }
    const slug = pegHubs.has(coin.pegCurrency) && ALL_PEG_SLUGS[coin.pegCurrency];
    const destination = coin.cemeteryId
      ? `/cemetery/#${coin.cemeteryId}`
      : slug ? `/stablecoins/${slug}/` : "/coverage/";
    for (const source of [`/stablecoin/${coin.id}`, `/stablecoin/${coin.id}/*`]) {
      const rule = rules.find((candidate) => candidate.source === source);
      if (!rule || rule.destination !== destination || rule.status !== "301") {
        issues.push(`${source}: expected a 301 to ${destination}`);
      }
    }
  }
  const retiredRedirectIds = rules
    .filter((rule) => /^\/stablecoins\/[a-z]+\/$|^\/coverage\/$|^\/cemetery\/#/.test(rule.destination))
    .map((rule) => /^\/stablecoin\/([a-z][^/*]*)\/?$/.exec(rule.source)?.[1])
    .filter((id): id is string => id != null);
  for (const id of retiredRedirectIds) {
    if (!listed.has(id)) {
      issues.push(`/stablecoin/${id}: redirect points at a retired profile the removal list does not name`);
    }
  }
  return issues;
}

// Phase 3.5 and docs/process/adding-a-stablecoin.md §5. Legacy profiles may
// use the structured verdict until their next editorial pass. Shrink only.
const LEGACY_MISSING_MINT_HEADLINES = new Set([
  "a7a5-old-vector", "aa-falconx-mev-capital", "aid-gaib", "alusd-alchemix", "apxusd-apyx",
  "apyusd-apyx", "asusdf-astherus", "audd-novatti", "audf-forte", "audm-macropod",
  "audm-mento", "audx-aussie-dollar-token", "ausd-agora", "autousd-auto-finance", "avusd-avant",
  "axcnh-anchorx", "bbqusdc-steakhouse", "bold-liquity", "bread-bread-coop", "brl1-brl1",
  "brla-brla-digital", "brlm-mento", "brlv-crown", "brz-transfero", "btcusd-btcfi",
  "buck-bucket-protocol", "buidl-blackrock", "busd0-usual", "cadc-cad-coin", "cadd-cad-digital",
  "cadm-mento", "cash-phantom", "cdp-enosys", "cetes-etherfuse", "ceur-celo",
  "cgo-comtech", "cgusd-cygnus-finance", "chfau-allunity", "chfm-mento", "cjpy-yamato",
  "copm-mento", "crvusd-curve", "ctusd-citrea", "cusd-cap",
  "cusd-celo", "cusdo-openeden", "deuro-deuro", "dgld-gold-token-sa", "dllr-sovryn",
  "doc-money-on-chain", "dola-inverse-finance", "dusd-alto", "dusd-dialectic", "dusd-standx",
  "eearn-ember", "emxn-telcoin", "eur0-usual", "eurau-allunity", "eurc-circle",
  "eurcv-societe-generale-forge", "eure-monerium", "euri-banking-circle", "europ-schuman", "eurot-token-teknoloji",
  "eurq-quantoz", "eurs-stasis", "eusd-electronic-usd", "eusd-telcoin", "eutbl-spiko",
  "fdusd-first-digital", "feusd-felix", "fidd-fidelity", "frax-frax", "frxusd-frax",
  "ftusd-flying-tulip", "fusd-finchain", "fusd-freedom-dollar", "fxsave-f-x-protocol", "fxusd-f-x-protocol",
  "gbpe-monerium", "gbpm-mento", "ggbr-goldfish-gold", "gho-aave", "ghsm-mento",
  "gldt-gold-dao", "gldy-streamex", "gtusdc-gauntlet", "gtusdcp-gauntlet", "gusd-gemini",
  "hbd-hive", "hbusdt-hyperbeat", "hchf-hedera-swiss-franc", "hollar-hydrated", "honey-berachain",
  "hyusd-hylo", "idrt-rupiah-token", "idrx-idrx", "iusd-indigo-protocol", "iusd-infinifi",
  "iusd-initia", "jaaa-janus-henderson-anemoy", "jpyc-jpyc", "jpym-mento", "jpyt-dephaser",
  "jtrsy-anemoy", "jupusd-jupiter", "kag-kinesis", "kau-kinesis", "kesm-mento",
  "kgst-kyrgyz-som", "kpkusdcprime-kpk", "kpkusdcyield-kpk", "krwq-iq", "lisusd-lista",
  "lusd-liquity", "lvusd-leverup", "m-m0", "mai-qidao", "meusd-mezo",
  "mf-one-midas", "mglobal-midas-fasanara", "money-defi-money", "moveusd-cfx", "msusd-metronome",
  "musd-metamask", "mxnb-juno", "mxne-real-mxn", "myrc-blox", "nect-beraborrow",
  "nusd-neutrl", "nusd-nexus", "nxusd-nereus", "onyc-onre", "ousd-open-standard",
  "ousd-origin-protocol", "pathusd-bridge", "paxg-paxos", "pgold-pleasing", "pusd-plume",
  "pusd-polymarket", "pyusd-paypal", "qcad-stablecorp", "reusd-re-protocol", "reusd-resupply",
  "rlusd-ripple", "rusd-reservoir", "said-gaib", "satusd-river", "savusd-avant",
  "sbc-brale", "sbold-k3-capital", "scrvusd-curve", "scusd-rings", "sdai-sky",
  "sdola-inverse-finance", "sfrxusd-frax", "sgho-aave", "sofid-sofi", "srusd-reservoir",
  "srusde-strata", "stcusd-cap", "steakusdc-steakhouse", "steakusdt-steakhouse", "stkgho-umbrella-aave",
  "stusds-sky", "suiusde-sui", "susd-solayer", "susd1plus-lorenzo", "susdai-usd-ai",
  "susdc-spark", "susdd-tron-dao-reserve", "susde-ethena", "susds-sky", "susdt-spark",
  "susn-noon", "syrupusdc-maple", "syrupusdt-maple", "syusd-aegis", "syzusd-yuzu",
  "tbill-openeden", "tgbp-tokenised", "thbill-theo", "thusd-theo", "trusd-tori",
  "tryb-bilira", "tusd-trueusd", "u-united-stables", "usat-tether", "usbd-bima",
  "usd0-usual", "usd1-world-liberty-financial", "usd3-3jane", "usda-alpha-partner", "usda-anzens",
  "usdaf-asymmetry", "usdai-usd-ai", "usdat-saturn", "usdc-circle", "usdcv-societe-generale-forge",
  "usdcx-movement", "usdd-tron-dao-reserve", "usde-ethena", "usdf-astherus", "usdf-falcon",
  "usdg-paxos", "usdglo-glo", "usdgo-osl", "usdh-hermetica", "usdh-hubble",
  "usdk-kast", "usdm-mega", "usdm-moneta", "usdm-monetrix", "usdn-smardex",
  "usdnr-nerona", "usdo-openeden", "usdon-ondo", "usdp-parallel", "usdp-paxos",
  "usdpt-western-union", "usdq-quantoz", "usdq-quill", "usdrif-rif", "usdsc-startale",
  "usdsui-sui", "usdt-tether", "usdtb-ethena", "usdu-unitas", "usdu-usdu-finance",
  "usdv-solomon-v2", "usdx-hex-trust", "usdx-kava", "usdxl-last", "usg-tangent",
  "usn-noon", "ussd-sonic-labs", "ustb-superstate", "ustbl-spiko", "usx-solstice",
  "usyc-hashnote", "uty-xsy", "uusd-anything-labs", "uusd-youves", "vbill-vaneck",
  "vchf-vnx", "vgbp-vnx", "vnxau-vnx", "wars-argentine-peso", "wbrl-ripio",
  "wclp-ripio", "wcop-ripio", "weusd-picwe", "wm-m0", "wmxn-ripio",
  "wpen-ripio", "wsrusd-reservoir", "wtgxx-wisdomtree", "xaum-matrixdock", "xaut-tether",
  "xdai-gnosis", "xmd-metal-dollar", "xofm-mento", "xsgd-straitsx", "xusd-babelfish",
  "xusd-straitsx", "ybold-yearn", "ylds-figure", "yousd-yield-optimizer", "yusd-aegis",
  "yusd-yieldfi", "yvusdc-yearn", "yzusd-yuzu", "zarm-mento", "zarp-zarp",
  "zchf-frankencoin", "zsd-zephyr-protocol", "zys-zephyr-protocol",
]);

type SummaryIndex = Record<string, { title?: string; text?: string }>;

function readSummaries(): SummaryIndex {
  const file = "data/ai-summaries.json";
  try {
    const parsed = z.record(z.string(), z.object({ title: z.string(), text: z.string() }))
      .parse(JSON.parse(readFileSync(file, "utf8")));
    return parsed;
  } catch (error) {
    reportError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

export function getEditorialCoverageIssues(
  coin: StablecoinMeta,
  registry: ReadonlyMap<string, StablecoinMeta>,
  summaries: SummaryIndex,
): string[] {
  if (!isActiveStablecoinMeta(coin)) return [];
  const issues: string[] = [];
  if (!coin.oneLiner?.trim()) issues.push("missing oneLiner");
  if (!resolveMechanismArchetype(coin, registry) && coin.mechanismArchetypeReview?.disposition !== "unresolved") {
    issues.push("missing mechanismArchetype or sourced unresolved review");
  }
  if (coin.proofOfReserves?.type === "independent-audit" && !coin.proofOfReserves.attestorTier) {
    issues.push("missing proofOfReserves.attestorTier for independent audit");
  }
  const summary = summaries[coin.id];
  if (!summary?.title?.trim() || !summary.text?.trim()) issues.push("missing data/ai-summaries.json title or text");
  const missing = !!coin.mintAuthority && !coin.mintAuthority.headline?.trim();
  if (missing !== LEGACY_MISSING_MINT_HEADLINES.has(coin.id)) {
    issues.push(missing ? "missing mintAuthority.headline" : "remove stale mintAuthority.headline exception");
  }
  return issues;
}

// About currently publishes grouped source names, without a separate ID
// registry. Accept a group's explicit ID or an exact normalized source name.
function sourceId(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

const disclosedSources = new Set(DATA_SOURCE_GROUPS.flatMap((group) => [
  ...("id" in group && typeof group.id === "string" ? [group.id] : []),
  sourceId(group.label), ...group.sources.split(/, | and /).map(sourceId),
]));

export function getAboutSourceIssues(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const issues: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (key === "aboutSourceId" && (typeof item !== "string" || !disclosedSources.has(sourceId(item)))) {
      issues.push(`aboutSourceId "${String(item)}" is absent from About DATA_SOURCE_GROUPS`);
    } else if (item && typeof item === "object") {
      issues.push(...getAboutSourceIssues(item));
    }
  }
  return issues;
}

function runStablecoinDataCheck(json: boolean): void {
  let canonicalOrder: string[] = [];
  let perCoinEntries: StablecoinSourceEntry[] = [];

  canonicalOrder = readCanonicalOrder();

  for (const relativePath of findRecreatedRetiredStablecoinAssetFiles()) {
    reportError(formatRecreatedRetiredAssetFileIssue(relativePath));
  }

  try {
    perCoinEntries = loadPerCoinStablecoinEntries();
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }

  try {
    loadGeneratedPerCoinCoins();
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }

  if (errors.length === 0) {
    try {
      syncGeneratedPerCoinAsset({ check: true, entries: perCoinEntries });
      if (!json) process.stdout.write(`${GENERATED_PER_COIN_ASSET_FILE}: generated aggregate is current\n`);
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  if (errors.length === 0) {
    const allEntries = perCoinEntries;
    const registry = new Map(allEntries.map(({ coin }) => [coin.id, coin]));
    const summaries = readSummaries();
    for (const source of PRICING_SOURCE_REGISTRY) {
      for (const issue of getAboutSourceIssues(source)) reportError(`shared/lib/pricing-source-registry.ts: ${source.key}: ${issue}`);
    }
    for (const { coin, file } of allEntries) {
      for (const issue of [...getEditorialCoverageIssues(coin, registry, summaries), ...getAboutSourceIssues(coin)]) {
        reportError(`${file}: ${coin.id}: ${issue}`);
      }
    }
    const knownIds = new Set(perCoinEntries.map((entry) => entry.coin.id));

    for (const issue of findDuplicateStablecoinIds(allEntries)) {
      reportError(
        `${STABLECOIN_DATA_DIR}: duplicate stablecoin id "${issue.id}" found in ${issue.entries.map((entry) => entry.file).join(", ")}`,
      );
    }

    for (const issue of getDeadStablecoinRegistryIssues(DEAD_STABLECOINS)) {
      reportError(`${STABLECOIN_DATA_DIR}/../dead-stablecoins.json: ${issue}`);
    }

    for (const issue of getTrackedDeadLlamaIdOverlapIssues(allEntries, DEAD_STABLECOINS)) {
      reportError(issue);
    }

    const coverage = checkMintBurnCoverage(registry);
    for (const key of coverage.gaps) reportWarning(`${key}: external-validated-network bridge matcher missing`);
    for (const issue of [...getSupplyPlanIssues(registry), ...coverage.issues, ...getLogoRegistryIssues(allEntries)]) {
      reportError(issue);
    }
    for (const issue of getIndependentAssuranceManifestWiringIssues()) {
      reportError(issue);
    }

    for (const issue of getListingGovernanceIssues(allEntries.map((entry) => entry.coin))) {
      reportError(`${STABLECOIN_DATA_DIR}: ${issue}`);
    }

    for (const warning of getUnlinkedActiveTokenizedFundWarnings(allEntries.map((entry) => entry.coin))) {
      reportWarning(`${STABLECOIN_DATA_DIR}: ${warning}`);
    }

    const canonicalIssues = findCanonicalOrderIssues(canonicalOrder, allEntries);
    for (const id of canonicalIssues.duplicateIds) {
      reportError(`${STABLECOIN_DATA_DIR}/${CANONICAL_ORDER_ASSET_FILE}: duplicate stablecoin ID "${id}"`);
    }
    for (const id of canonicalIssues.unknownIds) {
      reportError(`${STABLECOIN_DATA_DIR}/${CANONICAL_ORDER_ASSET_FILE}: unknown stablecoin ID "${id}"`);
    }
    if (canonicalIssues.missingIds.length > 0) {
      reportError(
        `${STABLECOIN_DATA_DIR}/${CANONICAL_ORDER_ASSET_FILE}: missing tracked stablecoin IDs ${canonicalIssues.missingIds.join(", ")}`,
      );
    }

    for (const entry of allEntries) {
      const chains = new Set([
        ...entry.coin.mintAuthority?.controls?.map((control) => control.chain) ?? [],
        ...entry.coin.bridgeRouteRisk?.controls?.map((control) => control.controllerChain) ?? [],
        ...entry.coin.bridgeRouteRisk?.routes?.map((route) => route.controllerChain) ?? [],
      ]);
      for (const chain of chains) {
        if (chain && chain !== "multichain" && !Object.hasOwn(CHAIN_META, chain)) {
          reportWarning(`${entry.file} (${entry.coin.id}): unresolved controller chain "${chain}"`);
        }
      }
      for (const violation of validateMintBridgeOwnership(entry.coin, { enforce: true })) {
        const message = `${entry.file} (${entry.coin.id}) [${violation.code}] ${violation.path}: ${violation.message}`;
        reportError(message);
      }

      const reserveTotalIssue = getReserveTotalIssue(entry.coin);
      if (reserveTotalIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${reserveTotalIssue}`);
      }

      for (const reservePublicLabelIssue of getReservePublicLabelIssues(entry.coin)) {
        reportError(`${entry.file} (${entry.coin.id}): ${reservePublicLabelIssue}`);
      }

      const dependencyTotalIssue = getDependencyTotalIssue(entry.coin);
      if (dependencyTotalIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${dependencyTotalIssue}`);
      }

      for (const pegMatchIssue of getCommodityAllocatedPegMatchIssues(entry.coin)) {
        reportError(`${entry.file} (${entry.coin.id}): ${pegMatchIssue}`);
      }

      for (const overlapIssue of getDependencyReserveOverlapIssues(entry.coin)) {
        reportError(`${entry.file} (${entry.coin.id}): ${overlapIssue}`);
      }

      for (const reserveDependencyTypeLinkIssue of getReserveDependencyTypeLinkIssues(entry.coin)) {
        reportError(`${entry.file} (${entry.coin.id}): ${reserveDependencyTypeLinkIssue}`);
      }
      for (const issue of getLiveReserveDependencyTypeLinkIssues(entry.coin.liveReservesConfig?.params)) {
        reportError(`${entry.file} (${entry.coin.id}): ${issue}`);
      }
      const terminalConfigIssue = getTerminalLiveReserveConfigIssue(entry.coin);
      if (terminalConfigIssue) reportError(`${entry.file} (${entry.coin.id}): ${terminalConfigIssue}`);

      const overdueListingReviewIssue = getOverdueListingStatusReviewIssue(entry.coin);
      if (overdueListingReviewIssue) reportWarning(`${entry.file} (${entry.coin.id}): ${overdueListingReviewIssue}`);

      const algorithmicBackingIssue = getTrackedAlgorithmicBackingIssue(entry.coin);
      if (algorithmicBackingIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${algorithmicBackingIssue}`);
      }

      const runtimeAdmissionIssue = getRuntimeAdmissionIssue(entry.coin);
      if (runtimeAdmissionIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${runtimeAdmissionIssue}`);
      }

      const commodityOuncesIssue = getCommodityOuncesIssue(entry.coin);
      if (commodityOuncesIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${commodityOuncesIssue}`);
      }

      const commodityProtocolSlugIssue = getCommodityProtocolSlugIssue(entry.coin);
      if (commodityProtocolSlugIssue) {
        reportWarning(`${entry.file} (${entry.coin.id}): ${commodityProtocolSlugIssue}`);
      }

      const pegRuntimeSupportIssue = getPegRuntimeSupportIssue(entry.coin);
      if (pegRuntimeSupportIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${pegRuntimeSupportIssue}`);
      }

      const reserveReviewDateOrderIssue = getReserveReviewDateOrderIssue(entry.coin);
      if (reserveReviewDateOrderIssue) {
        reportError(`${entry.file} (${entry.coin.id}): ${reserveReviewDateOrderIssue}`);
      }

      for (const referenceIssue of getReferenceIssues(entry.coin, knownIds)) {
        reportError(`${entry.file} (${entry.coin.id}): ${referenceIssue}`);
      }

      for (const contractIssue of getContractDeploymentIssues(entry.coin)) {
        reportError(`${entry.file} (${entry.coin.id}): ${contractIssue}`);
      }
    }

    for (const error of validateVariantRelationships(allEntries.map((entry) => entry.coin))) {
      reportError(`${STABLECOIN_DATA_DIR}: ${error}`);
    }

    for (const issue of getCrossCoinDeploymentCollisionIssues(allEntries.map((entry) => entry.coin))) {
      reportError(`${STABLECOIN_DATA_DIR}: ${issue}`);
    }

    // Active coins disambiguate a shared symbol by deployment address.
    for (const issue of getCollidingSymbolContractIssues(
      allEntries.map((entry) => entry.coin).filter((coin) => isActiveStablecoinMeta(coin)),
    )) {
      reportError(`${STABLECOIN_DATA_DIR}: ${issue}`);
    }

    for (const issue of findBlacklistabilityReviewIssues(allEntries.map((entry) => entry.coin))) {
      reportError(`${STABLECOIN_DATA_DIR}: ${issue.id}: ${issue.message}`);
    }

    // Reviewed redemption dispositions must still describe the active corpus;
    // missing rows remain advisory backlog for `npm run audit:coverage`.
    // Oracle structural gaps block below; research freshness stays advisory.
    const coverageCoins = allEntries.map((entry) => entry.coin);
    const redemptionDispositions = validateReviewedRedemptionDispositionRows({
      trackedCoins: coverageCoins,
      activeCoins: coverageCoins.filter((coin) => isActiveStablecoinMeta(coin)),
    });
    for (const issue of redemptionDispositions.rowErrors) {
      reportError(`redemption coverage dispositions: ${issue}`);
    }
    if (redemptionDispositions.missingIds.length > 0) {
      reportWarning(
        `redemption coverage dispositions: active unconfigured stablecoins without a reviewed row: ` +
          `${redemptionDispositions.missingIds.join(", ")} ` +
          `(npm run audit:coverage -- --domain=redemption-coverage)`,
      );
    }

    for (const issue of [...getBridgeIssuerSignatureIssues(coverageCoins), ...getUnsharedBridgeNameIssues(coverageCoins)]) {
      reportError(`${STABLECOIN_DATA_DIR}: ${issue}`);
    }

    for (const finding of analyzeOracleRiskCoverage(coverageCoins).findings) {
      const message = `${STABLECOIN_DATA_DIR}: ${finding.id} (${finding.symbol}): oracleRisk ${finding.kind} — ${finding.detail}`;
      if (isBlockingOracleRiskCoverageFinding(finding)) {
        reportError(message);
      } else {
        reportWarning(message);
      }
    }

    // Advisory only: catches `collateral` prose written from a
    // governance-approved/eligible asset list instead of the observed balances
    // the reviewed slices record (the frxUSD USCC/JTRSY/AUSD defect). Tier 2 is
    // the tolerated noise floor (look-through and taxonomy naming), so only its
    // count is printed.
    const collateralDrift = findCollateralProseReserveDriftFindings(allEntries.map((entry) => entry.coin));
    for (const finding of collateralDrift.filter((candidate) => candidate.tier === 1)) {
      reportWarning(`${STABLECOIN_DATA_DIR}: ${finding.coinId}: ${finding.message}`);
    }
    const collateralDriftTier2 = collateralDrift.filter((candidate) => candidate.tier === 2).length;
    if (collateralDriftTier2 > 0) {
      if (!json) process.stdout.write(
        `note: ${collateralDriftTier2} further coin(s) name a tracked symbol absent from their reviewed reserve ` +
          `slices without eligibility modality (look-through / taxonomy naming; not reviewed as drift).\n`,
      );
    }
  }

  try {
    const coins = perCoinEntries.map(({ coin }) => coin);
    const trackedIds = new Set(coins.map((coin) => coin.id));
    const hubs = selectPegHubCurrencies({
      active: coins.filter(isActiveStablecoinMeta),
      preLaunch: coins.filter(isPreLaunchStablecoinMeta),
    });
    const pegHubs = new Set([...hubs.activePegCurrencies, ...hubs.preLaunchHubPegCurrencies]);
    for (const issue of getRemovedStablecoinRedirectIssues(readFileSync(REMOVED_REDIRECT_FILE, "utf8"), { trackedIds, pegHubs })) {
      reportError(`${REMOVED_REDIRECT_FILE}: ${issue}`);
    }
  } catch (error) {
    reportError(`${REMOVED_REDIRECT_FILE}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!json) for (const warning of warnings) process.stdout.write(`warning: ${warning}\n`);
  const suffix = warnings.length ? ` (${warnings.length} warning(s))` : "";
  process.exitCode = reportViolations({
    guard: "stablecoin-data", json,
    violations: errors.map((error) => sourceViolation("stablecoin-data", error, STABLECOIN_DATA_DIR)),
    summary: errors.length ? undefined : `Stablecoin data validation: OK${suffix}`,
  });
}

const USAGE = "Usage: npm run check:stablecoin-data -- [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  runStablecoinDataCheck(values.json === true);
}, { label: "check:stablecoin-data", usage: USAGE });
