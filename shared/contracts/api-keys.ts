import { z } from "zod";

export const ApiKeyTrafficClassSchema = z.enum(["external", "site"]);
export type ApiKeyTrafficClass = z.infer<typeof ApiKeyTrafficClassSchema>;

/**
 * Issuance tiers: `standard` for operator-created keys, `self-serve` for keys
 * issued by the retired email-verified public lane (kept so they authenticate
 * until they expire), `donor` for wallet-signed supporter claims.
 */
export const API_KEY_TIER_VALUES = ["standard", "self-serve", "donor"] as const;
export type ApiKeyTier = (typeof API_KEY_TIER_VALUES)[number];

/**
 * Operator-assigned plans for `standard`-tier keys. Non-standard keys (`donor`,
 * `self-serve`) and unbackfilled legacy rows carry `plan: null`, which fails
 * closed on paid-endpoint entitlements.
 */
export const API_KEY_PLAN_VALUES = ["free_partner", "commercial", "institutional"] as const;
export const ApiKeyPlanSchema = z.enum(API_KEY_PLAN_VALUES);
export type ApiKeyPlan = z.infer<typeof ApiKeyPlanSchema>;

/** Machine-readable `reason` on `403` entitlement rejections. */
export const API_KEY_PLAN_UPGRADE_REQUIRED_REASON = "plan_upgrade_required" as const;

/** Upper bound accepted for an explicit per-key `monthlyRequestQuota`. */
export const API_KEY_MAX_MONTHLY_REQUEST_QUOTA = 100_000_000;

/** `POST /api/donor-key-claims` request body. */
export const DonorKeyClaimRequestSchema = z
  .object({
    /** Full EIP-4361 (SIWE) message text exactly as signed. */
    message: z.string().min(1).max(4096),
    /** 65-byte hex signature from `personal_sign`. */
    signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  })
  .strict();
export type DonorKeyClaimRequest = z.infer<typeof DonorKeyClaimRequestSchema>;

export const DONOR_KEY_CLAIM_FAILURE_REASONS = [
  "claims_closed",
  "rate_limiter_missing",
  "rate_limit_unavailable",
  "rate_limited",
  "donations_ledger_invalid",
  "body_invalid",
  "siwe_invalid",
  "signature_invalid",
  "claim_exists",
  "claim_revoked",
  "claim_orphaned",
  "safety_scores_unavailable",
  "grade_unavailable",
  "ineligible",
  "pepper_missing",
  "issue_failed",
] as const;
export type DonorKeyClaimFailureReason = (typeof DONOR_KEY_CLAIM_FAILURE_REASONS)[number];

const DonorKeySummarySchema = z
  .object({
    keyPrefix: z.string().min(1),
    maskedToken: z.string().min(1),
    tier: z.literal("donor"),
    rateLimitPerMinute: z.number().int().positive(),
    /** Epoch seconds the key stops authenticating; null under the original no-expiry terms. */
    expiresAt: z.number().int().positive().nullable(),
  })
  .strict();

/**
 * `POST /api/donor-key-claims` success body: 201 `issued` shows the token once;
 * 200 `extended` moves an existing key's expiry and never re-sends a token.
 */
export const DonorKeyClaimResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("issued"), key: DonorKeySummarySchema, token: z.string().min(1) }).strict(),
  z.object({ status: z.literal("extended"), key: DonorKeySummarySchema }).strict(),
]);
export type DonorKeyClaimResponse = z.infer<typeof DonorKeyClaimResponseSchema>;

const ApiKeySummarySchema = z.object({
  id: z.number(),
  keyPrefix: z.string(),
  maskedToken: z.string(),
  name: z.string(),
  ownerEmail: z.string().nullable(),
  tier: z.string(),
  /** Explicit plan for standard-tier keys; null fails closed on paid entitlements. Tolerates older Workers that omit the field. */
  plan: ApiKeyPlanSchema.nullable().optional().default(null),
  trafficClass: ApiKeyTrafficClassSchema,
  rateLimitPerMinute: z.number(),
  /** Explicit per-key monthly request quota; null keeps the tier default. Tolerates older Workers that omit the field. */
  monthlyRequestQuota: z.number().int().nullable().optional().default(null),
  isActive: z.boolean(),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().nullable(),
  lastUsedRoute: z.string().nullable(),
});
export type ApiKeySummary = z.output<typeof ApiKeySummarySchema>;

