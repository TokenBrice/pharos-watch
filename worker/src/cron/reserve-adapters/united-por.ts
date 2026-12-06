import { z } from "zod";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig, LiveReserveWarning } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { AdapterContext, AdapterResult } from "./types";
import {
  buildCoverageShortfallWarnings,
  fetchJsonWithRetry,
  parseFiniteNumber,
  parseTimestampLikeToUnixSeconds,
  requireJsonInput,
  reserveDegradedWarning,
  sameRunRenderClockFreshnessMetadata,
} from "./helpers";

export interface UnitedPorPayload {
  accountName: string;
  totalReserve: string;
  totalToken: string;
  updatedAt: string;
  ripcord: boolean;
  /** Optional alarm detail; any shape is normalized to the disclosed strings. */
  ripcordDetails?: unknown;
}

const UnitedPorPayloadSchema: z.ZodType<UnitedPorPayload> = z.object({
  accountName: z.string(),
  totalReserve: z.string(),
  totalToken: z.string(),
  updatedAt: z.string(),
  ripcord: z.boolean(),
  ripcordDetails: z.unknown().optional(),
});

interface UnitedPorSliceConfig {
  name: ReserveSlice["name"];
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
}

/** The single reviewed attestor identity for `u-united-stables`; any other
 *  `accountName` is rejected so a foreign payload cannot masquerade as this
 *  coin's proof-of-reserves. */
const REVIEWED_ACCOUNT_NAME = "United Stables";

function normalizeRipcordDetails(details: unknown): string[] {
  return Array.isArray(details)
    ? details.filter((detail): detail is string => typeof detail === "string")
    : [];
}

/**
 * Reads United Stables' public aggregate PoR payload
 * (`https://u.tech/u-client-api/v1/public/u/por`): `totalReserve` vs
 * `totalToken` as decimal strings, an ISO `updatedAt`, and the attestor's own
 * `ripcord` data-quality alarm. This proves the aggregate reserve-vs-token
 * ratio only; per-asset composition detail stays on the coin's curated
 * `reserves` slice (passed in as `slice`), so the emitted slice mirrors that
 * curated bucket rather than inventing a split the source doesn't disclose.
 */
export function adaptUnitedPorPayload(
  payload: UnitedPorPayload,
  slice: UnitedPorSliceConfig,
): AdapterResult {
  const totalReserveUsd = parseFiniteNumber(payload.totalReserve, {
    label: "United PoR payload has invalid totalReserve", min: 0,
  });
  const supplyUsd = parseFiniteNumber(payload.totalToken, {
    label: "United PoR payload has invalid totalToken", min: 0,
  });

  const sourceTimestamp = parseTimestampLikeToUnixSeconds(payload.updatedAt);
  if (sourceTimestamp == null) {
    throw new Error("United PoR payload has an unreadable updatedAt");
  }

  // The payload must be the reviewed attestor's own account and must carry an
  // explicit boolean ripcord alarm. A missing/null alarm (or a foreign
  // account) previously slipped past `if (payload.ripcord)` and admitted an
  // alarm-less or wrong-account snapshot as healthy, so both fail closed.
  if (payload.accountName !== REVIEWED_ACCOUNT_NAME) {
    throw new Error(
      `United PoR payload has an unexpected accountName (${payload.accountName ?? "missing"}); expected ${REVIEWED_ACCOUNT_NAME}`,
    );
  }
  if (typeof payload.ripcord !== "boolean") {
    throw new Error("United PoR payload has a missing or non-boolean ripcord alarm");
  }

  const collateralizationRatio = supplyUsd > 0 ? totalReserveUsd / supplyUsd : undefined;
  const ripcordDetails = normalizeRipcordDetails(payload.ripcordDetails);
  // `updatedAt` advances to the request instant on every fetch, so it is a
  // render clock, not a dated reserve observation. Name that basis explicitly
  // instead of letting the serve time read as a verified disclosure clock.
  const freshness = sameRunRenderClockFreshnessMetadata(sourceTimestamp);

  const warnings: LiveReserveWarning[] = buildCoverageShortfallWarnings({
    code: "united-por-reserve-under-token",
    message: (pct) => `United PoR reserves cover ${pct}% of outstanding U token supply`,
    coverageRatio: collateralizationRatio,
  });
  if (supplyUsd === 0) {
    warnings.push(reserveDegradedWarning(
      "united-por-zero-supply",
      "United PoR reports zero outstanding token supply; reserve coverage is undefined",
    ));
  }

  // The attestor's own ripcord flag is a data-quality alarm, not just a low
  // ratio: treat it as degraded regardless of the measured ratio so a
  // ripcord snapshot never scores as healthy, and carry the disclosed
  // details into the warning message rather than a bare boolean.
  if (payload.ripcord) {
    const detail = ripcordDetails.length > 0
      ? ripcordDetails.join("; ")
      : "no further detail disclosed";
    warnings.push(
      reserveDegradedWarning(
        "united-por-ripcord",
        `United Stables PoR reports a ripcord data-quality alarm: ${detail}`,
      ),
    );
  }

  return {
    slices: [{
      sourceKey: "united-por:total-reserve",
      name: slice.name,
      pct: 100,
      risk: slice.risk,
      ...(slice.coinId ? { coinId: slice.coinId } : {}),
      ...(slice.depType ? { depType: slice.depType } : {}),
    }],
    metadata: {
      ...freshness,
      ...(collateralizationRatio != null ? { collateralizationRatio } : {}),
      totalReserveUsd,
      supplyUsd,
      details: {
        ...freshness.details,
        accountName: payload.accountName,
        ripcord: payload.ripcord,
        ...(ripcordDetails.length > 0 ? { ripcordDetails } : {}),
      },
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function fetchUnitedPorReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const input = requireJsonInput(config.inputs.primary, "united-por");
  const params = parseLiveReserveAdapterParams("united-por", config.params);
  const parsed = UnitedPorPayloadSchema.safeParse(
    await fetchJsonWithRetry<unknown>(input.url, signal, 12_000, ctx),
  );
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`united-por payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`);
  }
  return adaptUnitedPorPayload(parsed.data, params.slice);
}
