import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { describe, expect, it } from "vitest";
import { MANIFEST_SOURCES } from "../../../shared/data/live-reserves/independent-assurance";
import { assessAssuranceReport, bindAssuranceReports, readOfficialIndex, renderAssuranceReport, type AssuranceCoin, type IndexReading } from "../check-assurance-report-freshness";

const DAY = 86_400;
const manifest = MANIFEST_SOURCES.GUSD as { officialIndexUrl: string; reportDate: string; reportAsOf: string };
const inputs = (url: string) => ({ primary: { kind: "http-json", url } });
const coin = (id: string, config: object = {}, assuranceMethod = "examination", periodEnd = manifest.reportDate) =>
  ({ id, symbol: "GUSD", proofOfReserves: { latestReport: { periodEnd, assuranceMethod } },
    liveReservesConfig: { adapter: "gemini-independent-assurance", inputs: inputs(manifest.officialIndexUrl), ...config } }) as unknown as AssuranceCoin;
const bind = (...coins: AssuranceCoin[]) => bindAssuranceReports(coins, { GUSD: manifest, MYRC: MANIFEST_SOURCES.MYRC });
const asOf = Date.parse(manifest.reportAsOf) / 1000;
const liveEnd = asOf + LIVE_RESERVE_ADAPTER_DEFINITIONS["gemini-independent-assurance"].validation.maxSourceAgeSec!;
const scoreEnd = Date.parse(manifest.reportDate) / 1000 + V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.assuranceReportMaxAgeSec;
const newest: IndexReading = { state: "reviewed-is-newest" };

describe("assurance report freshness", () => {
  it("binds the coin that reads the manifest's index, not a ticker twin", () => {
    const other = { inputs: inputs("https://example.com") };
    const pdf = { ...other, adapter: "attestation-pdf-index", params: {
      slices: [{ name: "Cash", pct: 100, risk: "very-low" }], reviewedReport: { url: "https://example.com/r.pdf", balanceDate: "2026-09-30" },
    } };
    const { bound, unbound } = bind(coin("twin", other), coin("gusd"), coin("pdf", pdf));
    expect([bound.map((row) => [row.coin.id, row.reportDate]), unbound]).toEqual([[["gusd", manifest.reportDate], ["pdf", "2026-09-30"]], ["MYRC"]]);
  });

  it.each<[string, AssuranceCoin, IndexReading, number, string[]]>([
    ["is quiet at the lead boundary", coin("a"), newest, liveEnd - 21 * DAY - 1, []],
    ["waits for the issuer", coin("a"), newest, liveEnd, ["expiring-soon-awaiting-issuer"]],
    ["does not claim an unread index", coin("a"), { state: "not-probed" }, liveEnd, ["expiring-soon-index-not-read"]],
    ["keeps a failed read visible", coin("a"), { state: "unavailable" }, asOf, ["index-probe-unavailable"]],
    ["reports both limits", coin("a"), newest, scoreEnd + 1, ["expired"]],
    ["uses the coin's tighter cap", coin("a", { scoring: { maxSourceAgeSec: DAY } }), newest, asOf + DAY + 1, ["expired"]],
    ["finds a newer report", coin("a"), { state: "newer", detail: "`x`\n@y" }, liveEnd, ["newer-report-published"]],
    ["compares the cited period", coin("a", {}, "examination", "2026-09-30"), newest, asOf, ["period-desync"]],
  ])("%s", (_name, subject, index, now, expected) => {
    const { findings } = assessAssuranceReport(bind(subject).bound[0]!, index, 21, now);
    expect(findings.map((row) => row.status)).toEqual(expected);
    if (index.state === "newer") expect(findings[0]!.detail).toContain("Index: `x @y`");
  });

  it.each([["examination", 2], ["self-verification", 1]])("limits a report by %s to %i clocks", (method, clocks) => {
    expect(assessAssuranceReport(bind(coin("a", {}, method)).bound[0]!, newest, 21, asOf).limits).toHaveLength(clocks);
  });

  it("dates each limit by its own evidence and counts failed probes", () => {
    const bound = bind(coin("a", {}, "examination", "2026-09-30")).bound[0]!;
    const { findings } = assessAssuranceReport(bound, newest, 999, asOf);
    const detail = findings.find(({ status }) => status === "expiring-soon-awaiting-issuer")!.detail;
    expect(detail).toContain(`live reserve limit of the ${manifest.reportDate} report ends`);
    expect(detail).toContain("Safety Score limit of the 2026-09-30 report ends");
    const summary = (...states: IndexReading["state"][]) =>
      renderAssuranceReport({ leadDays: 21, products: states.map((index) => ({ index })), unbound: [], findings: [] });
    expect(summary("newer", "unavailable", "unavailable")).toContain("Official indexes: 1 of 3 probes succeeded, 2 unavailable.");
    expect(summary("not-probed")).toContain("Official indexes: not probed.");
  });

  const verified = { freshnessMode: "verified" };
  it.each<[object | Error, IndexReading["state"]]>([
    [{ metadata: verified }, "reviewed-is-newest"],
    [{ warnings: [{ code: "newer-unreviewed-report", message: "m" }], metadata: verified }, "newer"],
    [{ warnings: [{ code: "undated-index-report-candidate", message: "m" }], metadata: verified }, "undated"],
    [{ metadata: { reportDate: "2099-01-31", reportPdfUrl: "u" } }, "newer"],
    [{ metadata: { reportDate: "2020-01-31", reportPdfUrl: "u" } }, "unavailable"],
    [{ metadata: { reportPdfUrl: "u" } }, "undated"],
    [{ metadata: {} }, "unavailable"],
    [new Error("fetch failed", { cause: new Error("ENOTFOUND") }), "unavailable"],
  ])("reads index result %#", async (result, state) => {
    const reading = await readOfficialIndex(bind(coin("a")).bound[0]!, async () => { if (result instanceof Error) throw result; return result as never; });
    expect(reading.state).toBe(state);
    if (result instanceof Error) expect(reading.detail).toBe("fetch failed: ENOTFOUND");
  });
});
