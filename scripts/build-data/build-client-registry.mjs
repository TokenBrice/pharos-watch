#!/usr/bin/env node

/**
 * Build-time projections of `shared/data/stablecoins/coins.generated.json`
 * into compact browser- and Worker-facing JSON consumed by
 * `shared/lib/stablecoins/client-registry.ts`, the compliance route, and the
 * bundled Telegram Mini App catalog.
 *
 * The browser registry is split into one small canonical list and one
 * on-demand detail JSON per coin. The list is intentionally limited to
 * identity, lifecycle, filtering, and compact badge fields; evidence-heavy
 * metadata is loaded only when a detail surface asks for it.
 *
 * Modes:
 *   node --import tsx scripts/build-data/build-client-registry.mjs           # write files
 *   node --import tsx scripts/build-data/build-client-registry.mjs --check   # CI guard
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  GENIUS_CLIENT_PROFILE_FIELDS,
  GENIUS_COMPLIANCE_PROFILE_FIELDS,
  GENIUS_COMPLIANCE_SUMMARY_FIELDS,
  STABLECOIN_CLIENT_DETAIL_FIELDS,
  STABLECOIN_CLIENT_LIST_FIELDS,
} from "../../shared/types/stablecoin-client-meta.ts";
import { LISTING_CLASS_VALUES as TAXONOMY_LISTING_CLASS_VALUES } from "../../shared/types/stablecoin-taxonomy.ts";
import { resolveMintAuthorityStatusKind } from "../../shared/lib/classification/mint-authority.ts";
import { resolveMechanismArchetype } from "../../shared/lib/classification/resolve-mechanism-archetype.ts";
import { BLACKLIST_TRACKED_STABLECOIN_IDS } from "../../shared/lib/blacklist-contract-specs.ts";
import { getHeroPegLabel } from "../../shared/lib/classification.ts";
import { getReserves } from "../../shared/lib/reserve-templates.ts";
import { decodeClientList } from "../../shared/lib/stablecoins/client-list.ts";
import {
  WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS,
  WORKER_RUNTIME_LINK_LABELS,
  WORKER_RUNTIME_ROUTE_ASSET_IDS,
  WORKER_RUNTIME_ROUTE_FIELDS,
} from "../../shared/lib/stablecoins/worker-runtime-projection.ts";
import { isRecord as isPlainObject } from "../../shared/lib/type-guards.ts";
import { createEntityResolver } from "../../shared/lib/entities/resolve.ts";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

/** @typedef {import("../../shared/types/stablecoin-client-meta").StablecoinClientMeta} StablecoinClientMeta */

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const SOURCE_JSON_REL = "shared/data/stablecoins/coins.generated.json";
const CANONICAL_ORDER_JSON_REL = "shared/data/stablecoins/canonical-order.json";
const LISTING_DECISIONS_JSON_REL = "shared/data/stablecoins/listing-decisions.json";
const LIST_OUTPUT_JSON_REL = "shared/data/stablecoins/coins.client.list.generated.json";
const DETAIL_OUTPUT_DIR_REL = "shared/data/stablecoins/coins.client.detail";
const COMPLIANCE_OUTPUT_JSON_REL = "shared/data/stablecoins/coins.compliance.generated.json";
const TELEGRAM_MINI_APP_OUTPUT_JSON_REL = "shared/data/stablecoins/coins.telegram-mini-app.generated.json";
const WORKER_RUNTIME_OUTPUT_JSON_REL = "shared/data/stablecoins/coins.worker-runtime.generated.json";
const SOURCE_JSON_ABS = resolve(REPO_ROOT, SOURCE_JSON_REL);
const CANONICAL_ORDER_JSON_ABS = resolve(REPO_ROOT, CANONICAL_ORDER_JSON_REL);
const LISTING_DECISIONS_JSON_ABS = resolve(REPO_ROOT, LISTING_DECISIONS_JSON_REL);
const LIST_OUTPUT_JSON_ABS = resolve(REPO_ROOT, LIST_OUTPUT_JSON_REL);
const DETAIL_OUTPUT_DIR_ABS = resolve(REPO_ROOT, DETAIL_OUTPUT_DIR_REL);
const COMPLIANCE_OUTPUT_JSON_ABS = resolve(REPO_ROOT, COMPLIANCE_OUTPUT_JSON_REL);
const TELEGRAM_MINI_APP_OUTPUT_JSON_ABS = resolve(REPO_ROOT, TELEGRAM_MINI_APP_OUTPUT_JSON_REL);
const WORKER_RUNTIME_OUTPUT_JSON_ABS = resolve(REPO_ROOT, WORKER_RUNTIME_OUTPUT_JSON_REL);
const BLACKLIST_STATUS_FIELD = "blacklistStatus";
const MINT_AUTHORITY_SUMMARY_FIELD = "mintAuthoritySummary";
const MINT_AUTHORITY_STATUS_FIELD = "mintAuthorityStatus";
const EMPTY_SOURCE_BY_ID = new Map();
let cachedEntityResolver = null;

function readEntityResolver() {
  if (cachedEntityResolver) return cachedEntityResolver;
  const readEntityJson = (relPath) => JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), "utf8"));
  cachedEntityResolver = createEntityResolver({
    groups: readEntityJson("shared/data/entities/corporate-groups.json").groups,
    entities: readEntityJson("shared/data/entities/entities.json").entities,
    aliases: readEntityJson("shared/data/entities/aliases.json").aliases,
    dispositions: readEntityJson("shared/data/entities/non-entity-dispositions.json").dispositions,
  });
  return cachedEntityResolver;
}
const MICA_COMPLIANCE_FIELDS = [
  "reviewedAt",
  "status",
  "tokenType",
  "authorizationType",
  "competentAuthority",
  "authorizedEntity",
  "significant",
  "references",
];
const LIVE_RESERVE_ADAPTER_FIELD = "liveReserveAdapter";
const HAS_CURATED_RESERVES_FIELD = "hasCuratedReserves";
const ALERTS_FIELD = "alerts";
const GENIUS_FIELD = "genius";
const LISTING_CLASS_FIELD = "listingClass";
const CHAIN_IDS_FIELD = "chainIds";
const LISTING_CLASS_VALUES = new Set(TAXONOMY_LISTING_CLASS_VALUES);
function readListingClassById(sourcePath = LISTING_DECISIONS_JSON_ABS) {
  const parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
  if (!isPlainObject(parsed?.listingClassById)) {
    throw new Error(`[client-registry] ${LISTING_DECISIONS_JSON_REL} has no listingClassById map`);
  }
  const byId = new Map();
  for (const [id, listingClass] of Object.entries(parsed.listingClassById)) {
    if (!LISTING_CLASS_VALUES.has(listingClass)) {
      throw new Error(`[client-registry] invalid listing class for ${id} in ${LISTING_DECISIONS_JSON_REL}`);
    }
    byId.set(id, listingClass);
  }
  return byId;
}

