import { fetchFiddIndependentAssuranceReserves } from "../fidd-independent-assurance";
import { createHash } from "node:crypto";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { describe, expect, it, afterEach, vi } from "vitest";
import * as assurance from "@shared/lib/independent-assurance";
import * as adapterMetadata from "@shared/lib/live-reserve-adapter-metadata";
import {
  getIndependentAssuranceManifest as getManifest,
  independentAssuranceSourceTimestamp as sourceTimestamp,
  IndependentAssuranceManifestSchema as ManifestSchema,
  reconcileIndependentAssuranceManifest as reconcile,
  type IndependentAssuranceManifest as Manifest,
  type IndependentAssuranceProduct,
} from "@shared/lib/independent-assurance";
import { NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import {
  AUDM_INDEPENDENT_ASSURANCE_PROFILE as AUDM_PROFILE,
  buildIndependentAssuranceReserveResult,
  BRLV_INDEPENDENT_ASSURANCE_PROFILE,
  brlvReportDate,
  EUROP_INDEPENDENT_ASSURANCE_PROFILE as EUROP_PROFILE,
  fetchIndependentAssuranceAdapter as fetchAdapter,
  fetchIndependentAssuranceReserves as fetchReserves,
  INDEPENDENT_ASSURANCE_ADAPTERS,
  isEuropReportCandidate,
  straitsxIndependentAssuranceProfile as straitsxProfile,
  verifyIndependentAssuranceReport,
} from "../independent-assurance";
import { AGORA_INDEPENDENT_ASSURANCE_PROFILE } from "../agora-independent-assurance-profile";
import { USDPT_INDEPENDENT_ASSURANCE_PROFILE } from "../anchorage-independent-assurance-profile";
import { AUDD_INDEPENDENT_ASSURANCE_PROFILE as AUDD_PROFILE } from "../audd-independent-assurance-profile";
import { fetchBrlaIndependentAssuranceReserves, BRLA_NOTION_PIN as pin, buildBrlaReserveSlices, fetchAndVerifyBrlaPdf, verifyBrlaNotionDiscovery } from "../brla-independent-assurance";
import { CADD_INDEPENDENT_ASSURANCE_PROFILE as CADD_PROFILE } from "../cadd-independent-assurance-profile";
import { collectPdfAnchors } from "../helpers";
import { fetchUsdaIndependentAssuranceReserves, USDA_INDEPENDENT_ASSURANCE_PROFILE } from "../usda-independent-assurance";
import type { IndependentAssuranceProfile } from "../independent-assurance-types";
import { USDGO_INDEPENDENT_ASSURANCE_PROFILE as USDGO_PROFILE } from "../usdgo-transparency";
import { validateAdapterOutput } from "../validate";
import { buildReviewedReserveClassifications } from "../../../lib/safety-score-v9/extension-reserves";
import { adapterDefinition, expectAdapterWarning, installAdapterNetwork } from "./adapter-network.test-support";
import {
  PDF_BYTES,
  installFetch as installAssuranceFetch,
  indexFixture,
  verifyFixtureIndex,
  verifyIndex as verifyAssuranceIndex,
} from "./independent-assurance.test-support";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const sig = () => new AbortController().signal;
const pinManifest = (reviewed: Manifest) => vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(reviewed);
const PDF_SHA256 = sha256(PDF_BYTES);
const pdfPin = (pdf: Uint8Array | string = PDF_BYTES) => ({ reportByteLength: pdf.length, reportSha256: sha256(pdf) });
const anchor = (href: string, label: string) => `<a href="${href}">${label}</a>`;
const monthlyAnchor = (url: string) => anchor(url, "Supply Reporting (Monthly) Latest: as at 30 November 2026");
const audxIndex = "https://www.audxtoken.com/transparency";
const audxReport = "https://www.audxtoken.com/reviewed.pdf";
const cashKey = "test-independent-assurance:audx:cash";
const cashSlice = () => ({ sourceKey: cashKey, name: "Cash", risk: "very-low", pct: 100 });

const PROFILE: IndependentAssuranceProfile = {
  adapterName: "test-independent-assurance",
  product: "AUDX",
  profile: "audx-v1",
  requiredAssetCodes: [],
  classifications: {},
  isReportCandidate: (_href, text) => /report/i.test(text),
  reportDateFromCandidate: (href, text) => {
    const value = `${href} ${text}`;
    return value.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ??
      (/\bJuly 2026\b/i.test(value) ? "2026-07-31" : null) ??
      (/\bJune 2026\b/i.test(value) || /\/reviewed\.pdf$/i.test(href) ? "2026-06-30" : null);
  },
};

const AUDX_PARAMS = { product: "AUDX" as const, profile: "audx-v1", indexHost: "www.audxtoken.com", reportHosts: ["www.audxtoken.com"] };
const CASH_PROFILE: IndependentAssuranceProfile = { ...PROFILE, classifications: { cash: { name: "Cash", risk: "very-low" } } };

function htmlConfig(config: LiveReservesConfig, url: string) {
  return { ...config, inputs: { primary: { kind: "http-html" as const, url } } };
}

const assuranceLine = (code: string, label: string, amount: string) => ({ code, label, amount });

function manifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    schemaVersion: 1,
    product: "AUDX",
    profile: "audx-v1",
    officialIndexUrl: audxIndex,
    reportUrl: audxReport,
    ...pdfPin(),
    reportDate: "2026-06-30",
    reportAsOf: "2026-06-30T23:59:00+11:00",
    reportTimeZone: "AEDT",
    attestor: "Aura Partners",
    engagement: "Independent limited assurance",
    conclusion: "nothing-came-to-attention",
    assuranceTier: "independent-assurance",
    unit: "AUD",
    assets: [assuranceLine("cash", "Cash", "101.00")],
    liabilities: [assuranceLine("supply", "Supply", "100.00")],
    reportedAssetTotal: "101.00",
    computedAssetTotal: "101.00",
    reportedLiabilityTotal: "100.00",
    extraction: { tool: "test", parserVersion: "test", normalizedTextSha256: "0".repeat(64), pageCount: 1 },
    ...overrides,
  };
}

/** EUROP's reviewed headline carries a 0.41 sub-unit rounding gap over its asset rows. */
const europManifest = (overrides: Partial<Manifest> = {}) => manifest({
  product: "EUROP",
  profile: "europ-v1",
  unit: "EUR",
  assets: [assuranceLine("cash", "Cash", "2300280.35"), assuranceLine("cash-equivalents", "Cash equivalents", "4899995.78")],
  reportedAssetTotal: "7200276.54",
  computedAssetTotal: "7200276.13",
  ...overrides,
});

function response(body: string | Uint8Array, finalUrl?: string): Response {
  const headers: Record<string, string> = typeof body === "string" ? { "content-type": "text/html" }
    : { "content-type": "application/pdf", "content-length": String(body.length) };
  const result = new Response(body, { headers });
  if (finalUrl) Object.defineProperty(result, "url", { value: finalUrl });
  return result;
}

function installFetch(options?: {
  pdf?: Uint8Array;
  rejectPdf?: boolean;
  indexFinalUrl?: string;
  pdfFinalUrl?: string;
}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/transparency")) {
      return response('<a href="/reviewed.pdf">June 2026 Report</a>', options?.indexFinalUrl);
    }
    if (options?.rejectPdf) throw new Error("network unreachable");
    return response(options?.pdf ?? PDF_BYTES, options?.pdfFinalUrl);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function verify(manifestOverride: Partial<Manifest> = {}) {
  return verifyIndependentAssuranceReport({
    manifest: manifest(manifestOverride), indexUrl: audxIndex, indexHost: "www.audxtoken.com",
    reportHosts: ["www.audxtoken.com"], profile: PROFILE, signal: sig(),
  });
}

/** Serve exactly the reviewed index and report URLs; any other request fails the test. */
function stubReviewedFetch(reviewed: Manifest, html: string, pdf: Uint8Array, label = "") {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === reviewed.officialIndexUrl) return response(html);
    if (url === reviewed.reportUrl) return response(pdf);
    throw new Error(`unexpected ${label} request ${url}`);
  }));
}

const ROUTED_ASSURANCE_COINS = ["xsgd-straitsx", "xusd-straitsx", "audx-aussie-dollar-token"] as const;

function routedAssuranceCoin(id: (typeof ROUTED_ASSURANCE_COINS)[number]) {
  const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === id);
  if (!coin?.liveReservesConfig) throw new Error(`missing routed assurance config for ${id}`);
  return coin;
}

const audxCoin = () => routedAssuranceCoin("audx-aussie-dollar-token");

function assuranceCandidate(product: "XSGD" | "XUSD" | "AUDX", url: string, date: string): string {
  const [year, month, day] = date.split("-");
  const monthName = new Date(Date.UTC(Number(year), Number(month) - 1, 1))
    .toLocaleString("en", { month: "long", timeZone: "UTC" });
  const label = product === "AUDX"
    ? `${product} assurance report ${date}`
    : `${product} SCS Reserve Account Report (${day} ${monthName} ${year})`;
  return anchor(url, label);
}

