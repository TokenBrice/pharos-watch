import { encodeFunctionData, formatUnits, isHex, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue, ScenarioCheckVerdict } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

const implementationSlot: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const adminSlot: Hex = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const guardSlot: Hex = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const singletonSlot: Hex = toHex(0n, { size: 32 });
const sentinel: Address = "0x0000000000000000000000000000000000000001";
const probeRecipient: Address = "0x00000000000000000000000000000000000a77ac";
const probeStranger: Address = "0x000000000000000000000000000000000000dead";
const bscWhitelistedRecipient: Address = "0xeea8c1f90d6aa43a2b7adfffb9dda655cbdfb921";
const ethUsdt: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const bscUsdt: Address = "0x55d398326f99059ff775485246999027b3197955";
const bscUsdc: Address = "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d";

const tokenAbi = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function mint(address,uint256)",
  "function pause()",
  "function freeze(address)",
]);
const adminAbi = parseAbi([
  "function owner() view returns (address)",
  "function upgrade(address,address)",
]);
const safeAbi = parseAbi([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
]);
const safeMintAbi = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function operator() view returns (address)",
  "function safeAddress() view returns (address)",
  "function stableToken() view returns (address)",
  "function mintLimit() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function paused() view returns (bool)",
  "function whitelist(address) view returns (bool)",
  "function mint(address,uint256,uint256,uint256)",
]);

const evmChains = [
  { chainId: 1, name: "Ethereum", tokenSourceId: "eth-token" },
  { chainId: 56, name: "BNB Chain", tokenSourceId: "bsc-token" },
  { chainId: 42161, name: "Arbitrum", tokenSourceId: "arb-token" },
] as const;
type EvmChain = (typeof evmChains)[number];

function baselineBlock(context: ScenarioCheckContext, chain: EvmChain): bigint {
  const source = context.record.sources.find((entry) => entry.id === chain.tokenSourceId);
  if (source?.block === undefined) throw new Error(`FDUSD ${chain.tokenSourceId} evidence block is missing`);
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
    if (entry.name === "ExecutionRevertedError" || entry.code === 3 || /execution reverted/i.test(entry.details ?? "")) return true;
    current = entry.cause;
  }
  return false;
}

async function storageWord(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address, slot, blockNumber });
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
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
  const word = await storageWord(context, chainId, address, slot, blockNumber);
  if (!/^0x0{24}[0-9a-f]{40}$/.test(word)) {
    throw new Error(`Address storage word malformed at ${address}, slot ${slot}, chain ${chainId}, block ${blockNumber}`);
  }
  return `0x${word.slice(-40)}` as Address;
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (!isHex(code, { even: true }) || code === "0x") {
    throw new Error(`Bytecode unavailable at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return keccak256(code);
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

async function simulate(
  context: ScenarioCheckContext,
  chainId: number,
  account: Address,
  to: Address,
  data: Hex,
  blockNumber: bigint,
): Promise<"call succeeded" | "execution reverted"> {
  const { client } = requireScenarioChain(context, chainId);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

async function safeState(context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const threshold = await client.readContract({ address: safe, abi: safeAbi, functionName: "getThreshold", blockNumber });
  if (threshold < 1n) throw new Error(`Safe ${safe} on chain ${chainId} reported invalid zero threshold`);
  const owners = await client.readContract({ address: safe, abi: safeAbi, functionName: "getOwners", blockNumber });
  if (owners.length === 0) throw new Error(`Safe ${safe} on chain ${chainId} reported empty signer roster`);
  const guard = await storageWord(context, chainId, safe, guardSlot, blockNumber);
  const modules: string[] = [];
  let cursor: Address = sentinel;
  const seen = new Set<string>();
  do {
    if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycles at ${safe} on chain ${chainId}`);
    seen.add(cursor.toLowerCase());
    const [page, next] = await client.readContract({
      address: safe, abi: safeAbi, functionName: "getModulesPaginated", args: [cursor, 100n], blockNumber,
    });
    modules.push(...page.map((entry) => entry.toLowerCase()));
    cursor = next;
  } while (cursor.toLowerCase() !== sentinel);
  const singleton = await storedAddress(context, chainId, safe, singletonSlot, blockNumber);
  const sortedOwners = [...owners].map((address) => address.toLowerCase() as Address).sort();
  const ownerEntries: { address: string; codeBytes: number }[] = [];
  for (const address of sortedOwners) {
    ownerEntries.push({ address, codeBytes: await codeBytes(context, chainId, address, blockNumber) });
  }
  return {
    threshold: threshold.toString(),
    ownerCount: sortedOwners.length,
    owners: ownerEntries,
    modules: modules.sort(),
    guard,
    safeCodeHash: await codeHash(context, chainId, safe, blockNumber),
    singleton,
    singletonCodeHash: await codeHash(context, chainId, singleton, blockNumber),
  };
}

