import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { describe, expect, it } from "vitest";
import { appendLinkedVariantParentYieldSources } from "../resolve-linked-variants";
import { appendPoolFamilyYieldSources, enforceExternalOpportunityTvlEligibility } from "../resolve-pools";
import { resolveYieldTypeLabel } from "../source-risk";
import { deriveYieldSourceRole } from "../publication-decisions";
import type { ResolvedYield, ResolvedYieldCandidate, ResolvedYieldEntry } from "../types";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { EvaluatedYieldSource } from "../evaluation";
import { buildYieldIdentityLookups, canUseSymbolOnlyYieldMatch, resolveYieldCandidateStablecoinId } from "../identity";
import { evaluateYieldSourcesCooperative } from "../evaluation";
import { baseEvaluationInput } from "../../__tests__/yield-evaluation.test-support";

function source(overrides: Partial<ResolvedYield> = {}): ResolvedYield {
  return { currentApy: 4, apyBase: 4, apyReward: null, sourcePool: "test-pool", sourceTvlUsd: 2_000_000, dataSource: "protocol-api", exchangeRate: null, sourceKey: "test-pool", chain: "Ethereum", ...overrides };
}
function resolve(supplementalCandidates: ResolvedYieldCandidate[] = [], supplies = new Map<string, number>()): ResolvedYieldEntry[] {
  const resolved: ResolvedYieldEntry[] = [];
  appendPoolFamilyYieldSources({ resolved, supplementalCandidates, safetyScores: new Map([["usdc-circle", { score: 85, grade: "A" }]]), safetySnapshotAvailable: true, stablecoinSupplyById: supplies, stablecoinSupplyMapState: "ok" });
  return resolved;
}
async function evaluated(entry: ResolvedYieldEntry): Promise<EvaluatedYieldSource> {
  const startSec = Math.floor(Date.now() / 1000);
  return (await evaluateYieldSourcesCooperative(baseEvaluationInput({
    startSec,
    resolved: [{ ...entry, yield: { ...entry.yield!, sourceObservedAt: startSec } }],
    safetyScores: new Map([[entry.id, { score: 80, grade: "B+" }]]),
    stablecoinSupplyById: new Map([[entry.id, 1_000_000]]),
  }), { yieldToEventLoop: () => Promise.resolve() })).evaluatedSources[0];
}

describe("yield identity and ownership boundaries", () => {
  it("rejects held supplemental opportunities while keeping unblocked ones", () => {
    const resolved = resolve([
      { stablecoinId: "usdc-circle", symbol: "USDC", chain: "ethereum", yield: source({ project: "loopscale-lending", yieldType: "lending-opportunity", sourceKey: "protocol-api:loopscale:usdc" }) },
      { stablecoinId: "usdc-circle", symbol: "USDC", chain: "ethereum", yield: source({ project: "aave-v3", yieldType: "lending-opportunity", sourceKey: "aave-v3-onchain:ethereum:0xa0b8" }) },
    ]);
    expect(resolved.filter((entry) => entry.id === "usdc-circle").map((entry) => entry.yield?.project)).toEqual(["aave-v3"]);
  });

  it("does not attach Axis USDx to Hex Trust even with a matching ticker", () => {
    const candidates = ["0xa1fa7777974312f7d801a8880714a218f76233f8", "0xf8750b54d86be7ae9e32b4a0c826811198d63313"].map((address) => ({ symbol: "USDX", chain: "ethereum", address, yield: source({ sourceKey: address, dataSource: "protocol-api", yieldType: "fixed-yield" }) }));
    const resolved = resolve(candidates);
    expect(resolved.map((entry) => [entry.id, entry.yield?.sourceKey])).toEqual([
      ["usdx-axis", candidates[0].address],
      ["usdx-hex-trust", candidates[1].address],
    ]);
  });

  it("gates tracked opportunities but not native receipts and uses each candidate chain", () => {
    const resolved: ResolvedYieldEntry[] = [
      { id: "missing", symbol: "M", yield: source({ yieldType: resolveYieldTypeLabel({ id: "zchf-frankencoin", dataSource: "defillama" }) }) },
      { id: "native", symbol: "N", yield: source({ yieldType: "lending-vault" }) },
      { id: "deposit", symbol: "D", yield: source({ yieldType: "lending-opportunity", chain: "Ethereum", sourceTvlUsd: 60_000 }) },
      { id: "deposit", symbol: "D", yield: source({ yieldType: "lending-opportunity", chain: "Solana", sourceTvlUsd: 60_000 }) },
    ];
    expect(enforceExternalOpportunityTvlEligibility(resolved, new Map([["deposit", 1_000_000]]))).toEqual({ "supply-unavailable": 1, "tvl-null": 0, "tvl-thin": 1 });
    expect(resolved.map((entry) => [entry.id, entry.yield?.chain])).toEqual([["native", "Ethereum"], ["deposit", "Solana"]]);
  });

  it("keeps sDOLA native and projects its yield to DOLA only as a deposit opportunity", async () => {
    const entries: ResolvedYieldEntry[] = [{ id: "sdola-inverse-finance", symbol: "sDOLA", yield: source({ sourceKey: "onchain:sdola-inverse-finance", dataSource: "onchain", yieldType: resolveYieldTypeLabel({ id: "sdola-inverse-finance", dataSource: "onchain" }) }) }];
    appendLinkedVariantParentYieldSources(entries);
    expect(deriveYieldSourceRole(await evaluated(entries[0]), { isSelected: true })).toBe("canonical-holder");
    expect(entries.find((entry) => entry.id === "dola-inverse-finance")?.yield?.yieldType).toBe("lending-opportunity");
  });
});

