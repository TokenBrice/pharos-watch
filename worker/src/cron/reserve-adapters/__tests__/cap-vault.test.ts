import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeAddress, encodeUint256 } from "../../../lib/evm-selectors";

import { adaptCapVaultState } from "../cap-vault";
import { deriveEffectiveDependencySet } from "@shared/lib/dependency-derivation";
import {
  abiWords,
  adapterFixture,
  expectAdapterWarning,
  expectedSlice,
  encodeLatestRoundData,
  expectValidAdapterOutput,
  installAdapterNetwork,
  makeCapAsset,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";
const CAP_VAULT = "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eB48";
const WTGXX = "0x434558cb1ebe9950e8a66f1ef8a15a473dce7d8c";
const WTGXX_ORACLE = "0xd13cb763c43b5c058e7ec40176962c5030f4eb49";
const CAP_NOW = 1_776_154_391;
const CAP_RESERVE_VAULT = "0x3ed6aa32c930253fc990de58ff882b9186cd0072";
const CAP_AUSDC = "0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c";
const CAP_RUSDY = "0xaf37c1167910ebc994e266949387d2c7c326b879";

afterEach(() => vi.unstubAllGlobals());

function encodeAddressArray(addresses: string[]): `0x${string}` {
  return `0x${encodeUint256(32)}${encodeUint256(addresses.length)}${
    addresses.map((address) => encodeAddress(address)).join("")
  }` as `0x${string}`;
}

function argumentAddress(data: string): string {
  return `0x${data.slice(-40)}`.toLowerCase();
}

function capNetwork(options: {
  assets?: string[];
  totalSupplies?: Record<string, bigint>;
  totalBorrows?: Record<string, bigint>;
  available?: Record<string, bigint>;
  decimals?: Record<string, bigint>;
  paused?: boolean | null;
  redeemFee?: bigint | null;
  nullField?: "decimals" | "totalSupplies" | "totalBorrows" | "available";
  navAnswer?: bigint;
  navUpdatedAt?: number;
  invested?: bigint;
  reserveVault?: bigint;
} = {}) {
  const assets = options.assets ?? [USDC];
  const byAddress = (record: Record<string, bigint>) => {
    const map = new Map(Object.entries(record).map(([address, value]) => [address.toLowerCase(), value]));
    return (address: string): bigint | undefined => map.get(address.toLowerCase());
  };
  const totalSupplies = byAddress(options.totalSupplies ?? {});
  const totalBorrows = byAddress(options.totalBorrows ?? {});
  const available = byAddress(options.available ?? {});
  const decimals = byAddress(options.decimals ?? {});
  const rpc: Record<string, AdapterRpcValue> = {
    [`${CAP_VAULT}:decimals()`]: 18n,
    [`${CAP_VAULT}:0x71a97305`]: encodeAddressArray(assets),
    [`${CAP_VAULT}:0x18160ddd`]: 100n * 10n ** 18n,
    [`${CAP_VAULT}:0x9782e821`]: (call: { data: string }) =>
      options.nullField === "totalSupplies"
        ? null
        : totalSupplies(argumentAddress(call.data)) ?? (argumentAddress(call.data) === WTGXX.toLowerCase() ? 50n * 10n ** 18n : 50_000_000n),
    [`${CAP_VAULT}:0xc6d98f1a`]: options.redeemFee === undefined ? 0n : options.redeemFee,
    [`${CAP_VAULT}:0x8d730124`]: (call: { data: string }) => options.nullField === "totalBorrows"
      ? null
      : totalBorrows(argumentAddress(call.data)) ?? 0n,
    [`${CAP_VAULT}:0xa0821be3`]: (call: { data: string }) => options.nullField === "available"
      ? null
      : available(argumentAddress(call.data)) ?? (argumentAddress(call.data) === WTGXX.toLowerCase() ? 50n * 10n ** 18n : 50_000_000n),
    [`${CAP_VAULT}:0x2e48152c`]: options.paused === undefined ? false : options.paused,
    // Fractional reserve reads: nothing is placed with a strategy by default.
    [`${CAP_VAULT}:0x8bee2a8e`]: options.reserveVault ?? BigInt(CAP_RESERVE_VAULT),
    [`${CAP_VAULT}:0xbaf11db8`]: options.invested ?? 0n,
    [`${CAP_RESERVE_VAULT}:0x9aa7df94`]: 0n,
    [`${CAP_RESERVE_VAULT}:0x39ebf823`]: abiWords(1n, 1n, (options.invested ?? 0n) / 2n, 0n),
    [`${CAP_AUSDC}:0x70a08231`]: (options.invested ?? 0n) / 2n,
    [`${CAP_AUSDC}:0x313ce567`]: 6n,
    [`${CAP_RUSDY}:0x70a08231`]: (options.invested ?? 0n) / 2n * 10n ** 12n,
    [`${CAP_RUSDY}:0x313ce567`]: 18n,
    [`${WTGXX_ORACLE}:0x313ce567`]: 8n,
    [`${WTGXX_ORACLE}:0xfeaf968c`]: encodeLatestRoundData({
      answer: options.navAnswer ?? 100_000_000n,
      updatedAt: options.navUpdatedAt ?? CAP_NOW - 60,
    }),
  };
  for (const asset of assets) {
    rpc[`${asset}:0x313ce567`] = options.nullField === "decimals"
      ? null
      : decimals(asset) ?? (asset.toLowerCase() === WTGXX.toLowerCase() ? 18n : 6n);
  }
  return {
    block: { number: 12345, timestamp: CAP_NOW },
    rpc,
  };
}

describe("untyped Cap declarations", () => {
  it("preserves a missing type so dependency derivation withholds the holding", () => {
    const result = adaptCapVaultState({
      contractAddress: CAP_VAULT, supplyUsd: 100,
      assets: [makeCapAsset({ coinId: "usdc-circle" })],
    });
    expect(result.slices[0]).toMatchObject({ coinId: "usdc-circle", pct: 100 });
    expect(result.slices[0].depType).toBeUndefined();
    const derived = deriveEffectiveDependencySet({}, { liveReserveSlices: result.slices });
    expect(derived.dependencies).toEqual([]);
    expect(derived.coinIdWithoutDepTypeCount).toBe(1);
    expect(derived.rejectionReasons).toContainEqual(expect.objectContaining({
      reason: "coinId-without-depType", upstreamAssetId: "usdc-circle",
    }));
  });
});


describe("adaptCapVaultState", () => {
  it("uses total supplied assets for reserve slices and available unpaused balances for redemption capacity", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: 100,
      assets: [
        makeCapAsset({
          coinId: "usdc-circle",
          depType: "collateral",
          totalSupplied: 70,
          totalBorrowed: 20,
          available: 50,
        }),
        makeCapAsset({
          address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
          name: "USDT",
          coinId: "usdt-tether",
          depType: "collateral",
          totalSupplied: 30,
          available: 30,
          paused: true,
        }),
      ],
    });

    expect(result.slices).toEqual([
      expectedSlice("cap-vault:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "USDC", 70, "low", "usdc-circle", "collateral"),
      expectedSlice("cap-vault:0xdac17f958d2ee523a2206206994597c13d831ec7", "USDT", 30, "low", "usdt-tether", "collateral"),
    ]);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 100,
      supplyUsd: 100,
      redemption: {
        capacityUsd: 50,
        capacityRatioOfSupply: 0.5,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: "degraded",
        routeStatusSource: "onchain",
        settlementDelaySec: 0,
      },
    });
    expect(result.warnings?.some((warning) => warning.code === "cap-asset-paused")).toBe(true);
  });

  const split = (overrides: Partial<NonNullable<Parameters<typeof adaptCapVaultState>[0]["assets"][number]["deployment"]>> = {}) =>
    adaptCapVaultState({
      contractAddress: CAP_VAULT,
      supplyUsd: 100,
      assets: [makeCapAsset({
        coinId: "usdc-circle", depType: "collateral", totalBorrowed: 40, available: 60,
        deployment: {
          loans: { name: "Loans", risk: "high" }, invested: 58, uninvested: 0,
          strategies: [
            { address: WTGXX, holding: USDC, name: "Aave", risk: "medium", coinId: "usdc-circle", depType: "collateral", debt: 38, held: 38 },
            { address: WTGXX_ORACLE, holding: WTGXX, name: "rUSDY", risk: "medium", coinId: "usdy-ondo-finance", depType: "collateral", debt: 20, held: 20.1 },
          ],
          ...overrides,
        },
      })],
    });

  it("splits a vault asset into idle units, loans and strategy positions without moving capacity", () => {
    const result = split();
    const key = `cap-vault:${USDC.toLowerCase()}`;
    expect(result.slices).toEqual([
      expectedSlice(`${key}:loans`, "Loans", 40, "high"),
      expectedSlice(`${key}:${WTGXX}`, "Aave", 38, "medium", "usdc-circle", "collateral"),
      expectedSlice(`${key}:${WTGXX_ORACLE}`, "rUSDY", 20, "medium", "usdy-ondo-finance", "collateral"),
      expectedSlice(key, "Idle USDC", 2, "low", "usdc-circle", "collateral"),
    ]);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 100, unknownExposurePct: 0, redemption: { capacityUsd: 60 } });
  });

  it("publishes units in unreviewed strategies as unknown and rejects contradicting books", () => {
    const unmapped = split({ strategies: [] });
    expect(unmapped.metadata).toMatchObject({ unknownExposurePct: expect.closeTo(58) });
    expectAdapterWarning(unmapped, "cap-vault-unmapped-strategy");
    expect(() => split({ invested: 50 })).toThrow("exceed the balance the vault invested");
    const short = { address: WTGXX, holding: USDC, name: "Aave", risk: "medium" as const, debt: 58, held: 50 };
    expect(() => split({ strategies: [short] })).toThrow("holds less than its recorded debt");
  });

  it("emits the on-chain redeem fee in redemption telemetry and passes validation", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: 100,
      redemptionFeeBps: 0,
      assets: [makeCapAsset({ coinId: "usdc-circle", priceUsd: 1 })],
    });

    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
    expect(result.metadata?.redemption).toMatchObject({ feeBps: 0 });
    expectValidAdapterOutput("cap-vault", result);
  });

  it("retains measured zero float without inventing a pause", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: 100,
      assets: [makeCapAsset({ totalBorrowed: 100, available: 0 })],
    });

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0,
      routeStatus: "degraded",
    });
    expect(result.warnings?.some((warning) => warning.code === "cap-asset-paused")).toBe(false);
  });

  it("emits cap-vault-peg-assumed info warning when any active asset lacks priceUsd", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: 100,
      assets: [makeCapAsset()],
    });

    const pegWarning = result.warnings?.find((w) => w.code === "cap-vault-peg-assumed");
    expect(pegWarning).toBeDefined();
    expect(pegWarning?.severity).toBe("info");
    expect(result.metadata?.totalReserveUsd).toBe(100);
    expect(result.metadata?.redemption?.capacityUsd).toBe(100);
  });

  it("fails closed for an unknown non-USD-like asset with positive supply", () => {
    expect(() =>
      adaptCapVaultState({
        contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
        supplyUsd: 100,
        assets: [makeCapAsset({
          address: "0x9999999999999999999999999999999999999999",
          name: "WBTC",
          risk: "high",
          configured: false,
          decimals: 8,
          totalSupplied: 25,
          available: 25,
        })],
      }),
    ).toThrow('cap-vault asset "WBTC" missing priceUsd and is not USD-like');
  });

  it("warns when an unknown USD-like asset uses the 1 USD peg assumption", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: 100,
      assets: [makeCapAsset({
        address: "0x9999999999999999999999999999999999999999",
        name: "USDC",
        risk: "high",
        configured: false,
        decimals: 6,
        totalSupplied: 25,
        available: 25,
      })],
    });

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unknown-vault-asset", effect: "degraded" }),
      expect.objectContaining({ code: "cap-vault-unknown-asset-peg-assumed", severity: "info" }),
    ]));
    expect(result.metadata?.totalReserveUsd).toBe(25);
  });

  it("fails closed for configured non-USD-like assets without priceUsd", () => {
    expect(() =>
      adaptCapVaultState({
        contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
        supplyUsd: 100,
        assets: [
          makeCapAsset({
            address: "0x4200000000000000000000000000000000000006",
            name: "WETH",
            risk: "medium",
            decimals: 18,
            totalSupplied: 1,
            available: 1,
          }),
        ],
      }),
    ).toThrow(/missing priceUsd/);
  });

  it("scales totals by priceUsd when configured and omits the peg-assumed warning", () => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc",
      supplyUsd: null,
      assets: [
        makeCapAsset({
          totalSupplied: 50,
          available: 50,
          priceUsd: 1,
        }),
        makeCapAsset({
          address: "0x7712c34205737192402172409a8f7ccef8aa2aec",
          name: "BUIDL",
          totalSupplied: 20,
          available: 20,
          priceUsd: 1.05,
        }),
      ],
    });

    expect(result.warnings?.some((w) => w.code === "cap-vault-peg-assumed") ?? false).toBe(false);
    // 50 * 1 + 20 * 1.05 = 71
    expect(result.metadata?.totalReserveUsd).toBe(71);
    expect(result.metadata?.redemption?.capacityUsd).toBe(71);
  });
});

