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

function makeJsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const T0 = 1_700_000_000;
const SLOW_FAN_OUT_SEC = 600;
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

  it("labels supported fiat-denominated quotes as conversions with an undated FX leg", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(makeJsonResponse({
        "euro-coin": {
          eur: 1.0012,
          last_updated_at: 1_699_999_940,
        },
        "brz": {
          eur: 0.17,
          last_updated_at: 1_699_999_940,
        },
      }))
      .mockResolvedValueOnce(makeJsonResponse({
        "chilean-peso": {
          clp: 1.0001,
          last_updated_at: 1_699_999_940,
        },
      }));

    const quotes = await fetchCurrentNativePegQuotes([
      { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR" },
      { stablecoinId: "wclp-ripio", geckoId: "chilean-peso", pegCurrency: "CLP" },
      { stablecoinId: "usdt-tether", geckoId: "tether", pegCurrency: "USD" },
    ]);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(fetchWithRetryMock.mock.calls[0]?.[0]).toContain("vs_currencies=eur");
    expect(fetchWithRetryMock.mock.calls[1]?.[0]).toContain("vs_currencies=clp");
    expect(quotes.get("eurc-circle")).toMatchObject({
      stablecoinId: "eurc-circle",
      geckoId: "euro-coin",
      pegCurrency: "EUR",
      vsCurrency: "eur",
      price: 1.0012,
      updatedAt: 1_699_999_940,
    });
    expect(quotes.get("eurc-circle")?.derivation).toEqual({
      kind: "conversion", lineage: { fxSource: "openExchangeRates" },
    });
    expect(quotes.get("wclp-ripio")).toMatchObject({
      stablecoinId: "wclp-ripio",
      geckoId: "chilean-peso",
      pegCurrency: "CLP",
      vsCurrency: "clp",
      price: 1.0001,
      updatedAt: 1_699_999_940,
    });
    expect(quotes.has("usdt-tether")).toBe(false);
  });

  it("withholds offshore CNH when the provider lists only onshore CNY", async () => {
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    const quotes = await fetchCurrentNativePegQuotes([
      { stablecoinId: "axcnh-anchorx", geckoId: "anchorx", pegCurrency: "CNH" },
    ], undefined, undefined, { diagnostics });

    expect(fetchWithRetryMock).not.toHaveBeenCalled();
    expect(quotes.has("axcnh-anchorx")).toBe(false);
    expect(diagnostics).toMatchObject([{ rejectionReasonCounts: { "unsupported-quote": 1 } }]);
  });

  it.each([
    ["eur", "conversion"], ["eur", "traded-pair"], ["usd", "traded-pair"], [undefined, "traded-pair"],
  ] as const)("preserves %s %s lineage and the original clock only for matching units", async (vsCurrency, kind) => {
    fetchWithRetryMock.mockResolvedValueOnce(makeJsonResponse(EUR_PAYLOAD));
    const quotes = await fetchCurrentNativePegQuotes(EUR_REQUESTS);
    const quote = quotes.get("eurc-circle")!;
    quote.vsCurrency = vsCurrency;
    if (kind === "traded-pair") quote.derivation = { kind, lineage: { venue: "kraken", pair: "EURC/EUR" } };
    const db = mockD1([
      { match: "SELECT e.id, e.stablecoin_id", rows: [{
        id: 1, stablecoin_id: "eurc-circle", peg_type: "peggedEUR", quote_mode: "native-peg",
      }] },
      { match: "INSERT INTO cache", rows: [] },
      { match: "DELETE FROM cache", rows: [] },
    ]);

    await persistActiveNativeEventQuotes(db, quotes);

    const write = db.getHistory().find(({ sql }) => sql.includes("INSERT INTO cache"));
    if (vsCurrency !== "eur") {
      expect(write).toBeUndefined();
      return;
    }
    expect(write?.binds[0]).toBe(kind === "traded-pair" ? "depeg-native-quote:1" : "depeg-native-indicative:v1:1");
    expect(decodeNativeEventQuote(String(write?.binds[1]))).toEqual({
      value: 1.0012, source: "coingecko", observedAt: T0 - 60,
      derivation: quote.derivation,
    });
  });

  it.each([
    ["records diagnostics for stale native quote responses", 1_699_900_000, "stale"],
    ["rejects future-dated native quote responses", 1_700_000_601, "future"],
  ])("%s", async (_name, lastUpdatedAt, reason) => {
    fetchWithRetryMock.mockResolvedValueOnce(makeJsonResponse({
      "euro-coin": { eur: 1.0012, last_updated_at: lastUpdatedAt },
    }));
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    const quotes = await fetchCurrentNativePegQuotes([EURC_REQUEST], undefined, undefined, { diagnostics, stage: "fallback" });

    expect(quotes.size).toBe(0);
    expect(diagnostics[0]).toMatchObject({
      source: "native-peg", stage: "fallback", ok: true, success: false,
      rejectionReasonCounts: { [reason]: 1 },
    });
  });

  it("records diagnostics for failed native quote fetches", async () => {
    fetchWithRetryMock.mockResolvedValueOnce(new Response("blocked", { status: 403 }));
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    const quotes = await fetchCurrentNativePegQuotes([EURC_REQUEST], undefined, undefined, { diagnostics, stage: "fallback" });

    expect(quotes.size).toBe(0);
    expect(diagnostics[0]).toMatchObject({
      source: "native-peg",
      status: 403,
      ok: false,
      success: false,
      snippet: "blocked",
      rejectionReasonCounts: { "non-ok": 1 },
    });
  });

  function mockSlowNativePegFanOut(jpyPrice: number, jpyLastUpdatedAt: number): void {
    fetchWithRetryMock.mockImplementation(async (url: unknown) => {
      if (String(url).includes("vs_currencies=eur")) {
        // A degraded provider: the first EUR batch consumes its timeouts, so
        // the JPY batch is read SLOW_FAN_OUT_SEC after the call started.
        nowMs = (T0 + SLOW_FAN_OUT_SEC) * 1000;
        return makeJsonResponse({
          "euro-coin": { eur: 1.0012, last_updated_at: T0 - 30 },
        });
      }
      return makeJsonResponse({
        "jpy-coin": { jpy: jpyPrice, last_updated_at: jpyLastUpdatedAt },
      });
    });
  }

  const mixedPegRequests = [
    { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR" },
    { stablecoinId: "jpyc", geckoId: "jpy-coin", pegCurrency: "JPY" },
  ];

  it("measures freshness at each batch read time, not at fan-out start", async () => {
    // Read at T0+600, the quote is 200 s old: not future-dated, not stale.
    mockSlowNativePegFanOut(1.0004, T0 + 400);
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    const quotes = await fetchCurrentNativePegQuotes(
      mixedPegRequests,
      undefined,
      undefined,
      { diagnostics, stage: "fallback" },
    );

    expect(quotes.get("jpyc")).toMatchObject({ price: 1.0004, updatedAt: T0 + 400 });
    expect(diagnostics[1]).toMatchObject({ source: "native-peg", ok: true, success: true });
  });

  it("rejects a quote beyond the 30-minute budget at its batch read time", async () => {
    // Read at T0+600, the quote is 2350 s old: beyond DEPEG_PRIMARY_PRICE_MAX_AGE_SEC.
    mockSlowNativePegFanOut(0.9701, T0 - 1750);
    const diagnostics: PricingProviderAttemptDiagnostic[] = [];

    const quotes = await fetchCurrentNativePegQuotes(
      mixedPegRequests,
      undefined,
      undefined,
      { diagnostics, stage: "fallback" },
    );

    expect(quotes.has("jpyc")).toBe(false);
    expect(diagnostics[1]).toMatchObject({
      source: "native-peg",
      ok: true,
      success: false,
      rejectionReasonCounts: { stale: 1 },
    });
  });
});

