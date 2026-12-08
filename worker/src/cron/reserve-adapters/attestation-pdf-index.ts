import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { ReserveSliceSchema } from "@shared/types/reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type { AdapterContext, AdapterResult } from "./types";
import {
  collectPdfAnchors,
  decodeHtmlEntities,
  fetchTextWithRetry,
  htmlLayoutChangedError,
  normalizeSlicesWithDiagnostics,
  requireHtmlInput,
  unverifiedFreshnessMetadata,
  verifiedFreshnessMetadata,
} from "./helpers";
import { fetchWithBrowserFallback, HTML_ACCEPT_HEADER } from "./request";
import { reserveDegradedWarning, reserveInfoWarning } from "./warnings";
import {
  parseReportDateCandidates,
  type ParsedReportDateCandidate,
  type ReportDateParserEntry,
} from "./report-date";

const ADAPTER_NAME = "attestation-pdf-index";
const COMPOSITION_MODE = "configured-static-slices";
const COMPOSITION_NOTE =
  "Configured reviewed composition; the PDF index validates report identity and date, not the PDF body or reserve composition.";
// Reviewed issuer indexes run under 300 KB; bound the anchor parser's input far
// below the shared 16 MiB transport default.
const MAX_INDEX_BYTES = 1024 * 1024;
async function fetchAttestationIndexHtml(
  inputUrl: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<string> {
  return fetchWithBrowserFallback(
    new URL(inputUrl).origin,
    inputUrl,
    (headers) => fetchTextWithRetry(inputUrl, signal, 15_000, ctx, {
      headers: { ...Object.fromEntries(new Headers(headers).entries()), Accept: HTML_ACCEPT_HEADER },
      maxResponseBytes: MAX_INDEX_BYTES,
    }),
    signal,
  );
}

export type AttestationPdfIndexParams = LiveReserveAdapterParamsByKey["attestation-pdf-index"];

interface AttestationPdfIndexAdaptOptions {
  indexUrl?: string;
}

type ReportDateSource = "href" | "text";

interface ReportDateCandidate extends ParsedReportDateCandidate {
  dateSource: ReportDateSource;
}

interface PdfLinkCandidate {
  href: string;
  text: string;
  date: ReportDateCandidate | null;
}

function decodeUrlish(value: string): string {
  // Webflow may encode an already encoded upload filename. Decode only the
  // text used for classification/date discovery; preserve the exact href.
  for (let pass = 0; pass < 2; pass++) {
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded;
    } catch {
      break;
    }
  }
  return value;
}

function isPdfHref(href: string): boolean {
  return /\.pdf(?:[?#]|$)/i.test(href);
}

function isAttestationReportLink(href: string, text: string): boolean {
  const normalized = decodeUrlish(`${href} ${text}`)
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
  if (/(?:^| )whitepapers?(?: |$)/.test(normalized)) {
    return false;
  }
  return /(?:^| )(?:attestations?|audits?|reports?)(?: |$)/.test(normalized);
}

function readConfiguredSlices(rawSlices: unknown) {
  if (!Array.isArray(rawSlices) || rawSlices.length === 0) {
    throw new Error(`${ADAPTER_NAME} adapter params invalid.slices: expected a non-empty array`);
  }

  const slices = rawSlices.map((rawSlice, index) => {
    const parsed = ReserveSliceSchema.safeParse(rawSlice);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue && issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
      throw new Error(
        `${ADAPTER_NAME} adapter params invalid.slices[${index}]${path}: ${issue?.message ?? "invalid reserve slice"}`,
      );
    }

    const slice = parsed.data;
    if (!slice.name.trim()) {
      throw new Error(`${ADAPTER_NAME} adapter params invalid.slices[${index}].name: expected a non-empty string`);
    }
    if (slice.coinId != null && !slice.coinId.trim()) {
      throw new Error(`${ADAPTER_NAME} adapter params invalid.slices[${index}].coinId: expected a string`);
    }

    return {
      ...slice,
      name: slice.name.trim(),
      ...(slice.coinId != null ? { coinId: slice.coinId.trim() } : {}),
    };
  });

  return normalizeSlicesWithDiagnostics(slices);
}

function betterDate(
  current: ReportDateCandidate | null,
  candidate: ReportDateCandidate | null,
): ReportDateCandidate | null {
  if (!candidate) return current;
  if (!current) return candidate;
  if (candidate.sourceTimestamp > current.sourceTimestamp) return candidate;
  if (
    candidate.sourceTimestamp === current.sourceTimestamp &&
    candidate.reportDatePrecision === "day" &&
    current.reportDatePrecision === "month"
  ) {
    return candidate;
  }
  return current;
}

const MONTH_NAME_PATTERN =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t)?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

