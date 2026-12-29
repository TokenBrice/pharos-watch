import sfrxusd from "@shared/data/stablecoins/coins/sfrxusd-frax.json";
import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  toFunctionSelector,
  encodeAbiParameters,
  parseAbi,
  type EncodeFunctionResultParameters,
} from "viem/utils";
import type {
  EvmMulticall3Call,
  EvmMulticall3Result,
} from "../../../lib/evm-rpc";
import { MULTICALL3_ADDRESS } from "../../../lib/evm-rpc";
import {
  observeSfrxusdCrosschainRedemptionRoute,
  type SfrxusdCrosschainRouteReadClient,
} from "../erc4626/sfrxusd-crosschain-redemption";
import {
  buildSfrxusdCrosschainV9ExitRouteObservation,
  parseAcceptedSfrxusdCrosschainV9RouteState,
  oftAmountRejection,
  removeOftDust,
  SfrxusdCrosschainV9RouteStateSchema,
  type SfrxusdCrosschainV9RouteState,
} from "../../../lib/sfrxusd-crosschain-redemption-route";
import { readRedemptionBackstopLiveMetadata } from "../../../lib/redemption-backstop/live-metadata";
import { buildRedemptionBackstopEntry } from "../../../lib/redemption-backstop/sources";
import * as crosschainObserver from "../erc4626/sfrxusd-crosschain-redemption";
import type { SfrxusdCrosschainV9RouteAttempt } from "../../../lib/sfrxusd-crosschain-redemption-route";
import { installErc4626Network, runTrackedVault } from "./erc4626-single-asset.test-support";
import { liveSnapshot } from "../../../lib/__tests__/redemption-backstop-sources.test-support";
import { expectRecentPinRouting } from "../../../test-helpers/recent-pin-routing";

function encodeReadResult<F extends EncodeFunctionResultParameters<typeof ABI>["functionName"]>(functionName: F, result: EncodeFunctionResultParameters<typeof ABI, F>["result"]) {
  return encodeFunctionResult<typeof ABI, F>({ abi: ABI, functionName, result });
}

const ABI = parseAbi([
  "function paused() view returns (bool)",
  "function fraxtalHop() view returns (bytes32)",
  "function EID() view returns (uint32)",
  "function frxUsdOft() view returns (address)",
  "function sfrxUsdOft() view returns (address)",
  "function quoteHop() view returns (uint256)",
  "function quote(address oft,bytes32 to,uint256 amount) view returns ((uint256 nativeFee,uint256 lzTokenFee))",
  "function quote(address oft,uint32 dstEid,bytes32 to,uint256 amount) view returns ((uint256 nativeFee,uint256 lzTokenFee))",
  "function token() view returns (address)",
  "function decimalConversionRate() view returns (uint256)",
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function aggregator() view returns (address)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
  "function fraxtalERC4626MintRedeemer() view returns (address)",
  "function frxUsdLockbox() view returns (address)",
  "function sfrxUsdLockbox() view returns (address)",
  "function remoteHop(uint32 eid) view returns (bytes32)",
  "function underlyingTkn() view returns (address)",
  "function vaultTkn() view returns (address)",
  "function priceFeedUnderlying() view returns (address)",
  "function priceFeedVault() view returns (address)",
  "function fee() view returns (uint256)",
  "function oracleTimeTolerance() view returns (uint256)",
  "function lastVaultTknOracleRead() view returns (uint256)",
  "function getLatestUnderlyingPriceE18() view returns (int256)",
  "function getLatestVaultTknPriceE18() view returns (int256)",
  "function getVaultTknPriceStoredE18() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function mdwrComboView() view returns (uint256,uint256,uint256,uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function getEthBalance(address account) view returns (uint256)",
]);

type Erc4626Params = LiveReserveAdapterParamsByKey["erc4626-single-asset"];
type Hex = `0x${string}`;
type Params = Extract<
  NonNullable<Erc4626Params["redemptionLiquidity"]>,
  { source: "fraxtal-hop-withdrawable" }
>;

const NOW = 1_790_000_000;
const ETHEREUM_BLOCK = 25_700_000;
const FRAXTAL_BLOCK = 39_000_000;
const E18 = 10n ** 18n;
const CONVERSION_RATE = 10n ** 12n;
const ETHEREUM_SUPPLY = 2_000_000n * E18;
const MAX_REDEEM_SHARES = 1_500_000n * E18;
const INVENTORY = 1_800_000n * E18;
const PRICE = 1_200_000_000_000_000_000n;
const FEE_RAW = 100_000_000_000n;
const REMOTE_SERVICE_FEE = 400_000_000_000_000n;
const USER_NATIVE_FEE = 500_000_000_000_000n;
const RETURN_NATIVE_FEE = 1n * E18;
const HOP_NATIVE_BALANCE = 10n * E18;
const ETH_USD_E8 = 200_000_000_000n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SFRXUSD = "0xcf62f905562626cfcdd2261162a51fd02fc9c5b6";
const CODE = "0x6001600055" as Hex;
const DRIFT_CODE = "0x6002600055" as Hex;
const CODE_HASH = keccak256(CODE);
const unexpectedCalls: string[] = [];
afterEach(() => {
  expect(unexpectedCalls.splice(0)).toEqual([]);
});

const parsed = parseLiveReserveAdapterParams(
  "erc4626-single-asset",
  sfrxusd.liveReservesConfig.params,
);
if (parsed.redemptionLiquidity?.source !== "fraxtal-hop-withdrawable") {
  throw new Error("sfrxUSD production config must use the Fraxtal hop observer");
}
const params: Params = {
  ...parsed.redemptionLiquidity,
  ...Object.fromEntries(Object.keys(parsed.redemptionLiquidity).filter((key) => key.endsWith("CodeHash"))
    .map((key) => [key, CODE_HASH])),
};
const MAX = (1n << 256n) - 1n;
const words = (...values: (number | bigint)[]): Hex =>
  `0x${values.map((v) => v.toString(16).padStart(64, "0")).join("")}`;
