import { formatUnits, isHex, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const adminSlot = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const guardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const singletonSlot = toHex(0n, { size: 32 });
const sentinel = "0x0000000000000000000000000000000000000001";
const abi = parseAbi([
  "function owner() view returns (address)",
  "function getToken() view returns (address)",
  "function getChecker() view returns (address)",
  "function defaultAdmin() view returns (address)",
  "function getRoleMembers(bytes32) view returns (address[])",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function totalSupply() view returns (uint256)",
]);

function baselineBlock(context: ScenarioCheckContext, chainId: number): bigint {
  const sourceId = chainId === 1 ? "roles-eth" : "roles-bsc";
  const source = context.record.sources.find((entry) => entry.id === sourceId);
  if (source?.block === undefined) throw new Error(`USD1 ${sourceId} evidence block is missing`);
  return BigInt(source.block);
}

function tokenAddress(context: ScenarioCheckContext): Address {
  const stages = context.record.branchPoint?.branches.flatMap((branch) => branch.stages) ?? [];
  const token = stages.flatMap((stage) => stage.targets ?? []).find((target) => target.label === "USD1 token proxy");
  if (!token) throw new Error("Recorded USD1 token proxy target is missing");
  return token.address;
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string) {
  return { verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" as const : "changed" as const, observed, recorded, reason };
}

async function storedAddress(context: ScenarioCheckContext, chainId: number, address: Address, slot: Hex, blockNumber: bigint): Promise<Address> {
  const { client } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address, slot, blockNumber });
  if (!value || !/^0x0{24}[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`Unavailable address storage at ${address}, slot ${slot}`);
  }
  return `0x${value.slice(-40)}` as Address;
}