const DAY_DATE_PARSERS: readonly ReportDateParserEntry[] = [
  // YYYY-MM-DD (and variants, including underscore-delimited filenames like `_2026-11-02_`)
  {
    kind: "day",
    regex: /(?<![A-Za-z0-9])((?:19|20)\d{2})[-_./\s](0?[1-9]|1[0-2])[-_./\s](0?[1-9]|[12]\d|3[01])(?![A-Za-z0-9])/gi,
    year: 1,
    month: 2,
    day: 3,
  },
  // DD-MM-YYYY / DD_MM_YY and variants common in PDF filenames.
  {
    kind: "day",
    regex: /(?<![A-Za-z0-9])(0?[1-9]|[12]\d|3[01])[-_./\s](0?[1-9]|1[0-2])[-_./\s]((?:19|20)?\d{2})(?![A-Za-z0-9])/gi,
    year: 3,
    month: 2,
    day: 1,
  },
  // Unambiguous US-style dates in issuer filenames (e.g. 06.30.2026).
  // Days above 12 cannot be confused with the day-first convention above.
  {
    kind: "day",
    regex: /(?<![A-Za-z0-9])(0?[1-9]|1[0-2])[-_.](1[3-9]|2\d|3[01])[-_.]((?:19|20)\d{2})(?![A-Za-z0-9])/g,
    year: 3,
    month: 1,
    day: 2,
  },
  // Month DD, YYYY
  {
    kind: "day",
    // eslint-disable-next-line security/detect-non-literal-regexp -- pattern fragment is a static constant.
    regex: new RegExp(
      String.raw`\b(${MONTH_NAME_PATTERN})\.?[\s._-]+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?[,]?[\s._-]+((?:19|20)\d{2})\b`,
      "gi",
    ),
    year: 3,
    month: 1,
    day: 2,
    monthIsName: true,
  },
  // DD Month YYYY
  {
    kind: "day",
    // eslint-disable-next-line security/detect-non-literal-regexp -- pattern fragment is a static constant.
    regex: new RegExp(
      String.raw`\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?[\s._-]+(${MONTH_NAME_PATTERN})\.?[,]?[\s._-]+((?:19|20)\d{2})\b`,
      "gi",
    ),
    year: 3,
    month: 2,
    day: 1,
    monthIsName: true,
  },
  // Compact YYYYMMDD in PDF filenames (e.g. 20260331__Token-Certification.pdf).
  // Lowest precedence: appended after every separated format, which wins ties.
  // Requires a full 8-digit token (no adjacent alphanumerics); year 2000-2099,
  // month 01-12, day 01-31 — impossible dates (e.g. 20260231) are rejected by
  // formatValidIsoDate, and non-dates like 12345678 fail the year group.
  {
    kind: "day",
    regex: /(?<![A-Za-z0-9])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?![A-Za-z0-9])/g,
    year: 1,
    month: 2,
    day: 3,
  },
];

const MONTH_DATE_PARSERS: readonly ReportDateParserEntry[] = [
  // YYYY Month
  {
    kind: "month",
    // eslint-disable-next-line security/detect-non-literal-regexp -- pattern fragment is a static constant.
    regex: new RegExp(String.raw`\b((?:19|20)\d{2})[\s._-]+(${MONTH_NAME_PATTERN})\.?\b`, "gi"),
    year: 1,
    month: 2,
    monthIsName: true,
  },
  // Month YYYY
  {
    kind: "month",
    // eslint-disable-next-line security/detect-non-literal-regexp -- pattern fragment is a static constant.
    regex: new RegExp(String.raw`\b(${MONTH_NAME_PATTERN})\.?[\s._-]+((?:19|20)\d{2})\b`, "gi"),
    year: 2,
    month: 1,
    monthIsName: true,
  },
  // YYYY-MM (without a trailing day component)
  {
    kind: "month",
    regex: /\b((?:19|20)\d{2})[-_./](0?[1-9]|1[0-2])\b(?![-_./]\d{1,2})/gi,
    year: 1,
    month: 2,
  },
];

function parseAllDates(
  value: string,
  source: ReportDateSource,
  table: readonly ReportDateParserEntry[],
): ReportDateCandidate | null {
  let latest: ReportDateCandidate | null = null;
  for (const candidate of parseReportDateCandidates(value, table)) {
    latest = betterDate(latest, { ...candidate, dateSource: source });
  }
  return latest;
}

function parseBestReportDate(value: string, source: ReportDateSource): ReportDateCandidate | null {
  const normalized = decodeUrlish(value).replace(/\+/g, " ");
  return parseAllDates(normalized, source, DAY_DATE_PARSERS) ?? parseAllDates(normalized, source, MONTH_DATE_PARSERS);
}

function collectPdfLinkCandidates(html: string, linkMatch?: RegExp): PdfLinkCandidate[] {
  const candidates: PdfLinkCandidate[] = [];
  for (const anchor of collectPdfAnchors(html)) {
    const href = decodeHtmlEntities(anchor.href.trim());
    if (!href || !isPdfHref(href)) continue;
    if (!isAttestationReportLink(href, anchor.text)) continue;
    if (linkMatch && !linkMatch.test(`${href} ${anchor.text}`)) continue;
    const date = parseBestReportDate(href, "href") ?? parseBestReportDate(anchor.text, "text");
    // "SEP 26" can mean a day or a year: retain name-matched undated reports;
    // only an exact reviewed URL may supply their authoritative balance date.
    if (date || linkMatch) candidates.push({ href, text: anchor.text, date });
  }
  return candidates;
}

