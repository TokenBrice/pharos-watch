import { readGzipBufferFixture, readGzipJsonFixture, readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL as NodeURL, URL } from "node:url";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import * as assurance from "@shared/lib/independent-assurance";
import { runAdapter, installAdapterNetwork, type AdapterHttpResponse, resolveAdapterCoin } from "./reserve-adapter.test-support";
import {
  getIndependentAssuranceManifest,
  reconcileIndependentAssuranceManifest,
  independentAssuranceSourceTimestamp,
  IndependentAssuranceManifestSchema,
} from "@shared/lib/independent-assurance";
import {
  PaxosDiscoveryError,
  readPaxosReportSelection,
  verifyPaxosDiscovery,
  type PaxosDiscoveryFailureCode,
  type PaxosProductBinding,
} from "../paxos-independent-assurance";
import { PAXOS_REVIEWED_REPORT_ARCHIVE } from "../paxos-reviewed-report-archive";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { FDUSD_INDEPENDENT_ASSURANCE_PROFILE } from "../fdusd-independent-assurance-profile";
import { getReserveAdapter } from "../index";
import { validateAdapterOutput } from "../validate";
import { PDF_BYTES, installFetch, verifyFixtureIndex } from "./independent-assurance.test-support";
import {
  LIVE_RESERVE_ADAPTER_DEFINITIONS,
  computeLiveReserveConfigFingerprint,
  NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC,
} from "@shared/lib/live-reserve-adapters";
import {
  fiddIndependentAssuranceProfile,
  fiddReportDate,
} from "../fidd-independent-assurance";
import { verifyIndependentAssuranceReport } from "../independent-assurance";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import gusd from "@shared/data/stablecoins/coins/gusd-gemini.json";
import {
  fetchGeminiIndependentAssuranceReserves,
  verifyGeminiContentfulIndex,
} from "../gemini-independent-assurance";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { MYRC_INDEPENDENT_ASSURANCE_PROFILE, verifyMyrcIndexJson } from "../myrc-independent-assurance";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import { RLUSD_INDEPENDENT_ASSURANCE_PROFILE as profile } from "../rlusd-independent-assurance-profile";
import { ASSURANCE_RECONCILIATION_TOLERANCES } from "@shared/lib/independent-assurance-tolerances";

interface MyrcIndexRow {
  year: number;
  month: number;
  reservedAmount: number;
  createdAt: string;
  updatedAt: string;
  fileUrl: string;
}
const index = readGzipJsonFixture<MyrcIndexRow[]>(new URL("./fixtures/myrc-index-2026-10-07.json.gz", import.meta.url));

const SITE = "https://framerusercontent.com/sites/3LisDBBNdK504GXe51PoGF";
const MAIN_URL = `${SITE}/script_main.wa79stHA.mjs`;
// Full captures from script_main.wa79stHA (2026-12-08T14:24Z) except USDG,
// republished under script_main.Q7iOimmU (2026-12-12T03:02:10Z).
const PAGE_CAPTURES = {
  PAXG: { file: "./fixtures/paxos/paxg-2026-12-08.module.txt.gz", bytes: 30_448, sha256: "b27755075f94b284a2f962fce0ae7737c8887eb809a4a54c6fffacb4a3e2ecf0", reports: 86 },
  PYUSD: { file: "./fixtures/paxos/pyusd-2026-12-08.module.txt.gz", bytes: 27_018, sha256: "776c1d20248fb24486948e00a8dc77f98df4c16b698a47fcfc5eeb457513d34b", reports: 40 },
  USDG: { file: "./fixtures/paxos/usdg-2026-12-12.module.txt.gz", bytes: 23_407, sha256: "3a4e06740601eeb2ddfa254fe695b02bbb413cdca477110b668eb5a9c422a89b", reports: 25 },
  USDP: { file: "./fixtures/paxos/usdp-2026-12-08.module.txt.gz", bytes: 31_489, sha256: "8ea9671a2834af54a7a0ee00ffc7156f9f4c31d7b814eac94a227aa93ff6b275", reports: 98 },
} as const;
const CASES = [
  { product: "PAXG", id: "paxg-paxos", module: "avuWnv-e4HFIELSNnQP7baCWD7zHbPbWAQvl15RQSvE.COc2L5Bz.mjs", now: "2026-12-08T00:00:00Z", assets: 446552, liabilities: 446552, asOf: "2026-10-30T17:00:00-04:00", classes: ["commodity-allocated"] },
  { product: "PYUSD", id: "pyusd-paypal", module: "SAVHUiEw0HPq6DH05ipqb0NsQ55rBrp9DKKYEGwJw58.BbQRZPiU.mjs", now: "2026-12-08T00:00:00Z", assets: 2841351208, liabilities: 2834081181, asOf: "2026-10-30T17:00:00-04:00", classes: ["bank-deposit", "repo", "treasury-bill"] },
  { product: "USDG", id: "usdg-paxos", module: "VCnptFUDJ9zC1XGhKVLaHKgjVwd_uoajx8isWFtlaF0.lNs2fJje.mjs", now: "2026-12-12T03:03:00Z", assets: 3010206586, liabilities: 3005563294, asOf: "2026-10-30T17:00:00-04:00", classes: ["bank-deposit", "money-market-fund", "treasury-bill"] },
  { product: "USDP", id: "usdp-paxos", module: "Q_3-xrtnLJJNxvsH7wMSKf8GP9X7Npwm0qG9kcCmT8Y.BNfXNrLg.mjs", now: "2026-12-08T00:00:00Z", assets: 22536743, liabilities: 22498494, asOf: "2026-10-30T17:00:00-04:00", classes: ["bank-deposit", "repo"] },
] as const;
const stripCaptureHeader = (text: string) => text.replace(/^<!--[^]*?-->\s*/, "");
const readText = (name: string) => stripCaptureHeader(readFileSync(new NodeURL(`./fixtures/paxos/${name}`, import.meta.url), "utf8"));
const MIGRATED_MAIN = readText("main-2026-12-08.mjs.txt");
function fixture(product: string): string {
  const capture = PAGE_CAPTURES[product as keyof typeof PAGE_CAPTURES];
  // https://framerusercontent.com/sites/3LisDBBNdK504GXe51PoGF/<pageModuleId>.<chunk>.mjs
  const bytes = readGzipBufferFixture(new NodeURL(capture.file, import.meta.url));
  expect(bytes.byteLength).toBe(capture.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(capture.sha256);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

const PDF = "%PDF-1.7 scoped assurance fixture";
const PDF_SHA = createHash("sha256").update(PDF).digest("hex");
const NEWER_PDF = "https://framerusercontent.com/assets/September2026Unreviewed.pdf";

describe("Paxos product assurance", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(CASES)("$product admits the reviewed selection, reconciles liabilities and degrades on a newer report", async (row) => {
    const original = assurance.getIndependentAssuranceManifest(row.product);
    const manifest = { ...original, reportByteLength: PDF.length, reportSha256: PDF_SHA };
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(manifest);
    const page = fixture(row.product);
    const archive = PAXOS_REVIEWED_REPORT_ARCHIVE[row.product];
    const selection = readPaxosReportSelection(page);
    expect(selection).toHaveLength(PAGE_CAPTURES[row.product].reports);
    expect(selection).toContain(manifest.reportUrl);
    for (const url of selection) expect(archive).toContain(url.replace(/^.*\/(\w+)\.pdf$/, "$1"));
    const nextModule = row.module.replace(/\.[^.]+\.mjs$/, ".SeptemberChunk.mjs");
    let changed = false;
    const newerPage = `${page}\nconst september={file:\`${NEWER_PDF}\`};`;
    expect(newerPage).not.toBe(page);
    expect(newerPage).toContain(manifest.reportUrl);
    const mainUrl = row.product === "USDG" ? `${SITE}/script_main.Q7iOimmU.mjs` : MAIN_URL;
    const main = row.product === "USDG" ? readText("main-2026-12-12.mjs.txt") : MIGRATED_MAIN;
    const network = installAdapterNetwork({
      html: {
        [manifest.officialIndexUrl]: `<script src="${mainUrl}"></script>`,
        [mainUrl]: () => main.replace(row.module, changed ? nextModule : row.module),
        [new URL(row.module, mainUrl).href]: page,
        [new URL(nextModule, mainUrl).href]: newerPage,
        [manifest.reportUrl]: { body: PDF, headers: { "content-type": "application/pdf" } },
      },
    });
    const nowSec = Math.floor(Date.parse(row.now) / 1000);
    const { result } = await runAdapter("paxos-independent-assurance", row.id, { network, nowSec });
    expect(result.warnings?.some((w) => w.code === "newer-unreviewed-report")).not.toBe(true);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(row.assets / row.liabilities, 12);
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse(row.asOf) / 1000);
    expect(result.slices.map((s) => s.assetClass).sort()).toEqual([...row.classes].sort());
    expect(() => assurance.reconcileIndependentAssuranceManifest({
      ...original, liabilities: original.liabilities.map((l, i) => i === 0 ? { ...l, amount: String(Number(l.amount) - 1) } : l),
    })).toThrow(/liability total/);
    changed = true;
    const { result: newer } = await runAdapter("paxos-independent-assurance", row.id, { network, nowSec });
    expect(newer.slices).toEqual(result.slices);
    expect(newer.metadata?.sourceTimestamp).toBe(result.metadata?.sourceTimestamp);
    expect(newer.warnings).toContainEqual(expect.objectContaining({ code: "newer-unreviewed-report", effect: "degraded", message: expect.stringContaining(NEWER_PDF) }));
  });

  it("rejects the retired USDG page identity before requesting its archive", async () => {
    const manifest = getIndependentAssuranceManifest("USDG");
    const network = installAdapterNetwork({
      html: {
        [manifest.officialIndexUrl]: `<script src="${MAIN_URL}"></script>`,
        [MAIN_URL]: MIGRATED_MAIN,
      },
    });
    await expect(runAdapter("paxos-independent-assurance", "usdg-paxos", { network, validate: false }))
      .rejects.toMatchObject({ code: "page-module-identity-drifted" });
  });

  it.each(["length", "SHA-256"] as const)("retains the manifest PDF %s gate after page verification", async (gate) => {
    const tampered = `${PDF} `;
    const original = assurance.getIndependentAssuranceManifest("PYUSD");
    const manifest = { ...original, reportByteLength: gate === "length" ? PDF.length : tampered.length, reportSha256: PDF_SHA };
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(manifest);
    const row = CASES[1];
    const network = installAdapterNetwork({
      html: {
        [manifest.officialIndexUrl]: `<script src="${MAIN_URL}"></script>`,
        [MAIN_URL]: MIGRATED_MAIN,
        [new URL(row.module, MAIN_URL).href]: fixture("PYUSD"),
        [manifest.reportUrl]: { body: tampered, headers: { "content-type": "application/pdf" } },
      },
    });
    await expect(runAdapter("paxos-independent-assurance", row.id, {
      network, nowSec: Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000), validate: false,
    })).rejects.toThrow(gate === "length" ? "PDF byte length" : "PDF SHA-256");
  });
});

