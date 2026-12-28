import { describe, expect, it } from "vitest";
import { getActiveChainIds } from "@shared/lib/chains";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { CHAIN_META } from "@shared/types/chain-identity";
import { buildChainDirectoryJsonLd, buildChainProfileJsonLd } from "@/lib/chain-json-ld";
import { deploymentCountLabel } from "@/lib/chain-labels";
import {
  getChainDirectoryEntries,
  getTrackedDeploymentsForChain,
} from "./static-chain-content";
import type { ChainSummary } from "@shared/types/chains";
import { sortChains } from "./chain-model";
import { DIRECTION_TONE_CLASSES } from "@shared/lib/classification";
import { WAKE_HUE_PCT } from "@shared/lib/harbor-scene";
import { deltaColor, formatChainShare, trendColor } from "@/lib/chain-ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { ChainTrackedDeployment } from "./static-chain-content";
import { ChainContractTable } from "./[chain]/chain-contract-table";

function getChainTrackedDeploymentCount(chainId: string): number {
  return getTrackedDeploymentsForChain(chainId)
    .filter((deployment) => !isTokenizedFundId(deployment.id))
    .reduce((sum, deployment) => sum + deployment.contractCount, 0);
}

describe("getChainDirectoryEntries", () => {
  // The directory now derives per-chain deployment counts from a single
  // contract-count Map pass; pin that it matches the per-chain helper so the
  // optimization can't silently diverge. [audit S-020]
  it("reports deployment counts that match getChainTrackedDeploymentCount per chain", () => {
    const entries = getChainDirectoryEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.deploymentCount).toBe(getChainTrackedDeploymentCount(entry.id));
    }
    // Tokenized funds share the registry but are never counted as stablecoin deployments.
    const withFunds = entries.filter((entry) => getTrackedDeploymentsForChain(entry.id).some((d) => isTokenizedFundId(d.id)));
    expect(withFunds.length).toBeGreaterThan(0);
    for (const entry of withFunds) {
      const funds = getTrackedDeploymentsForChain(entry.id).filter((d) => isTokenizedFundId(d.id));
      expect(entry.deploymentCount).toBe(
        ACTIVE_STABLECOINS.flatMap((coin) => coin.contracts ?? []).filter((c) => c.chain === entry.id).length
          - funds.reduce((sum, d) => sum + d.contractCount, 0),
      );
    }
  });

  it("names the active universe it counts and omits a zero deployment clause", () => {
    const entries = getChainDirectoryEntries();
    const empty = entries.find((entry) => entry.deploymentCount === 0);
    expect(empty).toBeDefined();
    expect(deploymentCountLabel(320)).toBe("320 active deployments");
    expect(deploymentCountLabel(1)).toBe("1 active deployment");

    const serializedDirectory = JSON.stringify(buildChainDirectoryJsonLd(entries));
    expect(serializedDirectory).not.toContain("tracked stablecoin deployment");
    expect(serializedDirectory).not.toContain('"description":"0 active stablecoin deployment');
    expect(serializedDirectory).not.toContain('"additionalType"');

    const ethereum = entries.find((entry) => entry.id === "ethereum")!;
    expect(JSON.stringify(buildChainDirectoryJsonLd([ethereum]))).toContain(
      `${ethereum.deploymentCount} active stablecoin deployments`,
    );

    const meta = CHAIN_META[empty!.id]!;
    const serializedProfile = JSON.stringify(
      buildChainProfileJsonLd({ chainId: empty!.id, meta, deployments: [] }),
    );
    expect(serializedProfile).not.toContain('"additionalType"');
    expect(serializedProfile).not.toMatch(/0 active deployment/);
    expect(serializedProfile).toContain(`Stablecoin supply, composition, and Chain Health on ${meta.name}.`);
  });

});

describe("getTrackedDeploymentsForChain", () => {
  it("carries the exact filtered contract records and keeps the coin-level shape", () => {
    for (const chain of getActiveChainIds()) {
      const deployments = getTrackedDeploymentsForChain(chain);
      const expected = ACTIVE_STABLECOINS.flatMap((coin) =>
        (coin.contracts ?? [])
          .filter((contract) => contract.chain === chain)
          .map((contract) => ({ id: coin.id, contract })),
      );

      expect(
        deployments.flatMap((deployment) =>
          deployment.contracts.map((contract) => ({ id: deployment.id, contract })),
        ),
        chain,
      ).toEqual(expected);

      for (const deployment of deployments) {
        expect(deployment.contractCount, chain).toBe(deployment.contracts.length);
        expect(deployment.contracts.length, chain).toBeGreaterThan(0);
        expect(deployment.contracts.every((contract) => contract.chain === chain), chain).toBe(true);
      }
    }
  });

  it("keeps a coin with several same-chain addresses as one entry with distinct rows", () => {
    const multiAddressEntries = getActiveChainIds().flatMap((chain) =>
      getTrackedDeploymentsForChain(chain).filter((deployment) => deployment.contracts.length > 1),
    );

    expect(multiAddressEntries.length).toBeGreaterThan(0);
    for (const deployment of multiAddressEntries) {
      expect(deployment.contractCount).toBeGreaterThan(1);
      expect(new Set(deployment.contracts.map((contract) => contract.address)).size).toBe(
        deployment.contracts.length,
      );
    }
  });

  it("returns no entries for an unknown chain or an active chain with no recorded deployment", () => {
    expect(getTrackedDeploymentsForChain("not-a-chain")).toEqual([]);

    // smartBCH is registered for a cemetery coin only.
    expect(getActiveChainIds()).toContain("smartbch");
    expect(getTrackedDeploymentsForChain("smartbch")).toEqual([]);
  });
});

