import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetchStrict } from "@shared/test-utils/mock-fetch";
import {
  apiFetchHeaders,
  fetchWithRetry,
  preserveExistingJsonArrayOnFetchFailure,
} from "../lib/sync-from-api";
import { siteSessionHeaders, siteSessionCookie, isTrustedSiteSessionUrl } from "../lib/site-session";
import { verifySiteSessionToken } from "@shared/lib/site-session-token";
import { createTempRepoTracker } from "./helpers/test-state";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { API_ORIGIN } from "@shared/lib/runtime-origins";
import type { ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import type {
  PegSummaryResponse,
} from "@shared/types/peg";
import type {
  StablecoinListResponse,
} from "@shared/types/supply";
import type {
  StressSignalsAllResponse,
} from "@shared/types/stress";
import {
  assessSummary,
  buildCurrentMap,
  extractFindings,
  extractSidecarFindings,
  extractSummaryFindings,
  fetchJson,
  runAiSummaryStalenessCandidates,
  type Current,
} from "../maintenance/build-ai-summary-staleness-candidates";
import { buildMaintenanceApiRequest } from "../lib/maintenance-api";

const { cleanup, makeRoot } = createTempRepoTracker("pharos-sync-fallback");

describe("fetchWithRetry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    cleanup();
  });

  it("keeps site API credentials on trusted direct origins only", async () => {
    vi.stubEnv("DIGEST_API_KEY", "public-key");
    vi.stubEnv("SITE_API_SHARED_SECRET", "site-secret");
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "egress-test-key");
    expect([
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://api.pharos.watch/api/digest-archive" }),
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://attacker.example/api/digest-archive" }),
      await apiFetchHeaders([], { url: "https://attacker.example/_site-data/digest-archive" }),
    ]).toEqual([
      { Accept: "application/json", "X-API-Key": "public-key" },
      { Accept: "application/json" },
      { Accept: "application/json", Origin: "https://pharos.watch" },
    ]);
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "");
    expect([
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://site-api.pharos.watch/api/digest-archive" }),
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://pharos-watch-preview.workers.dev/api/digest-archive" }),
    ]).toEqual([
      { Accept: "application/json", "X-Pharos-Site-Proxy-Secret": "site-secret" },
      { Accept: "application/json" },
    ]);
    vi.stubEnv("SITE_API_SHARED_SECRET_TRUSTED_ORIGINS", "https://pharos-watch-preview.workers.dev");
    expect(await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://pharos-watch-preview.workers.dev/api/digest-archive" }))
      .toEqual({ Accept: "application/json", "X-Pharos-Site-Proxy-Secret": "site-secret" });
  });


  it.each(["", "automation-test-key"])("keeps site-data release reads browser-shaped (signing key: %s)", async (key) => {
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", key);
    vi.stubEnv("DIGEST_API_KEY", "public-key");
    vi.stubEnv("SITE_API_SHARED_SECRET", "site-secret");

    expect(
      await apiFetchHeaders(["DIGEST_API_KEY"], {
        url: "https://stablecoin-dashboard.pages.dev/_site-data/digest-archive",
      }),
    ).toEqual({
      Accept: "application/json",
      Origin: "https://pharos.watch",
      ...(key ? { "X-Pharos-Site-Session": expect.any(String), Cookie: expect.stringContaining("__Secure-pharos-session=") } : {}),
    });
    const direct = await apiFetchHeaders([], { url: "https://site-api.pharos.watch/api/stablecoins" });
    expect(Boolean(direct["X-Pharos-Site-Session"])).toBe(Boolean(key));
    expect(direct.Cookie).toBeUndefined();
  });

  it("caches automation tokens until under two minutes remain and scopes the browser cookie", async () => {
    const env = { SITE_SESSION_SIGNING_KEY: "helper-test-key" };
    const url = "https://pharos.watch";
    const first = await siteSessionHeaders(url, env, 1000);
    expect(await siteSessionHeaders(url, env, 1780)).toEqual(first);
    const renewed = await siteSessionHeaders(url, env, 1781);
    expect(renewed).not.toEqual(first);
    expect(await verifySiteSessionToken({ token: renewed["X-Pharos-Site-Session"], keys: [env.SITE_SESSION_SIGNING_KEY], nowSec: 1781 }))
      .toMatchObject({ ok: true, payload: { kind: "automation", iat: 1781, exp: 2681 } });
    expect(await siteSessionCookie(url, env, 1781)).toEqual({ name: "__Secure-pharos-session", value: renewed["X-Pharos-Site-Session"],
      path: "/_site-data", secure: true, httpOnly: true, sameSite: "Strict", expires: 1781 + 900 });
    expect(await siteSessionHeaders(url, {}, 1781)).toEqual({});
    expect(await siteSessionCookie(url, {}, 1781)).toBeNull();
    expect(await siteSessionHeaders(url, { SITE_SESSION_SIGNING_KEY: " " }, 1781)).toEqual({});
    expect(await siteSessionHeaders(url, { SITE_SESSION_SIGNING_KEY: "rotated-key" }, 1781)).not.toEqual(renewed);
    for (const target of ["https://ops.pharos.watch", "https://site-api.pharos.watch/api/health", "https://stablecoin-dashboard.pages.dev", "https://hash.stablecoin-dashboard.pages.dev", "http://localhost:3000", "http://127.0.0.1:3000"]) {
      expect(isTrustedSiteSessionUrl(target)).toBe(true);
      expect(await siteSessionCookie(target, env, 1781)).not.toBeNull();
    }
    for (const target of ["bad", "https://attacker.example/_site-data/stablecoins", "http://pharos.watch", "https://pharos.watch.attacker.example", "https://stablecoin-dashboard.pages.dev.attacker.example", "https://user@pharos.watch", "https://api.pharos.watch"]) {
      expect(isTrustedSiteSessionUrl(target)).toBe(false);
      expect(await siteSessionHeaders(target, env, 1781)).toEqual({});
      expect(await siteSessionCookie(target, env, 1781)).toBeNull();
    }
  });

  const healthUrl = "https://api.pharos.watch/api/health";
  const fetchHealth = (retry: Partial<Parameters<typeof fetchWithRetry>[2]> = {}, init: RequestInit = {}) =>
    fetchWithRetry(healthUrl, init, { logLabel: "test", backoffMs: [0], ...retry });

  it("cancels failed streams, aborts hung requests, and honors pre-aborted signals", async () => {
    let cancelled = false, calls = 0;
    vi.stubGlobal("fetch", async () => calls++ === 0 ? new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 }) : (expect(cancelled).toBe(true), new Response("ok")));
    expect(await (await fetchHealth()).text()).toBe("ok");

    const hung = vi.fn((_u: string, o: RequestInit) => new Promise<Response>((_r, rej) => o.signal?.addEventListener("abort", () => rej(o.signal?.reason), { once: true })));
    vi.stubGlobal("fetch", hung);
    await expect(fetchHealth({ timeoutMs: 10 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(hung).toHaveBeenCalledTimes(1);

    const c = new AbortController(), reason = new Error("caller stopped");
    c.abort(reason);
    const skipped = vi.fn();
    vi.stubGlobal("fetch", skipped);
    await expect(fetchWithRetry(healthUrl, { signal: c.signal }, { logLabel: "test" })).rejects.toBe(reason);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("stops during backoff without issuing another attempt", async () => {
    const c = new AbortController(), reason = new Error("caller stopped");
    let entered!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    vi.spyOn(console, "log").mockImplementation(() => entered());
    const f = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", f);
    const rejected = expect(fetchHealth({ backoffMs: [60_000] }, { signal: c.signal })).rejects.toMatchObject({ name: "AbortError", cause: reason });
    try { await started; c.abort(reason); await rejected; expect(f).toHaveBeenCalledTimes(1); } finally { c.abort(reason); }
  });

  it("handles transport retries, abort, and caller-declared status codes", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("connection reset")).mockResolvedValueOnce(new Response("recovered"));
    vi.stubGlobal("fetch", fetchMock);
    expect(await (await fetchHealth()).text()).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const finalError = new TypeError("last connection reset");
    const errMock = vi.fn().mockRejectedValueOnce(new TypeError("first")).mockRejectedValueOnce(finalError);
    vi.stubGlobal("fetch", errMock);
    await expect(fetchHealth({ attempts: 2 })).rejects.toBe(finalError);
    expect(errMock).toHaveBeenCalledTimes(2);

    const retryMock = mockFetchStrict([{ match: healthUrl, outcomes: [{ body: "", status: 403 }, { body: "ok", status: 200 }] }]);
    expect((await fetchHealth({ retryStatuses: [403] })).status).toBe(200);
    expect(retryMock).toHaveBeenCalledTimes(2);

    const noRetryMock = mockFetchStrict([{ match: healthUrl, body: "", status: 401 }]);
    expect((await fetchHealth({ retryStatuses: [403] })).status).toBe(401);
    expect(noRetryMock).toHaveBeenCalledTimes(1);
  });

  it.each([[[{ id: "existing" }], true], [[], false]] as const)("existing JSON fallback preserves non-empty arrays only (%j)", (entries, preserved) => {
    const outputPath = join(makeRoot(), "snapshot.json");
    writeFileSync(outputPath, JSON.stringify(entries));
    expect(preserveExistingJsonArrayOnFetchFailure({ allow: true, error: new Error("API returned 403"), label: "test-sync", outputPath: new URL(`file://${outputPath}`) })).toBe(preserved);
  });
});

