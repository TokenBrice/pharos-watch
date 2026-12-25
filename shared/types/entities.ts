import { z } from "zod";
import {
  CanonicalChainIdSchema,
  CanonicalTextSchema,
  StrictIsoDateSchema,
} from "./safety-schema-primitives";
import { StablecoinLinkSchema } from "./stablecoin-meta-primitives";
import { HttpUrlSchema } from "./validators";

export const ENTITY_KIND_VALUES = [
  "legal-entity",
  "protocol-network",
  "sovereign-issuer",
] as const;
export type EntityKind = (typeof ENTITY_KIND_VALUES)[number];

export const ENTITY_ROLE_VALUES = [
  "custodian",
  "subcustodian",
  "bank",
  "prime-broker",
  "issuer",
  "reserve-obligor",
  "attestor",
  "oracle-network",
  "bridge-rail",
  "lending-protocol",
  "vault-curator",
  "infrastructure",
] as const;
export type EntityRole = (typeof ENTITY_ROLE_VALUES)[number];

const ALIAS_SURFACE_VALUES = [
  "custody-provider",
  "reserve-obligor",
  "reserve-intermediary",
  "attestor",
  "genius-issuer",
  "mica-issuer",
  "oracle-provider",
  "bridge-protocol",
  "infrastructure-tag",
] as const;
export type AliasSurface = (typeof ALIAS_SURFACE_VALUES)[number];

const NON_ENTITY_DISPOSITION_VALUES = [
  "undisclosed",
  "non-custodian-curator",
  "onchain-self-custody",
  "multi-party-unsplit",
  "generic-category",
] as const;

const EXPOSURE_LAYER_VALUES = [
  "direct",
  "look-through-issuer",
  "borrower-collateral",
] as const;
export type ExposureLayer = (typeof EXPOSURE_LAYER_VALUES)[number];

export const REGULATORY_PERIMETER_VALUES = [
  "us-federal-bank-or-trust",
  "us-state-trust-or-mtl",
  "us-sec-or-broker-dealer",
  "eu-mica-emi-or-credit",
  "eea-non-mica-regulated",
  "uk-fca",
  "sg-mas",
  "ch-finma",
  "bm-bma",
  "hk-trust",
  "precious-metals-vault",
  "audit-or-attestation-firm",
  "regional-bank-or-custodian",
  "national-issuer-or-vasp",
  "offshore-corporate-or-fund",
  "unregulated-affiliate",
  "onchain-protocol",
  "sovereign",
  "unknown",
] as const;
export type RegulatoryPerimeter = (typeof REGULATORY_PERIMETER_VALUES)[number];

const ALIAS_CONFIDENCE_VALUES = ["verified", "probable"] as const;
export type AliasConfidence = (typeof ALIAS_CONFIDENCE_VALUES)[number];

const ENTITY_SHARE_BASIS_VALUES = [
  "explicit-provider-share",
  "single-named-provider-no-explicit-pct",
  "unmeasured",
] as const;
export type EntityShareBasis = (typeof ENTITY_SHARE_BASIS_VALUES)[number];

const KEBAB_CHARS_PATTERN = /^[a-z0-9-]+$/u;
const LEI_PATTERN = /^[A-Z0-9]{18}[0-9]{2}$/u;
const JURISDICTION_PATTERN = /^(?:[A-Z]{2}|multi-chain|unknown)$/u;

function isKebabSlug(value: string): boolean {
  return (
    value.length > 0 &&
    KEBAB_CHARS_PATTERN.test(value) &&
    !value.startsWith("-") &&
    !value.endsWith("-") &&
    !value.includes("--")
  );
}

function hasUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

export const EntityIdSchema = CanonicalTextSchema.refine(
  isKebabSlug,
  "Entity ID must be a lowercase kebab-case slug",
);

const CorporateGroupIdSchema = CanonicalTextSchema.refine(
  (value) => value.startsWith("group:") && isKebabSlug(value.slice("group:".length)),
  "Corporate group ID must match group:<kebab-case>",
);

const CorporateGroupSchema = z
  .strictObject({
    groupId: CorporateGroupIdSchema,
    name: CanonicalTextSchema,
    brandTokens: z
      .array(CanonicalTextSchema)
      .min(1)
      .refine(hasUniqueStrings, "brandTokens must be unique")
      .refine(
        (tokens) => tokens.every((token) => token === token.toLowerCase()),
        "brandTokens must be lowercase",
      ),
    ringFencingNote: CanonicalTextSchema,
  });