function chain(id: string, overrides: Partial<ChainSummary>): ChainSummary {
  return {
    id,
    name: id,
    logoPath: "",
    type: "other",
    totalUsd: 0,
    change24h: null,
    change24hPct: null,
    change7d: null,
    change7dPct: null,
    change30d: null,
    change30dPct: null,
    stablecoinCount: 0,
    dominantStablecoin: { id: "", symbol: "", share: 0 },
    topStablecoins: [],
    dominanceShare: 0,
    healthScore: null,
    healthBand: null,
    healthFactors: {
      concentration: 0,
      quality: null,
      pegStability: 0,
      backingDiversity: 0,
      chainEnvironment: 0,
    },
    ...overrides,
  };
}

describe("sortChains", () => {
  it("sorts unavailable global shares last in both directions, distinct from observed zero", () => {
    const shares = [
      chain("unknown", { dominanceShare: null }),
      chain("zero", { dominanceShare: 0 }),
      chain("observed", { dominanceShare: 0.5 }),
    ];
    expect(sortChains(shares, "dominanceShare", "asc").map((row) => row.id)).toEqual(["zero", "observed", "unknown"]);
    expect(sortChains(shares, "dominanceShare", "desc").map((row) => row.id)).toEqual(["observed", "zero", "unknown"]);
  });

  const rows = [
    chain("unknown", { healthScore: null }),
    chain("weak", { healthScore: 10 }),
    chain("strong", { healthScore: 90 }),
  ];

  it("keeps an unscored chain last when sorting descending", () => {
    expect(sortChains(rows, "healthScore", "desc").map((row) => row.id)).toEqual([
      "strong",
      "weak",
      "unknown",
    ]);
  });

  it("keeps an unscored chain last when sorting ascending", () => {
    // `?? -Infinity` used to rank the unmeasured chain as the unhealthiest one.
    expect(sortChains(rows, "healthScore", "asc").map((row) => row.id)).toEqual([
      "weak",
      "strong",
      "unknown",
    ]);
  });
});

describe("chain-ui", () => {
  it("tints a supply change only from Harbor's wake hue threshold; a measured zero stays neutral", () => {
    expect(trendColor(null)).toBe("text-muted-foreground");
    expect(trendColor(0)).toBe("text-foreground");
    expect(trendColor(0.049)).toBe("text-foreground");
    expect(trendColor(WAKE_HUE_PCT / 100)).toBe(DIRECTION_TONE_CLASSES.up);
    expect(trendColor(-WAKE_HUE_PCT / 100)).toBe(DIRECTION_TONE_CLASSES.down);
  });

  it("tints other windows and per-coin changes by direction only, a measured zero neutral", () => {
    expect(deltaColor(null)).toBe("text-muted-foreground");
    expect(deltaColor(0)).toBe("text-foreground");
    expect(deltaColor(0.001)).toBe(DIRECTION_TONE_CLASSES.up);
    expect(deltaColor(-0.001)).toBe(DIRECTION_TONE_CLASSES.down);
    // Ratios print as two-decimal percentage points: a rounded 0.00% is neutral, not signed.
    expect(deltaColor(-0)).toBe("text-foreground");
    expect(deltaColor(0.00001)).toBe("text-foreground");
    expect(deltaColor(-0.000049)).toBe("text-foreground");
    expect(deltaColor(-0.000051)).toBe(DIRECTION_TONE_CLASSES.down);
    expect(deltaColor(0.000051)).toBe(DIRECTION_TONE_CLASSES.up);
  });

  it("never prints a nonzero share as 0.0%", () => {
    expect(formatChainShare(null)).toBe("Unavailable");
    expect(formatChainShare(0)).toBe("0.0%");
    expect(formatChainShare(0.0001)).toBe("<0.1%");
    expect(formatChainShare(0.0006)).toBe("0.1%");
    expect(formatChainShare(0.4631)).toBe("46.3%");
  });
});