function readControlPlane(context: ScenarioCheckContext, chain: EvmChain, blockNumber: bigint) {
  return memoizeRead(context, `fdusd:${chain.chainId}:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, chain.chainId);
    const token = scenarioSourceAddress(context.record, chain.tokenSourceId).toLowerCase() as Address;
    const expectedSafe = scenarioSourceAddress(context.record, "owner-safe").toLowerCase() as Address;
    const implementation = await storedAddress(context, chain.chainId, token, implementationSlot, blockNumber);
    const proxyAdmin = await storedAddress(context, chain.chainId, token, adminSlot, blockNumber);
    const [tokenOwnerRaw, pendingOwnerRaw, paused, proxyAdminOwnerRaw] = await Promise.all([
      client.readContract({ address: token, abi: tokenAbi, functionName: "owner", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "pendingOwner", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "paused", blockNumber }),
      client.readContract({ address: proxyAdmin, abi: adminAbi, functionName: "owner", blockNumber }),
    ]);
    const tokenOwner = tokenOwnerRaw.toLowerCase() as Address;
    const pendingOwner = pendingOwnerRaw.toLowerCase() as Address;
    const proxyAdminOwner = proxyAdminOwnerRaw.toLowerCase() as Address;
    const safe = tokenOwner === expectedSafe
      ? await safeState(context, chain.chainId, tokenOwner, blockNumber)
      : null;
    return {
      token,
      proxyCodeHash: await codeHash(context, chain.chainId, token, blockNumber),
      implementation,
      implementationCodeHash: await codeHash(context, chain.chainId, implementation, blockNumber),
      proxyAdmin,
      proxyAdminCodeHash: await codeHash(context, chain.chainId, proxyAdmin, blockNumber),
      tokenOwner,
      pendingOwner,
      paused,
      proxyAdminOwner,
      safe,
    };
  });
}

function readBscSafeMint(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `fdusd:56:${blockNumber}:safemint`, async () => {
    const { client } = requireScenarioChain(context, 56);
    const moduleAddress = scenarioSourceAddress(context.record, "bsc-safemint").toLowerCase() as Address;
    const implementation = await storedAddress(context, 56, moduleAddress, implementationSlot, blockNumber);
    const proxyAdmin = await storedAddress(context, 56, moduleAddress, adminSlot, blockNumber);
    const [ownerRaw, pendingOwnerRaw, operatorRaw, safeAddrRaw, stableTokenRaw, mintLimit, paused, proxyAdminOwnerRaw] = await Promise.all([
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "owner", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "pendingOwner", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "operator", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "safeAddress", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "stableToken", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "mintLimit", blockNumber }),
      client.readContract({ address: moduleAddress, abi: safeMintAbi, functionName: "paused", blockNumber }),
      client.readContract({ address: proxyAdmin, abi: adminAbi, functionName: "owner", blockNumber }),
    ]);
    const operator = operatorRaw.toLowerCase() as Address;
    return {
      moduleAddress,
      proxyCodeHash: await codeHash(context, 56, moduleAddress, blockNumber),
      implementation,
      implementationCodeHash: await codeHash(context, 56, implementation, blockNumber),
      proxyAdmin,
      proxyAdminCodeHash: await codeHash(context, 56, proxyAdmin, blockNumber),
      proxyAdminOwner: proxyAdminOwnerRaw.toLowerCase() as Address,
      owner: ownerRaw.toLowerCase() as Address,
      pendingOwner: pendingOwnerRaw.toLowerCase() as Address,
      operator,
      operatorCodeBytes: await codeBytes(context, 56, operator, blockNumber),
      safeAddress: safeAddrRaw.toLowerCase() as Address,
      stableToken: stableTokenRaw.toLowerCase() as Address,
      mintLimit: mintLimit.toString(),
      paused,
    };
  });
}

function comparePublished(amount: bigint, figure: string, decimals = 18): ScenarioCheckVerdict {
  const match = figure.match(/^(\d+)\.(\d+)([BM])?\b/);
  if (!match) throw new Error(`Cannot parse recorded numeric figure: ${figure}`);
  const exponent = decimals + (match[3] === "B" ? 9 : match[3] === "M" ? 6 : 0) - match[2].length;
  if (exponent < 0) throw new Error(`Recorded figure exceeds available token precision: ${figure}`);
  const unit = 10n ** BigInt(exponent);
  const expected = BigInt(match[1] + match[2]);
  const rounded = (amount + unit / 2n) / unit;
  return {
    verdict: rounded === expected ? "holds" : "changed",
    observed: formatUnits(amount, decimals),
    recorded: figure,
    reason: "Compared at published rounding precision; routine supply movement is informational.",
  };
}

function recordedFigure(context: ScenarioCheckContext, label: string): string {
  const figure = context.record.keyFigures.find((entry) => entry.label === label)?.value;
  if (!figure) throw new Error(`Missing recorded key figure: ${label}`);
  return figure;
}

function recordedExposureFigure(context: ScenarioCheckContext, label: string, expression: RegExp): string {
  const detail = context.record.exposure.find((entry) => entry.label === label)?.detail;
  const match = detail?.match(expression)?.[1];
  if (!match) throw new Error(`Cannot parse recorded exposure figure for ${label}`);
  return match;
}

const chainChecks: readonly ScenarioCheck[] = evmChains.flatMap((chain): ScenarioCheck[] => [
  {
    id: "shared-safe-quorum-and-guard",
    label: `${chain.name} 4-of-6 Safe owns token and ProxyAdmin with zero guard and immediate mint/pause/freeze/upgrade`,
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const observed = await readControlPlane(context, chain, blockNumber);
      const baseline = await readControlPlane(context, chain, baselineBlock(context, chain));
      if (!baseline.safe) {
        return { verdict: "unavailable", reason: `Pinned ${chain.name} baseline Safe state is unavailable.` };
      }
      if (observed.tokenOwner !== observed.proxyAdminOwner) {
        return {
          verdict: "changed",
          observed: { tokenOwner: observed.tokenOwner, proxyAdminOwner: observed.proxyAdminOwner },
          recorded: { tokenOwner: baseline.tokenOwner, proxyAdminOwner: baseline.proxyAdminOwner },
          reason: `${chain.name} token owner and ProxyAdmin owner diverged; review whether control moved behind separate authorities.`,
        };
      }
      if (!observed.safe ||
          observed.safe.safeCodeHash !== baseline.safe.safeCodeHash ||
          observed.safe.singletonCodeHash !== baseline.safe.singletonCodeHash) {
        return {
          verdict: "unavailable",
          observed: { tokenOwner: observed.tokenOwner, safe: observed.safe },
          recorded: { tokenOwner: baseline.tokenOwner, safe: baseline.safe },
          reason: `Confirm threshold, guard and delay semantics on the changed ${chain.name} owner or Safe runtime.`,
        };
      }
      const mintData = encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [probeRecipient, 1_000_000_000n * 10n ** 18n] });
      const pauseData = encodeFunctionData({ abi: tokenAbi, functionName: "pause" });
      const freezeData = encodeFunctionData({ abi: tokenAbi, functionName: "freeze", args: [probeRecipient] });
      const upgradeData = encodeFunctionData({ abi: adminAbi, functionName: "upgrade", args: [observed.token, observed.implementation] });
      const simulations = {
        safeMint: await simulate(context, chain.chainId, observed.tokenOwner, observed.token, mintData, blockNumber),
        strangerMint: await simulate(context, chain.chainId, probeStranger, observed.token, mintData, blockNumber),
        safePause: await simulate(context, chain.chainId, observed.tokenOwner, observed.token, pauseData, blockNumber),
        safeFreeze: await simulate(context, chain.chainId, observed.tokenOwner, observed.token, freezeData, blockNumber),
        safeUpgrade: await simulate(context, chain.chainId, observed.proxyAdminOwner, observed.proxyAdmin, upgradeData, blockNumber),
        strangerUpgrade: await simulate(context, chain.chainId, probeStranger, observed.proxyAdmin, upgradeData, blockNumber),
      };
      const thresholdOk = BigInt(observed.safe.threshold) <= 4n;
      const guardZero = observed.safe.guard === zeroHash;
      const proxyAdminCodeSame = observed.proxyAdminCodeHash === baseline.proxyAdminCodeHash;
      const simsHold = simulations.safeMint === "call succeeded" &&
        simulations.strangerMint === "execution reverted" &&
        simulations.safePause === "call succeeded" &&
        simulations.safeFreeze === "call succeeded" &&
        simulations.safeUpgrade === "call succeeded" &&
        simulations.strangerUpgrade === "execution reverted";
      if (!proxyAdminCodeSame) {
        return {
          verdict: "unavailable",
          observed: { proxyAdmin: observed.proxyAdmin, proxyAdminCodeHash: observed.proxyAdminCodeHash, simulations },
          recorded: { proxyAdmin: baseline.proxyAdmin, proxyAdminCodeHash: baseline.proxyAdminCodeHash },
          reason: `${chain.name} ProxyAdmin runtime changed; review for an enforced upgrade timelock.`,
        };
      }
      return {
        verdict: thresholdOk && guardZero && simsHold ? "holds" : "changed",
        observed: { threshold: observed.safe.threshold, guard: observed.safe.guard, simulations },
        recorded: {
          maximumThreshold: "4",
          guard: zeroHash,
          simulations: {
            safeMint: "call succeeded",
            strangerMint: "execution reverted",
            safePause: "call succeeded",
            safeFreeze: "call succeeded",
            safeUpgrade: "call succeeded",
            strangerUpgrade: "execution reverted",
          },
        },
        reason: `${chain.name} Safe threshold, zero guard, and immediate eth_call probes for mint, pause, freeze, and ProxyAdmin upgrade.`,
      };
    },
  },
  {
    id: "role-separation-containment",
    label: `${chain.name} pause and freeze remain bound to the same owner as mint and ProxyAdmin`,
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const observed = await readControlPlane(context, chain, blockNumber);
      const baseline = await readControlPlane(context, chain, baselineBlock(context, chain));
      const sameOwner = observed.tokenOwner === observed.proxyAdminOwner;
      const sameImpl = observed.implementationCodeHash === baseline.implementationCodeHash;
      if (!sameImpl) {
        return {
          verdict: "unavailable",
          observed: {
            implementation: observed.implementation,
            implementationCodeHash: observed.implementationCodeHash,
            tokenOwner: observed.tokenOwner,
            proxyAdminOwner: observed.proxyAdminOwner,
          },
          recorded: {
            implementation: baseline.implementation,
            implementationCodeHash: baseline.implementationCodeHash,
            tokenOwner: baseline.tokenOwner,
            proxyAdminOwner: baseline.proxyAdminOwner,
          },
          reason: `${chain.name} StablecoinV2 runtime changed; review whether pause and freeze were separated from owner().`,
        };
      }
      return {
        verdict: sameOwner ? "holds" : "changed",
        observed: {
          tokenOwner: observed.tokenOwner,
          proxyAdminOwner: observed.proxyAdminOwner,
          implementationCodeHash: observed.implementationCodeHash,
        },
        recorded: {
          tokenOwner: baseline.tokenOwner,
          proxyAdminOwner: baseline.proxyAdminOwner,
          implementationCodeHash: baseline.implementationCodeHash,
        },
        reason: `Verified StablecoinV2 binds mint, pause, and freeze to owner(), matching ProxyAdmin.owner() on ${chain.name}.`,
      };
    },
  },
  {
    id: "evm-signer-and-code-pins",
    label: `${chain.name} Safe signers, modules, pending owner, and contract code hashes`,
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, chain.chainId);
      const baseline = baselineBlock(context, chain);
      const snapshot = async (at: bigint) => ({
        controlPlane: await readControlPlane(context, chain, at),
        ...(chain.chainId === 56 ? { safeMint: await readBscSafeMint(context, at) } : {}),
      });
      return compare(
        await snapshot(blockNumber),
        await snapshot(baseline),
        `Re-pin trigger: records any drift in ${chain.name} signer rosters, modules, pendingOwner, or contract runtimes.`,
      );
    },
  },
]);

const bscSafeMintCheck: ScenarioCheck = {
  id: "bsc-safemint-operator-removed",
  label: "BNB Chain SafeMint module enabled with code-less EOA operator and uncapped-cumulative per-call limit",
  async run(context): Promise<ScenarioCheckVerdict> {
    const { client, blockNumber } = requireScenarioChain(context, 56);
    const bscChain = evmChains[1];
    const baseline = baselineBlock(context, bscChain);
    const plane = await readControlPlane(context, bscChain, blockNumber);
    const observed = await readBscSafeMint(context, blockNumber);
    const recorded = await readBscSafeMint(context, baseline);
    if (!plane.safe) {
      return { verdict: "unavailable", reason: "BNB Chain owner Safe state is unavailable." };
    }
    const moduleEnabled = plane.safe.modules.includes(observed.moduleAddress);
    if (observed.implementationCodeHash !== recorded.implementationCodeHash) {
      return {
        verdict: "unavailable",
        observed: { implementation: observed.implementation, implementationCodeHash: observed.implementationCodeHash },
        recorded: { implementation: recorded.implementation, implementationCodeHash: recorded.implementationCodeHash },
        reason: "BNB Chain SafeMint implementation bytecode changed; review whether a cumulative or time-window mint cap was added.",
      };
    }
    const mintLimit = BigInt(observed.mintLimit);
    const expectedToken = scenarioSourceAddress(context.record, "bsc-token").toLowerCase();
    const expectedSafe = scenarioSourceAddress(context.record, "owner-safe").toLowerCase();
    const baseConditionsHold = moduleEnabled &&
      !observed.paused &&
      observed.operatorCodeBytes === 0 &&
      observed.operator !== zeroAddress &&
      observed.stableToken === expectedToken &&
      observed.safeAddress === expectedSafe &&
      mintLimit > 0n;
    if (!baseConditionsHold) {
      return {
        verdict: "changed",
        observed: { moduleEnabled, ...observed },
        recorded: { moduleEnabled: true, paused: false, operatorCodeBytes: 0, stableToken: expectedToken, safeAddress: expectedSafe, mintLimitPositive: true },
        reason: "BNB Chain SafeMint module is disabled, paused, zero-limited, repointed, or moved behind contract code.",
      };
    }
    const isWhitelisted = await client.readContract({
      address: observed.moduleAddress, abi: safeMintAbi, functionName: "whitelist", args: [bscWhitelistedRecipient], blockNumber,
    });
    if (!isWhitelisted) {
      return {
        verdict: "unavailable",
        observed: { recipient: bscWhitelistedRecipient, whitelisted: false, moduleEnabled, mintLimit: observed.mintLimit },
        recorded: { recipient: bscWhitelistedRecipient, whitelisted: true },
        reason: "Recorded historical SafeMint recipient is no longer whitelisted; inspect active SafeMint whitelist entries.",
      };
    }
    const currentNonce = await client.readContract({
      address: observed.moduleAddress, abi: safeMintAbi, functionName: "nonce", blockNumber,
    });
    const atLimitData = encodeFunctionData({
      abi: safeMintAbi, functionName: "mint", args: [bscWhitelistedRecipient, mintLimit, currentNonce, 56n],
    });
    const overLimitData = encodeFunctionData({
      abi: safeMintAbi, functionName: "mint", args: [bscWhitelistedRecipient, mintLimit + 1n, currentNonce, 56n],
    });
    const atLimitSim = await simulate(context, 56, observed.operator, observed.moduleAddress, atLimitData, blockNumber);
    const overLimitSim = await simulate(context, 56, observed.operator, observed.moduleAddress, overLimitData, blockNumber);
    return {
      verdict: atLimitSim === "call succeeded" && overLimitSim === "execution reverted" ? "holds" : "changed",
      observed: {
        moduleEnabled,
        operator: observed.operator,
        operatorCodeBytes: observed.operatorCodeBytes,
        mintLimit: formatUnits(mintLimit, 18),
        nonce: currentNonce.toString(),
        atLimitSim,
        overLimitSim,
      },
      recorded: {
        moduleEnabled: true,
        operatorCodeBytes: 0,
        atLimitSim: "call succeeded",
        overLimitSim: "execution reverted",
      },
      reason: "Simulated SafeMint.mint at exact per-call limit succeeds from the code-less EOA operator while mintLimit + 1 wei reverts.",
    };
  },
};

const observationChecks: readonly ScenarioCheck[] = [
  {
    id: "evm-shared-signers-match",
    kind: "observation",
    label: "Ethereum, BNB Chain, and Arbitrum owner Safes share the exact same 6 code-less EOA signers",
    async run(context) {
      const rosters: Record<string, { address: string; codeBytes: number }[]> = {};
      for (const chain of evmChains) {
        const { blockNumber } = requireScenarioChain(context, chain.chainId);
        const plane = await readControlPlane(context, chain, blockNumber);
        if (!plane.safe) {
          return { verdict: "unavailable", reason: `${chain.name} owner Safe state is unavailable.` };
        }
        rosters[chain.name] = plane.safe.owners;
      }
      const eth = JSON.stringify(rosters["Ethereum"]);
      const allEqual = JSON.stringify(rosters["BNB Chain"]) === eth && JSON.stringify(rosters["Arbitrum"]) === eth;
      const hasExpectedCount = rosters["Ethereum"]!.length === 6;
      const allCodeless = rosters["Ethereum"]!.every((entry) => entry.codeBytes === 0);
      return {
        verdict: allEqual && hasExpectedCount && allCodeless ? "holds" : "changed",
        observed: rosters,
        recorded: { identicalAcrossChains: true, allCodelessEoas: true, signerCount: 6 },
      };
    },
  },
  {
    id: "sampled-dex-depth",
    kind: "observation",
    label: "Sampled Ethereum Uniswap V3 and BNB Chain PancakeSwap V3 0.01% FDUSD pool stablecoin balances",
    async run(context) {
      const eth = requireScenarioChain(context, 1);
      const bsc = requireScenarioChain(context, 56);
      const ethPool = scenarioSourceAddress(context.record, "eth-univ3-usdt");
      const bscUsdtPool = scenarioSourceAddress(context.record, "bsc-pcs-usdt");
      const bscUsdcPool = scenarioSourceAddress(context.record, "bsc-pcs-usdc");
      const [ethPoolUsdt, bscPoolUsdt, bscPoolUsdc] = await Promise.all([
        eth.client.readContract({ address: ethUsdt, abi: tokenAbi, functionName: "balanceOf", args: [ethPool], blockNumber: eth.blockNumber }),
        bsc.client.readContract({ address: bscUsdt, abi: tokenAbi, functionName: "balanceOf", args: [bscUsdtPool], blockNumber: bsc.blockNumber }),
        bsc.client.readContract({ address: bscUsdc, abi: tokenAbi, functionName: "balanceOf", args: [bscUsdcPool], blockNumber: bsc.blockNumber }),
      ]);
      const ethUsd = Number(ethPoolUsdt) / 1e6;
      const bscUsdtNum = Number(bscPoolUsdt / 10n ** 12n) / 1e6;
      const bscUsdcNum = Number(bscPoolUsdc / 10n ** 12n) / 1e6;
      const combinedUsd = ethUsd + bscUsdtNum + bscUsdcNum;
      return {
        verdict: combinedUsd < 1_000_000 ? "holds" : "changed",
        observed: {
          ethUniV3Usdt: ethUsd.toFixed(2),
          bscPcsV3Usdt: bscUsdtNum.toFixed(2),
          bscPcsV3Usdc: bscUsdcNum.toFixed(2),
          combinedUsd: combinedUsd.toFixed(2),
        },
        recorded: { combinedUnderOneMillionUsd: true },
        reason: "Tracks whether sampled 0.01% DEX stablecoin depth remains negligible relative to EVM FDUSD supply.",
      };
    },
  },
];

const figureChecks: readonly ScenarioCheck[] = [
  {
    id: "evm-combined-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "EVM FDUSD contract supply" },
    label: "Ethereum + BNB Chain + Arbitrum FDUSD totalSupply",
    async run(context) {
      let total = 0n;
      for (const chain of evmChains) {
        const { client, blockNumber } = requireScenarioChain(context, chain.chainId);
        total += await client.readContract({
          address: scenarioSourceAddress(context.record, chain.tokenSourceId),
          abi: tokenAbi,
          functionName: "totalSupply",
          blockNumber,
        });
      }
      return comparePublished(total, recordedFigure(context, "EVM FDUSD contract supply"));
    },
  },
  {
    id: "ethereum-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "Ethereum contract supply" },
    label: "Ethereum FDUSD totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const amount = await client.readContract({
        address: scenarioSourceAddress(context.record, "eth-token"),
        abi: tokenAbi,
        functionName: "totalSupply",
        blockNumber,
      });
      return comparePublished(amount, recordedExposureFigure(context, "Ethereum contract supply", /(\d+\.\d+M) FDUSD/));
    },
  },
  {
    id: "bsc-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "BNB Chain contract supply" },
    label: "BNB Chain FDUSD totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 56);
      const amount = await client.readContract({
        address: scenarioSourceAddress(context.record, "bsc-token"),
        abi: tokenAbi,
        functionName: "totalSupply",
        blockNumber,
      });
      return comparePublished(amount, recordedExposureFigure(context, "BNB Chain contract supply", /(\d+\.\d+M) FDUSD/));
    },
  },
  {
    id: "bsc-safemint-limit",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "BNB Chain SafeMint per-call limit" },
    label: "BNB Chain SafeMint mintLimit()",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const observed = await readBscSafeMint(context, blockNumber);
      const formatted = `${Number(formatUnits(BigInt(observed.mintLimit), 18)).toLocaleString("en-US", { maximumFractionDigits: 0 })} FDUSD`;
      return compare(formatted, recordedFigure(context, "BNB Chain SafeMint per-call limit"));
    },
  },
];

const documentWatches: readonly ScenarioCheck[] = [
  scenarioDocumentWatch(
    "universal-redemption-and-trust-rights",
    "First Digital FDD Terms and Risk Factors (redemption gates, discretionary suspension, beneficial ownership)",
    [
      { sourceId: "fdd-terms", publisher: "First Digital Labs" },
      { sourceId: "fdd-risk-factors", publisher: "First Digital Labs" },
    ],
    "Manual document review required. RPC reads cannot establish FD121 Account eligibility, U.S. user exclusions, discretionary redemption suspension powers, or whether holders gain a direct trust or statutory claim over reserves.",
  ),
  scenarioDocumentWatch(
    "named-depository-and-audit-assurance",
    "AOGB monthly ISAE 3000 reserve report and First Digital transparency index",
    [
      { sourceId: "attestation-oct-2026", publisher: "AOGB CPA Limited / First Digital Labs" },
      { sourceId: "transparency-index", publisher: "First Digital Labs" },
    ],
    "Manual document review required. When a new monthly report posts on the transparency index, inspect it for audit vs limited-assurance scope, named sub-depository institutions and shares, and related-party Hong Kong trust custody structure.",
  ),
];

export default [
  ...chainChecks,
  bscSafeMintCheck,
  ...observationChecks,
  ...figureChecks,
  ...documentWatches,
] satisfies readonly ScenarioCheck[];
