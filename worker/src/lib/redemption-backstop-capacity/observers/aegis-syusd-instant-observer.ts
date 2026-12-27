import { parseAbi } from "viem/utils";
import { EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS } from "@shared/types/redemption";
import { boundedVaultCapacity, observerFields, type ProxyIdentity } from "./executable-redemption-observer-helpers";
import { fail, readStateWithPlan, type ExecutableRedemptionObserverDescriptor } from "./executable-redemption-read-client";

const COIN_ID = "syusd-aegis";
const VAULT = EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS["aegis-syusd-instant"].inputContract;
const YUSD = "0x4274cd7277c7bb0806bd5fe84b9adae466a8da0a";
/** Same runtime code as the reviewed exit execution model, read 2026-12-24 at block 26700302. */
const IDENTITIES: readonly ProxyIdentity[] = [{
  address: VAULT, codeHash: "0x1add83744891a190212182a46761ba1f14b3fbb1de86a30177bdea49be1d8812",
  implementationAddress: "0xb0c63bb1667b6e9215aee562af2957739b2676fe",
  implementationCodeHash: "0x1f30f47fe44b1fd10e2beb72e10b9667186fa3cd483431687bd04b7bc58c9187",
}];
const field = observerFields(parseAbi([
  "function asset() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function cooldownDuration() view returns (uint24)",
  "function INSTANT_UNSTAKING_FEE() view returns (uint16)",
  "function INSURANCE_FUND() view returns (address)",
  "function balanceOf(address account) view returns (uint256)",
]));

/**
 * While the cooldown is on, withdraw and redeem pay YUSD in one transaction and
 * send INSTANT_UNSTAKING_FEE to the insurance fund. An admin can set that fee up
 * to 100%. Without a cooldown they pay at once with no fee.
 */
export const observeAegisSyusdInstant: ExecutableRedemptionObserverDescriptor["observe"] = async (blockNumber, blockTimestamp, rpcOptions, client, ctx, signal) => {
  const { values: s } = await readStateWithPlan(COIN_ID, "syusd-instant-state", [
    field("asset", VAULT, "asset"),
    field("total-assets", VAULT, "totalAssets"),
    field("cooldown", VAULT, "cooldownDuration"),
    field("instant-fee", VAULT, "INSTANT_UNSTAKING_FEE"),
    field("insurance-fund", VAULT, "INSURANCE_FUND"),
    field("vault-yusd", YUSD, "balanceOf", [VAULT]),
  ], IDENTITIES, blockNumber, rpcOptions, client, ctx, signal);
  if ((s.asset as string).toLowerCase() !== YUSD) fail(COIN_ID, "asset identity drift");
  const totalAssets = s["total-assets"] as bigint;
  const cooldownSec = s.cooldown as number;
  const feeBps = cooldownSec > 0 ? s["instant-fee"] as number : 0;
  if (totalAssets <= 0n || feeBps > 10_000) fail(COIN_ID, "vault assets or fee out of range");
  // The instant path reverts without a fee recipient.
  const healthy = cooldownSec === 0 || BigInt(s["insurance-fund"] as string) !== 0n;
  const idleUnderlyingBalanceRaw = s["vault-yusd"] as bigint;
  const capacity = boundedVaultCapacity({
    available: idleUnderlyingBalanceRaw, totalAssets, paused: false, healthy, emptyState: "measured",
  });
  return {
    ...capacity,
    capacitySource: "aegis-syusd-vault-yusd",
    routeStatusReason: capacity.routeStatus === "open"
      ? "Any holder can redeem sYUSD for YUSD at once from the vault's YUSD balance"
      : "The sYUSD vault cannot pay an instant redemption",
    underlyingDecimals: 18,
    settlementDelaySec: 0,
    feeBps,
    holderEligibility: "any-holder",
    outputAssetKeys: ["yusd-aegis"],
    blockNumber,
    sourceTimestamp: blockTimestamp,
    vault: {
      chain: "ethereum", address: VAULT, assetAddress: YUSD,
      totalAssetsRaw: totalAssets, idleUnderlyingBalanceRaw,
    },
    sourceUrls: [`https://etherscan.io/address/${VAULT}#readProxyContract`],
    diagnostics: { outputAssetAddress: YUSD, cooldownExitSec: cooldownSec, instantFeeBps: s["instant-fee"] },
  };
};
