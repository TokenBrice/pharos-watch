import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  buildAddressPriceTargets,
  collectAddressPriceProviderQuotes,
  isCoingeckoOnchainAddressEnabled,
  resolveFallbackChain,
} from "../address-price-providers";
import { runCoingeckoOnchainAddressProvider } from "../address-price-providers/coingecko-onchain";
import { finalizeAddressPriceDiagnosticAttempts } from "../address-price-providers/shared";
import { makeTarget, coingeckoResponse } from "./address-price-providers.test-support";
import {
  applyReviewedAddressPriceTargetOverride,
  getReviewedAddressPriceTargetOverride,
} from "../address-price-providers/reviewed-target-overrides";

const LIVE_PROVIDER = "coingecko-onchain-address" as const;


describe("address price providers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("retains only the explicitly allowlisted CoinGecko Onchain provider", () => {
    expect(isCoingeckoOnchainAddressEnabled({ cgApiKey: "cg" })).toBe(false);
    expect(isCoingeckoOnchainAddressEnabled({ enabledProviders: "coingecko-onchain-address,dexpaprika-address,moralis-address", cgApiKey: "cg" })).toBe(true);
    expect(isCoingeckoOnchainAddressEnabled({ enabledProviders: "coingecko-onchain-address" })).toBe(false);
    expect(isCoingeckoOnchainAddressEnabled({ enabledProviders: "none", cgApiKey: "cg" })).toBe(false);
  });

  it("targets only missing or low-depth rows on CoinGecko-supported chains", () => {
    const targets = buildAddressPriceTargets({
      previousAssetsById: new Map([
        ["thin", { id: "thin", symbol: "THIN", consensusSources: ["coingecko", "defillama-list"] }],
        ["deep", { id: "deep", symbol: "DEEP", consensusSources: ["a", "b", "c"] }],
      ]),
      assets: [
        { id: "thin", symbol: "THIN", address: "base:0x0000000000000000000000000000000000000001", price: 1, priceSource: "coingecko+defillama-list", priceObservedAt: 1_800_000_000 },
        { id: "deep", symbol: "DEEP", address: "base:0x0000000000000000000000000000000000000002", price: 1, priceSource: "coingecko+defillama-list", priceObservedAt: 1_800_000_000 },
      ],
    });
    expect(targets).toMatchObject([{ stablecoinId: "thin", chain: "base", providerChainId: "base", address: "0x0000000000000000000000000000000000000001" }]);
  });

  it("refreshes lane-owned rows, then rows that lost a price, then rows this lane only corroborates", () => {
    const assets = [
      { id: "lane-owned", symbol: "USDA", address: "berachain:0xff12470a969dd362eb6595ffb44c82c959fe9acc", price: 0.975, priceSource: "coingecko-onchain-address", priceConfidence: "fallback", priceObservedAt: 1_800_000_000 },
      { id: "corroborated-fallback", symbol: "PMUSD", address: "base:0x0000000000000000000000000000000000000003", price: 0.408, priceSource: "defillama-contract", priceConfidence: "fallback", agreeSources: ["defillama-contract", "coingecko-onchain-address"], priceObservedAt: 1_800_000_000 },
      { id: "priced-elsewhere", symbol: "THIN", address: "base:0x0000000000000000000000000000000000000001", price: 1, priceSource: "coingecko", priceConfidence: "single-source", consensusSources: ["coingecko", "coingecko-onchain-address"], priceObservedAt: 1_800_000_000 },
      { id: "no-price", symbol: "NONE", address: "base:0x0000000000000000000000000000000000000002", price: null },
    ];
    const shared = { assets, previousAssetsById: new Map(assets.map((asset) => [asset.id, asset])), nowSec: 1_800_000_100 };

    expect(buildAddressPriceTargets({ ...shared, cohort: "coverage-refresh" }).map((target) => target.stablecoinId))
      .toEqual(["lane-owned", "no-price", "corroborated-fallback"]);
    expect(buildAddressPriceTargets(shared).map((target) => target.stablecoinId))
      .toEqual(expect.arrayContaining(["lane-owned", "corroborated-fallback", "priced-elsewhere", "no-price"]));
  });

  it("narrows a hinted row to its last successful deployment and ignores unknown hints", () => {
    const asset = { id: "lane-owned", symbol: "USDA", address: "0x0000000000000000000000000000000000000003", chains: ["ethereum", "base"], price: 0.975, priceSource: "coingecko-onchain-address", priceConfidence: "fallback", priceObservedAt: 1_800_000_000 };
    const targetChains = (hint?: { chain: string; address: string }) =>
      buildAddressPriceTargets({ assets: [asset], cohort: "coverage-refresh", ...(hint ? { deploymentHints: new Map([[asset.id, hint]]) } : {}) }).map((target) => target.chain);

    expect(targetChains()).toEqual(["base", "ethereum"]);
    expect(targetChains({ chain: "base", address: asset.address })).toEqual(["base"]);
    expect(targetChains({ chain: "solana", address: asset.address })).toEqual(["base", "ethereum"]);
    expect(targetChains({ chain: "base", address: "0x0000000000000000000000000000000000000004" })).toEqual(["base", "ethereum"]);
  });

  it("treats bare EVM fallback addresses as undecidable and non-EVM addresses as Solana", () => {
    expect(resolveFallbackChain("0x0000000000000000000000000000000000000001")).toBeNull();
    expect(resolveFallbackChain("So11111111111111111111111111111111111111112")).toBe("solana");
  });

  it("builds targets from explicit chain hints and bare Solana addresses", () => {
    const targets = buildAddressPriceTargets({
      assets: [
        { id: "chain-hint", symbol: "CHAIN", address: "0x0000000000000000000000000000000000000003", chains: ["Base"] },
        { id: "bare-solana", symbol: "SOL", address: "So11111111111111111111111111111111111111112" },
      ],
    });
    expect(targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ stablecoinId: "chain-hint", chain: "base", providerChainId: "base" }),
      expect.objectContaining({ stablecoinId: "bare-solana", chain: "solana", providerChainId: "solana" }),
    ]));
  });

  it("reports the live provider's empty and circuit-blocked branches", async () => {
    const empty = await collectAddressPriceProviderQuotes({ targets: [], sourceAllowed: true, config: { cgApiKey: "cg" }, nowSec: 1_800_000_000 });
    expect(empty.providerOutcome).toBe("success");
    expect(empty.diagnostics[0]?.stage).toBe("no-candidates");

    const blocked = await collectAddressPriceProviderQuotes({ targets: [makeTarget()], sourceAllowed: false, config: { cgApiKey: "cg" }, nowSec: 1_800_000_000 });
    expect(blocked.providerOutcome).toBe("neutral");
    expect(blocked.diagnostics[0]?.assetAttempts?.[0]).toMatchObject({ state: "skipped", skipReason: "circuit-open" });
  });

  it("collects successful quotes through the live single-provider path", async () => {
    const target = makeTarget();
    const fetchMock = mockFetch([{ match: () => true, respond: () => coingeckoResponse(target.address, "1.001", "75000", "10000") }]);
    const result = await collectAddressPriceProviderQuotes({ targets: [target], sourceAllowed: true, config: { cgApiKey: "cg" }, nowSec: 1_800_000_000 });
    expect(result.providerOutcome).toBe("success");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.quotesByStablecoinId.get(target.stablecoinId)).toEqual([expect.objectContaining({
      stablecoinId: "fixture-usd", source: "coingecko-onchain-address", priceUsd: 1.001, observedAt: 1_800_000_000, observedAtMode: "local_fetch",
    })]);
  });

  it("rejects an unreviewed CoinGecko quote without parseable liquidity", async () => {
    const target = makeTarget();
    mockFetch([{ match: () => true, body: { data: [{ attributes: { address: "" } }, { attributes: { address: target.address, price_usd: "1.001" } }] } }]);
    const result = await runCoingeckoOnchainAddressProvider([target], "cg-key", undefined, 1_800_000_000, Date.now() + 60_000);
    expect(result.quotes).toEqual([]);
    expect(result.rejectedTargets).toEqual({ "missing-liquidity": 1 });
    expect(result.diagnostics[0]?.rejectionReasonCounts).toMatchObject({ "invalid-shape": 1 });
  });

  it.each([[undefined, 1], ["100", 0]] as const)("prioritizes the reviewed deployment and keeps its liquidity permission bounded (%s)", async (liquidity, acceptedCount) => {
    const reviewed = makeTarget({
      stablecoinId: "vusd-virtue",
      chain: "iota-evm",
      providerChainId: "iota-evm",
      address: "0x10740259a1860af3327dd0642ee35d6e8e7143ff",
    });
    const ordinary = makeTarget({ chain: "iota-evm", providerChainId: "iota-evm" });
    const fetchMock = mockFetch([{
      match: () => true,
      body: { data: [{ attributes: {
        address: reviewed.address,
        price_usd: "1.001",
        total_reserve_in_usd: liquidity,
      } }] },
    }]);

    const result = await runCoingeckoOnchainAddressProvider(
      [ordinary, reviewed], "cg-key", undefined, 1_800_000_000, Date.now() + 60_000,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/tokens/multi/${reviewed.address},${ordinary.address}`);
    expect(result.quotes).toHaveLength(acceptedCount);
    if (acceptedCount > 0) expect(result.quotes[0].stablecoinId).toBe(reviewed.stablecoinId);
    else expect(result.rejectedTargets["price-rejected"]).toBe(1);
  });

  it("tracks resolved and request-cap-skipped live targets through the adapter", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const targets = Array.from({ length: 255 }, (_, i) => makeTarget({
      stablecoinId: `fixture-${i}`, address: `0x${i.toString(16).padStart(40, "0")}`,
    }));
    const fetch = mockFetch([{ match: () => true, respond: (request) => {
      const address = new URL(request.url).pathname.split("/tokens/multi/")[1]!.split(",")[0]!;
      return coingeckoResponse(address, "1", "75000");
    } }]);
    const pending = runCoingeckoOnchainAddressProvider(targets, "cg", undefined, 1_800_000_000, Date.now() + 60_000);
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ attemptedRequests: 5, successfulRequests: 5 });
    expect(result.diagnostics[0]?.assetAttempts?.[0]).toMatchObject({ result: "resolved", observedAt: 1_800_000_000 });
    const capped = result.diagnostics[result.diagnostics.length - 1]!;
    expect(capped.candidateCount).toBe(105);
    expect(capped.assetAttempts).toHaveLength(100);
    expect(capped.assetAttempts?.[0]).toMatchObject({ state: "skipped", skipReason: "request-cap", rejectionClass: "cap" });
  });

  it.each([
    ["404", 404, "unindexed", "success", "non-ok"],
    ["malformed JSON", 200, "{broken", "failure", "SyntaxError"],
    ["upstream failure", 500, "unavailable", "failure", "non-ok"],
  ])("preserves the outcome and failed asset evidence for %s", async (_label, status, body, outcome, errorClass) => {
    mockFetch([{ match: () => true, respond: () => new Response(body, { status }) }]);
    const result = await collectAddressPriceProviderQuotes({
      targets: [makeTarget()], sourceAllowed: true, config: { cgApiKey: "cg" }, nowSec: 1_800_000_000,
    });
    expect(result.providerOutcome).toBe(outcome);
    expect(result).toMatchObject({ attemptedRequests: 1, successfulRequests: 0 });
    expect(result.diagnostics[0]?.assetAttempts?.[0]).toMatchObject({ result: "failed", rejectionClass: errorClass });
  });

  it("keeps a deadline-skipped request neutral without attempting transport", async () => {
    const fetch = mockFetch([]);
    const result = await collectAddressPriceProviderQuotes({
      targets: [makeTarget()], sourceAllowed: true, config: { cgApiKey: "cg" }, nowSec: 1_800_000_000, budgetMs: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ providerOutcome: "neutral", attemptedRequests: 0, successfulRequests: 0 });
    expect(result.diagnostics[0]?.assetAttempts?.[0]).toMatchObject({ state: "skipped", skipReason: "deadline", rejectionClass: "timeout" });
  });

  it("marks unresolved attempts rejected from an exact shared provider rejection", () => {
    const target = makeTarget();
    const diagnostic = finalizeAddressPriceDiagnosticAttempts({
      source: LIVE_PROVIDER, stage: "primary", endpoint: "rejected", status: 200, ok: true, success: true,
      candidateCount: 1, rejectionReasonCounts: { "price-rejected": 1 },
      assetAttempts: [{ assetId: target.stablecoinId, adapter: LIVE_PROVIDER, source: LIVE_PROVIDER,
        chain: target.chain, target: target.address, state: "attempted", result: "unresolved", replaySafe: true }],
    }, []);
    expect(diagnostic.assetAttempts?.[0]).toMatchObject({ result: "rejected", rejectionClass: "price-rejected" });
  });

});

const VUSD_DEPLOYMENT = {
  chain: "iota-evm",
  address: "0x10740259a1860af3327dd0642ee35d6e8e7143ff",
};

describe("reviewed address-price target overrides", () => {
  it("recognizes and selects only the reviewed canonical deployment", () => {
    expect(getReviewedAddressPriceTargetOverride({
      stablecoinId: "vusd-virtue",
      ...VUSD_DEPLOYMENT,
    })).toEqual({ stablecoinId: "vusd-virtue", ...VUSD_DEPLOYMENT, prioritizeRequests: true, allowMissingLiquidity: true });

    expect(applyReviewedAddressPriceTargetOverride({
      stablecoinId: "vusd-virtue",
      deployments: [VUSD_DEPLOYMENT, {
        chain: "base",
        address: "0x0000000000000000000000000000000000000001",
      }],
      metadataDeployments: [VUSD_DEPLOYMENT],
      providerChainMap: { "iota-evm": "iota-evm", base: "base" },
    })).toEqual([VUSD_DEPLOYMENT]);
  });

  it("fails closed when current metadata no longer contains the override", () => {
    expect(applyReviewedAddressPriceTargetOverride({
      stablecoinId: "vusd-virtue",
      deployments: [VUSD_DEPLOYMENT],
      metadataDeployments: [],
      providerChainMap: { "iota-evm": "iota-evm" },
    })).toEqual([]);
  });

  it("preserves Base58 case for Solana mints and fails non-empty all-invalid batches", async () => {
    const solTarget = makeTarget({
      stablecoinId: "usdc-circle", symbol: "USDC", chain: "solana", providerChainId: "solana",
      address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    });
    mockFetch([{
      match: "onchain/networks/solana/tokens/multi",
      body: coingeckoResponse("EpjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "1.014", "200000"),
    }]);
    const caseMismatch = await runCoingeckoOnchainAddressProvider([solTarget], "cg", undefined, 1_800_000_000, Date.now() + 5_000);
    expect(caseMismatch.quotes).toEqual([]);

    mockFetch([{ match: "onchain/networks/solana/tokens/multi", body: { data: [null, {}] } }]);
    const allInvalid = await runCoingeckoOnchainAddressProvider([solTarget], "cg", undefined, 1_800_000_000, Date.now() + 5_000);
    expect(allInvalid.successfulRequests).toBe(0);
    expect(allInvalid.diagnostics[0]).toMatchObject({ success: false, errorClass: "invalid-shape" });
  });
});
