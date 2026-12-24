import { z } from "zod";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReservesConfig, LiveReserveWarning } from "@shared/types/live-reserves";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import { toErrorMessage } from "@shared/lib/error-utils";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import {
  buildCoverageShortfallWarnings,
  buildRedemptionSnapshotMetadata,
  buildUnknownExposureWarning,
  decimalNumberFromBigInt,
  fetchJsonWithRetry,
  normalizeSlices,
  parseBoundedDecimals,
  requireJsonInput,
  reserveDegradedWarning,
  reserveFatalWarning,
  unverifiedFreshnessMetadata,
  verifiedFreshnessMetadata,
} from "./helpers";

const ADAPTER_KEY = "jupusd";

const JupUsdBookSchema = z.object({
  totalSupply: z.string(),
  decimals: z.literal(6).optional(),
  holdings: z.array(z.object({
    name: z.string().trim().min(1).optional(),
    mint: z.string().min(1).optional(),
    address: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    amount: z.string().optional(),
    decimals: z.number().nullish(),
  })),
});

type JupUsdDataPayload = Partial<z.output<typeof JupUsdBookSchema>>;

const JupUsdOraclePayloadSchema = z.object({
  ripcord: z.boolean(),
  ripcordDetails: z.string().optional(),
});

type JupUsdOraclePayload = z.output<typeof JupUsdOraclePayloadSchema>;

// `/api/snapshots` lists dated (epoch-ms) copies of the `/api/data` book.
const JupUsdSnapshotsPayloadSchema = z.object({
  snapshots: z.array(JupUsdBookSchema.extend({ timestamp: z.number().int() })).min(1),
});

/** A dated snapshot may date `/api/data` only while both books agree within this share. */
const JUPUSD_SNAPSHOT_PARITY_TOLERANCE = 0.005;

type JupUsdFreshness = { sourceTimestamp: number } | { reason: string };

type JupUsdParams = LiveReserveAdapterParamsByKey["jupusd"];

interface JupUsdHoldingValue {
  name: string;
  value: number;
  risk: ReserveSlice["risk"];
  unknown?: boolean;
  coinId?: string;
  depType?: ReserveSlice["depType"];
}

const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const HOLDING_META: Record<string, Pick<JupUsdHoldingValue, "risk" | "coinId" | "depType">> = {
  USDC: { risk: "low", coinId: "usdc-circle", depType: "collateral" },
  USDtb: { risk: "low", coinId: "usdtb-ethena", depType: "collateral" },
};

interface JupUsdFetchBudget {
  perAttemptTimeoutMs: number;
  totalTimeoutMs: number;
}

// Per-fetch budgets keep both internal fetches inside the orchestrator's
// 20s per-attempt wall so a slow endpoint surfaces a labeled per-fetch error
// instead of a bare "adapter-timeout".
const JUPUSD_DATA_BUDGET: JupUsdFetchBudget = { perAttemptTimeoutMs: 8_000, totalTimeoutMs: 16_000 };
const JUPUSD_ORACLE_BUDGET: JupUsdFetchBudget = { perAttemptTimeoutMs: 4_000, totalTimeoutMs: 8_000 };
const JUPUSD_SNAPSHOTS_BUDGET: JupUsdFetchBudget = { perAttemptTimeoutMs: 6_000, totalTimeoutMs: 10_000 };

