import { URL } from "node:url";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { describe, expect, it, vi, afterEach } from "vitest";
import { encodeFunctionData, encodeFunctionResult, keccak256, toBytes, toHex, type EncodeFunctionResultParameters } from "viem/utils";
import type { Abi } from "abitype";
import type {
  EvmMulticall3Call,
  EvmMulticall3Result,
  EvmRpcOptions,
} from "../../../lib/evm-rpc";
import { buildChainRpcs } from "../../../lib/chain-registry";
import {
  getStableObservationBlockNumber,
  observeExecutableRedemptionRoute,
  EXECUTABLE_REDEMPTION_OBSERVERS,
} from "../../../lib/redemption-backstop-capacity/observers/executable-redemption-observers";
import {
  type ExecutableRedemptionReadClient,
  readStateWithPlan,
  type ExecutableRedemptionObserverDescriptor,
} from "../../../lib/redemption-backstop-capacity/observers/executable-redemption-read-client";
import {
  buildExecutableRedemptionCapacityTelemetry, projectErc4626RedemptionMetadata, projectErc4626RedemptionTelemetry,
} from "../erc4626-redemption-capacity";
import { EIP1967_IMPLEMENTATION_SLOT } from "../../../lib/reserve-observation/onchain-identity";
import { EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/redemption-backstop-capacity";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { erc20Abi, erc4626Abi } from "../../../lib/redemption-backstop-capacity/observers/executable-redemption-abis";
import { DSTAKE_ROUTER_ABI, DSTAKE_TOKEN_ABI, STATIC_ATOKEN_ABI } from "../../../lib/redemption-backstop-capacity/observers/dtrinity-dusd-observer";
import { EARN_PROTOCOL_CONFIG_ABI, EARN_VALIDATOR_ABI, EARN_VAULT_ABI } from "../../../lib/redemption-backstop-capacity/observers/ember-eearn-observer";
import { NOON_SUSN_VAULT_ABI, NOON_SUSN_WITHDRAWAL_HANDLER_ABI } from "../../../lib/redemption-backstop-capacity/observers/noon-susn-observer";
import lidoPin from "./fixtures/lido-earnusd-pinned-state.json";
import { EvmCodeIdentityError } from "../../../lib/evm-code-identity-error";
import { uint256Observation } from "../../../lib/reserve-observation/evm-observation-plan";
import type { AdapterContext } from "../types";
import { expectRecentPinRouting } from "../../../test-helpers/recent-pin-routing";
import { observeMonetrixRedeemRequest } from "../../../lib/redemption-backstop-capacity/observers/monetrix-funded-queue-observer";
import { observeSaturnV2Queue } from "../../../lib/redemption-backstop-capacity/observers/saturn-v2-queue-observer";
import { observeApyusdUnlockReceipt } from "../../../lib/redemption-backstop-capacity/observers/apyusd-unlock-receipt-observer";
import monetrix from "./fixtures/monetrix-observer-pinned.json";
import saturn from "./fixtures/saturn-observer-pinned.json";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import { buildRedemptionBackstopEntry } from "../../../lib/redemption-backstop/sources";
import { resolveExecutableObserverCapacity } from "../../../lib/redemption-backstop-capacity/executable-observer";

const forest = readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-live-2026-12-16.json.gz", import.meta.url));
const forestOldPins = [
  readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-live-2026-10-19.json.gz", import.meta.url)),
  readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-pinned.json.gz", import.meta.url)),
];
const apyusd = readGzipJsonFixture<Fixture>(new URL("./fixtures/apyusd-observer-pinned.json.gz", import.meta.url));

function encodedResult<const A extends Abi, F extends NonNullable<EncodeFunctionResultParameters<A>["functionName"]>>(abi: A, functionName: F, result: EncodeFunctionResultParameters<A, F>["result"]) {
  return encodeFunctionResult<A, F>({ abi, functionName, result } as EncodeFunctionResultParameters<A, F>);
}

type Hex = `0x${string}`;

const NOW = 1_790_000_000;
const BLOCK = 25_800_000;
const EARN_VAULT = "0x9be9294722f8aad37b11a9792be2c782182cafa2";
const EARN_VALIDATOR = "0x4c735b0989f1a7464991bcca9f0e8c661ba54465";
const EARN_PROTOCOL_CONFIG = "0x1dc4836e5a0a95105bee1899e3b6bbb1714480fb";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DSTAKE_TOKEN = "0x7cb20517776636ed76b68edb3d99dcce356abf02";
const DSTAKE_ROUTER = "0x6d4a26fe926e88fee41a9fddeda3b50bf98f1ddb";
const COLLATERAL_VAULT = "0x4acbcfa29fb085097c5f31783403ef7a7930f6fe";
const IDLE_STRATEGY = "0x78a4dad0ac32c80da6ef60a366b1c035145380bc";
const DLEND_STRATEGY = "0x576dd487bacfa6e7afd1e3ea03da0763f732d4c9";
const GOVERNANCE_MODULE = "0x2fd26c2cbfe0674776a1ff00daa8cffefcc0c88c";
const REBALANCE_MODULE = "0xd15ccbe652c0c29b1d544a26f902f21dfc5b4f05";
const DLEND_ADAPTER = "0x1a5bb485c58a86c193b823d0ea031b68813e100f";
const DUSD = "0x07fff99e1664d9b116fbc158c0e99785f81ca236";
const DLEND_POOL = "0x6598dad18bda89a0e58a1f427c8cebc0de90f153";
const DLEND_ATOKEN = "0x5cc741931d01cb1adde193222dfb1ad75930fd60";
const NOON_SUSN_VAULT = "0xe24a3dc889621612422a64e6388927901608b91d";
const NOON_SUSN_VAULT_IMPL = "0xef2ea4250b7ce4d0aa9ca70607ecef278c6eab15";
const NOON_WITHDRAWAL_HANDLER = "0x0dabc0d9b270c9b0c4c77aaceaa712b56d0f9178";
// Derived, not transcribed: a hand-copied slot once dropped a nibble and the
// fixture echoed it, so production read an empty slot while tests passed.
const NOON_HANDLER_SLOT = toHex(BigInt(keccak256(toBytes("StakingVault.storage.location"))) + 1n, { size: 32 });
const USN_NOON = "0xda67b4284609d2d48e5d10cfac411572727dc1ed";

const CODE_HASH_BY_ADDRESS: Record<string, string> = {
  [EARN_VAULT]: "0x864cc9ad53b338b82da1f7cab85ab0b3d5c8861acb422b6fec63cf36234f36a6",
  "0xd0ac2cd802604702df874bc45aee88e8884b896d":
    "0x740c8ffb95fd1cbfbaeae31d19808a5ae9a0000e4b696954a8b7b2a5b1b77eb8",
  [EARN_VALIDATOR]: "0x864cc9ad53b338b82da1f7cab85ab0b3d5c8861acb422b6fec63cf36234f36a6",
  "0x5ad0f3f05181fff16ecb9c57d0128908edf6a501":
    "0xf0a9c4d15b616bebb64bbc17cc63f136fcd992fe5463948390d95799eb885037",
  [EARN_PROTOCOL_CONFIG]: "0x864cc9ad53b338b82da1f7cab85ab0b3d5c8861acb422b6fec63cf36234f36a6",
  "0xf65f23f12810b934e7d561c51ebf959b89c73d70":
    "0xcbafb5b3b5d63b031422fe385a4b3e405d82b52741c70555f1eebb559cac66aa",
  [DSTAKE_TOKEN]: "0xe5e3693157141608a301682c8c228c0277eac7efc0b98b57f874ca49752b5fd8",
  "0x9c278036c3c4529472751502dfc71bb1f0a3bfd4":
    "0xf3d6aec9f278be5b2140dcca59bfd109bd57bdf4d928e11d2a7b3863bb1b796d",
  [DSTAKE_ROUTER]: "0xa4167490ee7ee175f6c257a2fad355a67d4061afebc6d65c381a9236e1480f4b",
  [COLLATERAL_VAULT]: "0x9bef4196d31f6ccf89b74f147be85e8a24c19085d59776a48301d3cb06e1def9",
  [GOVERNANCE_MODULE]: "0x1434e0df9c945565f750495d8981cc0771cd5a00786bc3373d18bc965c9945a9",
  [REBALANCE_MODULE]: "0x747c8358f0f87437ec23361620e04745b8d7e103a18a09d0a69dec933820407b",
  [DLEND_STRATEGY]: "0xe448349ec1a422118e4244e737f124d1f5e65ccf696a8eecfe48fc8008e082e2",
  [DLEND_ADAPTER]: "0x958bacf03625c8460aa5b3f30ba4fb4610b47a6c8580e257c2e108c53a1787c4",
  [NOON_SUSN_VAULT]: "0xb108840d91ea6f26d83fc692d0ac870fe1e895debcd9e67c1d7d4317296a88e6",
  [NOON_SUSN_VAULT_IMPL]: "0x643389431d29e62e04a7bc4c324f7b1af4561453d3758f46f456b7f39cb63440",
  [NOON_WITHDRAWAL_HANDLER]: "0x48f64f2a52f543354cd46deeb67405df9544289012d18bd9b48920d44d0a4c13",
};

const IMPLEMENTATION_BY_PROXY: Record<string, string> = {
  [EARN_VAULT]: "0xd0ac2cd802604702df874bc45aee88e8884b896d",
  [EARN_VALIDATOR]: "0x5ad0f3f05181fff16ecb9c57d0128908edf6a501",
  [EARN_PROTOCOL_CONFIG]: "0xf65f23f12810b934e7d561c51ebf959b89c73d70",
  [DSTAKE_TOKEN]: "0x9c278036c3c4529472751502dfc71bb1f0a3bfd4",
  [NOON_SUSN_VAULT]: NOON_SUSN_VAULT_IMPL,
};

function storageWord(address: string): Hex {
  return `0x${address.slice(2).padStart(64, "0")}`;
}

function request(contract: string, abi: Abi, functionName: string, args: readonly unknown[] = []) {
  return { contract, data: encodeFunctionData({ abi, functionName, args }) };
}

const EXPECTED_REQUESTS = {
  "earn-asset": request(EARN_VAULT, erc4626Abi, "asset"),
  "earn-total-assets": request(EARN_VAULT, erc4626Abi, "totalAssets"),
  "earn-validator": request(EARN_VAULT, EARN_VAULT_ABI, "vaultValidator"),
  "earn-protocol-config": request(EARN_VAULT, EARN_VAULT_ABI, "protocolConfig"),
  "earn-pause-status": request(EARN_VAULT, EARN_VAULT_ABI, "pauseStatus"),
  "earn-pending-withdrawals": request(EARN_VAULT, EARN_VAULT_ABI, "getPendingWithdrawalsLength"),
  "earn-min-withdrawable-shares": request(EARN_VAULT, EARN_VAULT_ABI, "minWithdrawableShares"),
  "earn-withdrawal-fee": request(EARN_VALIDATOR, EARN_VALIDATOR_ABI, "withdrawalFee", [EARN_VAULT]),
  "earn-deposit-allow-list-count": request(EARN_VALIDATOR, EARN_VALIDATOR_ABI, "depositAllowListCount", [EARN_VAULT]),
  "earn-withdraw-allow-list-count": request(EARN_VALIDATOR, EARN_VALIDATOR_ABI, "withdrawAllowListCount", [EARN_VAULT]),
  "earn-protocol-paused": request(EARN_PROTOCOL_CONFIG, EARN_PROTOCOL_CONFIG_ABI, "getProtocolPauseStatus"),
  "earn-idle-usdc": request(USDC, erc20Abi, "balanceOf", [EARN_VAULT]),
  "earn-asset-decimals": request(USDC, erc20Abi, "decimals"),
  "dstake-asset": request(DSTAKE_TOKEN, erc4626Abi, "asset"),
  "dstake-total-assets": request(DSTAKE_TOKEN, erc4626Abi, "totalAssets"),
  "dstake-router": request(DSTAKE_TOKEN, DSTAKE_TOKEN_ABI, "router"),
  "dstake-collateral-vault": request(DSTAKE_TOKEN, DSTAKE_TOKEN_ABI, "collateralVault"),
  "collateral-vault-router": request(COLLATERAL_VAULT, DSTAKE_TOKEN_ABI, "router"),
  "router-governance-module": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "governanceModule"),
  "router-rebalance-module": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "rebalanceModule"),
  "router-token": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "dStakeToken"),
  "router-collateral-vault": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "collateralVault"),
  "router-paused": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "paused"),
  "router-withdrawal-fee": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "withdrawalFeeBps"),
  "router-max-withdrawal-fee": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "maxWithdrawalFeeBps"),
  "router-shortfall": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "currentShortfall"),
  "router-active-withdrawal-vaults": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "getActiveVaultsForWithdrawals"),
  "dlend-strategy-asset": request(DLEND_STRATEGY, erc4626Abi, "asset"),
  "dlend-strategy-max-withdraw": request(DLEND_STRATEGY, erc4626Abi, "maxWithdraw", [COLLATERAL_VAULT]),
  "dlend-strategy-adapter": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "strategyShareToAdapter", [DLEND_STRATEGY]),
  "dlend-strategy-healthy": request(DSTAKE_ROUTER, DSTAKE_ROUTER_ABI, "isVaultHealthyForWithdrawals", [DLEND_STRATEGY]),
  "dlend-pool": request(DLEND_STRATEGY, STATIC_ATOKEN_ABI, "POOL"),
  "dlend-atoken": request(DLEND_STRATEGY, STATIC_ATOKEN_ABI, "aToken"),
  "dlend-available-liquidity": request(DUSD, erc20Abi, "balanceOf", [DLEND_ATOKEN]),
  "dstake-asset-decimals": request(DUSD, erc20Abi, "decimals"),
  "susn-asset": request(NOON_SUSN_VAULT, erc4626Abi, "asset"),
  "susn-total-assets": request(NOON_SUSN_VAULT, erc4626Abi, "totalAssets"),
  "susn-vault-paused": request(NOON_SUSN_VAULT, NOON_SUSN_VAULT_ABI, "paused"),
  "susn-idle-usn": request(USN_NOON, erc20Abi, "balanceOf", [NOON_SUSN_VAULT]),
  "susn-asset-decimals": request(USN_NOON, erc20Abi, "decimals"),
  "handler-usn": request(NOON_WITHDRAWAL_HANDLER, NOON_SUSN_WITHDRAWAL_HANDLER_ABI, "usn"),
  "handler-withdraw-period": request(
    NOON_WITHDRAWAL_HANDLER,
    NOON_SUSN_WITHDRAWAL_HANDLER_ABI,
    "withdrawPeriod",
  ),
} satisfies Record<string, { contract: string; data: Hex }>;

