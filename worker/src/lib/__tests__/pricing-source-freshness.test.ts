import { afterEach, describe, expect, it, vi } from "vitest";
import {
  validateCompositePricingSourceFreshness,
  validatePricingSourceFreshness,
} from "../pricing-source-freshness";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import {
  applyNonOkProviderDiagnostic,
  buildBlockedProviderDiagnostic,
  buildPricingProviderDiagnostic,
  recoverProviderOnNoCandidates,
} from "../pricing-provider-lifecycle";
import {
  appendPricingAssetAttempts,
  createPricingAssetAttempt,
  MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC,
  type PricingProviderAttemptDiagnostic,
  readResponseSnippet,
} from "../pricing-provider-diagnostics";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import {
  BINANCE_ENVIRONMENT_BLOCK_TTL_SEC,
  readProviderAvailability,
  recordProviderEnvironmentAvailable,
  recordProviderEnvironmentBlocked,
} from "../pricing-provider-runtime-state";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";

const expectFreshness = (source: string, observedAt: number | null) => expect(validatePricingSourceFreshness({
  source,
  observedAt,
  nowSec: 1_800_000_000,
}));

describe("pricing source freshness", () => {
  it("accepts the trusted-age boundary but rejects the next second", () => {
    const input = { source: "bitstamp", nowSec: 1_800_000_000 };
    expect(validatePricingSourceFreshness({ ...input, observedAt: input.nowSec - 600 }).accepted).toBe(true);
    expect(validatePricingSourceFreshness({ ...input, observedAt: input.nowSec - 601 })).toMatchObject({
      accepted: false, reason: "stale_observed_at", ageSec: 601,
    });
  });

  it.each([undefined, 0])("honors the future-skew boundary with override %s", (maxFutureSkewSec) => {
    const input = { source: "pyth", nowSec: 1_800_000_000, maxFutureSkewSec };
    const boundary = input.nowSec + (maxFutureSkewSec ?? 600);
    expect(validatePricingSourceFreshness({ ...input, observedAt: boundary }).accepted).toBe(true);
    expect(validatePricingSourceFreshness({ ...input, observedAt: boundary + 1 })).toMatchObject({
      accepted: false, reason: "future_observed_at",
    });
  });

  it("lets callers require timestamps on otherwise optional sources", () => {
    expect(validatePricingSourceFreshness({ source: "coingecko", requireObservedAt: true })).toMatchObject({
      accepted: false, reason: "missing_observed_at",
    });
  });

  it("accepts fresh composites while preserving an explicit observed-at mode", () => {
    expect(validateCompositePricingSourceFreshness({
      source: "coingecko+pyth", nowSec: 1_800_000_000, observedAt: 1_799_999_700,
      observedAtMode: "unknown",
    })).toEqual({ accepted: true, observedAt: 1_799_999_700, observedAtMode: "unknown" });
  });
  it("accepts a fresh upstream-observed CEX source", () => {
    const decision = validatePricingSourceFreshness({
      source: "coinbase",
      observedAt: 1_800_000_000,
      nowSec: 1_800_000_120,
    });

    expect(decision).toEqual({
      accepted: true,
      observedAt: 1_800_000_000,
      observedAtMode: "upstream",
    });
  });

  it("rejects stale and future-skewed timestamps using registry source windows", () => {
    expectFreshness("bitstamp", 1_799_999_000).toMatchObject({
      accepted: false,
      reason: "stale_observed_at",
      maxAgeSec: 600,
    });

    expectFreshness("pyth", 1_800_001_000).toMatchObject({
      accepted: false,
      reason: "future_observed_at",
      maxFutureSkewSec: 600,
    });
  });

  it("requires observed-at metadata for sources whose registry default is upstream", () => {
    expectFreshness("coinbase", null).toMatchObject({
      accepted: false,
      reason: "missing_observed_at",
    });
  });

  it("rejects unknown and invalid source observations before freshness checks", () => {
    expectFreshness("made-up-source", 1_800_000_000).toEqual({
      accepted: false,
      reason: "unknown_source",
      source: "made-up-source",
      observedAt: 1_800_000_000,
    });

    expectFreshness("coingecko", -1).toEqual({
      accepted: false,
      reason: "invalid_observed_at",
      source: "coingecko",
      observedAt: null,
    });
  });

  it("accepts optional local-fetch sources without observed-at metadata", () => {
    expectFreshness("coingecko", null).toEqual({
      accepted: true,
      observedAt: null,
      observedAtMode: "local_fetch",
    });
  });

  it("requires observed-at metadata for DefiLlama list prices before applying its staleness window", () => {
    expect(validatePricingSourceFreshness({
      source: "defillama-list",
      observedAt: null,
      observedAtMode: "unknown",
      nowSec: 1_800_000_000,
    })).toMatchObject({
      accepted: false,
      reason: "missing_observed_at",
    });

    expect(validatePricingSourceFreshness({
      source: "defillama-list",
      observedAt: 1_799_999_000,
      observedAtMode: "unknown",
      nowSec: 1_800_000_000,
    })).toMatchObject({
      accepted: false,
      reason: "stale_observed_at",
      maxAgeSec: 900,
    });
  });

  it("validates every component of composite source labels against the strictest component", () => {
    expect(validateCompositePricingSourceFreshness({
      source: "coingecko+pyth",
      observedAt: 1_799_999_650,
      observedAtMode: "upstream",
      nowSec: 1_800_000_000,
      requireObservedAt: true,
    })).toMatchObject({
      accepted: false,
      reason: "stale_observed_at",
      source: "pyth",
      maxAgeSec: 300,
    });
  });

  it("rejects empty composite source labels", () => {
    expect(validateCompositePricingSourceFreshness({
      source: " + ",
      observedAt: 1_800_000_000,
      nowSec: 1_800_000_000,
    })).toEqual({
      accepted: false,
      reason: "unknown_source",
      source: " + ",
      observedAt: 1_800_000_000,
    });
  });
});