async function fetchJupUsdJson<T>(
  label: string,
  url: string,
  signal: AbortSignal,
  budget: JupUsdFetchBudget,
  ctx?: AdapterContext,
): Promise<T> {
  const deadline = AbortSignal.timeout(budget.totalTimeoutMs);
  try {
    return await fetchJsonWithRetry<T>(
      url,
      AbortSignal.any([signal, deadline]),
      budget.perAttemptTimeoutMs,
      ctx,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    if (deadline.aborted) {
      throw new Error(`jupusd ${label} fetch timed out after ${budget.totalTimeoutMs}ms: ${url}`);
    }
    const detail = toErrorMessage(error);
    throw new Error(`jupusd ${label} fetch failed: ${detail}`);
  }
}

function parseAmount(amount: string | undefined, decimals: number | null | undefined): number | null {
  if (typeof amount !== "string" || !/^\d+$/.test(amount)) return null;
  const precision = parseBoundedDecimals(decimals);
  if (precision == null) return null;
  const parsed = decimalNumberFromBigInt(BigInt(amount), precision);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function holdingsByIdentity(book: JupUsdDataPayload): Map<string, number> | null {
  if (!book.holdings?.length) return null;
  const totals = new Map<string, number>();
  for (const { name, mint, address, type, decimals, amount } of book.holdings) {
    const value = parseAmount(amount, decimals);
    if (!name || value == null) return null;
    const key = JSON.stringify([name, mint, address, type, decimals]);
    const total = (totals.get(key) ?? 0) + value;
    if (!Number.isFinite(total)) return null;
    totals.set(key, total);
  }
  return totals;
}

function holdingsMatch(snapshot: JupUsdDataPayload, live: JupUsdDataPayload): boolean {
  const dated = holdingsByIdentity(snapshot);
  const current = holdingsByIdentity(live);
  if (!dated || !current || dated.size !== current.size) return false;
  for (const [key, amount] of current) {
    const previous = dated.get(key);
    if (previous == null || (amount === 0 ? previous !== 0 : !withinParity(previous, amount))) return false;
  }
  return true;
}

function withinParity(snapshot: number | null, live: number | null): boolean {
  return snapshot != null && live != null && live > 0
    && Math.abs(snapshot - live) <= live * JUPUSD_SNAPSHOT_PARITY_TOLERANCE;
}

/**
 * `/api/data` carries no clock. Its book inherits the newest snapshot's clock
 * only when that clock is a sane, in-budget epoch-ms instant and the snapshot's
 * supply and holdings match the live book; anything else stays undated.
 */
function resolveJupUsdSnapshotFreshness(
  payload: unknown,
  data: JupUsdDataPayload,
  nowSec: number,
): JupUsdFreshness {
  const parsed = JupUsdSnapshotsPayloadSchema.safeParse(payload);
  if (!parsed.success) return { reason: "JupUSD snapshots payload is empty or malformed" };
  const latest = parsed.data.snapshots.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
  // Epoch-ms only: a seconds-scale value is a unit error, not a 1970 clock.
  if (latest.timestamp < 1_000_000_000_000) return { reason: "JupUSD snapshot timestamp is not epoch milliseconds" };
  const sourceTimestamp = Math.floor(latest.timestamp / 1000);
  if (sourceTimestamp - nowSec > MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    return { reason: `JupUSD latest snapshot timestamp ${sourceTimestamp} is in the future` };
  }
  if (nowSec - sourceTimestamp > DASHBOARD_SOURCE_MAX_AGE_SEC) {
    return { reason: `JupUSD latest snapshot is ${nowSec - sourceTimestamp}s old (max ${DASHBOARD_SOURCE_MAX_AGE_SEC}s)` };
  }
  if (
    !withinParity(parseAmount(latest.totalSupply, 6), parseAmount(data.totalSupply, 6))
    || !holdingsMatch(latest, data)
  ) {
    return { reason: `JupUSD latest snapshot diverges from /api/data in holding identity, scale or amounts (tolerance ${JUPUSD_SNAPSHOT_PARITY_TOLERANCE * 100}%)` };
  }
  return { sourceTimestamp };
}

function resolveHoldingMeta(name: string): Pick<JupUsdHoldingValue, "risk" | "coinId" | "depType" | "unknown"> {
  return HOLDING_META[name] ?? { risk: "high", unknown: true };
}

/**
 * Redemption pays out of the USDC the JupUSD program itself holds. The custodian
 * rows refill that vault later, so they are backing and not immediate capacity.
 * No program row means the capacity was not observed, which is not zero.
 */
function readProgramUsdc(payload: JupUsdDataPayload): number | null {
  const amounts = (payload.holdings ?? [])
    .filter((holding) => holding.type === "program" && holding.mint === SOLANA_USDC_MINT)
    .map((holding) => parseAmount(holding.amount, holding.decimals));
  return amounts.length > 0 && amounts.every((amount) => amount != null)
    ? amounts.reduce<number>((sum, amount) => sum + amount, 0)
    : null;
}

export function adaptJupUsdData(
  payload: JupUsdDataPayload,
  options: {
    oracle?: JupUsdOraclePayload | null;
    oracleUrl?: string;
    extraWarnings?: readonly LiveReserveWarning[];
    freshness?: JupUsdFreshness;
  } = {},
): AdapterResult {
  const values = new Map<string, JupUsdHoldingValue>();
  const unknownHoldingNames = new Set<string>();
  const warnings: LiveReserveWarning[] = [];
  let unknownValue = 0;
  const unavailableHoldingNames: string[] = Array.isArray(payload.holdings) ? [] : ["holdings"];
  for (const [holdingIndex, holding] of (Array.isArray(payload.holdings) ? payload.holdings : []).entries()) {
    const name = typeof holding.name === "string" && holding.name.trim().length > 0
      ? holding.name.trim()
      : "Unmapped reserve holding";
    const value = parseAmount(holding.amount, holding.decimals);
    if (value == null) {
      unavailableHoldingNames.push(`${holdingIndex}:${name}`);
      continue;
    }
    if (value <= 0) continue;
    const current = values.get(name);
    const meta = resolveHoldingMeta(name);
    if (meta.unknown) {
      unknownHoldingNames.add(name);
      unknownValue += value;
    }
    values.set(name, {
      name: meta.unknown ? "Unmapped JupUSD reserve holdings" : name,
      value: (current?.value ?? 0) + value,
      risk: current?.risk ?? meta.risk,
      ...(meta.unknown ? { unknown: true } : {}),
      ...(current?.coinId ?? meta.coinId ? { coinId: current?.coinId ?? meta.coinId } : {}),
      ...(current?.depType ?? meta.depType ? { depType: current?.depType ?? meta.depType } : {}),
    });
  }

  if (unavailableHoldingNames.length > 0) {
    return {
      slices: [],
      warnings: [reserveFatalWarning("holdings-incomplete",
        `JupUSD holding amounts or scales unavailable: ${unavailableHoldingNames.join(", ")}`)],
      metadata: { details: {
        unavailableHoldingNames,
        measuredHoldingsUsd: [...values.values()].reduce((sum, entry) => sum + entry.value, 0),
        measuredHoldings: [...values.values()],
      } },
    };
  }
  const totalReserveUsd = [...values.values()].reduce((sum, entry) => sum + entry.value, 0);
  if (totalReserveUsd <= 0) {
    throw new Error("jupusd transparency payload returned zero reserve holdings");
  }

  const { oracle, oracleUrl } = options;
  const routeStatusReason = oracle?.ripcord
    ? (oracle.ripcordDetails || "JupUSD oracle reports ripcord mode")
    : oracleUrl && !oracle
      ? "JupUSD oracle route status could not be observed"
      : undefined;
  const totalSupply = parseAmount(payload.totalSupply, 6);
  if (totalSupply == null || totalSupply <= 0) {
    throw new Error("jupusd missing or invalid totalSupply");
  }
  // True assets ÷ liability: never clamped, so genuine overcollateralization
  // shows and a shortfall degrades per the undercollateralization policy.
  const collateralizationRatio = totalReserveUsd / totalSupply;
  const programUsdc = readProgramUsdc(payload);
  const capacityUsd = programUsdc != null && oracle?.ripcord ? 0 : programUsdc;
  const unknownExposurePct = (unknownValue / totalReserveUsd) * 100;
  if (unknownValue > 0) {
    const message = `JupUSD reserve feed included unmapped holding(s): ${Array.from(unknownHoldingNames).sort().join(", ")}`;
    warnings.push(buildUnknownExposureWarning({ adapterKey: "jupusd", code: "unknown-holding", message, unknownExposurePct }));
  }
  if (options.extraWarnings?.length) {
    warnings.push(...options.extraWarnings);
  }
  if (collateralizationRatio != null) {
    warnings.push(...buildCoverageShortfallWarnings({
      code: "reserve-undercollateralized",
      message: (pct) => `JupUSD reserve holdings cover ${pct}% of reported supply`,
      coverageRatio: collateralizationRatio,
      thresholdRatio: 1,
    }));
  }

  return {
    slices: normalizeSlices(
      [...values.values()].map((entry) => ({
        sourceKey: entry.unknown ? "jupusd:unknown" : `jupusd:${entry.name.toLowerCase()}`,
        name: entry.name,
        pct: (entry.value / totalReserveUsd) * 100,
        risk: entry.risk,
        ...(entry.coinId ? { coinId: entry.coinId } : {}),
        ...(entry.depType ? { depType: entry.depType } : {}),
      })),
    ),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      totalReserveUsd,
      collateralizationRatio,
      unknownExposurePct,
      supplyUsd: totalSupply,
      ...(unknownHoldingNames.size > 0 ? { unknownHoldingNames: Array.from(unknownHoldingNames).sort() } : {}),
      ...buildRedemptionSnapshotMetadata({
        ...(oracle != null
          ? {
              routeStatus: oracle.ripcord ? "paused" as const : "open" as const,
              routeStatusSource: "protocol-api" as const,
              routeObserved: true as const,
              ...(oracleUrl ? { sourceUrls: [oracleUrl] } : {}),
            }
          : {
              routeStatus: "unknown" as const,
              routeStatusSource: "static-config" as const,
            }),
        ...(routeStatusReason ? { routeStatusReason } : {}),
        holderEligibility: "whitelisted-primary",
        ...(capacityUsd != null
          ? {
              capacityUsd,
              capacityRatioOfSupply: capacityUsd / totalSupply,
              capacityKind: "live-direct-bounded" as const,
              outputAssetKeys: ["usdc-circle"],
              ...(options.freshness && "sourceTimestamp" in options.freshness
                ? { freshnessKind: "verified-source-timestamp" as const, sourceTimestamp: options.freshness.sourceTimestamp }
                : { freshnessKind: "unverified" as const }),
            }
          : {}),
      }),
      ...(options.freshness && "sourceTimestamp" in options.freshness
        ? {
            ...verifiedFreshnessMetadata(options.freshness.sourceTimestamp),
            details: { freshnessSource: "jupusd-snapshot-parity" },
          }
        : unverifiedFreshnessMetadata(
            "jupusd-transparency-api",
            options.freshness?.reason ?? "JupUSD holdings and supply have no verified source timestamp",
          )),
    },
  };
}

function readParams(config: LiveReservesConfig): JupUsdParams {
  return parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
}

export const fetchJupUsdReserves: AdapterFn = async (_coin, config, parentSignal, parentCtx) => {
  const input = requireJsonInput(config.inputs.primary, ADAPTER_KEY);
  const { oracleUrl, snapshotsUrl } = readParams(config);
  const extraWarnings: LiveReserveWarning[] = [];
  const siblings = new AbortController();
  const signal = AbortSignal.any([parentSignal, siblings.signal]);
  const ctx = { ...parentCtx, abortSignal: signal };
  const reads = [
    fetchJupUsdJson<unknown>("transparency data", input.url, signal, JUPUSD_DATA_BUDGET, ctx)
      .then((data) => JupUsdBookSchema.parse(data)),
    oracleUrl
      ? fetchJupUsdJson<unknown>(
          "oracle",
          oracleUrl,
          signal,
          JUPUSD_ORACLE_BUDGET,
          ctx,
        ).then((payload) => JupUsdOraclePayloadSchema.parse(payload)).catch((error) => {
          if (signal.aborted) throw error;
          extraWarnings.push(reserveDegradedWarning(
            "jupusd-oracle-unavailable",
            `JupUSD oracle route status could not be observed: ${toErrorMessage(error)}`,
          ));
          return null;
        })
      : Promise.resolve(null),
    snapshotsUrl
      ? fetchJupUsdJson<unknown>("snapshots", snapshotsUrl, signal, JUPUSD_SNAPSHOTS_BUDGET, ctx)
          .catch((error: unknown) => {
            if (signal.aborted) throw error;
            return new Error(toErrorMessage(error));
          })
      : Promise.resolve(new Error("JupUSD snapshotsUrl is not configured")),
  ] as const;
  const [payload, oracle, snapshots] = await Promise.all(reads).catch(async (error: unknown) => {
    siblings.abort(error);
    await Promise.allSettled(reads);
    throw parentSignal.aborted ? parentSignal.reason : error;
  });
  if (parentSignal.aborted) throw parentSignal.reason;
  const freshness: JupUsdFreshness = snapshots instanceof Error
    ? { reason: `JupUSD snapshots unavailable: ${snapshots.message}` }
    : resolveJupUsdSnapshotFreshness(snapshots, payload, ctx?.nowSec ?? Math.floor(Date.now() / 1000));
  return adaptJupUsdData(payload, { oracleUrl, oracle, extraWarnings, freshness });
};
