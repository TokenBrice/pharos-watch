import { afterEach, describe, expect, it, vi } from "vitest";
import type { DigestSafetyMapSummary } from "@shared/types/digest-safety-map-contract";
import {
  buildDigestSafetyMapCaptions,
  MAX_SAFETY_MAP_CARRY_FORWARD_DAYS,
  resolveDigestSafetyMap,
} from "../digest-safety-map";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { DIGEST_LLM_PROFILE_CACHE_KEYS, readDigestLlmProfiles, resolveDigestLlmProfile } from "../digest-llm-profile";
import {
  DIGEST_STYLE_GATE_MODE_CACHE_KEYS,
  resolveDigestStyleGateMode,
} from "../digest-style-gate";

const NOW_SEC = 1_777_000_000;
const DATE = "2026-04-25";
const DAY_SEC = 86_400;

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    date: DATE,
    asOfSec: NOW_SEC - 60,
    renderedAtSec: NOW_SEC - 30,
    edition: "daily",
    bytes: { png: 1_234_567 },
    ...overrides,
  };
}

function mapSummary(overrides: Record<string, unknown> = {}): DigestSafetyMapSummary {
  return {
    date: DATE,
    asOfSec: NOW_SEC - 60,
    methodologyVersion: "v9.1",
    gradedCount: 318,
    notRatedCount: 7,
    totalMcapUsd: 100_000_000_000,
    floorMcapByTier: { a: 4_700_000_000, other: 2_400_000_000 },
    tiers: [
      { tier: "A", range: "80-100", count: 13, mcapUsd: 81_800_000_000, sharePct: 81.8, leaders: [] },
      { tier: "B", range: "60-79", count: 41, mcapUsd: 7_000_000_000, sharePct: 7, leaders: [] },
      { tier: "C", range: "40-59", count: 133, mcapUsd: 3_000_000_000, sharePct: 3, leaders: [] },
      { tier: "D", range: "20-39", count: 75, mcapUsd: 5_000_000_000, sharePct: 5, leaders: [] },
      { tier: "F", range: "0-19", count: 56, mcapUsd: 3_200_000_000, sharePct: 3.2, leaders: [] },
    ],
    ...overrides,
  };
}