function verifyRequests(calls: readonly EvmMulticall3Call[]) {
  for (const call of calls) {
    const expected = EXPECTED_REQUESTS[call.label as keyof typeof EXPECTED_REQUESTS];
    if (!expected || call.target.toLowerCase() !== expected.contract || call.callData.toLowerCase() !== expected.data) {
      throw new Error(`Unexpected executable request ${call.label}: ${JSON.stringify(call)}`);
    }
  }
}

interface EarnOverrides {
  withdrawalsPaused?: boolean;
  withdrawAllowListCount?: bigint;
}

function earnResults(calls: readonly EvmMulticall3Call[], overrides: EarnOverrides = {}): EvmMulticall3Result[] {
  verifyRequests(calls);
  const values: Record<string, Hex> = {
    "earn-asset": encodeFunctionResult({ abi: erc4626Abi, functionName: "asset", result: USDC }),
    "earn-total-assets": encodedResult(erc4626Abi, "totalAssets", 3_200_000_000_000n),
    "earn-validator": encodedResult(EARN_VAULT_ABI, "vaultValidator", EARN_VALIDATOR),
    "earn-protocol-config": encodedResult(EARN_VAULT_ABI, "protocolConfig", EARN_PROTOCOL_CONFIG),
    "earn-pause-status": encodedResult(EARN_VAULT_ABI, "pauseStatus", [false, overrides.withdrawalsPaused ?? false, false]),
    "earn-pending-withdrawals": encodedResult(EARN_VAULT_ABI, "getPendingWithdrawalsLength", 0n),
    "earn-min-withdrawable-shares": encodedResult(EARN_VAULT_ABI, "minWithdrawableShares", 100_000n),
    "earn-withdrawal-fee": encodedResult(EARN_VALIDATOR_ABI, "withdrawalFee", [0n, 0n, 0n]),
    "earn-deposit-allow-list-count": encodedResult(EARN_VALIDATOR_ABI, "depositAllowListCount", 0n),
    "earn-withdraw-allow-list-count": encodedResult(EARN_VALIDATOR_ABI, "withdrawAllowListCount", overrides.withdrawAllowListCount ?? 0n),
    "earn-protocol-paused": encodedResult(EARN_PROTOCOL_CONFIG_ABI, "getProtocolPauseStatus", false),
    "earn-idle-usdc": encodedResult(erc20Abi, "balanceOf", 199_000_000n),
    "earn-asset-decimals": encodedResult(erc20Abi, "decimals", 6),
  };
  return calls.map((call) => ({
    label: call.label,
    success: true,
    returnData: values[call.label]!,
  }));
}

interface DStakeOverrides {
  paused?: boolean;
  activeWithdrawalVaults?: readonly Hex[];
  router?: Hex;
  governanceModule?: Hex;
  shortfall?: bigint;
  availableLiquidity?: bigint;
}

function dStakeResults(
  calls: readonly EvmMulticall3Call[],
  overrides: DStakeOverrides = {},
): EvmMulticall3Result[] {
  verifyRequests(calls);
  const dlendMaxWithdraw = 192_389_829_956_990_993_894_191n;
  const values: Record<string, Hex> = {
    "dstake-asset": encodeFunctionResult({ abi: erc4626Abi, functionName: "asset", result: DUSD }),
    "dstake-total-assets": encodedResult(erc4626Abi, "totalAssets", 384_250_417_697_649_081_255_185n),
    "dstake-router": encodedResult(DSTAKE_TOKEN_ABI, "router", overrides.router ?? DSTAKE_ROUTER),
    "dstake-collateral-vault": encodedResult(DSTAKE_TOKEN_ABI, "collateralVault", COLLATERAL_VAULT),
    "collateral-vault-router": encodedResult(DSTAKE_TOKEN_ABI, "router", DSTAKE_ROUTER),
    "router-governance-module": encodedResult(DSTAKE_ROUTER_ABI, "governanceModule", overrides.governanceModule ?? GOVERNANCE_MODULE),
    "router-rebalance-module": encodedResult(DSTAKE_ROUTER_ABI, "rebalanceModule", REBALANCE_MODULE),
    "router-token": encodedResult(DSTAKE_ROUTER_ABI, "dStakeToken", DSTAKE_TOKEN),
    "router-collateral-vault": encodedResult(DSTAKE_ROUTER_ABI, "collateralVault", COLLATERAL_VAULT),
    "router-paused": encodedResult(DSTAKE_ROUTER_ABI, "paused", overrides.paused ?? false),
    "router-withdrawal-fee": encodedResult(DSTAKE_ROUTER_ABI, "withdrawalFeeBps", 1_000n),
    "router-max-withdrawal-fee": encodedResult(DSTAKE_ROUTER_ABI, "maxWithdrawalFeeBps", 10_000n),
    "router-shortfall": encodedResult(DSTAKE_ROUTER_ABI, "currentShortfall", overrides.shortfall ?? 0n),
    "router-active-withdrawal-vaults": encodedResult(DSTAKE_ROUTER_ABI, "getActiveVaultsForWithdrawals", overrides.activeWithdrawalVaults ?? [DLEND_STRATEGY]),
    "dlend-strategy-asset": encodedResult(erc4626Abi, "asset", DUSD),
    "dlend-strategy-max-withdraw": encodedResult(erc4626Abi, "maxWithdraw", dlendMaxWithdraw),
    "dlend-strategy-adapter": encodedResult(DSTAKE_ROUTER_ABI, "strategyShareToAdapter", DLEND_ADAPTER),
    "dlend-strategy-healthy": encodedResult(DSTAKE_ROUTER_ABI, "isVaultHealthyForWithdrawals", true),
    "dlend-pool": encodedResult(STATIC_ATOKEN_ABI, "POOL", DLEND_POOL),
    "dlend-atoken": encodedResult(STATIC_ATOKEN_ABI, "aToken", DLEND_ATOKEN),
    "dlend-available-liquidity": encodedResult(erc20Abi, "balanceOf", overrides.availableLiquidity ?? dlendMaxWithdraw + 1n),
    "dstake-asset-decimals": encodedResult(erc20Abi, "decimals", 18),
  };
  return calls.map((call) => ({
    label: call.label,
    success: true,
    returnData: values[call.label]!,
  }));
}