const requests = [100_000n, 1_000_000n, 5_000_000n, 25_000_000n];
const quoteShares = requests.map((n) => (n * E18 * E18 + PRICE - 1n) / PRICE / CONVERSION_RATE * CONVERSION_RATE);
quoteShares.push(MAX_REDEEM_SHARES);

function asBytes32(address: string): Hex {
  return `0x${address.slice(2).padStart(64, "0")}`;
}

function previewRedeem(shares: bigint, feeRaw = FEE_RAW): bigint {
  return (((shares * PRICE) / E18) * (E18 - feeRaw)) / E18;
}

interface StateOverrides {
  remotePaused?: boolean;
  fraxtalPaused?: boolean;
  remoteEid?: number;
  ethereumSfrxAsset?: string;
  ethereumSfrxDecimals?: number;
  ethAggregator?: string;
  ethUpdatedAt?: bigint;
  feeRaw?: bigint;
  vaultUpdatedAt?: bigint;
  lastOracleRead?: bigint;
  totalAssets?: bigint;
  underlyingBalance?: bigint;
  flags?: Hex | null;
  guards?: Record<string, Hex>;
  mdwr?: readonly [bigint, bigint, bigint, bigint];
  quoteLzTokenFee?: bigint;
  hopNativeBalance?: bigint;
}

function createValueReader(overrides: StateOverrides): (label: string) => Hex {
  const feeRaw = overrides.feeRaw ?? FEE_RAW;
  const values: Record<string, Hex> = {
    "remote-paused": encodeReadResult("paused", overrides.remotePaused ?? false),
    "remote-fraxtal-hop": encodeReadResult("fraxtalHop", asBytes32(params.expectedFraxtalHopAddress)),
    "remote-eid": encodeReadResult("EID", overrides.remoteEid ?? params.expectedEthereumEid),
    "remote-frx-oft": encodeReadResult("frxUsdOft", params.expectedEthereumFrxUsdOftAddress as Hex),
    "remote-sfrx-oft": encodeReadResult("sfrxUsdOft", params.expectedEthereumSfrxUsdOftAddress as Hex),
    "remote-service-fee": encodeReadResult("quoteHop", REMOTE_SERVICE_FEE),
    "frx-oft-token": encodeReadResult("token", params.expectedEthereumFrxUsdAddress as Hex),
    "frx-oft-conversion-rate": encodeReadResult("decimalConversionRate", CONVERSION_RATE),
    "sfrx-oft-token": encodeReadResult("token", SFRXUSD),
    "sfrx-oft-conversion-rate": encodeReadResult("decimalConversionRate", CONVERSION_RATE),
    "ethereum-frx-decimals": encodeReadResult("decimals", 18),
    "ethereum-sfrx-decimals": encodeReadResult("decimals", overrides.ethereumSfrxDecimals ?? 18),
    "ethereum-sfrx-asset": encodeReadResult("asset", (overrides.ethereumSfrxAsset ??
        params.expectedEthereumFrxUsdAddress) as Hex),
    "ethereum-sfrx-total-supply": encodeReadResult("totalSupply", ETHEREUM_SUPPLY),
    "ethereum-supply-assets": encodeReadResult("convertToAssets", (ETHEREUM_SUPPLY * PRICE) / E18),
    "eth-usd-aggregator": encodeReadResult("aggregator", (overrides.ethAggregator ??
        params.expectedEthUsdAggregatorAddress) as Hex),
    "eth-usd-decimals": encodeReadResult("decimals", 8),
    "eth-usd-round": encodeReadResult("latestRoundData", [
        100n,
        ETH_USD_E8,
        BigInt(NOW - 60),
        overrides.ethUpdatedAt ?? BigInt(NOW - 60),
        100n,
      ]),
    "fraxtal-hop-paused": encodeReadResult("paused", overrides.fraxtalPaused ?? false),
    "fraxtal-hop-redeemer": encodeReadResult("fraxtalERC4626MintRedeemer", params.mintRedeemerProxyAddress as Hex),
    "fraxtal-hop-frx-lockbox": encodeReadResult("frxUsdLockbox", params.expectedFrxUsdLockboxAddress as Hex),
    "fraxtal-hop-sfrx-lockbox": encodeReadResult("sfrxUsdLockbox", params.expectedSfrxUsdLockboxAddress as Hex),
    "fraxtal-hop-remote": encodeReadResult("remoteHop", asBytes32(params.remoteHopAddress)),
    "fraxtal-hop-native-balance": encodeReadResult("getEthBalance", overrides.hopNativeBalance ?? HOP_NATIVE_BALANCE),
    "fraxtal-frx-lockbox-token": encodeReadResult("token", params.expectedFraxtalFrxUsdAddress as Hex),
    "fraxtal-frx-lockbox-conversion-rate": encodeReadResult("decimalConversionRate", CONVERSION_RATE),
    "fraxtal-sfrx-lockbox-token": encodeReadResult("token", params.expectedFraxtalSfrxUsdAddress as Hex),
    "fraxtal-sfrx-lockbox-conversion-rate": encodeReadResult("decimalConversionRate", CONVERSION_RATE),
    "fraxtal-frx-decimals": encodeReadResult("decimals", 18),
    "fraxtal-sfrx-decimals": encodeReadResult("decimals", 18),
    "redeemer-underlying": encodeReadResult("underlyingTkn", params.expectedFraxtalFrxUsdAddress as Hex),
    "redeemer-vault": encodeReadResult("vaultTkn", params.expectedFraxtalSfrxUsdAddress as Hex),
    "redeemer-underlying-oracle": encodeReadResult("priceFeedUnderlying", ZERO_ADDRESS),
    "redeemer-vault-oracle": encodeReadResult("priceFeedVault", params.expectedVaultOracleAddress as Hex),
    "redeemer-fee": encodeReadResult("fee", feeRaw),
    "redeemer-oracle-tolerance": encodeReadResult("oracleTimeTolerance", 86_400n),
    "redeemer-stored-price": encodeReadResult("getVaultTknPriceStoredE18", PRICE),
    "redeemer-latest-vault-price": encodeReadResult("getLatestVaultTknPriceE18", PRICE),
    "redeemer-latest-underlying-price": encodeReadResult("getLatestUnderlyingPriceE18", E18),
    "redeemer-last-oracle-read": encodeReadResult("lastVaultTknOracleRead", overrides.lastOracleRead ?? BigInt(NOW - 60)),
    "redeemer-total-assets": encodeReadResult("totalAssets", overrides.totalAssets ?? INVENTORY),
    "redeemer-mdwr": encodeReadResult("mdwrComboView", overrides.mdwr ??
        ([0n, 0n, INVENTORY, MAX_REDEEM_SHARES] as const)),
    "redeemer-underlying-balance": encodeReadResult("balanceOf", overrides.underlyingBalance ?? INVENTORY),
    "vault-oracle-decimals": encodeReadResult("decimals", 18),
    "vault-oracle-round": encodeReadResult("latestRoundData", [
        200n,
        PRICE,
        BigInt(NOW - 60),
        overrides.vaultUpdatedAt ?? BigInt(NOW - 60),
        200n,
      ]),
    "version()": encodeAbiParameters([{ type: "string" }], ["1.2.0"]),
    "rateLimitGlobalConfig()": words(0),
    "rateLimitConfig(uint32)": words(0, 0, 0, 0, 0, 0, 0),
    "rateLimitState(uint32)": words(0, 0, NOW - 30),
    "outboundRateLimitAvailable(uint32)": words(MAX),
    "inboundRateLimitAvailable(uint32)": words(MAX),
    "totalTransfersAndInitialTotalSupply(uint32)": words(1, 0, 0),
    "totalTransferFromSum()": words(1),
    "totalTransferToSum()": words(0),
    ...overrides.guards,
  };
  return (label: string): Hex => {
  if (label.startsWith("peer:")) return overrides.guards?.["peers(uint32)"] ?? asBytes32(label.slice(5));
  if (label.startsWith("ethereum-quote:")) {
    return encodeReadResult("quote", {
        nativeFee: USER_NATIVE_FEE,
        lzTokenFee: overrides.quoteLzTokenFee ?? 0n,
      });
  }
  if (label.startsWith("fraxtal-return-quote:")) {
    return encodeReadResult("quote", {
        nativeFee: RETURN_NATIVE_FEE,
        lzTokenFee: overrides.quoteLzTokenFee ?? 0n,
      });
  }
  if (label.startsWith("preview:")) {
    const index = Number(label.split(":")[1]);
    const shares = quoteShares[index];
    return encodeReadResult("previewRedeem", previewRedeem(shares, feeRaw));
  }
    const value = values[label];
    if (value === undefined) throw new Error(`Unexpected response identity ${label}`);
    return value;
  };
}

