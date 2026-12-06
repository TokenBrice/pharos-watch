import { z } from "zod";
import {
  getIndependentAssuranceManifest,
  independentAssuranceSourceTimestamp,
  type IndependentAssuranceManifest,
} from "@shared/lib/independent-assurance";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { computeUnknownExposurePct, normalizeSlices } from "./helpers";
import {
  buildVerifiedIndependentAssuranceResult,
  verifyAssurancePdf,
} from "./independent-assurance";
import { fetchJsonPostWithRetry, fetchTextResponseWithRetry } from "./request";
import type { AdapterContext, AdapterResult } from "./types";
import type { IndependentAssuranceProfile, NewerUnreviewedReport } from "./independent-assurance-types";
import { reserveDegradedWarning } from "./warnings";

const ADAPTER_KEY = "brla-independent-assurance";

/**
 * Reviewed 2026-11-20: pinned Notion block identity for the October 31, 2026 UHY
 * reasonable-assurance report on the official BRLA transparency page. The
 * runtime re-resolves the signed download URL through loadPageChunk /
 * getSignedFileUrls and fails closed on any page-block drift; the bytes are
 * additionally pinned by SHA-256 and length in the reviewed manifest.
 */
export const BRLA_NOTION_PIN = {
  rootPageId: "238ba143-aa2f-4338-902e-e91ebe50298a",
  rootPageTitle: "$BRLA Transparency Page",
  rootContent: [
    "cf1916ba-711b-40c4-94e5-e03624c5ed1f",
    "7bfdab83-655c-450c-a9a3-864148aedf34",
    "c322a3b4-7335-4c35-9537-3b5ac2ce540f",
    "2cba743f-1174-4ccf-9b30-103312db3173",
    "3047f28f-0ae4-80b4-90cd-dd40ecf60481",
    "3917f28f-0ae4-805e-9d52-db401c28fe81",
    "1a67f28f-0ae4-8039-bef1-fbc1e6262bdb",
    "d2906e8b-4cde-47f2-9a37-40a762f81b9c",
    "0e7779a9-ccb4-44f1-8a3e-38c5dce0356a",
    "6ec21b45-4aec-43b7-8ce6-c24ed23f9fd6",
    "71e226ba-7758-4cd1-99c9-b367e6076c6b",
  ],
  yearBlockId: "3047f28f-0ae4-80b4-90cd-dd40ecf60481",
  yearTitle: "2026",
  reportBlockId: "41a7f28f-0ae4-80a0-a0ae-ecf0f8b6ab4b",
  attachmentTitle: "Avenia - Transparency Report - 20261031 (Audit Attestation).pdf",
  attachmentSource:
    "attachment:3fb1ac9a-e7fc-4996-82f3-ccdb66bd93c6:Avenia_-_Transparency_Report_-_20261031_(Audit_Attestation).pdf",
  attachmentId: "3fb1ac9a-e7fc-4996-82f3-ccdb66bd93c6",
} as const;

const BRLA_REPORT_FILE_PATTERN = /^Avenia - Transparency Report - (\d{8}) \(Audit Attestation\)\.pdf$/;

interface NotionBlock {
  id: string;
  type: string;
  title?: string;
  source?: string;
  content?: string[];
}

/** Envelope of Notion's `loadPageChunk`: block entries stay unvalidated here
 *  because `parseNotionBlock` tolerates unrelated malformed records. */
const NotionBlockMapSchema = z.object({
  recordMap: z.object({ block: z.record(z.string(), z.unknown()) }),
});

const NotionSignedUrlsSchema = z.object({ signedUrls: z.array(z.string()) });

function firstTitlePart(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const first: unknown = value[0];
  if (Array.isArray(first) && typeof first[0] === "string") return first[0];
  return undefined;
}