const EUR_PAYLOAD = {
  "euro-coin": { eur: 1.0012, last_updated_at: 1_699_999_940 },
  "stasis-eurs": { eur: 0.9987, last_updated_at: 1_699_999_940 },
};

const EURC_REQUEST = { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR" };
const EUR_REQUESTS = [
  EURC_REQUEST,
  { stablecoinId: "eurs-stasis", geckoId: "stasis-eurs", pegCurrency: "EUR" },
];

describe("native-peg quote session", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fetchWithRetryMock.mockReset();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    fetchWithRetryMock.mockReset();
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  });

  it("fetches a shared batch once and returns identical quotes to both callers", async () => {
    fetchWithRetryMock.mockResolvedValue(makeJsonResponse(EUR_PAYLOAD));
    const session = createNativePegQuoteSession();

    const first = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const second = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    expect([...second.entries()]).toEqual([...first.entries()]);
    expect(second.get("eurc-circle")).toMatchObject({ price: 1.0012, vsCurrency: "eur" });
  });

  it("coalesces concurrent callers onto one in-flight batch", async () => {
    fetchWithRetryMock.mockResolvedValue(makeJsonResponse(EUR_PAYLOAD));
    const session = createNativePegQuoteSession();

    const [first, second] = await Promise.all([
      fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session),
      fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session),
    ]);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    expect([...second.entries()]).toEqual([...first.entries()]);
  });

  it("reuses a memoized batch that already covers a later caller's narrower id set", async () => {
    fetchWithRetryMock.mockResolvedValue(makeJsonResponse(EUR_PAYLOAD));
    const session = createNativePegQuoteSession();

    await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const narrow = await fetchCurrentNativePegQuotes(
      [EUR_REQUESTS[1]],
      undefined,
      undefined,
      undefined,
      session,
    );

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    expect(narrow.size).toBe(1);
    expect(narrow.get("eurs-stasis")).toMatchObject({ price: 0.9987, vsCurrency: "eur" });
  });

  it("fetches again for a different currency set", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(makeJsonResponse(EUR_PAYLOAD))
      .mockResolvedValueOnce(makeJsonResponse({
        "jpy-coin": { jpy: 1.0004, last_updated_at: 1_699_999_940 },
      }));
    const session = createNativePegQuoteSession();

    await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const jpy = await fetchCurrentNativePegQuotes(
      [{ stablecoinId: "jpyc", geckoId: "jpy-coin", pegCurrency: "JPY" }],
      undefined,
      undefined,
      undefined,
      session,
    );

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(fetchWithRetryMock.mock.calls[1]?.[0]).toContain("vs_currencies=jpy");
    expect(jpy.get("jpyc")).toMatchObject({ price: 1.0004, vsCurrency: "jpy" });
  });

  it("fetches again when the same currency needs ids the memoized batch lacks", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(makeJsonResponse(EUR_PAYLOAD))
      .mockResolvedValueOnce(makeJsonResponse({
        "monerium-eur-money": { eur: 1.0, last_updated_at: 1_699_999_940 },
      }));
    const session = createNativePegQuoteSession();

    await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const other = await fetchCurrentNativePegQuotes(
      [{ stablecoinId: "eure-monerium", geckoId: "monerium-eur-money", pegCurrency: "EUR" }],
      undefined,
      undefined,
      undefined,
      session,
    );

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(other.get("eure-monerium")).toMatchObject({ price: 1.0 });
  });

  it("does not memoize non-ok responses, so a later caller retries", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(new Response("blocked", { status: 403 }))
      .mockResolvedValueOnce(makeJsonResponse(EUR_PAYLOAD));
    const session = createNativePegQuoteSession();

    const blocked = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const recovered = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(blocked.size).toBe(0);
    expect(recovered.get("eurc-circle")).toMatchObject({ price: 1.0012 });
  });

  it("does not memoize transport failures, so a later caller retries", async () => {
    fetchWithRetryMock
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(makeJsonResponse(EUR_PAYLOAD));
    const session = createNativePegQuoteSession();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const failed = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);
    const recovered = await fetchCurrentNativePegQuotes(EUR_REQUESTS, undefined, undefined, undefined, session);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(failed.size).toBe(0);
    expect(recovered.get("eurc-circle")).toMatchObject({ price: 1.0012 });
  });

  it("leaves behavior unchanged when no session is supplied", async () => {
    fetchWithRetryMock.mockResolvedValue(makeJsonResponse(EUR_PAYLOAD));

    await fetchCurrentNativePegQuotes(EUR_REQUESTS);
    await fetchCurrentNativePegQuotes(EUR_REQUESTS);

    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
  });
});
