import {
  CLIENT_ENTITIES,
  CLIENT_ENTITY_BY_ID,
  getClientCoinIdsForEntity,
  getClientEntityLinksForCoin,
  getDirectCustodianCoinIdsForEntity,
} from "@shared/lib/entities/client-registry";
import { getLoanCollateralCoinIdsForProtocol } from "@shared/lib/loan-collateral-exposure";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";

/**
 * Entities exposed to at least 3 distinct active stablecoin families (after
 * collapsing `variantOf` wrapper tokens into their root parent family) are
 * indexed as shared counterparty or infrastructure hubs. Recognized flagship
 * primary issuers and regulated US/EU trust-charter issuers pass via the
 * explicit primary-issuer allowlist below; all other hubs stay browsable with
 * `noindex, follow`.
 */
const MIN_INDEXABLE_ENTITY_ACTIVE_COINS = 3;

/**
 * Explicit primary-issuer exception: recognized flagship stablecoin issuers and
 * regulated trust-charter issuers that remain indexable even when directly
 * bound to fewer than 3 distinct active coin families, provided they hold at
 * least one active direct issuer binding (`genius-issuer` or `mica-issuer`).
 */
const PRIMARY_ISSUER_INDEXABLE_ENTITY_IDS: ReadonlySet<string> = new Set([
  "bitgo-bank-and-trust-na",
  "blackrock-buidl-fund-ltd",
  "circle-internet-financial-europe-sas",
  "circle-internet-financial-llc",
  "ethena-bvi-ltd",
  "fd121-limited",
  "fidelity-digital-assets-na",
  "gemini-trust-company-llc",
  "monerium-hf",
  "paxos-digital-singapore-pte",
  "paxos-issuance-europe-oy",
  "paxos-trust-company-llc",
  "paxos-trust-company-na",
  "sky-protocol",
  "societe-generale-forge",
  "sofi-bank-n-a",
  "standard-custody-trust-company-llc",
  "tether-international-sa-de-cv",
  "tg-commodities-sa-de-cv",
  "usual-dao",
]);

function filterActiveCoinIds(coinIds: Iterable<string>): string[] {
  return [...new Set(coinIds)]
    .filter((coinId) => {
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId);
      return meta ? isActiveStablecoinMeta(meta) : false;
    })
    .sort();
}

/**
 * Resolves wrapper/savings variants (`variantOf`) to their root parent coin ID
 * so e.g. `crvUSD + scrvUSD` or `GHO + sGHO` count as one coin family.
 */
function resolveCoinFamilyId(coinId: string): string {
  let current = coinId;
  const visited = new Set<string>();
  while (!visited.has(current)) {
    visited.add(current);
    const parent = CLIENT_TRACKED_META_BY_ID.get(current)?.variantOf;
    if (!parent) break;
    current = parent;
  }
  return current;
}

/** Active coins with direct registry bindings (excludes non-scoring borrow-market records). */
export function getActiveDirectCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getClientCoinIdsForEntity(entityId));
}

/** Active coins where this entity is a direct custodian (`exposureLayer === "direct"` on `custody-provider`). */
export function getActiveDirectCustodianCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getDirectCustodianCoinIdsForEntity(entityId));
}

/** Active coins appearing in non-scoring borrow-market collateral records for this protocol. */
export function getActiveBorrowMarketCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds(getLoanCollateralCoinIdsForProtocol(entityId));
}

/**
 * Union of active direct and active borrow-market exposed coins — used solely
 * for hub indexability (`isEntityHubIndexable`) so lending-protocol hubs like
 * Morpho, Aave, Pendle, and Euler remain indexed without mixing borrow records
 * into direct counterparty counts.
 */
function getActiveExposedCoinIdsForEntity(entityId: string): string[] {
  return filterActiveCoinIds([
    ...getClientCoinIdsForEntity(entityId),
    ...getLoanCollateralCoinIdsForProtocol(entityId),
  ]);
}

/** Distinct active coin family IDs after collapsing `variantOf` wrappers. */
function getActiveExposedCoinFamilyIdsForEntity(entityId: string): string[] {
  return [...new Set(getActiveExposedCoinIdsForEntity(entityId).map(resolveCoinFamilyId))].sort();
}

function hasActiveDirectIssuerBinding(entityId: string): boolean {
  return getActiveDirectCoinIdsForEntity(entityId).some((coinId) =>
    getClientEntityLinksForCoin(coinId).some(
      (link) =>
        link.entityId === entityId &&
        link.exposureLayer === "direct" &&
        (link.surfaces.includes("genius-issuer") || link.surfaces.includes("mica-issuer")),
    ),
  );
}

function isPrimaryIssuerEntityException(entityId: string): boolean {
  return (
    PRIMARY_ISSUER_INDEXABLE_ENTITY_IDS.has(entityId) &&
    CLIENT_ENTITY_BY_ID.has(entityId) &&
    hasActiveDirectIssuerBinding(entityId)
  );
}

export function isEntityHubIndexable(entityId: string): boolean {
  return (
    getActiveExposedCoinFamilyIdsForEntity(entityId).length >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS ||
    isPrimaryIssuerEntityException(entityId)
  );
}

export function getIndexableEntityIds(): string[] {
  return CLIENT_ENTITIES.filter((entity) => isEntityHubIndexable(entity.id))
    .map((entity) => entity.id)
    .sort();
}
