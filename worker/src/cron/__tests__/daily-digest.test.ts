import { DEPEG_LIFECYCLE_FLAGS_CACHE_KEY as FLAGS_KEY } from "../../lib/depeg-lifecycle";
import { recordOutcomeSafe as recOut, shouldAttemptFetch as shouldFetch } from "../../lib/circuit-breaker";
import { runTelegramDigestDeliveryWithPermit as runTgPermit } from "../digest/telegram-transport";
import { deliverTelegramDigestEdition as delTg, enqueueTelegramDigestEdition as enqTg } from "../../telegram/digest/digest-outbox";
import { prepareTelegramDigestAppendices as prepApp } from "../../telegram/digest/digest-appendices";
import { resolveDigestSafetyMap as resMap } from "../../lib/digest-safety-map";
import { postDigestTweet as postTw } from "../../lib/twitter";
import { fetchWithRetry as fetchR } from "../../lib/fetch-retry";
import { ANTHROPIC_TIMEOUT_MS, DIGEST_MODEL } from "../digest/llm-config";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { generateDailyDigest as genDigest, resumeDailyDigestDelivery as resDigest } from "../daily-digest";
import type { CronProgressUpdate } from "../../lib/cron-logger";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRiskTape as riskTape } from "../daily-digest/digest-risk-tape";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import { mockD1, type MockTableConfig, type MockD1Database } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { DatabaseSync } from "node:sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { PSI_NATIVE_EVIDENCE_MAX_AGE_SEC as NATIVE_MAX } from "@shared/lib/depeg-quote-domain";
import { NATIVE_EVENT_QUOTE_CACHE_PREFIX as NATIVE_PFX } from "../../lib/native-peg-quote-cache";
import { PSI_CONDITION_BAND_VALUES } from "@shared/types/stability-constants";
import { CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC } from "@shared/lib/stablecoins/aggregate-universe";

type DigestFactory = Extract<keyof typeof import("./daily-digest.test-support"), `mockDailyDigest${string}Module`>;
const digestMock = vi.hoisted(() => (factory: DigestFactory) => async () => (await import("./daily-digest.test-support"))[factory]());

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", digestMock("mockDailyDigestRegistryModule"));
vi.mock("../../lib/stablecoins-cache", digestMock("mockDailyDigestStablecoinsCacheModule"));
vi.mock("../../lib/safety-score-active-source", digestMock("mockDailyDigestSafetySourceModule"));
vi.mock("../../lib/safety-score-index", async () => ({ loadActiveSafetyScoreIndex: (await import("../../lib/safety-score-active-source")).loadActiveSafetyScoreCohort }));
vi.mock("../../lib/flight-to-quality-classification", digestMock("mockDailyDigestFlightToQualityModule"));
vi.mock("../../lib/fetch-retry", digestMock("mockDailyDigestFetchRetryModule"));
vi.mock("../../lib/twitter", () => ({ postDigestTweet: vi.fn(), postDigestLinkReply: vi.fn() }));
vi.mock("../../lib/digest-safety-map", async (orig) => (await import("./daily-digest.test-support")).mockDigestSafetyMapModule(await orig<typeof import("../../lib/digest-safety-map")>()));
vi.mock("../../telegram/digest/digest-appendices", digestMock("mockDailyDigestAppendicesModule"));
vi.mock("../../telegram/digest/digest-outbox", digestMock("mockDailyDigestOutboxModule"));
vi.mock("../digest/telegram-transport", async (orig) => (await import("./daily-digest.test-support")).mockTelegramDigestTransportModule(await orig<typeof import("../digest/telegram-transport")>()));
vi.mock("../../lib/circuit-breaker", digestMock("mockDailyDigestCircuitBreakerModule"));

import { buildRecentDigestMeta } from "../digest/editorial/runtime-helpers";
import { buildUserPrompt as prompt } from "../daily-digest/prompt";
import type { CanonicalSafetyGradeRow, CollectorContext } from "../daily-digest/collectors-shared";
import type { SafetyScoreV9PublicationIdentity } from "@shared/types/safety-score-publication";
import { buildDailyDigestInput as buildIn, buildDigestSafetyMapCapture as buildMapCap } from "../daily-digest/input";
import { insertDigestRecord } from "../digest/platform";
import { DAILY_EXEMPLAR, SYSTEM_PROMPT } from "../daily-digest/prompt/policy";
import { classifyRegime as regime, DIGEST_WRITING_REGISTER } from "../daily-digest/prompt/regime";
import { hasBlockingDigestQualityIssues as hasBlock, validateDigestModelOutput as valOut, type DigestValidationProfile } from "../digest/editorial/validate";
import { ALLOWED_TONES, parseDigestModelResponse as parseRes, type ParsedDigestResponse } from "../digest/editorial/parse";
import { collectActiveDepegs as colDepegs, collectLiquidityShifts as colLiq, collectMintBurnFlows as colMb, collectResolvedDepegs as colResDepegs, collectNativeSupplyMovers as colMovers } from "../daily-digest/collectors-market";
import { collectDewsStress as colDews, collectGradeTransitions as colGrades, collectSafetyScores as colSafe, collectYieldAnomalies as colYield } from "../daily-digest/collectors-risk";
import { collectCrossDayTrends as colTrends, collectHistoricalContext as colHist, collectPsiContributors as colPsi, collectTotalMcapAth as colAth } from "../daily-digest/collectors-history";
import { buildDigestIntelligence as buildIntel, parseStoredDigestInput } from "../daily-digest/digest-intelligence";
import { buildEditorialCandidates as buildCands } from "../digest/editorial/editorial-candidates";
import { buildForwardLookOutcomes as buildOut, buildNextTriggers as buildTrig } from "../daily-digest/digest-next-triggers";
import { buildEditorialPrompt, scanEditorialText } from "@shared/lib/editorial-style";
import { getPsiBandStreak } from "@shared/lib/psi-view-model";
import type { DigestInputData } from "@shared/types/digest";
import { loadActiveSafetyScoreCohort as loadSafe } from "../../lib/safety-score-active-source";
import { REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES } from "../digest/editorial/digest-input-quality";
import { loadStablecoinsCache as loadCache } from "../../lib/stablecoins-cache";
import { BASE_DIGEST_INPUT as BASE, BASE_SAFETY_CONTEXT as BASE_SAFE, canonicalSafetySource as safeSrc, currentPegObservation as pegObs, makeCollectorCtx as mkCtx, makeDailyDigestScenario as mkScen, makeDigestRow as mkRow, makePublishedDewsTables as dewsTbl, missingPublishedGaugeTable as noGaugeTbl, PUBLISHED_GAUGE_SCORE as G_SCORE, publishedGaugePayload as gPay, publishedGaugeTable as gTbl, VALID_CAPTURE_MAP_SUMMARY as MAP_SUM, ANTHROPIC_OK_TEXT as OK_TXT, getInsertDigestBinds as insBinds, makeRefusalResponse as mkRefusal, makeStreamResponse as mkStream, styleGateModeTables as gateTbl, VALID_DAILY_EXTENDED as OK_EXT, withClauseDash as withDash, type DailyDigestScenario, makeResumeDigestDb as mkResDb } from "./daily-digest.test-support";

type Row = Record<string, unknown>;
const USDT_ID = "usdt-tether";
const USDC_ID = "usdc-circle";
const EDITION = "daily:2026-03-06";
const PSI_JOIN = "stability_index_samples AS s LEFT JOIN stability_index AS d";
const NO_REFERENCE = "active-depeg-reference-unavailable";
const STALE_CACHE = "stablecoins-cache-stale";
const LIQ_QUERY = "FROM dex_liquidity_history";
const DEF_EXT = "T. T. T.\n\nT. T. T.\n\nT. T. T.";
const js = JSON.stringify, jp = JSON.parse, vm = vi.mocked, nowS = () => Math.floor(Date.now() / 1000);
const fx = (o: { extended?: string; text?: string; lead?: string; leadSignalId?: string; tone?: string } = {}): ParsedDigestResponse => ({ digestTitle: "T", digestText: o.text ?? "T.", digestExtended: o.extended ?? DEF_EXT, digestMeta: js({ leadSignalId: o.leadSignalId, lead: o.lead ?? "depeg", tone: o.tone ?? "dry", coins: ["USDT"] }), strippedDashCount: 0, usedRawTextFallback: false });
const codes = (p: ParsedDigestResponse, prof: DigestValidationProfile) => valOut(p, prof).map((i) => i.code);
const first = (match: string, value: Row | null): MockTableConfig => ({ match, rows: [], first: value });
const ctxFor = (t: MockTableConfig[]) => mkCtx(mockD1(t));
const depegQuery = "FROM depeg_events e LEFT JOIN depeg_event_provenance";
const depegCtx = (rows: Row[]) => ctxFor([{ match: depegQuery, rows }]);
const gVal = (o?: Row) => gTbl({ value: js(gPay(o)) });
const coverage = (observedCount: number) => ({ complete: true, observedCount, unavailableCount: 0 });
const calmBase = (): DigestInputData => ({ ...BASE, activeDepegCount: 0, topDepegs: [] });
const psiFixture = <T extends string>(score: number, band: T, severity = 0, breadth = 0, trend = 0) =>
  ({ score, band, components: { severity, breadth, trend } });
const gaugeCoins = () => gPay().coins as Row[];
const gaugeWindow = (end: number) => ({ start: end - 86400, end, semantics: "closed-utc-hours" });
const pressureGauge = (end: number, coins: Row[]) =>
  gVal({ gauge: { score: -15.5, partialValuationInputs: 0, scoredMcapUsd: 67.7e9 }, window: gaugeWindow(end), coins });
const usgCoin = (base: Row) => ({ ...base, stablecoinId: "usg-tangent", symbol: "USG", pressureShiftScore: -100,
  netFlow24hUsd: -36_850_000, gaugeWeightUsd: 3_860_000 });
const partialMintWindow = () => ({ completeness: "partial", mintCompleteness: "partial", burnCompleteness: "complete",
  unpricedMintEventCount: 1, unpricedBurnEventCount: 0 });
const supplyQuery = "FROM supply_history WHERE stablecoin_id IN";
const activeRow = (stablecoin_id: string, symbol: string, peak_deviation_bps: number, direction = "below") =>
  ({ stablecoin_id, symbol, direction, peak_deviation_bps, started_at: 0 });
const eurcQuote = (value: number, observedAt: number) =>
  ({ value, observedAt, source: "coingecko", derivation: { kind: "traded-pair", lineage: { venue: "bitstamp", pair: "EURC/EUR" } } });
const usdAsset = (id: string, symbol: string, peggedUSD: number) => makeAsset({ id, symbol, circulating: { peggedUSD } });
const dewsAsset = (i: number, circulating: Record<string, number>, extra: Parameters<typeof makeAsset>[0] = {}) =>
  makeAsset({ id: "coin-" + i, symbol: "C" + i, circulating, ...extra });
const setPeg = (ctx: CollectorContext, id: string, obs: ReturnType<typeof pegObs>) => { ctx.currentPegObservationById = new Map([[id, obs]]); };
const liquidityRow = (stablecoin_id: string, liquidity_score: number, total_tvl_usd: number, snapshot_date: number) =>
  ({ stablecoin_id, liquidity_score, total_tvl_usd, snapshot_date, coverage_class: "primary", coverage_confidence: 0.9, methodology_version: "6.1" });
const expectReasons = (r: { degradedReasons: readonly string[] }, reasons: readonly string[] = []) => expect(r.degradedReasons).toEqual(reasons);
const expectReason = (r: { degradedReasons: readonly string[] }, reason: string) => expect(r.degradedReasons).toContain(reason);
const expectIdle = (mock: unknown) => expect(mock).not.toHaveBeenCalled();
const mockMissingSafety = () => vm(loadSafe).mockResolvedValue({ kind: "error", reason: "v9-snapshot-unavailable", detail: "identity mismatch", snapshot: null });
const scenDb = (prependTables: MockTableConfig[]) => mkScen({ db: { prependTables } }).db;
async function availableInput(db: D1Database) {
  const input = await buildIn(db);
  if (input.kind !== "available") throw new Error(input.stablecoinsCacheReason);
  return input;
}
const buildScenarioInput = (scenario: DailyDigestScenario) => {
  vm(loadCache).mockResolvedValue(scenario.sourcePayload);
  return availableInput(scenario.db);
};

function scenarioWithUsdtCarry(outage = false) {
  const scenario = mkScen();
  const source = scenario.sourcePayload as Extract<DailyDigestScenario["sourcePayload"], { kind: "ok" }>;
  source.payload.peggedAssets = source.payload.peggedAssets.map((asset) => asset.id === USDT_ID ? {
    ...asset,
    supplyRestored: true,
    ...(outage ? { supplyRestoreMode: "outage-fallback" as const } : {}),
  } : asset);
  return scenario;
}

const setDewsAssets = (ctx: CollectorContext, assets: ReturnType<typeof makeAsset>[]) => { ctx.trackedStablecoinAssets = assets; ctx.trackedStablecoinIds = new Set(assets.map((a) => a.id)); ctx.stablecoinAssetById = new Map(assets.map((a) => [a.id, a])); };
const nqFx = createLatestSchemaFixtureTracker();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-03-06T12:00:00Z")); vm(loadSafe).mockReset().mockResolvedValue(safeSrc([])); });
afterEach(() => { nqFx.closeAll(); vi.useRealTimers(); vi.restoreAllMocks(); });

function carriedMap() {
  return { kind: "available" as const, imageUrl: "https://pharos.watch/safety-scores/map.png?date=2026-08-30", freshness: "carried-forward" as const, ageDays: 2, manifest: { date: "2026-08-30", asOfSec: 1_788_000_000, renderedAtSec: 1_788_001_000, edition: "daily" as const, bytes: { png: 1_000_000 }, mapSummary: MAP_SUM } };
}

describe("response and editorial contracts", () => {
  it.each([
    ["critical lead mismatch", fx({ leadSignalId: "market:usdc-circle:weekly-supply", extended: "PMUSD stayed 5284 bps below peg on $65M.\n\nUSDC added $2B.\n\nIf PMUSD holds there next session, the peg stress remains the lead." }), "lead-candidate-mismatch"],
    ["critical lead omission", fx({ leadSignalId: "depeg:pmusd-active", extended: "USDC added $2B.\n\nUSDT held steady.\n\nIf the flow reverses next session, the supply story changes." }), "required-lead-missing"],
  ] as const)("hard-fails %s", (_l, parsed, code) => {
    expect(valOut(parsed, { kind: "daily", recentMeta: [], leadRequirements: [{ candidateIds: ["depeg:pmusd-active"], severity: "hard", mentionTokens: ["PMUSD"], reason: "PMUSD critical depeg must lead" }] })).toContainEqual(expect.objectContaining({ code, severity: "hard" }));
  });

  it("hard-fails internal register words, soft-flags regime-band phrasing, keeps public bands", () => {
    const c = (ext: string, text = "T.") => codes(fx({ extended: ext, text }), { kind: "daily" });
    expect(c("PSI reads 93.1 in BEDROCK with the regime at TENSION.\n\nB.\n\nC.")).toContain("internal-register-word");
    expect(c(DEF_EXT, "Market regime: WATCHFUL.")).toContain("internal-register-word");
    expect(c("PSI fell to CRISIS while USDT sat at DEWS CALM.\n\nTension built in the pools.\n\nC.")).not.toContain("internal-register-word");
    const r = valOut(fx({ extended: "The regime is CRISIS.\n\nB.\n\nC." }), { kind: "daily" });
    expect(r).toContainEqual(expect.objectContaining({ code: "regime-band-phrase", severity: "soft" }));
    expect(r.map((i) => i.code)).not.toContain("internal-register-word");
  });

  it("treats consecutive sardonic editions as a hard blocking rule", () => {
    const issues = valOut(fx({ tone: "sardonic" }), { kind: "daily", recentMeta: [{ meta: { lead: "depeg", tone: "sardonic" }, title: "Prior" }] });
    expect(issues).toContainEqual(expect.objectContaining({ code: "consecutive-sardonic-tone", severity: "hard" }));
    expect(hasBlock(issues)).toBe(true);
  });

  it("covers mention-only and factual editorial guard boundaries", () => {
    const prof = { kind: "daily" as const, recentMeta: [], leadRequirements: [{ candidateIds: [], severity: "soft" as const, mentionTokens: ["PMUSD"], reason: "ongoing critical" }] };
    expect(codes(fx({ leadSignalId: "yield:usdc", extended: `PMUSD remains 2,950 bps under peg, unchanged. ${DEF_EXT}` }), prof)).not.toContain("required-lead-missing");
    expect(codes(fx({ leadSignalId: "yield:usdc" }), prof)).toContain("required-lead-missing");
    const usxFact = () => ({ symbol: "USX", currentPriceUsd: 0.4217, currentBps: -5783 });
    const fc = (t: string, ex: Partial<DigestValidationProfile>) => codes(fx({ extended: `${t} ${DEF_EXT}` }), { kind: "daily", recentMeta: [], ...ex });
    expect(fc("USX sits 5,783 bps below peg while the quote reads $0.997 as a courtesy.", { depegFacts: [usxFact()] })).toContain("price-bps-mismatch");
    expect(fc("USX sits 5,783 bps below peg at $0.42 with no bid in sight.", { depegFacts: [usxFact()] })).not.toContain("price-bps-mismatch");
    expect(fc("APXUSD narrowed from 3,650 bps yesterday.", { prevDepegFacts: [{ symbol: "APXUSD", currentBps: -3159, bps: -3159 }] })).toContain("unverifiable-movement-claim");
    expect(fc("APXUSD widened from 3,159 bps to 3,410 bps overnight.", { prevDepegFacts: [{ symbol: "APXUSD", currentBps: -3159 }] })).not.toContain("unverifiable-movement-claim");
    for (const prevDepegFacts of [
      [{ symbol: "APXUSD", currentBps: -420 }, { symbol: "OTHER", currentBps: -3159 }],
      [{ symbol: "APXUSD", bps: -3159, peakBps: -3159 }],
      [{ symbol: "APXUSD", currentBps: -420, bps: -3159, peakBps: -3159 }],
    ]) expect(fc("APXUSD narrowed from 3,159 bps overnight.", { prevDepegFacts })).toContain("unverifiable-movement-claim");
    expect(codes(fx({ leadSignalId: "yield:usdc", extended: `USDTB remains 2,950 bps under peg, unchanged. ${DEF_EXT}` }), { kind: "daily", recentMeta: [], leadRequirements: [{ candidateIds: [], severity: "hard" as const, mentionTokens: ["USDT"], reason: "ongoing critical" }] })).toContain("required-lead-missing");
    const titles = [{ meta: null, title: "USX Turns Twenty Days Old" }, { meta: null, title: "USX Passes 450 Hours Broken" }];
    expect(codes({ ...fx(), digestTitle: "USX Enters Week Four" }, { kind: "daily", recentMeta: titles })).toEqual(expect.arrayContaining(["title-symbol-streak", "title-day-counting"]));
    expect(codes({ ...fx(), digestTitle: "USDC Touches Its Ceiling" }, { kind: "daily", recentMeta: [], recentTitles: ["USDC Touches Its Ceiling"] })).toContain("repeated-title");
  });

  const claim = (digestText: string) => ({ ...ext("USDT held its peg; watch the next print tomorrow."), digestText });
  const ext = (q: string): ParsedDigestResponse => parseRes(js({ title: "Calm Market", text: "USDT held its peg.", extended: `${q}\n\n${"USDT supply stayed near the prior print while the next observable trigger remained unchanged. ".repeat(6).trim()}\n\n${"The market snapshot kept its measured shape as flows and prices moved within the stated range. ".repeat(5).trim()}`, meta: { lead: "depeg", tone: "dry", coins: ["USDT"] } }));

  it.each([
    ["contradictory hook", "USDC trades at $0.90, 50 bps below peg.", "hard"],
    ["self-consistent false pair", "USDC trades at $0.90, 1,000 bps below peg.", "hard"],
    ["false deviation with current price", "USDC trades at $0.995, 1,000 bps below peg.", "hard"],
    ["historical pair", "USDC was at $0.90, 1,000 bps below peg yesterday.", "soft"],
    ["consistent quote", "USDC trades at $0.995, 50 bps below peg.", null],
    ["rounded quote", "USDC trades at $1.00, 50 bps below peg.", null],
    ["supply before price", "USDC has $50B in supply, trades at $0.995, and sits 50 bps below peg.", null],
    ["contradiction after supply", "USDC has $50B in supply, trades at $0.90, and sits 50 bps below peg.", "hard"],
    ["unscaled supply", "USDC has supply at $500,000 and sits 50 bps below peg.", "soft"],
    ["multi-coin sentence", "USDC trades at $0.995 while USDT sits 1,000 bps below peg at $0.90.", "soft"],
    ["coin without a depeg fact", "USDC trades at $0.995 while DAI sits 1,000 bps below peg.", "soft"],
    ["competing deviations", "USDC trades at $0.995, 50 bps below peg after a peak of 1,000 bps.", "soft"],
  ] as const)("binds numeric claims conservatively: %s", (_l, text, sev) => {
    const issues = valOut(claim(text), { kind: "daily", depegFacts: [{ symbol: "USDC", currentPriceUsd: 0.995, currentBps: -50 }, { symbol: "USDT", currentPriceUsd: 0.9, currentBps: -1000 }] }).filter((i) => i.code.startsWith("price-bps-"));
    if (sev) expect(issues).toContainEqual(expect.objectContaining({ severity: sev })); else expect(issues).toEqual([]);
    expect(hasBlock(issues)).toBe(sev === "hard");
  });

  it.each([
    ["above", 0.995, -50, "0.995", true], ["over", 0.995, -50, "0.995", true], ["below", 1.005, 50, "1.005", true], ["under", 1.005, 50, "1.005", true],
    ["below", 0.995, -50, "0.995", false], ["under", 0.995, -50, "1.00", false], ["above", 1.005, 50, "1.00", false],
    ["over", 1.1055, 50, "1.106", false], ["under", 1.1055, 50, "1.106", true], ["below", 1.0945, -50, "1.09", false], ["above", 1.0945, -50, "1.09", true],
  ] as const)("checks signed %s peg claims at %s with rounded quote %s", (dir, price, bps, q, blocked) => {
    const issues = valOut(claim(`USDC trades at $${q}, 50 bps ${dir} peg.`), { kind: "daily", depegFacts: [{ symbol: "USDC", currentPriceUsd: price, currentBps: bps }] }).filter((i) => i.code.startsWith("price-bps-"));
    expect(issues.some((i) => i.code === "price-bps-direction-mismatch" && i.severity === "hard")).toBe(blocked);
    expect(hasBlock(issues)).toBe(blocked);
  });

  it("never binds a dollar claim to native-unit event evidence", () => {
    expect(valOut(fx({ text: "EURC trades at $1.10, 200 bps below peg." }), { kind: "daily", depegFacts: [{ symbol: "EURC", quoteMode: "native-peg", currentPriceUsd: 0.98, currentBps: -200, pegReference: 1 }] }).filter((i) => i.code.startsWith("price-bps-"))).toEqual([]);
  });
});

