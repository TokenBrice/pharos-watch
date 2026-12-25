import { URL } from "node:url";
import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { computeLiveReserveConfigFingerprint, parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import jltxx from "@shared/data/stablecoins/coins/jltxx-jpmorgan.json";
import wars from "@shared/data/stablecoins/coins/wars-argentine-peso.json";
import wbrl from "@shared/data/stablecoins/coins/wbrl-ripio.json";
import wcop from "@shared/data/stablecoins/coins/wcop-ripio.json";
import wmxn from "@shared/data/stablecoins/coins/wmxn-ripio.json";
import zarp from "@shared/data/stablecoins/coins/zarp-zarp.json";
import usdu from "@shared/data/stablecoins/coins/usdu-universal.json";
import zarsc from "@shared/data/stablecoins/coins/zarsc-supercoin.json";
import zaru from "@shared/data/stablecoins/coins/zaru-blocktower.json";
import zaruBook from "@shared/data/stablecoins/domains/reserves/zaru-blocktower.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adaptAttestationPdfIndex,
  fetchAttestationPdfIndexReserves,
  type AttestationPdfIndexParams,
} from "../attestation-pdf-index";
import {
  expectAdapterWarning,
  expectValidAdapterOutput,
  installAdapterNetwork,
  expectWarnings,
  runAdapter,
} from "./reserve-adapter.test-support";
import ripioJune from "./fixtures/ripio-wfiat-june-2026.json";
import { adaptOnReSchedule, parseOnReSchedule } from "../onre-holdings-csv";
import capturedSchedule from "./fixtures/onre-holdings-2026-09-30.json";
import { BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC, NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { JPMORGAN_JLTXX_PUBLISHER_URL, parseJpmorganNav } from "../jpmorgan-nav";

const ZARSC_SUPERCOIN_HTML = readGzipTextFixture(new URL("./fixtures/zarsc-supercoin.html.gz", import.meta.url));

const CONFIGURED_PARAMS: AttestationPdfIndexParams = {
  slices: [
    { name: "U.S. Treasury Bills", pct: 80, risk: "very-low" },
    { name: "Cash deposits", pct: 20, risk: "low" },
  ],
};

function buildConfig(url = "https://issuer.example/transparency/"): LiveReservesConfig {
  return {
    adapter: "attestation-pdf-index",
    version: 1,
    semantics: "attestation-mix",
    inputs: {
      primary: { kind: "http-html", url },
    },
    params: { slices: CONFIGURED_PARAMS.slices },
  };
}

describe("adaptAttestationPdfIndex", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([0, 0.5, 2])("retains raw percentage drift %s without repairing configured slices", (drift) => {
    const result = adaptAttestationPdfIndex('<a href="/reports/2026-08-31-attestation.pdf">August report</a>', {
      slices: [{ name: "Cash", pct: 80 + drift, risk: "low" }, { name: "Fund", pct: 20, risk: "low" }],
    });
    expect(result.metadata?.diag?.rawSumDeviation).toBe(drift);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100 + drift, 10);
  });

  it("rejects raw configured-slice drift above the existing two-point boundary", () => {
    expect(() => adaptAttestationPdfIndex('<a href="/2026-08-31-report.pdf">Report</a>', {
      slices: [{ name: "Cash", pct: 82.01, risk: "low" }, { name: "Fund", pct: 20, risk: "low" }],
    })).toThrow("reserve percentages sum");
  });

  it.each(["2026-09-12-report.pdf", "USDU Examination Report - SEP 26 SIGNED.pdf"])("withholds freshness for unreviewed %s", (filename) => {
    const url = "https://issuer.example/reports/reviewed-report.pdf";
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", {
      ...CONFIGURED_PARAMS,
      linkMatch: "report", reviewedReport: { url, balanceDate: "2026-08-01" },
    });
    const result = adaptAttestationPdfIndex(`<a href="${url}">August report</a>`, params);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 7, 1) / 1000,
      reportBalanceDate: "2026-08-01",
      freshnessMode: "verified",
    });
    const newer = adaptAttestationPdfIndex(
      `<a href="https://issuer.example/reports/${filename}">Report</a><a href="${url}">Report</a>`,
      params,
    );
    expect(newer.metadata?.sourceTimestamp).toBeUndefined();
    expect(newer.metadata?.freshnessMode).toBe("unverified");
    expectAdapterWarning(newer, "attestation-report-basis-unreviewed", "degraded");
    expect(() => parseLiveReserveAdapterParams("attestation-pdf-index", {
      ...params, reviewedReport: { url, balanceDate: "2026-02-30" },
    })).toThrow();
  });

  it("parses Solomon's GitHub attestation index", () => {
    const result = adaptAttestationPdfIndex(`
      <a href="/SolomonLabs/attestations/blob/main/ceffu/2026/2026-03-01.pdf">2026-03-01.pdf</a>
      <a href="/SolomonLabs/attestations/blob/main/ceffu/2026/2026-04-01.pdf">2026-04-01.pdf</a>
    `, CONFIGURED_PARAMS, {
      indexUrl: "https://github.com/SolomonLabs/attestations/tree/main/ceffu/2026",
    });

    expect(result.metadata).toMatchObject({
      reportDate: "2026-04-01",
      reportPdfUrl: "https://github.com/SolomonLabs/attestations/blob/main/ceffu/2026/2026-04-01.pdf",
    });
  });

  it("selects the newest dated PDF link and emits configured reserve slices", () => {
    const html = `
      <a href="/reports/2026-01-31-attestation.pdf">January 2026 attestation</a>
      <a href="/reports/2026-02-28-attestation.pdf">February 2026 attestation</a>
      <a href="/reports/2025-12-31-attestation.pdf">December 2025 attestation</a>
    `;

    const result = adaptAttestationPdfIndex(html, CONFIGURED_PARAMS, {
      indexUrl: "https://issuer.example/transparency/",
    });

    expect(result.slices).toEqual(CONFIGURED_PARAMS.slices);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 1, 28) / 1000,
      freshnessMode: "verified",
      reportDate: "2026-02-28",
      reportDateLabel: "February 28, 2026",
      reportDatePrecision: "day",
      reportDateSource: "href",
      reportPdfHref: "/reports/2026-02-28-attestation.pdf",
      reportPdfPath: "/reports/2026-02-28-attestation.pdf",
      reportPdfUrl: "https://issuer.example/reports/2026-02-28-attestation.pdf",
      reportLinkText: "February 2026 attestation",
      compositionMode: "configured-static-slices",
      compositionSource: "configured-static-slices",
    });
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it("preserves the complete curated reserve-slice shape", () => {
    const slices: AttestationPdfIndexParams["slices"] = [
      {
        sourceKey: "custody:solomon",
        name: "Ceffu-custodied treasury bills",
        pct: 60,
        risk: "low",
        coinId: "usdc-circle",
        depType: "collateral",
        blacklistable: true,
        blacklistabilityExposure: "yes",
        assetClass: "treasury-bill",
        issuerOrObligor: "Ceffu",
        riskFactors: ["credit", "custody"],
        liquidityHorizon: "one-day",
        maturityDaysMax: 90,
      },
      {
        name: "Cash",
        pct: 40,
        risk: "very-low",
      },
    ];

    const result = adaptAttestationPdfIndex(
      '<a href="/reports/2026-02-28-attestation.pdf">February report</a>',
      { slices },
    );

    expect(result.slices).toEqual(slices);
  });

  it.each([
    [
      "uses end-of-month freshness for month-only report dates",
      `
      <a href="/attestations/2026_january.pdf">View January report</a>
      <a href="/attestations/2026_february.pdf">View February report</a>
      <a href="/attestations/2025_december.pdf">View December report</a>
    `,
      {
        sourceTimestamp: Date.UTC(2026, 1, 28) / 1000,
        reportDate: "2026-02-28",
        reportDateLabel: "February 28, 2026",
        reportDatePrecision: "month",
        reportPeriod: "February 2026",
        reportPdfPath: "/attestations/2026_february.pdf",
      },
    ],
    [
      "uses the href date before link text publication dates",
      `
      <a href="/reports/reserve-report-2026-02-28.pdf">
        Published March 4, 2026
      </a>
    `,
      {
        sourceTimestamp: Date.UTC(2026, 1, 28) / 1000,
        reportDate: "2026-02-28",
        reportDateSource: "href",
      },
    ],
    [
      "prefers an explicit day in a URL over the surrounding month-year text",
      `
      <a href="/reports/XSGD%20Reserve%20Account%20Report%20(15%20Mar%202026)%20(1).pdf">
        XSGD Attestation Report Mar 2026
      </a>
    `,
      {
        sourceTimestamp: Date.UTC(2026, 2, 15) / 1000,
        reportDate: "2026-03-15",
        reportDateLabel: "March 15, 2026",
        reportDatePrecision: "day",
      },
    ],
    [
      "parses day-first numeric report dates from PDF filenames before upload-path months",
      `
      <a href="https://issuer.example/wp-content/uploads/2026/04/SALVUS_Attestation_relative_au_nombre_de_jetons_EUROP_31_03_2026.pdf">
        Download as .pdf
      </a>
      <a href="https://issuer.example/wp-content/uploads/2025/07/Attestation_regarding_the_number_of_EUROP_tokens_as_of_30_06_25.pdf">
        Download as .pdf
      </a>
    `,
      {
        sourceTimestamp: Date.UTC(2026, 2, 31) / 1000,
        reportDate: "2026-03-31",
        reportDateLabel: "March 31, 2026",
        reportDatePrecision: "day",
        reportDateSource: "href",
      },
    ],
    [
      "normalizes two-digit years in day-first numeric PDF filenames",
      `
      <a href="/reports/Attestation_regarding_the_number_of_EUROP_tokens_as_of_30_06_25.pdf">
        Download as .pdf
      </a>
    `,
      {
        sourceTimestamp: Date.UTC(2025, 5, 30) / 1000,
        reportDate: "2025-06-30",
        reportDateLabel: "June 30, 2025",
        reportDatePrecision: "day",
      },
    ],
    [
      "parses compact YYYYMMDD report dates in PDF filenames",
      `
      <a href="https://action.ripio.com/hubfs/2025/wFIAT/ATTESTATION/31_12_2025__wBRL__Token-Certification.pdf">
        wBRL certification
      </a>
      <a href="https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331__wBRL__Token-Certification.pdf">
        wBRL certification
      </a>
    `,
      {
        sourceTimestamp: Date.UTC(2026, 2, 31) / 1000,
        reportDate: "2026-03-31",
        reportDateLabel: "March 31, 2026",
        reportDatePrecision: "day",
        reportDateSource: "href",
        reportPdfPath: "/hubfs/2026/wFIAT/ATTESTATION/20260331__wBRL__Token-Certification.pdf",
      },
    ],
  ] as const)("%s", (_name, html, expectedMetadata) => {
    const result = adaptAttestationPdfIndex(html, CONFIGURED_PARAMS);
    expect(result.metadata).toMatchObject(expectedMetadata);
  });

  it("falls back to link text when the PDF href itself is not dated", () => {
    const html = `
      <a href="./latest-attestation.pdf">
        <span>March 31, 2026</span> independent attestation
      </a>
    `;

    const result = adaptAttestationPdfIndex(html, CONFIGURED_PARAMS, {
      indexUrl: "https://issuer.example/transparency/index.html",
    });

    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 2, 31) / 1000,
      reportDate: "2026-03-31",
      reportDateSource: "text",
      reportPdfPath: "/transparency/latest-attestation.pdf",
      reportPdfUrl: "https://issuer.example/transparency/latest-attestation.pdf",
      reportLinkText: "March 31, 2026 independent attestation",
    });
  });

  const ripioSeptember = ["wARS", "wBRL", "wCOP", "wMXN"].map((symbol) =>
    `<a href="https://statics.ripio.com/wfiat-attestations/Token%20${symbol}%2009.30.2026%20Certification.pdf"></a>`,
  ).join("");
  const ripioCases = [wars, wbrl, wcop, wmxn].flatMap((coin) => [true, false].map((june) => ({ coin, id: coin.id, june })));
  it.each(ripioCases)("reads $id's balance date (June: $june)", ({ coin, june }) => {
    const config = coin.liveReservesConfig as LiveReservesConfig;
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", config.params);
    if (june) {
      params.reviewedReport = {
        url: `https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/Aug%202026/Token%20w${coin.symbol.slice(1)}%2006.30.2026%20Certification%20vf.pdf?hsLang=en`,
        balanceDate: "2026-06-30",
      };
    } else {
      expect(coin.proofOfReserves.latestReport.sources[0].url).toBe(params.reviewedReport!.url);
    }
    const report = params.reviewedReport!;
    const sourceTimestamp = Date.parse(report.balanceDate) / 1000;
    expect(report.url).toMatch(/\d{2}\.\d{2}\.\d{4}/);
    const result = adaptAttestationPdfIndex(june ? ripioJune.html : ripioSeptember, params, {
      indexUrl: june ? ripioJune.sourceUrl : coin.liveReservesConfig.inputs.primary.url,
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp,
      reportDate: june ? "2026-06-30" : "2026-09-30",
      reportDatePrecision: "day",
      reportBalanceDate: report.balanceDate,
      reportPdfUrl: report.url,
      freshnessMode: "verified",
    });
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(config.scoring?.maxSourceAgeSec).toBeUndefined();
    const validate = (days: number) => expectValidAdapterOutput("attestation-pdf-index", result, {
      now: sourceTimestamp + days * 86_400,
    }).warnings;
    expect(validate(100).some(({ code }) => code === "stale-source-data")).toBe(false);
    const expired = validate(151);
    expect(expired).toContainEqual(expect.objectContaining({ code: "stale-source-data", effect: "degraded" }));
    expect(expired.some(({ code }) => code === "stale-redemption-source-timestamp")).toBe(false);
  });

  it("binds ZARU to its reviewed monthly book", () => {
    const { params, scoring } = zaru.liveReservesConfig;
    const report = zaru.proofOfReserves.latestReport;
    const url = report.sources.find((s) => s.url.endsWith(".pdf"))!.url;
    const result = adaptAttestationPdfIndex(
      `<a href="${url}">Proof of Reserves Report</a>`, parseLiveReserveAdapterParams("attestation-pdf-index", params),
    );
    expect(result.metadata).toMatchObject({ reportBalanceDate: report.periodEnd, reportPdfUrl: url, freshnessMode: "verified" });
    expect(result.slices).toEqual([...zaruBook.reserves].sort((a, b) => b.pct - a.pct));
    expect(scoring.maxSourceAgeSec).toBe(NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC);
  });

  it("keeps USDU's reviewed reserve clock without fabricated redemption", () => {
    const config = usdu.liveReservesConfig as LiveReservesConfig;
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", config.params);
    const report = params.reviewedReport!;
    const sep26 = "https://cdn.prod.website-files.com/68cf1072d23d4d5b68d8f496/6ae352f067821aadfb307fb9_Final%20USDU%20Examination%20Report%20-%20SEP%2026%20SIGNED.pdf";
    const result = adaptAttestationPdfIndex(
      `<a href="/August-2026-USDU-Examination-Report.pdf">Report</a><a href="${sep26}">Download</a><a href="${report.url}">Download</a>`,
      params,
    );
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.parse(`${report.balanceDate}T00:00:00Z`) / 1000,
      reportBalanceDate: report.balanceDate, reportPdfUrl: report.url,
    });
    expect(result.metadata).not.toHaveProperty("redemption");
    const maxSourceAgeSec = config.scoring?.maxSourceAgeSec;
    expect(maxSourceAgeSec).toBe(70 * 86_400);
    const inCycle = expectValidAdapterOutput("attestation-pdf-index", result, { now: Date.UTC(2026, 11, 20) / 1000, maxSourceAgeSec });
    expect(inCycle.warnings.some((warning) => warning.code === "stale-source-data")).toBe(false);
    const validation = expectValidAdapterOutput("attestation-pdf-index", result, { now: Date.UTC(2027, 0, 10) / 1000, maxSourceAgeSec });
    expectAdapterWarning(validation, "stale-source-data", "degraded");
    expect(validation.warnings.some((warning) => warning.code === "stale-redemption-source-timestamp")).toBe(false);
  });

  it("binds Supercoin's underscore-delimited October snapshot without using its signing date", () => {
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", zarsc.liveReservesConfig.params);
    const url = params.reviewedReport!.url;
    const result = adaptAttestationPdfIndex(`<a href="${url}">Oct</a>`, params);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 10, 2) / 1000,
      reportDate: "2026-11-02",
      reportBalanceDate: "2026-11-02",
      reportPdfUrl: url,
      freshnessMode: "verified",
    });
    expect(result.slices).toEqual(params.slices);
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(expectValidAdapterOutput("attestation-pdf-index", result, {
      now: Date.UTC(2026, 10, 9) / 1000,
    }).warnings).toEqual([]);
  });

  it("dates the captured Supercoin October snapshot report from its reviewed balance date", () => {
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", zarsc.liveReservesConfig.params);
    const result = adaptAttestationPdfIndex(ZARSC_SUPERCOIN_HTML, params, {
      indexUrl: "https://www.supercoin.co.za/proof-of-reserves-reports",
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.parse("2026-11-02T00:00:00Z") / 1000,
      freshnessMode: "verified",
      reportPdfUrl: "https://cdn.prod.website-files.com/6a46ac9899c74f98e01a0974/6afc513dec086625bf51326b_ZARsc_Proof_of_Reserves_Report_-_Oct_Snapshot_2026-11-02_1400_UTC_FINAL_signed.pdf",
      compositionSource: "configured-static-slices",
    });
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it("uses ZARP's reviewed November balances from Kempen's audit feed rather than the December report date", () => {
    const params = parseLiveReserveAdapterParams("attestation-pdf-index", zarp.liveReservesConfig.params);
    const feedXml = `<?xml version="1.0" encoding="UTF-8"?><rss><channel>
      <item><content:encoded><![CDATA[<p><a href="https://kempengroup.co.za/wp-content/uploads/2026/11/Other-Client-Report-2026-11-20.pdf">Download Report</a></p>]]></content:encoded></item>
      <item><content:encoded><![CDATA[<p><a href="${params.reviewedReport!.url}">Download Report</a></p>]]></content:encoded></item>
      <item><content:encoded><![CDATA[<p><a href="https://kempengroup.co.za/wp-content/uploads/2026/10/ZARP-Stablecoin-Pty-Ltd-Agreed-upon-procedures-report-2026-10-01-signed.pdf">Download Report</a></p>]]></content:encoded></item>
    </channel></rss>`;
    const result = adaptAttestationPdfIndex(feedXml, params, {
      indexUrl: zarp.liveReservesConfig.inputs.primary.url,
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 10, 30) / 1000,
      reportBalanceDate: "2026-11-30",
      reportDate: "2026-12-01",
      reportPdfUrl: params.reviewedReport!.url,
      freshnessMode: "verified",
    });
    const validation = expectValidAdapterOutput("attestation-pdf-index", result, {
      now: Date.UTC(2026, 11, 23) / 1000,
      maxSourceAgeSec: zarp.liveReservesConfig.scoring?.maxSourceAgeSec,
    });
    expect(validation.warnings).toEqual([]);
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it("preserves day-first interpretation for ambiguous numeric filenames", () => {
    const result = adaptAttestationPdfIndex(
      '<a href="https://issuer.example/attestation-06.07.2026.pdf">Report</a>',
      CONFIGURED_PARAMS,
    );
    expect(result.metadata?.reportDate).toBe("2026-07-06");
  });

  it("ignores 8-digit tokens that are not valid dates in PDF filenames", () => {
    const html = `
      <a href="https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/12345678__wBRL__Token-Certification.pdf">
        wBRL certification
      </a>
    `;

    expect(() => adaptAttestationPdfIndex(html, CONFIGURED_PARAMS)).toThrow("layout-changed");
  });

  it("selects the currency-specific certificate when linkMatch is configured", () => {
    const html = `
      <a href="https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331__wBRL__Token-Certification.pdf">wBRL certification</a>
      <a href="https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331__wCOP__Token-Certification.pdf">wCOP certification</a>
    `;

    const result = adaptAttestationPdfIndex(html, { ...CONFIGURED_PARAMS, linkMatch: "wCOP" });

    expect(result.metadata).toMatchObject({
      reportDate: "2026-03-31",
      reportPdfUrl: "https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331__wCOP__Token-Certification.pdf",
    });
    expect(result.warnings).toBeUndefined();
  });

  it("omits reportPdfUrl and warns when no link matches the configured currency token", () => {
    const html = `
      <a href="https://action.ripio.com/hubfs/2026/wFIAT/ATTESTATION/20260331__wBRL__Token-Certification.pdf">wBRL certification</a>
    `;

    const result = adaptAttestationPdfIndex(html, { ...CONFIGURED_PARAMS, linkMatch: "wPEN" });

    expect(result.slices).toEqual(CONFIGURED_PARAMS.slices);
    expect(result.metadata).not.toHaveProperty("reportPdfUrl");
    expect(result.metadata).not.toHaveProperty("reportPdfHref");
    expect(result.metadata).not.toHaveProperty("reportDate");
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(result.warnings).toEqual([expect.objectContaining({
      code: "attestation-pdf-index-link-unmatched",
      effect: "info",
    })]);
  });

  it("discovers dated PDFs in gated Webflow data attributes", () => {
    const html = `
      <button
        data-gated-asset="XSGD Attestation Report Jan 2026"
        data-gated-url="https://cdn.example/reports/xsgd-report-2026-Jan.pdf"
      ></button>
      <button
        data-gated-asset="XSGD Attestation Report Feb 2026"
        data-gated-url="https://cdn.example/reports/xsgd-report-2026-Feb.pdf"
      ></button>
    `;

    const result = adaptAttestationPdfIndex(html, CONFIGURED_PARAMS);

    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 1, 28) / 1000,
      reportDate: "2026-02-28",
      reportDatePrecision: "month",
      reportPeriod: "February 2026",
      reportPdfUrl: "https://cdn.example/reports/xsgd-report-2026-Feb.pdf",
      reportLinkText: "XSGD Attestation Report Feb 2026",
    });
  });

  it("ignores a newer gated whitepaper and keeps the latest dated reserve report", () => {
    const html = `
      <button
        data-gated-asset="XSGD Attestation Report May 2026"
        data-gated-url="https://cdn.example/XSGD_Reserve_Account_Report_(31_May_2026).pdf"
      ></button>
      <button
        data-gated-asset="XSGD Whitepaper"
        data-gated-url="https://cdn.example/reports/XSGD_Whitepaper_Last_Update_July_2026.docx.pdf"
      ></button>
    `;

    const result = adaptAttestationPdfIndex(html, CONFIGURED_PARAMS);

    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 4, 31) / 1000,
      reportDate: "2026-05-31",
      reportPdfUrl: "https://cdn.example/XSGD_Reserve_Account_Report_(31_May_2026).pdf",
      reportLinkText: "XSGD Attestation Report May 2026",
    });
  });

  it("throws layout-changed when no dated PDF report link is present", () => {
    const html = `
      <a href="/reports/latest-attestation.pdf">Latest attestation</a>
      <a href="/reports/terms.pdf">Terms</a>
    `;

    expect(() => adaptAttestationPdfIndex(html, CONFIGURED_PARAMS)).toThrow("layout-changed");
  });

  it("rejects missing configured slices", () => {
    const html = '<a href="/reports/2026-02-28-attestation.pdf">February report</a>';

    expect(() => adaptAttestationPdfIndex(html, { slices: [] })).toThrow("params invalid.slices");
  });

  it("rejects an off-sum configured composition", () => {
    expect(() =>
      parseLiveReserveAdapterParams("attestation-pdf-index", {
        slices: [
          { name: "U.S. Treasury Bills", pct: 50, risk: "very-low" },
          { name: "Cash deposits", pct: 40, risk: "low" },
        ],
      }),
    ).toThrow("attestation-pdf-index adapter params invalid.slices");
  });
});

