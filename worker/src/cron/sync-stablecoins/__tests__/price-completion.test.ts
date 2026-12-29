import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type { OpenConfirmedDepegsSnapshot } from "../../../lib/open-confirmed-depegs";
import type { PeggedAsset } from "../enrich-prices";
import { createValidationContextResolver } from "../pricing";

const mocks = vi.hoisted(() => ({
  fetchAuthoritativeLivePriceOverrides: vi.fn(),
  enrichMissingPrices: vi.fn(),
  runSharedPriceCompletion: vi.fn(),
  logWorkerEventArgs: vi.fn(),
}));

vi.mock("../../../lib/authoritative-price-sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/authoritative-price-sources")>();
  return {
    ...actual,
    fetchAuthoritativeLivePriceOverrides: mocks.fetchAuthoritativeLivePriceOverrides,
  };
});

vi.mock("../enrich-prices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../enrich-prices")>();
  return {
    ...actual,
    enrichMissingPrices: mocks.enrichMissingPrices,
  };
});

vi.mock("../post-enrichment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../post-enrichment")>();
  return {
    ...actual,
    runSharedPriceCompletion: mocks.runSharedPriceCompletion,
  };
});

vi.mock("../../../lib/structured-log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/structured-log")>();
  return {
    ...actual,
    logWorkerEventArgs: mocks.logWorkerEventArgs,
  };
});

import { completePrices, type CompletePricesContext } from "../price-completion";

const EMPTY_OPEN_DEPEGS: OpenConfirmedDepegsSnapshot = {
  status: "ok",
  byId: new Map(),
  openEventCount: 0,
};

function makeContext(assets: PeggedAsset[], overrides: Partial<CompletePricesContext> = {}): CompletePricesContext {
  return {
    assets,
    db: mockD1([]),
    syncStartSec: 1_800_000_000,
    validationContexts: createValidationContextResolver(),
    previousAssetsById: new Map(),
    previousTrustedPrices: new Map(),
    openConfirmedDepegs: EMPTY_OPEN_DEPEGS,
    priceCache: new Map(),
    ...overrides,
  };
}

describe("completePrices", () => {
  beforeEach(() => {
    mocks.fetchAuthoritativeLivePriceOverrides.mockReset().mockResolvedValue(new Map());
    mocks.enrichMissingPrices.mockReset().mockResolvedValue({
      attempted: 1,
      enriched: 1,
      pass1a: 1,
      pass1b: 0,
      pass2: 0,
      pass3: 0,
      finalMissing: 0,
      failedPass2: [],
    });
    mocks.runSharedPriceCompletion.mockReset().mockResolvedValue({
      rejectedCount: 1,
      cachedFallbackCount: 2,
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 },
      priceObservationEffectiveness: { total: 0, matched: 0 },
    });
    mocks.logWorkerEventArgs.mockReset();
  });

  it("runs primary overrides, progress reporting, shared completion, continuity summary, and logs", async () => {
    const asset: PeggedAsset = {
      id: "usdc-circle",
      name: "USD Coin",
      symbol: "USDC",
      pegType: "peggedUSD",
      price: 1.0,
      pricePublicationReason: "open-confirmed-depeg-continuity",
    };
    const reportProgress = vi.fn(async () => undefined);
    const result = await completePrices(makeContext([asset], { reportProgress }), {
      abortStagePrefix: "",
      beforeOverridesProgress: {
        stage: "price-overrides",
        message: "Fetching protocol overrides",
        itemsDone: 1,
        metadata: { phase: "primary" },
      },
      validationProgressStage: "price-validation",
      validationProgressMessage: "Validated prices",
      logSummary: true,
    });

    expect("authoritativeOverrideCounts" in result).toBe(true);
    if (!("authoritativeOverrideCounts" in result)) return;
    expect(result.enrichStats).toBeNull();
    expect(result.authoritativeOverrideCounts).toEqual({ fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 });
    expect(mocks.enrichMissingPrices).not.toHaveBeenCalled();
    expect(reportProgress).toHaveBeenCalledTimes(2);
    expect(mocks.logWorkerEventArgs).toHaveBeenCalledTimes(3);
  });

  it("runs fallback enrichment and returns early when shared price completion aborts", async () => {
    const asset: PeggedAsset = { id: "usdc-circle", name: "USD Coin", symbol: "USDC", pegType: "peggedUSD", price: null };
    mocks.runSharedPriceCompletion.mockResolvedValueOnce({ status: "degraded", itemCount: 0, metadata: JSON.stringify({ abortedAt: "fallback-post" }) });

    const result = await completePrices(makeContext([asset]), {
      abortStagePrefix: "fallback-",
      validationProgressStage: "fallback-validation",
      validationProgressMessage: "Validated fallback prices",
      fallbackEnrichment: { cmcApiKey: "test-key", jupiterApiKey: null, coingeckoApiKey: null },
    });

    expect(mocks.enrichMissingPrices).toHaveBeenCalledOnce();
    expect("status" in result && result.status).toBe("degraded");
    expect(mocks.logWorkerEventArgs).not.toHaveBeenCalled();
  });

  it("aborts before fallback enrichment when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort("budget-exhausted");
    const asset: PeggedAsset = { id: "usdc-circle", name: "USD Coin", symbol: "USDC", pegType: "peggedUSD", price: null };

    const result = await completePrices(makeContext([asset], { signal: controller.signal }), {
      abortStagePrefix: "fallback-",
      validationProgressStage: "fallback-validation",
      validationProgressMessage: "Validated fallback prices",
      fallbackEnrichment: {},
    });

    expect(mocks.enrichMissingPrices).not.toHaveBeenCalled();
    expect("status" in result && result.status).toBe("degraded");
  });
});