describe("intelligence, prompt, and regime contracts", () => {
  const cur: DigestInputData = { ...BASE, editorialCandidates: [{ id: "depeg:usdt-tether:active", kind: "depeg", title: "USDT active 175 bps below peg", symbols: ["USDT"], impactScore: 17.5, novelty: "worsening", confidence: "high", artifactRisk: "low", headlineFacts: ["175 bps below peg"], whyItMatters: "Active peg stress is relevant." }, { id: "supply:usdc:accelerating", kind: "supply", title: "USDC supply accelerating", symbols: ["USDC"], impactScore: 12, novelty: "accelerating", confidence: "high", artifactRisk: "low", headlineFacts: ["+$12M in 1d"], whyItMatters: "Supply velocity shows allocation." }] };
  cur.dataQuality = { generatedAt: 200_000, stablecoinsCacheUpdatedAt: 200_000, stablecoinsCacheAgeSec: 0, windows: { blacklistActivity: { label: "24h", start: 113_600, end: 200_000 }, mintBurnFlows: { label: "24h", start: 113_600, end: 200_000 }, supplyVelocity: { label: "UTC", dates: [] }, psi: { label: "latest", sampleAt: 200_000, dailySnapshotAt: null } } };
  cur.topDepegs = [{ ...cur.topDepegs[0], currentBps: -175, severityBasis: "current", startedAt: 1, pegReference: 1, priceObservedAt: 200_000 }];
  const prev: DigestInputData = { ...cur, topDepegs: [{ ...cur.topDepegs[0], currentBps: -100, priceObservedAt: 113_600 }], dataQuality: { ...cur.dataQuality, generatedAt: 113_600 }, stabilityIndex: psiFixture(91, "BEDROCK", 2, 1, 0), nextTriggers: [{ id: "trigger:depeg:usdt", label: "USDT depeg widening", metric: "depeg-bps", comparator: "abs-gte", thresholdValue: 125, thresholdLabel: "125 bps off peg", symbol: "USDT", rationale: "Wider deviation raises severity.", detail: "If USDT reaches 125 bps off peg, severity rises." }] };

  it("isolates malformed stored metadata and trigger history", () => {
    const rows = ["USDC", ["USDC"]].map((coins) => ({
      digest_title: "History", digest_text: "Previous daily", digest_meta: JSON.stringify({ coins }),
    }));
    const recent = buildRecentDigestMeta(rows);
    expect(prompt(cur, recent)).toContain("coins: USDC");
    expect(recent[0].rawText).toContain("Previous daily");
    expect(parseStoredDigestInput(JSON.stringify({ ...prev, nextTriggers: {} }))).toBeNull();
    expect(parseStoredDigestInput(JSON.stringify({ ...prev, nextTriggers: [null, ...prev.nextTriggers!] }))?.nextTriggers)
      .toEqual(prev.nextTriggers);
  });

  it("uses full incident evidence for the writing register and isolates worsening by ID", () => {
    const incidents = Array.from({ length: 9 }, (_, index) => ({
      symbol: "USDM", stablecoinId: String(index), bps: 120, mcapUsd: 1e9,
    }));
    const data = { ...calmBase(), topDepegs: incidents.slice(0, 8) };
    const intel = buildIntel(data, null, { activeDepegs: incidents });
    expect(prompt(data, [], { regime: intel.regime })).toContain("Writing register: focused");
    const chronic = { ...incidents[1], ageHours: 500, bps: 2000 };
    expect(regime({ ...data, topDepegs: [incidents[0], chronic], editorialCandidates: [
      { ...cur.editorialCandidates![0], stablecoinId: "0", symbols: ["USDM"] },
    ] })).toBe("WATCHFUL");
  });

  it("describes further PSI deterioration within the lowest band", () => {
    const data = { ...calmBase(), stabilityIndex: psiFixture(12, "MELTDOWN") };
    const trigger = buildTrig(data).find((entry) => entry.metric === "psi-score");
    expect(trigger).toMatchObject({ label: "PSI deterioration", thresholdValue: 7 });
    expect(trigger?.detail).not.toContain("condition band");
  });

  it("binds a breadth watch and redemption capacity only to the identified issuer", () => {
    const data: DigestInputData = { ...calmBase(), topDepegs: [], editorialCandidates: [
      { ...cur.editorialCandidates![0], kind: "dews", id: "dews:alert-plus-breadth", symbols: ["USDM"] },
      { ...cur.editorialCandidates![1], stablecoinId: "usdm-moneta", symbols: ["USDM"] },
    ], dewsStress: {
      bandCounts: { calm: 1, watch: 0, alert: 0, warning: 1, danger: 0 },
      yesterdayBandCounts: null,
      bandChanges: [{ stablecoinId: "usdm-mega", symbol: "USDM", from: "WATCH", to: "CALM", score: 5, topDriver: "peg" }],
      elevatedCoins: [{ stablecoinId: "usdm-moneta", symbol: "USDM", band: "WARNING", score: 80, mcapUsd: 1e8 }],
    }, redemptionBackstops: [
      { stablecoinId: "usdm-mega", symbol: "USDM", effectiveExitScore: 80, immediateCapacityUsd: 1e8,
        immediateCapacityRatio: 0.2, slippage1mBps: 5 },
    ] };
    const intel = buildIntel(data, null);
    expect(intel.nextTriggers).toContainEqual(expect.objectContaining({ stablecoinId: "usdm-moneta", thresholdLabel: "DANGER" }));
    const moneta = intel.storyClusters?.find((cluster) => cluster.stablecoinId === "usdm-moneta");
    expect(moneta).toBeDefined();
    expect(moneta?.exitContext).toBeUndefined();
  });

  it("builds change, trigger, risk, and calm-frame intelligence and expires stale triggers", () => {
    const intel = buildIntel(cur, prev);
    expect(intel.calmNarrativeFrame).toBeUndefined();
    expect(buildIntel({ ...calmBase(), supplyVelocity: [{ coin: "USDC", change1d: 12e6, change7d: 20e6, signal: "accelerating" }] }, null).calmNarrativeFrame).toMatchObject({ label: "Supply rotation" });
    expect(intel.nextTriggers?.[0]).toMatchObject({ metric: "depeg-bps" });
    expect(intel.changeSummary?.worsenedSignals[0]).toMatchObject({ label: "USDT depeg widened" }); expect(intel.forwardLookOutcomes?.[0]).toMatchObject({ status: "hit", triggerId: "trigger:depeg:usdt" });
    let prior: DigestInputData | null = null;
    const eds = Array.from({ length: 4 }, (_, i) => {
      const g = 200_000 + i * 86_400, obs = { ...cur, dataQuality: { ...cur.dataQuality!, generatedAt: g }, topDepegs: [{ ...cur.topDepegs[0], priceObservedAt: g }] };
      return (prior = { ...obs, nextTriggers: buildTrig(obs, prior) });
    });
    expect(eds.slice(0, 3).map((d) => d.nextTriggers?.[0]?.repeatedCount ?? 0)).toEqual([0, 1, 2]);
    expect(eds[3].nextTriggers?.some((t) => t.id === "trigger:depeg:usdt-tether")).toBe(false);
    expect(buildOut(eds[3], eds[2])).toContainEqual(expect.objectContaining({ status: "expired" }));
  });

  it("renders a sticky trigger's detail from the kept threshold, not today's re-derived one", () => {
    const armed: DigestInputData = { ...prev, nextTriggers: [{ id: "trigger:depeg:usdt-tether", label: "USDT depeg widening", metric: "depeg-bps", comparator: "abs-gte", thresholdValue: 300, thresholdLabel: "300 bps off peg", symbol: "USDT", rationale: "Wider deviation raises severity.", detail: "If USDT reaches 225 bps off peg, secondary-market peg deviation widens further for holders." }] };
    const t = buildTrig(cur, armed).find((e) => e.id === "trigger:depeg:usdt-tether");
    expect(t).toMatchObject({ thresholdValue: 300, thresholdLabel: "300 bps off peg", repeatedCount: 1, detail: "If USDT reaches 300 bps off peg, secondary-market peg deviation widens further for holders." });
  });

  const liqIn = (d: number, s = 68): DigestInputData => ({ ...cur, topDepegs: [], stabilityIndex: null, editorialCandidates: [{ id: `liquidity:usdt:${d}`, kind: "liquidity", title: "USDT liquidity shift", symbols: ["USDT"], impactScore: 10, novelty: "new", confidence: "high", artifactRisk: "low", headlineFacts: ["Liquidity shifted"], whyItMatters: "Depth changed." }], liquidityShifts: [{ symbol: "USDT", currentScore: s, previousScore: s - d, scoreDelta: d, currentTvl: 20e6, previousTvl: 20e6, mcapUsd: 100e6, tvlChangePct: 0, expectedScoreDeltaFromTvl: 0, coverageClass: "primary", coverageConfidence: 1 }] });
  const liqEv = (currentScore: number, stablecoinId = USDT_ID) => ({ liquidity: [{ stablecoinId, symbol: "USDT", currentScore }] });

  it.each([
    ["decay to recovery", -8, 60, 8, "lte", 52, "falls to 52"], ["recovery to decay", 8, 76, -8, "gte", 84, "climbs to 84"],
    ["continued decay", -8, 60, -8, "lte", 52, "falls to 52"], ["continued recovery", 8, 76, 8, "gte", 84, "climbs to 84"],
  ] as const)("preserves the whole armed liquidity condition through %s", (_l, pd, ps, nd, cmp, tv, det) => {
    const p = liqIn(pd, ps), armed = { ...p, nextTriggers: buildTrig(p, null, liqEv(ps)) }, today = liqIn(nd), next = buildTrig(today, armed, liqEv(68));
    expect(next[0]).toEqual({ ...armed.nextTriggers[0], repeatedCount: 1 });
    expect(next[0]).toMatchObject({ metric: "liquidity-score", comparator: cmp, thresholdValue: tv, stablecoinId: USDT_ID });
    expect(next[0].detail).toContain(det);
    expect(buildOut(today, armed, liqEv(68))[0].status).toBe("pending");
    expect(buildOut(today, { ...today, nextTriggers: next }, liqEv(68))[0].status).toBe("pending");
  });

  it.each([[-8, 60, 52, 8, "gte", 60], [8, 76, 84, -8, "lte", 76]] as const)("re-arms a hit liquidity condition at score %s/%s/%s", (pd, ps, hs, nd, cmp, tv) => {
    const p = liqIn(pd, ps), armed = { ...p, nextTriggers: buildTrig(p, null, liqEv(ps)) }, today = liqIn(nd, hs);
    expect(buildOut(today, armed, liqEv(hs))[0].status).toBe("hit");
    const fresh = buildTrig(today, null, liqEv(hs))[0];
    expect(buildTrig(today, armed, liqEv(hs))[0]).toEqual(fresh);
    expect(fresh).toMatchObject({ id: "trigger:liquidity:usdt", comparator: cmp, thresholdValue: tv }); expect(fresh.repeatedCount).toBeUndefined();
  });

  it("expires a reversed liquidity condition at the existing pending-edition TTL", () => {
    const p = liqIn(-8, 60); let armed = { ...p, nextTriggers: buildTrig(p, null, liqEv(60)) }; const today = liqIn(8);
    for (const rc of [1, 2]) { armed = { ...today, nextTriggers: buildTrig(today, armed, liqEv(68)) }; expect(armed.nextTriggers[0]).toMatchObject({ comparator: "lte", thresholdValue: 52, repeatedCount: rc }); }
    expect(buildOut(today, armed, liqEv(68))[0].status).toBe("expired"); expect(buildTrig(today, armed, liqEv(68))).toEqual([]);
  });

  it("retains the armed target and condition when its evidence is unavailable", () => {
    const p = liqIn(-8, 60), armed = { ...p, nextTriggers: buildTrig(p, null, liqEv(60)) }, today = liqIn(8), rep = liqEv(68, "different-usdt");
    expect(buildOut(today, armed, rep)[0].status).toBe("unavailable");
    const next = buildTrig(today, armed, rep);
    expect(next[0]).toEqual({ ...armed.nextTriggers[0], repeatedCount: 1 }); expect(buildOut(today, { ...today, nextTriggers: next }, rep)[0].status).toBe("unavailable");
  });

  it.each([
    ["weekly fallback", { ...cur, supplyVelocity: [], supplyChanges7d: [{ coin: "USDC", change7d: 40_000_000 }] }, "USDC"],
    ["coin-specific velocity", { ...cur, biggestSupplyChange: { id: USDT_ID, symbol: "USDT", name: "Tether", changeUsd: 90_000_000, currentMcap: 100_000_000 } }, "USDC"],
  ] as Array<[string, DigestInputData, string]>)("evaluates %s trigger against %s", (_l, today, symbol) => {
    const prior: DigestInputData = { ...cur, dataQuality: { generatedAt: 1_772_668_800, stablecoinsCacheUpdatedAt: null, stablecoinsCacheAgeSec: null, windows: { blacklistActivity: { label: "x", start: 0, end: 0 }, mintBurnFlows: { label: "x", start: 0, end: 0 }, supplyVelocity: { label: "x", dates: [] }, psi: { label: "x", sampleAt: null, dailySnapshotAt: null } } }, nextTriggers: [{ id: "trigger:supply-7d:usdc", label: "USDC weekly supply move", metric: "supply-7d-usd", comparator: "abs-gte", thresholdValue: 30_000_000, thresholdLabel: "$30M 7d move", symbol, rationale: "Follow-through matters.", detail: "The move has follow-through." }] };
    expect(buildIntel(today, prior).forwardLookOutcomes?.[0]).toMatchObject({ status: "hit", triggerId: "trigger:supply-7d:usdc" });
  });

  it("makes unavailable FTQ explicit and emits the canonical safety-map prompt", () => {
    const unavail: DigestInputData = { ...cur, mintBurnFlows: { gaugeScore: 0, gaugeBand: "NEUTRAL", classificationSource: "unavailable", classificationReason: "identity-missing", safetyScoreIdentity: null, flightToQuality: { active: false, safeNetUsd: 0, riskyNetUsd: 0 }, topPressure: [] } };
    expect(prompt(unavail)).toContain("Flight-to-Quality: unavailable (identity-missing)");
    expect(buildIntel(unavail, null).riskTape).toContainEqual(expect.objectContaining({ detail: expect.stringContaining("unavailable") }));
    const data: DigestInputData = { totalMcapUsd: 100e9, mcap7dDelta: 0, activeDepegCount: 0, topDepegs: [], biggestSupplyChange: null, stabilityIndex: null, yesterdayIndex: null, safetyContext: BASE_SAFE };
    const res = carriedMap();
    const cap = buildMapCap(data, res);
    expect(cap).toMatchObject({ manifest: { mapSummary: { date: "2026-08-30" } } });
    expect(prompt({ ...data, safetyMap: cap! })).toContain("A tier: 2 coins, 70.0% of known mapped supply");
    expect(buildMapCap(data, { ...res, manifest: { ...res.manifest, date: "2026-08-29" } })).toBeNull();
    expect(buildMapCap({ ...data, safetyContext: { status: "unavailable", expectedModel: "v9", identity: null, publishedAt: null, reason: "held" } }, res)).toBeNull();
  });

  it.each([
    ["CALM", calmBase()],
    ["CRISIS", { ...BASE, mintBurnFlows: { gaugeScore: -20, gaugeBand: "CAUTIOUS", flightToQuality: { active: true, safeNetUsd: 200e6, riskyNetUsd: -200e6 }, topPressure: [] } }],
    ["CRISIS", { ...BASE, stabilityIndex: psiFixture(65, "TREMOR", 30, 5, -3) }],
    ["TENSION", { ...BASE, dewsStress: { bandCounts: { calm: 100, watch: 10, alert: 2, warning: 1, danger: 0 }, yesterdayBandCounts: { calm: 100, watch: 10, alert: 2, warning: 1, danger: 0 }, bandChangeCount: 0, alertPlusMcapUsd: 2e9, alertPlusSupplyCoverage: coverage(3), bandChanges: [], elevatedCoins: [{ symbol: "USDT", band: "ALERT", score: 50, mcapUsd: 2e9 }] } }],
    ["WATCHFUL", { ...BASE, activeDepegCount: 1, topDepegs: [{ symbol: "USDT", bps: 5, mcapUsd: 100e9 }] }],
  ] as const)("classifies %s regime", (exp, d) => expect(regime(d as DigestInputData)).toBe(exp));

  it.each(PSI_CONDITION_BAND_VALUES)("classifies PSI band %s and its reader-facing tape tone", (band) => {
    const d: DigestInputData = { ...calmBase(), mintBurnFlows: undefined, dewsStress: undefined, stabilityIndex: psiFixture(50, band) };
    expect(regime(d)).toBe(band === "BEDROCK" || band === "STEADY" ? "CALM" : "CRISIS");
    const psi = riskTape(d).find((i) => i.id === "risk-tape:psi");
    expect(psi?.value).toContain(band);
    expect(psi?.tone).toBe(band === "BEDROCK" ? "positive" : band === "STEADY" ? "neutral" : band === "TREMOR" ? "warning" : "critical");
    const p = prompt(d);
    expect(p).toContain(`Writing register: ${DIGEST_WRITING_REGISTER[regime(d)]}`);
    expect(p).not.toMatch(/\b(?:TENSION|WATCHFUL)\b|regime: /);
  });

  it.each([[110e9, "10.00% above", "10% above"], [100e9, "at", "at"], [90e9, "10.00% below", "10% below"]] as const)(
    "renders total and coin ATH distances at current cap %s", (mc, tot, coin) => {
      const p = prompt({ ...BASE, totalMcapUsd: mc, supplyCoverage: coverage(1), totalMcapAth: { value: 100e9, date: 1_770_000_000, daysAgo: 10 }, biggestSupplyChange: { id: USDT_ID, symbol: "USDT", name: "Tether", changeUsd: 1e9, currentMcap: mc }, historicalContext: { psiPrecedent: null, psiBandStreak: 1, digestTrackingDays: 30, supplyMoverContext: { allTimeHighMcap: 100e9, allTimeHighDate: 1_770_000_000, largestWeeklyChange: 2e9, largestWeeklyChangeDate: 1_770_000_000, largestWeeklyChangeDaysAgo: 10 } } });
      expect(p).toContain(`total mcap is ${tot} its Digest-window ATH`); expect(p).toContain(`Current mcap is ${coin} ATH`);
      expect(p).not.toMatch(/-\d+\.\d+% (?:above|below).*ATH|-\d+% (?:above|below).*ATH/);
    },
  );

  it("keeps the prompt register and V9 pillars canonical", () => {
    expect(SYSTEM_PROMPT.startsWith(buildEditorialPrompt("daily"))).toBe(true);
    expect(SYSTEM_PROMPT).toContain(`Allowed tones: ${ALLOWED_TONES.join(", ")}.`);
    expect(SYSTEM_PROMPT).not.toContain("FORBIDDEN TICS"); expect(SYSTEM_PROMPT).not.toMatch(/\b(?:TENSION|WATCHFUL)\b/);
    expect(scanEditorialText(DAILY_EXEMPLAR, { register: "daily" }).filter(({ severity }) => severity === "hard")).toEqual([]);
    const pil = { score: 91, evidenceLevel: "strong" as const, freshness: "current" as const, reasons: [] };
    expect(prompt({ ...BASE, safetyScores: { model: "v9", mentionedCoins: [{ symbol: "USDT", grade: "A+", score: 88, pillars: { backing: pil, exit: { ...pil, score: 86 }, control: { ...pil, score: 84 } }, reasonCodes: ["bounded-mechanism-review"], caps: [], bindingCap: null }], gradeDistribution: { "A+": 1 }, provenance: { ...BASE_SAFE.identity, publishedAt: BASE_SAFE.publishedAt } } })).toContain("backing=91, exit=86, control=84");
  });
});

