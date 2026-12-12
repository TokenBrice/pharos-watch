import { z } from "zod";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { canonicalizeDecimal } from "@shared/lib/protocol-api-sources/decimal";
import type { AdapterContext, AdapterResult } from "./types";
import {
  computeUnknownExposurePct,
  decimalNumberFromBigInt,
  fetchJsonAdapterInput,
  parseTimestampLikeToUnixSeconds,
  requireJsonInputFromConfig,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
  strictAmountParser,
  verifiedFreshnessMetadata,
} from "./helpers";

const ADAPTER_KEY = "bridge-transparency";

/** Absolute USD tolerance for reconciliation of disclosed components.
 *  Bridge rounds headline totals to cents. Itemized components short of the
 *  measured on-chain liability beyond $1 degrade; components that cover the
 *  liability but differ from the published reserve total are reported as info
 *  with the signed residual. */
const COMPONENT_SUM_TOLERANCE_USD = 1;
/** Relative bound on itemized components exceeding the published reserve
 *  total. Components cannot genuinely exceed gross assets; only rounding may
 *  (pathUSD: +$29.32 on $42.16M, ~0.00007%). Beyond 0.01% the composition is
 *  impossible and degrades. */
const COMPONENT_EXCESS_REL_TOLERANCE = 1e-4;
/** Published remainder for a coin whose params declare `maxUnattributedResidualShare`.
 *  The exact reported reserve total minus the itemized components is reserve assets
 *  the issuer reports but neither allocates nor names. A positive remainder
 *  is published as one unclassified slice instead of being normalized
 *  away, and a share above the declared band fails the attempt rather than being
 *  clamped into it. */
const UNATTRIBUTED_RESIDUAL_SOURCE_KEY = "bridge-transparency:unclassified-residual";
const UNATTRIBUTED_RESIDUAL_NAME = "Unclassified reserve balance";

export interface BridgeTransparencyResidualOptions {
  /** Registry-declared band on the non-itemized remainder, e.g. 0.01 for 1%. */
  maxUnattributedResidualShare?: number;
}

const BridgeAmountSchema = z.union([z.string(), z.number()]);

const BridgeReserveComponentSchema = z.object({
  type: z.string().optional(),
  amount: BridgeAmountSchema.optional(),
});

const BridgeTransparencyPayloadSchema = z.object({
  last_updated: z.string().optional(),
  total_onchain_amount: BridgeAmountSchema.optional(),
  total_reserve_amount: BridgeAmountSchema.optional(),
  reserves: z.array(BridgeReserveComponentSchema).optional(),
  collateralization_ratio: BridgeAmountSchema.nullish(),
});

export type BridgeTransparencyPayload = z.output<typeof BridgeTransparencyPayloadSchema>;

interface BridgeComponentConfig {
  sourceKey: string;
  name: string;
  risk: ReserveSlice["risk"];
  assetClass: ReserveSlice["assetClass"];
  issuerOrObligor: string;
}

/** Bridge discloses exactly two reserve components: cash at approved bank
 *  counterparties (segregated, bankruptcy-remote accounts) and Treasury
 *  exposure. Both are asset classes rather than bare symbols, so their tier is
 *  stated here from the corpus convention every other adapter follows — U.S.
 *  Treasury bills and custodied bank cash are published `very-low`, which is
 *  also the reviewed tier of the curated Bridge baskets. A hardcoded `low` here
 *  silently scored both coins 25 points under their curated coverage.
 *  Unknown components are published as high-risk unmapped slices with a
 *  degraded warning, never dropped. */
const BRIDGE_COMPONENT_CONFIG: Record<string, BridgeComponentConfig> = {
  cash: {
    sourceKey: "bridge-transparency:cash",
    name: "Cash",
    risk: "very-low",
    assetClass: "cash",
    issuerOrObligor: "Bridge-approved bank counterparties",
  },
  treasury: {
    sourceKey: "bridge-transparency:treasury",
    name: "Treasury",
    risk: "very-low",
    assetClass: "treasury-bill",
    issuerOrObligor: "United States Treasury",
  },
};

