import { encodeFunctionData, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext } from "./context";
import {
  compareEvidence,
  memoizeRead,
  readScenarioCodeBytes,
  readScenarioCodeHash,
  readScenarioStoredAddress,
  replayScenarioTimelockRoles,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  scenarioSourceBlock,
  scenarioStageTargetAddress,
  simulateScenarioCall,
} from "./context";

// Both USDG and SupplyControl are UUPS ERC-1967 proxies.
const erc1967ImplementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const defaultAdminRole = zeroHash;
const managerRole = keccak256(toHex("SUPPLY_CONTROLLER_MANAGER_ROLE"));
const pauseRole = keccak256(toHex("PAUSE_ROLE"));
const assetProtectionRole = keccak256(toHex("ASSET_PROTECTION_ROLE"));
const proposerRole = keccak256(toHex("PROPOSER_ROLE"));
const executorRole = keccak256(toHex("EXECUTOR_ROLE"));
const cancellerRole = keccak256(toHex("CANCELLER_ROLE"));
// Fresh, code-less probe address and salt used only inside read-only eth_call simulations.
const probeMinter: Address = "0x00000000000000000000000000000000000a77ac";
const probeSalt: Hex = "0x0000000000000000000000000000000000000000000000000000000000000001";

const abi = parseAbi([
  "function supplyControl() view returns (address)",
  "function defaultAdmin() view returns (address)",
  "function paused() view returns (bool)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function getMinDelay() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function getAllSupplyControllerAddresses() view returns (address[])",
  "function getSupplyControllerConfig(address) view returns ((uint256 limitCapacity, uint256 refillPerSecond), address[], bool)",
  "function upgradeTo(address)",
  "function addSupplyController(address,uint256,uint256,address[],bool)",
  "function schedule(address,uint256,bytes,bytes32,bytes32,uint256)",
  "function coins(uint256) view returns (address)",
  "function get_dy(int128,int128,uint256) view returns (uint256)",
]);

const roleEvents = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);

const usdcAddress: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const chains = [
  { chainId: 1, name: "Ethereum", sourceId: "eth-state" },
  { chainId: 42161, name: "Arbitrum", sourceId: "arb-state" },
] as const;
type Chain = (typeof chains)[number];