describe("fetchAttestationPdfIndexReserves", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches the primary HTML input and resolves relative report URLs against that page", async () => {
    const html = '<a href="reports/2026-04-30-attestation.pdf">April 2026 report</a>';
    const network = installAdapterNetwork({
      html: {
        "https://issuer.example/transparency/index.html": {
          body: html,
          status: 200,
          headers: { "content-type": "text/html" },
        },
      },
    });

    const result = await fetchAttestationPdfIndexReserves(
      {} as StablecoinMeta,
      buildConfig("https://issuer.example/transparency/index.html"),
      new AbortController().signal,
    );

    expect(network.requests).toEqual([{ url: "https://issuer.example/transparency/index.html", method: "GET" }]);
    expect(result.slices).toEqual(CONFIGURED_PARAMS.slices);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.UTC(2026, 3, 30) / 1000,
      reportPdfPath: "/transparency/reports/2026-04-30-attestation.pdf",
      reportPdfUrl: "https://issuer.example/transparency/reports/2026-04-30-attestation.pdf",
      compositionMode: "configured-static-slices",
    });
  });

  it("fetches dated report HTML through the common network route", async () => {
    const html = '<a href="/reports/EUROP_Reserve_Report_31_05_2026.pdf">May 2026 report</a>';
    const network = installAdapterNetwork({
      html: {
        "https://schuman.io/reserve-attestations/": {
          body: html,
          status: 200,
          headers: { "content-type": "text/html" },
        },
      },
    });
    const result = await fetchAttestationPdfIndexReserves(
      {} as StablecoinMeta,
      buildConfig("https://schuman.io/reserve-attestations/"),
      new AbortController().signal,
    );

    expect(network.requests).toEqual([{ url: "https://schuman.io/reserve-attestations/", method: "GET" }]);
    expect(result.metadata).toMatchObject({
      reportDate: "2026-05-31",
      reportPdfPath: "/reports/EUROP_Reserve_Report_31_05_2026.pdf",
    });
  });
  it("fails closed when the report href field is renamed upstream", async () => {
    const url = "https://issuer.example/transparency/index.html";
    const network = installAdapterNetwork({
      html: {
        [url]: '<a data-report-url="/reports/2026-04-30-attestation.pdf">April 2026 report</a>',
      },
    });

    await expect(fetchAttestationPdfIndexReserves(
      {} as StablecoinMeta,
      buildConfig(url),
      new AbortController().signal,
    )).rejects.toThrow("layout-changed");
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it("rejects an oversized index page instead of parsing it", async () => {
    const url = "https://issuer.example/transparency/index.html";
    installAdapterNetwork({
      html: {
        [url]: { body: "x".repeat(1024 * 1024 + 1), headers: { "content-type": "text/html" } },
      },
    });

    await expect(fetchAttestationPdfIndexReserves(
      {} as StablecoinMeta,
      buildConfig(url),
      new AbortController().signal,
    )).rejects.toThrow("Response body exceeded 1048576 bytes");
  });
});