describe("digest Safety Score map resolution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the dated image only after a current manifest and successful HEAD", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/safety-scores/map.json")) {
        return new Response(JSON.stringify(manifest()), { status: 200 });
      }
      expect(init?.method).toBe("HEAD");
      return new Response(null, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await resolveDigestSafetyMap(DATE, NOW_SEC);
    expect(result).toMatchObject({
      kind: "available",
      imageUrl: `https://pharos.watch/safety-scores/map.png?date=${DATE}`,
      freshness: "current",
      ageDays: 0,
    });
    expect(result.kind === "available" ? result.manifest.mapSummary : null).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    [1, "2026-04-24"],
    [MAX_SAFETY_MAP_CARRY_FORWARD_DAYS, "2026-04-23"],
  ])("carries a map forward by %i UTC day(s)", async (ageDays, manifestDate) => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/safety-scores/map.json")) {
        return new Response(JSON.stringify(manifest({ date: manifestDate })), { status: 200 });
      }
      expect(url).toBe(`https://pharos.watch/safety-scores/map.png?date=${manifestDate}`);
      expect(init?.method).toBe("HEAD");
      return new Response(null, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await resolveDigestSafetyMap(DATE, NOW_SEC);

    expect(result).toMatchObject({
      kind: "available",
      imageUrl: `https://pharos.watch/safety-scores/map.png?date=${manifestDate}`,
      freshness: "carried-forward",
      ageDays,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects a manifest beyond the carry-forward window without probing its image", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify(manifest({ date: "2026-04-22" })), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(resolveDigestSafetyMap(DATE, NOW_SEC)).resolves.toEqual({
      kind: "unavailable",
      reason: "manifest-too-old",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects a future-dated manifest rather than carrying it backward", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify(manifest({ date: "2026-04-26" })), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(resolveDigestSafetyMap(DATE, NOW_SEC)).resolves.toEqual({
      kind: "unavailable",
      reason: "manifest-too-old",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the image available without prose when mapSummary is malformed", async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(manifest({
        mapSummary: mapSummary({ tiers: [{ tier: "A", count: "13" }] }),
      })), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { "Content-Type": "image/png" } }));
    vi.stubGlobal("fetch", fetchSpy);

    const result = await resolveDigestSafetyMap(DATE, NOW_SEC);

    expect(result).toMatchObject({
      kind: "available",
      imageUrl: `https://pharos.watch/safety-scores/map.png?date=${DATE}`,
    });
    expect(result.kind === "available" ? result.manifest.mapSummary : null).toBeUndefined();
  });

  it("builds computed channel captions from a valid mapSummary", async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(manifest({ mapSummary: mapSummary() })), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { "Content-Type": "image/png" } }));
    vi.stubGlobal("fetch", fetchSpy);

    const result = await resolveDigestSafetyMap(DATE, NOW_SEC);
    expect(result.kind).toBe("available");
    if (result.kind !== "available") return;

    const captions = buildDigestSafetyMapCaptions(result.manifest.mapSummary, "current", 0);
    expect(captions).toEqual({
      tweetHook: "See the map.",
      telegramAppendixHtml: [
        "<b>Today’s map</b>",
        "Graded supply: $100B across 318 coins (incl. variants; tokenized funds are not graded)",
        "A tier: 13 coins · 81.8%",
        "C/D/F tiers: 264 coins · 11.2%",
      ].join("\n"),
    });
    expect(captions?.tweetHook.length).toBeLessThan(60);
  });

  it("labels a carried-forward caption with the map's actual date", () => {
    const summary = mapSummary({ date: "2026-04-24" });

    expect(buildDigestSafetyMapCaptions(summary, "carried-forward", 1)).toEqual({
      tweetHook: "See the 24 Apr map.",
      telegramAppendixHtml: [
        "<b>24 Apr map</b>",
        "Graded supply: $100B across 318 coins (incl. variants; tokenized funds are not graded)",
        "A tier: 13 coins · 81.8%",
        "C/D/F tiers: 264 coins · 11.2%",
      ].join("\n"),
    });
  });

  it("emits no captions without a valid mapped summary", () => {
    expect(buildDigestSafetyMapCaptions(undefined, "current", 0)).toBeNull();
    expect(buildDigestSafetyMapCaptions(mapSummary({ totalMcapUsd: 0 }), "current", 0)).toBeNull();
    expect(buildDigestSafetyMapCaptions(mapSummary({ tiers: [] }), "current", 0)).toBeNull();
  });

  it.each([
    [manifest({ asOfSec: NOW_SEC - (MAX_SAFETY_MAP_CARRY_FORWARD_DAYS + 1) * DAY_SEC }), "manifest-data-stale"],
    [manifest({ asOfSec: NOW_SEC + 1 }), "manifest-data-stale"],
    [manifest({ edition: "monthly" }), "manifest-invalid"],
  ])("omits a map that violates the publication contract", async (body, reason) => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { "Content-Type": "image/png" } }));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(resolveDigestSafetyMap(DATE, NOW_SEC)).resolves.toEqual({ kind: "unavailable", reason });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("omits a map when the dated image is absent", async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(manifest()), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(resolveDigestSafetyMap(DATE, NOW_SEC)).resolves.toEqual({
      kind: "unavailable",
      reason: "image-http-404",
    });
  });

  it("uses an independent 8-second timeout for each phase", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const phaseSignals: AbortSignal[] = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      phaseSignals.push(init?.signal as AbortSignal);
      if (String(input).endsWith("/safety-scores/map.json")) {
        return new Response(JSON.stringify(manifest()), { status: 200 });
      }
      return new Response(null, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchSpy);

    await resolveDigestSafetyMap(DATE, NOW_SEC);

    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 8_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 8_000);
    expect(phaseSignals[0]).toBeDefined();
    expect(phaseSignals[1]).toBeDefined();
    expect(phaseSignals[0]).not.toBe(phaseSignals[1]);
  });

  it("rethrows a caller abort instead of converting it to unavailable", async () => {
    const controller = new AbortController();
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      throw new DOMException("caller cancelled", "AbortError");
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(resolveDigestSafetyMap(DATE, NOW_SEC, controller.signal)).rejects.toThrow("caller cancelled");
  });
});

