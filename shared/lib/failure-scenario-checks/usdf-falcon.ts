import {
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  isHex,
  keccak256,
  parseAbi,
  parseEther,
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
} from "./context";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const MODULE_GUARD_SLOT = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
const SINGLETON_SLOT = toHex(0n, { size: 32 });
const SENTINEL: Address = "0x0000000000000000000000000000000000000001";
// Fresh, code-less probe address used exclusively inside eth_call simulations.
const PROBE: Address = "0x00000000000000000000000000000000000a77ac";

const DEFAULT_ADMIN_ROLE: Hex = zeroHash;
const MINTER_ROLE = keccak256(toHex("MINTER_ROLE"));
const BURNER_ROLE = keccak256(toHex("BURNER_ROLE"));

const ETH_USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETH_USDT: Address = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const ETH_USD1: Address = "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d";
const BSC_USDT: Address = "0x55d398326f99059ff775485246999027b3197955";

const ETH_CHAIN_SELECTOR = 5009297550715157269n;
const BSC_CHAIN_SELECTOR = 11344663589394136015n;

const KEYS_FIGURE = "Keys for zero-delay uncapped mint";
const ETH_SUPPLY_FIGURE = "Ethereum canonical USDf supply";
const EXIT_QUOTES_FIGURE = "Payout for 6M USDf in three sampled pools";
const CCIP_EXPOSURE_LABEL = "Cross-chain CCIP representations";

const ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function owner() view returns (address)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function maxSupply() view returns (uint256)",
  "function USDF() view returns (address)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function totalAssets() view returns (uint256)",
  "function cooldownDuration() view returns (uint24)",
  "function getRateLimitAdmin() view returns (address)",
  "function getCurrentInboundRateLimiterState(uint64) view returns ((uint128 tokens, uint32 lastUpdated, bool isEnabled, uint128 capacity, uint128 rate))",
  "function getCurrentOutboundRateLimiterState(uint64) view returns ((uint128 tokens, uint32 lastUpdated, bool isEnabled, uint128 capacity, uint128 rate))",
  "function mint(address,uint256)",
  "function grantRole(bytes32,address)",
  "function upgradeAndCall(address,address,bytes)",
]);

const CURVE_ABI = parseAbi([
  "function coins(uint256) view returns (address)",
  "function get_dy(int128,int128,uint256) view returns (uint256)",
]);

const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string): ScenarioCheckVerdict {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
    observed,
    recorded,
    ...(reason ? { reason } : {}),
  };
}

