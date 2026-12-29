import { describe, expect, it } from "vitest";
import { NON_RENDERED_COIN_JSON_KEYS, NON_V9_SCORING_COIN_JSON_KEYS } from "../field-audience";

describe("coin JSON lane exemptions", () => {
  it("keeps scoring and rendering decisions independent", () => {
    expect(NON_V9_SCORING_COIN_JSON_KEYS.size).toBe(26);
    expect(NON_RENDERED_COIN_JSON_KEYS.size).toBe(7);
    expect(NON_V9_SCORING_COIN_JSON_KEYS.has("oneLiner")).toBe(true);
    expect(NON_RENDERED_COIN_JSON_KEYS.has("oneLiner")).toBe(false);
    expect(NON_V9_SCORING_COIN_JSON_KEYS.has("wrapperOperator")).toBe(false);
    expect(NON_RENDERED_COIN_JSON_KEYS.has("wrapperOperator")).toBe(true);
  });

  it("keeps unknown and shared input fields in both lanes", () => {
    for (const key of ["newField", "flags", "mintAuthority", "id"]) {
      expect(NON_V9_SCORING_COIN_JSON_KEYS.has(key)).toBe(false);
      expect(NON_RENDERED_COIN_JSON_KEYS.has(key)).toBe(false);
    }
  });
});
