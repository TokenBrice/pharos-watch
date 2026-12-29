import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { z } from "zod";
import { DAY_SECONDS, unixNowSec } from "@shared/lib/time-constants";
import { getUsycNavFreshness, OPTIONAL_YIELD_SOURCES, USYC_NAV_FUTURE_SKEW_SEC } from "@shared/lib/yield-source-cadence";
import { USER_AGENT } from "../../lib/constants";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { JPMORGAN_JLTXX_PUBLISHER_URL, parseJpmorganNav } from "../reserve-adapters/jpmorgan-nav";
import { computeApyFromRate, isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { fetchProtocolJson, getFiniteNumber, OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS } from "./optional-source-runtime";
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
  if (typeof nav !== "number" || nav <= 0 || typeof sourceObservedAt !== "number") return null;
  const lines = result.body.split(/\r?\n/);
  const rows = lines.filter((line) => line.startsWith("- **Daily Distribution Rate"));
  const yieldRows = lines.filter((line) => line.startsWith("- **Daily Yield"));
  if (rows.length !== 1 || yieldRows.length !== 1) return null;
  const distribution = /^- \*\*Daily Distribution Rate As of (\d{2})\/(\d{2})\/(\d{4})\*\*: (0\.\d{1,9})$/.exec(rows[0]);
  const dailyYieldMatch = /^- \*\*Daily Yield As of (\d{2})\/(\d{2})\/(\d{4})\*\*: (\d{1,2}\.\d{2})%$/.exec(yieldRows[0]);
  if (!distribution || !dailyYieldMatch) return null;
  const [, month, day, year, amount] = distribution;
  const [, yMonth, yDay, yYear, dailyYieldText] = dailyYieldMatch;
  const dealingDate = metadata?.details?.dealingDate;
  if (`${year}-${month}-${day}` !== dealingDate || `${yYear}-${yMonth}-${yDay}` !== dealingDate) return null;

  // Money market funds declare multi-day accrual factors ahead of weekends and
  // market holidays (typically 3 days on Fridays, 4 on long weekends). Cross-check
  // against the fund's same-date Daily Yield to derive and verify integer accrual
  // days without a hardcoded holiday calendar, then compound the per-day factor.
  const amountNum = Number(amount);
  const dailyYieldPct = Number(dailyYieldText);
  const singleDayAnnualizedPct = (amountNum / nav) * 365 * 100;
  let accrualDays = 1;
  if (dailyYieldPct === 0) {
    if (singleDayAnnualizedPct > 0.005) return null;
  } else {
    accrualDays = Math.round(singleDayAnnualizedPct / dailyYieldPct);
    const tolerancePct = Math.max(0.05, dailyYieldPct * 0.005);
    if (accrualDays < 1 || accrualDays > 5 ||
        Math.abs(singleDayAnnualizedPct / accrualDays - dailyYieldPct) > tolerancePct) {
      return null;
    }
  }
  const apy = 100 * Math.expm1(365 * Math.log1p((amountNum / nav) / accrualDays));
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
  date: z.iso.date().nullable().optional(),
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
const RE_REUSD_LOOKBACK_SEC = 7 * DAY_SECONDS;
const RE_REUSD_MAX_LOOKBACK_SEC = 10 * DAY_SECONDS;

export async function fetchHashnoteUsycSource(signal?: AbortSignal): Promise<ResolvedYield | null> {
  const result = await fetchProtocolJson(HASHNOTE_PRICE_REPORTS_URL, signal);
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
  const latestPrice = parseStrictFiniteDecimal(latest.price);
  const latestTimeSec = latest.parsedTimestamp;
  if (latestPrice == null || latestPrice <= 0) return null;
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
  const anchorPrice = parseStrictFiniteDecimal(anchor.price);
  const anchorTimeSec = anchor.parsedTimestamp;
  if (anchorPrice == null || anchorPrice <= 0) return null;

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

/**
 * reUSD's 7-day return, compounded from Re's own daily NAV series. The row's
 * `apy` is not read: on 2026-12-24 it said 8.75% while its NAVs gave 7.97%.
 */
export async function fetchReProtocolReusdSource(signal?: AbortSignal): Promise<ResolvedYield | null> {
  const result = await fetchProtocolJson(RE_REUSD_PRICE_URL, signal);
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
        observedAt,
        price: getFiniteNumber(observation.price),
      };
    })
    .filter((observation) =>
      Number.isFinite(observation.observedAt) &&
      observation.price != null &&
      observation.price > 0,
    )
    .sort((a, b) => b.observedAt - a.observedAt);
  const latest = parsed[0];
  if (!latest || latest.price == null) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (latest.observedAt > nowSec || nowSec - latest.observedAt > RE_REUSD_MAX_FRESHNESS_SEC) {
    return null;
  }
  const anchor = parsed.find((observation) => observation.observedAt <= latest.observedAt - RE_REUSD_LOOKBACK_SEC);
  if (anchor?.price == null || latest.observedAt - anchor.observedAt > RE_REUSD_MAX_LOOKBACK_SEC) return null;
  const apy = annualizeNavReturn(latest.price, anchor.price, (latest.observedAt - anchor.observedAt) / DAY_SECONDS);
  if (typeof apy !== "number" || !isDeterministicApyWithinSanityBounds(apy)) return null;

  return {
    currentApy: apy,
    apyBase: apy,
    apyReward: null,
    sourcePool: RE_REUSD_CONTRACT,
    sourceTvlUsd: null,
    dataSource: "protocol-api",
    exchangeRate: latest.price,
    sourceKey: OPTIONAL_YIELD_SOURCES.re.sourceKey,
    yieldSource: OPTIONAL_YIELD_SOURCES.re.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.re.yieldType,
    sourceObservedAt: latest.observedAt,
    comparisonAnchorObservedAt: anchor.observedAt,
  };
}
