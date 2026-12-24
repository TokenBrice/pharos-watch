import { describe, it, expect } from "vitest";
import { isSuccessfulOutcome, type FetcherOutcome } from "../fetcher-result";

describe("isSuccessfulOutcome", () => {
  it("returns true for ok outcomes", () => {
    const outcome: FetcherOutcome<number> = { kind: "ok", value: 1 };
    expect(isSuccessfulOutcome(outcome)).toBe(true);
  });

  it.each([
    ["returns true for no-data outcomes (transport ok, zero matches)", true, { kind: "no-data", value: 0 }],
    ["returns true for blocked outcomes (provider block, no contribution)", true, { kind: "blocked", value: 0 }],
    ["returns false for upstream-error outcomes", false, { kind: "upstream-error", value: 0, reason: "connection refused" }],
  ] as const)("%s", (_title, expected, result) => {
    const outcome: FetcherOutcome<number> = result;
    expect(isSuccessfulOutcome(outcome)).toBe(expected);
  });
});