interface SusnNoonOverrides {
  vaultPaused?: boolean;
  withdrawPeriod?: bigint;
  failWithdrawPeriodRead?: boolean;
}

function susnNoonResults(
  calls: readonly EvmMulticall3Call[],
  overrides: SusnNoonOverrides = {},
): EvmMulticall3Result[] {
  verifyRequests(calls);
  const totalAssets = 35_610_286_304_365_360_371_879_357n;
  const values: Record<string, Hex> = {
    "susn-asset": encodeFunctionResult({ abi: erc4626Abi, functionName: "asset", result: USN_NOON }),
    "susn-total-assets": encodedResult(erc4626Abi, "totalAssets", totalAssets),
    "susn-vault-paused": encodedResult(NOON_SUSN_VAULT_ABI, "paused", overrides.vaultPaused ?? false),
    "susn-idle-usn": encodedResult(erc20Abi, "balanceOf", totalAssets),
    "susn-asset-decimals": encodeFunctionResult({ abi: erc20Abi, functionName: "decimals", result: 18 }),
    "handler-usn": encodedResult(NOON_SUSN_WITHDRAWAL_HANDLER_ABI, "usn", USN_NOON),
    "handler-withdraw-period": encodedResult(NOON_SUSN_WITHDRAWAL_HANDLER_ABI, "withdrawPeriod", overrides.withdrawPeriod ?? 604_800n),
  };
  return calls.map((call) => ({
    label: call.label,
    success: !(overrides.failWithdrawPeriodRead && call.label === "handler-withdraw-period"),
    returnData: values[call.label]!,
  }));
}

function client(
  coin: "earn" | "dstake" | "noon",
  options: {
    driftAddress?: string;
    dStakeOverrides?: DStakeOverrides;
    earnOverrides?: EarnOverrides;
    susnNoonOverrides?: SusnNoonOverrides;
    handlerPointer?: Hex | null;
  } = {},
): ExecutableRedemptionReadClient {
  return {
    blockNumber: vi.fn().mockResolvedValue(BLOCK),
    blockTimestamp: vi.fn().mockImplementation(async (block: number) => {
      if (block !== BLOCK) throw new Error(`Unexpected timestamp block ${block}`);
      return NOW - 30;
    }),
    codeHash: vi.fn().mockImplementation(async (address: string, block: number) => {
      if (block !== BLOCK) throw new Error(`Unexpected code block ${block}`);
      return address.toLowerCase() === options.driftAddress?.toLowerCase()
        ? `0x${"f".repeat(64)}`
        : CODE_HASH_BY_ADDRESS[address.toLowerCase()] ?? null;
    }),
    storage: vi.fn().mockImplementation(async (address: string, slot: string, block: number) => {
      if (block !== BLOCK) throw new Error(`Unexpected storage observation ${slot} at ${block}`);
      if (slot === NOON_HANDLER_SLOT) {
        return options.handlerPointer === undefined
          ? storageWord(NOON_WITHDRAWAL_HANDLER)
          : options.handlerPointer;
      }
      if (slot !== EIP1967_IMPLEMENTATION_SLOT) {
        throw new Error(`Unexpected storage observation ${slot}`);
      }
      const implementation = IMPLEMENTATION_BY_PROXY[address.toLowerCase()];
      return implementation ? storageWord(implementation) : null;
    }),
    multicall: vi.fn().mockImplementation(async (calls: readonly EvmMulticall3Call[], block: number) => {
      if (block !== BLOCK) throw new Error(`Unexpected multicall block ${block}`);
      return coin === "earn"
        ? earnResults(calls, options.earnOverrides)
        : coin === "noon"
          ? susnNoonResults(calls, options.susnNoonOverrides)
          : dStakeResults(calls, options.dStakeOverrides);
    }),
  };
}

function lidoClient(overrides: Record<string, Hex | null> = {}): ExecutableRedemptionReadClient {
  const identities = Object.values(lidoPin.identities);
  const raw = (name: string, func: string): Hex => {
    const read = lidoPin.reads.find((row) => row.name === name && row.func === func);
    if (!read) throw new Error(`Missing pinned ${name}.${func}`);
    return read.raw as Hex;
  };
  const responses: Record<string, Hex> = {
    "lido-fee-manager": raw("vault", "feeManager"),
    "lido-oracle": raw("vault", "oracle"),
    "lido-share-manager": raw("vault", "shareManager"),
    "lido-share-vault": raw("shares", "vault"),
    "lido-oracle-vault": raw("oracle", "vault"),
    "lido-flags": raw("shares", "flags"),
    "lido-fee": raw("fee", "redeemFeeD6"),
    "lido-report": raw("oracle", "getReport"),
    "lido-queue-state": raw("queue", "getState"),
    "lido-sync-params": raw("sync", "syncRedeemParams"),
    "lido-sync-limit": raw("sync", "remainingDailyLimit"),
    "lido-sync-liquid": raw("sync", "getLiquidAssets"),
    "lido-usdc-decimals": toHex(6n, { size: 32 }),
    "lido-async-asset": raw("queue", "asset"),
    "lido-async-vault": raw("queue", "vault"),
    "lido-sync-asset": raw("sync", "asset"),
    "lido-sync-vault": raw("sync", "vault"),
    "lido-async-registered": toHex(1n, { size: 32 }),
    "lido-sync-registered": toHex(1n, { size: 32 }),
    "lido-async-paused": toHex(0n, { size: 32 }),
    "lido-sync-paused": toHex(0n, { size: 32 }),
  };
  return {
    blockNumber: async () => lidoPin.blockNumber,
    blockTimestamp: async () => lidoPin.blockTimestamp,
    codeHash: async (address) => {
      const proxy = identities.find((row) => row.address === address);
      return proxy?.codeHash ?? identities.find((row) => row.implementationAddress === address)?.implementationCodeHash ?? null;
    },
    storage: async (address) => {
      const identity = identities.find((row) => row.address === address);
      return identity ? storageWord(identity.implementationAddress) : null;
    },
    multicall: async (calls) => calls.map((call) => {
      const value = Object.prototype.hasOwnProperty.call(overrides, call.label) ? overrides[call.label] : responses[call.label];
      return { label: call.label, success: value != null, returnData: value ?? "0x" };
    }),
  };
}

const observeLido = (overrides: Record<string, Hex | null> = {}) => observeExecutableRedemptionRoute(
  "earnusd-lido", lidoPin.identities.shares.address, new AbortController().signal, undefined,
  { client: lidoClient(overrides), nowSec: lidoPin.blockTimestamp },
);

