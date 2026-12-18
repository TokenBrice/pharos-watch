import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS, TRACKED_STABLECOINS } from "../stablecoins/registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import {
  AQUARIUS_SUPPORTED_TOKEN_IDS,
  CURVE_NATIVE_DISCOVERY_CHAINS,
  DEX_COVERAGE_WAIVERS,
  DEX_DISCOVERY_PROVIDER_EXHAUSTIVENESS,
  getActiveDexCoverageWaiver,
  getDexDiscoveryProviders,
  getGeckoTerminalDiscoveryTarget,
  getHorizonDiscoveryAsset,
  isAquariusSorobanDeployment,
  isCensusProviderSetSupersededByRegistry,
  isIconBalancedDiscoveryDeployment,
  isKavaSwapDiscoveryDeployment,
  isNobleSwapDiscoveryDeployment,
  isOsmosisSqsDiscoveryDeployment,
  isTezosDiscoveryDeployment,
} from "../dex-deployment-coverage";
import type { DexDiscoveryProvider } from "../dex-deployment-coverage";
import type { LiquidityPoolSourceFamily } from "@shared/types/dex-liquidity";

[
  "aquarius",
  "tezos",
  "icon-balanced",
  "kava-swap",
  "osmosis-sqs",
  "noble-swap",
] as const satisfies readonly DexDiscoveryProvider[];
[
  "aquarius",
  "tezos",
  "icon-balanced",
  "kava-swap",
  "osmosis-sqs",
  "noble-swap",
] as const satisfies readonly LiquidityPoolSourceFamily[];

const REVIEW_AT_SEC = Date.UTC(2026, 6, 10) / 1000;