const fiddViewer = (id: string, month: string) =>
  `https://fwc.widen.net/s/${id}/fidelity-digital-assets---fidd-reserve-attestation-report---${month}`;
const fiddHtml = (month: string) => {
  const file = `Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---${month}.pdf`;
  return `<html><head><title>${file}</title></head><body><a id="download" href="/content/ugpzsop1fk/original/${file}?u=5lvvtn&amp;download=true">Download</a></body></html>`;
};

function indexCase<A extends string, P extends IndependentAssuranceProduct>(
  issuer: A, coinId: string, product: P, newerLink: string, html = indexFixture(`${issuer}-independent-assurance.html`),
) {
  return { adapter: `${issuer}-independent-assurance` as const, coinId, product, html, newerHtml: html + newerLink };
}

function assuranceFenceCases() {
  const ausd = getManifest("AUSD");
  const agoraReviewed =
    `https://fdr-prod-docs-files-public.s3.us-east-1.amazonaws.com${new URL(ausd.reportUrl).pathname}?X-Amz-Signature=fixture`;
  const november = fiddViewer("gmbclftp8p", "november");
  const december = fiddViewer("nextreport", "december");
  const fiddIndex = `<h5 class="coh-accordion-title"><a href="#y2026">2026</a></h5><div id="y2026">${anchor(november, "November")}</div>`;
  const fiddNewerIndex = fiddIndex.replace("</div>", anchor(december, "December") + "</div>");
  const auddHost = "https://www.audd.digital";
  // The issuer retired this WordPress index for /documents/assurance/; one link
  // per legacy filename shape keeps the date parser's older forms covered.
  const auddLegacyIndex = [
    `${auddHost}/wp-content/uploads/2026/10/AUDC-Agreed-upon-procedures-report-Sep26_.pdf`,
    "https://cdn.audd.digital/dam/reports/AUDC+Agreed+upon+procedures+report+Jul26_.pdf",
    `${auddHost}/wp-content/uploads/2025/10/AUDC-Agreed-upon-procedures-report-Sept25.pdf`,
    `${auddHost}/wp-content/uploads/2025/09/AUDC-Agreed-upon-procedures-report-Aug-25.pdf`,
    `${auddHost}/wp-content/uploads/2024/10/AUDC-Agreed-upon-procedures-report-Sept-2024.pdf`,
    `${auddHost}/wp-content/uploads/2024/10/AUDC-Agreed-upon-procedures-report-AUG24.pdf`,
  ].map((href) => anchor(href, "Report")).join("");
  const auddLegacyReport = `${auddHost}/wp-content/uploads/2026/12/202611_AUDC-Agreed-upon-procedures-report-Nov26_.pdf`;
  return [
    indexCase("agora", "ausd-agora", "AUSD",
      anchor("https://files.buildwithfern.com/agora.docs.buildwithfern.com/new/docs/assets/2026%20Dec%20-%20Agora%20Dollar%20Reserve%20Report.pdf", "December"),
      anchor(agoraReviewed, "November")),
    indexCase("anchorage", "usat-tether", "USAT",
      anchor("https://learn.anchorage.com/12.31.26_USAT-Stablecoin-Attestation-Report.pdf", "Dec")),
    indexCase("anchorage", "usdpt-western-union", "USDPT",
      anchor("https://learn.anchorage.com/12.31.26_USDPT_Stablecoin_Attestation_Report.pdf", "Dec"), indexFixture("usdpt-independent-assurance.html")),
    {
      ...indexCase("audd", "audd-novatti", "AUDD",
        anchor(`${auddHost}/wp-content/uploads/2027/01/AUDC-Agreed-upon-procedures-report-Dec26_.pdf`, "December 2026"),
        auddLegacyIndex + anchor(auddLegacyReport, "November 2026")),
      reportUrl: auddLegacyReport,
    },
    indexCase("audd", "audd-novatti", "AUDD",
      anchor("/documents/assurance/2026-12-agreed-upon-procedures.pdf", "December 2026"), indexFixture("audd-independent-assurance.html.gz")),
    indexCase("cadd", "cadd-cad-digital", "CADD",
      anchor("https://drive.google.com/file/d/1DecFailsClosedPlaceholderID/view?usp=sharing", "December 2026 attestation")),
    indexCase("fdusd", "fdusd-first-digital", "FDUSD",
      '<div role="listitem" class="transparency-report_item w-dyn-item"><div>Dec 2026</div><a href="https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/cafe_Attestation%20Report%20on%20Reserves%20Account%20Dec.pdf">Download</a></div>'),
    indexCase("rlusd", "rlusd-ripple", "RLUSD", anchor("https://ripple.com/RLUSD_Reserve_Report_December_2026.pdf", "December")),
    indexCase("sbc", "sbc-brale", "SBC",
      anchor("https://brale.xyz/SBC-Stable-Coin-Reserve-Attestation-Report-10-2026.pdf", "October"),
      anchor(getManifest("SBC").reportUrl, "September")),
    {
      adapter: "fidd-independent-assurance", coinId: "fidd-fidelity", product: "FIDD",
      html: fiddIndex, newerHtml: fiddNewerIndex,
      options: { extraHtml: { [november]: fiddHtml("November"), [december]: fiddHtml("December") } },
    },
  ] as const;
}