/** CASH's dashboard combines direct Treasury exposure and government MMFs;
 *  it does not disclose instrument, fund-counterparty, or provider weights. */
const CASH_COMPONENT_CONFIG: Record<string, BridgeComponentConfig> = {
  cash: {
    sourceKey: "bridge-transparency:cash",
    name: "Cash and deposit accounts in the BBI Reserve",
    risk: "very-low",
    assetClass: "bank-deposit",
    issuerOrObligor: "Depository institutions holding the Bridge Building Inc Reserve (institutions undisclosed)",
  },
  treasury: {
    sourceKey: "bridge-transparency:treasury",
    name: "U.S. Treasury and government money-market fund exposure",
    risk: "very-low",
    assetClass: "other",
    issuerOrObligor: "United States Treasury underlying exposure; government money-market fund counterparties undisclosed",
  },
};

const parseStrictAmount = strictAmountParser(ADAPTER_KEY);

// Keep the issuer's decimal digits through summation and subtraction. Even a
// sub-cent remainder can be real, so a floating-point tolerance would hide it.
function parseBridgeDecimal(input: unknown, label: string) {
  const value = parseStrictAmount(input, label);
  // The strict parser also accepts a missing leading zero (e.g. ".25").
  const literal = String(input).trim().replace(/^([+-]?)\./, (_, sign: string) => `${sign}0.`);
  const [whole, fraction = ""] = canonicalizeDecimal(literal).split(".");
  const units = BigInt(whole + fraction);
  if (value === 0 && units !== 0n) throw new Error(`${ADAPTER_KEY} ${label} underflows`);
  return { value, units, decimals: fraction.length };
}