describe("Lido earnUSD queue observation", () => {
  it("fails closed on a pre-aborted run without accepting route facts", async () => {
    const controller = new AbortController();
    controller.abort(new Error("scheduled run aborted"));
    await expect(observeExecutableRedemptionRoute(
      "earnusd-lido", lidoPin.identities.shares.address, controller.signal, undefined,
      { client: lidoClient(), nowSec: lidoPin.blockTimestamp }, "lido-earnusd-queue",
    )).rejects.toThrow("scheduled run aborted");
  });
  it("withholds observations when the block transport fails", async () => {
    const client = lidoClient();
    client.blockNumber = async () => null;
    await expect(observeExecutableRedemptionRoute(
      "earnusd-lido", lidoPin.identities.shares.address, new AbortController().signal, undefined,
      { client, nowSec: lidoPin.blockTimestamp }, "lido-earnusd-queue",
    )).rejects.toThrow(/block number unavailable/);
  });
  it.each([
    { delta: -EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC, admitted: true },
    { delta: -EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC - 1, admitted: false },
    { delta: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, admitted: true },
    { delta: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, admitted: false },
  ])("uses the same shared pinned-clock boundaries as capacity admission ($delta)", async ({ delta, admitted }) => {
    const client = lidoClient();
    const timestamp = lidoPin.blockTimestamp + delta;
    client.blockTimestamp = async () => timestamp;
    const result = observeExecutableRedemptionRoute(
      "earnusd-lido", lidoPin.identities.shares.address, new AbortController().signal, undefined,
      { client, nowSec: lidoPin.blockTimestamp }, "lido-earnusd-queue",
    );
    if (admitted) {
      await expect(result).resolves.toMatchObject({ sourceTimestamp: timestamp, capacityState: "unquantified" });
    } else {
      await expect(result).rejects.toThrow(/block timestamp is unavailable or out of range/);
    }
  });
  it("passes the cron RPC transport and request guard through every direct queue read", async () => {
    const client = lidoClient();
    const chainRpcs = buildChainRpcs();
    const deadlineMs = Date.now() + 500;
    const beforeRequest = vi.fn(() => true);
    const extraRpcUrls = ["https://rpc.example.test"];
    const spies = [
      vi.spyOn(client, "blockNumber"), vi.spyOn(client, "blockTimestamp"),
      vi.spyOn(client, "codeHash"), vi.spyOn(client, "storage"), vi.spyOn(client, "multicall"),
    ];
    await observeExecutableRedemptionRoute(
      "earnusd-lido", lidoPin.identities.shares.address, new AbortController().signal, undefined,
      { client, nowSec: lidoPin.blockTimestamp, rpcOptions: { chainRpcs, beforeRequest, extraRpcUrls, deadlineMs } },
    );
    for (const spy of spies) {
      expect(spy).toHaveBeenCalled();
      for (const args of spy.mock.calls) {
        expect(args[args.length - 1]).toMatchObject({ chainRpcs, beforeRequest, extraRpcUrls, deadlineMs, maxRetries: 0, timeoutMs: 3_000 });
      }
    }
  });

  it("observes the actual Mellow rail without crediting liquidity, rolling limits or unpaid requests as capacity", async () => {
    const observation = await observeLido();
    expect(observation).toMatchObject({
      capacityRaw: 0n, capacitySource: "lido-earnusd-unquantified-queue",
      capacityState: "unquantified", outputAssetKeys: ["usdc-circle"],
      settlementBoundUnproven: true, routeStatus: "open", feeBps: 0,
      blockNumber: 26122344, sourceTimestamp: 1791157259,
      diagnostics: {
        syncMaxPriceAgeSec: 86400, syncLiquidAssetsRaw: "129641670774",
        syncRemainingSharesRaw: "11999999999999999923200",
        pendingSharesRaw: "66717000000000000000000",
        syncOpen: true, capacityQuantified: false, settlementMaximumKnown: false,
      },
    });
    expect(observation).not.toHaveProperty("settlementDelaySec");
  });

  it.each(["lido-report", "lido-queue-state", "lido-sync-limit", "lido-fee"])(
    "fails closed on an unavailable %s read", async (label) => {
      await expect(observeLido({ [label]: null })).rejects.toThrow(/unavailable/);
    },
  );

  it.each(["lido-sync-asset", "lido-async-vault", "lido-fee-manager"])(
    "rejects dependency drift at %s", async (label) => {
      await expect(observeLido({ [label]: storageWord(EARN_VAULT) })).rejects.toThrow(/identity drift/);
    },
  );

  it("does not apply the sync report age as an async completion maximum", async () => {
    const report = `0x${toHex(1n, { size: 32 }).slice(2)}${toHex(1n, { size: 32 }).slice(2)}${toHex(0n, { size: 32 }).slice(2)}` as Hex;
    const observation = await observeLido({ "lido-report": report });
    expect(observation?.routeStatus).toBe("open");
    expect(observation?.diagnostics.syncOpen).toBe(false);
    expect(observation?.diagnostics.syncReportUsable).toBe(false);
    expect(observation).not.toHaveProperty("settlementDelaySec");
  });

  it("retains the async route when the separate sync rolling limit is exhausted", async () => {
    const observation = await observeLido({
      "lido-sync-limit": `0x${"0".repeat(128)}`,
    });
    expect(observation?.routeStatus).toBe("open");
    expect(observation?.diagnostics.syncOpen).toBe(false);
  });

  it("records queue pause without substituting measured zero-capacity evidence", async () => {
    const observation = await observeLido({ "lido-async-paused": toHex(1n, { size: 32 }) });
    expect(observation).toMatchObject({ routeStatus: "paused", settlementBoundUnproven: true });
  });

  it("reads changed mutable protocol fees instead of preserving the historical zero", async () => {
    const observation = await observeLido({ "lido-fee": toHex(2501n, { size: 32 }) });
    expect(observation?.feeBps).toBe(26);
  });

  it.each([
    [false, true, 0],
    [false, false, lidoPin.blockTimestamp + 1],
    [true, false, 0],
  ] as const)("keeps mint/burn/lockup holder gates adverse without a capacity claim", async (mintPaused, burnPaused, lockup) => {
    const words = [mintPaused ? 1n : 0n, burnPaused ? 1n : 0n, 0n, 0n, 0n, BigInt(lockup)];
    const observation = await observeLido({
      "lido-flags": `0x${words.map((word) => toHex(word, { size: 32 }).slice(2)).join("")}`,
      "lido-fee": toHex(2500n, { size: 32 }),
    });
    expect(observation).toMatchObject({ routeStatus: "paused", settlementBoundUnproven: true });
    expect(observation?.diagnostics.syncOpen).toBe(false);
  });

  it.each([
    [0n, lidoPin.blockTimestamp, false],
    [1n, lidoPin.blockTimestamp, true],
    [1n, lidoPin.blockTimestamp + 1, false],
    [1n, lidoPin.blockTimestamp - 86401, false],
  ] as const)("keeps invalid/suspicious/future/stale reports diagnostic", async (price, timestamp, suspicious) => {
    const observation = await observeLido({
      "lido-report": `0x${[price, BigInt(timestamp), suspicious ? 1n : 0n].map(
        (word) => toHex(word, { size: 32 }).slice(2),
      ).join("")}`,
    });
    expect(observation?.routeStatus).toBe("open");
    expect(observation?.diagnostics.syncOpen).toBe(false);
    expect(observation).not.toHaveProperty("settlementDelaySec");
  });

  it("admits the sync report exactly at the maxAge boundary without turning it into an SLA", async () => {
    const observation = await observeLido({
      "lido-report": `0x${[1n, BigInt(lidoPin.blockTimestamp - 86400), 0n].map(
        (word) => toHex(word, { size: 32 }).slice(2),
      ).join("")}`,
    });
    expect(observation?.diagnostics.syncReportUsable).toBe(true);
    expect(observation).not.toHaveProperty("settlementDelaySec");
  });

  it("rejects current implementation drift rather than continuing with a historical queue", async () => {
    const readClient = lidoClient();
    readClient.storage = async () => storageWord(EARN_VAULT);
    await expect(observeExecutableRedemptionRoute(
      "earnusd-lido", lidoPin.identities.shares.address, new AbortController().signal, undefined,
      { client: readClient, nowSec: lidoPin.blockTimestamp },
    )).rejects.toThrow(/implementation identity drift/);
  });
});