const ONRE_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vT-bLCCxKNCB2GHgFV5Jo6_fbv4t3CT60dwPMbUDfwhHglt5GBoLp47jp1wcCOY8Ob1ZgjA6KXNczdq/pub?output=csv&gid=649502523&single=true";
const FIXTURE_NOW = Math.floor(Date.parse("2026-08-14T01:00:00Z") / 1000);

function onreNetwork(csv: string | { status: number; body: string }) {
  return installAdapterNetwork({ html: { [ONRE_URL]: csv } });
}

function runOnre(csv: string | { status: number; body: string }, validate = true) {
  return runAdapter("onre-holdings-csv", "onyc-onre", {
    network: onreNetwork(csv),
    nowSec: FIXTURE_NOW,
    ...(validate ? {} : { validate: false as const }),
  });
}
const CSV = "Asset,Amount (USD),Allocation,APY,Liquidity Layer,Proof of Assets,,Snapshot date,14/08/2026\nShort-Term US T-Bills,\"142,768,536.03\",49.20807683,3.656,,\"\"\"T-Bills Collateral\"\"\",,Serve,TRUE\nShort-Term U.S. T-Bills,\"6,126,406.52\",2.111590489,3.656,,\"\"\"T-Bills Collateral\"\"\",,On-chain refreshed,14/08/2026\nUSDG,\"74,385,035.27\",25.63831382,3.600,Y,USDG (Solscan),,Statement date,14/08/2026\nsUSDS,\"18,289,053.60\",6.303693936,3.700,,sUSDS (Etherscan),,,\nsyrupUSDC,\"11,152,365.13\",3.843889245,5.000,,syrupUSDC (Solscan),,,\nsUSDe,\"5,852,215.92\",2.017085127,4.800,,sUSDe (Solscan),,,\nUSCC,\"5,038,080.52\",1.736476819,6.680,,USCC (Solscan),,,\nUSDG (Lending),\"3,750,767.96\",1.349950701,8.350,,USDG (Jupiter) (Kamino),,,\nUSDC (Lending),\"10,050,588.00\",3.597539938,7.360,,USDC (Jupiter) (Kamino),,,\nUSYC,\"431,761.09\",0.1488152326,3.190,,USYC (Etherscan),,,\nUSDC,\"1,529,100.25\",0.5270354707,0.000,,USDC (Solscan),,,\nUSD,\"10,758,411.91\",3.708105263,0.000,,\"\"\"T-Bills Collateral\"\"\",,,\nTotal,\"290,132,322.20\",100.1905729,,,,,,\nAUM,\"289,656,147.33\",,,,,,,";


