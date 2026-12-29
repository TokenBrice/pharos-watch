import { z } from "zod";
import {
  baseLiveReserveConfigSchema,
  LIVE_RESERVE_ADAPTER_KEYS,
  LiveReserveInputSchemaByKind,
  type LiveReserveAdapterKey,
  type LiveReserveInput,
} from "../types/live-reserve-core";
import type { LiveReservesConfig } from "../types/live-reserves";
import {
  LIVE_RESERVE_ADAPTER_DEFINITIONS,
  LIVE_RESERVE_ADAPTER_STATUS_VALUES,
} from "./live-reserve-adapter-descriptors";
import {
  getLiveReserveAdapterMaxUnknownExposurePct,
  getLiveReserveAdapterValidationPolicy,
  LIVE_RESERVE_ADAPTER_METADATA,
} from "./live-reserve-adapter-metadata";
import {
  LIVE_RESERVE_ADAPTER_PARAMS,
  type LiveReserveAdapterParamSpec,
} from "./live-reserve-params";
import { sha256Hex } from "./sha256";
import { stableJsonStringifyV1 } from "./stable-json";

export * from "../types/live-reserve-adapter-policy";
export {
  getLiveReserveAdapterMaxUnknownExposurePct,
  getLiveReserveAdapterValidationPolicy,
};

export type LiveReserveInputKind = LiveReserveInput["kind"];

function createLiveReserveInputSchemaForKinds(kinds: readonly LiveReserveInputKind[]): z.ZodTypeAny {
  const schemas = kinds.map((kind) => LiveReserveInputSchemaByKind[kind]);
  if (schemas.length === 1) return schemas[0];
  return z.union(schemas as unknown as [z.ZodTypeAny, ...z.ZodTypeAny[]]);
}

export function createLiveReserveInputsSchema(adapterKey: LiveReserveAdapterKey): z.ZodTypeAny {
  const inputSchema = createLiveReserveInputSchemaForKinds(
    LIVE_RESERVE_ADAPTER_METADATA[adapterKey].primaryInputKinds,
  );
  return z.object({ primary: inputSchema, fallbacks: z.array(inputSchema).optional() }).strict();
}

export type LiveReserveAdapterParamsByKey = {
  [K in LiveReserveAdapterKey]: z.infer<(typeof LIVE_RESERVE_ADAPTER_PARAMS)[K]["schema"]>;
};

function validateAdapterConfigPolicy(
  adapterKey: LiveReserveAdapterKey,
  config: Pick<LiveReservesConfig, "semantics" | "version" | "scoring">,
  ctx: z.RefinementCtx,
): void {
  const metadata = LIVE_RESERVE_ADAPTER_METADATA[adapterKey];
  const allowedSemantics = metadata.configValidation.allowedSemantics as readonly LiveReservesConfig["semantics"][];
  const allowedVersions = metadata.configValidation.allowedVersions as readonly number[];

  if (!allowedSemantics.includes(config.semantics)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["semantics"],
      message: `${adapterKey} adapter does not support semantics "${config.semantics}"`,
    });
  }
  if (!allowedVersions.includes(config.version)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["version"],
      message: `${adapterKey} adapter does not support config version ${config.version}`,
    });
  }
  const adapterCap = "validation" in metadata && "maxSourceAgeSec" in metadata.validation
    ? metadata.validation.maxSourceAgeSec
    : undefined;
  const coinCap = config.scoring?.maxSourceAgeSec;
  if (coinCap != null && adapterCap != null && coinCap > adapterCap) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["scoring", "maxSourceAgeSec"],
      message: `${adapterKey} source-age override may only tighten the adapter cap (${adapterCap}s)`,
    });
  }
}

const liveReserveConfigVariants = LIVE_RESERVE_ADAPTER_KEYS.map((adapterKey) => {
  const spec: LiveReserveAdapterParamSpec = LIVE_RESERVE_ADAPTER_PARAMS[adapterKey];
  const { schema: paramsSchema, paramsOptional, refineConfig } = spec;
  return baseLiveReserveConfigSchema
    .extend({
      adapter: z.literal(adapterKey),
      inputs: createLiveReserveInputsSchema(adapterKey),
      // Optionality is declared explicitly on each param spec (and verified
      // exhaustively by tests) so module import performs zero eager probes.
      params: paramsOptional ? paramsSchema.optional() : paramsSchema,
    })
    .superRefine((config, ctx) => {
      if (refineConfig) {
        refineConfig(
          {
            version: config.version,
            inputs: config.inputs as LiveReservesConfig["inputs"],
            params: config.params as never,
          },
          ctx,
        );
      }
      validateAdapterConfigPolicy(adapterKey, config, ctx);
    });
});

type LiveReserveConfigVariant = (typeof liveReserveConfigVariants)[number];

export const LiveReservesConfigSchema: z.ZodType<LiveReservesConfig> = z.discriminatedUnion(
  "adapter",
  liveReserveConfigVariants as [LiveReserveConfigVariant, ...LiveReserveConfigVariant[]],
) as unknown as z.ZodType<LiveReservesConfig>;

export {
  LIVE_RESERVE_ADAPTER_DEFINITIONS,
  LIVE_RESERVE_ADAPTER_STATUS_VALUES,
};

export type { LiveReserveAdapterDefinitionMap } from "./live-reserve-adapter-descriptors";

export function getLiveReserveAdapterDefinition(
  adapterKey: string,
): (typeof LIVE_RESERVE_ADAPTER_DEFINITIONS)[LiveReserveAdapterKey] | null {
  if (!Object.prototype.hasOwnProperty.call(LIVE_RESERVE_ADAPTER_DEFINITIONS, adapterKey)) return null;
  return LIVE_RESERVE_ADAPTER_DEFINITIONS[adapterKey as LiveReserveAdapterKey];
}

export function parseLiveReserveAdapterParams<K extends LiveReserveAdapterKey>(
  adapterKey: K,
  params: Record<string, unknown> | undefined,
): LiveReserveAdapterParamsByKey[K] {
  // Zod indexed access loses the per-key type; cast aligns the schema with the keyed params type
  const schema = LIVE_RESERVE_ADAPTER_PARAMS[adapterKey].schema as unknown as z.ZodType<LiveReserveAdapterParamsByKey[K]>;
  const parsed = schema.safeParse(params ?? {});
  if (parsed.success) {
    return parsed.data;
  }

  const issue = parsed.error.issues[0];
  const path = issue?.path.length ? `.${issue.path.join(".")}` : "";
  throw new Error(`${adapterKey} adapter params invalid${path}: ${issue?.message ?? "unknown validation error"}`);
}

/** Bind retained evidence to the exact adapter inputs, independently of display/scoring policy. */
export function computeLiveReserveConfigFingerprint(config: LiveReservesConfig): string {
  return sha256Hex(stableJsonStringifyV1({
    adapter: config.adapter,
    version: config.version,
    semantics: config.semantics,
    inputs: config.inputs,
    params: config.params ?? {},
  }));
}