const PAXG_SITE = "https://framerusercontent.com/sites/3XxgTiMfDKU2yZKNfef9sl";
const PAXG_MAIN_URL = `${PAXG_SITE}/script_main.DWSgnPFN.mjs`;
const PAXG_ID = "9XsTDCj88fcSkvOKlIugorJnpRlJ-sQBU3zcghHZAGU";
const PAXG_CHUNK = "Cm5Lb3KG";
const PAGE_URL = `${PAXG_SITE}/${PAXG_ID}.${PAXG_CHUNK}.mjs`;
const ASSET = "https://framerusercontent.com/assets/";
const REPORT_URL = `${ASSET}uwWybrLRlgkC4vexP3yLyrQVeV0.pdf`;
const CURRENT_REPORT_URL = getIndependentAssuranceManifest("PAXG").reportUrl;
const BINDING: PaxosProductBinding = {
  siteOrigin: PAXG_SITE, routePath: "/paxg-transparency", pageModuleId: PAXG_ID,
  reviewedReportAssetIds: PAXOS_REVIEWED_REPORT_ARCHIVE.PAXG,
};
const INDEX = readText("index-2026-10-14.html");
const MAIN = readText("main-2026-10-14.mjs.txt");
const PAGE = stripCaptureHeader(readGzipTextFixture(new NodeURL("./fixtures/paxos/paxg-2026-10-27.mjs.txt.gz", import.meta.url)));
// Captured 2026-09-30 from
// https://framerusercontent.com/sites/3XxgTiMfDKU2yZKNfef9sl/9XsTDCj88fcSkvOKlIugorJnpRlJ-sQBU3zcghHZAGU.-iP-KhFb.mjs
const septemberBytes = readGzipBufferFixture(new NodeURL("./fixtures/paxos/paxg-2026-09-30.module.json.gz", import.meta.url));
const SEPTEMBER_PAGE = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(septemberBytes);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const route = (path: string, module = `${PAXG_ID}.${PAXG_CHUNK}.mjs`) =>
  `{page:L(()=>import(\`./${module}\`)),path:${path}}`;
const discover = (html = INDEX, binding = BINDING, reportUrl = REPORT_URL) =>
  verifyPaxosDiscovery(html, binding, reportUrl, AbortSignal.timeout(5000));

function network(main = MAIN, page = PAGE) {
  return installAdapterNetwork({ html: { [PAXG_MAIN_URL]: main, [PAGE_URL]: page } });
}

const admitted = (page: string, newerUrl?: string) => ({
  page, newerUnreviewedReport: newerUrl ? { reportUrl: newerUrl } : null,
});