export type CorporateGroup = z.output<typeof CorporateGroupSchema>;

export const CorporateGroupsFileSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    groups: z.array(CorporateGroupSchema).min(1),
  })
  .superRefine((file, ctx) => {
    if (!hasUniqueStrings(file.groups.map((group) => group.groupId))) {
      ctx.addIssue({
        code: "custom",
        path: ["groups"],
        message: "Corporate group IDs must be unique",
      });
    }
  });

const CanonicalEntitySchema = z
  .strictObject({
    id: EntityIdSchema,
    kind: z.enum(ENTITY_KIND_VALUES),
    legalName: CanonicalTextSchema,
    displayName: CanonicalTextSchema,
    registeredNameAliases: z
      .array(CanonicalTextSchema)
      .min(1)
      .refine(hasUniqueStrings, "registeredNameAliases must be unique")
      .optional(),
    corporateGroupId: CorporateGroupIdSchema.optional(),
    jurisdiction: CanonicalTextSchema.regex(
      JURISDICTION_PATTERN,
      "Jurisdiction must be an ISO-3166 alpha-2 code (uppercase), 'multi-chain', or 'unknown'",
    ),
    regulatoryPerimeter: z.enum(REGULATORY_PERIMETER_VALUES),
    roles: z
      .array(z.enum(ENTITY_ROLE_VALUES))
      .min(1)
      .refine(hasUniqueStrings, "Entity roles must be unique"),
    lei: z.string().regex(LEI_PATTERN, "LEI must be a valid 20-character ISO 17442 identifier").optional(),
    website: HttpUrlSchema.optional(),
    sources: z.array(StablecoinLinkSchema).min(1),
    reviewedAt: StrictIsoDateSchema,
    reviewer: CanonicalTextSchema,
    distinctFromIds: z
      .array(EntityIdSchema)
      .refine(hasUniqueStrings, "distinctFromIds must be unique")
      .default([]),
  })
  .superRefine((entity, ctx) => {
    if (entity.distinctFromIds.includes(entity.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["distinctFromIds"],
        message: `Entity ${entity.id} cannot list itself in distinctFromIds`,
      });
    }
    if (entity.kind === "protocol-network" && entity.jurisdiction !== "multi-chain") {
      ctx.addIssue({
        code: "custom",
        path: ["jurisdiction"],
        message: `Protocol network ${entity.id} must use jurisdiction 'multi-chain'`,
      });
    }
  });
export type CanonicalEntity = z.output<typeof CanonicalEntitySchema>;

export const CanonicalEntitiesFileSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    entities: z.array(CanonicalEntitySchema).min(1),
  })
  .superRefine((file, ctx) => {
    if (!hasUniqueStrings(file.entities.map((entity) => entity.id))) {
      ctx.addIssue({
        code: "custom",
        path: ["entities"],
        message: "Canonical entity IDs must be unique",
      });
    }
  });
export type CanonicalEntitiesFile = z.output<typeof CanonicalEntitiesFileSchema>;

const EntityAliasBindingSchema = z.strictObject({
  raw: CanonicalTextSchema,
  surfaces: z
    .array(z.enum(ALIAS_SURFACE_VALUES))
    .min(1)
    .refine(hasUniqueStrings, "Alias surfaces must be unique"),
  entityId: EntityIdSchema,
  exposureLayer: z.enum(EXPOSURE_LAYER_VALUES),
  scopeCoinIds: z
    .array(CanonicalTextSchema)
    .min(1)
    .refine(hasUniqueStrings, "scopeCoinIds must be unique")
    .optional(),
  confidence: z.enum(ALIAS_CONFIDENCE_VALUES),
  evidenceNote: CanonicalTextSchema.optional(),
});
export type EntityAliasBinding = z.output<typeof EntityAliasBindingSchema>;

export const EntityAliasesFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  aliases: z.array(EntityAliasBindingSchema).min(1),
});

