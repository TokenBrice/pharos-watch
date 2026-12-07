import {
  BaseError,
  ExecutionRevertedError,
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  keccak256,
  parseAbi,
  parseEther,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import {
  memoizeRead,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
  type ScenarioCheckVerdict,
  type ScenarioReadClient,
} from "./context";

const SUSDE_ABI = parseAbi([
  "function asset() view returns (address)",
  "function silo() view returns (address)",
  "function owner() view returns (address)",
  "function cooldownDuration() view returns (uint24)",
  "function MAX_COOLDOWN_DURATION() view returns (uint24)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function getUnvestedAmount() view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function addToBlacklist(address target, bool isFullBlacklisting)",
  "function setCooldownDuration(uint24 duration)",
  "function redistributeLockedAmount(address from, address to)",
  "function rescueTokens(address token, uint256 amount, address to)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
  "function cooldownShares(uint256 shares) returns (uint256)",
]);

const USDE_ABI = parseAbi([
  "function owner() view returns (address)",
  "function minter() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);

const TIMELOCK_ABI = parseAbi([
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function isWhitelisted(address target, bytes4 selector) view returns (bool)",
]);

const SAFE_ABI = parseAbi([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
]);

const GUARD_ABI = parseAbi([
  "function owner() view returns (address)",
  "function allowedSafes(address safe) view returns (bool)",
  "function executorWhitelist(address executor) view returns (bool)",
]);

const MINTING_ABI = parseAbi([
  "function globalConfig() view returns (uint128 globalMaxMintPerBlock, uint128 globalMaxRedeemPerBlock)",
]);

const CURVE_ABI = parseAbi([
  "function coins(uint256 i) view returns (address)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);

const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

const ROLE_EVENTS = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);

const WHITELIST_EVENT = parseAbi([
  "event ExecutorWhitelistUpdated(address indexed caller, address indexed executor, bool isWhitelisted)",
]);

const ROLES = {
  DEFAULT_ADMIN_ROLE: zeroHash,
  BLACKLIST_MANAGER_ROLE: keccak256(toHex("BLACKLIST_MANAGER_ROLE")),
  FULL_RESTRICTED_STAKER_ROLE: keccak256(toHex("FULL_RESTRICTED_STAKER_ROLE")),
  PROPOSER_ROLE: keccak256(toHex("PROPOSER_ROLE")),
  CANCELLER_ROLE: keccak256(toHex("CANCELLER_ROLE")),
  EXECUTOR_ROLE: keccak256(toHex("EXECUTOR_ROLE")),
  WHITELISTED_EXECUTOR_ROLE: keccak256(toHex("WHITELISTED_EXECUTOR_ROLE")),
} as const;

const SELECTORS = {
  setCooldownDuration: toFunctionSelector("setCooldownDuration(uint24)"),
  redistributeLockedAmount: toFunctionSelector("redistributeLockedAmount(address,address)"),
  addToBlacklist: toFunctionSelector("addToBlacklist(address,bool)"),
  grantRole: toFunctionSelector("grantRole(bytes32,address)"),
  setMinter: toFunctionSelector("setMinter(address)"),
} as const;

const SENTINEL = "0x0000000000000000000000000000000000000001" as const;
const UNPRIVILEGED_PROBE = "0x000000000000000000000000000000000000dead" as const;
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" as const;
const EIP1967_SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;
const ZERO_WORD = `0x${"0".repeat(64)}`;
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as const;
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7" as const;
const WAD = 10n ** 18n;
const MAX_COOLDOWN_SEC = 7_776_000n;
const TIMELOCK_DELAY_SEC = 86_400n;
// Historical FULL_RESTRICTED_STAKER_ROLE address redistributed at Ethereum block 24,240,865.
const HISTORICAL_RESTRICTED_PROBE = "0xc49baa52fb20f3d206ca480a5793c97e2f5c386b" as const;

const REVIEWED_BLACKLIST_EOAS: readonly Address[] = [
  "0x21f9236e8ee76474284fe8cde6ece6c8d19d781e",
  "0x49e9f81a5ce0d492799c14049aef12df7bc955fe",
];

const REVIEWED_TIMELOCK_EXECUTORS: readonly Address[] = [
  "0x352040dc5f272563a2d6e0ef7abcd567a7440e8f",
  "0x3b0aaf6e6fcd4a7ceef8c92c32dfea9e64dc1862",
  "0xa07591b02fbd07d03df21ed9a574f058bf45c344",
];

const REVIEWED_GUARD_RELAYERS: readonly Address[] = [
  "0x352040dc5f272563a2d6e0ef7abcd567a7440e8f",
  "0x3d5edb98650537b273e91aa5d873e0280d439e07",
  "0xa07591b02fbd07d03df21ed9a574f058bf45c344",
];

const NAV_FIGURE = "sUSDe NAV exchange rate";
const BACKING_FIGURE = "USDe backing inside sUSDe vault";
const THRESHOLD_FIGURE = "Governance Safe threshold (24h timelock)";
const QUOTES_FIGURE = "Payout for 9M USDe in three sampled pools";
const CONCENTRATION_EXPOSURE = "Concentrated DeFi and bridge holders";

function baseline(context: ScenarioCheckContext, id: string): bigint {
  const block = context.record.falsifiers.find((entry) => entry.id === id)?.checkedAtBlock;
  if (block == null) throw new Error(`No recorded baseline block for ${id}`);
  return BigInt(block);
}

function sourcePin(context: ScenarioCheckContext, sourceId: string): bigint {
  const block = context.record.sources.find((entry) => entry.id === sourceId)?.block;
  if (block == null) throw new Error(`No recorded source block for ${sourceId}`);
  return BigInt(block);
}

function isRevertError(error: unknown): boolean {
  if (error instanceof BaseError && error.walk((cause) => cause instanceof ExecutionRevertedError)) {
    return true;
  }
  return error instanceof Error && ExecutionRevertedError.nodeMessage.test(error.message);
}

async function simulateCall(
  client: ScenarioReadClient,
  params: { account: Address; to: Address; data: Hex; blockNumber: bigint },
): Promise<{ ok: true; data: Hex | undefined } | { ok: false; reverted: true; reason: string }> {
  try {
    const result = await client.call(params);
    return { ok: true, data: result.data };
  } catch (error) {
    if (isRevertError(error)) {
      return { ok: false, reverted: true, reason: error instanceof Error ? error.message : String(error) };
    }
    throw error;
  }
}

async function codeHash(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<Hex> {
  const { client } = requireScenarioChain(context);
  const address = scenarioSourceAddress(context.record, sourceId);
  return memoizeRead(context, `susde-code:1:${sourceId}:${blockNumber}`, async () => {
    const bytecode = await client.getBytecode({ address, blockNumber });
    if (typeof bytecode !== "string" || bytecode === "0x" || bytecode.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(bytecode)) {
      throw new Error(`No valid runtime bytecode for ${sourceId} at ${blockNumber}`);
    }
    return keccak256(bytecode as Hex);
  });
}

async function addressCodeBytes(context: ScenarioCheckContext, address: Address, blockNumber: bigint): Promise<number> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `susde-code-bytes:1:${address.toLowerCase()}:${blockNumber}`, async () => {
    // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
    const bytecode = await client.getBytecode({ address, blockNumber });
    if (bytecode === undefined || bytecode === "0x") return 0;
    if (typeof bytecode !== "string" || !/^0x[0-9a-fA-F]+$/.test(bytecode) || bytecode.length % 2 !== 0) {
      throw new Error(`Malformed or missing bytecode for ${address} at ${blockNumber}`);
    }
    return (bytecode.length - 2) / 2;
  });
}

async function readStorageWord32(
  context: ScenarioCheckContext,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context);
  const word = await client.getStorageAt({ address, slot, blockNumber });
  if (!word || !/^0x[0-9a-fA-F]{64}$/.test(word)) {
    throw new Error(`Storage word unavailable or malformed at ${address} slot ${slot} block ${blockNumber}`);
  }
  return word.toLowerCase() as Hex;
}

async function safeGuardAddress(context: ScenarioCheckContext): Promise<Address> {
  const { blockNumber } = requireScenarioChain(context);
  const safe = scenarioSourceAddress(context.record, "safe");
  return memoizeRead(context, `susde-safe-guard:1:${blockNumber}:${safe.toLowerCase()}`, async () => {
    const word = await readStorageWord32(context, safe, GUARD_SLOT, blockNumber);
    if (!/^0x0{24}[0-9a-f]{40}$/.test(word)) {
      throw new Error(`Safe guard storage word malformed: ${word}`);
    }
    return `0x${word.slice(-40)}` as Address;
  });
}

function safeThreshold(context: ScenarioCheckContext): Promise<bigint> {
  const { client, blockNumber } = requireScenarioChain(context);
  const safe = scenarioSourceAddress(context.record, "safe");
  return memoizeRead(context, `susde-safe-threshold:1:${blockNumber}:${safe.toLowerCase()}`, () =>
    client.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold", blockNumber }));
}

interface VaultSnapshot {
  totalAssets: bigint;
  unvested: bigint;
  vaultUsdeBalance: bigint;
  siloUsdeBalance: bigint;
  totalSupply: bigint;
  shareRate: bigint;
  usdeTotalSupply: bigint;
}

function vaultSnapshot(context: ScenarioCheckContext, blockNumber: bigint): Promise<VaultSnapshot> {
  const { client } = requireScenarioChain(context);
  const susde = scenarioSourceAddress(context.record, "susde");
  const silo = scenarioSourceAddress(context.record, "silo");
  const usde = scenarioSourceAddress(context.record, "token");
  return memoizeRead(context, `susde-vault:1:${blockNumber}`, async () => {
    const [totalAssets, unvested, vaultUsdeBalance, siloUsdeBalance, totalSupply, shareRate, usdeTotalSupply] =
      await Promise.all([
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "totalAssets", blockNumber }),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "getUnvestedAmount", blockNumber }),
        client.readContract({ address: usde, abi: USDE_ABI, functionName: "balanceOf", args: [susde], blockNumber }),
        client.readContract({ address: usde, abi: USDE_ABI, functionName: "balanceOf", args: [silo], blockNumber }),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "convertToAssets", args: [WAD], blockNumber }),
        client.readContract({ address: usde, abi: USDE_ABI, functionName: "totalSupply", blockNumber }),
      ]);
    return { totalAssets, unvested, vaultUsdeBalance, siloUsdeBalance, totalSupply, shareRate, usdeTotalSupply };
  });
}

