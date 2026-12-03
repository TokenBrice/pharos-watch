import { describe, expect, it } from "vitest";

import {
  MAX_YIELD_WORKBENCH_FALLBACK_ID_LENGTH,
  parseYieldWorkbenchFallbackId,
} from "../yield-workbench-fallback";

describe("yield workbench fallback query contract", () => {
  it("accepts canonical bounded IDs", () => {
    expect(parseYieldWorkbenchFallbackId("usdc-circle")).toBe("usdc-circle");
    expect(parseYieldWorkbenchFallbackId(" usdt-tether ")).toBe("usdt-tether");
  });

  it("rejects malformed and oversized values", () => {
    expect(parseYieldWorkbenchFallbackId("../admin")).toBeNull();
    expect(parseYieldWorkbenchFallbackId("USDC-circle")).toBeNull();
    expect(parseYieldWorkbenchFallbackId("a".repeat(MAX_YIELD_WORKBENCH_FALLBACK_ID_LENGTH + 1))).toBeNull();
  });
});
