import { isRecord } from "@shared/lib/type-guards";
import { COMMON_FIELD_DESCRIPTIONS } from "./common";
import { MAX_UNDESCRIBED_OPENAPI_PROPERTIES } from "./ratchet";
import { SHARED_DEFS_DICTIONARY } from "./shared-defs";
import { POSITIONAL_SHARED_DEF_SIGNATURES } from "./positional-def-signatures";
import { SHARED_DEFS_PART_1, SHARED_DEFS_PATH_PART_1 } from "./shared-defs-part-1";
import { SHARED_DEFS_PART_2, SHARED_DEFS_PATH_PART_2 } from "./shared-defs-part-2";
import { SHARED_DEFS_PART_3, SHARED_DEFS_PATH_PART_3 } from "./shared-defs-part-3";
import { SHARED_DEFS_PART_4, SHARED_DEFS_PATH_PART_4 } from "./shared-defs-part-4";
import { SCHEMA_DICTIONARY_01_STABLECOINS } from "./schemas/01-stablecoins";
import { SCHEMA_DICTIONARY_02_DEX_LIQUIDITY } from "./schemas/02-dex-liquidity";
import { SCHEMA_DICTIONARY_03_HEALTH_STATUS } from "./schemas/03-health-status";
import { SCHEMA_DICTIONARY_04_DDR_DDRR } from "./schemas/04-ddr-ddrr";
import { SCHEMA_DICTIONARY_05_BLACKLIST } from "./schemas/05-blacklist";
import { SCHEMA_DICTIONARY_06_RESERVES_REDEMP } from "./schemas/06-reserves-redemp";
import { SCHEMA_DICTIONARY_07_MINT_BURN_FLOWS } from "./schemas/07-mint-burn-flows";
import { SCHEMA_DICTIONARY_08_YIELD } from "./schemas/08-yield";
import { SCHEMA_DICTIONARY_09_RISK_SAFETY } from "./schemas/09-risk-safety";
import { SCHEMA_DICTIONARY_10_PEG_DEPEG_STRESS } from "./schemas/10-peg-depeg-stress";
import { SCHEMA_DICTIONARY_11_DIGEST_SNAP_CHAIN } from "./schemas/11-digest-snap-chain";
import { SCHEMA_DICTIONARY_12_COMPLIANCE_DEP } from "./schemas/12-compliance-dep";
import type { OpenApiFieldDictionaryAudit, SchemaDictionaryFragment } from "./types";

export { COMMON_FIELD_DESCRIPTIONS, MAX_UNDESCRIBED_OPENAPI_PROPERTIES, POSITIONAL_SHARED_DEF_SIGNATURES };
export type { OpenApiFieldDictionaryAudit, SchemaDictionaryFragment };

export function collectDefPropertySignature(node: unknown, acc = new Set<string>()): string[] {
  if (Array.isArray(node)) {
    for (const child of node) collectDefPropertySignature(child, acc);
    return [...acc].sort();
  }
  if (!isRecord(node)) return [...acc].sort();
  if (isRecord(node.properties)) {
    for (const [key, value] of Object.entries(node.properties)) {
      acc.add(key);
      collectDefPropertySignature(value, acc);
    }
  }
  for (const childKey of STRUCTURAL_CHILD_KEYS) {
    if (childKey in node && node[childKey] !== undefined) {
      collectDefPropertySignature(node[childKey], acc);
    }
  }
  return [...acc].sort();
}

export const OPENAPI_DESCRIPTION_MIN_LENGTH = 12;
export const OPENAPI_DESCRIPTION_MAX_LENGTH = 280;
const FORBIDDEN_PLACEHOLDER_PATTERN = /\b(?:TODO|TBD)\b/i;

