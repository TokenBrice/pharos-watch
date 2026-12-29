import { ReserveAdapterError } from "../reserve-adapters/errors";
import { describe, expect, it } from "vitest";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { selectConfigRecoveryTargets, selectConfiguredCoinRunQueue } from "../../lib/live-reserves/sync-queue-roster";
import { buildReserveAdapterAttemptChainError, type ConfiguredCoin, classifyFailure, type ReserveFailureCategory } from "../sync-live-reserves-shared";

function makeCoin(id: string): ConfiguredCoin {
  return {
    id,
    liveReservesConfig: {
      adapter: "test-adapter",
      version: 1,
      semantics: "dynamic-mix",
      evidence: "independent",
      inputs: {
        primary: { kind: "static-json", value: {} },
      },
    },
  } as unknown as ConfiguredCoin;
}

describe("selectConfiguredCoinRunQueue", () => {
  it("starts from the saved cursor when the coin is still configured", () => {
    const coins = [makeCoin("coin-a"), makeCoin("coin-b"), makeCoin("coin-c")];

    expect(selectConfiguredCoinRunQueue(coins, "coin-b").map((coin) => coin.id)).toEqual(["coin-b", "coin-c"]);
  });

  it("falls back to the full queue when the cursor is absent or stale", () => {
    const coins = [makeCoin("coin-a"), makeCoin("coin-b")];

    expect(selectConfiguredCoinRunQueue(coins, null).map((coin) => coin.id)).toEqual(["coin-a", "coin-b"]);
    expect(selectConfiguredCoinRunQueue(coins, "missing-coin").map((coin) => coin.id)).toEqual(["coin-a", "coin-b"]);
  });
});

function failureCase(name: string, expected: ReserveFailureCategory, lastError: string | null, reason = "adapter-exception") {
  return { name, reason, lastError, expected };
}

const CASES = [
  failureCase("unknown-adapter reason", "adapter-config", null, "unknown-adapter"),
  failureCase("zod adapter params invalid", "adapter-config", "infinifi adapter params invalid.cauldrons.0.address: Required"),
  failureCase("adapter requires input", "adapter-config", "single-asset adapter requires rpcUrl"),

  failureCase("circuit-open reason", "circuit-open", null, "circuit-open"),

  failureCase("storage-write-timeout reason", "storage-write", null, "storage-write-timeout"),
  failureCase("success-finalize-rejected reason", "storage-write", null, "success-finalize-rejected"),
  failureCase("d1 write timeout in message", "storage-write", "D1 write timeout for iusd-infinifi"),
  failureCase("sqlite error", "storage-write", "SQLITE_BUSY: database is locked"),
  failureCase("generic database error", "storage-write", "Database connection lost"),

  failureCase("validation-failed reason", "validation", null, "validation-failed"),
  failureCase("fatal-warning reason", "validation", null, "fatal-warning"),
  failureCase("adapter-exception + source date outside the reviewed bound", "validation", "chainlink-nav: source-date-out-of-bounds: stale-or-future-source"),
  failureCase("adapter-exception + invalid reserve output", "schema-shape", "Invalid reserve output from adapter XYZ"),

  failureCase("layout-changed error", "parser-drift", "layout-changed for https://example.com"),

  failureCase("parse-failed error", "parse-failure", "parse-failed: unexpected token"),
  failureCase("json parse failed error", "parse-failure", "JSON parse failed at position 42"),

  failureCase("http 503", "upstream-http", "HTTP 503 for https://api.example.com"),
  failureCase("http 429", "upstream-http", "HTTP 429 rate limit"),
  failureCase("hyphenated transport status", "upstream-http", "primary:http-json: initia-wrapper-vault: no reviewed Initia LCD endpoint answered (https://rest.initia.xyz: http-502)"),

  failureCase("fetch failed", "network", "fetch failed: ECONNREFUSED"),
  failureCase("adapter-timeout", "network", "adapter-timeout after 15s"),
  failureCase("aborted", "network", "The operation was aborted"),
  failureCase("timed out", "network", "request timed out"),
  failureCase("no-response", "network", "no-response from upstream"),
  failureCase("explicit network keyword", "network", "network error: connection reset"),
  // Known limitation: the substring "aborted" branch cannot distinguish a network
  // abort from a parent-signal cancellation mid-run, so such cancellations are
  // currently classified as network. This case pins that behaviour so any future
  // refinement (e.g. a structured error code) is a visible, intentional change.
  failureCase("parent-signal cancellation is currently classified as network (known limitation)", "network", "Sync aborted: parent run cancelled"),

  failureCase("200 redirect to a /restricted geo-gate page", "geo-restricted-egress", "primary:http-json: JSON parse failed for https://app.megausd.money/api/transparency/backing-and-supply/current (HTTP 200, text/html; charset=utf-8; final URL https://megausd-landing.vercel.app/restricted): SyntaxError"),
  failureCase("restricted segment deeper in the path stays a parse failure", "parse-failure", "JSON parse failed for https://example.com/api (HTTP 200, text/html; final URL https://example.com/docs/restricted-assets): Unexpected token"),

  failureCase("unrecognised error", "unknown", "something weird happened"),
  failureCase("null lastError with unknown reason", "unknown", null),
];

