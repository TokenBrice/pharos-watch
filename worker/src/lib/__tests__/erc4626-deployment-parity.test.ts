import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Erc4626NavVaultConfig } from "../authoritative-price-sources/helpers";
import type * as NavHelpers from "../authoritative-price-sources/helpers";
import { ON_CHAIN_RATE_CONFIGS } from "../yield-config/yield-config-rate-sources";

const { navConfigs } = vi.hoisted(() => ({ navConfigs: [] as Erc4626NavVaultConfig[] }));
vi.mock("../authoritative-price-sources/helpers", async (importOriginal) => {
  const helpers = await importOriginal<typeof NavHelpers>();
  return {
    ...helpers,
    defineRegistryErc4626NavVault: (input: Parameters<typeof helpers.defineRegistryErc4626NavVault>[0]) => {
      const config = helpers.defineRegistryErc4626NavVault(input);
      navConfigs.push(config);
      return config;
    },
  };
});
import "../authoritative-price-sources/erc4626-nav";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value != null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

describe("ERC-4626 deployment parity", () => {
  it("preserves every rate field in deterministic source order, including Axis and independent precisions", () => {
    // 70 ERC-4626/Axis/XGLD entries plus the four reviewed Wave 3B custom readers
    // (fxSAVE nav, asUSDF exchangePrice, FalconX virtualPrice(AA), sUSD1+ unit NAV).
    // STBT and USDN add two fixed-share rebase readers.
    // Five standalone staking vaults join the existing Theo reader.
    expect(ON_CHAIN_RATE_CONFIGS).toHaveLength(81);
    // Includes XGLD's XAUt denomination and reviewed tvlRead bindings (susdc-spark-v1, susdat-saturn).
    expect(digest(ON_CHAIN_RATE_CONFIGS)).toBe("c9b70013b7435d779a489d071bf91d166ddefe288f4c5f33526b4d30611edbef");
  });

  it("preserves every NAV deployment triple, trust flag and route order", () => {
    expect(navConfigs).toHaveLength(55);
    expect(navConfigs[47]).toMatchObject({ id: "stusds-sky", parentId: "usds-sky", chain: "ethereum" });
    expect(navConfigs[54]).toMatchObject({ id: "sgho-aave", parentId: "gho-aave", chain: "ethereum" });
    expect(digest(navConfigs.slice(0, 47))).toBe("046e3607bcf44822a7107c737e30db8089284367ccf2a6fd06cc739eb2e0bf61");
    expect(digest(navConfigs)).toBe("16f4442e6f4ed4d21014351c4a2cafb471994b35f220cd224610d2c2d0148c61");
  });
});
