import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { defineRegistryErc4626NavVault, type Erc4626NavVaultConfig } from "../authoritative-price-sources/helpers";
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
    // 80 ERC-4626/Axis/XGLD/ysyBOLD/sUSDai entries, three Wave 3B custom readers, two fixed-share
    // rebase readers (STBT, USDN), five standalone vaults beside Theo's, plus 9 #2936 PR 2 direct
    // readers (6 holder vaults + 3 stakingVaults: sUSDp, sinvUSD, yoGOLD).
    expect(ON_CHAIN_RATE_CONFIGS).toHaveLength(100);
    // Includes XGLD's XAUt denomination and reviewed tvlRead bindings (susdc-spark-v1, susdat-saturn, syrupusdc-maple, wsrusd-reservoir, ybold-yearn).
    expect(digest(ON_CHAIN_RATE_CONFIGS)).toBe("9df183addd2633e9af29181d0e58e5fb44350803346e50f09fbee83bd2bfa9b1");
  });

  it("preserves every NAV deployment triple, trust flag and route order", () => {
    expect(() => defineRegistryErc4626NavVault({ id: "susds-sky", parentId: "usds-sky", chain: "unlisted" }))
      .toThrow("susds-sky: missing unlisted vault or parent deployment");
    expect(navConfigs).toHaveLength(56);
    expect(navConfigs[47]).toMatchObject({ id: "stusds-sky", parentId: "usds-sky", chain: "ethereum" });
    expect(navConfigs[55]).toMatchObject({ id: "sgho-aave", parentId: "gho-aave", chain: "ethereum" });
    expect(digest(navConfigs.slice(0, 47))).toBe("046e3607bcf44822a7107c737e30db8089284367ccf2a6fd06cc739eb2e0bf61");
    expect(digest(navConfigs)).toBe("cbb24ab36c596a056b714d6aee1c1e89bcf237734eeca98c5b46bb5b679ce418");
  });
});