function encodedResults(
  calls: readonly EvmMulticall3Call[],
  expected: readonly EvmMulticall3Call[],
  valueForLabel: (label: string) => Hex,
): EvmMulticall3Result[] {
  return calls.map((call) => {
    const identity = expected.find((candidate) =>
      candidate.target.toLowerCase() === call.target.toLowerCase() && candidate.callData === call.callData);
    if (!identity) {
      unexpectedCalls.push(`${call.target} ${call.callData}`);
      throw new Error("Unexpected crosschain request identity");
    }
    return { label: call.label, success: true, returnData: valueForLabel(identity.label) };
  });
}

const proxyImplementations: Record<string, string> = {
  [SFRXUSD.toLowerCase()]:
    params.expectedEthereumSfrxUsdImplementationAddress,
  [params.expectedEthereumFrxUsdOftAddress.toLowerCase()]:
    params.expectedEthereumFrxUsdOftImplementationAddress,
  [params.expectedEthereumSfrxUsdOftAddress.toLowerCase()]:
    params.expectedEthereumSfrxUsdOftImplementationAddress,
  [params.mintRedeemerProxyAddress.toLowerCase()]:
    params.expectedMintRedeemerImplementationAddress,
  [params.expectedFrxUsdLockboxAddress.toLowerCase()]:
    params.expectedFrxUsdLockboxImplementationAddress,
  [params.expectedSfrxUsdLockboxAddress.toLowerCase()]:
    params.expectedSfrxUsdLockboxImplementationAddress,
};

