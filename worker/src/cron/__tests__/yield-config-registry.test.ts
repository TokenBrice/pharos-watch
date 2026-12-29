import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { FROZEN_IDS, PRE_LAUNCH_STABLECOINS, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta, isPreLaunchStablecoinMeta } from "@shared/lib/stablecoins/status";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../../lib/yield-config/yield-config-explicit-pools";
import {
  AUTO_LENDING_POOL_MAP,
  AUTO_LENDING_SAFETY_BYPASS_IDS,
  AUTO_LENDING_COLLISION_BLOCKLIST,
  isAutoLendingCollisionBlockedForStablecoin,
  LENDING_PROTOCOL_ALLOWLIST,
  LENDING_PROTOCOL_LABELS,
} from "../../lib/yield-config/yield-config-lending-protocols";
import { isReviewedYieldSourceExcluded, YIELD_OPPORTUNITY_EXCLUSIONS } from "../../lib/yield-config/yield-opportunity-exclusions";
import {
  CHAINLINK_NAV_YIELD_CONFIGS,
  CHAINLINK_NAV_YIELD_ENABLED_IDS,
  ON_CHAIN_RATE_CONFIGS,
  PRICE_DERIVED_FALLBACK_IDS,
  RATE_DERIVED_CONFIGS,
} from "../../lib/yield-config/yield-config-rate-sources";
import { YIELD_ADAPTER_MANIFEST } from "../../lib/yield-config/yield-config";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import {
  DIRECT_PROTOCOL_API_STRATEGIES,
  INTENTIONAL_GAP_REASONS,
  YIELD_ADAPTER_LIFECYCLE,
} from "../../lib/yield-config/yield-config-rate-sources";
import { STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY } from "../yield-sync/sources-optional";
import { isPriceDerivedYieldEligible, NON_HOLDER_YIELD_SOURCES } from "../../lib/yield-config/yield-config-registry";
import { buildOnChainSourceKey } from "../../lib/yield-utils";

const onChainIds = new Set(ON_CHAIN_RATE_CONFIGS.map((config) => config.stablecoinId));
const autoLendingPoolsById: Readonly<Partial<Record<string, string>>> = AUTO_LENDING_POOL_MAP;
const rateDerivedIds = new Set(RATE_DERIVED_CONFIGS.map((config) => config.stablecoinId));
const intentionalGapIds = new Set(
  YIELD_ADAPTER_MANIFEST.filter((entry) => entry.status === "intentional-gap")
    .map((entry) => entry.stablecoinId),
);
const directProtocolApiIds = new Set(Object.keys(DIRECT_PROTOCOL_API_STRATEGIES));
const trackedCoinsById = new Map(TRACKED_STABLECOINS.map((coin) => [coin.id, coin] as const));

function hasRuntimeYieldStrategy(stablecoinId: string, navToken: boolean) {
    return (
    Boolean(YIELD_POOL_MAP[stablecoinId]) ||
    Boolean(YIELD_VARIANT_MAP[stablecoinId]) ||
    onChainIds.has(stablecoinId) ||
    ((navToken || PRICE_DERIVED_FALLBACK_IDS.has(stablecoinId))
      && isPriceDerivedYieldEligible(stablecoinId, INTENTIONAL_GAP_REASONS[stablecoinId])) ||
    rateDerivedIds.has(stablecoinId) ||
    Boolean(autoLendingPoolsById[stablecoinId]) ||
    directProtocolApiIds.has(stablecoinId) ||
    intentionalGapIds.has(stablecoinId)
  );
}

