import { z } from "zod";
import { readRecord } from "@shared/lib/type-guards";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { getExpiredReviewedCompositionAgeSec } from "@shared/lib/live-reserve-freshness";
import { LAGGED_QUARTERLY_ATTESTATION_VALIDATION } from "@shared/types/live-reserve-adapter-policy";
import type { AdapterContext, AdapterResult } from "./types";
import {
  calculateRawPercentageSumDeviation,
  fetchJsonAdapterInput,
  parseFiniteNumber,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
  assertFiniteNonNegativeReserveRows,
  verifiedFreshnessMetadata,
} from "./helpers";

const ADAPTER_NAME = "tether-transparency";

interface TetherBlockChainEntry {
  name?: unknown;
  totalAuthorized?: unknown;
  notIssued?: unknown;
  quarantined?: unknown;
}

interface TetherDataFormattedEntry {
  id?: unknown;
  iso?: unknown;
  total_assets?: unknown;
  total_liabilities?: unknown;
  shareholder_eq?: unknown;
  blockChains?: unknown;
}

export interface TetherTransparencyResponse {
  data_formatted?: TetherDataFormattedEntry[];
}

// Entry fields stay `unknown`: the adapter parses each with its own fail-closed
// label (parseAmount, timestamp reader), so the schema only asserts the envelope
// is an object of entry objects instead of casting it.
const TetherTransparencyResponseSchema: z.ZodType<TetherTransparencyResponse> = z.object({
  data_formatted: z.array(z.object({
    id: z.unknown().optional(),
    iso: z.unknown().optional(),
    total_assets: z.unknown().optional(),
    total_liabilities: z.unknown().optional(),
    shareholder_eq: z.unknown().optional(),
    blockChains: z.unknown().optional(),
  })).optional(),
});

type ChainAmountReason = "missing" | "malformed" | "negative";

interface TetherChainDetail {
  name: string | null;
  nameReason: "missing" | "malformed" | null;
  totalAuthorized: number | null;
  totalAuthorizedReason: ChainAmountReason | null;
  notIssued: number | null;
  notIssuedReason: ChainAmountReason | null;
  issued: number | null;
  issuedReason: "authorization-unavailable" | "not-issued-unavailable" | "not-issued-exceeds-authorized" | null;
  quarantined: number | null;
  quarantinedReason: ChainAmountReason | null;
}

function parseAmount(value: unknown): number {
  try {
    return parseFiniteNumber(value, { label: "tether amount" });
  } catch {
    return Number.NaN;
  }
}

function findEntry(
  entries: TetherDataFormattedEntry[],
  currencyIso: string,
): TetherDataFormattedEntry | undefined {
  return entries.find((entry) => typeof entry.iso === "string" && entry.iso.trim().toLowerCase() === currencyIso);
}

function parseChainAmount(value: unknown): { value: number | null; reason: ChainAmountReason | null } {
  if (value == null) return { value: null, reason: "missing" };
  const amount = parseAmount(value);
  if (!Number.isFinite(amount)) return { value: null, reason: "malformed" };
  if (amount < 0) return { value: null, reason: "negative" };
  return { value: amount, reason: null };
}

function buildChainDetails(blockChains: unknown): {
  chains: TetherChainDetail[] | null;
  chainsReason: "missing" | "malformed" | null;
} {
  if (!Array.isArray(blockChains)) {
    return { chains: null, chainsReason: blockChains == null ? "missing" : "malformed" };
  }

  const chains: TetherChainDetail[] = [];
  for (const raw of blockChains as unknown[]) {
    const row: TetherBlockChainEntry = readRecord(raw) ?? {};
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const totalAuthorized = parseChainAmount(row.totalAuthorized);
    const notIssued = parseChainAmount(row.notIssued);
    const quarantined = parseChainAmount(row.quarantined);
    const issuedReason = totalAuthorized.value == null
      ? "authorization-unavailable"
      : notIssued.value == null
        ? "not-issued-unavailable"
        : notIssued.value > totalAuthorized.value
          ? "not-issued-exceeds-authorized"
          : null;

    chains.push({
      name: name || null,
      nameReason: name ? null : row.name == null ? "missing" : "malformed",
      totalAuthorized: totalAuthorized.value,
      totalAuthorizedReason: totalAuthorized.reason,
      notIssued: notIssued.value,
      notIssuedReason: notIssued.reason,
      issued: issuedReason == null ? totalAuthorized.value! - notIssued.value! : null,
      issuedReason,
      quarantined: quarantined.value,
      quarantinedReason: quarantined.reason,
    });
  }

  return { chains, chainsReason: null };
}