function client(args: {
  state?: StateOverrides;
  staleBlock?: boolean;
  blockSkew?: boolean;
  codeDriftAddress?: string;
  implementationDriftAddress?: string;
  stateUnavailable?: boolean;
  resultFault?: { label: string; kind: "malformed" | "missing" | "reverted" };
} = {}): SfrxusdCrosschainRouteReadClient {
  const valueForLabel = createValueReader(args.state ?? {});
  const quotes = legacyQuoteCalls(quoteShares, args.state?.feeRaw ?? FEE_RAW);
  const expected: Record<string, EvmMulticall3Call[]> = {
    ethereum: [...legacyEthereumBaseCalls(params, SFRXUSD), ...quotes.ethereum, ...fixtureCalls([
      ["ethereum-supply-assets", SFRXUSD, { abi: ABI, functionName: "convertToAssets", args: [ETHEREUM_SUPPLY] }],
    ])],
    fraxtal: [...legacyFraxtalBaseCalls(params), ...quotes.fraxtal],
  };
  for (const [oft, lockbox, shares] of [
    [params.expectedEthereumFrxUsdOftAddress, params.expectedFrxUsdLockboxAddress, false],
    [params.expectedEthereumSfrxUsdOftAddress, params.expectedSfrxUsdLockboxAddress, true],
  ] as const) {
    for (const [chain, target, peer, eid, inbound] of [
      ["ethereum", oft, lockbox, 30255, !shares], ["fraxtal", lockbox, oft, 30101, shares],
    ] as const) {
      for (const sig of ["version()", "peers(uint32)", "rateLimitGlobalConfig()", "rateLimitConfig(uint32)",
        "rateLimitState(uint32)", "outboundRateLimitAvailable(uint32)", "inboundRateLimitAvailable(uint32)",
        "totalTransfersAndInitialTotalSupply(uint32)", inbound ? "totalTransferFromSum()" : "totalTransferToSum()"]) {
        expected[chain].push({ target, label: sig.startsWith("peers") ? "peer:" + peer : sig,
          callData: toFunctionSelector(sig) + (sig.endsWith("()") ? "" : words(eid).slice(2)) });
      }
    }
  }
  return {
    blockHeader: vi.fn().mockImplementation((chain: string) => {
      const timestamp = args.staleBlock
        ? NOW - params.maxFinalizedBlockAgeSec - 1
        : args.blockSkew && chain === "fraxtal"
          ? NOW - params.maxCrossChainBlockSkewSec - 61
          : NOW - 30;
      return Promise.resolve({
        number: chain === "ethereum" ? ETHEREUM_BLOCK : FRAXTAL_BLOCK,
        timestamp,
        hash: `0x${chain === "ethereum" ? "a".repeat(64) : "b".repeat(64)}`,
      } as const);
    }),
    code: vi.fn().mockImplementation((_chain: string, address: string) =>
      Promise.resolve(
        address.toLowerCase() === args.codeDriftAddress?.toLowerCase()
          ? DRIFT_CODE
          : CODE,
      ),
    ),
    storage: vi.fn().mockImplementation((chain: string, address: string, slot: string) => {
      if (slot === (chain === "ethereum"
        ? "0xc445153f357fdc40629ecea26e8571bca1c76befe10c59ca2ca8fc900b8242c9"
        : "0xe65a7fbed9c25e10f5c479802aa6ada40fa8886e2f37d16d64c38cc8520b4868")) {
        return Promise.resolve(args.state?.flags === undefined ? words(1) : args.state.flags);
      }
      const implementation = address.toLowerCase() === args.implementationDriftAddress?.toLowerCase()
        ? ZERO_ADDRESS
        : proxyImplementations[address.toLowerCase()];
      return Promise.resolve(
        implementation ? asBytes32(implementation) : null,
      );
    }),
    multicall: vi
      .fn()
      .mockImplementation(
        (chain: string, calls: readonly EvmMulticall3Call[], blockNumber: number) => {
          if (!expected[chain] || blockNumber !== (chain === "ethereum" ? ETHEREUM_BLOCK : FRAXTAL_BLOCK)) {
            unexpectedCalls.push(`${chain} ${blockNumber}`);
            throw new Error("Unexpected chain or block");
          }
          if (args.stateUnavailable) return Promise.resolve(null);
          const results = encodedResults(calls, expected[chain], valueForLabel);
          const fault = args.resultFault;
          const resultIndex = fault ? results.findIndex((result) => result.label === fault.label) : -1;
          if (fault && resultIndex >= 0) {
            if (fault.kind === "missing") results.splice(resultIndex, 1);
            else results[resultIndex] = {
              label: fault.label, success: fault.kind !== "reverted", returnData: "0x01",
            };
          }
          return Promise.resolve(results);
        },
      ),
  };
}

async function observe(readClient: SfrxusdCrosschainRouteReadClient) {
  return observeSfrxusdCrosschainRedemptionRoute(
    params,
    SFRXUSD,
    new AbortController().signal,
    undefined,
    { attemptedAtSec: NOW, client: readClient },
  );
}

async function runProducerWithAttempt(attempt: SfrxusdCrosschainV9RouteAttempt) {
  const supplyAssetsRaw = ETHEREUM_SUPPLY * PRICE / E18;
  const asset = parsed.slice.expectedAssetAddress;
  if (!asset) throw new Error("sfrxUSD fixture requires its reviewed underlying asset");
  installErc4626Network({
    vault: SFRXUSD,
    asset,
    totalAssets: supplyAssetsRaw,
    totalSupply: ETHEREUM_SUPPLY,
    convertedAssets: supplyAssetsRaw,
    // Bigger than the remote withdrawal bound; never an alternative cross-chain exit.
    idleBalance: 2_000_000n * E18,
    decimals: 18,
  });
  const routeSpy = vi.spyOn(crosschainObserver, "observeSfrxusdCrosschainRedemptionRoute").mockResolvedValueOnce(attempt);
  try {
    return await runTrackedVault("sfrxusd-frax", undefined, { nowSec: Date.parse("2026-12-26T00:00:00Z") / 1000 });
  } finally {
    routeSpy.mockRestore();
  }
}

