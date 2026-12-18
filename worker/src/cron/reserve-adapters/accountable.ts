import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { isRecord } from "@shared/lib/type-guards";
import { AccountableDashboardResponseSchema, type AccountableDashboardResponse, type AccountableParams } from "./accountable-types";
import { adaptBrixDashboard, BRIX_PROFILE } from "./accountable-native";
import { APYX_SOURCE_PROFILE } from "./accountable-reconcile";
import { adaptUsdDashboard } from "./accountable-usd";
import { fetchJsonAdapterInput } from "./helpers";
import { buildBrowserHeaders } from "./request";
import type { AdapterContext, AdapterResult } from "./types";

/** The Unitas dashboard API answers its own dashboard origin; non-browser egress can get a non-ok envelope. */
const UNITAS_XGLD_REQUEST_PROFILE = {
  coinId: "xgld-unitas",
  requestOrigin: "https://accountable.unitas.so",
  requestReferer: "https://accountable.unitas.so/",
} as const;

export function adaptAccountableDashboard(
  payload: AccountableDashboardResponse | null,
  params: AccountableParams,
  coinId?: string,
  responseContext = "",
): AdapterResult {
  const invalidEnvelope = (reason: string) => new Error(`Accountable dashboard returned an invalid response: ${reason}${responseContext}`);
  if (!isRecord(payload)) throw invalidEnvelope("expected a JSON object");
  if (payload.res !== "ok") {
    const status = payload.res;
    // Name short status words (err, error, fail, forbidden); never echo arbitrary upstream text.
    const statusToken = typeof status === "string" && /^[a-z]{1,16}$/.test(status) ? status : null;
    throw invalidEnvelope(status === undefined ? "missing res status" :
      `non-ok res status (${statusToken ?? (status === null ? "null" : typeof status)})`);
  }
  if (!isRecord(payload.data)) throw invalidEnvelope("missing or non-object data field");
  if (!isRecord(payload.data.reserves)) throw invalidEnvelope("missing or non-object data.reserves field");

  // Legacy USD dashboards omit currency. Never pass a declared foreign book through USD accounting.
  const native = coinId === BRIX_PROFILE.coinId;
  const expected = native ? BRIX_PROFILE.basis.reserveUnit.unit : "USD";
  const { reserves } = payload.data;
  const currencies = [
    payload.currency, payload.data.currency, reserves.currency,
    isRecord(reserves.total_reserves) ? reserves.total_reserves.currency : undefined,
    isRecord(reserves.total_supply) ? reserves.total_supply.currency : undefined,
  ];
  if (currencies.some((unit) => unit !== undefined && unit !== expected)) {
    throw invalidEnvelope("unreviewed or inconsistent currency");
  }
  return native
    ? adaptBrixDashboard(payload.data, params)
    : adaptUsdDashboard(payload.data, reserves, params, coinId);
}

export async function fetchAccountableReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const params = parseLiveReserveAdapterParams("accountable", config.params);
  let responseContext = "";
  const rawPayload = await fetchJsonAdapterInput<unknown>(
    config,
    "accountable",
    signal,
    12_000,
    ctx,
    coin.id === APYX_SOURCE_PROFILE.coinId
      ? { headers: buildBrowserHeaders(APYX_SOURCE_PROFILE.requestOrigin, APYX_SOURCE_PROFILE.requestReferer) }
      : coin.id === UNITAS_XGLD_REQUEST_PROFILE.coinId
        ? {
            headers: buildBrowserHeaders(UNITAS_XGLD_REQUEST_PROFILE.requestOrigin, UNITAS_XGLD_REQUEST_PROFILE.requestReferer),
            onResponse: (response) => {
              const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
              const kind = mediaType === "text/html" ? "HTML" :
                mediaType === "application/json" || mediaType?.endsWith("+json") ? "JSON" :
                  mediaType ? "other content type" : "no content type";
              responseContext = ` (HTTP ${response.status}, ${kind})`;
            },
          }
        : undefined,
  ).catch((error: unknown) => {
    if (responseContext && error instanceof Error) {
      if (error.message.startsWith("JSON parse failed")) {
        throw new Error(`Accountable dashboard JSON parse failed${responseContext}`);
      }
      if (/^HTTP [45]\d{2} for /.test(error.message)) {
        throw new Error(`Accountable dashboard request failed${responseContext}`);
      }
    }
    throw error;
  });
  // A JSON `null` body still reaches the adapter so its own envelope diagnostics name it.
  const parsed = AccountableDashboardResponseSchema.nullable().safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`Accountable dashboard returned an invalid response: failed schema validation (${parsed.error.issues[0]?.message})${responseContext}`);
  }
  return adaptAccountableDashboard(parsed.data, params, coin.id, responseContext);
}