async function expectFailure(promise: Promise<unknown>, code: PaxosDiscoveryFailureCode) {
  const error = await promise.then(
    () => { throw new Error(`expected discovery to reject with ${code}`); },
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(PaxosDiscoveryError);
  expect((error as PaxosDiscoveryError).code).toBe(code);
}

describe("Paxos discovered main module and report-selection list", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts the historical captured index, main and reviewed product bytes", async () => {
    const installed = network();
    await expect(discover()).resolves.toEqual(admitted(PAGE));
    expect(installed.fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("accepts a renamed main module with byte-identical product page", async () => {
    const renamed = `${PAXG_SITE}/script_main.NewMainHash.mjs`;
    const html = INDEX.replace(PAXG_MAIN_URL, renamed);
    installAdapterNetwork({ html: { [renamed]: MAIN, [PAGE_URL]: PAGE } });
    await expect(discover(html)).resolves.toEqual(admitted(PAGE));
  });

  it("reads the reviewed report selection from the real October 27 capture and the older September 30 capture", () => {
    expect(septemberBytes.byteLength).toBe(444_932);
    expect(hash(SEPTEMBER_PAGE)).toBe("3abe90e5439ad20619f0a1f799e4c4279f7ab5cc378177ba8efd97367c6f7048");
    expect(hash(PAGE)).toBe("790704ff5bcc995fc7b25b69e7f4887ec69348e1e18755744be0608518588375");
    const selection = readPaxosReportSelection(PAGE);
    // The September 30 capture predates only the September 30 report itself.
    expect(readPaxosReportSelection(SEPTEMBER_PAGE)).toEqual(selection.filter((url) => url !== REPORT_URL));
    expect(selection).toContain(REPORT_URL);
    const archivedWithoutNewer = BINDING.reviewedReportAssetIds.filter((id) => `https://framerusercontent.com/assets/${id}.pdf` !== CURRENT_REPORT_URL);
    expect(selection.map((url) => url.replace(/^.*\/(\w+)\.pdf$/, "$1")).sort()).toEqual([...archivedWithoutNewer].sort());
  });

  it("reads the migrated literal month selection and detects a newly listed month", async () => {
    const page = fixture("PAXG");
    network(MAIN, page);
    await expect(discover(INDEX, BINDING, CURRENT_REPORT_URL)).resolves.toEqual(admitted(page));
    for (const k of ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]) {
      expect(readPaxosReportSelection(`const y=[{${k}:\`${CURRENT_REPORT_URL}\`,year:\`2026\`}];`)).toEqual([CURRENT_REPORT_URL]);
    }
    const nov = `${ASSET}UnreviewedNovember.pdf`;
    // The captured module ends on its `//# sourceMappingURL=` line, so the appended entry needs its own line.
    const newerPage = `${page}\nconst next={nov:\`${nov}\`};`;
    network(MAIN, newerPage);
    await expect(discover(INDEX, BINDING, CURRENT_REPORT_URL)).resolves.toEqual(admitted(newerPage, nov));
    network(MAIN, page.replace(CURRENT_REPORT_URL, `${ASSET}ReplacedOctober.pdf`));
    await expectFailure(discover(INDEX, BINDING, CURRENT_REPORT_URL), "report-binding-missing");
  });

  it("rejects a re-served historical capture that predates the reviewed report", async () => {
    const oldUrl = `${PAXG_SITE}/${PAXG_ID}.-iP-KhFb.mjs`;
    const oldMain = MAIN.replace(`${PAXG_ID}.${PAXG_CHUNK}.mjs`, `${PAXG_ID}.-iP-KhFb.mjs`);
    installAdapterNetwork({ html: { [PAXG_MAIN_URL]: oldMain, [oldUrl]: SEPTEMBER_PAGE } });
    await expectFailure(discover(), "report-binding-missing");
  });

  // Import expressions below are unexecuted upstream-source attack fixtures,
  // not module loads in this test; static imports cannot represent that input.
  const republished = async (page: string) => {
    expect(page).not.toBe(PAGE);
    const nextUrl = `${PAXG_SITE}/${PAXG_ID}.NextChunk.mjs`;
    const main = MAIN.replace(`${PAXG_ID}.${PAXG_CHUNK}.mjs`, `${PAXG_ID}.NextChunk.mjs`);
    installAdapterNetwork({ html: { [PAXG_MAIN_URL]: main, [nextUrl]: page } });
    return discover();
  };
  const beforeSourceMap = (code: string) => PAGE.replace("\n//# sourceMappingURL=", `\n${code}\n//# sourceMappingURL=`);
  const NEWER = `${ASSET}SeptemberReport.pdf`;
  const failRoute = (m: string) => { network(m); return expectFailure(discover(), "route-table-unrecognized"); };
  const s = beforeSourceMap;

  it.each([
    ["same-length report label change", PAGE.replace("buttonText:`Aug`", "buttonText:`Sep`")],
    ["local binding rename", PAGE.replace("D as t", "D as renamedLocal")],
    ["module swap", PAGE.replace('from"./Pdfviewer.DCDdU355.mjs"', 'from"./PdfViewer.NewChunk.mjs"')],
    ["nonleading static imports", `const beforeImports=1;${PAGE}`],
    ["other byte change", s("// non-source-map comment")],
  ])("admits cosmetic page churn while the reviewed selection is unchanged (%s)", async (_label, page) => {
    await expect(republished(page)).resolves.toEqual(admitted(page));
  });

  it.each([
    ["added literal entry", s(`const september={file:\`${NEWER}\`};`)],
    ["added Framer variant override", s(`const september={file:\`${REPORT_URL}\`,...q({Sep:{file:\`${NEWER}\`}},v,C)};`)],
  ])("reports a newer unreviewed report without failing (%s)", async (_label, page) => {
    await expect(republished(page)).resolves.toEqual(admitted(page, NEWER));
  });

  it.each([
    ["dynamic page import", s("const report=await import('./SeptemberReport.mjs');")],
    ["dynamic import in template expression", s("const report=`${await import('./SeptemberReport.mjs')}`;")],
    ["non-literal file entry", s("const september={file:reportUrl};")],
    ["shorthand file entry", s("const september={file};")],
    ["computed file entry", s(`const september={["file"]:\`${NEWER}\`};`)],
    ["computed key overriding the reviewed entry", s(`const september={file:\`${REPORT_URL}\`,["fi"+"le"]:"${ASSET}"+"Sept"+".pdf"};`)],
    ["concatenated file value", s(`const september={file:"${ASSET}"+"Sept.pdf"};`)],
    ["off-host file entry", s("const september={file:`https://evil.example.com/report.pdf`};")],
    ["entry inside an opaque template", s(`const september=\`\${x({file:\`${NEWER}\`})}\`;`)],
    ["asset URL inside a comment", s(`// ${NEWER}`)],
    ["member assignment", s(`selection.file="${ASSET}"+"New.pdf";`)],
    ["object spread after a reviewed file", s(`const september={file:\`${REPORT_URL}\`,...reportOverride};`)],
    ["quoted key", s(`const september={"file":\`${NEWER}\`};`)],
    ["escaped key", s(`const september={"\\x66ile":\`${NEWER}\`};`)],
    ["getter", s(`const september={get file(){return "${ASSET}"+"New.pdf";}};`)],
    ["computed accessor", s('const september={get ["fi"+"le"](){return reportUrl;}};')],
    ["report-named computed member", s('selection["file"]=reportUrl;')],
    ["concatenated computed member", s('selection["fi"+"le"]=reportUrl;')],
  ])("rejects an unrecognized report selection (%s)", async (_label, page) => {
    await expectFailure(republished(page), "report-selection-unrecognized");
    await expectFailure(republished(page.replaceAll("file", "sep")), "report-selection-unrecognized");
  });

  it.each(["\n", "\r", "\u2028", "\u2029"])("ignores comment decoys and recognizes executable computed paths after %j", async (terminator) => {
    const installed = network(`//${route("`/paxg-transparency`")}${terminator}const active=${route('`/paxg-${"transparency"}`', "UnreviewedPage.NewHash.mjs")};`);
    await expectFailure(discover(), "route-table-unrecognized");
    expect(installed.fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    `/*${route("`/paxg-transparency`")}*/`,
    `const inert=${JSON.stringify(route("`/paxg-transparency`"))};`,
    `const inert=\`import("./${PAXG_ID}.${PAXG_CHUNK}.mjs"),path:"/paxg-transparency"\`;`,
    'const inert=`before ${"nested ` template text"} after`;',
    `const inert=/import\\(.*\\)path:\\x60\\/paxg-transparency\\x60/;`,
    `if(ready)/import\\(.*\\)path:\\x60\\/paxg-transparency\\x60/.test("text");`,
  ])("ignores routes inside comments, strings, templates and regular expressions", async (decoy) => {
    network(`${decoy}const active=${route("`/other-route`")};`);
    await expectFailure(discover(), "route-binding-missing");
  });

  it.each([
    '`/paxg-${"transparency"}`', '`/paxg-` + "transparency"', '`/other-route`.replace("other-route","paxg-transparency")', "computedPath",
  ])("rejects a nonliteral/partial route path (%s)", async (path) => { await failRoute(`const routes=${route(path)};`); });

  it("rejects computed property and shorthand route paths", async () => {
    await failRoute(`const routes={page:L(()=>import(\`./${PAXG_ID}.${PAXG_CHUNK}.mjs\`)),["path"]:\`/paxg-transparency\`};`);
    await failRoute(`const routes={page:L(()=>import(\`./${PAXG_ID}.${PAXG_CHUNK}.mjs\`)),path};`);
  });

  it("rejects duplicate active bindings", async () => {
    network(`const routes=[${route("`/paxg-transparency`")},${route("`/paxg-transparency`")}];`);
    await expectFailure(discover(), "route-binding-ambiguous");
  });

  it.each([
    `const L=()=>()=>import('./NewPage.Hash.mjs');const routes=${route("'/paxg-transparency'")};`,
    `const newer={page:()=>import('./NewPage.Hash.mjs')};const routes={page:L(()=>import('./${PAXG_ID}.${PAXG_CHUNK}.mjs')),path:'/paxg-transparency',...newer};`,
    `const routes=${route("'/paxg-transparency'")};routes.page=()=>import('./NewPage.Hash.mjs');`,
  ])("rejects the reviewer's helper, spread and later-assignment repros", failRoute);

  it("corroborates the product wrapper against the other route entries", async () => {
    const main = `const routes={product:${route("'/paxg-transparency'")},other:${route("'/other-route'")}};`;
    network(main);
    await expect(discover()).resolves.toEqual(admitted(PAGE));
    network(`${main}const unrelated={};unrelated.page=()=>import('./OtherPage.Hash.mjs');`);
    await expect(discover()).resolves.toEqual(admitted(PAGE));
    await failRoute(main.replace("product:{page:L(", "product:{page:UnreviewedHelper("));
  });

  it.each(["routes.product.page", 'routes["product"]["page"]'])("rejects later page writes in a corroborated table (%s)", async (member) => {
    await failRoute(`const routes={product:${route("'/paxg-transparency'")},other:${route("'/other-route'")}};${member}=()=>import('./NewPage.Hash.mjs');`);
  });

  it("rejects spreads in a corroborated product route table", async () => {
    await failRoute(`const newer={page:()=>import('./NewPage.Hash.mjs')};const routes={product:${route("'/paxg-transparency'").slice(0, -1)},...newer},other:${route("'/other-route'")}};`);
  });

  it("rejects unrecognized page imports and unterminated comments", async () => {
    await failRoute('const routes={page:L(()=>import(moduleName)),path:`/paxg-transparency`};');
    await failRoute(`${MAIN}\n/* unterminated`);
  });

  it("rejects missing and ambiguous main scripts without fetching", async () => {
    const installed = network();
    await expectFailure(discover("<html></html>"), "main-module-missing");
    await expectFailure(discover(INDEX + INDEX), "main-module-ambiguous");
    expect(installed.fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an unreviewed main origin and page identity", async () => {
    const installed = network();
    await expectFailure(discover(INDEX.replace(PAXG_SITE, "https://evil.example.com")), "main-module-origin-drifted");
    expect(installed.fetchSpy).not.toHaveBeenCalled();
    network(MAIN.replace(`${PAXG_ID}.${PAXG_CHUNK}.mjs`, "UnreviewedPage.NewHash.mjs"));
    await expectFailure(discover(), "page-module-identity-drifted");
  });

  it("rejects main and page redirects", async () => {
    installAdapterNetwork({ html: { [PAXG_MAIN_URL]: { body: MAIN, url: `${PAXG_MAIN_URL}.redirect` } } });
    await expectFailure(discover(), "main-module-response-drifted");
    installAdapterNetwork({ html: { [PAXG_MAIN_URL]: MAIN, [PAGE_URL]: { body: PAGE, url: `${PAGE_URL}.redirect` } } });
    await expectFailure(discover(), "page-module-response-drifted");
  });

  it("fails closed when the reviewed report leaves the selection or the reviewed archive", async () => {
    network(MAIN, PAGE.replaceAll(`file:\`${REPORT_URL}\``, `file:\`${ASSET}OtherReport.pdf\``));
    await expectFailure(discover(), "report-binding-missing");
    network();
    const reviewedId = REPORT_URL.replace(/^.*\/(\w+)\.pdf$/, "$1");
    await expectFailure(discover(INDEX, { ...BINDING, reviewedReportAssetIds: BINDING.reviewedReportAssetIds.filter((id) => id !== reviewedId) }), "report-binding-missing");
  });

  it("reconciles every native gold liability and rejects an omitted Solana row", () => {
    const manifest = getIndependentAssuranceManifest("PAXG");
    expect(reconcileIndependentAssuranceManifest(manifest)).toMatchObject({ computedAssetTotal: "446552", liabilityTotal: "446552", collateralizationRatio: 1 });
    for (const row of [
      { code: "solana", label: "PAXG redeemable Solana tokens", amount: "3211" },
      { code: "robinhood", label: "PAXG redeemable Robinhood tokens", amount: "10" },
      { code: "base", label: "PAXG redeemable Base tokens", amount: "440" },
      { code: "access-restricted", label: "PAXG temporarily access-restricted tokens backed by reserves", amount: "1951" },
    ]) expect(manifest.liabilities).toContainEqual(row);
    expect(() => reconcileIndependentAssuranceManifest({ ...manifest, liabilities: manifest.liabilities.filter((row) => row.code !== "solana") }))
      .toThrow("liability total 443341 does not match manifest 446552");
  });
});

const reviewed = getIndependentAssuranceManifest("FDUSD");

const FEB_2026_HREF =
  "https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/69b8bb692133e7d22020f80a_FD121_(BVI)_-_ISAE3000_Attestation_Report_on_Reserves_Account_(Feb_2026)_(FINAL).pdf";
const SEP_2025_HREF =
  "https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/68f09f623c0571b23acecbcc_ISAE3000_-_Attestion_Report_on_Reserves_Account_(Sept_2025)_Final.pdf";
const YEARLESS_HREF = "https://cdn.prod.website-files.com/Attestation%20Report%20on%20Reserves%20Account%20Sept.pdf";


// Webflow CDN cohort: the June signed-image report (no ISAE 3000 marker) and a
// whitepaper handout carrying an ISAE 3000 label must both stay out of the
// candidate set; only the reviewed AOGB report may remain.
const OFF_COHORT_LINKS = `
  <a href="https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/6a55fa1246d16025bd7f7d87_FDUSD%20Reserve%20accounts%20Report_JUN%202026%20(signed%20by%20Accountant).pdf">June 2026</a>
  <a href="https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/FDUSD-ISAE3000-Whitepaper-July-2026.pdf">Whitepaper</a>
`;

function indexHtml(extra = ""): string {
  return `
    ${OFF_COHORT_LINKS}
    <div role="listitem" class="transparency-report_item w-dyn-item"><div>Oct 2026</div><a href="${reviewed.reportUrl}">Download</a></div>
    ${extra}
  `;
}


describe("fdusd-independent-assurance (AOGB ISAE 3000 limited assurance)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reconciles the October 2026 report across every native FDUSD chain", () => {
    expect(reviewed.assuranceTier).toBe("independent-assurance");
    expect(reviewed.attestor).toBe("AOGB CPA Limited");
    expect(reviewed.reportAsOf).toBe("2026-10-31T21:00:00-04:00");
    expect(reviewed.reportDate).toBe("2026-10-31");
    const reconciliation = reconcileIndependentAssuranceManifest(reviewed);
    expect(reconciliation).toMatchObject({
      computedAssetTotal: "301712326.46",
      liabilityTotal: "300401056.99",
      reportedAssetDifference: "0",
      reportedLiabilityDifference: "0",
    });
    expect(reconciliation.collateralizationRatio).toBeCloseTo(301712326.46 / 300401056.99, 12);
    for (const chain of ["ethereum", "bsc", "sui", "solana", "arbitrum", "ton"]) {
      expect(
        reviewed.liabilities.some((row) => row.code === chain && Number(row.amount) > 0),
        `missing positive ${chain} liability row`,
      ).toBe(true);
    }
    // The liability chain set sums to the reported total exactly; dropping any
    // chain (here TON) must fail the reconciliation.
    expect(reconciliation.liabilityTotal).toBe("300401056.99");
    expect(() =>
      reconcileIndependentAssuranceManifest({
        ...reviewed,
        liabilities: reviewed.liabilities.filter((row) => row.code !== "ton"),
      }),
    ).toThrow("liability total 300399969.34 does not match manifest 300401056.99");
  });

  it("measures freshness from the examined instant, 25h past the 00:00Z misdate", () => {
    const timestamp = independentAssuranceSourceTimestamp(reviewed);
    expect(timestamp).toBe(Date.parse("2026-11-01T01:00:00Z") / 1000);
    expect(timestamp - Date.parse("2026-10-31T00:00:00Z") / 1000).toBe(25 * 3_600);
  });


  it("dates every row of the live Webflow index, including underscore-separated CDN filenames", async () => {
    // Regression: the live index pairs "(Feb_2026)" and "(Sept_2025)" filenames
    // with "(July 2026)"-style names, and the fence reads an undated candidate as
    // proof the index changed shape, so a missed underscore separator errored the
    // whole sync instead of publishing the reviewed report.
    expect(FDUSD_INDEPENDENT_ASSURANCE_PROFILE.reportDateFromCandidate?.(FEB_2026_HREF, "Download")).toBe(
      "2026-02-28",
    );
    expect(FDUSD_INDEPENDENT_ASSURANCE_PROFILE.reportDateFromCandidate?.(SEP_2025_HREF, "Download")).toBe(
      "2025-09-30",
    );
    await expect(verifyFixtureIndex(
      "FDUSD", FDUSD_INDEPENDENT_ASSURANCE_PROFILE, "fdusd-independent-assurance.html",
    )).rejects.toThrow(`PDF byte length ${PDF_BYTES.length} does not match reviewed ${reviewed.reportByteLength}`);
  });

  it("derives the report month only from the reviewed CDN filename convention", () => {
    expect(FDUSD_INDEPENDENT_ASSURANCE_PROFILE.reportDateFromCandidate?.(
      FEB_2026_HREF,
      "ISAE 3000 Attestation Report August 2026",
    )).toBe("2026-02-28");
    expect(FDUSD_INDEPENDENT_ASSURANCE_PROFILE.reportDateFromCandidate?.(
      "https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/ISAE3000-attestation-report.pdf",
      "ISAE 3000 Attestation Report August 2026",
    )).toBeNull();
  });

  it.each([
    `<h2>Sep 2026</h2><a href="${YEARLESS_HREF}">Download</a>`,
    `<div class="transparency-report_item"><div>Aug 2026</div><a href="${YEARLESS_HREF}">Download</a></div>`,
    '<div class="transparency-report_item"><div>Sep 2026</div><a href="https://cdn.prod.website-files.com/ISAE3000-attestation-report.pdf">Download</a></div>',
  ])("rejects a yearless filename without a matching same-row period", async (html) => {
    await expect(verifyFixtureIndex(
      "FDUSD", FDUSD_INDEPENDENT_ASSURANCE_PROFILE, "fdusd-independent-assurance.html", html,
    )).rejects.toThrow("ambiguous report date");
  });


  it("rejects an ISAE 3000 candidate whose report month cannot be derived", async () => {
    const html = indexHtml(
      '<a href="https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/ISAE3000-attestation-report.pdf">Latest</a>',
    );
    await expect(verifyFixtureIndex(
      "FDUSD", FDUSD_INDEPENDENT_ASSURANCE_PROFILE, "fdusd-independent-assurance.html", html,
    )).rejects.toThrow("ambiguous report date");
  });

  it.each([false, true])("validates the bound coin through index, PDF and reconciliation with fixed deposits=%s", async (withDeposit) => {
    const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === "fdusd-first-digital");
    if (!coin?.liveReservesConfig) throw new Error("missing FDUSD config");
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue({
      ...reviewed,
      assets: withDeposit ? [
        reviewed.assets[0],
        { ...reviewed.assets[1], amount: "32466523.64" },
        { code: "fixed-deposits", label: "Fixed deposit", amount: "1900000.00" },
      ] : reviewed.assets,
      reportByteLength: PDF_BYTES.length,
      reportSha256: createHash("sha256").update(PDF_BYTES).digest("hex"),
    });
    installFetch("FDUSD", indexHtml());
    const adapter = getReserveAdapter("fdusd-independent-assurance")!;
    const result = await adapter.fetch(coin, coin.liveReservesConfig, new AbortController().signal);
    expect(result.slices).toHaveLength(withDeposit ? 3 : 2);
    expect(result.slices.map((slice) => slice.sourceKey)).toEqual(expect.arrayContaining([
      "fdusd-independent-assurance:fdusd:treasury-bills",
      "fdusd-independent-assurance:fdusd:custody-cash",
      ...(withDeposit ? ["fdusd-independent-assurance:fdusd:fixed-deposits"] : []),
    ]));
    expect(result.slices.reduce((total, slice) => total + slice.pct, 0)).toBeCloseTo(100, 6);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(301712326.46 / 300401056.99, 12);
    expect(result.metadata?.sourceTimestamp).toBe(independentAssuranceSourceTimestamp(reviewed));
    expect(result.metadata?.freshnessMode).toBe("verified");
    expect(validateAdapterOutput(
      result,
      { adapter, now: independentAssuranceSourceTimestamp(reviewed) + 60 },
    ).valid).toBe(true);
  });
});