describe("specialized executable redemption observers", () => {
  it("reads from a stable block behind the latest announced Ethereum head", () => {
    expect(getStableObservationBlockNumber(BLOCK)).toBe(BLOCK - 2);
    expect(getStableObservationBlockNumber(null)).toBeNull();
  });

  it.each([
    ["eearn-ember", EARN_VAULT, "earn"],
    ["sdusd-dtrinity", DSTAKE_TOKEN, "dstake"],
  ] as const)(
    "validates %s current-block freshness against wall time instead of the reserve-run start",
    async (coinId, contractAddress, clientKind) => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW * 1_000);
      // A reserve run's context clock is minutes old by the time this observer reads chain head.
      const staleRunContext: AdapterContext = { nowSec: NOW - 180 };
      try {
        const observation = await observeExecutableRedemptionRoute(
          coinId,
          contractAddress,
          new AbortController().signal,
          staleRunContext,
          { client: client(clientKind) },
        );

        expect(observation?.sourceTimestamp).toBe(NOW - 30);
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([[0n, "any-holder"], [1n, "whitelisted-primary"]] as const)(
    "measures eEARN queue state and fee with %s allowed holders without counting idle USDC",
    async (withdrawAllowListCount, holderEligibility) => {
      const observation = await observeExecutableRedemptionRoute(
        "eearn-ember",
        EARN_VAULT,
        new AbortController().signal,
        undefined,
        { client: client("earn", { earnOverrides: { withdrawAllowListCount } }), nowSec: NOW },
      );

      const telemetry = buildExecutableRedemptionCapacityTelemetry(observation!, 100n)!;
      const nested = projectErc4626RedemptionTelemetry(telemetry);
      expect(nested).toMatchObject({ capacityState: "unquantified", outputAssetKeys: ["usdc-circle"] });
      expect(nested).not.toHaveProperty("capacityUsd");
      expect(nested).not.toHaveProperty("capacityRatioOfSupply");
      expect(projectErc4626RedemptionMetadata(telemetry)).not.toHaveProperty("redemptionCapacityRaw");
      expect(observation).toMatchObject({
        capacityRaw: 0n,
        capacitySource: "eearn-operator-batched-no-immediate-capacity",
        settlementBoundUnproven: true,
        routeStatus: "open",
        holderEligibility,
        feeBps: 0,
        blockNumber: BLOCK,
        sourceTimestamp: NOW - 30,
        diagnostics: {
          idleUnderlyingBalanceRaw: "199000000",
          idleUnderlyingUsedAsCapacity: false,
          minWithdrawableSharesRaw: "100000",
        },
      });
    },
  );

  it("withholds the unproven-settlement-bound marker when eEARN withdrawals are paused", async () => {
    const observation = await observeExecutableRedemptionRoute(
      "eearn-ember",
      EARN_VAULT,
      new AbortController().signal,
      undefined,
      { client: client("earn", { earnOverrides: { withdrawalsPaused: true } }), nowSec: NOW },
    );

    // A paused queue is a measured pause, not an evidence gap: the zero stays
    // a measured zero and V9 keeps the no-viable-exit-path treatment.
    expect(observation).toMatchObject({ capacityRaw: 0n, routeStatus: "paused" });
    expect(observation).not.toHaveProperty("settlementBoundUnproven");
    expect(projectErc4626RedemptionTelemetry(buildExecutableRedemptionCapacityTelemetry(observation!, 100n)!))
      .toMatchObject({ capacityState: "closed", capacityUsd: 0, capacityRatioOfSupply: 0 });
  });

  it("fails eEARN closed on pinned implementation-code drift", async () => {
    await expect(
      observeExecutableRedemptionRoute(
        "eearn-ember",
        EARN_VAULT,
        new AbortController().signal,
        undefined,
        {
          client: client("earn", {
            driftAddress: "0xd0ac2cd802604702df874bc45aee88e8884b896d",
          }),
          nowSec: NOW,
        },
      ),
    ).rejects.toThrow(/implementation identity drift/);
  });

  it("uses exact dLEND maxWithdraw and available liquidity with the current unstaking fee", async () => {
    const observation = await observeExecutableRedemptionRoute(
      "sdusd-dtrinity",
      DSTAKE_TOKEN,
      new AbortController().signal,
      undefined,
      { client: client("dstake"), nowSec: NOW },
    );

    expect(observation).toMatchObject({
      capacityRaw: 192_389_829_956_990_993_894_191n,
      capacitySource: "dtrinity-dlend-max-withdraw",
      routeStatus: "open",
      feeBps: 10,
      diagnostics: {
        outputAssetAddress: DUSD,
        routerAddress: DSTAKE_ROUTER,
        activeWithdrawalVaults: [DLEND_STRATEGY],
        governanceModuleAddress: GOVERNANCE_MODULE,
        rebalanceModuleAddress: REBALANCE_MODULE,
        dlendStrategyMaxWithdrawRaw: "192389829956990993894191",
        dlendAvailableLiquidityRaw: "192389829956990993894192",
        currentWithdrawalFeeRaw: "1000",
      },
    });
  });

  it("publishes the measured idle USN with the live 7-day withdrawPeriod bound", async () => {
    const observation = await observeExecutableRedemptionRoute(
      "susn-noon",
      NOON_SUSN_VAULT,
      new AbortController().signal,
      undefined,
      { client: client("noon"), nowSec: NOW },
    );

    expect(observation).toMatchObject({
      capacityRaw: 35_610_286_304_365_360_371_879_357n,
      capacitySource: "noon-susn-withdrawal-handler-idle-usn",
      capacityKind: "live-direct-bounded",
      settlementDelaySec: 604_800,
      routeStatus: "open",
      routeStatusSource: "onchain",
      holderEligibility: "any-holder",
      blockNumber: BLOCK,
      sourceTimestamp: NOW - 30,
      diagnostics: {
        withdrawalHandlerAddress: NOON_WITHDRAWAL_HANDLER,
        withdrawPeriodSec: 604_800,
        vaultPaused: false,
      },
    });
    expect(observation).not.toHaveProperty("settlementBoundUnproven");
  });

  it("rejects the retired Noon implementation even if its runtime is still available", async () => {
    const readClient = client("noon");
    const readStorage = readClient.storage;
    readClient.storage = async (address, slot, block, options) =>
      address.toLowerCase() === NOON_SUSN_VAULT && slot === EIP1967_IMPLEMENTATION_SLOT
        ? storageWord("0xebbcbc6672683e1956125e7c5e89e14ceac8cd3d")
        : readStorage(address, slot, block, options);
    await expect(observeExecutableRedemptionRoute(
      "susn-noon", NOON_SUSN_VAULT, new AbortController().signal, undefined,
      { client: readClient, nowSec: NOW },
    )).rejects.toThrow(/implementation identity drift/);
  });

  it("rejects code drift on the newly reviewed Noon implementation", async () => {
    await expect(observeExecutableRedemptionRoute(
      "susn-noon", NOON_SUSN_VAULT, new AbortController().signal, undefined,
      { client: client("noon", { driftAddress: NOON_SUSN_VAULT_IMPL }), nowSec: NOW },
    )).rejects.toThrow(/implementation identity drift/);
  });

  it("fails susn-noon closed on withdrawal-handler pointer drift", async () => {
    await expect(observeExecutableRedemptionRoute(
      "susn-noon",
      NOON_SUSN_VAULT,
      new AbortController().signal,
      undefined,
      { client: client("noon", { handlerPointer: storageWord(USN_NOON) }), nowSec: NOW },
    )).rejects.toThrow(/withdrawal-handler pointer/);
  });

  it.each([
    { failWithdrawPeriodRead: true },
    { withdrawPeriod: 2n ** 60n },
  ] satisfies SusnNoonOverrides[])(
    "leaves the susn-noon settlement bound unknown when the live read fails or is out of range: %o",
    async (susnNoonOverrides) => {
      await expect(observeExecutableRedemptionRoute(
        "susn-noon",
        NOON_SUSN_VAULT,
        new AbortController().signal,
        undefined,
        { client: client("noon", { susnNoonOverrides }), nowSec: NOW },
      )).rejects.toThrow(/failed closed/);
    },
  );

  it("publishes a measured zero with the live bound while the noon vault is paused", async () => {
    const observation = await observeExecutableRedemptionRoute(
      "susn-noon",
      NOON_SUSN_VAULT,
      new AbortController().signal,
      undefined,
      { client: client("noon", { susnNoonOverrides: { vaultPaused: true } }), nowSec: NOW },
    );
    expect(observation).toMatchObject({ capacityRaw: 0n, routeStatus: "paused", settlementDelaySec: 604_800 });
  });

  it.each([DSTAKE_ROUTER, GOVERNANCE_MODULE, REBALANCE_MODULE])("rejects unreviewed dTRINITY code at %s", async (driftAddress) => {
    await expect(observeExecutableRedemptionRoute(
      "sdusd-dtrinity", DSTAKE_TOKEN, new AbortController().signal, undefined,
      { client: client("dstake", { driftAddress }), nowSec: NOW },
    )).rejects.toThrow(/code identity drift/);
  });

  it.each([
    { router: "0xdd26c236ec95d03ddf3cb67b7f54864719e9be5a" as Hex },
    { governanceModule: IDLE_STRATEGY },
    { activeWithdrawalVaults: [IDLE_STRATEGY, DLEND_STRATEGY] },
    { availableLiquidity: 1n },
  ] satisfies DStakeOverrides[])("rejects retired or unreviewed dTRINITY dependencies and invalid liquidity: %o", async (dStakeOverrides) => {
    await expect(observeExecutableRedemptionRoute(
      "sdusd-dtrinity", DSTAKE_TOKEN, new AbortController().signal, undefined,
      { client: client("dstake", { dStakeOverrides }), nowSec: NOW },
    )).rejects.toThrow(/drift|invalid dLEND/);
  });

  it("publishes zero executable capacity while dTRINITY reports a shortfall", async () => {
    const observation = await observeExecutableRedemptionRoute(
      "sdusd-dtrinity", DSTAKE_TOKEN, new AbortController().signal, undefined,
      { client: client("dstake", { dStakeOverrides: { shortfall: 1n } }), nowSec: NOW },
    );
    expect(observation).toMatchObject({ routeStatus: "degraded", capacityRaw: 0n });
  });

  it("fails closed on dTRINITY strategy-set drift and emits zero on a current pause", async () => {
    await expect(
      observeExecutableRedemptionRoute(
        "sdusd-dtrinity",
        DSTAKE_TOKEN,
        new AbortController().signal,
        undefined,
        {
          client: client("dstake", {
            dStakeOverrides: { activeWithdrawalVaults: [IDLE_STRATEGY] },
          }),
          nowSec: NOW,
        },
      ),
    ).rejects.toThrow(/active withdrawal strategy set drift/);

    const paused = await observeExecutableRedemptionRoute(
      "sdusd-dtrinity",
      DSTAKE_TOKEN,
      new AbortController().signal,
      undefined,
      {
        client: client("dstake", { dStakeOverrides: { paused: true } }),
        nowSec: NOW,
      },
    );
    expect(paused).toMatchObject({ routeStatus: "paused", capacityRaw: 0n });
  });
});

const address = "0x0000000000000000000000000000000000000001";
const header = { number: 100, timestamp: 1790000000, hash: `0x${"a".repeat(64)}` as `0x${string}` };
const routingFields = [uint256Observation({ label: "capacity", contract: address, data: "0x18160ddd" })] as const;

describe("executable redemption read plan pin propagation", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])("preserves authenticated metadata without fabricating it: %s", async authenticated => {
    const options: EvmRpcOptions = authenticated ? {
      recentStatePin: { chainId: "bsc", header, finalized: header, observedAtSec: header.timestamp + 60, maxAgeSec: 1800 },
      observedHeadBlock: header.number,
    } : {};
    const codeHash = vi.fn().mockResolvedValue("runtime-hash");
    const multicall = vi.fn().mockResolvedValue([{ label: "capacity", success: true, returnData: `0x${"1".padStart(64, "0")}` }]);
    const client: ExecutableRedemptionReadClient = {
      blockNumber: vi.fn(), blockTimestamp: vi.fn(), codeHash, storage: vi.fn(), multicall,
    };
    const snapshot = await readStateWithPlan("asset", "state", routingFields,
      [{ address, codeHash: "runtime-hash" }], header.number, options, client, undefined, new AbortController().signal);
    expect(snapshot.values.capacity).toBe(1n);
    expect(codeHash).toHaveBeenCalledWith(address, header.number, options);
    expect(multicall.mock.calls[0][2]).toBe(options);
    if (authenticated) await expectRecentPinRouting(options);
    else expect(options).not.toHaveProperty("recentStatePin");
  });
});

const PROXY = `0x${"1".repeat(40)}`;
const IMPLEMENTATION = `0x${"2".repeat(40)}`;
const CODE_HASH = `0x${"a".repeat(64)}`;
const IMPLEMENTATION_HASH = `0x${"b".repeat(64)}`;
const READ_PLAN_BLOCK = 26_224_349;
const WORD = `0x${IMPLEMENTATION.slice(2).padStart(64, "0")}` as const;
const fields = [uint256Observation({ label: "capacity", contract: PROXY, data: "0x12345678" })] as const;
const identities = [{ address: PROXY, codeHash: CODE_HASH, implementationAddress: IMPLEMENTATION, implementationCodeHash: IMPLEMENTATION_HASH }];

function readPlanClient(): ExecutableRedemptionReadClient {
  return {
    blockNumber: vi.fn(), blockTimestamp: vi.fn(),
    codeHash: vi.fn(async (address) => address === PROXY ? CODE_HASH : IMPLEMENTATION_HASH),
    storage: vi.fn(async () => WORD),
    multicall: vi.fn(async () => [{ label: "capacity", success: true, returnData: `0x${"1".padStart(64, "0")}` as const }]),
  };
}

function observeReadPlan(readClient: ExecutableRedemptionReadClient, rpcOptions = {}) {
  return readStateWithPlan("usdfr-forest-road", "route-state", fields, identities, READ_PLAN_BLOCK, rpcOptions, readClient, undefined, new AbortController().signal);
}