function parseNotionBlock(raw: unknown): NotionBlock | null {
  if (typeof raw !== "object" || raw === null) return null;
  const outer = (raw as { value?: unknown }).value;
  if (typeof outer !== "object" || outer === null) return null;
  const inner = (outer as { value?: unknown }).value;
  if (typeof inner !== "object" || inner === null) return null;
  const block = inner as {
    id?: unknown;
    type?: unknown;
    properties?: Record<string, unknown>;
    content?: unknown;
  };
  if (typeof block.id !== "string" || typeof block.type !== "string") return null;
  return {
    id: block.id,
    type: block.type,
    title: firstTitlePart(block.properties?.title),
    source: firstTitlePart(block.properties?.source),
    content: Array.isArray(block.content)
      ? block.content.filter((item): item is string => typeof item === "string")
      : undefined,
  };
}

/** Notion's private site API lives under /api/v3 on the notion.site origin; it is not a Pharos route. */
function notionApiUrl(host: string, path: string): string {
  return new URL(`/api/v3/${path}`, `https://${host}`).toString();
}

async function loadNotionChunk(
  host: string,
  pageId: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<Record<string, unknown>> {
  const rawPayload = await fetchJsonPostWithRetry<unknown>(
    notionApiUrl(host, "loadPageChunk"),
    { pageId, limit: 100, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false },
    signal,
    10_000,
    ctx,
  );
  const payload = NotionBlockMapSchema.safeParse(rawPayload);
  if (!payload.success) {
    throw new Error(`${ADAPTER_KEY}: Notion loadPageChunk failed schema validation: ${payload.error.issues[0]?.message}`);
  }
  return payload.data.recordMap.block;
}

/**
 * Verifies the official Notion transparency page still resolves the reviewed
 * report attachment and returns a fresh signed download URL. Every
 * pinned identity (root page, root child tree, 2026 header, report block,
 * attachment) must match exactly; any drift fails closed.
 */
export async function verifyBrlaNotionDiscovery(args: {
  manifest: IndependentAssuranceManifest;
  indexUrl: string;
  indexHost: string;
  reportHosts: readonly string[];
  signal: AbortSignal;
  ctx?: AdapterContext;
}): Promise<{ signedUrl: string; sourceTimestamp: number; newerUnreviewedReport: NewerUnreviewedReport | null }> {
  let index: URL;
  try {
    index = new URL(args.indexUrl);
  } catch {
    throw new Error(`${ADAPTER_KEY}: index URL is invalid`);
  }
  if (index.protocol !== "https:") throw new Error(`${ADAPTER_KEY}: index URL must use HTTPS`);
  if (index.hostname.toLowerCase() !== args.indexHost.toLowerCase()) {
    throw new Error(`${ADAPTER_KEY}: index host ${index.hostname} is not reviewed for this profile`);
  }

  const assertIndexResponseHost = (value: string): void => {
    const finalHost = (() => {
      try {
        return new URL(value).hostname.toLowerCase();
      } catch {
        return "";
      }
    })();
    if (finalHost !== args.indexHost.toLowerCase()) {
      throw new Error(`${ADAPTER_KEY}: index response URL drifted`);
    }
  };
  const indexResponse = await fetchTextResponseWithRetry(args.indexUrl, args.signal, 15_000, args.ctx, {
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Mozilla/5.0 Pharos reserve verifier",
    },
    maxRetries: 0,
    validateResponse: (res) => assertIndexResponseHost(res.url || args.indexUrl),
  });
  assertIndexResponseHost(indexResponse.finalUrl);

  const rootBlocks = await loadNotionChunk(args.indexHost, BRLA_NOTION_PIN.rootPageId, args.signal, args.ctx);
  const rootBlock = parseNotionBlock(rootBlocks[BRLA_NOTION_PIN.rootPageId]);
  if (!rootBlock || rootBlock.type !== "page" || rootBlock.title !== BRLA_NOTION_PIN.rootPageTitle) {
    throw new Error(`${ADAPTER_KEY}: official index page identity drifted`);
  }
  if (JSON.stringify(rootBlock.content ?? []) !== JSON.stringify(BRLA_NOTION_PIN.rootContent)) {
    throw new Error(`${ADAPTER_KEY}: official index structure changed; review report selection before publication`);
  }

  const yearBlocks = await loadNotionChunk(args.indexHost, BRLA_NOTION_PIN.yearBlockId, args.signal, args.ctx);
  const yearBlock = parseNotionBlock(yearBlocks[BRLA_NOTION_PIN.yearBlockId]);
  if (!yearBlock || yearBlock.type !== "header" || yearBlock.title !== BRLA_NOTION_PIN.yearTitle) {
    throw new Error(`${ADAPTER_KEY}: ${BRLA_NOTION_PIN.yearTitle} report group identity drifted`);
  }

  let latestReportDate: string | null = null;
  const reviewedReportDate = args.manifest.reportDate.replaceAll("-", "");
  const reviewedDateBlockIds: string[] = [];
  for (const raw of Object.values(yearBlocks)) {
    const block = parseNotionBlock(raw);
    if (!block || block.type !== "file" || !block.title) continue;
    const match = block.title.match(BRLA_REPORT_FILE_PATTERN);
    if (!match) continue;
    const date = match[1];
    if (date === reviewedReportDate) reviewedDateBlockIds.push(block.id);
    if (latestReportDate == null || date > latestReportDate) latestReportDate = date;
  }
  if (latestReportDate == null) {
    throw new Error(`${ADAPTER_KEY}: no dated reports on official index`);
  }
  if (latestReportDate < reviewedReportDate || reviewedDateBlockIds.length !== 1 ||
    reviewedDateBlockIds[0] !== BRLA_NOTION_PIN.reportBlockId) {
    throw new Error(`${ADAPTER_KEY}: reviewed report is missing or duplicated on official index`);
  }
  const reportBlock = parseNotionBlock(yearBlocks[BRLA_NOTION_PIN.reportBlockId]);
  if (!reportBlock || reportBlock.type !== "file" || reportBlock.title !== BRLA_NOTION_PIN.attachmentTitle) {
    throw new Error(`${ADAPTER_KEY}: reviewed report block identity drifted`);
  }
  if (reportBlock.source !== BRLA_NOTION_PIN.attachmentSource) {
    throw new Error(`${ADAPTER_KEY}: reviewed report attachment drifted`);
  }

  const rawSigned = await fetchJsonPostWithRetry<unknown>(
    notionApiUrl(args.indexHost, "getSignedFileUrls"),
    {
      urls: [{ url: BRLA_NOTION_PIN.attachmentSource, permissionRecord: { table: "block", id: BRLA_NOTION_PIN.reportBlockId } }],
    },
    args.signal,
    10_000,
    args.ctx,
  );
  const signed = NotionSignedUrlsSchema.safeParse(rawSigned);
  if (!signed.success) {
    throw new Error(`${ADAPTER_KEY}: Notion getSignedFileUrls failed schema validation: ${signed.error.issues[0]?.message}`);
  }
  const signedUrl = signed.data.signedUrls[0];
  if (!signedUrl) throw new Error(`${ADAPTER_KEY}: Notion returned no signed URL for the reviewed attachment`);
  let parsedSigned: URL;
  try {
    parsedSigned = new URL(signedUrl);
  } catch {
    throw new Error(`${ADAPTER_KEY}: malformed signed URL`);
  }
  if (!args.reportHosts.includes(parsedSigned.hostname.toLowerCase())) {
    throw new Error(`${ADAPTER_KEY}: signed URL host is not reviewed`);
  }
  if (!parsedSigned.pathname.includes(BRLA_NOTION_PIN.attachmentId)) {
    throw new Error(`${ADAPTER_KEY}: signed URL attachment identity drifted`);
  }
  if (parsedSigned.searchParams.get("id") !== BRLA_NOTION_PIN.reportBlockId) {
    throw new Error(`${ADAPTER_KEY}: signed URL block identity drifted`);
  }

  return {
    signedUrl,
    sourceTimestamp: independentAssuranceSourceTimestamp(args.manifest),
    newerUnreviewedReport: latestReportDate > reviewedReportDate
      ? { reportDate: `${latestReportDate.slice(0, 4)}-${latestReportDate.slice(4, 6)}-${latestReportDate.slice(6, 8)}` }
      : null,
  };
}

