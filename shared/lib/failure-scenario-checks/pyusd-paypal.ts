import { encodeFunctionData, isHex, keccak256, parseAbi, toHex } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

// ZeppelinOS AdminUpgradeabilityProxy slots (keccak256("org.zeppelinos.proxy.admin" / ".implementation")).
const adminSlot = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";
const implementationSlot = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
// SupplyControl is a UUPS ERC-1967 proxy.
const erc1967ImplementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const managerRole = keccak256(toHex("SUPPLY_CONTROLLER_MANAGER_ROLE"));
const pauseRole = keccak256(toHex("PAUSE_ROLE"));
const assetProtectionRole = keccak256(toHex("ASSET_PROTECTION_ROLE"));
// Fresh, code-less probe address used only inside eth_call simulations.
const probeMinter: Address = "0x00000000000000000000000000000000000a77ac";
const abi = parseAbi([
  "function supplyControl() view returns (address)",
  "function defaultAdmin() view returns (address)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function getAllSupplyControllerAddresses() view returns (address[])",
  "function getSupplyControllerConfig(address) view returns ((uint256 limitCapacity, uint256 refillPerSecond), address[], bool)",
  "function upgradeTo(address)",
  "function addSupplyController(address,uint256,uint256,address[],bool)",
  "function get_dy(int128,int128,uint256) view returns (uint256)",
  // The v4 Quoter is non-view but answers eth_call; declared view so it runs through readContract.
  "function quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes)) view returns (uint256,uint256)",
]);
const chains = [
  { chainId: 1, name: "Ethereum", sourceId: "eth-state" },
  { chainId: 42161, name: "Arbitrum", sourceId: "arb-state" },
] as const;
type Chain = (typeof chains)[number];

function baselineBlock(context: ScenarioCheckContext, chain: Chain): bigint {
  const source = context.record.sources.find((entry) => entry.id === chain.sourceId);
  if (source?.block === undefined) throw new Error(`PYUSD ${chain.sourceId} evidence block is missing`);
  return BigInt(source.block);
}

function target(context: ScenarioCheckContext, label: string, chainId: number): Address {
  const stages = [...context.record.stages, ...(context.record.branchPoint?.branches.flatMap((branch) => branch.stages) ?? [])];
  const found = stages.flatMap((stage) => stage.targets ?? []).find((entry) => entry.label === label && entry.chainId === chainId);
  if (!found) throw new Error(`Recorded target "${label}" on chain ${chainId} is missing`);
  return found.address;
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string) {
  return { verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" as const : "changed" as const, observed, recorded, reason };
}

function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; cause?: unknown };
    if (entry.name === "ExecutionRevertedError" || entry.code === 3 || /execution reverted/i.test(entry.details ?? "")) return true;
    current = entry.cause;
  }
  return false;
}

async function storedAddress(context: ScenarioCheckContext, chainId: number, address: Address, slot: Hex, blockNumber: bigint): Promise<Address> {
  const { client } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address, slot, blockNumber });
  if (!value || !/^0x0{24}[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`Unavailable address storage at ${address}, slot ${slot}, chain ${chainId}`);
  }
  return `0x${value.slice(-40).toLowerCase()}` as Address;
}