describe("observeSfrxusdCrosschainRedemptionRoute", () => {
  it("publishes a finalized diagnostic packet without inventing gas or settlement evidence", async () => {
    const readClient = client();
    const attempt = await observe(readClient);

    expect(attempt).toMatchObject({
      status: "accepted",
      attemptedAtSec: NOW,
      state: {
        ethereumBlock: {
          finalityTag: "finalized",
          blockNumber: ETHEREUM_BLOCK,
          blockHash: `0x${"a".repeat(64)}`,
        },
        fraxtalBlock: {
          finalityTag: "finalized",
          blockNumber: FRAXTAL_BLOCK,
          blockHash: `0x${"b".repeat(64)}`,
        },
        capacity: {
          cappedRedeemableSharesRaw: MAX_REDEEM_SHARES.toString(),
          capacityUsd: Number(previewRedeem(MAX_REDEEM_SHARES)) / 1e18,
        },
        missingAllInCostComponents: ["ethereum-transaction-gas"],
        settlementUpperBoundSec: null,
        settlementEvidence: "unbounded",
      },
    });
    if (attempt.status !== "accepted") throw new Error("expected accepted packet");
    const options = vi.mocked(readClient.multicall).mock.calls[0][3]!;
    expect(options.recentStatePin).toMatchObject({ chainId: "ethereum",
      header: { number: ETHEREUM_BLOCK, hash: `0x${"a".repeat(64)}` },
      finalized: { number: ETHEREUM_BLOCK }, observedAtSec: NOW,
      maxAgeSec: params.maxFinalizedBlockAgeSec });
    await expectRecentPinRouting(options);
    expect(attempt.state.contractIdentities).toHaveLength(11);
    expect(
      attempt.state.contractIdentities.filter(
        (identity) => identity.implementationAddress != null,
      ),
    ).toHaveLength(6);
    expect(
      attempt.state.protocolCostCurve.every(
        (point) =>
          point.transactionGasUsd == null && point.allInCostBps == null,
      ),
    ).toBe(true);
    expect(
      buildSfrxusdCrosschainV9ExitRouteObservation({
        state: attempt.state,
        modeledExitSizeUsd: 1_000_000,
        routeStatus: "open",
        resolutionState: "resolved",
        now: NOW,
      }),
    ).toBeNull();
    const result = await runProducerWithAttempt(attempt);
    const originalSourceTime = Math.min(
      attempt.state.ethereumBlock.blockTimestamp,
      attempt.state.fraxtalBlock.blockTimestamp,
    );
    expect(result.metadata?.redemption).toMatchObject({
      capacityKind: "documented-bound",
      settlementBoundUnproven: true,
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      sourceTimestamp: originalSourceTime,
      v9RouteAttempt: attempt,
    });
    expect(result.metadata?.redemption).not.toHaveProperty("capacityUsd");
    expect(result.metadata?.redemption).not.toHaveProperty("capacityRatioOfSupply");
    expect(result.metadata?.redemption).not.toHaveProperty("blockNumber");
    expect(result.metadata).not.toHaveProperty("redemptionCapacityRaw");
    expect(result.metadata).not.toHaveProperty("sfrxusdCrosschainWithdrawableRaw");
    const reserveSnapshot = {
      stablecoinId: "sfrxusd-frax",
      fetchedAt: NOW - 30,
      source: "erc4626-single-asset",
      metadata: result.metadata!,
      warningCount: result.warnings?.length ?? 0,
      warnings: result.warnings ?? [],
      sourceModel: "single-bucket" as const,
      evidenceClass: "independent" as const,
      syncStatus: "ok" as const,
    };
    const liveMetadata = readRedemptionBackstopLiveMetadata(
      "sfrxusd-frax",
      reserveSnapshot,
      NOW,
    );
    // The original diagnostic packet survives, but absent executable capacity
    // cannot authorize a specialized route observation.
    expect(liveMetadata.v9SfrxusdCrosschainRouteState).toBeNull();
    expect(
      readRedemptionBackstopLiveMetadata(
        "sfrxusd-frax",
        {
          ...reserveSnapshot,
          warnings: [
            {
              code: "route-degraded",
              message: "Route degraded",
              severity: "warning",
              effect: "degraded",
            },
          ],
          warningCount: 1,
        },
        NOW,
      ).v9SfrxusdCrosschainRouteState,
    ).toBeNull();
    const config = getRedemptionBackstopConfig("sfrxusd-frax");
    expect(config?.capacityModel).toEqual({ kind: "reserve-sync-metadata", basis: "live-direct-telemetry" });
    const entry = await buildRedemptionBackstopEntry(
      {} as D1Database,
      "sfrxusd-frax",
      config!,
      10_000_000,
      null,
      NOW,
      { reserveSnapshotMetadata: reserveSnapshot },
    );
    for (const observation of entry.capacityProfile?.exitRouteObservations ?? []) {
      expect(observation).toMatchObject({
        scoreEligible: false,
        executableUsd: 0,
        settlementBoundUnproven: true,
        capacityEvidenceTier: "heuristic",
      });
    }
    expect(entry).toMatchObject({
      resolutionState: "missing-capacity",
      score: null,
      immediateCapacityUsd: null,
      immediateCapacityRatio: null,
      sourceTimestamp: originalSourceTime,
      capacityProfile: {
        immediateUsd: null,
        scoringUsd: null,
        settlementBoundUnproven: true,
        scoringHorizon: "unknown",
      },
    });
    const labels = vi
      .mocked(readClient.multicall)
      .mock.calls.flatMap((call) => call[1].map((item) => item.label));
    expect(labels).not.toContain("remote-num-dvns");
  });

  it("rejects a retained zero oracle denominator without throwing in schema, parser or builder", async () => {
    const attempt = await observe(client());
    if (attempt.status !== "accepted") throw new Error("expected accepted packet");
    expect(SfrxusdCrosschainV9RouteStateSchema.safeParse(attempt.state).success).toBe(true);
    expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toEqual(attempt.state);

    attempt.state.vaultOracle.answerE18 = "0";
    const parsed = SfrxusdCrosschainV9RouteStateSchema.safeParse(attempt.state);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("expected rejected packet");
    expect(parsed.error.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ["vaultOracle", "answerE18"] }),
    ]));
    expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toBeNull();
    expect(buildSfrxusdCrosschainV9ExitRouteObservation({
      state: attempt.state,
      modeledExitSizeUsd: 1_000_000,
      routeStatus: "open",
      resolutionState: "resolved",
      now: NOW,
    })).toBeNull();
  });

  it.each<[string, (state: SfrxusdCrosschainV9RouteState) => void]>([
    ["headroom", (s) => { s.bridgeGuards.ethereumAssets.signedHeadroom = "1"; }],
    ["output", (s) => { s.capacity.bridgedOutputFrxUsdRaw = "1"; }],
    ["peer", (s) => { s.bridgeGuards.ethereumShares.peer = words(0); }],
    ["usage", (s) => { s.bridgeGuards.fraxtalAssets.outbound.usage = "1.5"; }],
    ["flag", (s) => { s.bridgeGuards.fraxtalShares.allowNegativeSupply = false; }],
    ["capacity.cappedPreviewOutputFrxUsdRaw", (state) => { state.capacity.cappedPreviewOutputFrxUsdRaw = "1.5"; }],
    ["protocolCostCurve[0].totalUserNativeFeeRaw", (state) => { state.protocolCostCurve[0]!.totalUserNativeFeeRaw = "1e18"; }],
    ["ethUsdOracle.answeredInRound", (state) => { state.ethUsdOracle.answeredInRound = "1.5"; }],
    ["vaultOracle.answerE18", (state) => { state.vaultOracle.answerE18 = "1.5"; }],
    ["mintRedeemerFeeRaw", (state) => { state.mintRedeemerFeeRaw = "1.5"; }],
    ["fraxtalHopNativeBalanceRaw", (state) => { state.fraxtalHopNativeBalanceRaw = "1.5"; }],
  ])(
    "rejects a stored raw amount that fails its integer grammar without throwing: %s",
    async (_field, corrupt) => {
      const attempt = await observe(client());
      if (attempt.status !== "accepted") throw new Error("expected accepted packet");
      corrupt(attempt.state);

      expect(SfrxusdCrosschainV9RouteStateSchema.safeParse(attempt.state).success).toBe(false);
      expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toBeNull();
      expect(buildSfrxusdCrosschainV9ExitRouteObservation({
        state: attempt.state,
        modeledExitSizeUsd: 1_000_000,
        routeStatus: "open",
        resolutionState: "resolved",
        now: NOW,
      })).toBeNull();
    },
  );

  it("keeps a retained packet's valid capacity metadata when one stored raw amount is malformed", async () => {
    const attempt = await observe(client());
    if (attempt.status !== "accepted") throw new Error("expected accepted packet");
    attempt.state.capacity.cappedPreviewOutputFrxUsdRaw = "1.5";
    const metadata = readRedemptionBackstopLiveMetadata(
      "sfrxusd-frax",
      liveSnapshot("sfrxusd-frax", {
        freshnessMode: "verified",
        sourceTimestamp: NOW - 60,
        redemption: {
          capacityUsd: attempt.state.capacity.capacityUsd,
          capacityKind: "documented-bound",
          freshnessKind: "same-run-onchain",
          routeStatus: "open",
          routeStatusSource: "onchain",
          feeBps: 10,
          v9RouteAttempt: attempt,
        },
      }, { fetchedAt: NOW - 60, source: "erc4626-single-asset" }),
      NOW,
    );

    // Only the optional specialized route is dropped; the same snapshot's
    // independently valid nested capacity evidence survives.
    expect(metadata.v9SfrxusdCrosschainRouteState).toBeNull();
    expect(metadata.canUseCapacity).toBe(true);
    expect(metadata.immediateRedeemableUsd).toBe(attempt.state.capacity.capacityUsd);
  });

  it("keeps zero redemption fees and zero native inventory valid when return quotes are zero", async () => {
    const attempt = await observe(client({ state: { feeRaw: 0n } }));
    if (attempt.status !== "accepted") throw new Error("expected accepted packet");
    expect(attempt.state.mintRedeemerFeeRaw).toBe("0");
    expect(attempt.state.mintRedeemerFeeBps).toBe(0);
    attempt.state.fraxtalHopNativeBalanceRaw = "0";
    attempt.state.capacity.cappedReturnNativeFeeRaw = "0";
    for (const point of attempt.state.protocolCostCurve) {
      point.fraxtalToEthereumNativeFeeRaw = "0";
    }
    expect(SfrxusdCrosschainV9RouteStateSchema.safeParse(attempt.state).success).toBe(true);
    expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toEqual(attempt.state);
  });

  it.each(Object.keys(proxyImplementations))(
    "fails closed when proxy implementation %s drifts",
    async (proxyAddress) => {
      expect(
        await observe(client({ implementationDriftAddress: proxyAddress })),
      ).toMatchObject({
        status: "rejected",
        rejectionCode: "implementation-drift",
      });
    },
  );

  it.each([
    ["bridge-version-drift", { state: { guards: { "version()": encodeAbiParameters([{ type: "string" }], ["1.2.1"]) } } }],
    ["bridge-peer-mismatch", { state: { guards: { "peers(uint32)": words(0) } } }],
    ["bridge-state-invalid", { state: { guards: { "inboundRateLimitAvailable(uint32)": words(0) } } }],
    ["bridge-flag-unavailable", { state: { flags: null } }],
    ["bridge-flag-invalid", { state: { flags: words(2) } }],
    ["bridge-dust", { state: { mdwr: [0n, 0n, INVENTORY, 1n] } }],
    ["bridge-default-drift", { state: { guards: { "rateLimitConfig(uint32)": words(0, 1, 0, 1, 0, 5, 0) } } }],
    ["bridge-overflow", { state: { guards: { "totalTransferFromSum()": words(MAX) } } }],
    ["bridge-limit-insufficient", { state: { guards: {
      "rateLimitConfig(uint32)": words(1, 1, 0, 1, 0, 1, 0), "outboundRateLimitAvailable(uint32)": words(1),
    } } }],
    ["identity-mismatch", { state: { remoteEid: 30_102 } }],
    ["route-paused", { state: { remotePaused: true } }],
    [
      "token-identity-invalid",
      { state: { ethereumSfrxAsset: ZERO_ADDRESS } },
    ],
    [
      "token-decimals-invalid",
      { state: { ethereumSfrxDecimals: 17 } },
    ],
    [
      "oracle-invalid",
      { state: { vaultUpdatedAt: BigInt(NOW + 1) } },
    ],
    [
      "fee-out-of-bounds",
      { state: { feeRaw: 2_000_000_000_000_000n } },
    ],
    [
      "capacity-invalid",
      { state: { underlyingBalance: INVENTORY - 1n } },
    ],
    ["quote-invalid", { state: { quoteLzTokenFee: 1n } }],
    [
      "native-funding-insufficient",
      { state: { hopNativeBalance: RETURN_NATIVE_FEE - 1n } },
    ],
  ] as const)("rejects %s semantic drift", async (rejectionCode, args) => {
    expect(await observe(client(args))).toMatchObject({
      status: "rejected",
      rejectionCode,
    });
  });

  it.each([
    [
      "code-drift",
      { codeDriftAddress: params.expectedFraxtalHopAddress },
    ],
    ["state-unavailable", { stateUnavailable: true }],
    ["block-time-out-of-range", { staleBlock: true }],
    ["block-skew-out-of-range", { blockSkew: true }],
  ] as const)("fails closed on %s", async (rejectionCode, args) => {
    expect(await observe(client(args))).toMatchObject({
      status: "rejected",
      rejectionCode,
    });
  });

  it.each([
    ["remote-paused", "state-unavailable"],
    ["remote-frx-oft", "identity-mismatch"],
    ["frx-oft-token", "token-identity-invalid"],
    ["eth-usd-round", "state-unavailable"],
    ["vault-oracle-round", "state-unavailable"],
    ["ethereum-supply-assets", "capacity-invalid"],
    ["preview:4", "capacity-invalid"],
    ["ethereumShares:config", "bridge-state-invalid"],
    ["ethereum-quote:0", "quote-invalid"],
    ["fraxtal-return-quote:0", "quote-invalid"],
  ] as const)("retains %s rejection semantics for malformed, missing and reverted reads", async (label, rejectionCode) => {
    for (const kind of ["malformed", "missing", "reverted"] as const) {
      expect(await observe(client({ resultFault: { label, kind } }))).toMatchObject({
        status: "rejected", rejectionCode,
      });
    }
  });

  it("rounds each OFT amount down and rejects dust or uint64 overflow", () => {
    const limit = ((1n << 64n) - 1n) * CONVERSION_RATE;
    expect(removeOftDust(limit + 1n)).toBe(limit);
    expect(oftAmountRejection(limit)).toBeNull();
    expect(oftAmountRejection(limit + CONVERSION_RATE)).toBe("bridge-overflow");
    expect(oftAmountRejection(CONVERSION_RATE - 1n)).toBe("bridge-dust");
  });

  it("checks exact inbound headroom and rejects a one-unit shortfall", async () => {
    const guard = (amount: bigint) => client({ state: { flags: words(0), guards: {
      "totalTransfersAndInitialTotalSupply(uint32)": words(1, 0, amount + 1n),
    } } });
    const bound = previewRedeem(MAX_REDEEM_SHARES);
    expect((await observe(guard(bound))).status).toBe("accepted");
    expect(await observe(guard(bound - 1n))).toMatchObject({ rejectionCode: "bridge-supply-insufficient" });
  });

  it("recomputes both limits and signed tracking when reading a retained packet", async () => {
    const attempt = await observe(client());
    if (attempt.status !== "accepted") throw new Error("missing packet");
    const g = attempt.state.bridgeGuards.ethereumAssets;
    expect(g.signedHeadroom).toBe("-1");
    const amount = previewRedeem(MAX_REDEEM_SHARES);
    g.overrideDefault = true;
    g.inbound = { enabled: true, window: 60, usage: "0", limit: String(amount), available: String(amount) };
    expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toBeTruthy();
    for (const available of [amount - 1n, 0n]) {
      g.inbound.usage = String(amount - available);
      g.inbound.available = String(available);
      expect(parseAcceptedSfrxusdCrosschainV9RouteState(attempt)).toBeNull();
    }
  });

  it("withholds capacity after implementation drift", async () => {
    const attempt = await observe(client({ implementationDriftAddress: params.expectedFrxUsdLockboxAddress }));
    expect(attempt).toMatchObject({ status: "rejected", rejectionCode: "implementation-drift" });
    const { metadata } = await runProducerWithAttempt(attempt);
    expect(metadata?.redemption).toMatchObject({ routeStatus: "unknown", v9RouteAttempt: attempt });
    expect(metadata?.redemption).not.toHaveProperty("capacityUsd");
    expect(metadata).not.toHaveProperty("redemptionCapacityRaw");
  });

  it("preserves a rejected onchain pause without laundering idle into measured zero or open capacity", async () => {
    const attempt = await observe(client({ state: { remotePaused: true } }));
    expect(attempt).toMatchObject({ status: "rejected", rejectionCode: "route-paused" });
    const result = await runProducerWithAttempt(attempt);
    expect(result.metadata?.redemption).toMatchObject({
      routeStatus: "paused",
      routeStatusSource: "onchain",
      v9RouteAttempt: attempt,
    });
    expect(result.metadata?.redemption).not.toHaveProperty("capacityUsd");
    expect(result.metadata?.redemption).not.toHaveProperty("settlementBoundUnproven");
    expect(result.metadata).not.toHaveProperty("redemptionCapacityRaw");
  });

});

