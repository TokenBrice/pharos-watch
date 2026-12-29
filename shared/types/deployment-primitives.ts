import { z } from "zod";
import { DeploymentAmountEncodingSchema } from "./deployment-amounts";
import { CHAIN_META } from "./chain-identity";
import { issue } from "./safety-schema-primitives";

const ContractDecimalsSchema = /* @__PURE__ */ (() => z.number().finite().int().min(0).max(255))();

// Shape only; canonical-form admission uses the single normalizer in
// `shared/types/deployment-id.ts`. `validateMintBridgeOwnership()` raises
// `non-normalized-deployment-ref` for an id that parses but is not already
// normalized, and it runs in the merged catalog schema, `check:stablecoin-data`,
// and the V9 compiler defence. Keep these admission checks rather than adding
// a second normalization authority here.
export const DeploymentIdSchema = /* @__PURE__ */ (() => z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*:\S+$/, "Expected a chain:contractAddress deployment ID"))();
export const DeploymentRefsSchema = /* @__PURE__ */ (() => z
  .array(DeploymentIdSchema)
  .min(1)
  .refine((refs) => new Set(refs).size === refs.length, {
    message: "deploymentRefs must be unique",
  }))();

/** Case-sensitive Cosmos bank identity, not a token contract or native gas. */
export const NativeBankDenomSchema = /* @__PURE__ */ (() => z.string().min(3).max(128)
  .regex(/^[a-zA-Z][a-zA-Z0-9/:._-]*$/)
  .refine(value => !value.startsWith("0x"), "Native bank denoms cannot be EVM addresses"))();
export const ContractDeploymentSchema = /* @__PURE__ */ (() => z.union([
  z.object({
    kind: z.literal("contract").optional(),
    chain: z.string(),
    address: z.string(),
    decimals: ContractDecimalsSchema.nullable(),
    amountEncoding: DeploymentAmountEncodingSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("native-denom"),
    chain: z.string().refine(chain => CHAIN_META[chain]?.nativeDenomRail !== undefined, "Chain has no registered native denom rail"),
    address: NativeBankDenomSchema,
    // Identity may be known before the denomination's display exponent is.
    // Quantitative consumers still require a positively verified fixed scale.
    decimals: ContractDecimalsSchema.nullable(),
    amountEncoding: DeploymentAmountEncodingSchema.optional(),
  }).strict(),
]).superRefine((deployment, ctx) => {
    const issued = deployment.amountEncoding?.kind === "xrpl-issued-currency";
    if (issued ? deployment.chain !== "xrpl" || deployment.decimals !== null : deployment.kind !== "native-denom" && deployment.decimals === null) {
      issue(ctx, undefined, "Null decimals require an explicit native bank denom or native XRPL issued amount");
    }
    if (deployment.chain === "xrpl" && !issued) {
      issue(ctx, undefined, "XRPL issued deployments require explicit xrpl-issued-currency encoding");
    }
  }))();

export type ContractDeployment = z.output<typeof ContractDeploymentSchema>;