const FIXTURE_PDF_BYTES = new TextEncoder().encode("%PDF-1.7\nfixture\n");

const VIEWER_URL = "https://fwc.widen.net/s/bk9ks59hxt/fidelity-digital-assets---fidd-reserve-attestation-report---october";
const NOVEMBER_VIEWER_URL = "https://fwc.widen.net/s/nextreport/fidelity-digital-assets---fidd-reserve-attestation-report---november";
const CDN_PDF_URL =
  "https://cf-store.widencdn.net/fwc/1/4/7/147b4558-cc40-4196-b5a8-d5ad517e019a.pdf?response-content-type=application%2Fpdf";

/**
 * Fidelity's WAF answers 403 to crawler user agents without a contact URI —
 * the prod failures hit both the shared browser-shaped index UA and the
 * neutral Pharos UA — so the responder enforces that observed rule instead of
 * answering any user agent.
 */
function fidelityIndex(indexHtml: string) {
  return (request: Request): string | AdapterHttpResponse =>
    /\+https?:\/\//.test(request.headers.get("user-agent") ?? "")
      ? { body: indexHtml, headers: { "content-type": "text/html; charset=utf-8" } }
      : { status: 403, body: "Forbidden" };
}

function fiddIndexFixture(extraInAccordion = ""): string {
  return `<html><body><h5 class="coh-accordion-title"><a href="#y2026">2026</a></h5><div id="y2026"><a href="${VIEWER_URL}">October</a><a href="https://fwc.widen.net/s/bbtmltgbgf/fidelity-digital-assets---fidd-reserve-attestation-report---september-2026">September</a>${extraInAccordion}</div></body></html>`;
}

function viewerFixture(withDownloadAnchor = true): string {
  return `<html><head><title>Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---October.pdf</title></head><body>${withDownloadAnchor
    ? `<a id="download" href="/content/oulzoztl4p/original/Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---October.pdf?u=zfczv1&amp;download=true"><span>Download</span></a>`
    : ""}</body></html>`;
}

function installFiddFetch(indexHtml: string, viewerHtml: string) {
  const reviewed = getIndependentAssuranceManifest("FIDD");
  return installAdapterNetwork({
    html: {
      [reviewed.officialIndexUrl]: fidelityIndex(indexHtml),
      [VIEWER_URL]: viewerHtml,
      // The reviewed fwc.widen.net URL 303-redirects to the Widen CDN.
      [reviewed.reportUrl]: {
        body: new TextDecoder().decode(FIXTURE_PDF_BYTES),
        url: CDN_PDF_URL,
        headers: {
          "content-type": "application/pdf",
          "content-length": String(FIXTURE_PDF_BYTES.length),
        },
      },
    },
  });
}

/** The coin's own reviewed params, so the checks below run the configured allowlist. */
function fiddParams(): { indexHost: string; reportHosts: readonly string[]; viewerUrlPattern: string } {
  const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === "fidd-fidelity");
  const params = coin!.liveReservesConfig!.params!;
  return {
    indexHost: params.indexHost as string,
    reportHosts: params.reportHosts as readonly string[],
    viewerUrlPattern: params.viewerUrlPattern as string,
  };
}

async function verifyIndex(overrides: { reportHosts?: readonly string[] } = {}) {
  const reviewed = getIndependentAssuranceManifest("FIDD");
  const params = fiddParams();
  await verifyIndependentAssuranceReport({
    manifest: reviewed,
    indexUrl: reviewed.officialIndexUrl,
    indexHost: params.indexHost,
    reportHosts: overrides.reportHosts ?? params.reportHosts,
    profile: fiddIndependentAssuranceProfile(params.viewerUrlPattern),
    signal: new AbortController().signal,
  });
}