describe("parseOnReSchedule", () => {
  it("parses quoted fields, the snapshot date and the Total/AUM rows", () => {
    for (const row of ["Total,1,100", "AUM,1", "Coin,0x10,1", "Coin,1,1e2"]) {
      expect(() => parseOnReSchedule(`${CSV}\n${row}`)).toThrow();
    }
    const incomplete = adaptOnReSchedule(parseOnReSchedule(CSV.replace("49.20807683", "")));
    expect(incomplete.metadata?.details).toMatchObject({ allocationSumPct: null });
    const schedule = parseOnReSchedule(CSV);
    expect(schedule.assetRows).toHaveLength(12);
    expect(schedule.declaredTotalUsd).toBe(290_132_322.20);
    expect(schedule.declaredAumUsd).toBe(289_656_147.33);
    expect(schedule.declaredAllocationSumPct).toBe(100.1905729);
    expect(schedule.snapshotDateIso).toBe("2026-08-14");
    expect(schedule.snapshotDateUnixSec).toBe(Math.floor(Date.parse("2026-08-14T00:00:00Z") / 1000));
    expect(schedule.assetRows[0]).toEqual({
      name: "Short-Term US T-Bills",
      amountUsd: 142_768_536.03,
      allocationPct: 49.20807683,
    });
  });

  it("accepts reviewed numeric snapshot dates in the first half of the month", () => {
    const result = adaptOnReSchedule(parseOnReSchedule(CSV.replaceAll("14/08/2026", "05/09/2026")));
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: Math.floor(Date.parse("2026-09-05T00:00:00Z") / 1000),
    });
    expect(result.warnings?.some((warning) => warning.code === "stale-source-undeterminable")).toBe(false);
  });
});