async function readBytecode(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<Hex | null> {
  const { client } = requireScenarioChain(context, chainId);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return null;
  if (typeof code !== "string" || !isHex(code, { even: true })) {
    throw new Error(`Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return code;
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<string> {
  const code = await readBytecode(context, chainId, address, blockNumber);
  if (!code) throw new Error(`No contract code at ${address}, chain ${chainId}, block ${blockNumber}`);
  return keccak256(code);
}

async function roleMembers(context: ScenarioCheckContext, chainId: number, governor: Address, role: string, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const members = await client.readContract({ address: governor, abi, functionName: "getRoleMembers", args: [keccak256(toHex(role))], blockNumber });
  return members.map((member) => member.toLowerCase() as Address).sort();
}

async function minters(context: ScenarioCheckContext, chainId: number, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const governor = await client.readContract({ address: tokenAddress(context), abi, functionName: "owner", blockNumber });
  const members = await roleMembers(context, chainId, governor, "MINTER_ROLE", blockNumber);
  const codeSizes: { address: string; codeBytes: number }[] = [];
  for (const address of members) {
    const code = await readBytecode(context, chainId, address, blockNumber);
    codeSizes.push({ address, codeBytes: code ? (code.length - 2) / 2 : 0 });
  }
  return { governor: governor.toLowerCase(), hasPlainEoa: codeSizes.some((entry) => entry.codeBytes === 0), minters: codeSizes };
}

async function mintPath(context: ScenarioCheckContext, chainId: number, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const token = tokenAddress(context);
  const governor = await client.readContract({ address: token, abi, functionName: "owner", blockNumber });
  const implementation = await storedAddress(context, chainId, token, implementationSlot, blockNumber);
  const checker = await client.readContract({ address: governor, abi, functionName: "getChecker", blockNumber });
  const governedToken = await client.readContract({ address: governor, abi, functionName: "getToken", blockNumber });
  return {
    governor: governor.toLowerCase() as Address,
    governedToken: governedToken.toLowerCase(),
    implementation: implementation.toLowerCase(),
    checker: checker.toLowerCase(),
    proxyCodeHash: await codeHash(context, chainId, token, blockNumber),
    governorCodeHash: await codeHash(context, chainId, governor, blockNumber),
    implementationCodeHash: await codeHash(context, chainId, implementation, blockNumber),
  };
}

async function safeState(context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const threshold = await client.readContract({ address: safe, abi, functionName: "getThreshold", blockNumber });
  const owners = await client.readContract({ address: safe, abi, functionName: "getOwners", blockNumber });
  const guard = await client.getStorageAt({ address: safe, slot: guardSlot, blockNumber });
  if (!guard || !/^0x[0-9a-fA-F]{64}$/.test(guard)) throw new Error(`Safe guard storage unavailable at ${safe}`);
  const modules: string[] = [];
  let cursor: Address = sentinel;
  const seen = new Set<string>();
  do {
    if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycles at ${safe}`);
    seen.add(cursor.toLowerCase());
    const [page, next] = await client.readContract({ address: safe, abi, functionName: "getModulesPaginated", args: [cursor, 100n], blockNumber });
    modules.push(...page.map((module) => module.toLowerCase()));
    cursor = next;
  } while (cursor.toLowerCase() !== sentinel);
  const singleton = await storedAddress(context, chainId, safe, singletonSlot, blockNumber);
  const ownerCodes: { address: string; codeHash: Hex | null }[] = [];
  for (const address of [...owners].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    const code = await readBytecode(context, chainId, address, blockNumber);
    ownerCodes.push({ address: address.toLowerCase(), codeHash: code ? keccak256(code) : null });
  }
  return {
    threshold: threshold.toString(),
    ownerCount: owners.length,
    owners: ownerCodes,
    modules: modules.sort(),
    guard: guard.toLowerCase(),
    safeCodeHash: await codeHash(context, chainId, safe, blockNumber),
    singleton: singleton.toLowerCase(),
    singletonCodeHash: await codeHash(context, chainId, singleton, blockNumber),
  };
}

async function upgradePath(context: ScenarioCheckContext, chainId: number, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const admin = await storedAddress(context, chainId, tokenAddress(context), adminSlot, blockNumber);
  const safe = await client.readContract({ address: admin, abi, functionName: "owner", blockNumber });
  const state = safe.toLowerCase() === scenarioSourceAddress(context.record, "safe-proxyadmin").toLowerCase()
    ? await safeState(context, chainId, safe, blockNumber)
    : null;
  return { admin, safe, adminCodeHash: await codeHash(context, chainId, admin, blockNumber), state };
}

async function roleControls(context: ScenarioCheckContext, chainId: number, governor: Address, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const adminSafe = await client.readContract({ address: governor, abi, functionName: "defaultAdmin", blockNumber });
  const roles: Record<string, ScenarioCheckValue> = {};
  let adminSafeState: ScenarioCheckValue | undefined;
  for (const role of ["MINTER_ROLE", "FREEZER_ROLE", "PAUSER_ROLE", "UNPAUSER_ROLE"]) {
    const members = await roleMembers(context, chainId, governor, role, blockNumber);
    const holders: ScenarioCheckValue[] = [];
    for (const address of members) {
      const code = await readBytecode(context, chainId, address, blockNumber);
      if (!code) {
        holders.push({ address, codeBytes: 0 });
      } else if (address === adminSafe.toLowerCase()) {
        adminSafeState ??= await safeState(context, chainId, address, blockNumber);
        holders.push({ address, safe: adminSafeState });
      } else {
        // WalletSimple is an immutable EIP-1167 clone. Compare its delegated
        // implementation as well, rather than treating clone code as its logic.
        const cloneTarget = code.match(/^0x363d3d373d3d3d363d73([0-9a-fA-F]{40})5af43d82803e903d91602b57fd5bf3$/)?.[1];
        holders.push({ address, codeHash: keccak256(code), ...(cloneTarget ? { implementation: `0x${cloneTarget.toLowerCase()}`, implementationCodeHash: await codeHash(context, chainId, `0x${cloneTarget}`, blockNumber) } : {}) });
      }
    }
    roles[role] = holders;
  }
  return { adminSafe, roles };
}

const checks: readonly ScenarioCheck[] = [1, 56].flatMap((chainId): ScenarioCheck[] => {
  const chainLabel = chainId === 1 ? "Ethereum" : "BNB Chain";
  const readMintPath = (context: ScenarioCheckContext, block: bigint) =>
    memoizeRead(context, `usd1:mint:${chainId}:${block}`, () => mintPath(context, chainId, block));
  const readUpgradePath = (context: ScenarioCheckContext, block: bigint) =>
    memoizeRead(context, `usd1:upgrade:${chainId}:${block}`, () => upgradePath(context, chainId, block));
  return [
    {
      id: "single-key-minter",
      label: `${chainLabel} MINTER_ROLE plain EOAs`,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context, chainId);
        const observed = await minters(context, chainId, blockNumber);
        return { verdict: observed.hasPlainEoa ? "holds" : "changed", observed, recorded: { hasPlainEoa: true } };
      },
    },
    {
      id: "proxyadmin-safe-guard",
      label: `${chainLabel} ProxyAdmin owner Safe signing threshold`,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context, chainId);
        const observed = await readUpgradePath(context, blockNumber);
        const recorded = await readUpgradePath(context, baselineBlock(context, chainId));
        if (!observed.state || !recorded.state || observed.state.singletonCodeHash !== recorded.state.singletonCodeHash ||
            observed.state.safeCodeHash !== recorded.state.safeCodeHash) {
          return { verdict: "unavailable", observed, recorded, reason: "Confirm signing requirements on the changed ProxyAdmin owner or Safe code." };
        }
        return { verdict: BigInt(observed.state.threshold) > 3n ? "changed" : "holds", observed, recorded };
      },
    },
    {
      id: "control-delay",
      label: `${chainLabel} mandatory mint or upgrade delay, cap or checker`,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context, chainId);
        const baseline = baselineBlock(context, chainId);
        const { checker, ...observedMintCode } = await readMintPath(context, blockNumber);
        const { checker: recordedChecker, ...recordedMintCode } = await readMintPath(context, baseline);
        const observedUpgrade = await readUpgradePath(context, blockNumber);
        const recordedUpgrade = await readUpgradePath(context, baseline);
        const observed = { checker, mint: observedMintCode, upgrade: observedUpgrade };
        const recorded = { checker: recordedChecker, mint: recordedMintCode, upgrade: recordedUpgrade };
        const mintUnchanged = compare(observedMintCode, recordedMintCode).verdict === "holds";
        // The reviewed governor calls a configured checker; its default-admin handover delay is separate.
        if (mintUnchanged && checker !== zeroAddress) {
          return { verdict: "changed", observed, recorded, reason: "The source-reviewed mint route calls the configured checker." };
        }
        if (!mintUnchanged || observedUpgrade.admin !== recordedUpgrade.admin ||
            observedUpgrade.adminCodeHash !== recordedUpgrade.adminCodeHash || !observedUpgrade.state || !recordedUpgrade.state ||
            observedUpgrade.state.safeCodeHash !== recordedUpgrade.state.safeCodeHash ||
            observedUpgrade.state.singletonCodeHash !== recordedUpgrade.state.singletonCodeHash ||
            observedUpgrade.state.guard !== zeroHash) {
          return { verdict: "unavailable", observed, recorded, reason: "Review the changed route or guard for an enforced delay, issuance cap or checker." };
        }
        return { verdict: "holds", observed, recorded };
      },
    },
    {
      id: "control-drift",
      label: `${chainLabel} role, code and authority drift`,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context, chainId);
        const read = async (block: bigint) => {
          const mint = await readMintPath(context, block);
          const upgrade = await readUpgradePath(context, block);
          return { mint, upgrade, controls: await roleControls(context, chainId, mint.governor, block) };
        };
        return compare(await read(blockNumber), await read(baselineBlock(context, chainId)));
      },
    },
    {
      id: `contract-supply-${chainId}`,
      label: `${chainLabel} contract supply`,
      kind: "figure",
      recordField: { collection: "exposure", label: "Pinned-block supply" },
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context, chainId);
        const address = tokenAddress(context);
        const read = async (block: bigint) => formatUnits(await client.readContract({
          address, abi, functionName: "totalSupply", blockNumber: block,
        }), 18);
        return compare(await read(blockNumber), await read(baselineBlock(context, chainId)));
      },
    },
  ];
});

export default [
  ...checks,
  scenarioDocumentWatch("universal-redemption", "Universal issuer cash redemption eligibility",
    [{ sourceId: "bitgo-terms", publisher: "BitGo" }, { sourceId: "bitgo-services-terms", publisher: "BitGo" }],
    "Review whether the terms remove the account and eligibility gate for direct par redemption by every holder."),
] satisfies readonly ScenarioCheck[];
