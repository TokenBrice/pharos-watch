import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getActiveChainIds } from "@shared/lib/chains";
import { CHAIN_META } from "@shared/types/chain-identity";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { isChainProfileIndexable, MIN_INDEXABLE_CHAIN_STABLECOINS } from "@/lib/chain-indexing";
import { buildChainProfileJsonLd } from "@/lib/chain-json-ld";
import { CHAIN_CONTRACT_TABLE_PILOTS } from "@/lib/presentation-pilots.mjs";
import { getTrackedDeploymentsForChain, rankChainDeployments } from "../static-chain-content";
import ChainProfilePage, { generateMetadata } from "./page";

vi.mock("next/link", async (original) => {
  const { default: Link } = await original<typeof import("next/link")>();
  return { default: (props: React.ComponentProps<typeof Link>) => {
    if (String(props.href).startsWith("/stablecoin/")) expect(props.prefetch).toBe(false);
    return <Link {...props} />;
  } };
});

vi.mock("./client", () => ({
  ChainProfileClient: ({ chainId }: { chainId: string }) => (
    <div data-testid="chain-profile-client">chain client {chainId}</div>
  ),
}));

const PILOT_CHAINS = CHAIN_CONTRACT_TABLE_PILOTS;

/** Base coins first, then NAV tokens and variants: the table's documented order. */
function orderedChainContracts(chain: string) {
  const deployments = getTrackedDeploymentsForChain(chain);
  return [
    ...deployments.filter((deployment) => !deployment.isNavOrVariant),
    ...deployments.filter((deployment) => deployment.isNavOrVariant),
  ].flatMap((deployment) => deployment.contracts.map((contract) => ({ deployment, contract })));
}

async function renderChainPage(chain: string) {
  return renderToStaticMarkup(await ChainProfilePage({ params: Promise.resolve({ chain }) }));
}

/**
 * `<Link>` keeps the canonical `trailingSlash` form in a real build and strips
 * it in this bare SSR environment, so accept either before the fragment.
 */
function expectContractModuleHref(html: string, href: string) {
  const base = href.replace(/\/+$/, "");
  const candidates = [`href="${base}#contracts"`, `href="${base}/#contracts"`];
  expect(candidates.some((candidate) => html.includes(candidate)), candidates.join(" | ")).toBe(true);
}

function expectHrefAllowTrailingSlash(html: string, href: string) {
  const base = href.replace(/\/+$/, "");
  expect(html.includes(`href="${base}"`) || html.includes(`href="${base}/"`)).toBe(true);
}

