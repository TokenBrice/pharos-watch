#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CanonicalEntitiesFileSchema,
  CorporateGroupsFileSchema,
  EntityAliasesFileSchema,
  NonEntityDispositionsFileSchema,
  type AliasSurface,
  type CanonicalEntity,
  type CorporateGroup,
  type EntityAliasBinding,
} from "../../shared/types/entities";
import {
  LENDER_COLLATERAL_CLASS_VALUES,
  LoanCollateralExposureShardSchema,
} from "../../shared/types/loan-collateral-exposure";
import { LenderCollateralClassesRegistrySchema } from "../../shared/types/safety-score-v9-lender-book";
import {
  normalizeAliasRaw,
  normalizeBrandToken,
  normalizeLegalNameForComparison,
} from "../../shared/lib/entities/normalize";
import { createEntityResolver } from "../../shared/lib/entities/resolve";
import { isActiveStablecoinMeta } from "../../shared/lib/stablecoins/status";
import {
  ENTITY_CLIENT_OUTPUT_REL,
  serializeClientEntityRegistry,
} from "../build-data/build-entity-registry.ts";
import {
  LOAN_COLLATERAL_INDEX_OUTPUT_REL,
  LOAN_COLLATERAL_SHARD_FILES,
  serializeLoanCollateralExposureIndex,
} from "../build-data/build-loan-collateral-exposure.ts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const EXEMPT_RESERVE_ASSET_CLASSES = new Set([
  "treasury-bill",
  "government-security",
  "commodity-allocated",
]);

const TRACKED_INFRA_FAMILY_PATTERNS: readonly { readonly id: string; readonly pattern: RegExp }[] = [
  { id: "layerzero", pattern: /\blayerzero\b|\blayer\s*zero\b|\boft\b/iu },
  { id: "chainlink-ccip", pattern: /\bccip\b/iu },
  { id: "wormhole", pattern: /\bwormhole\b|\bntt\b/iu },
  { id: "hyperlane", pattern: /\bhyperlane\b/iu },
  { id: "axelar", pattern: /\baxelar\b/iu },
  { id: "circle-cctp", pattern: /\bcctp\b/iu },
  { id: "chainlink", pattern: /\bchainlink\b|\beacaggregatorproxy\b/iu },
  { id: "redstone", pattern: /\bredstone\b/iu },
  { id: "pyth", pattern: /\bpyth\b/iu },
  { id: "chronicle", pattern: /\bchronicle\b/iu },
  { id: "morpho", pattern: /\bmorpho\b|\bmetamorpho\b/iu },
  { id: "aave", pattern: /\baave\b/iu },
  { id: "euler", pattern: /\beuler\b/iu },
  { id: "pendle", pattern: /\bpendle\b/iu },
  { id: "liquity", pattern: /\bliquity\b/iu },
  { id: "m0-protocol", pattern: /(?:^|[^a-z0-9])m0(?:[^a-z0-9]|$)/iu },
];

const BORROWER_COLLATERAL_CUSTODY_PATTERN =
  /\bborrower\b.*\bcollateral\b|\bmorpho\b.*\b(?:markets|adapter|vault)\b/iu;
const LOOK_THROUGH_CUSTODY_PATTERN =
  /\b(?:underlying\s+(?:native|usdc|pyusd)|upstream\s+(?:custod|issuer|usdf|reserve))\b/iu;

interface SourceCoinRecord {
  readonly id: string;
  readonly status?: "active" | "delisted" | "pre-launch" | "frozen" | "quarantined";
  readonly jurisdiction?: { readonly country?: string };
  readonly infrastructures?: readonly string[];
  readonly liveReservesConfig?: { readonly adapter?: string; readonly suspended?: boolean };
  readonly proofOfReserves?: { readonly provider?: string };
  readonly genius?: { readonly issuerEntity?: string; readonly issuerDomicile?: string };
  readonly mica?: { readonly authorizedEntity?: string; readonly competentAuthority?: string };
  readonly reserves?: readonly { readonly assetClass?: string; readonly pct?: number }[];
  readonly custodyProfile?: {
    readonly providers?: readonly { readonly name: string }[];
  };
  readonly bridgeRouteRisk?: {
    readonly protocols?: readonly { readonly name?: string; readonly slug?: string }[];
    readonly routes?: readonly { readonly protocol?: string }[];
  };
  readonly oracleRisk?: {
    readonly branches?: readonly {
      readonly feeds?: readonly { readonly provider?: string }[];
    }[];
  };
}