describe("fidd-independent-assurance (PwC FIDD examination)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reviews the October 30, 2026 PwC examination with the October 30 column figures", () => {
    const manifest = getIndependentAssuranceManifest("FIDD");
    expect(manifest.assuranceTier).toBe("independent-assurance");
    expect(manifest.attestor).toBe("PricewaterhouseCoopers LLP");
    expect(manifest.conclusion).toBe("unmodified");
    expect(manifest.reportAsOf).toBe("2026-10-30T17:00:00-04:00");
    expect(manifest.reportIssuedAt).toBe("2026-11-24T23:59:00-04:00");
    expect(manifest.assets).toEqual([
      { code: "cash-deposits", label: expect.stringContaining("Cash deposits held in bank deposit accounts"), amount: "20446256.98" },
      { code: "us-treasury-bills", label: "U.S. Treasury bills (October 30 column)", amount: "36556390.08" },
    ]);
    expect(manifest.liabilities).toEqual([
      { code: "ethereum", label: expect.stringContaining("Ethereum Mainnet tokens"), amount: "47410463" },
    ]);
    expect(reconcileIndependentAssuranceManifest(manifest)).toMatchObject({
      computedAssetTotal: "57002647.06",
      liabilityTotal: "47410463",
      reportedAssetDifference: "0",
      reportedLiabilityDifference: "0",
      reserveShortfall: "0",
    });
  });

  it("declares the independent-assurance descriptor", () => {
    const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS["fidd-independent-assurance"];
    expect(definition.evidenceClass).toBe("independent");
    expect(definition.sourceOriginClass).toBe("independent-assurance");
    expect(definition.redemptionTelemetry).toEqual({ capacity: "none", fee: "none" });
  });

  it("derives the report year from dated viewer/PDF names or accordion year context", () => {
    expect(fiddReportDate("https://fwc.widen.net/s/id/report---august26", "")).toBe("2026-08-31");
    expect(fiddReportDate("https://fwc.widen.net/s/bbtmltgbgf/fidelity-digital-assets---fidd-reserve-attestation-report---september-2026", "")).toBe("2026-09-30");
    expect(fiddReportDate(VIEWER_URL, "FIDD report year:2026")).toBe("2026-10-30");
    expect(fiddReportDate(VIEWER_URL, "")).toBeNull();
    expect(fiddReportDate(NOVEMBER_VIEWER_URL, "FIDD report year:2026")).toBe("2026-11-30");
    expect(fiddReportDate("https://fwc.widen.net/content/report---august-2026.pdf", "")).toBe("2026-08-31");
    expect(fiddReportDate("https://fwc.widen.net/content/report---january2027.pdf", "")).toBe("2027-01-31");
  });

  it("reads only the reviewed-period viewer and names a newer viewer from the index alone", async () => {
    const reviewed = getIndependentAssuranceManifest("FIDD");
    // The newer viewer is unreachable: discovery must not depend on it.
    const network = installAdapterNetwork({
      html: { [VIEWER_URL]: viewerFixture(), [NOVEMBER_VIEWER_URL]: { status: 503, body: "unavailable" } },
    });
    const profile = fiddIndependentAssuranceProfile(fiddParams().viewerUrlPattern);
    const prepared = await profile.prepareIndexHtml!(
      fiddIndexFixture(`<a href="${VIEWER_URL}">October again</a><a href="${NOVEMBER_VIEWER_URL}">November</a>`),
      new AbortController().signal, undefined, reviewed,
    );
    expect(prepared).toMatchObject({
      html: expect.stringContaining("October.pdf"),
      newerUnreviewedReport: { reportDate: "2026-11-30", reportUrl: NOVEMBER_VIEWER_URL },
    });
    expect(network.requests.map((request) => request.url)).toEqual([VIEWER_URL]);
  });

  it("rejects a yearless viewer link outside any year accordion and duplicate reviewed-period viewers", async () => {
    const reviewed = getIndependentAssuranceManifest("FIDD");
    installAdapterNetwork({ html: { [VIEWER_URL]: viewerFixture() } });
    const profile = fiddIndependentAssuranceProfile(fiddParams().viewerUrlPattern);
    await expect(profile.prepareIndexHtml!(
      `<a href="${VIEWER_URL}">October outside accordion</a>`,
      new AbortController().signal, undefined, reviewed,
    )).rejects.toThrow("no dated attestation viewer link found");
    const altOct = VIEWER_URL.replace("bk9ks59hxt", "otherviewer");
    await expect(profile.prepareIndexHtml!(
      fiddIndexFixture(`<a href="${altOct}">October revised</a>`),
      new AbortController().signal, undefined, reviewed,
    )).resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-10-31", reportUrl: altOct } });
    await expect(profile.prepareIndexHtml!(
      fiddIndexFixture(`<a href="https://fwc.widen.net/s/otherviewer/fidelity-digital-assets---fidd-reserve-attestation-report---september-2026">September dup</a>`),
      new AbortController().signal, undefined, { ...reviewed, reportDate: "2026-09-30" },
    )).rejects.toThrow("reviewed-period viewer link is missing or duplicated");
  });


  it("fails closed when no dated viewer link is present on the official index", async () => {
    installFiddFetch("<a href=\"https://fwc.widen.net/s/id/fidelity-digital-assets---fidd-reserve-attestation-report---undated\">Report</a>", viewerFixture());
    await expect(verifyIndex())
      .rejects.toThrow("no dated attestation viewer link found");
  });

  it("fails closed when the viewer page no longer serves a download anchor", async () => {
    installFiddFetch(fiddIndexFixture(), viewerFixture(false));
    await expect(verifyIndex())
      .rejects.toThrow("download link is missing from the Widen viewer page");
  });

});

const REVIEWED_URL =
  "https://assets.ctfassets.net/jg6lo9a2ukvr/3dewKBV2Jzi4MW4FLVoGO8/1e5bf557578970a9aa7ca5f9a1023046/Gemini_Trust_Company__LLC-_GUSD_RR_-_October_2026_-_Issued.pdf";
const REVIEWED_DATE = "2026-10-31T05:00:00.000Z";

interface FixtureEntry {
  date: string;
  assetId: string;
  url: string;
}

function contentfulIndex(entries: FixtureEntry[]): string {
  return JSON.stringify({
    sys: { type: "Array" },
    total: entries.length,
    skip: 0,
    limit: 1000,
    items: entries.map((entry) => ({
      metadata: { tags: [], concepts: [] },
      sys: {
        id: `entry-${entry.assetId}`,
        type: "Entry",
        contentType: { sys: { type: "Link", linkType: "ContentType", id: "gusdAttestation" } },
      },
      fields: {
        label: entry.date,
        assetUrl: { sys: { type: "Link", linkType: "Asset", id: entry.assetId } },
        reportDate: entry.date,
      },
    })),
    includes: {
      Asset: entries.map((entry) => ({
        sys: { id: entry.assetId, type: "Asset" },
        fields: { file: { url: entry.url.replace(/^https:/, "") } },
      })),
    },
  });
}

const reviewedEntry = (url = REVIEWED_URL): FixtureEntry => ({ date: REVIEWED_DATE, assetId: "3dewKBV2Jzi4MW4FLVoGO8", url });
const olderEntry = (date = "2026-09-30T05:00:00Z"): FixtureEntry => ({
  date,
  assetId: "3HYXlAhHtWfLDSCry4eiyI",
  url: "https://assets.ctfassets.net/jg6lo9a2ukvr/3HYXlAhHtWfLDSCry4eiyI/d7096b458d345243a4aa786b6bb86c6e/Gemini_Trust_Company__LLC_-_GUSD_Reserves_Report_September_2026_-_Issued.pdf",
});

describe("Gemini Contentful attestation index verification", () => {
  const manifest = assurance.getIndependentAssuranceManifest("GUSD");

  it("fails closed when the reviewed-date entry URL differs from the reviewed manifest", () => {
    const drift = reviewedEntry("https://assets.ctfassets.net/jg6lo9a2ukvr/7m6P0Or1IDsjF8Nj71yoOY/aff37499c0d462e444c5e614ed065e79/Resigned_Report.pdf");
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([drift]), manifest))
      .toThrow("reviewed report entry is duplicated or differs");
  });

  it("rejects a duplicated reviewed-date entry", () => {
    const twin = { ...reviewedEntry(), assetId: "7m6P0Or1IDsjF8Nj71yoOY-twin", url: REVIEWED_URL };
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([reviewedEntry(), twin]), manifest))
      .toThrow("reviewed report entry is duplicated or differs");
  });

  it("orders offset-formatted reports by instant rather than lexical date", () => {
    const later = { ...reviewedEntry(), date: "2026-10-31T00:30:00-05:00" };
    expect(verifyGeminiContentfulIndex(contentfulIndex([reviewedEntry(), later]), manifest))
      .toEqual({ reportDate: "2026-10-31T05:30:00.000Z", reportUrl: later.url });
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([later]), manifest))
      .toThrow("reviewed report entry is duplicated or differs");
  });

  it("accepts an equivalent reviewed instant but rejects equivalent reviewed-entry ties", () => {
    const equivalent = { ...reviewedEntry(), date: "2026-10-31T01:00:00-04:00" };
    expect(verifyGeminiContentfulIndex(contentfulIndex([equivalent]), manifest)).toBeNull();
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([reviewedEntry(), equivalent]), manifest))
      .toThrow("reviewed report entry is duplicated or differs");
  });

  it("rejects an index with an unresolvable PDF asset or invalid content", () => {
    const malformed = JSON.stringify({ ...JSON.parse(contentfulIndex([reviewedEntry()])), items: [{ sys: { contentType: { sys: { id: "other" } } } }] });
    expect(() => verifyGeminiContentfulIndex(malformed, manifest)).toThrow("unexpected content types");
    expect(() => verifyGeminiContentfulIndex("{not json", manifest)).toThrow("not valid JSON");
  });

  it("rejects an older September examination when the reviewed October report is missing", () => {
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([olderEntry()]), manifest))
      .toThrow("reviewed report missing");
  });

  it("rejects an unresolved newest asset", () => {
    const payload = JSON.parse(contentfulIndex([reviewedEntry()]));
    payload.includes.Asset = [];
    expect(() => verifyGeminiContentfulIndex(JSON.stringify(payload), manifest))
      .toThrow("no resolvable PDF asset");
  });

  it("rejects a malformed report date", () => {
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([{ ...reviewedEntry(), date: "not-a-date" }]), manifest))
      .toThrow("unparseable report date");
  });

  it("rejects a non-HTTPS asset instead of accepting a reviewed date alone", () => {
    expect(() => verifyGeminiContentfulIndex(contentfulIndex([reviewedEntry(REVIEWED_URL.replace("https:", "http:"))]), manifest))
      .toThrow("non-HTTPS asset URL");
  });
});

