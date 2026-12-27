import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "../fetch-retry";
import type * as FetchRetry from "../fetch-retry";
import {
  chunk,
  fetchProviderJson,
  groupTargetsByProviderChain,
  hasValue,
  incrementReason,
  normalizeAddressForKey,
  parseNonNegativeNumber,
  parsePositiveNumber,
} from "../address-price-providers/shared";
import { makeTarget } from "./address-price-providers.test-support";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  createNativePegQuoteSession,
  fetchCurrentNativePegQuotes,
  getNativePegQueryCurrencies,
  normalizeSupportedPegCurrency,
} from "../native-peg-quotes";
import type { PricingProviderAttemptDiagnostic } from "../pricing-provider-diagnostics";
import { decodeNativeEventQuote, persistActiveNativeEventQuotes } from "../native-peg-quote-cache";

vi.mock("../fetch-retry", async (importOriginal) => ({
  ...await importOriginal<typeof FetchRetry>(),
  fetchWithRetry: vi.fn(),
}));

describe("address-price provider shared contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects an over-cap data body into the existing provider diagnostics", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(new Response("{}", {
      headers: { "Content-Length": String(16 * 1024 * 1024 + 1) },
    }));
    const result = await fetchProviderJson({
      url: "https://example.test/overflow", candidateCount: 1,
    });
    expect(result.json).toBeNull();
    expect(result.diagnostic.errorClass).toBe("ResponseBodyTooLargeError");
  });

  it("propagates cancellation during body intake", async () => {
    vi.mocked(fetchWithRetry).mockResolvedValueOnce(new Response("{}"));
    await expect(fetchProviderJson({ url: "https://example.test", candidateCount: 1,
      signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
  });

  it("normalizes live-provider scalar inputs and batches", () => {
    expect(hasValue(" cg ")).toBe(true);
    expect(hasValue(" ")).toBe(false);
    expect(normalizeAddressForKey("  0xABCDEF  ")).toBe("0xabcdef");
    expect(normalizeAddressForKey("  SoLaNaAddress  ")).toBe("SoLaNaAddress");
    expect(parsePositiveNumber("1.25")).toBe(1.25);
    expect(parseNonNegativeNumber("0")).toBe(0);
    expect(parseNonNegativeNumber("-1")).toBeNull();
    expect(chunk([1, 2, 3], 2)).toEqual([[1, 2], [3]]);

    const reasons = {};
    incrementReason(reasons, "missing-quote");
    incrementReason(reasons, "missing-quote", 2);
    expect(reasons).toEqual({ "missing-quote": 3 });
  });

  it("groups live targets by CoinGecko network", () => {
    const base = makeTarget({ stablecoinId: "base", symbol: "BASE", address: "0x01" });
    const solana = makeTarget({ stablecoinId: "solana", symbol: "SOLANA", address: "So111", chain: "solana", providerChainId: "solana" });
    expect([...groupTargetsByProviderChain([base, solana, makeTarget({ stablecoinId: "base-2", symbol: "BASE-2", address: "0x02" })])]).toEqual([
      ["base", [base, expect.objectContaining({ stablecoinId: "base-2" })]],
      ["solana", [solana]],
    ]);
  });

  it("returns diagnostics for no response and rate limiting", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "120" },
      }));
    const fixtureTarget = makeTarget({ stablecoinId: "fixture", symbol: "FIXTURE", address: "0x01" });

    const missing = await fetchProviderJson({
      url: "https://example.test/missing",
      endpoint: "fixture",
      candidateCount: 1,
      targets: [fixtureTarget],
      candidateAt: 1_800_000_000,
    });
    expect(missing.diagnostic).toMatchObject({
      errorClass: "no-response",
      rejectionReasonCounts: { "upstream-error": 1 },
    });

    const limited = await fetchProviderJson({
      url: "https://example.test/limited",
      candidateCount: 1,
    });
    expect(limited.diagnostic).toMatchObject({
      status: 429,
      success: false,
      retryAfterSec: 120,
      snippet: "slow down",
    });
  });

  it("falls back to the legacy HTTP-date retry-after conversion for an ISO timestamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T00:00:00Z"));
    try {
      vi.mocked(fetchWithRetry).mockResolvedValueOnce(new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "2026-10-31T00:30:00Z" },
      }));
      const limited = await fetchProviderJson({
        url: "https://example.test/iso-retry-after",
        candidateCount: 1,
      });
      expect(limited.diagnostic).toMatchObject({ status: 429, retryAfterSec: 1800 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses successful JSON and classifies malformed JSON", async () => {
    vi.mocked(fetchWithRetry)
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response("{broken", { status: 200 }));

    await expect(fetchProviderJson({
      url: "https://example.test/ok",
      candidateCount: 0,
      init: { headers: { "X-Test": "yes" } },
    })).resolves.toMatchObject({ json: { data: [] } });

    const malformed = await fetchProviderJson({
      url: "https://example.test/malformed",
      candidateCount: 0,
    });
    expect(malformed.json).toBeNull();
    expect(malformed.diagnostic.errorClass).toBe("SyntaxError");
  });

});

const fetchWithRetryMock = vi.mocked(fetchWithRetry);

const T0 = 1_700_000_000;
let nowMs = T0 * 1000;

