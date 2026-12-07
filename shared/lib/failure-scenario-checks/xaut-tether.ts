import { encodeFunctionData, formatUnits, keccak256, parseAbi, toHex, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue, ScenarioCheckVerdict } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

// EIP-1967 TransparentUpgradeableProxy storage slots.
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const adminSlot = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
// Gnosis Safe guard and singleton slots.
const guardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const singletonSlot = toHex(0n, { size: 32 });
const sentinel: Address = "0x0000000000000000000000000000000000000001";
// Code-less recipient used strictly inside eth_call simulations.
const probeRecipient: Address = "0x00000000000000000000000000000000000a77ac";
const wordPattern = /^0x[0-9a-fA-F]{64}$/;

const abi = parseAbi([
  "function owner() view returns (address)",
  "function required() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function isBlocked(address) view returns (bool)",
  "function token() view returns (address)",
  "function endpoint() view returns (address)",
  "function oftContract() view returns (address)",
  "function delegates(address) view returns (address)",
  "function mint(address,uint256)",
  "function upgrade(address,address)",
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) view returns (uint256 amountOut,uint160,uint32,uint256)",
]);

const destChains = [
  { chainId: 42161, name: "Arbitrum", stateSourceId: "arb-state", tokenSourceId: "arb-token", oftSourceId: "arb-oft" },
  { chainId: 56, name: "BNB Chain", stateSourceId: "bsc-state", tokenSourceId: "bsc-token", oftSourceId: "bsc-oft" },
] as const;
type DestChain = (typeof destChains)[number];

function baselineBlock(context: ScenarioCheckContext, sourceId: string): bigint {
  const source = context.record.sources.find((entry) => entry.id === sourceId);
  if (source?.block === undefined) throw new Error(`XAUT ${sourceId} evidence block is missing`);
  return BigInt(source.block);
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string) {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" as const : "changed" as const,
    observed,
    recorded,
    reason,
  };
}

function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; cause?: unknown };
    if (entry.name === "ExecutionRevertedError" || entry.code === 3 || /execution reverted/i.test(entry.details ?? "")) {
      return true;
    }
    current = entry.cause;
  }
  return false;
}

async function requireStorageWord(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address, slot, blockNumber });
  if (!value || !wordPattern.test(value)) {
    throw new Error(`Storage word unavailable at ${address}, slot ${slot}, chain ${chainId}, block ${blockNumber}`);
  }
  return value.toLowerCase() as Hex;
}

async function storedAddress(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Address> {
  const word = await requireStorageWord(context, chainId, address, slot, blockNumber);
  return `0x${word.slice(-40)}`;
}

async function codeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  blockNumber: bigint,
): Promise<string> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (!code || code === "0x") {
    throw new Error(`No contract code at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return keccak256(code);
}

/** eth_call from `account`: deterministic reverts are observations, transport errors fail closed as unavailable. */
async function simulate(
  context: ScenarioCheckContext,
  chainId: number,
  account: Address,
  to: Address,
  data: Hex,
  blockNumber: bigint,
) {
  const { client } = requireScenarioChain(context, chainId);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

async function safeState(
  context: ScenarioCheckContext,
  chainId: number,
  safe: Address,
  blockNumber: bigint,
) {
  const { client } = requireScenarioChain(context, chainId);
  const threshold = await client.readContract({ address: safe, abi, functionName: "getThreshold", blockNumber });
  if (threshold < 1n) throw new Error(`Safe at ${safe} on chain ${chainId} returned invalid zero threshold`);
  const owners = await client.readContract({ address: safe, abi, functionName: "getOwners", blockNumber });
  if (owners.length === 0) throw new Error(`Safe at ${safe} on chain ${chainId} returned empty owners`);
  const guard = await requireStorageWord(context, chainId, safe, guardSlot, blockNumber);
  const modules: string[] = [];
  let cursor: Address = sentinel;
  const seen = new Set<string>();
  do {
    if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycles at ${safe} on chain ${chainId}`);
    seen.add(cursor.toLowerCase());
    const [page, next] = await client.readContract({
      address: safe, abi, functionName: "getModulesPaginated", args: [cursor, 100n], blockNumber,
    });
    modules.push(...page.map((entry) => entry.toLowerCase()));
    cursor = next;
  } while (cursor.toLowerCase() !== sentinel);
  const singleton = await storedAddress(context, chainId, safe, singletonSlot, blockNumber);
  const ownerCodes: { address: string; codeHash: Hex | null }[] = [];
  for (const address of [...owners].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    const code = await client.getBytecode({ address, blockNumber });
    let ownerCodeHash: Hex | null;
    if (code === undefined || code === "0x") {
      ownerCodeHash = null;
    } else if (typeof code === "string" && /^0x[0-9a-fA-F]+$/.test(code) && code.length % 2 === 0) {
      ownerCodeHash = keccak256(code as Hex);
    } else {
      throw new Error(`Malformed or missing bytecode at Safe owner ${address}, chain ${chainId}, block ${blockNumber}`);
    }
    ownerCodes.push({ address: address.toLowerCase(), codeHash: ownerCodeHash });
  }
  return {
    threshold: threshold.toString(),
    ownerCount: owners.length,
    owners: ownerCodes,
    modules: modules.sort(),
    guard,
    safeCodeHash: await codeHash(context, chainId, safe, blockNumber),
    singleton,
    singletonCodeHash: await codeHash(context, chainId, singleton, blockNumber),
  };
}

function issuerControlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `xaut:1:${blockNumber}:issuer-plane`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const token = scenarioSourceAddress(context.record, "token");
    const implementation = await storedAddress(context, 1, token, implementationSlot, blockNumber);
    const proxyAdmin = await storedAddress(context, 1, token, adminSlot, blockNumber);
    const tokenOwner = (await client.readContract({ address: token, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const proxyAdminOwner = (await client.readContract({ address: proxyAdmin, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    return {
      token: token.toLowerCase(),
      implementation,
      proxyAdmin,
      tokenOwner,
      proxyAdminOwner,
      proxyCodeHash: await codeHash(context, 1, token, blockNumber),
      implementationCodeHash: await codeHash(context, 1, implementation, blockNumber),
      proxyAdminCodeHash: await codeHash(context, 1, proxyAdmin, blockNumber),
      tokenOwnerCodeHash: await codeHash(context, 1, tokenOwner, blockNumber),
      proxyAdminOwnerCodeHash: await codeHash(context, 1, proxyAdminOwner, blockNumber),
    };
  });
}

function ethOftLockboxPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `xaut:1:${blockNumber}:oft-lockbox`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const adapter = scenarioSourceAddress(context.record, "eth-oft-adapter");
    const expectedSafe = scenarioSourceAddress(context.record, "xaut0-safe").toLowerCase() as Address;
    const implementation = await storedAddress(context, 1, adapter, implementationSlot, blockNumber);
    const proxyAdmin = await storedAddress(context, 1, adapter, adminSlot, blockNumber);
    const owner = (await client.readContract({ address: adapter, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const proxyAdminOwner = (await client.readContract({ address: proxyAdmin, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const innerToken = (await client.readContract({ address: adapter, abi, functionName: "token", blockNumber })).toLowerCase();
    const endpoint = (await client.readContract({ address: adapter, abi, functionName: "endpoint", blockNumber })).toLowerCase() as Address;
    const delegate = (await client.readContract({ address: endpoint, abi, functionName: "delegates", args: [adapter], blockNumber })).toLowerCase();
    const safe = owner === expectedSafe ? await safeState(context, 1, owner, blockNumber) : null;
    return {
      adapter: adapter.toLowerCase(),
      implementation,
      proxyAdmin,
      owner,
      proxyAdminOwner,
      innerToken,
      endpoint,
      delegate,
      adapterCodeHash: await codeHash(context, 1, adapter, blockNumber),
      implementationCodeHash: await codeHash(context, 1, implementation, blockNumber),
      proxyAdminCodeHash: await codeHash(context, 1, proxyAdmin, blockNumber),
      safe,
    };
  });
}

function destXaut0Plane(context: ScenarioCheckContext, chain: DestChain, blockNumber: bigint) {
  return memoizeRead(context, `xaut:${chain.chainId}:${blockNumber}:dest-plane`, async () => {
    const { client } = requireScenarioChain(context, chain.chainId);
    const token = scenarioSourceAddress(context.record, chain.tokenSourceId);
    const oft = scenarioSourceAddress(context.record, chain.oftSourceId);
    const expectedSafe = scenarioSourceAddress(context.record, "xaut0-safe").toLowerCase() as Address;
    const tokenImpl = await storedAddress(context, chain.chainId, token, implementationSlot, blockNumber);
    const tokenAdmin = await storedAddress(context, chain.chainId, token, adminSlot, blockNumber);
    const tokenOwner = (await client.readContract({ address: token, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const tokenAdminOwner = (await client.readContract({ address: tokenAdmin, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const tokenOft = (await client.readContract({ address: token, abi, functionName: "oftContract", blockNumber })).toLowerCase();
    const oftImpl = await storedAddress(context, chain.chainId, oft, implementationSlot, blockNumber);
    const oftAdmin = await storedAddress(context, chain.chainId, oft, adminSlot, blockNumber);
    const oftOwner = (await client.readContract({ address: oft, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const oftAdminOwner = (await client.readContract({ address: oftAdmin, abi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const oftToken = (await client.readContract({ address: oft, abi, functionName: "token", blockNumber })).toLowerCase();
    const endpoint = (await client.readContract({ address: oft, abi, functionName: "endpoint", blockNumber })).toLowerCase() as Address;
    const delegate = (await client.readContract({ address: endpoint, abi, functionName: "delegates", args: [oft], blockNumber })).toLowerCase();
    const safe = tokenOwner === expectedSafe ? await safeState(context, chain.chainId, tokenOwner, blockNumber) : null;
    return {
      token: token.toLowerCase(),
      tokenImpl,
      tokenAdmin,
      tokenOwner,
      tokenAdminOwner,
      tokenOft,
      tokenCodeHash: await codeHash(context, chain.chainId, token, blockNumber),
      tokenImplCodeHash: await codeHash(context, chain.chainId, tokenImpl, blockNumber),
      tokenAdminCodeHash: await codeHash(context, chain.chainId, tokenAdmin, blockNumber),
      oft: oft.toLowerCase(),
      oftImpl,
      oftAdmin,
      oftOwner,
      oftAdminOwner,
      oftToken,
      endpoint,
      delegate,
      oftCodeHash: await codeHash(context, chain.chainId, oft, blockNumber),
      oftImplCodeHash: await codeHash(context, chain.chainId, oftImpl, blockNumber),
      oftAdminCodeHash: await codeHash(context, chain.chainId, oftAdmin, blockNumber),
      safe,
    };
  });
}

const destChecks: readonly ScenarioCheck[] = destChains.flatMap((chain): ScenarioCheck[] => [
  {
    id: "xaut0-safe-threshold",
    label: `${chain.name} XAUt0 Safe threshold, zero guard, and immediate mint/upgrade`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const observed = await destXaut0Plane(context, chain, blockNumber);
      const recorded = await destXaut0Plane(context, chain, baselineBlock(context, chain.stateSourceId));
      const expectedSafe = scenarioSourceAddress(context.record, "xaut0-safe").toLowerCase() as Address;
      const thresholdMatch = context.record.keyFigures
        .find((entry) => entry.label === "XAUt0 omnichain Safe signing threshold")
        ?.value.match(/^(\d+) of \d+$/);
      if (!thresholdMatch) return { verdict: "unavailable", reason: "Recorded XAUt0 Safe signing threshold is missing" };
      if (!observed.safe || !recorded.safe ||
          observed.safe.safeCodeHash !== recorded.safe.safeCodeHash ||
          observed.safe.singletonCodeHash !== recorded.safe.singletonCodeHash) {
        return {
          verdict: "changed",
          observed,
          recorded,
          reason: `The reviewed Safe no longer owns ${chain.name} XAUt0 or its Safe runtime changed; re-verify threshold and delay.`,
        };
      }
      const mintData = encodeFunctionData({ abi, functionName: "mint", args: [probeRecipient, 1_000_000n] });
      const upgradeTokenData = encodeFunctionData({
        abi, functionName: "upgrade", args: [observed.token as Address, observed.tokenImpl],
      });
      const upgradeOftData = encodeFunctionData({
        abi, functionName: "upgrade", args: [observed.oft as Address, observed.oftImpl],
      });
      const mintSimulation = await simulate(context, chain.chainId, expectedSafe, observed.token as Address, mintData, blockNumber);
      const upgradeTokenSimulation = await simulate(context, chain.chainId, expectedSafe, observed.tokenAdmin, upgradeTokenData, blockNumber);
      const upgradeOftSimulation = await simulate(context, chain.chainId, expectedSafe, observed.oftAdmin, upgradeOftData, blockNumber);
      const holds =
        observed.tokenOwner === expectedSafe &&
        observed.tokenAdminOwner === expectedSafe &&
        observed.oftOwner === expectedSafe &&
        observed.oftAdminOwner === expectedSafe &&
        observed.delegate === expectedSafe &&
        BigInt(observed.safe.threshold) <= BigInt(thresholdMatch[1]) &&
        observed.safe.guard === zeroHash &&
        mintSimulation === "call succeeded" &&
        upgradeTokenSimulation === "call succeeded" &&
        upgradeOftSimulation === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          threshold: observed.safe.threshold,
          guard: observed.safe.guard,
          tokenOwner: observed.tokenOwner,
          tokenAdminOwner: observed.tokenAdminOwner,
          oftOwner: observed.oftOwner,
          oftAdminOwner: observed.oftAdminOwner,
          delegate: observed.delegate,
          mintSimulation,
          upgradeTokenSimulation,
          upgradeOftSimulation,
        },
        recorded: {
          maximumThreshold: thresholdMatch[1],
          guard: zeroHash,
          expectedSafe,
          mintSimulation: "call succeeded",
          upgradeTokenSimulation: "call succeeded",
          upgradeOftSimulation: "call succeeded",
        },
        reason: `Simulated Safe mint and ProxyAdmin.upgrade calls confirm whether three signatures still control ${chain.name} XAUt0 with no guard.`,
      };
    },
  },
  {
    id: "xaut0-bridge-drift",
    label: `${chain.name} XAUt0 Safe composition, pointers, endpoint, and runtimes`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      return compare(
        await destXaut0Plane(context, chain, blockNumber),
        await destXaut0Plane(context, chain, baselineBlock(context, chain.stateSourceId)),
        `Review ${chain.name} XAUt0 Safe roster, pointers, or runtime drift and re-pin the record.`,
      );
    },
  },
]);

const checks: readonly ScenarioCheck[] = [
  {
    id: "issuer-threshold",
    label: "Reviewed legacy issuer multisig owns Ethereum XAUT and ProxyAdmin with three confirmations",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const observed = await issuerControlPlane(context, blockNumber);
      const recorded = await issuerControlPlane(context, baselineBlock(context, "token"));
      const expectedWallet = scenarioSourceAddress(context.record, "owner-wallet").toLowerCase() as Address;
      const thresholdMatch = context.record.keyFigures
        .find((entry) => entry.label === "Ethereum issuer signing threshold")
        ?.value.match(/^(\d+) of \d+$/);
      if (!thresholdMatch) return { verdict: "unavailable", reason: "Recorded Ethereum issuer signing threshold is missing" };
      const ownershipHolds =
        observed.tokenOwner === expectedWallet &&
        observed.proxyAdminOwner === expectedWallet &&
        observed.tokenOwnerCodeHash === recorded.tokenOwnerCodeHash;
      if (!ownershipHolds) {
        return {
          verdict: "changed",
          observed: {
            tokenOwner: observed.tokenOwner,
            proxyAdminOwner: observed.proxyAdminOwner,
            tokenOwnerCodeHash: observed.tokenOwnerCodeHash,
          },
          recorded: {
            tokenOwner: expectedWallet,
            proxyAdminOwner: expectedWallet,
            tokenOwnerCodeHash: recorded.tokenOwnerCodeHash,
          },
          reason: "The reviewed 3-of-6 legacy multisig no longer owns both Ethereum XAUT and its ProxyAdmin, or its runtime changed.",
        };
      }
      const required = await client.readContract({ address: expectedWallet, abi, functionName: "required", blockNumber });
      if (required < 1n) return { verdict: "unavailable", reason: "Issuer multisig reported an invalid zero threshold" };
      return {
        verdict: required > BigInt(thresholdMatch[1]) ? "changed" : "holds",
        observed: { required: required.toString(), tokenOwner: observed.tokenOwner, proxyAdminOwner: observed.proxyAdminOwner },
        recorded: { maximumRequired: thresholdMatch[1], tokenOwner: expectedWallet, proxyAdminOwner: expectedWallet },
      };
    },
  },
  {
    id: "issuer-immediate-power",
    label: "Ethereum issuer multisig can execute immediate unbacked mint and ProxyAdmin upgrade",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const observed = await issuerControlPlane(context, blockNumber);
      const recorded = await issuerControlPlane(context, baselineBlock(context, "token"));
      const token = scenarioSourceAddress(context.record, "token");
      const mintData = encodeFunctionData({ abi, functionName: "mint", args: [probeRecipient, 1_000_000n] });
      const upgradeData = encodeFunctionData({ abi, functionName: "upgrade", args: [token, observed.implementation] });
      const mintSimulation = await simulate(context, 1, observed.tokenOwner, token, mintData, blockNumber);
      const upgradeSimulation = await simulate(context, 1, observed.proxyAdminOwner, observed.proxyAdmin, upgradeData, blockNumber);
      const planeMatches = compare(observed, recorded).verdict === "holds";
      const holds = planeMatches && mintSimulation === "call succeeded" && upgradeSimulation === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: { ...observed, mintSimulation, upgradeSimulation },
        recorded: { ...recorded, mintSimulation: "call succeeded", upgradeSimulation: "call succeeded" },
        reason: "A delay, veto, or supply cap can enter through a new owner or changed runtime, or cause simulated mint/upgrade calls to revert.",
      };
    },
  },
  {
    id: "issuer-config-drift",
    label: "Ethereum XAUT pointers, contract runtimes, and legacy multisig signer roster",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const wallet = scenarioSourceAddress(context.record, "owner-wallet");
      async function snapshot(at: bigint) {
        const plane = await issuerControlPlane(context, at);
        const signers = await client.readContract({ address: wallet, abi, functionName: "getOwners", blockNumber: at });
        if (signers.length === 0) throw new Error("Issuer multisig returned an empty signer roster");
        return { plane, signers: signers.map((entry) => entry.toLowerCase()).sort() };
      }
      return compare(await snapshot(blockNumber), await snapshot(baselineBlock(context, "token")));
    },
  },
  {
    id: "xaut0-safe-threshold",
    label: "Ethereum XAUt0 lockbox Safe threshold, zero guard, and immediate upgrade",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const observed = await ethOftLockboxPlane(context, blockNumber);
      const recorded = await ethOftLockboxPlane(context, baselineBlock(context, "eth-oft-adapter"));
      const expectedSafe = scenarioSourceAddress(context.record, "xaut0-safe").toLowerCase() as Address;
      const thresholdMatch = context.record.keyFigures
        .find((entry) => entry.label === "XAUt0 omnichain Safe signing threshold")
        ?.value.match(/^(\d+) of \d+$/);
      if (!thresholdMatch) return { verdict: "unavailable", reason: "Recorded XAUt0 Safe signing threshold is missing" };
      if (!observed.safe || !recorded.safe ||
          observed.safe.safeCodeHash !== recorded.safe.safeCodeHash ||
          observed.safe.singletonCodeHash !== recorded.safe.singletonCodeHash) {
        return {
          verdict: "changed",
          observed,
          recorded,
          reason: "The reviewed Safe no longer owns the Ethereum XAUt0 lockbox or its Safe runtime changed.",
        };
      }
      const upgradeData = encodeFunctionData({
        abi, functionName: "upgrade", args: [observed.adapter as Address, observed.implementation],
      });
      const upgradeSimulation = await simulate(context, 1, expectedSafe, observed.proxyAdmin, upgradeData, blockNumber);
      const holds =
        observed.owner === expectedSafe &&
        observed.proxyAdminOwner === expectedSafe &&
        observed.delegate === expectedSafe &&
        observed.innerToken === scenarioSourceAddress(context.record, "token").toLowerCase() &&
        BigInt(observed.safe.threshold) <= BigInt(thresholdMatch[1]) &&
        observed.safe.guard === zeroHash &&
        upgradeSimulation === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          threshold: observed.safe.threshold,
          guard: observed.safe.guard,
          owner: observed.owner,
          proxyAdminOwner: observed.proxyAdminOwner,
          delegate: observed.delegate,
          innerToken: observed.innerToken,
          upgradeSimulation,
        },
        recorded: {
          maximumThreshold: thresholdMatch[1],
          guard: zeroHash,
          owner: expectedSafe,
          proxyAdminOwner: expectedSafe,
          delegate: expectedSafe,
          innerToken: scenarioSourceAddress(context.record, "token").toLowerCase(),
          upgradeSimulation: "call succeeded",
        },
        reason: "Simulated ProxyAdmin.upgrade from the Safe tests whether three signatures can still replace the Ethereum OFT lockbox immediately.",
      };
    },
  },
  {
    id: "xaut0-bridge-drift",
    label: "Ethereum XAUt0 lockbox Safe composition, pointers, endpoint, and runtimes",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      return compare(
        await ethOftLockboxPlane(context, blockNumber),
        await ethOftLockboxPlane(context, baselineBlock(context, "eth-oft-adapter")),
        "Review Ethereum XAUt0 lockbox Safe roster, pointers, or runtime drift and re-pin the record.",
      );
    },
  },
  ...destChecks,
  {
    id: "ethereum-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum contract supply" },
    label: "Ethereum XAUT totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const token = scenarioSourceAddress(context.record, "token");
      async function supply(at: bigint) {
        const raw = await client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber: at });
        const decimals = await client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at });
        return formatUnits(raw, Number(decimals));
      }
      return compare(
        await supply(blockNumber),
        await supply(baselineBlock(context, "token")),
        "Contract supply includes treasury inventory available for sale and units locked in the XAUt0 adapter.",
      );
    },
  },
  {
    id: "oft-adapter-locked",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum XAUT locked in OFT adapter" },
    label: "Ethereum XAUT balance locked in the XAUt0 OFT adapter",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const token = scenarioSourceAddress(context.record, "token");
      const adapter = scenarioSourceAddress(context.record, "eth-oft-adapter");
      async function locked(at: bigint) {
        const raw = await client.readContract({ address: token, abi, functionName: "balanceOf", args: [adapter], blockNumber: at });
        const decimals = await client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at });
        const blocked = await client.readContract({ address: token, abi, functionName: "isBlocked", args: [adapter], blockNumber: at });
        return { lockedXaut: formatUnits(raw, Number(decimals)), adapterIsBlocked: blocked };
      }
      return compare(await locked(blockNumber), await locked(baselineBlock(context, "eth-oft-adapter")));
    },
  },
  {
    id: "peripheral-xaut0-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "Pinned Arbitrum and BNB Chain XAUt0 supplies" },
    label: "Arbitrum and BNB Chain XAUt0 totalSupply",
    async run(context) {
      async function supplies(useBaseline: boolean) {
        const out: Record<string, string> = {};
        for (const chain of destChains) {
          const { client, blockNumber } = requireScenarioChain(context, chain.chainId);
          const at = useBaseline ? baselineBlock(context, chain.stateSourceId) : blockNumber;
          const token = scenarioSourceAddress(context.record, chain.tokenSourceId);
          const raw = await client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber: at });
          const decimals = await client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at });
          out[chain.name] = formatUnits(raw, Number(decimals));
        }
        return out;
      }
      return compare(await supplies(false), await supplies(true));
    },
  },
  {
    id: "uniswap-v3-depth",
    kind: "figure",
    recordField: { collection: "exposure", label: "Static Ethereum DEX liquidity" },
    label: "Uniswap V3 XAUT/USDT 0.05% and 0.30% pool balances and 50 XAUT quotes",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const token = scenarioSourceAddress(context.record, "token");
      const usdt = scenarioSourceAddress(context.record, "usdt");
      const quoter = scenarioSourceAddress(context.record, "uniswap-quoter");
      const pool05 = scenarioSourceAddress(context.record, "uniswap-xaut-usdt-05");
      const pool30 = scenarioSourceAddress(context.record, "uniswap-xaut-usdt-30");
      async function readDepth(at: bigint) {
        const [xaut05, usdt05, xaut30, usdt30, quote05, quote30] = await Promise.all([
          client.readContract({ address: token, abi, functionName: "balanceOf", args: [pool05], blockNumber: at }),
          client.readContract({ address: usdt, abi, functionName: "balanceOf", args: [pool05], blockNumber: at }),
          client.readContract({ address: token, abi, functionName: "balanceOf", args: [pool30], blockNumber: at }),
          client.readContract({ address: usdt, abi, functionName: "balanceOf", args: [pool30], blockNumber: at }),
          client.readContract({
            address: quoter, abi, functionName: "quoteExactInputSingle",
            args: [{ tokenIn: token, tokenOut: usdt, amountIn: 50_000_000n, fee: 500, sqrtPriceLimitX96: 0n }],
            blockNumber: at,
          }),
          client.readContract({
            address: quoter, abi, functionName: "quoteExactInputSingle",
            args: [{ tokenIn: token, tokenOut: usdt, amountIn: 50_000_000n, fee: 3000, sqrtPriceLimitX96: 0n }],
            blockNumber: at,
          }),
        ]);
        return {
          pool05Xaut: formatUnits(xaut05, 6),
          pool05Usdt: formatUnits(usdt05, 6),
          pool30Xaut: formatUnits(xaut30, 6),
          pool30Usdt: formatUnits(usdt30, 6),
          quote50Xaut05Usdt: formatUnits(quote05[0], 6),
          quote50Xaut30Usdt: formatUnits(quote30[0], 6),
        };
      }
      return compare(
        await readDepth(blockNumber),
        await readDepth(baselineBlock(context, "uniswap-xaut-usdt-05")),
        "Static single-pool quotes; liquidity and spot gold prices move routinely.",
      );
    },
  },
  scenarioDocumentWatch(
    "universal-redemption",
    "Tether Gold KYC gate, 430 XAUT full-bar deposit, 25 bps fee, and Switzerland-only delivery terms",
    [{ sourceId: "rid", publisher: "TG Commodities (Tether Gold)" }],
    "Manual document review required. On-chain reads cannot establish KYC eligibility, the 430 XAUT whole-bar minimum, the 25 bps fee, or Switzerland-only delivery. Also re-read gold.tether.to/legal/termsofservice and gold.tether.to/legal/feeschedule in a JavaScript-enabled browser because gold.tether.to renders its legal tabs client-side as a React SPA.",
  ),
  scenarioDocumentWatch(
    "custody-disclosure",
    "Tether Gold Swiss related-party custodian disclosure and BDO ISAE 3000R reserve assurance",
    [
      { sourceId: "rid", publisher: "TG Commodities (Tether Gold)" },
      { sourceId: "attestation", publisher: "BDO Advisory Services S.r.l." },
    ],
    "Manual document review required. Check whether TG Commodities names the Swiss vault custodian, revises related-party custody or bar-loss clauses, or publishes a newer quarterly BDO report on gold.tether.to/reports.",
  ),
];

export default checks;