describe("Gemini GUSD independent assurance", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  const coin = gusd as StablecoinMeta;

  it("verifies the reviewed Contentful entry and emits reconciled reserve slices", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-03T21:00:00Z"));
    const original = assurance.getIndependentAssuranceManifest("GUSD");
    const pdf = "%PDF-1.7 scoped assurance fixture";
    const manifest = { ...original, reportByteLength: pdf.length, reportSha256: createHash("sha256").update(pdf).digest("hex") };
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(manifest);
    const network = installAdapterNetwork({
      json: {
        [manifest.officialIndexUrl]: contentfulIndex([olderEntry(), reviewedEntry(manifest.reportUrl)]),
        [manifest.reportUrl]: {
          body: pdf,
          headers: {
            "content-type": "application/pdf",
            "content-length": String(pdf.length),
          },
        },
      },
    });

    const result = await fetchGeminiIndependentAssuranceReserves(coin, coin.liveReservesConfig!, AbortSignal.timeout(5000));
    expect(network.requests.map((request) => request.url)).toEqual([
      manifest.officialIndexUrl,
      manifest.reportUrl,
    ]);
    expect(result.warnings ?? []).toEqual([]);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 12);
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-10-30T17:00:00-04:00") / 1000);
    const sourceAgeDays = (Date.now() / 1000 - result.metadata!.sourceTimestamp!) / 86400;
    expect(sourceAgeDays).toBeGreaterThan(30);
    expect(sourceAgeDays).toBeLessThan(75);
    const reconciled = assurance.reconcileIndependentAssuranceManifest(original);
    expect(reconciled.computedAssetTotal).toBe("35602333.53");
    expect(reconciled.liabilityTotal).toBe("35602333.53");
    expect(result.slices).toEqual([
      expect.objectContaining({ name: expect.stringContaining("cash deposits"), pct: 100, risk: "very-low", assetClass: "bank-deposit" }),
    ]);
    expect(() => assurance.reconcileIndependentAssuranceManifest({
      ...original,
      liabilities: original.liabilities.map((liability, index) => index === 0 ? { ...liability, amount: String(Number(liability.amount) - 1) } : liability),
    })).toThrow(/liability total/);
  });

  it("publishes the reviewed report degraded when the official index gains a newer unreviewed entry", async () => {
    const original = assurance.getIndependentAssuranceManifest("GUSD");
    const pdf = "%PDF-1.7 scoped assurance fixture";
    const manifest = { ...original, reportByteLength: pdf.length, reportSha256: createHash("sha256").update(pdf).digest("hex") };
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(manifest);
    installAdapterNetwork({
      json: {
        [manifest.officialIndexUrl]: contentfulIndex([olderEntry(), reviewedEntry(manifest.reportUrl), { date: "2026-11-30T05:00:00Z", assetId: "november", url: "https://assets.ctfassets.net/november.pdf" }]),
        [manifest.reportUrl]: { body: pdf, headers: { "content-type": "application/pdf", "content-length": String(pdf.length) } },
      },
    });

    const result = await fetchGeminiIndependentAssuranceReserves(coin, coin.liveReservesConfig!, AbortSignal.timeout(5000));
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-10-30T17:00:00-04:00") / 1000);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "newer-unreviewed-report", effect: "degraded", message: expect.stringContaining("2026-11-30T05:00:00.000Z"),
    }));
  });

  it.each([
    { label: "byte length", body: "%PDF-1.7 shortened", error: "PDF byte length" },
    { label: "artifact hash", body: "%PDF-1.7 scoped assurance fixturf", error: "PDF SHA-256" },
  ])("rejects a reviewed-index PDF with corrupt $label", async ({ body, error }) => {
    const original = assurance.getIndependentAssuranceManifest("GUSD");
    const reviewedPdf = "%PDF-1.7 scoped assurance fixture";
    const manifest = {
      ...original,
      reportByteLength: reviewedPdf.length,
      reportSha256: createHash("sha256").update(reviewedPdf).digest("hex"),
    };
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(manifest);
    installAdapterNetwork({
      json: {
        [manifest.officialIndexUrl]: contentfulIndex([olderEntry(), reviewedEntry()]),
        [manifest.reportUrl]: {
          body,
          headers: { "content-type": "application/pdf", "content-length": String(body.length) },
        },
      },
    });
    await expect(fetchGeminiIndependentAssuranceReserves(coin, coin.liveReservesConfig!, AbortSignal.timeout(5000)))
      .rejects.toThrow(error);
  });
});

const manifest = getIndependentAssuranceManifest("MYRC");
// Transport verification uses self-contained bytes; all examined quantities and
// dates remain those of the real reviewed manifest and compiler text fixture.
const bytes = new TextEncoder().encode("%PDF-1.7 MYRC assurance transport fixture\n");
const artifactManifest = {
  ...manifest,
  reportByteLength: bytes.length,
  reportSha256: createHash("sha256").update(bytes).digest("hex"),
};
const currentCoin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === "myrc-blox")!;
// Retain the retired binding only for historical examination regression coverage.
const coin = { ...currentCoin, liveReservesConfig: {
  adapter: "myrc-independent-assurance", version: 1, semantics: "attestation-mix",
  inputs: { primary: { kind: "http-json", url: "https://api.blox.my/blox-admin/attestations" } },
  params: { product: "MYRC", profile: "myrc-v1" },
} } as const;
const adapter = getReserveAdapter("myrc-independent-assurance")!;

function installReport(options: { index?: unknown; pdf?: Uint8Array; finalUrl?: string } = {}) {
  return mockFetch([{ match: () => true, respond: (request) => {
    const url = request.url;
    if (url === manifest.officialIndexUrl) return new Response(JSON.stringify(options.index ?? index));
    if (url === manifest.reportUrl) {
      const response = new Response(new Uint8Array(options.pdf ?? bytes), { headers: { "content-type": "application/pdf" } });
      if (options.finalUrl) Object.defineProperty(response, "url", { value: options.finalUrl });
      return response;
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  } }]);
}

async function fetchReport() {
  return adapter.fetch(coin, coin.liveReservesConfig!, new AbortController().signal);
}



describe("MYRC hash-pinned examination", () => {
  beforeEach(() => {
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(artifactManifest);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("publishes actual examined cash/fund quantities and clock, retaining the three-cent disclosure difference", async () => {
    expect(currentCoin.liveReservesConfig).toBeUndefined();
    expect(currentCoin.reserveReview?.compositionAsOf).toBe("2026-08-31");
    expect(currentCoin.reserves?.map(({ pct }) => pct)).toEqual([66.68, 33.32]);
    installReport();
    const result = await fetchReport();
    expect(result.slices.map((slice) => slice.sourceKey)).toEqual([
      "myrc-independent-assurance:myrc:cash", "myrc-independent-assurance:myrc:halogen-myr-liquid-fund",
    ]);
    expect(result.slices[1]).toMatchObject({ assetClass: "money-market-fund", issuerOrObligor: "Halogen Capital" });
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-08-31T15:59:00Z") / 1000);
    expect(result.metadata?.details?.assurance).toMatchObject({
      unit: "MYR", verifiedByteLength: bytes.length, reportSha256: artifactManifest.reportSha256,
      computedAssetTotal: "1800903.77", reportedAssetTotal: "1800903.74", reportedAssetDifference: "0.03",
      computedLiabilityTotal: "1800903.74",
    });
    expect(result.metadata?.details?.examinerRelianceCaveat).toBeTypeOf("string");
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata).not.toHaveProperty("supplyUsd");
    for (const field of ["nativeQuantityBasis", "totalReserveQuantity", "supplyTokens"]) {
      expect(result.metadata).not.toHaveProperty(field);
    }
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "report-rounding-difference", effect: "info" })]));
    expect(manifest).not.toHaveProperty("reportIssuedAt");
    const stale = validateAdapterOutput(result, { adapter, now: Date.parse("2026-10-07T21:01:31Z") / 1000 });
    expect(stale.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "stale-source-data", effect: "degraded" }),
    ]));
    expect(validateAdapterOutput(result, { adapter, now: Date.parse("2026-09-01T00:00:00Z") / 1000 }).valid).toBe(true);
  });

  it("rejects a freshly fetched stale examination at scoring admission under the unchanged 33-day cap", async () => {
    installReport();
    const result = await fetchReport();
    const config = coin.liveReservesConfig!;
    const now = Date.parse("2026-11-04T08:10:00Z") / 1000;
    const snapshot = {
      stablecoinId: coin.id, slices: result.slices,
      fetchedAt: now, attemptId: "myrc-report-success", source: config.adapter,
      metadata: result.metadata ?? {}, warnings: result.warnings ?? [],
      warningCount: result.warnings?.length ?? 0,
      adapterSourceModel: adapter.sourceModel, adapterEvidenceClass: adapter.evidenceClass,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
    };
    const admission = evaluateLiveReserveAdmission(snapshot, {
      lastSuccessAt: now, lastSuccessAttemptId: snapshot.attemptId,
    }, coin, now);
    expect(admission.eligible).toBe(false);
    expect(admission.reasons).toContain("stale");
    expect(admission.freshness).toMatchObject({ stale: true, sourceAgeBudgetSec: 33 * 86400 });
    const timely = Date.parse("2026-09-01T00:00:00Z") / 1000;
    expect(evaluateLiveReserveAdmission({ ...snapshot, fetchedAt: timely }, {
      lastSuccessAt: timely, lastSuccessAttemptId: snapshot.attemptId,
    }, coin, timely).eligible).toBe(true);
    expect(evaluateLiveReserveAdmission(snapshot, {
      lastSuccessAt: now, lastSuccessAttemptId: snapshot.attemptId,
    }, currentCoin, now).reasons).toContain("unconfigured");
  });

  it("ignores upload/signature clocks and index ordering without renewing the examined instant", async () => {
    installReport({ index: [...index].reverse().map((row) => ({ ...row, createdAt: "2026-10-08T00:00:00Z" })) });
    expect((await fetchReport()).metadata?.sourceTimestamp).toBe(Date.parse(manifest.reportAsOf) / 1000);
  });

  it.each([
    null, {}, [], [{ year: 2026 }],
    [index[0], index[0]],
    index.slice(1),
    [{ ...index[0], reservedAmount: 180090374 }],
    [{ ...index[0], product: "OTHER" }],
    [{ ...index[0], fileUrl: index[0].fileUrl.replace("August", "September") }],
    [{ ...index[0], fileUrl: index[0].fileUrl.replace("cdn.blox.my", "evil.example") }],
  ])("rejects changed, ambiguous or malformed discovery: %j", async (payload) => {
    await expect(verifyMyrcIndexJson(JSON.stringify(payload), manifest)).rejects.toThrow();
  });

  it("keeps the reviewed examination and names a newer unreviewed report", async () => {
    const september = "https://cdn.blox.my/attestations/2026/Blox Attestation Report-2026-09-September.pdf";
    await expect(verifyMyrcIndexJson(JSON.stringify([...index, { ...index[0], month: 9, fileUrl: september }]), manifest))
      .resolves.toEqual({ reportUrl: new URL(september).href });
    await expect(verifyMyrcIndexJson(JSON.stringify(index), manifest)).resolves.toBeNull();
  });

  it("rejects altered PDF content even at the reviewed length", async () => {
    const altered = new Uint8Array(bytes);
    altered[altered.length - 1] ^= 1;
    installReport({ pdf: altered });
    await expect(fetchReport()).rejects.toThrow(/SHA-256/);
  });

  it("rejects an artifact length mismatch and a redirect to an unreviewed host", async () => {
    installReport({ pdf: bytes.subarray(0, bytes.length - 1) });
    await expect(fetchReport()).rejects.toThrow(/byte length/);
    installReport({ finalUrl: "https://evil.example/report.pdf" });
    await expect(fetchReport()).rejects.toThrow();
  });

  it("allows exactly three cents, not four cents or a relative-tolerance escape", () => {
    const options = MYRC_INDEPENDENT_ASSURANCE_PROFILE.reconciliation;
    expect(reconcileIndependentAssuranceManifest(manifest, options).reportedAssetDifference).toBe("0.03");
    expect(() => reconcileIndependentAssuranceManifest({ ...manifest, reportedAssetTotal: "1800903.73" }, options)).toThrow();
    expect(() => reconcileIndependentAssuranceManifest({
      ...manifest, assets: [{ code: "cash", label: "cash", amount: "1.03" }], computedAssetTotal: "1.03", reportedAssetTotal: "1.00",
    }, options)).toThrow();
  });

  it("rejects aggregate liability mismatch and retains observed reserve shortfall as measured bad state", async () => {
    expect(() => reconcileIndependentAssuranceManifest({ ...manifest, liabilities: [{ ...manifest.liabilities[0], amount: "1800903.75" }] }, MYRC_INDEPENDENT_ASSURANCE_PROFILE.reconciliation)).toThrow();
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue({ ...artifactManifest,
      liabilities: [{ ...manifest.liabilities[0], amount: "1801000" }], reportedLiabilityTotal: "1801000",
    });
    installReport();
    const result = await fetchReport();
    expect(result.metadata?.collateralizationRatio).toBeLessThan(1);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" })]));
  });

  it("rejects a new unclassified positive asset and an AUP report through the independent binding", async () => {
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue({ ...artifactManifest,
      assets: [...manifest.assets, { code: "unreviewed", label: "New asset", amount: "1" }],
      computedAssetTotal: "1800904.77", reportedAssetTotal: "1800904.77",
    });
    installReport({ index: index.map((row, i) => i === 0 ? { ...row, reservedAmount: 180090477 } : row) });
    await expect(fetchReport()).rejects.toThrow(/unknown positive asset/);
    vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue({ ...artifactManifest, assuranceTier: "agreed-upon-procedures", conclusion: "agreed-upon-procedures" });
    await expect(fetchReport()).rejects.toThrow();
    expect(IndependentAssuranceManifestSchema.safeParse({ ...manifest, assuranceTier: "independent-assurance", conclusion: "agreed-upon-procedures" }).success).toBe(false);
  });
});