describe("independent-assurance manifest framework", () => {
  it.each(assuranceFenceCases())(
    "$adapter keeps the reviewed index and redirect hosts fail-closed and lets a newer report reach the PDF gates",
    async (testCase) => {
      if ("reportUrl" in testCase && testCase.reportUrl) {
        pinManifest({ ...getManifest(testCase.product), reportUrl: testCase.reportUrl });
      }
      const options = "options" in testCase ? testCase.options : undefined;
      const verifyCase = (html: string, redirects = {}) =>
        verifyAssuranceIndex(testCase.adapter, testCase.coinId, testCase.product, html, { ...options, ...redirects });
      for (const html of [testCase.html, testCase.newerHtml]) {
        await expect(verifyCase(html)).rejects.toThrow("PDF byte length");
      }
      await expect(verifyCase(testCase.html, { indexRedirect: "https://unreviewed.example/index" }))
        .rejects.toThrow(/index response host .* is not in the reviewed allowlist/);
      await expect(verifyCase(testCase.html, { reportRedirect: "https://unreviewed.example/report.pdf" }))
        .rejects.toThrow(/PDF response host .* is not in the reviewed allowlist/);
    },
  );
  it.each([
    ["index", { indexFinalUrl: "https://unreviewed.example/index" }, 0, /index response host .* is not in the reviewed allowlist/],
    ["PDF", { pdfFinalUrl: "https://unreviewed.example/report.pdf" }, 1, /PDF response host .* is not in the reviewed allowlist/],
  ] as const)("rejects an unreviewed %s redirect and releases its body unread", async (_kind, options, call, error) => {
    const fetchMock = installFetch(options);
    await expect(verify()).rejects.toThrow(error);
    expect(((await fetchMock.mock.results[call]!.value) as Response).bodyUsed).toBe(true);
  });

  it.each(["IDR", "COP", "MXN"])("admits %s report amounts without assuming a token conversion", (unit) => {
    const report = ManifestSchema.parse({ ...manifest(), unit });
    expect(report.unit).toBe(unit);
    expect(report.nativeQuantityBasis).toBeUndefined();
  });

  it("reconciles Anzens at the examined minute and retains keyed USTB and cash classifications", async () => {
    const coin = ACTIVE_STABLECOINS.find((entry) => entry.id === "usda-anzens")!;
    const reviewed = getManifest("USDA");
    const config = coin.liveReservesConfig!;
    expect(config.adapter).toBe(USDA_INDEPENDENT_ASSURANCE_PROFILE.adapterName);
    pinManifest({ ...reviewed, ...pdfPin() });
    expect(coin.liveReservesConfig?.scoring?.maxSourceAgeSec).toBe(NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC);
    const html = anchor(reviewed.reportUrl, "Download latest report") + anchor(reviewed.reportUrl, "November");
    stubReviewedFetch(reviewed, html, PDF_BYTES);
    const read = () => fetchUsdaIndependentAssuranceReserves(coin, config, sig());
    await expect(fetchUsdaIndependentAssuranceReserves(coin, {
      ...config, inputs: { primary: { kind: "http-json", url: reviewed.officialIndexUrl } },
    }, sig())).rejects.toThrow("http-html");
    const result = await read();
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.parse("2026-11-30T23:59:00Z") / 1000,
      collateralizationRatio: 4470274 / 3929099,
    });
    expect(result.slices.map((row) => ({ ...row, pct: Number(row.pct.toFixed(8)) }))).toEqual(coin.reserves);
    const newer = anchor(reviewed.reportUrl.replace("2026-11", "2026-12"), "December");
    stubReviewedFetch(reviewed, html + newer, PDF_BYTES);
    expect((await read()).warnings?.[0]?.code).toBe("newer-unreviewed-report");
    stubReviewedFetch(reviewed, html + anchor(reviewed.reportUrl + "?revision=2", "November"), PDF_BYTES);
    await expect(read()).rejects.toThrow("duplicated");
    await expect(fetchUsdaIndependentAssuranceReserves({ ...coin, id: "usda-avalon" }, config, sig()))
      .rejects.toThrow("identity");
  });

  it("rejects an oversized index page before parsing it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response("x".repeat(1024 * 1024 + 1), audxIndex)));
    await expect(verify()).rejects.toThrow("Response body exceeded 1048576 bytes");
  });

  it.each(assuranceFenceCases())(
    "$adapter validates pinned bytes and publishes the reviewed product's measured assets",
    async (testCase) => {
      const reviewed = getManifest(testCase.product);
      pinManifest({
        ...reviewed,
        ...("reportUrl" in testCase && testCase.reportUrl ? { reportUrl: testCase.reportUrl } : {}),
        ...pdfPin(),
      });
      const original = assurance.reconcileIndependentAssuranceManifest;
      vi.spyOn(assurance, "reconcileIndependentAssuranceManifest").mockImplementation((manifest, options) =>
        original(manifest, options?.reviewedReport ? {
          ...options,
          reviewedReport: { ...options.reviewedReport, reportSha256: PDF_SHA256 },
        } : options));
      const options = "options" in testCase ? testCase.options : undefined;
      installAssuranceFetch(testCase.product, testCase.html, options);
      const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === testCase.coinId);
      if (!coin?.liveReservesConfig) throw new Error(`missing assurance config for ${testCase.coinId}`);
      const fetch = testCase.adapter === "fidd-independent-assurance" ? fetchFiddIndependentAssuranceReserves : fetchAdapter;
      const result = await fetch(coin, coin.liveReservesConfig, sig());
      expect(result.slices.length).toBeGreaterThan(0);
      expect(result.slices.reduce((total, slice) => total + slice.pct, 0)).toBeCloseTo(100, 5);
      expect(result.slices.every((slice) =>
        slice.sourceKey?.startsWith(`${testCase.adapter}:${testCase.product.toLowerCase()}:`),
      )).toBe(true);
      expect(result.metadata?.sourceTimestamp).toBe(assurance.independentAssuranceSourceTimestamp(reviewed));
      expect(result.metadata?.details).toMatchObject({
        assurance: { product: testCase.product, assets: reviewed.assets, liabilities: reviewed.liabilities },
      });
      if (testCase.product === "SBC" || testCase.product === "AUDD") {
        expect(result.warnings).toContainEqual(expect.objectContaining({
          code: "report-rounding-difference", severity: "info", effect: "info",
        }));
      }
      expect(validateAdapterOutput(result, {
        adapter: adapterDefinition(coin.liveReservesConfig.adapter, fetch),
        now: assurance.independentAssuranceSourceTimestamp(reviewed) + 60,
      }).valid).toBe(true);
      expect(result.warnings?.some((warning) => warning.code === "newer-unreviewed-report")).not.toBe(true);
      if (testCase.product === "AUDD") expect(result.warnings?.map(({ code }) => code)).toEqual(["report-rounding-difference"]);

      installAssuranceFetch(testCase.product, testCase.newerHtml, options);
      const newer = await fetch(coin, coin.liveReservesConfig, sig());
      expect(newer.slices).toEqual(result.slices);
      expect(newer.metadata?.sourceTimestamp).toBe(result.metadata?.sourceTimestamp);
      expect(newer.warnings).toContainEqual(expect.objectContaining({
        code: "newer-unreviewed-report", severity: "warning", effect: "degraded",
        message: expect.stringContaining(`publishing the reviewed ${reviewed.reportDate} report`),
      }));
    },
  );

  it("rejects specialized keys and invalid product bindings before reading upstream", async () => {
    const coin = audxCoin();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(fetchAdapter(coin, {
      ...coin.liveReservesConfig!,
      adapter: "gemini-independent-assurance",
    }, sig())).rejects.toThrow();
    await expect(fetchAdapter(coin, {
      ...coin.liveReservesConfig!,
      adapter: "agora-independent-assurance",
      params: { ...coin.liveReservesConfig!.params, product: "AUDX" },
    }, sig())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["08/09/2026", "08.09.2026"])(
    "rejects AUDX's ambiguous numeric report date %s",
    async (ambiguousDate) => {
      const reviewed = getManifest("AUDX");
      const html = `<a href="${reviewed.reportUrl}">31 July 2026 report</a>` +
        `<a href="https://www.audxtoken.com/reports/report-${ambiguousDate}.pdf">AUDX report</a>`;
      await expect(
        verifyAssuranceIndex("audx-independent-assurance", "audx-aussie-dollar-token", "AUDX", html),
      ).rejects.toThrow("ambiguous report date");
    },
  );

  it.each([200, 429])("drains the AUDX index 429 before retrying once and receiving HTTP %s", async (status) => {
    vi.useFakeTimers();
    const coin = audxCoin();
    const reviewed = getManifest("AUDX");
    pinManifest({ ...reviewed, ...pdfPin() });
    const limited = new Response("rate limited", { status: 429, headers: { "Retry-After": "2" } });
    const index = assuranceCandidate("AUDX", reviewed.reportUrl, reviewed.reportDate);
    const fetch = vi.fn().mockResolvedValueOnce(limited)
      .mockResolvedValueOnce(new Response(index, { status, headers: { "Retry-After": "1" } }))
      .mockResolvedValueOnce(new Response(PDF_BYTES));
    vi.stubGlobal("fetch", fetch);
    const result = fetchAdapter(coin, coin.liveReservesConfig!, sig());
    const settled = status === 200
      ? expect(result).resolves.toMatchObject({ slices: [expect.objectContaining({ pct: 100 })] })
      : expect(result).rejects.toThrow("HTTP 429");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(limited.bodyUsed).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch.mock.calls[1]?.[0]).toBe(reviewed.officialIndexUrl);
    await vi.advanceTimersByTimeAsync(3_000);
    await settled;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      reviewed.officialIndexUrl, reviewed.officialIndexUrl, ...(status === 200 ? [reviewed.reportUrl] : []),
    ]);
  });

  it.each([
    ["audx-aussie-dollar-token", 403, "1", 0],
    ["xsgd-straitsx", 403, "1", 0],
    ["xusd-straitsx", 403, "1", 0],
    ["audx-aussie-dollar-token", 500, "1", 0],
    ["audx-aussie-dollar-token", 429, "4", 0],
    ["audx-aussie-dollar-token", 429, "2", 1_000],
    ["cadd-cad-digital", 429, "1", 0],
  ] as const)("does not retry %s HTTP %s with Retry-After %s and deadline offset %s", async (id, status, delay, timeLeft) => {
    vi.useFakeTimers();
    const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === id)!;
    const fetch = vi.fn(async () => new Response("rejected", { status, headers: { "Retry-After": delay } }));
    vi.stubGlobal("fetch", fetch);
    const result = fetchAdapter(coin, coin.liveReservesConfig!, sig(),
      timeLeft ? { attemptDeadlineMs: Date.now() + timeLeft } : undefined);
    const rejected = expect(result).rejects.toThrow("HTTP " + status);
    await vi.advanceTimersByTimeAsync(4_000);
    await rejected;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["agreed-upon-procedures", "issuer-attested"] as const)(
    "derives %s provenance and prevents independent publication",
    async (conclusion) => {
      const raw = { ...manifest(), conclusion, assuranceTier: undefined };
      const reviewed = ManifestSchema.parse(raw);
      expect(reviewed.assuranceTier).toBe(conclusion);
      expect(ManifestSchema.safeParse({ ...raw, assuranceTier: "independent-assurance" }).success).toBe(false);
      pinManifest(reviewed);
      const fetchMock = installFetch();
      const coin = audxCoin();
      const config = coin.liveReservesConfig!;
      const read = () => fetchReserves(coin, config, sig(), CASH_PROFILE, AUDX_PARAMS);
      await expect(read()).rejects.toThrow("static-validated/issuer-attested");
      expect(fetchMock).not.toHaveBeenCalled();

      const descriptor = adapterMetadata.getLiveReserveAdapterMetadata(config.adapter)!;
      // The fixture fabricates an evidence class the registry never pairs with
      // this adapter key (the `key` literal pins the union member), so the
      // mocked definition is only reachable via an explicit assertion,
      // mirroring the keyed-params cast in live-reserve-adapters.ts.
      vi.spyOn(adapterMetadata, "getLiveReserveAdapterMetadata").mockReturnValue({
        ...descriptor, evidenceClass: "static-validated", sourceOriginClass: "issuer-attested",
      } as unknown as typeof descriptor);
      const result = await read();
      expect(result.slices).toEqual([cashSlice()]);
      expect(result.metadata).toMatchObject({ freshnessMode: "verified", collateralizationRatio: 1.01 });
    },
  );

  function readAudx(reviewed: Manifest, profile = CASH_PROFILE) {
    pinManifest(reviewed);
    installFetch();
    const coin = audxCoin();
    const config = htmlConfig(coin.liveReservesConfig!, reviewed.officialIndexUrl);
    return fetchReserves(coin, config, sig(), profile, AUDX_PARAMS);
  }

  it("joins renamed assurance categories by their source asset code", async () => {
    const coin = audxCoin();
    const result = await readAudx(manifest(), {
      ...PROFILE, classifications: { cash: { name: "Renamed bank reserve", risk: "very-low" } },
    });
    const meta = { ...coin, reserves: [{ ...coin.reserves![0]!, sourceKey: cashKey }] };
    const clock = Date.parse(`${coin.reserveReview!.reviewedAt}T12:00:00Z`) / 1000;
    const [classification] = buildReviewedReserveClassifications(result.slices, meta, clock);
    expect(classification).toMatchObject({
      assetClass: coin.reserves![0]!.assetClass,
      issuerOrObligorKey: coin.reserves![0]!.issuerOrObligor,
    });
    expect(classification?.classificationKey).toMatch(/^registry-reviewed:/);
  });

  it.each(["200", "0", "-1"])("publishes reported liability %s with degraded evidence", async (liability) => {
    const reviewed = manifest({ liabilities: [assuranceLine("supply", "Supply", liability)], reportedLiabilityTotal: liability });
    const result = await readAudx(reviewed);
    expect(result.slices).toEqual([cashSlice()]);
    expect(result.metadata?.collateralizationRatio).toBe(liability === "200" ? 0.505 : undefined);
    expectAdapterWarning(result, "reserve-undercollateralized", "degraded");
    expect(reconcile(reviewed)).toMatchObject({
      reserveShortfall: liability === "200" ? "99" : "0",
      nonPositiveLiabilityCodes: liability === "200" ? [] : ["supply"],
    });
  });

  it.each(["assets", "liabilities"] as const)("rejects malformed %s rows", (field) => {
    const reviewed = manifest();
    reviewed[field][0].amount = "not-a-decimal";
    expect(() => reconcile(reviewed)).toThrow("not a decimal string");
  });

  it("fails closed when the official PDF is unreachable", async () => {
    const fetchMock = installFetch({ rejectPdf: true });
    await expect(verify()).rejects.toThrow("network unreachable");
    expect(fetchMock).toHaveBeenNthCalledWith(2, audxReport, expect.any(Object));
  });

  it.each([
    ["XSGD", straitsxProfile("XSGD"), "straitsx-independent-assurance-xsgd.html.gz"],
    ["XUSD", straitsxProfile("XUSD"), "straitsx-independent-assurance-xusd.html.gz"],
    ["USDGO", USDGO_PROFILE, "usdgo-transparency.html"],
  ] as const)("accepts the trimmed real %s index shape before verifying PDF bytes", async (product, profile, fixture) => {
    await expect(verifyFixtureIndex(product, profile, fixture)).rejects.toThrow("PDF byte length");
  });

  function verifyEurop(...extra: string[]) {
    const urls = [getManifest("EUROP").reportUrl, ...extra];
    const media = JSON.stringify(urls.map((source_url) => ({ source_url })));
    return verifyFixtureIndex("EUROP", EUROP_PROFILE, "", media, extra.length > 0);
  }

  it("accepts EUROP's official WordPress media index before verifying PDF bytes", async () => {
    await expect(verifyEurop()).rejects.toThrow("PDF byte length");
  });

  it("fails closed when EUROP's media index publishes a newer report", async () => {
    await expect(verifyEurop(
      "https://schuman.io/wp-content/uploads/2026/10/SALVUS_Attestation_relative_au_nombre_de_jetons_EUROP_30_09_2026.pdf",
    )).resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-09-30" } });
  });

  it("treats a differently separated Salvus attestation letter as an EUROP report candidate", async () => {
    const letter = "https://schuman.io/wp-content/uploads/2026/10/2026.09.30-Schuman-_-Salvus-Attestation_Letter-Signed-All.pdf";
    const auditorReport = "https://schuman.io/wp-content/uploads/2026/10/2026.10.01-Salvus-Rapport_Commissiaires_Comptes.pdf";
    expect(isEuropReportCandidate(letter)).toBe(true);
    expect(isEuropReportCandidate(auditorReport)).toBe(false);
    await expect(verifyEurop(letter, auditorReport))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-09-30", reportUrl: letter } });
  });

  it("ignores an unrelated StraitsX whitepaper and reports a newer XSGD report as unreviewed", async () => {
    const fixture = "straitsx-independent-assurance-xsgd.html.gz";
    await expect(verifyFixtureIndex("XSGD", straitsxProfile("XSGD"), fixture)).rejects.toThrow("PDF byte length");

    const withNewReport = indexFixture(fixture) +
      '<button data-gated-asset="XSGD Attestation Report December 2026" data-gated-url="https://cdn.prod.website-files.com/6119d1f2b05f8e65b1739721/XSGD_SCS_Reserve_Account_Report_(31_December_2026).pdf"></button>';
    await expect(
      verifyFixtureIndex("XSGD", straitsxProfile("XSGD"), fixture, withNewReport, true),
    ).resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-12-31" } });
  });

  it("still fails closed when the USDGO family has two reports for the reviewed latest date", async () => {
    const fixture = "usdgo-transparency.html";
    const ambiguous = indexFixture(fixture) +
      '<a href="https://learn.anchorage.com/11.30.26_USDGO-Stablecoin-Attestation-Report-revised.pdf">Nov revised</a>';
    await expect(
      verifyFixtureIndex("USDGO", USDGO_PROFILE, fixture, ambiguous),
    ).rejects.toThrow("reviewed report URL is missing or duplicated");
  });

  it.each(ROUTED_ASSURANCE_COINS)(
    "%s dispatches through the exported adapter and preserves every fail-closed gate",
    async (coinId) => {
      const coin = routedAssuranceCoin(coinId);
      const config = coin.liveReservesConfig!;
      const product = coin.symbol.toUpperCase() as "XSGD" | "XUSD" | "AUDX";
      const reviewed = getManifest(product);
      const reviewedCandidate = assuranceCandidate(product, reviewed.reportUrl, reviewed.reportDate);
      const nextYear = Number(reviewed.reportDate.slice(0, 4)) + 1;
      const nextDate = `${nextYear}-07-31`;
      const newerUrl = new URL(
        product === "AUDX"
          ? `report-${nextDate}.pdf`
          : `${product}-SCS-Reserve-Account-Report-31-July-${nextYear}.pdf`,
        reviewed.reportUrl,
      ).toString();
      const newerCandidate = assuranceCandidate(product, newerUrl, nextDate);
      const duplicateUrl = new URL(`alternate-${product}-${reviewed.reportDate}.pdf`, reviewed.reportUrl).toString();
      const duplicateCandidate = assuranceCandidate(product, duplicateUrl, reviewed.reportDate);

      const cases = [
        { name: "hash mismatch", config, html: reviewedCandidate, pdf: new Uint8Array(reviewed.reportByteLength), error: "SHA-256" },
        {
          name: "URL/host drift",
          config: { ...config, inputs: { ...config.inputs, primary: { kind: "http-html" as const, url: "https://example.com/drift" } } },
          html: reviewedCandidate,
          pdf: PDF_BYTES,
          error: "configured index URL is not the reviewed official index",
        },
        { name: "missing reviewed URL", config, html: "<p>No reports</p>", pdf: PDF_BYTES, error: "reviewed report URL is missing or duplicated" },
        { name: "newer unreviewed report", config, html: reviewedCandidate + newerCandidate, pdf: PDF_BYTES, error: "PDF byte length" },
        { name: "duplicate latest date", config, html: reviewedCandidate + duplicateCandidate, pdf: PDF_BYTES, error: "reviewed report URL is missing or duplicated" },
      ];

      for (const testCase of cases) {
        stubReviewedFetch(reviewed, testCase.html, testCase.pdf, testCase.name);
        await expect(fetchAdapter(coin, testCase.config, sig()), testCase.name)
          .rejects.toThrow(testCase.error);
      }
    },
  );

  it("keeps stale verified reports out of score-grade state", () => {
    const adapter = adapterDefinition("audx-independent-assurance");
    const result = validateAdapterOutput(
      { slices: [{ name: "Cash", pct: 100, risk: "very-low" }], metadata: { sourceTimestamp: 1782824340, freshnessMode: "verified" } },
      { adapter: adapter!, now: 1786666166 + 4_000_001 },
    );
    expect(result.valid).toBe(true);
    expectAdapterWarning(result, "stale-source-data", "degraded");
  });

  function expectMissingLiability(reviewed: Manifest, code: string) {
    const liabilities = reviewed.liabilities.filter((row) => row.code !== code);
    expect(() => reconcile({ ...reviewed, liabilities })).toThrow(/liability total .* does not match manifest/);
  }

  it("fails reconciliation when a positive StraitsX liability is omitted", () => {
    for (const product of ["XUSD", "XSGD"] as const) {
      const reviewed = getManifest(product);
      expect(reconcile(reviewed)).toMatchObject({ reportedAssetDifference: "0", reportedLiabilityDifference: "0" });
      // Zero-supply chains stay out of the rows: a non-positive liability publishes degraded.
      expectUniqueLiabilities(reviewed);
      expectMissingLiability(reviewed, "sol");
    }
    expectMissingLiability(getManifest("XSGD"), "xlayer");
  });

  it("allows EUROP's reviewed sub-unit headline rounding difference", () => {
    const base = europManifest({
      reportDate: "2026-06-30",
      reportAsOf: "2026-06-30T08:00:00Z",
      liabilities: [assuranceLine("circulation", "Circulation", "6840292.27")],
      reportedLiabilityTotal: "6840292.27",
    });
    const result = reconcile(base, { reportedAssetTotalTolerance: { absolute: "1", relativePpm: 1 } });
    expect(result.collateralizationRatio).toBeGreaterThan(1);
    expect(result.reportedAssetDifference).toBe("0.41");
    expect(ManifestSchema.safeParse(base).success).toBe(true);
  });

  it("publishes no EUROP ratio while the report omits issuance chains", () => {
    const base = europManifest({ liabilities: [assuranceLine("circulation", "Circulation", "6840292.27")], reportedLiabilityTotal: "6840292.27" });
    const { omittedLiabilityChains } = EUROP_PROFILE;
    const build = (omitted?: readonly string[]) => buildIndependentAssuranceReserveResult({
      slices: [], manifest: base, reconciliation: reconcile(base, EUROP_PROFILE.reconciliation),
      verifiedResponseUrl: base.reportUrl, verifiedByteLength: 1, sourceTimestamp: 1, omittedLiabilityChains: omitted,
    });
    expect(omittedLiabilityChains).toEqual(["XRPL", "Solana"]);
    expect(build().metadata).toHaveProperty("collateralizationRatio");
    expect(build(omittedLiabilityChains).metadata).not.toHaveProperty("collateralizationRatio");
    expect(build(omittedLiabilityChains).warnings).toContainEqual(expect.objectContaining({
      code: "report-liability-chains-omitted", severity: "info", message: expect.stringContaining("XRPL and Solana"),
    }));
  });

  it("rejects a zero reported asset total before computing a relative difference", () => {
    const zeroAssets = manifest({ assets: [assuranceLine("cash", "Cash", "0")], computedAssetTotal: "0", reportedAssetTotal: "0" });
    expect(() => reconcile(zeroAssets))
      .toThrow("reported asset total must be greater than zero");
  });

  it("rejects an EUROP asset discrepancy outside the reviewed tolerance", () => {
    expect(() => reconcile(europManifest(), {
      reportedAssetTotalTolerance: { absolute: "0.4", relativePpm: 1 },
    })).toThrow(/reported asset total differs/);
  });

  const catena = (date: string) => `261001 Catena Reserve Verification Report as at ${date} 2026.pdf`;
  const audmUrl = (file: string) => `https://cdn.prod.website-files.com/${encodeURIComponent(file)}`;
  const verifyAudm = (html: string, newer = false) => verifyFixtureIndex("AUDM", AUDM_PROFILE, "", html, newer);
  it.each([
    ["reserve-verification-report-2026-09-30.pdf", "Supply Reporting (Monthly)", "2026-09-30"],
    ["reserve-verification-report-2026-09-31.pdf", "Supply Reporting (Monthly)", null],
    ["reserve-verification-report-2026-09-30.pdf", "as at 1st October 2026", null],
    [catena("30th Sept"), "", "2026-09-30"],
    ["261001 Catena Reserve Verification Report.pdf", "Verification of AUDM Reserves as at 30th September 2026", "2026-09-30"],
    ["260901 Catena Reserve Verification Report as at 1st September 2026.pdf", "", "2026-09-01"],
    [catena("30th Sept"), "as at 1st October 2026", null],
    [catena("31st Sept"), "", null],
    ["Reserve Verification Report.pdf", "", null],
    [catena("September"), "", null],
  ])("uses an unambiguous AUDM reserve period for %s", (fileName, text, expected) => {
    expect(AUDM_PROFILE.reportDateFromCandidate(audmUrl(fileName), text)).toBe(expected);
  });

  it("recognizes the migrated AUDM monthly report without treating the quarterly AUP as that report", () => {
    expect(AUDM_PROFILE.isReportCandidate(
      "https://docs.macropod.com/legal/reserve-verification-report-30th-november-2026.pdf", "Supply Reporting (Monthly)",
    )).toBe(true);
    expect(AUDM_PROFILE.isReportCandidate(
      "https://docs.macropod.com/legal/agreed-upon-procedures-report-2026-06.pdf", "Independent Quarterly Reconciliation",
    )).toBe(false);
  });

  it("verifies the migrated AUDM monthly index before checking exact report bytes", async () => {
    const reviewed = getManifest("AUDM");
    // The live index dates the ordinal-filename link through its anchor label.
    const html = `<a href="${reviewed.reportUrl}">Supply Reporting (Monthly)Monthly reports detailing supply, reserves, and issued tokens. Latest: as at 30 November 2026.</a>
      <a href="https://docs.macropod.com/legal/agreed-upon-procedures-report-2026-06.pdf">Independent Quarterly Reconciliation</a>`;
    await expect(verifyAudm(html)).rejects.toThrow("PDF byte length");
    await expect(verifyAudm(
      `${html}<a href="https://docs.macropod.com/legal/reserve-verification-report-2026-12-31.pdf">Monthly report</a>`, true))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-12-31" } });
  });

  const septemberReport = "Reserve Verification Report as at 30th Sept 2026.pdf";
  it.each([
    ["ambiguous", septemberReport, "as at 1st October 2026"],
    ["mixed ISO", septemberReport, "as at 2026-10-01"],
    ["mixed malformed", septemberReport, "as at 1st Octember 2026"],
    ["mixed incomplete", septemberReport, "as at September 2026"],
    ["missing", "Reserve Verification Report.pdf", "Monthly report"],
  ])("rejects an AUDM index with a %s reserve date", async (_label, fileName, text) => {
    const reviewed = getManifest("AUDM");
    await expect(verifyAudm(monthlyAnchor(reviewed.reportUrl) + anchor(audmUrl(fileName), text)))
      .rejects.toThrow("ambiguous report date");
  });

  const issuerAttestedCoin = (coinId: "brlv-crown" | "audm-macropod") => {
    const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === coinId);
    if (!coin?.liveReservesConfig) throw new Error(`missing issuer-attested config for ${coinId}`);
    return { coin, config: coin.liveReservesConfig, product: coin.symbol.toUpperCase() as "BRLV" | "AUDM" };
  };

  it.each(["brlv-crown", "audm-macropod"] as const)(
    "binds %s to a static-validated/issuer-attested descriptor and reconciles every liability",
    (coinId) => {
      const { config, product } = issuerAttestedCoin(coinId);
      expect(config.adapter).toBe("issuer-attested-report");

      const descriptor = adapterDefinition("issuer-attested-report");
      expect(descriptor?.evidenceClass).toBe("static-validated");
      expect(adapterMetadata.getLiveReserveAdapterMetadata("issuer-attested-report")?.sourceOriginClass).toBe("issuer-attested");

      const reviewed = getManifest(product);
      expect(reviewed.conclusion).toBe("issuer-attested");
      expect(reviewed.assuranceTier).toBe("issuer-attested");
      expect(reviewed.liabilities.length).toBeGreaterThan(0);
      expect(reconcile(reviewed)).toMatchObject({
        reportedAssetDifference: "0", reportedLiabilityDifference: "0",
        reserveShortfall: "0", nonPositiveLiabilityCodes: [],
      });
    },
  );

  it.each(["brlv-crown", "audm-macropod"] as const)(
    "dispatches %s through the exported adapter and classifies measured slices",
    async (coinId) => {
      const { coin, config, product } = issuerAttestedCoin(coinId);
      const reviewed = { ...getManifest(product), ...pdfPin() };
      pinManifest(reviewed);
      stubReviewedFetch(reviewed, monthlyAnchor(reviewed.reportUrl), PDF_BYTES);
      const result = await fetchAdapter(coin, config, sig());
      expect(result.metadata).toMatchObject({ freshnessMode: "verified" });
      expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1);
      if (product === "AUDM") {
        expect(result.metadata?.collateralizationRatio).toBe(3486912.78 / 3485797.79);
        expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-11-30T23:59:59+10:00") / 1000);
        expect(result.warnings ?? []).toEqual([]);
      }
      expect(result.slices.length).toBeGreaterThan(0);
      expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeGreaterThan(99);
    },
  );

  it("pins BRLV NT-12/2026 to 2026-12-03 while dating any new Dec 2026 hash to month end", async () => {
    const reviewed = getManifest("BRLV");
    expect(brlvReportDate(reviewed.reportUrl)).toBe("2026-12-03");
    const futureDec = "https://dfg4lo8c2lfcn.cloudfront.net/report_brlv_12_2026_pt_deadbeef00.pdf";
    expect(brlvReportDate(futureDec)).toBe("2026-12-31");
    await expect(verifyFixtureIndex("BRLV", BRLV_INDEPENDENT_ASSURANCE_PROFILE, "",
      `<a href="${reviewed.reportUrl}">December 2026</a><a href="${futureDec}">December 2026 EOM</a>`, true,
    )).resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-12-31", reportUrl: futureDec } });
  });
});