describe("market and risk collectors", () => {
  it("suppresses Safety copy when the accepted publication is past the consumer budget", async () => {
    const ctx = ctxFor([]), cards = [{ id: USDT_ID, overallGrade: "A", overallScore: 88 }];
    vm(loadSafe).mockResolvedValueOnce(safeSrc(cards, ctx.nowSec - 7_200));
    expect((await colSafe(ctx, new Set(["USDT"]))).value.safetyContext).toMatchObject({ status: "available" });
    vm(loadSafe).mockResolvedValueOnce(safeSrc(cards, ctx.nowSec - 7_201));
    const stale = await colSafe(ctx, new Set(["USDT"]));
    expectReasons(stale, ["safety-canonical-snapshot"]);
    expect(stale.value).toMatchObject({ safetyScores: undefined, safetyGrades: undefined, safetyIdentity: undefined, safetyContext: { status: "unavailable", identity: null, reason: "v9-snapshot-stale" } });
  });

  it.each(["complete", "page-failure", "count-mismatch"] as const)("drains indexed 500-row organic identity pages before stamping %s accounting", async (mode) => {
    vm(loadSafe).mockResolvedValueOnce(safeSrc([{ id: USDT_ID, overallGrade: "A", overallScore: 88 }, { id: "dai-makerdao", overallGrade: "B", overallScore: 70 }]));
    const scores = await colSafe(ctxFor([]), new Set(["USDT"]));
    expect(scores.value.safetyContext).toMatchObject({ status: "available", expectedModel: "v9" });
    expect(scores.value.safetyScores).toMatchObject({ model: "v9", mentionedCoins: [{ symbol: "USDT", grade: "A", score: 88 }] });
    const id = scores.value.safetyIdentity!, { sqlite } = nqFx.open(), now = nowS();
    const ins = prepareSafetyHistoryInsert(sqlite);
    const add = (hid: string, at: number, coin = USDT_ID, s = 80, pr = 85, bld = id.evaluationBuildDigest, kind = "organic-grade-change", pol = id.policyDigest) =>
      ins.run(hid, coin, at, id.schemaVersion, id.methodologyVersion, id.policyId, pol, bld, id.baseInputGenerationId, id.publicationGenerationId, kind, "A-", s, kind === "organic-grade-change" ? "A" : null, kind === "organic-grade-change" ? pr : null, now);
    for (let i = 0; i < 1003; i++) add(`eligible:${String(i).padStart(4, "0")}`, now - 60, USDT_ID, i % 2 ? 80 : 90);
    for (let i = 0; i < 12; i++) add(`small:${i}`, now - 120 - i, "dai-makerdao", 0, 100);
    for (let i = 0; i < 16; i++) add(`bump:${i}`, now - 300, USDT_ID, 100, 0);
    add("wrong-build", now - 400, USDT_ID, 0, 100, "1".repeat(64)); add("wrong-policy", now - 401, USDT_ID, 0, 100, undefined, undefined, "2".repeat(64));
    add("baseline", now - 402, USDT_ID, 0, 100, undefined, "methodology-boundary-baseline");
    add("outside-start", now - 172801); add("at-start", now - 172800); add("at-end", now);
    let pages = 0; const plans: string[] = [];
    const db = createSqliteD1(sqlite, { onAll(sql) {
      if (!sql.includes("SELECT history_id, recorded_at")) return;
      if (++pages === 1) {
        plans.push(...sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill(null)).map((r) => String(r.detail)));
        if (mode === "count-mismatch") add("concurrent-insert", now - 30);
      }
      if (mode === "page-failure" && pages === 2) throw new Error("second D1 page failed");
    } });
    const res = await colGrades(mkCtx(db), scores.value.safetyGrades, id);
    if (mode === "complete") {
      expectReasons(res); expect(res.value.gradeTransitions).toHaveLength(5);
      expect(res.value.gradeTransitions?.every((r) => r.symbol === "USDT")).toBe(true);
      expect(res.value.gradeTransitions?.[0]).toMatchObject({ symbol: "USDT", fromGrade: "A", toGrade: "A-" });
      const acc = res.value.gradeTransitionAccounting!;
      expect(acc).toMatchObject({ complete: true, count: 1004, window: { start: now - 172800, end: now } });
      if (acc.complete) { expect(new Set(acc.identities.map((r) => r.historyId)).size).toBe(1004); expect(acc.identities[0]).toEqual({ historyId: "at-start", recordedAt: now - 172800 }); }
      expect(pages).toBe(3);
    } else {
      expectReasons(res, ["grade-transitions-query"]);
      expect(res.value.gradeTransitionAccounting).toMatchObject({ complete: false, reason: "grade-transitions-query" });
      expect(res.value.gradeTransitionAccounting).not.toHaveProperty("identities"); expect(res.value.gradeTransitions).toBeUndefined();
      expect(pages).toBe(mode === "page-failure" ? 2 : 3);
    }
    expect(plans.some((d) => /SEARCH safety_score_history_v2 USING INDEX idx_safety_score_history_v2_recorded_at.*recorded_at>.*recorded_at</.test(d))).toBe(true);
  });

  it.each([
    ["missing", () => noGaugeTbl(), undefined, [], ["mint-burn-gauge-missing"]],
    ["malformed", () => gTbl({ value: '{"gauge":{"score":"nope"}}' }), undefined, ["mint-burn-gauge-malformed"], []],
    ["expired", () => gTbl({ ageSec: 25 * 3600 }), undefined, ["mint-burn-gauge-expired"], []],
    ["stale", () => gTbl({ ageSec: 3 * 3600 }), G_SCORE, ["mint-burn-gauge-stale"], []],
  ] as const)("handles %s published gauge", async (_l, t, sc, dr, qr) => {
    const r = await colMb(ctxFor([t()])); expect(r.value?.gaugeScore).toBe(sc); expectReasons(r, dr); expect(r.qualityReasons ?? []).toEqual(qr);
  });

  it("re-bins the published gauge, includes FTQ chains, and never reads hourly rows", async () => {
    const db = mockD1([gTbl()]), r = await colMb(mkCtx(db));
    expect(r.value).toMatchObject({ gaugeScore: G_SCORE, gaugeBand: "HEALTHY", classificationSource: "safety-score-v9-publication", topChains: [{ chainId: "ethereum", netUsd: 150e6 }, { chainId: "arbitrum", netUsd: -3e6 }] });
    expect(r.value?.topPressure.map(({ symbol }) => symbol)).toEqual(["XAUT", "USDC"]);
    expect(prompt({ ...BASE, mintBurnFlows: r.value! })).toContain("Top chains by net flow");
    expect(db.getHistory().some(({ sql }) => sql.includes("mint_burn_hourly"))).toBe(false);
  });

  it("separates a withheld net's unavailable 24h window from its missing valuation", async () => {
    const coins = gaugeCoins();
    const cov = (ok: boolean) => ({ startBlock: 0, lastSyncedBlock: null, lagBlocks: null, historyStartAt: null, has24hWindow: ok, has30dWindow: true, has90dWindow: true, isPartial: !ok, status: ok ? "full" : "bootstrapping", windows: { window24h: { complete: ok, unavailableReason: ok ? null : "scan-coverage-incomplete" }, window7d: { complete: true, unavailableReason: null }, window30d: { complete: true, unavailableReason: null }, window90d: { complete: true, unavailableReason: null } } });
    const pVal = { ...(coins[2].valuation as Row), window24h: partialMintWindow() };
    const wh = (c: Row) => colMb(ctxFor([gVal({ coins: [coins[0], coins[1], c, coins[3]] })]));
    const valued = await wh({ ...coins[2], netFlow24hUsd: null, valuation: pVal, coverage: cov(true) });
    expectReasons(valued); expect(valued.qualityReasons).toContain("mint-burn-ftq-valuation-incomplete");
    const unsc = await wh({ ...coins[2], netFlow24hUsd: null, valuation: pVal, coverage: cov(false) });
    expectReasons(unsc, ["mint-burn-ftq:flow-window-unavailable"]);
    expect(unsc.value).toMatchObject({ classificationSource: "unavailable", classificationReason: "flow-window-unavailable", flightToQuality: { active: false, safeNetUsd: 0, riskyNetUsd: 0 } });
    expect(regime({ ...calmBase(), stabilityIndex: psiFixture(88, "STEADY", 2, 1, 0), mintBurnFlows: unsc.value, degradedSources: unsc.degradedReasons })).not.toBe("CALM");
  });

  it.each([
    ["USG idle inventory burn", 3_860_000, 3_860_000, false], ["confirmed redemption", 40_710_000, 3_860_000, true],
    ["missing supply evidence", undefined, undefined, false], ["opposite supply move", 3_860_000, 40_710_000, false],
  ] as const)("admits pressure against independent history: %s", async (_l, bef, aft, adm) => {
    const ctx = ctxFor([]), end = ctx.todayTs + 8 * 3600;
    const baseCoins = gaugeCoins().map((c) => c.stablecoinId === "xaut-tether" ? { ...c, gaugeWeightUsd: 10e9 } : c);
    const usg = usgCoin(baseCoins[0]);
    const small = { ...usg, stablecoinId: "small", symbol: "SMALL", pressureShiftScore: 50, netFlow24hUsd: -10_000 };
    const db = mockD1([
      pressureGauge(end, [usg, ...baseCoins, small]),
      { match: supplyQuery, matchBinds: ["usg-tangent", ctx.todayTs - 86400, ctx.todayTs], rows: bef == null ? [] : [{ stablecoin_id: "usg-tangent", snapshot_date: ctx.todayTs - 86400, circulating_usd: bef }, { stablecoin_id: "usg-tangent", snapshot_date: ctx.todayTs, circulating_usd: aft }] },
    ]);
    const r = await colMb({ ...ctx, db }), syms = r.value!.topPressure.map((c) => c.symbol);
    expect(syms.includes("USG")).toBe(adm); expect(syms).toHaveLength(adm ? 3 : 2); expect(syms.includes("SMALL")).toBe(false); expectReasons(r);
    if (adm) expect(r.value!.topPressure.find((c) => c.symbol === "USG")?.gaugeWeightShare).toBeCloseTo(3.86e6 / 67.7e9);
    else {
      expect(r.qualityReasons).toContain(bef == null ? "mint-burn-pressure-supply-unavailable" : "mint-burn-pressure-supply-unconfirmed");
      const inp = { ...BASE, mintBurnFlows: r.value };
      expect(prompt(inp)).not.toContain("USG"); expect(buildCands(inp).some((c) => c.symbols.includes("USG"))).toBe(false);
    }
  });

  it("does not certify a partial-chain remainder as a complete 24h supply total", async () => {
    const ctx = ctxFor([]), baseCoins = gaugeCoins();
    const fdusd = { ...baseCoins[0], stablecoinId: "fdusd-first-digital", symbol: "FDUSD", pressureShiftScore: 100, netFlow24hUsd: 38_000_000, gaugeWeightUsd: 150_000_000 };
    const prov = (p: boolean) => js({ supplySource: "defillama", supplyObservedAt: ctx.todayTs - 2 * 86400, supplyChainGuard: p ? { reason: "supply-chain-dropout", status: "chains-unavailable", partialCoverage: true, quarantinedSince: ctx.todayTs - 9 * 86400, chains: [{ chainId: "sui", chainLabel: "Sui", listCurrentUsd: 0, baselineUsd: 20_000_000, baselineObservedAt: ctx.todayTs - 10 * 86400, baselineSource: "state", resolution: "unavailable" }] } : null });
    const col = (pp: boolean) => colMb({ ...ctx, db: mockD1([
      pressureGauge(ctx.todayTs, [fdusd, ...baseCoins]),
      { match: supplyQuery, rows: [{ stablecoin_id: "fdusd-first-digital", snapshot_date: ctx.todayTs - 86400, circulating_usd: 480_000_000, supply_provenance: prov(pp) }, { stablecoin_id: "fdusd-first-digital", snapshot_date: ctx.todayTs, circulating_usd: 500_000_000, supply_provenance: prov(false) }] },
    ]) });
    expect((await col(false)).value!.topPressure.map((c) => c.symbol)).toContain("FDUSD");
    const r = await col(true);
    expect(r.value!.topPressure.map((c) => c.symbol)).not.toContain("FDUSD"); expect(r.qualityReasons).toContain("mint-burn-pressure-supply-unavailable");
  });

  it.each(["the only chunk", "a later chunk", "none"])("discards partial supply confirmations when %s fails", async (failed) => {
    const ctx = ctxFor([]), baseCoins = gaugeCoins(), usg = usgCoin(baseCoins[0]), day = ctx.todayTs;
    const many = failed === "the only chunk" ? [] : Array.from({ length: 90 }, (_, i) => ({ ...usg, stablecoinId: `x${i}`, symbol: `X${i}` }));
    const rows = [[day - 86400, 40_710_000], [day, 3_860_000]].map(([snapshot_date, circulating_usd]) => ({ stablecoin_id: "usg-tangent", snapshot_date, circulating_usd }));
    const r = await colMb({ ...ctx, db: mockD1([
      gVal({ window: gaugeWindow(day), coins: [...baseCoins, usg, ...many] }),
      { match: `${supplyQuery} (?) AND`, rows: [], ...(failed !== "none" && { throwError: new Error("D1 unavailable") }) },
      { match: supplyQuery, rows, allowUnused: true },
    ]) });
    expect(r.value?.gaugeScore).toBe(G_SCORE); expect(r.value?.topPressure.map((c) => c.symbol)).toEqual(failed === "none" ? ["USG", "XAUT", "USDC"] : ["XAUT", "USDC"]);
    expect(r.degradedReasons.includes("mint-burn-pressure-supply-query")).toBe(failed !== "none"); expect(r.qualityReasons).toContain("mint-burn-pressure-supply-unavailable");
  });

  it.each([[3.86e6 / 67.7e9, false], [0.009999, false], [0.01, true], [undefined, false], [null, false]] as const)(
    "gates per-coin gauge facts and next triggers at scored weight share %s", (gws, mat) => {
      const inp: DigestInputData = { ...BASE, topDepegs: [], stabilityIndex: null, mintBurnFlows: { gaugeScore: -15.5, gaugeBand: "CAUTIOUS", flightToQuality: { active: false, safeNetUsd: 0, riskyNetUsd: 0 }, topPressure: [{ symbol: "USG", intensity: -100, net24hUsd: -100_000, gaugeWeightShare: gws }] } };
      const cands = buildCands(inp).filter((c) => c.kind === "mint-burn");
      expect(cands).toHaveLength(1); expect(cands[0].headlineFacts.some((f) => f.includes("Bank Run Gauge"))).toBe(mat);
      if (gws != null && !mat) expect(cands[0].headlineFacts.join(" ")).toContain("below 1% materiality floor");
      if (gws == null) expect(cands[0].headlineFacts.join(" ")).toContain("unavailable");
      expect(prompt(inp)).toContain(cands[0].headlineFacts.find((f) => f.includes("Scored gauge weight"))!);
      expect(buildTrig({ ...inp, editorialCandidates: cands }).some((t) => t.metric === "bank-run-gauge")).toBe(mat);
      expect(SYSTEM_PROMPT).toContain("never link its flow to aggregate gauge movement");
    },
  );

  it.each(["2026-03-06T11:59:59Z", "2026-03-06T12:00:01Z"])("persists the retained producer window rather than the collection hour at %s", async (at) => {
    vi.setSystemTime(new Date(at));
    const window = { start: 1_772_697_600, end: 1_772_784_000, semantics: "closed-utc-hours" }, pubAt = Math.floor(new Date("2026-03-06T08:05:00Z").getTime() / 1000), updAt = pubAt - 600;
    const sc = mkScen({ db: { prependTables: [gTbl({ ageSec: nowS() - pubAt, value: js(gPay({ window, updatedAt: updAt })) })] } });
    const { inputData } = await buildScenarioInput(sc), { sqlite } = nqFx.open(), genAt = nowS();
    await insertDigestRecord({ db: createSqliteD1(sqlite), generatedAt: genAt, inputData, digestText: "Retained source capture.", digestTitle: "Source capture", digestExtended: null, digestMeta: null });
    const cap = parseStoredDigestInput((sqlite.prepare("SELECT input_data FROM daily_digest WHERE generated_at = ?").get(genAt) as { input_data: string }).input_data)!;
    expect(cap.mintBurnFlows?.provenance).toEqual({ window, publishedAt: pubAt, updatedAt: updAt });
    expect(js(cap.mintBurnFlows?.provenance?.window)).toBe(js(window));
    expect(cap.dataQuality?.windows.mintBurnFlows).toEqual({ label: "24 closed UTC hours", start: window.start, end: window.end });
    expect(cap.dataQuality?.degradedSources).toContain("mint-burn-gauge-stale");
  });

  it.each([undefined, { start: "unreadable", end: 123, semantics: "closed-utc-hours" }])("leaves legacy or unreadable producer windows unavailable: %j", async (window) => {
    const sc = mkScen({ db: { prependTables: [gVal({ window })] } });
    const { inputData } = await buildScenarioInput(sc);
    expect(inputData.mintBurnFlows?.provenance).toMatchObject({ window: null, updatedAt: null });
    expect(inputData.dataQuality?.windows.mintBurnFlows).toEqual({ label: "unavailable", start: null, end: null });
    const p = prompt(inputData); expect(p).toContain("Mint/burn window: unavailable"); expect(p).not.toContain("1970-01-01");
  });

  it.each([
    ["no prior-week buckets", () => undefined, null, 0],
    ["every prior-week bucket zero-delta (measured flat)", (c: number) => c, 0, 2],
    ["partial prior-week coverage", (c: number, i: number) => (i === 0 ? c - 5_000_000 : undefined), 5_000_000, 1],
  ])("%s: seven-day change is null only when no comparison pair exists", async (_n, prior, exp, cov) => {
    const sc = mkScen(), src = sc.sourcePayload as unknown as { payload: { peggedAssets: Array<Row & { circulating: { peggedUSD: number } }> } };
    src.payload.peggedAssets = src.payload.peggedAssets.map((a, i) => { const p = prior(a.circulating.peggedUSD, i), { circulatingPrevWeek: _d, ...r } = a; return p === undefined ? r : { ...r, circulatingPrevWeek: { peggedUSD: p } }; });
    const { inputData } = await buildScenarioInput(sc);
    expect(inputData.mcap7dDelta).toBe(exp); expect(inputData.mcap7dDeltaCoverage?.coveredCoins).toBe(cov);
    const line = prompt(inputData).split("\n").find((l) => l.startsWith("7-day market cap change:"))!;
    if (exp === null) expect(line).toBe("7-day market cap change: unavailable (no-7d-comparison-pairs)");
    else expect(line).toContain(exp === 0 ? "+$0" : "+$5.00M");
  });

  it("returns no market input when the stablecoins cache is unavailable", async () => {
    vm(loadCache).mockResolvedValue({ kind: "error", reason: "missing-cache", updatedAt: null });
    expect(await buildIn(mkScen().db)).toEqual({ kind: "unavailable", stablecoinsCacheReason: "missing-cache" });
  });

  it.each([true, false])("handles carried supply coverage (outageFallback=%s)", async (outage) => {
    if (outage) expect((await buildScenarioInput(mkScen())).inputData.supplyCoverage).toMatchObject(coverage(2));
    const { inputData: d } = await buildScenarioInput(scenarioWithUsdtCarry(outage));
    if (outage) {
      expect(d).toMatchObject({ totalMcapUsd: 60_000_000, mcap7dDelta: -2_000_000, mcap7dDeltaCoverage: { coveredCoins: 1 }, biggestSupplyChange: { id: USDC_ID }, supplyCoverage: { complete: false, observedCount: 1, carriedCount: 1, carriedIds: [USDT_ID] } });
      expect(d.supplyChanges7d?.map((c) => c.stablecoinId)).toEqual([USDC_ID]);
      expect(d.dataQuality?.degradedSources).toContain("supply-current-unavailable");
      const p = prompt(d); expect(p).toContain("1 observed"); expect(p).toContain("1 carried");
    } else {
      expect(d.totalMcapUsd).toBe(160_000_000);
      expect(d.supplyCoverage).toMatchObject(coverage(2));
      expect(d.supplyCoverage?.carriedCount).toBeUndefined();
      expect(d.dataQuality?.degradedSources ?? []).not.toContain("supply-current-unavailable");
    }
  });

  it("pages a stale cache but keeps a partial core supply cohort as metadata", async () => {
    const sc = mkScen(), src = sc.sourcePayload as { updatedAt: number; payload: { peggedAssets: Array<Row> } };
    src.updatedAt = nowS() - 1_801;
    src.payload.peggedAssets = src.payload.peggedAssets.filter((a) => a.id === USDT_ID).map(({ circulatingPrevWeek: _d, ...a }) => a);
    const rec = (await buildScenarioInput(sc)).inputData.dataQuality?.degradedSources ?? [];
    expect(rec).toEqual(expect.arrayContaining([STALE_CACHE, "supply-current-unavailable", "supply-prev-week-baseline"]));
    const crit = REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES as readonly string[];
    expect(crit).toContain(STALE_CACHE); expect(crit).not.toContain("supply-current-unavailable"); expect(crit).not.toContain("supply-prev-week-baseline");
  });

  it("never restates flow claims that missing valuation could alter", async () => {
    const pMint = { window24h: partialMintWindow(), baseline: "complete", netFlow7d: "partial", netFlow30d: "partial", netFlow90d: "partial" };
    const base = gPay(), coins = base.coins as Row[];
    const r = await colMb(ctxFor([gVal({ coins: [coins[0], { ...coins[1], valuation: pMint }, coins[2], { ...coins[3], pressureShiftScore: null, valuation: { ...(coins[3].valuation as object), baseline: "partial" } }], chains: [{ chainId: "ethereum", netFlow24hUsd: 150_000_000, valuation: "partial" }, { chainId: "arbitrum", netFlow24hUsd: -3_000_000, valuation: "complete" }] })]));
    expect(r.value?.topPressure).toEqual([]); expect(r.value?.topChains).toEqual([{ chainId: "arbitrum", netUsd: -3e6 }]);
    const withWh = (g: Row) => colMb(ctxFor([gVal({ gauge: { ...(base.gauge as object), ...g } })]));
    const sm = await withWh({ partialValuationInputs: 3, partialValuationMcapUsd: 58e6, scoredMcapUsd: 300e9 });
    expect(sm.value).toMatchObject({ gaugeScore: G_SCORE, gaugeBand: "HEALTHY" }); expect(sm.dataNotes).toContainEqual(expect.stringContaining("mint-burn-gauge-valuation-partial-band-stable"));
    for (const wh of [await withWh({ partialValuationInputs: 1, partialValuationMcapUsd: 100e9, scoredMcapUsd: 100e9 }), await withWh({ partialValuationInputs: 1, scoredMcapUsd: undefined })]) {
      expect(wh.value).toBeUndefined(); expectReasons(wh); expect(wh.qualityReasons).toEqual(["mint-burn-gauge-valuation-partial"]);
    }
    for (const score of [-48, -19, -10, 20]) {
      const wh = await withWh({ score, partialValuationInputs: 1, partialValuationMcapUsd: 5, scoredMcapUsd: 100 });
      expect(wh.value).toBeUndefined(); expect(wh.qualityReasons).toEqual(["mint-burn-gauge-valuation-partial"]);
      const inp: DigestInputData = { ...BASE, topDepegs: [], dewsStress: undefined, mintBurnFlows: wh.value, degradedSources: [...wh.degradedReasons, ...(wh.qualityReasons ?? [])] };
      expect(regime(inp)).toBe("WATCHFUL"); expect(riskTape(inp).some((i) => i.id === "risk-tape:gauge")).toBe(false);
    }
    expect((await withWh({ score: -60, partialValuationInputs: 1, partialValuationMcapUsd: 1, scoredMcapUsd: 100 })).value?.gaugeScore).toBe(-60);
    const leg = await colMb(ctxFor([gVal({ gauge: { score: G_SCORE, band: "HEALTHY", flightToQuality: false, flightIntensity: 0 }, coins: coins.map(({ valuation: _v, ...c }) => c), chains: [{ chainId: "ethereum", netFlow24hUsd: 150_000_000 }] })]));
    expect(leg.value).toBeUndefined(); expectReason(leg, "mint-burn-gauge-malformed");
  });

  const activeRows = {
    usdc: activeRow(USDC_ID, "USDC", -100),
    usdt: { ...activeRow(USDT_ID, "USDT", -500), peak_price: 0.95, peg_reference: 1 },
  };
  const track = (ctx: CollectorContext, a: ReturnType<typeof makeAsset>, mcap = 40e6) => { (ctx.trackedStablecoinIds as Set<string>).add(a.id); ctx.stablecoinAssetById.set(a.id, a); ctx.mcapById.set(a.id, mcap); };

  it.each([
    ["sorts and suppresses", [{ ...activeRows.usdc }, activeRow("dai-makerdao", "DAI", 500, "above")], { first: "USDC", suppressed: true }],
    ["keeps critical", [activeRows.usdt, { ...activeRows.usdc, peak_deviation_bps: -5200 }, { ...activeRows.usdc, stablecoin_id: "dai-makerdao", symbol: "DAI2", peak_deviation_bps: 150 }, activeRow("dai-makerdao", "DAI", 500, "above")], { count: 4, unsuppressed: true }],
    ["uses peak", [activeRows.usdc], { bps: -100 }],
    ["filters frozen", [{ ...activeRows.usdc, stablecoin_id: "usr-resolv", symbol: "USR", peak_deviation_bps: -9025 }, activeRows.usdc], { count: 1 }],
    ["uses stale peak", [{ ...activeRows.usdc, peak_deviation_bps: -3000, peak_price: 0.7, peg_reference: 1 }], { bps: -3000, basis: "peak-fallback" }],
  ] as const)("%s", async (_l, rows, exp) => {
    const ctx = depegCtx(rows.map((r) => ({ ...r, started_at: nowS() - 3600 })));
    if ("basis" in exp) ctx.stablecoinsCacheIsFresh = false;
    if ("unsuppressed" in exp && exp.unsuppressed) ctx.stablecoinAssetById.set(USDC_ID, { ...ctx.stablecoinAssetById.get(USDC_ID)!, price: 0.48 });
    const r = await colDepegs(ctx);
    if ("first" in exp) expect(r.value.topDepegs[0].symbol).toBe(exp.first);
    if ("suppressed" in exp && exp.suppressed) expect(r.value.topDepegs[1].suppressReason).toContain("sub-$20M");
    if ("count" in exp) expect(r.value.topDepegs).toHaveLength(exp.count);
    if ("unsuppressed" in exp && exp.unsuppressed) expect(r.value.topDepegs[0].suppressReason).toBeUndefined();
    if ("bps" in exp) expect(r.value.topDepegs[0].bps).toBe(exp.bps);
    if ("basis" in exp) expect(r.value.topDepegs[0].severityBasis).toBe(exp.basis);
  });

  it("tracks a monitored variant without putting it in core aggregates", async () => {
    const ctx = depegCtx([activeRow("susds-sky", "sUSDS", -125)]), v = usdAsset("susds-sky", "sUSDS", 1e9);
    ctx.trackedStablecoinAssets.push(v); track(ctx, v, 1e9);
    const r = await colDepegs(ctx); expect(ctx.coreAggregateStablecoinIds.has(v.id)).toBe(false);
    expect(r.value.topDepegs[0]).toMatchObject({ stablecoinId: "susds-sky", symbol: "sUSDS" });
  });

  it.each(["unknown", "publish-clock"] as const)("keeps the stored USD peak for an %s quote", async (mode) => {
    const ctx = depegCtx([activeRows.usdc]), a = ctx.stablecoinAssetById.get(USDC_ID)!;
    a.priceObservedAtMode = mode === "unknown" ? "unknown" : "upstream"; a.priceUpdatedAt = ctx.nowSec;
    if (mode === "publish-clock") a.priceObservedAt = null;
    const { value } = await colDepegs(ctx);
    expect(value.topDepegs[0]).toMatchObject({ severityBasis: "peak-fallback", peakBps: activeRows.usdc.peak_deviation_bps });
    expect(value.topDepegs[0]).not.toHaveProperty("priceObservedAt");
  });

  it("ranks a fresh fixed-USD composite on its current deviation", async () => {
    const ctx = depegCtx([activeRows.usdt]), qAt = ctx.nowSec - 45, a = ctx.stablecoinAssetById.get(USDT_ID)!;
    Object.assign(a, { price: 0.98, priceSource: "kraken+pyth+redstone", priceConfidence: "high", priceSelectedSource: "pyth", priceObservedAtMode: "local_fetch", priceObservedAt: qAt });
    expect((await colDepegs(ctx)).value.topDepegs[0]).toMatchObject({ severityBasis: "current", currentBps: -200, peakBps: -500, priceObservedAt: qAt });
    a.priceObservedAt = ctx.nowSec - 3600; expect((await colDepegs(ctx)).value.topDepegs[0].severityBasis).toBe("peak-fallback");
    a.priceObservedAt = qAt; setPeg(ctx, a.id, pegObs(1, { admittedDeviationBps: null }));
    expect((await colDepegs(ctx)).value.topDepegs[0].severityBasis).toBe("peak-fallback");
  });

  const schedObs = (v: number, bps: number | null, obsAt: number, kind: "fx" | "fallback" = "fallback", decAt = obsAt) => {
    const refAt = bps == null ? obsAt - 43 * 3_600 : obsAt;
    const clocks = { kind, source: kind === "fx" ? "openExchangeRates" : "gold-api.com", cadence: "intraday", referenceObservedAtSec: refAt, quoteObservedAtSec: obsAt, decisionAtSec: decAt, budgetSec: 21_600, sessionOpenedAtSec: bps == null ? null : obsAt - 3_600, generation: "digest-fixture", policyVersion: 1 } as const;
    return pegObs(v, { pegReference: { valueUsd: v, source: kind, contributorCount: 1, asOf: refAt }, admittedDeviationBps: bps, referenceAdmission: bps == null ? { ...clocks, status: "held-closed-session", reason: "reference-market-closed" } : { ...clocks, status: "admitted", reason: "live-reference" } });
  };

  function metalDepeg(
    id: string, symbol: string, pegType: "peggedGOLD" | "peggedSILVER",
    now: number, ageDays: number, peakBps: number, latchedReference: number, price: number, priceObservedAt = now,
  ) {
    const ctx = depegCtx([{
      stablecoin_id: id, symbol, peg_type: pegType, source: "live",
      direction: peakBps > 0 ? "above" : "below", peak_deviation_bps: peakBps,
      started_at: now - ageDays * 86_400, peg_reference: latchedReference,
    }]);
    return { ctx, a: makeAsset({ id, symbol, pegType, price, priceObservedAt }) };
  }

  it("measures a USD-quoted gold event against the current reference, not the latched one", async () => {
    const now = nowS(), { ctx, a } = metalDepeg("xaum-matrixdock", "XAUM", "peggedGOLD", now, 10, 1660, 4051, 3902);
    track(ctx, a); setPeg(ctx, a.id, schedObs(3902, 0, now));
    const r = await colDepegs(ctx);
    expect(r.value.topDepegs[0]).toMatchObject({ severityBasis: "current", currentBps: 0, pegReference: 3902, currentPriceUsd: 3902, bps: 1660 });
    expect(r.value.lifecycleFlags).toEqual([]);
  });

  it("flags a month-old premium against the current reference as chronic-shallow", async () => {
    const now = nowS(), { ctx, a } = metalDepeg("xagm-matrixdock", "XAGM", "peggedSILVER", now, 41, 2043, 38.22, 30.411);
    track(ctx, a, 100e6); setPeg(ctx, a.id, schedObs(30, 137, now));
    const r = await colDepegs(ctx);
    expect(r.value.topDepegs[0]).toMatchObject({ currentBps: 137, severityBasis: "current", pegReference: 30, pegReferenceBasis: "current", currentPriceUsd: 30.411 });
    expect(r.value.lifecycleFlags).toEqual([expect.objectContaining({ stablecoinId: "xagm-matrixdock", kind: "chronic-shallow", currentBps: 137, ageDays: 41 })]);
  });

  it.each(["missing", "withheld"] as const)("never falls back to the latched reference when the current reference is %s", async (state) => {
    const now = nowS(), { ctx, a } = metalDepeg("xaum-matrixdock", "XAUM", "peggedGOLD", now, 41, -5000, 5000, 1000);
    track(ctx, a); ctx.currentPegObservationById = state === "withheld" ? new Map([[a.id, pegObs(null, { pegReferenceUnavailable: true })]]) : new Map();
    const r = await colDepegs(ctx), top = r.value.topDepegs[0];
    expect(top).toMatchObject({ severityBasis: "peak-fallback", bps: -5000 });
    expect([top.currentBps, top.pegReference, top.currentPriceUsd, top.priceObservedAt]).toEqual([undefined, undefined, undefined, undefined]);
    expect(r.qualityReasons).toEqual([NO_REFERENCE]); expect(r.value.lifecycleFlags).toEqual([]);
    const p = prompt({ ...BASE, topDepegs: r.value.topDepegs }); expect(p).toContain("(stored peak; live price unavailable)"); expect(p).not.toContain("current $");
  });

  it("holds a weekend metal deviation instead of ranking it as current", async () => {
    const now = Date.parse("2026-11-13T22:01:00Z") / 1_000, qAt = now - 120;
    const { ctx, a } = metalDepeg("paxg-paxos", "PAXG", "peggedGOLD", now, 10, -600, 4000, 3900, qAt);
    ctx.nowSec = now;
    Object.assign(a, { currentPeg: schedObs(4000, -250, qAt) });
    track(ctx, a); setPeg(ctx, a.id, schedObs(4000, null, qAt, "fallback", now));
    const { value, qualityReasons } = await colDepegs(ctx);
    expect(value.topDepegs[0]).toMatchObject({ severityBasis: "peak-fallback", bps: -600 }); expect(value.topDepegs[0].currentBps).toBeUndefined();
    expect(qualityReasons).toEqual(["active-depeg-reference-market-closed"]);
  });

  it.each([["upstream", "pyth", 1_800, "current"], ["upstream", "pyth", 1_801, "peak-fallback"], ["legacy", "pyth", 60, "current"], ["legacy", "binance", 60, "peak-fallback"]] as const)("reads %s USD quote from %s at %is", async (clock, src, age, basis) => {
    const ctx = depegCtx([{ ...activeRows.usdc, peak_deviation_bps: -1000, peg_reference: 1 }]), a = ctx.stablecoinAssetById.get(USDC_ID)!;
    a.price = 0.98; a.priceSource = src; a.priceUpdatedAt = ctx.nowSec - age;
    if (clock === "legacy") { const l: Partial<typeof a> = a; delete l.priceObservedAt; delete l.priceObservedAtMode; } else a.priceObservedAt = a.priceUpdatedAt;
    const { value } = await colDepegs(ctx), top = value.topDepegs[0];
    expect(top).toMatchObject({ severityBasis: basis, peakBps: -1000 });
    expect([top.currentBps, top.priceObservedAt]).toEqual(basis === "current" ? [-200, a.priceUpdatedAt] : [undefined, undefined]);
  });

  it("keeps a native-quote event on the event-native reference", async () => {
    const now = nowS(), ctx = depegCtx([{ stablecoin_id: "eurc-circle", symbol: "EURC", peg_type: "peggedEUR", source: "live", quote_mode: "native-peg", direction: "below", peak_deviation_bps: -800, started_at: now - 3 * 86_400, peg_reference: 1, current_native_quote: js(eurcQuote(0.92, now - 60)) }]);
    ctx.trackedStablecoinIds = new Set([...ctx.trackedStablecoinIds, "eurc-circle"]); ctx.mcapById.set("eurc-circle", 250e6);
    setPeg(ctx, "eurc-circle", pegObs(1.1));
    expect((await colDepegs(ctx)).value.topDepegs[0]).toMatchObject({ quoteMode: "native-peg", currentBps: -800, pegReference: 1, severityBasis: "current" });
  });

  it.each([
    ["persisted native", "live", "native-peg", "fresh", false, 1], ["inferred live native", "live", null, "fresh", false, 1],
    ["historical native provenance", "backfill", "native-peg", "fresh", false, 1], ["native start observation", "live", "native-peg", "missing", true, 1],
    ["missing native", "live", "native-peg", "missing", false, 1], ["expired native", "live", "native-peg", "expired", false, 1],
    ["future native", "live", "native-peg", "future", false, 1], ["malformed native", "live", "native-peg", "malformed", false, 1],
    ["legacy USD reference", "backfill", null, "fresh", false, 1.1], ["explicit USD provenance", "live", "usd", "fresh", false, 1],
  ] as const)("keeps %s event facts and clocks in their quote domain", async (_l, src, qm, qs, rec, pegRef) => {
    const { db, sqlite } = nqFx.open(), now = nowS(), st = now - (rec ? 60 : 86400);
    sqlite.prepare("INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peak_price, peg_reference, source) VALUES (101, 'eurc-circle', 'EURC', 'peggedEUR', 'below', -500, ?, 0.98, 0.95, ?, ?)").run(st, pegRef, src);
    if (qm != null) sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, created_at, updated_at) VALUES (101, ?, ?, ?, ?)").run(src, qm, now, now);
    const qAt = qs === "expired" ? now - NATIVE_MAX : qs === "future" ? now + 60 : now - 30;
    if (qs !== "missing") sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(`${NATIVE_PFX}101`, qs === "malformed" ? "{invalid" : js(eurcQuote(0.98, qAt)), qAt);
    const ctx = mkCtx(db), a = makeAsset({ id: "eurc-circle", symbol: "EURC", pegType: "peggedEUR", price: 1.1, priceObservedAt: now }), nat = qm === "native-peg" || (qm == null && src === "live");
    track(ctx, a, 100e6);
    setPeg(ctx, a.id, nat ? pegObs(null) : schedObs(pegRef, pegRef === 1 ? 1000 : 0, now, "fx"));
    const r = await colDepegs(ctx), fact = r.value.topDepegs[0];
    expectReasons(r); expect(r.value.activeDepegCount).toBe(1);
    if (!nat) { expect(fact).toMatchObject({ quoteMode: "usd", currentPriceUsd: 1.1, currentBps: pegRef === 1 ? 1000 : 0, priceObservedAt: now, severityBasis: "current" }); expect(fact.currentPriceNative).toBeUndefined(); }
    else {
      expect(fact).toMatchObject({ quoteMode: "native-peg", peakPriceNative: 0.95 }); expect([fact.currentPriceUsd, fact.peakPriceUsd]).toEqual([undefined, undefined]);
      if (qs === "fresh" || rec) expect(fact).toMatchObject({ currentPriceNative: 0.98, currentBps: -200, priceObservedAt: rec ? st : qAt, severityBasis: "current" });
      else { expect(fact).toMatchObject({ bps: -500, severityBasis: "peak-fallback" }); expect([fact.currentBps, fact.currentPriceNative, fact.priceObservedAt]).toEqual([undefined, undefined, undefined]); }
    }
  });

  function supplyHistory(
    points: readonly (readonly [daysAgo: number, usd: number, observationOffset?: number])[],
    source = "defillama",
  ) {
    const ctx = ctxFor([]);
    const rows = points.map(([daysAgo, usd, offset]) => {
      const snapshot_date = ctx.todayTs - daysAgo * 86_400;
      const observedAt = offset == null ? null : snapshot_date + offset;
      return {
        stablecoin_id: USDT_ID, snapshot_date, circulating_usd: usd,
        circulating_native: observedAt == null ? null : usd,
        valuation_price_usd: observedAt == null ? null : 1,
        valuation_observed_at_sec: observedAt,
        supply_provenance: observedAt == null ? null : js({ supplySource: source, supplyObservedAt: observedAt, supplyChainGuard: null }),
      };
    });
    ctx.db = mockD1([{ match: supplyQuery, rows }]);
    return { ctx, rows, today: ctx.todayTs };
  }

  function setUsdtSupply(ctx: CollectorContext, current: number, weekAgo: number) {
    ctx.coreAggregateStablecoinAssets = [makeAsset({ id: USDT_ID, symbol: "USDT",
      circulating: { peggedUSD: current }, circulatingPrevWeek: { peggedUSD: weekAgo } })];
  }

  it("uses the legacy weekly bucket and daily USD snapshots until native evidence exists", async () => {
    const { ctx } = supplyHistory([[0, 101.4e9], [1, 101.35e9], [7, 100e9]]);
    const r = await colMovers(ctx);
    expectReasons(r);
    expect(r.value.biggestSupplyChange).toMatchObject({ symbol: "USDT", changeUsd: 5e9 });
    expect(r.value.biggestSupplyChange?.quantityEvidence).toBeUndefined();
    expect(r.value.supplyVelocity).toEqual([{ stablecoinId: USDT_ID, coin: "USDT", change1d: 50e6, change7d: 1.4e9, signal: "decelerating" }]);
    const { ctx: empty } = supplyHistory([]);
    empty.coreAggregateStablecoinAssets = empty.coreAggregateStablecoinAssets.map((asset) => ({ ...asset, circulatingPrevWeek: {} }));
    expect((await colMovers(empty)).degradedReasons).toEqual(["supply-movers-unavailable"]);
  });

  it("withholds supply movers and velocity when today's native quantity is explicitly unavailable", async () => {
    const { ctx, rows, today } = supplyHistory([[0, 110e6], [1, 101e6, 0], [7, 100e6, 0]]);
    rows[0].supply_provenance = js({ supplySource: "defillama", supplyObservedAt: today, supplyChainGuard: null,
      nativeQuantityUnavailable: true, marketQuote: { price: 1.1, observedAt: today } });
    setUsdtSupply(ctx, 110e6, 100e6);
    const r = await colMovers(ctx);
    expect(r.value).toStrictEqual({ biggestSupplyChange: null, supplyChanges7d: [] });
    expectReasons(r, ["supply-movers-unavailable"]);
  });

  it.each([
    { clock: "after the digest hour", offsets: [60, 20 * 3600, 14 * 3600], source: "defillama" },
    { clock: "before midnight", offsets: [-15, 10, 10], source: "coingecko-fallback" },
  ])("uses paired valuation and complete UTC checkpoints recorded $clock", async ({ offsets: [current, day, week], source }) => {
    const { ctx, rows, today } = supplyHistory([[0, 110e9, current], [1, 101e9, day], [7, 100e9, week]], source);
    ctx.nowSec = today + 8 * 3600 + 5 * 60;
    setUsdtSupply(ctx, 110e9, 100e9);
    const result = await colMovers(ctx);
    expectReasons(result);
    expect(result.value.biggestSupplyChange).toMatchObject({
      id: USDT_ID, changeUsd: 10e9, quantityEvidence: {
        valuationObservedAt: today + current, weekAgo: { observedAt: rows[2].snapshot_date + week },
      },
    });
    expect(result.value.supplyVelocity).toMatchObject([{ change1d: 9e9, change7d: 10e9, signal: "accelerating" }]);

    const savedWeek = rows[2].supply_provenance;
    rows[2].supply_provenance = js({ supplySource: source, supplyObservedAt: rows[2].snapshot_date + 86_400 });
    expect((await colMovers(ctx)).degradedReasons).toEqual(["supply-movers-unavailable"]);
    rows[2].supply_provenance = savedWeek;
    rows[0].valuation_observed_at_sec = today - 3600;
    expect((await colMovers(ctx)).value.biggestSupplyChange).toBeNull();
  });

  it.each([true, false])("withholds inverted or overlapping velocity with today's native count present: %s", async (hasNativeCount) => {
    const { ctx, rows } = supplyHistory([[0, 101e9, -600], [1, 110e9, 86_400 - 60], [7, 100e9, 0]]);
    if (!hasNativeCount) rows[0].circulating_native = null;
    setUsdtSupply(ctx, 101e9, 100e9);

    const result = await colMovers(ctx);
    expectReasons(result);
    expect(result.value.supplyChanges7d).toMatchObject([{ change7d: 1e9 }]);
    expect(result.value.supplyChanges7d?.[0].quantityEvidence?.basis).toBe(hasNativeCount ? "native-quantity" : undefined);
    expect(result.value.supplyVelocity).toBeUndefined();

    rows[1].supply_provenance = rows[0].supply_provenance;
    expect((await colMovers(ctx)).value.supplyVelocity).toBeUndefined();
    if (!hasNativeCount) rows[2].circulating_native = null;
    rows[2].supply_provenance = rows[0].supply_provenance;
    expect((await colMovers(ctx)).value.supplyChanges7d).toEqual([]);
  });

  function failedQuery(match: string, message: string) {
    return ctxFor([{ match, rows: [], throwError: new Error(message) }]);
  }

  it("covers velocity and silent collector failures", async () => {
    const { ctx } = supplyHistory([[0, 101.4e9, 0], [1, 101.35e9, 0], [7, 100e9, 0]]);
    expect((await colMovers(ctx)).value.supplyVelocity).toMatchObject([{ coin: "USDT", signal: "decelerating", quantityEvidence: { basis: "native-quantity" } }]);
    expectReason(await colResDepegs(failedQuery("depeg_events", "boom")), "resolved-depegs-query");
    expectReason(await colLiq(failedQuery("dex_liquidity", "boom")), "liquidity-shifts-query");
  });

  it("collects PSI contributors across empty, stale, malformed, and query-failure boundaries", async () => {
    const q = "SELECT input_snapshot, stored_at FROM stability_index_samples", contribs = [{ id: USDT_ID, symbol: "USDT", bps: 10, mcapUsd: 100e9, ageDays: 1, factor: 1.5 }, { id: USDC_ID, symbol: "USDC", bps: 20, mcapUsd: 50e9, ageDays: 2, factor: 1.2 }, { id: "frax-finance", symbol: "FRAX", bps: 30, mcapUsd: 1e9, ageDays: 3, factor: 2 }];
    const collect = (row: Row | null) => colPsi(ctxFor([first(q, row)]));
    const sample = (age: number, contributors = contribs) => ({
      stored_at: nowS() - age, input_snapshot: js({ contributors }),
    });
    const good = await collect(sample(600));
    expect(good.value).toHaveLength(3);
    expect(good.value![0].symbol).toBe("USDT");
    for (const row of [null, sample(600, [])]) expect((await collect(row)).value).toBeUndefined();
    expectReason(await collect(sample(3 * 3600)), "psi-contributors-stale");
    expectReason(await colPsi(failedQuery(q, "down")), "psi-contributors-query");
  });

  it("ranks finite signed PSI contributors by absolute impact without a 10000-bps ceiling", async () => {
    const contribs = [{ symbol: "NEG", bps: -200, mcapUsd: 100e9, factor: 1 }, { symbol: "ABOVE", bps: 15000, mcapUsd: 1e9, factor: 1 }, { symbol: "POS", bps: 100, mcapUsd: 20e9, factor: 1 }, { symbol: "SMALL", bps: -20, mcapUsd: 1e9, factor: 1 }, ...[{ bps: "nonfinite" }, { bps: null }, { bps: "200" }, { mcapUsd: "nonfinite" }, { factor: "nonfinite" }, { factor: -1 }, { mcapUsd: 0 }].map((inv) => ({ symbol: "INVALID", bps: 50000, mcapUsd: 100e9, factor: 1, ...inv }))];
    const r = await colPsi(ctxFor([{ match: "SELECT input_snapshot, stored_at FROM stability_index_samples", rows: [], first: { stored_at: nowS() - 600, input_snapshot: js({ contributors: contribs }).replaceAll('"nonfinite"', "1e999") } }]));
    expectReasons(r);
    expect(r.value).toEqual([{ symbol: "NEG", bps: -200, mcapUsd: 100e9, marketImpact: 20000 }, { symbol: "ABOVE", bps: 15000, mcapUsd: 1e9, marketImpact: 15000 }, { symbol: "POS", bps: 100, mcapUsd: 20e9, marketImpact: 2000 }]);
  });

  function yieldRow(stablecoin_id: string, symbol: string, warnings: string[]) {
    return { stablecoin_id, symbol, source_key: "pool", current_apy: 10, apy_7d: 5, apy_30d: 4, warning_signals: js(warnings) };
  }

  function yieldContext(rows: Row[]) {
    return ctxFor([{ match: "FROM yield_data", rows }]);
  }

  it("filters yield anomalies and caps the result", async () => {
    const rows = ["USDT", "USDC", "DAI"].map((s, i) => ({ stablecoin_id: s === "USDT" ? USDT_ID : s === "USDC" ? USDC_ID : "dai-makerdao", symbol: s, source_key: "pool", current_apy: 8 + i, apy_7d: 4, apy_30d: 3, warning_signals: js(i === 2 ? [] : ["spike"]) }));
    expect((await colYield(yieldContext(rows))).value?.map(({ symbol }) => symbol)).toEqual(["USDT", "USDC"]);
    const ctx = yieldContext(Array.from({ length: 8 }, (_, i) => yieldRow(`coin-${i}`, `C${i}`, ["spike"])));
    for (let i = 0; i < 8; i++) ctx.mcapById.set(`coin-${i}`, 20e9);
    expect((await colYield(ctx)).value).toHaveLength(5);
    expect((await colYield(yieldContext([{ ...rows[0], warning_signals: "[]" }]))).value).toBeUndefined();
  });

  it("measures the cooling baseline from the 7-day samples when the published 7d figure is a return", async () => {
    const row = { ...yieldRow("coin-0", "C0", ["yield-spike"]), current_apy: 39.87, apy_7d: 39.87, source_key: "onchain:coin-0", data_source: "onchain", exchange_rate: 1.2, apy_reward: null };
    for (const [samples, average, reasons] of [[[{ stablecoin_id: "coin-0", average: 20.004 }], 20, []], [[], null, []], [null, null, ["yield-average-query"]]] as const) {
      const ctx = ctxFor([{ match: "FROM yield_data", rows: [row] }, { match: "yield-7d-average", rows: [...samples ?? []], ...(samples ? {} : { throwError: new Error("down") }) }]);
      ctx.mcapById.set("coin-0", 20e9);
      const result = await colYield(ctx);
      expect(result.value?.[0]).toMatchObject({ apy7d: 39.87, apy7dAverage: average }); expectReasons(result, reasons);
    }
  });

  it("drops operational advisories before the yield anomaly top-N cut", async () => {
    const aged = Array.from({ length: 6 }, (_, i) => yieldRow(`aged-${i}`, `A${i}`, ["aging", "data-stale"]));
    const real = yieldRow("real-0", "REAL", ["aging", "yield-spike"]);
    const ctx = yieldContext([...aged, real]);
    for (const r of [...aged, real]) ctx.mcapById.set(r.stablecoin_id, r === real ? 1e9 : 90e9);
    const res = (await colYield(ctx)).value;
    expect(res?.map(({ symbol }) => symbol)).toEqual(["REAL"]); expect(res?.[0].warnings).toEqual(["yield-spike"]);
  });

  const liqPair = (c: number, p: number, ct = 500e6, pt = 480e6, ex = {}) => [
    { ...liquidityRow(USDT_ID, c, ct, 1_772_755_200), ...ex }, liquidityRow(USDT_ID, p, pt, 1_772_668_800),
  ];

  it("skips malformed newest coverage before choosing the digest pair", async () => {
    const pair = liqPair(85, 75), r = await colLiq(ctxFor([{ match: LIQ_QUERY, rows: [{ ...pair[0], snapshot_date: pair[0].snapshot_date + 1, coverage_confidence: 1.1 }, ...pair] }]));
    expect(r.value).toHaveLength(1); expectReason(r, "liquidity-invalid-coverage-evidence");
  });

  it.each([
    ["material", liqPair(85, 75), 0.0417, []], ["threshold", liqPair(80, 78), undefined, []], ["collapse", liqPair(75, 85, 13.72e6, 152e6), -0.9097, []],
    ["methodology", liqPair(71, 85, 480e6, 500e6, { methodology_version: "6.0" }).map((r, i) => i ? { ...r, methodology_version: "5.91" } : r), undefined, ["liquidity-shift-methodology-basis-change"]],
    ["fallback", liqPair(75, 85, 400e6, 500e6, { coverage_class: "fallback", coverage_confidence: 0.5 }), undefined, ["liquidity-shift-non-trendworthy-coverage"]],
  ] as const)("handles %s liquidity pair", async (_l, rows, ch, wh) => {
    const r = await colLiq(ctxFor([{ match: LIQ_QUERY, rows }]));
    if (ch == null) expect(r.value).toBeUndefined(); else expect(r.value?.[0].tvlChangePct).toBeCloseTo(ch, 4);
    expectReasons(r); expect(r.qualityReasons ?? []).toEqual(wh);
  });

  it("withholds monetary candidates for absent supply without erasing observed incident counts", async () => {
    const aCtx = depegCtx([activeRows.usdc]); aCtx.mcapById.delete(USDC_ID);
    const act = await colDepegs(aCtx); expect(act.value).toMatchObject({ activeDepegCount: 1, topDepegs: [] }); expect(act.qualityReasons).toContain("active-depeg-supply-unavailable");
    const rCtx = ctxFor([{ match: "FROM depeg_events", rows: [{ ...activeRows.usdc, ended_at: aCtx.nowSec, close_reason: "recovered-primary", recovery_price: 1 }] }]); rCtx.mcapById.delete(USDC_ID);
    const rec = await colResDepegs(rCtx); expect(rec.value).toMatchObject({ resolvedDepegCount: 1, resolvedDepegs: undefined }); expect(rec.qualityReasons).toContain("resolved-depeg-supply-unavailable");
    const lCtx = ctxFor([{ match: LIQ_QUERY, rows: liqPair(85, 75) }]); lCtx.mcapById.delete(USDT_ID);
    const liq = await colLiq(lCtx); expect(liq.value).toBeUndefined(); expect(liq.qualityReasons).toContain("liquidity-shift-supply-unavailable");
  });
});

