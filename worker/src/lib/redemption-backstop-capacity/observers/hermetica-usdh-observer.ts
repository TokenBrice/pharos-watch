import { mapWithConcurrency } from "../../concurrency";
import { runAdapterIo } from "../../reserve-observation/concurrency";
import { fail, type ExecutableRedemptionObserverDescriptor } from "./executable-redemption-read-client";

const COIN_ID = "usdh-hermetica";
const HERMETICA = "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG";
const USDCX = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx";
// Clarity-encoded principals used as call arguments.
const USDCX_ARG = "0x0616440caf0bbc800a33993ea85c2392aeb53696608b057573646378";
const RESERVE_ARG = "0x06162a554e032dff998a8882a98229fd214c54e2516f1672656465656d696e672d726573657276652d76312d32";
const REDEEM_V1_2_ARG = "0x06162a554e032dff998a8882a98229fd214c54e2516f116d696e74696e672d6175746f2d76312d32";
const REDEEM_V1_3_ARG = "0x06162a554e032dff998a8882a98229fd214c54e2516f116d696e74696e672d6175746f2d76312d33";
/** Wallets and the hBTC interface approved to redeem for USDCx on 2026-12-24. Each carries its own price adjustment. */
const REVIEWED_REDEEMER_ARGS = [
  "0x06167218e5f1066f78726b325de7d7c058691c521dc01b6865726d65746963612d696e746572666163652d686274632d7631",
  "0x05162098dc6a29275b13628da4206d797b9c7e013f5b",
  "0x0516b31a38485899fd5523a884c15f231f3db5a2643e",
  "0x051698ff5e8d6160489addc51cffafd999cecc11fa01",
] as const;
/** Rounds the STX network fee up: 1 bp of the smallest scored request (100,000 USD) is 10 USD. */
const GAS_ALLOWANCE_BPS = 1;
const TRUE = "0x03";
const FALSE = "0x04";
/** ERR_CONTRACTS_DISABLED, the only answer besides `(ok true)` that check-is-enabled gives. */
const PROTOCOL_DISABLED = `0x0801${1004n.toString(16).padStart(32, "0")}`;
/**
 * The whole `get-whitelist` tuple, its five fields in name order, each behind a length byte and its ASCII name:
 * block-delay uint, custody-address (optional principal), minter bool, price-slippage uint, redeemer bool.
 */
const WHITELIST_ENTRY = /^0x0c000000050b626c6f636b2d64656c617901[0-9a-f]{32}0f637573746f64792d61646472657373(?:09|0a05[0-9a-f]{42}|0a06[0-9a-f]{42}([0-9a-f]{2})([0-9a-f]+))066d696e7465720[34]0e70726963652d736c69707061676501([0-9a-f]{32})0872656465656d65720([34])$/;
const CONTRACT_NAME = /^[a-z][\w-]{0,127}$/i;