/** Sum decimal strings in minor units without using production decimal helpers. */
function minorUnitsSum(values: readonly string[]): bigint {
  return values.reduce((sum, value) => {
    const [whole, fraction = ""] = value.split(".");
    return sum + BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
  }, 0n);
}

describe("assurance adapter descriptor provenance", () => {
  it("derives evidence and origin classes from every bound assurance manifest tier", () => {
    const products = new Set<IndependentAssuranceProduct>();
    for (const adapterKey of Object.keys(INDEPENDENT_ASSURANCE_ADAPTERS)) {
      const definition = adapterMetadata.getLiveReserveAdapterMetadata(adapterKey);
      expect(definition, `missing descriptor for ${adapterKey}`).not.toBeNull();
      let boundCoins = 0;
      for (const coin of ACTIVE_STABLECOINS) {
        if (coin.liveReservesConfig?.adapter !== adapterKey) continue;
        boundCoins += 1;
        const product = (coin.liveReservesConfig.params as { product: IndependentAssuranceProduct }).product;
        products.add(product);
        const manifest = getManifest(product);
        const independent = manifest.assuranceTier === "independent-assurance";
        expect({
          adapter: adapterKey, product, evidenceClass: definition!.evidenceClass, sourceOriginClass: definition!.sourceOriginClass,
        }).toEqual({
          adapter: adapterKey,
          product,
          evidenceClass: independent ? "independent" : "static-validated",
          sourceOriginClass: independent ? "independent-assurance" : "issuer-attested",
        });
        expect(definition!.primaryInputKinds).toContain(coin.liveReservesConfig.inputs.primary.kind);
      }
      expect(boundCoins, `no active coin is bound to ${adapterKey}`).toBeGreaterThan(0);
    }
    expect(products.size).toBeGreaterThan(0);
  });
});

