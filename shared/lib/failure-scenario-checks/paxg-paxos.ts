import { decodeFunctionResult, encodeFunctionData, formatUnits, keccak256, parseAbi, parseAbiItem, toHex, zeroAddress } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext } from "./context";
import {
  compareEvidence,
  isExecutionRevert as isStandardExecutionRevert,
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

// ZeppelinOS AdminUpgradeabilityProxy slots (keccak256("org.zeppelinos.proxy.admin" / ".implementation")).
const zosAdminSlot: Hex = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";
const zosImplementationSlot: Hex = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
// SupplyControl is a UUPS ERC-1967 proxy.
const erc1967ImplementationSlot: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const defaultAdminRole: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
const managerRole = keccak256(toHex("SUPPLY_CONTROLLER_MANAGER_ROLE"));
const pauseRole = keccak256(toHex("PAUSE_ROLE"));
const assetProtectionRole = keccak256(toHex("ASSET_PROTECTION_ROLE"));
const proposerRole = keccak256(toHex("PROPOSER_ROLE"));
const executorRole = keccak256(toHex("EXECUTOR_ROLE"));
const cancellerRole = keccak256(toHex("CANCELLER_ROLE"));

// Fresh, code-less probe address and deterministic salt used only inside eth_call simulations.
const probeMinter: Address = "0x00000000000000000000000000000000000a77ac";
const probeSalt = keccak256(toHex("paxg-probe"));
const zeroBytes32: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
const usdcAddress: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function paused() view returns (bool)",
  "function supplyControl() view returns (address)",
  "function defaultAdmin() view returns (address)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function getMinDelay() view returns (uint256)",
  "function getAllSupplyControllerAddresses() view returns (address[])",
  "function getSupplyControllerConfig(address) view returns ((uint256 limitCapacity, uint256 refillPerSecond), address[], bool)",
  "function upgradeTo(address)",
  "function pause()",
  "function freeze(address)",
  "function feeRate() view returns (uint256)",
  "function addSupplyController(address,uint256,uint256,address[],bool)",
  "function schedule(address,uint256,bytes,bytes32,bytes32,uint256)",
]);

const poolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
]);

const quoteAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

const roleEvents = [
  parseAbiItem("event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"),
  parseAbiItem("event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)"),
];

function isExecutionRevert(error: unknown): boolean {
  if (isStandardExecutionRevert(error)) return true;
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { message?: string; cause?: unknown };
    if (/execution reverted/i.test(entry.message ?? "")) return true;
    current = entry.cause;
  }
  return false;
}

const simulate = (context: ScenarioCheckContext, account: Address, to: Address, data: Hex, blockNumber: bigint) =>
  simulateScenarioCall(context, 1, account, to, data, blockNumber, isExecutionRevert);

async function timelockState(context: ScenarioCheckContext, timelock: Address, controlAddress: Address, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, 1);
  const [minDelay, runtimeHash, selfAdmin, controlAdmin, controlProposer, controlExecutor, openExecutor, controlCanceller] = await Promise.all([
    client.readContract({ address: timelock, abi, functionName: "getMinDelay", blockNumber }),
    readScenarioCodeHash(context, 1, timelock, blockNumber, keccak256),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [defaultAdminRole, timelock], blockNumber }),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [defaultAdminRole, controlAddress], blockNumber }),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [proposerRole, controlAddress], blockNumber }),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [executorRole, controlAddress], blockNumber }),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [executorRole, zeroAddress], blockNumber }),
    client.readContract({ address: timelock, abi, functionName: "hasRole", args: [cancellerRole, controlAddress], blockNumber }),
  ]);
  return {
    address: timelock,
    minDelaySec: minDelay.toString(),
    codeHash: runtimeHash,
    selfAdmin,
    controlAdmin,
    controlProposer,
    controlExecutor,
    openExecutor,
    controlCanceller,
  };
}

function controlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `paxg:1:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const token = scenarioStageTargetAddress(context, "PAXG token proxy", 1);
    const controlAddress = scenarioStageTargetAddress(context, "Control address", 1);
    const [outerTimelock, implementation, supplyControlRaw, tokenDefaultAdminRaw, paused, controlCodeBytes] = await Promise.all([
      readScenarioStoredAddress(context, 1, token, zosAdminSlot, blockNumber),
      readScenarioStoredAddress(context, 1, token, zosImplementationSlot, blockNumber),
      client.readContract({ address: token, abi, functionName: "supplyControl", blockNumber }),
      client.readContract({ address: token, abi, functionName: "defaultAdmin", blockNumber }),
      client.readContract({ address: token, abi, functionName: "paused", blockNumber }),
      readScenarioCodeBytes(context, 1, controlAddress, blockNumber),
    ]);
    const supplyControl = supplyControlRaw.toLowerCase() as Address;
    const tokenDefaultAdmin = tokenDefaultAdminRaw.toLowerCase() as Address;
    const [
      implementationCodeHash,
      supplyControlImplementation,
      supplyControlDefaultAdminRaw,
      controlHoldsPause,
      controlHoldsAssetProtection,
      controlHoldsManagerRole,
      outer,
      defaultAdminTl,
    ] = await Promise.all([
      readScenarioCodeHash(context, 1, implementation, blockNumber, keccak256),
      readScenarioStoredAddress(context, 1, supplyControl, erc1967ImplementationSlot, blockNumber),
      client.readContract({ address: supplyControl, abi, functionName: "defaultAdmin", blockNumber }),
      client.readContract({ address: token, abi, functionName: "hasRole", args: [pauseRole, controlAddress], blockNumber }),
      client.readContract({ address: token, abi, functionName: "hasRole", args: [assetProtectionRole, controlAddress], blockNumber }),
      client.readContract({ address: supplyControl, abi, functionName: "hasRole", args: [managerRole, controlAddress], blockNumber }),
      timelockState(context, outerTimelock, controlAddress, blockNumber),
      timelockState(context, tokenDefaultAdmin, controlAddress, blockNumber),
    ]);
    const supplyControlCodeHash = await readScenarioCodeHash(context, 1, supplyControlImplementation, blockNumber, keccak256);
    return {
      token,
      controlAddress: controlAddress.toLowerCase() as Address,
      controlCodeBytes,
      paused,
      implementation,
      implementationCodeHash,
      supplyControl,
      supplyControlImplementation,
      supplyControlCodeHash,
      tokenDefaultAdmin,
      supplyControlDefaultAdmin: supplyControlDefaultAdminRaw.toLowerCase() as Address,
      controlHoldsPause,
      controlHoldsAssetProtection,
      controlHoldsManagerRole,
      outerTimelock: outer,
      defaultAdminTimelock: defaultAdminTl,
    };
  });
}

function replayTimelockRoles(
  context: ScenarioCheckContext,
  timelock: Address,
  controlAddress: Address,
  baseline: bigint,
  blockNumber: bigint,
) {
  return replayScenarioTimelockRoles(context, 1, timelock, controlAddress, baseline, blockNumber, roleEvents, {
    defaultAdmin: defaultAdminRole,
    proposer: proposerRole,
    executor: executorRole,
    canceller: cancellerRole,
  });
}

const twoDecimalFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

async function quoteUniswapV3PaxgUsdc(context: ScenarioCheckContext, poolSourceId: string, amountPaxg: bigint, blockNumber: bigint): Promise<bigint> {
  const { client } = requireScenarioChain(context, 1);
  const token = scenarioStageTargetAddress(context, "PAXG token proxy", 1);
  const pool = scenarioSourceAddress(context.record, poolSourceId);
  const quoter = scenarioSourceAddress(context.record, "uniswap-quoter");
  const [token0, token1, fee] = await Promise.all([
    client.readContract({ address: pool, abi: poolAbi, functionName: "token0", blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "token1", blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "fee", blockNumber }),
  ]);
  const pair = [token0.toLowerCase(), token1.toLowerCase()];
  if (!pair.includes(token.toLowerCase()) || !pair.includes(usdcAddress)) {
    throw new Error(`Uniswap pool ${pool} does not match recorded PAXG/USDC pair`);
  }
  const call = await client.call({
    to: quoter,
    data: encodeFunctionData({
      abi: quoteAbi,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn: token, tokenOut: usdcAddress, amountIn: amountPaxg * 10n ** 18n, fee, sqrtPriceLimitX96: 0n }],
    }),
    blockNumber,
  });
  if (!call.data) throw new Error(`Uniswap QuoterV2 returned empty data for ${poolSourceId}`);
  const [amountOut] = decodeFunctionResult({ abi: quoteAbi, functionName: "quoteExactInputSingle", data: call.data });
  return amountOut;
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "manager-uncap",
    label: "Control address has empty code and can add an uncapped supply controller immediately",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await controlPlane(context, blockNumber);
      const data = encodeFunctionData({ abi, functionName: "addSupplyController", args: [probeMinter, 0n, 0n, [], true] });
      return compareEvidence(
        {
          controlHoldsManagerRole: plane.controlHoldsManagerRole,
          controlCodeBytes: plane.controlCodeBytes,
          uncappedControllerSimulation: await simulate(context, plane.controlAddress, plane.supplyControl, data, blockNumber),
        },
        {
          controlHoldsManagerRole: true,
          controlCodeBytes: 0,
          uncappedControllerSimulation: "call succeeded",
        },
        "RateLimit skips limit enforcement when refillPerSecond is zero; a succeeding addSupplyController(probe, 0, 0, [], true) from the code-less control address confirms immediate uncapped-minter registration outside both 24-hour timelocks.",
      );
    },
  },
  {
    id: "sole-timelock-control",
    label: "Control address is sole proposer, executor and canceller of both PAXG TimelockControllers",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = scenarioSourceBlock(context, "eth-state");
      const plane = await controlPlane(context, blockNumber);
      const recordedOuter = scenarioStageTargetAddress(context, "Outer proxy-admin TimelockController", 1).toLowerCase() as Address;
      const recordedDefault = scenarioStageTargetAddress(context, "Default-admin TimelockController", 1).toLowerCase() as Address;
      const tokenUpgradeData = encodeFunctionData({ abi, functionName: "upgradeTo", args: [plane.implementation] });
      const scUpgradeData = encodeFunctionData({ abi, functionName: "upgradeTo", args: [plane.supplyControlImplementation] });
      const outerDelay = BigInt(plane.outerTimelock.minDelaySec);
      const defaultDelay = BigInt(plane.defaultAdminTimelock.minDelaySec);
      const [
        outerRoles,
        defaultRoles,
        directUpgradeSim,
        outerUpgradeSim,
        scUpgradeSim,
        outerScheduleSim,
        defaultScheduleSim,
      ] = await Promise.all([
        replayTimelockRoles(context, recordedOuter, plane.controlAddress, baseline, blockNumber),
        replayTimelockRoles(context, recordedDefault, plane.controlAddress, baseline, blockNumber),
        simulate(context, plane.controlAddress, plane.token, tokenUpgradeData, blockNumber),
        simulate(context, plane.outerTimelock.address, plane.token, tokenUpgradeData, blockNumber),
        simulate(context, plane.defaultAdminTimelock.address, plane.supplyControl, scUpgradeData, blockNumber),
        simulate(
          context,
          plane.controlAddress,
          plane.outerTimelock.address,
          encodeFunctionData({ abi, functionName: "schedule", args: [plane.token, 0n, tokenUpgradeData, zeroBytes32, probeSalt, outerDelay] }),
          blockNumber,
        ),
        simulate(
          context,
          plane.controlAddress,
          plane.defaultAdminTimelock.address,
          encodeFunctionData({ abi, functionName: "schedule", args: [plane.supplyControl, 0n, scUpgradeData, zeroBytes32, probeSalt, defaultDelay] }),
          blockNumber,
        ),
      ]);
      return compareEvidence(
        {
          outerTimelock: plane.outerTimelock.address,
          tokenDefaultAdmin: plane.tokenDefaultAdmin,
          supplyControlDefaultAdmin: plane.supplyControlDefaultAdmin,
          controlCodeBytes: plane.controlCodeBytes,
          outerSelfAdmin: plane.outerTimelock.selfAdmin,
          outerControlAdmin: plane.outerTimelock.controlAdmin,
          outerControlProposer: plane.outerTimelock.controlProposer,
          outerControlExecutor: plane.outerTimelock.controlExecutor,
          outerOpenExecutor: plane.outerTimelock.openExecutor,
          outerControlCanceller: plane.outerTimelock.controlCanceller,
          defaultSelfAdmin: plane.defaultAdminTimelock.selfAdmin,
          defaultControlAdmin: plane.defaultAdminTimelock.controlAdmin,
          defaultControlProposer: plane.defaultAdminTimelock.controlProposer,
          defaultControlExecutor: plane.defaultAdminTimelock.controlExecutor,
          defaultOpenExecutor: plane.defaultAdminTimelock.openExecutor,
          defaultControlCanceller: plane.defaultAdminTimelock.controlCanceller,
          outerReplayedRoles: outerRoles,
          defaultReplayedRoles: defaultRoles,
          directUpgradeSimulation: directUpgradeSim,
          outerUpgradeSimulation: outerUpgradeSim,
          supplyControlUpgradeSimulation: scUpgradeSim,
          outerScheduleSimulation: outerScheduleSim,
          defaultScheduleSimulation: defaultScheduleSim,
        },
        {
          outerTimelock: recordedOuter,
          tokenDefaultAdmin: recordedDefault,
          supplyControlDefaultAdmin: recordedDefault,
          controlCodeBytes: 0,
          outerSelfAdmin: true,
          outerControlAdmin: false,
          outerControlProposer: true,
          outerControlExecutor: true,
          outerOpenExecutor: false,
          outerControlCanceller: true,
          defaultSelfAdmin: true,
          defaultControlAdmin: false,
          defaultControlProposer: true,
          defaultControlExecutor: true,
          defaultOpenExecutor: false,
          defaultControlCanceller: true,
          outerReplayedRoles: {
            admin: [recordedOuter],
            proposer: [plane.controlAddress],
            executor: [plane.controlAddress],
            canceller: [plane.controlAddress],
          },
          defaultReplayedRoles: {
            admin: [recordedDefault],
            proposer: [plane.controlAddress],
            executor: [plane.controlAddress],
            canceller: [plane.controlAddress],
          },
          directUpgradeSimulation: "execution reverted",
          outerUpgradeSimulation: "call succeeded",
          supplyControlUpgradeSimulation: "call succeeded",
          outerScheduleSimulation: "call succeeded",
          defaultScheduleSimulation: "call succeeded",
        },
        "Replays all RoleGranted/RoleRevoked logs after the evidence pin on both TimelockControllers to ensure no independent guardian or canceller was added and that the code-less control address still schedules and executes upgrades through both timelocks.",
      );
    },
  },
  {
    id: "shared-holder-controls",
    label: "PAXG paused state, pause and asset-protection controls, and 24-hour timelock delays",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await controlPlane(context, blockNumber);
      const [pauseSim, freezeSim] = await Promise.all([
        simulate(context, plane.controlAddress, plane.token, encodeFunctionData({ abi, functionName: "pause" }), blockNumber),
        simulate(context, plane.controlAddress, plane.token, encodeFunctionData({ abi, functionName: "freeze", args: [probeMinter] }), blockNumber),
      ]);
      return compareEvidence(
        {
          paused: plane.paused,
          controlHoldsPause: plane.controlHoldsPause,
          controlHoldsAssetProtection: plane.controlHoldsAssetProtection,
          outerMinDelaySec: plane.outerTimelock.minDelaySec,
          defaultAdminMinDelaySec: plane.defaultAdminTimelock.minDelaySec,
          pauseSimulation: pauseSim,
          freezeSimulation: freezeSim,
        },
        {
          paused: false,
          controlHoldsPause: true,
          controlHoldsAssetProtection: true,
          outerMinDelaySec: "86400",
          defaultAdminMinDelaySec: "86400",
          pauseSimulation: "call succeeded",
          freezeSimulation: "call succeeded",
        },
        "Tracks holder-control role ownership, live pause state, and both 86,400-second timelock minimum delays.",
      );
    },
  },
  {
    id: "code-pins",
    label: "PAXG token, SupplyControl and TimelockController pointers and runtime code hashes",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        implementation: plane.implementation,
        implementationCodeHash: plane.implementationCodeHash,
        supplyControl: plane.supplyControl,
        supplyControlImplementation: plane.supplyControlImplementation,
        supplyControlCodeHash: plane.supplyControlCodeHash,
        outerTimelock: plane.outerTimelock.address,
        outerTimelockCodeHash: plane.outerTimelock.codeHash,
        tokenDefaultAdmin: plane.tokenDefaultAdmin,
        defaultAdminTimelockCodeHash: plane.defaultAdminTimelock.codeHash,
      });
      return compareEvidence(
        pick(await controlPlane(context, blockNumber)),
        pick(await controlPlane(context, scenarioSourceBlock(context, "eth-state"))),
        "Changed logic requires source review of PAXG V2 mint, pause, freeze, SupplyControl rate-limit, and TimelockController paths before relying on this record.",
      );
    },
  },
  {
    id: "capped-controllers",
    kind: "observation",
    label: "Every Ethereum PAXG supply controller has a nonzero refill rate",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const plane = await controlPlane(context, blockNumber);
      const controllers = await client.readContract({
        address: plane.supplyControl,
        abi,
        functionName: "getAllSupplyControllerAddresses",
        blockNumber,
      });
      const configs: { controller: string; limitCapacity: string; refillPerSecond: string; allowAnyMintAndBurnAddress: boolean }[] = [];
      for (const controller of controllers) {
        const [limit, , allowAny] = await client.readContract({
          address: plane.supplyControl,
          abi,
          functionName: "getSupplyControllerConfig",
          args: [controller],
          blockNumber,
        });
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
        observed: { controllerCount: configs.length, controllers: configs, uncapped },
        recorded: { uncapped: [] },
        reason: "Controller caps are routinely tuned; this reports any controller whose zero refill rate disables its rate limit.",
      };
    },
  },
  {
    id: "v2-transfer-fee-removed",
    kind: "observation",
    label: "PAXG V2 has no legacy on-chain transfer-fee getter (feeRate reverts)",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await controlPlane(context, blockNumber);
      const feeProbe = await simulate(
        context,
        plane.controlAddress,
        plane.token,
        encodeFunctionData({ abi, functionName: "feeRate" }),
        blockNumber,
      );
      return compareEvidence(
        { feeRateProbe: feeProbe },
        { feeRateProbe: "execution reverted" },
        "PAXG V2 removed the legacy v1 on-chain transfer-fee storage and fee-controller switches; fees are now assessed off-chain on conversion and redemption.",
      );
    },
  },
  {
    id: "ethereum-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum PAXG contract supply" },
    label: "Ethereum PAXG totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Ethereum PAXG contract supply")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Ethereum PAXG supply figure is missing" };
      const token = scenarioStageTargetAddress(context, "PAXG token proxy", 1);
      const [supply, decimals] = await Promise.all([
        client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: token, abi, functionName: "decimals", blockNumber }),
      ]);
      const formatted = `${twoDecimalFormatter.format(Number(formatUnits(supply, decimals)))} PAXG`;
      return compareEvidence(formatted, recorded, "Contract supply includes frozen access-restricted balances and issuer inventory.");
    },
  },
  {
    id: "usdc-exit-quote",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Quoted USDC exit (100 PAXG per pool, two Uniswap V3 pools)" },
    label: "Uniswap V3 PAXG/USDC 0.05% and 0.30% static quotes (100 PAXG each)",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Quoted USDC exit (100 PAXG per pool, two Uniswap V3 pools)")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Uniswap V3 USDC exit-quote figure is missing" };
      const [out05, out30] = await Promise.all([
        quoteUniswapV3PaxgUsdc(context, "uniswap-paxg-usdc-05", 100n, blockNumber),
        quoteUniswapV3PaxgUsdc(context, "uniswap-paxg-usdc-30", 100n, blockNumber),
      ]);
      const combinedUsdc = Number(out05 + out30) / 1e6;
      const formatted = `$${(combinedUsdc / 1e6).toFixed(2)}M`;
      return compareEvidence(
        formatted,
        recorded,
        `Static single-pool quotes for 100 PAXG each (0.05%: ${(Number(out05) / 1e6).toFixed(2)} USDC, 0.30%: ${(Number(out30) / 1e6).toFixed(2)} USDC); liquidity moves routinely.`,
      );
    },
  },
  scenarioDocumentWatch(
    "redemption-and-custody-terms",
    "PAX Gold terms (eligibility, 430-PAXG bar minimum, freezes and upgrades), dashboard market-hours guide, transparency page, and KPMG report",
    [
      { sourceId: "paxg-terms", publisher: "Paxos" },
      { sourceId: "paxg-guide", publisher: "Paxos" },
      { sourceId: "paxg-transparency", publisher: "Paxos" },
      { sourceId: "kpmg-report", publisher: "KPMG / Paxos" },
    ],
    "Manual document review required. On-chain reads cannot establish verified-customer eligibility, the 430 PAXG full-bar physical delivery requirement, London gold market-hours gating, Brink's Global Services and ICBC Standard Bank London vault custody disclosures, or how Paxos would reconcile balances after a hostile upgrade.",
  ),
];

export default checks;