/**
 * Read the full source catalog. `runCli` parses once and shares the array via
 * each builder's `sourceCoins`; fixture callers that omit it get a path-scoped read.
 */
function readSourceCoins(sourceJsonPath = SOURCE_JSON_ABS) {
  return JSON.parse(readFileSync(sourceJsonPath, "utf8"));
}

/** @param {readonly string[]} [geniusClientFields] */
function projectRawCoin(coin, clientFields, geniusClientFields = GENIUS_CLIENT_PROFILE_FIELDS) {
  const projected = {};
  for (const field of clientFields) {
    if (Object.prototype.hasOwnProperty.call(coin, field)) {
      projected[field] = field === GENIUS_FIELD ? projectGeniusProfile(coin[field], geniusClientFields) : coin[field];
    }
  }
  return projected;
}

/**
 * @param {readonly string[]} [geniusClientFields]
 * @returns {Partial<StablecoinClientMeta>}
 */
export function projectCoin(coin, clientFields, geniusClientFields = GENIUS_CLIENT_PROFILE_FIELDS) {
  const projected = projectRawCoin(coin, clientFields, geniusClientFields);
  const blacklistStatus = projectBlacklistStatus(coin);
  if (blacklistStatus !== undefined) projected[BLACKLIST_STATUS_FIELD] = blacklistStatus;
  const mintAuthoritySummary = projectMintAuthoritySummary(coin);
  if (mintAuthoritySummary) projected[MINT_AUTHORITY_SUMMARY_FIELD] = mintAuthoritySummary;
  const liveReserveAdapter = projectLiveReserveAdapter(coin);
  if (liveReserveAdapter !== undefined) projected[LIVE_RESERVE_ADAPTER_FIELD] = liveReserveAdapter;
  return projected;
}

export function projectChainIds(coin) {
  const chains = new Set();
  for (const deployment of [...(coin?.contracts ?? []), ...(coin?.tradedContracts ?? [])]) {
    if (typeof deployment?.chain === "string" && deployment.chain.length > 0) {
      chains.add(deployment.chain);
    }
  }
  return [...chains].sort();
}


export function projectListCoin(coin, listFields, listingClass, sourceById) {
  const projected = projectRawCoin(coin, listFields);
  for (const field of listFields) {
    if (projected[field] === null) delete projected[field];
  }
  const mechanismArchetype = resolveMechanismArchetype(coin, sourceById ?? EMPTY_SOURCE_BY_ID);
  if (mechanismArchetype !== null) projected.mechanismArchetype = mechanismArchetype;
  else delete projected.mechanismArchetype;
  projected[CHAIN_IDS_FIELD] = projectChainIds(coin);
  projected[LISTING_CLASS_FIELD] = listingClass;
  projected.hasAuthoredDependencyEvidence = !!coin?.variantOf ||
    (coin?.dependencies?.length ?? 0) > 0 ||
    (coin?.reserves?.some((reserve) => !!reserve.coinId) ?? false);
  const blacklistStatus = projectBlacklistStatus(coin);
  if (blacklistStatus !== undefined) projected[BLACKLIST_STATUS_FIELD] = blacklistStatus;
  const custodyModel = coin?.custodyModel;
  if (typeof custodyModel === "string") projected.custodyModel = custodyModel;
  const mintAuthoritySummary = projectMintAuthoritySummary(coin);
  if (mintAuthoritySummary) {
    projected[MINT_AUTHORITY_SUMMARY_FIELD] = {
      mintPath: mintAuthoritySummary.mintPath,
      authorityPosture: mintAuthoritySummary.authorityPosture,
      confidence: mintAuthoritySummary.confidence,
      ...(mintAuthoritySummary.inheritedFrom ? { inheritedFrom: mintAuthoritySummary.inheritedFrom } : {}),
    };
  }
  const liveReserveAdapter = projectLiveReserveAdapter(coin);
  if (liveReserveAdapter !== undefined) projected[LIVE_RESERVE_ADAPTER_FIELD] = liveReserveAdapter;
  if ((coin?.reserves?.length ?? 0) > 0) projected[HAS_CURATED_RESERVES_FIELD] = true;
  const mintAuthorityStatus = projectMintAuthorityStatus(coin);
  if (mintAuthorityStatus !== undefined) projected[MINT_AUTHORITY_STATUS_FIELD] = mintAuthorityStatus;
  const yieldType = coin?.yieldConfig?.yieldType;
  if (typeof yieldType === "string") projected.yieldType = yieldType;
  const alerts = projectAlerts(coin);
  if (alerts) projected[ALERTS_FIELD] = alerts;
  return projected;
}

/** @param {readonly string[]} [geniusComplianceFields] */
export function projectDetailCoin(coin, detailFields, geniusComplianceFields = GENIUS_COMPLIANCE_PROFILE_FIELDS) {
  const detail = {
    id: coin.id,
    ...projectCoin(coin, detailFields, geniusComplianceFields),
  };
  if (detail.reserves?.length) {
    detail.reserves = getReserves(coin).reserves;
    if (coin.reserveReview?.scope === "selected-slices") {
      detail.reserveCompositionScope = coin.id === "dusd-alto" ? "nominal-issuance-paths"
        : coin.reserveReview.scopedWeights ? "scoped-report"
        : coin.reserveReview.knownUnknownExposurePct === 100 ? "allocation-unavailable" : "selected-holdings";
    }
  }
  return detail;
}