const agoraManifest = getManifest("AUSD");
const agoraProfile = AGORA_INDEPENDENT_ASSURANCE_PROFILE;
// Agora returns prepared HTML only; it reports no out-of-band newer entry.
const prepareAgora = async (html: string) =>
  (await agoraProfile.prepareIndexHtml!(html, sig())) as string;
const agoraSignedReport = agoraManifest.reportUrl.replace("files.buildwithfern.com", "fdr-prod-docs-files-public.s3.us-east-1.amazonaws.com") + "?X-Amz-Signature=abcd";
const agoraFixture = "agora-transparency-2026-09-30-august.html.gz";
const agoraFern = `/_fern-files${new URL(agoraManifest.reportUrl).pathname}`;
const agoraAnchor = (href: string) => `<a href="${href}">2026 Nov - Agora Dollar Reserve Report</a>`;
// The live index rotated to the November examination and dropped earlier links
// in previous captures; the frozen August capture plus the served November anchor reproduces it.
const agoraCurrentIndex = () => indexFixture(agoraFixture) + agoraAnchor(agoraFern);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Agora reviewed November examination", () => {
  it("parses Fern dates across report naming conventions", () => {
    expect(agoraProfile.isReportCandidate("/Agora%20Dollar%20Reserve%20Report.pdf", "100% backed")).toBe(true);
    const date = agoraProfile.reportDateFromCandidate!;
    expect(date("https://x/2026%20Jul%20-%20Agora%20Dollar%20Reserve%20Report.pdf", "2026 Jul - Agora Dollar Reserve Report")).toBe("2026-07-31");
    expect(date("https://x/2026%20Jun%20-%20Agora%20Dollar%20Reserve%20Report.pdf", "")).toBe("2026-06-30");
    expect(date("https://x/Management%20Report%20on%20Agora%20Dollar%20and%20Reserve%20Assets%20as%20of%2012.31.25.pdf", "")).toBe("2025-12-31");
    expect(date("https://x/other.pdf", "")).toBeNull();
  });

  it("rewrites the signed reviewed report while keeping older transport links", async () => {
    const august = "https://fdr-prod-docs-files-public.s3.us-east-1.amazonaws.com/agora.docs.buildwithfern.com/444c4f3a9642d6a9149e8fa9736469cd03192f55cc7ff3d2326117b0397875b5/docs/assets/2026%20Aug%20-%20Agora%20Dollar%20Reserve%20Report.pdf?X-Amz-Signature=efgh";
    const may = "https://files.buildwithfern.com/agora.docs.buildwithfern.com/938a11767a399cc2cfd2a15efc4cdfab65a53e59402e61c9e166b5354b5c9673/docs/assets/2026%20May%20-%20Agora%20Dollar%20Reserve%20Report.pdf";
    const prepared = await prepareAgora([agoraSignedReport, august, may].map(href => `<a href="${href}">report</a>`).join("\n"));
    expect(collectPdfAnchors(prepared)).toEqual([
      { href: agoraManifest.reportUrl, text: "report" },
      { href: august, text: "report" },
      { href: may, text: "report" },
    ]);
  });

  it("accepts a single already-stable reviewed link", async () => {
    const prepared = await prepareAgora(agoraAnchor(agoraManifest.reportUrl));
    expect(collectPdfAnchors(prepared)).toEqual([{ href: agoraManifest.reportUrl, text: "2026 Nov - Agora Dollar Reserve Report" }]);
  });

  it("fails closed on the frozen July index because the November reviewed link is missing", async () => {
    await expect(prepareAgora(indexFixture("agora-transparency-2026-09-30.html.gz")))
      .rejects.toThrow("reviewed report link missing or ambiguous");
  });

  it("binds the official Fern index to the reviewed stable artifact", async () => {
    const prepared = await prepareAgora(agoraCurrentIndex());
    expect(collectPdfAnchors(prepared).filter(a => a.href === agoraManifest.reportUrl)).toEqual([
      { href: agoraManifest.reportUrl, text: "2026 Nov - Agora Dollar Reserve Report" },
    ]);
    expect(await prepareAgora(agoraAnchor(agoraSignedReport))).toContain(`href="${agoraManifest.reportUrl}"`);
  });

  it.each([
    "", agoraAnchor(agoraFern) + agoraAnchor(agoraManifest.reportUrl),
    agoraAnchor(agoraManifest.reportUrl.replace("files.buildwithfern.com", "example.com")),
    agoraAnchor(agoraFern.replace("fa620270", "00000000")),
  ])("fails closed on missing, duplicated or drifted reviewed identity", async html => {
    await expect(prepareAgora(html)).rejects.toThrow("reviewed report link missing or ambiguous");
  });

  it("reports a newer report as unreviewed and fails closed on undated candidates", async () => {
    const newer = "https://files.buildwithfern.com/2026%20Dec%20Agora%20Dollar%20Reserve%20Report.pdf";
    await expect(verifyFixtureIndex("AUSD", agoraProfile, agoraFixture, agoraCurrentIndex() + agoraAnchor(newer), true))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-12-31", reportUrl: newer } });
    await expect(verifyFixtureIndex("AUSD", agoraProfile, agoraFixture, agoraCurrentIndex() + '<a href="/Agora%20Dollar%20Reserve%20Report.pdf">Report</a>')).rejects.toThrow("ambiguous report date");
  });

  it("preserves measured categories and excludes created supply without asset netting", () => {
    expect(reconcile(agoraManifest, agoraProfile.reconciliation)).toMatchObject({
      computedAssetTotal: "152653061", liabilityTotal: "152031453", reportedAssetDifference: "1",
    });
    expect(agoraManifest.adjustments).toEqual([expect.objectContaining({ kind: "excluded-circulation", amount: "16966432" })]);
    expect(agoraManifest.adjustments![0]).not.toHaveProperty("alreadyNettedIntoAssets");
    expect(() => reconcile({ ...agoraManifest, reportedAssetTotal: "152653063" }, agoraProfile.reconciliation)).toThrow("reported asset total");
  });

  it("requires netted asset adjustments to declare their accounting treatment", () => {
    const adjustment = { code: "net-cash", label: "Net cash", amount: "-1", treatment: "Already deducted from asset row" };
    const accepts = (extra = {}) => ManifestSchema.safeParse({
      ...agoraManifest, adjustments: [{ ...adjustment, ...extra }],
    }).success;
    expect(accepts()).toBe(false);
    expect(accepts({ alreadyNettedIntoAssets: true })).toBe(true);
    expect(accepts({ kind: "excluded-circulation" })).toBe(true);
  });
});