const COUNTRY_NAME_TO_ISO: Readonly<Record<string, string>> = {
  "United States": "US", USA: "US", "U.S.": "US", "United Kingdom": "GB", UK: "GB",
  Switzerland: "CH", Singapore: "SG", "Hong Kong": "HK", France: "FR", Germany: "DE",
  Netherlands: "NL", Luxembourg: "LU", Ireland: "IE", Finland: "FI", Spain: "ES",
  Italy: "IT", Malta: "MT", Cyprus: "CY", Estonia: "EE", Lithuania: "LT",
  Liechtenstein: "LI", Czechia: "CZ", "Czech Republic": "CZ", Poland: "PL",
  Norway: "NO", Sweden: "SE", Denmark: "DK", Austria: "AT", Belgium: "BE",
  Portugal: "PT", Greece: "GR", Hungary: "HU", Romania: "RO", Bulgaria: "BG",
  Croatia: "HR", Slovakia: "SK", Slovenia: "SI", Iceland: "IS", Latvia: "LV",
  "South Africa": "ZA", Mexico: "MX", Brazil: "BR", Colombia: "CO", Argentina: "AR",
  Peru: "PE", Chile: "CL", Canada: "CA", Australia: "AU", "New Zealand": "NZ",
  Japan: "JP", "South Korea": "KR", Korea: "KR", Indonesia: "ID", Malaysia: "MY",
  Thailand: "TH", Vietnam: "VN", Philippines: "PH", India: "IN", Turkey: "TR",
  Israel: "IL", "United Arab Emirates": "AE", UAE: "AE", Bahrain: "BH", Qatar: "QA",
  Bermuda: "BM", "Cayman Islands": "KY", "British Virgin Islands": "VG", BVI: "VG",
  Bahamas: "BS", "El Salvador": "SV", Panama: "PA", Seychelles: "SC", Mauritius: "MU",
  Gibraltar: "GI", Jersey: "JE", Guernsey: "GG", "Isle of Man": "IM", Nigeria: "NG",
  Kenya: "KE", Ghana: "GH", China: "CN", Taiwan: "TW", Kazakhstan: "KZ",
  Kyrgyzstan: "KG", Georgia: "GE", "Marshall Islands": "MH", "Costa Rica": "CR",
};

const MICA_COMPETENT_AUTHORITY_TO_ISO: Readonly<Record<string, string>> = {
  ACPR: "FR",
  AMF: "FR",
  BaFin: "DE",
  DNB: "NL",
  AFM: "NL",
  "FIN-FSA": "FI",
  CSSF: "LU",
  CBI: "IE",
  "Central Bank of Ireland": "IE",
  MFSA: "MT",
  "Bank of Lithuania": "LT",
  "Lietuvos bankas": "LT",
  CNMV: "ES",
  BdE: "ES",
  "Banco de España": "ES",
  "Banca d'Italia": "IT",
  CONSOB: "IT",
  "Banco de Portugal": "PT",
  "Banco de Portugal (BdP)": "PT",
  CMVM: "PT",
  "Bank of Slovenia": "SI",
  "Banka Slovenije": "SI",
  "Central Bank of Iceland": "IS",
  KNF: "PL",
  "Latvijas Banka": "LV",
  CySEC: "CY",
  FSMA: "BE",
  NBB: "BE",
  Finantsinspektsioon: "EE",
  CNB: "CZ",
  "ČNB": "CZ",
  Finansinspektionen: "SE",
  HCMC: "GR",
  "Bank of Greece": "GR",
  MNB: "HU",
  HANFA: "HR",
  HNB: "HR",
  NBS: "SK",
};

const GENERIC_NON_SUPPORTING_SOURCE_PATTERN =
  /congress\.gov\/119\/plaws|bulletin-2026-3|digital-assets-licensing-applications|pharos\.watch\/about|bcreg20260924|FR-2026-19966|press-releases\/sb0|genius-act\/index-genius-act\.html/iu;

function parseCountryToIso(raw: string | undefined): string | null {
  if (!raw) return null;
  for (const [name, iso] of Object.entries(COUNTRY_NAME_TO_ISO)) {
    if (raw === name || raw.startsWith(`${name} `) || raw.startsWith(`${name},`) || raw.startsWith(`${name} (`)) {
      return iso;
    }
  }
  return null;
}

function parseMicaCompetentAuthorityToIso(raw: string | undefined, coinCountryIso?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const exact = MICA_COMPETENT_AUTHORITY_TO_ISO[trimmed];
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  if (lower === "finanstilsynet" || lower.startsWith("finanstilsynet ")) {
    if (lower.includes("norway") || lower.includes("(no)")) return "NO";
    if (lower.includes("denmark") || lower.includes("(dk)")) return "DK";
    if (coinCountryIso === "DK" || coinCountryIso === "NO") return coinCountryIso;
    return null;
  }
  for (const [name, iso] of Object.entries(MICA_COMPETENT_AUTHORITY_TO_ISO)) {
    const lowerName = name.toLowerCase();
    if (
      lower === lowerName ||
      lower.startsWith(`${lowerName} `) ||
      lower.startsWith(`${lowerName},`) ||
      lower.startsWith(`${lowerName} (`)
    ) {
      return iso;
    }
  }
  return null;
}