const NonEntityDispositionSchema = z.strictObject({
  raw: CanonicalTextSchema,
  surfaces: z
    .array(z.enum(ALIAS_SURFACE_VALUES))
    .min(1)
    .refine(hasUniqueStrings, "Disposition surfaces must be unique"),
  disposition: z.enum(NON_ENTITY_DISPOSITION_VALUES),
  scopeCoinIds: z
    .array(CanonicalTextSchema)
    .min(1)
    .refine(hasUniqueStrings, "scopeCoinIds must be unique")
    .optional(),
  relatedEntityIds: z
    .array(EntityIdSchema)
    .min(1)
    .refine(hasUniqueStrings, "relatedEntityIds must be unique")
    .optional(),
  rationale: CanonicalTextSchema,
});
export type NonEntityDisposition = z.output<typeof NonEntityDispositionSchema>;

export const NonEntityDispositionsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  dispositions: z.array(NonEntityDispositionSchema).min(1),
});

const CanonicalOracleFeedEntrySchema = z.strictObject({
  feedKey: CanonicalTextSchema.regex(
    /^feed:[a-z0-9][a-z0-9._-]*:0x[0-9a-f]{40}$/u,
    "Canonical feedKey must match feed:<chain>:0x<40-hex>",
  ),
  chain: CanonicalChainIdSchema,
  address: z.string().regex(/^0x[0-9a-f]{40}$/u, "Canonical lowercase EVM address required"),
  providerEntityId: EntityIdSchema.nullable(),
  coinIds: z.array(CanonicalTextSchema).min(1),
  activeCoinIds: z.array(CanonicalTextSchema),
  rawProviders: z.array(CanonicalTextSchema),
  pairLabel: CanonicalTextSchema.optional(),
});
export type CanonicalOracleFeedEntry = z.output<typeof CanonicalOracleFeedEntrySchema>;

const ClientEntitySummarySchema = z.strictObject({
  id: EntityIdSchema,
  kind: z.enum(ENTITY_KIND_VALUES),
  legalName: CanonicalTextSchema,
  displayName: CanonicalTextSchema,
  corporateGroupId: CorporateGroupIdSchema.optional(),
  jurisdiction: CanonicalTextSchema,
  regulatoryPerimeter: z.enum(REGULATORY_PERIMETER_VALUES),
  roles: z.array(z.enum(ENTITY_ROLE_VALUES)).min(1),
  distinctFromIds: z.array(EntityIdSchema),
  lei: z.string().regex(LEI_PATTERN).optional(),
  website: HttpUrlSchema.optional(),
  reviewedAt: StrictIsoDateSchema,
});
export type ClientEntitySummary = z.output<typeof ClientEntitySummarySchema>;

const ClientCorporateGroupSummarySchema = z.strictObject({
  groupId: CorporateGroupIdSchema,
  name: CanonicalTextSchema,
  brandTokens: z.array(CanonicalTextSchema).min(1),
  ringFencingNote: CanonicalTextSchema,
  memberEntityIds: z.array(EntityIdSchema),
});
export type ClientCorporateGroupSummary = z.output<typeof ClientCorporateGroupSummarySchema>;

const ClientCoinEntityLinkSchema = z.strictObject({
  entityId: EntityIdSchema,
  surfaces: z.array(z.enum(ALIAS_SURFACE_VALUES)).min(1),
  roles: z.array(z.enum(ENTITY_ROLE_VALUES)).min(1),
  exposureLayer: z.enum(EXPOSURE_LAYER_VALUES),
  confidence: z.enum(ALIAS_CONFIDENCE_VALUES),
  sharePct: z.number().finite().min(0).max(100).nullable(),
  shareBasis: z.enum(ENTITY_SHARE_BASIS_VALUES),
  wholeBookSingleProvider: z.boolean(),
});
export type ClientCoinEntityLink = z.output<typeof ClientCoinEntityLinkSchema>;

export const ClientEntityRegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  entities: z.array(ClientEntitySummarySchema),
  corporateGroups: z.array(ClientCorporateGroupSummarySchema),
  coinIdsByEntityId: z.record(EntityIdSchema, z.array(CanonicalTextSchema)),
  directCustodianCoinIdsByEntityId: z.record(EntityIdSchema, z.array(CanonicalTextSchema)),
  indirectCoinIdsByEntityId: z.record(EntityIdSchema, z.array(CanonicalTextSchema)),
  entityLinksByCoinId: z.record(CanonicalTextSchema, z.array(ClientCoinEntityLinkSchema)),
  sharedOracleFeeds: z.array(CanonicalOracleFeedEntrySchema),
  sharedOracleFeedCountByCoinId: z.record(CanonicalTextSchema, z.number().int().nonnegative()),
});
export type ClientEntityRegistry = z.output<typeof ClientEntityRegistrySchema>;