function expectUniqueLiabilities(manifest: Manifest) {
  const codes = manifest.liabilities.map((row) => row.code);
  expect(new Set(codes).size).toBe(codes.length);
  for (const row of manifest.liabilities) expect(Number(row.amount)).toBeGreaterThan(0);
}

describe("anchorage-independent-assurance (Deloitte Anchorage examinations)", () => {
  it("reconciles November reserves with every chain's redeemable liabilities", () => {
    const manifest = getManifest("USAT");
    expect(manifest.assuranceTier).toBe("independent-assurance");
    expect(manifest.conclusion).toBe("unmodified");
    expect(manifest.attestorIdentification).toMatchObject({
      method: "reviewed-inference",
      evidence: [expect.any(String), expect.any(String)],
      reReviewTrigger: expect.any(String),
    });
    // The report clock is bound to the reviewed report date instead of a literal
    // that every new monthly report rewrites.
    expect(sourceTimestamp(manifest)).toBe(Date.parse(manifest.reportAsOf) / 1000);
    // Reconciliation itself enforces computed-total-equals-sum and the cent bound.
    expect(reconcile(manifest).reportedAssetDifference).toBe("0");
    // Independent bigint sum: assets total the manifest's computed total without
    // trusting the reconciler's own decimal sum.
    expect(minorUnitsSum(manifest.assets.map((row) => row.amount))).toBe(minorUnitsSum([manifest.computedAssetTotal]));
    expect(manifest.liabilities.map(({ code, amount }) => [code, amount])).toEqual([
      ["ethereum", "171916464"], ["celo", "227935"], ["avalanche", "2500009"],
    ]);
    expectUniqueLiabilities(manifest);
  });

  it("selects the reviewed USDPT report on the USDPT index and names a newer unreviewed report", async () => {
    const reviewed = getManifest("USDPT");
    const html =
      '<div class="accordion-dates-grid">' +
      '<a href="https://learn.anchorage.com/05.31.26_USDPT_Stablecoin_Attestation_Report_signed.pdf">May</a>' +
      '<a href="https://learn.anchorage.com/06.30.26_USDPT-Stablecoin-Attestation-Report.pdf">Jun</a>' +
      `<a href="${reviewed.reportUrl}">Nov</a>` +
      "</div>";
    const verifyUsdpt = (index: string, allowNewer?: boolean) => verifyFixtureIndex(
      "USDPT", USDPT_INDEPENDENT_ASSURANCE_PROFILE, "anchorage-independent-assurance.html", index, allowNewer,
    );
    await expect(verifyUsdpt(html)).rejects.toThrow("PDF byte length");
    const newerUrl = "https://learn.anchorage.com/12.31.26_USDPT-Stablecoin-Attestation-Report.pdf";
    await expect(verifyUsdpt(html.replace("</div>", `<a href="${newerUrl}">Dec</a></div>`), true))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-12-31", reportUrl: newerUrl } });
  });

});

