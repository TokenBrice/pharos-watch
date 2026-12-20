import { concat, keccak256, pad, parseAbi, parseAbiItem, toHex, type Address, type Hex } from "viem";
import proposerCheckpoint from "../../data/failure-scenarios/cusd-timelock-proposers.json";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch } from "./context";

const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const safeGuardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const sentinel = "0x0000000000000000000000000000000000000001";

// Evidence pin: Ethereum block 26521648 (2026-11-29).
const devSafe = "0xb8fc49402df3ee4f8587268fb89fda4d621a8793" as Address;
const cancellerSafe = "0xfbf18b80569b29c897c6a857456b5adea720b984" as Address;
const devOwnersAtPin = [
  "0x62d0b3c0a77be77eab2060266a95ffad9e6a3f51",
  "0x7c29f6a93df60bcd3b20f03b57a2f9e698fd4128",
  "0xa62f87a9d4b5ee1f83cb644ea076832a396101b8",
  "0xdd30a4712e6b34926d4f5aa99c1881573407538c",
  "0xdf466fa3ddd0042d990fa9a023e040884cbad439",
];
const cusd = "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc" as Address;
const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as Address;
const accessControl = "0x7731129a10d51e18cde607c5c115f26503d2c683" as Address;
const delegation = "0xf3e3eae671000612ce3fd15e1019154c1a4d693f" as Address;
const eigenAgentManager = "0xa82f6f9e67e127621f3e5f3953beef926b4b5ba9" as Address;
const yearnFrUsdc = "0x3ed6aa32c930253fc990de58ff882b9186cd0072" as Address;
const curvePool = "0x2d1eb1704d0ee227b7528c5bdb4fd256d6ac5b09" as Address;
const timelock = "0xd8236031d8279d82e615af2bfab5fc0127a329ab" as Address;

const delegationImplAtPin = "0x7e2d738042376bf48bebc49932869eac3d7e38b5";
const eigenAgentManagerImplAtPin = "0x9dd8da3f46d4b5ba1ea1e1e7421e8106e2777692";
const lender = "0x15622c3dbbc5614e6dfa9446603c1779647f01fc" as Address;
const lenderImplAtPin = "0x68c4f03b8640c0393a832987147bae7a0b27aaa7";
const cusdImplAtPin = "0xbdaa34082f1a1a3c32190a672bc9dd1b69791b97";
const yearnEmergencyEoa = "0xc1ab5a9593e6e1662a9a44f84df4f31fc8a76b52" as Address;
const yearnCloneTargetAtPin = "0xd8063123bba3b480569244ae66bfe72b6c84b00d";

// Yearn V3 WITHDRAW_LIMIT_MANAGER authorizes the recorded direct restriction route.
const withdrawLimitManager = 512n;
// Yearn V3 ADD_STRATEGY_MANAGER (1), DEBT_MANAGER (64) and MAX_DEBT_MANAGER (128) authorize the reallocation route.
const reallocationRoles = 1n | 64n | 128n;
const safeAbi = parseAbi([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
]);

const yearnAbi = parseAbi(["function roles(address) view returns (uint256)"]);
const aclAbi = parseAbi(["function hasRole(bytes32 role, address account) view returns (bool)"]);
const capAbi = parseAbi([
  "function assets() view returns (address[])",
  "function fractionalReserveVault(address asset) view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function availableBalance(address asset) view returns (uint256)",
  "function totalBorrows(address asset) view returns (uint256)",
]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const curveAbi = parseAbi(["function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)"]);

function verdict(
  holds: boolean,
  observed: ScenarioCheckValue,
  recorded: ScenarioCheckValue,
  reason?: string,
) {
  return holds
    ? { verdict: "holds" as const, observed, recorded, reason }
    : { verdict: "changed" as const, observed, recorded, reason };
}

class ScenarioReadUnavailableError extends Error {
  override name = "ScenarioReadUnavailableError";
}

function storageWord(raw: Hex | undefined, address: Address, slot: Hex): Hex {
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new ScenarioReadUnavailableError(`Storage word unavailable at ${address} slot ${slot}: expected 32-byte hex`);
  }
  return raw;
}