/** USDCx that approved wallets can take out of Hermetica's redemption reserve in one Stacks transaction. */
export const observeHermeticaUsdh: ExecutableRedemptionObserverDescriptor["observe"] = async (blockNumber, blockTimestamp, rpcOptions, client, ctx, signal) => {
  const pin = rpcOptions.stateBlockHash;
  if (!client.clarityCall || !pin) fail(COIN_ID, "Stacks read transport unavailable");
  const { clarityCall } = client;
  const calls: [contract: string, functionName: string, args: string[]][] = [
    [USDCX, "get-balance", [RESERVE_ARG]],
    [`${HERMETICA}.hq-v1`, "check-is-enabled", []],
    [`${HERMETICA}.minting-state-v1`, "get-redeem-enabled", []],
    [`${HERMETICA}.hq-v1`, "get-contract-active", [REDEEM_V1_2_ARG]],
    [`${HERMETICA}.hq-v1`, "get-contract-active", [REDEEM_V1_3_ARG]],
    [`${HERMETICA}.minting-auto-state-v1`, "check-is-supported-asset", [USDCX_ARG]],
    [`${HERMETICA}.minting-auto-state-v1`, "get-redeem-fee", []],
    ...REVIEWED_REDEEMER_ARGS.map((wallet): [string, string, string[]] =>
      [`${HERMETICA}.minting-auto-state-v1`, "get-whitelist", [wallet, USDCX_ARG]]),
  ];
  // One call at a time: the resolver running this observer has one of the lane's three declared connections.
  const [balance, hqEnabled, redeemEnabled, activeV12, activeV13, supported, redeemFee, ...redeemers] = await mapWithConcurrency(calls, 1, async ([contract, functionName, args]) => {
    const value = await runAdapterIo(ctx, `usdh-${functionName}`, () => clarityCall(contract, functionName, args, pin, rpcOptions), { signal });
    if (value != null) return value;
    const detail = client.lastFailureReason?.();
    return fail(COIN_ID, detail ? `${functionName} unavailable (${detail})` : `${functionName} unavailable`);
  });

  const uint = (value: string, prefix: string, label: string) => {
    const digits = value.startsWith(`0x${prefix}`) ? value.slice(2 + prefix.length) : "";
    return /^[0-9a-f]{32}$/.test(digits) ? BigInt(`0x${digits}`) : fail(COIN_ID, `malformed ${label}`);
  };
  const flag = (value: string, label: string) =>
    value === TRUE ? true : value === FALSE ? false : fail(COIN_ID, `malformed ${label}`);
  const capacityRaw = uint(balance!, "0701", "reserve balance");
  const redeemFeeBps = uint(redeemFee!, "01", "redeem fee");
  // A newer redeem contract would not be read here, so a retired pair is unknown, not closed.
  if (![flag(activeV12!, "contract state"), flag(activeV13!, "contract state")].includes(true)) fail(COIN_ID, "reviewed redeem contracts are inactive");
  const adjustments = redeemers.flatMap((value) => {
    const [, nameLength, name, adjustment, approved] = value.match(WHITELIST_ENTRY) ?? [];
    const custody = name?.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16)));
    if (!adjustment || (custody !== undefined && (parseInt(nameLength!, 16) * 2 !== name!.length || !CONTRACT_NAME.test(custody)))) return fail(COIN_ID, "malformed redeemer record");
    return approved === "3" ? [BigInt(`0x${adjustment}`)] : [];
  });
  if (adjustments.length === 0) fail(COIN_ID, "no reviewed redeemer is still approved");
  const adjustmentBps = adjustments.reduce((max, value) => (value > max ? value : max), 0n);
  if (redeemFeeBps > 10_000n || adjustmentBps > 10_000n) fail(COIN_ID, "redemption cost is out of range");
  // The contract takes its fee from the price adjustment, not from the redeemed amount.
  const feeBps = Number(adjustmentBps + (adjustmentBps * redeemFeeBps + 9_999n) / 10_000n);
  const hqOpen = hqEnabled === "0x0703";
  if (!hqOpen && hqEnabled !== PROTOCOL_DISABLED) fail(COIN_ID, "malformed protocol state");
  const enabled = [hqOpen, flag(redeemEnabled!, "redeem state"), flag(supported!, "asset state")].every(Boolean);

  return {
    capacityRaw: enabled ? capacityRaw : 0n,
    capacityState: enabled ? "measured" : "closed",
    capacityKind: "live-direct-bounded",
    capacitySource: "hermetica-redeeming-reserve-usdcx",
    freshnessKind: "same-run-onchain",
    routeStatusSource: "onchain",
    routeStatus: !enabled ? "paused" : capacityRaw > 0n ? "open" : "degraded",
    routeStatusReason: !enabled
      ? "Hermetica has switched off USDCx redemptions on Stacks"
      : capacityRaw > 0n
        ? "Approved wallets can redeem for the USDCx in Hermetica's redemption reserve"
        : "Hermetica's redemption reserve holds no USDCx",
    underlyingDecimals: 6,
    settlementDelaySec: 0,
    feeBps: Math.min(feeBps, 10_000),
    allInFeeBps: Math.min(feeBps + GAS_ALLOWANCE_BPS, 10_000),
    holderEligibility: "whitelisted-primary",
    outputAssetKeys: ["usdc-circle"],
    blockNumber,
    sourceTimestamp: blockTimestamp,
    sourceUrls: [
      "https://docs.hermetica.fi/usdh/how-it-works/mint",
      ...["redeeming-reserve-v1-2", "minting-auto-v1-2", "minting-auto-v1-3", "minting-auto-state-v1"].map((name) =>
        `https://api.hiro.so/v2/contracts/source/${HERMETICA}/${name}`),
    ],
    diagnostics: {
      outputAssetAddress: USDCX, reserve: `${HERMETICA}.redeeming-reserve-v1-2`,
      reserveUsdcxRaw: capacityRaw.toString(), redeemFeeBps: Number(redeemFeeBps), maxWalletAdjustmentBps: Number(adjustmentBps),
      approvedReviewedRedeemers: adjustments.length,
    },
  };
};
