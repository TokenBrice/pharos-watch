import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, OBSERVED_BLOCK_LAG_SEC } from "@shared/lib/live-reserve-freshness";
import { decodeStrictAddressWord, decodeStrictBoolWord } from "../../lib/evm-abi-codec";
import { fetchEvmStorageAtBlock } from "../../lib/evm-rpc";
import {
  DECIMALS_SELECTOR, PAUSED_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeAddressCallData, encodeBalanceOfCallData,
} from "../../lib/evm-selectors";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import { ERC4626_TOTAL_ASSETS_SELECTOR } from "./erc4626";
import {
  addressObservation, boolObservation, executeEvmObservationPlan, pinnedBlockPlan, uint256Observation,
} from "../../lib/reserve-observation/evm-observation-plan";
import { fetchOnchainMulticall3, requireOnchainInput, verifiedFreshnessMetadata } from "./helpers";
import { EIP1967_IMPLEMENTATION_SLOT } from "../../lib/reserve-observation/onchain-identity";
import { buildRedemptionSnapshotMetadata } from "./redemption";
import { compositionPctFromRaw } from "./slice-math";
import type { AdapterFn } from "./types";
import { reserveDegradedWarning, reserveInfoWarning } from "./warnings";

const KEY = "saturn-pyusdx";
const M = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
const ASSET_BALANCE = "0x06b3efd6"; // assetBalanceOf(address)
const ASSET_CAP = "0x98abb5ea"; // assetCap(address)
const ASSET_DECIMALS = "0xe366da2c"; // assetDecimals(address)

export const fetchSaturnPyusdxReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const { chain } = requireOnchainInput(config.inputs.primary, KEY);
  const params = parseLiveReserveAdapterParams(KEY, config.params);
  const { wrapperAddress: hub, underlyingToken: pyusdx, usdcToken: usdc, rpcUrl, fallbackRpcUrl } = params;
  if (coin.id !== "usdat-saturn" || chain !== "ethereum" || !coin.contracts?.some((c) =>
    c.chain === chain && c.address.toLowerCase() === hub && c.decimals === params.decimals)) {
    throw new Error(`${KEY}: unreviewed-deployment`);
  }
  const pin = await pinnedBlockPlan({ chain, signal, ctx, rpcUrl, fallbackRpcUrl, requireHash: true });
  const { number, timestamp, blockHash: stateBlockHash } = pin.observedBlock;
  const now = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  if (!stateBlockHash || !/^0x[0-9a-f]{64}$/i.test(stateBlockHash) || !Number.isSafeInteger(timestamp) ||
      timestamp <= 0 || timestamp > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC || now - timestamp > OBSERVED_BLOCK_LAG_SEC) {
    throw new Error(`${KEY}: invalid-block-pin block=${number} timestamp=${timestamp} now=${now}`);
  }
  const slot = await runAdapterIo(pin.ctx, `${KEY}:implementation`, () =>
    fetchEvmStorageAtBlock(chain, hub, EIP1967_IMPLEMENTATION_SLOT, number, {
      signal, stateBlockHash, chainRpcs: pin.ctx.chainRpcs, timeoutMs: 10_000,
      extraRpcUrls: [rpcUrl, fallbackRpcUrl].filter((url): url is string => !!url),
    }), { signal });
  const implementation = decodeStrictAddressWord(slot);
  if (implementation !== params.expectedImplementation) throw new Error(`${KEY}: implementation-mismatch`);

  const balance = encodeBalanceOfCallData(hub);
  const uint = <const L extends string>(label: L, contract: string, data: string) =>
    uint256Observation({ label, contract, data });
  const asset = <const L extends string>(label: L, selector: string, token: string) =>
    uint(label, hub, encodeAddressCallData(selector, token));
  const unavailable = (label: string): never => { throw new Error(`${KEY}: required-read-unavailable ${label}`); };
  const { values: v } = await executeEvmObservationPlan({
    adapterKey: KEY,
    fields: [
      addressObservation({ label: "pyusdx", contract: hub, data: "0xda6b76b8" }), // pyusdx()
      addressObservation({ label: "legacy", contract: hub, data: "0x3817cf52" }), // M_TOKEN()
      uint("supply", hub, TOTAL_SUPPLY_SELECTOR), uint("alternatives", hub, ERC4626_TOTAL_ASSETS_SELECTOR),
      uint("hubDecimals", hub, DECIMALS_SELECTOR), uint("pyusdxDecimals", pyusdx, DECIMALS_SELECTOR),
      uint("usdcDecimals", usdc, DECIMALS_SELECTOR), asset("registeredDecimals", ASSET_DECIMALS, usdc),
      uint("pyusdxHeld", pyusdx, balance), uint("usdcHeld", usdc, balance),
      asset("usdc", ASSET_BALANCE, usdc), asset("usdcCap", ASSET_CAP, usdc),
      asset("m", ASSET_BALANCE, M), asset("mCap", ASSET_CAP, M), uint("mHeld", M, balance),
      // A failed pause probe degrades only route evidence, including malformed ABI words.
      { ...boolObservation({ label: "paused", contract: hub, data: PAUSED_SELECTOR, optional: true }), decode: decodeStrictBoolWord },
    ],
    read: (calls) => fetchOnchainMulticall3({
      chain, calls, stateBlockHash, signal, ctx: pin.ctx, rpcUrl, fallbackRpcUrl, timeoutMs: 12_000,
    }),
    onFailure: unavailable,
    onDecodeError: (_error, label) => unavailable(label),
  });
  if (v.pyusdx !== pyusdx || v.legacy !== M) throw new Error(`${KEY}: token-mismatch`);
  if ([v.hubDecimals, v.pyusdxDecimals, v.usdcDecimals, v.registeredDecimals].some((d) => d !== BigInt(params.decimals))) {
    throw new Error(`${KEY}: decimals-mismatch`);
  }
  const fail = (reason: string): never => {
    throw new Error(`${KEY}: ${reason} supply=${v.supply} alternatives=${v.alternatives} pyusdx=${v.pyusdxHeld} usdc=${v.usdc} held=${v.usdcHeld} m=${v.m}`);
  };
  if (!v.supply) fail("zero-supply");
  if (v.m || v.mCap) fail("legacy-m-drift");
  if (v.usdcCap !== BigInt(params.usdcCapRaw) || v.usdc > v.usdcCap) fail("usdc-cap-drift");
  if (v.alternatives > v.supply || v.alternatives !== v.usdc) fail("unreconciled-alternatives");

  // MultiMint.totalAssets() excludes PYUSDx. Only the remaining liability
  // belongs to PYUSDx. Surplus in either leg cannot cover a shortfall in the other.
  const obligation = v.supply - v.alternatives;
  const admittedPyusdx = v.pyusdxHeld < obligation ? v.pyusdxHeld : obligation;
  const admittedUsdc = v.usdcHeld < v.usdc ? v.usdcHeld : v.usdc;
  const excessUsdc = v.usdcHeld - admittedUsdc;
  const backing = admittedPyusdx + admittedUsdc;
  const warnings = [];
  if (backing < v.supply) warnings.push(reserveDegradedWarning("reserve-undercollateralized",
    `Saturn USDat backing shortfall of ${v.supply - backing} raw units`));
  if (excessUsdc || v.mHeld) warnings.push(reserveInfoWarning("saturn-unallocated-balances",
    `Excluded unallocated balances of ${excessUsdc} raw USDC units and ${v.mHeld} raw M units`));
  const pauseReason = v.paused === true ? "Saturn USDat MultiMint paused() returned true on-chain"
    : "Could not verify Saturn USDat MultiMint paused() route status";
  if (v.paused !== false) warnings.push(reserveDegradedWarning(
    v.paused ? "route-paused" : "saturn-pyusdx-route-unverified", pauseReason,
  ));
  return {
    // A measured total loss still has to replace the last healthy packet, so it needs a row.
    slices: !backing ? [
      { name: "No admitted backing", sourceKey: "saturn-pyusdx:no-admitted-backing", pct: 100, risk: "very-high" as const },
    ] : [
      { ...params.slice, sourceKey: "saturn-pyusdx:pyusd", assetClass: "stablecoin" as const,
        pct: compositionPctFromRaw(admittedPyusdx, backing, KEY) },
      { ...params.usdcSlice, sourceKey: "saturn-pyusdx:usdc", assetClass: "stablecoin" as const,
        pct: compositionPctFromRaw(admittedUsdc, backing, KEY) },
    ].filter((slice) => slice.pct > 0),
    ...(warnings.length ? { warnings } : {}),
    metadata: {
      ...verifiedFreshnessMetadata(timestamp),
      observedBlock: pin.observedBlock,
      collateralizationRatio: compositionPctFromRaw(backing, v.supply, KEY) / 100,
      details: {
        proofKind: "saturn-multimint", maxBlockAgeSec: OBSERVED_BLOCK_LAG_SEC, decimals: params.decimals,
        wrapperAddress: hub, implementationAddress: implementation, pyusdxAddress: pyusdx, usdcAddress: usdc,
        totalSupplyRaw: v.supply.toString(), alternativeAssetsRaw: v.alternatives.toString(),
        usdcRecordedRaw: v.usdc.toString(), usdcHeldRaw: v.usdcHeld.toString(), usdcCapRaw: v.usdcCap.toString(),
        usdcAdmittedRaw: admittedUsdc.toString(), unallocatedUsdcRaw: excessUsdc.toString(),
        unallocatedMRaw: v.mHeld.toString(),
        pyusdxHeldRaw: v.pyusdxHeld.toString(), pyusdxObligationRaw: obligation.toString(),
        pyusdxAdmittedRaw: admittedPyusdx.toString(), unallocatedPyusdxRaw: (v.pyusdxHeld - admittedPyusdx).toString(),
        backingRaw: backing.toString(), deficitRaw: (v.supply - backing).toString(),
      },
      ...v.paused === true ? buildRedemptionSnapshotMetadata({
        routeStatus: "paused", routeStatusSource: "onchain", routeObserved: true, routeStatusReason: pauseReason,
      }) : v.paused == null ? buildRedemptionSnapshotMetadata({
        routeStatus: "unknown", routeStatusSource: "static-config", routeStatusReason: pauseReason,
      }) : {},
    },
  };
};
