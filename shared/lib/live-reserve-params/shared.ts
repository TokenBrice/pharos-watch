import { z } from "zod";
import { DEPENDENCY_TYPE_VALUES } from "../../types/dependency-types";
import { LIVE_RESERVE_RPC_MODE_VALUES, type LiveReserveInput } from "../../types/live-reserve-core";
import { ReserveRiskSchema } from "../../types/reserves";

export interface LiveReserveAdapterParamSpec<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly schema: TSchema;
  /** True iff `schema` accepts `{}` (making `config.params` optional); verified exhaustively by tests. */
  readonly paramsOptional: boolean;
  /** Optional adapter-specific cross-field config refinement. */
  readonly refineConfig?: (
    config: {
      version: number;
      inputs: { primary: LiveReserveInput; fallbacks?: LiveReserveInput[] };
      params: z.output<TSchema> | undefined;
    },
    ctx: z.RefinementCtx,
  ) => void;
}

export const LiveReserveRpcModeSchema = z.enum(LIVE_RESERVE_RPC_MODE_VALUES);
export const LiveReserveRiskSchema = ReserveRiskSchema;
export const LiveReserveDependencyTypeSchema = z.enum(DEPENDENCY_TYPE_VALUES);
export const AbsoluteUrlSchema = z.string().url();
export const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const EvmAddressSchema = z.string().regex(EVM_ADDRESS_PATTERN);
export const EvmWordSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const EvmSelectorSchema = z.string().regex(/^0x[0-9a-fA-F]{8}$/);
// eslint-disable-next-line security/detect-unsafe-regex -- anchored fixed-width base32 principal pattern; finite quantifiers, no backtracking ambiguity.
const ICP_CANISTER_ID_PATTERN = /^[a-z2-7]{5}(-[a-z2-7]{5}){3}-[a-z2-7]{3}$/;
export const IcpCanisterIdSchema = z.string().regex(ICP_CANISTER_ID_PATTERN);
export const SolanaAddressSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

export const OptionalEvmRpcFields = {
  rpcUrl: AbsoluteUrlSchema.optional(),
  fallbackRpcUrl: AbsoluteUrlSchema.optional(),
} as const;
export const RequiredSourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).min(1) } as const;
export const OptionalSourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).min(1).optional() } as const;
export const NonemptySourceUrlsFields = { sourceUrls: z.array(AbsoluteUrlSchema).nonempty() } as const;
export const TrackedExposureFields = {
  risk: LiveReserveRiskSchema,
  coinId: z.string().optional(),
  depType: LiveReserveDependencyTypeSchema.optional(),
} as const;
export const EvmAddressFields = { address: EvmAddressSchema } as const;
export const OptionalOracleFreshnessFields = { maxOracleAgeSec: z.number().positive().optional() } as const;

export const stringRecordSchema = z.record(z.string(), z.string());
export const riskRecordSchema = z.record(z.string(), LiveReserveRiskSchema);
export const depTypeRecordSchema = z.record(z.string(), LiveReserveDependencyTypeSchema);

export const reserveSliceDescriptorSchema = z
  .object({
    name: z.string(),
    ...TrackedExposureFields,
    expectedAssetAddress: EvmAddressSchema.optional(),
  })
  .strict();

export const redemptionRateProbeSchema = z
  .object({
    contract: z.string(),
    selector: EvmSelectorSchema,
    decimals: z.number().int().positive(),
  })
  .strict();

const noParamsSchema = z.object({}).strict();

export const noParamsSpec = {
  schema: noParamsSchema,
  paramsOptional: true,
} as const satisfies LiveReserveAdapterParamSpec<typeof noParamsSchema>;

export function optionalParams<const TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  refineConfig?: LiveReserveAdapterParamSpec<TSchema>["refineConfig"],
): LiveReserveAdapterParamSpec<TSchema> {
  return refineConfig ? { schema, paramsOptional: true, refineConfig } : { schema, paramsOptional: true };
}

export function requiredParams<const TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  refineConfig?: LiveReserveAdapterParamSpec<TSchema>["refineConfig"],
): LiveReserveAdapterParamSpec<TSchema> {
  return refineConfig ? { schema, paramsOptional: false, refineConfig } : { schema, paramsOptional: false };
}