function baselineBlock(context: ScenarioCheckContext, chainId: number): bigint {
  const sourceId = chainId === 1 ? "usdf-eth" : "usdf-bsc";
  const block = context.record.sources.find((entry) => entry.id === sourceId)?.block;
  if (block === undefined) throw new Error(`USDf ${sourceId} baseline block is missing`);
  return BigInt(block);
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

async function readStorageWord(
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
  const word = await readStorageWord(context, chainId, address, slot, blockNumber);
  if (!/^0x0{24}[0-9a-f]{40}$/.test(word)) {
    throw new Error(`Malformed address word at ${address}, slot ${slot}, chain ${chainId}, block ${blockNumber}`);
  }
  return `0x${word.slice(-40)}` as Address;
}

async function codeBytes(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  blockNumber: bigint,
): Promise<number> {
  const { client } = requireScenarioChain(context, chainId);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || !isHex(code) || code.length % 2 !== 0) {
    throw new Error(`Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return (code.length - 2) / 2;
}

async function codeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (!code || code === "0x" || !isHex(code) || code.length % 2 !== 0) {
    throw new Error(`Bytecode unavailable at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return keccak256(code);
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

function readSafeState(context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint) {
  return memoizeRead(context, `usdf:safe:${chainId}:${blockNumber}:${safe.toLowerCase()}`, async () => {
    const { client } = requireScenarioChain(context, chainId);
    const [threshold, owners, guardWord, moduleGuardWord, singleton, safeCodeHash] = await Promise.all([
      client.readContract({ address: safe, abi: ABI, functionName: "getThreshold", blockNumber }),
      client.readContract({ address: safe, abi: ABI, functionName: "getOwners", blockNumber }),
      readStorageWord(context, chainId, safe, GUARD_SLOT, blockNumber),
      readStorageWord(context, chainId, safe, MODULE_GUARD_SLOT, blockNumber),
      storedAddress(context, chainId, safe, SINGLETON_SLOT, blockNumber),
      codeHash(context, chainId, safe, blockNumber),
    ]);
    const singletonCodeHash = await codeHash(context, chainId, singleton, blockNumber);
    const modules: string[] = [];
    let cursor: Address = SENTINEL;
    const seen = new Set<string>();
    do {
      if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycled at ${safe} on chain ${chainId}`);
      seen.add(cursor.toLowerCase());
      const [page, next] = await client.readContract({
        address: safe,
        abi: ABI,
        functionName: "getModulesPaginated",
        args: [cursor, 100n],
        blockNumber,
      });
      modules.push(...page.map((entry) => entry.toLowerCase()));
      cursor = next;
    } while (cursor.toLowerCase() !== SENTINEL);

    const ownerCodes: { address: string; codeBytes: number }[] = [];
    for (const owner of [...owners].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
      ownerCodes.push({
        address: owner.toLowerCase(),
        codeBytes: await codeBytes(context, chainId, owner, blockNumber),
      });
    }

    return {
      threshold: threshold.toString(),
      ownerCount: owners.length,
      owners: ownerCodes,
      modules: modules.sort(),
      guardWord,
      moduleGuardWord,
      singleton: singleton.toLowerCase(),
      safeCodeHash,
      singletonCodeHash,
    };
  });
}

function readEthControlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `usdf:eth-plane:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const usdf = scenarioSourceAddress(context.record, "usdf-eth");
    const minter = scenarioSourceAddress(context.record, "precollateralized-minter");
    const minterSigner = scenarioSourceAddress(context.record, "minter-signer");
    const burnerEoa = scenarioSourceAddress(context.record, "burner-eoa");
    const safe = scenarioSourceAddress(context.record, "safe-eth");
    const susdf = scenarioSourceAddress(context.record, "susdf");
    const ethPool = scenarioSourceAddress(context.record, "eth-ccip-pool");

    const [implementation, proxyAdmin, susdfProxyAdmin] = await Promise.all([
      storedAddress(context, 1, usdf, IMPLEMENTATION_SLOT, blockNumber),
      storedAddress(context, 1, usdf, ADMIN_SLOT, blockNumber),
      storedAddress(context, 1, susdf, ADMIN_SLOT, blockNumber),
    ]);

    const [
      proxyAdminOwner,
      susdfProxyAdminOwner,
      safeHasUsdfAdmin,
      minterHasUsdfMinter,
      burnerHasUsdfBurner,
      minterTargetUsdf,
      safeHasMinterAdmin,
      signerHasMinterRole,
      signerCodeBytes,
      burnerCodeBytes,
      safeHasSusdfAdmin,
      ethPoolOwner,
      ethPoolRateLimitAdmin,
      ethPoolBscOutbound,
      proxyCodeHash,
      implCodeHash,
      proxyAdminCodeHash,
      minterCodeHash,
      safeState,
    ] = await Promise.all([
      client.readContract({ address: proxyAdmin, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: susdfProxyAdmin, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: usdf, abi: ABI, functionName: "hasRole", args: [DEFAULT_ADMIN_ROLE, safe], blockNumber }),
      client.readContract({ address: usdf, abi: ABI, functionName: "hasRole", args: [MINTER_ROLE, minter], blockNumber }),
      client.readContract({ address: usdf, abi: ABI, functionName: "hasRole", args: [BURNER_ROLE, burnerEoa], blockNumber }),
      client.readContract({ address: minter, abi: ABI, functionName: "USDF", blockNumber }),
      client.readContract({ address: minter, abi: ABI, functionName: "hasRole", args: [DEFAULT_ADMIN_ROLE, safe], blockNumber }),
      client.readContract({ address: minter, abi: ABI, functionName: "hasRole", args: [MINTER_ROLE, minterSigner], blockNumber }),
      codeBytes(context, 1, minterSigner, blockNumber),
      codeBytes(context, 1, burnerEoa, blockNumber),
      client.readContract({ address: susdf, abi: ABI, functionName: "hasRole", args: [DEFAULT_ADMIN_ROLE, safe], blockNumber }),
      client.readContract({ address: ethPool, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: ethPool, abi: ABI, functionName: "getRateLimitAdmin", blockNumber }),
      client.readContract({
        address: ethPool,
        abi: ABI,
        functionName: "getCurrentOutboundRateLimiterState",
        args: [BSC_CHAIN_SELECTOR],
        blockNumber,
      }),
      codeHash(context, 1, usdf, blockNumber),
      codeHash(context, 1, implementation, blockNumber),
      codeHash(context, 1, proxyAdmin, blockNumber),
      codeHash(context, 1, minter, blockNumber),
      readSafeState(context, 1, safe, blockNumber),
    ]);

    return {
      usdf: usdf.toLowerCase(),
      implementation: implementation.toLowerCase(),
      proxyAdmin: proxyAdmin.toLowerCase(),
      proxyAdminOwner: proxyAdminOwner.toLowerCase(),
      susdfProxyAdmin: susdfProxyAdmin.toLowerCase(),
      susdfProxyAdminOwner: susdfProxyAdminOwner.toLowerCase(),
      safeHasUsdfAdmin,
      minterHasUsdfMinter,
      burnerHasUsdfBurner,
      minterTargetUsdf: minterTargetUsdf.toLowerCase(),
      safeHasMinterAdmin,
      signerHasMinterRole,
      signerCodeBytes,
      burnerCodeBytes,
      safeHasSusdfAdmin,
      ethPoolOwner: ethPoolOwner.toLowerCase(),
      ethPoolRateLimitAdmin: ethPoolRateLimitAdmin.toLowerCase(),
      ethPoolBscOutboundEnabled: ethPoolBscOutbound.isEnabled,
      proxyCodeHash,
      implCodeHash,
      proxyAdminCodeHash,
      minterCodeHash,
      safeState,
    };
  });
}

function readBscControlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `usdf:bsc-plane:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, 56);
    const usdfBsc = scenarioSourceAddress(context.record, "usdf-bsc");
    const bscPool = scenarioSourceAddress(context.record, "bsc-ccip-pool");
    const safe = scenarioSourceAddress(context.record, "safe-bsc");

    const [
      implWord,
      maxSupply,
      safeHasAdmin,
      poolHasMinter,
      poolHasBurner,
      poolOwner,
      poolRateLimitAdmin,
      inboundEth,
      outboundEth,
      tokenCodeHash,
      poolCodeHash,
      safeState,
    ] = await Promise.all([
      readStorageWord(context, 56, usdfBsc, IMPLEMENTATION_SLOT, blockNumber),
      client.readContract({ address: usdfBsc, abi: ABI, functionName: "maxSupply", blockNumber }),
      client.readContract({ address: usdfBsc, abi: ABI, functionName: "hasRole", args: [DEFAULT_ADMIN_ROLE, safe], blockNumber }),
      client.readContract({ address: usdfBsc, abi: ABI, functionName: "hasRole", args: [MINTER_ROLE, bscPool], blockNumber }),
      client.readContract({ address: usdfBsc, abi: ABI, functionName: "hasRole", args: [BURNER_ROLE, bscPool], blockNumber }),
      client.readContract({ address: bscPool, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: bscPool, abi: ABI, functionName: "getRateLimitAdmin", blockNumber }),
      client.readContract({
        address: bscPool,
        abi: ABI,
        functionName: "getCurrentInboundRateLimiterState",
        args: [ETH_CHAIN_SELECTOR],
        blockNumber,
      }),
      client.readContract({
        address: bscPool,
        abi: ABI,
        functionName: "getCurrentOutboundRateLimiterState",
        args: [ETH_CHAIN_SELECTOR],
        blockNumber,
      }),
      codeHash(context, 56, usdfBsc, blockNumber),
      codeHash(context, 56, bscPool, blockNumber),
      readSafeState(context, 56, safe, blockNumber),
    ]);

    return {
      usdfBsc: usdfBsc.toLowerCase(),
      implWord,
      maxSupply: maxSupply.toString(),
      safeHasAdmin,
      poolHasMinter,
      poolHasBurner,
      poolOwner: poolOwner.toLowerCase(),
      poolRateLimitAdmin: poolRateLimitAdmin.toLowerCase(),
      inboundEthEnabled: inboundEth.isEnabled,
      outboundEthEnabled: outboundEth.isEnabled,
      tokenCodeHash,
      poolCodeHash,
      safeState,
    };
  });
}

function roundBillions(amount: bigint, decimals: number, places: number): string {
  const divisor = 10n ** BigInt(decimals + 9 - places);
  const rounded = (amount + divisor / 2n) / divisor;
  const raw = formatUnits(rounded, places);
  const [whole, fraction = ""] = raw.split(".");
  return `${whole}.${fraction.padEnd(places, "0")}B`;
}

function roundMillions(amount: bigint, decimals: number, places: number): string {
  const divisor = 10n ** BigInt(decimals + 6 - places);
  const rounded = (amount + divisor / 2n) / divisor;
  const raw = formatUnits(rounded, places);
  const [whole, fraction = ""] = raw.split(".");
  return `${whole}.${fraction.padEnd(places, "0")}M`;
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "single-key-minter",
    label: "Ethereum PreCollateralizedMinter retains MINTER_ROLE with a code-less EOA signer and uncapped mint call",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, 1);
      const [observedPlane, recordedPlane] = await Promise.all([
        readEthControlPlane(context, blockNumber),
        readEthControlPlane(context, baseline),
      ]);
      const usdf = scenarioSourceAddress(context.record, "usdf-eth");
      const minter = scenarioSourceAddress(context.record, "precollateralized-minter");
      const mintSim = await simulate(
        context,
        1,
        minter,
        usdf,
        encodeFunctionData({ abi: ABI, functionName: "mint", args: [PROBE, parseEther("1000000000")] }),
        blockNumber,
      );
      const observed = {
        minterHasUsdfMinter: observedPlane.minterHasUsdfMinter,
        minterTargetUsdf: observedPlane.minterTargetUsdf,
        signerHasMinterRole: observedPlane.signerHasMinterRole,
        signerCodeBytes: observedPlane.signerCodeBytes,
        minterCodeHash: observedPlane.minterCodeHash,
        oneBillionMintSimulation: mintSim,
      };
      const recorded = {
        minterHasUsdfMinter: true,
        minterTargetUsdf: usdf.toLowerCase(),
        signerHasMinterRole: true,
        signerCodeBytes: 0,
        minterCodeHash: recordedPlane.minterCodeHash,
        oneBillionMintSimulation: "call succeeded",
      };
      if (observedPlane.minterCodeHash !== recordedPlane.minterCodeHash) {
        return {
          verdict: "unavailable",
          observed,
          recorded,
          reason: "PreCollateralizedMinter bytecode changed; review whether signature, collateral, or cap semantics changed.",
        };
      }
      return compare(
        observed,
        recorded,
        "PreCollateralizedMinter checks ECDSA.recover against MINTER_ROLE and calls USDf.mint with no collateral check, cap, or delay.",
      );
    },
  },
  {
    id: "safe-threshold-or-guard",
    label: "Ethereum governance Safe keeps threshold at most 4, zero guard, USDf admin role, and ProxyAdmin ownership",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, 1);
      const [observedPlane, recordedPlane] = await Promise.all([
        readEthControlPlane(context, blockNumber),
        readEthControlPlane(context, baseline),
      ]);
      const safe = scenarioSourceAddress(context.record, "safe-eth");
      const usdf = scenarioSourceAddress(context.record, "usdf-eth");
      const [grantSim, upgradeSim] = await Promise.all([
        simulate(
          context,
          1,
          safe,
          usdf,
          encodeFunctionData({ abi: ABI, functionName: "grantRole", args: [MINTER_ROLE, PROBE] }),
          blockNumber,
        ),
        simulate(
          context,
          1,
          safe,
          observedPlane.proxyAdmin as Address,
          encodeFunctionData({
            abi: ABI,
            functionName: "upgradeAndCall",
            args: [usdf, observedPlane.implementation as Address, "0x"],
          }),
          blockNumber,
        ),
      ]);
      const observed = {
        safeHasUsdfAdmin: observedPlane.safeHasUsdfAdmin,
        proxyAdminOwner: observedPlane.proxyAdminOwner,
        threshold: observedPlane.safeState.threshold,
        guardWord: observedPlane.safeState.guardWord,
        moduleGuardWord: observedPlane.safeState.moduleGuardWord,
        safeCodeHash: observedPlane.safeState.safeCodeHash,
        singletonCodeHash: observedPlane.safeState.singletonCodeHash,
        grantMinterSimulation: grantSim,
        upgradeSimulation: upgradeSim,
      };
      const recorded = {
        safeHasUsdfAdmin: true,
        proxyAdminOwner: safe.toLowerCase(),
        thresholdAtMost: "4",
        guardWord: zeroHash,
        moduleGuardWord: zeroHash,
        safeCodeHash: recordedPlane.safeState.safeCodeHash,
        singletonCodeHash: recordedPlane.safeState.singletonCodeHash,
        grantMinterSimulation: "call succeeded",
        upgradeSimulation: "call succeeded",
      };
      if (
        observedPlane.safeState.safeCodeHash !== recordedPlane.safeState.safeCodeHash ||
        observedPlane.safeState.singletonCodeHash !== recordedPlane.safeState.singletonCodeHash
      ) {
        return {
          verdict: "unavailable",
          observed,
          recorded,
          reason: "Ethereum Safe proxy or singleton bytecode changed; review threshold and guard semantics.",
        };
      }
      const holds =
        observedPlane.safeHasUsdfAdmin &&
        observedPlane.proxyAdminOwner === safe.toLowerCase() &&
        BigInt(observedPlane.safeState.threshold) <= 4n &&
        observedPlane.safeState.guardWord === zeroHash &&
        observedPlane.safeState.moduleGuardWord === zeroHash &&
        grantSim === "call succeeded" &&
        upgradeSim === "call succeeded";
      return { verdict: holds ? "holds" : "changed", observed, recorded };
    },
  },
  {
    id: "safe-threshold-or-guard",
    label: "BSC governance Safe keeps threshold at most 4, zero guard, USDf admin role, and CCIP pool ownership",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const baseline = baselineBlock(context, 56);
      const [observedPlane, recordedPlane] = await Promise.all([
        readBscControlPlane(context, blockNumber),
        readBscControlPlane(context, baseline),
      ]);
      const safe = scenarioSourceAddress(context.record, "safe-bsc");
      const usdfBsc = scenarioSourceAddress(context.record, "usdf-bsc");
      const grantSim = await simulate(
        context,
        56,
        safe,
        usdfBsc,
        encodeFunctionData({ abi: ABI, functionName: "grantRole", args: [MINTER_ROLE, PROBE] }),
        blockNumber,
      );
      const observed = {
        safeHasAdmin: observedPlane.safeHasAdmin,
        poolOwner: observedPlane.poolOwner,
        threshold: observedPlane.safeState.threshold,
        guardWord: observedPlane.safeState.guardWord,
        moduleGuardWord: observedPlane.safeState.moduleGuardWord,
        safeCodeHash: observedPlane.safeState.safeCodeHash,
        singletonCodeHash: observedPlane.safeState.singletonCodeHash,
        grantMinterSimulation: grantSim,
      };
      const recorded = {
        safeHasAdmin: true,
        poolOwner: safe.toLowerCase(),
        thresholdAtMost: "4",
        guardWord: zeroHash,
        moduleGuardWord: zeroHash,
        safeCodeHash: recordedPlane.safeState.safeCodeHash,
        singletonCodeHash: recordedPlane.safeState.singletonCodeHash,
        grantMinterSimulation: "call succeeded",
      };
      if (
        observedPlane.safeState.safeCodeHash !== recordedPlane.safeState.safeCodeHash ||
        observedPlane.safeState.singletonCodeHash !== recordedPlane.safeState.singletonCodeHash
      ) {
        return {
          verdict: "unavailable",
          observed,
          recorded,
          reason: "BSC Safe proxy or singleton bytecode changed; review threshold and guard semantics.",
        };
      }
      const holds =
        observedPlane.safeHasAdmin &&
        observedPlane.poolOwner === safe.toLowerCase() &&
        BigInt(observedPlane.safeState.threshold) <= 4n &&
        observedPlane.safeState.guardWord === zeroHash &&
        observedPlane.safeState.moduleGuardWord === zeroHash &&
        grantSim === "call succeeded";
      return { verdict: holds ? "holds" : "changed", observed, recorded };
    },
  },
  {
    id: "zero-delay-uncapped-mint",
    label: "Ethereum USDf proxy, implementation, ProxyAdmin, and PreCollateralizedMinter retain zero-delay uncapped code",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, 1);
      const [observedPlane, recordedPlane] = await Promise.all([
        readEthControlPlane(context, blockNumber),
        readEthControlPlane(context, baseline),
      ]);
      const pick = (plane: Awaited<ReturnType<typeof readEthControlPlane>>) => ({
        implementation: plane.implementation,
        proxyAdmin: plane.proxyAdmin,
        proxyCodeHash: plane.proxyCodeHash,
        implCodeHash: plane.implCodeHash,
        proxyAdminCodeHash: plane.proxyAdminCodeHash,
        minterCodeHash: plane.minterCodeHash,
      });
      return compare(
        pick(observedPlane),
        pick(recordedPlane),
        "Any pointer or bytecode change requires source review for a newly introduced delay, collateral check, or supply cap.",
      );
    },
  },
  {
    id: "zero-delay-uncapped-mint",
    label: "BSC USDf BurnMintERC20 remains non-proxy with unlimited maxSupply sentinel (0)",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const baseline = baselineBlock(context, 56);
      const [observedPlane, recordedPlane] = await Promise.all([
        readBscControlPlane(context, blockNumber),
        readBscControlPlane(context, baseline),
      ]);
      const observed = {
        maxSupply: observedPlane.maxSupply,
        implWord: observedPlane.implWord,
        tokenCodeHash: observedPlane.tokenCodeHash,
        poolCodeHash: observedPlane.poolCodeHash,
      };
      const recorded = {
        maxSupply: "0",
        implWord: zeroHash,
        tokenCodeHash: recordedPlane.tokenCodeHash,
        poolCodeHash: recordedPlane.poolCodeHash,
      };
      return compare(
        observed,
        recorded,
        "BurnMintERC20 treats maxSupply() == 0 as unlimited; a nonzero cap or bytecode change requires review.",
      );
    },
  },
  {
    id: "control-configuration-drift",
    label: "Ethereum Safe owners, modules, USDf roles, sUSDf admin, and CCIP pool configuration match pin",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, 1);
      const [observed, recorded] = await Promise.all([
        readEthControlPlane(context, blockNumber),
        readEthControlPlane(context, baseline),
      ]);
      return compare(observed, recorded);
    },
  },
  {
    id: "control-configuration-drift",
    label: "BSC Safe owners, modules, USDf roles, and CCIP pool configuration match pin",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const baseline = baselineBlock(context, 56);
      const [observed, recorded] = await Promise.all([
        readBscControlPlane(context, blockNumber),
        readBscControlPlane(context, baseline),
      ]);
      return compare(observed, recorded);
    },
  },
  scenarioDocumentWatch(
    "universal-redemption",
    "Falcon redemption terms, KYC verification, $10,000 minimum, and 7-day cooldown",
    [
      { sourceId: "falcon-terms", publisher: "Falcon Finance" },
      { sourceId: "falcon-redemptions", publisher: "Falcon Finance" },
      { sourceId: "falcon-redeem-guide", publisher: "Falcon Finance" },
      { sourceId: "falcon-kyc", publisher: "Falcon Finance" },
    ],
    "Review whether Falcon removes KYC, the USD $10,000 minimum redemption, the 7-day account-credit cooldown, or discretionary redemption suspension and internal Spot Price authority.",
  ),
  scenarioDocumentWatch(
    "offchain-backing-and-hedging-docs",
    "Falcon extreme-events hedging, custody/security guide, and Insurance Fund disclosures",
    [
      { sourceId: "falcon-extreme-events", publisher: "Falcon Finance" },
      { sourceId: "falcon-insurance-fund", publisher: "Falcon Finance" },
      { sourceId: "falcon-security-guide", publisher: "Falcon Finance" },
    ],
    "Review whether Falcon updates custody partners (Ceffu, Fireblocks, multisigs), centralized-exchange delta-neutral hedging procedures, or Insurance Fund commitments.",
  ),
  {
    id: "keys-for-mint",
    kind: "figure",
    recordField: { collection: "keyFigures", label: KEYS_FIGURE },
    label: "Published signing budget for both Ethereum zero-delay mint paths",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === KEYS_FIGURE)?.value;
      if (!recorded) throw new Error(`Missing recorded key figure: ${KEYS_FIGURE}`);
      const plane = await readEthControlPlane(context, blockNumber);
      const singleKeyLabel = plane.signerHasMinterRole && plane.signerCodeBytes === 0 ? "1 EOA" : "changed minter";
      const observedValue = `${singleKeyLabel} or ${plane.safeState.threshold} of ${plane.safeState.ownerCount}`;
      return compare(observedValue, recorded);
    },
  },
  {
    id: "eth-usdf-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: ETH_SUPPLY_FIGURE },
    label: "Ethereum canonical USDf totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === ETH_SUPPLY_FIGURE)?.value;
      if (!recorded) throw new Error(`Missing recorded key figure: ${ETH_SUPPLY_FIGURE}`);
      const supply = await client.readContract({
        address: scenarioSourceAddress(context.record, "usdf-eth"),
        abi: ABI,
        functionName: "totalSupply",
        blockNumber,
      });
      const formatted = `${roundBillions(supply, 18, 3)} USDf`;
      return {
        verdict: formatted === recorded ? "holds" : "changed",
        observed: { formatted, totalSupply: formatUnits(supply, 18) },
        recorded,
        reason: "Includes canonical USDf escrowed in the Ethereum CCIP LockReleaseTokenPool.",
      };
    },
  },
  {
    id: "sampled-exit-quotes",
    kind: "figure",
    recordField: { collection: "keyFigures", label: EXIT_QUOTES_FIGURE },
    label: "Standalone 2M-USDf static quotes across Curve USDC/USDf, Uniswap v3 USDf/USDT, and PancakeSwap v3 BSC USDf/USDT",
    async run(context) {
      const { client: ethClient, blockNumber: ethBlock } = requireScenarioChain(context, 1);
      const { client: bscClient, blockNumber: bscBlock } = requireScenarioChain(context, 56);
      const recorded = context.record.keyFigures.find((entry) => entry.label === EXIT_QUOTES_FIGURE)?.value;
      if (!recorded) throw new Error(`Missing recorded key figure: ${EXIT_QUOTES_FIGURE}`);

      const usdfEth = scenarioSourceAddress(context.record, "usdf-eth");
      const curvePool = scenarioSourceAddress(context.record, "curve-usdc");
      const uniQuoter = scenarioSourceAddress(context.record, "uniswap-quoter");
      const usdfBsc = scenarioSourceAddress(context.record, "usdf-bsc");
      const pcsBscQuoter = scenarioSourceAddress(context.record, "pcs-bsc-quoter");

      const [coin0, coin1] = await Promise.all([
        ethClient.readContract({ address: curvePool, abi: CURVE_ABI, functionName: "coins", args: [0n], blockNumber: ethBlock }),
        ethClient.readContract({ address: curvePool, abi: CURVE_ABI, functionName: "coins", args: [1n], blockNumber: ethBlock }),
      ]);
      if (coin0.toLowerCase() !== ETH_USDC || coin1.toLowerCase() !== usdfEth.toLowerCase()) {
        return {
          verdict: "changed",
          observed: [coin0.toLowerCase(), coin1.toLowerCase()],
          recorded: [ETH_USDC, usdfEth.toLowerCase()],
          reason: "Curve USDC/USDf coin indices changed.",
        };
      }

      const twoMillion = parseEther("2000000");
      const [curveUsdc, uniCall, pcsCall] = await Promise.all([
        ethClient.readContract({
          address: curvePool,
          abi: CURVE_ABI,
          functionName: "get_dy",
          args: [1n, 0n, twoMillion],
          blockNumber: ethBlock,
        }),
        ethClient.call({
          to: uniQuoter,
          data: encodeFunctionData({
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn: usdfEth, tokenOut: ETH_USDT, amountIn: twoMillion, fee: 100, sqrtPriceLimitX96: 0n }],
          }),
          blockNumber: ethBlock,
        }),
        bscClient.call({
          to: pcsBscQuoter,
          data: encodeFunctionData({
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn: usdfBsc, tokenOut: BSC_USDT, amountIn: twoMillion, fee: 100, sqrtPriceLimitX96: 0n }],
          }),
          blockNumber: bscBlock,
        }),
      ]);
      if (!uniCall.data) throw new Error("Ethereum Uniswap v3 QuoterV2 returned no quote data");
      if (!pcsCall.data) throw new Error("BSC PancakeSwap v3 QuoterV2 returned no quote data");
      const [uniUsdt] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: "quoteExactInputSingle", data: uniCall.data });
      const [pcsUsdt18] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: "quoteExactInputSingle", data: pcsCall.data });

      // Normalize 18-decimal BSC USDT to 6 decimals alongside Ethereum USDC/USDT.
      const pcsUsdt6 = (pcsUsdt18 + 500_000_000_000n) / 1_000_000_000_000n;
      const total6 = curveUsdc + uniUsdt + pcsUsdt6;
      const value = `${roundMillions(total6, 6, 3)} tokens`;
      return {
        verdict: value === recorded ? "holds" : "changed",
        observed: {
          value,
          totalTokens: formatUnits(total6, 6),
          curveUsdc: formatUnits(curveUsdc, 6),
          uniswapUsdt: formatUnits(uniUsdt, 6),
          pancakeswapBscUsdt: formatUnits(pcsUsdt18, 18),
        },
        recorded,
        reason: "Static quotes, each pool alone; DEX balances move routinely.",
      };
    },
  },
  {
    id: "ccip-escrow-and-bsc-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: CCIP_EXPOSURE_LABEL },
    label: "Ethereum CCIP escrow balance and BSC USDf totalSupply",
    async run(context) {
      const { client: ethClient, blockNumber: ethBlock } = requireScenarioChain(context, 1);
      const { client: bscClient, blockNumber: bscBlock } = requireScenarioChain(context, 56);
      const detail = context.record.exposure.find((entry) => entry.label === CCIP_EXPOSURE_LABEL)?.detail ?? "";
      const ethEscrowMatch = detail.match(/held (\d+\.\d+M) USDf in escrow/);
      const bscSupplyMatch = detail.match(/BSC representation supply was (\d+\.\d+M) USDf/);
      if (!ethEscrowMatch?.[1] || !bscSupplyMatch?.[1]) {
        throw new Error(`Cannot parse recorded CCIP figures from exposure "${CCIP_EXPOSURE_LABEL}"`);
      }
      const [ethEscrow, bscSupply] = await Promise.all([
        ethClient.readContract({
          address: scenarioSourceAddress(context.record, "usdf-eth"),
          abi: ABI,
          functionName: "balanceOf",
          args: [scenarioSourceAddress(context.record, "eth-ccip-pool")],
          blockNumber: ethBlock,
        }),
        bscClient.readContract({
          address: scenarioSourceAddress(context.record, "usdf-bsc"),
          abi: ABI,
          functionName: "totalSupply",
          blockNumber: bscBlock,
        }),
      ]);
      const observed = {
        ethEscrow: roundMillions(ethEscrow, 18, 2),
        bscSupply: roundMillions(bscSupply, 18, 2),
      };
      const recorded = {
        ethEscrow: ethEscrowMatch[1],
        bscSupply: bscSupplyMatch[1],
      };
      return compare(observed, recorded);
    },
  },
  {
    id: "susdf-vault-state",
    kind: "observation",
    label: "Ethereum sUSDf cooldownDuration and totalAssets",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const susdf = scenarioSourceAddress(context.record, "susdf");
      const [cooldown, totalAssets] = await Promise.all([
        client.readContract({ address: susdf, abi: ABI, functionName: "cooldownDuration", blockNumber }),
        client.readContract({ address: susdf, abi: ABI, functionName: "totalAssets", blockNumber }),
      ]);
      const baseline = baselineBlock(context, 1);
      const baselineCooldown = await client.readContract({
        address: susdf,
        abi: ABI,
        functionName: "cooldownDuration",
        blockNumber: baseline,
      });
      return {
        verdict: cooldown === baselineCooldown ? "holds" : "changed",
        observed: { cooldownDuration: cooldown, totalAssets: formatUnits(totalAssets, 18) },
        recorded: { cooldownDuration: baselineCooldown },
        reason: "Zero cooldown lets unrestricted sUSDf holders unstake to USDf immediately; exiting USDf still requires DEX depth or KYC-gated redemption.",
      };
    },
  },
  {
    id: "insurance-fund-onchain",
    kind: "observation",
    label: "Published Insurance Fund wallet on-chain stablecoin holdings",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const wallet = scenarioSourceAddress(context.record, "insurance-fund");
      const usdf = scenarioSourceAddress(context.record, "usdf-eth");
      const readBalances = async (block: bigint) => {
        const [usdfBal, usdcBal, usdtBal, usd1Bal] = await Promise.all([
          client.readContract({ address: usdf, abi: ABI, functionName: "balanceOf", args: [wallet], blockNumber: block }),
          client.readContract({ address: ETH_USDC, abi: ABI, functionName: "balanceOf", args: [wallet], blockNumber: block }),
          client.readContract({ address: ETH_USDT, abi: ABI, functionName: "balanceOf", args: [wallet], blockNumber: block }),
          client.readContract({ address: ETH_USD1, abi: ABI, functionName: "balanceOf", args: [wallet], blockNumber: block }),
        ]);
        return {
          usdf: formatUnits(usdfBal, 18),
          usdc: formatUnits(usdcBal, 6),
          usdt: formatUnits(usdtBal, 6),
          usd1: formatUnits(usd1Bal, 18),
        };
      };
      const [observed, recorded] = await Promise.all([
        readBalances(blockNumber),
        readBalances(baselineBlock(context, 1)),
      ]);
      return compare(
        observed,
        recorded,
        "Checks on-chain balances at the published Insurance Fund address; off-chain reserves or other wallets are not measured.",
      );
    },
  },
];

export default checks;