const rlusdReviewed = getIndependentAssuranceManifest("RLUSD");
const html = readFileSync(new URL("./fixtures/rlusd-independent-assurance.html", import.meta.url), "utf8");
const pdf = "%PDF-1.7\nfixture\n";
const fixtureManifest = {
  ...rlusdReviewed,
  reportByteLength: Buffer.byteLength(pdf),
  reportSha256: createHash("sha256").update(pdf).digest("hex"),
};

function verify(index = html, manifest = fixtureManifest, body = pdf) {
  installAdapterNetwork({ html: {
    [rlusdReviewed.officialIndexUrl]: index,
    [rlusdReviewed.reportUrl]: { body, headers: { "content-type": "application/pdf" } },
  } });
  return verifyIndependentAssuranceReport({
    manifest, indexUrl: rlusdReviewed.officialIndexUrl, indexHost: "ripple.com",
    reportHosts: ["cdn.sanity.io"], profile, signal: new AbortController().signal,
  });
}

/** Run the registered adapter against the fixture manifest so discovery
 *  outcomes resolve past the real report's byte/SHA gates. */
async function fetchAdapter(index = html) {
  vi.spyOn(assurance, "getIndependentAssuranceManifest").mockReturnValue(fixtureManifest);
  const { coin, config } = resolveAdapterCoin("rlusd-independent-assurance", "rlusd-ripple");
  installAdapterNetwork({ html: {
    [rlusdReviewed.officialIndexUrl]: index,
    [rlusdReviewed.reportUrl]: { body: pdf, headers: { "content-type": "application/pdf" } },
  } });
  return getReserveAdapter("rlusd-independent-assurance")!.fetch(coin, config, new AbortController().signal);
}

