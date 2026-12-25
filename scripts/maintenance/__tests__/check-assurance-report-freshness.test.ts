import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { describe, expect, it } from "vitest";
import { MANIFEST_SOURCES } from "../../../shared/data/live-reserves/independent-assurance";
import { assessAssuranceReport, bindAssuranceReports, readOfficialIndex, type AssuranceCoin, type IndexReading } from "../check-assurance-report-freshness";

const DAY = 86_400;
const manifest = MANIFEST_SOURCES.GUSD as { officialIndexUrl: string; reportDate: string; reportAsOf: string };
const coin = (id: string, config: object, latestReport: object = { periodEnd: manifest.reportDate, assuranceMethod: "examination" }) =>
  ({ id, symbol: "GUSD", proofOfReserves: { latestReport }, liveReservesConfig: { adapter: "gemini-independent-assurance",
    inputs: { primary: { kind: "http-json", url: manifest.officialIndexUrl } }, ...config } }) as unknown as AssuranceCoin;
const bind = (...coins: AssuranceCoin[]) => bindAssuranceReports(coins, { GUSD: manifest, MYRC: MANIFEST_SOURCES.MYRC });
const asOf = Date.parse(manifest.reportAsOf) / 1000;
const liveCap = LIVE_RESERVE_ADAPTER_DEFINITIONS["gemini-independent-assurance"].validation.maxSourceAgeSec!;
const scoreEnd = Date.parse(manifest.reportDate) / 1000 + V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.assuranceReportMaxAgeSec;

describe("assurance report freshness", () => {
  it("binds the coin that reads the manifest's index, not a ticker twin", () => {
    const twin = coin("twin", { inputs: { primary: { kind: "http-json", url: "https://example.com" } } });
    const pdf = coin("pdf", { adapter: "attestation-pdf-index", inputs: twin.liveReservesConfig!.inputs, params: { reviewedReport: { balanceDate: "2026-09-30" } } });
    const { bound, unbound } = bind(twin, coin("gusd", {}), pdf);
    expect([bound.map((row) => [row.coin.id, row.reportDate]), unbound]).toEqual([[["gusd", manifest.reportDate], ["pdf", "2026-09-30"]], ["MYRC"]]);
  });

  const newest: IndexReading = { state: "reviewed-is-newest" };
  it.each<[string, AssuranceCoin, IndexReading, number, string[]]>([
    ["is quiet at the lead boundary", coin("a", {}), newest, asOf + liveCap - 21 * DAY - 1, []],
    ["waits for the issuer", coin("a", {}), newest, asOf + liveCap, ["expiring-soon-awaiting-issuer"]],
    ["does not claim an unread index", coin("a", {}), { state: "not-probed" }, asOf + liveCap, ["expiring-soon-index-not-read"]],
    ["keeps a failed read visible", coin("a", {}), { state: "unavailable", detail: "HTTP 403" }, asOf, ["index-probe-unavailable"]],
    ["reports both limits", coin("a", {}), newest, scoreEnd + 1, ["expired"]],
    ["uses the coin's tighter cap", coin("a", { scoring: { maxSourceAgeSec: DAY } }), newest, asOf + DAY + 1, ["expired"]],
    ["finds a newer report", coin("a", {}), { state: "newer", detail: "`x`\n@y" }, asOf + liveCap, ["newer-report-published"]],
    ["compares the cited period", coin("a", {}, { periodEnd: "2026-09-30", assuranceMethod: "examination" }), newest, asOf, ["period-desync"]],
  ])("%s", (_name, subject, index, now, expected) => {
    const { findings } = assessAssuranceReport(bind(subject).bound[0]!, index, 21, now);
    expect(findings.map((row) => row.status)).toEqual(expected);
    if (index.state === "newer") expect(findings[0]!.detail).toContain("Index: `x @y`");
  });

  it("gives a weak reading no Safety Score limit", () => {
    const names = (assuranceMethod: string) => assessAssuranceReport(
      bind(coin("a", {}, { periodEnd: manifest.reportDate, assuranceMethod })).bound[0]!, newest, 21, asOf).limits.map((row) => row.name);
    expect([names("examination"), names("self-verification")]).toEqual([["live reserve", "Safety Score"], ["live reserve"]]);
  });

  it.each<[object | Error, IndexReading["state"]]>([
    [{ metadata: { freshnessMode: "verified" } }, "reviewed-is-newest"],
    [{ warnings: [{ code: "newer-unreviewed-report", message: "m" }], metadata: { freshnessMode: "verified" } }, "newer"],
    [{ warnings: [{ code: "undated-index-report-candidate", message: "m" }], metadata: { freshnessMode: "verified" } }, "undated"],
    [{ metadata: { reportDate: "2099-01-31", reportPdfUrl: "u" } }, "newer"],
    [{ metadata: { reportDate: "2020-01-31", reportPdfUrl: "u" } }, "unavailable"],
    [{ metadata: { reportPdfUrl: "u" } }, "undated"],
    [{ metadata: {} }, "unavailable"],
    [new Error("fetch failed", { cause: new Error("ENOTFOUND") }), "unavailable"],
  ])("reads index result %#", async (result, state) => {
    const reading = await readOfficialIndex(bind(coin("a", {})).bound[0]!, async () => { if (result instanceof Error) throw result; return result as never; });
    expect(reading.state).toBe(state);
    if (result instanceof Error) expect(reading.detail).toBe("fetch failed: ENOTFOUND");
  });
});