describe("history and DEWS collectors", () => {
  it("builds cross-day trajectories and covers null and insufficient history", async () => {
    vi.setSystemTime(1794614400 * 1000);
    const now = nowS();
    const col = (rows: ReturnType<typeof mkRow>[]) => colTrends(ctxFor([{ match: "FROM daily_digest", rows: rows.map((r) => ({ ...r, input_data: r.input_data.replace("{", '{"supplyCoverage":{"complete":true},') })) }]));
    const rows = (n: number, g: number, off = 0) => Array.from({ length: n }, (_, i) => mkRow(now, i + off, 92 - i, i < 2 ? "BEDROCK" : "STEADY", (200 - i) * 1e9, i < g ? -5 + i * 2 : undefined));
    const full = await col(rows(5, 3)), pt = full.value?.psiTrajectory ?? [];
    expect(pt[0]).toMatchObject({ score: 88 }); expect(pt[pt.length - 1]).toMatchObject({ score: 92 });
    expect(full.value?.gaugeTrajectory).toEqual(expect.any(Array)); expect(full.value?.mcapTrajectory).toHaveLength(1);
    expect((await col(rows(4, 1))).value?.gaugeTrajectory).toBeNull();
    expect((await col(rows(2, 0, 1))).value).toBeUndefined();

    // A same-day pre-deploy v1 digest (generated_at >= cutoverSec) must not leak into v2 mcapTrajectory via fallback.
    const postCutover = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC + 86400 + 8 * 3600;
    vi.setSystemTime(postCutover * 1000);
    const taggedV1Rows = [
      { ...mkRow(postCutover, 1, 91, "BEDROCK", 299e9), generated_at: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC + 8 * 3600 },
      mkRow(postCutover, 2, 91, "BEDROCK", 298e9),
      mkRow(postCutover, 3, 90, "BEDROCK", 297e9),
    ].map((r) => ({ ...r, input_data: r.input_data.replace("{", '{"aggregateUniverse":"core-stablecoins-v1","supplyCoverage":{"complete":true},') }));
    expect((await colTrends(ctxFor([{ match: "FROM daily_digest", rows: taggedV1Rows }]))).value?.mcapTrajectory).toEqual([]);
  });

  it("collects comparable historical PSI and supply records", async () => {
    const today = 1795996800, day = 86400, { db, sqlite } = nqFx.open();
    for (let i = 0; i < 31; i++) sqlite.prepare("INSERT INTO stability_index (computed_at, score, band, components, input_snapshot) VALUES (?, 91.2, ?, '{}', '{}')").run(today - i * day, i < 3 ? "BEDROCK" : "STEADY");
    for (const [d, c] of [[today - 30 * day, 2699e6], [today - day, 2269e6]]) sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, input_data) VALUES (?, '', ?)").run(d, js({ aggregateUniverse: "core-stablecoins-v2", supplyCoverage: { complete: true }, totalMcapUsd: c, ...(c > 2500e6 ? { stabilityIndex: { score: 89, band: "STEADY" } } : {}) }));
    for (const [d, c] of [[1794009600, 697750000], [1794528000, 268e6], [1794614400, 268217409], [1794700800, 268217409], [1795305600, 269217409], [today - day, 269217409]]) sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd) VALUES ('gho-aave', ?, ?)").run(d, c);
    const ctx = { ...mkCtx(db), todayTs: today, nowSec: today + 8 * 3600 };
    expect((await colHist(ctx, 91.2, "BEDROCK", today, { id: "gho-aave", symbol: "GHO", name: "GHO", changeUsd: 1e6, currentMcap: 269217409 })).value).toMatchObject({ psiBandStreak: 3, psiPrecedent: { lastSeenDaysAgo: 30 }, supplyMoverContext: { allTimeHighMcap: 269217409, largestWeeklyChange: 1e6 } });
    expect((await colAth(ctx)).value?.value).toBe(2269e6);
  });

  it.each([
    { name: "missing yesterday", days: [0, 2], ch: false, off: 0, exp: 1 },
    { name: "changed yesterday band", days: [0, 1, 2], ch: true, off: 0, exp: 1 },
    { name: "uninterrupted days", days: [0, 1, 2], ch: false, off: 0, exp: 3 },
    { name: "daily fallback observation", days: [0, 1, 2], ch: false, off: 1, exp: 3 },
  ])("uses canonical calendar PSI streaks for $name", async ({ days, ch, off, exp }) => {
    const today = 1_772_755_200, compAt = today - off * 86_400 + (off === 0 ? 8 * 3600 : 0), obsDay = today - off * 86_400;
    const hist = days.map((da) => ({ date: obsDay - da * 86_400, score: 91.2, band: ch && da === 1 ? "STEADY" : "BEDROCK" }));
    const ctx = ctxFor([first("SELECT COUNT(*) as cnt FROM stability_index", { cnt: 90 }), first("SELECT MIN(generated_at) as oldest FROM daily_digest", null), first("FROM daily_digest\n           WHERE json_extract(input_data", null), { match: "ORDER BY computed_at DESC LIMIT 90", rows: hist }]);
    ctx.todayTs = today;
    const r = await colHist(ctx, 91.2, "BEDROCK", compAt, null);
    expectReasons(r); expect(r.value?.psiBandStreak).toBe(exp); expect(r.value?.psiBandStreak).toBe(getPsiBandStreak(hist, compAt, "BEDROCK"));
  });

  function alertRow(stablecoin_id: string, computed_at: number, signals_json = "{}") {
    return { stablecoin_id, score: 65, band: "ALERT", signals_json, computed_at };
  }

  function dewsContext(rows: ReturnType<typeof alertRow>[], history: Row[]) {
    return ctxFor([...dewsTbl(rows), { match: "FROM stress_signals", rows: history }]);
  }

  it("accepts flat and wrapped DEWS signals, records malformed input, and rejects partial publication", async () => {
    const at = nowS() - 600, sigs = { supply: { value: 30, available: true }, pool: { value: 80, available: true }, liq: { value: 45, available: true }, price: { value: 10, available: true } };
    const run = (signals: string, history: Row[] = []) =>
      colDews(dewsContext([alertRow(USDT_ID, at, signals)], history));
    const flat = await run(js(sigs), [{ stablecoin_id: USDT_ID, score: 25, band: "WATCH" }]), wrap = await run(js({ signals: sigs, amplifiers: { psi: 1, contagion: 1 } }));
    expect(flat.value?.elevatedCoins[0].topSignals?.[0].name).toBe("pool balance drift"); expect(wrap.value?.elevatedCoins[0].topSignals).toEqual(flat.value?.elevatedCoins[0].topSignals);
    expectReason(await run('{"pool":', [{ stablecoin_id: USDT_ID, score: 25, band: "WATCH" }]), "dews-stress-signals-json");
    expect((await run("{}")).value?.elevatedCoins[0].topSignals).toEqual([]);
    const rows = [USDT_ID, USDC_ID].map((id) => alertRow(id, at));
    const tbls = dewsTbl(rows); tbls[1] = { ...tbls[1], rows: [rows[0]] };
    const part = await colDews(ctxFor(tbls)); expect(part.value).toBeUndefined(); expectReason(part, "dews-published-generation");
  });

  it("withholds an accepted DEWS generation past the shared consumer budget", async () => {
    const at = nowS() - 26 * 3600, rows = [USDT_ID, USDC_ID].map((id) => ({ stablecoin_id: id, score: 12, band: "CALM", signals_json: "{}", computed_at: at }));
    const r = await colDews(ctxFor(dewsTbl(rows)));
    expect(r.value).toBeUndefined(); expectReason(r, "dews-published-generation");
    expect(regime({ ...calmBase(), stabilityIndex: psiFixture(95, "BEDROCK"), dewsStress: r.value, degradedSources: r.degradedReasons })).toBe("WATCHFUL");
  });

  it.each([false, true])("keeps the full DEWS census independent of five displayed coins (missing supply: %s)", async (miss) => {
    const at = nowS() - 600, assets = Array.from({ length: 9 }, (_, i) =>
      dewsAsset(i, i === 8 ? (miss ? {} : { peggedUSD: 0 }) : { peggedUSD: i === 7 ? 5e6 : 20e6 }));
    const rows = assets.map((asset) => alertRow(asset.id, at));
    const ctx = dewsContext(rows, rows.map((row) => ({ ...row, band: "WATCH", score: 25 })));
    setDewsAssets(ctx, assets);
    const ds = (await colDews(ctx)).value!;
    expect(ds).toMatchObject({ bandCounts: { alert: 9 }, alertPlusMcapUsd: 145e6, bandChangeCount: 9, alertPlusSupplyCoverage: { complete: !miss, observedCount: miss ? 8 : 9, unavailableCount: miss ? 1 : 0 } });
    expect(ds.elevatedCoins).toHaveLength(5); expect(ds.bandChanges).toHaveLength(5);
    for (const lim of [0, 1, 5]) {
      const inp: DigestInputData = { ...calmBase(), dewsStress: { ...ds, elevatedCoins: ds.elevatedCoins.slice(0, lim), bandChanges: ds.bandChanges.slice(0, lim) } };
      expect(regime(inp)).toBe("TENSION");
      expect(riskTape(inp).find((i) => i.id === "risk-tape:dews")?.detail).toContain("9 band changes");
      const p = prompt(inp); expect(p).toContain("Full band-change count (last 24h): 9");
      const gap = { complete: false, observedCount: 9, unavailableCount: 1 };
      expect(prompt({ ...inp, dewsStress: { ...inp.dewsStress!, bandChangeCoverage: gap } })).toContain("Partial band-change count (last 24h): 9 (coins without a reading 24h earlier: 1)");
      expect(p).toContain(miss ? "ALERT+ known supply subtotal: $145.00M" : "ALERT+ supply: $145.00M");
      const br = buildCands(inp, null).find((c) => c.id === "dews:alert-plus-breadth");
      expect(br?.impactScore).toBe(0.1);
      expect(br?.headlineFacts).toContain(miss ? "$145.00M ALERT+ known supply subtotal (incomplete coverage)" : "$145.00M ALERT+ market cap");
    }
  });

  it("excludes only outage-fallback carries from the DEWS ALERT+ observed census", async () => {
    const at = nowS() - 600, assets = [
      dewsAsset(0, { peggedUSD: 20e6 }), dewsAsset(1, { peggedUSD: 30e6 }, { supplyRestored: true }),
      dewsAsset(2, { peggedUSD: 40e6 }, { supplyRestored: true, supplyRestoreMode: "outage-fallback" }),
    ];
    const ctx = dewsContext(assets.map((asset) => alertRow(asset.id, at)), []);
    setDewsAssets(ctx, assets);
    const ds = (await colDews(ctx)).value!;
    expect(ds).toMatchObject({ alertPlusMcapUsd: 50e6, alertPlusSupplyCoverage: { complete: false, observedCount: 2, unavailableCount: 0, carriedCount: 1, carriedIds: ["coin-2"] } });
    expect(prompt({ ...calmBase(), dewsStress: ds })).toContain("ALERT+ known supply subtotal: $50.00M");
  });
});