describe("DEX deployment coverage ownership", () => {

  it("pins which provider censuses may certify an empty scope", () => {
    expect(DEX_DISCOVERY_PROVIDER_EXHAUSTIVENESS).toMatchObject({
      aquarius: false,
      tezos: true,
      "icon-balanced": false,
      "kava-swap": false,
      // Osmosis' sidecar indexes every pool module on the chain and Noble's
      // `swap` module is the whole DEX surface of that app-chain, so a
      // completed empty response is a certifiable known-empty census.
      "osmosis-sqs": true,
      "noble-swap": true,
      sundaeswap: false,
    });
  });

  it("registers the exact new provider deployment identities", () => {
    const aquariusToken = Object.keys(AQUARIUS_SUPPORTED_TOKEN_IDS)[0]!;
    // The catalog owns the reviewed identity; this asserts the routing shape.
    const tezosAddress = TRACKED_STABLECOINS.find((coin) => coin.id === "uusd-youves")!
      .contracts!.find((contract) => contract.chain === "tezos")!.address;
    const iconAddress = TRACKED_STABLECOINS.find((coin) => coin.id === "bnusd-balanced")!
      .contracts!.find((contract) => contract.chain === "icon")!.address;

    expect(isAquariusSorobanDeployment("stellar", `EUTBL-${aquariusToken}`)).toBe(true);
    expect(getDexDiscoveryProviders("stellar", `EUTBL-${aquariusToken}`)).toEqual(["aquarius"]);
    expect(isAquariusSorobanDeployment("stellar", "CDE57N6XTUPBKYYDGQMXX7E7SLNOLFY3JEQB4MULSMR2AKTSAENGX2HC")).toBe(false);
    expect(isTezosDiscoveryDeployment("tezos", tezosAddress)).toBe(true);
    expect(getDexDiscoveryProviders("tezos", tezosAddress)).toEqual(["tezos"]);
    expect(getDexDiscoveryProviders("tezos", `${tezosAddress}x`)).toEqual([]);
    expect(isIconBalancedDiscoveryDeployment("icon", iconAddress.toUpperCase())).toBe(true);
    expect(getDexDiscoveryProviders("icon", iconAddress.toUpperCase())).toEqual(["icon-balanced"]);
    expect(getDexDiscoveryProviders("cardano", "ab".repeat(30))).toEqual(["coingecko", "geckoterminal", "dexscreener", "sundaeswap"]);
    expect(getDexDiscoveryProviders("cardano", "ab".repeat(30) + "a")).not.toContain("sundaeswap");
    expect(isKavaSwapDiscoveryDeployment("kava", " USDX ")).toBe(true);
    // Kava's CoinGecko/GeckoTerminal/DexScreener networks are Kava EVM, so the
    // native bank denom may only rest on the chain-native x/swap census and the
    // supplemental Curve scan; an EVM deployment still resolves the EVM venues.
    expect(getDexDiscoveryProviders("kava", "usdx")).toEqual([
      "curve",
      "kava-swap",
    ]);
    expect(getDexDiscoveryProviders("kava", "0x1111111111111111111111111111111111111111")).toEqual([
      "coingecko",
      "geckoterminal",
      "dexscreener",
      "curve",
    ]);
  });

  it("registers every reviewed Spiko Soroban deployment without exhaustive authority", () => {
    const spiko = TRACKED_STABLECOINS.filter((coin) => coin.id.includes("spiko"));
    expect(spiko.length).toBeGreaterThan(0);
    for (const coin of spiko) {
      const deployment = coin.contracts?.find((contract) => contract.chain === "stellar");
      expect(deployment, `${coin.id} must retain its reviewed Stellar deployment`).toBeDefined();
      expect(getDexDiscoveryProviders("stellar", deployment!.address), coin.id).toEqual(["aquarius"]);
      expect(isAquariusSorobanDeployment("stellar", deployment!.address), coin.id).toBe(true);
    }
    expect(DEX_DISCOVERY_PROVIDER_EXHAUSTIVENESS.aquarius).toBe(false);
  });

  it("invalidates an old unsupported provider snapshot on the reviewed Soroban identity", () => {
    const address = ACTIVE_STABLECOINS.find((coin) => coin.id === "eutbl-spiko")
      ?.contracts?.find((contract) => contract.chain === "stellar")?.address;
    expect(address).toBeDefined();
    const tokenId = address!.slice(address!.indexOf("-") + 1);
    expect(getDexDiscoveryProviders("stellar", tokenId)).toEqual(["aquarius"]);
    expect(getDexDiscoveryProviders("stellar", address!)).toEqual(["aquarius"]);
    expect(isCensusProviderSetSupersededByRegistry("stellar", tokenId, [])).toBe(true);
    expect(getDexDiscoveryProviders("ethereum", tokenId)).not.toContain("aquarius");
  });

  it("registers the Cosmos census providers by chain and denom shape", () => {
    const osmosisUsdx = "ibc/C78F65E1648A3DFE0BAEB6C4CDA69CC2A75437F1793C0E6386DFDA26393790AE";

    expect(isOsmosisSqsDiscoveryDeployment("osmosis", osmosisUsdx)).toBe(true);
    expect(getDexDiscoveryProviders("osmosis", osmosisUsdx)).toEqual(["osmosis-sqs"]);
    expect(isOsmosisSqsDiscoveryDeployment("osmosis", "uosmo")).toBe(true);
    expect(
      isOsmosisSqsDiscoveryDeployment(
        "osmosis",
        "factory/osmo1q77cw0mmlluxu0wr29fcdd0tdnh78gzhkvhe4n6ulal9qvrtu43qtd0nh8/wiha",
      ),
    ).toBe(true);
    // Lowercase IBC hashes are not the on-wire denom and must not be queried.
    expect(isOsmosisSqsDiscoveryDeployment("osmosis", osmosisUsdx.toLowerCase())).toBe(false);
    expect(isOsmosisSqsDiscoveryDeployment("osmosis", "0xdeadbeef")).toBe(false);
    expect(isOsmosisSqsDiscoveryDeployment("osmosis")).toBe(false);

    expect(isNobleSwapDiscoveryDeployment("noble", "uusdn")).toBe(true);
    expect(getDexDiscoveryProviders("noble", "uusdn")).toEqual(["noble-swap"]);
    expect(isNobleSwapDiscoveryDeployment("noble", "ausdy")).toBe(true);
    expect(isNobleSwapDiscoveryDeployment("noble", "UUSDN")).toBe(false);

    // MANTRA's Cosmos IBC denom shares the denom shape but not the chain: it
    // must never be routed to an Osmosis or Noble index.
    const mantraIbc = "ibc/6749D16BC09F419C090C330FC751FFF1C96143DB7A4D2FCAEC2F348A3E17618A";
    expect(isOsmosisSqsDiscoveryDeployment("mantra", mantraIbc)).toBe(false);
    expect(isNobleSwapDiscoveryDeployment("mantra", mantraIbc)).toBe(false);
    expect(getDexDiscoveryProviders("mantra", mantraIbc)).toEqual([]);
  });

  it("registers only the exact supplemental GeckoTerminal deployment shapes", () => {
    expect(getGeckoTerminalDiscoveryTarget("starknet", "0xabc")).toEqual({
      network: "starknet-alpha",
      address: `0x${"abc".padStart(64, "0")}`,
    });
    expect(getGeckoTerminalDiscoveryTarget("stacks", "SP123.token")).toEqual({
      network: "stacks",
      address: "SP123.token",
    });
    expect(getGeckoTerminalDiscoveryTarget("mantra", "0x866A2BF4E572CBCF37D5071A7A58503BFB36BE1B")).toEqual({
      network: "mantra-evm",
      address: "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b",
    });
    expect(getGeckoTerminalDiscoveryTarget("hedera", "0.0.6070123")).toEqual({
      network: "hedera-hashgraph",
      address: "0x00000000000000000000000000000000005c9f6b",
    });
    expect(getGeckoTerminalDiscoveryTarget("hedera", "0x00000000000000000000000000000000009Ce723")).toEqual({
      network: "hedera-hashgraph",
      address: "0x00000000000000000000000000000000009ce723",
    });
    expect(getGeckoTerminalDiscoveryTarget("hedera", "0.0.18446744073709551615")).toEqual({
      network: "hedera-hashgraph",
      address: "0x000000000000000000000000ffffffffffffffff",
    });
    expect(getGeckoTerminalDiscoveryTarget("hedera", "0.0.18446744073709551616")).toBeNull();
    expect(getGeckoTerminalDiscoveryTarget("injective", "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a")).toEqual({
      network: "injective",
      address: "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
    });
    expect(getGeckoTerminalDiscoveryTarget("injective", "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7")).toEqual({
      network: "injective",
      address: "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7",
    });
    expect(
      getGeckoTerminalDiscoveryTarget(
        "injective",
        "ibc/93eae5f9d6c14bfac8dd1afdbe95501055a7b22c5d8fa8c986c31d6efadca8a9",
      ),
    ).toEqual({
      network: "injective",
      address: "ibc/93EAE5F9D6C14BFAC8DD1AFDBE95501055A7B22C5D8FA8C986C31D6EFADCA8A9",
    });
    expect(
      getGeckoTerminalDiscoveryTarget(
        "injective",
        "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j",
      ),
    ).toEqual({
      network: "injective",
      address: "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j",
    });
    expect(
      getGeckoTerminalDiscoveryTarget(
        "mantra",
        "ibc/6749D16BC09F419C090C330FC751FFF1C96143DB7A4D2FCAEC2F348A3E17618A",
      ),
    ).toBeNull();
    expect(getDexDiscoveryProviders("mantra")).toEqual([]);
    expect(getGeckoTerminalDiscoveryTarget("hedera", "0.1.6070123")).toBeNull();
    expect(getGeckoTerminalDiscoveryTarget("injective", "not-a-denom")).toBeNull();
  });

  it("registers Horizon only for classic Stellar deployment identities", () => {
    const issuer = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
    const classic = `EURC-${issuer}`;
    const soroban = "CDWOB6T7SVSMMQN5V3P2OPTBAXOP7DAZHGVW3PYTZIKHVFKN6TBSXR6A";

    expect(getDexDiscoveryProviders("stellar", classic)).toEqual(["horizon"]);
    expect(getHorizonDiscoveryAsset(classic, "EURC")).toBe(`EURC:${issuer}`);
    expect(getHorizonDiscoveryAsset(issuer, "EURC")).toBe(`EURC:${issuer}`);
    expect(getDexDiscoveryProviders("stellar", soroban)).toEqual(["aquarius"]);
    expect(getHorizonDiscoveryAsset(soroban, "EURSPKCC")).toBeNull();
  });

  it("supersedes persisted provider sets the live registry no longer resolves", () => {
    const soroban = "CDGSC6BA4TCAOVSFQCUEHDMOIIHYYVNYBT6YEARS4MX3ITAHUINVGQHX";

    // Pre-Aquarius Soroban row: the registry resolves a provider today.
    expect(isCensusProviderSetSupersededByRegistry("stellar", soroban, [])).toBe(true);
    // A chain that still has no registered provider stays a standing scope limit.
    expect(isCensusProviderSetSupersededByRegistry("secret", "secret1unsupported", [])).toBe(false);
    // A row whose recorded provider still resolves for the identity is current.
    expect(isCensusProviderSetSupersededByRegistry("stellar", soroban, ["aquarius"])).toBe(false);
    // A provider the registry no longer resolves for this identity is stale.
    expect(isCensusProviderSetSupersededByRegistry("stellar", soroban, ["horizon"])).toBe(true);
    // Kava's native bank denom lost its EVM-namespace providers, so a row
    // certified by one of them cannot keep claiming a reviewed empty scope.
    expect(
      isCensusProviderSetSupersededByRegistry("kava", "usdx", [
        "coingecko",
        "geckoterminal",
        "dexscreener",
        "curve",
        "kava-swap",
      ]),
    ).toBe(true);
    expect(isCensusProviderSetSupersededByRegistry("kava", "usdx", ["curve"])).toBe(true);
    expect(isCensusProviderSetSupersededByRegistry("kava", "usdx", ["curve", "kava-swap"])).toBe(false);
  });

  it("names only chains the chain registry knows in the Curve native discovery set", () => {
    // `curve.supports` is this very set (`shared/lib/dex-deployment-coverage.ts`),
    // so resolving the provider from it proves nothing; the independent
    // invariant is that every chain in the set is a registered chain id.
    expect(CURVE_NATIVE_DISCOVERY_CHAINS.size).toBeGreaterThan(0);
    for (const chain of CURVE_NATIVE_DISCOVERY_CHAINS) {
      expect(CHAIN_META[chain], `${chain} must be a registered chain`).toBeDefined();
    }
  });

  it("gives every exclusively inaccessible coin an owned, unexpired waiver", () => {
    const exclusivelyUnsupported = ACTIVE_STABLECOINS.filter((meta) => {
      const deployments = [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])];
      return (
        deployments.length > 0 &&
        deployments.every(
          (deployment) => getDexDiscoveryProviders(deployment.chain, deployment.address).length === 0,
        )
      );
    });

    const missing = exclusivelyUnsupported.flatMap((meta) => {
      const chains = new Set([...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])].map((row) => row.chain));
      return [...chains]
        .filter((chain) => getActiveDexCoverageWaiver(meta.id, chain, REVIEW_AT_SEC) == null)
        .map((chain) => `${meta.id}:${chain}`);
    });

    expect(missing).toEqual([]);
    expect(DEX_COVERAGE_WAIVERS).toHaveLength(0);
    for (const waiver of DEX_COVERAGE_WAIVERS) {
      const coin = TRACKED_STABLECOINS.find((meta) => meta.id === waiver.stablecoinId);
      expect(coin, `${waiver.stablecoinId}:${waiver.chain} must remain tracked`).toBeDefined();
      const deployments = [...(coin?.contracts ?? []), ...(coin?.tradedContracts ?? [])];
      expect(deployments.length).toBeGreaterThan(0);
      expect(deployments.some((deployment) => deployment.chain === waiver.chain)).toBe(true);
      expect(deployments.every((deployment) => getDexDiscoveryProviders(deployment.chain, deployment.address).length === 0)).toBe(true);
    }
    expect(DEX_COVERAGE_WAIVERS.every((waiver) => waiver.owner.length > 0 && waiver.expiresAt > REVIEW_AT_SEC)).toBe(
      true,
    );
  });
  it("does not waive Arc after its provider registration", () => {
    expect(getDexDiscoveryProviders("arc")).toContain("geckoterminal");
    expect(getActiveDexCoverageWaiver("krusdc-keyrock", "arc", REVIEW_AT_SEC)).toBeNull();
    expect(getActiveDexCoverageWaiver("arcusdc-galaxy", "arc", REVIEW_AT_SEC)).toBeNull();
  });
});