export async function fetchAndVerifyBrlaPdf(args: {
  manifest: IndependentAssuranceManifest;
  signedUrl: string;
  reportHosts: readonly string[];
  signal: AbortSignal;
  ctx?: AdapterContext;
}): Promise<{ responseUrl: string; byteLength: number }> {
  const artifact = await verifyAssurancePdf({
    manifest: args.manifest,
    reportUrl: args.signedUrl,
    reportHosts: args.reportHosts,
    adapterKey: ADAPTER_KEY,
    signal: args.signal,
    ctx: args.ctx,
    responseHostError: () => `${ADAPTER_KEY}: PDF response host is not reviewed`,
  });
  return { responseUrl: artifact.responseUrl, byteLength: artifact.byteLength };
}
type BrlaAssetClassification = IndependentAssuranceProfile["classifications"][string];
const BRLA_CLASSIFICATIONS: Record<string, BrlaAssetClassification> = {
  "cash-and-cash-equivalents": {
    name: "BRL cash and cash equivalents held at named Brazilian financial institutions",
    risk: "very-low",
    assetClass: "cash",
    issuerOrObligor: "Stark Bank, Woovi, BTG Pactual, Ita\u00fa Unibanco, XP Investimentos",
    riskFactors: ["counterparty", "liquidity", "custody", "concentration"],
    liquidityHorizon: "immediate",
  },
  "repurchase-agreements": {
    name: "Overnight repurchase agreements collateralized by Brazilian corporate debentures",
    risk: "low",
    assetClass: "repo",
    issuerOrObligor: "BTG Pactual and XP Investimentos; Brazilian corporate debentures as collateral",
    riskFactors: ["credit", "counterparty", "liquidity", "custody", "market"],
    liquidityHorizon: "one-day",
  },
};