function findLatestPdfLink(
  html: string,
  linkMatch: RegExp | undefined,
  reviewedReport: AttestationPdfIndexParams["reviewedReport"],
  indexUrl: string | undefined,
): PdfLinkCandidate | null {
  let latest: PdfLinkCandidate | null = null;
  let latestTimestamp = -Infinity;
  for (const candidate of collectPdfLinkCandidates(html, linkMatch)) {
    const reviewedMatch = reviewedReport != null && reviewedReport.url === reportHrefMetadata(candidate.href, indexUrl).reportPdfUrl;
    const timestamp = candidate.date?.sourceTimestamp ?? (reviewedMatch
      ? Date.parse(`${reviewedReport!.balanceDate}T00:00:00Z`) / 1000 : Infinity);
    if (!latest || timestamp > latestTimestamp) {
      latest = candidate;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

function reportHrefMetadata(href: string, indexUrl: string | undefined): Record<string, string> {
  const metadata: Record<string, string> = {
    reportPdfHref: href,
  };

  try {
    const resolved = new URL(href, indexUrl);
    metadata.reportPdfUrl = resolved.href;
    metadata.reportPdfPath = `${resolved.pathname}${resolved.search}`;
    return metadata;
  } catch {
    const [withoutHash] = href.split("#");
    if (withoutHash) {
      metadata.reportPdfPath = withoutHash;
    }
    return metadata;
  }
}

export function adaptAttestationPdfIndex(
  html: string,
  params: AttestationPdfIndexParams,
  options: AttestationPdfIndexAdaptOptions = {},
): AdapterResult {
  const { slices, rawSumDeviation } = readConfiguredSlices(params.slices);
  // eslint-disable-next-line security/detect-non-literal-regexp -- reviewed static currency token from adapter config; the params schema already rejects non-compiling sources.
  const linkMatch = params.linkMatch ? new RegExp(params.linkMatch) : undefined;
  const diag = { rawSumDeviation };
  const latest = findLatestPdfLink(html, linkMatch, params.reviewedReport, options.indexUrl);
  if (!latest) {
    if (linkMatch) {
      return {
        slices,
        warnings: [
          reserveInfoWarning(
            "attestation-pdf-index-link-unmatched",
            "No dated PDF attestation/report link on the index matched the configured currency token; report URL and date omitted",
          ),
        ],
        metadata: {
          diag,
          ...unverifiedFreshnessMetadata(
            ADAPTER_NAME,
            "No PDF link on the index matched the configured currency token",
          ),
          compositionMode: COMPOSITION_MODE,
          compositionSource: COMPOSITION_MODE,
          compositionNote: COMPOSITION_NOTE,
        },
      };
    }
    throw htmlLayoutChangedError(ADAPTER_NAME, "no dated PDF attestation/report links found in HTML");
  }

  const hrefMetadata = reportHrefMetadata(latest.href, options.indexUrl);
  const reviewedReport = params.reviewedReport;
  const reviewedMatch = reviewedReport != null && reviewedReport.url === hrefMetadata.reportPdfUrl;
  const sourceTimestamp = reviewedReport
    ? (reviewedMatch ? Date.parse(`${reviewedReport.balanceDate}T00:00:00Z`) / 1000 : undefined)
    : latest.date?.sourceTimestamp;

  return {
    slices,
    ...(sourceTimestamp == null ? {
      warnings: [reserveDegradedWarning(
        "attestation-report-basis-unreviewed",
        "The newest report has no reviewed balance date; its filename date cannot establish reserve freshness",
      )],
    } : {}),
    metadata: {
      diag,
      ...(sourceTimestamp != null
        ? verifiedFreshnessMetadata(sourceTimestamp)
        : unverifiedFreshnessMetadata(ADAPTER_NAME, "Newest report does not match the reviewed balance-date evidence")),
      ...(reviewedMatch ? { reportBalanceDate: reviewedReport!.balanceDate } : {}),
      ...(latest.date ? {
        reportDate: latest.date.reportDate,
        reportDateLabel: latest.date.reportDateLabel,
        reportDatePrecision: latest.date.reportDatePrecision,
        ...(latest.date.reportPeriod ? { reportPeriod: latest.date.reportPeriod } : {}),
        reportDateSource: latest.date.dateSource,
      } : {}),
      ...(latest.text ? { reportLinkText: latest.text } : {}),
      ...hrefMetadata,
      compositionMode: COMPOSITION_MODE,
      compositionSource: COMPOSITION_MODE,
      compositionNote: COMPOSITION_NOTE,
    },
  };
}

export async function fetchAttestationPdfIndexReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const input = requireHtmlInput(config.inputs.primary, ADAPTER_NAME);
  const html = await fetchAttestationIndexHtml(input.url, signal, ctx);
  return adaptAttestationPdfIndex(
    html,
    parseLiveReserveAdapterParams("attestation-pdf-index", config.params),
    { indexUrl: input.url },
  );
}