const ALL_FRAGMENTS: readonly SchemaDictionaryFragment[] = [
  SHARED_DEFS_DICTIONARY,
  { paths: SHARED_DEFS_PATH_PART_1, sharedDefs: SHARED_DEFS_PART_1 },
  { paths: SHARED_DEFS_PATH_PART_2, sharedDefs: SHARED_DEFS_PART_2 },
  { paths: SHARED_DEFS_PATH_PART_3, sharedDefs: SHARED_DEFS_PART_3 },
  { paths: SHARED_DEFS_PATH_PART_4, sharedDefs: SHARED_DEFS_PART_4 },
  SCHEMA_DICTIONARY_01_STABLECOINS,
  SCHEMA_DICTIONARY_02_DEX_LIQUIDITY,
  SCHEMA_DICTIONARY_03_HEALTH_STATUS,
  SCHEMA_DICTIONARY_04_DDR_DDRR,
  SCHEMA_DICTIONARY_05_BLACKLIST,
  SCHEMA_DICTIONARY_06_RESERVES_REDEMP,
  SCHEMA_DICTIONARY_07_MINT_BURN_FLOWS,
  SCHEMA_DICTIONARY_08_YIELD,
  SCHEMA_DICTIONARY_09_RISK_SAFETY,
  SCHEMA_DICTIONARY_10_PEG_DEPEG_STRESS,
  SCHEMA_DICTIONARY_11_DIGEST_SNAP_CHAIN,
  SCHEMA_DICTIONARY_12_COMPLIANCE_DEP,
];

function mergeFragments(fragments: readonly SchemaDictionaryFragment[]) {
  const paths: Record<string, string> = {};
  const schemas: Record<string, Record<string, string>> = {};
  const sharedDefs: Record<string, Record<string, string>> = {};

  for (const fragment of fragments) {
    if (fragment.paths) {
      for (const [pathKey, description] of Object.entries(fragment.paths)) {
        if (pathKey in paths) {
          throw new Error(`Duplicate OpenAPI path description override: "${pathKey}"`);
        }
        paths[pathKey] = description;
      }
    }
    if (fragment.schemas) {
      for (const [schemaName, fields] of Object.entries(fragment.schemas)) {
        const bucket = (schemas[schemaName] ??= {});
        for (const [fieldName, description] of Object.entries(fields)) {
          if (fieldName in bucket) {
            throw new Error(`Duplicate OpenAPI schema field override: "${schemaName}.${fieldName}"`);
          }
          bucket[fieldName] = description;
        }
      }
    }
    if (fragment.sharedDefs) {
      for (const [defName, fields] of Object.entries(fragment.sharedDefs)) {
        const bucket = (sharedDefs[defName] ??= {});
        for (const [fieldName, description] of Object.entries(fields)) {
          if (fieldName in bucket) {
            throw new Error(`Duplicate OpenAPI shared-def field override: "${defName}.${fieldName}"`);
          }
          bucket[fieldName] = description;
        }
      }
    }
  }

  return {
    SCHEMA_PATH_DESCRIPTIONS: paths as Readonly<Record<string, string>>,
    SCHEMA_FIELD_DESCRIPTIONS: schemas as Readonly<Record<string, Readonly<Record<string, string>>>>,
    SHARED_DEF_FIELD_DESCRIPTIONS: sharedDefs as Readonly<Record<string, Readonly<Record<string, string>>>>,
  };
}

const merged = mergeFragments(ALL_FRAGMENTS);
export const SCHEMA_PATH_DESCRIPTIONS = merged.SCHEMA_PATH_DESCRIPTIONS;
export const SCHEMA_FIELD_DESCRIPTIONS = merged.SCHEMA_FIELD_DESCRIPTIONS;
export const SHARED_DEF_FIELD_DESCRIPTIONS = merged.SHARED_DEF_FIELD_DESCRIPTIONS;

function checkHygiene(sourceKey: string, text: string, violations: string[]): void {
  if (text !== text.trim()) {
    violations.push(`${sourceKey}: leading or trailing whitespace`);
  }
  if (text.length < OPENAPI_DESCRIPTION_MIN_LENGTH || text.length > OPENAPI_DESCRIPTION_MAX_LENGTH) {
    violations.push(`${sourceKey}: length ${text.length} outside ${OPENAPI_DESCRIPTION_MIN_LENGTH}..${OPENAPI_DESCRIPTION_MAX_LENGTH}`);
  }
  if (!text.endsWith(".")) {
    violations.push(`${sourceKey}: must end with "."`);
  }
  if (FORBIDDEN_PLACEHOLDER_PATTERN.test(text)) {
    violations.push(`${sourceKey}: contains forbidden TODO/TBD placeholder`);
  }
}