const BRLA_CASH_INSTITUTION_CODES: readonly string[] = [
  "stark-bank-cash", "woovi-cash", "btg-pactual-cash", "itau-unibanco-cash", "xp-investimentos-cash",
];

interface BrlaClassifiedAsset {
  unclassified?: true;
  sourceKey: string;
  amount: number;
  name: string;
  risk: ReserveSlice["risk"];
  assetClass?: ReserveSlice["assetClass"];
  issuerOrObligor?: string;
  riskFactors?: ReserveSlice["riskFactors"];
  liquidityHorizon?: ReserveSlice["liquidityHorizon"];
}

/**
 * Classifies the reviewed manifest's asset rows into reserve slices. A row with
 * a reviewed classification maps to its classified slice; an observed row with
 * an unreviewed code is still published, without an `assetClass` (the scorer's
 * bounded-unknown path), and its value counts toward `unknownExposurePct`. An
 * unparsable amount fails closed.
 */
export function buildBrlaReserveSlices(manifest: IndependentAssuranceManifest): {
  slices: ReserveSlice[];
  unknownExposurePct: number;
  warnings: ReturnType<typeof reserveDegradedWarning>[];
} {
  const unclassifiedCodes: string[] = [];
  const classifiedAssets: BrlaClassifiedAsset[] = manifest.assets.map((asset) => {
    const amount = Number(asset.amount);
    if (!Number.isFinite(amount)) {
      throw new Error(`${ADAPTER_KEY}: unparsable asset amount for row ${asset.code}`);
    }
    const institutionCash = BRLA_CASH_INSTITUTION_CODES.includes(asset.code);
    const classification = BRLA_CLASSIFICATIONS[institutionCash ? "cash-and-cash-equivalents" : asset.code];
    if (!classification) {
      unclassifiedCodes.push(asset.code);
      return {
        unclassified: true,
        sourceKey: `brla-independent-assurance:brla:${asset.code}`,
        amount,
        name: asset.label,
        risk: "high",
        liquidityHorizon: "unknown",
      };
    }
    return {
      sourceKey: `brla-independent-assurance:brla:${asset.code}`,
      amount,
      name: institutionCash ? asset.label : classification.name,
      risk: classification.risk,
      ...(classification.assetClass ? { assetClass: classification.assetClass } : {}),
      issuerOrObligor: institutionCash ? asset.label : classification.issuerOrObligor,
      ...(classification.riskFactors ? { riskFactors: classification.riskFactors } : {}),
      ...(classification.liquidityHorizon ? { liquidityHorizon: classification.liquidityHorizon } : {}),
    };
  });
  const totalClassifiedAmount = classifiedAssets.reduce((sum, asset) => sum + asset.amount, 0);
  const unknownAmount = classifiedAssets
    .filter((asset) => asset.unclassified)
    .reduce((sum, asset) => sum + asset.amount, 0);
  const slices = normalizeSlices(
    classifiedAssets.map(({ amount, unclassified: _unclassified, ...asset }) => ({ ...asset, pct: (amount / totalClassifiedAmount) * 100 })),
  );
  return {
    slices,
    unknownExposurePct: computeUnknownExposurePct(unknownAmount, totalClassifiedAmount),
    warnings: unclassifiedCodes.length > 0
      ? [reserveDegradedWarning(
          "brla-asset-code-unclassified",
          `Unclassified reserve asset rows: ${unclassifiedCodes.join(", ")}`,
        )]
      : [],
  };
}

export async function fetchBrlaIndependentAssuranceReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params) as
    LiveReserveAdapterParamsByKey["brla-independent-assurance"];
  if (params.product !== "BRLA" || params.profile !== "brla-v1") {
    throw new Error(`${ADAPTER_KEY}: adapter/profile parameter mismatch`);
  }
  if (coin.symbol.toUpperCase() !== "BRLA") {
    throw new Error(`${ADAPTER_KEY}: coin ${coin.id} is not BRLA`);
  }
  const primary = config.inputs.primary;
  if (primary.kind !== "http-html") {
    throw new Error(`${ADAPTER_KEY} adapter requires an http-html primary input`);
  }

  const manifest = getIndependentAssuranceManifest("BRLA");
  if (manifest.profile !== params.profile) {
    throw new Error(`${ADAPTER_KEY}: manifest profile drifted for ${manifest.product}`);
  }
  if (new URL(primary.url).href !== new URL(manifest.officialIndexUrl).href) {
    throw new Error(`${ADAPTER_KEY}: configured index URL is not the reviewed official index`);
  }

  const discovery = await verifyBrlaNotionDiscovery({
    manifest,
    indexUrl: primary.url,
    indexHost: params.indexHost,
    reportHosts: params.reportHosts,
    signal,
    ctx,
  });
  const artifact = await fetchAndVerifyBrlaPdf({
    manifest,
    signedUrl: discovery.signedUrl,
    reportHosts: params.reportHosts,
    signal,
    ctx,
  });
  return buildVerifiedIndependentAssuranceResult({
    manifest,
    requiredAssetCodes: manifest.assets.some(({ code }) => code === "cash-and-cash-equivalents")
      ? ["cash-and-cash-equivalents"]
      : BRLA_CASH_INSTITUTION_CODES,
    errorPrefix: ADAPTER_KEY,
    classify: buildBrlaReserveSlices,
    verifiedResponseUrl: artifact.responseUrl,
    verifiedByteLength: artifact.byteLength,
    sourceTimestamp: discovery.sourceTimestamp,
    adapterKey: ADAPTER_KEY,
    newerUnreviewedReport: discovery.newerUnreviewedReport,
  });
}