describe("audd-independent-assurance (William Buck ASRS 4400 AUP)", () => {
  const manifest = getManifest("AUDD");

  it("reviews the November 2026 agreed-upon-procedures report and reconciles every chain's circulation", () => {
    expect(manifest.assuranceTier).toBe("agreed-upon-procedures");
    expect(sourceTimestamp(manifest)).toBe(1796083140);
    expect(reconcile(manifest, AUDD_PROFILE.reconciliation))
      .toMatchObject({
        computedAssetTotal: "10419563.29", liabilityTotal: "10258637.66", reportedAssetDifference: "0", reportedLiabilityDifference: "0.01",
      });
    for (const chain of ["stellar", "xrpl", "ethereum", "solana", "hedera", "base", "xdc", "redbelly", "arc"]) {
      expect(manifest.liabilities.some((row) => row.code === chain && Number(row.amount) > 0)).toBe(true);
    }
    expectUniqueLiabilities(manifest);
  });

  it("rejects discrepancies beyond the cent-rounding bound or relative cap", () => {
    for (const change of [
      { reportedLiabilityTotal: "10258637.72" }, { reportedLiabilityTotal: "10258637.60" },
      { liabilities: [assuranceLine("small", "Small circulation", "1.00")], reportedLiabilityTotal: "1.01" },
    ]) {
      expect(() => reconcile({ ...manifest, ...change }, AUDD_PROFILE.reconciliation))
        .toThrow("reported liability total differs");
    }
  });

  it("rejects a candidate whose date cannot be derived from its filename", async () => {
    const html = indexFixture("audd-independent-assurance.html.gz") +
      '<a href="https://www.audd.digital/wp-content/uploads/2026/10/AUDC-Agreed-upon-procedures-report-Undated.pdf">Undated</a>';
    await expect(verifyFixtureIndex(
      "AUDD", AUDD_PROFILE, "audd-independent-assurance.html.gz", html,
    )).rejects.toThrow("ambiguous report date");
  });

});

describe("cadd-independent-assurance (Baker Tilly CSAE 3000)", () => {
  it("reviews the November 30 2026 reasonable assurance report and reconciles CAD circulation across Base, Solana, Arc, Tempo and Ethereum", () => {
    const manifest = getManifest("CADD");
    expect(manifest.assuranceTier).toBe("independent-assurance");
    expect(manifest.conclusion).toBe("unmodified");
    expect(manifest.attestor).toBe("Baker Tilly WM LLP");
    expect(manifest.reportAsOf).toBe("2026-11-30T23:59:00Z");
    expect(reconcile(manifest)).toMatchObject({
      computedAssetTotal: "18949749.55", liabilityTotal: "18938972.52", reportedAssetDifference: "0", reportedLiabilityDifference: "0",
    });
    expect(manifest.assets).toEqual([assuranceLine("cad-cash", "Canadian Dollar Cash", "18949749.55")]);
    expect(manifest.liabilities).toHaveLength(1);
    const liability = manifest.liabilities[0];
    for (const chain of ["Base", "Solana", "Arc", "Tempo", "Ethereum"]) {
      expect(liability.label).toContain(chain);
    }
    expect(liability.amount).toBe("18938972.52");
  });

  it("rewrites Drive share links to direct downloads and dates candidates from anchor text", async () => {
    const prepared = await CADD_PROFILE.prepareIndexHtml!(
      indexFixture("cadd-independent-assurance.html"),
      sig(),
      undefined,
    );
    const reportUrl = getManifest("CADD").reportUrl;
    expect(prepared).not.toContain("view?usp=sharing");
    expect(prepared).toContain(reportUrl);
    const date = CADD_PROFILE.reportDateFromCandidate!;
    for (const [href, text, expected] of [
      ["", "June 2026 attestation", "2026-06-30"],
      ["", "July 2026 attestation", "2026-07-31"],
      ["", "August 2026 attestation", "2026-08-31"],
      ["", "September 2026 attestation", "2026-09-30"],
      ["https://drive.google.com/uc?export=download&id=1hfMxJ8EKihV395bAgHhZYtxhFvQ3oDwr&name=attestation.pdf", "October 2026 attestation", "2026-10-30"],
      ["https://drive.google.com/other.pdf", "October 2026 attestation", "2026-10-31"],
      [reportUrl, "November 2026 attestation", "2026-11-30"],
      ["", "Daily Reserve Ratio Reports", null],
    ] as const) expect(date(href, text), text).toBe(expected);
    expect(CADD_PROFILE.isReportCandidate("", "Daily Reserve Ratio Reports ")).toBe(false);
    expect(CADD_PROFILE.isReportCandidate("", "June 2026 attestation")).toBe(true);
  });

  it("rejects an attestation whose anchor text carries no date", async () => {
    const html = indexFixture("cadd-independent-assurance.html") +
      '<a href="https://drive.google.com/file/d/1AAAAAAA/view?usp=sharing">Attestation</a>';
    await expect(verifyFixtureIndex(
      "CADD", CADD_PROFILE, "cadd-independent-assurance.html", html,
    )).rejects.toThrow("ambiguous report date");
  });

});

const notionBlock = (id: string, type: string, title: string, extra = {}, fields = {}) =>
  ({ spaceId: "space", value: { value: { id, type, properties: { title: [[title]], ...extra }, ...fields } } });
const recordMap = <T>(block: T) => ({ recordMap: { block } });
const rootPage = () => recordMap({
  [pin.rootPageId]: notionBlock(pin.rootPageId, "page", pin.rootPageTitle, {}, { content: [...pin.rootContent] }),
});
const yearPage = (source: string = pin.attachmentSource, extra = {}) => recordMap({
  [pin.yearBlockId]: notionBlock(pin.yearBlockId, "header", pin.yearTitle),
  [pin.reportBlockId]: notionBlock(pin.reportBlockId, "file", pin.attachmentTitle, { source: [[source]] }),
  ...extra,
});

const SIGNED_URL = `https://file.notion.com/f/f/space/${pin.attachmentId}/Avenia_-_Transparency_Report_-_20261130_(Audit_Attestation).pdf?table=block&id=${pin.reportBlockId}&spaceId=space&expirationTimestamp=1792454400000&signature=signature`;
const BRLA_PDF_STUB = "%PDF-";

function brlaStubManifest() {
  return { ...getManifest("BRLA"), ...pdfPin(BRLA_PDF_STUB) };
}

const BRLA_INDEX_URL = "https://brladigital.notion.site/BRLA-Transparency-Page-238ba143aa2f4338902ee91ebe50298a";

function installBrlaFetch(options: { rootRecord?: unknown; yearRecord?: unknown; signedUrl?: string; indexUrl?: string } = {}) {
  const { rootRecord = rootPage(), yearRecord = yearPage(), signedUrl = SIGNED_URL, indexUrl = BRLA_INDEX_URL } = options;
  const loadPageChunkUrl = "https://brladigital.notion.site/api/v3/loadPageChunk";
  const signedFileUrlsUrl = "https://brladigital.notion.site/api/v3/getSignedFileUrls";
  return installAdapterNetwork({
    html: { [indexUrl]: "<html>official index</html>" },
    json: {
      [loadPageChunkUrl]: async (request: Request) => {
        const body = JSON.parse(await request.clone().text()) as { pageId?: string };
        const record = body.pageId === pin.rootPageId
          ? rootRecord
          : body.pageId === pin.yearBlockId
            ? yearRecord
            : recordMap({});
        return { json: record, url: request.url };
      },
      [signedFileUrlsUrl]: { json: { signedUrls: [signedUrl] }, url: signedFileUrlsUrl },
      [signedUrl]: new Response(BRLA_PDF_STUB, { headers: { "content-type": "application/pdf" } }),
    },
  });
}