export function projectLiveReserveAdapter(coin) {
  // Match the full registry's operator kill switch before publishing reader provenance.
  if (coin?.liveReservesConfig?.suspended) return undefined;
  const adapter = coin?.liveReservesConfig?.adapter;
  return typeof adapter === "string" && adapter.length > 0 ? adapter : undefined;
}

/**
 * State-bearing notices for cross-coin surfaces: every danger notice plus paused
 * and deadline notices, and any other chain-scoped notice (for its chain page),
 * never resolved history, with any chain scope. Messages and sources stay in the
 * detail projection except on `chainPagesOnly` notices, whose dossier omits them;
 * undefined when none apply.
 */
export function projectAlerts(coin) {
  const alerts = [];
  for (const notice of coin?.notices ?? []) {
    if (notice?.kind === "history") continue;
    if (notice?.type !== "danger" && notice?.kind !== "paused" && notice?.kind !== "deadline" && !notice?.chains?.length) continue;
    const chainOnlySources = notice.chainPagesOnly ? projectLinks(notice.sources) : undefined;
    alerts.push({
      type: notice.type,
      title: notice.title,
      ...(notice.kind ? { kind: notice.kind } : {}),
      ...(notice.deadline ? { deadline: notice.deadline } : {}),
      ...(notice.asOf ? { asOf: notice.asOf } : {}),
      ...(notice.chains?.length ? { chains: [...notice.chains] } : {}),
      ...(notice.chainPagesOnly ? {
        chainPagesOnly: true,
        ...(typeof notice.message === "string" && notice.message.length > 0 ? { message: notice.message } : {}),
        ...(chainOnlySources?.length ? { sources: chainOnlySources } : {}),
      } : {}),
    });
  }
  return alerts.length > 0 ? alerts : undefined;
}

export function projectBlacklistStatus(coin) {
  const reviewedStatus = coin?.blacklistabilityReview?.reviewedStatus;
  if (typeof reviewedStatus === "boolean" || reviewedStatus === "possible" || reviewedStatus === "inherited") {
    return reviewedStatus;
  }

  return undefined;
}

/** @param {readonly string[]} [geniusClientFields] */
export function projectGeniusProfile(profile, geniusClientFields = GENIUS_CLIENT_PROFILE_FIELDS) {
  if (profile === null) {
    return null;
  }
  if (!isPlainObject(profile)) {
    return undefined;
  }

  const projected = {};
  for (const field of geniusClientFields) {
    if (Object.prototype.hasOwnProperty.call(profile, field)) {
      projected[field] = projectGeniusField(field, profile[field]);
    }
  }
  return projected;
}

function projectGeniusField(field, value) {
  if (field === "references") {
    return projectLinks(value);
  }
  if (field === "applicabilityBasis" || field === "foreignExceptionEvidence") {
    return projectGeniusEvidence(value);
  }
  if (field === "negativeEvidenceReview") {
    return projectGeniusNegativeEvidenceReview(value);
  }
  return value;
}

export function projectMicaProfile(profile) {
  if (!isPlainObject(profile)) return undefined;
  return projectRawCoin(profile, MICA_COMPLIANCE_FIELDS);
}

function projectGeniusEvidence(value) {
  if (!isPlainObject(value) || typeof value.summary !== "string") {
    return undefined;
  }

  const projected = { summary: value.summary };
  const references = projectLinks(value.references);
  if (references && references.length > 0) {
    projected.references = references;
  }
  return projected;
}

function projectGeniusNegativeEvidenceReview(value) {
  if (!isPlainObject(value) || typeof value.summary !== "string") {
    return undefined;
  }

  const sourcesChecked = Array.isArray(value.sourcesChecked)
    ? value.sourcesChecked.filter((source) => typeof source === "string" && source.length > 0)
    : [];
  if (sourcesChecked.length === 0) {
    return undefined;
  }

  const projected = {
    sourcesChecked,
    summary: value.summary,
  };
  if (typeof value.reviewer === "string") {
    projected.reviewer = value.reviewer;
  }
  if (typeof value.reviewedAt === "string") {
    projected.reviewedAt = value.reviewedAt;
  }
  const references = projectLinks(value.references);
  if (references && references.length > 0) {
    projected.references = references;
  }
  return projected;
}

function projectLinks(links) {
  if (!Array.isArray(links)) {
    return undefined;
  }

  return links
    .filter(isPlainObject)
    .map((link) => {
      const { label, url } = link;
      if (typeof label !== "string" || typeof url !== "string") {
        return null;
      }
      const projected = { label, url };
      if (typeof link.sourceKind === "string") {
        projected.sourceKind = link.sourceKind;
      }
      if (typeof link.sourceDate === "string") {
        projected.sourceDate = link.sourceDate;
      }
      if (typeof link.accessedAt === "string") {
        projected.accessedAt = link.accessedAt;
      }
      return projected;
    })
    .filter((link) => link !== null);
}

function projectKeyCustodyAttestation(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const { kind } = value;
  if (kind !== "mpc" && kind !== "hsm") {
    return undefined;
  }

  const sources = projectLinks(value.sources);
  if (!sources || sources.length === 0) {
    return undefined;
  }

  return { kind, sources };
}

function projectMintIncidents(value) {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const incidents = value
    .filter(isPlainObject)
    .map((incident) => {
      const { date, status, resolvedAt, summary } = incident;
      const sources = projectLinks(incident.sources);
      if (
        typeof date !== "string" ||
        (status !== "active" && status !== "resolved") ||
        typeof summary !== "string" ||
        !sources ||
        sources.length === 0
      ) {
        return null;
      }
      return {
        date,
        status,
        ...(typeof resolvedAt === "string" ? { resolvedAt } : {}),
        summary,
        sources,
      };
    })
    .filter((incident) => incident !== null);

  return incidents.length > 0 ? incidents : undefined;
}