describe("classifyFailure", () => {
  it.each(CASES)("$name -> $expected", ({ reason, lastError, expected }) => {
    expect(classifyFailure(reason, lastError)).toBe(expected);
  });
});

describe("live reserve release recovery coverage", () => {
  const config: LiveReservesConfig = {
    adapter: "m0", version: 1, semantics: "collateral-mix",
    inputs: { primary: { kind: "http-json", url: "https://example.com/reserves" } },
  };
  const initial = computeLiveReserveConfigFingerprint(config);

  it("lists a changed semantic configuration as a recovery target", () => {
    const updated = computeLiveReserveConfigFingerprint({ ...config, params: { reviewedScope: "updated" } });
    expect(selectConfigRecoveryTargets(new Map([["changed", initial]]), new Map([["changed", updated]]), () => true))
      .toEqual({ targets: ["changed"], missingFetcherIds: [] });
  });

  it("does not select unchanged semantic inputs or display-only edits", () => {
    const displayed = computeLiveReserveConfigFingerprint({ ...config, display: { label: "New display", url: "https://example.com" } });
    expect(selectConfigRecoveryTargets(new Map([["unchanged", initial]]), new Map([["unchanged", displayed]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("excludes removed coins and new bindings without retained evidence", () => {
    expect(selectConfigRecoveryTargets(new Map([["removed", initial]]), new Map([["new", initial]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("does not turn legacy unbound evidence into a proven semantic mismatch", () => {
    expect(selectConfigRecoveryTargets(new Map([["legacy", null]]), new Map([["legacy", initial]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("quarantines a changed coin without a registered fetcher while keeping covered peers", () => {
    const updated = computeLiveReserveConfigFingerprint({ ...config, version: 2 });
    expect(selectConfigRecoveryTargets(
      new Map([["uncovered", initial], ["covered", initial]]),
      new Map([["uncovered", updated], ["covered", updated]]),
      (id) => id === "covered",
    )).toEqual({ targets: ["covered"], missingFetcherIds: ["uncovered"] });
  });
});

describe("categorized adapter attempts", () => {
  const config = makeCoin("coin").liveReservesConfig!;
  const primary = new ReserveAdapterError("upstream-http", "invalid payload at endpoint");
  const failure = (error: Error) => buildReserveAdapterAttemptChainError(config, primary, [
    { input: config.inputs.primary, error, index: 0 },
  ]);

  it("keeps the non-transport verdict even when joined diagnostics look like an outage", () => {
    const chain = failure(new ReserveAdapterError("parse-failure", "HTTP 503 in report text"));
    expect(chain.attemptSummaries.map((item) => item.category)).toEqual(["upstream-http", "parse-failure"]);
    expect(chain.category).toBe("parse-failure");
  });

  it("charges a transport failure only when every attempt failed in transport", () => {
    expect(failure(new Error("network timeout")).category).toBe("upstream-http");
    expect(failure(new Error("run-budget-exhausted")).category).toBe("run-budget-exhausted");
  });
});
