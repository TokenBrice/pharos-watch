import { writeFileSync } from "node:fs";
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
  buildCurrentMap,
  extractFindings,
  fetchJson,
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

  it("keeps the site API credential off untrusted or unresolved API reads", async () => {
    vi.stubEnv("DIGEST_API_KEY", "public-key");
    vi.stubEnv("SITE_API_SHARED_SECRET", "site-secret");
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "egress-test-key");

    expect(await apiFetchHeaders(["DIGEST_API_KEY"])).toEqual({
      Accept: "application/json",
      "X-API-Key": "public-key",
    });
    expect(await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://attacker.example/api/digest-archive" })).toEqual({
      Accept: "application/json",
      "X-API-Key": "public-key",
    });
    expect(await apiFetchHeaders([], { url: "https://attacker.example/_site-data/digest-archive" })).toEqual({
      Accept: "application/json", Origin: "https://pharos.watch",
    });
  });

  it("adds the site API credential only for trusted direct site API reads", async () => {
    vi.stubEnv("SITE_SESSION_SIGNING_KEY", "");
    vi.stubEnv("DIGEST_API_KEY", "public-key");
    vi.stubEnv("SITE_API_SHARED_SECRET", "site-secret");

    expect(await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://site-api.pharos.watch/api/digest-archive" })).toEqual({
      Accept: "application/json",
      "X-Pharos-Site-Proxy-Secret": "site-secret",
    });
    expect(
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://pharos-watch-preview.workers.dev/api/digest-archive" }),
    ).toEqual({
      Accept: "application/json",
      "X-API-Key": "public-key",
    });

    vi.stubEnv("SITE_API_SHARED_SECRET_TRUSTED_ORIGINS", "https://pharos-watch-preview.workers.dev");
    expect(
      await apiFetchHeaders(["DIGEST_API_KEY"], { url: "https://pharos-watch-preview.workers.dev/api/digest-archive" }),
    ).toEqual({
      Accept: "application/json",
      "X-Pharos-Site-Proxy-Secret": "site-secret",
    });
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

  it("cancels a failed streaming body before retrying", async () => {
    let cancelled = false;
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      if (calls++ === 0) {
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 });
      }
      expect(cancelled).toBe(true);
      return new Response("ok");
    });
    const response = await fetchHealth();
    expect(await response.text()).toBe("ok");
  });

  it("aborts a hung fetch at the overall deadline without retrying", async () => {
    const fetchMock = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchHealth({ timeoutMs: 10 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an already-aborted caller with its reason before fetching", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    controller.abort(reason);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchWithRetry(healthUrl, { signal: controller.signal }, {
      logLabel: "test",
    })).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops during backoff without issuing another attempt", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    let enteredBackoff!: () => void;
    const backoffStarted = new Promise<void>((resolve) => { enteredBackoff = resolve; });
    vi.spyOn(console, "log").mockImplementation(() => { enteredBackoff(); });
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = fetchHealth({ backoffMs: [60_000] }, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError", cause: reason });
    try {
      await backoffStarted;
      controller.abort(reason);
      await rejected;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort(reason);
    }
  });

  it("recovers from a transport exception", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(new Response("recovered"));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchHealth();
    expect(await response.text()).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves the final transport error at the configured attempt bound", async () => {
    const finalError = new TypeError("last connection reset");
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("first connection reset"))
      .mockRejectedValueOnce(finalError);
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchHealth({ attempts: 2 })).rejects.toBe(finalError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries caller-declared transient statuses", async () => {
    const fetchMock = mockFetchStrict([{
      match: healthUrl,
      outcomes: [
        { body: "", status: 403 },
        { body: "ok", status: 200 },
      ],
    }]);

    const response = await fetchHealth({ retryStatuses: [403] });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry undeclared client errors", async () => {
    const fetchMock = mockFetchStrict([{
      match: healthUrl,
      body: "",
      status: 401,
    }]);

    const response = await fetchHealth({ retryStatuses: [403] });

    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });


  it.each([
    ["preserves a valid existing JSON array after a release-time fetch failure", [{ id: "existing" }], true],
    ["rejects the existing-data fallback when the checked-in JSON is empty", [], false],
  ] as const)("%s", (_name, entries, preserved) => {
    const outputPath = join(makeRoot(), "snapshot.json");
    writeFileSync(outputPath, JSON.stringify(entries));
    expect(preserveExistingJsonArrayOnFetchFailure({
      allow: true,
      error: new Error("API returned 403"),
      label: "test-sync",
      outputPath: new URL(`file://${outputPath}`),
    })).toBe(preserved);
  });
});