export function adaptBridgeTransparency(
  payload: BridgeTransparencyPayload,
  slug: string,
  options?: BridgeTransparencyResidualOptions,
): AdapterResult {
  if (!Array.isArray(payload.reserves) || payload.reserves.length === 0) {
    throw new Error(`${ADAPTER_KEY} payload missing reserves`);
  }

  const sourceTimestamp = parseTimestampLikeToUnixSeconds(payload.last_updated);
  if (sourceTimestamp == null) {
    throw new Error(`${ADAPTER_KEY} payload has an unreadable last_updated`);
  }

  const reserves = parseBridgeDecimal(payload.total_reserve_amount, "total_reserve_amount");
  const reservesUsd = reserves.value;
  if (!(reservesUsd > 0)) {
    throw new Error(`${ADAPTER_KEY} payload has invalid total_reserve_amount`);
  }

  const liabilities = parseBridgeDecimal(payload.total_onchain_amount, "total_onchain_amount");
  const liabilitiesUsd = liabilities.value;
  if (!(liabilitiesUsd > 0)) {
    throw new Error(`${ADAPTER_KEY} payload has invalid total_onchain_amount`);
  }

  const warnings: LiveReserveWarning[] = [];
  let scale = Math.max(reserves.decimals, liabilities.decimals);
  const components = [];
  for (const [index, component] of payload.reserves.entries()) {
    if (component == null || typeof component !== "object") {
      throw new Error(`${ADAPTER_KEY} reserves entry ${index} is not an object`);
    }
    if (typeof component.type !== "string" || component.type.trim() === "") {
      throw new Error(`${ADAPTER_KEY} reserves entry ${index} has no type`);
    }
    const amount = parseBridgeDecimal(component.amount, `reserves entry ${index} amount`);
    if (amount.value < 0) {
      throw new Error(`${ADAPTER_KEY} reserves entry ${index} has a negative amount`);
    }
    scale = Math.max(scale, amount.decimals);
    components.push({ type: component.type.trim().toLowerCase(), amount });
  }

  const toUnits = (amount: ReturnType<typeof parseBridgeDecimal>) => amount.units * 10n ** BigInt(scale - amount.decimals);
  const toUsd = (units: bigint) => decimalNumberFromBigInt(units, scale);
  const reserveUnits = toUnits(reserves);
  const liabilityUnits = toUnits(liabilities);
  const componentTotals = new Map<string, bigint>();
  for (const { type, amount } of components) {
    componentTotals.set(type, (componentTotals.get(type) ?? 0n) + toUnits(amount));
  }

  const sliceInputs: Array<{
    value: number;
    sourceKey?: string;
    name: string;
    risk: ReserveSlice["risk"];
    assetClass?: ReserveSlice["assetClass"];
    issuerOrObligor?: string;
  }> = [];
  const componentConfig = slug === "cash" ? CASH_COMPONENT_CONFIG : BRIDGE_COMPONENT_CONFIG;
  let unmappedUnits = 0n;
  let componentUnits = 0n;
  for (const [type, units] of componentTotals) {
    if (units === 0n) continue;
    componentUnits += units;
    const amount = toUsd(units);
    const config = Object.prototype.hasOwnProperty.call(componentConfig, type) ? componentConfig[type] : undefined;
    if (!config) {
      warnings.push(reserveDegradedWarning(
        "unknown-component",
        `Unmapped ${ADAPTER_KEY} reserve component: ${type} ($${amount.toFixed(2)})`,
      ));
      unmappedUnits += units;
      sliceInputs.push({ name: `${type} (unmapped)`, value: amount, risk: "high" });
      continue;
    }
    sliceInputs.push({
      sourceKey: config.sourceKey,
      name: config.name,
      value: amount,
      risk: config.risk,
      assetClass: config.assetClass,
      issuerOrObligor: config.issuerOrObligor,
    });
  }

  if (sliceInputs.length === 0) {
    throw new Error(`${ADAPTER_KEY} payload contained no positive reserve component amounts`);
  }

  const componentSumUsd = toUsd(componentUnits);
  const residualUnits = reserveUnits - componentUnits;
  const driftVsReservesUsd = toUsd(-residualUnits);
  const driftVsLiabilitiesUsd = toUsd(componentUnits - liabilityUnits);
  const maxUnattributedResidualShare = options?.maxUnattributedResidualShare;
  const unattributedUnits = maxUnattributedResidualShare != null && residualUnits > 0n ? residualUnits : 0n;
  const unattributedBackingUsd = toUsd(unattributedUnits);
  if (maxUnattributedResidualShare != null) {
    const band = parseBridgeDecimal(maxUnattributedResidualShare, "maxUnattributedResidualShare");
    if (unattributedUnits * 10n ** BigInt(band.decimals) > reserveUnits * band.units) {
      throw new Error(
        `${ADAPTER_KEY} non-itemized reserve remainder $${unattributedBackingUsd.toFixed(2)} is `
        + `${(unattributedBackingUsd / reservesUsd * 100).toFixed(4)}% of published reserve assets, above the `
        + `declared ${(maxUnattributedResidualShare * 100).toFixed(4)}% band`,
      );
    }
    if (unattributedBackingUsd > 0) {
      sliceInputs.push({
        sourceKey: UNATTRIBUTED_RESIDUAL_SOURCE_KEY,
        name: UNATTRIBUTED_RESIDUAL_NAME,
        value: unattributedBackingUsd,
        risk: "high",
        assetClass: "other",
      });
    }
  }
  if (-driftVsLiabilitiesUsd > COMPONENT_SUM_TOLERANCE_USD) {
    warnings.push(reserveDegradedWarning(
      "bridge-itemized-backing-shortfall",
      `Itemized reserve components sum to $${componentSumUsd.toFixed(2)}, $${(-driftVsLiabilitiesUsd).toFixed(2)} `
      + `short of the measured on-chain liability ($${liabilitiesUsd.toFixed(2)}), beyond `
      + `the $${COMPONENT_SUM_TOLERANCE_USD.toFixed(0)} rounding tolerance`,
    ));
  }
  const excessToleranceUsd = Math.max(COMPONENT_SUM_TOLERANCE_USD, reservesUsd * COMPONENT_EXCESS_REL_TOLERANCE);
  if (driftVsReservesUsd > excessToleranceUsd) {
    warnings.push(reserveDegradedWarning(
      "bridge-component-excess",
      `Itemized reserve components sum to $${componentSumUsd.toFixed(2)}, $${driftVsReservesUsd.toFixed(2)} `
      + `above published reserve assets ($${reservesUsd.toFixed(2)}), beyond the `
      + `${(COMPONENT_EXCESS_REL_TOLERANCE * 100).toFixed(2)}% rounding bound`,
    ));
  } else if (-driftVsLiabilitiesUsd <= COMPONENT_SUM_TOLERANCE_USD
    && Math.abs(driftVsReservesUsd) > COMPONENT_SUM_TOLERANCE_USD) {
    warnings.push(reserveInfoWarning(
      "bridge-unitemized-reserve-surplus",
      `Published reserve assets ($${reservesUsd.toFixed(2)}) differ from itemized components `
      + `($${componentSumUsd.toFixed(2)}) by a signed $${toUsd(residualUnits).toFixed(2)} residual; `
      + `itemized components cover the on-chain liability`,
    ));
  }

  const collateralizationRatio = reservesUsd / liabilitiesUsd;
  if (toUsd(liabilityUnits - reserveUnits) > COMPONENT_SUM_TOLERANCE_USD) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `${ADAPTER_KEY} reserves cover ${(collateralizationRatio * 100).toFixed(6)}% of the on-chain liability`,
    ));
  }

  const details: Record<string, unknown> = {
    lastUpdated: payload.last_updated,
    slug,
    componentSumUsd,
    driftVsReservesUsd,
    driftVsLiabilitiesUsd,
    ...(maxUnattributedResidualShare != null
      ? {
          unattributedBackingUsd,
          unattributedBackingShare: unattributedBackingUsd / reservesUsd,
        }
      : {}),
  };
  if (payload.collateralization_ratio != null) {
    details.reportedCollateralizationRatio = parseStrictAmount(payload.collateralization_ratio, "collateralization_ratio");
  }

  const slices = slicesFromValues(sliceInputs);
  if (unattributedUnits > 0n) {
    const residual = slices.find((slice) => slice.sourceKey === UNATTRIBUTED_RESIDUAL_SOURCE_KEY);
    if (!residual) throw new Error(`${ADAPTER_KEY} non-itemized reserve share is not representable`);
    residual.unclassifiedResidual = true;
    residual.residualReason = "insufficient-evidence";
  }

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...verifiedFreshnessMetadata(sourceTimestamp),
      totalReserveUsd: reservesUsd,
      supplyUsd: liabilitiesUsd,
      collateralizationRatio,
      ...(maxUnattributedResidualShare != null
        ? {
            unknownExposurePct: computeUnknownExposurePct(
              toUsd(unattributedUnits + unmappedUnits),
              reservesUsd,
            ),
          }
        : {}),
      details,
    },
  };
}

export async function fetchBridgeTransparencyReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const params = parseLiveReserveAdapterParams("bridge-transparency", config.params);
  const input = requireJsonInputFromConfig(config, ADAPTER_KEY);
  const pathSegment = new URL(input.url).pathname.replace(/\/+$/, "").split("/").pop();
  if (pathSegment !== params.slug) {
    throw new Error(
      `${ADAPTER_KEY} configured URL slug "${pathSegment ?? ""}" does not match params.slug "${params.slug}"`,
    );
  }
  const rawPayload = await fetchJsonAdapterInput<unknown>(config, ADAPTER_KEY, signal, 12_000, ctx);
  const payload = BridgeTransparencyPayloadSchema.safeParse(rawPayload);
  if (!payload.success) throw new Error(`${ADAPTER_KEY} payload failed schema validation: ${payload.error.issues[0]?.message}`);
  return adaptBridgeTransparency(payload.data, params.slug, {
    maxUnattributedResidualShare: params.maxUnattributedResidualShare,
  });
}