describe("executable identity failure propagation", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["code-unavailable", "contract", null, WORD, IMPLEMENTATION_HASH],
    ["implementation-unavailable", "storage", CODE_HASH, null, IMPLEMENTATION_HASH],
    ["implementation-unavailable", "storage", CODE_HASH, "0x1234", IMPLEMENTATION_HASH],
    ["code-drift", "contract", IMPLEMENTATION_HASH, WORD, IMPLEMENTATION_HASH],
    ["implementation-drift", "storage", CODE_HASH, `0x${"3".repeat(64)}`, IMPLEMENTATION_HASH],
    ["implementation-drift", "implementation", CODE_HASH, WORD, CODE_HASH],
    ["code-unavailable", "implementation", CODE_HASH, WORD, null],
  ] as const)("preserves %s for %s and withholds route state", async (rejectionCode, kind, proxyCode, slot, implementationCode) => {
    const readClient = readPlanClient();
    readClient.codeHash = vi.fn(async (address) => address === PROXY ? proxyCode : implementationCode);
    readClient.storage = vi.fn(async () => slot);
    const error = await observeReadPlan(readClient).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(EvmCodeIdentityError);
    expect(error).toMatchObject({ rejectionCode });
    expect((error as Error).message).toContain(`(${kind}, block ${READ_PLAN_BLOCK})`);
    expect((error as Error).message).toContain(rejectionCode.endsWith("unavailable") ? "unavailable" : "observed mismatch");
    expect(readClient.multicall).not.toHaveBeenCalled();
  });

  it("keeps bytecode, implementation slot and route state at one exact block/options", async () => {
    const readClient = readPlanClient();
    const rpcOptions = { extraRpcUrls: ["https://rpc.example"], timeoutMs: 5_000 };
    const result = await observeReadPlan(readClient, rpcOptions);
    expect(result.values.capacity).toBe(1n);
    expect(readClient.codeHash).toHaveBeenNthCalledWith(1, PROXY, READ_PLAN_BLOCK, rpcOptions);
    expect(readClient.codeHash).toHaveBeenNthCalledWith(2, IMPLEMENTATION, READ_PLAN_BLOCK, rpcOptions);
    expect(readClient.storage).toHaveBeenCalledWith(PROXY, EIP1967_IMPLEMENTATION_SLOT, READ_PLAN_BLOCK, rpcOptions);
    expect(readClient.multicall).toHaveBeenCalledWith(expect.any(Array), READ_PLAN_BLOCK, rpcOptions);
    expect(readClient.blockNumber).not.toHaveBeenCalled();
    expect(readClient.blockTimestamp).not.toHaveBeenCalled();
  });
});

const {
  "usdfr-par-controller": FOREST_ROAD_USDFR_OBSERVER,
  "monetrix-funded-queue": MONETRIX_FUNDED_QUEUE_OBSERVER,
  "saturn-v2-queue": SATURN_V2_QUEUE_OBSERVER,
  "apyusd-unlock-receipt": APYUSD_UNLOCK_RECEIPT_OBSERVER,
} = EXECUTABLE_REDEMPTION_OBSERVERS;