export function projectMintAuthoritySummary(coin) {
  const profile = coin?.mintAuthority;
  if (!isPlainObject(profile)) {
    return undefined;
  }

  const { mintPath, authorityPosture, confidence, inheritedFrom } = profile;
  if (typeof mintPath !== "string" || typeof authorityPosture !== "string" || typeof confidence !== "string") {
    return undefined;
  }

  const summary = { mintPath, authorityPosture, confidence };
  if (typeof inheritedFrom === "string") {
    summary.inheritedFrom = inheritedFrom;
  }

  const mintIncidents = projectMintIncidents(profile.mintIncidents);
  if (mintIncidents) {
    summary.mintIncidents = mintIncidents;
  }

  const controls = Array.isArray(profile.controls)
    ? profile.controls
        .filter(isPlainObject)
        .map((control) => {
          const {
            authorityType,
            directMintAbility,
            threshold,
            signerCount,
            timelockDelaySec,
            canRaiseCap,
            modulesOrGuardsStatus,
          } = control;
          if (typeof authorityType !== "string" || typeof directMintAbility !== "string") {
            return null;
          }
          // Cross-coin surfaces only score and classify: control labels stay on the
          // detail-page projection, while cap mutability must remain available for
          // the Mint Authority bounds component.
          const controlSummary = { authorityType, directMintAbility };
          if (typeof threshold === "number" && Number.isFinite(threshold)) controlSummary.threshold = threshold;
          if (typeof signerCount === "number" && Number.isFinite(signerCount)) controlSummary.signerCount = signerCount;
          if (typeof timelockDelaySec === "number" && Number.isFinite(timelockDelaySec)) {
            controlSummary.timelockDelaySec = timelockDelaySec;
          }
          if (canRaiseCap === true || canRaiseCap === false || canRaiseCap === "unknown") {
            controlSummary.canRaiseCap = canRaiseCap;
          }
          if (typeof modulesOrGuardsStatus === "string") {
            controlSummary.modulesOrGuardsStatus = modulesOrGuardsStatus;
          }
          const keyCustodyAttestation = projectKeyCustodyAttestation(control.keyCustodyAttestation);
          if (keyCustodyAttestation) {
            controlSummary.keyCustodyAttestation = keyCustodyAttestation;
          }
          return controlSummary;
        })
        .filter((control) => control !== null)
    : [];

  if (controls.length > 0) {
    summary.controls = controls;
  }

  return summary;
}

export function projectMintAuthorityStatus(coin) {
  const profile = coin?.mintAuthority;
  if (
    !isPlainObject(profile) ||
    typeof profile.mintPath !== "string" ||
    typeof profile.authorityPosture !== "string" ||
    typeof profile.confidence !== "string"
  ) return undefined;
  return resolveMintAuthorityStatusKind(profile);
}