describe("adaptOnReSchedule", () => {
  it("replays the replacement USDv holding while degrading the schedule shortfall below NAV", () => {
    const result = adaptOnReSchedule(parseOnReSchedule(capturedSchedule.csv));
    const usdv = result.slices.find((slice) => slice.sourceKey === "onre-holdings-csv:usdv-solomon-v2")!;
    expect(usdv).toMatchObject({ coinId: "usdv-solomon-v2", depType: "collateral" });
    expect(usdv.pct).toBeCloseTo(1000849.82 / 292040550.05 * 100, 10);
    expect(result.slices.some((slice) => slice.coinId === "usdv-solomon")).toBe(false);
    expect(result.slices.some((slice) => slice.sourceKey === "onre-holdings-csv:unmapped-schedule-rows")).toBe(false);
    expectAdapterWarning(result, "schedule-below-nav", "degraded");
    expect(result.metadata?.details).toMatchObject({ totalVsAumUsd: expect.closeTo(-1007314.51, 4) });
  });

  it("retains a positive sub-millionth-percent USDv holding", () => {
    const schedule = parseOnReSchedule(capturedSchedule.csv);
    const row = schedule.assetRows.find((asset) => asset.name === "USDv")!;
    const removed = row.amountUsd - 0.000001;
    row.amountUsd = 0.000001;
    schedule.assetRows.find((asset) => asset.name === "USDG")!.amountUsd += removed;
    const result = adaptOnReSchedule(schedule);
    expect(result.slices.find((slice) => slice.coinId === "usdv-solomon-v2")?.pct)
      .toBeCloseTo(0.000001 / 292040550.05 * 100, 20);
    expect(result.slices.find((slice) => slice.coinId === "usdv-solomon-v2")?.pct).toBeGreaterThan(0);
  });

  it("publishes 11 normalized slices with the schedule surplus over NAV reported, not hidden", () => {
    const result = adaptOnReSchedule(parseOnReSchedule(CSV));

    expect(result.slices).toHaveLength(11);
    expect(result.slices.reduce((sum, s) => sum + s.pct, 0)).toBeCloseTo(100, 6);
    const tBills = result.slices.find((s) => s.sourceKey === "onre-holdings-csv:us-t-bills")!;
    expect(tBills.pct).toBeCloseTo((142_768_536.03 + 6_126_406.52) / 290_132_322.20 * 100, 0);
    expect(tBills.risk).toBe("very-low");
    expect(result.slices.find((s) => s.sourceKey === "onre-holdings-csv:usdg")!.coinId).toBe("usdg-paxos");
    expect(result.slices.find((s) => s.sourceKey === "onre-holdings-csv:usdc-kamino-lending")!.coinId).toBe("usdc-circle");
    expect(result.slices.find((s) => s.sourceKey === "onre-holdings-csv:usd-cash")!.assetClass).toBe("cash");
    expect(result.slices.find((s) => s.sourceKey === "onre-holdings-csv:uscc")!.issuerOrObligor).toBe(
      "Bitwise Crypto Carry Fund (USCC), a Delaware statutory trust series; managed by Bitwise Investment Manager, LLC, with Superstate tokenization infrastructure",
    );

    expect(result.metadata).toMatchObject({
      totalReserveUsd: 290_132_322.20,
      referenceNavUsd: 289_656_147.33,
      freshnessMode: "verified",
      sourceTimestamp: Math.floor(Date.parse("2026-08-14T00:00:00Z") / 1000),
    });
    expect(result.metadata!.details).toMatchObject({
      freshnessSource: "issuer-snapshot-date",
      snapshotDateIso: "2026-08-14",
      totalVsAumUsd: expect.closeTo(476_174.87, 4),
    });

    expectWarnings(result, ["allocation-sum-drift", "schedule-exceeds-nav"]);
    expect(result.warnings?.find((warning) => warning.code === "schedule-exceeds-nav")).toMatchObject({ effect: "info" });
  });

  it("maps the venue-qualified lending rows instead of publishing them as unrecognized exposure", () => {
    const csv = CSV
      .replace("USDG (Lending),\"3,750,767.96\",1.349950701", [
        "USDG (Kamino Lending),\"1,000,000.00\",0.3446821621",
        "USDG (Kamino Fixed Rate Lending),\"1,750,767.96\",0.6034358744",
        "USDG (Loopscale Lending),\"1,000,000.00\",0.3446821621",
      ].join("\n"))
      .replace("USDC (Lending),\"10,050,588.00\",3.597539938", "USDC (Kamino Lending),\"10,050,588.00\",3.597539938");
    const result = adaptOnReSchedule(parseOnReSchedule(csv));

    expect(result.slices.some((slice) => slice.sourceKey === "onre-holdings-csv:unmapped-schedule-rows")).toBe(false);
    expect(result.metadata?.unknownExposurePct).toBe(0);
    for (const key of [
      "usdg-kamino-lending",
      "usdg-kamino-fixed-rate-lending",
      "usdg-loopscale-lending",
      "usdc-kamino-lending",
    ]) {
      const slice = result.slices.find((candidate) => candidate.sourceKey === `onre-holdings-csv:${key}`)!;
      expect(slice, key).toMatchObject({ coinId: key.startsWith("usdg") ? "usdg-paxos" : "usdc-circle", assetClass: "protocol-position" });
    }
    expect(result.slices.find((slice) => slice.sourceKey === "onre-holdings-csv:usdg-kamino-fixed-rate-lending")!.pct)
      .toBeCloseTo(1_750_767.96 / 290_132_322.20 * 100, 10);
  });

  it("fails closed when asset amounts disagree with the declared Total", () => {
    const tampered = CSV.replace("142,768,536.03", "142,768,000.00");
    expect(() => adaptOnReSchedule(parseOnReSchedule(tampered)))
      .toThrow("but the declared Total is");
  });

  it("keeps zero rows, maps the vault and per-chain rows, and rejects a Total that omits the last rows", () => {
    const sheet = (total: string) => [
      "Asset,Amount (USD),Allocation,Snapshot date,11/12/2026", "Short-Term US T-Bills,60.00,60",
      "Redemption Vault (Solana),5.00,5", "Redemption Vault (Ethereum),15.00,15", "syrupUSDC,0.00,0",
      "USDG (Solana),1.00,1", "USDG (Ethereum),9.00,9", "USDC (Solana),8.00,8", "USDC (Ethereum),2.00,2",
      `Total,${total},100`, "AUM,100.00",
    ].join("\n");
    const run = (total: string) => adaptOnReSchedule(parseOnReSchedule(sheet(total)));
    const result = run("100.00");
    expect(result.metadata?.unknownExposurePct).toBe(0);
    expect(Object.fromEntries(result.slices.map((slice) => [slice.sourceKey, slice.pct]))).toEqual({
      "onre-holdings-csv:us-t-bills": 60, "onre-holdings-csv:usdg": 30, "onre-holdings-csv:usdc": 10,
    });
    expect(() => run("80.00")).toThrow("asset amounts sum to 100.00 but the declared Total is 80.00");
    expect(() => run("0.00")).toThrow("must be positive");
  });

  it("fails closed when the Total or AUM row is missing", () => {
    const csv = CSV.replace("AUM,\"289,656,147.33\"", "Bogus,\"1.00\"");
    expect(() => adaptOnReSchedule(parseOnReSchedule(csv))).toThrow("Total and/or AUM");
  });

  it("publishes unreviewed rows as an unclassified slice with quantified unknown exposure", () => {
    const csv = CSV.replace("USCC,\"5,038,080.52\",1.736476819", "ZYX Asset,\"5,038,080.52\",1.736476819");
    const result = adaptOnReSchedule(parseOnReSchedule(csv));
    const unmapped = result.slices.find((s) => s.sourceKey !== undefined && s.sourceKey.startsWith("onre-holdings-csv:unmapped-"))!;
    expect(unmapped.risk).toBe("very-high");
    expect(result.metadata!.unknownExposurePct).toBeCloseTo(5_038_080.52 / 290_132_322.20 * 100, 6);
    expect(result.warnings!.some((w) => w.code === "unmapped-schedule-row")).toBe(true);
  });

  it("falls back to explicit unverified freshness without a snapshot date", () => {
    const result = adaptOnReSchedule(parseOnReSchedule(CSV.replace(",Snapshot date,14/08/2026", "")));
    expect(result.metadata!.freshnessMode).toBe("unverified");
    expect(result.metadata!.details).toMatchObject({
      freshnessSource: "onre-holdings-csv",
    });
  });

  it("reconciles clean when Total equals AUM and allocations sum to 100", () => {
    const csv = CSV
      .replace("AUM,\"289,656,147.33\"", "AUM,\"290,132,322.20\"")
      .replace("Total,\"290,132,322.20\",100.1905729", "Total,\"290,132,322.20\",100.0")
      .replace("USDG (Lending),\"3,750,767.96\",1.349950701", "USDG (Lending),\"3,750,767.96\",1.2927783887")
      .replace("USDC (Lending),\"10,050,588.00\",3.597539938", "USDC (Lending),\"10,050,588.00\",3.4641393705");
    const result = adaptOnReSchedule(parseOnReSchedule(csv));
    expect(result.warnings ?? []).toEqual([]);
    expect(result.metadata!.referenceNavUsd).toBe(290_132_322.20);
  });
});