export type TetherTransparencyParams = LiveReserveAdapterParamsByKey["tether-transparency"];

export function adaptTetherTransparency(
  payload: TetherTransparencyResponse,
  paramsInput: Record<string, unknown> | undefined,
  now = Math.floor(Date.now() / 1000),
): AdapterResult {
  // Validate direct calls as well as the fetch path before any favorable
  // composition claim. USDT never falls back to rounded percentage params.
  const params = parseLiveReserveAdapterParams(ADAPTER_NAME, paramsInput);
  const entries = payload.data_formatted;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${ADAPTER_NAME} payload is missing data_formatted entries`);
  }

  const entry = findEntry(entries, params.currencyIso);
  if (!entry) {
    throw new Error(`${ADAPTER_NAME} payload has no data_formatted entry for currencyIso "${params.currencyIso}"`);
  }

  const totalAssets = parseAmount(entry.total_assets);
  const totalLiabilities = parseAmount(entry.total_liabilities);
  if (!(totalAssets > 0) || !(totalLiabilities > 0)) {
    throw new Error(`${ADAPTER_NAME} entry "${params.currencyIso}" has invalid total_assets/total_liabilities`);
  }

  const sourceTimestamp = parseTimestampLikeToUnixSeconds(entry.id);
  if (sourceTimestamp == null) {
    throw new Error(`${ADAPTER_NAME} entry "${params.currencyIso}" has an unreadable id timestamp`);
  }

  const chainDetails = buildChainDetails(entry.blockChains);

  const warnings: LiveReserveWarning[] = [];
  // Tether ships identical total_assets/total_liabilities strings for some
  // entries (xaut today), so their quotient is an identity, not a measured
  // reserve ratio. Withhold it rather than publishing 1.0 as coverage.
  const selfReferentialRatio = totalAssets === totalLiabilities;
  if (selfReferentialRatio && params.currencyIso !== "mxnt") {
    warnings.push(
      reserveInfoWarning(
        "tether-self-referential-ratio",
        `Tether reports identical total_assets and total_liabilities for ${params.currencyIso.toUpperCase()}; its collateralization ratio is an identity, not a reserve measurement`,
      ),
    );
  }
  const quarantinedChains = chainDetails.chains?.filter((chain) => chain.quarantined != null && chain.quarantined > 0) ?? [];
  if (quarantinedChains.length > 0) {
    warnings.push(
      reserveInfoWarning(
        "quarantined-balance",
        `Tether reports a nonzero quarantined ${params.currencyIso.toUpperCase()} balance on ${quarantinedChains.map((chain) => chain.name ?? "unknown chain").join(", ")}`,
      ),
    );
  }
  // USDT's transparency.json total_assets/total_liabilities track daily net
  // circulation plus a live reserve residual, not the report-dated balance
  // sheet in the reviewed BDO packet. Publishing them as totals would restate
  // an unattested daily snapshot under the signed-report labels.
  const withholdsReportDatedBalanceSheet = params.currencyIso === "usdt";
  if (withholdsReportDatedBalanceSheet) {
    warnings.push(
      reserveInfoWarning(
        "tether-live-balance-not-reported-balance-sheet",
        `Tether's live ${params.currencyIso.toUpperCase()} totals combine daily net circulation with a live reserve residual; they do not reproduce the report-dated issuer balance sheet, so coverage totals are withheld in favour of the reviewed BDO packet`,
      ),
    );
  }
  // The daily chain feed never renews the quarterly reviewed mix. Past the
  // lagged-quarterly budget the dated mix is retained (empty slices are
  // invalid) but degrades the snapshot, so it is neither scored nor published
  // as the current composition (store-views withholds it on the same rule).
  if (params.currencyIso === "usdt") {
    const expiredAgeSec = getExpiredReviewedCompositionAgeSec({
      compositionSource: "reviewed-report-dollars",
      compositionAsOf: params.reviewedComposition.asOf,
    }, now);
    if (expiredAgeSec != null) {
      warnings.push(
        reserveDegradedWarning(
          "stale-source-data",
          `Reviewed USDT reserve composition as of ${params.reviewedComposition.asOf} is ${expiredAgeSec}s old ` +
            `(max ${LAGGED_QUARTERLY_ATTESTATION_VALIDATION.maxSourceAgeSec}s); renew reviewedComposition from the latest BDO report`,
        ),
      );
    }
  }
  // Canonical keyed order makes emission independent of report-row ordering.
  const slices = params.currencyIso === "usdt"
    ? params.reviewedComposition.rows.map(({ dollars, ...slice }) => ({
        ...slice,
        pct: dollars * 100 / params.reviewedComposition.totalAssetsUsd,
      })).sort((left, right) => left.sourceKey < right.sourceKey ? -1 : left.sourceKey > right.sourceKey ? 1 : 0)
    : params.slices;
  assertFiniteNonNegativeReserveRows(slices, (slice) => slice.pct, `${ADAPTER_NAME} configured reserve composition`);
  const compositionTotal = slices.reduce((sum, slice) => sum + slice.pct, 0);
  if (compositionTotal <= 0 || Math.abs(compositionTotal - 100) > 1.5) {
    throw new Error(`${ADAPTER_NAME} configured reserve composition must sum to 100% ± 1.5%`);
  }

  return {
    // Keep positive sub-display-precision categories without allocating a rounding residual.
    slices: slices.filter((slice) => slice.pct > 0),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      diag: { rawSumDeviation: calculateRawPercentageSumDeviation(slices.map((slice) => slice.pct)) },
      ...verifiedFreshnessMetadata(sourceTimestamp),
      ...(params.currencyIso !== "mxnt" && !selfReferentialRatio && !withholdsReportDatedBalanceSheet
        ? { collateralizationRatio: totalAssets / totalLiabilities }
        : {}),
      ...(params.currencyIso !== "mxnt" && (selfReferentialRatio || withholdsReportDatedBalanceSheet)
        ? { ratioUnavailableReason: "not-comparable" as const }
        : {}),
      details: {
        ...chainDetails,
        ...(params.currencyIso === "usdt"
          ? {
              compositionSource: "reviewed-report-dollars",
              compositionAsOf: params.reviewedComposition.asOf,
              compositionSourceUrl: params.reviewedComposition.sourceUrl,
              compositionTotalAssetsUsd: params.reviewedComposition.totalAssetsUsd,
              compositionRows: params.reviewedComposition.rows.map(({ sourceKey, dollars }) => ({ sourceKey, dollars })),
            }
          : {
              compositionSource: "reviewed-config",
              ...(params.compositionAsOf ? { compositionAsOf: params.compositionAsOf } : {}),
            }),
      },
    },
  };
}

export async function fetchTetherTransparencyReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const parsed = TetherTransparencyResponseSchema.safeParse(
    await fetchJsonAdapterInput<unknown>(config, ADAPTER_NAME, signal, 12_000, ctx),
  );
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${ADAPTER_NAME} payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`);
  }
  return adaptTetherTransparency(parsed.data, config.params, ctx?.nowSec);
}