/** @param {readonly string[]} [geniusClientFields] */
export function validateProjection(
  slim,
  sourceCoin,
  index,
  clientFields,
  geniusClientFields = GENIUS_CLIENT_PROFILE_FIELDS,
) {
  if (typeof slim.id !== "string" || slim.id.length === 0) {
    throw new Error(`[client-registry] entry ${index}: invalid or missing id`);
  }
  if (typeof slim.name !== "string" || slim.name.length === 0) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): invalid or missing name`);
  }
  if (typeof slim.symbol !== "string" || slim.symbol.length === 0) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): invalid or missing symbol`);
  }
  if (!slim.flags || typeof slim.flags !== "object") {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): missing flags`);
  }
  if (typeof slim.flags.pegCurrency !== "string") {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): flags.pegCurrency must be a string`);
  }
  if (typeof slim.flags.backing !== "string") {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): flags.backing must be a string`);
  }
  if (typeof slim.flags.governance !== "string") {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): flags.governance must be a string`);
  }
  // Drift guard: any field present in the slim projection must equal the
  // source value. Catches generator bugs that silently mutate values.
  for (const field of clientFields) {
    if (Object.prototype.hasOwnProperty.call(slim, field)) {
      const sourceValue =
        field === GENIUS_FIELD ? projectGeniusProfile(sourceCoin[field], geniusClientFields) : sourceCoin[field];
      const slimValue = slim[field];
      if (JSON.stringify(sourceValue) !== JSON.stringify(slimValue)) {
        throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${field} diverges from source`);
      }
    }
  }
}

export function validateGeniusComplianceProjection(
  entry,
  sourceCoin,
  index,
  geniusComplianceFields = GENIUS_COMPLIANCE_SUMMARY_FIELDS,
) {
  if (typeof entry.id !== "string" || entry.id.length === 0) {
    throw new Error(`[client-registry] compliance entry ${index}: invalid or missing id`);
  }
  if (entry.id !== sourceCoin.id) {
    throw new Error(
      `[client-registry] compliance entry ${index} (${entry.id}): id diverges from source ${sourceCoin.id}`,
    );
  }

  const sourceValue = projectGeniusProfile(sourceCoin.genius, geniusComplianceFields);
  if (JSON.stringify(sourceValue) !== JSON.stringify(entry.genius)) {
    throw new Error(`[client-registry] compliance entry ${index} (${entry.id}): genius profile diverges from source`);
  }
}

function readCanonicalOrder(sourcePath = CANONICAL_ORDER_JSON_ABS) {
  const parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string")) {
    throw new Error(`[client-registry] ${CANONICAL_ORDER_JSON_REL} is not a string array`);
  }
  return parsed;
}

function orderSourceCoins(parsed, canonicalOrder) {
  if (!Array.isArray(parsed)) {
    throw new Error(`[client-registry] ${SOURCE_JSON_REL} is not a JSON array`);
  }

  const sourceById = new Map();
  for (const coin of parsed) {
    if (sourceById.has(coin.id)) {
      throw new Error(`[client-registry] ${SOURCE_JSON_REL} contains duplicate stablecoin ID: ${coin.id}`);
    }
    sourceById.set(coin.id, coin);
  }

  const orderIds = new Set();
  for (const id of canonicalOrder) {
    if (orderIds.has(id)) {
      throw new Error(`[client-registry] ${CANONICAL_ORDER_JSON_REL} contains duplicate stablecoin ID: ${id}`);
    }
    orderIds.add(id);
  }

  const missingIds = [...sourceById.keys()].filter((id) => !orderIds.has(id));
  const unknownIds = [...orderIds].filter((id) => !sourceById.has(id));
  if (missingIds.length > 0 || unknownIds.length > 0) {
    throw new Error(
      `[client-registry] ${CANONICAL_ORDER_JSON_REL} IDs must exactly match ${SOURCE_JSON_REL} IDs` +
        ` (missing: ${missingIds.join(", ") || "none"}; unknown: ${unknownIds.join(", ") || "none"})`,
    );
  }

  return canonicalOrder.map((id) => sourceById.get(id));
}

export function validateListProjection(slim, sourceCoin, index, listFields, listingClass, sourceById) {
  const fieldsToValidate = listFields.filter((field) => field !== "mechanismArchetype");
  validateProjection(slim, sourceCoin, index, fieldsToValidate);
  if (slim.mechanismArchetype !== (resolveMechanismArchetype(sourceCoin, sourceById ?? EMPTY_SOURCE_BY_ID) ?? undefined)) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field mechanismArchetype diverges from source`);
  }
  if (!Array.isArray(slim[CHAIN_IDS_FIELD]) || JSON.stringify(slim[CHAIN_IDS_FIELD]) !== JSON.stringify(projectChainIds(sourceCoin))) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): chainIds diverge from source`);
  }
  if (slim[LISTING_CLASS_FIELD] !== listingClass) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): listingClass diverges from source`);
  }
  for (const field of ["custodyModel", BLACKLIST_STATUS_FIELD]) {
    const expected = field === BLACKLIST_STATUS_FIELD ? projectBlacklistStatus(sourceCoin) : sourceCoin[field];
    if (JSON.stringify(slim[field]) !== JSON.stringify(expected)) {
      throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${field} diverges from source`);
    }
  }
  if (slim[MINT_AUTHORITY_STATUS_FIELD] !== projectMintAuthorityStatus(sourceCoin)) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${MINT_AUTHORITY_STATUS_FIELD} diverges from source`);
  }
  const summary = projectMintAuthoritySummary(sourceCoin);
  const expectedSummary = summary
    ? {
        mintPath: summary.mintPath,
        authorityPosture: summary.authorityPosture,
        confidence: summary.confidence,
        ...(summary.inheritedFrom ? { inheritedFrom: summary.inheritedFrom } : {}),
      }
    : undefined;
  if (JSON.stringify(slim[MINT_AUTHORITY_SUMMARY_FIELD]) !== JSON.stringify(expectedSummary)) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${MINT_AUTHORITY_SUMMARY_FIELD} diverges from source`);
  }
  if (slim[LIVE_RESERVE_ADAPTER_FIELD] !== projectLiveReserveAdapter(sourceCoin)) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${LIVE_RESERVE_ADAPTER_FIELD} diverges from source`);
  }
  if ((slim[HAS_CURATED_RESERVES_FIELD] === true) !== ((sourceCoin?.reserves?.length ?? 0) > 0)) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${HAS_CURATED_RESERVES_FIELD} diverges from source`);
  }
  if (slim.yieldType !== sourceCoin?.yieldConfig?.yieldType) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field yieldType diverges from source`);
  }
  if (JSON.stringify(slim[ALERTS_FIELD]) !== JSON.stringify(projectAlerts(sourceCoin))) {
    throw new Error(`[client-registry] entry ${index} (${slim.id}): field ${ALERTS_FIELD} diverges from source`);
  }
}

function encodeClientList(listCoins) {
  // A field set describes exactly the keys present, in projection order. No sentinel
  // is needed for missing values, and null remains an ordinary value.
  const fields = [];
  const indexByKeys = new Map();
  const rows = listCoins.map((coin) => {
    const keys = Object.keys(coin);
    const signature = JSON.stringify(keys);
    let index = indexByKeys.get(signature);
    if (index === undefined) {
      index = fields.length;
      fields.push(keys);
      indexByKeys.set(signature, index);
    }
    return [index, ...Object.values(coin)];
  });
  return `${JSON.stringify({ fields, rows })}\n`;
}

export function validateClientList({ fields, rows }, listCoins, canonicalOrder) {
  for (const keys of fields) {
    if (
      !Array.isArray(keys) || new Set(keys).size !== keys.length ||
      keys.some((key) => typeof key !== "string" || key === "__proto__")
    ) {
      throw new Error("[client-registry] duplicate or invalid list field");
    }
  }
  for (const [i, row] of rows.entries()) {
    const index = row?.[0];
    if (
      !Array.isArray(row) || !Number.isInteger(index) || index < 0 || index >= fields.length ||
      row.length !== fields[index].length + 1
    ) {
      throw new Error(`[client-registry] invalid field index or value count at list row ${i}`);
    }
  }
  const decoded = decodeClientList({ fields, rows });
  if (
    decoded.length !== canonicalOrder.length || decoded.length !== listCoins.length ||
    decoded.some((coin, i) => coin.id !== canonicalOrder[i])
  ) {
    throw new Error("[client-registry] decoded list diverges from canonical order");
  }
  for (const [i, coin] of decoded.entries()) {
    if (JSON.stringify(coin) !== JSON.stringify(listCoins[i])) {
      throw new Error(`[client-registry] decoded list row ${i} (${coin.id}) diverges from projection`);
    }
  }
}