export const ApiKeyListResponseSchema = z.object({
  generatedAt: z.number(),
  keys: z.array(ApiKeySummarySchema),
});
export type ApiKeyListResponse = z.output<typeof ApiKeyListResponseSchema>;

const ApiKeyAuditEntrySchema = z.object({
  id: z.number(),
  apiKeyId: z.number(),
  action: z.string(),
  actor: z.string(),
  detail: z.unknown(),
  createdAt: z.number(),
});
export type ApiKeyAuditEntry = z.output<typeof ApiKeyAuditEntrySchema>;

export const ApiKeyAuditLogResponseSchema = z.object({
  entries: z.array(ApiKeyAuditEntrySchema),
});
export type ApiKeyAuditLogResponse = z.output<typeof ApiKeyAuditLogResponseSchema>;

export const CredentialLifecycleSummaryResponseSchema = z.object({
  generatedAt: z.number(),
  totalKeys: z.number(),
  active: z.number(),
  expiringSoon: z.number(),
  expired: z.number(),
  nonExpiring: z.number(),
  auditAnomalies7d: z.number().nullable(),
});
export type CredentialLifecycleSummaryResponse = z.output<typeof CredentialLifecycleSummaryResponseSchema>;

export interface ApiKeyCreateRequest {
  name: string;
  ownerEmail?: string | null;
  tier?: ApiKeyTier | null;
  /** Explicit plan for `standard`-tier keys; omitted defaults to `free_partner`, non-standard tiers require null/omitted. */
  plan?: ApiKeyPlan | null;
  rateLimitPerMinute?: number | null;
  /** Explicit monthly request quota (positive integer up to `API_KEY_MAX_MONTHLY_REQUEST_QUOTA`); null keeps the tier default. */
  monthlyRequestQuota?: number | null;
  expiresAt?: number | null;
}

export interface ApiKeyUpdateRequest {
  name?: string | null;
  ownerEmail?: string | null;
  tier?: ApiKeyTier | null;
  /** Explicit plan for `standard`-tier keys; null leaves plan unset (fail closed on paid endpoints). */
  plan?: ApiKeyPlan | null;
  rateLimitPerMinute?: number | null;
  /** Explicit monthly request quota (positive integer up to `API_KEY_MAX_MONTHLY_REQUEST_QUOTA`); null keeps the tier default. */
  monthlyRequestQuota?: number | null;
  isActive?: boolean | null;
  expiresAt?: number | null;
}

const ApiKeyMutationResponseSchema = z.object({ key: ApiKeySummarySchema });
export const ApiKeyTokenResponseSchema = ApiKeyMutationResponseSchema.extend({ token: z.string() });
export type ApiKeyMutationResponse = z.output<typeof ApiKeyMutationResponseSchema>;
export type ApiKeyCreateResponse = z.output<typeof ApiKeyTokenResponseSchema>;
export type ApiKeyRotateResponse = ApiKeyCreateResponse;

const ApiKeyEmailDeliveryPurposeSchema = z.enum(["issue", "rotate"]);
export type ApiKeyEmailDeliveryPurpose = z.infer<typeof ApiKeyEmailDeliveryPurposeSchema>;

const ApiKeyEmailDeliveryStatusSchema = z.enum(["pending", "redeemed", "expired", "revoked", "stale"]);
export type ApiKeyEmailDeliveryStatus = z.infer<typeof ApiKeyEmailDeliveryStatusSchema>;

const ApiKeyEmailDeliveryRevokeReasonSchema = z.enum(["operator", "send_failed", "superseded", "stale"]);
export type ApiKeyEmailDeliveryRevokeReason = z.infer<typeof ApiKeyEmailDeliveryRevokeReasonSchema>;

const DeliveryIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
const ApiKeyIdSchema = z.number().int().positive();