describe("native-peg-quotes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fetchWithRetryMock.mockReset();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    fetchWithRetryMock.mockReset();
    nowMs = T0 * 1000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  });
  it("keeps over-cap native quote data unavailable", async () => {
    fetchWithRetryMock.mockResolvedValueOnce(new Response("{}", {
      headers: { "Content-Length": String(16 * 1024 * 1024 + 1) },
    }));
    const quotes = await fetchCurrentNativePegQuotes([
      { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR" },
    ]);
    expect(quotes.size).toBe(0);
  });


  it("normalizes supported fiat pegs and exposes CoinGecko query currencies", () => {
    expect(normalizeSupportedPegCurrency(" eur ")).toBe("EUR");
    expect(normalizeSupportedPegCurrency(" nzd ")).toBe("NZD");
    expect(normalizeSupportedPegCurrency("gold")).toBeNull();
    expect(getNativePegQueryCurrencies("CNY")).toEqual(["cny"]);
    expect(getNativePegQueryCurrencies("NZD")).toEqual(["nzd"]);
    expect(getNativePegQueryCurrencies("CNH")).toEqual([]);
    expect(getNativePegQueryCurrencies("ARS")).toEqual(["ars"]);
    expect(getNativePegQueryCurrencies("BRL")).toEqual(["brl"]);
    expect(getNativePegQueryCurrencies("KGS")).toEqual([]);
    expect(getNativePegQueryCurrencies("NGN")).toEqual(["ngn"]);
    expect(getNativePegQueryCurrencies("XOF")).toEqual([]);
  });

  it("keeps every active non-USD peg covered by a native-peg mapping or exception", () => {
    // CoinGecko does not expose native vs-currency quotes for these registry labels.
    const intentionallyUnsupported: Record<string, true> = {
      CNH: true,
      COP: true,
      GHS: true,
      GOLD: true,
      KES: true,
      KGS: true,
      OTHER: true,
      PEN: true,
      SILVER: true,
      VAR: true,
      XOF: true,
    };

    for (const coin of ACTIVE_STABLECOINS) {
      const currency = coin.flags.pegCurrency;
      if (currency === "USD" || intentionallyUnsupported[currency]) continue;
      expect(getNativePegQueryCurrencies(currency), `${coin.id} (${currency})`).not.toHaveLength(0);
    }
  });

  it("executes zero CoinGecko conversion fetches while honoring abort signals and session API", async () => {
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];
    const eur = { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR" };
    const requests = [eur, { stablecoinId: "usd", pegCurrency: "USD" }, { stablecoinId: "brl1-brl1", pegCurrency: "BRL" }];
    const run = (session = createNativePegQuoteSession()) =>
      fetchCurrentNativePegQuotes(requests, undefined, undefined, { diagnostics }, session);
    expect((await run()).size).toBe(0);
    expect(diagnostics).toEqual([]);
    const quote = { ...eur, price: 1, updatedAt: T0, derivation: {
      kind: "traded-pair" as const, lineage: { venue: "bitvavo", pair: "EURC-EUR" },
    } };
    const session = createNativePegQuoteSession({
      tradedPairQuotes: new Map([[eur.stablecoinId, quote]]), disableConversionFallback: true,
    });
    expect(await run(session)).toEqual(session.tradedPairQuotes);
    expect(diagnostics).toMatchObject([{ ok: true, success: true, rejectionReasonCounts: { "unsupported-derivation": 1 } }]);
    nowMs += 3_600_000;
    expect((await run(session)).size).toBe(0);
    expect(diagnostics[1].rejectionReasonCounts).toEqual({ stale: 1, "unsupported-derivation": 1 });
    session.tradedPairQuotes!.clear();
    await run(session);
    expect(diagnostics[2].rejectionReasonCounts?.["missing-quote"]).toBe(1);
    expect(fetchWithRetryMock).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(fetchCurrentNativePegQuotes(requests, controller.signal)).rejects.toThrow("cancelled");
  });

  it.each([
    ["eur", "conversion"], ["eur", "traded-pair"], ["usd", "traded-pair"], [undefined, "traded-pair"],
  ] as const)("persists only traded-pair quotes with matching units (%s %s) and never indicative cache", async (vsCurrency, kind) => {
    const quote = {
      stablecoinId: "eurc-circle",
      geckoId: "euro-coin",
      pegCurrency: "EUR",
      vsCurrency,
      price: 1.0012,
      updatedAt: T0 - 60,
      derivation: kind === "traded-pair"
        ? { kind, lineage: { venue: "kraken", pair: "EURC/EUR" } }
        : { kind, lineage: { fxSource: "openExchangeRates" } },
    };
    const db = mockD1([
      { match: "SELECT e.id, e.stablecoin_id", rows: [{
        id: 1, stablecoin_id: "eurc-circle", peg_type: "peggedEUR", quote_mode: "native-peg",
      }] },
      { match: "INSERT INTO cache", rows: [] },
      { match: "DELETE FROM cache", rows: [] },
    ]);

    await persistActiveNativeEventQuotes(db, new Map([["eurc-circle", quote]]));

    const write = db.getHistory().find(({ sql }) => sql.includes("INSERT INTO cache"));
    if (vsCurrency !== "eur" || kind !== "traded-pair") {
      expect(write).toBeUndefined();
      return;
    }
    expect(write?.binds[0]).toBe("depeg-native-quote:1");
    expect(decodeNativeEventQuote(String(write?.binds[1]))).toEqual({
      value: 1.0012, source: "coingecko", observedAt: T0 - 60,
      derivation: quote.derivation,
    });
  });
});