async function storageAddress(
  context: ScenarioCheckContext, address: Address, slot: Hex,
): Promise<Address> {
  const chain = requireScenarioChain(context, 1);
  return memoizeRead(context, `eth:${address}:${slot}`, async () => {
    const raw = storageWord(
      await chain.client.getStorageAt({ address, slot, blockNumber: chain.blockNumber }), address, slot,
    );
    return `0x${raw.slice(-40)}` as Address;
  });
}

async function safeState(context: ScenarioCheckContext) {
  const chain = requireScenarioChain(context, 1);
  const [threshold, owners, modules, guard] = await Promise.all([
    safeThreshold(context, devSafe),
    memoizeRead(context, `eth:${devSafe}:owners`, () => chain.client.readContract({
      address: devSafe, abi: safeAbi, functionName: "getOwners", blockNumber: chain.blockNumber,
    })),
    memoizeRead(context, `eth:${devSafe}:module-head`, async () => {
      // Gnosis Safe 1.4.x keeps the modules linked-list mapping at storage slot 1;
      // its head is storage[keccak256(pad(sentinel) . pad(slot 1))], equal to the
      // sentinel itself when no module is enabled.
      const headSlot = keccak256(concat([pad(sentinel, { size: 32 }), pad("0x1", { size: 32 })]));
      const raw = await chain.client.getStorageAt({
        address: devSafe, slot: headSlot, blockNumber: chain.blockNumber,
      });
      return BigInt(storageWord(raw, devSafe, headSlot));
    }),
    storageAddress(context, devSafe, safeGuardSlot),
  ]);
  return { threshold, owners, modules, guard };
}

function safeThreshold(context: ScenarioCheckContext, address: Address) {
  const chain = requireScenarioChain(context, 1);
  return memoizeRead(context, `eth:${address}:threshold`, () => chain.client.readContract({
    address, abi: safeAbi, functionName: "getThreshold", blockNumber: chain.blockNumber,
  }));
}

function yearnRoles(context: ScenarioCheckContext, account: Address) {
  const chain = requireScenarioChain(context, 1);
  return memoizeRead(context, `eth:${yearnFrUsdc}:roles:${account}`, () => chain.client.readContract({
    address: yearnFrUsdc, abi: yearnAbi, functionName: "roles", args: [account], blockNumber: chain.blockNumber,
  }));
}

function supplySharePct(usdcAmount: bigint, cusdSupply: bigint, digits: number) {
  const scale = 10n ** BigInt(digits);
  const rounded = (usdcAmount * 10n ** 12n * 100n * scale + cusdSupply / 2n) / cusdSupply;
  return Number(rounded) / Number(scale);
}

async function aclRole(
  context: ScenarioCheckContext, selector: Hex, target: Address, account: Address,
) {
  const chain = requireScenarioChain(context, 1);
  // Cap's central ACL derives role ids as bytes32(selector) | bytes32(uint160(target)):
  // selector left-aligned in the top four bytes, target right-aligned in the low twenty.
  const role = toHex((BigInt(selector) << 224n) | BigInt(target), { size: 32 });
  return memoizeRead(context, `eth:${accessControl}:hasRole:${role}:${account}`, () =>
    chain.client.readContract({
      address: accessControl, abi: aclAbi, functionName: "hasRole", args: [role, account],
      blockNumber: chain.blockNumber,
    }));
}

async function yearnCloneTarget(context: ScenarioCheckContext): Promise<Address | null> {
  const chain = requireScenarioChain(context, 1);
  return memoizeRead(context, `eth:${yearnFrUsdc}:bytecode`, async () => {
    const code = await chain.client.getBytecode({ address: yearnFrUsdc, blockNumber: chain.blockNumber });
    if (!code || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new ScenarioReadUnavailableError(`Bytecode unavailable at ${yearnFrUsdc}: expected nonempty hex bytes`);
    }
    // Authenticate the complete EIP-1167 runtime, not just its embedded target.
    const target = code.match(/^0x363d3d373d3d3d363d73([0-9a-fA-F]{40})5af43d82803e903d91602b57fd5bf3$/i)?.[1];
    return target ? `0x${target.toLowerCase()}` as Address : null;
  });
}