/**
 * Audit Q-146: the identity disambiguation resolver decides whether an
 * auto-discovered yield source is attributed to a tracked stablecoin. The
 * ambiguity-vs-unique boundary is the exact cross-wiring risk the lending
 * collision blocklist guards against, so it is covered here directly.
 */
function makeCoin(id: string, symbol: string, contracts: Array<{ chain: string; address: string }>): StablecoinMeta {
  return makeStablecoinMeta({ id, name: symbol, symbol, contracts: contracts.map((contract) => ({ ...contract, decimals: 6 })) });
}

describe("resolveYieldCandidateStablecoinId", () => {
  it("prefers an exact chain-address match even when the symbol is ambiguous", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("usdx-a", "USDX", [{ chain: "ethereum", address: "0xAAA" }]),
      makeCoin("usdx-b", "USDX", [{ chain: "arbitrum", address: "0xBBB" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId({ symbol: "USDX", chain: "ethereum", address: "0xAAA" }, lookups);

    expect(result).toEqual({
      status: "matched",
      stablecoinId: "usdx-a",
      matchType: "chain-address",
    });
  });

  it("preserves mixed-case Solana mint identity before ambiguous symbol fallback", () => {
    const targetMint = "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1";
    const lookups = buildYieldIdentityLookups([
      makeCoin("usdx-a", "USDX", [{ chain: "solana", address: targetMint }]),
      makeCoin("usdx-b", "USDX", [{ chain: "solana", address: "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus" }]),
    ]);

    expect(
      resolveYieldCandidateStablecoinId({ symbol: "USDX", chain: "Solana", address: targetMint }, lookups),
    ).toEqual({
      status: "matched",
      stablecoinId: "usdx-a",
      matchType: "chain-address",
    });
    expect(
      resolveYieldCandidateStablecoinId(
        { symbol: "USDX", chain: "solana", address: targetMint.toLowerCase() },
        lookups,
      ),
    ).toEqual({ status: "unresolved" });
  });

  it("rejects a contradictory address even when the chain-scoped symbol is unique", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("usdx-a", "USDX", [{ chain: "ethereum", address: "0xAAA" }]),
      makeCoin("usdx-b", "USDX", [{ chain: "arbitrum", address: "0xBBB" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId(
      { symbol: "USDX", chain: "arbitrum", address: "0xUNKNOWN" },
      lookups,
    );

    expect(result).toEqual({ status: "unresolved" });
    expect(resolveYieldCandidateStablecoinId({ symbol: "USDX", chain: "arbitrum" }, lookups)).toEqual({
      status: "matched",
      stablecoinId: "usdx-b",
      matchType: "unique-chain-symbol",
    });
  });

  it("returns ambiguous when two coins share the symbol on the same chain", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("usdx-a", "USDX", [{ chain: "ethereum", address: "0xAAA" }]),
      makeCoin("usdx-b", "USDX", [{ chain: "ethereum", address: "0xBBB" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId(
      { symbol: "USDX", chain: "ethereum" },
      lookups,
    );

    expect(result).toEqual({ status: "ambiguous" });
  });

  it("resolves a unique symbol globally when no chain is provided", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("solo-usd", "SOLO", [{ chain: "ethereum", address: "0xCCC" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId({ symbol: "SOLO", chain: null, address: null }, lookups);

    expect(result).toEqual({
      status: "matched",
      stablecoinId: "solo-usd",
      matchType: "unique-symbol",
    });
  });

  it("returns ambiguous when two coins share a symbol globally and no chain narrows it", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("usdx-a", "USDX", [{ chain: "ethereum", address: "0xAAA" }]),
      makeCoin("usdx-b", "USDX", [{ chain: "arbitrum", address: "0xBBB" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId({ symbol: "USDX", chain: null, address: null }, lookups);

    expect(result).toEqual({ status: "ambiguous" });
  });

  it("is unresolved when the candidate symbol is empty", () => {
    const lookups = buildYieldIdentityLookups([
      makeCoin("solo-usd", "SOLO", [{ chain: "ethereum", address: "0xCCC" }]),
    ]);

    const result = resolveYieldCandidateStablecoinId({ symbol: "", chain: "ethereum", address: "0xNOPE" }, lookups);

    expect(result).toEqual({ status: "unresolved" });
  });
});

describe("canUseSymbolOnlyYieldMatch", () => {
  it.each([
    ["another coin shares the symbol globally", "arbitrum", null, false],
    ["the coin is the unique holder of the symbol on the given chain", "arbitrum", "ethereum", true],
    ["another same-symbol coin also lives on the given chain", "ethereum", "ethereum", false],
    ["the symbol is globally unique and no chain is given", null, null, true],
  ])("when %s", (_label, siblingChain, chain, expected) => {
    const coin = makeCoin("usdx-a", "USDX", [{ chain: "ethereum", address: "0xAAA" }]);
    const siblings = siblingChain ? [makeCoin("usdx-b", "USDX", [{ chain: siblingChain, address: "0xBBB" }])] : [];

    expect(canUseSymbolOnlyYieldMatch(coin, buildYieldIdentityLookups([coin, ...siblings]), chain)).toBe(expected);
  });
});
