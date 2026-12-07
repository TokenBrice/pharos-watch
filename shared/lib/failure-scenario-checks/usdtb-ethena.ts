import { encodeFunctionData, formatUnits, isHex, keccak256, parseAbi, parseEther, toHex, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue, ScenarioCheckVerdict } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

// EIP-1967 TransparentUpgradeableProxy storage slots.
const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ADMIN_SLOT: Hex = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

// Active AnchorageTokenUSDtb governance and operational roles.
const DEFAULT_ADMIN_ROLE: Hex = zeroHash;
const MINTER_BURNER_ROLE: Hex = keccak256(toHex("MINTER_BURNER_ROLE"));
const BLOCKLISTER_ROLE: Hex = keccak256(toHex("BLOCKLISTER_ROLE"));
const PAUSER_ROLE: Hex = keccak256(toHex("PAUSER_ROLE"));
const MONITORED_ROLES = {
  DEFAULT_ADMIN_ROLE,
  MINTER_BURNER_ROLE,
  BLOCKLISTER_ROLE,
  PAUSER_ROLE,
} as const;
const MONITORED_ROLE_HASHES = new Set<string>(Object.values(MONITORED_ROLES).map((role) => role.toLowerCase()));

// Fresh, code-less probe address used solely inside read-only eth_call simulations.
const PROBE_ADDRESS: Address = "0x00000000000000000000000000000000000a77ac";
const SAFE_SENTINEL: Address = "0x0000000000000000000000000000000000000001";
const ETH_USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ARB_EID = 30110;
const SOL_EID = 30168;
const LOG_CHUNK_BLOCKS = 10_000n;

const SUPPLY_FIGURE_LABEL = "Ethereum native USDtb supply";
const CURVE_QUOTE_FIGURE_LABEL = "Curve USDtb/USDC quote for 10M USDtb";

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function paused() view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function upgrade(address proxy, address implementation)",
  "function grantRole(bytes32 role, address account)",
  "function mint(address to, uint256 amount)",
  "function burn(address from, uint256 amount)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function rateLimits(uint32 eid) view returns (uint256 amountInFlight, uint256 lastUpdated, uint256 limit, uint256 window)",
  "function coins(uint256 index) view returns (address)",
  "function balances(uint256 index) view returns (uint256)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);

const ROLE_EVENTS = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);

function baselineBlock(context: ScenarioCheckContext, sourceId: string): bigint {
  const source = context.record.sources.find((entry) => entry.id === sourceId);
  if (source?.block === undefined) throw new Error(`USDtb ${sourceId} evidence block is missing`);
  return BigInt(source.block);
}