describe("yield config registry", () => {
  it("points operators from the retired sBOLD pool to the reviewed hold", () => {
    const source = readFileSync(new URL("../../lib/yield-config/yield-config-explicit-pools.ts", import.meta.url), "utf8");
    expect(source).toMatch(/\/\/ See yield-opportunity-exclusions\.ts for the reviewed sBOLD hold/);
  });

  it("requires reopening evidence for terminal holds and a fortnightly review for temporary holds", () => {
    const terminal = YIELD_OPPORTUNITY_EXCLUSIONS.filter((entry) => entry.disposition === "terminal");
    expect(terminal.flatMap((entry) => entry.projects).sort()).toEqual([
      "lazy-summer-protocol", "radiant-v2", "stables-labs-usdx", "truefi",
    ]);
    for (const entry of YIELD_OPPORTUNITY_EXCLUSIONS) {
      if (entry.disposition === "terminal") {
        expect(entry.nextReviewAt).toBeUndefined();
        expect(entry.reopenTrigger).toContain("DefiLlama");
      } else {
        const span = Date.parse(entry.nextReviewAt) - Date.parse(entry.reviewedAt);
        expect(span).toBeGreaterThan(0);
        expect(span, entry.projects.join(",")).toBeLessThanOrEqual(14 * 86_400_000);
      }
      expect(Date.parse(entry.since)).toBeLessThanOrEqual(Date.parse(entry.reviewedAt));
      expect(entry.owner).toBe("ops");
      expect(entry.reason).toContain("https://");
    }
  });

  const activeYieldCoins = TRACKED_STABLECOINS.filter(
    (coin) => coin.flags.yieldBearing && isActiveStablecoinMeta(coin),
  );

  it("gives every active yield-bearing coin a runtime strategy", () => {
    const uncovered = activeYieldCoins
      .filter((coin) => !hasRuntimeYieldStrategy(coin.id, coin.flags.navToken))
      .map((coin) => coin.id);

    expect(uncovered).toEqual([]);
  });

  it("requires yieldConfig metadata for every active yield-bearing coin", () => {
    const missing = activeYieldCoins
      .filter((coin) => !intentionalGapIds.has(coin.id))
      .filter((coin) => !coin.yieldConfig)
      .map((coin) => coin.id);

    expect(missing).toEqual([]);
  });

  it("keeps deterministic on-chain configs unique and attached to tracked contracts or reviewed rate providers", () => {
    const ids = ON_CHAIN_RATE_CONFIGS.map((config) => config.stablecoinId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));

    for (const config of ON_CHAIN_RATE_CONFIGS) {
      const coin = TRACKED_STABLECOINS.find((entry) => entry.id === config.stablecoinId);
      expect(coin, config.stablecoinId).toBeDefined();
      if (!coin?.flags.yieldBearing) {
        const variant = YIELD_VARIANT_MAP[config.stablecoinId];
        expect(config.wrapper?.yieldSource).toBeTruthy();
        expect(config.contract).toMatch(/^0x[0-9a-f]{40}$/);
        const asset = coin?.contracts?.find((row) => row.chain === config.chain);
        expect(asset?.address.toLowerCase()).toBe(config.tvlRead?.expectedAssetAddress);
        expect(config.tvlRead).toMatchObject({ kind: "erc4626-total-assets", assetCoinId: config.stablecoinId, decimals: asset?.decimals });
        if (variant) expect(variant).toMatchObject({
          variantAddress: config.contract, variantChain: config.chain, yieldSource: config.wrapper?.yieldSource,
        });
      } else if (config.stablecoinId === "xgld-unitas") {
        // XGLD's reviewed provider is separate from the tracked token; its rate
        // measures XAUt per XGLD, and gold-denominated assets are not USD TVL.
        expect(config).toEqual({
          stablecoinId: "xgld-unitas",
          chain: "bsc",
          contract: "0x7bbe7fdcd6bdffd7f767a9531b6210b87b3e46e7",
          selector: "0x3ba0b9a9",
          decimals: 6,
          inputAmount: `0x${"0".repeat(64)}`,
          returnDenomination: "XAUt",
        });
      } else if (config.stablecoinId === "asusdf-astherus") {
        // asUSDF exposes no rate selector; the reviewed provider is the Aster
        // Earn wrapper that the reserve adapter already pins alongside the
        // tracked share token (earnAddress / expectedShareAddress).
        const params = coin.liveReservesConfig?.params as { earnAddress: string; expectedShareAddress: string } | undefined;
        expect(params?.earnAddress.toLowerCase()).toBe(config.contract);
        expect(params?.expectedShareAddress.toLowerCase())
          .toBe(coin.contracts?.find((entry) => entry.chain === "bsc")?.address.toLowerCase());
        expect(config).toEqual({
          stablecoinId: "asusdf-astherus",
          chain: "bsc",
          contract: "0xdb57a53c428a9fafcbfeffb6dd80d0f427543695",
          selector: "0x9e65741e",
          tvlRead: { kind: "astherus-net-usdf", decimals: 18, assetCoinId: coin.variantOf },
          decimals: 18,
          inputAmount: `0x${"0".repeat(64)}`,
        });
      } else if (config.stablecoinId === "ybold-yearn") {
        // ysyBOLD stakes yBOLD (flat 1.0 PPS); expectedAssetAddress pins yBOLD.
        expect(config.contract).toBe("0x23346b04a7f55b8760e5860aa5a77383d63491cd");
        expect(config.tvlRead?.expectedAssetAddress).toBe(coin.contracts?.[0]?.address.toLowerCase());
      } else if (config.stablecoinId === "dusd-dialectic") {
        // Makina Machine contract (separate from tracked DUSD token); totalAssets() reverts.
        const params = coin.liveReservesConfig?.params as { machineAddress?: string } | undefined;
        expect(params?.machineAddress?.toLowerCase()).toBe(config.contract.toLowerCase());
        expect(config).toEqual({
          stablecoinId: "dusd-dialectic",
          chain: "ethereum",
          contract: "0x6b006870c83b1cd49e766ac9209f8d68763df721",
          selector: "0x07a2d13a",
          decimals: 6,
          inputAmount: `0x${(10n ** 18n).toString(16).padStart(64, "0")}`,
        });
      } else if (config.stablecoinId === "srusd-reservoir") {
        // Reservoir SavingModule currentPrice() scaled 1e8 (separate from share token).
        expect(config).toEqual({
          stablecoinId: "srusd-reservoir",
          chain: "ethereum",
          contract: "0x5475611dffb8ef4d697ae39df9395513b6e947d7",
          selector: "0x9d1b464a",
          decimals: 8,
          inputAmount: `0x${"0".repeat(64)}`,
        });
      } else if (config.stablecoinId === "ousd-origin-protocol") {
        // wOUSD ERC-4626 wrapper tracks the monotonic OUSD rebase index (no subset tvlRead).
        expect(config).toEqual({
          stablecoinId: "ousd-origin-protocol",
          chain: "ethereum",
          contract: "0xd2af830e8cbdfed6cc11bab697bb25496ed6fa62",
          selector: "0x07a2d13a",
          decimals: 18,
          inputAmount: `0x${(10n ** 18n).toString(16).padStart(64, "0")}`,
        });
      } else if (config.stablecoinId === "usdo-openeden") {
        // cUSDO ERC-4626 wrapper derives the USDO rebase index (no subset tvlRead).
        const cusdo = ON_CHAIN_RATE_CONFIGS.find((entry) => entry.stablecoinId === "cusdo-openeden");
        expect(config.contract.toLowerCase()).toBe(cusdo?.contract.toLowerCase());
        expect(config).toEqual({
          stablecoinId: "usdo-openeden",
          chain: "ethereum",
          contract: "0xad55aebc9b8c03fc43cd9f62260391c13c23e7c0",
          selector: "0x07a2d13a",
          decimals: 18,
          inputAmount: `0x${(10n ** 18n).toString(16).padStart(64, "0")}`,
        });
      } else {
        const contract = coin.contracts?.find(
          (entry) => entry.chain === config.chain
            && entry.address.toLowerCase() === config.contract.toLowerCase(),
        );
        expect(contract, `${config.stablecoinId}: canonical rate contract`).toBeDefined();
        if (contract && config.selector === "0x07a2d13a") {
          if (contract.decimals === null) {
            throw new Error(`${config.stablecoinId}: canonical rate contract requires known decimals`);
          }
          expect(BigInt(config.inputAmount), `${config.stablecoinId}: one whole vault share`)
            .toBe(10n ** BigInt(contract.decimals));
        }
        if (config.selector === "0x07a2d13a") {
          // An unbound read stays null forever, so every ERC-4626 vault names a priced underlying.
          const slice = coin.liveReservesConfig?.params?.slice as { expectedAssetAddress?: string } | undefined;
          // thBILL's totalAssets() reverts, so it carries no read at all.
          expect(config.tvlRead?.kind, config.stablecoinId).toBe(config.stablecoinId === "thbill-theo" ? undefined : "erc4626-total-assets");
          if (config.tvlRead) expect(config.tvlRead?.expectedAssetAddress
            ?? (coin.liveReservesConfig?.adapter === "erc4626-single-asset" ? slice?.expectedAssetAddress : undefined),
          `${config.stablecoinId}: reviewed underlying`).toMatch(/^0x[0-9a-fA-F]{40}$/);
        }
      }
      expect((coin?.contracts ?? []).length, config.stablecoinId).toBeGreaterThan(0);
      expect(config.selector, config.stablecoinId).toMatch(/^0x[0-9a-fA-F]{8}$/);
      expect(BigInt(config.inputAmount), config.stablecoinId).toBeGreaterThanOrEqual(0n);
      expect(config.decimals, config.stablecoinId).toBeGreaterThan(0);
    }
  });

  it("reads the reviewed ERC-4626 vaults and keeps fxSAVE off the generic reader", () => {
    // One whole share decoded in asset decimals. Wave 3B, pinned 2026-12-06 at Ethereum block 26574400, has no DeFiLlama pin.
    const wave3b = [
      ["gtusdcp-gauntlet", "0x8c106eedad96553e64287a5a6839c3cc78afa3d0", 6],
      ["susdd-tron-dao-reserve", "0xc5d6a7b61d18afa11435a889557b068bb9f29930", 18],
      ["cusdo-openeden", "0xad55aebc9b8c03fc43cd9f62260391c13c23e7c0", 18],
      ["syusd-aegis", "0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64", 18],
      ["autousd-auto-finance", "0xa7569a44f348d3d70d8ad5889e50f78e33d80d35", 6],
      ["eearn-ember", "0x9be9294722f8aad37b11a9792be2c782182cafa2", 6],
      ["yusd-yieldfi", "0x19ebd191f7a24ece672ba13a302212b5ef7f35cb", 6],
    ] as const;
    // Read on their own chain 2026-12-25; their DeFiLlama pin stays as the alternative.
    const pinned = [
      ["steakusdc-steakhouse", "0xbeef088055857739c12cd3765f20b7679def0f51", 6],
      ["steakusdt-steakhouse", "0xbeef003c68896c7d2c3c60d363e8d71a49ab2bf9", 6],
      ["apyusd-apyx", "0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a", 18],
      ["syzusd-yuzu", "0xc8a8df9b210243c55d31c73090f06787ad0a1bf6", 18],
      ["sdola-inverse-finance", "0xb45ad160634c528cc3d2926d9807104fa3157305", 18],
      ["said-gaib", "0xb3b3c527ba57cd61648e2ec2f5e006a0b390a9f8", 18],
      ["srusde-strata", "0x3d7d6fdf07ee548b939a80edbc9b2256d0cdc003", 18],
      ["witry-brix", "0xe346c29b5b60ef870b9724c57ccfbbc631e47dee", 18],
    ] as const;
    for (const [id, contract, decimals] of [...wave3b, ...pinned]) {
      const config = ON_CHAIN_RATE_CONFIGS.find((entry) => entry.stablecoinId === id);
      expect(config, id).toMatchObject({
        chain: id === "syzusd-yuzu" ? "plasma" : "ethereum",
        contract,
        selector: "0x07a2d13a",
        decimals,
        tvlRead: { kind: "erc4626-total-assets", decimals },
      });
      expect(config!.returnDenomination, id).toBe(id === "witry-brix" ? "TRY" : undefined);
      expect(BigInt(config!.inputAmount), id).toBe(10n ** (id === "eearn-ember" ? 6n : 18n));
    }
    for (const [id] of wave3b) expect(YIELD_POOL_MAP[id], id).toBeUndefined();
    for (const [id] of pinned) expect(YIELD_POOL_MAP[id], id).toBeDefined();
    // fxSAVE wraps fxSP, an appreciating FxUSDBasePool NAV share (nav() 1.0118 at
    // the same block), so the generic convertToAssets reader would under-report
    // holder return by the fxSP NAV growth. Since 2026-12-07 (block 26574616) the
    // reviewed no-argument nav() reader supplies the full USD value per share
    // (1.1350975) and the concentrator pin supplies measured venue TVL.
    expect(ON_CHAIN_RATE_CONFIGS.find((entry) => entry.stablecoinId === "fxsave-f-x-protocol")).toEqual({
      stablecoinId: "fxsave-f-x-protocol",
      chain: "ethereum",
      contract: "0x7743e50f534a7f9f1791dde7dcd89f7783eefc39",
      selector: "0xc1590cd7",
      decimals: 18,
      inputAmount: `0x${"0".repeat(64)}`,
    });
    expect(YIELD_POOL_MAP["fxsave-f-x-protocol"]).toBe("ee0b7069-f8f3-4aa2-a415-728f13e6cc3d");
    expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "fxsave-f-x-protocol")?.strategies
      .map((strategy) => strategy.kind)).toEqual(expect.arrayContaining(["deterministic-onchain", "native-pool"]));
  });

  it("pins the reviewed Wave 3B native pools and retires the dead curated pins", () => {
    // Verified 2026-12-07 against the live yields.llama.fi/pools snapshot: each
    // UUID's chain, project and symbol match, and its underlying is the tracked
    // deployment (or the sole deposit asset of a pool named for the facility).
    const reviewed: Record<string, string> = {
      "earnusd-lido": "d44f890a-3dcb-5abb-a9bf-8c4e5bb62559",
      "srusd-reservoir": "402b0554-9525-40af-8703-3c59b0aa863c",
      "onyc-onre": "7083d6a5-e3cb-4eeb-8204-f1b735e4ecbb",
      "mf-one-midas": "7d491f26-a03b-4eca-ae2c-e068391b15d3",
      "mglobal-midas-fasanara": "4e11cab6-afe4-5785-ac9d-cf3b46dc67f7",
      "mglo-midas-fasanara": "70267deb-6203-537d-b013-c861e063419c",
      "jtrsy-anemoy": "99181d82-5589-4ae6-b737-594aa11ded9f",
      "steakusdc-steakhouse-base": "ba68527f-8ec2-4c55-827a-8f4673ae047c",
      "aa-falconx-mev-capital": "2eb2bdf8-c3e3-5b30-8d49-8d5232294184",
    };
    for (const [id, poolId] of Object.entries(reviewed)) expect(YIELD_POOL_MAP[id], id).toBe(poolId);
    // None of the reviewed pins is shared with another coin's native pin.
    for (const poolId of Object.values(reviewed)) {
      expect(Object.values(YIELD_POOL_MAP).filter((pinned) => pinned === poolId)).toHaveLength(1);
    }
    // Dead pins retired on 2026-12-07: yoUSD reads deterministically on Base,
    // Neutrl's PT pool left DeFiLlama, and four wrapper entries were redundant
    // with a live native pin or a separately tracked wrapper coin.
    expect(YIELD_POOL_MAP["yousd-yield-optimizer"]).toBeUndefined();
    expect(YIELD_POOL_MAP["nusd-neutrl"]).toBeUndefined();
    for (const id of ["nusd-neutrl", "usdu-unitas", "yzusd-yuzu", "fxusd-f-x-protocol", "ftusd-flying-tulip"]) {
      expect(YIELD_VARIANT_MAP[id], id).toBeUndefined();
    }
    // Pins on bases that earn nothing unstaked were never dispatched (retired 2026-12-25).
    for (const id of ["usdu-unitas", "yzusd-yuzu", "fxusd-f-x-protocol", "usn-noon"]) expect(YIELD_POOL_MAP[id], id).toBeUndefined();
    expect(YIELD_POOL_MAP["syzusd-yuzu"]).toBe("6174b1d6-8212-4964-95bf-ca9c539864ba");
    // Flying Tulip stays non-yield-bearing; Ethereum sftUSD staking publishes via
    // EXPLICIT_YIELD_SOURCE_POOL_MAP instead of the yield-bearing-only variant loop.
    expect(EXPLICIT_YIELD_SOURCE_POOL_MAP["ftusd-flying-tulip"]).toEqual([
      {
        poolId: "2b01f4a8-bd84-457f-ace5-02ca502c141d",
        yieldSource: "Flying Tulip staking (sftUSD)",
        yieldType: "lending-opportunity",
        expectedProject: "flying-tulip-ftusd",
        expectedSymbol: "SFTUSD",
        expectedChain: "ethereum",
      },
    ]);
    expect(TRACKED_STABLECOINS.find((coin) => coin.id === "ftusd-flying-tulip")?.flags.yieldBearing).toBeFalsy();
  });

  it("keeps frozen coins out of every curated yield registry", () => {
    for (const id of FROZEN_IDS) {
      expect(YIELD_POOL_MAP[id], id).toBeUndefined();
      expect(YIELD_VARIANT_MAP[id], id).toBeUndefined();
      expect(ON_CHAIN_RATE_CONFIGS.some((entry) => entry.stablecoinId === id), id).toBe(false);
      expect(RATE_DERIVED_CONFIGS.some((entry) => entry.stablecoinId === id), id).toBe(false);
      expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === id), id).toBeUndefined();
    }
  });

  it("requires an active holder, standalone reader or declared non-holder for every source", () => {
    const remaining = new Map<string, string>(Object.entries(NON_HOLDER_YIELD_SOURCES));
    const active = new Set(TRACKED_STABLECOINS.filter(isActiveStablecoinMeta).map(({ id }) => id));
    for (const id of [...Object.keys(EXPLICIT_YIELD_SOURCE_POOL_MAP), ...Object.keys(AUTO_LENDING_POOL_MAP)]) {
      expect(active.has(id), id).toBe(true);
    }
    const assertStrategy = (stablecoinId: string, kind: string, sourceKey: string | null, label?: string) => {
      const entry = YIELD_ADAPTER_MANIFEST.find((row) => row.stablecoinId === stablecoinId);
      if (kind !== "intentional-gap" && !activeYieldCoins.some((coin) => coin.id === stablecoinId)) {
        const key = `${kind}:${stablecoinId}`;
        const owner = remaining.get(key);
        expect(active.has(stablecoinId), key).toBe(true);
        if (kind === "protocol-api") {
          expect(STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY).toContainEqual(expect.objectContaining({ stablecoinId, sourceKey }));
          return;
        }
        if (kind === "deterministic-onchain" || kind === "variant-pool") {
          expect(owner, key).toBe("standalone-opportunity");
          if (kind === "variant-pool") expect(YIELD_VARIANT_MAP[stablecoinId].yieldType).toBe("lending-opportunity");
        }
        expect(remaining.delete(key), key).toBe(true);
        return;
      }
      expect(entry, stablecoinId).toBeDefined();
      const matches = entry!.strategies.filter((strategy) => strategy.kind === kind);
      expect(matches, stablecoinId).toHaveLength(1);
      expect(matches[0], stablecoinId).toMatchObject({ sourceKey, ...(label ? { label } : {}) });
    };
    for (const [id, pool] of Object.entries(YIELD_POOL_MAP)) assertStrategy(id, "native-pool", pool);
    for (const [id, variant] of Object.entries(YIELD_VARIANT_MAP)) assertStrategy(id, "variant-pool", null, variant.variantSymbol);
    for (const id of PRICE_DERIVED_FALLBACK_IDS) assertStrategy(id, "price-derived", "price-derived");
    for (const config of ON_CHAIN_RATE_CONFIGS) {
      assertStrategy(config.stablecoinId, "deterministic-onchain", buildOnChainSourceKey(config.stablecoinId));
    }
    for (const config of CHAINLINK_NAV_YIELD_CONFIGS) {
      if (!CHAINLINK_NAV_YIELD_ENABLED_IDS.has(config.stablecoinId)) continue;
      assertStrategy(config.stablecoinId, "deterministic-onchain", buildOnChainSourceKey(config.stablecoinId));
    }
    for (const config of RATE_DERIVED_CONFIGS) assertStrategy(config.stablecoinId, "rate-derived", "rate-derived");
    for (const [id, config] of Object.entries(DIRECT_PROTOCOL_API_STRATEGIES)) {
      assertStrategy(id, "protocol-api", config.sourceKey, config.label);
    }
    expect([...remaining.keys()]).toEqual([]);
    for (const entry of YIELD_ADAPTER_MANIFEST) {
      const { stablecoinId, strategies } = entry;
      const reason = INTENTIONAL_GAP_REASONS[stablecoinId];
      const held = strategies.length > 0 && strategies.every(({ sourceKey }) =>
        isReviewedYieldSourceExcluded({ stablecoinId, sourceKey }));
      expect(entry.status, stablecoinId).toBe(reason || held ? "intentional-gap" : "covered");
      if (reason) {
        assertStrategy(entry.stablecoinId, "intentional-gap", null);
        expect(entry.strategies.find((strategy) => strategy.kind === "intentional-gap")?.rationale).toBe(reason);
      }
    }
  });

  it("labels every allowed lending protocol", () => {
    for (const protocol of LENDING_PROTOCOL_ALLOWLIST) expect(LENDING_PROTOCOL_LABELS[protocol], protocol).toBeTruthy();
  });

  it("keeps rate-derived configs unique", () => {
    const ids = RATE_DERIVED_CONFIGS.map((config) => config.stablecoinId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  });

  it("requires every safety-bypass id to have a deterministic lending override", () => {
    expect(autoLendingPoolsById["usdm-moneta"]).toBeUndefined();
    for (const stablecoinId of AUTO_LENDING_SAFETY_BYPASS_IDS) {
      expect(autoLendingPoolsById[stablecoinId], stablecoinId).toBeTruthy();
    }
  });

  it("exports a unified manifest entry for every yield-bearing stablecoin", () => {
    const manifestIds = new Set(YIELD_ADAPTER_MANIFEST.map((entry) => entry.stablecoinId));
    const yieldBearingIds = new Set(
      TRACKED_STABLECOINS
        .filter(
          (coin) => coin.flags.yieldBearing
            && (isActiveStablecoinMeta(coin) || isPreLaunchStablecoinMeta(coin)),
        )
        .map((coin) => coin.id),
    );

    expect(manifestIds).toEqual(yieldBearingIds);
    expect(YIELD_ADAPTER_MANIFEST.every((entry) => entry.strategies.length > 0)).toBe(true);
    const orderedIds = YIELD_ADAPTER_MANIFEST.map((entry) => entry.stablecoinId);
    expect(orderedIds).toEqual([...orderedIds].sort((a, b) => a.localeCompare(b)));
    for (const { strategies } of YIELD_ADAPTER_MANIFEST) {
      const priorities = strategies.map((strategy) => strategy.priority);
      expect(priorities).toEqual([...priorities].sort((a, b) => a - b));
    }
  });

  it("keeps pre-launch assets out of deterministic lending overrides", () => {
    for (const stablecoin of PRE_LAUNCH_STABLECOINS) {
      expect(autoLendingPoolsById[stablecoin.id], stablecoin.id).toBeUndefined();
      expect(AUTO_LENDING_SAFETY_BYPASS_IDS.has(stablecoin.id), stablecoin.id).toBe(false);
    }
  });

  it("keeps rejected gross holder-yield pins absent and intentional gaps effective", () => {
    expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "susd-solayer")?.strategies)
      .toMatchObject([{ kind: "intentional-gap", lifecycleReason: { code: "accrual-ended" } }]);
    expect(YIELD_POOL_MAP["sbold-k3-capital"]).toBeUndefined();
    // ff2a68af is the legacy stkGHO Safety Module ($7.8M), not the sGHO vault ($204M).
    expect(YIELD_POOL_MAP["sgho-aave"]).toBeUndefined();
    // Monthly-epoch NAV feeds (`aa-falconx`, `mglo`, `mglobal`) move only at
    // monthly settlements, so none of them may fall back to 7-45d price-derived swings.
    expect(onChainIds.has("aa-falconx-mev-capital")).toBe(false);
    expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "aa-falconx-mev-capital")?.strategies
      .map((strategy) => strategy.kind)).toEqual(["native-pool", "protocol-api"]);
    for (const id of ["aa-falconx-mev-capital", "mglo-midas-fasanara", "mglobal-midas-fasanara"]) {
      expect(isPriceDerivedYieldEligible(id), id).toBe(false);
      expect(
        YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === id)?.strategies.some(
          (strategy) => strategy.kind === "price-derived",
        ),
        id,
      ).toBe(false);
    }
    expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "earnusd-lido")?.strategies
      .map((strategy) => strategy.kind)).toEqual(["native-pool", "protocol-api", "price-derived"]);
    expect(EXPLICIT_YIELD_SOURCE_POOL_MAP["sbold-k3-capital"]).toBeUndefined();
    for (const id of ["stbt-matrixdock", "usdn-smardex"]) {
      expect(INTENTIONAL_GAP_REASONS[id]).toBeUndefined();
      expect(onChainIds.has(id)).toBe(true);
      expect(isPriceDerivedYieldEligible(id)).toBe(false);
    }
  });

  it("records auto-lending same-symbol collision blocks", () => {
    expect(Object.keys(AUTO_LENDING_COLLISION_BLOCKLIST).sort()).toEqual([
      "cusd-celo", "dai-makerdao", "dusd-alto", "gho-aave", "nusd-nexus", "pyusd-paypal", "rlusd-ripple",
      "sdola-inverse-finance", "usda-alpha-partner", "usda-avalon", "usdc-circle", "usdcx-movement",
      "usdg-paxos", "usdx-kava", "usn-noon", "usx-dforce", "vusd-virtue", "xusd-straitsx",
    ]);
    for (const [id, pool, expected] of [
      ["dusd-alto", { pool: "a5f9e3ff-9601-553d-a020-60870b3e3f19", project: "yearn-finance", chain: "Ethereum", symbol: "FRXUSDDUSD", underlyingTokens: ["0xCAcd6fd266aF91b8AeD52aCCc382b4e165586E29", "0x63d74d22E689C715a04F2C13962b1f77F443d35b"] }, true],
      ["sdola-inverse-finance", { pool: "98fcaeb8-6e0a-4552-8f42-41d801a48528", project: "yearn-finance", chain: "Ethereum", symbol: "REUSDSDOLA", underlyingTokens: ["0x57aB1E0003F623289CD798B1824Be09a793e4Bec", "0xb45ad160634c528Cc3D2926d9807104FA3157305"] }, true],
      ["dusd-alto", { pool: "00000000-1111-2222-3333-444444444444", project: "yearn-finance", chain: "Ethereum", symbol: "FRXUSDDUSD" }, false],
      ["dusd-alto", { project: "yearn-finance", chain: "Ethereum", symbol: "FRXUSDDUSD" }, false],
      ["usdx-kava", { project: "clearpool-lending", chain: "Flare", symbol: "USDX", underlyingTokens: ["0x4A771cC1a39fDd8AA08B8eA51F7FD412e73b3d2B"] }, true],
      ["vusd-virtue", { project: "curvance", chain: "Monad", symbol: "VUSD", underlyingTokens: ["0x8d3F1518F8B516f6542E17f48e3f8589EcABc365"] }, true],
      ["usdx-hex-trust", { project: "clearpool-lending", chain: "Flare", symbol: "USDX", underlyingTokens: ["0x4a771cc1a39fdd8aa08b8ea51f7fd412e73b3d2b"] }, false],
      ["nusd-nexus", { project: "pendle", chain: "Ethereum", symbol: "NUSD", underlyingTokens: ["0xe556aba6fe6036275ec1f87eda296be72c811bce"] }, true],
    ] as const) {
      expect(isAutoLendingCollisionBlockedForStablecoin(id, pool), id).toBe(expected);
    }
  });

  it("aligns USD rate-derived configs on USD_EFFR and records quarantined gaps", () => {
    const usdConfigs = RATE_DERIVED_CONFIGS.filter((entry) => entry.benchmarkOverrideKey === "USD_EFFR");
    expect(usdConfigs.map((c) => [c.stablecoinId, c.spreadBps])).toEqual([
      ["buidl-blackrock", 50], ["fusd-finchain", 25], ["ustbl-spiko", 25], ["vbill-vaneck", 25], ["wtgxx-wisdomtree", 25], ["ylds-figure", 35],
    ]);
    expect(RATE_DERIVED_CONFIGS.find((c) => c.stablecoinId === "eutbl-spiko")?.spreadBps).toBe(25);
    for (const id of ["cgusd-cygnus-finance", "hbusdt-hyperbeat"]) {
      expect(YIELD_ADAPTER_LIFECYCLE[id]?.reason?.code, id).toBe("accrual-ended");
      expect(isPriceDerivedYieldEligible(id, INTENTIONAL_GAP_REASONS[id]), id).toBe(false);
    }
    for (const id of ["busd0-usual", "yusd-aegis"]) {
      expect(YIELD_ADAPTER_LIFECYCLE[id]?.reason?.code, id).toBe("issuer-distributed-yield");
      expect(isPriceDerivedYieldEligible(id, INTENTIONAL_GAP_REASONS[id]), id).toBe(false);
    }
    expect(PRICE_DERIVED_FALLBACK_IDS.has("onyc-onre")).toBe(true);
    expect(isPriceDerivedYieldEligible("onyc-onre")).toBe(true);
  });

  it("uses the return reference rather than benchmark availability for USD-price fallback eligibility", () => {
    expect(isPriceDerivedYieldEligible("xgld-unitas")).toBe(false);
    const gold = YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "xgld-unitas");
    expect(gold?.strategies.some((entry) => entry.kind === "deterministic-onchain")).toBe(true);
    expect(gold?.strategies.some((entry) => entry.kind === "price-derived")).toBe(false);
    expect(PRICE_DERIVED_FALLBACK_IDS.has("xgld-unitas")).toBe(false);
    expect(PRICE_DERIVED_FALLBACK_IDS.has("usdb-blast")).toBe(false);
    expect(PRICE_DERIVED_FALLBACK_IDS.has("usda-avalon")).toBe(false);
    expect(isPriceDerivedYieldEligible("usdb-blast", INTENTIONAL_GAP_REASONS["usdb-blast"])).toBe(false);
    expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === "usdb-blast")).toBeUndefined();
    for (const id of ["earnusd-lido", "sdai-sky"]) {
      expect(isPriceDerivedYieldEligible(id), id).toBe(true);
      expect(YIELD_ADAPTER_MANIFEST.find((entry) => entry.stablecoinId === id)
        ?.strategies.some((entry) => entry.kind === "price-derived"), id).toBe(true);
    }
  });

  it("keeps intentional gaps attached to tracked coins and pre-launch reasons current", () => {
    for (const id of Object.keys(INTENTIONAL_GAP_REASONS)) {
      const coin = trackedCoinsById.get(id);
      expect(coin, id).toBeDefined();
      if (YIELD_ADAPTER_LIFECYCLE[id]?.reason?.code === "pre-launch") expect(coin?.status, id).toBe("pre-launch");
    }
  });

  it("keeps exact-pool overrides separate from the yield-bearing manifest", () => {
    const manifestIds = new Set(YIELD_ADAPTER_MANIFEST.map((entry) => entry.stablecoinId));
    const trackedById = new Map(TRACKED_STABLECOINS.map((coin) => [coin.id, coin]));
    const nonYieldBearingExplicitPoolIds = Object.keys(EXPLICIT_YIELD_SOURCE_POOL_MAP)
      .filter((stablecoinId) => !trackedById.get(stablecoinId)?.flags.yieldBearing);

    for (const stablecoinId of nonYieldBearingExplicitPoolIds) {
      expect(manifestIds.has(stablecoinId), stablecoinId).toBe(false);
    }
  });
});