describe("pricing provider lifecycle helpers", () => {
  it("bounds and sanitizes asset-attributable pricing attempts", () => {
    const attempts = Array.from({ length: MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC + 5 }, (_, index) => (
      createPricingAssetAttempt({
        assetId: `asset-${index}\nsecret`,
        adapter: "coinmarketcap\tadapter",
        target: `slug:asset-${index}`,
        state: "attempted",
        result: "unresolved",
        candidateAt: 1_800_000_000.9,
      })
    ));
    const bounded: typeof attempts = [];

    appendPricingAssetAttempts(bounded, attempts);

    expect(bounded).toHaveLength(MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC);
    expect(bounded[0]).toMatchObject({
      assetId: "asset-0secret",
      adapter: "coinmarketcapadapter",
      candidateAt: 1_800_000_000,
      replaySafe: false,
    });
  });

  it("builds blocked diagnostics with a normalized rejection count", () => {
    expect(buildBlockedProviderDiagnostic({
      source: "coinmarketcap",
      stage: "fallback",
      endpoint: "pro-api.coinmarketcap.com/v1/cryptocurrency/category",
      candidateCount: 3,
    }, "CoinMarketCap circuit open")).toMatchObject({
      source: "coinmarketcap",
      stage: "fallback",
      ok: false,
      success: false,
      candidateCount: 3,
      errorClass: "blocked",
      errorMessage: "CoinMarketCap circuit open",
      rejectionReasonCounts: { blocked: 1 },
    });
  });

  it("captures non-OK snippets and rejection counts", async () => {
    const diagnostic = buildPricingProviderDiagnostic({
      source: "dexscreener-search",
      stage: "fallback",
      endpoint: "api.dexscreener.com/latest/dex/search",
      candidateCount: 1,
    }, {
      status: 403,
      ok: false,
    });

    await expect(applyNonOkProviderDiagnostic(
      diagnostic,
      new Response("blocked by provider", { status: 403 }),
    )).resolves.toMatchObject({
      status: 403,
      ok: false,
      success: false,
      snippet: "blocked by provider",
      rejectionReasonCounts: { "non-ok": 1 },
    });
  });

  it("does not publish a no-candidate success when the circuit row was unreadable", async () => {
    const db = mockD1([matchRows("cache", [{ key: "circuit:dexscreener-prices", value: "not-json", updated_at: 100 }])]);
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    await recoverProviderOnNoCandidates({
      db,
      circuitSource: "dexscreener-prices",
      diagnostic: {
        source: "dexscreener-exact",
        stage: "no-candidates",
        endpoint: "api.dexscreener.com/tokens/v1",
      },
      diagnostics,
    });

    // A corrupt read is not a provider verdict; the repaired open row must wait
    // for the measured half-open probe instead of closing on an invented success.
    expect(diagnostics).toEqual([]);
    const writes = db.getHistory().filter((entry) => entry.sql.includes("INSERT INTO cache"));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.binds[0]).toBe("circuit:dexscreener-prices");
    expect(JSON.parse(String(writes[0]?.binds[1]))).toMatchObject({
      state: "open",
      lastSuccessAt: null,
    });
  });
});

const fixtures = createLatestSchemaFixtureTracker();

function makeDb(row: Record<string, unknown> | null = null) {
  const run = vi.fn(async () => ({ meta: { changes: 1 } }));
  const first = vi.fn(async () => row);
  const bind = vi.fn(() => ({ run, first }));
  const prepare = vi.fn(() => ({ bind }));
  return { db: makeNoopD1({ prepare }), prepare, bind, first, run };
}