function collectDictionaryHygieneViolations(): string[] {
  const violations: string[] = [];
  for (const [field, text] of Object.entries(COMMON_FIELD_DESCRIPTIONS)) {
    checkHygiene(`common.${field}`, text, violations);
  }
  for (const [pathKey, text] of Object.entries(SCHEMA_PATH_DESCRIPTIONS)) {
    checkHygiene(`path.${pathKey}`, text, violations);
  }
  for (const [schemaName, fields] of Object.entries(SCHEMA_FIELD_DESCRIPTIONS)) {
    for (const [field, text] of Object.entries(fields)) {
      checkHygiene(`schema.${schemaName}.${field}`, text, violations);
    }
  }
  for (const [defName, fields] of Object.entries(SHARED_DEF_FIELD_DESCRIPTIONS)) {
    for (const [field, text] of Object.entries(fields)) {
      checkHygiene(`sharedDef.${defName}.${field}`, text, violations);
    }
  }
  return violations;
}

const STRUCTURAL_CHILD_KEYS = ["items", "additionalProperties", "oneOf", "anyOf", "allOf", "not"] as const;
const NULL_MENTION_PATTERN = /\bnull\b/i;

function jsonSchemaAllowsNull(
  node: unknown,
  rootSchemas: Record<string, Record<string, unknown>>,
  seen = new Set<string>(),
): boolean {
  if (!isRecord(node)) return false;
  if (typeof node.$ref === "string") {
    if (seen.has(node.$ref)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(node.$ref);
    const segments = node.$ref.replace(/^#\/components\/schemas\//, "").split("/");
    let cur: unknown = rootSchemas;
    for (const seg of segments) {
      if (!isRecord(cur)) return false;
      cur = cur[seg];
    }
    return jsonSchemaAllowsNull(cur, rootSchemas, nextSeen);
  }
  if (node.type === "null") return true;
  if (Array.isArray(node.type) && node.type.includes("null")) return true;
  if (node.const === null) return true;
  if (Array.isArray(node.enum) && node.enum.includes(null)) return true;
  if (Array.isArray(node.anyOf) && node.anyOf.some((branch) => jsonSchemaAllowsNull(branch, rootSchemas, seen))) {
    return true;
  }
  if (Array.isArray(node.oneOf) && node.oneOf.some((branch) => jsonSchemaAllowsNull(branch, rootSchemas, seen))) {
    return true;
  }
  return false;
}

function withSchemaNullability(
  description: string,
  propSchema: Record<string, unknown>,
  rootSchemas: Record<string, Record<string, unknown>>,
): string {
  if (jsonSchemaAllowsNull(propSchema, rootSchemas) && !NULL_MENTION_PATTERN.test(description)) {
    return description.replace(/\.$/, ", or null when unavailable.");
  }
  return description;
}

export function applyOpenApiFieldDictionaryWithAudit(
  schemas: Record<string, Record<string, unknown>>,
): {
  schemas: Record<string, Record<string, unknown>>;
  audit: OpenApiFieldDictionaryAudit;
} {
  const usedPaths = new Set<string>();
  const usedSchemaFields = new Set<string>();
  const usedSharedDefFields = new Set<string>();
  const usedCommonFields = new Set<string>();
  const undescribedPaths: string[] = [];
  const emittedHygieneViolations: string[] = [];

  let totalProperties = 0;
  let explicitProperties = 0;
  let dictionaryProperties = 0;
  let undescribedProperties = 0;

  function transformNode(
    node: unknown,
    schemaName: string,
    defName: string | null,
    pathParts: readonly string[],
  ): unknown {
    if (Array.isArray(node)) {
      return node.map((child) => transformNode(child, schemaName, defName, pathParts));
    }
    if (!isRecord(node)) {
      return node;
    }

    const next: Record<string, unknown> = { ...node };

    if (isRecord(node.$defs)) {
      const nextDefs: Record<string, unknown> = {};
      for (const [childDefName, defSchema] of Object.entries(node.$defs)) {
        nextDefs[childDefName] = transformNode(defSchema, schemaName, childDefName, []);
      }
      next.$defs = nextDefs;
    }

    if (isRecord(node.properties)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propName, rawPropSchema] of Object.entries(node.properties)) {
        totalProperties += 1;
        const propPathParts = [...pathParts, propName];
        const dottedPath = propPathParts.join(".");
        const exactKey = defName
          ? `${schemaName}.$defs.${defName}.${dottedPath}`
          : `${schemaName}.${dottedPath}`;

        let propSchema = transformNode(rawPropSchema, schemaName, defName, propPathParts);

        if (isRecord(propSchema)) {
          const existing = propSchema.description;
          if (typeof existing === "string" && existing.trim().length > 0) {
            explicitProperties += 1;
          } else {
            let resolved: string | undefined;
            if (exactKey in SCHEMA_PATH_DESCRIPTIONS) {
              resolved = SCHEMA_PATH_DESCRIPTIONS[exactKey];
              usedPaths.add(exactKey);
            } else if (defName && SHARED_DEF_FIELD_DESCRIPTIONS[defName]?.[propName] !== undefined) {
              resolved = SHARED_DEF_FIELD_DESCRIPTIONS[defName][propName];
              usedSharedDefFields.add(`${defName}.${propName}`);
            } else if (!defName && SCHEMA_FIELD_DESCRIPTIONS[schemaName]?.[propName] !== undefined) {
              resolved = SCHEMA_FIELD_DESCRIPTIONS[schemaName][propName];
              usedSchemaFields.add(`${schemaName}.${propName}`);
            } else if (propName in COMMON_FIELD_DESCRIPTIONS) {
              resolved = COMMON_FIELD_DESCRIPTIONS[propName];
              usedCommonFields.add(propName);
            }

            if (resolved !== undefined) {
              const finalized = withSchemaNullability(resolved, propSchema, schemas);
              checkHygiene(`emitted.${exactKey}`, finalized, emittedHygieneViolations);
              propSchema = { ...propSchema, description: finalized };
              dictionaryProperties += 1;
            } else {
              undescribedProperties += 1;
              undescribedPaths.push(exactKey);
            }
          }
        } else {
          undescribedProperties += 1;
          undescribedPaths.push(exactKey);
        }

        nextProps[propName] = propSchema;
      }
      next.properties = nextProps;
    }

    for (const childKey of STRUCTURAL_CHILD_KEYS) {
      if (childKey in node && node[childKey] !== undefined) {
        next[childKey] = transformNode(node[childKey], schemaName, defName, pathParts);
      }
    }

    return next;
  }

  const enrichedSchemas: Record<string, Record<string, unknown>> = {};
  for (const [schemaName, schemaValue] of Object.entries(schemas)) {
    enrichedSchemas[schemaName] = transformNode(schemaValue, schemaName, null, []) as Record<string, unknown>;
  }

  const orphanPathKeys = Object.keys(SCHEMA_PATH_DESCRIPTIONS).filter((key) => !usedPaths.has(key));
  const orphanSchemaFieldKeys: string[] = [];
  for (const [schemaName, fields] of Object.entries(SCHEMA_FIELD_DESCRIPTIONS)) {
    for (const fieldName of Object.keys(fields)) {
      const composite = `${schemaName}.${fieldName}`;
      if (!usedSchemaFields.has(composite)) orphanSchemaFieldKeys.push(composite);
    }
  }
  const orphanSharedDefFieldKeys: string[] = [];
  for (const [defName, fields] of Object.entries(SHARED_DEF_FIELD_DESCRIPTIONS)) {
    for (const fieldName of Object.keys(fields)) {
      const composite = `${defName}.${fieldName}`;
      if (!usedSharedDefFields.has(composite)) orphanSharedDefFieldKeys.push(composite);
    }
  }
  const orphanCommonFieldKeys = Object.keys(COMMON_FIELD_DESCRIPTIONS).filter((key) => !usedCommonFields.has(key));

  return {
    schemas: enrichedSchemas,
    audit: {
      totalProperties,
      explicitProperties,
      dictionaryProperties,
      undescribedProperties,
      undescribedPaths,
      orphanPathKeys,
      orphanSchemaFieldKeys,
      orphanSharedDefFieldKeys,
      orphanCommonFieldKeys,
      hygieneViolations: [...collectDictionaryHygieneViolations(), ...emittedHygieneViolations],
    },
  };
}

export function applyOpenApiFieldDictionary(
  schemas: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return applyOpenApiFieldDictionaryWithAudit(schemas).schemas;
}