type ContractDeployment = NonNullable<StablecoinMeta["contracts"]>[number];

function deployment({
  id = "fixture-usd",
  symbol = "FIX",
  name = "Fixture USD",
  isNavOrVariant = false,
  contracts,
}: {
  id?: string;
  symbol?: string;
  name?: string;
  isNavOrVariant?: boolean;
  contracts: ContractDeployment[];
}): ChainTrackedDeployment {
  return {
    id,
    name,
    symbol,
    href: `/stablecoin/${id}/`,
    pegLabel: "US Dollar",
    backingLabel: "RWA",
    governanceLabel: "CeFi",
    contractCount: contracts.length,
    contracts,
    isNavOrVariant,
  };
}

function render(deployments: ChainTrackedDeployment[], chainName = "Base") {
  return renderToStaticMarkup(createElement(ChainContractTable, { chainName, deployments }));
}

function rowCount(html: string) {
  return html.match(/scope="row"/g)?.length ?? 0;
}

describe("ChainContractTable", () => {
  it("renders null decimals as a dash and explicit zero as a measured zero", () => {
    const html = render([
      deployment({
        contracts: [
          { chain: "base", address: "0x1111111111111111111111111111111111111111", decimals: 0 },
          { chain: "kava", address: "usdx", decimals: null, kind: "native-denom" },
        ],
      }),
    ]);

    expect(html).toContain("0x1111111111111111111111111111111111111111");
    const zeroRow = html.slice(html.indexOf("0x1111111111111111111111111111111111111111"));
    expect(zeroRow.slice(0, zeroRow.indexOf("</tr>"))).toContain(">0<");
    const nullRow = html.slice(html.indexOf(">usdx</td>"));
    expect(nullRow.slice(0, nullRow.indexOf("</tr>"))).toContain(">—<");
  });

  it("renders an unavailable explorer as a dash and never fabricates a link", () => {
    const html = render([
      deployment({ contracts: [{ chain: "kava", address: "usdx", decimals: 6, kind: "native-denom" }] }),
    ]);

    expect(html).not.toContain('target="_blank"');
    expect(html).not.toContain("Explorer</a>");
    expect(html).toContain("—");
  });

  it("keeps two addresses on one chain as two distinct rows pointing at the profile fold", () => {
    const contracts: ContractDeployment[] = [
      { chain: "base", address: "0x1111111111111111111111111111111111111111", decimals: 18 },
      { chain: "base", address: "0x2222222222222222222222222222222222222222", decimals: 18 },
    ];
    const html = render([deployment({ contracts })]);

    expect(rowCount(html)).toBe(2);
    for (const contract of contracts) {
      expect(html).toContain(contract.address);
    }
    // One shared module target: the profile's `#contracts` fold lists both
    // addresses, so rows need no per-deployment fragment.
    expect(html.match(/href="\/stablecoin\/fixture-usd#contracts"/g)).toHaveLength(2);
    expect(html).not.toContain("contract-base");
    expect(html).toContain('<td data-slot="table-cell" class="whitespace-nowrap px-3 py-2">');
  });

  it("caps rows at 20 while the caption reports the complete candidate total", () => {
    const deployments = [
      deployment({
        contracts: Array.from({ length: 23 }, (_, index) => ({
          chain: "base",
          address: `0x${index.toString().padStart(40, "0")}`,
          decimals: 18,
        })),
      }),
      deployment({
        id: "variant-fixture",
        contracts: [{ chain: "base", address: "0x9999999999999999999999999999999999999999", decimals: 18 }],
      }),
    ];
    const html = render(deployments);

    expect(rowCount(html)).toBe(20);
    expect(html).toContain("Showing 20 of 24 recorded deployments");
    // The overflow coin is still reachable through the complete directory on
    // the page; the table's own bound is presentational only.
    expect(html).not.toContain("0x9999999999999999999999999999999999999999");
  });

  it("orders base coins before NAV tokens and variants", () => {
    const html = render([
      deployment({
        id: "variant-first",
        isNavOrVariant: true,
        contracts: [{ chain: "base", address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", decimals: 18 }],
      }),
      deployment({
        id: "base-second",
        contracts: [{ chain: "base", address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", decimals: 18 }],
      }),
    ]);

    expect(html.indexOf("/stablecoin/base-second#")).toBeGreaterThan(-1);
    expect(html.indexOf("/stablecoin/base-second#")).toBeLessThan(html.indexOf("/stablecoin/variant-first#"));
  });

  it("omits the section when the chain has no candidate rows", () => {
    expect(render([])).toBe("");
    expect(render([deployment({ contracts: [] })])).toBe("");
  });
});