describe("pricing provider runtime state", () => {
  afterEach(() => fixtures.closeAll());

  it("allows fetches when no runtime block exists", async () => {
    const { db } = makeDb();

    await expect(readProviderAvailability(db, "binance", 1_000)).resolves.toEqual({
      shouldFetch: true,
      probeOnly: false,
      blockedStatus: null,
      blockedStatuses: null,
      nextProbeAt: null,
    });
  });

  it("persists blocking, TTL probing and recovery independently per provider", async () => {
    const { db } = fixtures.open();
    const available = { shouldFetch: true, probeOnly: false, blockedStatus: null, blockedStatuses: null, nextProbeAt: null };
    await recordProviderEnvironmentAvailable(db, "binance", 900);
    expect(await readProviderAvailability(db, "binance", 900)).toEqual(available);
    await recordProviderEnvironmentBlocked(db, "binance", 403, 1_000);
    await recordProviderEnvironmentBlocked(db, "coinbase", 451, 1_001);
    const probeAt = 1_000 + BINANCE_ENVIRONMENT_BLOCK_TTL_SEC;
    expect(await readProviderAvailability(db, "binance", probeAt - 1)).toEqual({
      shouldFetch: false, probeOnly: false, blockedStatus: 403, blockedStatuses: [403], nextProbeAt: probeAt,
    });
    expect(await readProviderAvailability(db, "binance", probeAt)).toEqual({
      shouldFetch: true, probeOnly: true, blockedStatus: 403, blockedStatuses: [403], nextProbeAt: probeAt,
    });
    await recordProviderEnvironmentAvailable(db, "binance", probeAt);
    expect(await readProviderAvailability(db, "binance", probeAt)).toEqual(available);
    expect(await readProviderAvailability(db, "coinbase", probeAt)).toEqual({
      shouldFetch: false, probeOnly: false, blockedStatus: 451, blockedStatuses: [451], nextProbeAt: probeAt + 1,
    });
  });

  it("keeps mixed host statuses and discards a set that a pre-0334 writer left stale", async () => {
    const { db } = fixtures.open(), read = () => readProviderAvailability(db, "binance", 1_001);
    await recordProviderEnvironmentBlocked(db, "binance", [451, 403, 451], 1_000);
    expect(await read()).toMatchObject({ shouldFetch: false, blockedStatus: null, blockedStatuses: [403, 451] });
    for (const [status, statuses] of [[403, "[403,451]"], [null, "[403]"], [403, null], [403, "[]"], [403, "{"], [403, '["403"]'],
      [200, "[200]"], [null, "[200,403]"], [null, "[-2,700]"]] as const) {
      await db.prepare("UPDATE pricing_provider_runtime_state SET blocked_status = ?, blocked_statuses = ?").bind(status, statuses).run();
      expect(await read()).toMatchObject({ shouldFetch: false, blockedStatus: status, blockedStatuses: null });
    }
  });

  it("clears the host status set on recovery", async () => {
    const { db } = fixtures.open();
    await recordProviderEnvironmentBlocked(db, "binance", [403], 1_000);
    await recordProviderEnvironmentAvailable(db, "binance", 1_001);
    expect(await db.prepare("SELECT availability, blocked_status, blocked_statuses FROM pricing_provider_runtime_state").first())
      .toEqual({ availability: "available", blocked_status: null, blocked_statuses: null });
  });

  it("keeps block suppression and recovery before migration 0334", async () => {
    const { db } = fixtures.open(), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await db.prepare("ALTER TABLE pricing_provider_runtime_state DROP COLUMN blocked_statuses").run();
    await recordProviderEnvironmentBlocked(db, "binance", [403], 1_000);
    expect(await readProviderAvailability(db, "binance", 1_001)).toMatchObject({ shouldFetch: false, blockedStatus: 403, blockedStatuses: null });
    await recordProviderEnvironmentAvailable(db, "binance", 1_002);
    expect(await db.prepare("SELECT availability, blocked_status FROM pricing_provider_runtime_state").first())
      .toEqual({ availability: "available", blocked_status: null });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("pricing diagnostic snippets", () => {
  afterEach(() => vi.useRealTimers());

  it("stops at the byte envelope and cancels without waiting for EOF", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(4097))); }, cancel,
    }));
    expect(await readResponseSnippet(response)).toBe("x".repeat(240));
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("uses the five-second body deadline on a stalled diagnostic stream", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const pending = readResponseSnippet(new Response(new ReadableStream<Uint8Array>({ cancel })));
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
