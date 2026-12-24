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
    // 70 ERC-4626/Axis/XGLD entries plus the three reviewed Wave 3B custom readers
    // (fxSAVE nav, asUSDF exchangePrice, sUSD1+ unit NAV).
    // STBT and USDN add two fixed-share rebase readers.
    // Five standalone staking vaults join the existing Theo reader.
    expect(ON_CHAIN_RATE_CONFIGS).toHaveLength(81);
    // Includes XGLD's XAUt denomination and reviewed tvlRead bindings (susdc-spark-v1, susdat-saturn, syrupusdc-maple, wsrusd-reservoir).
    expect(digest(ON_CHAIN_RATE_CONFIGS)).toBe("15c27ceb0a1c2036d8ded4ae82fc0d2584ac76c0efa12482c0401d41ca6fc3f7");
  });

  it("preserves every NAV deployment triple, trust flag and route order", () => {
    expect(navConfigs).toHaveLength(56);
    expect(navConfigs[47]).toMatchObject({ id: "stusds-sky", parentId: "usds-sky", chain: "ethereum" });
    expect(navConfigs[55]).toMatchObject({ id: "sgho-aave", parentId: "gho-aave", chain: "ethereum" });
    expect(digest(navConfigs.slice(0, 47))).toBe("046e3607bcf44822a7107c737e30db8089284367ccf2a6fd06cc739eb2e0bf61");
    expect(digest(navConfigs)).toBe("cbb24ab36c596a056b714d6aee1c1e89bcf237734eeca98c5b46bb5b679ce418");
  });
});