function discover(options?: Parameters<typeof installBrlaFetch>[0]) {
  installBrlaFetch(options);
  return verifyBrlaNotionDiscovery({
    manifest: getManifest("BRLA"), indexUrl: BRLA_INDEX_URL, indexHost: "brladigital.notion.site",
    reportHosts: ["file.notion.so", "file.notion.com"], signal: AbortSignal.timeout(1000),
  });
}

describe("BRLA Notion reviewed discovery", () => {
  it("resolves the reviewed November report through pinned block identity", async () => {
    const result = await discover();
    expect(result.signedUrl).toBe(SIGNED_URL);
    expect(result.sourceTimestamp).toBe(Math.floor(Date.parse("2026-11-30T21:00:00-03:00") / 1000));
  });

  it("retains the original examined instant, conclusion and exact November artifact", () => {
    const manifest = getManifest("BRLA");
    expect(manifest).toMatchObject({
      reportDate: "2026-11-30",
      reportAsOf: "2026-11-30T21:00:00-03:00",
      reportIssuedAt: "2026-12-16T23:59:00-03:00",
      conclusion: "unmodified",
      assuranceTier: "independent-assurance",
      reportSha256: "af7d4bd14a8efe490b37ca04e03992f3ee5e14895a25570c9342a0dad92e6cd5",
      reportByteLength: 785246,
      extraction: { pageCount: 6 },
    });
    expect(manifest.reportUrl).toContain("/5f03eeae-db0f-459d-9ba4-1a871d77a170/");
    expect(pin.reportBlockId).toBe("43e7f28f-0ae4-81de-bd97-db568807e754");
    expect(pin.attachmentId).toBe("5f03eeae-db0f-459d-9ba4-1a871d77a170");
    expect(manifest.assets.map(({ amount }) => amount)).toEqual(["627746.13", "6583113.36", "15.77", "340597450.97", "5339558.16"]);
  });

  const brlaCoin = () => ACTIVE_STABLECOINS.find(({ id }) => id === "brla-brla-digital")!;
  const fetchBrlaBook = () => {
    installBrlaFetch();
    const coin = brlaCoin();
    return fetchBrlaIndependentAssuranceReserves(coin, coin.liveReservesConfig!, AbortSignal.timeout(1000));
  };

  it("admits the reconciled cash-only report through the bound adapter", async () => {
    const coin = brlaCoin();
    pinManifest(brlaStubManifest());
    const result = await fetchBrlaBook();
    expect(coin.reserves).toHaveLength(5);
    expect(new Set(coin.reserves!.map(({ issuerOrObligor }) => issuerOrObligor)).size).toBe(5);
    expect(result.slices).toMatchObject(coin.reserves!.map(({ pct, ...slice }) => ({ ...slice, pct: expect.closeTo(pct, 7) })));
    expect(Math.max(...result.slices.map(({ pct }) => pct))).toBeCloseTo(96.44612527, 7);
    expect(result.warnings).toBeUndefined();
  });

  it("admits September's repo sleeve only when it reconciles", async () => {
    const manifest = brlaStubManifest();
    const repo = { code: "repurchase-agreements", label: "Overnight repurchase agreements", amount: "60103684.97" };
    pinManifest({
      ...manifest,
      assets: [assuranceLine("cash-and-cash-equivalents", "Cash or Equivalent", "72064692.29"), repo],
      liabilities: [assuranceLine("polygon", "Polygon Chain BRLA redeemable tokens", "129478160.68")],
      reportedAssetTotal: "132168377.26",
      computedAssetTotal: "132168377.26",
      reportedLiabilityTotal: "129478160.68",
    });
    const { slices, warnings } = await fetchBrlaBook();
    expect(slices[0]).toMatchObject({ pct: expect.closeTo(54.524913, 6), assetClass: "cash" });
    expect(slices[1]).toMatchObject({
      pct: expect.closeTo(45.475087, 6), assetClass: "repo",
      issuerOrObligor: "BTG Pactual and XP Investimentos; Brazilian corporate debentures as collateral",
    });
    expect(warnings).toBeUndefined();
    repo.amount = "60103684.98";
    await expect(fetchBrlaBook()).rejects.toThrow("computed asset total 132168377.27 does not match manifest 132168377.26");
  });

  it.each([
    ["page identity drifted", { properties: { title: [["Rebranded page"]] } }],
    ["index structure changed", { content: [...pin.rootContent, "new-block-id"] }],
  ])("rejects a changed Notion root with %s", async (error, changes) => {
    const rootRecord = rootPage();
    Object.assign(rootRecord.recordMap.block[pin.rootPageId].value.value, changes);
    await expect(discover({ rootRecord })).rejects.toThrow(error);
  });

  it("fails closed when the report attachment drifts", async () => {
    const yearRecord = yearPage("attachment:drifted:Avenia_-_Transparency_Report_-_20261130_(Audit_Attestation).pdf");
    await expect(discover({ yearRecord })).rejects.toThrow("attachment drifted");
  });

  it("keeps the reviewed report and names a newer unreviewed report in the 2026 tree", async () => {
    const decemberBlockId = "4d77f28f-0ae4-80fb-bd17-f3ca9b5d3490";
    const yearRecord = yearPage(undefined, {
      [decemberBlockId]: notionBlock(decemberBlockId, "file", "Avenia - Transparency Report - 20261231 (Audit Attestation).pdf"),
    });
    await expect(discover({ yearRecord })).resolves.toMatchObject({
      newerUnreviewedReport: { reportDate: "2026-12-31" },
    });
  });

  it.each([
    ["when the signed URL identity drifts", "https://file.notion.so/f/f/space/other-attachment/report.pdf?table=block&id=other-block&signature=x",
      "signed URL attachment identity drifted"],
    ["on a non-reviewed signed URL host", `https://evil.example/${pin.attachmentId}/report.pdf?table=block&id=${pin.reportBlockId}`,
      "signed URL host is not reviewed"],
  ])("fails closed %s", async (_, signedUrl, error) => {
    await expect(discover({ signedUrl })).rejects.toThrow(error);
  });

  it("reconciles all nine chain liabilities to BRL and rejects an omitted chain", () => {
    const manifest = getManifest("BRLA");
    expect(reconcile(manifest)).toMatchObject({
      computedAssetTotal: "353147884.39", liabilityTotal: "297643453.3", reportedAssetDifference: "0", reportedLiabilityDifference: "0",
    });
    expect(manifest.liabilities).toContainEqual({ code: "tempo", label: "Tempo Chain BRLA redeemable tokens", amount: "50100.00" });
    expect(() => reconcile({
      ...manifest,
      liabilities: manifest.liabilities.filter((row) => row.code !== "tempo"),
    })).toThrow("liability total 297593353.3 does not match manifest 297643453.30");
  });
});

describe("BRLA PDF byte verification", () => {
  it.each([["accepts reviewed bytes", false], ["rejects drifted bytes", true]] as const)("%s", async (_, changed) => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xaa, 0xbb]);
    const manifest = { ...getManifest("BRLA"), ...pdfPin(bytes) };
    const body = new Uint8Array(bytes);
    if (changed) body[body.length - 1] = 0xcc;
    installAdapterNetwork({ json: { [SIGNED_URL]: new Response(body, { headers: { "content-type": "application/pdf" } }) } });
    const result = fetchAndVerifyBrlaPdf({
      manifest, signedUrl: SIGNED_URL, reportHosts: ["file.notion.so", "file.notion.com"], signal: AbortSignal.timeout(1000),
    });
    if (changed) await expect(result).rejects.toThrow("PDF SHA-256");
    else expect((await result).byteLength).toBe(bytes.length);
  });
});

describe("BRLA asset classification", () => {
  it("publishes an unknown-class slice and degrades for an unreviewed asset code", () => {
    const reviewed = getManifest("BRLA");
    const { slices, unknownExposurePct, warnings } = buildBrlaReserveSlices({
      ...reviewed,
      assets: [...reviewed.assets, assuranceLine("unreviewed-holdings", "Unreviewed holdings", "123.45")],
    });
    const unreviewed = slices.find((slice) => slice.sourceKey === "brla-independent-assurance:brla:unreviewed-holdings");
    expect(unreviewed).toMatchObject({ name: "Unreviewed holdings", risk: "high", liquidityHorizon: "unknown" });
    expect(unreviewed).not.toHaveProperty("assetClass");
    expect(unknownExposurePct).toBeGreaterThan(0);
    expect(warnings).toEqual([expect.objectContaining({ code: "brla-asset-code-unclassified", effect: "degraded" })]);
  });

  it("rejects an unparsable asset amount", () => {
    const reviewed = getManifest("BRLA");
    expect(() => buildBrlaReserveSlices({
      ...reviewed, assets: [assuranceLine("cash-and-cash-equivalents", "Cash", "not-a-number")],
    })).toThrow("unparsable asset amount");
  });
});