function readJson(root: string, relPath: string): unknown {
  return JSON.parse(readFileSync(resolve(root, relPath), "utf8"));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesWordBoundary(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || needleLower.length < 3) return false;
  const escaped = escapeRegExp(needleLower);
  const rx = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "iu");
  return rx.test(haystackLower);
}

/**
 * Detect whether a raw alias text names two distinct entities (Opus 5.6 Fix #2).
 * Such strings MUST live in `non-entity-dispositions.json` as `multi-party-unsplit`
 * with `relatedEntityIds`, never as a single-entity alias in `aliases.json`.
 */
export function detectMultiPartyEntities(
  raw: string,
  targetEntity: CanonicalEntity,
  entities: readonly CanonicalEntity[],
  groups: readonly CorporateGroup[],
): string[] {
  const normalized = normalizeAliasRaw(raw);
  const lower = normalized.toLowerCase();
  const targetLegalNorm = normalizeLegalNameForComparison(targetEntity.legalName);
  const rawLegalNorm = normalizeLegalNameForComparison(normalized);

  // An exact match to the target entity's own registered legal name is never multi-party.
  if (
    rawLegalNorm === targetLegalNorm ||
    (targetEntity.registeredNameAliases ?? []).some(
      (variant) => normalizeLegalNameForComparison(variant) === rawLegalNorm,
    )
  ) {
    return [];
  }

  const otherMatched = new Set<string>();

  // 1. Check multi-protocol overlap across the 16 canonical infrastructure families.
  const infraHits = TRACKED_INFRA_FAMILY_PATTERNS.filter(({ pattern }) => pattern.test(normalized))
    .map(({ id }) => id);
  const dedupedInfraHits = infraHits.filter(
    (id) => !(id === "chainlink" && infraHits.includes("chainlink-ccip")),
  );
  if (dedupedInfraHits.length >= 2) {
    for (const hit of dedupedInfraHits) {
      if (hit !== targetEntity.id) otherMatched.add(hit);
    }
  }

  // 2. Check explicit sibling or external legal-entity names inside raw text.
  const targetGroup = targetEntity.corporateGroupId;
  for (const candidate of entities) {
    if (candidate.id === targetEntity.id) continue;
    // Skip chainlink vs chainlink-ccip overlap on Chainlink CCIP strings
    if (
      (targetEntity.id === "chainlink-ccip" && candidate.id === "chainlink") ||
      (targetEntity.id === "chainlink" && candidate.id === "chainlink-ccip")
    ) {
      continue;
    }
    const candLegal = normalizeAliasRaw(candidate.legalName).toLowerCase();
    // Same-group exact single-entity parent/subsidiary legal name is coin-scoped by RF-2, not multi-party.
    if (
      targetGroup &&
      candidate.corporateGroupId === targetGroup &&
      rawLegalNorm === normalizeLegalNameForComparison(candidate.legalName)
    ) {
      continue;
    }
    // Require specific legal names (length >= 8 or 2+ words) to avoid generic English words
    if (candLegal.length >= 8 && matchesWordBoundary(lower, candLegal)) {
      // Do not falsely flag if candidate's legalName is a strict prefix/substring of targetEntity.legalName
      if (!targetEntity.legalName.toLowerCase().includes(candLegal)) {
        otherMatched.add(candidate.id);
      }
    }
  }

  // 3. Check explicit multi-party delimiters (" / ", "; ", " and ") naming a different corporate group's brand token
  if (/\s\/\s|;\s|\sand\s/iu.test(normalized)) {
    const segments = normalized.split(/\s\/\s|;\s|\sand\s/iu).map((seg) => seg.trim().toLowerCase());
    for (const group of groups) {
      if (group.groupId === targetGroup) continue;
      const targetBrandOverlap = group.brandTokens.some((tok) =>
        matchesWordBoundary(targetEntity.legalName.toLowerCase(), tok),
      );
      if (targetBrandOverlap) continue;
      for (const token of group.brandTokens) {
        if (token.length < 4) continue;
        if (segments.some((seg) => matchesWordBoundary(seg, token))) {
          otherMatched.add(group.groupId);
        }
      }
    }
  }

  return [...otherMatched].sort();
}