describe("ChainProfilePage", () => {
  it("decouples visible H1 from SEO title and folds the deployment list inside a disclosure", async () => {
    const html = renderToStaticMarkup(
      await ChainProfilePage({ params: Promise.resolve({ chain: "ethereum" }) }),
    );
    const meta = await generateMetadata({ params: Promise.resolve({ chain: "ethereum" }) });

    expect(meta.title).toContain("Ethereum Stablecoins: USDT, USDC, and USDe, Supply & Risk");
    expect(html).toContain(">Ethereum Stablecoins</h1>");
    expect(html).not.toContain("Ethereum Stablecoins: USDT, USDC, and USDe, Supply &amp; Risk</h1>");
    expect(html).not.toContain("Crawlable links");
    expect(html).toContain("Ethereum has");
    expect(html).toContain("Compare cohort");
    expect(html).toContain("Set up alerts");
    expect(html).toContain("chain client ethereum");
    expect(html).toContain("Tracked stablecoins on Ethereum");
    expect(html).toContain("<details");
    expect(html).toContain('href="/stablecoin/usdc-circle"');
    expect(html).toContain('href="/stablecoins"');
    expect(html).toContain('href="/safety-scores"');
    expect(html).toContain("Stablecoin Research Surfaces");
    expect(html.indexOf("chain client ethereum")).toBeLessThan(html.indexOf("Tracked stablecoins on Ethereum"));
    expect(html.indexOf("Tracked stablecoins on Ethereum")).toBeLessThan(html.indexOf("Related Stablecoin Hubs"));
    expect(html.indexOf("chain client ethereum")).toBeLessThan(html.indexOf("Related Stablecoin Hubs"));
  });

  it("links the leading base stablecoins, not a parent coin plus its wrappers", async () => {
    const html = await renderChainPage("ethereum");
    const coins = "usdt-tether,usdc-circle,usde-ethena,usds-sky";
    expect(html.includes(`href="/compare#coins=${coins}"`) || html.includes(`href="/compare/#coins=${coins}"`)).toBe(true);
  });

  it("lets variants fill the compare cohort only after every base coin", () => {
    for (const chain of getActiveChainIds()) {
      const deployments = getTrackedDeploymentsForChain(chain);
      const selected = rankChainDeployments(deployments).slice(0, 4).map((deployment) => deployment.id);
      const baseIds = new Set(deployments.filter((deployment) => !deployment.isNavOrVariant).map((deployment) => deployment.id));
      const firstVariant = selected.findIndex((id) => !baseIds.has(id));
      expect(firstVariant === -1 || selected.slice(firstVariant).every((id) => !baseIds.has(id)), chain).toBe(true);
      if (firstVariant !== -1) expect(firstVariant, chain).toBe(Math.min(baseIds.size, 4));
    }
  });

  it("noindexes chain profiles with fewer tracked stablecoins than the bar, and only those", async () => {
    for (const chain of getActiveChainIds()) {
      const thin = getTrackedDeploymentsForChain(chain).length < MIN_INDEXABLE_CHAIN_STABLECOINS;
      expect(isChainProfileIndexable(chain), chain).toBe(!thin);
    }
    const thinChain = getActiveChainIds().find((chain) => !isChainProfileIndexable(chain))!;
    const thinMetadata = await generateMetadata({ params: Promise.resolve({ chain: thinChain }) });
    expect(thinMetadata.robots).toEqual({ index: false, follow: true });
    const ethereumMetadata = await generateMetadata({ params: Promise.resolve({ chain: "ethereum" }) });
    expect(ethereumMetadata.robots).toMatchObject({ index: true, follow: true });
  });

  it("ranks base coins ahead of NAV tokens and variants, and writes whole-sentence descriptions", async () => {
    for (const chain of getActiveChainIds()) {
      const deployments = getTrackedDeploymentsForChain(chain).filter((deployment) => !isTokenizedFundId(deployment.id));
      const metadata = await generateMetadata({ params: Promise.resolve({ chain }) });
      const description = String(metadata.description);
      expect(description, chain).toMatch(/\.$/);
      expect(description, chain).not.toContain("…");
      expect(description, chain).not.toMatch(/tracked deployments?/);
      const baseSymbols = [...new Set(deployments.filter((d) => !d.isNavOrVariant).map((d) => d.symbol))];
      if (baseSymbols.length >= 3) {
        const [first, second, third] = baseSymbols;
        expect(description, chain).toContain(`${first}, ${second}, and ${third}.`);
      }
    }
  });

  it("places the bounded contract table below the live client and above the full directory", async () => {
    const html = await renderChainPage("solana");

    expect(html.indexOf("chain client solana")).toBeLessThan(html.indexOf("Recorded contract addresses on Solana"));
    expect(html.indexOf("Recorded contract addresses on Solana")).toBeLessThan(
      html.indexOf("Tracked stablecoins on Solana"),
    );
  });

  it.each(PILOT_CHAINS)("renders a bounded four-column contract table on $chain", async ({ chain, chainName }) => {
    const html = await renderChainPage(chain);
    const candidates = orderedChainContracts(chain);
    const shown = candidates.slice(0, 20);

    expect(html).toContain(`Recorded contract addresses on ${chainName}`);
    expect(html).toContain('id="chain-contract-addresses"');
    expect(html).toContain(`Showing ${shown.length} of ${candidates.length} recorded deployments`);
    expect(shown.length).toBe(Math.min(20, candidates.length));
    expect(html.match(/scope="col"/g)).toHaveLength(4);
    expect(html.match(/scope="row"/g)).toHaveLength(shown.length);
    for (const header of ["Asset", "Contract address", "Decimals", "Explorer"]) {
      expect(html).toContain(`>${header}</th>`);
    }

    for (const { deployment, contract } of shown) {
      expect(html).toContain(`>${contract.address}<`);
      expectContractModuleHref(html, deployment.href);
    }
  });

  it.each(PILOT_CHAINS)("keeps every profile directory link on $chain, including overflow", async ({ chain }) => {
    const html = await renderChainPage(chain);
    const deployments = getTrackedDeploymentsForChain(chain);
    const candidates = orderedChainContracts(chain);

    expect(deployments.length).toBeGreaterThan(0);
    for (const deployment of deployments) {
      expectHrefAllowTrailingSlash(html, deployment.href);
    }
    expect(html).toContain("Tracked stablecoins on");
    if (candidates.length > 20) {
      const lastDeployment = deployments[deployments.length - 1];
      expectHrefAllowTrailingSlash(html, lastDeployment.href);
    }
  });

  it.each([
    { chain: "solana", coinId: "usdc-circle" },
    { chain: "base", coinId: "usdc-circle" },
    { chain: "tron", coinId: "usdt-tether" },
  ])("renders the exact $coinId address recorded on $chain", async ({ chain, coinId }) => {
    const html = await renderChainPage(chain);
    const deployment = getTrackedDeploymentsForChain(chain).find((entry) => entry.id === coinId);
    expect(deployment).toBeDefined();
    const contract = deployment!.contracts[0];

    expect(html).toContain(contract.address);
    expectContractModuleHref(html, deployment!.href);
  });

  it("tags the C6 original cohort", () => {
    expect(PILOT_CHAINS.filter((p) => p.cohort === "c6-original").map((p) => p.chain)).toEqual(["solana", "base", "tron"]);
    for (const p of PILOT_CHAINS) expect(CHAIN_META[p.chain]?.name).toBe(p.chainName);
  });

  it("keeps a nonpilot profile unchanged", async () => {
    const html = await renderChainPage("avalanche");
    expect(html).not.toContain("chain-contract-addresses");
    expect(html).not.toContain("Recorded contract addresses on");
    expect(html).toContain("Tracked stablecoins on Avalanche");
  });

  it("adds no table to a nonpilot chain with no recorded deployment", async () => {
    const html = await renderChainPage("bittorrent");
    expect(html).not.toContain("chain-contract-addresses");
    expect(html).not.toContain("Recorded contract addresses on");
  });

  it("keeps chain JSON-LD coin-level, never one entry per address", () => {
    const chainId = "solana";
    const deployments = getTrackedDeploymentsForChain(chainId);
    const [, itemList] = buildChainProfileJsonLd({ chainId, meta: CHAIN_META[chainId], deployments });

    expect(itemList.numberOfItems).toBe(deployments.length);
    expect(itemList.itemListElement).toHaveLength(deployments.length);
    expect(JSON.stringify(itemList)).not.toContain("contracts");
  });

  it("lists tokenized funds apart and never counts them as stablecoins in copy or JSON-LD", async () => {
    const withFunds = getActiveChainIds().filter((chain) =>
      getTrackedDeploymentsForChain(chain).some((deployment) => isTokenizedFundId(deployment.id)),
    );
    expect(withFunds.length).toBeGreaterThan(0);
    for (const chain of withFunds) {
      const deployments = getTrackedDeploymentsForChain(chain);
      const stablecoins = deployments.filter((deployment) => !isTokenizedFundId(deployment.id));
      const funds = deployments.filter((deployment) => isTokenizedFundId(deployment.id));
      const html = await renderChainPage(chain);
      const metadata = await generateMetadata({ params: Promise.resolve({ chain }) });
      const [, itemList] = buildChainProfileJsonLd({ chainId: chain, meta: CHAIN_META[chain], deployments: stablecoins });
      const [firstFund] = funds;

      expect(html, chain).toContain(stablecoins.length === 0
        ? "zero active tracked stablecoin contracts"
        : `${stablecoins.length} stablecoins in the checked-in Pharos registry`);
      expect(html, chain).toContain(funds.length === 1
        ? "1 tracked tokenized fund, which is not a stablecoin"
        : `${funds.length} tracked tokenized funds, which are not stablecoins`);
      expect(html, chain).toContain("Tracked tokenized funds on");
      expectHrefAllowTrailingSlash(html, firstFund.href);
      expect(`${metadata.title} ${metadata.description}`, chain).not.toContain(firstFund.symbol);
      expect(itemList.numberOfItems).toBe(stablecoins.length);
    }
  });
});