export function buildClientRegistryOutput({
  sourceJsonPath = SOURCE_JSON_ABS,
  sourceCoins = readSourceCoins(sourceJsonPath),
  canonicalOrderJsonPath = CANONICAL_ORDER_JSON_ABS,
  listingDecisionsJsonPath = LISTING_DECISIONS_JSON_ABS,
  clientFields = STABLECOIN_CLIENT_LIST_FIELDS,
  detailFields = STABLECOIN_CLIENT_DETAIL_FIELDS,
} = {}) {
  const parsed = sourceCoins;
  const canonicalOrder = readCanonicalOrder(canonicalOrderJsonPath);
  const listingClassById = readListingClassById(listingDecisionsJsonPath);
  const sourceById = new Map(parsed.map((coin) => [coin.id, coin]));
  const orderedCoins = orderSourceCoins(parsed, canonicalOrder);
  const listCoins = orderedCoins.map((coin, index) => {
    const listingClass = listingClassById.get(coin.id);
    if (!listingClass) {
      throw new Error(`[client-registry] entry ${index} (${coin.id}): missing listing decision`);
    }
    const list = projectListCoin(coin, clientFields, listingClass, sourceById);
    validateListProjection(list, coin, index, clientFields, listingClass, sourceById);
    return list;
  });
  const output = encodeClientList(listCoins);
  validateClientList(JSON.parse(output), listCoins, canonicalOrder);
  const detailCoins = orderedCoins.map((coin) => projectDetailCoin(coin, detailFields));
  const detailOutputs = detailCoins.map((detail) => ({
    id: detail.id,
    output: `${JSON.stringify(detail, null, 2)}\n`,
    detail,
  }));

  return {
    output,
    listCoins,
    detailCoins,
    detailOutputs,
  };
}

export function buildComplianceRegistryOutput({
  sourceJsonPath = SOURCE_JSON_ABS,
  sourceCoins = readSourceCoins(sourceJsonPath),
  geniusComplianceFields = GENIUS_COMPLIANCE_SUMMARY_FIELDS,
  entityResolver = readEntityResolver(),
} = {}) {
  const parsed = sourceCoins;

  if (!Array.isArray(parsed)) {
    throw new Error(`[client-registry] ${SOURCE_JSON_REL} is not a JSON array`);
  }

  const complianceEntries = [];
  const geniusEntries = [];
  parsed.forEach((coin, index) => {
    const genius = projectGeniusProfile(coin.genius, geniusComplianceFields);
    const mica = projectMicaProfile(coin.mica);
    if ((!genius || !isPlainObject(genius)) && (!mica || !isPlainObject(mica))) {
      return;
    }
    const entry = { id: coin.id };
    if (genius && isPlainObject(genius)) {
      entry.genius = genius;
      if (typeof genius.issuerEntity === "string") {
        const resolved = entityResolver.resolve("genius-issuer", genius.issuerEntity, {
          coinId: coin.id,
          allowedExposureLayers: ["direct"],
        });
        if (resolved.status === "entity") {
          entry.geniusIssuerEntityId = resolved.entity.id;
        }
      }
      if (coin.proofOfReserves?.latestReport) {
        entry.proofOfReserves = { latestReport: coin.proofOfReserves.latestReport };
      }
      validateGeniusComplianceProjection(entry, coin, index, geniusComplianceFields);
      geniusEntries.push({ id: coin.id, genius });
    }
    if (mica && isPlainObject(mica)) {
      entry.mica = mica;
      if (typeof mica.authorizedEntity === "string") {
        const resolved = entityResolver.resolve("mica-issuer", mica.authorizedEntity, {
          coinId: coin.id,
          allowedExposureLayers: ["direct"],
        });
        if (resolved.status === "entity") {
          entry.micaAuthorizedEntityId = resolved.entity.id;
        }
      }
    }
    complianceEntries.push(entry);
  });

  return {
    output: `${JSON.stringify(complianceEntries)}\n`,
    complianceEntries,
    geniusEntries,
  };
}

export function buildTelegramMiniAppCatalogOutput({
  sourceJsonPath = SOURCE_JSON_ABS,
  sourceCoins = readSourceCoins(sourceJsonPath),
  canonicalOrderJsonPath = CANONICAL_ORDER_JSON_ABS,
} = {}) {
  const parsed = sourceCoins;

  if (!Array.isArray(parsed)) {
    throw new Error(`[client-registry] ${SOURCE_JSON_REL} is not a JSON array`);
  }

  // `rank` is the 1-based position in the curated canonical market-cap order.
  // The Mini App uses it only to sort search results and followed coins.
  const symbolsById = new Map(
    parsed
      .filter((coin) => typeof coin?.id === "string" && typeof coin?.symbol === "string")
      .map((coin) => [coin.id, coin.symbol]),
  );
  const searchableCoins = orderSourceCoins(parsed, readCanonicalOrder(canonicalOrderJsonPath))
    .filter((coin) => !["frozen", "quarantined", "delisted"].includes(coin.status ?? "active"))
    .map((coin, index) => {
      if (
        typeof coin.id !== "string" ||
        typeof coin.symbol !== "string" ||
        typeof coin.name !== "string" ||
        typeof coin.flags?.pegCurrency !== "string"
      ) {
        throw new Error(`[client-registry] Mini App catalog entry ${index} has invalid metadata`);
      }
      const pegLabel = coin.flags.navToken === true
        ? getHeroPegLabel(
            coin.flags,
            typeof coin.pegReferenceId === "string" ? symbolsById.get(coin.pegReferenceId) : undefined,
          )
        : null;
      return {
        stablecoinId: coin.id,
        symbol: coin.symbol,
        name: coin.name,
        peg: coin.flags.pegCurrency,
        ...(pegLabel ? { pegLabel } : {}),
        status: coin.status ?? "active",
        rank: index + 1,
        // Wrapped, savings, or vault variant of another coin (`variantOf`); standalone yield-bearing coins stay in the base list.
        variant: typeof coin.variantOf === "string",
        yieldBearing: coin.flags.yieldBearing === true,
        liveReserves: projectLiveReserveAdapter(coin) !== undefined,
        freezeTracked: BLACKLIST_TRACKED_STABLECOIN_IDS.has(coin.id),
      };
    });

  return {
    output: `${JSON.stringify(searchableCoins, null, 2)}\n`,
    searchableCoins,
  };
}

