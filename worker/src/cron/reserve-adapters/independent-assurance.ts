import { decodedAnchorLabel, decodeUrlish } from "./html";
import {
  getIndependentAssuranceManifest,
  independentAssuranceSourceTimestamp,
  reconcileIndependentAssuranceManifest,
  type IndependentAssuranceManifest,
  type IndependentAssuranceProduct,
  type IndependentAssuranceReconciliation,
} from "@shared/lib/independent-assurance";
import { ASSURANCE_RECONCILIATION_TOLERANCES } from "@shared/lib/independent-assurance-tolerances";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { collectPdfAnchors, normalizeSlices } from "./helpers";
import { fetchBinaryResponseWithRetry, fetchTextResponseWithRetry } from "./request";
import type { AdapterContext, AdapterFn, AdapterResult } from "./types";
import type { HtmlAssuranceProfile, IndependentAssuranceProfile, NewerUnreviewedReport } from "./independent-assurance-types";
import { reserveDegradedWarning, reserveInfoWarning } from "./warnings";
import { sleepWithSignal } from "../../lib/abort";
import { NEWER_UNREVIEWED_REPORT_WARNING_CODE } from "../../lib/live-reserves/store-shared";
import { formatValidIsoDate, lastDayOfMonth, monthNumberFromLabel } from "./report-date";
import { AGORA_INDEPENDENT_ASSURANCE_PROFILE } from "./agora-independent-assurance-profile";
import { ANCHORAGE_ASSURANCE_PROFILES } from "./anchorage-independent-assurance-profile";
import { AUDD_INDEPENDENT_ASSURANCE_PROFILE } from "./audd-independent-assurance-profile";
import { CADD_INDEPENDENT_ASSURANCE_PROFILE } from "./cadd-independent-assurance-profile";
import { FDUSD_INDEPENDENT_ASSURANCE_PROFILE } from "./fdusd-independent-assurance-profile";
import { RLUSD_INDEPENDENT_ASSURANCE_PROFILE } from "./rlusd-independent-assurance-profile";
import { SBC_INDEPENDENT_ASSURANCE_PROFILE } from "./sbc-independent-assurance-profile";
import {
  assertReportEvidence, isPdfHref, MAX_REPORT_INDEX_BYTES, REPORT_INDEX_TIMEOUT_MS, reportEvidenceMode,
} from "./independent-assurance-index";

const MAX_PDF_BYTES = 4 * 1024 * 1024;
const AUDX_MAX_RETRY_WAIT_MS = 3_000;
const PDF_MAGIC = "%PDF-";

const formatDate = (year: number, month: number, day: number): string | null =>
  formatValidIsoDate(year, month, day, 2000);
function audxReportDate(href: string, text: string): string | null {
  const value = decodedAnchorLabel(href, text);
  const iso = value.match(/\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return formatDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dayFirst = value.match(
    /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/i,
  );
  if (dayFirst) return formatDate(Number(dayFirst[3]), monthNumberFromLabel(dayFirst[2])!, Number(dayFirst[1]));
  const monthYear = value.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/i,
  );
  if (!monthYear) return null;
  const month = monthNumberFromLabel(monthYear[1])!;
  const year = Number(monthYear[2]);
  return formatDate(year, month, lastDayOfMonth(year, month)!);
}
export const AUDX_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  retryAfter429: true,
  adapterName: "audx-independent-assurance", product: "AUDX", profile: "audx-v1", requiredAssetCodes: ["designated-bank-accounts"], classifications: {
    "designated-bank-accounts": { name: "Australian-dollar reserves in designated bank accounts", risk: "very-low", assetClass: "bank-deposit", issuerOrObligor: "Undisclosed Australian financial institutions", riskFactors: ["counterparty", "liquidity", "custody", "concentration"], liquidityHorizon: "unknown" },
  },
  isReportCandidate: (href, text) =>
    !/whitepaper/i.test(`${href} ${text}`) && /report|attestation|audit/i.test(`${href} ${text}`),
  reportDateFromCandidate: audxReportDate,
};

function europReportDate(href: string): string | null {
  const fileName = decodeUrlish(new URL(href).pathname.split("/").pop() ?? "");
  const yearFirst = fileName.match(/((?:19|20)\d{2})[._-](\d{1,2})[._-](\d{1,2})/);
  const dayFirst = fileName.match(/(\d{1,2})[._-](\d{1,2})[._-]((?:19|20)?\d{2})/);
  const quarter = fileName.match(/Q([1-4])[_-]((?:19|20)\d{2})/i);
  if (yearFirst) return formatDate(Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3]));
  if (dayFirst) return formatDate(dayFirst[3].length === 2 ? 2000 + Number(dayFirst[3]) : Number(dayFirst[3]), Number(dayFirst[2]), Number(dayFirst[1]));
  if (!quarter) return null;
  const year = Number(quarter[2]), month = Number(quarter[1]) * 3;
  return formatDate(year, month, lastDayOfMonth(year, month)!);
}

export function isEuropReportCandidate(href: string): boolean {
  return /(?:SALVUS.*Attestation.*(?:EUROP|Letter)|Attestation.*(?:number|nombre).*EUROP)/i.test(decodeUrlish(href));
}