// Independent ABI identities retained from the pre-collapse call tables.
function fixtureCalls(rows: Array<[string, string, Parameters<typeof encodeFunctionData>[0]]>): EvmMulticall3Call[] {
  return rows.map(([label, target, request]) => ({
    label, target, callData: encodeFunctionData(request), allowFailure: false,
  }));
}

function legacyEthereumBaseCalls(params: Params, sfrxUsdProxyAddress: string): EvmMulticall3Call[] {
  return fixtureCalls([
    ["remote-paused", params.remoteHopAddress, { abi: ABI, functionName: "paused" }],
    ["remote-fraxtal-hop", params.remoteHopAddress, { abi: ABI, functionName: "fraxtalHop" }],
    ["remote-eid", params.remoteHopAddress, { abi: ABI, functionName: "EID" }],
    ["remote-frx-oft", params.remoteHopAddress, { abi: ABI, functionName: "frxUsdOft" }],
    ["remote-sfrx-oft", params.remoteHopAddress, { abi: ABI, functionName: "sfrxUsdOft" }],
    ["remote-service-fee", params.remoteHopAddress, { abi: ABI, functionName: "quoteHop" }],
    ["frx-oft-token", params.expectedEthereumFrxUsdOftAddress, { abi: ABI, functionName: "token" }],
    ["frx-oft-conversion-rate", params.expectedEthereumFrxUsdOftAddress, { abi: ABI, functionName: "decimalConversionRate" }],
    ["sfrx-oft-token", params.expectedEthereumSfrxUsdOftAddress, { abi: ABI, functionName: "token" }],
    ["sfrx-oft-conversion-rate", params.expectedEthereumSfrxUsdOftAddress, { abi: ABI, functionName: "decimalConversionRate" }],
    ["ethereum-frx-decimals", params.expectedEthereumFrxUsdAddress, { abi: ABI, functionName: "decimals" }],
    ["ethereum-sfrx-decimals", sfrxUsdProxyAddress, { abi: ABI, functionName: "decimals" }],
    ["ethereum-sfrx-asset", sfrxUsdProxyAddress, { abi: ABI, functionName: "asset" }],
    ["ethereum-sfrx-total-supply", sfrxUsdProxyAddress, { abi: ABI, functionName: "totalSupply" }],
    ["eth-usd-aggregator", params.expectedEthUsdFeedAddress, { abi: ABI, functionName: "aggregator" }],
    ["eth-usd-decimals", params.expectedEthUsdFeedAddress, { abi: ABI, functionName: "decimals" }],
    ["eth-usd-round", params.expectedEthUsdFeedAddress, { abi: ABI, functionName: "latestRoundData" }],
  ]);
}