describe("fetchOnreHoldingsCsvReserves", () => {
  it("fetches and adapts the schedule through the configured source", async () => {
    const { result, network } = await runOnre(CSV);
    expect(result.slices).toHaveLength(11);
    expect(network.requests).toEqual([{ url: ONRE_URL, method: "GET" }]);
  });

  it("propagates upstream failures", async () => {
    await expect(runOnre({ status: 502, body: "upstream unavailable" }, false))
      .rejects.toThrow("HTTP 502");
  });

  it("rejects a renamed reconciliation row instead of publishing a plausible snapshot", async () => {
    const drifted = CSV.replace("Total,\"290,132,322.20\"", "GrandTotal,\"290,132,322.20\"");
    await expect(runOnre(drifted, false)).rejects.toThrow("Total and/or AUM");
  });
});

const dealingAt = Date.parse("2026-10-01T00:00:00Z") / 1000;
const publisher = `# Product Facts - JPMorgan OnChain Liquidity-Token Money Market Fund
- **Fund Name**: JPMorgan OnChain Liquidity-Token Money Market Fund
- **Share Class Name**: JPMorgan OnChain Liquidity-Token Money Market Fund-Token Class
- **Ticker**: JLTXX
- **CUSIP**: 46655R119
- **Share Class Number**: 4397
- **Transaction NAV As of 10/01/2026**: $1.00
- **Share Class Assets As of 10/01/2026**: $626.64mn
`;