function makeCurrent(overrides: Partial<Current> = {}): Current {
  return { name: "Test Coin", symbol: "TEST", overallGrade: null, overallScore: null, pegGrade: null, pegScore: null, backingGrade: null, backingScore: null, exitGrade: null, exitScore: null, controlGrade: null, controlScore: null, dewsBand: null, dewsScore: null, depegCount: null, weakestPillar: null, bindingCapSource: null, ...overrides };
}

describe("maintenance API access", () => {
  it("builds an authenticated request and rejects missing keys", () => {
    const request = buildMaintenanceApiRequest(API_PATHS.reportCardsV9(), "test-api-key");
    expect(request).toEqual({ url: `${API_ORIGIN}/api/report-cards/v9`, headers: { accept: "application/json", "X-API-Key": "test-api-key" } });
    expect(request.headers).not.toHaveProperty("Origin");
    expect(() => buildMaintenanceApiRequest(API_PATHS.events(), "  ")).toThrow("PHAROS_API_KEY is required");
  });
});

describe("AI summary V9 current-value projection", () => {
  const zeroCard = (id: string) => ({
    id, grade: "F", score: 0,
    pillars: { backing: { score: 0 }, exit: { score: 0 }, control: { score: 0 } },
  });

  it("does not turn a missing current grade into a not-rated mismatch", () => {
    expect(extractFindings("NR overall grade", makeCurrent())).toEqual([]);
    expect(extractFindings("NR at 42", makeCurrent({ overallGrade: "A", overallScore: 42 }))).toEqual([
      { kind: "overall-grade", claim: "NR at 42", claimed: "NR", current: "A", severity: "high" },
    ]);
  });


  it("joins supply buckets and zero-valued metrics by card ID, ignoring unrelated rows", () => {
    const cards = ["audit-zero", "audit-other"].map(zeroCard) as unknown as ReportCardsV9CurrentResponse["cards"];
    const peg = [
      { id: "audit-other", name: "Other", symbol: "OTHER", pegScore: 90, eventCount: 9 },
      { id: "unrelated", name: "Unrelated", symbol: "NO", pegScore: 99, eventCount: 99 },
      { id: "audit-zero", name: "Zero", symbol: "ZERO", pegScore: 0, eventCount: 0 },
    ] as unknown as PegSummaryResponse["coins"];
    const stress = {
      unrelated: { band: "DANGER", score: 99 },
      "audit-other": { band: "WATCH", score: 25 },
      "audit-zero": { band: "CALM", score: 0 },
    } as unknown as StressSignalsAllResponse["signals"];
    const supply = [
      { id: "unrelated", circulating: { peggedUSD: 999 } },
      { id: "audit-other", circulating: { peggedUSD: 11 } },
      { id: "audit-zero", circulating: { peggedUSD: 100, peggedEUR: 25 } },
    ] as unknown as StablecoinListResponse["peggedAssets"];
    const result = buildCurrentMap(cards, stress, peg, supply);
    expect([...result.keys()]).toEqual(["audit-zero", "audit-other"]);
    expect(result.get("audit-zero")).toEqual(makeCurrent({
      name: "Zero", symbol: "ZERO", overallGrade: "F", overallScore: 0,
      pegGrade: "F", pegScore: 0, backingGrade: "F", backingScore: 0,
      exitGrade: "F", exitScore: 0, controlGrade: "F", controlScore: 0,
      dewsBand: "CALM", dewsScore: 0, depegCount: 0, circulatingUsd: 125,
    }));
    expect(result.get("audit-other")).toMatchObject({
      name: "Other", symbol: "OTHER", pegScore: 90, depegCount: 9,
      dewsBand: "WATCH", dewsScore: 25, circulatingUsd: 11,
    });
  });

  it("falls back to card identity and null optional metrics when joins are missing", () => {
    const cards = [{
      ...zeroCard("audit-missing"),
      caps: [{ source: "parent" }, { source: "track-record" }], bindingCap: { source: "parent" },
      breakdowns: { backing: { components: [
        { source: "reserve-exposure", label: "USDC", wholeAssetWeight: 0.25 },
        { source: "reserve-exposure", label: "Unweighted", wholeAssetWeight: null },
        { source: "mechanism", label: "Backstop", wholeAssetWeight: 0.5 },
      ] } },
    }] as unknown as ReportCardsV9CurrentResponse["cards"];
    expect(buildCurrentMap(cards, {}, []).get("audit-missing")).toEqual(makeCurrent({
      name: "audit-missing", symbol: "", overallGrade: "F", overallScore: 0,
      backingGrade: "F", backingScore: 0, exitGrade: "F", exitScore: 0,
      controlGrade: "F", controlScore: 0,
      circulatingUsd: null,
      bindingCapSource: "parent", capSources: ["parent", "track-record"], reserveShares: [{ label: "USDC", pct: 25 }],
    }));
  });
  it("keeps unavailable circulation out of numeric drift but preserves observed-zero drift", () => {
    const cards = [zeroCard("audit-supply")] as unknown as ReportCardsV9CurrentResponse["cards"];
    for (const circulating of [{}, { peggedUSD: 0 }]) {
      const supply = [{ id: "audit-supply", circulating }] as unknown as StablecoinListResponse["peggedAssets"];
      const current = buildCurrentMap(cards, {}, [], supply).get("audit-supply")!;
      expect(current.circulatingUsd).toBe("peggedUSD" in circulating ? 0 : null);
      const findings = extractFindings("$20M in circulation", current);
      expect(extractFindings("$1.25 million remained in circulation", current)[0].claimed).toBe("1250000"); // xtusd-xt
      expect(findings.some((finding) => finding.kind === "volatile-dollar-claim")).toBe(true);
      expect(findings.some((finding) => finding.kind === "cross-chain-circulation-drift")).toBe("peggedUSD" in circulating);
    }
  });

});

