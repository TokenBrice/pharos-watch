import { formatUnits, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import {
  ERC1967_SLOTS,
  readSafeWithOwnerCodeHashes,
  compareEvidence,
  memoizeRead,
  readScenarioBytecode,
  readScenarioCodeBytes,
  readScenarioCodeHash,
  readScenarioStoredAddress,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  scenarioSourceBlock,
  scenarioStageTargetAddress,
} from "./context";

const abi = parseAbi([
  "function owner() view returns (address)",
  "function getToken() view returns (address)",
  "function getChecker() view returns (address)",
  "function defaultAdmin() view returns (address)",
  "function getRoleMembers(bytes32) view returns (address[])",
  "function totalSupply() view returns (uint256)",
]);

const baselineBlock = (context: ScenarioCheckContext, chainId: number) =>
  scenarioSourceBlock(context, chainId === 1 ? "roles-eth" : "roles-bsc");

const tokenAddress = (context: ScenarioCheckContext) =>
  scenarioStageTargetAddress(context, "USD1 token proxy");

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
    codeSizes.push({ address, codeBytes: await readScenarioCodeBytes(context, chainId, address, blockNumber) });
  }
  return { governor: governor.toLowerCase(), hasPlainEoa: codeSizes.some((entry) => entry.codeBytes === 0), minters: codeSizes };
}

async function mintPath(context: ScenarioCheckContext, chainId: number, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const token = tokenAddress(context);
  const governor = await client.readContract({ address: token, abi, functionName: "owner", blockNumber });
  const implementation = await readScenarioStoredAddress(context, chainId, token, ERC1967_SLOTS.implementation, blockNumber);
  const checker = await client.readContract({ address: governor, abi, functionName: "getChecker", blockNumber });
  const governedToken = await client.readContract({ address: governor, abi, functionName: "getToken", blockNumber });
  return {
    governor: governor.toLowerCase() as Address,
    governedToken: governedToken.toLowerCase(),
    implementation: implementation.toLowerCase(),
    checker: checker.toLowerCase(),
    proxyCodeHash: await readScenarioCodeHash(context, chainId, token, blockNumber, keccak256),
    governorCodeHash: await readScenarioCodeHash(context, chainId, governor, blockNumber, keccak256),
    implementationCodeHash: await readScenarioCodeHash(context, chainId, implementation, blockNumber, keccak256),
  };
}

async function upgradePath(context: ScenarioCheckContext, chainId: number, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const admin = await readScenarioStoredAddress(context, chainId, tokenAddress(context), ERC1967_SLOTS.admin, blockNumber);
  const safe = await client.readContract({ address: admin, abi, functionName: "owner", blockNumber });
  const state = safe.toLowerCase() === scenarioSourceAddress(context.record, "safe-proxyadmin").toLowerCase()
    ? await readSafeWithOwnerCodeHashes(context, chainId, safe, blockNumber, keccak256)
    : null;
  return { admin, safe, adminCodeHash: await readScenarioCodeHash(context, chainId, admin, blockNumber, keccak256), state };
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
      const code = await readScenarioBytecode(context, chainId, address, blockNumber);
      if (!code) {
        holders.push({ address, codeBytes: 0 });
      } else if (address === adminSafe.toLowerCase()) {
        adminSafeState ??= await readSafeWithOwnerCodeHashes(context, chainId, address, blockNumber, keccak256);
        holders.push({ address, safe: adminSafeState });
      } else {
        // WalletSimple is an immutable EIP-1167 clone. Compare its delegated
        // implementation as well, rather than treating clone code as its logic.
        const cloneTarget = code.match(/^0x363d3d373d3d3d363d73([0-9a-fA-F]{40})5af43d82803e903d91602b57fd5bf3$/)?.[1];
        holders.push({
          address,
          codeHash: keccak256(code),
          ...(cloneTarget ? {
            implementation: `0x${cloneTarget.toLowerCase()}`,
            implementationCodeHash: await readScenarioCodeHash(context, chainId, `0x${cloneTarget}`, blockNumber, keccak256),
          } : {}),
        });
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
        const mintUnchanged = compareEvidence(observedMintCode, recordedMintCode).verdict === "holds";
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
        return compareEvidence(await read(blockNumber), await read(baselineBlock(context, chainId)));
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
        return compareEvidence(await read(blockNumber), await read(baselineBlock(context, chainId)));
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