async function codeBytes(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<number> {
  const { client } = requireScenarioChain(context, chainId);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || !isHex(code, { even: true })) {
    throw new Error(`Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return (code.length - 2) / 2;
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<string> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (!isHex(code, { even: true }) || code === "0x") {
    throw new Error(`No contract code at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return keccak256(code);
}

/** eth_call from `account`: a deterministic revert is an observation, any other failure is unavailable. */
async function simulate(context: ScenarioCheckContext, chainId: number, account: Address, to: Address, data: Hex, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

function controlPlane(context: ScenarioCheckContext, chain: Chain, blockNumber: bigint) {
  return memoizeRead(context, `pyusd:${chain.chainId}:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, chain.chainId);
    const token = target(context, "PYUSD token proxy", chain.chainId);
    const manager = target(context, "Supply-controller manager", chain.chainId);
    const admin = await storedAddress(context, chain.chainId, token, adminSlot, blockNumber);
    const implementation = await storedAddress(context, chain.chainId, token, implementationSlot, blockNumber);
    const supplyControl = (await client.readContract({ address: token, abi, functionName: "supplyControl", blockNumber })).toLowerCase() as Address;
    const supplyControlImplementation = await storedAddress(context, chain.chainId, supplyControl, erc1967ImplementationSlot, blockNumber);
    return {
      admin,
      adminCodeBytes: await codeBytes(context, chain.chainId, admin, blockNumber),
      implementation,
      implementationCodeHash: await codeHash(context, chain.chainId, implementation, blockNumber),
      supplyControl,
      supplyControlImplementation,
      supplyControlCodeHash: await codeHash(context, chain.chainId, supplyControlImplementation, blockNumber),
      tokenDefaultAdmin: (await client.readContract({ address: token, abi, functionName: "defaultAdmin", blockNumber })).toLowerCase(),
      managerHoldsPause: await client.readContract({ address: token, abi, functionName: "hasRole", args: [pauseRole, manager], blockNumber }),
      managerHoldsAssetProtection: await client.readContract({ address: token, abi, functionName: "hasRole", args: [assetProtectionRole, manager], blockNumber }),
      supplyControlDefaultAdmin: (await client.readContract({ address: supplyControl, abi, functionName: "defaultAdmin", blockNumber })).toLowerCase(),
      managerHoldsManagerRole: await client.readContract({ address: supplyControl, abi, functionName: "hasRole", args: [managerRole, manager], blockNumber }),
      managerCodeBytes: await codeBytes(context, chain.chainId, manager, blockNumber),
    };
  });
}

const chainChecks: readonly ScenarioCheck[] = chains.flatMap((chain): ScenarioCheck[] => [
  {
    id: "upgrade-admin-codeless",
    label: `${chain.name} proxy admin has empty code and can upgrade immediately`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      const token = target(context, "PYUSD token proxy", chain.chainId);
      const data = encodeFunctionData({ abi, functionName: "upgradeTo", args: [plane.implementation] });
      return compare(
        { adminCodeBytes: plane.adminCodeBytes, upgradeSimulation: await simulate(context, chain.chainId, plane.admin, token, data, blockNumber) },
        { adminCodeBytes: 0, upgradeSimulation: "call succeeded" },
        "A simulated upgradeTo(current implementation) from the current admin tests that one code-less signature still swaps logic in the same transaction; code at the admin needs review for a new threshold or delay.",
      );
    },
  },
  {
    id: "manager-uncap",
    label: `${chain.name} manager can add a zero-refill (uncapped) supply controller`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      const manager = target(context, "Supply-controller manager", chain.chainId);
      const data = encodeFunctionData({ abi, functionName: "addSupplyController", args: [probeMinter, 0n, 0n, [], true] });
      return compare(
        {
          managerHoldsManagerRole: plane.managerHoldsManagerRole,
          managerCodeBytes: plane.managerCodeBytes,
          uncappedControllerSimulation: await simulate(context, chain.chainId, manager, plane.supplyControl, data, blockNumber),
        },
        { managerHoldsManagerRole: true, managerCodeBytes: 0, uncappedControllerSimulation: "call succeeded" },
        "RateLimit skips its check when refillPerSecond is zero; a successful simulated addSupplyController(probe, 0, 0, [], true) shows the manager can still register an uncapped minter in one call. Code drift behind the call is reported by code-pins.",
      );
    },
  },
  {
    id: "shared-admin",
    label: `${chain.name} proxy admin is the recorded shared upgrade admin`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const plane = await controlPlane(context, chain, blockNumber);
      return compare({ admin: plane.admin }, { admin: target(context, "Upgrade admin", chain.chainId).toLowerCase() });
    },
  },
  {
    id: "role-holders",
    label: `${chain.name} token and SupplyControl admin and holder-control roles`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        tokenDefaultAdmin: plane.tokenDefaultAdmin,
        managerHoldsPause: plane.managerHoldsPause,
        managerHoldsAssetProtection: plane.managerHoldsAssetProtection,
        supplyControlDefaultAdmin: plane.supplyControlDefaultAdmin,
      });
      return compare(pick(await controlPlane(context, chain, blockNumber)), pick(await controlPlane(context, chain, baselineBlock(context, chain))));
    },
  },
  {
    id: "code-pins",
    label: `${chain.name} token and SupplyControl implementation pointers and runtime`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        implementation: plane.implementation,
        implementationCodeHash: plane.implementationCodeHash,
        supplyControl: plane.supplyControl,
        supplyControlImplementation: plane.supplyControlImplementation,
        supplyControlCodeHash: plane.supplyControlCodeHash,
      });
      return compare(pick(await controlPlane(context, chain, blockNumber)), pick(await controlPlane(context, chain, baselineBlock(context, chain))),
        "Changed logic requires source review of the mint, rate-limit and holder-control paths before relying on the recorded replay.");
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
        configs.push({ controller: controller.toLowerCase(), limitCapacity: limit.limitCapacity.toString(), refillPerSecond: limit.refillPerSecond.toString(), allowAnyMintAndBurnAddress: allowAny });
      }
      const uncapped = configs.filter((entry) => entry.refillPerSecond === "0").map((entry) => entry.controller);
      return {
        verdict: uncapped.length === 0 ? "holds" : "changed",
        observed: { controllers: configs, uncapped },
        recorded: { uncapped: [] },
        reason: "Caps are routinely edited; this reports any controller whose zero refill rate disables its limit, the condition behind the October 2025 mis-mint.",
      };
    },
  },
]);

async function evmSupply(context: ScenarioCheckContext) {
  let total = 0n;
  for (const chain of chains) {
    const { client, blockNumber } = requireScenarioChain(context, chain.chainId);
    total += await client.readContract({ address: target(context, "PYUSD token proxy", chain.chainId), abi, functionName: "totalSupply", blockNumber });
  }
  return total;
}

async function nearParExits(context: ScenarioCheckContext, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, 1);
  const token = target(context, "PYUSD token proxy", 1);
  const usds = scenarioSourceAddress(context.record, "usds");
  const units = (amount: bigint) => amount * 10n ** 6n;
  const [v4Usds] = await client.readContract({
    address: scenarioSourceAddress(context.record, "v4-usds"), abi, functionName: "quoteExactInputSingle",
    args: [[[token, usds, 5, 1, "0x0000000000000000000000000000000000000000"], true, units(25_000_000n), "0x"]], blockNumber,
  });
  const crvUsd = await client.readContract({ address: scenarioSourceAddress(context.record, "curve-crvusd"), abi, functionName: "get_dy", args: [0n, 1n, units(25_000_000n)], blockNumber });
  const usdc = await client.readContract({ address: scenarioSourceAddress(context.record, "curve-usdc"), abi, functionName: "get_dy", args: [0n, 1n, units(12_000_000n)], blockNumber });
  // USDS and crvUSD use 18 decimals, USDC 6.
  const total = Number(v4Usds / 10n ** 12n + crvUsd / 10n ** 12n + usdc) / 1e6;
  return `${(total / 1e6).toFixed(1)}M`;
}

export default [
  ...chainChecks,
  {
    id: "evm-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "PYUSD on Ethereum and Arbitrum" },
    label: "Ethereum plus Arbitrum PYUSD totalSupply",
    async run(context) {
      const recorded = context.record.keyFigures.find((entry) => entry.label === "PYUSD on Ethereum and Arbitrum")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded EVM supply figure is missing" };
      const observed = `${(Number(await evmSupply(context) / 10n ** 6n) / 1e9).toFixed(2)}B PYUSD`;
      return compare(observed, recorded, "Contract units include issuer and bridge inventory.");
    },
  },
  {
    id: "near-par-exits",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Quoted near-par exits, three Ethereum pools" },
    label: "Uniswap v4 USDS (25M in), Curve crvUSD (25M in) and Curve USDC (12M in) quoted outputs",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Quoted near-par exits, three Ethereum pools")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded exit-depth figure is missing" };
      return compare(await nearParExits(context, blockNumber), recorded, "Static quotes, each pool alone; liquidity moves routinely.");
    },
  },
  scenarioDocumentWatch("redemption-terms", "Paxos USD stablecoin redemption-eligibility, redemption and upgrade/freeze terms (sections 2.2.2, 2.7, 3.5)",
    [{ sourceId: "paxos-terms", publisher: "Paxos" }],
    "Manual document review required. RPC reads cannot establish who may redeem, whether redemption needs an on-chain transfer, or how Paxos would reissue after a hostile upgrade. Also re-read the paypal-crypto-terms source by hand for the $1.00 PayPal and Venmo sale; paypal.com returns HTTP 403 to this runner's fetch."),
] satisfies readonly ScenarioCheck[];