describe("rlusd-independent-assurance", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });


  it("admits the reviewed observation under the next-month disclosure age policy", () => {
    expect(LIVE_RESERVE_ADAPTER_DEFINITIONS["rlusd-independent-assurance"]).toMatchObject({
      evidenceClass: "independent", sourceOriginClass: "independent-assurance",
    });
    const adapter = getReserveAdapter("rlusd-independent-assurance") ?? undefined;
    const sourceTimestamp = Math.floor(Date.parse(rlusdReviewed.reportAsOf) / 1000);
    for (const [ageSec, expectedStale] of [
      [54 * 86_400 + 12 * 3_600, false],
      [NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC, false],
      [NEXT_MONTH_DISCLOSURE_SOURCE_MAX_AGE_SEC + 1, true],
    ] as const) {
      const warnings = validateAdapterOutput(
        { slices: [{ name: "Cash", pct: 100, risk: "very-low" }], metadata: { sourceTimestamp, freshnessMode: "verified" } },
        { adapter, now: sourceTimestamp + ageSec },
      ).warnings;
      expect(warnings.some((warning) => warning.code === "stale-source-data"), `at ${ageSec}s`).toBe(expectedStale);
    }
  });

  it("dates every real archive row, including escaped apostrophes and two-digit years", async () => {
    const prepared = await profile.prepareIndexHtml!(html, new AbortController().signal, undefined) as string;
    const anchors = [...prepared.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .map((match) => ({ href: match[1]!, text: match[2]! }));
    expect(anchors).toHaveLength(23);
    expect(anchors.every(({ href, text }) => profile.isReportCandidate(href, text))).toBe(true);
    expect(anchors.map(({ href, text }) => profile.reportDateFromCandidate(href, text))).toEqual([
      "2024-12-31", "2025-01-31", "2025-02-28", "2025-03-31", "2025-04-30", "2025-05-31",
      "2025-06-30", "2025-07-31", "2025-08-31", "2025-09-30", "2025-10-31", "2025-11-30",
      "2025-12-31", "2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31",
      "2026-06-30", "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-30",
    ]);
  });

  it("dates the year-less signed filenames from their archive year heading", async () => {
    const prepared = await profile.prepareIndexHtml!(html, new AbortController().signal, undefined) as string;
    const anchors = [...prepared.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .map((match) => ({ href: match[1]!, text: match[2]!.trim() }));
    for (const [text, expected] of [["Aug 2026", "2026-08-31"], ["Sept 2026", "2026-09-30"]] as const) {
      const anchor = anchors.find((candidate) => candidate.text === text);
      expect(anchor, `${text} anchor`).toBeDefined();
      expect(decodeURIComponent(anchor!.href.split("/").pop()!), `${text} filename`).not.toMatch(/\b(?:19|20)\d{2}\b/);
      expect(profile.reportDateFromCandidate!(anchor!.href, anchor!.text)).toBe(expected);
    }
    // The October filename dates the archive month. The reviewed PDF dates the observation.
    expect(profile.reportDateFromCandidate!(rlusdReviewed.reportUrl, "")).toBe("2026-10-30");
    expect(profile.reportDateFromCandidate!(
      "https://cdn.sanity.io/files/ior4a5y3/production/unreviewed.pdf/RLUSD%20Attestation%20Report%20(Nov)_Final%20Signed.pdf",
      "",
    )).toBeNull();
  });

  it("verifies the newest official report URL and binds its PDF bytes to the source basis", async () => {
    await expect(verify()).resolves.toMatchObject({
      sourceTimestamp: Date.parse("2026-10-30T21:00:00Z") / 1000, byteLength: Buffer.byteLength(pdf),
    });
  });

  it("keeps the reviewed report and names a newer unreviewed report", async () => {
    const newer = "https://cdn.sanity.io/RLUSD_Attestation_Report_November%2726.pdf";
    await expect(verify(`${html}<a href="${newer}">Nov</a>`)).resolves.toMatchObject({
      sourceTimestamp: Date.parse("2026-10-30T21:00:00Z") / 1000,
      newerUnreviewedReport: { reportDate: "2026-11-30", reportUrl: newer },
      undatedIndexReportCandidates: [],
    });
  });

  it("still surfaces a newer year-less report filed under a later archive heading", async () => {
    const november = "https://cdn.sanity.io/files/ior4a5y3/production/unreviewed.pdf/RLUSD%20Attestation%20Report%20(Nov)_Final%20Signed.pdf";
    await expect(verify(`${html}<div class="mb-4 text-heading2">2026</div><div class="grid"><a href="${november}">Nov</a></div>`))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2026-11-30", reportUrl: november } });
    const january = "https://cdn.sanity.io/files/ior4a5y3/production/unreviewed.pdf/RLUSD%20Attestation%20Report%20(Jan)_Final%20Signed.pdf";
    await expect(verify(`${html}<div class="mb-4 text-heading2">2027</div><div class="grid"><a href="${january}">Jan</a></div>`))
      .resolves.toMatchObject({ newerUnreviewedReport: { reportDate: "2027-01-31", reportUrl: january } });
  });

  it("publishes the reviewed report degraded when a non-reviewed index entry cannot be dated", async () => {
    const undated = "https://cdn.sanity.io/RLUSD_Attestation_Report_latest.pdf";
    await expect(verify(html + `<a href="${undated}">Latest</a>`)).resolves.toMatchObject({
      sourceTimestamp: Date.parse("2026-10-30T21:00:00Z") / 1000,
      newerUnreviewedReport: null,
      undatedIndexReportCandidates: [{ reportUrl: undated, label: "Latest" }],
    });

    const result = await fetchAdapter(html + `<a href="${undated}">Latest</a>`);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "undated-index-report-candidate",
      severity: "warning",
      effect: "degraded",
      message: expect.stringContaining(undated),
    }));
    expect(result.warnings?.some((warning) => warning.code === "newer-unreviewed-report")).not.toBe(true);
    expect(result.slices.reduce((total, slice) => total + slice.pct, 0)).toBeCloseTo(100, 5);
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-10-30T21:00:00Z") / 1000);
    expect(validateAdapterOutput(result, {
      adapter: getReserveAdapter("rlusd-independent-assurance") ?? undefined,
      now: Date.parse("2026-10-30T21:00:00Z") / 1000 + 60,
    }).valid).toBe(true);

    const newer = "https://cdn.sanity.io/RLUSD_Attestation_Report_November%2726.pdf";
    const combined = await fetchAdapter(html + `<a href="${undated}">Latest</a><a href="${newer}">Nov</a>`);
    expect(combined.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "undated-index-report-candidate", effect: "degraded" }),
      expect.objectContaining({ code: "newer-unreviewed-report", effect: "degraded" }),
    ]));
  });

  it("warns instead of throwing when a month-only artifact has no enclosing archive year", async () => {
    const monthOnly = "https://cdn.sanity.io/files/ior4a5y3/production/unreviewed.pdf/RLUSD%20Attestation%20Report%20(Nov)_Final%20Signed.pdf";
    await expect(verify(`${html}<a href="${monthOnly}">Nov</a>`)).resolves.toMatchObject({
      undatedIndexReportCandidates: [{ reportUrl: monthOnly, label: "Nov" }],
    });
  });

  it("still fails closed on a missing, duplicated, or mis-dated reviewed URL", async () => {
    await expect(verify("<p>No reports</p>")).rejects.toThrow("reviewed report URL is missing or duplicated");
    for (const filename of ["October%2726", "October_30_2026", "October_30th_2026", "October_30"]) {
      const dated = `https://cdn.sanity.io/RLUSD_Attestation_Report_${filename}.pdf`;
      expect(profile.reportDateFromCandidate!(dated, "Oct 2026")).toBe("2026-10-31");
      await expect(verify(`${html}<a href="${dated}">Oct 2026</a>`)).rejects.toThrow("missing or duplicated");
    }
    expect(profile.reportDateFromCandidate!(
      "https://cdn.sanity.io/RLUSD_Attestation_Report_October_30th_2026.pdf", "",
    )).toBe("2026-10-31");
    expect(profile.reportDateFromCandidate!(
      "https://cdn.sanity.io/RLUSD_Attestation_Report_October_30.pdf", "",
    )).toBeNull();
    await expect(verify(html, { ...fixtureManifest, reportDate: "2026-10-29" }))
      .rejects.toThrow("does not match the reviewed manifest");
  });

  it("publishes no positive claim when the official index read fails", async () => {
    const { coin, config } = resolveAdapterCoin("rlusd-independent-assurance", "rlusd-ripple");
    installAdapterNetwork({ html: {
      [rlusdReviewed.officialIndexUrl]: { status: 503, body: "unavailable" },
      [rlusdReviewed.reportUrl]: { body: pdf, headers: { "content-type": "application/pdf" } },
    } });
    await expect(
      getReserveAdapter("rlusd-independent-assurance")!.fetch(coin, config, new AbortController().signal),
    ).rejects.toThrow("HTTP 503");
  });

  it("rejects same-length PDF changes and the unreviewed fixture against the production hash", async () => {
    await expect(verify(html, fixtureManifest, pdf.replace("fixture", "changed"))).rejects.toThrow("SHA-256");
    await expect(verify(html, rlusdReviewed)).rejects.toThrow("PDF byte length");
  });
});

function runSbc(indexHtml: string) {
  const reviewed = getIndependentAssuranceManifest("SBC");
  return runAdapter("sbc-independent-assurance", "sbc-brale", {
    network: installAdapterNetwork({
      html: {
        [reviewed.officialIndexUrl]: indexHtml,
        [reviewed.reportUrl]: new TextDecoder().decode(FIXTURE_PDF_BYTES),
      },
    }),
  });
}

function sbcIndexFixture(): string {
  return `<html><body>
    <a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-05-2026.pdf">May</a>
    <a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-06-2026.pdf">Jun</a>
    <a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-07-2026.pdf">Jul</a>
    <a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-08-2026.pdf">Aug</a>
    <a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-09-2026.pdf">Sep</a>
  </body></html>`;
}

describe("sbc-independent-assurance (MCCPA SBC examination)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reviews the September 30, 2026 MCCPA examination and preserves the examiner limitation", () => {
    const manifest = getIndependentAssuranceManifest("SBC");
    expect(manifest.assuranceTier).toBe("independent-assurance");
    expect(manifest.attestor).toBe("Michael Coglianese, CPA, P.C. (MCCPA)");
    expect(manifest.conclusion).toBe("unmodified");
    expect(manifest.engagement).toContain("independently confirm the authenticity and accuracy");
    // Reconciliation enforces the sum/allowance contract; the clock binding and
    // row-shape invariants below are the durable assertions.
    const reconciliation = reconcileIndependentAssuranceManifest(manifest, ASSURANCE_RECONCILIATION_TOLERANCES.SBC);
    expect(independentAssuranceSourceTimestamp(manifest)).toBe(Date.parse(manifest.reportAsOf) / 1000);
    expect(manifest.assets.map(({ code, label }) => ({ code, label }))).toEqual([
      { code: "cash-and-cash-equivalents", label: expect.stringContaining("Cash and cash equivalents") },
      { code: "us-government-backed-debt", label: "U.S. government backed debt" },
    ]);
    expect(manifest.liabilities.map(({ code, label }) => ({ code, label }))).toEqual([
      { code: "all-supported-blockchains", label: expect.stringContaining("SBC issued across all supported blockchains") },
    ]);
    expect(Number(reconciliation.computedAssetTotal)).toBeGreaterThanOrEqual(Number(reconciliation.liabilityTotal));
  });

  it.each(["reportDate", "reportUrl", "reportSha256"] as const)(
    "does not carry the reviewed rounding allowance to a different %s",
    (field) => {
      const manifest = getIndependentAssuranceManifest("SBC");
      expect(() => reconcileIndependentAssuranceManifest(
        { ...manifest, [field]: `${manifest[field]}-changed` },
        ASSURANCE_RECONCILIATION_TOLERANCES.SBC,
      )).toThrow("allowance does not match the reviewed report");
    },
  );

  it("rejects larger discrepancies and preserves strict reconciliation without the reviewed allowance", () => {
    const manifest = getIndependentAssuranceManifest("SBC");
    expect(() => reconcileIndependentAssuranceManifest(manifest)).toThrow("does not match computed total");
    expect(() => reconcileIndependentAssuranceManifest(
      { ...manifest, reportedAssetTotal: "21593853" },
      ASSURANCE_RECONCILIATION_TOLERANCES.SBC,
    )).toThrow("reported asset total differs by 2");
    expect(() => reconcileIndependentAssuranceManifest(
      {
        ...manifest,
        assets: [{ ...manifest.assets[0], amount: "101" }],
        computedAssetTotal: "101",
        reportedAssetTotal: "100",
      },
      ASSURANCE_RECONCILIATION_TOLERANCES.SBC,
    )).toThrow("reported asset total differs by 1");
  });

  it("lets a newer unreviewed index report reach the pinned PDF gates", async () => {
    const html = sbcIndexFixture() +
      '<a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-10-2026.pdf">Oct</a>';
    await expect(runSbc(html)).rejects.toThrow("PDF byte length");
  });

  it("fails closed when a candidate date cannot be derived from its filename", async () => {
    const html = sbcIndexFixture() +
      '<a href="/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-Undated.pdf">Undated</a>';
    await expect(runSbc(html)).rejects.toThrow("ambiguous report date");
  });

  it("dispatches the bound coin through the publisher adapter before PDF verification", async () => {
    const coin = ACTIVE_STABLECOINS.find((candidate) => candidate.id === "sbc-brale");
    expect(coin?.liveReservesConfig).toMatchObject({
      adapter: "sbc-independent-assurance",
      semantics: "attestation-mix",
      inputs: { primary: { kind: "http-html", url: "https://brale.xyz/stablecoins/SBC" } },
      params: {
        product: "SBC",
        profile: "sbc-v1",
        indexHost: "brale.xyz",
        reportHosts: ["brale.xyz"],
      },
    });
    await expect(runSbc(sbcIndexFixture())).rejects.toThrow("PDF byte length");
  });
});