/** @returns {import("../../shared/lib/stablecoins/worker-runtime-registry").WorkerRuntimeStablecoinMeta} */
export function projectWorkerRuntimeCoin(coin, index) {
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
  const projected = {
    id: coin.id,
    symbol: coin.symbol,
    name: coin.name,
    pegCurrency: coin.flags.pegCurrency,
    governance: coin.flags.governance,
    flags: coin.flags,
  };
  // Provider identities seed the Worker's cross-provider id indexes and fetches.
  for (const key of ["llamaId", "geckoId", "cmcSlug"]) {
    if (typeof coin[key] === "string" && coin[key].length > 0) projected[key] = coin[key];
  }
  if (typeof coin.detailProvider === "string" && coin.detailProvider.length > 0) {
    projected.detailProvider = coin.detailProvider;
  }
  if (coin.flags.navToken === true) {
    projected.navToken = true;
  }
  if (typeof coin.commodityOunces === "number") {
    projected.commodityOunces = coin.commodityOunces;
  }
  if (Object.prototype.hasOwnProperty.call(coin, "status")) {
    projected.status = coin.status;
  }
  if (Array.isArray(coin.contracts)) {
    projected.contracts = coin.contracts.map(({ kind, chain, address, decimals, amountEncoding }) => ({
      ...(kind != null ? { kind } : {}),
      chain,
      address,
      decimals,
      ...(amountEncoding != null ? { amountEncoding } : {}),
    }));
  }
  if (Array.isArray(coin.tradedContracts)) {
    projected.tradedContracts = coin.tradedContracts.map(({ kind, chain, address, decimals, amountEncoding }) => ({
      ...(kind != null ? { kind } : {}),
      chain,
      address,
      decimals,
      ...(amountEncoding != null ? { amountEncoding } : {}),
    }));
  }
  // Retain only the fields DDR's structural and terminal-evidence readers use.
  // Evidence prose, URLs, controls, and other catalog trees stay out of the heap.
  for (const key of ["mechanismArchetype", "windDownAnnouncedAt", "collateralQuality", "custodyModel", "frozenAt"]) {
    if (Object.prototype.hasOwnProperty.call(coin, key)) projected[key] = coin[key];
  }
  // Cemetery, digest, and tape readers publish the complete authored obituary.
  if (coin.obituary) projected.obituary = coin.obituary;
  if (coin.listingStatusReview) projected.listingStatusReview = { changedAt: coin.listingStatusReview.changedAt };
  if (coin.mintAuthority) {
    projected.mintAuthority = {
      mintPath: coin.mintAuthority.mintPath,
      authorityPosture: coin.mintAuthority.authorityPosture,
      ...(coin.mintAuthority.mintIncidents == null ? {} : {
        mintIncidents: coin.mintAuthority.mintIncidents.map(({ date, status, resolvedAt }) => ({
          date, status, ...(resolvedAt == null ? {} : { resolvedAt }),
        })),
      }),
    };
  }
  // Curated reserve fallbacks publish complete slices, not only DDR's risk mix.
  if (coin.reserves) projected.reserves = coin.reserves;
  if (coin.blacklistabilityReview) {
    projected.blacklistabilityReview = { reviewedStatus: coin.blacklistabilityReview.reviewedStatus };
  }
  if (coin.dependencies) projected.dependencies = coin.dependencies.map(({ id, weight }) => ({ id, weight }));
  if (WORKER_RUNTIME_ROUTE_ASSET_IDS.has(coin.id) && coin.bridgeRouteRisk?.routes) {
    projected.bridgeRouteRisk = {
      routes: coin.bridgeRouteRisk.routes.map((route) => Object.fromEntries(
        WORKER_RUNTIME_ROUTE_FIELDS.filter((field) => route[field] !== undefined).map((field) => [field, route[field]]),
      )),
    };
  }
  // Recovery's redemption/peg sidecars need identity and documentation, not
  // the full issuer/research trees or unrelated link categories.
  for (const key of ["variantOf", "variantKind", "yieldConfig", "pegReferenceId", "protocolSlug", "launchDate"]) {
    if (Object.prototype.hasOwnProperty.call(coin, key)) projected[key] = coin[key];
  }
  if (coin.pegScoreCoverage) projected.pegScoreCoverage = { startDate: coin.pegScoreCoverage.startDate };
  if (coin.proofOfReserves) projected.proofOfReserves = {
    url: coin.proofOfReserves.url,
    ...(coin.proofOfReserves.provider == null ? {} : { provider: coin.proofOfReserves.provider }),
    // Only the tiers that name no verified report, so redemption docs never cite one as a reserve feed.
    ...(["none", "undisclosed"].includes(coin.proofOfReserves.attestorTier)
      ? { attestorTier: coin.proofOfReserves.attestorTier } : {}),
  };
  if (coin.links) projected.links = coin.links
    .filter(({ label }, index) => index === 0 || WORKER_RUNTIME_LINK_LABELS.has(label))
    .map(({ label, url }) => ({ label, url }));
  // Configured, non-suspended feeds need complete adapter inputs; suspended
  // feeds keep their full review so curated fallbacks stay complete. Readable
  // curated-only coins project the compact reserveReview slice needed for
  // curated reserve fallbacks and composition freshness checks.
  if (isPlainObject(coin.liveReservesConfig)) {
    if (!coin.liveReservesConfig.suspended) projected.liveReservesConfig = coin.liveReservesConfig;
    if (coin.reserveReview) projected.reserveReview = coin.reserveReview;
  } else if (
    coin.status !== "pre-launch"
    && Array.isArray(coin.reserves)
    && coin.reserves.length > 0
    && isPlainObject(coin.reserveReview)
  ) {
    projected.reserveReview = projectRawCoin(coin.reserveReview, WORKER_RUNTIME_CURATED_RESERVE_REVIEW_FIELDS);
  }
  if (
    (coin.status == null || coin.status === "active")
    && isPlainObject(coin.liveReservesConfig)
    && !coin.liveReservesConfig.suspended
  ) {
    const { adapter, breakerScope } = coin.liveReservesConfig;
    if (typeof adapter === "string" && adapter.length > 0) {
      projected.liveReserveCircuitSource = `live-reserves:${
        typeof breakerScope === "string" && breakerScope.length > 0 ? breakerScope : adapter
      }`;
    }
  }
  return projected;
}