function verifyEuropMediaIndex(json: string, manifest: IndependentAssuranceManifest): NewerUnreviewedReport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("europ-independent-assurance: official media index is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("europ-independent-assurance: official media index is not an array");
  }
  const candidates = (parsed as unknown[]).flatMap((entry): Array<{ url: string; date: string }> => {
    if (!entry || typeof entry !== "object" || !("source_url" in entry)) return [];
    const sourceUrl = entry.source_url;
    if (typeof sourceUrl !== "string" || !isEuropReportCandidate(sourceUrl)) return [];
    const date = europReportDate(sourceUrl);
    return date ? [{ url: sourceUrl, date }] : [];
  });
  const latestDate = candidates.reduce<string | null>(
    (latest, candidate) => latest == null || candidate.date > latest ? candidate.date : latest,
    null,
  );
  const reviewedUrl = normalizeUrl(manifest.reportUrl, manifest.officialIndexUrl);
  const exact = candidates.filter((candidate) => normalizeUrl(candidate.url, manifest.officialIndexUrl) === reviewedUrl);
  const reviewedDate = candidates.filter((candidate) => candidate.date === manifest.reportDate);
  if (candidates.length === 0 || exact.length !== 1 || reviewedDate.length !== 1 ||
    normalizeUrl(reviewedDate[0]!.url, manifest.officialIndexUrl) !== reviewedUrl) {
    throw new Error("independent-assurance: reviewed report URL is missing or duplicated on official index");
  }
  return latestDate != null && latestDate > manifest.reportDate
    ? { reportDate: latestDate, reportUrl: candidates.find((candidate) => candidate.date === latestDate)!.url }
    : null;
}

export const EUROP_INDEPENDENT_ASSURANCE_PROFILE: IndependentAssuranceProfile = {
  adapterName: "europ-independent-assurance", product: "EUROP", profile: "europ-v1", requiredAssetCodes: ["cash", "cash-equivalents"],
  classifications: {
    cash: { name: "Euro cash held at regulated financial institutions", risk: "very-low", assetClass: "bank-deposit", issuerOrObligor: "Societe Generale S.A. and Banking Circle S.A.", riskFactors: ["counterparty", "liquidity", "custody", "legal", "concentration"], liquidityHorizon: "immediate" },
    "cash-equivalents": { name: "Euro cash equivalents held at regulated financial institutions (instruments undisclosed)", risk: "low", assetClass: "other", issuerOrObligor: "Societe Generale S.A. and Banking Circle S.A.; underlying instruments undisclosed", riskFactors: ["credit", "duration", "liquidity", "custody", "counterparty", "concentration"], liquidityHorizon: "unknown" },
  },
  reconciliation: ASSURANCE_RECONCILIATION_TOLERANCES.EUROP,
  // The KPMG letter counts Ethereum, Polygon, Avalanche and Plasma only; recheck on every new report.
  omittedLiabilityChains: ["XRPL", "Solana"],
  indexHeaders: { Accept: "application/json" },
  discovery: "json",
  verifyIndex: verifyEuropMediaIndex,
};
function straitsxReportDate(href: string, text: string): string | null {
  const fileName = decodeUrlish(new URL(href).pathname.split("/").pop() ?? "");
  const fullDate = fileName.match(/(\d{1,2})[ _-](Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[ _-]((?:19|20)\d{2})/i);
  if (fullDate) return formatDate(Number(fullDate[3]), monthNumberFromLabel(fullDate[2])!, Number(fullDate[1]));
  const compactDate = fileName.match(/(?:xsgd|xusd)-(\d{2})(\d{2})(\d{2})(?:\D|$)/i);
  if (compactDate) return formatDate(2000 + Number(compactDate[1]), Number(compactDate[2]), Number(compactDate[3]));
  const monthOnly = fileName.match(/(?:xsgd|xusd)-report-(\d{2}|(?:19|20)\d{2})-([a-z]+)/i);
  if (monthOnly) {
    const month = monthNumberFromLabel(monthOnly[2]);
    const year = monthOnly[1].length === 2 ? 2000 + Number(monthOnly[1]) : Number(monthOnly[1]);
    if (month) return formatDate(year, month, lastDayOfMonth(year, month)!);
  }
  const labelDate = text.match(/\b(Mid-)?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+((?:19|20)\d{2})\b/i);
  if (!labelDate) return null;
  const month = monthNumberFromLabel(labelDate[2])!;
  const year = Number(labelDate[3]);
  return formatDate(year, month, labelDate[1] ? 15 : lastDayOfMonth(year, month)!);
}

const STRAITSX_PROFILE_BASE: Omit<HtmlAssuranceProfile, "product" | "requiredAssetCodes" | "isReportCandidate" | "reportDateFromCandidate"> = {
  discovery: "html-anchor",
  adapterName: "straitsx-independent-assurance",
  profile: "straitsx-v1",
  classifications: {
    cash: { name: "Cash deposits in the safeguarded reserve account", risk: "very-low", assetClass: "cash", issuerOrObligor: "Undisclosed MAS-permitted safeguarding institution", riskFactors: ["counterparty", "custody", "concentration"], liquidityHorizon: "immediate" },
    "short-dated-government-or-repo": { name: "Short-dated sovereign instruments or eligible overnight reverse repos", risk: "very-low", assetClass: "other", issuerOrObligor: "Relevant government or eligible highly rated overnight reverse-repo counterparty", riskFactors: ["counterparty", "duration", "liquidity", "custody"], liquidityHorizon: "unknown" },
    "fixed-deposits": { name: "Fixed deposits", risk: "very-low", assetClass: "bank-deposit", issuerOrObligor: "Undisclosed safeguarding institution", riskFactors: ["counterparty", "custody", "liquidity"], liquidityHorizon: "unknown" },
  },
};
export function straitsxIndependentAssuranceProfile(product: "XSGD" | "XUSD"): HtmlAssuranceProfile {
  return {
    ...STRAITSX_PROFILE_BASE,
    product,
    requiredAssetCodes: product === "XSGD" ? ["cash", "short-dated-government-or-repo"] : ["cash"],
    isReportCandidate: (href, text) => {
      const label = decodedAnchorLabel(href, text);
      return !/whitepaper/i.test(label) && label.toUpperCase().includes(product)
        && /(?:SCS[ _]Reserve[ _]Account[ _]Report|Attestation Report)/i.test(label);
    },
    reportDateFromCandidate: straitsxReportDate,
  };
}
// Crown published NT-12/2026 with an intra-month base date (2026-12-03, signed 2026-12-04)
// under the monthly filename pattern `report_brlv_12_2026_pt_<hash>.pdf`. Pin only this exact
// reviewed URL to 2026-12-03 so a future end-of-December report under a new hash still dates
// to 2026-12-31 and triggers `newer-unreviewed-report`.
const BRLV_DECEMBER_2026_INTRA_MONTH_REPORT_URL =
  "https://dfg4lo8c2lfcn.cloudfront.net/report_brlv_12_2026_pt_e7e14df401.pdf";

export function brlvReportDate(href: string): string | null {
  const fileName = decodeUrlish(new URL(href).pathname.split("/").pop() ?? "");
  const numbered = fileName.match(/report_brl[vy]_(\d{1,2})_(\d{4})_/i);
  if (numbered) {
    const month = Number(numbered[1]);
    const year = Number(numbered[2]);
    if (year === 2026 && month === 12 && href === BRLV_DECEMBER_2026_INTRA_MONTH_REPORT_URL) return "2026-12-03";
    return formatDate(year, month, lastDayOfMonth(year, month)!);
  }
  const named = fileName.match(/report_([a-z]+)_(\d{4})_/i);
  if (named) {
    const month = monthNumberFromLabel(named[1]);
    const year = Number(named[2]);
    if (!month) return null;
    return formatDate(year, month, lastDayOfMonth(year, month)!);
  }
  return null;
}
export const BRLV_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  adapterName: "issuer-attested-report", product: "BRLV", profile: "brlv-v1",
  requiredAssetCodes: ["treasury-bonds", "cash-equivalents"],
  classifications: {
    "treasury-bonds": { name: "Brazilian federal government bonds", risk: "low", assetClass: "government-security", issuerOrObligor: "Federative Republic of Brazil", riskFactors: ["credit", "duration", "liquidity", "custody", "concentration"], liquidityHorizon: "unknown" },
    "cash-equivalents": { name: "Cash and equivalents", risk: "medium", assetClass: "cash", issuerOrObligor: "Undisclosed reserve-account institution", riskFactors: ["credit", "custody", "counterparty"], liquidityHorizon: "unknown" },
  },
  isReportCandidate: (href) => /report_/i.test(decodeUrlish(href)),
  reportDateFromCandidate: brlvReportDate,
};

