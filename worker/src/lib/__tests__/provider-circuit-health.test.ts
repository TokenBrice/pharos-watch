import { describe, expect, it } from "vitest";
import { CIRCUIT_SOURCE } from "../constants";
import { loadProviderCircuitHealth } from "../provider-circuit-health";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import type { CircuitRecord } from "../circuit-breaker";

function circuit(overrides: Partial<CircuitRecord>): CircuitRecord {
  return {
    state: "closed",
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastSuccessAt: null,
    openedAt: null,
    ...overrides,
  };
}

describe("provider-circuit-health", () => {
  it("summarizes active provider circuits from authoritative circuit rows without scanning by prefix", async () => {
    const now = 2_000;
    const db = mockD1([
      matchRows("FROM cache WHERE key IN", [
        {
          key: `circuit:${CIRCUIT_SOURCE.FLUID_DEX_API}`,
          value: JSON.stringify(circuit({
            state: "open",
            consecutiveFailures: 4,
            lastFailureAt: 1_900,
            openedAt: 1_800,
          })),
          updated_at: 1_900,
        },
        {
          key: `circuit:${CIRCUIT_SOURCE.ORCA_API}`,
          value: JSON.stringify(circuit({
            state: "half-open",
            consecutiveFailures: 2,
            lastFailureAt: 1_700,
            openedAt: 1_600,
          })),
          updated_at: 1_700,
        },
      ]),
    ]);

    const health = await loadProviderCircuitHealth(db, now);

    expect(health.status).toBe("degraded");
    expect(health.openCount).toBe(1);
    expect(health.halfOpenCount).toBe(1);
    expect(health.openProviders.map((entry) => entry.providerId)).toEqual([
      CIRCUIT_SOURCE.FLUID_DEX_API,
      CIRCUIT_SOURCE.ORCA_API,
    ]);
    expect(health.openProviders[0]).toMatchObject({
      family: "fluid",
      openAgeSec: 200,
    });
    expect(db.getHistory()[0]?.binds.every((key) => typeof key === "string" && key.startsWith("circuit:"))).toBe(true);
    const requestedKeys = db.getHistory().flatMap(({ binds }) => binds);
    expect(requestedKeys).toContain(`circuit:${CIRCUIT_SOURCE.DL_PROTOCOLS}`);
    expect(requestedKeys).not.toContain("circuit:defillama-yields");
    expect(db.getHistory()[0]?.sql).toContain("WHERE key IN");
    expect(db.getHistory()[0]?.sql).not.toContain("LIKE 'circuit:%'");
  });

  it("ages a half-open circuit from the outage start and passes over its restamped openedAt", async () => {
    const now = 2_000;
    const db = mockD1([
      matchRows("FROM cache WHERE key IN", [
        {
          key: `circuit:${CIRCUIT_SOURCE.ORCA_API}`,
          value: JSON.stringify(circuit({
            state: "half-open",
            consecutiveFailures: 1,
            lastFailureAt: 1_900,
            openedAt: 1_850,
            firstOpenedAt: 500,
          })),
          updated_at: 1_900,
        },
      ]),
    ]);

    const health = await loadProviderCircuitHealth(db, now);

    expect(health.status).toBe("degraded");
    expect(health.openCount).toBe(0);
    expect(health.halfOpenCount).toBe(1);
    expect(health.openProviders).toMatchObject([{ openedAt: 1_850, openAgeSec: 1_500 }]);
  });

  it("distinguishes malformed stored evidence from absent initial closed state", async () => {
    const health = await loadProviderCircuitHealth(mockD1([matchRows("FROM cache WHERE key IN", [{ key: `circuit:${CIRCUIT_SOURCE.FLUID_DEX_API}`, value: "{", updated_at: 1_900 }])]), 2_000);
    expect(health.status).toBe("unknown");
    expect(health.invalidCount).toBe(1);
    expect(health.closedCount).toBe(health.totalTracked - 1);
    expect(health.invalidProviders).toEqual([{ providerId: CIRCUIT_SOURCE.FLUID_DEX_API, reason: "malformed-circuit-record" }]);
  });
});