interface Fixture {
  block: { number: number; timestamp: number; hash: string };
  identities: { address: string; codeHash: string; implementationAddress?: string; implementationCodeHash?: string }[];
  calls: { label: string; target: string; callData: string; returnData: string }[];
}
function words(...values: (bigint | number | string)[]): Hex {
  return `0x${values.map(v => (typeof v === "string" ? v.replace(/^0x/, "") : BigInt(v).toString(16)).padStart(64, "0")).join("")}`;
}
interface ClientOptions {
  state?: Partial<Record<string, Hex | null>>;
  identityAddress?: string;
  implementationAddress?: string;
  timestamp?: number;
  hash?: string;
  quote?: Hex | null;
}
function fixtureClient(fixture: Fixture, options: ClientOptions = {}): ExecutableRedemptionReadClient {
  const state = options.state ?? {};
  return {
    blockNumber: async () => fixture.block.number,
    blockTimestamp: async () => options.timestamp ?? fixture.block.timestamp,
    blockHeader: async () => {
      const hash = options.hash ?? fixture.block.hash;
      if (!/^0x[0-9a-f]*$/i.test(hash)) throw new Error("Invalid fixture block hash hex");
      return { ...fixture.block, timestamp: options.timestamp ?? fixture.block.timestamp, hash: hash as Hex };
    },
    codeHash: async address => {
      if (options.identityAddress === address.toLowerCase()) return null;
      const proxy = fixture.identities.find(i => i.address === address.toLowerCase());
      const impl = fixture.identities.find(i => i.implementationAddress === address.toLowerCase());
      return (proxy?.codeHash ?? impl?.implementationCodeHash ?? null) as Hex | null;
    },
    storage: async address => {
      if (options.implementationAddress === address.toLowerCase()) return words(1);
      const id = fixture.identities.find(i => i.address === address.toLowerCase());
      return id?.implementationAddress ? words(id.implementationAddress) : null;
    },
    multicall: async (calls: readonly EvmMulticall3Call[], block, rpcOptions): Promise<EvmMulticall3Result[]> => {
      expect(block).toBe(fixture.block.number);
      expect(rpcOptions.signal?.aborted).not.toBe(true);
      return calls.map(call => {
        const recorded = fixture.calls.find(c => c.target === call.target.toLowerCase() && c.callData.toLowerCase() === call.callData.toLowerCase());
        let raw = state[call.label] !== undefined ? state[call.label] : recorded?.returnData as Hex | undefined;
        if (call.label.startsWith("preview") && options.quote !== undefined) raw = options.quote;
        if (raw === undefined && call.label.startsWith("preview-") && fixture === forest && state["effective-supply"] !== undefined) {
          const input = BigInt(`0x${call.callData.slice(-64)}`);
          raw = words(input / 10n ** 12n, input / 10n ** 12n * 10n ** 12n);
        }
        return { label: call.label, success: raw != null, returnData: raw ?? "0x" };
      });
    },
  };
}
function observe(descriptor: ExecutableRedemptionObserverDescriptor, fixture: Fixture, options: ClientOptions = {}, now = fixture.block.timestamp + 30) {
  return observeExecutableRedemptionRoute(descriptor.coinId, descriptor.inputContract, new AbortController().signal, undefined,
    { client: fixtureClient(fixture, options), nowSec: now }, descriptor.observerId);
}
const CASES = [
  { descriptor: FOREST_ROAD_USDFR_OBSERVER, fixture: forest }, { descriptor: MONETRIX_FUNDED_QUEUE_OBSERVER, fixture: monetrix },
  { descriptor: SATURN_V2_QUEUE_OBSERVER, fixture: saturn }, { descriptor: APYUSD_UNLOCK_RECEIPT_OBSERVER, fixture: apyusd },
];
for (const { descriptor, fixture } of CASES) {
  describe(descriptor.coinId, () => {
    it("retains the original numbered block and source clock", async () => {
      const result = await observe(descriptor, fixture);
      expect(result).toMatchObject({ blockNumber: fixture.block.number, sourceTimestamp: fixture.block.timestamp, outputAssetKeys: [...descriptor.outputAssetKeys] });
      if (descriptor.capacityCapability === "measured") expect(result?.diagnostics.observedBlockHash).toBe(fixture.block.hash);
    });
    it("withholds evidence if any required read is absent", async () => {
      for (const call of fixture.calls.filter(c => !c.label.startsWith("preview"))) {
        await expect(observe(descriptor, fixture, { state: { [call.label]: null } }), call.label).rejects.toThrow();
      }
    });
    it("rejects missing or drifted runtime identity and implementation", async () => {
      for (const identity of fixture.identities) {
        await expect(observe(descriptor, fixture, { identityAddress: identity.address }), identity.address).rejects.toThrow();
        if (identity.implementationAddress) {
          await expect(observe(descriptor, fixture, { implementationAddress: identity.address }), identity.address).rejects.toThrow();
        }
      }
    });
    for (const { clock, boundary, offsetSec, admitted } of [
      { clock: "stale", boundary: "just inside", offsetSec: EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC - 1, admitted: true },
      { clock: "stale", boundary: "just beyond", offsetSec: EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC + 1, admitted: false },
      { clock: "future", boundary: "just inside", offsetSec: -MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, admitted: true },
      { clock: "future", boundary: "just beyond", offsetSec: -MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC - 1, admitted: false },
    ]) {
      it(`${admitted ? "admits" : "rejects"} ${clock} clocks ${boundary} the shared freshness authority`, async () => {
        const observation = observe(descriptor, fixture, {}, fixture.block.timestamp + offsetSec);
        if (admitted) {
          await expect(observation).resolves.toMatchObject({
            blockNumber: fixture.block.number, sourceTimestamp: fixture.block.timestamp,
          });
        } else {
          await expect(observation).rejects.toThrow("block timestamp is unavailable or out of range");
        }
      });
    }
  });
}
describe("native quote guards remain independent of all-in USD admission", () => {
  for (const { descriptor, fixture, pause } of [
    { descriptor: FOREST_ROAD_USDFR_OBSERVER, fixture: forest, pause: "controller-paused" },
    { descriptor: APYUSD_UNLOCK_RECEIPT_OBSERVER, fixture: apyusd, pause: "vault-paused" },
  ]) {
    it(`${descriptor.coinId} retains one quote batch without inventing all-in cost evidence`, async () => {
      const client = fixtureClient(fixture);
      const multicall = vi.spyOn(client, "multicall");
      const result = await observeExecutableRedemptionRoute(descriptor.coinId, descriptor.inputContract,
        new AbortController().signal, undefined, { client, nowSec: fixture.block.timestamp + 30 }, descriptor.observerId);
      expect(result).toMatchObject({ capacityState: "measured", routeStatus: "open", allInFeeBps: null });
      const quoteBatches = multicall.mock.calls.filter(([calls]) => calls.some(c => c.label.startsWith("preview")));
      expect(quoteBatches).toHaveLength(1);
      expect(quoteBatches[0][0].length).toBeGreaterThan(0);
      const config = getRedemptionBackstopConfig(descriptor.coinId)!;
      if (config.capacityModel.kind !== "executable-observer") throw new Error("Specialized route not activated");
      const capacity = resolveExecutableObserverCapacity(config.capacityModel, {
        db: mockD1Strict([]), stablecoinId: descriptor.coinId, supplyUsd: 200_000_000,
        now: fixture.block.timestamp + 30, options: { executableRedemptionObservation: result },
      });
      expect(capacity.eventualCapacityUsd).toBeNull();
      expect(capacity.immediateCapacityUsd).toBeNull();
      expect(capacity.capacityRejectionReason).toBe("all-in-cost-unobserved");
    });
    it(`${descriptor.coinId} cannot certify measured/open after missing previews even without cost proof`, async () => {
      await expect(observe(descriptor, fixture, { quote: null })).rejects.toThrow();
    });
    it(`${descriptor.coinId} preserves adverse status while already avoiding unnecessary quote calls`, async () => {
      const client = fixtureClient(fixture, { state: { [pause]: words(1) }, quote: null });
      const multicall = vi.spyOn(client, "multicall");
      const result = await observeExecutableRedemptionRoute(descriptor.coinId, descriptor.inputContract,
        new AbortController().signal, undefined, { client, nowSec: fixture.block.timestamp + 30 }, descriptor.observerId);
      expect(result).toMatchObject({ capacityState: "closed", capacityRaw: 0n, routeStatus: "paused", allInFeeBps: null });
      expect(multicall.mock.calls.some(([calls]) => calls.some(c => c.label.startsWith("preview")))).toBe(false);
      expect(multicall.mock.calls.some(([calls]) => calls.some(c => c.label === pause))).toBe(true);
    });
  }
});
describe("USDfr exact par controller", () => {
  it("admits the post-upgrade controller while rejecting the old pin and withholding all-in capacity", async () => {
    for (const old of forestOldPins) await expect(observe(FOREST_ROAD_USDFR_OBSERVER, old)).rejects.toThrow(/implementation identity drift/);
    const observation = await observe(FOREST_ROAD_USDFR_OBSERVER, forest);
    expect(observation).toMatchObject({
      blockNumber: 26644213, routeStatus: "open", capacityState: "measured",
      capacityRaw: 313420467390n, underlyingDecimals: 6, allInFeeBps: null,
    });
    const config = getRedemptionBackstopConfig("usdfr-forest-road")!;
    const entry = await buildRedemptionBackstopEntry(mockD1Strict([]), "usdfr-forest-road",
      config, 11_419_967, null, forest.block.timestamp + 30, {
        executableRedemptionObservation: observation,
        executableObserverValuation: { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: forest.block.timestamp },
      });
    expect(entry).toMatchObject({
      provider: "executable-observer", routeStatus: "open", resolutionState: "missing-capacity",
      capacityRejectionReason: "all-in-cost-unobserved", immediateCapacityUsd: null,
    });
    expect(observation?.diagnostics.observedBlockHash).toBe(forest.block.hash);
  });

  it("measures only guarded cash and only the KYC holder cohort", async () => {
    const r = await observe(FOREST_ROAD_USDFR_OBSERVER, forest);
    expect(r).toMatchObject({ capacityRaw: 313420467390n, capacityState: "measured", feeBps: 0, holderEligibility: "whitelisted-primary", underlyingDecimals: 6 });
    expect(r?.diagnostics).toMatchObject({ anyHolderCertified: false, gasCostVerified: false, gasCostReason: "kyc-holder-redemption-gas-unobserved", reserveCompositionUsedAsCapacity: false });
    expect(r?.diagnostics.quotes).toContainEqual({ inputRaw: "100000000000000000000000", outputRaw: "100000000000", burnedRaw: "100000000000000000000000", supportedByInventory: true });
    expect(r?.diagnostics.quotes).toContainEqual({ inputRaw: "1000000000000000000000000", outputRaw: "1000000000000", burnedRaw: "1000000000000000000000000", supportedByInventory: false });
  });
  for (const label of ["controller-paused", "reserve-paused", "token-paused", "usdc-paused", "reserve-blacklisted"]) {
    it(`records measured closure for ${label}`, async () => {
      expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { [label]: words(1) } })).toMatchObject({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused" });
    });
  }
  it("does not substitute physical donations for the recorded idle ledger", async () => {
    expect((await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { physical: words(800000000000n) } }))?.capacityRaw).toBe(313420467390n);
  });
  it("closes the custodied par path when the ledger is short", async () => {
    expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { physical: words(1) } })).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
    expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { "custody-shortfall": words(1) } })).toMatchObject({ capacityState: "closed" });
  });
  it("distinguishes genuine zero idle from a failed read", async () => {
    expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { idle: words(0), physical: words(0) } })).toMatchObject({ capacityState: "measured", capacityRaw: 0n, routeStatus: "open" });
  });
  it("caps the supported input by supply rather than overquoting or accepting dust", async () => {
    const r = await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { "effective-supply": words(2000000000000n), supply: words(2000000000000n) } });
    expect(r?.capacityRaw).toBe(2n);
    await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { "effective-supply": words(1) } })).rejects.toThrow();
  });
  for (const state of [{ "controller-role": words(0) }, { "minter-role": words(0) }, { "usdc-decimals": words(18) }, { "token-decimals": words(6) }, { usdc: words(1) }, { "token-compliance": words(1) }, { modules: words(1, 2, 3) }]) {
    it("withholds capacity on authority, decimals or module drift", async () => { await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state })).rejects.toThrow(); });
  }
  it("closes the unratified custody arm independently of inventory", async () => {
    expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { arm: words(1, 2, 0, 1) } })).toMatchObject({ capacityState: "closed" });
  });
  it("supports ratified arm state without falsely retaining its freeze", async () => {
    expect(await observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { arm: words(1, 2, 0, 1), incident: words(2, 0) } })).toMatchObject({ capacityState: "measured" });
  });
  it("rejects underbacking and unsupported junior-draw arithmetic", async () => {
    await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { "backing-invariant": words(0) } })).rejects.toThrow();
    await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { state: { backing: words(1) } })).rejects.toThrow();
  });
  for (const quote of [null, words(0, 0), words(1, 1)]) it("rejects missing, sub-par or mismatched same-notional quotes", async () => {
    await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { quote })).rejects.toThrow();
  });
  it("rejects a mismatched block hash identity", async () => {
    await expect(observe(FOREST_ROAD_USDFR_OBSERVER, forest, { hash: "0x1234" })).rejects.toThrow();
  });
});
describe("Monetrix pooled escrow", () => {
  it("reports the actual funded shortfall and current two-day new-request cooldown without zero capacity", async () => {
    const r = await observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix);
    expect(r).toMatchObject({ capacityState: "unquantified", capacityRaw: 0n, settlementBoundUnproven: true, routeStatus: "open", feeBps: null });
    expect(r?.diagnostics).toMatchObject({ escrowBalanceRaw: "45946339767", totalOwedRaw: "46899380174", shortfallRaw: "953040407", currentNewRequestCooldownSec: 172800,
      cooldownAppliesTo: "new-requests-only", existingRequestCooldownEnd: "stored-per-request", requestAction: "transfer-usdm-to-vault", claimAction: "burn-usdm-then-escrow-payout" });
  });
  it("does not treat an operator pause as a holder claim pause", async () => {
    expect(await observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix, { state: { "operator-paused": words(1) } })).toMatchObject({ routeStatus: "open", capacityState: "unquantified" });
    expect(await observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix, { state: { paused: words(1) } })).toMatchObject({ routeStatus: "paused", capacityState: "unquantified" });
  });
  it("keeps fully funded escrow and paid-down obligations diagnostic-only", async () => {
    const r = await observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix, { state: { owed: words(100), balance: words(200), "vault-shortfall": words(0), "escrow-shortfall": words(0), cooldown: words(86400) } });
    expect(r).toMatchObject({ capacityState: "unquantified", capacityRaw: 0n });
    expect(r?.diagnostics).toMatchObject({ totalOwedRaw: "100", currentNewRequestCooldownSec: 86400, shortfallRaw: "0" });
  });
  for (const label of ["usdc", "usdm", "escrow", "config", "escrow-vault", "escrow-usdc"]) it(`rejects ${label} pointer drift`, async () => {
    await expect(observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix, { state: { [label]: words(1) } })).rejects.toThrow();
  });
  it("rejects decimals, obligation inconsistency and invalid config cooldown", async () => {
    for (const state of [{ "usdc-decimals": words(18) }, { "usdm-decimals": words(18) }, { "vault-shortfall": words(0) }, { cooldown: words(0) }]) await expect(observe(MONETRIX_FUNDED_QUEUE_OBSERVER, monetrix, { state })).rejects.toThrow();
  });
});
describe("Saturn V2 queue", () => {
  it("keeps current 50bps process-time fee and both inventories diagnostic-only", async () => {
    const r = await observe(SATURN_V2_QUEUE_OBSERVER, saturn);
    expect(r).toMatchObject({ capacityState: "unquantified", capacityRaw: 0n, feeBps: 50, settlementBoundUnproven: true });
    expect(r?.diagnostics).toMatchObject({ currentEffectiveFeeBps: 50, baseFeeBps: 10, elevatedFeeBps: 50, inventoriesSummedAsCapacity: false, feeFixedAt: "process-time" });
  });
  for (const label of ["share-paused", "queue-paused", "queue-frozen"]) it(`retains distinct ${label} and no invented capacity`, async () => {
    expect(await observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state: { [label]: words(1) } })).toMatchObject({ routeStatus: "paused", capacityState: "unquantified" });
  });
  it("rejects fee parameters outside the verified 500bps and ordered-mode bounds", async () => {
    for (const state of [{ "base-fee": words(51) }, { "elevated-fee": words(501), fee: words(501) }, { mode: words(2) }, { decimals: words(18) }]) {
      await expect(observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state })).rejects.toThrow();
    }
  });
  it("rejects expired regular mode and fee inconsistency", async () => {
    await expect(observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state: { mode: words(0), fee: words(10) } })).rejects.toThrow();
    await expect(observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state: { fee: words(0) } })).rejects.toThrow();
    expect(await observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state: { mode: words(0), fee: words(10), "mode-expiry": words(saturn.block.timestamp + 3600) } })).toMatchObject({ feeBps: 10 });
  });
  for (const label of ["asset", "queue", "queue-asset", "queue-share"]) it(`rejects ${label} identity drift`, async () => {
    await expect(observe(SATURN_V2_QUEUE_OBSERVER, saturn, { state: { [label]: words(1) } })).rejects.toThrow();
  });
  it("only certifies a supplied processed owner claim, not new-holder throughput", async () => {
    const owner = "0x1111111111111111111111111111111111111111";
    for (const status of [1, 2, 3, 4, 5]) {
      const client = fixtureClient(saturn, { state: { owner: words(owner), request: words(1, 1, saturn.block.timestamp, 1, status), "owner-blacklisted": words(0), "owner-frozen": words(0) } });
      const r = await observeSaturnV2Queue(saturn.block.number, saturn.block.timestamp, {}, client, undefined, new AbortController().signal, { tokenId: 1n, owner });
      expect(r.capacityState).toBe("unquantified");
      expect(r.diagnostics.exactRequest).toMatchObject({ status, ownerClaimable: status === 3, newHolderCapacity: false });
    }
    for (const label of ["owner-blacklisted", "owner-frozen", "queue-paused"]) {
      const client = fixtureClient(saturn, { state: { owner: words(owner), request: words(1, 1, 1, 1, 3), "owner-blacklisted": words(0), "owner-frozen": words(0), [label]: words(1) } });
      const r = await observeSaturnV2Queue(saturn.block.number, saturn.block.timestamp, {}, client, undefined, new AbortController().signal, { tokenId: 1n, owner });
      expect(r.diagnostics.exactRequest).toMatchObject({ ownerClaimable: false });
    }
  });
});
describe("apyUSD new UnlockReceipt funding", () => {
  it("measures idle-funded post-fee receipts without existing escrow or unliquid vested yield", async () => {
    const r = await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd);
    expect(r).toMatchObject({ capacityRaw: 166373079492689462764770535n, capacityState: "measured", settlementDelaySec: 1728000, feeBps: 10, allInFeeBps: null });
    expect(r?.settlementBoundUnproven).toBeUndefined();
    expect(r?.diagnostics).toMatchObject({ minClaimDurationSec: 259200, minFeeDurationSec: 1728000, existingEscrowIncludedInCapacity: false, vestedYieldUsedAsLiquidity: false,
      gasCostVerified: false, gasCostReason: "request-and-delayed-claim-gas-unobserved",
      sharesBurnedRaw: "115754082613999509610328486", upfrontFeeRaw: "166373079492689462764771", atomic300SecondCredit: false, scheduleMutableForExistingReceipts: true });
  });
  it("records true zero idle without using NAV or existing receipt escrow", async () => {
    const vested = BigInt(apyusd.calls.find(c => c.label === "vested")!.returnData);
    expect(await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { idle: words(0), "total-assets": words(vested) } })).toMatchObject({ capacityState: "measured", capacityRaw: 0n });
  });
  it("does not subtract already excluded old receipt assets twice", async () => {
    expect((await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { "existing-escrow": words(10n ** 30n) } }))?.capacityRaw).toBe(166373079492689462764770535n);
  });
  for (const label of ["vault-paused", "receipt-paused", "asset-paused", "vault-denied", "receipt-denied", "vault-fee-wallet-denied", "receipt-fee-wallet-denied"]) it(`measures closure for ${label}`, async () => {
    expect(await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { [label]: words(1) } })).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
  });
  it("uses a supplied real owner and withholds denied-owner capacity", async () => {
    const owner = "0x1111111111111111111111111111111111111111";
    const r = await observeApyusdUnlockReceipt(apyusd.block.number, apyusd.block.timestamp, {}, fixtureClient(apyusd, { state: { "owner-denied": words(1) } }), undefined, new AbortController().signal, owner);
    expect(r).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
  });
  for (const label of ["asset", "receipt", "receipt-asset", "receipt-vault", "vault-list", "asset-list", "vesting", "vesting-asset", "vesting-beneficiary", "vault-fee-wallet", "receipt-fee-wallet"]) it(`rejects ${label} drift`, async () => {
    await expect(observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { [label]: words(1) } })).rejects.toThrow();
  });
  it("rejects malformed/reversed/out-of-bound curves", async () => {
    for (const curve of [words(0, 0), words(0, 1, 20, 10, 10n ** 18n), words(0, 1, 0, 10, 10n ** 18n), words(0, 1, 1, 10000000, 10n ** 18n), words(1, 0, 1, 10, 10n ** 18n), words(0, 10n ** 18n, 1, 10, 10n ** 18n), words(0, 1, 1, 10, 0)]) {
      await expect(observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { "fee-curve": curve } })).rejects.toThrow();
    }
  });
  it("requires funded and unrestricted vested-yield delivery without counting it as capacity", async () => {
    await expect(observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { "vesting-physical": words(0) } })).rejects.toThrow();
    expect(await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { "vesting-denied": words(1) } })).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
  });
  it("rejects decimal and ceil conversion drift", async () => {
    for (const label of ["vault-decimals", "asset-decimals"]) await expect(observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { state: { [label]: words(6) } })).rejects.toThrow();
    await expect(observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd, { quote: words(1) })).rejects.toThrow();
  });
});

