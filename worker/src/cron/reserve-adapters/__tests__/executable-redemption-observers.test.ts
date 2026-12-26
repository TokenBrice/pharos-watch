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
  observeExecutableRedemptionRoute as observeRoute,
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
import { EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC as MAX_AGE_SEC } from "@shared/lib/redemption-backstop-capacity";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { erc20Abi, erc4626Abi } from "../../../lib/redemption-backstop-capacity/observers/executable-redemption-abis";
import { EARN_PROTOCOL_CONFIG_ABI, EARN_VALIDATOR_ABI, EARN_VAULT_ABI } from "../../../lib/redemption-backstop-capacity/observers/ember-eearn-observer";
import { NOON_SUSN_VAULT_ABI, NOON_SUSN_WITHDRAWAL_HANDLER_ABI } from "../../../lib/redemption-backstop-capacity/observers/noon-susn-observer";
interface LidoPinFixture {
  blockNumber: number;
  blockTimestamp: number;
  identities: Record<string, { address: string; codeHash: string; implementationAddress: string; implementationCodeHash: string }>;
  reads: Array<{ name: string; func: string; raw: string }>;
}
const lidoPin = readGzipJsonFixture<LidoPinFixture>(new URL("./fixtures/lido-earnusd-pinned-state.json.gz", import.meta.url));
import { EvmCodeIdentityError } from "../../../lib/evm-code-identity-error";
import { uint256Observation } from "../../../lib/reserve-observation/evm-observation-plan";
import type { AdapterContext } from "../types";
import { expectRecentPinRouting } from "../../../test-helpers/recent-pin-routing";
import { observeSaturnV2Queue } from "../../../lib/redemption-backstop-capacity/observers/saturn-v2-queue-observer";
import { observeApyusdUnlockReceipt } from "../../../lib/redemption-backstop-capacity/observers/apyusd-unlock-receipt-observer";
const monetrix = readGzipJsonFixture<Fixture>(new URL("./fixtures/monetrix-observer-pinned.json.gz", import.meta.url));
const saturn = readGzipJsonFixture<Fixture>(new URL("./fixtures/saturn-observer-pinned.json.gz", import.meta.url));
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import * as abort from "../../../lib/abort";
import { createStacksReadClient } from "../../../lib/redemption-backstop-capacity/observers/stacks-read-client";
import { buildRedemptionBackstopEntry } from "../../../lib/redemption-backstop/sources";
import { resolveExecutableObserverCapacity } from "../../../lib/redemption-backstop-capacity/executable-observer";

const forest = readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-live-2026-12-16.json.gz", import.meta.url));
const forestOldPins = [
  readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-live-2026-10-19.json.gz", import.meta.url)),
  readGzipJsonFixture<Fixture>(new URL("./fixtures/forest-road-observer-pinned.json.gz", import.meta.url)),
];
const apyusd = readGzipJsonFixture<Fixture>(new URL("./fixtures/apyusd-observer-pinned.json.gz", import.meta.url));
const mfOne = readGzipJsonFixture<Fixture>(new URL("./fixtures/midas-mfone-observer-pinned.json.gz", import.meta.url));
const onyc = readGzipJsonFixture<Fixture>(new URL("./fixtures/onre-onyc-observer-pinned.json.gz", import.meta.url));
const maiPsm = readGzipJsonFixture<Fixture>(new URL("./fixtures/mai-psm-observer-pinned.json.gz", import.meta.url));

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
  [NOON_SUSN_VAULT]: "0xb108840d91ea6f26d83fc692d0ac870fe1e895debcd9e67c1d7d4317296a88e6",
  [NOON_SUSN_VAULT_IMPL]: "0x643389431d29e62e04a7bc4c324f7b1af4561453d3758f46f456b7f39cb63440",
  [NOON_WITHDRAWAL_HANDLER]: "0x48f64f2a52f543354cd46deeb67405df9544289012d18bd9b48920d44d0a4c13",
};