function targetAddress(context: ScenarioCheckContext, label: string, chainId: number): Address {
  const stages = [
    ...context.record.stages,
    ...(context.record.branchPoint?.branches.flatMap((branch) => branch.stages) ?? []),
  ];
  const found = stages.flatMap((stage) => stage.targets ?? [])
    .find((entry) => entry.label === label && entry.chainId === chainId);
  if (!found) throw new Error(`Recorded target "${label}" on chain ${chainId} is missing`);
  return found.address;
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string): ScenarioCheckVerdict {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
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

async function storedAddress(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Address> {
  const { client } = requireScenarioChain(context, chainId);
  const word = await client.getStorageAt({ address, slot, blockNumber });
  if (!word || !/^0x0{24}[0-9a-fA-F]{40}$/.test(word)) {
    throw new Error(`Unavailable or malformed address word at ${address} slot ${slot} on chain ${chainId} block ${blockNumber}`);
  }
  return `0x${word.slice(-40).toLowerCase()}`;
}

async function codeBytes(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<number> {
  const { client } = requireScenarioChain(context, chainId);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || !isHex(code, { even: true })) {
    throw new Error(`Malformed or missing bytecode at ${address} on chain ${chainId} block ${blockNumber}`);
  }
  return (code.length - 2) / 2;
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (!code || code === "0x" || !isHex(code, { even: true })) {
    throw new Error(`No valid runtime bytecode at ${address} on chain ${chainId} block ${blockNumber}`);
  }
  return keccak256(code);
}

/** Read-only eth_call simulation: deterministic revert is an observation; RPC errors throw (unavailable). */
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

function formatRoundedUnits(amount: bigint, tokenDecimals: number, scaleExponent: number, fractionDigits: number): string {
  const divisorExponent = tokenDecimals + scaleExponent - fractionDigits;
  if (divisorExponent < 0) throw new Error(`Scale exceeds token precision: ${divisorExponent}`);
  const unit = 10n ** BigInt(divisorExponent);
  const rounded = (amount + unit / 2n) / unit;
  const formatted = formatUnits(rounded, fractionDigits);
  const [whole, fraction = ""] = formatted.split(".");
  return fractionDigits > 0 ? `${whole}.${fraction.padEnd(fractionDigits, "0")}` : whole!;
}

function ethControlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `usdtb:eth:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const token = scenarioSourceAddress(context.record, "eth-state");
    const minter = targetAddress(context, "MINTER_BURNER_ROLE holder", 1);
    const blocklister = targetAddress(context, "BLOCKLISTER_ROLE holder", 1);
    const pauser = targetAddress(context, "PAUSER_ROLE holder", 1);

    const [implementation, proxyAdmin, tokenOwner, paused] = await Promise.all([
      storedAddress(context, 1, token, IMPLEMENTATION_SLOT, blockNumber),
      storedAddress(context, 1, token, ADMIN_SLOT, blockNumber),
      client.readContract({ address: token, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: token, abi: ABI, functionName: "paused", blockNumber }),
    ]);

    const [
      implementationCodeHash,
      proxyAdminCodeHash,
      proxyAdminOwner,
      adminHasDefaultRole,
      minterHasRole,
      blocklisterHasRole,
      pauserHasRole,
    ] = await Promise.all([
      codeHash(context, 1, implementation, blockNumber),
      codeHash(context, 1, proxyAdmin, blockNumber),
      client.readContract({ address: proxyAdmin, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: token, abi: ABI, functionName: "hasRole", args: [DEFAULT_ADMIN_ROLE, tokenOwner], blockNumber }),
      client.readContract({ address: token, abi: ABI, functionName: "hasRole", args: [MINTER_BURNER_ROLE, minter], blockNumber }),
      client.readContract({ address: token, abi: ABI, functionName: "hasRole", args: [BLOCKLISTER_ROLE, blocklister], blockNumber }),
      client.readContract({ address: token, abi: ABI, functionName: "hasRole", args: [PAUSER_ROLE, pauser], blockNumber }),
    ]);

    const [adminCodeBytes, proxyAdminOwnerCodeBytes, minterCodeBytes, blocklisterCodeBytes, pauserCodeBytes] = await Promise.all([
      codeBytes(context, 1, tokenOwner, blockNumber),
      codeBytes(context, 1, proxyAdminOwner, blockNumber),
      codeBytes(context, 1, minter, blockNumber),
      codeBytes(context, 1, blocklister, blockNumber),
      codeBytes(context, 1, pauser, blockNumber),
    ]);

    return {
      token: token.toLowerCase() as Address,
      implementation,
      implementationCodeHash,
      proxyAdmin,
      proxyAdminCodeHash,
      tokenOwner: tokenOwner.toLowerCase() as Address,
      proxyAdminOwner: proxyAdminOwner.toLowerCase() as Address,
      adminHasDefaultRole,
      adminCodeBytes,
      proxyAdminOwnerCodeBytes,
      minter: minter.toLowerCase() as Address,
      minterHasRole,
      minterCodeBytes,
      blocklister: blocklister.toLowerCase() as Address,
      blocklisterHasRole,
      blocklisterCodeBytes,
      pauser: pauser.toLowerCase() as Address,
      pauserHasRole,
      pauserCodeBytes,
      paused,
    };
  });
}

function oftSafeState(context: ScenarioCheckContext, chainId: 1 | 42161, blockNumber: bigint) {
  return memoizeRead(context, `usdtb:oft:${chainId}:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, chainId);
    const oft = scenarioSourceAddress(context.record, chainId === 1 ? "eth-oft-adapter" : "arb-oft");
    const owner = (await client.readContract({ address: oft, abi: ABI, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const ownerCode = await codeBytes(context, chainId, owner, blockNumber);
    if (ownerCode === 0) {
      return { oft: oft.toLowerCase(), owner, ownerCodeBytes: 0, threshold: null, ownerCount: null, modulesEmpty: null };
    }
    const [threshold, owners, [modules, next]] = await Promise.all([
      client.readContract({ address: owner, abi: ABI, functionName: "getThreshold", blockNumber }),
      client.readContract({ address: owner, abi: ABI, functionName: "getOwners", blockNumber }),
      client.readContract({ address: owner, abi: ABI, functionName: "getModulesPaginated", args: [SAFE_SENTINEL, 1n], blockNumber }),
    ]);
    return {
      oft: oft.toLowerCase(),
      owner,
      ownerCodeBytes: ownerCode,
      threshold: threshold.toString(),
      ownerCount: owners.length,
      modulesEmpty: modules.length === 0 && next.toLowerCase() === SAFE_SENTINEL,
    };
  });
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "admin-eoa-immediate-upgrade",
    label: "Ethereum admin EOA owns ProxyAdmin and DEFAULT_ADMIN_ROLE with zero code and immediate upgrade/role-grant execution",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await ethControlPlane(context, blockNumber);
      const upgradeData = encodeFunctionData({
        abi: ABI,
        functionName: "upgrade",
        args: [plane.token, plane.implementation],
      });
      const grantData = encodeFunctionData({
        abi: ABI,
        functionName: "grantRole",
        args: [MINTER_BURNER_ROLE, PROBE_ADDRESS],
      });
      const [upgradeSimulation, grantMinterSimulation] = await Promise.all([
        simulate(context, 1, plane.proxyAdminOwner, plane.proxyAdmin, upgradeData, blockNumber),
        simulate(context, 1, plane.tokenOwner, plane.token, grantData, blockNumber),
      ]);
      return compare(
        {
          sameAdminAddress: plane.proxyAdminOwner === plane.tokenOwner,
          adminHasDefaultRole: plane.adminHasDefaultRole,
          adminCodeBytes: plane.adminCodeBytes,
          proxyAdminOwnerCodeBytes: plane.proxyAdminOwnerCodeBytes,
          upgradeSimulation,
          grantMinterSimulation,
        },
        {
          sameAdminAddress: true,
          adminHasDefaultRole: true,
          adminCodeBytes: 0,
          proxyAdminOwnerCodeBytes: 0,
          upgradeSimulation: "call succeeded",
          grantMinterSimulation: "call succeeded",
        },
        "Simulated ProxyAdmin.upgrade(USDtb, currentImpl) and USDtb.grantRole(MINTER_BURNER_ROLE, probe) verify immediate zero-delay execution from one code-less address; contract code at the admin requires review for a multisig or timelock.",
      );
    },
  },
  {
    id: "minter-eoa-uncapped-mint",
    label: "Ethereum MINTER_BURNER_ROLE EOA retains zero code, uncapped 10B mint and allowance-free burn",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const plane = await ethControlPlane(context, blockNumber);
      const curvePool = scenarioSourceAddress(context.record, "curve-usdc");
      const curveUsdtbBalance = await client.readContract({
        address: plane.token,
        abi: ABI,
        functionName: "balanceOf",
        args: [curvePool],
        blockNumber,
      });
      if (curveUsdtbBalance < parseEther("1")) {
        return {
          verdict: "unavailable",
          reason: "Curve USDtb/USDC pool holds less than 1 USDtb at the run block; cannot simulate allowance-free burn against it",
          observed: { curvePool, curveUsdtbBalance: formatUnits(curveUsdtbBalance, 18) },
        };
      }
      const mintData = encodeFunctionData({
        abi: ABI,
        functionName: "mint",
        args: [PROBE_ADDRESS, parseEther("10000000000")],
      });
      const burnData = encodeFunctionData({
        abi: ABI,
        functionName: "burn",
        args: [curvePool, parseEther("1")],
      });
      const [mintSimulation, burnSimulation] = await Promise.all([
        simulate(context, 1, plane.minter, plane.token, mintData, blockNumber),
        simulate(context, 1, plane.minter, plane.token, burnData, blockNumber),
      ]);
      return compare(
        {
          minterHasRole: plane.minterHasRole,
          paused: plane.paused,
          minterCodeBytes: plane.minterCodeBytes,
          mintTenBillionSimulation: mintSimulation,
          allowanceFreeBurnSimulation: burnSimulation,
        },
        {
          minterHasRole: true,
          paused: false,
          minterCodeBytes: 0,
          mintTenBillionSimulation: "call succeeded",
          allowanceFreeBurnSimulation: "call succeeded",
        },
        "AnchorageTokenUSDtb.mint checks only MINTER_BURNER_ROLE and whenNotPaused; burn(address,uint256) burns arbitrary balances without allowance.",
      );
    },
  },
  {
    id: "code-and-proxy-pins",
    label: "Ethereum USDtb implementation and ProxyAdmin pointers and runtime bytecode hashes",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const pick = (plane: Awaited<ReturnType<typeof ethControlPlane>>) => ({
        implementation: plane.implementation,
        implementationCodeHash: plane.implementationCodeHash,
        proxyAdmin: plane.proxyAdmin,
        proxyAdminCodeHash: plane.proxyAdminCodeHash,
      });
      return compare(
        pick(await ethControlPlane(context, blockNumber)),
        pick(await ethControlPlane(context, baselineBlock(context, "eth-state"))),
        "Any proxy-pointer or runtime-bytecode change requires fresh source review of mint, burn, pause, blocklist and upgrade semantics.",
      );
    },
  },
  {
    id: "role-roster-drift",
    label: "Ethereum governance/operational role roster and post-baseline role-change logs",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const pin = baselineBlock(context, "eth-state");
      if (blockNumber < pin) {
        return { verdict: "unavailable", reason: "Run block predates the recorded Ethereum role-roster baseline" };
      }
      const [observedPlane, recordedPlane] = await Promise.all([
        ethControlPlane(context, blockNumber),
        ethControlPlane(context, pin),
      ]);
      const changesSincePin: { block: string; event: string; role: string; account: string; sender: string }[] = [];
      for (let fromBlock = pin + 1n; fromBlock <= blockNumber; fromBlock += LOG_CHUNK_BLOCKS) {
        const toBlock = fromBlock + LOG_CHUNK_BLOCKS - 1n < blockNumber ? fromBlock + LOG_CHUNK_BLOCKS - 1n : blockNumber;
        const logs = await client.getLogs({
          address: observedPlane.token,
          events: ROLE_EVENTS,
          fromBlock,
          toBlock,
          strict: true,
        });
        const sortedLogs = [...logs].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
        for (const log of sortedLogs) {
          if (log.removed) throw new Error(`Reorged role log observed at block ${log.blockNumber}`);
          const role = log.args.role.toLowerCase();
          if (!MONITORED_ROLE_HASHES.has(role)) continue;
          const roleName = Object.entries(MONITORED_ROLES).find(([, hash]) => hash.toLowerCase() === role)?.[0] ?? role;
          changesSincePin.push({
            block: log.blockNumber.toString(),
            event: log.eventName,
            role: roleName,
            account: log.args.account.toLowerCase(),
            sender: log.args.sender.toLowerCase(),
          });
        }
      }
      const summarize = (plane: Awaited<ReturnType<typeof ethControlPlane>>) => ({
        tokenOwner: plane.tokenOwner,
        proxyAdminOwner: plane.proxyAdminOwner,
        adminCodeBytes: plane.adminCodeBytes,
        minter: plane.minter,
        minterHasRole: plane.minterHasRole,
        minterCodeBytes: plane.minterCodeBytes,
        blocklister: plane.blocklister,
        blocklisterHasRole: plane.blocklisterHasRole,
        blocklisterCodeBytes: plane.blocklisterCodeBytes,
        pauser: plane.pauser,
        pauserHasRole: plane.pauserHasRole,
        pauserCodeBytes: plane.pauserCodeBytes,
      });
      return compare(
        { ...summarize(observedPlane), changesSincePin },
        { ...summarize(recordedPlane), changesSincePin: [] },
        "Scans every RoleGranted and RoleRevoked log after the baseline for DEFAULT_ADMIN_ROLE, MINTER_BURNER_ROLE, BLOCKLISTER_ROLE and PAUSER_ROLE (BLACKLISTED_ROLE operational freezes are excluded).",
      );
    },
  },
  {
    id: "oft-bridge-controls",
    label: "Ethereum LayerZero OFT adapter owner Safe and outbound Arbitrum rate limit",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const pin = baselineBlock(context, "eth-state");
      const oft = scenarioSourceAddress(context.record, "eth-oft-adapter");
      const read = async (block: bigint) => {
        const [safe, rateLimit] = await Promise.all([
          oftSafeState(context, 1, block),
          client.readContract({ address: oft, abi: ABI, functionName: "rateLimits", args: [ARB_EID], blockNumber: block }),
        ]);
        return {
          ...safe,
          ethToArbLimit: rateLimit[2].toString(),
          ethToArbWindowSec: rateLimit[3].toString(),
        };
      };
      return compare(await read(blockNumber), await read(pin));
    },
  },
  {
    id: "oft-bridge-controls",
    label: "Arbitrum USDtb LayerZero OFT owner Safe",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 42161);
      const pin = baselineBlock(context, "arb-oft");
      return compare(await oftSafeState(context, 42161, blockNumber), await oftSafeState(context, 42161, pin));
    },
  },
  {
    id: "eth-usdtb-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: SUPPLY_FIGURE_LABEL },
    label: "Ethereum native USDtb totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === SUPPLY_FIGURE_LABEL)?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Ethereum native supply figure is missing" };
      const supply = await client.readContract({
        address: scenarioSourceAddress(context.record, "eth-state"),
        abi: ABI,
        functionName: "totalSupply",
        blockNumber,
      });
      const observed = `${formatRoundedUnits(supply, 18, 6, 1)}M USDtb`;
      return compare(observed, recorded, "Rounded to 0.1M USDtb; native Solana supply is tracked separately outside EVM checks.");
    },
  },
  {
    id: "curve-exit-quote",
    kind: "figure",
    recordField: { collection: "keyFigures", label: CURVE_QUOTE_FIGURE_LABEL },
    label: "Curve StableSwap-NG USDtb/USDC static 10M USDtb sale quote",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === CURVE_QUOTE_FIGURE_LABEL)?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Curve exit quote figure is missing" };
      const pool = scenarioSourceAddress(context.record, "curve-usdc");
      const token = scenarioSourceAddress(context.record, "eth-state").toLowerCase();
      const [coin0, coin1] = await Promise.all([
        client.readContract({ address: pool, abi: ABI, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: pool, abi: ABI, functionName: "coins", args: [1n], blockNumber }),
      ]);
      if (coin0.toLowerCase() !== ETH_USDC || coin1.toLowerCase() !== token) {
        return {
          verdict: "changed",
          observed: [coin0.toLowerCase(), coin1.toLowerCase()],
          recorded: [ETH_USDC, token],
          reason: "Curve USDtb/USDC pool coin indices changed",
        };
      }
      const [quote, usdcBalance, usdtbBalance] = await Promise.all([
        client.readContract({ address: pool, abi: ABI, functionName: "get_dy", args: [1n, 0n, parseEther("10000000")], blockNumber }),
        client.readContract({ address: pool, abi: ABI, functionName: "balances", args: [0n], blockNumber }),
        client.readContract({ address: pool, abi: ABI, functionName: "balances", args: [1n], blockNumber }),
      ]);
      const value = `${formatRoundedUnits(quote, 6, 6, 2)}M USDC`;
      return {
        verdict: value === recorded ? "holds" : "changed",
        recorded,
        observed: {
          value,
          exactQuoteUsdc: formatUnits(quote, 6),
          poolUsdcBalance: formatUnits(usdcBalance, 6),
          poolUsdtbBalance: formatUnits(usdtbBalance, 18),
        },
        reason: "Static single-pool quote; liquidity shifts routinely.",
      };
    },
  },
  {
    id: "token-pause-state",
    kind: "observation",
    label: "Ethereum USDtb global paused() state",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await ethControlPlane(context, blockNumber);
      return compare(plane.paused, false, "When paused is true, all USDtb transfers, mints and burns revert on Ethereum.");
    },
  },
  {
    id: "oft-locked-and-arb-supply",
    kind: "observation",
    label: "Ethereum OFT locked balance, Solana hourly OFT cap and Arbitrum OFT supply",
    async run(context) {
      const { client: ethClient, blockNumber: ethBlock } = requireScenarioChain(context, 1);
      const { client: arbClient, blockNumber: arbBlock } = requireScenarioChain(context, 42161);
      const ethToken = scenarioSourceAddress(context.record, "eth-state");
      const ethOft = scenarioSourceAddress(context.record, "eth-oft-adapter");
      const arbOft = scenarioSourceAddress(context.record, "arb-oft");
      const [ethLocked, solRateLimit, arbSupply] = await Promise.all([
        ethClient.readContract({ address: ethToken, abi: ABI, functionName: "balanceOf", args: [ethOft], blockNumber: ethBlock }),
        ethClient.readContract({ address: ethOft, abi: ABI, functionName: "rateLimits", args: [SOL_EID], blockNumber: ethBlock }),
        arbClient.readContract({ address: arbOft, abi: ABI, functionName: "totalSupply", blockNumber: arbBlock }),
      ]);
      const expectedSolLimit = parseEther("30000000").toString();
      return {
        verdict: solRateLimit[2].toString() === expectedSolLimit && solRateLimit[3] === 3600n ? "holds" : "changed",
        recorded: { ethToSolLimitRaw: expectedSolLimit, ethToSolWindowSec: "3600" },
        observed: {
          ethOftLockedUsdtb: formatUnits(ethLocked, 18),
          arbOftTotalSupplyUsdtb: formatUnits(arbSupply, 18),
          ethToSolLimitRaw: solRateLimit[2].toString(),
          ethToSolWindowSec: solRateLimit[3].toString(),
        },
        reason: "Contextual bridge inventory and Ethereum-to-Solana OFT hourly rate limit; Arbitrum OFT is a peripheral LayerZero representation.",
      };
    },
  },
  scenarioDocumentWatch(
    "anchorage-redemption-terms",
    "Anchorage Digital Bank Covered Stablecoin Terms and USDtb mint-and-redeem docs",
    [
      { sourceId: "anchorage-terms", publisher: "Anchorage Digital Bank" },
      { sourceId: "usdtb-docs-mint", publisher: "Ethena / USDtb Docs" },
    ],
    "Manual document review required. On-chain reads cannot establish whether Anchorage extends direct par redemption to Non-Clients (sections 1, 5 and 6), removes its unilateral liquidity-management suspension discretion (section 6), or changes freeze, seizure and unauthorized-bridged token liability rules (sections 5 and 8).",
  ),
  scenarioDocumentWatch(
    "reserve-buidl-concentration",
    "Deloitte October 2026 USDtb reserve examination and Anchorage attestation archive",
    [
      { sourceId: "reserve-examination", publisher: "Deloitte / Anchorage Digital Bank" },
      { sourceId: "attestation-index", publisher: "Anchorage Digital Bank" },
    ],
    "Manual document review required. When the attestation archive publishes a newer monthly report, open the newest Deloitte PDF, repoint reserve-examination, and re-verify BUIDL share, immediate bank cash share, uninsured deposit exposure, and Securitize daily NAV redemption terms.",
  ),
];

export default checks;