describe("Cap redemption output valuation", () => {
  it.each([0, 50])("values sourced holdings and retains zero output weights (%s USDC)", (usdc) => {
    const result = adaptCapVaultState({
      contractAddress: CAP_VAULT,
      supplyUsd: 100,
      assets: [
        makeCapAsset({
          coinId: "usdc-circle", depType: "collateral", totalSupplied: usdc, available: usdc,
          priceUsd: 0.9, priceSourceId: "market:usdc", priceObservedAt: CAP_NOW - 120,
        }),
        makeCapAsset({
          address: WTGXX, name: "WTGXX", coinId: "wtgxx-wisdomtree", depType: "collateral",
          totalSupplied: 50, available: 25, priceUsd: 1.1,
          priceSourceId: `chainlink-nav:${WTGXX_ORACLE}`, priceObservedAt: CAP_NOW - 60,
        }),
      ],
    });
    const total = usdc * 0.9 + 55;
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: expect.closeTo(usdc * 0.9 + 27.5),
      outputValuation: {
        sourceId: `cap-vault:chainlink-nav:${WTGXX_ORACLE}+market:usdc`,
        observedAt: CAP_NOW - 120, unitValueUsd: expect.closeTo(total / 100),
        basketWeights: [
          { assetId: "usdc-circle", weight: expect.closeTo(usdc * 0.9 / total) },
          { assetId: "wtgxx-wisdomtree", weight: expect.closeTo(55 / total) },
        ],
      },
    });
    expectValidAdapterOutput("cap-vault", result);
  });

  it.each([
    ["identity", { coinId: undefined }],
    ["price", { priceUsd: undefined }],
    ["source", { priceSourceId: undefined }],
    ["observation", { priceObservedAt: undefined }],
  ] as const)("withholds the entire basket valuation when one active holding lacks %s", (_field, missing) => {
    const result = adaptCapVaultState({
      contractAddress: CAP_VAULT, supplyUsd: 100,
      assets: [
        makeCapAsset({
          coinId: "usdc-circle", totalSupplied: 50, available: 50,
          priceUsd: 1, priceSourceId: "market:usdc", priceObservedAt: CAP_NOW - 60,
        }),
        makeCapAsset({
          address: "0xdac17f958d2ee523a2206206994597c13d831ec7", name: "USDT",
          coinId: "usdt-tether", totalSupplied: 50, available: 50,
          priceUsd: 1, priceSourceId: "market:usdt", priceObservedAt: CAP_NOW - 60,
          ...missing,
        }),
      ],
    });
    expect(result.metadata?.totalReserveUsd).toBe(100);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 100 });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuation");
  });
});