const v9Id: SafetyScoreV9PublicationIdentity = { model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "safety-score-v9", policyDigest: "a".repeat(64), evaluationBuildDigest: "b".repeat(64), baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, publicationGenerationId: "report-cards:v9:current" };
function prepareSafetyHistoryInsert(sqlite: DatabaseSync) {
  return sqlite.prepare("INSERT INTO safety_score_history_v2 (history_id, stablecoin_id, recorded_at, model, identity_schema_version, methodology_version, policy_id, policy_digest, evaluation_build_digest, base_input_generation_id, model_publication_generation_id, transition_kind, grade, score, prev_grade, prev_score, created_at) VALUES (?, ?, ?, 'v9', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
}

const insHist = (sqlite: DatabaseSync, o: Partial<{ historyId: string; stablecoinId: string; grade: string; score: number; transitionKind: string; policyId: string; policyDigest: string; evaluationBuildDigest: string; baseInputGenerationId: string; publicationGenerationId: string; prevGrade: string | null; prevScore: number | null }> = {}) => {
  const at = nowS() - 60;
  prepareSafetyHistoryInsert(sqlite)
    .run(o.historyId ?? "organic-current", o.stablecoinId ?? USDT_ID, at, 1, "9.0", o.policyId ?? v9Id.policyId, o.policyDigest ?? v9Id.policyDigest, o.evaluationBuildDigest ?? v9Id.evaluationBuildDigest, o.baseInputGenerationId ?? `report-cards-input:v1:${"d".repeat(64)}`, o.publicationGenerationId ?? "report-cards:v9:prior", o.transitionKind ?? "organic-grade-change", o.grade ?? "A", o.score ?? 88, o.prevGrade === undefined ? "B+" : o.prevGrade, o.prevScore === undefined ? 84 : o.prevScore, at);
};

describe("daily digest Safety Score transitions", () => {
  function gradeRow(
    id: string, symbol: string, grade: "A" | "B", score: number, pillarScore: number,
    reasonCodes: CanonicalSafetyGradeRow["reasonCodes"] = [],
  ): CanonicalSafetyGradeRow {
    const pillar = {
      score: pillarScore, evidenceLevel: "strong", freshness: "current",
      reasons: [{ code: "bounded-mechanism-review", message: "Reviewed" }],
    };
    return { id, symbol, grade, score, pillars: { backing: pillar, exit: pillar, control: pillar }, reasonCodes, caps: [], bindingCap: null };
  }

  it("uses comparable V2 organic rows and excludes activation/build/policy boundaries", async () => {
    const { sqlite, db } = nqFx.open();
    insHist(sqlite);
    insHist(sqlite, { historyId: "activation-boundary", transitionKind: "methodology-boundary-baseline", prevGrade: null, prevScore: null });
    insHist(sqlite, { historyId: "other-build", evaluationBuildDigest: "e".repeat(64) });
    insHist(sqlite, { historyId: "other-policy", policyId: "other-policy", policyDigest: "f".repeat(64) });
    const ctx = mkCtx(db);
    setDewsAssets(ctx, [usdAsset(USDT_ID, "USDT", 100_000_000)]);
    ctx.mcapById = new Map([[USDT_ID, 100_000_000]]);
    const grades = [gradeRow(USDT_ID, "USDT", "A", 88, 88, ["bounded-mechanism-review"])];
    const tr = await colGrades(ctx, grades, v9Id);
    expect(tr.value.gradeTransitions).toHaveLength(1);
    expect(tr.value.gradeTransitions?.[0]).toMatchObject({ historyId: "organic-current", model: "v9", symbol: "USDT", fromGrade: "B+", toGrade: "A", safetyScoreIdentity: { model: "v9", policyId: v9Id.policyId, evaluationBuildDigest: v9Id.evaluationBuildDigest, baseInputGenerationId: `report-cards-input:v1:${"d".repeat(64)}`, publicationGenerationId: "report-cards:v9:prior" }, currentPillars: { backing: { score: 88 }, exit: { score: 88 }, control: { score: 88 } } });
  });

  it("does not score an NR baseline as a measured zero-point move", async () => {
    const { sqlite, db } = nqFx.open();
    insHist(sqlite, { historyId: "usdt-nr-to-b", stablecoinId: USDT_ID, grade: "B", score: 42, prevGrade: "NR", prevScore: null });
    insHist(sqlite, { historyId: "usdc-b-plus-to-b", stablecoinId: USDC_ID, grade: "B", score: 18, prevGrade: "B+", prevScore: 60 });
    const ctx = mkCtx(db);
    setDewsAssets(ctx, [usdAsset(USDT_ID, "USDT", 1e9), usdAsset(USDC_ID, "USDC", 1e9)]);
    ctx.mcapById = new Map([[USDT_ID, 1e9], [USDC_ID, 1e9]]);
    const grades = [gradeRow(USDT_ID, "USDT", "B", 42, 42), gradeRow(USDC_ID, "USDC", "B", 18, 42)];
    const tr = await colGrades(ctx, grades, v9Id);
    expectReasons(tr);
    const cands = new Map(buildCands({ ...BASE, gradeTransitions: tr.value.gradeTransitions }).filter((c) => c.kind === "grade").map((c) => [c.id, c]));
    expect(cands.get("grade:usdc:b-:b")?.impactScore).toBe(42);
    const unm = cands.get("grade:usdt:nr:b");
    expect(unm).toMatchObject({ impactScore: 0, title: "USDT grade NR -> B" }); expect(unm?.headlineFacts[0]).toContain("no measured score baseline");
  });

  it("names a failed grade-transition read instead of recording no movers", () => {
    const now = nowS(), window = { start: now - 2 * 86_400, end: now };
    const inp: DigestInputData = { ...BASE, safetyContext: BASE_SAFE, gradeTransitionAccounting: { complete: false, window, reason: "grade-transitions-query" }, degradedSources: ["grade-transitions-query"] };
    const mLine = (p: string) => p.split("\n").find((l) => l.trimStart().startsWith("Grade movers (last 48h)"));
    const failed = mLine(prompt(inp));
    expect(failed).toBeDefined(); expect(failed).not.toContain("none recorded"); expect(failed).toContain("unavailable (grade-transitions-query)");
    const sm = buildMapCap(inp, carriedMap());
    expect(sm).not.toBeNull();
    expect(mLine(prompt({ ...inp, safetyMap: sm!, gradeTransitionAccounting: { complete: true, window, safetyScoreIdentity: BASE_SAFE.identity, count: 0, identities: [] }, degradedSources: [] }))).toContain("none recorded");
  });
});

const PSI_NOW = Math.floor(Date.parse("2026-03-30T08:10:00Z") / 1000);
const psiAt = (stored_at: number) => ({ score: 96, band: "BEDROCK", stored_at, components: js({ severity: 0, breadth: 0, trend: 0 }) });

describe("daily digest PSI source admission", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(PSI_NOW * 1000); });
  const psiRegime = (built: Awaited<ReturnType<typeof availableInput>>) =>
    regime({ ...calmBase(), stabilityIndex: built.inputData.stabilityIndex, degradedSources: built.degradedReasons.filter((r) => r.startsWith("psi-")) });
  const buildPsi = async (sample: Row | null, daily: Row | null) => {
    const sc = mkScen({ db: { prependTables: [first("SELECT score, band, components, stored_at FROM stability_index_samples", sample), first("SELECT score, band, components, computed_at as stored_at", daily), first(PSI_JOIN, { avg: null })] } });
    vm(loadCache).mockResolvedValue(sc.sourcePayload); vm(loadSafe).mockResolvedValue(sc.safetySource);
    return availableInput(sc.db);
  };

  it.each([
    ["stale sample", psiAt(PSI_NOW - 3 * 3600), null], ["old daily-only row", null, psiAt(PSI_NOW - 3 * 86400)],
    ["future sample", psiAt(PSI_NOW + 1), null], ["future daily-only row", null, psiAt(PSI_NOW + 1)], ["missing observations", null, null],
  ])("withholds %s from current copy and the optimistic regime", async (_l, sample, daily) => {
    const built = await buildPsi(sample, daily);
    expect(built.inputData.stabilityIndex).toBeNull(); expectReason(built, "psi-unavailable");
    expect(prompt(built.inputData)).not.toContain("Pharos Stability Index: 96");
    expect(psiRegime(built)).toBe("WATCHFUL");
  });

  it.each([
    ["fresh sample", psiAt(PSI_NOW - 600), psiAt(PSI_NOW - 3 * 86400)],
    ["fresh daily fallback", psiAt(PSI_NOW - 3 * 3600), psiAt(Math.floor(PSI_NOW / 86400) * 86400 - 86400)],
  ])("preserves admitted %s behavior", async (_l, sample, daily) => {
    const built = await buildPsi(sample, daily);
    expect(built.inputData.stabilityIndex).toMatchObject({ score: 96, band: "BEDROCK" }); expect(built.degradedReasons).not.toContain("psi-unavailable");
    expect(prompt(built.inputData)).toContain("Pharos Stability Index: 96");
    expect(psiRegime(built)).toBe("CALM");
  });
});

