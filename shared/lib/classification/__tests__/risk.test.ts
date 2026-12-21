import { describe, it, expect } from "vitest";
import { isThreatBand } from "../risk";

const PROTOTYPE_KEYS = ["toString", "constructor"] as const;

describe("isThreatBand", () => {
  it.each(PROTOTYPE_KEYS)("rejects inherited prototype key %s", (value) => {
    expect(isThreatBand(value)).toBe(false);
  });
});