async function replayRoleChanges(
  client: ScenarioReadClient,
  address: Address,
  fromBlock: bigint,
  toBlock: bigint,
  filterRoles: ReadonlySet<string>,
): Promise<{ block: string; event: string; role: string; account: string; sender: string }[]> {
  const changes: { block: string; event: string; role: string; account: string; sender: string }[] = [];
  for (let start = fromBlock; start <= toBlock; start += 10_000n) {
    const end = start + 9_999n < toBlock ? start + 9_999n : toBlock;
    let logs;
    try {
      logs = await client.getLogs({ address, events: ROLE_EVENTS, fromBlock: start, toBlock: end, strict: true });
    } catch (error) {
      throw new Error(`Missing RoleGranted/RoleRevoked history for ${address} in blocks ${start}-${end}: ${error instanceof Error ? error.message : String(error)}`);
    }
    logs.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex));
    for (const log of logs) {
      if (log.removed) throw new Error(`Removed role log at ${address} block ${log.blockNumber}`);
      const role = log.args.role.toLowerCase();
      if (!filterRoles.has(role)) continue;
      changes.push({
        block: log.blockNumber.toString(),
        event: log.eventName,
        role,
        account: log.args.account.toLowerCase(),
        sender: log.args.sender.toLowerCase(),
      });
    }
  }
  return changes;
}