function audmReportDate(href: string, text: string): string | null {
  const fileName = decodeUrlish(new URL(href).pathname.split("/").pop() ?? "");
  const datedReport = fileName.match(/^reserve-verification-report-(\d{4})-(\d{2})-(\d{2})\.pdf$/i);
  const fileDate = datedReport
    ? formatDate(Number(datedReport[1]), Number(datedReport[2]), Number(datedReport[3]))
    : null;
  const value = `${fileName} ${text}`;
  // The prefix can be the document creation date, not the reserve period end.
  const asAt = [...value.matchAll(/\bas\s+at\s+(\d{1,2})(?:st|nd|rd|th)?\s+(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s+(\d{4})\b/gi)];
  const asAtMarkers = [...value.matchAll(/\bas\s+at\b/gi)];
  if (asAtMarkers.length > 0) {
    if (asAt.length !== asAtMarkers.length) return null;
    const dates = asAt.map((match) =>
      formatDate(Number(match[3]), monthNumberFromLabel(match[2])!, Number(match[1])));
    return dates.every((date) => date != null && date === dates[0] && (!datedReport || date === fileDate)) ? dates[0]! : null;
  }
  if (datedReport) return fileDate;
  const yymmdd = fileName.match(/[_-](\d{2})(\d{2})(\d{2})\s+Catena/i);
  if (yymmdd) {
    return formatDate(2000 + Number(yymmdd[1]), Number(yymmdd[2]), Number(yymmdd[3]));
  }
  const monthName = fileName.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i);
  if (monthName) {
    const month = monthNumberFromLabel(monthName[1]);
    const year = Number(monthName[2]);
    if (!month) return null;
    return formatDate(year, month, lastDayOfMonth(year, month)!);
  }
  return null;
}
export const AUDM_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  adapterName: "issuer-attested-report", product: "AUDM", profile: "audm-v1",
  requiredAssetCodes: ["cash"],
  classifications: {
    cash: { name: "AUD cash held at Westpac Banking Corporation in the AUDM Trust Class A Reserve", risk: "very-low", assetClass: "bank-deposit", issuerOrObligor: "Westpac Banking Corporation", riskFactors: ["counterparty", "custody", "concentration"], liquidityHorizon: "immediate" },
  },
  isReportCandidate: (href) => /Reserve[ -]Verification[ -]Report|Agreed-Upon Procedures Report/i.test(decodeUrlish(href)),
  reportDateFromCandidate: audmReportDate,
};