describe("daily digest generation", () => {
  const fp = createHash("sha256").update('["core-stablecoins-v2",["usdc-circle","usdt-tether"]]').digest("hex");
  const CREDS = { apiKey: "x", apiSecret: "y", accessToken: "z", accessTokenSecret: "w" };
  const TG = { botToken: "tg-token", chatId: "tg-chat" };
  const SOFT_TXT = js({ title: "Drift", extended: OK_EXT, text: "USDT's fixture depeg led the queue while PSI stayed at 91.2 BEDROCK.", meta: { leadSignalId: "depeg:usdt-tether:active", lead: "depeg", tone: "dry", coins: ["USDT", "USDC"], usedCandidateIds: ["depeg:usdt-tether:active"] } });
  const SAFE_FREE = OK_TXT.replace("Safety scores stayed A for USDT and USDC, ", "Capital stayed concentrated in USDT and USDC, ");
  const validMap = (date = "2026-03-06") => ({ kind: "available" as const, freshness: "current" as const, ageDays: 0, imageUrl: `https://pharos.watch/safety-scores/map.png?date=${date}`, manifest: { date, asOfSec: 1_788_000_000, renderedAtSec: 1_788_001_000, edition: "daily" as const, bytes: { png: 1_000_000 }, mapSummary: { ...MAP_SUM, date } } });
  const bindJson = (db: D1Database, i: number) => jp(String(insBinds(db as MockD1Database)?.[i]));
  const storedInput = (db: D1Database) => bindJson(db, 3);
  const expectMeta = (db: D1Database, fields: object) => expect(bindJson(db, 5)).toMatchObject(fields);
  const reqBody = (i = 0) => jp(String(vm(fetchR).mock.calls[i]?.[1]?.body)) as { system: string; messages: Array<{ content: string }>; [key: string]: unknown };
  const expectNoSend = () => { expectIdle(postTw); expectIdle(enqTg); expectIdle(delTg); };

  const outbox = (state: Row | null) => first("SELECT state FROM telegram_digest_outbox", state);
  const storedDigest = (row: Row | null) => first("SELECT generated_at, digest_text, digest_title, digest_extended, digest_meta, input_data FROM daily_digest", row);
  function appendix(appendixHtml: string, kind: "trackedDetected" | "cemeteryDetected", successActions?: { key: string; value: string }[]) {
    const base = scen.deliveryMocks.appendices;
    return { ...base, appendixHtml, metadata: { ...base.metadata, hasAppendix: true, [kind]: 1 }, ...(successActions && { successActions }) };
  }
  const expectEnqueued = (db: D1Database, fields: object) =>
    expect(enqTg).toHaveBeenCalledWith(db, expect.objectContaining(fields), undefined);
  const expectOnce = (mock: unknown) => expect(mock).toHaveBeenCalledTimes(1);
  const existingEdition = (state: "pending" | "sent") => vm(enqTg).mockResolvedValueOnce({
    created: false, payloadMatched: false, editionKey: EDITION, state, chunks: ["previous exact edition"],
  });
  const mockStream = (text: string) => vm(fetchR).mockImplementation(async () => mkStream(text));
  function queueReplies(...replies: string[]) {
    for (const reply of replies) vm(fetchR).mockResolvedValueOnce(mkStream(reply));
  }

  function depegCopy(price: string, bps = "150") {
    return js({ ...jp(OK_TXT), text: `USDT trades at ${price}, ${bps} bps below peg.` });
  }

  function pendingDelivery(errorClass: "server_error" | "rate_limit", retryAfterSec: number | null) {
    vm(delTg).mockResolvedValueOnce({
      editionKey: EDITION, state: "pending", outcome: "pending",
      chunksSent: 0, nextChunkIndex: 0, chunkCount: 1, errorClass, retryAfterSec,
    });
  }

  function expectTweetImage(image: unknown) {
    expect(postTw).toHaveBeenCalledWith(
      expect.any(String), expect.any(Object), image, undefined,
    );
  }

  function expectPublished() {
    expectOnce(postTw);
    expectOnce(enqTg);
  }

  const scenarioBinds = () => insBinds(scen.db as MockD1Database);
  const expectModelCalls = (count: number) => expect(fetchR).toHaveBeenCalledTimes(count);

  let scen: DailyDigestScenario;
  const invoke = (db = scen.db, force = false, creds: typeof CREDS | null = CREDS, tg: typeof TG | null = TG, prog?: (u: CronProgressUpdate) => Promise<void>) => genDigest(db, "anthropic-key", creds, force, tg, undefined, prog);

  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-03-06T12:00:00Z"));
    scen = mkScen();
    vm(loadCache).mockReset().mockResolvedValue(scen.sourcePayload); vm(loadSafe).mockReset().mockResolvedValue(scen.safetySource);
    vm(fetchR).mockReset().mockImplementation(async () => mkStream(scen.modelResponse));
    vm(postTw).mockReset().mockResolvedValue(scen.deliveryMocks.twitter);
    vm(enqTg).mockReset().mockResolvedValue(scen.deliveryMocks.telegramEnqueue);
    vm(delTg).mockReset().mockResolvedValue(scen.deliveryMocks.telegramDelivery);
    vm(prepApp).mockReset().mockResolvedValue(scen.deliveryMocks.appendices);
    vm(shouldFetch).mockReset().mockResolvedValue(true); vm(recOut).mockReset().mockResolvedValue(null);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const enforcedDigestDb = () => scenDb(gateTbl({ daily: "enforce", weekly: "shadow" }));
  const resetWithDash = () => {
    vi.clearAllMocks();
    vm(fetchR).mockReset().mockImplementation(async () => mkStream(withDash(OK_TXT)));
  };

  describe("generateDailyDigest publication contract", () => {
    it("generates, stores, and delivers one mapped edition end to end", async () => {
      vm(resMap).mockResolvedValueOnce(validMap());
      const res = await invoke(), inp = storedInput(scen.db), meta = bindJson(scen.db, 5), body = reqBody();
      expect(res).toMatchObject({ itemCount: 1 }); expect(res.metadata).toContain("tweet: ok"); expect(res.metadata).toContain("telegram: ok");
      expect(inp).toMatchObject({ aggregateUniverse: "core-stablecoins-v2", totalMcapUsd: 160_000_000, activeDepegCount: 1, resolvedDepegCount: 0, safetyMap: { manifest: { date: "2026-03-06" } }, editorialAudit: { leadCandidateId: "depeg:usdt-tether:active", usedCandidateIds: ["depeg:usdt-tether:active"] } });
      expect(inp.depegSignalKeys).toEqual({ active: [`usdt-tether:${nowS() - 3600}:active`], resolved: [] });
      expect(meta).toMatchObject({ styleGateMode: "shadow", editorialStyleGate: { mode: "shadow", firstPassWouldBlock: false }, llm: { model: DIGEST_MODEL, maxTokens: 16000, attempts: [{ attemptNumber: 1, inputTokens: 1000, outputTokens: 500, httpStatus: 200 }] } });
      expect(body.messages[0].content).toContain("Safety Map census (current; depicts 2026-03-06 UTC)");
      expectPublished(); expectOnce(delTg);
      expect(runTgPermit).toHaveBeenCalledWith(expect.objectContaining({ owner: "daily-digest", editionKey: EDITION }));
      expect(fetchR).toHaveBeenCalledWith("https://api.anthropic.com/v1/messages", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-api-key": "anthropic-key" }) }), 0, { timeoutMs: 11 * 60_000, returnFinalResponse: true });
    });

    it("persists unavailable gauge provenance without breaking Telegram publication", async () => {
      const db = scenDb([gVal({ gauge: { score: null, band: null, flightToQuality: false, flightIntensity: 0, partialValuationInputs: 0 } })]);
      expect((await invoke(db)).itemCount).toBe(1);
      const inp = storedInput(db);
      expect(inp.mintBurnFlows).toBeUndefined(); expect(inp.degradedSources).toContain("mint-burn-gauge-unavailable"); expect(inp.dataQuality.degradedSources).toContain("mint-burn-gauge-unavailable");
      const msg = reqBody().messages[0].content; expect(msg).toContain("Writing register: observant"); expect(msg).toContain("mint-burn-gauge-unavailable");
      expectOnce(enqTg); expectOnce(delTg);
    });

    it("sends the canonical streaming prompt contract without an attachment", async () => {
      await invoke(scen.db, false, null, null);
      const body = reqBody();
      expect(body).toMatchObject({ model: DIGEST_MODEL, thinking: { type: "adaptive" }, output_config: { effort: "high" }, max_tokens: 16000, fallbacks: "default", stream: true });
      expect(body.messages[0].content).toEqual(expect.stringContaining("Editorial Candidates")); expect(body.messages[0].content).toEqual(expect.stringContaining("Risk Tape"));
      expect(body.messages[0].content).toContain("Momentum Candidates");
      expect(body.system.startsWith(buildEditorialPrompt("daily"))).toBe(true); expect(body.system).toContain(`Allowed tones: ${ALLOWED_TONES.join(", ")}.`); expect(body.system).toContain("CALM-DAY STORYTELLING");
      expect(body.messages[0].content).not.toContain("Safety Map census"); expect(storedInput(scen.db).safetyMap).toBeUndefined();
    });

    it("keeps soft quality findings publishable and gates daily mode independently", async () => {
      mockStream(SOFT_TXT);
      const soft = await invoke();
      expect(soft.itemCount).toBe(1);
      expect(soft.status, soft.metadata).toBeUndefined();
      expectModelCalls(1);
      expectOnce(postTw);
      expect(storedInput(scen.db).dataQuality.degradedSources).toContain("mint-burn-gauge-missing");
      resetWithDash();
      const shDb = scenDb(gateTbl({ daily: "shadow", weekly: "enforce" }));
      expect((await invoke(shDb)).itemCount).toBe(1); expectModelCalls(1);
      expectMeta(shDb, { styleGateMode: "shadow", editorialStyleGate: { firstPassWouldBlock: true, retry: { outcome: "shadow-observed" } } });
      resetWithDash();
      const enDb = enforcedDigestDb();
      expect((await invoke(enDb)).status).toBe("degraded"); expectModelCalls(2); expectIdle(postTw);
      expectMeta(enDb, { qualityGate: "blocked", styleGateMode: "enforce", editorialStyleGate: { retry: { attempted: true, outcome: "unresolved" } } });
    });

    it("publishes hard style copy only after one successful correction", async () => {
      const db = enforcedDigestDb();
      queueReplies(withDash(OK_TXT), OK_TXT);
      expect((await invoke(db)).itemCount).toBe(1); expectModelCalls(2);
      expectMeta(db, { editorialStyleGate: { firstPassWouldBlock: true, retry: { attempted: true, outcome: "resolved" } } });
      expectPublished();
    });

    it("does not retry advisory style findings in enforce mode", async () => {
      const db = enforcedDigestDb(), adv = jp(OK_TXT);
      adv.text = "The plumbing flinched while USDT held near peg.";
      queueReplies(js(adv));
      expect((await invoke(db)).itemCount).toBe(1); expectModelCalls(1);
      expectMeta(db, { editorialStyleGate: { firstPassWouldBlock: false } }); expectOnce(postTw);
    });

    it.each(["time", "token"] as const)("holds unresolved enforced style copy when the %s budget prevents correction", async (budget) => {
      const db = enforcedDigestDb();
      vm(fetchR).mockImplementationOnce(async () => {
        if (budget === "time") vi.setSystemTime(new Date(Date.now() + ANTHROPIC_TIMEOUT_MS * 0.5 + 30_000));
        const r = mkStream(withDash(OK_TXT));
        return budget === "time" ? r : new Response((await r.text()).replace('"output_tokens":500', '"output_tokens":17000'), { headers: { "Content-Type": "text/event-stream" } });
      });
      expect((await invoke(db)).status).toBe("degraded"); expectModelCalls(1);
      expectMeta(db, { qualityGate: "blocked", editorialStyleGate: { firstPassWouldBlock: true, retry: { eligible: false, attempted: false, outcome: `skipped-${budget}-budget` } } });
      expectNoSend();
    });

    it.each([
      ["holds unrepaired price-bps contradiction", "$0.90", "150", null, "price-bps-mismatch"],
      ["publishes corrected price-bps copy", "$0.90", "150", "$0.985", "price-bps-mismatch"],
      ["holds unrepaired invented numeric pair", "$0.90", "1,000", null, "price-bps-observation-mismatch"],
      ["publishes corrected invented numeric pair", "$0.90", "1,000", "$0.99", "price-bps-observation-mismatch"],
    ] as const)("%s after bounded numeric retry", async (_label, badPrice, badBps, fixedPrice, code) => {
      const bad = depegCopy(badPrice, badBps);
      queueReplies(bad, fixedPrice ? depegCopy(fixedPrice) : bad);
      const res = await invoke(); expectModelCalls(2);
      expect(js(reqBody(1).messages)).toContain(code);
      if (fixedPrice) {
        expect(res.itemCount).toBe(1);
        expect(bindJson(scen.db, 5)).not.toMatchObject({ qualityGate: "blocked" });
        expect(scenarioBinds()?.[1]).toBe(`USDT trades at ${fixedPrice}, 150 bps below peg.`);
        expectPublished();
      } else {
        expect(res.status).toBe("degraded");
        expectMeta(scen.db, { qualityGate: "blocked" });
        expectNoSend();
      }
    });

    it.each([[0, 1], [3_600, 2]])("verifies a movement claim only against the same incident in the previous edition (start shifted %ss)", async (shift, calls) => {
      await invoke(); const prev = storedInput(scen.db), [d] = prev.topDepegs;
      prev.dataQuality.generatedAt -= 1_800; Object.assign(d, { bps: -100, currentBps: -100, currentPriceUsd: 0.99, priceObservedAt: d.priceObservedAt - 1_800, startedAt: d.startedAt - shift });
      const db = scenDb([{ match: "CASE WHEN rn <= 7", rows: [{ digest_title: "Prior", digest_text: "P", digest_extended: null, digest_meta: null, input_data: js(prev) }] }]);
      vm(fetchR).mockClear(); mockStream(js({ ...jp(OK_TXT), text: "USDT widened from 100 bps to 150 bps overnight." }));
      expect((await invoke(db)).status === "degraded").toBe(calls === 2); expectModelCalls(calls);
    });

    it("repairs malformed model output once, but skips repair after the time budget is spent", async () => {
      const bad = '```json\n{"title":"Broken", "text":\n```';
      queueReplies(bad);
      expect((await invoke()).itemCount).toBe(1); expectModelCalls(2); expect(bindJson(scen.db, 5).llm.attempts).toHaveLength(2);
      vm(fetchR).mockReset().mockImplementationOnce(async () => { vi.setSystemTime(new Date(Date.now() + ANTHROPIC_TIMEOUT_MS * 0.5 + 30_000)); return mkStream(bad); });
      await invoke(); expectModelCalls(1);
    });

    it("bounds both legs by one LLM deadline so a slow corrective leg cannot outlive the lease", async () => {
      const bad = '```json\n{"title":"Broken", "text":\n```';
      let mark!: () => void; const started1 = new Promise<void>((r) => { mark = r; });
      vm(fetchR).mockReset().mockImplementationOnce(async () => { vi.advanceTimersByTime(ANTHROPIC_TIMEOUT_MS * 0.5 - 30_000); mark(); return mkStream(bad); })
        .mockImplementationOnce(((_u: string, init?: RequestInit) => new Promise((_r, rej) => { init?.signal?.addEventListener("abort", () => rej(init.signal?.reason)); })) as never);
      const t0 = Date.now(); let ms: number | null = null;
      const gen = invoke().catch(() => undefined).finally(() => { ms = Date.now() - t0; });
      await started1; await vi.advanceTimersByTimeAsync(ANTHROPIC_TIMEOUT_MS - (Date.now() - t0)); await gen;
      expectModelCalls(2); expect(ms).not.toBeNull(); expect(ms!).toBeLessThanOrEqual(ANTHROPIC_TIMEOUT_MS);
    });

    it("retries bounded HTTP failures and records the circuit outcome", async () => {
      let mark!: () => void; const started1 = new Promise<void>((r) => { mark = r; });
      vm(fetchR).mockImplementation(async () => { mark(); return new Response("anthropic overloaded", { status: 529 }); });
      const gen = expect(invoke()).rejects.toThrow("Claude API error 529: anthropic overloaded");
      await started1; await vi.runAllTimersAsync(); await gen;
      expect(recOut).toHaveBeenCalledWith(scen.db, CIRCUIT_SOURCE.ANTHROPIC, false); expectModelCalls(3);
    });

    it("handles missing keys, circuit open, refusal, and preflight cache gates", async () => {
      const prog: CronProgressUpdate[] = [];
      const r1 = await genDigest(scen.db, null, null, false, null, undefined, async (u) => { prog.push(u); });
      expect(r1).toMatchObject({ status: "skipped_neutral", itemCount: 0 }); expect(jp(r1.metadata!)).toEqual({ reason: "missing-api-key" });
      expect(prog).toEqual(expect.arrayContaining([expect.objectContaining({ stage: "preflight" }), expect.objectContaining({ stage: "skipped" })]));
      expectIdle(fetchR); expect(scenarioBinds()).toBeUndefined();
      vm(shouldFetch).mockResolvedValue(false); const cir = await invoke();
      expect(cir).toMatchObject({ status: "degraded", itemCount: 0 }); expect(jp(cir.metadata!)).toEqual({ reason: "anthropic-circuit-open" });
      expectIdle(fetchR);
      expect(scenarioBinds()).toBeUndefined();
      expectIdle(postTw);
      expectIdle(enqTg);
      vm(shouldFetch).mockResolvedValue(true); vm(fetchR).mockResolvedValueOnce(mkRefusal());
      const ref = await invoke(); expect(ref).toMatchObject({ status: "degraded", itemCount: 0 }); expect(ref.metadata).toContain("anthropic-refusal"); expectIdle(recOut);
      vi.clearAllMocks(); vm(loadCache).mockResolvedValueOnce({ kind: "error", reason: "missing-cache", updatedAt: null });
      expect((await invoke()).itemCount).toBe(0); expectIdle(fetchR);
    });

    it("skips a recent valid edition but regenerates an unpublishable recent row", async () => {
      const q = "SELECT generated_at, digest_text FROM daily_digest\n       WHERE";
      const sk = await invoke(mockD1([first(q, { generated_at: nowS() - 20 * 60, digest_text: "Already generated" })]));
      expect(sk).toMatchObject({ status: "skipped_neutral", itemCount: 0 }); expect(jp(sk.metadata!)).toEqual({ reason: "recent-digest", ageSec: 20 * 60 }); expectIdle(fetchR);
      expect((await invoke(scenDb([first(q, { generated_at: nowS() - 20 * 60, digest_text: "```json" })]))).itemCount).toBe(1); expect(fetchR).toHaveBeenCalled();
    });

    it("fails before model generation when the input collection fails", async () => {
      const db = mkScen({ db: { transformTables: (ts) => [...ts.filter((t) => t.match !== PSI_JOIN), { match: PSI_JOIN, rows: [], throwError: new Error("D1 read failed") }] } }).db;
      await expect(invoke(db)).rejects.toThrow("D1 read failed"); expectIdle(fetchR);
    });

    it("blocks unbound safety copy, then repairs it when the second response is clean", async () => {
      mockMissingSafety();
      const blk = await invoke();
      expect(blk.status).toBe("degraded");
      expect(storedInput(scen.db).safetyScores).toBeUndefined();
      expectMeta(scen.db, { qualityGate: "blocked" });
      expectModelCalls(2);
      expectIdle(enqTg);
      const cleanExt = OK_EXT.replace("Safety scores stayed A for USDT and USDC, ", "The fixture's primary risk inputs were unchanged, ");
      vi.clearAllMocks(); const repDb = mkScen().db;
      vm(fetchR).mockReset().mockResolvedValueOnce(mkStream(OK_TXT)).mockResolvedValueOnce(mkStream(js({ ...jp(OK_TXT), extended: cleanExt })));
      expect((await invoke(repDb)).itemCount).toBe(1);
      expectModelCalls(2);
      expect(insBinds(repDb)?.[4]).toBe(cleanExt);
      expect(bindJson(repDb, 5)).not.toMatchObject({ qualityGate: "blocked" });
      expectEnqueued(repDb, { message: expect.objectContaining({ extended: cleanExt }) }); expectOnce(delTg);
    });

    it("keeps persistence when collectors, wrappers, or social channels degrade", async () => {
      const bDb = mkScen({ db: { transformTables: (ts) => ts.map((t) => t.match === depegQuery ? { ...t, throwError: new Error("d1 unavailable") } : t) } }).db;
      const deg = await invoke(bDb); expect(deg).toMatchObject({ itemCount: 1, status: "degraded" }); expect(deg.metadata).toContain("active-depegs-query");
      vm(prepApp).mockRejectedValueOnce(new Error("appendix store down")); expect((await invoke()).itemCount).toBe(1);
      const rec = await invoke(); expect(rec.status, rec.metadata).toBeUndefined();
      vm(postTw).mockRejectedValueOnce(new Error("twitter down")); vm(delTg).mockRejectedValueOnce(new Error("telegram down"));
      expect(await invoke()).toMatchObject({ itemCount: 1, status: "degraded" }); expect(scenarioBinds()).toBeDefined();
    });

    it.each([
      ["active-depeg read fails", "active-depegs-query", "usx-dforce", "USX"],
      ["stablecoins cache is stale at 1801s", STALE_CACHE, USDT_ID, "USDT"],
      ["stablecoins cache is fresh at 1800s", "stablecoins-cache-fresh", USDT_ID, "USDT"],
      ["open USD event has no current reference", NO_REFERENCE, USDT_ID, "USDT"],
    ])("handles the pending depeg lifecycle queue when the %s", async (_c, reason, sid, sym) => {
      const now = nowS(), { sqlite, db } = createLatestSchemaSqlite({ onAll: (sql) => { if (reason === "active-depegs-query" && sql.includes(depegQuery)) throw new Error("D1 read failed"); } });
      try {
        const pAt = now - 86_400, pFlags = [{ stablecoinId: sid, symbol: sym, kind: "stalled-collapse", currentBps: -6_200, ageDays: 27, mcapUsd: 12_000_000 }];
        sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(FLAGS_KEY, js({ updatedAt: pAt, flags: pFlags }), pAt);
        const comp = js({ severity: 2, breadth: 1, trend: 0, stressBreadth: 0 });
        sqlite.prepare("INSERT INTO stability_index_samples (stored_at, score, band, components, input_snapshot) VALUES (?, ?, ?, ?, ?)").run(now - 600, 91.2, "BEDROCK", comp, "{}");
        sqlite.prepare("INSERT INTO stability_index (computed_at, score, band, components, input_snapshot) VALUES (?, ?, ?, ?, ?)").run(now - (now % 86_400), 89.5, "STEADY", comp, "{}");
        if (reason === STALE_CACHE || reason === "stablecoins-cache-fresh") vm(loadCache).mockResolvedValueOnce({ ...scen.sourcePayload, updatedAt: now - (reason === STALE_CACHE ? 1_801 : 1_800) } as typeof scen.sourcePayload);
        else if (reason === NO_REFERENCE) {
          sqlite.prepare("INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peak_price, peg_reference, source) VALUES (201, 'usdt-tether', 'USDT', 'peggedUSD', 'below', -150, ?, 0.998, 0.998, 1, 'live')").run(now - 3 * 86_400);
          const src = scen.sourcePayload as Extract<typeof scen.sourcePayload, { kind: "ok" }>;
          vm(loadCache).mockResolvedValueOnce({ ...src, payload: { ...src.payload, peggedAssets: src.payload.peggedAssets.map((a) => a.id === USDT_ID ? { ...a, price: null } : a) } });
        }
        const res = await genDigest(db, "anthropic-key", null, false, null); expect(res.itemCount).toBe(1);
        const row = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(FLAGS_KEY) as { value: string; updated_at: number } | undefined;
        if (reason === "stablecoins-cache-fresh") {
          expect(res.metadata ?? "").not.toContain(STALE_CACHE);
          expect(row).toBeDefined(); expect(jp(String(row!.value))).toEqual({ updatedAt: now, flags: [] }); expect(row!.updated_at).toBe(now);
        } else {
          if (reason === NO_REFERENCE) expect((jp(String((sqlite.prepare("SELECT input_data FROM daily_digest ORDER BY generated_at DESC LIMIT 1").get() as { input_data: string }).input_data)) as { degradedSources?: string[] }).degradedSources).toContain(reason);
          else expect(res.metadata).toContain(reason);
          expect(row).toBeDefined(); expect(jp(String(row!.value))).toEqual({ updatedAt: pAt, flags: pFlags }); expect(row!.updated_at).toBe(pAt);
        }
      } finally { sqlite.close(); }
    });

    it("isolates an editorially unsafe wrapper and preserves a literal cemetery appendix", async () => {
      vm(prepApp).mockResolvedValueOnce(appendix("This wrapper is safe.", "trackedDetected"));
      const w = await invoke(scen.db, false, CREDS, TG);
      expectModelCalls(1); expectIdle(enqTg);
      expect(jp(String(w.metadata)).channels.telegram).toMatchObject({ status: "skipped: editorial-style-wrapper", disposition: "terminal-unsent" });
      vi.clearAllMocks();
      vm(prepApp).mockResolvedValueOnce(appendix("<b>New Cemetery Entries</b>\n\nThe market has finished another obituary for us.", "cemeteryDetected"));
      const c = await invoke(scen.db, false, null, TG); expect(c.itemCount).toBe(1); expectOnce(enqTg); expect(jp(String(c.metadata)).channels.telegram.disposition).toBe("delivered");
    });

    it("blocks a suppressed lead without publishing either channel", async () => {
      const now = nowS(), sup = js({ title: "Pool Drains, Score Shrugs", extended: OK_EXT, text: "USDC's measured DEX depth thinned while the composite score barely moved.", meta: { leadSignalId: "liquidity:usdc-circle", lead: "liquidity", tone: "dry", coins: ["USDC"], usedCandidateIds: ["liquidity:usdc-circle"] } });
      mockStream(sup);
      const db = scenDb([{ match: LIQ_QUERY, rows: [
        liquidityRow(USDC_ID, 60, 80_000, now - 86_400), liquidityRow(USDC_ID, 70, 90_000, now - 2 * 86_400),
      ] }]);
      const res = await invoke(db); expect(res.status).toBe("degraded"); expect(res.metadata).toContain("suppressed-lead");
      expectMeta(db, { qualityGate: "blocked" }); expectIdle(enqTg);
    });

    it("reports missing delivery credentials and handles unavailable maps", async () => {
      const res = await genDigest(scen.db, "anthropic-key", null, false, null, undefined, undefined, { twitterMissing: ["TWITTER_API_KEY", "TWITTER_API_SECRET"], telegramMissing: ["TELEGRAM_BOT_TOKEN"] });
      expect(res.status).toBe("degraded"); expect(jp(res.metadata!)).toMatchObject({ channels: { twitter: { status: "skipped: no-creds", missingCredentialNames: ["TWITTER_API_KEY", "TWITTER_API_SECRET"] }, telegram: { status: "skipped: no-creds", missingCredentialNames: ["TELEGRAM_BOT_TOKEN"] } } });
      vm(resMap).mockResolvedValueOnce({ kind: "unavailable", reason: "manifest-too-old" });
      expect((await invoke()).itemCount).toBe(1);
      expectTweetImage(null);
      vm(resMap).mockResolvedValueOnce({ kind: "unavailable", reason: "image-http-404" }); expect((await invoke(scen.db, true)).itemCount).toBe(1);
    });

    it("keeps a valid map attachment while omitting unbound safety prose", async () => {
      mockMissingSafety();
      mockStream(SAFE_FREE); vm(resMap).mockResolvedValueOnce(validMap());
      const res = await invoke(scen.db, false, CREDS, TG); expect(res.status).toBe("degraded"); expect(res.metadata).not.toContain("unbound-safety-copy");
      expectTweetImage(expect.stringContaining("date=2026-03-06"));
      expectEnqueued(scen.db, { mapImageUrl: expect.stringContaining("date=2026-03-06"), safetyContext: expect.objectContaining({ status: "unavailable" }) });
    });

    it.each([
      ["positive supply", null, true, coverage(2)],
      ["unavailable supply", {}, false, { complete: false, observedCount: 1, unavailableCount: 1 }],
      ["observed zero supply", { peggedUSD: 0 }, true, coverage(2)],
    ] as const)("handles total-mcap ATH comparison for %s", async (_label, usdcCirculating, expectAth, expectedCoverage) => {
      const db = scenDb([first("ORDER BY CAST(json_extract(input_data, '$.totalMcapUsd') AS REAL) DESC", { ath_value: 330e9, ath_date: 1_772_150_400 })]);
      if (usdcCirculating) {
        const src = scen.sourcePayload;
        if (src.kind !== "ok") throw new Error("Expected an admitted stablecoin fixture");
        vm(loadCache).mockResolvedValueOnce({ ...src, payload: { ...src.payload, peggedAssets: src.payload.peggedAssets.map((c) => c.id === USDC_ID ? { ...c, circulating: usdcCirculating } : c) } });
      }
      const res = await invoke(db);
      if (usdcCirculating === null) expect(res.itemCount).toBe(1);
      const inp = storedInput(db);
      expect(inp.supplyCoverage).toEqual({ ...expectedCoverage, memberFingerprint: fp });
      if (usdcCirculating === null) expect(inp.totalMcapAth).toMatchObject({ value: 330e9 });
      if (expectAth) expect(reqBody().messages[0].content).toContain("Digest-window ATH");
      else expect(reqBody().messages[0].content).not.toContain("Digest-window ATH");
    });
  });

  describe("delivery boundaries and resume", () => {
    it("claims Twitter before sending, retains unknown execution, and skips an existing claim", async () => {
      await invoke(); const key = "daily-digest:twitter-sent:2026-03-06", hist = (scen.db as MockD1Database).getHistory();
      expect(hist.filter((r) => r.sql.includes("INSERT OR IGNORE INTO cache") && r.binds[0] === key)).toHaveLength(1);
      expect(hist.filter((r) => r.sql.includes("DELETE FROM cache") && r.binds[0] === key)).toHaveLength(0);
      const fDb = mkScen().db; vi.clearAllMocks(); vm(postTw).mockRejectedValueOnce(new Error("twitter down"));
      expect((await invoke(fDb)).metadata).toContain("tweet: failed:");
      expect((fDb as MockD1Database).getHistory().find((r) => r.sql.includes("UPDATE cache SET value") && r.binds[2] === key && String(r.binds[0]).includes('"state":"execution_unknown"'))).toBeDefined();
      const taken = scenDb([{ match: "INSERT OR IGNORE INTO cache", rows: [], runMeta: { changes: 0 } }, { match: "SELECT value FROM cache WHERE key = ?", matchBinds: [key], rows: [], first: { value: js({ sentAt: 1, editionNumber: 1 }) } }]);
      vi.clearAllMocks(); expect((await invoke(taken)).metadata).toContain("tweet: skipped: already-sent"); expectIdle(postTw);
    });

    it("continues Telegram after a Twitter marker failure and distinguishes recoverable pre-send vs unrecoverable/post-send ledger dispositions", async () => {
      const { classifyDigestFailure } = await import("../digest/force-run-state");
      // One-shot initial queue insert failure recovers by persisting a queued marker -> retryable/transient.
      const oneShotDb = scenDb([]);
      const origOneShotPrepare = oneShotDb.prepare.bind(oneShotDb);
      let insertFails = 1;
      vi.spyOn(oneShotDb, "prepare").mockImplementation((sql: string) => {
        const stmt = origOneShotPrepare(sql);
        if (!sql.includes("INSERT OR IGNORE INTO cache")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const run = bound.run.bind(bound);
            return {
              ...bound,
              async run() {
                if (insertFails > 0) {
                  insertFails -= 1;
                  throw new Error("one-shot twitter marker error");
                }
                return run();
              },
            };
          },
        } as D1PreparedStatement;
      });
      const preSendRes = await invoke(oneShotDb);
      expect(preSendRes.metadata).toContain("twitter-send-marker-write");
      expect(JSON.parse(preSendRes.metadata ?? "{}")).toMatchObject({
        channels: { twitter: { disposition: "retryable" } },
      });
      expect(classifyDigestFailure(preSendRes.metadata)).toBe("transient");
      expectIdle(postTw);
      expectOnce(enqTg); expectOnce(delTg); expect(insBinds(oneShotDb as MockD1Database)).toBeDefined();

      // Persistent queue insert failure leaves no durable retry marker -> fails closed as terminal-unsent/permanent.
      vi.clearAllMocks();
      const persistentDb = scenDb([{ match: "INSERT OR IGNORE INTO cache", rows: [], throwError: new Error("twitter marker down") }]);
      const persistentRes = await invoke(persistentDb);
      expect(persistentRes.metadata).toContain("twitter-send-marker-write");
      expect(JSON.parse(persistentRes.metadata ?? "{}")).toMatchObject({
        channels: { twitter: { disposition: "terminal-unsent" } },
      });
      expect(classifyDigestFailure(persistentRes.metadata)).toBe("permanent");
      expectIdle(postTw);

      // Post-send sent-state persistence failure stays terminal-unsent / permanent.
      vi.clearAllMocks();
      const postSendDb = scenDb([
        { match: "UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?", rows: [], runMeta: { changes: 1 } },
      ]);
      const origPrepare = postSendDb.prepare.bind(postSendDb);
      let updateCount = 0;
      vi.spyOn(postSendDb, "prepare").mockImplementation((sql: string) => {
        const stmt = origPrepare(sql);
        if (!sql.includes("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const run = bound.run.bind(bound);
            return {
              ...bound,
              async run() {
                updateCount += 1;
                if (updateCount >= 2) throw new Error("post-send ledger write lost");
                return run();
              },
            };
          },
        } as D1PreparedStatement;
      });
      const postSendRes = await invoke(postSendDb);
      expect(postSendRes.metadata).toContain("twitter-send-marker-write");
      expect(JSON.parse(postSendRes.metadata ?? "{}")).toMatchObject({
        channels: { twitter: { disposition: "terminal-unsent" } },
      });
      expect(classifyDigestFailure(postSendRes.metadata)).toBe("permanent");
      expectOnce(postTw);
    });

    it("keeps Telegram's immutable edition and retryable states durable", async () => {
      await invoke(scen.db, false, null, TG);
      expectEnqueued(scen.db, { editionKey: EDITION, digestKind: "daily", targetChatId: "tg-chat", message: expect.objectContaining({ title: "Calm Drift", extended: OK_EXT, html: expect.stringContaining("Daily #1") }) });
      vi.clearAllMocks();
      pendingDelivery("rate_limit", 45);
      expect((await invoke()).metadata).toContain("telegram: queued: pending");
      vi.clearAllMocks(); vm(enqTg).mockRejectedValueOnce(new Error("outbox down")); expect((await invoke()).metadata).toContain("telegram-outbox-write"); expectIdle(delTg);
      vi.clearAllMocks(); existingEdition("pending");
      expect((await invoke()).metadata).toContain("telegram-outbox-payload-mismatch");
    });

    it("does not degrade forced already-sent editions and leaves pending appendix actions uncommitted", async () => {
      existingEdition("sent");
      vm(delTg).mockResolvedValueOnce({ editionKey: EDITION, state: "sent", outcome: "skipped", chunksSent: 0, nextChunkIndex: 1, chunkCount: 1, errorClass: null, retryAfterSec: null });
      const res = await invoke(scen.db, true); expect(res.status, res.metadata).toBeUndefined(); expect(res.metadata).toContain("telegram: skipped: already-sent");
      const successActions = [{ key: "telegram:cemetery-snapshot", value: '["terrausd"]' }];
      vm(prepApp).mockResolvedValueOnce(appendix("<b>New Cemetery Entries</b>", "cemeteryDetected", successActions));
      pendingDelivery("server_error", null);
      expect((await invoke()).metadata).toContain("telegram: queued: pending"); expectEnqueued(scen.db, { successActions });
    });

    it("admits an hourly refresh only for unchanged mentioned grades and policy", async () => {
      const { checkDigestSafetyContextForDelivery } = await import("../../lib/digest-safety-context");
      const current = safeSrc([{ id: USDT_ID, overallGrade: "A", overallScore: 88 }]);
      vm(loadSafe).mockResolvedValue(current);
      const identity = { ...current.snapshot.safetyScoreIdentity, publicationGenerationId: "old" };
      const check = (grade: string, policyId = identity.policyId) => checkDigestSafetyContextForDelivery(
        scen.db, { ...BASE_SAFE, publishedAt: nowS() - 3600, identity: { ...identity, policyId } },
        undefined, nowS(), nowS() - 3500, [{ symbol: "USDT", grade }],
      );
      expect((await check("A")).kind).toBe("ok");
      expect((await check("B")).kind).toBe("stale");
      expect((await check("A", "previous")).kind).toBe("stale");
    });

    it("resumes a retryable X ledger and leaves the sent Telegram edition alone", async () => {
      const db = mkResDb([outbox({ state: "sent" }), first("SELECT value FROM cache WHERE key = ?", { value: js({ schemaVersion: 1, state: "failed", attempts: 1, createdAt: 1, updatedAt: 1 }) }), { match: "INSERT OR IGNORE INTO cache", rows: [] }, { match: "UPDATE cache SET value = ?", rows: [] }], { generated_at: 1_772_798_400, digest_text: "Stored digest body.", digest_title: "Stored Title", digest_extended: "Stored extended body.", digest_meta: js({ leadSignalId: "depeg:usdt-tether:active", lead: "depeg", coins: ["USDT"] }), input_data: js({ safetyContext: { status: "unavailable", expectedModel: "v9", identity: null, publishedAt: null, reason: "omitted" } }) });
      expect(await resDigest(db, CREDS, TG, validMap())).toMatchObject({ kind: "resumed", tweetStatus: "ok", telegramStatus: "outbox-sent", deliveryComplete: true });
      expect(postTw).toHaveBeenCalledWith("Stored Title\n\nStored digest body.", expect.any(Object), expect.any(String), undefined);
      expectIdle(prepApp); expectIdle(enqTg);
      expect(await resDigest(mockD1([storedDigest(null)]), CREDS, null, validMap())).toEqual({ kind: "no-publishable-digest" });
    });

    it.each(["pending", "sending", "sent", "execution_unknown", "failed_permanent"])("never regenerates an existing daily %s payload when the map changes", async (state) => {
      const db = mkResDb([outbox({ state })], { generated_at: 1_772_798_400, digest_text: "Stored copy.", digest_title: "Stored", digest_extended: "Stored extended.", input_data: js({ safetyContext: { status: "available" }, safetyMap: { manifest: { date: "2026-03-05" } } }) });
      expect(await resDigest(db, null, TG, validMap())).toMatchObject({ telegramStatus: `outbox-${state}`, deliveryComplete: state === "sent" });
      expectIdle(prepApp); expectIdle(enqTg); expectIdle(delTg);
    });

    it.each([null, js({ schemaVersion: 1, state: "execution_unknown", attempts: 1, createdAt: 1, updatedAt: 1 })])("refuses daily X resume without known retryable ledger evidence (%s)", async (v) => {
      const db = mkResDb([first("SELECT value FROM cache WHERE key = ?", v == null ? null : { value: v })]);
      expect(await resDigest(db, CREDS, null, null)).toMatchObject({ tweetStatus: "skipped: execution-unknown", deliveryComplete: false });
      expectIdle(postTw);
    });

    it("builds byte-identical new Telegram envelopes in generation and missing-outbox resume", async () => {
      const map = validMap(); vm(resMap).mockResolvedValueOnce(map);
      vm(prepApp).mockResolvedValue(appendix("<b>Tracking Changes</b>\nNewly tracked: USDC", "trackedDetected",
        [{ key: "telegram:tracked-stablecoins-snapshot", value: '["usdc-circle"]' }]));
      await invoke();
      const binds = scenarioBinds()!, orig = vm(enqTg).mock.calls[0]![1];
      vi.clearAllMocks();
      const db = mockD1([storedDigest({ generated_at: binds[0], digest_text: binds[1], digest_title: binds[2], input_data: binds[3], digest_extended: binds[4], digest_meta: binds[5] }), { match: "SELECT COUNT(*) as cnt FROM daily_digest", rows: [{ cnt: 1 }] }, outbox(null)]);
      await resDigest(db, null, TG, map);
      expectOnce(prepApp); expect(vm(enqTg).mock.calls[0]![1]).toEqual(orig);
    });

    it("preserves resume appendix failures and missing-credential diagnostics", async () => {
      const db = mkResDb([outbox(null)], { generated_at: nowS(), digest_text: "Stored", input_data: js({ safetyContext: BASE_SAFE }) });
      vm(prepApp).mockRejectedValueOnce(new Error("appendix store down"));
      expect(await resDigest(db, null, TG, null)).toMatchObject({ telegramStatus: "ok" });
      expectEnqueued(db, { message: expect.objectContaining({ appendixStart: undefined }), successActions: [] });
      expect(await resDigest(db, null, null, null, undefined, undefined, { twitterMissing: ["TWITTER_API_KEY"], telegramMissing: ["TELEGRAM_BOT_TOKEN"] })).toMatchObject({ tweetStatus: "skipped: no-creds", telegramStatus: "skipped: no-creds", deliveryComplete: false });
    });
  });

});