function cacheDb(values: Record<string, string>): D1Database {
  return mockD1(Object.values(DIGEST_LLM_PROFILE_CACHE_KEYS).map((key) => ({
    match: "FROM cache WHERE key",
    matchBinds: [key],
    rows: values[key] === undefined ? [] : [{ value: values[key], updated_at: 1 }],
    first: values[key] === undefined ? null : { value: values[key], updated_at: 1 },
    allowUnused: true,
  })));
}

describe("digest LLM profile", () => {
  it("reads each kind independently and defaults to standard", async () => {
    const db = cacheDb({ [DIGEST_LLM_PROFILE_CACHE_KEYS.weekly]: "heavy" });
    await expect(resolveDigestLlmProfile(db, "daily")).resolves.toBe("standard");
    await expect(resolveDigestLlmProfile(db, "weekly")).resolves.toBe("heavy");
    await expect(readDigestLlmProfiles(db)).resolves.toEqual({ daily: "standard", weekly: "heavy" });
  });

  it("treats an invalid stored value as standard", async () => {
    const db = cacheDb({ [DIGEST_LLM_PROFILE_CACHE_KEYS.daily]: "turbo" });
    await expect(resolveDigestLlmProfile(db, "daily")).resolves.toBe("standard");
  });

  it("falls back to standard when the scheduled read fails, but propagates cancellation", async () => {
    const failing = { prepare: () => { throw new Error("D1 unavailable"); } } as unknown as D1Database;
    await expect(resolveDigestLlmProfile(failing, "daily")).resolves.toBe("standard");
    const controller = new AbortController();
    controller.abort();
    await expect(resolveDigestLlmProfile(failing, "daily", controller.signal)).rejects.toThrow();
    await expect(readDigestLlmProfiles(failing)).rejects.toThrow("D1 unavailable");
  });
});

function modeTable(kind: "daily" | "weekly", value: string | null) {
  return {
    match: "SELECT value, updated_at FROM cache WHERE key = ?",
    matchBinds: [DIGEST_STYLE_GATE_MODE_CACHE_KEYS[kind]],
    rows: [],
    first: value == null ? null : { value, updated_at: 1_777_590_000 },
  };
}

describe("digest style gate mode resolution", () => {
  it("fails an invalid daily value to shadow without changing valid weekly enforce", async () => {
    const db = mockD1([
      modeTable("daily", "blocking"),
      modeTable("weekly", "enforce"),
    ]);

    await expect(resolveDigestStyleGateMode(db, "daily")).resolves.toBe("shadow");
    await expect(resolveDigestStyleGateMode(db, "weekly")).resolves.toBe("enforce");
  });

  it("fails a missing weekly value to shadow without changing valid daily enforce", async () => {
    const db = mockD1([
      modeTable("daily", "enforce"),
      modeTable("weekly", null),
    ]);

    await expect(resolveDigestStyleGateMode(db, "daily")).resolves.toBe("enforce");
    await expect(resolveDigestStyleGateMode(db, "weekly")).resolves.toBe("shadow");
  });

  it.each(["daily", "weekly"] as const)("propagates a %s D1 read failure rather than defaulting to shadow", async (kind) => {
    const error = new Error("D1 read failed");
    const db = mockD1([{ ...modeTable(kind, null), throwError: error }]);
    await expect(resolveDigestStyleGateMode(db, kind)).rejects.toThrow(error);
  });
});