export function buildWorkerRuntimeRegistryOutput({
  sourceJsonPath = SOURCE_JSON_ABS,
  sourceCoins = readSourceCoins(sourceJsonPath),
  canonicalOrderJsonPath = CANONICAL_ORDER_JSON_ABS,
} = {}) {
  const parsed = sourceCoins;
  const canonicalOrder = readCanonicalOrder(canonicalOrderJsonPath);
  const orderedCoins = orderSourceCoins(parsed, canonicalOrder);
  const runtimeCoins = orderedCoins.map((coin, index) => projectWorkerRuntimeCoin(coin, index));
  return {
    output: `${JSON.stringify(runtimeCoins, null, 2)}\n`,
    runtimeCoins,
  };
}

function detailOutputPath(id) {
  return resolve(DETAIL_OUTPUT_DIR_ABS, `${id}.generated.json`);
}

export function runCli({ checkMode = process.argv.includes("--check") } = {}) {
  // One read/parse of the ~16 MB catalog shared by all four builders; none of
  // them mutates the array, so passing the same instance is safe.
  const sourceCoins = readSourceCoins();
  const { output, listCoins, detailOutputs } = buildClientRegistryOutput({ sourceCoins });
  const { output: complianceOutput, geniusEntries } = buildComplianceRegistryOutput({ sourceCoins });
  const { output: telegramMiniAppOutput, searchableCoins } = buildTelegramMiniAppCatalogOutput({ sourceCoins });
  const { output: workerRuntimeOutput, runtimeCoins } = buildWorkerRuntimeRegistryOutput({ sourceCoins });

  if (checkMode) {
    const currentList = existsSync(LIST_OUTPUT_JSON_ABS) ? readFileSync(LIST_OUTPUT_JSON_ABS, "utf8") : "";
    const currentCompliance = existsSync(COMPLIANCE_OUTPUT_JSON_ABS)
      ? readFileSync(COMPLIANCE_OUTPUT_JSON_ABS, "utf8")
      : "";
    const currentTelegramMiniApp = existsSync(TELEGRAM_MINI_APP_OUTPUT_JSON_ABS)
      ? readFileSync(TELEGRAM_MINI_APP_OUTPUT_JSON_ABS, "utf8")
      : "";
    const currentWorkerRuntime = existsSync(WORKER_RUNTIME_OUTPUT_JSON_ABS)
      ? readFileSync(WORKER_RUNTIME_OUTPUT_JSON_ABS, "utf8")
      : "";
    const detailIsStale = detailOutputs.some(({ id, output: expected }) => {
      const path = detailOutputPath(id);
      return !existsSync(path) || readFileSync(path, "utf8") !== expected;
    });
    if (
      currentList !== output ||
      detailIsStale ||
      currentCompliance !== complianceOutput ||
      currentTelegramMiniApp !== telegramMiniAppOutput ||
      currentWorkerRuntime !== workerRuntimeOutput
    ) {
      console.error(
        `${LIST_OUTPUT_JSON_REL}, ${DETAIL_OUTPUT_DIR_REL}, ${COMPLIANCE_OUTPUT_JSON_REL}, ${TELEGRAM_MINI_APP_OUTPUT_JSON_REL}, or ${WORKER_RUNTIME_OUTPUT_JSON_REL} is stale. Run: node --import tsx scripts/build-data/build-client-registry.mjs`,
      );
      process.exit(1);
    }
  } else {
    mkdirSync(dirname(LIST_OUTPUT_JSON_ABS), { recursive: true });
    atomicWriteFileSync(LIST_OUTPUT_JSON_ABS, output);
    mkdirSync(DETAIL_OUTPUT_DIR_ABS, { recursive: true });
    for (const { id, output: detailOutput } of detailOutputs) {
      atomicWriteFileSync(detailOutputPath(id), detailOutput);
    }
    mkdirSync(dirname(COMPLIANCE_OUTPUT_JSON_ABS), { recursive: true });
    atomicWriteFileSync(COMPLIANCE_OUTPUT_JSON_ABS, complianceOutput);
    mkdirSync(dirname(TELEGRAM_MINI_APP_OUTPUT_JSON_ABS), { recursive: true });
    atomicWriteFileSync(TELEGRAM_MINI_APP_OUTPUT_JSON_ABS, telegramMiniAppOutput);
    mkdirSync(dirname(WORKER_RUNTIME_OUTPUT_JSON_ABS), { recursive: true });
    atomicWriteFileSync(WORKER_RUNTIME_OUTPUT_JSON_ABS, workerRuntimeOutput);
  }

  const detailBytes = detailOutputs.reduce((sum, entry) => sum + Buffer.byteLength(entry.output), 0);
  const reports = [
    [LIST_OUTPUT_JSON_REL, "client list", "is current", `${listCoins.length} entries`, Buffer.byteLength(output)],
    [DETAIL_OUTPUT_DIR_REL, "client details", "are current", `${detailOutputs.length} entries`, detailBytes],
    [COMPLIANCE_OUTPUT_JSON_REL, "compliance registry", "is current", `${geniusEntries.length} GENIUS entries`, Buffer.byteLength(complianceOutput)],
    [TELEGRAM_MINI_APP_OUTPUT_JSON_REL, "Mini App catalog", "is current", `${searchableCoins.length} entries`, Buffer.byteLength(telegramMiniAppOutput)],
    [WORKER_RUNTIME_OUTPUT_JSON_REL, "Worker runtime registry", "is current", `${runtimeCoins.length} entries`, Buffer.byteLength(workerRuntimeOutput)],
  ];
  for (const [rel, label, verb, count, bytes] of reports) {
    console.log(`${rel}: ${checkMode ? `${label} ${verb}` : `wrote ${label}`} (${count}, ${bytes} bytes)`);
  }
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  runCli();
}