function makeCurrent(overrides: Partial<Current> = {}): Current {
  return {
    name: "Test Coin",
    symbol: "TEST",
    overallGrade: null,
    overallScore: null,
    pegGrade: null,
    pegScore: null,
    backingGrade: null,
    backingScore: null,
    exitGrade: null,
    exitScore: null,
    controlGrade: null,
    controlScore: null,
    dewsBand: null,
    dewsScore: null,
    depegCount: null,
    weakestPillar: null,
    bindingCapSource: null,
    ...overrides,
  };
}

describe("maintenance API access", () => {
  it("builds an authenticated request to the public API", () => {
    const request = buildMaintenanceApiRequest(API_PATHS.reportCardsV9(), "test-api-key");

    expect(request).toEqual({
      url: `${API_ORIGIN}/api/report-cards/v9`,
      headers: {
        accept: "application/json",
        "X-API-Key": "test-api-key",
      },
    });
    expect(request.headers).not.toHaveProperty("Origin");
  });

  it("rejects live requests without an API credential", () => {
    expect(() => buildMaintenanceApiRequest(API_PATHS.events(), "  ")).toThrow(
      "PHAROS_API_KEY is required",
    );
  });
});

describe("AI summary V9 current-value projection", () => {

  it("does not turn a missing current grade into a not-rated mismatch", () => {
    expect(extractFindings("NR overall grade", makeCurrent())).toEqual([]);
    expect(extractFindings("NR at 42", makeCurrent({ overallGrade: "A", overallScore: 42 }))).toEqual([
      { kind: "overall-grade", claim: "NR at 42", claimed: "NR", current: "A", severity: "high" },
    ]);
  });


  it("joins supply buckets and zero-valued metrics by card ID, ignoring unrelated rows", () => {
    const cards = ["audit-zero", "audit-other"].map((id) => ({
      id, grade: "F", score: 0,
      pillars: { backing: { score: 0 }, exit: { score: 0 }, control: { score: 0 } },
    })) as unknown as ReportCardsV9CurrentResponse["cards"];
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
      id: "audit-missing", grade: "F", score: 0,
      pillars: { backing: { score: 0 }, exit: { score: 0 }, control: { score: 0 } },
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
    const cards = [{ id: "audit-supply", grade: "F", score: 0,
      pillars: { backing: { score: 0 }, exit: { score: 0 }, control: { score: 0 } },
    }] as unknown as ReportCardsV9CurrentResponse["cards"];
    for (const circulating of [{}, { peggedUSD: 0 }]) {
      const supply = [{ id: "audit-supply", circulating }] as unknown as StablecoinListResponse["peggedAssets"];
      const current = buildCurrentMap(cards, {}, [], supply).get("audit-supply")!;
      expect(current.circulatingUsd).toBe("peggedUSD" in circulating ? 0 : null);
      const findings = extractFindings("$20M in circulation", current);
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
      return { ok, status: ok ? 200 : 503, json: body, text: body };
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
    await expect(fetchJson(endpoint, "fixture")).rejects.toThrow("GET /api/test -> 503 unavailable");
    await expect(fetchJson(endpoint, "fixture")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AI summary weakest-pillar claims", () => {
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
    ["The Smart Allocator sleeve, more than a third of the book, is opaque.", "reserve-share"],
    ["About 20% is held in TRX.", "reserve-share"],
    ["The basket is led by USDC.", "reserve-leader"],
  ])("flags a contradicted pillar, cap or reserve claim: %s", (text, kind) => {
    expect(extractFindings(text, card).map((finding) => finding.kind)).toEqual([kind]);
  });

  it("clears matching claims, tied pillars, single-slice reserves and years before holders", () => {
    for (const text of [
      "Exit is the strongest pillar.", "The grade is held down by economic control.",
      "The card carries a track-record cap.", "The basket is led by Smart Allocator.", "TRX is 40% of it.",
      "In 2026 holders redeemed at par.",
    ]) expect(extractFindings(text, card)).toEqual([]);
    expect(extractFindings("About 20% is held in TRX.", { ...card, reserveShares: [{ label: "TRX", pct: 100 }] })).toEqual([]);
  });
});