type AssuranceParams = Parameters<typeof fetchIndependentAssuranceReserves>[4];
type AssuranceAdapterKey = {
  [K in keyof LiveReserveAdapterParamsByKey]: LiveReserveAdapterParamsByKey[K] extends AssuranceParams ? K : never;
}[keyof LiveReserveAdapterParamsByKey];

export function bindAssuranceProfile<K extends AssuranceAdapterKey>(
  adapter: K | "gemini-independent-assurance",
  binding: IndependentAssuranceProfile | ((params: LiveReserveAdapterParamsByKey[K]) => IndependentAssuranceProfile),
  expectedCoinId?: string,
): AdapterFn {
  return async (coin, config, signal, ctx) => {
    if (expectedCoinId && (coin.id !== expectedCoinId || config.adapter !== adapter)) {
      throw new Error(`${adapter}: unexpected adapter or coin identity`);
    }
    if (adapter === "gemini-independent-assurance") {
      // Gemini has no configured hosts. Pin both to the reviewed manifest.
      parseLiveReserveAdapterParams(adapter, config.params);
      if (typeof binding === "function") throw new Error("Gemini requires a fixed assurance profile");
      const manifest = getIndependentAssuranceManifest(binding.product);
      return fetchIndependentAssuranceReserves(coin, config, signal, binding, {
        product: binding.product,
        profile: binding.profile,
        indexHost: new URL(manifest.officialIndexUrl).hostname,
        reportHosts: [new URL(manifest.reportUrl).hostname],
      }, ctx);
    }
    const params = parseLiveReserveAdapterParams(adapter, config.params);
    const profile = typeof binding === "function" ? binding(params) : binding;
    return fetchIndependentAssuranceReserves(coin, config, signal, profile, params, ctx);
  };
}

export const INDEPENDENT_ASSURANCE_ADAPTERS = {
  "agora-independent-assurance": bindAssuranceProfile("agora-independent-assurance", AGORA_INDEPENDENT_ASSURANCE_PROFILE),
  "anchorage-independent-assurance": bindAssuranceProfile("anchorage-independent-assurance", (params) => ANCHORAGE_ASSURANCE_PROFILES[params.product]),
  "audd-independent-assurance": bindAssuranceProfile("audd-independent-assurance", AUDD_INDEPENDENT_ASSURANCE_PROFILE),
  "cadd-independent-assurance": bindAssuranceProfile("cadd-independent-assurance", CADD_INDEPENDENT_ASSURANCE_PROFILE),
  "fdusd-independent-assurance": bindAssuranceProfile("fdusd-independent-assurance", FDUSD_INDEPENDENT_ASSURANCE_PROFILE),
  "rlusd-independent-assurance": bindAssuranceProfile("rlusd-independent-assurance", RLUSD_INDEPENDENT_ASSURANCE_PROFILE),
  "sbc-independent-assurance": bindAssuranceProfile("sbc-independent-assurance", SBC_INDEPENDENT_ASSURANCE_PROFILE),
  "audx-independent-assurance": bindAssuranceProfile("audx-independent-assurance", AUDX_INDEPENDENT_ASSURANCE_PROFILE),
  "europ-independent-assurance": bindAssuranceProfile("europ-independent-assurance", EUROP_INDEPENDENT_ASSURANCE_PROFILE),
  "straitsx-independent-assurance": bindAssuranceProfile("straitsx-independent-assurance", (params) => straitsxIndependentAssuranceProfile(params.product)),
} as const;

const ISSUER_ATTESTED_REPORT_PROFILES = {
  BRLV: BRLV_INDEPENDENT_ASSURANCE_PROFILE,
  AUDM: AUDM_INDEPENDENT_ASSURANCE_PROFILE,
} as const;

const ASSURANCE_ADAPTERS: Partial<Record<LiveReservesConfig["adapter"], AdapterFn>> = {
  ...INDEPENDENT_ASSURANCE_ADAPTERS,
  "issuer-attested-report": bindAssuranceProfile("issuer-attested-report", (params) => ISSUER_ATTESTED_REPORT_PROFILES[params.product]),
};

interface ReportCandidate {
  url: string;
  text: string;
}

/** A report link on the official index that the profile cannot date. */
export interface UndatedIndexReportCandidate {
  reportUrl: string;
  label: string;
}

interface VerifiedIndependentAssuranceArtifact {
  manifest: IndependentAssuranceManifest;
  sourceTimestamp: number;
  responseUrl: string;
  byteLength: number;
  newerUnreviewedReport?: NewerUnreviewedReport | null;
  undatedIndexReportCandidates?: UndatedIndexReportCandidate[];
}

export const UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE = "undated-index-report-candidate";

/**
 * A newer report on the official index is not reviewed evidence. The pinned
 * reviewed report still publishes, degraded, under its own report clock, so
 * normal source-age caps decide when it stops being admissible.
 */
export function newerUnreviewedReportWarning(
  adapterKey: string,
  manifest: Pick<IndependentAssuranceManifest, "reportDate">,
  newer: NewerUnreviewedReport,
): LiveReserveWarning {
  const identity = [newer.reportDate, newer.reportUrl].filter(Boolean).join(" ");
  return reserveDegradedWarning(
    NEWER_UNREVIEWED_REPORT_WARNING_CODE,
    `${adapterKey}: newer unreviewed report${identity ? ` ${identity}` : ""} on official index; publishing the reviewed ${manifest.reportDate} report pending review`,
  );
}

/**
 * An index entry that cannot be dated proves no newer artifact, so the
 * hash-verified reviewed report still publishes. The warning names the
 * unresolved entry so the unknown is visible and queued for renewal review;
 * the snapshot stays degraded until it is dated or reviewed.
 */