describe("AI candidate body deadlines", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const endpoint = { apiPath: "/api/test", fixtureName: "test" };

  it.each([true, false])("aborts a stalled body at exactly 30 seconds (ok=%s)", async (ok) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      signal = init.signal;
      const body = () => {
        const { promise, reject } = Promise.withResolvers<unknown>();
        signal!.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
        return promise;
      };
      return { ok, status: ok ? 200 : 503, json: body, body: { cancel: body } };
    }));
    const result = fetchJson(endpoint, "fixture");
    const settled = vi.fn();
    void result.then(settled, settled);
    const rejected = expect(result).rejects.toThrow("body aborted");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns parsed success and rejects HTTP errors and malformed JSON", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const responses = [
      Response.json({ success: true }),
      new Response("unavailable", { status: 503 }),
      new Response("invalid"),
    ];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      signals.push(init.signal);
      return responses.shift();
    }));
    await expect(fetchJson(endpoint, "fixture")).resolves.toEqual({ success: true });
    await expect(fetchJson(endpoint, "fixture")).rejects.toThrow("Pharos /api/test HTTP 503");
    await expect(fetchJson(endpoint, "fixture")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AI summary claims", () => {
  it("flags a contradiction and clears the corrected weakest-pillar claim", () => {
    const current = makeCurrent({ weakestPillar: "exit" });
    expect(extractFindings("Economic control is the weakest pillar.", current)).toEqual([
      { kind: "weakest-pillar", claim: "Economic control is the weakest", claimed: "control", current: "exit", severity: "medium" },
    ]);
    expect(extractFindings("Exit is the weakest pillar.", current)).toEqual([]);
  });

  it("never compares a claim against an absent weakest pillar", () => {
    expect(extractFindings("Economic control is the weakest pillar.", makeCurrent())).toEqual([]);
  });

  const card = makeCurrent({
    backingScore: 60, exitScore: 90, controlScore: 60, weakestPillar: "backing",
    bindingCapSource: null, capSources: ["track-record"],
    reserveShares: [{ label: "Smart Allocator (DeFi)", pct: 51 }, { label: "TRX", pct: 43 }, { label: "USDC", pct: 6 }],
  });

  it.each([
    ["Backing is the strongest pillar.", "strongest-pillar"],
    ["Economic control leads the card.", "strongest-pillar"],
    ["The grade is held down by exit.", "weakest-pillar"],
    ["Exit is the lowest of the three.", "weakest-pillar"],
    ["The grade is held at a structural cap.", "retired-cap"],
    ["The rating reflects a wrapper limit.", "score-cap"],
    ["The track-record cap binds the grade.", "score-cap"],
    ["Smart Allocator under one-third", "reserve-share"],
    ["TRX at two-thirds", "reserve-share"],
    ["TRX at just over a quarter", "reserve-share"],
    ["USDC at a fifth", "reserve-share"],
    ["About 20% is held in TRX.", "reserve-share"],
    ["The basket is led by USDC.", "reserve-leader"],
    ["The shared basket holds mostly TRX alongside Smart Allocator.", "reserve-leader"],
  ])("flags a contradicted pillar, cap or reserve claim: %s", (text, kind) => {
    expect(extractFindings(text, card).map((finding) => finding.kind)).toEqual([kind]);
  });

  it.each<[string, string, string?, number?]>([
    ["invusd", "Three-quarters of measured reserve value sits in Inverse Finance's own staked governance token", "sINV collateral", 99],
    ["cusd-celo", "AUSD made up just over half"],
    ["ceur-celo", "AUSD at about half"],
    ["brlm-mento", "AUSD at just over half"],
    ["copm-mento", "AUSD at roughly half"],
    ["yousd-yield-optimizer", "17.1% of combined vault assets sat idle as USDC", "Yield Optimizer USD idle underlying", 5],
    ["usdaf-asymmetry", "scrvUSD (12.8%)", "scrvUSD"],
    ["usdt-tether", "bitcoin (4.4%)", "BTC"],
  ])("detects %s reserve drift", (_, text, label = "AUSD (Agora Dollar)", pct = 20.4) => {
    const reserveShares = [{ label, pct }, { label: "Other", pct: 100 - pct }];
    expect(assessSummary({ text }, { ...card, reserveShares })).toMatchObject({
      findings: [{ kind: "reserve-share" }], numericClaims: [{ outcome: "contradicted" }],
    });
  });

  it("separates swanusd-swan terms from reserve shares", () => {
    const text = "85% wstETH collateral factor, wstETH at 8.9%, 1% wstETH fee, wstETH LTV 50%, ratio 99% wstETH";
    const reserveShares = [{ label: "wstETH collateral", pct: 8.85 }, { label: "PSM", pct: 91.15 }];
    expect(assessSummary({ text }, { ...card, reserveShares })).toMatchObject({
      findings: [], numericClaims: [{ outcome: "matched" }],
    });
  });

  it("clears matching claims, tied pillars, single-slice reserves and years before holders", () => {
    for (const text of [
      "Exit is the strongest pillar.", "The grade is held down by economic control.",
      "The card carries a track-record cap.", "The basket is led by Smart Allocator.", "TRX is 40% of it.",
      "The basket holds mostly Smart Allocator alongside TRX.",
      "The reserve holds MOSTLY TRX and USDC.", "The lending sleeve holds mostly USDC.",
      "Inside the CDP branch, the basket holds mostly USDC alongside TRX.",
      "One sub-basket holds mostly USDC.", "The liquidity reserve holds mostly TRX.",
      "In 2026 holders redeemed at par.",
      "The Smart Allocator sleeve, more than a third of the book, is opaque.",
      "50% borrow limit on USDC, with the CDP branch a remainder led by USDC.",
      "Smart Allocator at least 51%, while TRX and USDC cover 20%.",
      "USDC under 20%, TRX over 20%.", "USDC no more than 20%.",
    ]) expect(extractFindings(text, card)).toEqual([]);
    const audit = assessSummary({ text: "About 20% is held in TRX." }, { ...card, reserveShares: [{ label: "TRX", pct: 100 }] });
    expect(audit.findings).toEqual([]);
    expect(audit.numericClaims[0].outcome).toBe("unadjudicated:insufficient-reserve-slices");
    expect(assessSummary({ text: "20% TRX" }, makeCurrent(), "missing-card").numericClaims[0].outcome).toBe("unadjudicated:missing-card");
  });

  it("filters repeated offline coin selections without touching the full report", async () => {
    const root = makeRoot();
    mkdirSync(join(root, "data"));
    mkdirSync(join(root, "agents"));
    const full = join(root, "agents/ai-summary-candidates.json");
    writeFileSync(full, "unchanged");
    const summary = { text: "Active." };
    writeFileSync(join(root, "data/ai-summaries.json"), JSON.stringify({ a: summary, b: summary, c: summary }));
    const args = ["--sidecars-only", "--coin", "a", "--coin", "c"];
    const run = (flags: string[]) => runAiSummaryStalenessCandidates(flags, { root });
    await expect(run(args)).rejects.toMatchObject({ exitCode: 2 });
    await expect(run([...args, "--output-json", full, "--output-md", "partial.md"])).rejects.toMatchObject({ exitCode: 2 });
    const result = await run([...args, "--output-json", "reports/partial.json", "--output-md", "partial.md"]);
    expect(result?.coverage.map(row => row.id)).toEqual(["a", "c"]);
    expect(result?.total).toBe(2);
    expect(readFileSync(full, "utf8")).toBe("unchanged");
    expect(JSON.parse(readFileSync(join(root, "reports/partial.json"), "utf8")).total).toBe(2);
  });

  it("checks sidecars, delisted/frozen lifecycle, new tokens, and offline sidecars-only mode", async () => {
    const sc = { newestDate: "2026-12-20", byDomain: { reserves: "2026-12-20" } };
    const mixed = { newestDate: "2026-12-06", byDomain: { risk: "2026-12-06", compliance: "2026-11-02" } };
    expect([extractSidecarFindings({ text: "x", factsAsOf: "2026-11-01" }, sc)[0]?.severity, extractSidecarFindings({ text: "x", factsAsOf: "2026-11-01" }, mixed)[0]?.severity, extractSidecarFindings({ text: "x" }, sc)[0]?.kind, extractSidecarFindings({ text: "x" }, sc, { status: "frozen" }).length, extractSidecarFindings({ text: "Active." }, undefined, { status: "delisted" })[0]?.kind, extractSidecarFindings({ text: "Delisted." }, undefined, { status: "delisted" }).length]).toEqual(["high", "medium", "missing-facts-as-of", 0, "delisted-missing-lifecycle-framing", 0]);
    const c = makeCurrent({ micaStatus: "authorized", chainCount: 8 });
    const factsAsOf = "2026-12-01";
    const grade = { token: "grade", placeholder: "{{grade}}", source: "report-card.grade", factsAsOf } as const;
    const mica = { token: "micaStatus", placeholder: "{{micaStatus}}", source: "compliance.mica-status", factsAsOf } as const;
    expect(extractSummaryFindings({ text: mica.placeholder, claimTokens: [mica] }, c, { sidecarsOnly: true })).toEqual([]);
    const audit = assessSummary({
      text: "MiCA non-compliant, deployed on 2 chains. {{grade}} {{micaStatus}} {{score}}",
      claimTokens: [grade, mica],
    }, c);
    expect(audit.tokens.map(t => t.status)).toEqual(["unavailable", "resolved", "invalid"]);
    expect(audit.findings.map(f => f.kind)).toEqual(["mica-status", "chain-count", "claim-token-unavailable", "claim-token-evidence"]);
    const root = makeRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    const x = { text: "Active. {{grade}} 60% USDC", updatedAt: factsAsOf, claimTokens: [grade] };
    writeFileSync(join(root, "data/ai-summaries.json"), JSON.stringify({ x }));
    const res = await runAiSummaryStalenessCandidates(["--sidecars-only"], { root });
    expect(res?.candidates[0]?.findings[0]?.kind).toBe("missing-facts-as-of");
    expect(res).toMatchObject({ autoClosedTokenClaims: 0, tokenCoverage: { unchecked: 1 }, numericCoverage: { unadjudicated: 1 } });
  });
});