describe("JPMorgan exact-class NAV publisher", () => {
  it("reconciles N-MFP3/A or retains NAV", async () => {
    const md = publisher + `### Sector Breakdown
_As of 09/30/2026_
| Sector | Fund |
| --- | ---: |
| U.S. Treasury Debt | 56.1% |
| U.S. Treasury Repurchase Agreement | 43.9% |`;
    const tag = (k: string, v: string) => `<${k}>${v}</${k}>`;
    const fields = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => tag(k, v)).join("");
    const cik = "0001659326", reportDate = "2026-09-30", submissionType = "N-MFP3/A";
    const row = (repo: boolean) => tag("scheduleOfPortfolioSecuritiesInfo", fields({
      nameOfIssuer: repo ? "BOFA SECURITIES INC (REPO)" : "US DEPARTMENT OF THE TREASURY",
      investmentCategory: repo ? "U.S. Treasury Repurchase Agreement, if collateralized only by U.S. Treasuries (including Strips) and cash" : "U.S. Treasury Debt",
      [repo ? "otherUniqueId" : "CUSIPMember"]: repo ? "123456789" : "912797ABC",
      excludingValueOfAnySponsorSupport: repo ? "43.90" : "56.10",
    }));
    const xml = '<edgarSubmission xmlns="http://www.sec.gov/edgar/nmfp3">' + fields({
      headerData: fields({ submissionType }),
      formData: fields({
        generalInfo: fields({ cik, reportDate, seriesId: "S000101820", totalShareClassesInSeries: "1" }),
        classLevelInfo: fields({ classesId: "C000272118", netAssetsOfClass: "98.00" }),
        seriesLevelInfo: fields({ totalValuePortfolioSecurities: "100.00", amortizedCostPortfolioSecurities: "99.00",
          netAssetOfSeries: "98.00", cash: "1.00", totalValueOtherAssets: "0.00", totalValueLiabilities: "2.00" }),
      }) + row(true) + row(false),
    }) + "</edgarSubmission>";
    const pair = (s: string) => [s, s];
    const recent = { form: ["N-MFP3", submissionType], reportDate: pair(reportDate), filingDate: pair("2026-10-01"),
      primaryDocument: pair("primary_doc.xml"), accessionNumber: ["0002071691-26-000002", "0002071691-26-000001"] };
    const run = async (doc: string | { status: number }, body = md, ctx?: { db?: D1Database }, nowSec = dealingAt) => (await runAdapter("jpmorgan-nav", undefined, { nowSec, ctx, network: {
      html: { [JPMORGAN_JLTXX_PUBLISHER_URL]: body, "https://www.sec.gov/Archives/edgar/data/1659326/000207169126000001/primary_doc.xml": doc },
      json: { [`https://data.sec.gov/submissions/CIK${cik}.json`]: { cik, filings: { recent } } },
    } })).result;
    const ok = await run(xml);
    expect(ok.slices.map(s => s.pct)).toEqual([56.1, 43.9]);
    expect(ok.metadata).toMatchObject({ sourceTimestamp: dealingAt - 86400, newestSourceTimestamp: dealingAt });
    // Malformed sibling with two other-series headers is skipped before full XML parse.
    const sibRecent = { form: pair(submissionType), reportDate: pair(reportDate), filingDate: pair("2026-10-01"),
      primaryDocument: pair("primary_doc.xml"), accessionNumber: ["0002071691-26-000003", "0002071691-26-000001"] };
    expect((await runAdapter("jpmorgan-nav", undefined, { nowSec: dealingAt, network: {
      html: { [JPMORGAN_JLTXX_PUBLISHER_URL]: md,
        "https://www.sec.gov/Archives/edgar/data/1659326/000207169126000003/primary_doc.xml": "<edgarSubmission><seriesClassInfo><seriesId>S000999999</seriesId></seriesClassInfo><seriesId>S000999999</seriesId><broken",
        "https://www.sec.gov/Archives/edgar/data/1659326/000207169126000001/primary_doc.xml": xml },
      json: { [`https://data.sec.gov/submissions/CIK${cik}.json`]: { cik, filings: { recent: sibRecent } } },
    } })).result.slices.map(s => s.pct)).toEqual([56.1, 43.9]);
    // Unreadable amendment must not fall through to the superseded original filing.
    expect((await runAdapter("jpmorgan-nav", undefined, { nowSec: dealingAt, network: {
      html: { [JPMORGAN_JLTXX_PUBLISHER_URL]: md,
        "https://www.sec.gov/Archives/edgar/data/1659326/000207169126000001/primary_doc.xml": () => { throw new Error("boom"); },
        "https://www.sec.gov/Archives/edgar/data/1659326/000207169126000002/primary_doc.xml": xml.replace(submissionType, "N-MFP3") },
      json: { [`https://data.sec.gov/submissions/CIK${cik}.json`]: { cik, filings: { recent } } },
    } })).result.warnings?.[0].effect).toBe("degraded");
    for (const status of [403, 429]) expect((await run({ status })).metadata?.details?.lookthroughStatus).toBe(`sec-http-${status}`);
    // Carry valid retained v2 pair within 4,000,000 s (info warning); advance NAV clock & preserve original fetch time.
    const fp = computeLiveReserveConfigFingerprint(jltxx.liveReservesConfig as LiveReservesConfig);
    const db = (fetchedAt = dealingAt, report = ok.metadata, fingerprint = fp, warnings = "[]", warningCount = 0) => mockD1([{ match: "FROM reserve_composition", rows: [{
      stablecoin_id: "jltxx-jpmorgan", slices: JSON.stringify(ok.slices), fetched_at: fetchedAt, source: "jpmorgan-nav",
      attempt_id: "a1", metadata: JSON.stringify(report), warning_count: warningCount, warnings,
      adapter_source_model: "dynamic-mix", adapter_evidence_class: "independent", config_fingerprint: fingerprint,
    }] }]);
    const mdDay2 = md.replaceAll("10/01/2026", "10/02/2026");
    const carried = await run({ status: 429 }, mdDay2, { db: db() }, dealingAt + 86400);
    expect(carried.slices).toEqual(ok.slices);
    expect(carried.warnings?.[0]).toMatchObject({ effect: "info", code: "jltxx-carried-sec-http-429" });
    expect(carried.metadata).toMatchObject({ sourceTimestamp: dealingAt - 86400, newestSourceTimestamp: dealingAt + 86400, navObservedAt: dealingAt + 86400, details: { dealingDate: "2026-10-02", carriedFromFetchedAt: dealingAt } });
    const chained = await run({ status: 429 }, md.replaceAll("10/01/2026", "10/03/2026"), { db: db(dealingAt + 86400, carried.metadata) }, dealingAt + 2 * 86400);
    expect(chained.metadata?.details).toMatchObject({ lookthroughStatus: "carried", dealingDate: "2026-10-03", carriedFromFetchedAt: dealingAt });
    const carriedGap = await run(xml, md.replace("09/30", "10/01"), { db: db() });
    expect(carriedGap.metadata?.details?.lookthroughStatus).toBe("carried");
    expect((await run({ status: 429 }, md, { db: db(dealingAt, ok.metadata, "other-fp") })).warnings?.[0].effect).toBe("degraded");
    expect((await run({ status: 429 }, md, { db: db(dealingAt, ok.metadata, fp, JSON.stringify([{ code: "x", message: "x", severity: "warning", effect: "degraded" }]), 1) })).warnings?.[0].effect).toBe("degraded");
    const expired = await run({ status: 429 }, md.replaceAll("10/01/2026", "11/16/2026"),
      { db: db() }, Date.parse("2026-11-16T00:00:00Z") / 1000);
    expect(expired.warnings?.[0].effect).toBe("degraded");
    for (const r of [
      await run(xml.replace("C000272118", "C000272110")), await run(xml.replace("BOFA", "Other")),
      await run(xml.slice(0, -1)), await run(xml.replace(row(true), "")), await run(xml.replace("99.00", "99.01")),
      await run(xml, md.replace("56.1", "56.2")), await run(xml, md.replace("09/30", "07/31")),
    ]) {
      expect(r.warnings?.[0].effect).toBe("degraded");
      expect(r.metadata).toMatchObject({ sourceTimestamp: dealingAt, navObservedAt: dealingAt, navPerToken: 1 });
    }
  });

  const parse = (body = publisher, age = 0) => parseJpmorganNav(body, dealingAt + age);
  it("requires consistent Token Class identity", () => {
    const snapshot = publisher.replace("Product Facts", "Product Snapshot")
      .replace("**Fund Name**", "**Product name**")
      .replace("- **Ticker**", "- **Ticker Symbol**: JLTXX\n- **Ticker**");
    expect(parse(snapshot)).toEqual(parse());
    for (const [from, to, error] of [
      ["Product name**: JPMorgan", "Product name**: Other", /identity/],
      ["Product name", "Title", /missing/],
      ["Symbol**: JLTXX", "Symbol**: MONY", /identity/],
      ["- **Ticker**: JLTXX", "", /missing/],
    ] as const) expect(() => parse(snapshot.replace(from, to))).toThrow(error);
    expect(() => parse(snapshot + "- **Fund Name**: Other\n")).toThrow(/conflicting/);
    expect(() => parse(publisher + "- **Product name**:\n")).toThrow(/schema/);
  });

  it("uses dealing date and diagnostic class assets", () => {
    const result = parse(publisher + "> Generated: 2026-10-02T22:42:44Z.\n", 86400);
    expect(result.metadata).toMatchObject({ navPerToken: 1, sourceTimestamp: dealingAt, freshnessMode: "verified", details: { classAssetsUsd: 626_640_000, dealingDate: "2026-10-01" } });
    expect(result.metadata).not.toHaveProperty("supplyTokens");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it("observes changed NAV", () => {
    const result = parse(publisher.replace("$1.00", "$0.9973").replace("$626.64mn", "$1.23bn"), 86400);
    expect(result.metadata).toMatchObject({ navPerToken: 0.9973, details: { classAssetsUsd: 1_230_000_000 } });
  });

  it.each([
    ["46655R119", "46655R127"], ["4397", "4398"], ["JLTXX", "MONY"],
    ["-Token Class", "-Other Class"],
    ["**Share Class Assets As of 10/01/2026**", "**Share Class Assets As of 09/30/2026**"],
    ["$1.00", "$0.00"], ["$626.64mn", "$0mn"], ["$626.64mn", "$626.64mm"],
    ["10/01/2026", "02/30/2026"],
  ])("fails closed on identity, accounting or schema drift (%s)", (from, to) => {
    expect(() => parse(publisher.replaceAll(from, to), 86400)).toThrow(/jpmorgan-nav/);
  });

  it("rejects conflicting identity and duplicate NAV rows", () => {
    expect(() => parse(publisher + "- **CUSIP**: 46655R127\n")).toThrow(/conflicting/);
    expect(() => parse(publisher + "- **Transaction NAV As of 10/01/2026**: $1.00\n")).toThrow(/duplicate/);
  });

  it("checks both dealing-date bounds", () => {
    expect(parse(publisher, 3 * 86400).metadata?.navPerToken).toBe(1);
    expect(parse(publisher, BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC).metadata?.navPerToken).toBe(1);
    expect(() => parse(publisher, BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC + 1)).toThrow(/stale/);
    expect(() => parse(publisher, -1)).toThrow(/future/);
  });
});