export function undatedIndexReportCandidateWarning(
  adapterKey: string,
  manifest: Pick<IndependentAssuranceManifest, "reportDate">,
  candidate: UndatedIndexReportCandidate,
): LiveReserveWarning {
  const label = candidate.label ? ` "${candidate.label}"` : "";
  return reserveDegradedWarning(
    UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE,
    `${adapterKey}: undated report candidate ${candidate.reportUrl}${label} on official index; publishing the reviewed ${manifest.reportDate} report and queuing the candidate for review`,
  );
}

function requireHttpsUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`independent-assurance: ${label} is not a valid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`independent-assurance: ${label} must use HTTPS`);
  }
  return parsed;
}

function assertAllowedHost(value: string, hosts: readonly string[], label: string): URL {
  const parsed = requireHttpsUrl(value, label);
  const normalizedHosts = hosts.map((host) => host.toLowerCase());
  if (!normalizedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new Error(
      `independent-assurance: ${label} host ${parsed.hostname} is not in the reviewed allowlist`,
    );
  }
  return parsed;
}

/** PDF readers admit only reviewed report hosts; the same check runs before
 *  body intake (redirect target) and on the final response URL. */
function assertReportResponseHost(
  value: string,
  reportHosts: readonly string[],
  adapterKey: string,
  responseHostError?: (host: string) => string,
): void {
  const host = requireHttpsUrl(value, "PDF response").hostname.toLowerCase();
  if (!reportHosts.map((allowed) => allowed.toLowerCase()).includes(host)) {
    throw new Error(responseHostError?.(host)
      ?? `${adapterKey}: PDF response host ${host} is not in the reviewed allowlist`);
  }
}

function normalizeUrl(value: string, base: string): string {
  return new URL(value, base).href;
}

function collectReportCandidates(html: string, indexUrl: string, profile: HtmlAssuranceProfile): ReportCandidate[] {
  const candidates = collectPdfAnchors(html)
    .filter((anchor) => isPdfHref(anchor.href) && profile.isReportCandidate(anchor.href, anchor.text))
    .map((anchor) => ({ url: normalizeUrl(anchor.href, indexUrl), text: anchor.text }));
  const unique = new Map<string, ReportCandidate>();
  for (const candidate of candidates) {
    const identity = profile.deduplicateByUrl?.(candidate.url)
      ? candidate.url : `${candidate.url}\n${candidate.text}`;
    unique.set(identity, candidate);
  }
  return [...unique.values()];
}


async function fetchIndexBody(
  url: string,
  indexHost: string,
  profile: IndependentAssuranceProfile,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<string> {
  const retry429 = profile.retryAfter429 === true;
  const deadlineMs = Math.min(Date.now() + REPORT_INDEX_TIMEOUT_MS, ctx?.attemptDeadlineMs ?? Infinity);
  const timeout = retry429 ? createTimeoutSignal({
    timeoutMs: Math.max(0, deadlineMs - Date.now()),
    timeoutReason: new DOMException("AUDX index deadline exceeded", "TimeoutError"),
    parentSignal: signal,
  }) : undefined;
  const indexSignal = timeout?.signal ?? signal;
  let retryAfterMs = Infinity;
  const readIndex = () => fetchTextResponseWithRetry(url, indexSignal, REPORT_INDEX_TIMEOUT_MS, ctx, {
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Mozilla/5.0 Pharos reserve verifier",
      ...profile.indexHeaders,
    },
    maxRetries: 0,
    maxResponseBytes: MAX_REPORT_INDEX_BYTES,
    validateResponse: (res) => {
      assertAllowedHost(res.url || url, [indexHost], "index response");
      if (retry429 && res.status === 429) {
        retryAfterMs = 1000 * (parseRetryAfterSeconds(res.headers.get("Retry-After")) ?? 1);
      }
    },
  });
  try {
    if (retry429 && Date.now() >= deadlineMs) throw new DOMException("AUDX index deadline exceeded", "TimeoutError");
    const response = await readIndex().catch(async (error: unknown) => {
      // The text reader drains or cancels the failed response before rejecting.
      if (indexSignal.aborted || retryAfterMs > AUDX_MAX_RETRY_WAIT_MS || Date.now() + retryAfterMs >= deadlineMs) {
        throw error;
      }
      await sleepWithSignal(retryAfterMs, indexSignal);
      if (Date.now() >= deadlineMs) throw error;
      return readIndex();
    });
    assertAllowedHost(response.finalUrl, [indexHost], "index response");
    return response.body;
  } finally {
    timeout?.dispose();
  }
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function verifyAssurancePdf(args: {
  manifest: IndependentAssuranceManifest;
  reportUrl: string;
  reportHosts: readonly string[];
  adapterKey: string;
  signal: AbortSignal;
  ctx?: AdapterContext;
  responseHostError?: (host: string) => string;
}): Promise<VerifiedIndependentAssuranceArtifact> {
  const response = await fetchBinaryResponseWithRetry(args.reportUrl, args.signal, 15_000, args.ctx, {
    headers: {
      Accept: "application/pdf,application/octet-stream;q=0.9",
      "User-Agent": "Mozilla/5.0 Pharos reserve verifier",
    },
    maxRetries: 0,
    maxResponseBytes: MAX_PDF_BYTES,
    validateResponse: (res) =>
      assertReportResponseHost(res.url || args.reportUrl, args.reportHosts, args.adapterKey, args.responseHostError),
  });
  assertReportResponseHost(response.finalUrl, args.reportHosts, args.adapterKey, args.responseHostError);
  const bytes = response.body;
  if (bytes.length !== args.manifest.reportByteLength) {
    throw new Error(
      `${args.adapterKey}: PDF byte length ${bytes.length} does not match reviewed ${args.manifest.reportByteLength}`,
    );
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const magic = new TextDecoder().decode(bytes.slice(0, PDF_MAGIC.length));
  if (!contentType.startsWith("application/pdf") && magic !== PDF_MAGIC) {
    throw new Error(`${args.adapterKey}: official artifact is not a PDF`);
  }
  const sha256 = bytesToHex(await crypto.subtle.digest("SHA-256", bytes));
  if (sha256 !== args.manifest.reportSha256.toLowerCase()) {
    throw new Error(`${args.adapterKey}: PDF SHA-256 ${sha256} does not match reviewed manifest`);
  }
  return {
    manifest: args.manifest,
    sourceTimestamp: independentAssuranceSourceTimestamp(args.manifest),
    responseUrl: response.finalUrl,
    byteLength: bytes.length,
  };
}

export async function verifyIndependentAssuranceReport(args: {
  manifest: IndependentAssuranceManifest;
  indexUrl: string;
  indexHost: string;
  reportHosts: readonly string[];
  profile: IndependentAssuranceProfile;
  signal: AbortSignal;
  ctx?: AdapterContext;
}): Promise<VerifiedIndependentAssuranceArtifact> {
  const index = requireHttpsUrl(args.indexUrl, "index URL");
  if (index.hostname.toLowerCase() !== args.indexHost.toLowerCase()) {
    throw new Error(`independent-assurance: index host ${index.hostname} is not reviewed for this profile`);
  }
  assertAllowedHost(args.manifest.reportUrl, args.reportHosts, "reviewed PDF");
  const body = await fetchIndexBody(args.indexUrl, args.indexHost, args.profile, args.signal, args.ctx);
  let newerUnreviewedReport: NewerUnreviewedReport | null = null;
  let undatedIndexReportCandidates: UndatedIndexReportCandidate[] = [];
  const { profile } = args;
  if ("verifyIndex" in profile) {
    newerUnreviewedReport = await profile.verifyIndex(body, args.manifest, args.signal, args.ctx);
  } else {
    const prepared = profile.prepareIndexHtml
      ? await profile.prepareIndexHtml(body, args.signal, args.ctx, args.manifest)
      : body;
    const discoveryHtml = typeof prepared === "string" ? prepared : prepared.html;
    if (typeof prepared !== "string") newerUnreviewedReport = prepared.newerUnreviewedReport;
    const candidates = collectReportCandidates(discoveryHtml, args.indexUrl, profile);
    const manifestUrl = normalizeUrl(args.manifest.reportUrl, args.indexUrl);
    const datedCandidates = candidates.map((candidate) => ({
      ...candidate,
      date: profile.reportDateFromCandidate(candidate.url, candidate.text),
    }));
    const reviewedMonth = profile.datePolicy === "reviewed-month";
    const undatedCandidates = datedCandidates.filter((candidate) => candidate.date == null);
    // Only RLUSD scopes dating to the reviewed candidate (owner decision,
    // PLAN §4.5); every other profile keeps any undated entry fatal, and names
    // the ambiguity before the reviewed-artifact checks.
    if (!reviewedMonth && undatedCandidates.length > 0) {
      throw new Error("independent-assurance: ambiguous report date on official index");
    }
    // The reviewed artifact alone is evidence. It must be present exactly once,
    // must not share the reviewed period with another entry, and must date to
    // that period; every other entry is discovery signal only.
    const reviewedCandidates = datedCandidates.filter((candidate) => candidate.url === manifestUrl);
    const duplicateReviewedDate = datedCandidates.some(
      (candidate) => candidate.url !== manifestUrl && (reviewedMonth
        ? candidate.date?.slice(0, 7) === args.manifest.reportDate.slice(0, 7)
        : candidate.date === args.manifest.reportDate),
    );
    if (reviewedCandidates.length !== 1 || duplicateReviewedDate) {
      throw new Error("independent-assurance: reviewed report URL is missing or duplicated on official index");
    }
    const reviewedCandidate = reviewedCandidates[0]!;
    if (reviewedCandidate.date !== args.manifest.reportDate) {
      throw new Error(
        `independent-assurance: reviewed report date ${reviewedCandidate.date ?? "unresolved"} does not match the reviewed manifest ${args.manifest.reportDate}`,
      );
    }
    if (undatedCandidates.length > 0) {
      // An undated non-reviewed link cannot be shown newer, so the fully proven
      // reviewed artifact still publishes degraded and each candidate is queued
      // for review.
      const byUrl = new Map<string, UndatedIndexReportCandidate>();
      for (const candidate of undatedCandidates) {
        if (!byUrl.has(candidate.url)) {
          byUrl.set(candidate.url, { reportUrl: candidate.url, label: candidate.text.trim() });
        }
      }
      undatedIndexReportCandidates = [...byUrl.values()];
    }
    const latestDate = datedCandidates.reduce<string | null>(
      (latest, candidate) => (candidate.date != null && (latest == null || candidate.date > latest) ? candidate.date : latest),
      null,
    );
    if (!newerUnreviewedReport && latestDate != null && latestDate > args.manifest.reportDate) {
      newerUnreviewedReport = { reportDate: latestDate, reportUrl: datedCandidates.find((candidate) => candidate.date === latestDate)!.url };
    }
  }

  const artifact = await verifyAssurancePdf({
    manifest: args.manifest,
    reportUrl: args.manifest.reportUrl,
    reportHosts: args.reportHosts,
    adapterKey: "independent-assurance",
    signal: args.signal,
    ctx: args.ctx,
  });
  return { ...artifact, newerUnreviewedReport, undatedIndexReportCandidates };
}

/**
 * Assembles the shared assurance snapshot: the `details.assurance` payload,
 * rounding-difference and shortfall warnings, and the verified-freshness
 * metadata envelope. Shared by the generic independent-assurance adapter and
 * the BRLA adapter, which publishes an identical snapshot shape.
 */
export function buildIndependentAssuranceReserveResult(args: {
  slices: ReserveSlice[];
  manifest: IndependentAssuranceManifest;
  reconciliation: IndependentAssuranceReconciliation;
  verifiedResponseUrl: string;
  verifiedByteLength: number;
  sourceTimestamp: number;
  adapterKey?: string;
  newerUnreviewedReport?: NewerUnreviewedReport | null;
  undatedIndexReportCandidates?: readonly UndatedIndexReportCandidate[];
  omittedLiabilityChains?: readonly string[];
}): AdapterResult {
  const omittedLiabilityChains = args.omittedLiabilityChains ?? [];
  const { slices, manifest, reconciliation, verifiedResponseUrl, verifiedByteLength, sourceTimestamp } = args;

  const details = {
    assurance: {
      product: manifest.product,
      profile: manifest.profile,
      reportDate: manifest.reportDate,
      reportAsOf: manifest.reportAsOf,
      reportTimeZone: manifest.reportTimeZone,
      reportUrl: manifest.reportUrl,
      reportSha256: manifest.reportSha256,
      reportByteLength: manifest.reportByteLength,
      attestor: manifest.attestor,
      ...(manifest.attestorIdentification ? { attestorIdentification: manifest.attestorIdentification } : {}),
      engagement: manifest.engagement,
      conclusion: manifest.conclusion,
      unit: manifest.unit,
      ...(manifest.nativeQuantityBasis ? { nativeQuantityBasis: manifest.nativeQuantityBasis } : {}),
      assets: manifest.assets,
      liabilities: manifest.liabilities,
      ...(manifest.adjustments ? { adjustments: manifest.adjustments } : {}),
      reportedAssetTotal: manifest.reportedAssetTotal,
      computedAssetTotal: reconciliation.computedAssetTotal,
      reportedLiabilityTotal: manifest.reportedLiabilityTotal,
      computedLiabilityTotal: reconciliation.liabilityTotal,
      reportedAssetDifference: reconciliation.reportedAssetDifference,
      reportedLiabilityDifference: reconciliation.reportedLiabilityDifference,
      reserveShortfall: reconciliation.reserveShortfall,
      nonPositiveLiabilityCodes: reconciliation.nonPositiveLiabilityCodes,
      extraction: manifest.extraction,
      verifiedResponseUrl,
      verifiedByteLength,
    },
  };

  const roundingDifferences = [
    reconciliation.reportedAssetDifference !== "0"
      ? `assets ${reconciliation.reportedAssetDifference} ${manifest.unit} (${reconciliation.reportedAssetDifferencePpm.toFixed(3)} ppm)`
      : null,
    reconciliation.reportedLiabilityDifference !== "0"
      ? `liabilities ${reconciliation.reportedLiabilityDifference} ${manifest.unit} (${reconciliation.reportedLiabilityDifferencePpm.toFixed(3)} ppm)`
      : null,
  ].filter((value): value is string => value !== null);

  const warnings: LiveReserveWarning[] = [];
  if (args.newerUnreviewedReport) {
    warnings.push(newerUnreviewedReportWarning(args.adapterKey ?? "independent-assurance", manifest, args.newerUnreviewedReport));
  }
  for (const candidate of args.undatedIndexReportCandidates ?? []) {
    warnings.push(undatedIndexReportCandidateWarning(args.adapterKey ?? "independent-assurance", manifest, candidate));
  }
  if (omittedLiabilityChains.length > 0) {
    warnings.push(reserveInfoWarning(
      "report-liability-chains-omitted",
      `Report liabilities exclude supply on ${omittedLiabilityChains.join(" and ")}; no collateralization ratio is published`,
    ));
  }
  if (roundingDifferences.length > 0) {
    warnings.push(reserveInfoWarning(
      "report-rounding-difference",
      `Reported totals differ from recomputed rows: ${roundingDifferences.join("; ")}`,
    ));
  }
  if (reconciliation.reserveShortfall !== "0" || reconciliation.nonPositiveLiabilityCodes.length > 0) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `Report reserve shortfall: ${reconciliation.reserveShortfall} ${manifest.unit}; non-positive liability rows: ${reconciliation.nonPositiveLiabilityCodes.join(", ") || "none"}`,
    ));
  }

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      sourceTimestamp,
      freshnessMode: "verified",
      ...(manifest.nativeQuantityBasis ? {
        nativeQuantityBasis: manifest.nativeQuantityBasis,
        totalReserveQuantity: Number(reconciliation.computedAssetTotal),
        supplyTokens: Number(reconciliation.liabilityTotal),
      } : {}),
      ...(reconciliation.collateralizationRatio !== null && omittedLiabilityChains.length === 0
        ? { collateralizationRatio: reconciliation.collateralizationRatio }
        : {}),
      details,
    },
  };
}

export function buildVerifiedIndependentAssuranceResult(args: Omit<
  Parameters<typeof buildIndependentAssuranceReserveResult>[0], "slices" | "reconciliation"
> & {
  requiredAssetCodes: readonly string[];
  reconciliationOptions?: IndependentAssuranceProfile["reconciliation"];
  errorPrefix: string;
  classify: (manifest: IndependentAssuranceManifest) => {
    slices: ReserveSlice[];
    warnings?: LiveReserveWarning[];
    unknownExposurePct?: number;
  };
}): AdapterResult {
  const reconciliation = reconcileIndependentAssuranceManifest(args.manifest, args.reconciliationOptions);
  for (const requiredCode of args.requiredAssetCodes) {
    if (!args.manifest.assets.some((asset) => asset.code === requiredCode && Number(asset.amount) > 0)) {
      throw new Error(`${args.errorPrefix}: required positive asset row ${requiredCode} is missing`);
    }
  }
  const { slices, warnings = [], unknownExposurePct } = args.classify(args.manifest);
  if (slices.length === 0) throw new Error(`${args.errorPrefix}: no positive reserve asset rows`);
  const result = buildIndependentAssuranceReserveResult({ ...args, slices, reconciliation });
  if (warnings.length === 0) return result;
  return {
    ...result,
    warnings: [...warnings, ...(result.warnings ?? [])],
    metadata: { ...result.metadata!, unknownExposurePct },
  };
}

export async function fetchIndependentAssuranceReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  profile: IndependentAssuranceProfile,
  params: {
    product: IndependentAssuranceProduct;
    profile: string;
    indexHost: string;
    reportHosts: readonly string[];
  },
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  if (params.product !== profile.product || params.profile !== profile.profile) {
    throw new Error(`independent-assurance: adapter/profile parameter mismatch for ${profile.adapterName}`);
  }
  if (coin.symbol.toUpperCase() !== profile.product) {
    throw new Error(`independent-assurance: coin ${coin.id} is not ${profile.product}`);
  }
  const primary = config.inputs.primary;
  const expectedInput = profile.discovery === "json" ? "http-json" : "http-html";
  if (primary.kind !== expectedInput) {
    throw new Error(`${profile.adapterName} adapter requires an ${expectedInput} primary input`);
  }

  const manifest = getIndependentAssuranceManifest(profile.product);
  assertReportEvidence(config.adapter, reportEvidenceMode(manifest));
  if (manifest.profile !== profile.profile) {
    throw new Error(`independent-assurance: manifest profile drifted for ${profile.product}`);
  }
  if (normalizeUrl(primary.url, primary.url) !== normalizeUrl(manifest.officialIndexUrl, manifest.officialIndexUrl)) {
    throw new Error(`independent-assurance: configured index URL is not the reviewed official index`);
  }

  const artifact = await verifyIndependentAssuranceReport({
    manifest,
    indexUrl: primary.url,
    indexHost: params.indexHost,
    reportHosts: params.reportHosts,
    profile,
    signal,
    ctx,
  });
  return buildVerifiedIndependentAssuranceResult({
    manifest,
    requiredAssetCodes: profile.requiredAssetCodes,
    reconciliationOptions: profile.reconciliation,
    errorPrefix: "independent-assurance",
    classify: (manifest) => {
      const classifiedAssets = manifest.assets.map((asset) => {
        const classification = profile.classifications[asset.code];
        if (Number(asset.amount) > 0 && !classification) {
          throw new Error(`independent-assurance: unknown positive asset row ${asset.code}`);
        }
        return {
          sourceKey: `${profile.adapterName}:${profile.product.toLowerCase()}:${asset.code}`,
          amount: Number(asset.amount),
          name: classification?.name ?? asset.label,
          risk: classification?.risk ?? "very-low",
          ...(classification?.coinId ? { coinId: classification.coinId } : {}),
          ...(classification?.depType ? { depType: classification.depType } : {}),
          ...(classification?.assetClass ? { assetClass: classification.assetClass } : {}),
          ...(classification?.issuerOrObligor ? { issuerOrObligor: classification.issuerOrObligor } : {}),
          ...(classification?.riskFactors ? { riskFactors: classification.riskFactors } : {}),
          ...(classification?.liquidityHorizon ? { liquidityHorizon: classification.liquidityHorizon } : {}),
        };
      });
      const totalClassifiedAmount = classifiedAssets.reduce((sum, asset) => sum + asset.amount, 0);
      const slices = normalizeSlices(
        classifiedAssets.map(({ amount, ...asset }) => ({ ...asset, pct: (amount / totalClassifiedAmount) * 100 })),
      );
      return { slices };
    },
    verifiedResponseUrl: artifact.responseUrl,
    verifiedByteLength: artifact.byteLength,
    sourceTimestamp: artifact.sourceTimestamp,
    adapterKey: profile.adapterName,
    newerUnreviewedReport: artifact.newerUnreviewedReport,
    undatedIndexReportCandidates: artifact.undatedIndexReportCandidates,
    omittedLiabilityChains: profile.omittedLiabilityChains,
  });
}

export const fetchIndependentAssuranceAdapter: AdapterFn = async (coin, config, signal, ctx) => {
  const fetch = Object.prototype.hasOwnProperty.call(ASSURANCE_ADAPTERS, config.adapter) ? ASSURANCE_ADAPTERS[config.adapter] : undefined;
  if (!fetch) throw new Error(`independent-assurance: unsupported adapter ${config.adapter}`);
  return fetch(coin, config, signal, ctx);
};