const IMPLEMENTATION_BY_PROXY: Record<string, string> = {
  [EARN_VAULT]: "0xd0ac2cd802604702df874bc45aee88e8884b896d",
  [EARN_VALIDATOR]: "0x5ad0f3f05181fff16ecb9c57d0128908edf6a501",
  [EARN_PROTOCOL_CONFIG]: "0xf65f23f12810b934e7d561c51ebf959b89c73d70",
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
  coin: "earn" | "noon",
  options: {
    driftAddress?: string;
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
        : susnNoonResults(calls, options.susnNoonOverrides);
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

const observeNoon = (readClient: ExecutableRedemptionReadClient) =>
  observeRoute("susn-noon", NOON_SUSN_VAULT, new AbortController().signal, undefined, { client: readClient, nowSec: NOW });
const observeEarn = (readClient: ExecutableRedemptionReadClient) =>
  observeRoute("eearn-ember", EARN_VAULT, new AbortController().signal, undefined, { client: readClient, nowSec: NOW });
const observeLidoWith = (client: ExecutableRedemptionReadClient, observerId?: "lido-earnusd-queue", signal = new AbortController().signal, options = {}) =>
  observeRoute("earnusd-lido", lidoPin.identities.shares.address, signal, undefined, { client, nowSec: lidoPin.blockTimestamp, ...options }, observerId);
const observeLido = (overrides: Record<string, Hex | null> = {}) => observeLidoWith(lidoClient(overrides));

describe("Lido earnUSD queue observation", () => {
  it("fails closed on a pre-aborted run without accepting route facts", async () => {
    const controller = new AbortController();
    controller.abort(new Error("scheduled run aborted"));
    await expect(observeLidoWith(lidoClient(), "lido-earnusd-queue", controller.signal)).rejects.toThrow("scheduled run aborted");
  });
  it("withholds observations when the block transport fails", async () => {
    const client = lidoClient();
    client.blockNumber = async () => null;
    await expect(observeLidoWith(client, "lido-earnusd-queue")).rejects.toThrow(/block number unavailable/);
  });
  it.each([
    { delta: -MAX_AGE_SEC, admitted: true },
    { delta: -MAX_AGE_SEC - 1, admitted: false },
    { delta: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, admitted: true },
    { delta: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, admitted: false },
  ])("uses the same shared pinned-clock boundaries as capacity admission ($delta)", async ({ delta, admitted }) => {
    const client = lidoClient();
    const timestamp = lidoPin.blockTimestamp + delta;
    client.blockTimestamp = async () => timestamp;
    const result = observeLidoWith(client, "lido-earnusd-queue");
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
    await observeLidoWith(client, undefined, undefined, { rpcOptions: { chainRpcs, beforeRequest, extraRpcUrls, deadlineMs } });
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
    await expect(observeLidoWith(readClient)).rejects.toThrow(/implementation identity drift/);
  });
});

describe("specialized executable redemption observers", () => {
  it("reads from a stable block behind the latest announced Ethereum head", () => {
    expect(getStableObservationBlockNumber(BLOCK)).toBe(BLOCK - 2);
    expect(getStableObservationBlockNumber(null)).toBeNull();
  });

  it.each([
    ["eearn-ember", EARN_VAULT, "earn"],
    ["susn-noon", NOON_SUSN_VAULT, "noon"],
  ] as const)(
    "validates %s current-block freshness against wall time instead of the reserve-run start",
    async (coinId, contractAddress, clientKind) => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW * 1_000);
      // A reserve run's context clock is minutes old by the time this observer reads chain head.
      const staleRunContext: AdapterContext = { nowSec: NOW - 180 };
      try {
        const observation = await observeRoute(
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
      const observation = await observeEarn(client("earn", { earnOverrides: { withdrawAllowListCount } }));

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
    const observation = await observeEarn(client("earn", { earnOverrides: { withdrawalsPaused: true } }));

    // A paused queue is a measured pause, not an evidence gap: the zero stays
    // a measured zero and V9 keeps the no-viable-exit-path treatment.
    expect(observation).toMatchObject({ capacityRaw: 0n, routeStatus: "paused" });
    expect(observation).not.toHaveProperty("settlementBoundUnproven");
    expect(projectErc4626RedemptionTelemetry(buildExecutableRedemptionCapacityTelemetry(observation!, 100n)!))
      .toMatchObject({ capacityState: "closed", capacityUsd: 0, capacityRatioOfSupply: 0 });
  });

  it("fails eEARN closed on pinned implementation-code drift", async () => {
    await expect(
      observeRoute(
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

  it("publishes the measured idle USN with the live 7-day withdrawPeriod bound", async () => {
    const observation = await observeNoon(client("noon"));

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
    await expect(observeNoon(readClient)).rejects.toThrow(/implementation identity drift/);
  });

  it("rejects code drift on the newly reviewed Noon implementation", async () => {
    await expect(observeNoon(client("noon", { driftAddress: NOON_SUSN_VAULT_IMPL }))).rejects.toThrow(/implementation identity drift/);
  });

  it("fails susn-noon closed on withdrawal-handler pointer drift", async () => {
    await expect(observeNoon(client("noon", { handlerPointer: storageWord(USN_NOON) }))).rejects.toThrow(/withdrawal-handler pointer/);
  });

  it.each([
    { failWithdrawPeriodRead: true },
    { withdrawPeriod: 2n ** 60n },
  ] satisfies SusnNoonOverrides[])(
    "leaves the susn-noon settlement bound unknown when the live read fails or is out of range: %o",
    async (susnNoonOverrides) => {
      await expect(observeNoon(client("noon", { susnNoonOverrides }))).rejects.toThrow(/failed closed/);
    },
  );

  it("publishes a measured zero with the live bound while the noon vault is paused", async () => {
    const observation = await observeNoon(client("noon", { susnNoonOverrides: { vaultPaused: true } }));
    expect(observation).toMatchObject({ capacityRaw: 0n, routeStatus: "paused", settlementDelaySec: 604_800 });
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
  "usdfr-par-controller": FOREST,
  "monetrix-funded-queue": MONETRIX_FUNDED_QUEUE_OBSERVER,
  "saturn-v2-queue": SATURN_V2_QUEUE_OBSERVER,
  "apyusd-unlock-receipt": APYUSD_UNLOCK_RECEIPT_OBSERVER,
  "mai-base-psm-queue": MAI_PSM_OBSERVER,
  "hermetica-usdh-reserve": HERMETICA_USDH_OBSERVER,
  "onre-onyc-offer": ONYC_OBSERVER,
  "midas-mfone-instant": MF_ONE_OBSERVER,
} = EXECUTABLE_REDEMPTION_OBSERVERS;

it("pays a dollar coin from every direct observer, as the exit curve assumes", () => {
  const pegs = Object.values(EXECUTABLE_REDEMPTION_OBSERVERS).filter(({ sourceLane }) => sourceLane === "direct")
    .flatMap(({ outputAssetKeys }) => outputAssetKeys.map((key) => WORKER_TRACKED_META_BY_ID.get(key)?.flags.pegCurrency));
  expect(new Set(pegs)).toEqual(new Set(["USD"]));
});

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
  return observeRoute(descriptor.coinId, descriptor.inputContract, new AbortController().signal, undefined,
    { client: fixtureClient(fixture, options), nowSec: now }, descriptor.observerId);
}
const CASES = [
  { descriptor: FOREST, fixture: forest }, { descriptor: MONETRIX_FUNDED_QUEUE_OBSERVER, fixture: monetrix },
  { descriptor: SATURN_V2_QUEUE_OBSERVER, fixture: saturn }, { descriptor: APYUSD_UNLOCK_RECEIPT_OBSERVER, fixture: apyusd },
  { descriptor: MAI_PSM_OBSERVER, fixture: maiPsm }, { descriptor: ONYC_OBSERVER, fixture: onyc },
  { descriptor: MF_ONE_OBSERVER, fixture: mfOne },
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
      { clock: "stale", boundary: "just inside", offsetSec: MAX_AGE_SEC - 1, admitted: true },
      { clock: "stale", boundary: "just beyond", offsetSec: MAX_AGE_SEC + 1, admitted: false },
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
describe("sYUSD instant exit", () => {
  const observer = EXECUTABLE_REDEMPTION_OBSERVERS["aegis-syusd-instant"];
  const VAULT_YUSD = 11364192940396167125317076n;
  // Ethereum block 26700308 on 2026-12-24, the same on two operators.
  const fixture: Fixture = {
    block: { number: 26700308, timestamp: 1798116191, hash: "0x3dfc6d4b2151387a1144ca5660b74d993ebd465d18ac7cfba8eabeb47a266f16" },
    identities: [{
      address: observer.inputContract, codeHash: "0x1add83744891a190212182a46761ba1f14b3fbb1de86a30177bdea49be1d8812",
      implementationAddress: "0xb0c63bb1667b6e9215aee562af2957739b2676fe",
      implementationCodeHash: "0x1f30f47fe44b1fd10e2beb72e10b9667186fa3cd483431687bd04b7bc58c9187",
    }],
    calls: [],
  };
  const observeWith = (state: ClientOptions["state"] = {}) => observe(observer, fixture, { state: {
    asset: words("0x4274cd7277c7bb0806bd5fe84b9adae466a8da0a"), "total-assets": words(VAULT_YUSD), cooldown: words(604_800),
    "instant-fee": words(50), "insurance-fund": words("0x4fe78ef65bd8edded480efab030ba680646503c8"), "vault-yusd": words(VAULT_YUSD), ...state,
  } });
  it("pays the vault's YUSD at once for the live fee while the cooldown is on", async () => {
    expect(await observeWith()).toMatchObject({ capacityRaw: VAULT_YUSD, routeStatus: "open", settlementDelaySec: 0, feeBps: 50, diagnostics: { cooldownExitSec: 604_800 } });
    expect(await observeWith({ cooldown: words(0), "insurance-fund": words(0) })).toMatchObject({ capacityRaw: VAULT_YUSD, feeBps: 0 });
  });
  it("closes without a fee recipient and withholds a changed or unreadable vault", async () => {
    expect(await observeWith({ "insurance-fund": words(0) })).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
    for (const state of [{ asset: words(1) }, { "instant-fee": null }, { "instant-fee": words(10_001) }, { "total-assets": words(0) }]) {
      await expect(observeWith(state)).rejects.toThrow();
    }
  });
});
describe("native quote guards remain independent of all-in USD admission", () => {
  for (const { descriptor, fixture, pause } of [
    { descriptor: FOREST, fixture: forest, pause: "controller-paused" },
    { descriptor: APYUSD_UNLOCK_RECEIPT_OBSERVER, fixture: apyusd, pause: "vault-paused" },
  ]) {
    it(`${descriptor.coinId} retains one quote batch without inventing all-in cost evidence`, async () => {
      const client = fixtureClient(fixture);
      const multicall = vi.spyOn(client, "multicall");
      const result = await observeRoute(descriptor.coinId, descriptor.inputContract,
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
      const result = await observeRoute(descriptor.coinId, descriptor.inputContract,
        new AbortController().signal, undefined, { client, nowSec: fixture.block.timestamp + 30 }, descriptor.observerId);
      expect(result).toMatchObject({ capacityState: "closed", capacityRaw: 0n, routeStatus: "paused", allInFeeBps: null });
      expect(multicall.mock.calls.some(([calls]) => calls.some(c => c.label.startsWith("preview")))).toBe(false);
      expect(multicall.mock.calls.some(([calls]) => calls.some(c => c.label === pause))).toBe(true);
    });
  }
});
describe("USDfr exact par controller", () => {
  it("admits the post-upgrade controller while rejecting the old pin and withholding all-in capacity", async () => {
    for (const old of forestOldPins) await expect(observe(FOREST, old)).rejects.toThrow(/implementation identity drift/);
    const observation = await observe(FOREST, forest);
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
    const r = await observe(FOREST, forest);
    expect(r).toMatchObject({ capacityRaw: 313420467390n, capacityState: "measured", feeBps: 0, holderEligibility: "whitelisted-primary", underlyingDecimals: 6 });
    expect(r?.diagnostics).toMatchObject({ anyHolderCertified: false, gasCostVerified: false, gasCostReason: "kyc-holder-redemption-gas-unobserved", reserveCompositionUsedAsCapacity: false });
    expect(r?.diagnostics.quotes).toContainEqual({ inputRaw: "100000000000000000000000", outputRaw: "100000000000", burnedRaw: "100000000000000000000000", supportedByInventory: true });
    expect(r?.diagnostics.quotes).toContainEqual({ inputRaw: "1000000000000000000000000", outputRaw: "1000000000000", burnedRaw: "1000000000000000000000000", supportedByInventory: false });
  });
  for (const label of ["controller-paused", "reserve-paused", "token-paused", "usdc-paused", "reserve-blacklisted"]) {
    it(`records measured closure for ${label}`, async () => {
      expect(await observe(FOREST, forest, { state: { [label]: words(1) } })).toMatchObject({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused" });
    });
  }
  it("does not substitute physical donations for the recorded idle ledger", async () => {
    expect((await observe(FOREST, forest, { state: { physical: words(800000000000n) } }))?.capacityRaw).toBe(313420467390n);
  });
  it("closes the custodied par path when the ledger is short", async () => {
    expect(await observe(FOREST, forest, { state: { physical: words(1) } })).toMatchObject({ capacityState: "closed", capacityRaw: 0n });
    expect(await observe(FOREST, forest, { state: { "custody-shortfall": words(1) } })).toMatchObject({ capacityState: "closed" });
  });
  it("distinguishes genuine zero idle from a failed read", async () => {
    expect(await observe(FOREST, forest, { state: { idle: words(0), physical: words(0) } })).toMatchObject({ capacityState: "measured", capacityRaw: 0n, routeStatus: "open" });
  });
  it("caps the supported input by supply rather than overquoting or accepting dust", async () => {
    const r = await observe(FOREST, forest, { state: { "effective-supply": words(2000000000000n), supply: words(2000000000000n) } });
    expect(r?.capacityRaw).toBe(2n);
    await expect(observe(FOREST, forest, { state: { "effective-supply": words(1) } })).rejects.toThrow();
  });
  for (const state of [{ "controller-role": words(0) }, { "minter-role": words(0) }, { "usdc-decimals": words(18) }, { "token-decimals": words(6) }, { usdc: words(1) }, { "token-compliance": words(1) }, { modules: words(1, 2, 3) }]) {
    it("withholds capacity on authority, decimals or module drift", async () => { await expect(observe(FOREST, forest, { state })).rejects.toThrow(); });
  }
  it("closes the unratified custody arm independently of inventory", async () => {
    expect(await observe(FOREST, forest, { state: { arm: words(1, 2, 0, 1) } })).toMatchObject({ capacityState: "closed" });
  });
  it("supports ratified arm state without falsely retaining its freeze", async () => {
    expect(await observe(FOREST, forest, { state: { arm: words(1, 2, 0, 1), incident: words(2, 0) } })).toMatchObject({ capacityState: "measured" });
  });
  it("rejects underbacking and unsupported junior-draw arithmetic", async () => {
    await expect(observe(FOREST, forest, { state: { "backing-invariant": words(0) } })).rejects.toThrow();
    await expect(observe(FOREST, forest, { state: { backing: words(1) } })).rejects.toThrow();
  });
  for (const quote of [null, words(0, 0), words(1, 1)]) it("rejects missing, sub-par or mismatched same-notional quotes", async () => {
    await expect(observe(FOREST, forest, { quote })).rejects.toThrow();
  });
  it("rejects a mismatched block hash identity", async () => {
    await expect(observe(FOREST, forest, { hash: "0x1234" })).rejects.toThrow();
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
describe("MAI Base PSM queue", () => {
  it("counts only USDC left after queued requests, claimable after three days", async () => {
    const r = await observe(MAI_PSM_OBSERVER, maiPsm);
    expect(r).toMatchObject({ capacityRaw: 278_367_684_470n, capacityState: "measured", routeStatus: "open", feeBps: 30, allInFeeBps: 31, settlementDelaySec: 259_200 });
    const entry = await buildRedemptionBackstopEntry(mockD1Strict([]), "mai-qidao", getRedemptionBackstopConfig("mai-qidao")!, 11_800_000, null, maiPsm.block.timestamp + 30, {
      executableRedemptionObservation: r,
      executableObserverValuation: { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: maiPsm.block.timestamp },
    });
    expect(entry.capacityProfile?.eventualUsd).toBeCloseTo(278_367.68447, 5);
    expect(entry.capacityProfile?.immediateUsd ?? null).toBeNull();
  });
  it("drops a PSM that pauses requests or claims, or shuts down before a new request matures", async () => {
    const now = maiPsm.block.timestamp;
    for (const state of [{ "0-request-paused": words(1) }, { "0-claim-paused": words(1) }, { "0-stopped": words(1), "0-upgrade": words(now + 86_400) }]) {
      expect((await observe(MAI_PSM_OBSERVER, maiPsm, { state }))?.capacityRaw).toBe(278_367_684_470n - 89_199_229_633n);
    }
    const paused = { "0-claim-paused": words(1), "1-claim-paused": words(1), "2-claim-paused": words(1) };
    expect(await observe(MAI_PSM_OBSERVER, maiPsm, { state: paused })).toMatchObject({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused", feeBps: null });
  });
  it("caps capacity at what the yield vault can pay and rejects a changed vault or payout token", async () => {
    expect((await observe(MAI_PSM_OBSERVER, maiPsm, { state: { "1-redeemable": words(131_704_832_527n) } }))?.capacityRaw).toBe(278_367_684_470n - 93_166_241_286n + 1n);
    for (const label of ["0-gem", "2-usdc"]) await expect(observe(MAI_PSM_OBSERVER, maiPsm, { state: { [label]: words(1) } })).rejects.toThrow("identity drift");
  });
});
describe("Midas mF-ONE instant vault", () => {
  const limit = 200_000n * 10n ** 18n;
  it("publishes the daily limit after the fee, not the larger funding behind it", async () => {
    const full = await observe(MF_ONE_OBSERVER, mfOne, { state: { "vault-daily-used": words(0) } });
    expect(full).toMatchObject({ capacityState: "measured", routeStatus: "open", feeBps: 100, allInFeeBps: 101, settlementDelaySec: 0, holderEligibility: "whitelisted-primary" });
    const rate = BigInt(full!.diagnostics!.rateRaw as string);
    expect(full!.capacityRaw).toBe(limit * rate / 10n ** 30n * 99n / 100n);
    expect(await observe(MF_ONE_OBSERVER, mfOne, { state: { "vault-daily-used": words(limit) } })).toMatchObject({ capacityRaw: 0n, capacityState: "measured", routeStatus: "degraded" });
  });
  it.each([
    ["vault mTBILL", { "vault-mtbill": words(0) }], ["mTBILL vault pause", { "mtbill-paused": words(1) }], ["USTB balance", { "mtbill-ustb": words(0) }],
    ["USTB fee", { "ustb-fee": words(5) }], ["withdrawn fee waiver", { "mtbill-fee-waived": words(0) }],
  ])("measures zero when the funding chain breaks at %s", async (_, state) => {
    expect((await observe(MF_ONE_OBSERVER, mfOne, { state: { ...state, "mtbill-usdc": words(0), "vault-usdc": words(0) } }))!.capacityRaw).toBe(0n);
  });
  it("closes on a function pause and withholds a failed read or a changed price feed", async () => {
    expect(await observe(MF_ONE_OBSERVER, mfOne, { state: { "vault-instant-paused": words(1) } })).toMatchObject({ capacityState: "closed", routeStatus: "paused" });
    await expect(observe(MF_ONE_OBSERVER, mfOne, { state: { "vault-daily-used": null } })).rejects.toThrow("vault-daily-used unavailable");
    await expect(observe(MF_ONE_OBSERVER, mfOne, { state: { "vault-nav-feed": words(1) } })).rejects.toThrow("identity drift");
  });
});
describe("OnRe ONyc offer on Ethereum", () => {
  const quote = (size: number, out: bigint) => words(1_179_246_125n, BigInt(size) * 10n ** 9n, 0, 0, out, 0, 0);
  it("keeps part basis points up to the 200 bps limit, gas included", async () => {
    const at = (haircutBps: number) => ({ "preview-10000": quote(10_000, BigInt(Math.floor(11_792_461_250 * (1 - haircutBps / 10_000)))), "preview-25000": null });
    expect(await observe(ONYC_OBSERVER, onyc, { state: at(198.4) })).toMatchObject({ routeStatus: "open", feeBps: 198.41, allInFeeBps: 199.41 });
    expect(await observe(ONYC_OBSERVER, onyc, { state: at(199.1) })).toMatchObject({ routeStatus: "degraded", capacityRaw: 0n, feeBps: 199.11 });
  });
  it("stops at the first rejected or too costly size", async () => {
    expect(await observe(ONYC_OBSERVER, onyc, { state: { "preview-100000": null } })).toMatchObject({ diagnostics: { saleOnyc: 50_000 } });
    expect(await observe(ONYC_OBSERVER, onyc, { state: { "preview-10000": quote(10_000, 11_000_000_000n) } })).toMatchObject({ capacityRaw: 0n, capacityState: "measured", routeStatus: "degraded" });
  });
  it("withholds evidence when the smallest sale has no quote or a quote exceeds value or vault", async () => {
    await expect(observe(ONYC_OBSERVER, onyc, { state: { "preview-10000": null } })).rejects.toThrow("preview-10000 unavailable");
    await expect(observe(ONYC_OBSERVER, onyc, { state: { "preview-10000": quote(10_000, 11_792_461_251n) } })).rejects.toThrow("reconcile");
    await expect(observe(ONYC_OBSERVER, onyc, { state: { "vault-usdg": words(1) } })).rejects.toThrow("reconcile");
  });
  it("closes on the kill switch without quoting", async () => {
    expect(await observe(ONYC_OBSERVER, onyc, { state: { app: words(1, 0, 0) }, quote: null })).toMatchObject({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused" });
  });
});
describe("Hermetica USDh reserve on Stacks", () => {
  const hash = `0x${"ab".repeat(32)}` as const;
  const uint = (value: number) => `01${value.toString(16).padStart(32, "0")}`;
  // The custody contract as read on 2026-12-24.
  const CUSTODY = "0a06162a554e032dff998a8882a98229fd214c54e2516f1672656465656d696e672d726573657276652d76312d32";
  const wallet = (adjustment: number, approved = true, custody = approved ? CUSTODY : "09") =>
    `0x0c000000050b626c6f636b2d64656c6179${uint(10)}0f637573746f64792d61646472657373${custody}066d696e746572030e70726963652d736c697070616765${uint(adjustment)}0872656465656d6572${approved ? "03" : "04"}`;
  const baseValues: Record<string, string> = {
    "get-balance": `0x07${uint(8_547_877_507)}`, "check-is-enabled": "0x0703", "get-redeem-enabled": "0x03",
    "get-contract-active": "0x03", "check-is-supported-asset": "0x03", "get-redeem-fee": `0x${uint(0)}`, "get-whitelist": wallet(0),
  };
  const obsUsdh = (client: ExecutableRedemptionReadClient, rpcOptions?: EvmRpcOptions) =>
    observeRoute("usdh-hermetica", HERMETICA_USDH_OBSERVER.inputContract, new AbortController().signal, undefined, { client, nowSec: NOW, rpcOptions }, "hermetica-usdh-reserve");
  let active = 0, peak = 0;
  const read = (overrides: Record<string, string | null> = {}) => {
    const values: Record<string, string | null> = { ...baseValues, ...overrides };
    return obsUsdh({
      blockNumber: async () => BLOCK, blockTimestamp: async () => NOW, blockHeader: async () => ({ number: BLOCK, timestamp: NOW, hash }),
      codeHash: async () => null, storage: async () => null, multicall: async () => null,
      clarityCall: async (_contract, name, _args, pin) => {
        expect(pin).toBe(hash);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return values[name]!;
      },
    });
  };
  it("measures the USDCx reserve and the highest cost among approved wallets", async () => {
    expect(await read()).toMatchObject({ capacityRaw: 8_547_877_507n, capacityState: "measured", routeStatus: "open", settlementDelaySec: 0, feeBps: 0, allInFeeBps: 1 });
    expect(peak).toBe(1);
    // The contract's fee is a share of the wallet's price adjustment: 5% of 10 bps, rounded up.
    expect(await read({ "get-redeem-fee": `0x${uint(500)}`, "get-whitelist": wallet(10) })).toMatchObject({ feeBps: 11, allInFeeBps: 12 });
    expect(await read({ "get-redeem-fee": `0x${uint(500)}` })).toMatchObject({ feeBps: 0, allInFeeBps: 1 });
  });
  it("records a switched-off route as closed and an empty reserve as a measured zero", async () => {
    for (const off of [{ "check-is-enabled": `0x08${uint(1004)}` }, { "get-redeem-enabled": "0x04" }, { "check-is-supported-asset": "0x04" }] as Record<string, string>[]) {
      expect(await read(off)).toMatchObject({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused" });
    }
    expect(await read({ "get-balance": `0x07${uint(0)}` })).toMatchObject({ capacityRaw: 0n, capacityState: "measured", routeStatus: "degraded" });
  });
  it("withholds evidence on any failed read, retired contracts or withdrawn approvals", async () => {
    for (const name of ["get-balance", "check-is-enabled", "get-redeem-enabled", "get-contract-active", "check-is-supported-asset", "get-redeem-fee", "get-whitelist"]) {
      await expect(read({ [name]: null }), name).rejects.toThrow("unavailable");
      await expect(read({ [name]: "0x09" }), name).rejects.toThrow("malformed");
    }
    for (const bad of ["0x08", `0x08${uint(1006)}`, `0x08${uint(1004)}00`]) await expect(read({ "check-is-enabled": bad })).rejects.toThrow("malformed protocol state");
    for (const custody of ["0a0", "0a05", CUSTODY.slice(0, -2), CUSTODY.replace("0a06", "0a07"), CUSTODY.replace("1672", "1772"), CUSTODY.replace("1672", "16ff")]) await expect(read({ "get-whitelist": wallet(0, true, custody) })).rejects.toThrow("malformed redeemer");
    await expect(read({ "get-whitelist": `0x08${wallet(0).slice(2)}` })).rejects.toThrow("malformed redeemer");
    await expect(read({ "get-contract-active": "0x04" })).rejects.toThrow("inactive");
    await expect(read({ "get-whitelist": wallet(0, false) })).rejects.toThrow("approved");
  });
  describe("Hiro transport", () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    const HIRO = "https://api.hiro.so/extended/v2/blocks", rs = (s: number) => new Response("", { status: s });
    const j = (b: unknown) => new Response(JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
    const stub = (ov?: (u: string, n: number) => Response | Promise<Response> | null) => {
      vi.spyOn(abort, "sleepWithSignal").mockResolvedValue();
      const hits = new Map<string, number>(), fn = vi.fn(async (i: RequestInfo | URL) => {
        const u = String(i), n = (hits.get(u) ?? 0) + 1; hits.set(u, n);
        const r = ov?.(u, n); if (r) return r;
        if (u === `${HIRO}/latest`) return j({ canonical: true, height: BLOCK + 2, block_time: NOW + 10, index_block_hash: `0x${"cd".repeat(32)}` });
        if (u === `${HIRO}/${BLOCK}`) return j({ canonical: true, height: BLOCK, block_time: NOW, index_block_hash: hash });
        const k = u.match(/\/call-read\/[^/]+\/[^/]+\/([^?]+)/)?.[1];
        return k && u.endsWith(`?tip=${hash.slice(2)}`) && baseValues[k] ? j({ okay: true, result: baseValues[k] }) : rs(404);
      });
      vi.stubGlobal("fetch", fn); return fn;
    };
    it("lags 2, caches BlockSchema to 2 GETs, uses 20s/4s budget and retries 429/503", async () => {
      vi.spyOn(Date, "now").mockReturnValue(NOW * 1_000);
      const c = createStacksReadClient(), spy = vi.spyOn(c, "blockNumber");
      const m1 = stub((u, n) => n === 1 && (u === `${HIRO}/${BLOCK}` || u.includes("/get-balance?")) ? rs(u.startsWith(HIRO) ? 503 : 429) : null);
      expect(await obsUsdh(c)).toMatchObject({ blockNumber: BLOCK, sourceTimestamp: NOW, capacityRaw: 8_547_877_507n, diagnostics: { observedBlockHash: hash } });
      expect([spy.mock.calls[0][0], m1.mock.calls.filter(([u]) => String(u).startsWith(HIRO)).length]).toEqual([expect.objectContaining({ timeoutMs: 4_000, deadlineMs: NOW * 1_000 + 20_000 }), 3]);
      const m2 = stub(); await obsUsdh(createStacksReadClient());
      expect(m2.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(HIRO))).toEqual([`${HIRO}/latest`, `${HIRO}/${BLOCK}`]);
    });
    it("keeps the last HTTP failure when the retry misses its deadline", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
      stub(() => rs(429));
      vi.mocked(abort.sleepWithSignal).mockImplementationOnce(async () => { clock.mockReturnValue(NOW * 1000 + 1000); });
      await expect(obsUsdh(createStacksReadClient(), { deadlineMs: NOW * 1000 + 1000 })).rejects.toThrow("deadline after http-429");
    });
    it.each([
      [() => rs(404), "http-404", 1], [() => rs(500), "http-500", 3], [() => rs(429), "http-429", 3],
      [() => j({ okay: false }), "schema", 1], [() => Promise.reject(new DOMException("x", "TimeoutError")), "timeout", 3], [null, "deadline", 0],
    ] as const)("fails closed (%s)", async (f, r, n) => {
      const m = stub(f ? (u) => u.includes("/get-balance?") ? f() : null : undefined);
      await expect(obsUsdh(createStacksReadClient(), f ? undefined : { deadlineMs: Date.now() - 1 })).rejects.toThrow(`${f ? "get-balance" : "block number"} unavailable (${r})`);
      expect(m.mock.calls.filter(([u]) => !f || String(u).includes("/get-balance?"))).toHaveLength(n);
    });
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
      { executableRedemptionObservation: { ...observation!, allInFeeBps: 15, sourceTimestamp: now - MAX_AGE_SEC - 1 } },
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