/** Largest cUSD input whose average get_dy rate stays within one percent of the small-quote rate. */
async function curveOnePercentSize(context: ScenarioCheckContext): Promise<string> {
  const chain = requireScenarioChain(context, 1);
  const quote = (dx: bigint) => memoizeRead(context, `eth:${curvePool}:getdy:${dx}`, () =>
    chain.client.readContract({
      address: curvePool, abi: curveAbi, functionName: "get_dy",
      args: [0n, 1n, dx], blockNumber: chain.blockNumber,
    }));
  const tiny = 10n ** 15n;
  const tinyOut = await quote(tiny);
  if (tinyOut <= 0n) throw new Error("Curve small-quote get_dy returned zero");
  const reference = Number(tinyOut) / Number(tiny);
  const withinOnePercent = async (dx: bigint) => {
    const out = await quote(dx);
    return 1 - Number(out) / Number(dx) / reference <= 0.01;
  };
  if (!(await withinOnePercent(tiny))) return "0";
  let low = tiny;
  let high = tiny;
  while (high < 10n ** 24n && await withinOnePercent(high * 2n)) {
    low = high;
    high *= 2n;
  }
  // The loop exits with `high` still inside the bound and `high * 2` outside it.
  low = high;
  high *= 2n;
  while (high - low > low / 1000n + 1n) {
    const mid = (low + high) / 2n;
    if (await withinOnePercent(mid)) low = mid;
    else high = mid;
  }
  return (Number(low) / 1e18).toFixed(6);
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "safe-quorum",
    label: "Developer Safe accepts three owner approvals",
    async run(context) {
      const threshold = Number(await safeThreshold(context, devSafe));
      return verdict(threshold <= 3, { threshold }, { threshold: 3 },
        "A threshold above three stops the stipulated three-owner quorum from authorizing Safe calls.");
    },
  },
  {
    id: "safe-composition",
    label: "Developer Safe threshold, owner count, guard and modules",
    async run(context) {
      const state = await safeState(context);
      const observed = {
        threshold: Number(state.threshold),
        owners: state.owners.map((owner) => owner.toLowerCase()).sort(),
        guard: state.guard,
        moduleHead: state.modules === 0n || state.modules === BigInt(sentinel) ? "none" : "present",
      };
      const recorded = { threshold: 3, owners: devOwnersAtPin, guard: "0x0000000000000000000000000000000000000000", moduleHead: "none" };
      return verdict(
        observed.threshold === recorded.threshold
        && observed.owners.join() === recorded.owners.join()
        && observed.guard === recorded.guard
        && observed.moduleHead === recorded.moduleHead,
        observed,
        recorded,
        "Quorum, owner, guard or module drift calls for a fresh review of Safe authority.",
      );
    },
  },
  {
    id: "fr-vault-roles",
    label: "Developer Safe holds the Yearn USDC withdrawal-limit role",
    async run(context) {
      const mask = await yearnRoles(context, devSafe);
      return verdict((mask & withdrawLimitManager) === withdrawLimitManager, { roleMask: mask.toString() }, { roleMask: "16383" },
        "Losing WITHDRAW_LIMIT_MANAGER closes the recorded direct withdrawal-restriction route.");
    },
  },
  {
    id: "fr-vault-debt-roles",
    label: "Developer Safe holds the Yearn USDC strategy and debt roles",
    async run(context) {
      const mask = await yearnRoles(context, devSafe);
      return verdict((mask & reallocationRoles) === reallocationRoles, { roleMask: mask.toString() }, { roleMask: "16383" },
        "Losing ADD_STRATEGY_MANAGER, DEBT_MANAGER or MAX_DEBT_MANAGER closes the recorded reallocation route.");
    },
  },
  {
    id: "fr-vault-runtime",
    label: "USDC fractional-reserve vault pointer and clone runtime",
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const [cloneTarget, vault] = await Promise.all([
        yearnCloneTarget(context),
        chain.client.readContract({
          address: cusd, abi: capAbi, functionName: "fractionalReserveVault", args: [usdc], blockNumber: chain.blockNumber,
        }),
      ]);
      const observed = { cloneTarget, vault: vault.toLowerCase() };
      const recorded = { cloneTarget: yearnCloneTargetAtPin, vault: yearnFrUsdc };
      return verdict(observed.cloneTarget === recorded.cloneTarget && observed.vault === recorded.vault, observed, recorded);
    },
  },
  {
    id: "central-direct-roles",
    label: "Direct Safe grants for Delegation.registerNetwork and EigenAgentManager.setServiceManager",
    async run(context) {
      const [registerNetwork, setServiceManager] = await Promise.all([
        aclRole(context, "0x184aa723", delegation, devSafe),
        aclRole(context, "0x9b41bf23", eigenAgentManager, devSafe),
      ]);
      const observed = { safeHoldsRegisterNetwork: registerNetwork, safeHoldsSetServiceManager: setServiceManager };
      const recorded = { safeHoldsRegisterNetwork: true, safeHoldsSetServiceManager: true };
      return verdict(registerNetwork && setServiceManager, observed, recorded,
        "Losing either direct grant closes the recorded lending-configuration route.");
    },
  },
  {
    id: "lending-runtime",
    label: "Delegation, EigenAgentManager, Lender and cUSD vault implementation pointers",
    async run(context) {
      const [delegationImpl, eigenAgentManagerImpl, lenderImpl, cusdImpl] = await Promise.all([
        storageAddress(context, delegation, implementationSlot),
        storageAddress(context, eigenAgentManager, implementationSlot),
        storageAddress(context, lender, implementationSlot),
        storageAddress(context, cusd, implementationSlot),
      ]);
      const observed = { delegationImpl, eigenAgentManagerImpl, lenderImpl, cusdImpl };
      const recorded = {
        delegationImpl: delegationImplAtPin,
        eigenAgentManagerImpl: eigenAgentManagerImplAtPin,
        lenderImpl: lenderImplAtPin,
        cusdImpl: cusdImplAtPin,
      };
      return verdict(
        delegationImpl === recorded.delegationImpl && eigenAgentManagerImpl === recorded.eigenAgentManagerImpl
        && lenderImpl === recorded.lenderImpl && cusdImpl === recorded.cusdImpl,
        observed,
        recorded,
      );
    },
  },
  {
    id: "redemption-basket",
    label: "Listed Ethereum cUSD payout assets",
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const assets = await chain.client.readContract({
        address: cusd, abi: capAbi, functionName: "assets", blockNumber: chain.blockNumber,
      });
      const observed = assets.map((asset) => asset.toLowerCase());
      return verdict(observed.length === 1 && observed[0] === usdc, observed, [usdc]);
    },
  },
  {
    kind: "figure",
    id: "redemption-capacity-share",
    label: "USDC accounting availability and idle share of Ethereum cUSD supply",
    recordField: { collection: "keyFigures", label: "USDC accounting availability as share of Ethereum cUSD supply" },
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const [supply, available, idle] = await Promise.all([
        memoizeRead(context, `eth:${cusd}:totalSupply`, () => chain.client.readContract({
          address: cusd, abi: capAbi, functionName: "totalSupply", blockNumber: chain.blockNumber,
        })),
        memoizeRead(context, `eth:${cusd}:availableBalance:usdc`, () => chain.client.readContract({
          address: cusd, abi: capAbi, functionName: "availableBalance", args: [usdc],
          blockNumber: chain.blockNumber,
        })),
        memoizeRead(context, `eth:${usdc}:balanceOf:${cusd}`, () => chain.client.readContract({
          address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [cusd],
          blockNumber: chain.blockNumber,
        })),
      ]);
      if (supply <= 0n) return { verdict: "unavailable", reason: "cUSD totalSupply read returned zero" };
      const observed = {
        availableSharePct: supplySharePct(available, supply, 2),
        idleSharePct: supplySharePct(idle, supply, 4),
      };
      const recorded = { availableSharePct: 14.17, idleSharePct: 0.1918 };
      return verdict(observed.availableSharePct === recorded.availableSharePct, observed, recorded,
        "Accounting availability differs from transaction-time payout capacity.");
    },
  },
  {
    kind: "figure",
    id: "operator-lending-share",
    label: "Operator USDC borrows as a share of cUSD supply",
    recordField: { collection: "keyFigures", label: "Supply lent to operators" },
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const [supply, borrows] = await Promise.all([
        memoizeRead(context, `eth:${cusd}:totalSupply`, () => chain.client.readContract({
          address: cusd, abi: capAbi, functionName: "totalSupply", blockNumber: chain.blockNumber,
        })),
        memoizeRead(context, `eth:${cusd}:totalBorrows:usdc`, () => chain.client.readContract({
          address: cusd, abi: capAbi, functionName: "totalBorrows", args: [usdc],
          blockNumber: chain.blockNumber,
        })),
      ]);
      if (supply <= 0n) return { verdict: "unavailable", reason: "cUSD totalSupply read returned zero" };
      const observed = { borrowSharePct: supplySharePct(borrows, supply, 2) };
      const recorded = { borrowSharePct: 85.83 };
      return verdict(observed.borrowSharePct === recorded.borrowSharePct, observed, recorded);
    },
  },
  {
    kind: "figure",
    id: "curve-depth",
    label: "Curve cUSD pool sale size at one percent average slippage",
    recordField: { collection: "keyFigures", label: "Curve sale size at 1% slippage" },
    async run(context) {
      const size = Number(await curveOnePercentSize(context)).toFixed(2);
      const observed = { cusdAtOnePercentSlippage: size };
      const recorded = { cusdAtOnePercentSlippage: "12.46" };
      return verdict(size === recorded.cusdAtOnePercentSlippage, observed, recorded);
    },
  },
  {
    id: "timelock-proposer",
    label: "Timelock proposer sole-membership and minimum delay",
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const proposerRole = proposerCheckpoint.proposerRole as Hex;
      const events = [
        parseAbiItem("event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"),
        parseAbiItem("event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)"),
      ];
      const start = BigInt(proposerCheckpoint.throughBlock);
      if (proposerCheckpoint.timelock !== timelock) {
        throw new Error("Proposer checkpoint names a different timelock; regenerate the committed history");
      }
      if (chain.blockNumber < start) {
        throw new Error(`Head ${chain.blockNumber} precedes the proposer checkpoint ${start}`);
      }
      const pin = await chain.client.getBlock({ blockNumber: start });
      if (pin.hash !== proposerCheckpoint.blockHash) {
        throw new Error(`Proposer checkpoint block hash mismatch at ${start}; deployment-to-${start} must be rescanned`);
      }
      // The committed summary covers deployment through `throughBlock`; every run
      // replays the entire suffix, so grants and revokes never go unseen.
      const members = new Set<string>(proposerCheckpoint.proposers.map((account) => account.toLowerCase()));
      for (let fromBlock = start + 1n; fromBlock <= chain.blockNumber; fromBlock += 10_000n) {
        const toBlock = fromBlock + 9_999n < chain.blockNumber ? fromBlock + 9_999n : chain.blockNumber;
        const logs = await chain.client.getLogs({ address: timelock, events, fromBlock, toBlock, strict: true });
        for (const log of logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if ((log.args.role ?? "") !== proposerRole || !log.args.account) continue;
          if (log.eventName === "RoleGranted") members.add(log.args.account.toLowerCase());
          else members.delete(log.args.account.toLowerCase());
        }
      }
      const [safeHolds, delay] = await Promise.all([
        memoizeRead(context, `eth:${timelock}:hasRole:proposer:${devSafe}`, () =>
          chain.client.readContract({
            address: timelock, abi: aclAbi, functionName: "hasRole", args: [proposerRole, devSafe],
            blockNumber: chain.blockNumber,
          })),
        memoizeRead(context, `eth:${timelock}:minDelay`, () =>
          chain.client.readContract({
            address: timelock, abi: parseAbi(["function getMinDelay() view returns (uint256)"]),
            functionName: "getMinDelay", blockNumber: chain.blockNumber,
          })),
      ]);
      const observed = {
        safeHoldsProposer: safeHolds,
        minDelaySec: Number(delay),
        replayedProposers: [...members],
        cachedThroughBlock: proposerCheckpoint.throughBlock,
      };
      const recorded = { safeHoldsProposer: true, minDelaySec: 86400, replayedProposers: [devSafe], cachedThroughBlock: proposerCheckpoint.throughBlock };
      return verdict(
        observed.safeHoldsProposer
        && observed.minDelaySec === recorded.minDelaySec
        && observed.replayedProposers.length === 1
        && observed.replayedProposers[0] === devSafe,
        observed,
        recorded,
        "Proposer or delay drift changes the scheduled process. Each run replays the full suffix after the committed checkpoint.",
      );
    },
  },
  {
    id: "timelock-cancellation",
    label: "Canceller Safe quorum, owner overlap and cancellation grants",
    async run(context) {
      const chain = requireScenarioChain(context, 1);
      const role = keccak256(toHex("CANCELLER_ROLE"));
      const hasRole = (account: Address) => chain.client.readContract({
        address: timelock, abi: aclAbi, functionName: "hasRole", args: [role, account], blockNumber: chain.blockNumber,
      });
      const [threshold, owners, safeCanCancel, developerCanCancel] = await Promise.all([
        safeThreshold(context, cancellerSafe),
        chain.client.readContract({
          address: cancellerSafe, abi: safeAbi, functionName: "getOwners", blockNumber: chain.blockNumber,
        }),
        hasRole(cancellerSafe),
        hasRole(devSafe),
      ]);
      const observed = {
        threshold: Number(threshold), ownerCount: owners.length, developerIsOwner: owners.some((owner) => owner.toLowerCase() === devSafe),
        safeCanCancel, developerCanCancel,
      };
      const recorded = { threshold: 3, ownerCount: 6, developerIsOwner: true, safeCanCancel: true, developerCanCancel: true };
      return verdict(
        observed.threshold === recorded.threshold && observed.ownerCount === recorded.ownerCount &&
        observed.developerIsOwner && safeCanCancel && developerCanCancel,
        observed,
        recorded,
      );
    },
  },
  {
    kind: "observation",
    id: "vault-reserve-roles",
    label: "Direct Safe grants for vault reserve controls",
    async run(context) {
      const [setReserve, rescueErc20, pauseProtocol] = await Promise.all([
        aclRole(context, "0x78250b63", cusd, devSafe),
        aclRole(context, "0x5d799f87", cusd, devSafe),
        aclRole(context, "0xdbf62489", cusd, devSafe),
      ]);
      const observed = { safeHoldsSetReserve: setReserve, safeHoldsRescueErc20: rescueErc20, safeHoldsPauseProtocol: pauseProtocol };
      const recorded = { safeHoldsSetReserve: true, safeHoldsRescueErc20: true, safeHoldsPauseProtocol: true };
      return verdict(
        setReserve && rescueErc20 && pauseProtocol,
        observed,
        recorded,
        "These operational grants provide context for the reserve and emergency controls.",
      );
    },
  },
  {
    id: "add-eigen-agent",
    label: "Direct Safe grant for agent onboarding on the EigenAgentManager",
    async run(context) {
      const holds = await aclRole(context, "0x512e110e", eigenAgentManager, devSafe);
      const observed = { safeHoldsAddEigenAgent: holds };
      const recorded = { safeHoldsAddEigenAgent: true };
      return verdict(
        holds,
        observed,
        recorded,
        "Without the direct onboarding grant, the fictitious-coverage branch needs a different entry and this record must be re-reviewed.",
      );
    },
  },
  {
    kind: "observation",
    id: "eoa-yearn-roles",
    label: "Single-key Yearn role bits on the USDC fractional-reserve vault",
    async run(context) {
      const mask = await yearnRoles(context, yearnEmergencyEoa);
      return verdict(mask === 6512n, { roleMask: mask.toString() }, { roleMask: "6512" },
        "At the evidence pin this EOA had debt-management authority, with strategy addition and withdrawal limits outside its permissions.");
    },
  },
  scenarioDocumentWatch(
    "docs-timelock-scope",
    "Cap access-controls and addresses documentation",
    [
      { sourceId: "docs-access-controls", publisher: "Cap Labs" },
      { sourceId: "docs-addresses", publisher: "Cap Labs" },
    ],
    "Review changes to the documented one-day timelock and contract directory alongside the pinned grants for the reserve and lending controls.",
  ),
];

export default checks;