function legacyFraxtalBaseCalls(params: Params): EvmMulticall3Call[] {
  return fixtureCalls([
    ["fraxtal-hop-paused", params.expectedFraxtalHopAddress, { abi: ABI, functionName: "paused" }],
    ["fraxtal-hop-redeemer", params.expectedFraxtalHopAddress, { abi: ABI, functionName: "fraxtalERC4626MintRedeemer" }],
    ["fraxtal-hop-frx-lockbox", params.expectedFraxtalHopAddress, { abi: ABI, functionName: "frxUsdLockbox" }],
    ["fraxtal-hop-sfrx-lockbox", params.expectedFraxtalHopAddress, { abi: ABI, functionName: "sfrxUsdLockbox" }],
    ["fraxtal-hop-remote", params.expectedFraxtalHopAddress, { abi: ABI, functionName: "remoteHop", args: [params.expectedEthereumEid] }],
    ["fraxtal-hop-native-balance", MULTICALL3_ADDRESS, { abi: ABI, functionName: "getEthBalance", args: [params.expectedFraxtalHopAddress as Hex] }],
    ["fraxtal-frx-lockbox-token", params.expectedFrxUsdLockboxAddress, { abi: ABI, functionName: "token" }],
    ["fraxtal-frx-lockbox-conversion-rate", params.expectedFrxUsdLockboxAddress, { abi: ABI, functionName: "decimalConversionRate" }],
    ["fraxtal-sfrx-lockbox-token", params.expectedSfrxUsdLockboxAddress, { abi: ABI, functionName: "token" }],
    ["fraxtal-sfrx-lockbox-conversion-rate", params.expectedSfrxUsdLockboxAddress, { abi: ABI, functionName: "decimalConversionRate" }],
    ["fraxtal-frx-decimals", params.expectedFraxtalFrxUsdAddress, { abi: ABI, functionName: "decimals" }],
    ["fraxtal-sfrx-decimals", params.expectedFraxtalSfrxUsdAddress, { abi: ABI, functionName: "decimals" }],
    ["redeemer-underlying", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "underlyingTkn" }],
    ["redeemer-vault", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "vaultTkn" }],
    ["redeemer-underlying-oracle", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "priceFeedUnderlying" }],
    ["redeemer-vault-oracle", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "priceFeedVault" }],
    ["redeemer-fee", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "fee" }],
    ["redeemer-oracle-tolerance", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "oracleTimeTolerance" }],
    ["redeemer-stored-price", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "getVaultTknPriceStoredE18" }],
    ["redeemer-latest-vault-price", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "getLatestVaultTknPriceE18" }],
    ["redeemer-latest-underlying-price", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "getLatestUnderlyingPriceE18" }],
    ["redeemer-last-oracle-read", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "lastVaultTknOracleRead" }],
    ["redeemer-total-assets", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "totalAssets" }],
    ["redeemer-mdwr", params.mintRedeemerProxyAddress, { abi: ABI, functionName: "mdwrComboView" }],
    ["redeemer-underlying-balance", params.expectedFraxtalFrxUsdAddress, { abi: ABI, functionName: "balanceOf", args: [params.mintRedeemerProxyAddress as Hex] }],
    ["vault-oracle-decimals", params.expectedVaultOracleAddress, { abi: ABI, functionName: "decimals" }],
    ["vault-oracle-round", params.expectedVaultOracleAddress, { abi: ABI, functionName: "latestRoundData" }],
  ]);
}

function legacyQuoteCalls(shares: bigint[], fee: bigint) {
  const recipient = asBytes32(SFRXUSD);
  return {
    ethereum: fixtureCalls(shares.map((amount, i) => [
      `ethereum-quote:${i}`, params.remoteHopAddress, { abi: ABI, functionName: "quote",
        args: [params.expectedEthereumSfrxUsdOftAddress as Hex, recipient, amount] },
    ])),
    fraxtal: shares.flatMap((amount, i) => fixtureCalls([
      [`preview:${i}`, params.mintRedeemerProxyAddress, { abi: ABI, functionName: "previewRedeem", args: [amount] }],
      [`fraxtal-return-quote:${i}`, params.expectedFraxtalHopAddress, { abi: ABI, functionName: "quote",
        args: [params.expectedFrxUsdLockboxAddress as Hex, params.expectedEthereumEid, recipient, previewRedeem(amount, fee)] }],
    ])),
  };
}