export function validateEntityRegistry(root: string = REPO_ROOT): {
  readonly violations: GuardViolation[];
  readonly warnings: string[];
  readonly stats: {
    readonly entities: number;
    readonly groups: number;
    readonly aliases: number;
    readonly dispositions: number;
    readonly loanCollateralRecords: number;
  };
} {
  const violations: GuardViolation[] = [];
  const warnings: string[] = [];
  const push = (rule: string, file: string, message: string, fix?: string) => {
    violations.push({ rule, file, message, ...(fix ? { fix } : {}) });
  };

  const groupsFile = CorporateGroupsFileSchema.parse(readJson(root, "shared/data/entities/corporate-groups.json"));
  const entitiesFile = CanonicalEntitiesFileSchema.parse(readJson(root, "shared/data/entities/entities.json"));
  const aliasesFile = EntityAliasesFileSchema.parse(readJson(root, "shared/data/entities/aliases.json"));
  const dispositionsFile = NonEntityDispositionsFileSchema.parse(
    readJson(root, "shared/data/entities/non-entity-dispositions.json"),
  );
  const sourceCoins = readJson(root, "shared/data/stablecoins/coins.generated.json") as SourceCoinRecord[];
  const coinIds = new Set(sourceCoins.map((coin) => coin.id));
  const activeCoins = sourceCoins.filter(isActiveStablecoinMeta);

  const groupById = new Map<string, CorporateGroup>(groupsFile.groups.map((g) => [g.groupId, g]));
  const entityById = new Map<string, CanonicalEntity>(entitiesFile.entities.map((e) => [e.id, e]));
  const allBrandTokens = new Set<string>(
    groupsFile.groups.flatMap((g) => g.brandTokens.map(normalizeBrandToken)),
  );

  // 1. Referential integrity + mandatory & symmetric distinctFromIds
  const membersByGroup = new Map<string, string[]>();
  for (const entity of entitiesFile.entities) {
    if (entity.corporateGroupId) {
      if (!groupById.has(entity.corporateGroupId)) {
        push(
          "referential-integrity",
          "shared/data/entities/entities.json",
          `Entity ${entity.id} references unknown corporateGroupId ${entity.corporateGroupId}`,
        );
      }
      const list = membersByGroup.get(entity.corporateGroupId) ?? [];
      list.push(entity.id);
      membersByGroup.set(entity.corporateGroupId, list);
    }

    for (const distinctId of entity.distinctFromIds) {
      const sibling = entityById.get(distinctId);
      if (!sibling) {
        push(
          "referential-integrity",
          "shared/data/entities/entities.json",
          `Entity ${entity.id} lists unknown distinctFromIds entry ${distinctId}`,
        );
      } else if (!sibling.distinctFromIds.includes(entity.id)) {
        push(
          "ring-fencing-symmetry",
          "shared/data/entities/entities.json",
          `distinctFromIds is asymmetric: ${entity.id} lists ${distinctId}, but ${distinctId} does not list ${entity.id}`,
          "Add symmetric distinctFromIds entries on both entities.",
        );
      }
    }
  }

  for (const [groupId, members] of membersByGroup.entries()) {
    if (members.length < 2) continue;
    for (const memberId of members) {
      const entity = entityById.get(memberId)!;
      for (const siblingId of members) {
        if (siblingId === memberId) continue;
        if (!entity.distinctFromIds.includes(siblingId)) {
          push(
            "ring-fencing-completeness",
            "shared/data/entities/entities.json",
            `Multi-entity corporate group ${groupId}: ${memberId} must list sibling ${siblingId} in distinctFromIds`,
          );
        }
      }
    }
  }

  // Circle vs Banking Circle strict separation
  const bankingCircle = entityById.get("banking-circle-sa");
  if (bankingCircle && bankingCircle.corporateGroupId === "group:circle") {
    push(
      "ring-fencing-circle-separation",
      "shared/data/entities/entities.json",
      "banking-circle-sa must never share corporateGroupId group:circle",
    );
  }

  // 1b. Primary source URL hygiene + jurisdiction cross-check against linked issuer coin records
  for (const entity of entitiesFile.entities) {
    if (entity.sources.every((src) => GENERIC_NON_SUPPORTING_SOURCE_PATTERN.test(src.url))) {
      push(
        "entity-source-url-hygiene",
        "shared/data/entities/entities.json",
        `Entity ${entity.id} has only generic non-supporting source URLs (${entity.sources.map((s) => s.url).join(", ")})`,
        "Replace with a primary issuer, coin, or regulator-decision URL.",
      );
    }
  }

  const geniusJurisdictionsByEntity = new Map<string, Set<string>>();
  const micaJurisdictionsByEntity = new Map<string, Array<{ coinId: string; authority: string; iso: string }>>();
  for (const coin of sourceCoins) {
    const resolveLinkedEntities = (surface: "genius-issuer" | "mica-issuer", raw: string): string[] => {
      const norm = normalizeAliasRaw(raw);
      const matched: string[] = [];
      for (const binding of aliasesFile.aliases) {
        if (!binding.surfaces.includes(surface) || normalizeAliasRaw(binding.raw) !== norm) continue;
        if (binding.scopeCoinIds && binding.scopeCoinIds.length > 0 && !binding.scopeCoinIds.includes(coin.id)) continue;
        matched.push(binding.entityId);
      }
      return matched;
    };
    const geniusIso = parseCountryToIso(coin.genius?.issuerDomicile ?? coin.jurisdiction?.country);
    if (coin.genius?.issuerEntity && geniusIso) {
      for (const entityId of resolveLinkedEntities("genius-issuer", coin.genius.issuerEntity)) {
        const set = geniusJurisdictionsByEntity.get(entityId) ?? new Set<string>();
        set.add(geniusIso);
        geniusJurisdictionsByEntity.set(entityId, set);
      }
    }
    if (coin.mica?.authorizedEntity && coin.mica?.competentAuthority) {
      const coinCountryIso = parseCountryToIso(coin.jurisdiction?.country);
      const micaIso = parseMicaCompetentAuthorityToIso(coin.mica.competentAuthority, coinCountryIso);
      if (!micaIso) {
        push(
          "mica-competent-authority-unmapped",
          "scripts/ci/check-entity-registry.ts",
          `Coin ${coin.id} declares MiCA competentAuthority "${coin.mica.competentAuthority}" with authorizedEntity "${coin.mica.authorizedEntity}", which is not mapped to an EU/EEA ISO country`,
          "Add an explicit EU/EEA mapping for this competentAuthority in scripts/ci/check-entity-registry.ts.",
        );
      } else {
        for (const entityId of resolveLinkedEntities("mica-issuer", coin.mica.authorizedEntity)) {
          const list = micaJurisdictionsByEntity.get(entityId) ?? [];
          list.push({ coinId: coin.id, authority: coin.mica.competentAuthority, iso: micaIso });
          micaJurisdictionsByEntity.set(entityId, list);
        }
      }
    }
  }
  for (const [entityId, coinIsos] of geniusJurisdictionsByEntity.entries()) {
    const entity = entityById.get(entityId);
    if (!entity || entity.kind !== "legal-entity") continue;
    if (entity.jurisdiction !== "unknown" && !coinIsos.has(entity.jurisdiction)) {
      push(
        "entity-jurisdiction-coin-mismatch",
        "shared/data/entities/entities.json",
        `Entity ${entity.id} declares jurisdiction ${entity.jurisdiction}, contradicting linked coin record jurisdiction(s): ${[...coinIsos].sort().join(", ")}`,
        "Align entity.jurisdiction with the primary coin issuer domicile (or 'unknown' if unstated).",
      );
    }
  }
  for (const [entityId, records] of micaJurisdictionsByEntity.entries()) {
    const entity = entityById.get(entityId);
    if (!entity || entity.kind !== "legal-entity" || entity.jurisdiction === "unknown") continue;
    for (const rec of records) {
      if (rec.iso !== entity.jurisdiction) {
        push(
          "entity-jurisdiction-coin-mismatch",
          "shared/data/entities/entities.json",
          `Entity ${entity.id} declares jurisdiction ${entity.jurisdiction}, contradicting MiCA ${rec.authority} (${rec.iso}) on ${rec.coinId}`,
          "Align entity.jurisdiction with the MiCA competent authority country or split distinct national subsidiaries.",
        );
      }
    }
  }

  // 2. RF-1 (Unique Raw-Surface-Coin Key), RF-2 (Unscoped Exact Legal Name Only), Multi-Party Rejection, Exposure Layer Separation
  const scopedOwners = new Map<string, string>(); // surface\0normRaw\0coinId -> owner label
  const unscopedOwners = new Map<string, { kind: "alias" | "disposition"; target: string; binding?: EntityAliasBinding }>();

  for (const binding of aliasesFile.aliases) {
    const entity = entityById.get(binding.entityId);
    if (!entity) {
      push(
        "referential-integrity",
        "shared/data/entities/aliases.json",
        `Alias "${binding.raw}" references unknown entityId "${binding.entityId}"`,
      );
      continue;
    }

    for (const coinId of binding.scopeCoinIds ?? []) {
      if (!coinIds.has(coinId)) {
        push(
          "referential-integrity",
          "shared/data/entities/aliases.json",
          `Alias "${binding.raw}" references unknown scopeCoinId "${coinId}"`,
        );
      }
    }

    // Multi-party rejection (Opus 5.6 Fix #2)
    const multiParty = detectMultiPartyEntities(
      binding.raw,
      entity,
      entitiesFile.entities,
      groupsFile.groups,
    );
    if (multiParty.length > 0) {
      push(
        "multi-party-alias-forbidden",
        "shared/data/entities/aliases.json",
        `Alias "${binding.raw}" (bound to ${entity.id}) also names ${multiParty.join(", ")}. Move to non-entity-dispositions.json as multi-party-unsplit.`,
      );
    }

    // RF-2: Unscoped aliases for legal-entity MUST be exact legal name and never a brand token
    const normalized = normalizeAliasRaw(binding.raw);
    if (entity.kind === "legal-entity" && (!binding.scopeCoinIds || binding.scopeCoinIds.length === 0)) {
      const rawLegal = normalizeLegalNameForComparison(normalized);
      const exactMatch =
        rawLegal === normalizeLegalNameForComparison(entity.legalName) ||
        (entity.registeredNameAliases ?? []).some(
          (variant) => normalizeLegalNameForComparison(variant) === rawLegal,
        );
      const matchesBrand = allBrandTokens.has(normalizeBrandToken(normalized));
      if (!exactMatch || matchesBrand) {
        push(
          "rf2-unscoped-brand-forbidden",
          "shared/data/entities/aliases.json",
          `Unscoped legal-entity alias "${binding.raw}" -> ${entity.id} is not an unambiguous exact legal name (exactMatch=${String(exactMatch)}, matchesBrandToken=${String(matchesBrand)}). Add scopeCoinIds or move to non-entity-dispositions.json.`,
        );
      }
    }

    // Exposure-layer separation checks on custody-provider surface
    if (binding.surfaces.includes("custody-provider")) {
      if (binding.exposureLayer === "direct" && BORROWER_COLLATERAL_CUSTODY_PATTERN.test(normalized)) {
        push(
          "exposure-layer-borrower-collateral",
          "shared/data/entities/aliases.json",
          `Custody-provider alias "${binding.raw}" describes borrower collateral or Morpho markets and must use exposureLayer "borrower-collateral", not "direct".`,
        );
      }
      if (binding.exposureLayer === "direct" && LOOK_THROUGH_CUSTODY_PATTERN.test(normalized)) {
        push(
          "exposure-layer-look-through",
          "shared/data/entities/aliases.json",
          `Custody-provider alias "${binding.raw}" describes an upstream/underlying issuer or custodian and must use exposureLayer "look-through-issuer", not "direct".`,
        );
      }
    }

    // RF-1 uniqueness tracking
    for (const surface of binding.surfaces) {
      const baseKey = `${surface}\0${normalized}`;
      if (binding.scopeCoinIds && binding.scopeCoinIds.length > 0) {
        for (const coinId of binding.scopeCoinIds) {
          const fullKey = `${baseKey}\0${coinId}`;
          const prev = scopedOwners.get(fullKey);
          if (prev) {
            push(
              "rf1-duplicate-key",
              "shared/data/entities/aliases.json",
              `Duplicate scoped binding for (${surface}, "${normalized}", ${coinId}): ${prev} vs entity:${binding.entityId}`,
            );
          } else {
            scopedOwners.set(fullKey, `entity:${binding.entityId}`);
          }
        }
      } else {
        const prev = unscopedOwners.get(baseKey);
        if (prev) {
          push(
            "rf1-duplicate-key",
            "shared/data/entities/aliases.json",
            `Duplicate unscoped binding for (${surface}, "${normalized}"): ${prev.target} vs entity:${binding.entityId}`,
          );
        } else {
          unscopedOwners.set(baseKey, { kind: "alias", target: `entity:${binding.entityId}`, binding });
        }
      }
    }
  }

  for (const disp of dispositionsFile.dispositions) {
    for (const relatedId of disp.relatedEntityIds ?? []) {
      if (!entityById.has(relatedId)) {
        push(
          "referential-integrity",
          "shared/data/entities/non-entity-dispositions.json",
          `Disposition "${disp.raw}" references unknown relatedEntityId "${relatedId}"`,
        );
      }
    }
    for (const coinId of disp.scopeCoinIds ?? []) {
      if (!coinIds.has(coinId)) {
        push(
          "referential-integrity",
          "shared/data/entities/non-entity-dispositions.json",
          `Disposition "${disp.raw}" references unknown scopeCoinId "${coinId}"`,
        );
      }
    }
    const normalized = normalizeAliasRaw(disp.raw);
    for (const surface of disp.surfaces) {
      const baseKey = `${surface}\0${normalized}`;
      if (disp.scopeCoinIds && disp.scopeCoinIds.length > 0) {
        for (const coinId of disp.scopeCoinIds) {
          const fullKey = `${baseKey}\0${coinId}`;
          const prev = scopedOwners.get(fullKey);
          if (prev) {
            push(
              "rf1-duplicate-key",
              "shared/data/entities/non-entity-dispositions.json",
              `Conflict for (${surface}, "${normalized}", ${coinId}): ${prev} vs disposition:${disp.disposition}`,
            );
          } else {
            scopedOwners.set(fullKey, `disposition:${disp.disposition}`);
          }
        }
      } else {
        const prev = unscopedOwners.get(baseKey);
        if (prev) {
          push(
            "rf1-duplicate-key",
            "shared/data/entities/non-entity-dispositions.json",
            `Conflict for (${surface}, "${normalized}"): ${prev.target} vs disposition:${disp.disposition}`,
          );
        } else {
          unscopedOwners.set(baseKey, { kind: "disposition", target: `disposition:${disp.disposition}` });
        }
      }
    }
  }

  // Check scoped vs unscoped cross-collision for different targets
  for (const [fullKey, scopedTarget] of scopedOwners.entries()) {
    const lastSep = fullKey.lastIndexOf("\0");
    const baseKey = fullKey.slice(0, lastSep);
    const unscoped = unscopedOwners.get(baseKey);
    if (unscoped && unscoped.target !== scopedTarget) {
      const [surface, raw] = baseKey.split("\0");
      push(
        "rf1-scoped-unscoped-collision",
        "shared/data/entities/aliases.json",
        `Scoped key (${surface}, "${raw}") -> ${scopedTarget} conflicts with unscoped binding -> ${unscoped.target}`,
      );
    }
  }

  // 3. 100% Deterministic Coverage Gates on Active Coins
  const resolver = createEntityResolver({
    groups: groupsFile.groups,
    entities: entitiesFile.entities,
    aliases: aliasesFile.aliases,
    dispositions: dispositionsFile.dispositions,
  });

  // 3a. All exempt-heavy active coins (>=50% in treasury-bill, government-security, commodity-allocated)
  for (const coin of activeCoins) {
    const exemptPct = (coin.reserves ?? [])
      .filter((slice) => slice.assetClass != null && EXEMPT_RESERVE_ASSET_CLASSES.has(slice.assetClass))
      .reduce((sum, slice) => sum + (slice.pct ?? 0), 0);
    if (exemptPct < 50) continue;
    for (const provider of coin.custodyProfile?.providers ?? []) {
      const res = resolver.resolve("custody-provider", provider.name, { coinId: coin.id });
      if (res.status === "unresolved") {
        push(
          "coverage-exempt-heavy-custody",
          "shared/data/entities/aliases.json",
          `Exempt-heavy active coin ${coin.id} has unresolved custodyProvider "${provider.name}"`,
        );
      }
    }
  }

  // 3b. Shared names require coverage. An exact singleton name suggests a missing binding, never a safe auto-merge.
  const canonicalNames = new Set(entitiesFile.entities.flatMap(({ legalName, displayName }) =>
    [normalizeAliasRaw(legalName), normalizeAliasRaw(displayName)]));
  const activeCoinsByCustodyRaw = new Map<string, Set<string>>();
  for (const coin of activeCoins) {
    for (const provider of coin.custodyProfile?.providers ?? []) {
      const key = normalizeAliasRaw(provider.name);
      const set = activeCoinsByCustodyRaw.get(key) ?? new Set<string>();
      set.add(coin.id);
      activeCoinsByCustodyRaw.set(key, set);
    }
  }
  for (const [raw, ids] of activeCoinsByCustodyRaw.entries()) {
    if (ids.size < 2 && !canonicalNames.has(raw)) continue;
    for (const coinId of ids) {
      const res = resolver.resolve("custody-provider", raw, { coinId });
      if (res.status === "unresolved") {
        if (ids.size === 1) {
          warnings.push(`${coinId}: unresolved custody provider "${raw}" matches a canonical name. Review a scoped alias or disposition.`);
          continue;
        }
        push(
          "coverage-multi-coin-custody",
          "shared/data/entities/aliases.json",
          `Multi-coin custodyProvider "${raw}" (${ids.size} active coins) is unresolved on ${coinId}`,
        );
      }
    }
  }

  // 3c. All active GENIUS & MiCA issuer entities
  for (const coin of activeCoins) {
    if (coin.genius?.issuerEntity) {
      const res = resolver.resolve("genius-issuer", coin.genius.issuerEntity, { coinId: coin.id });
      if (res.status === "unresolved") {
        push(
          "coverage-genius-issuer",
          "shared/data/entities/aliases.json",
          `Active coin ${coin.id} has unresolved genius.issuerEntity "${coin.genius.issuerEntity}"`,
        );
      }
    }
    if (coin.mica?.authorizedEntity) {
      const res = resolver.resolve("mica-issuer", coin.mica.authorizedEntity, { coinId: coin.id });
      if (res.status === "unresolved") {
        push(
          "coverage-mica-issuer",
          "shared/data/entities/aliases.json",
          `Active coin ${coin.id} has unresolved mica.authorizedEntity "${coin.mica.authorizedEntity}"`,
        );
      }
    }
  }

  // 3d. Top attestors (>=2 active coins)
  const activeCoinsByAttestor = new Map<string, Set<string>>();
  for (const coin of activeCoins) {
    if (!coin.proofOfReserves?.provider) continue;
    const key = normalizeAliasRaw(coin.proofOfReserves.provider);
    const set = activeCoinsByAttestor.get(key) ?? new Set<string>();
    set.add(coin.id);
    activeCoinsByAttestor.set(key, set);
  }
  for (const [raw, ids] of activeCoinsByAttestor.entries()) {
    if (ids.size < 2) continue;
    for (const coinId of ids) {
      const res = resolver.resolve("attestor", raw, { coinId });
      if (res.status === "unresolved") {
        push(
          "coverage-top-attestor",
          "shared/data/entities/aliases.json",
          `Top attestor "${raw}" (${ids.size} active coins) is unresolved on ${coinId}`,
        );
      }
    }
  }

  // 3e. All 16+ fragmented infrastructure families across bridge-protocol, oracle-provider, infrastructure-tag
  const checkInfraSurface = (surface: AliasSurface, raw: string | undefined, coinId: string) => {
    if (!raw) return;
    const normalized = normalizeAliasRaw(raw);
    if (!TRACKED_INFRA_FAMILY_PATTERNS.some(({ pattern }) => pattern.test(normalized))) return;
    const res = resolver.resolve(surface, normalized, { coinId });
    if (res.status === "unresolved") {
      push(
        "coverage-infra-family",
        "shared/data/entities/aliases.json",
        `Tracked infrastructure ${surface} "${normalized}" on ${coinId} is unresolved`,
      );
    }
  };
  for (const coin of activeCoins) {
    for (const proto of coin.bridgeRouteRisk?.protocols ?? []) {
      checkInfraSurface("bridge-protocol", proto.name, coin.id);
      checkInfraSurface("bridge-protocol", proto.slug, coin.id);
    }
    for (const route of coin.bridgeRouteRisk?.routes ?? []) {
      checkInfraSurface("bridge-protocol", route.protocol, coin.id);
    }
    for (const branch of coin.oracleRisk?.branches ?? []) {
      for (const feed of branch.feeds ?? []) {
        checkInfraSurface("oracle-provider", feed.provider, coin.id);
      }
    }
    for (const tag of coin.infrastructures ?? []) {
      checkInfraSurface("infrastructure-tag", tag, coin.id);
    }
    if (!coin.liveReservesConfig?.suspended) {
      checkInfraSurface("infrastructure-tag", coin.liveReservesConfig?.adapter, coin.id);
    }
  }

  // 4. Loan-collateral shards + vocabulary parity with lender-collateral-classes-v1.json
  const lenderClassesRegistry = LenderCollateralClassesRegistrySchema.parse(
    readJson(root, "shared/data/safety-score-v9/lender-collateral-classes-v1.json"),
  );
  const lenderClassSet = new Set<string>(LENDER_COLLATERAL_CLASS_VALUES);
  for (const review of lenderClassesRegistry.reviews) {
    if (!lenderClassSet.has(review.class)) {
      push(
        "loan-collateral-vocabulary",
        "shared/types/loan-collateral-exposure.ts",
        `Lender collateral class "${review.class}" missing from LENDER_COLLATERAL_CLASS_VALUES`,
      );
    }
  }

  let loanCollateralRecords = 0;
  for (const { relPath } of LOAN_COLLATERAL_SHARD_FILES) {
    const shard = LoanCollateralExposureShardSchema.parse(readJson(root, relPath));
    loanCollateralRecords += shard.records.length;
  }

  // 5. Generated artifact freshness checks
  const entityOutputAbs = resolve(root, ENTITY_CLIENT_OUTPUT_REL);
  const expectedEntityJson = serializeClientEntityRegistry(root, sourceCoins);
  if (!existsSync(entityOutputAbs) || readFileSync(entityOutputAbs, "utf8") !== expectedEntityJson) {
    push(
      "generated-artifact-stale",
      ENTITY_CLIENT_OUTPUT_REL,
      `${ENTITY_CLIENT_OUTPUT_REL} is missing or stale.`,
      "Run: node --import tsx scripts/build-data/build-entity-registry.ts",
    );
  }

  const loanOutputAbs = resolve(root, LOAN_COLLATERAL_INDEX_OUTPUT_REL);
  const expectedLoanJson = serializeLoanCollateralExposureIndex(root);
  if (!existsSync(loanOutputAbs) || readFileSync(loanOutputAbs, "utf8") !== expectedLoanJson) {
    push(
      "generated-artifact-stale",
      LOAN_COLLATERAL_INDEX_OUTPUT_REL,
      `${LOAN_COLLATERAL_INDEX_OUTPUT_REL} is missing or stale.`,
      "Run: node --import tsx scripts/build-data/build-loan-collateral-exposure.ts",
    );
  }

  return {
    violations,
    warnings,
    stats: {
      entities: entitiesFile.entities.length,
      groups: groupsFile.groups.length,
      aliases: aliasesFile.aliases.length,
      dispositions: dispositionsFile.dispositions.length,
      loanCollateralRecords,
    },
  };
}

function runCli(): void {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { json: { type: "boolean" } },
  });
  if (
    writeCliHelpIfRequested(
      values,
      "Usage: npm run check:entity-registry -- [--json]",
    )
  ) {
    return;
  }

  const { violations, warnings, stats } = validateEntityRegistry(REPO_ROOT);
  if (!values.json) for (const warning of warnings) process.stdout.write(`warning: ${warning}\n`);
  const status = reportViolations({
    guard: "entity-registry",
    violations,
    json: values.json === true,
    summary:
      violations.length === 0
        ? `Entity registry & loan-collateral shards OK (${stats.entities} entities, ${stats.groups} groups, ${stats.aliases} aliases, ${stats.dispositions} dispositions, ${stats.loanCollateralRecords} loan-collateral records, ${warnings.length} warnings)`
        : undefined,
  });
  process.exitCode = status;
}

runDirectCli(import.meta.url, runCli);
