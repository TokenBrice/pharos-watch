import { z } from "zod";
import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";
import { GeniusProfileSchema, MicaProfileSchema } from "./stablecoin-meta-compliance-schemas";

// The API shares profile enums and booleans. Its string fields also accept legacy payloads.
const mica = MicaProfileSchema.shape;
const genius = GeniusProfileSchema.shape;

const ComplianceApiRegimeMicaSchema = z.object({
  cliffRemediationDate: z.iso.date(),
  latestReviewedAt: z.iso.date().nullable(),
  oldestReviewedAt: z.iso.date().nullable(),
  datedRows: z.number().int().nonnegative(),
  undatedRows: z.number().int().nonnegative(),
});

const ComplianceApiRegimeGeniusSchema = z.object({
  publicLawDate: z.string(),
  finalRulesIssuedAt: z.string().nullable(),
  statutoryFallbackEffectiveDate: z.string(),
  effectiveDate: z.string(),
  rulemakingPhase: z.enum(["pre-rulemaking", "proposed-rules", "final-rules-issued", "effective"]),
  isEffective: z.boolean(),
  sourceLabel: z.string(),
  sourceUrl: z.string(),
  reviewedAt: z.string(),
});

export const ComplianceApiMicaSchema = z.object({
  reviewedAt: z.iso.date().optional(),
  status: mica.status,
  tokenType: mica.tokenType.unwrap().nullable(),
  authorizationType: mica.authorizationType.unwrap().nullable(),
  competentAuthority: z.string().nullable(),
  authorizedEntity: z.string().nullable(),
  significant: mica.significant.unwrap().nullable(),
  references: mica.references.unwrap(),
});

const ComplianceApiGeniusReferenceSchema = z.object({
  label: z.string(),
  url: z.string(),
  sourceKind: genius.references.unwrap().element.shape.sourceKind,
  sourceDate: z.string().optional(),
  accessedAt: z.string().optional(),
});

export const ComplianceApiGeniusSchema = z.object({
  applicability: genius.applicability,
  authorizationStatus: genius.authorizationStatus,
  issuerPathway: genius.issuerPathway,
  issuerEntity: z.string().nullable(),
  issuerDomicile: z.string().nullable(),
  licensingRegulator: z.string().nullable(),
  primaryFederalRegulator: genius.primaryFederalRegulator.unwrap().nullable(),
  stateRegulator: z.string().nullable(),
  foreignExceptionStatus: genius.foreignExceptionStatus.unwrap().nullable(),
  enforcementStatus: genius.enforcementStatus.unwrap().nullable(),
  daspOfferSaleStatus: genius.daspOfferSaleStatus.unwrap().nullable(),
  reserveDisclosurePresent: genius.reserveDisclosurePresent.unwrap().nullable(),
  reserveDisclosureUrl: z.string().nullable(),
  redemptionPolicyPresent: genius.redemptionPolicyPresent.unwrap().nullable(),
  monthlyAttestationPresent: genius.monthlyAttestationPresent.unwrap().nullable(),
  notes: z.string().nullable(),
  references: z.array(ComplianceApiGeniusReferenceSchema),
  reviewer: z.string(),
  reviewedAt: z.string(),
});

const ComplianceUnavailableReasonSchema = z.enum(["not-reviewed"]);

const ComplianceApiRowSchema = z.object({
  id: z.string(),
  symbol: z.string(),
  name: z.string(),
  status: z.string(),
  pegCurrency: z.string(),
  governance: z.string(),
  backing: z.string().nullable(),
  navToken: z.boolean(),
  yieldBearing: z.boolean(),
  mica: ComplianceApiMicaSchema.nullable(),
  micaUnavailableReason: ComplianceUnavailableReasonSchema.nullable(),
  genius: ComplianceApiGeniusSchema.nullable(),
  geniusUnavailableReason: ComplianceUnavailableReasonSchema.nullable(),
});
export type ComplianceApiRow = z.infer<typeof ComplianceApiRowSchema>;

const ComplianceRegimesEnvelopeSchema = z.object({
  mica: ComplianceApiRegimeMicaSchema,
  genius: ComplianceApiRegimeGeniusSchema,
});

export const ComplianceListResponseSchema = z.object({
  schemaVersion: z.literal(1),
  regimes: ComplianceRegimesEnvelopeSchema,
  summary: z.object({
    totalCoins: z.number().int().nonnegative(),
    assessedCoins: z.number().int().nonnegative(),
    unassessedCoins: z.number().int().nonnegative(),
    micaAssessed: z.number().int().nonnegative(),
    geniusAssessed: z.number().int().nonnegative(),
  }),
  coins: z.array(ComplianceApiRowSchema),
  _meta: ApiMetaEnvelopeSchema,
});
export type ComplianceListResponse = z.infer<typeof ComplianceListResponseSchema>;

export const ComplianceCoinResponseSchema = z.object({
  schemaVersion: z.literal(1),
  regimes: ComplianceRegimesEnvelopeSchema,
  coin: ComplianceApiRowSchema,
  _meta: ApiMetaEnvelopeSchema,
});
export type ComplianceCoinResponse = z.infer<typeof ComplianceCoinResponseSchema>;