function controlPlane(context: ScenarioCheckContext, chain: Chain, blockNumber: bigint) {
  return memoizeRead(context, `usdg:${chain.chainId}:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, chain.chainId);
    const token = scenarioStageTargetAddress(context, "USDG token proxy", chain.chainId);
    const manager = scenarioStageTargetAddress(context, "Control address", chain.chainId);
    const timelock = scenarioStageTargetAddress(context, "TimelockController", chain.chainId);
    const tokenImplementation = await readScenarioStoredAddress(context, chain.chainId, token, erc1967ImplementationSlot, blockNumber);
    const supplyControl = (await client.readContract({ address: token, abi, functionName: "supplyControl", blockNumber })).toLowerCase() as Address;
    const supplyControlImplementation = await readScenarioStoredAddress(context, chain.chainId, supplyControl, erc1967ImplementationSlot, blockNumber);
    const tokenDefaultAdmin = (await client.readContract({ address: token, abi, functionName: "defaultAdmin", blockNumber })).toLowerCase() as Address;
    const supplyControlDefaultAdmin = (await client.readContract({ address: supplyControl, abi, functionName: "defaultAdmin", blockNumber })).toLowerCase() as Address;
    const timelockMinDelay = await client.readContract({ address: timelock, abi, functionName: "getMinDelay", blockNumber });
    return {
      tokenImplementation,
      tokenImplementationCodeHash: await readScenarioCodeHash(context, chain.chainId, tokenImplementation, blockNumber, keccak256),
      supplyControl,
      supplyControlImplementation,
      supplyControlCodeHash: await readScenarioCodeHash(context, chain.chainId, supplyControlImplementation, blockNumber, keccak256),
      timelock: timelock.toLowerCase() as Address,
      timelockCodeHash: await readScenarioCodeHash(context, chain.chainId, timelock, blockNumber, keccak256),
      timelockMinDelay,
      paused: await client.readContract({ address: token, abi, functionName: "paused", blockNumber }),
      tokenDefaultAdmin,
      supplyControlDefaultAdmin,
      managerCodeBytes: await readScenarioCodeBytes(context, chain.chainId, manager, blockNumber),
      managerHoldsManagerRole: await client.readContract({ address: supplyControl, abi, functionName: "hasRole", args: [managerRole, manager], blockNumber }),
      managerHoldsPause: await client.readContract({ address: token, abi, functionName: "hasRole", args: [pauseRole, manager], blockNumber }),
      managerHoldsAssetProtection: await client.readContract({ address: token, abi, functionName: "hasRole", args: [assetProtectionRole, manager], blockNumber }),
      timelockSelfAdmin: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [defaultAdminRole, timelock], blockNumber }),
      managerHoldsTimelockAdmin: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [defaultAdminRole, manager], blockNumber }),
      openExecutor: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [executorRole, zeroAddress], blockNumber }),
      managerHoldsProposer: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [proposerRole, manager], blockNumber }),
      managerHoldsExecutor: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [executorRole, manager], blockNumber }),
      managerHoldsCanceller: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [cancellerRole, manager], blockNumber }),
    };
  });
}

/** Replay RoleGranted/RoleRevoked logs on a USDG TimelockController from its reviewed baseline block. */
function replayTimelockRoles(
  context: ScenarioCheckContext,
  chain: Chain,
  timelock: Address,
  controlAddress: Address,
  blockNumber: bigint,
) {
  return replayScenarioTimelockRoles(
    context,
    chain.chainId,
    timelock,
    controlAddress,
    scenarioSourceBlock(context, chain.sourceId),
    blockNumber,
    roleEvents,
    {
      defaultAdmin: defaultAdminRole,
      proposer: proposerRole,
      executor: executorRole,
      canceller: cancellerRole,
    },
  );
}

const chainChecks: readonly ScenarioCheck[] = chains.flatMap((chain): ScenarioCheck[] => [
  {
    id: "manager-uncap",
    label: `${chain.name} control address has empty code and can add an uncapped supply controller immediately`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      const manager = scenarioStageTargetAddress(context, "Control address", chain.chainId);
      const data = encodeFunctionData({ abi, functionName: "addSupplyController", args: [probeMinter, 0n, 0n, [], true] });
      return compareEvidence(
        {
          managerHoldsManagerRole: plane.managerHoldsManagerRole,
          managerCodeBytes: plane.managerCodeBytes,
          uncappedControllerSimulation: await simulateScenarioCall(context, chain.chainId, manager, plane.supplyControl, data, blockNumber),
        },
        { managerHoldsManagerRole: true, managerCodeBytes: 0, uncappedControllerSimulation: "call succeeded" },
        "RateLimit skips its check when refillPerSecond is zero; a successful simulated addSupplyController(probe, 0, 0, [], true) from the code-less manager confirms zero-delay uncapped minter registration bypassing the 24-hour TimelockController.",
      );
    },
  },
  {
    id: "sole-timelock-control",
    label: `${chain.name} TimelockController owns upgrades and the code-less control address holds proposer, executor and canceller roles`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      const token = scenarioStageTargetAddress(context, "USDG token proxy", chain.chainId);
      const manager = scenarioStageTargetAddress(context, "Control address", chain.chainId);
      const timelock = scenarioStageTargetAddress(context, "TimelockController", chain.chainId);
      const upgradeData = encodeFunctionData({ abi, functionName: "upgradeTo", args: [plane.tokenImplementation] });
      const scheduleData = encodeFunctionData({
        abi,
        functionName: "schedule",
        args: [token, 0n, upgradeData, zeroHash, probeSalt, plane.timelockMinDelay],
      });
      const timelockRoles = await replayTimelockRoles(context, chain, timelock, manager, blockNumber);
      const expectedRoles = {
        admin: [timelock.toLowerCase()],
        proposer: [manager.toLowerCase()],
        executor: [manager.toLowerCase()],
        canceller: [manager.toLowerCase()],
      };
      return compareEvidence(
        {
          tokenDefaultAdmin: plane.tokenDefaultAdmin,
          supplyControlDefaultAdmin: plane.supplyControlDefaultAdmin,
          timelockSelfAdmin: plane.timelockSelfAdmin,
          managerHoldsTimelockAdmin: plane.managerHoldsTimelockAdmin,
          openExecutor: plane.openExecutor,
          managerCodeBytes: plane.managerCodeBytes,
          managerHoldsProposer: plane.managerHoldsProposer,
          managerHoldsExecutor: plane.managerHoldsExecutor,
          managerHoldsCanceller: plane.managerHoldsCanceller,
          timelockRoles,
          timelockUpgradeSimulation: await simulateScenarioCall(context, chain.chainId, timelock, token, upgradeData, blockNumber),
          managerScheduleSimulation: await simulateScenarioCall(context, chain.chainId, manager, timelock, scheduleData, blockNumber),
        },
        {
          tokenDefaultAdmin: timelock.toLowerCase(),
          supplyControlDefaultAdmin: timelock.toLowerCase(),
          timelockSelfAdmin: true,
          managerHoldsTimelockAdmin: false,
          openExecutor: false,
          managerCodeBytes: 0,
          managerHoldsProposer: true,
          managerHoldsExecutor: true,
          managerHoldsCanceller: true,
          timelockRoles: expectedRoles,
          timelockUpgradeSimulation: "call succeeded",
          managerScheduleSimulation: "call succeeded",
        },
        "Tests that the TimelockController remains DEFAULT_ADMIN_ROLE on USDG and SupplyControl, can execute UUPS upgradeTo, replays all RoleGranted and RoleRevoked logs after the reviewed baseline on this chain so any newly added guardian or canceller triggers drift, and verifies the code-less control address still holds PROPOSER_ROLE, EXECUTOR_ROLE and CANCELLER_ROLE.",
      );
    },
  },
  {
    id: "shared-holder-controls",
    label: `${chain.name} control address pause/freeze roles, token paused state and TimelockController delay`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        paused: plane.paused,
        managerHoldsPause: plane.managerHoldsPause,
        managerHoldsAssetProtection: plane.managerHoldsAssetProtection,
        timelockMinDelay: plane.timelockMinDelay.toString(),
      });
      return compareEvidence(pick(await controlPlane(context, chain, blockNumber)), pick(await controlPlane(context, chain, scenarioSourceBlock(context, chain.sourceId))));
    },
  },
  {
    id: "code-pins",
    label: `${chain.name} token, SupplyControl and TimelockController pointers and runtime code hashes`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        tokenImplementation: plane.tokenImplementation,
        tokenImplementationCodeHash: plane.tokenImplementationCodeHash,
        supplyControl: plane.supplyControl,
        supplyControlImplementation: plane.supplyControlImplementation,
        supplyControlCodeHash: plane.supplyControlCodeHash,
        timelock: plane.timelock,
        timelockCodeHash: plane.timelockCodeHash,
      });
      return compareEvidence(
        pick(await controlPlane(context, chain, blockNumber)),
        pick(await controlPlane(context, chain, scenarioSourceBlock(context, chain.sourceId))),
        "Changed logic requires source review of the UUPS upgrade, rate-limit, timelock and holder-control paths before relying on the recorded scenario.",
      );
    },
  },
  {
    id: `capped-controllers-${chain.chainId}`,
    kind: "observation",
    label: `${chain.name} every supply controller has a nonzero refill rate`,
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      const controllers = await client.readContract({ address: plane.supplyControl, abi, functionName: "getAllSupplyControllerAddresses", blockNumber });
      const configs: { controller: string; limitCapacity: string; refillPerSecond: string; allowAnyMintAndBurnAddress: boolean }[] = [];
      for (const controller of controllers) {
        const [limit, , allowAny] = await client.readContract({ address: plane.supplyControl, abi, functionName: "getSupplyControllerConfig", args: [controller], blockNumber });
        configs.push({
          controller: controller.toLowerCase(),
          limitCapacity: limit.limitCapacity.toString(),
          refillPerSecond: limit.refillPerSecond.toString(),
          allowAnyMintAndBurnAddress: allowAny,
        });
      }
      const uncapped = configs.filter((entry) => entry.refillPerSecond === "0").map((entry) => entry.controller);
      return {
        verdict: uncapped.length === 0 ? "holds" : "changed",
        observed: { controllers: configs, uncapped },
        recorded: { uncapped: [] },
        reason: "Controller caps are routinely tuned; this reports whether any active controller currently disables its rate limit with a zero refill rate.",
      };
    },
  },
]);

async function evmSupply(context: ScenarioCheckContext) {
  let total = 0n;
  for (const chain of chains) {
    const { client, blockNumber } = requireScenarioChain(context, chain.chainId);
    total += await client.readContract({ address: scenarioStageTargetAddress(context, "USDG token proxy", chain.chainId), abi, functionName: "totalSupply", blockNumber });
  }
  return total;
}

async function curveUsdcExit(context: ScenarioCheckContext, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, 1);
  const pool = scenarioSourceAddress(context.record, "curve-usdc");
  const usdg = scenarioStageTargetAddress(context, "USDG token proxy", 1).toLowerCase();
  const [coin0, coin1] = await Promise.all([
    client.readContract({ address: pool, abi, functionName: "coins", args: [0n], blockNumber }),
    client.readContract({ address: pool, abi, functionName: "coins", args: [1n], blockNumber }),
  ]);
  if (coin0.toLowerCase() !== usdg || coin1.toLowerCase() !== usdcAddress) {
    throw new Error(`Curve pool ${pool} coins (${coin0}, ${coin1}) do not match USDG/USDC`);
  }
  const usdc = await client.readContract({
    address: pool,
    abi,
    functionName: "get_dy",
    args: [0n, 1n, 10_000_000n * 10n ** 6n],
    blockNumber,
  });
  return `${(Number(usdc) / 1e12).toFixed(1)}M USDC`;
}

export default [
  ...chainChecks,
  {
    id: "evm-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "USDG on Ethereum and Arbitrum" },
    label: "Ethereum plus Arbitrum USDG totalSupply",
    async run(context) {
      const recorded = context.record.keyFigures.find((entry) => entry.label === "USDG on Ethereum and Arbitrum")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded EVM supply figure is missing" };
      const observed = `${(Number(await evmSupply(context) / 10n ** 6n) / 1e6).toFixed(1)}M USDG`;
      return compareEvidence(observed, recorded, "Contract units include issuer and bridge inventory across Ethereum and Arbitrum only; other native chains are outside the EVM verifier.");
    },
  },
  {
    id: "curve-usdc-exit",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Quoted near-par exit, Ethereum Curve USDG/USDC" },
    label: "Curve USDG/USDC pool quoted USDC output for 10M USDG sold",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Quoted near-par exit, Ethereum Curve USDG/USDC")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Curve exit-depth figure is missing" };
      return compareEvidence(await curveUsdcExit(context, blockNumber), recorded, "Static single-pool quote for 10M USDG in; pool liquidity moves routinely.");
    },
  },
  scenarioDocumentWatch(
    "redemption-terms",
    "Paxos USD stablecoin redemption, segregation and upgrade/freeze terms (sections 1.1.1, 2.2.2, 2.7, 3.5) and USDG EU Whitepaper (Part D.1)",
    [
      { sourceId: "paxos-terms", publisher: "Paxos" },
      { sourceId: "usdg-eu-whitepaper", publisher: "Paxos EU" },
    ],
    "Manual document review required. RPC reads cannot establish who may redeem with Paxos Digital Singapore or Paxos Issuance Europe, whether redemption still requires an on-chain deposit transfer, or how Paxos would reissue after a hostile upgrade.",
  ),
] satisfies readonly ScenarioCheck[];