describe("registered apyUSD source-to-capacity admission", () => {
  it("admits only the measured queued output with complete valuation/cost proof, never immediate credit", async () => {
    const config = getRedemptionBackstopConfig("apyusd-apyx")!;
    const observation = await observe(APYUSD_UNLOCK_RECEIPT_OBSERVER, apyusd);
    expect(observation).not.toBeNull();
    const now = apyusd.block.timestamp + 30;
    const db = mockD1Strict([]);
    const admitted = await buildRedemptionBackstopEntry(db, "apyusd-apyx", config, 200_000_000, null, now, {
      executableRedemptionObservation: { ...observation!, allInFeeBps: 15 },
      executableObserverValuation: { outputAssetKey: "apxusd-apyx", priceUsd: 1, observedAt: now },
    });
    expect(admitted.capacityBasis).toBe("live-direct-telemetry");
    expect(admitted.capacityProfile?.eventualUsd).toBeCloseTo(166_373_079.49268946, 6);
    expect(admitted.immediateCapacityUsd).toBeNull();
    expect(admitted.capacityProfile?.scoringUsd).toBeNull();
    for (const override of [
      { executableObserverValuation: null },
      { executableRedemptionObservation: { ...observation!, allInFeeBps: null } },
      { executableRedemptionObservation: { ...observation!, allInFeeBps: 15, outputAssetKeys: ["usdc-circle"] } },
      { executableRedemptionObservation: { ...observation!, allInFeeBps: 15, sourceTimestamp: now - EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC - 1 } },
    ]) {
      const entry = await buildRedemptionBackstopEntry(db, "apyusd-apyx", config, 200_000_000, null, now, {
        executableRedemptionObservation: { ...observation!, allInFeeBps: 15 },
        executableObserverValuation: { outputAssetKey: "apxusd-apyx", priceUsd: 1, observedAt: now },
        ...override,
      });
      expect(entry.immediateCapacityUsd).toBeNull();
      expect(entry.capacityProfile?.eventualUsd).toBeNull();
      expect(entry.capacityProfile?.scoringUsd).toBeNull();
    }
    if (config.capacityModel.kind !== "executable-observer") throw new Error("apyUSD specialized route model not activated");
    const absent = resolveExecutableObserverCapacity(config.capacityModel, {
      db, stablecoinId: "apyusd-apyx", supplyUsd: 200_000_000, now, options: { executableRedemptionObservation: null },
    });
    expect(absent.eventualCapacityUsd).toBeNull();
    expect(absent.immediateCapacityUsd).toBeNull();
  });
});

describe("Monetrix request-local deadlines", () => {
  const owner = "0x1111111111111111111111111111111111111111";
  const base = {
    requestId: 1n, owner, blockNumber: monetrix.block.number, blockTimestamp: monetrix.block.timestamp,
    rpcOptions: {}, signal: new AbortController().signal,
  };
  it("preserves a matured stored cooldown despite a changed new-request delay", async () => {
    const r = await observeMonetrixRedeemRequest({
      ...base, client: fixtureClient(monetrix, { state: { request: words(owner, monetrix.block.timestamp - 1, 100), cooldown: words(30 * 86400) } }),
    });
    expect(r).toMatchObject({ cooldownMatured: true, storedCooldownEnd: String(monetrix.block.timestamp - 1), currentNewRequestCooldownSec: 30 * 86400,
      claimCompletionGuaranteed: false, capacityState: "unquantified" });
  });
  it("does not mature an existing request when governance shortens new-request cooldown", async () => {
    const r = await observeMonetrixRedeemRequest({
      ...base, client: fixtureClient(monetrix, { state: { request: words(owner, monetrix.block.timestamp + 86400, 100), cooldown: words(60) } }),
    });
    expect(r.cooldownMatured).toBe(false);
  });
  it("distinguishes a completed/absent request and rejects wrong-owner evidence", async () => {
    const r = await observeMonetrixRedeemRequest({ ...base, client: fixtureClient(monetrix, { state: { request: words(0, 0, 0) } }) });
    expect(r).toMatchObject({ status: "absent-or-completed", storedCooldownEnd: null, cooldownMatured: false });
    await expect(observeMonetrixRedeemRequest({ ...base, client: fixtureClient(monetrix, { state: { request: words(1, 1, 100) } }) })).rejects.toThrow();
  });
});