describe("fetchCapVaultReserves", () => {
  const runCap = adapterFixture("cap-vault", "cusd-cap", CAP_NOW);

  it("fails closed when the vault contract is not configured for the input chain", async () => {
    const network = installAdapterNetwork(capNetwork());
    await expect(runCap(network, { coin: { contracts: [] } })).rejects.toThrow(/could not find a ethereum contract/);
    expect(network.rpcCalls).toEqual([]);

    const spec = capNetwork();
    await expect(runCap({ ...spec, rpc: { ...spec.rpc, [`${CAP_VAULT}:decimals()`]: 6n } }))
      .rejects.toThrow("share decimals");
  });

  it("fails closed when assets() returns an empty array", async () => {
    const network = installAdapterNetwork(capNetwork({ assets: [] }));
    await expect(runCap(network)).rejects.toThrow(/assets\(\) returned no assets/);
    expect(network.rpcCalls.some((call) => call.selector === "0x9782e821")).toBe(false);
  });

  it.each([
    ["totalSupplies", /totalSupplies/],
    ["decimals", /decimals/],
    ["totalBorrows", /totalBorrows/],
    ["available", /available/],
  ] as const)("fails closed when %s returns null", async (field, error) => {
    await expect(runCap(capNetwork({ nullField: field }))).rejects.toThrow(error);
  });

  it("fails closed when an asset decimals value is outside the safe range", async () => {
    await expect(runCap(capNetwork({ decimals: { [USDC]: 37n } }))).rejects.toThrow(/expected safe integer 0-36/);
  });

  it.each([null, "0x", "0x1234", `0x${encodeUint256(2)}`, () => { throw new Error("RPC failed"); }])(
    "withholds direct telemetry when paused() is unavailable or malformed (%s)", async (paused) => {
      const spec = capNetwork();
      spec.rpc[`${CAP_VAULT}:0x2e48152c`] = paused;
      const network = installAdapterNetwork(spec);
      if (typeof paused === "string") {
        // The harness pads short hex as uint words. Inject actual malformed
        // wire bytes after routing so empty/truncated bools reach the decoder.
        const fetch = globalThis.fetch;
        vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
          const request = new Request(...args);
          const body = await request.clone().json() as { method: string; params: { data?: string }[] };
          const response = await fetch(request);
          if (body.method === "eth_call" && body.params[0]?.data?.startsWith("0x2e48152c")) {
            const payload = await response.json() as Record<string, unknown>;
            return Response.json({ ...payload, result: paused });
          }
          return response;
        });
      }
      const { result } = await runCap(network);
      expect(result.metadata?.totalReserveUsd).toBe(50);
      expect(result.metadata?.pausedAssetCount).toBe(0);
      expect(result.metadata?.redemption).toBeUndefined();
      expect(result.metadata?.assets).toMatchObject([{ paused: null }]);
      expectAdapterWarning(result, "cap-vault-asset-status-unavailable");
      expect(result.warnings?.some((warning) => warning.code === "cap-asset-paused")).toBe(false);
      expectValidAdapterOutput("cap-vault", result);
    },
  );

  it("withholds the whole capacity claim for mixed readable and unreadable active assets", async () => {
    const network = capNetwork({ assets: [USDC, WTGXX] });
    network.rpc[`${CAP_VAULT}:0x2e48152c`] = (call) =>
      argumentAddress(call.data) === WTGXX.toLowerCase() ? null : false;
    const { result } = await runCap(network);
    expect(result.slices.map((slice) => slice.pct)).toEqual([50, 50]);
    expect(result.metadata?.totalReserveUsd).toBe(100);
    expect(result.metadata?.pausedAssetCount).toBe(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expectValidAdapterOutput("cap-vault", result);
  });

  it.each([true, false])("distinguishes an observed pause from measured zero available float (%s)", async (paused) => {
    const { result } = await runCap(capNetwork({ paused, totalBorrows: { [USDC]: 50_000_000n }, available: { [USDC]: 0n } }));
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0, routeStatus: paused ? "paused" : "degraded", routeStatusSource: "onchain",
    });
    expect(result.metadata?.pausedAssetCount).toBe(paused ? 1 : 0);
    expect((result.warnings ?? []).some((warning) => warning.code === "cap-asset-paused")).toBe(paused);
    expectValidAdapterOutput("cap-vault", result);
  });

  it("reads getRedeemFee() and converts the ray value to bps", async () => {
    const { result, network } = await runCap(capNetwork({ redeemFee: 1_000000000000000000000000n }));
    expect(result.metadata?.observedBlock).toEqual({ chain: "ethereum", number: 12345, timestamp: CAP_NOW });
    expect(network.rpcCalls.every((call) => call.block === "0x3039")).toBe(true);
    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
    expect(result.metadata?.redemption).toMatchObject({ feeBps: 10 });
    expectValidAdapterOutput("cap-vault", result);
  });

  it("omits the redemption fee when getRedeemFee() is unreadable", async () => {
    const { result } = await runCap(capNetwork({ redeemFee: null }));
    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
    expect(result.metadata?.redemption).not.toHaveProperty("feeBps");
  });

  it("fails closed for an unconfigured on-chain asset that is not symbol-recognized as USD-like", async () => {
    await expect(runCap(capNetwork(), { params: { assets: [] } })).rejects.toThrow(/missing priceUsd and is not USD-like/);
  });

  it("maps current cusd-cap WTGXX vault asset when explicitly configured", async () => {
    const now = CAP_NOW;
    const navObservedAt = now - 60;
    const { result } = await runCap(capNetwork({
        assets: [USDC, WTGXX],
        navUpdatedAt: navObservedAt,
      }), { nowSec: now });

    expect(result.slices).toEqual([
      expectedSlice("cap-vault:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "Idle USDC", 50, "low", "usdc-circle", "collateral"),
      expectedSlice("cap-vault:0x434558cb1ebe9950e8a66f1ef8a15a473dce7d8c", "WTGXX", 50, "low", "wtgxx-wisdomtree", "collateral"),
    ]);
    expect(result.warnings?.some((warning) => warning.code === "unknown-vault-asset") ?? false).toBe(false);
    expect(result.metadata).toMatchObject({
      assetCount: 2,
      totalReserveUsd: 100,
    });
    expect(result.metadata).not.toHaveProperty("redemption.outputValuation");
  });

  it("publishes a source-bound NAV for a WTGXX-only vault at the maximum accepted oracle age", async () => {
    const { result } = await runCap(capNetwork({ assets: [WTGXX], navAnswer: 120_000_000n, navUpdatedAt: CAP_NOW - 345_600 }));
    expect(result.metadata?.totalReserveUsd).toBe(60);
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 60,
      outputValuation: {
        sourceId: `cap-vault:chainlink-nav:${WTGXX_ORACLE}`,
        observedAt: CAP_NOW - 345_600, unitValueUsd: 0.6,
        basketWeights: [{ assetId: "wtgxx-wisdomtree", weight: 1 }],
      },
    });
    expectValidAdapterOutput("cap-vault", result);
  });

  it("reads the USDC split at the pinned block and rejects another reserve vault", async () => {
    const reads = { invested: 20_000_000n, totalBorrows: { [USDC]: 30_000_000n }, available: { [USDC]: 20_000_000n } };
    const { result } = await runCap(capNetwork(reads));
    expect(result.slices.map(({ name, pct }) => [name, pct])).toEqual([
      ["Loans to registered Cap borrowers", 60], ["Aave V3 USDC supply", 20], ["Ondo rUSDY (rebasing USDY)", 20],
    ]);
    expectValidAdapterOutput("cap-vault", result);
    await expect(runCap(capNetwork({ ...reads, reserveVault: 1n }))).rejects.toThrow("not the reviewed contract");
  });

  it.each(["0x313ce567", "0xfeaf968c"])("rejects the snapshot when WTGXX NAV read %s reverts", async (selector) => {
    const network = capNetwork({ assets: [WTGXX] });
    network.rpc[`${WTGXX_ORACLE}:${selector}`] = null;
    await expect(runCap(network)).rejects.toThrow("WTGXX Chainlink NAV read failed");
  });

  it("accepts the future-clock allowance boundary and rejects a NAV one second beyond it", async () => {
    const { result } = await runCap(capNetwork({ assets: [WTGXX], navUpdatedAt: CAP_NOW + 600 }));
    expect(result.metadata?.redemption?.outputValuation?.observedAt).toBe(CAP_NOW + 600);
    await expect(runCap(capNetwork({ assets: [WTGXX], navUpdatedAt: CAP_NOW + 601 }))).rejects.toThrow("WTGXX Chainlink NAV timestamp is in the future (601s)");
  });

  it("fails the CUSD basket snapshot closed when WTGXX Chainlink NAV is stale", async () => {
    const now = CAP_NOW;
    await expect(runCap(capNetwork({ assets: [USDC, WTGXX], navUpdatedAt: now - 345_601 }), { nowSec: now })).rejects.toThrow(/WTGXX Chainlink NAV is stale/);
  });
});