const ApiKeyEmailDeliverySummarySchema = z.object({
  id: DeliveryIdSchema,
  purpose: ApiKeyEmailDeliveryPurposeSchema,
  status: ApiKeyEmailDeliveryStatusSchema,
  email: z.string(),
  keyName: z.string(),
  plan: ApiKeyPlanSchema,
  apiKeyId: ApiKeyIdSchema.nullable(),
  expectedKeyPrefix: z.string().nullable(),
  createdBy: z.string(),
  providerMessageId: z.string().nullable(),
  expiresAt: z.number(),
  redeemedAt: z.number().nullable(),
  redeemedKeyPrefix: z.string().nullable(),
  revokedAt: z.number().nullable(),
  revokeReason: ApiKeyEmailDeliveryRevokeReasonSchema.nullable(),
  createdAt: z.number(),
});
export type ApiKeyEmailDeliverySummary = z.infer<typeof ApiKeyEmailDeliverySummarySchema>;

export const ApiKeyEmailDeliveryListResponseSchema = z.object({
  generatedAt: z.number(),
  deliveries: z.array(ApiKeyEmailDeliverySummarySchema),
});
export type ApiKeyEmailDeliveryListResponse = z.infer<typeof ApiKeyEmailDeliveryListResponseSchema>;

export const ApiKeyEmailIssueSpecSchema = z.strictObject({
  name: z.string(),
  plan: ApiKeyPlanSchema,
  rateLimitPerMinute: z.number().int().positive(),
  monthlyRequestQuota: z.number().int().positive().max(API_KEY_MAX_MONTHLY_REQUEST_QUOTA).nullable(),
  expiresAt: z.number().int().positive().nullable(),
});
export type ApiKeyEmailIssueSpec = z.infer<typeof ApiKeyEmailIssueSpecSchema>;

export const ApiKeyEmailDeliveryCreateRequestSchema = z.discriminatedUnion("purpose", [
  ApiKeyEmailIssueSpecSchema.partial({
    monthlyRequestQuota: true, expiresAt: true,
  }).extend({
    purpose: z.literal("issue"),
    ownerEmail: z.string(),
    tier: z.literal("standard").optional(),
    rateLimitPerMinute: ApiKeyEmailIssueSpecSchema.shape.rateLimitPerMinute.nullish(),
  }),
  z.strictObject({
    purpose: z.literal("rotate"),
    apiKeyId: ApiKeyIdSchema,
    expectedOwnerEmail: z.string().optional(),
    expectedKeyPrefix: z.string().min(1).optional(),
  }),
]);
export type ApiKeyEmailDeliveryCreateRequest = z.infer<typeof ApiKeyEmailDeliveryCreateRequestSchema>;

export const ApiKeyEmailDeliveryCreateResponseSchema = z.object({
  delivery: ApiKeyEmailDeliverySummarySchema,
  // Older grants for the same target could not be superseded and may still be redeemable.
  warning: z.literal("supersession_failed").optional(),
});
export type ApiKeyEmailDeliveryCreateResponse = z.infer<typeof ApiKeyEmailDeliveryCreateResponseSchema>;

export const ApiKeyEmailDeliveryRevokeRequestSchema = z.strictObject({ deliveryId: DeliveryIdSchema });

export const ApiKeyPickupRedeemRequestSchema = z.strictObject({ code: z.string() });
export type ApiKeyPickupRedeemRequest = z.infer<typeof ApiKeyPickupRedeemRequestSchema>;

export const API_KEY_PICKUP_FAILURE_REASONS = [
  "delivery_paused",
  "rate_limiter_missing",
  "rate_limit_unavailable",
  "rate_limited",
  "body_invalid",
  "pickup_invalid",
  "pickup_unavailable",
  "pickup_outcome_unknown",
] as const;
export type ApiKeyPickupFailureReason = (typeof API_KEY_PICKUP_FAILURE_REASONS)[number];

const ApiKeyPickupSummarySchema = ApiKeySummarySchema.pick({
  keyPrefix: true,
  maskedToken: true,
  name: true,
  rateLimitPerMinute: true,
  expiresAt: true,
}).extend({
  monthlyRequestQuota: z.number().int().positive().nullable(),
  tier: z.literal("standard"),
  plan: ApiKeyPlanSchema,
});
export type ApiKeyPickupSummary = z.infer<typeof ApiKeyPickupSummarySchema>;

export const ApiKeyPickupRedeemResponseSchema = z.strictObject({
  status: z.enum(["issued", "rotated"]),
  key: ApiKeyPickupSummarySchema,
  token: z.string().min(1),
});
export type ApiKeyPickupRedeemResponse = z.infer<typeof ApiKeyPickupRedeemResponseSchema>;