function roundScaled(value: bigint, decimals: number, fractionDigits: number): string {
  const shift = decimals - fractionDigits;
  if (shift < 0) throw new Error(`Invalid rounding shift ${shift}`);
  const divisor = 10n ** BigInt(shift);
  const rounded = (value + divisor / 2n) / divisor;
  const formatted = formatUnits(rounded, fractionDigits);
  const [whole, fraction = ""] = formatted.split(".");
  return fractionDigits > 0 ? `${whole}.${fraction.padEnd(fractionDigits, "0")}` : whole!;
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "blacklist-eoa-instant-freeze",
    label: "Code-less BLACKLIST_MANAGER_ROLE EOAs retain immediate full-freeze authority",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const oftAdapter = scenarioSourceAddress(context.record, "oft-adapter");
      const eoaResults = await Promise.all(
        REVIEWED_BLACKLIST_EOAS.map(async (eoa) => {
          const [bytes, hasRole, sim] = await Promise.all([
            addressCodeBytes(context, eoa, blockNumber),
            client.readContract({
              address: susde, abi: SUSDE_ABI, functionName: "hasRole",
              args: [ROLES.BLACKLIST_MANAGER_ROLE, eoa], blockNumber,
            }),
            simulateCall(client, {
              account: eoa,
              to: susde,
              data: encodeFunctionData({ abi: SUSDE_ABI, functionName: "addToBlacklist", args: [oftAdapter, true] }),
              blockNumber,
            }),
          ]);
          return {
            address: eoa,
            codeBytes: bytes,
            hasRole,
            addToBlacklistSucceeded: sim.ok,
            activeImmediateEoa: bytes === 0 && hasRole && sim.ok,
          };
        }),
      );
      const unprivSim = await simulateCall(client, {
        account: UNPRIVILEGED_PROBE,
        to: susde,
        data: encodeFunctionData({ abi: SUSDE_ABI, functionName: "addToBlacklist", args: [oftAdapter, true] }),
        blockNumber,
      });
      const anyActiveEoa = eoaResults.some((entry) => entry.activeImmediateEoa);
      return {
        verdict: anyActiveEoa && !unprivSim.ok ? "holds" : "changed",
        recorded: {
          minimumActiveCodelessBlacklistEoas: 1,
          reviewedEoas: [...REVIEWED_BLACKLIST_EOAS],
          unprivilegedReverts: true,
        },
        observed: {
          eoas: eoaResults,
          unprivilegedReverted: !unprivSim.ok,
        },
        reason: "Tests whether at least one reviewed code-less EOA can still assign FULL_RESTRICTED_STAKER_ROLE in one zero-delay transaction while an unprivileged caller reverts.",
      };
    },
  },
  {
    id: "timelock-cooldown-and-confiscation",
    label: "Timelock retains DEFAULT_ADMIN_ROLE with 90-day cooldown and confiscation paths",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const timelock = scenarioSourceAddress(context.record, "timelock");
      const safe = scenarioSourceAddress(context.record, "safe");
      const [owner, isDefaultAdmin, maxCooldown, probeRestricted] = await Promise.all([
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "owner", blockNumber }),
        client.readContract({
          address: susde, abi: SUSDE_ABI, functionName: "hasRole",
          args: [ROLES.DEFAULT_ADMIN_ROLE, timelock], blockNumber,
        }),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "MAX_COOLDOWN_DURATION", blockNumber }),
        client.readContract({
          address: susde, abi: SUSDE_ABI, functionName: "hasRole",
          args: [ROLES.FULL_RESTRICTED_STAKER_ROLE, HISTORICAL_RESTRICTED_PROBE], blockNumber,
        }),
      ]);
      const setCooldownData = encodeFunctionData({
        abi: SUSDE_ABI, functionName: "setCooldownDuration", args: [Number(MAX_COOLDOWN_SEC)],
      });
      const [cooldownAdminSim, cooldownUnprivSim] = await Promise.all([
        simulateCall(client, { account: timelock, to: susde, data: setCooldownData, blockNumber }),
        simulateCall(client, { account: UNPRIVILEGED_PROBE, to: susde, data: setCooldownData, blockNumber }),
      ]);
      if (!probeRestricted) {
        return {
          verdict: "unavailable",
          recorded: { probeAddress: HISTORICAL_RESTRICTED_PROBE, probeRestricted: true },
          observed: {
            owner: owner.toLowerCase(),
            isDefaultAdmin,
            maxCooldownSeconds: maxCooldown.toString(),
            cooldownAdminSucceeded: cooldownAdminSim.ok,
            probeRestricted,
          },
          reason: "Historical restricted probe address no longer holds FULL_RESTRICTED_STAKER_ROLE; select another restricted address before evaluating redistributeLockedAmount.",
        };
      }
      const redistributeData = encodeFunctionData({
        abi: SUSDE_ABI, functionName: "redistributeLockedAmount", args: [HISTORICAL_RESTRICTED_PROBE, safe],
      });
      const [redistAdminSim, redistUnprivSim] = await Promise.all([
        simulateCall(client, { account: timelock, to: susde, data: redistributeData, blockNumber }),
        simulateCall(client, { account: UNPRIVILEGED_PROBE, to: susde, data: redistributeData, blockNumber }),
      ]);
      const holds =
        owner.toLowerCase() === timelock.toLowerCase() &&
        isDefaultAdmin &&
        BigInt(maxCooldown) === MAX_COOLDOWN_SEC &&
        cooldownAdminSim.ok &&
        !cooldownUnprivSim.ok &&
        redistAdminSim.ok &&
        !redistUnprivSim.ok;
      return {
        verdict: holds ? "holds" : "changed",
        recorded: {
          owner: timelock.toLowerCase(),
          isDefaultAdmin: true,
          maxCooldownSeconds: MAX_COOLDOWN_SEC.toString(),
          cooldownAdminSucceeded: true,
          cooldownUnprivReverted: true,
          redistributeAdminSucceeded: true,
          redistributeUnprivReverted: true,
        },
        observed: {
          owner: owner.toLowerCase(),
          isDefaultAdmin,
          maxCooldownSeconds: maxCooldown.toString(),
          cooldownAdminSucceeded: cooldownAdminSim.ok,
          cooldownUnprivReverted: !cooldownUnprivSim.ok,
          redistributeAdminSucceeded: redistAdminSim.ok,
          redistributeUnprivReverted: !redistUnprivSim.ok,
        },
        reason: "Verifies that EthenaTimelockController still owns StakedUSDeV2 and can both restore a 90-day cooldown and confiscate restricted shares.",
      };
    },
  },
  {
    id: "shared-governance-proposer-route",
    label: "Governance Safe retains timelock proposer access, 5-signature threshold and guard allowlist",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const timelock = scenarioSourceAddress(context.record, "timelock");
      const safe = scenarioSourceAddress(context.record, "safe");
      const guard = scenarioSourceAddress(context.record, "guard");
      const pin = baseline(context, "shared-governance-proposer-route");
      const [observedGuard, baselineGuardCode, currentGuardCode] = await Promise.all([
        safeGuardAddress(context),
        codeHash(context, "guard", pin),
        codeHash(context, "guard", blockNumber),
      ]);
      if (observedGuard !== guard.toLowerCase() || currentGuardCode !== baselineGuardCode) {
        return {
          verdict: "unavailable",
          recorded: { guard: guard.toLowerCase(), guardCode: baselineGuardCode },
          observed: { guard: observedGuard, guardCode: currentGuardCode },
          reason: "Safe guard address or runtime changed; review its allowlist semantics before deciding whether the governance Safe can still propose.",
        };
      }
      const [hasProposer, threshold, safeAllowed] = await Promise.all([
        client.readContract({
          address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole",
          args: [ROLES.PROPOSER_ROLE, safe], blockNumber,
        }),
        safeThreshold(context),
        client.readContract({
          address: guard, abi: GUARD_ABI, functionName: "allowedSafes", args: [safe], blockNumber,
        }),
      ]);
      return {
        verdict: hasProposer && threshold <= 5n && safeAllowed ? "holds" : "changed",
        recorded: { hasProposer: true, maxThreshold: "5", safeAllowed: true },
        observed: { hasProposer, threshold: threshold.toString(), safeAllowed },
      };
    },
  },
  {
    id: "parent-usde-wrapper-dependency",
    label: "StakedUSDeV2 retains Ethereum USDe as asset() and shares the USDe owner timelock",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const usde = scenarioSourceAddress(context.record, "token");
      const timelock = scenarioSourceAddress(context.record, "timelock");
      const [asset, usdeOwner] = await Promise.all([
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "asset", blockNumber }),
        client.readContract({ address: usde, abi: USDE_ABI, functionName: "owner", blockNumber }),
      ]);
      const recorded = { asset: usde.toLowerCase(), usdeOwner: timelock.toLowerCase() };
      const observed = { asset: asset.toLowerCase(), usdeOwner: usdeOwner.toLowerCase() };
      return {
        verdict: observed.asset === recorded.asset && observed.usdeOwner === recorded.usdeOwner ? "holds" : "changed",
        recorded,
        observed,
      };
    },
  },
  {
    id: "susde-cooldown-mode",
    label: "Pinned zero-second cooldown mode and ERC-4626 direct redemption behavior",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const oftAdapter = scenarioSourceAddress(context.record, "oft-adapter");
      const [cooldownDuration, maxCooldown] = await Promise.all([
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "cooldownDuration", blockNumber }),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "MAX_COOLDOWN_DURATION", blockNumber }),
      ]);
      const [redeemSim, cooldownSharesSim] = await Promise.all([
        simulateCall(client, {
          account: oftAdapter,
          to: susde,
          data: encodeFunctionData({ abi: SUSDE_ABI, functionName: "redeem", args: [WAD, oftAdapter, oftAdapter] }),
          blockNumber,
        }),
        simulateCall(client, {
          account: oftAdapter,
          to: susde,
          data: encodeFunctionData({ abi: SUSDE_ABI, functionName: "cooldownShares", args: [WAD] }),
          blockNumber,
        }),
      ]);
      const holds =
        BigInt(cooldownDuration) === 0n &&
        BigInt(maxCooldown) === MAX_COOLDOWN_SEC &&
        redeemSim.ok &&
        !cooldownSharesSim.ok;
      return {
        verdict: holds ? "holds" : "changed",
        recorded: {
          cooldownDurationSeconds: "0",
          maxCooldownDurationSeconds: MAX_COOLDOWN_SEC.toString(),
          directRedeemSucceeded: true,
          cooldownSharesReverted: true,
        },
        observed: {
          cooldownDurationSeconds: cooldownDuration.toString(),
          maxCooldownDurationSeconds: maxCooldown.toString(),
          directRedeemSucceeded: redeemSim.ok,
          cooldownSharesReverted: !cooldownSharesSim.ok,
        },
        reason: "When cooldownDuration is 0, ERC-4626 redeem/withdraw succeed immediately and cooldownShares/cooldownAssets revert; raising cooldownDuration above 0 flips the contract to USDeSilo cooldown mode.",
      };
    },
  },
  {
    id: "susde-runtime-and-silo",
    label: "StakedUSDeV2, USDeSilo and USDe runtime bytecode, silo pointer and zero EIP-1967 slots",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "susde-runtime-and-silo");
      const susde = scenarioSourceAddress(context.record, "susde");
      const expectedSilo = scenarioSourceAddress(context.record, "silo").toLowerCase();
      const [
        recSusdeCode, curSusdeCode,
        recSiloCode, curSiloCode,
        recTokenCode, curTokenCode,
        observedSilo,
        implSlot, adminSlot, beaconSlot,
      ] = await Promise.all([
        codeHash(context, "susde", pin),
        codeHash(context, "susde", blockNumber),
        codeHash(context, "silo", pin),
        codeHash(context, "silo", blockNumber),
        codeHash(context, "token", pin),
        codeHash(context, "token", blockNumber),
        client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "silo", blockNumber }),
        readStorageWord32(context, susde, EIP1967_SLOTS.implementation, blockNumber),
        readStorageWord32(context, susde, EIP1967_SLOTS.admin, blockNumber),
        readStorageWord32(context, susde, EIP1967_SLOTS.beacon, blockNumber),
      ]);
      const recorded = {
        susdeCode: recSusdeCode,
        siloCode: recSiloCode,
        tokenCode: recTokenCode,
        silo: expectedSilo,
        eip1967AllZero: true,
      };
      const observed = {
        susdeCode: curSusdeCode,
        siloCode: curSiloCode,
        tokenCode: curTokenCode,
        silo: observedSilo.toLowerCase(),
        eip1967AllZero: implSlot === ZERO_WORD && adminSlot === ZERO_WORD && beaconSlot === ZERO_WORD,
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
      };
    },
  },
  {
    id: "susde-role-roster",
    label: "StakedUSDeV2 BLACKLIST_MANAGER_ROLE roster and post-baseline role logs",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "susde-role-roster");
      if (blockNumber < pin) {
        return { verdict: "unavailable", reason: "Run block predates the reviewed BLACKLIST_MANAGER_ROLE baseline" };
      }
      const susde = scenarioSourceAddress(context.record, "susde");
      const safe = scenarioSourceAddress(context.record, "safe").toLowerCase() as Address;
      const expectedRoster = [...REVIEWED_BLACKLIST_EOAS, safe].map((a) => a.toLowerCase()).sort();
      const [flags, eoaBytes, changes] = await Promise.all([
        Promise.all(expectedRoster.map((addr) =>
          client.readContract({
            address: susde, abi: SUSDE_ABI, functionName: "hasRole",
            args: [ROLES.BLACKLIST_MANAGER_ROLE, addr as Address], blockNumber,
          }))),
        Promise.all(REVIEWED_BLACKLIST_EOAS.map((eoa) => addressCodeBytes(context, eoa, blockNumber))),
        blockNumber > pin
          ? replayRoleChanges(client, susde, pin + 1n, blockNumber, new Set([ROLES.BLACKLIST_MANAGER_ROLE]))
          : Promise.resolve([]),
      ]);
      const holds = flags.every(Boolean) && eoaBytes.every((b) => b === 0) && changes.length === 0;
      return {
        verdict: holds ? "holds" : "changed",
        recorded: { roster: expectedRoster, codelessEoas: [...REVIEWED_BLACKLIST_EOAS], throughBlock: pin.toString() },
        observed: {
          hasRole: Object.fromEntries(expectedRoster.map((addr, idx) => [addr, flags[idx]!])),
          eoaCodeBytes: Object.fromEntries(REVIEWED_BLACKLIST_EOAS.map((addr, idx) => [addr, eoaBytes[idx]!])),
          roleChangesSinceBaseline: changes,
          throughBlock: blockNumber.toString(),
        },
        reason: "Any grant or revocation of BLACKLIST_MANAGER_ROLE after the baseline changes who can immediately freeze sUSDe holders.",
      };
    },
  },
  {
    id: "timelock-and-safe-config",
    label: "Timelock delay, roles, whitelist bypass flags, Safe modules and guard relayers",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "timelock-and-safe-config");
      if (blockNumber < pin) {
        return { verdict: "unavailable", reason: "Run block predates the reviewed timelock and Safe configuration baseline" };
      }
      const susde = scenarioSourceAddress(context.record, "susde");
      const usde = scenarioSourceAddress(context.record, "token");
      const timelock = scenarioSourceAddress(context.record, "timelock");
      const safe = scenarioSourceAddress(context.record, "safe");
      const guard = scenarioSourceAddress(context.record, "guard");
      const [
        minDelay,
        recTimelockCode, curTimelockCode,
        recGuardCode, curGuardCode,
        observedGuard,
        recGuardOwner, curGuardOwner,
        [modules, nextModule],
        proposerOk, cancellerOk, wlExecutorOk,
        executorFlags,
        relayerFlags,
        wlSetCooldown, wlRedistribute, wlGrantRole, wlAddToBlacklist, wlSetMinter,
        timelockRoleChanges,
      ] = await Promise.all([
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay", blockNumber }),
        codeHash(context, "timelock", pin),
        codeHash(context, "timelock", blockNumber),
        codeHash(context, "guard", pin),
        codeHash(context, "guard", blockNumber),
        safeGuardAddress(context),
        client.readContract({ address: guard, abi: GUARD_ABI, functionName: "owner", blockNumber: pin }),
        client.readContract({ address: guard, abi: GUARD_ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: safe, abi: SAFE_ABI, functionName: "getModulesPaginated", args: [SENTINEL, 1n], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [ROLES.PROPOSER_ROLE, safe], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [ROLES.CANCELLER_ROLE, safe], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [ROLES.WHITELISTED_EXECUTOR_ROLE, safe], blockNumber }),
        Promise.all(REVIEWED_TIMELOCK_EXECUTORS.map((exec) =>
          client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [ROLES.EXECUTOR_ROLE, exec], blockNumber }))),
        Promise.all(REVIEWED_GUARD_RELAYERS.map((relayer) =>
          client.readContract({ address: guard, abi: GUARD_ABI, functionName: "executorWhitelist", args: [relayer], blockNumber }))),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isWhitelisted", args: [susde, SELECTORS.setCooldownDuration], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isWhitelisted", args: [susde, SELECTORS.redistributeLockedAmount], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isWhitelisted", args: [susde, SELECTORS.grantRole], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isWhitelisted", args: [susde, SELECTORS.addToBlacklist], blockNumber }),
        client.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isWhitelisted", args: [usde, SELECTORS.setMinter], blockNumber }),
        blockNumber > pin
          ? replayRoleChanges(
            client,
            timelock,
            pin + 1n,
            blockNumber,
            new Set([ROLES.DEFAULT_ADMIN_ROLE, ROLES.PROPOSER_ROLE, ROLES.CANCELLER_ROLE, ROLES.EXECUTOR_ROLE, ROLES.WHITELISTED_EXECUTOR_ROLE]),
          )
          : Promise.resolve([]),
      ]);
      const guardWhitelistUpdates: { block: string; executor: string; isWhitelisted: boolean }[] = [];
      for (let start = pin + 1n; start <= blockNumber; start += 10_000n) {
        const end = start + 9_999n < blockNumber ? start + 9_999n : blockNumber;
        let logs;
        try {
          logs = await client.getLogs({ address: guard, events: WHITELIST_EVENT, fromBlock: start, toBlock: end, strict: true });
        } catch (error) {
          throw new Error(`Missing ExecutorWhitelistUpdated history in blocks ${start}-${end}: ${error instanceof Error ? error.message : String(error)}`);
        }
        for (const log of [...logs].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if (log.removed) throw new Error(`Removed ExecutorWhitelistUpdated log at block ${log.blockNumber}`);
          guardWhitelistUpdates.push({
            block: log.blockNumber.toString(),
            executor: log.args.executor.toLowerCase(),
            isWhitelisted: log.args.isWhitelisted,
          });
        }
      }
      const holds =
        minDelay === TIMELOCK_DELAY_SEC &&
        curTimelockCode === recTimelockCode &&
        curGuardCode === recGuardCode &&
        observedGuard === guard.toLowerCase() &&
        curGuardOwner.toLowerCase() === recGuardOwner.toLowerCase() &&
        modules.length === 0 &&
        nextModule.toLowerCase() === SENTINEL &&
        proposerOk &&
        cancellerOk &&
        wlExecutorOk &&
        executorFlags.every(Boolean) &&
        relayerFlags.every(Boolean) &&
        !wlSetCooldown &&
        !wlRedistribute &&
        !wlGrantRole &&
        wlAddToBlacklist &&
        !wlSetMinter &&
        timelockRoleChanges.length === 0 &&
        guardWhitelistUpdates.length === 0;
      return {
        verdict: holds ? "holds" : "changed",
        recorded: {
          minDelaySeconds: TIMELOCK_DELAY_SEC.toString(),
          timelockCode: recTimelockCode,
          guard: guard.toLowerCase(),
          guardCode: recGuardCode,
          guardOwner: recGuardOwner.toLowerCase(),
          modules: [],
          executors: [...REVIEWED_TIMELOCK_EXECUTORS],
          relayers: [...REVIEWED_GUARD_RELAYERS],
          whitelistedBypass: {
            setCooldownDuration: false,
            redistributeLockedAmount: false,
            grantRole: false,
            addToBlacklist: true,
            usdeSetMinter: false,
          },
        },
        observed: {
          minDelaySeconds: minDelay.toString(),
          timelockCode: curTimelockCode,
          guard: observedGuard,
          guardCode: curGuardCode,
          guardOwner: curGuardOwner.toLowerCase(),
          modules: [...modules],
          proposerOk,
          cancellerOk,
          whitelistedExecutorOk: wlExecutorOk,
          executorsOk: Object.fromEntries(REVIEWED_TIMELOCK_EXECUTORS.map((a, i) => [a, executorFlags[i]!])),
          relayersOk: Object.fromEntries(REVIEWED_GUARD_RELAYERS.map((a, i) => [a, relayerFlags[i]!])),
          whitelistedBypass: {
            setCooldownDuration: wlSetCooldown,
            redistributeLockedAmount: wlRedistribute,
            grantRole: wlGrantRole,
            addToBlacklist: wlAddToBlacklist,
            usdeSetMinter: wlSetMinter,
          },
          timelockRoleChangesSinceBaseline: timelockRoleChanges,
          guardWhitelistUpdatesSinceBaseline: guardWhitelistUpdates,
        },
        reason: "Verifies timelock delay, role rosters, zero-delay function whitelist flags, Safe module state and guard relayer list since the pinned baseline.",
      };
    },
  },
  scenarioDocumentWatch(
    "ethena-staking-and-terms-docs",
    "Ethena StakedUSDe documentation and USDe Terms and Conditions",
    [
      { sourceId: "ethena-staking-docs", publisher: "Ethena" },
      { sourceId: "ethena-terms", publisher: "Ethena" },
    ],
    "On-chain reads cannot establish contractual redemption eligibility, pro-rata reserve caps or jurisdiction exclusions.",
  ),
  scenarioDocumentWatch(
    "ethena-funding-and-custody-docs",
    "Ethena Funding Risk, Custodial Risk, Exchange Failure Risk and Off-Exchange Settlement docs",
    [
      { sourceId: "ethena-funding-risk", publisher: "Ethena" },
      { sourceId: "ethena-custodial-risk", publisher: "Ethena" },
      { sourceId: "ethena-exchange-risk", publisher: "Ethena" },
      { sourceId: "ethena-oes", publisher: "Ethena" },
    ],
    "On-chain reads cannot establish off-exchange custody enforceability, Reserve Fund loss absorption or derivatives exchange solvency.",
  ),
  {
    id: "susde-nav-exchange-rate",
    kind: "figure",
    recordField: { collection: "keyFigures", label: NAV_FIGURE },
    label: "Live ERC-4626 sUSDe share-to-USDe exchange rate",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === NAV_FIGURE)?.value;
      if (!published) throw new Error("No recorded sUSDe NAV exchange rate figure");
      const snap = await vaultSnapshot(context, blockNumber);
      const formatted = `${roundScaled(snap.shareRate, 18, 4)} USDe`;
      return {
        verdict: formatted === published ? "holds" : "changed",
        recorded: published,
        observed: {
          value: formatted,
          exactRateUsde: formatUnits(snap.shareRate, 18),
          totalAssetsUsde: formatUnits(snap.totalAssets, 18),
          unvestedUsde: formatUnits(snap.unvested, 18),
          vaultUsdeBalance: formatUnits(snap.vaultUsdeBalance, 18),
          reconcilesExact: snap.totalAssets + snap.unvested === snap.vaultUsdeBalance,
          totalSupplyShares: formatUnits(snap.totalSupply, 18),
        },
        reason: "sUSDe is a USDe-denominated ERC-4626 NAV share, not a fixed $1 peg; share-rate drift as rewards vest is informational.",
      };
    },
  },
  {
    id: "susde-vault-backing",
    kind: "figure",
    recordField: { collection: "keyFigures", label: BACKING_FIGURE },
    label: "USDe held inside StakedUSDeV2 and share of Ethereum USDe supply",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === BACKING_FIGURE)?.value;
      if (!published) throw new Error("No recorded sUSDe vault backing figure");
      const snap = await vaultSnapshot(context, blockNumber);
      if (snap.usdeTotalSupply === 0n) throw new Error("Zero Ethereum USDe totalSupply");
      const value = `${roundScaled(snap.totalAssets, 24, 1)}M USDe`;
      const shareOfUsdePct = roundScaled(snap.vaultUsdeBalance * 100n * WAD / snap.usdeTotalSupply, 18, 2);
      return {
        verdict: value === published ? "holds" : "changed",
        recorded: published,
        observed: {
          value,
          totalAssetsUsde: formatUnits(snap.totalAssets, 18),
          siloUsdeBalance: formatUnits(snap.siloUsdeBalance, 18),
          ethereumUsdeSupply: formatUnits(snap.usdeTotalSupply, 18),
          vaultShareOfUsdePct: shareOfUsdePct,
        },
      };
    },
  },
  {
    id: "safe-signature-threshold",
    kind: "figure",
    recordField: { collection: "keyFigures", label: THRESHOLD_FIGURE },
    label: "Governance Safe signature threshold and owner count",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === THRESHOLD_FIGURE)?.value;
      const match = published?.match(/^(\d+) of (\d+)$/);
      if (!match) throw new Error("No exact recorded Safe threshold and owner count");
      const safe = scenarioSourceAddress(context.record, "safe");
      const [threshold, owners] = await Promise.all([
        safeThreshold(context),
        client.readContract({ address: safe, abi: SAFE_ABI, functionName: "getOwners", blockNumber }),
      ]);
      const recorded = { threshold: match[1]!, owners: Number(match[2]!) };
      const observed = { threshold: threshold.toString(), owners: owners.length };
      return {
        verdict: observed.threshold === recorded.threshold && observed.owners === recorded.owners ? "holds" : "changed",
        recorded,
        observed,
      };
    },
  },
  {
    id: "sampled-usde-exit-quotes",
    kind: "figure",
    recordField: { collection: "keyFigures", label: QUOTES_FIGURE },
    label: "Three standalone Ethereum USDe exit quotes after unstaking",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === QUOTES_FIGURE)?.value;
      if (!published) throw new Error("No recorded sampled exit quote figure");
      const usde = scenarioSourceAddress(context.record, "token").toLowerCase();
      const curveUsdcPool = scenarioSourceAddress(context.record, "curve-usdc");
      const curveUsdtPool = scenarioSourceAddress(context.record, "curve-usdt");
      const [usdcCoin0, usdcCoin1, usdtCoin0, usdtCoin1] = await Promise.all([
        client.readContract({ address: curveUsdcPool, abi: CURVE_ABI, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: curveUsdcPool, abi: CURVE_ABI, functionName: "coins", args: [1n], blockNumber }),
        client.readContract({ address: curveUsdtPool, abi: CURVE_ABI, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: curveUsdtPool, abi: CURVE_ABI, functionName: "coins", args: [1n], blockNumber }),
      ]);
      if (usdcCoin0.toLowerCase() !== usde || usdcCoin1.toLowerCase() !== USDC) {
        throw new Error(`Curve USDe/USDC pool coins (${usdcCoin0}, ${usdcCoin1}) do not match expected USDe/USDC order`);
      }
      if (usdtCoin0.toLowerCase() !== USDT || usdtCoin1.toLowerCase() !== usde) {
        throw new Error(`Curve USDT/USDe pool coins (${usdtCoin0}, ${usdtCoin1}) do not match expected USDT/USDe order`);
      }
      const [curveUsdc, curveUsdt, quote] = await Promise.all([
        client.readContract({
          address: curveUsdcPool,
          abi: CURVE_ABI, functionName: "get_dy", args: [0n, 1n, parseEther("2000000")], blockNumber,
        }),
        client.readContract({
          address: curveUsdtPool,
          abi: CURVE_ABI, functionName: "get_dy", args: [1n, 0n, parseEther("2000000")], blockNumber,
        }),
        client.call({
          to: scenarioSourceAddress(context.record, "uniswap-quoter"),
          data: encodeFunctionData({
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{
              tokenIn: scenarioSourceAddress(context.record, "token"),
              tokenOut: USDC,
              amountIn: parseEther("5000000"),
              fee: 100,
              sqrtPriceLimitX96: 0n,
            }],
          }),
          blockNumber,
        }),
      ]);
      if (!quote.data) throw new Error("Uniswap QuoterV2 returned empty data");
      const [uniswapUsdc] = decodeFunctionResult({
        abi: QUOTER_ABI, functionName: "quoteExactInputSingle", data: quote.data,
      });
      const total = curveUsdc + curveUsdt + uniswapUsdc;
      const value = `${roundScaled(total, 12, 3)}M tokens`;
      return {
        verdict: value === published ? "holds" : "changed",
        recorded: published,
        observed: {
          value,
          totalTokens: formatUnits(total, 6),
          curveUsdc: formatUnits(curveUsdc, 6),
          curveUsdt: formatUnits(curveUsdt, 6),
          uniswapUsdc: formatUnits(uniswapUsdc, 6),
        },
        reason: "Static single-pool quotes for USDe after unstaking; measures sampled Ethereum pool depth, not market-wide liquidity.",
      };
    },
  },
  {
    id: "concentrated-susde-contracts",
    kind: "figure",
    recordField: { collection: "exposure", label: CONCENTRATION_EXPOSURE },
    label: "Aave, LayerZero OFT adapter and Morpho sUSDe share balances",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const aave = scenarioSourceAddress(context.record, "aave-asusde");
      const oft = scenarioSourceAddress(context.record, "oft-adapter");
      const morpho = scenarioSourceAddress(context.record, "morpho-blue");
      const pin = sourcePin(context, "susde");
      const readAt = async (at: bigint) => {
        const [supply, aaveBal, oftBal, morphoBal] = await Promise.all([
          client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "totalSupply", blockNumber: at }),
          client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "balanceOf", args: [aave], blockNumber: at }),
          client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "balanceOf", args: [oft], blockNumber: at }),
          client.readContract({ address: susde, abi: SUSDE_ABI, functionName: "balanceOf", args: [morpho], blockNumber: at }),
        ]);
        if (supply === 0n) throw new Error(`Zero sUSDe totalSupply at block ${at}`);
        const combined = aaveBal + oftBal + morphoBal;
        return {
          aaveShares: formatUnits(aaveBal, 18),
          oftAdapterShares: formatUnits(oftBal, 18),
          morphoShares: formatUnits(morphoBal, 18),
          combinedSharePct: roundScaled(combined * 100n * WAD / supply, 18, 1),
        };
      };
      const [recorded, observed] = await Promise.all([readAt(pin), readAt(blockNumber)]);
      return {
        verdict: recorded.combinedSharePct === observed.combinedSharePct ? "holds" : "changed",
        recorded: { sourceBlock: pin.toString(), ...recorded },
        observed,
        reason: "Balance movement across DeFi vaults and the bridge escrow adapter is informational.",
      };
    },
  },
  {
    id: "silo-and-minting-caps",
    kind: "observation",
    label: "USDeSilo balance, rescueTokens USDe guard and parent EthenaMinting V2 caps",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const susde = scenarioSourceAddress(context.record, "susde");
      const usde = scenarioSourceAddress(context.record, "token");
      const timelock = scenarioSourceAddress(context.record, "timelock");
      const minting = scenarioSourceAddress(context.record, "minting");
      const [snap, currentMinter, globalConfig, rescueUsdeSim] = await Promise.all([
        vaultSnapshot(context, blockNumber),
        client.readContract({ address: usde, abi: USDE_ABI, functionName: "minter", blockNumber }),
        client.readContract({ address: minting, abi: MINTING_ABI, functionName: "globalConfig", blockNumber }),
        simulateCall(client, {
          account: timelock,
          to: susde,
          data: encodeFunctionData({ abi: SUSDE_ABI, functionName: "rescueTokens", args: [usde, 1n, UNPRIVILEGED_PROBE] }),
          blockNumber,
        }),
      ]);
      const observed: ScenarioCheckValue = {
        siloUsdeBalance: formatUnits(snap.siloUsdeBalance, 18),
        rescueUsdeReverted: !rescueUsdeSim.ok,
        usdeMinter: currentMinter.toLowerCase(),
        globalMaxMintPerBlockUsde: formatUnits(globalConfig[0], 18),
        globalMaxRedeemPerBlockUsde: formatUnits(globalConfig[1], 18),
      };
      const recorded: ScenarioCheckValue = {
        rescueUsdeReverted: true,
        usdeMinter: minting.toLowerCase(),
        globalMaxMintPerBlockUsde: "50000000",
        globalMaxRedeemPerBlockUsde: "20000000",
      };
      return {
        verdict:
          !rescueUsdeSim.ok &&
          currentMinter.toLowerCase() === minting.toLowerCase() &&
          globalConfig[0] === 50_000_000n * WAD &&
          globalConfig[1] === 20_000_000n * WAD
            ? "holds"
            : "changed",
        recorded,
        observed,
        reason: "Confirms rescueTokens cannot sweep underlying USDe directly from StakedUSDeV2 and records parent EthenaMinting V2 per-block limits.",
      };
    },
  },
];

export default checks;
