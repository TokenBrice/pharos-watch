import { z } from "zod";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { LATE_MONTHLY_DISCLOSURE_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import type { ReserveSlice } from "@shared/types/reserves";
import { fetchTextWithRetry } from "./helpers";
import type { AdapterContext } from "./types";

const SEC_EDGAR_USER_AGENT = "Pharos/1.0 me@tokenbrice.com";
export const JPMORGAN_JLTXX_SOURCE_KEY = "jpmorgan-nav:class:4397";
const CIK = "0001659326";
const INDEX_URL = `https://data.sec.gov/submissions/CIK${CIK}.json`;
const SERIES = "S000101820";
const CLASS = "C000272118";
const DEBT = "U.S. Treasury Debt";
const REPO = "U.S. Treasury Repurchase Agreement, if collateralized only by U.S. Treasuries (including Strips) and cash";
const DEALERS = new Map([
  ["BOFA SECURITIES INC (REPO)", "BofA Securities"],
  ["WELLS FARGO SECURITIES LLC (REPO)", "Wells Fargo Securities"],
  ["CITIGROUP GLOBAL MARKETS INC. (REPO)", "Citigroup Global Markets"],
]);

export class PortfolioError extends Error {}

function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new PortfolioError(reason);
}

function publishedSectors(body: string, navAt: number, now: number) {
  const sections = body.split(/^### Sector Breakdown\s*$/m);
  requireEvidence(sections.length === 2, "sector-section");
  const lines = sections[1].split(/^#/m, 1)[0].trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (/^\[Disclosure \d+\]$/.test(lines.at(-1)!)) lines.pop();
  const date = /^_As of (\d\d)\/(\d\d)\/(\d{4})_$/.exec(lines[0]);
  requireEvidence(date && lines.length === 5 && lines[1] === "| Sector | Fund |" && lines[2] === "| --- | ---: |", "sector-schema");
  const reportDate = `${date[3]}-${date[1]}-${date[2]}`;
  requireEvidence(isValidIsoDateOnly(reportDate), "sector-date");
  const portfolioDateSec = Date.parse(reportDate) / 1000;
  requireEvidence(portfolioDateSec <= navAt && portfolioDateSec <= now, "portfolio-future");
  requireEvidence(now - portfolioDateSec <= LATE_MONTHLY_DISCLOSURE_SOURCE_MAX_AGE_SEC, "portfolio-stale");
  const tenths = (sector: string) => {
    const prefix = `| ${sector} | `;
    const row = lines.slice(3).find(line => line.startsWith(prefix));
    const match = row && /^(\d{1,3})\.(\d)% \|$/.exec(row.slice(prefix.length));
    requireEvidence(match, "sector-percentage");
    return BigInt(match[1] + match[2]);
  };
  return { reportDate, portfolioDateSec, debt: tenths(DEBT), repo: tenths("U.S. Treasury Repurchase Agreement") };
}

const recentSchema = z.object({
  form: z.array(z.string()), filingDate: z.array(z.string()), reportDate: z.array(z.string()),
  accessionNumber: z.array(z.string()), primaryDocument: z.array(z.string()),
});

function candidates(body: string, now: number) {
  let index: unknown;
  try { index = JSON.parse(body); } catch { throw new PortfolioError("index-json"); }
  const parsed = z.object({ cik: z.literal(CIK), filings: z.object({ recent: recentSchema }) }).safeParse(index);
  requireEvidence(parsed.success, "index-schema");
  const recent = parsed.data.filings.recent;
  requireEvidence(Object.values(recent).every(column => column.length === recent.form.length), "index-columns");
  return recent.form.flatMap((form, i) => {
    if (form !== "N-MFP3" && form !== "N-MFP3/A") return [];
    const accession = recent.accessionNumber[i];
    const reportDate = recent.reportDate[i];
    const filingDate = recent.filingDate[i];
    requireEvidence(isValidIsoDateOnly(reportDate) && isValidIsoDateOnly(filingDate)
      && reportDate <= filingDate && Date.parse(filingDate) / 1000 <= now, "index-date");
    const document = recent.primaryDocument[i];
    requireEvidence(/^\d{10}-\d{2}-\d{6}$/.test(accession)
      && (document === "primary_doc.xml" || /^xslN-MFP3_X\d+\/primary_doc\.xml$/.test(document)), "index-document");
    const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${Number(CIK)}/${accession.replaceAll("-", "")}/primary_doc.xml`;
    return [{ accession, form, reportDate, filingDate, xmlUrl }];
  }).sort((a, b) => b.reportDate.localeCompare(a.reportDate) || b.filingDate.localeCompare(a.filingDate)
    || b.form.length - a.form.length || b.accession.localeCompare(a.accession));
}

interface Element {
  name: string;
  children: Element[];
  text: string;
}

// Accept only the EDGAR N-MFP3 wire subset. Consume every token in order,
// including unmeasured subtrees. No DTD, custom entities, mixed content,
// namespace changes, attributes below the root or recovery from bad nesting.
function parseFiling(body: string) {
  requireEvidence(!/[^\t\r\n\x20-\uD7FF\uE000-\uFFFC]/.test(body), "xml-character");
  const xml = body.replace(/^<\?xml version="1\.0" encoding="UTF-8"\?>\s*/, "");
  const namespace = 'xmlns="http://www.sec.gov/edgar/nmfp3"';
  const root = /^<edgarSubmission ([^<>]{1,512})>/.exec(xml);
  requireEvidence(root && (root[1] === namespace || root[1] ===
    `xsi:schemaLocation="http://www.sec.gov/edgar/nmfp3 eis_NMFP3_Filer.xsd" ${namespace} xmlns:ns3="http://www.sec.gov/edgar/nmfp3common" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`), "xml-root");
  let pos = root[0].length;
  let count = 0;
  function read(name: string, depth: number): Element {
    requireEvidence(depth <= 20, "xml-depth");
    const children: Element[] = [];
    let text = "";
    for (;;) {
      const start = xml.indexOf("<", pos);
      const end = xml.indexOf(">", start);
      requireEvidence(start >= pos && end > start && end - start < 160, "xml-token");
      const value = xml.slice(pos, start).trim();
      const tag = xml.slice(start + 1, end);
      pos = end + 1;
      if (value) {
        requireEvidence(children.length === 0 && tag === "/" + name && !value.includes("]]>")
          && !/&(?!amp;|lt;|gt;|apos;|quot;)/.test(value), "xml-content");
        text = value;
      }
      if (tag === "/" + name) return { name, children, text };
      requireEvidence(/^[a-zA-Z][a-zA-Z0-9_]*\/?$/.test(tag), "xml-tag");
      requireEvidence(++count <= 60_000, "xml-limit");
      children.push(tag.endsWith("/") ? { name: tag.slice(0, -1), children: [], text: "" } : read(tag, depth + 1));
    }
  }
  const submission = read("edgarSubmission", 0);
  requireEvidence(!xml.slice(pos).trim(), "xml-trailing");
  return submission;
}

function one(parent: Element, name: string) {
  const matches = parent.children.filter(child => child.name === name);
  requireEvidence(matches.length === 1, `xml-${name}`);
  return matches[0];
}

function field(parent: Element, name: string) {
  const value = one(parent, name).text;
  requireEvidence(value, `xml-${name}`);
  return value;
}

function cents(parent: Element, name: string) {
  const value = field(parent, name);
  requireEvidence(/^\d{1,13}\.\d{2}$/.test(value), `amount-${name}`);
  return BigInt(value.replace(".", ""));
}

function average(series: Element, name: string) {
  if (!series.children.some(child => child.name === name)) return undefined;
  const value = field(series, name);
  requireEvidence(/^\d{1,3}$/.test(value), `average-${name}`);
  return Number(value);
}

function reconcile(form: Element, sectors: ReturnType<typeof publishedSectors>) {
  const series = one(form, "seriesLevelInfo");
  const total = cents(series, "totalValuePortfolioSecurities");
  const amortized = cents(series, "amortizedCostPortfolioSecurities");
  const cash = cents(series, "cash");
  const otherAssets = cents(series, "totalValueOtherAssets");
  const liabilities = cents(series, "totalValueLiabilities");
  const net = cents(one(form, "classLevelInfo"), "netAssetsOfClass");
  // EDGAR publishes amortized cost only at series level. Individual rows
  // reconcile to securities value, never to NAV or to pledged collateral.
  requireEvidence(net > 0n && amortized > 0n && amortized + cash + otherAssets - liabilities === net
    && net === cents(series, "netAssetOfSeries"), "net-assets-mismatch");

  const rows = form.children.filter(row => row.name === "scheduleOfPortfolioSecuritiesInfo");
  const ids = new Set<string>();
  const repos = new Map<string, bigint>();
  let debt = 0n;
  let repo = 0n;
  for (const row of rows) {
    const value = cents(row, "excludingValueOfAnySponsorSupport");
    const category = field(row, "investmentCategory");
    const issuer = field(row, "nameOfIssuer");
    const id = field(row, category === REPO ? "otherUniqueId" : "CUSIPMember");
    requireEvidence(value > 0n && /^[A-Z0-9]{9}$/.test(id) && !ids.has(id), "security-row");
    ids.add(id);
    if (category === DEBT && issuer === "US DEPARTMENT OF THE TREASURY") {
      debt += value;
    } else {
      requireEvidence(category === REPO, "security-category");
      const dealer = DEALERS.get(issuer);
      requireEvidence(dealer, "repo-counterparty");
      repo += value;
      repos.set(dealer, (repos.get(dealer) ?? 0n) + value);
    }
  }
  requireEvidence(debt > 0n && repo > 0n && debt + repo === total, "securities-mismatch");
  // Compare in half-tenths of a percentage point without rounding either side.
  for (const [value, published] of [[debt, sectors.debt], [repo, sectors.repo]]) {
    const difference = 2000n * value - 2n * published * total;
    requireEvidence(difference >= -total && difference <= total, "sector-mismatch");
  }

  const holdings = [["U.S. Treasury", debt] as const, ...repos];
  const weights = holdings.map(([issuer, value]) => {
    const units = value * 10_000n;
    return { issuer, valueCents: Number(value), rawPct: Number(value) * 100 / Number(total),
      bps: Number(units / total), remainder: Number(units % total) };
  });
  const missing = 10_000 - weights.reduce((sum, w) => sum + w.bps, 0);
  weights.sort((a, b) => b.remainder - a.remainder || a.issuer.localeCompare(b.issuer));
  for (const weight of weights.slice(0, missing)) weight.bps++;
  weights.sort((a, b) => b.valueCents - a.valueCents);
  const slices = weights.map(({ issuer, bps }): ReserveSlice => {
    const direct = issuer === "U.S. Treasury";
    requireEvidence(bps > 0, "display-precision");
    return {
      name: direct ? DEBT : `Treasury repo - ${issuer}`,
      sourceKey: direct ? `${JPMORGAN_JLTXX_SOURCE_KEY}:treasury`
        : `${JPMORGAN_JLTXX_SOURCE_KEY}:repo:${issuer.toLowerCase().replaceAll(" ", "-")}`,
      assetClass: direct ? "government-security" : "repo", issuerOrObligor: issuer,
      risk: direct ? "very-low" : "low", pct: bps / 100,
      riskFactors: direct ? ["duration", "liquidity", "custody", "legal"] : ["counterparty", "market", "liquidity", "custody", "legal"],
      liquidityHorizon: "seven-days",
    };
  });
  return {
    slices,
    details: {
      securityCount: rows.length, wamDays: average(series, "averagePortfolioMaturity"), walDays: average(series, "averageLifeMaturity"),
      totalsCents: { securities: Number(total), treasuryDebt: Number(debt), treasuryRepo: Number(repo), amortizedCost: Number(amortized),
        cash: Number(cash), otherAssets: Number(otherAssets), liabilities: Number(liabilities), classNetAssets: Number(net) },
      counterparties: [...repos.keys()],
      weights: weights.map(({ issuer, valueCents, rawPct }) => ({ issuer, valueCents, rawPct })),
    },
  };
}

export async function fetchJltxxPortfolio(
  publisher: string, navAt: number, now: number, signal: AbortSignal, ctx?: AdapterContext,
) {
  const sectors = publishedSectors(publisher, navAt, now);
  // One index plus at most six documents, sequentially, no retries. Leave
  // the outer attempt time to return a valid daily NAV on a slow SEC read.
  const deadline = Math.min(Date.now() + 12_000, (ctx?.attemptDeadlineMs ?? Infinity) - 750);
  async function read(url: string, maxResponseBytes: number) {
    const remaining = deadline - Date.now();
    requireEvidence(remaining > 0, "sec-deadline");
    try {
      return await fetchTextWithRetry(url, signal, Math.min(remaining, 5_000), ctx, {
        maxRetries: 0, maxResponseBytes, redirect: "manual", headers: { "User-Agent": SEC_EDGAR_USER_AGENT },
        validateResponse(response) {
          requireEvidence(response.status === 200, `sec-http-${response.status}`);
        },
      });
    } catch (error) {
      if (error instanceof PortfolioError || signal.aborted) throw error;
      throw new PortfolioError("sec-read");
    }
  }
  const filings = candidates(await read(INDEX_URL, 512 * 1024), now);
  const unreadableAmendmentDates = new Set<string>();
  for (const filing of filings.slice(0, 6)) {
    if (filing.reportDate < sectors.reportDate) break;
    let raw: string;
    try {
      raw = await read(filing.xmlUrl, 4 * 1024 * 1024);
    } catch (error) {
      if (error instanceof PortfolioError && error.message === "sec-read") {
        if (filing.form === "N-MFP3/A") unreadableAmendmentDates.add(filing.reportDate);
        continue;
      }
      throw error;
    }
    const header = raw.slice(0, 8192);
    if (!header.includes("<!")) {
      const hints = [...header.matchAll(/<seriesId>(S\d{9})<\/seriesId>/g), ...header.matchAll(/<[A-Za-z0-9_.-]+:seriesId>(S\d{9})<\/[A-Za-z0-9_.-]+:seriesId>/g)];
      if (hints.length > 0 && !hints.some((h) => h[1] === SERIES)) continue;
    }
    if (filing.form === "N-MFP3" && unreadableAmendmentDates.has(filing.reportDate)) {
      throw new PortfolioError("sec-read");
    }
    const submission = parseFiling(raw);
    const form = one(submission, "formData");
    const info = one(form, "generalInfo");
    requireEvidence(field(one(submission, "headerData"), "submissionType") === filing.form
      && field(info, "cik") === CIK && field(info, "reportDate") === filing.reportDate, "filing-identity");
    const series = field(info, "seriesId");
    requireEvidence(/^S\d{9}$/.test(series), "series-id");
    if (series !== SERIES) continue;
    requireEvidence(field(info, "totalShareClassesInSeries") === "1" && field(one(form, "classLevelInfo"), "classesId") === CLASS, "class-id");
    requireEvidence(filing.reportDate === sectors.reportDate, "report-date-mismatch");
    const { slices, details } = reconcile(form, sectors);
    return {
      slices, portfolioDateSec: sectors.portfolioDateSec,
      details: { ...filing, indexUrl: INDEX_URL, series, classId: CLASS, ...details },
    };
  }
  throw new PortfolioError("no-matching-filing");
}
