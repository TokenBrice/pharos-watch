import { describe, expect, it } from "vitest";
import { CLIENT_PSI_ELIGIBLE_META_BY_ID } from "../psi-eligible-client";
import {
  CORE_PSI_ELIGIBLE_IDS,
  CORE_PSI_ELIGIBLE_META_BY_ID,
  CORE_PSI_ELIGIBLE_STABLECOINS,
  PSI_ELIGIBLE_IDS,
  PSI_ELIGIBLE_META_BY_ID,
  PSI_ELIGIBLE_STABLECOINS,
} from "../psi-eligible";
import {
  ACTIVE_TOKENIZED_FUNDS,
  ACTIVE_VARIANT_STABLECOINS,
  CORE_AGGREGATE_ACTIVE_STABLECOINS,
} from "../stablecoins/aggregate-registry";
import { filterStablecoinsByListingClass } from "../stablecoins/aggregate-universe";
import { ACTIVE_IDS, ACTIVE_STABLECOINS, FROZEN_IDS, PRE_LAUNCH_STABLECOINS } from "../stablecoins/registry";
import { PSI_HISTORICAL_IDS, PSI_HISTORICAL_ASSETS } from "../psi-historical-assets";

describe("PSI eligibility", () => {
  it("keeps the broad monitoring universe at all active listings plus historical assets", () => {
    expect(PSI_ELIGIBLE_IDS.size).toBe(ACTIVE_IDS.size + PSI_HISTORICAL_IDS.size);
    expect(PSI_ELIGIBLE_META_BY_ID.size).toBe(ACTIVE_IDS.size + PSI_HISTORICAL_IDS.size);
    expect(PSI_ELIGIBLE_STABLECOINS).toHaveLength(ACTIVE_STABLECOINS.length + PSI_HISTORICAL_ASSETS.length);

    for (const id of [...ACTIVE_IDS, ...PSI_HISTORICAL_IDS]) {
      expect(PSI_ELIGIBLE_IDS.has(id)).toBe(true);
      expect(PSI_ELIGIBLE_META_BY_ID.has(id)).toBe(true);
    }
  });

  it("keeps variants, tokenized funds, and review holds monitored but outside the PSI monetary aggregate", () => {
    const outsideCore = [
      ...ACTIVE_VARIANT_STABLECOINS,
      ...ACTIVE_TOKENIZED_FUNDS,
      ...filterStablecoinsByListingClass(ACTIVE_STABLECOINS, "review-hold"),
    ].map((coin) => coin.id);
    for (const id of outsideCore) {
      expect(PSI_ELIGIBLE_IDS.has(id)).toBe(true);
      expect(PSI_ELIGIBLE_META_BY_ID.has(id)).toBe(true);
      expect(CORE_PSI_ELIGIBLE_IDS.has(id)).toBe(false);
      expect(CORE_PSI_ELIGIBLE_META_BY_ID.has(id)).toBe(false);
    }
  });

  it("defines the core PSI calculation universe separately", () => {
    expect(CORE_PSI_ELIGIBLE_IDS.size).toBe(CORE_AGGREGATE_ACTIVE_STABLECOINS.length + PSI_HISTORICAL_IDS.size);
    expect(CORE_PSI_ELIGIBLE_STABLECOINS).toHaveLength(
      CORE_AGGREGATE_ACTIVE_STABLECOINS.length + PSI_HISTORICAL_ASSETS.length,
    );
    for (const id of [...CORE_AGGREGATE_ACTIVE_STABLECOINS.map((coin) => coin.id), ...PSI_HISTORICAL_IDS]) {
      expect(CORE_PSI_ELIGIBLE_IDS.has(id)).toBe(true);
    }
  });

  it("excludes pre-launch coins from PSI eligibility", () => {
    expect(PRE_LAUNCH_STABLECOINS.length).toBeGreaterThan(0);
    const ids = new Set(PSI_ELIGIBLE_STABLECOINS.map((s) => s.id));

    for (const coin of PRE_LAUNCH_STABLECOINS) {
      expect(PSI_ELIGIBLE_IDS.has(coin.id)).toBe(false);
      expect(PSI_ELIGIBLE_META_BY_ID.has(coin.id)).toBe(false);
      expect(ids.has(coin.id)).toBe(false);
    }
  });

  it("excludes frozen coins from every PSI eligibility representation", () => {
    expect(FROZEN_IDS.size).toBeGreaterThan(0);
    const ids = new Set(PSI_ELIGIBLE_STABLECOINS.map((s) => s.id));
    for (const id of FROZEN_IDS) {
      expect(PSI_ELIGIBLE_IDS.has(id)).toBe(false);
      expect(PSI_ELIGIBLE_META_BY_ID.has(id)).toBe(false);
      expect(ids.has(id)).toBe(false);
    }
  });

  it("keeps the client PSI eligibility map in parity with the server map", () => {
    const clientEntries = [...CLIENT_PSI_ELIGIBLE_META_BY_ID.entries()]
      .map(([id, meta]) => [id, { id: meta.id, name: meta.name, symbol: meta.symbol }] as const)
      .sort(([left], [right]) => left.localeCompare(right));
    const serverEntries = [...PSI_ELIGIBLE_META_BY_ID.entries()]
      .map(([id, meta]) => [id, { id: meta.id, name: meta.name, symbol: meta.symbol }] as const)
      .sort(([left], [right]) => left.localeCompare(right));

    expect(clientEntries).toEqual(serverEntries);
  });
});
