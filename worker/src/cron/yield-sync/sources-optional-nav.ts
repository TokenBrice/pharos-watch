import { z } from "zod";
import { DAY_SECONDS, unixNowSec } from "@shared/lib/time-constants";
import { getUsycNavFreshness, OPTIONAL_YIELD_SOURCES, USYC_NAV_FUTURE_SKEW_SEC } from "@shared/lib/yield-source-cadence";
import { USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry, fetchTextWithRetry } from "../../lib/fetch-retry";
import { JPMORGAN_JLTXX_PUBLISHER_URL, parseJpmorganNav } from "../reserve-adapters/jpmorgan-nav";
import { computeApyFromRate, isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { getFiniteNumber, OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS } from "./sources-rpc";
import type { ResolvedYield } from "./types";

export async function fetchJpmorganJltxxSource(
  { sourceKey, yieldSource, yieldType }: Required<Pick<ResolvedYield, "sourceKey" | "yieldSource" | "yieldType">>,
  signal?: AbortSignal,
): Promise<ResolvedYield | null> {
  const result = await fetchTextWithRetry(JPMORGAN_JLTXX_PUBLISHER_URL, {
    signal, redirect: "manual", headers: { "User-Agent": USER_AGENT },
  }, 0, { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS, maxResponseBytes: 128 * 1024 });
  if (!result?.response.ok) return null;

  // The reserve parser validates Token Class 4397, NAV, assets and the dealing
  // date. Let its failure reach the timed optional-source boundary.
  const { metadata } = parseJpmorganNav(result.body, unixNowSec());
  const nav = metadata?.navPerToken;
  const sourceObservedAt = metadata?.sourceTimestamp;
  if (typeof nav !== "number" || typeof sourceObservedAt !== "number") return null;
  const rows = result.body.split(/\r?\n/).filter((line) => line.startsWith("- **Daily Distribution Rate"));
  if (rows.length !== 1) return null;
  const distribution = /^- \*\*Daily Distribution Rate As of (\d{2})\/(\d{2})\/(\d{4})\*\*: (0\.\d{1,9})$/.exec(rows[0]);
  if (!distribution) return null;
  const [, month, day, year, amount] = distribution;
  if (`${year}-${month}-${day}` !== metadata?.details?.dealingDate) return null;

  // Reinvest the per-share cash distribution at transaction NAV each day.
  // The rounded daily yield and standardized 7 Day SEC Yield are not inputs.
  const apy = 100 * Math.expm1(365 * Math.log1p(Number(amount) / nav));
  if (!isDeterministicApyWithinSanityBounds(apy)) return null;
  return {
    sourceKey, yieldSource, yieldType, currentApy: apy, apyBase: apy, apyReward: null,
    sourcePool: null, sourceTvlUsd: null, dataSource: "protocol-api", exchangeRate: null,
    sourceObservedAt, comparisonAnchorObservedAt: null,
  };
}

function annualizeNavReturn(rateNow: number, ratePrev: number, days: number) {
  const apy = computeApyFromRate(rateNow, ratePrev, days);
  // Preserve the admitted providers' -100% result when positive NAV division underflows.
  return typeof apy !== "number" && Number.isFinite(days) && days > 0 && rateNow / ratePrev === 0
    ? -100 : apy;
}

const HashnotePriceReportSchema = z.object({
  price: z.string(),
  timestamp: z.string(),
});
const HashnotePriceReportsSchema = z.object({
  data: z.array(z.unknown()).nullable().optional(),
});

const RePriceObservationSchema = z.object({
  apy: z.number().nullable().optional(),
  date: z.string().nullable().optional(),
  price: z.number().nullable().optional(),
});
const RePriceResponseSchema = z.object({
  success: z.boolean().nullable().optional(),
  data: z.object({ reUSD: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
});

const HASHNOTE_PRICE_REPORTS_URL = "https://usyc.hashnote.com/api/price-reports";
const HASHNOTE_TARGET_LOOKBACK_SEC = 7 * DAY_SECONDS;
const HASHNOTE_MIN_LOOKBACK_SEC = 5 * DAY_SECONDS;
const RE_REUSD_PRICE_URL = "https://api.re.xyz/price";
const RE_REUSD_CONTRACT = "0x5086bf358635B81D8C47C66d1C8b9E567Db70c72";
const RE_REUSD_MAX_FRESHNESS_SEC = 3 * DAY_SECONDS;
const RE_REUSD_MIN_APY_PERCENT = -100;
const RE_REUSD_MAX_APY_PERCENT = 500;

export async function fetchHashnoteUsycSource(signal?: AbortSignal): Promise<ResolvedYield | null> {
  const result = await fetchJsonWithRetry<unknown>(
    HASHNOTE_PRICE_REPORTS_URL,
    {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal,
    },
    0,
    { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
  );
  if (!result?.response.ok) return null;

  const payload = HashnotePriceReportsSchema.safeParse(result.body);
  if (!payload.success) return null;
  const rawReports = payload.data.data;
  if (!Array.isArray(rawReports) || rawReports.length < 2) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const sortedReports = rawReports
    .flatMap((entry) => {
      const parsed = HashnotePriceReportSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    .map((report) => ({
      ...report,
      parsedTimestamp: Number(report.timestamp),
    }))
    .filter((report) => Number.isFinite(report.parsedTimestamp)
      && report.parsedTimestamp > 0
      && report.parsedTimestamp <= nowSec + USYC_NAV_FUTURE_SKEW_SEC)
    .sort((a, b) => b.parsedTimestamp - a.parsedTimestamp);
  if (sortedReports.length < 2) return null;

  const latest = sortedReports[0];
  const latestPrice = parseFloat(latest.price);
  const latestTimeSec = latest.parsedTimestamp;
  if (!Number.isFinite(latestPrice) || latestPrice <= 0) return null;
  const freshness = getUsycNavFreshness(latestTimeSec, nowSec);
  if (freshness !== "fresh" && freshness !== "aging") return null;

  const targetAnchorSec = latestTimeSec - HASHNOTE_TARGET_LOOKBACK_SEC;
  let anchor = sortedReports[sortedReports.length - 1];
  for (const report of sortedReports) {
    if (report.parsedTimestamp <= targetAnchorSec) {
      anchor = report;
      break;
    }
  }
  const anchorPrice = parseFloat(anchor.price);
  const anchorTimeSec = anchor.parsedTimestamp;
  if (!Number.isFinite(anchorPrice) || anchorPrice <= 0) return null;

  const lookbackSec = latestTimeSec - anchorTimeSec;
  if (lookbackSec < HASHNOTE_MIN_LOOKBACK_SEC) return null;
  const daysDelta = lookbackSec / DAY_SECONDS;

  const apy = annualizeNavReturn(latestPrice, anchorPrice, daysDelta);
  // B12 — the NAV-oracle annualization is unbounded on a short anchor window; the
  // shared deterministic envelope keeps an absurd print out of PYS.
  if (typeof apy !== "number" || !isDeterministicApyWithinSanityBounds(apy)) return null;

  return {
    currentApy: apy, apyBase: apy, apyReward: null,
    sourcePool: null, sourceTvlUsd: null, dataSource: "protocol-api",
    exchangeRate: null, sourceKey: OPTIONAL_YIELD_SOURCES.hashnote.sourceKey,
    yieldSource: OPTIONAL_YIELD_SOURCES.hashnote.yieldSource, yieldType: OPTIONAL_YIELD_SOURCES.hashnote.yieldType,
    sourceObservedAt: latestTimeSec,
    comparisonAnchorObservedAt: anchorTimeSec,
  };
}

export async function fetchReProtocolReusdSource(signal?: AbortSignal): Promise<ResolvedYield | null> {
  const result = await fetchJsonWithRetry<unknown>(
    RE_REUSD_PRICE_URL,
    {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal,
    },
    0,
    { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
  );
  if (!result?.response.ok) return null;
  const payload = RePriceResponseSchema.safeParse(result.body);
  if (!payload.success || payload.data.success !== true) return null;

  const rawObservations = payload.data.data?.reUSD;
  if (!Array.isArray(rawObservations) || rawObservations.length === 0) return null;

  const parsed = rawObservations
    .flatMap((entry) => {
      const obs = RePriceObservationSchema.safeParse(entry);
      return obs.success ? [obs.data] : [];
    })
    .map((observation) => {
      const observedAt = typeof observation.date === "string"
        ? Date.parse(`${observation.date}T00:00:00Z`) / 1000
        : Number.NaN;
      return {
        apy: getFiniteNumber(observation.apy),
        observedAt,
        price: getFiniteNumber(observation.price),
      };
    })
    .filter((observation) =>
      observation.apy != null &&
      observation.apy >= RE_REUSD_MIN_APY_PERCENT &&
      observation.apy <= RE_REUSD_MAX_APY_PERCENT &&
      Number.isFinite(observation.observedAt) &&
      observation.price != null &&
      observation.price > 0,
    )
    .sort((a, b) => b.observedAt - a.observedAt);
  const latest = parsed[0];
  if (!latest || latest.apy == null || latest.price == null) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (latest.observedAt > nowSec || nowSec - latest.observedAt > RE_REUSD_MAX_FRESHNESS_SEC) {
    return null;
  }

  return {
    currentApy: latest.apy,
    apyBase: latest.apy,
    apyReward: null,
    sourcePool: RE_REUSD_CONTRACT,
    sourceTvlUsd: null,
    dataSource: "protocol-api",
    exchangeRate: latest.price,
    sourceKey: OPTIONAL_YIELD_SOURCES.re.sourceKey,
    yieldSource: OPTIONAL_YIELD_SOURCES.re.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.re.yieldType,
    sourceObservedAt: latest.observedAt,
    comparisonAnchorObservedAt: null,
  };
}
