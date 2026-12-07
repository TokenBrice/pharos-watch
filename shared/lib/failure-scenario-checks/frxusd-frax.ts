import { encodeFunctionData, keccak256, parseAbi } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch } from "./context";

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;
const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" as Hex;
const SAFE_MODULE_GUARD_SLOT = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947" as Hex;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const SENTINEL = "0x0000000000000000000000000000000000000001" as Address;
// Fresh, code-less probe address used only inside read-only eth_call simulations.
const PROBE = "0x00000000000000000000000000000000000a77ac" as Address;

// Pinned finalized Ethereum state: block 26,575,648 (2026-12-07T03:28:23Z).
const FRXUSD = "0xcacd6fd266af91b8aed52accc382b4e165586e29" as Address;
const OWNER_SAFE = "0xffffff4f3bac444b2c0ecf2a1840d018be783937" as Address;
const COMPTROLLER_SAFE = "0xb1748c79709f4ba2dd82834b8c82d4a505003f27" as Address;
const FREEZER_SAFE = "0x718dd1b29665d76a1cdabb335744d3ccf216a4d0" as Address;
const TIMELOCK_24H = "0xb898ad2976b4d8f2e21521c9db16b7497825e503" as Address;
const TIMELOCK_48H = "0x8412ebf45bac1b340bbe8f318b928c466c4e39ca" as Address;
const TOKEN_PROXY_ADMIN = "0x0b2c3df006b2bd43cbcc60075e7a0bf314474ed6" as Address;
const ETH_LOCKBOX = "0x566a6442a5a6e9895b9dca97cc7879d632c6e4b0" as Address;
const SUPERSTATE_ORACLE = "0xe4fa682f94610ccd170680cc3b045d77d9e528a8" as Address;
const SUPERSTATE_ORACLE_OWNER = "0x4b1df64357a5d484563c9b7c16a80ed8b8fb1395" as Address;
const BITGO_WTGXX_WALLET = "0x4fa39d8bd268aa07a3c441f04e07c8825e2ab163" as Address;
const CURVE_CRVUSD_POOL = "0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1" as Address;
const CURVE_USDT_POOL = "0xd6937ea8d33b0c21348f36f7895fde3054ba4927" as Address;
const CURVE_SFRXUSD_POOL = "0xf292eb6c5dcb693eaaf392d0562a01c3710e5978" as Address;
const CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e" as Address;
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7" as Address;

const CUSTODIANS = {
  ustb: {
    proxy: "0x5fbaa3a3b489199338fbd85f7e3d444dc0504f33" as Address,
    impl: "0x7617e69d47c1c18e2e3bb0b470aa0fbbd45b57da" as Address,
    implHash: "0x06bd18dd24717b6b09e810dd882af47b32ffcaed80468d4d21b91d184a6c7b82" as Hex,
    proxyAdmin: "0x3046a74ff708774efbabba685b5b93fa1d134aeb" as Address,
    asset: "0x43415eb6ff9db7e26a15b704e7a3edce97d31c4e" as Address,
  },
  buidl: {
    proxy: "0xe827abf9f462ac4f147753d86bc5f91e186e4e9c" as Address,
    impl: "0xbccd08e2996a5c748e01fde3feca959dee24276b" as Address,
    implHash: "0xb4dcdcd85a4717ec696608b1c922a476f5d30320a0354cd4a398d646c3100487" as Hex,
    proxyAdmin: "0x69dc4f46bb49cba89a95715923937de8a8f2071f" as Address,
    asset: "0x7712c34205737192402172409a8f7ccef8aa2aec" as Address,
  },
  usdc: {
    proxy: "0x4f95c5ba0c7c69fb2f9340e190ccee890b3bd87c" as Address,
    impl: "0x0a2d27a86a2ea07bcc34e457c65aeca7631c0f10" as Address,
    implHash: "0x51c008b264124ad667f58a8595b86745a657419baac327c1d1f335bc95b953a7" as Hex,
    proxyAdmin: "0x1a4563f238fa693ba9771cdba5ee8280a114ed7e" as Address,
    asset: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as Address,
  },
  usdb: {
    proxy: "0xfe2ea8de262d956e852f12de108fda57171a0a29" as Address,
    impl: "0x1f6d8f7fbe237aee37fcf9df958bb8bb5948320e" as Address,
    implHash: "0x968e88eda1ab647afbda31c87f752a3549244fc53758292d9a7f2fc994ac3d81" as Hex,
    proxyAdmin: "0x3cdf7631aa3c8015445041ff4c5b91783ad53c1d" as Address,
    asset: "0xeac4269c9a01190b1400c4dc728864e61895fdf3" as Address,
  },
  wtgxx: {
    proxy: "0x860cc723935fc9a15ff8b1a94237a711dfef7857" as Address,
    impl: "0x4db9c0e8893b565f7419cf3886062845a8cbc529" as Address,
    implHash: "0x80edb4bb9d466c2223d1b7adcce5bec585232d224719d4cc69d2f4db9b5af145" as Hex,
    proxyAdmin: "0x53043dc135b68521834c06592fbefdd93e770e9d" as Address,
    asset: "0x1fecf3d9d4fee7f2c02917a66028a48c6706c179" as Address,
  },
  ausd: {
    proxy: "0x537bed9200fc5a14ab56e554016753676eff12b0" as Address,
    impl: "0xb418ddf761c53f31aca1a3fa98cad2bac7aa5da6" as Address,
    implHash: "0x68308447bf11eedcb199d99930acacaa1ab9b800c21bfa13e2693056bc33643a" as Hex,
    proxyAdmin: "0xf655414bfcd6f2b984474fe5d71ac62d19c98899" as Address,
    asset: "0x00000000efe302beaa2b3e6e1b18d08d69a9012a" as Address,
  },
} as const;

const PINNED_ETH_CODES = {
  tokenImpl: "0x5c19d7c2838769ed3c5a1e506600940e62ff901f",
  frxusdImplCodeHash: "0x889f0a6aac49f1d35e2fc0fa492c0af405352121e3c309a02125eb946c6c1a8d",
  tokenProxyAdmin: TOKEN_PROXY_ADMIN,
  frxusdProxyAdminCodeHash: "0x24ea4b1c08e757a16e2a4f7a9d7014d7967d2e87e72836ead3bb056eefd98651",
  timelock24hHash: "0xca89308356388c03b1f3df3ebfee65789f2f5d9f3bd1cd46c0abc8825cf1aaa7",
  timelock48hHash: "0x052a557bd5ec8b75d86d043eeae828d5c34f071391218b636beccc991791a755",
  lockboxImpl: "0x765d9cacf678e1a7c3530f84871cedd155608d75",
  lockboxImplHash: "0x1f73fec1a58f02438514dfbf332458c56e49ab9b76840df9c5afa43098273afc",
} as const;

const PINNED_ACTIVE_MINTERS = [
  CUSTODIANS.ustb.proxy,
  CUSTODIANS.buidl.proxy,
  CUSTODIANS.usdc.proxy,
  CUSTODIANS.usdb.proxy,
  CUSTODIANS.wtgxx.proxy,
  ETH_LOCKBOX,
  TIMELOCK_24H,
  CUSTODIANS.ausd.proxy,
] as const;

const OWNER_SAFE_OWNERS = [
  "0x17e06ce6914e3969f7bd37d8b2a563890ca1c96e",
  "0x6933bcc3e96f1c4d2cb73cb391d854b18ab7a4f2",
  "0x6e74053a3798e0fc9a9775f7995316b27f21c4d2",
  "0xc6ef452b0de9e95ccb153c2a5a7a90154aab3419",
  "0xc8de9f45601da8c76158b8caf3e56e8a037f2228",
  "0xcbc616d595d38483e6adc45c7e426f44bf230928",
  "0xdf41722d7b1355db08d4e7d0528fe9c82377bb37",
];

const COMPTROLLER_SAFE_OWNERS = [
  "0x17e06ce6914e3969f7bd37d8b2a563890ca1c96e",
  "0x6933bcc3e96f1c4d2cb73cb391d854b18ab7a4f2",
  "0x6e74053a3798e0fc9a9775f7995316b27f21c4d2",
  "0xc8de9f45601da8c76158b8caf3e56e8a037f2228",
  "0xcbc616d595d38483e6adc45c7e426f44bf230928",
];

const FREEZER_SAFE_OWNERS = [
  "0x17e06ce6914e3969f7bd37d8b2a563890ca1c96e",
  "0x381e2495e683868f693aa5b1414f712f21d34b40",
  "0x8d8290d49e88d16d81c6adf6c8774ed88762274a",
  "0x8da4e997e051605878c9c0b793c496556eacc2c0",
  "0xc6ef452b0de9e95ccb153c2a5a7a90154aab3419",
  "0xcbc616d595d38483e6adc45c7e426f44bf230928",
];

const PERIPHERAL_OFTS = [
  {
    chainId: 137,
    name: "Polygon",
    oft: "0x80eede496655fb9047dd39d9f418d5483ed600df" as Address,
    impl: "0x05a4a277866db17f20a118630fde7c35e0da2112" as Address,
    implHash: "0x9be600ddcada354904f7a889ce4d1c8407da9a81cef012079e679da894d185ee" as Hex,
    proxyAdmin: "0x223a681fc5c5522c85c96157c0efa18cd6c5405c" as Address,
    ownerSafe: "0xdbf59eda454679bb157b3b048ba54c4d762b559e" as Address,
    threshold: 3,
    ownerCount: 6,
    fraxtalPeer: "0x00000000000000000000000096a394058e2b84a89bac9667b19661ed003cf5d4" as Hex,
  },
  {
    chainId: 56,
    name: "BSC",
    oft: "0x80eede496655fb9047dd39d9f418d5483ed600df" as Address,
    impl: "0xe7bff72f843cc945a656e158696eb983dc1b3a66" as Address,
    implHash: "0x9be600ddcada354904f7a889ce4d1c8407da9a81cef012079e679da894d185ee" as Hex,
    proxyAdmin: "0x223a681fc5c5522c85c96157c0efa18cd6c5405c" as Address,
    ownerSafe: "0xb1eff95b323d60cc04b1a44ca1dbcbc935ae2c84" as Address,
    threshold: 3,
    ownerCount: 6,
    fraxtalPeer: "0x00000000000000000000000096a394058e2b84a89bac9667b19661ed003cf5d4" as Hex,
  },
  {
    chainId: 42161,
    name: "Arbitrum",
    oft: "0x80eede496655fb9047dd39d9f418d5483ed600df" as Address,
    impl: "0x05a4a277866db17f20a118630fde7c35e0da2112" as Address,
    implHash: "0x9be600ddcada354904f7a889ce4d1c8407da9a81cef012079e679da894d185ee" as Hex,
    proxyAdmin: "0x223a681fc5c5522c85c96157c0efa18cd6c5405c" as Address,
    ownerSafe: "0x3da490b19f300e7cb2280426c8ad536db2df445c" as Address,
    threshold: 3,
    ownerCount: 6,
    fraxtalPeer: "0x00000000000000000000000096a394058e2b84a89bac9667b19661ed003cf5d4" as Hex,
  },
] as const;

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function timelock() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function minters(address) view returns (bool)",
  "function minters_array(uint256) view returns (address)",
  "function isFreezer(address) view returns (bool)",
  "function pause()",
  "function burn(address,uint256)",
  "function addMinter(address)",
  "function minter_mint(address,uint256)",
  "function admin() view returns (address)",
  "function pendingAdmin() view returns (address)",
  "function delay() view returns (uint256)",
  "function upgradeAndCall(address,address,bytes)",
  "function custodianOracle() view returns (address)",
  "function getCustodianOraclePrice() view returns (uint256)",
  "function setCustodianOracle(address,uint256)",
  "function setMintCap(uint256)",
  "function setMintRedeemFee(uint256,uint256)",
  "function recoverERC20(address,uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function peers(uint32) view returns (bytes32)",
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
]);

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
    const entry = current as { name?: string; code?: number; details?: string; shortMessage?: string; cause?: unknown };
    if (
      entry.name === "ExecutionRevertedError" ||
      entry.code === 3 ||
      /execution reverted/i.test(entry.details ?? "") ||
      /reverted/i.test(entry.shortMessage ?? "")
    ) {
      return true;
    }
    current = entry.cause;
  }
  return false;
}

function storageWord(raw: Hex | undefined, chainId: number, address: Address, slot: Hex): Hex {
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`Storage word unavailable on chain ${chainId} at ${address} slot ${slot}`);
  }
  return raw;
}

async function slotAddress(context: ScenarioCheckContext, chainId: number, address: Address, slot: Hex): Promise<Address> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `frxusd:${chainId}:${blockNumber}:slot:${address}:${slot}`, async () => {
    const raw = storageWord(
      await client.getStorageAt({ address, slot, blockNumber }),
      chainId,
      address,
      slot,
    );
    return `0x${raw.slice(-40).toLowerCase()}` as Address;
  });
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address): Promise<Hex> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `frxusd:${chainId}:${blockNumber}:codehash:${address}`, async () => {
    const code = await client.getBytecode({ address, blockNumber });
    if (!code || code === "0x" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new Error(`Contract bytecode unavailable on chain ${chainId} at ${address}`);
    }
    return keccak256(code);
  });
}

async function codeBytes(context: ScenarioCheckContext, chainId: number, address: Address): Promise<number> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `frxusd:${chainId}:${blockNumber}:codebytes:${address}`, async () => {
    // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
    const code = await client.getBytecode({ address, blockNumber });
    if (code === undefined || code === "0x") return 0;
    if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new Error(`Malformed or missing bytecode on chain ${chainId} at ${address}`);
    }
    return (code.length - 2) / 2;
  });
}

async function simulateCall(
  context: ScenarioCheckContext,
  chainId: number,
  account: Address,
  to: Address,
  data: Hex,
): Promise<"call succeeded" | "execution reverted"> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

async function readSafe(context: ScenarioCheckContext, chainId: number, address: Address) {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `frxusd:${chainId}:${blockNumber}:safe:${address}`, async () => {
    const [threshold, owners, modulesPage, guard, moduleGuard] = await Promise.all([
      client.readContract({ address, abi: ABI, functionName: "getThreshold", blockNumber }),
      client.readContract({ address, abi: ABI, functionName: "getOwners", blockNumber }),
      client.readContract({ address, abi: ABI, functionName: "getModulesPaginated", args: [SENTINEL, 10n], blockNumber }),
      slotAddress(context, chainId, address, SAFE_GUARD_SLOT),
      slotAddress(context, chainId, address, SAFE_MODULE_GUARD_SLOT),
    ]);
    return {
      threshold: Number(threshold),
      owners: [...owners].map((entry) => entry.toLowerCase()).sort(),
      modules: modulesPage[0].map((entry) => entry.toLowerCase()),
      guard,
      moduleGuard,
    };
  });
}

async function readEthereumCore(context: ScenarioCheckContext) {
  const { client, blockNumber } = requireScenarioChain(context, 1);
  return memoizeRead(context, `frxusd:1:${blockNumber}:core`, async () => {
    const [
      owner,
      timelock,
      totalSupply,
      tokenImpl,
      tokenProxyAdmin,
      timelockAdmin,
      timelockDelay,
      timelockIsMinter,
      comptrollerTimelockAdmin,
      comptrollerTimelockDelay,
      freezerActive,
      ustbOracle,
      ustbOraclePrice,
    ] = await Promise.all([
      client.readContract({ address: FRXUSD, abi: ABI, functionName: "owner", blockNumber }),
      client.readContract({ address: FRXUSD, abi: ABI, functionName: "timelock", blockNumber }),
      client.readContract({ address: FRXUSD, abi: ABI, functionName: "totalSupply", blockNumber }),
      slotAddress(context, 1, FRXUSD, IMPL_SLOT),
      slotAddress(context, 1, FRXUSD, ADMIN_SLOT),
      client.readContract({ address: TIMELOCK_24H, abi: ABI, functionName: "admin", blockNumber }),
      client.readContract({ address: TIMELOCK_24H, abi: ABI, functionName: "delay", blockNumber }),
      client.readContract({ address: FRXUSD, abi: ABI, functionName: "minters", args: [TIMELOCK_24H], blockNumber }),
      client.readContract({ address: TIMELOCK_48H, abi: ABI, functionName: "admin", blockNumber }),
      client.readContract({ address: TIMELOCK_48H, abi: ABI, functionName: "delay", blockNumber }),
      client.readContract({ address: FRXUSD, abi: ABI, functionName: "isFreezer", args: [FREEZER_SAFE], blockNumber }),
      client.readContract({ address: CUSTODIANS.ustb.proxy, abi: ABI, functionName: "custodianOracle", blockNumber }),
      client.readContract({ address: CUSTODIANS.ustb.proxy, abi: ABI, functionName: "getCustodianOraclePrice", blockNumber }),
    ]);

    const tokenProxyAdminOwner = (await client.readContract({
      address: tokenProxyAdmin,
      abi: ABI,
      functionName: "owner",
      blockNumber,
    })).toLowerCase() as Address;

    const oracleOwner = (await client.readContract({
      address: ustbOracle,
      abi: ABI,
      functionName: "owner",
      blockNumber,
    })).toLowerCase() as Address;

    const activeMinters: Address[] = [];
    for (let i = 0; i < 64; i++) {
      try {
        const entry = (await client.readContract({
          address: FRXUSD,
          abi: ABI,
          functionName: "minters_array",
          args: [BigInt(i)],
          blockNumber,
        })).toLowerCase() as Address;
        if (entry === ZERO_ADDRESS) continue;
        const active = await client.readContract({
          address: FRXUSD,
          abi: ABI,
          functionName: "minters",
          args: [entry],
          blockNumber,
        });
        if (active) activeMinters.push(entry);
      } catch (error) {
        if (isExecutionRevert(error)) break;
        throw error;
      }
    }

    return {
      owner: owner.toLowerCase() as Address,
      timelock: timelock.toLowerCase() as Address,
      totalSupply,
      tokenImpl,
      tokenProxyAdmin,
      tokenProxyAdminOwner,
      timelockAdmin: timelockAdmin.toLowerCase() as Address,
      timelockDelay: Number(timelockDelay),
      timelockIsMinter,
      comptrollerTimelockAdmin: comptrollerTimelockAdmin.toLowerCase() as Address,
      comptrollerTimelockDelay: Number(comptrollerTimelockDelay),
      freezerActive,
      ustbOracle: ustbOracle.toLowerCase() as Address,
      ustbOraclePrice,
      oracleOwner,
      oracleOwnerCodeBytes: await codeBytes(context, 1, oracleOwner),
      activeMinters,
    };
  });
}

async function readCustodianBalances(context: ScenarioCheckContext) {
  const { client, blockNumber } = requireScenarioChain(context, 1);
  return memoizeRead(context, `frxusd:1:${blockNumber}:custodian-balances`, async () => {
    const [usdc, usdb, ausd, buidl, wtgxx, ustb, bitgoWtgxx] = await Promise.all([
      client.readContract({ address: CUSTODIANS.usdc.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.usdc.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.usdb.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.usdb.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.ausd.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.ausd.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.buidl.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.buidl.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.wtgxx.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.wtgxx.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.ustb.asset, abi: ABI, functionName: "balanceOf", args: [CUSTODIANS.ustb.proxy], blockNumber }),
      client.readContract({ address: CUSTODIANS.wtgxx.asset, abi: ABI, functionName: "balanceOf", args: [BITGO_WTGXX_WALLET], blockNumber }),
    ]);
    return { usdc, usdb, ausd, buidl, wtgxx, ustb, bitgoWtgxx };
  });
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "owner-safe-immediate-controls",
    label: "Ethereum 4-of-7 owner Safe has no guard/module and can immediately pause, burn, overwrite USTB oracle/cap, and impose 100% BUIDL redeem fee",
    async run(context) {
      const core = await readEthereumCore(context);
      const safe = await readSafe(context, 1, core.owner);
      const [
        pauseSim,
        burnSim,
        ustbOracleSim,
        ustbCapSim,
        buidlFeeSim,
        wtgxxFeeSim,
      ] = await Promise.all([
        simulateCall(context, 1, core.owner, FRXUSD, encodeFunctionData({ abi: ABI, functionName: "pause" })),
        simulateCall(context, 1, core.owner, FRXUSD, encodeFunctionData({ abi: ABI, functionName: "burn", args: [CURVE_SFRXUSD_POOL, 10n ** 18n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.ustb.proxy, encodeFunctionData({ abi: ABI, functionName: "setCustodianOracle", args: [core.ustbOracle, 604800n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.ustb.proxy, encodeFunctionData({ abi: ABI, functionName: "setMintCap", args: [10_000_000_000n * 10n ** 18n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.buidl.proxy, encodeFunctionData({ abi: ABI, functionName: "setMintRedeemFee", args: [0n, 10n ** 18n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.wtgxx.proxy, encodeFunctionData({ abi: ABI, functionName: "setMintRedeemFee", args: [0n, 999_999_000_000_000_000n] })),
      ]);
      const holds =
        safe.threshold <= 4 &&
        safe.guard === ZERO_ADDRESS &&
        safe.moduleGuard === ZERO_ADDRESS &&
        safe.modules.length === 0 &&
        pauseSim === "call succeeded" &&
        burnSim === "call succeeded" &&
        ustbOracleSim === "call succeeded" &&
        ustbCapSim === "call succeeded" &&
        buidlFeeSim === "call succeeded" &&
        wtgxxFeeSim === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          owner: core.owner,
          threshold: safe.threshold,
          guard: safe.guard,
          moduleGuard: safe.moduleGuard,
          enabledModules: safe.modules.length,
          pauseSim,
          burnSim,
          ustbOracleSim,
          ustbCapSim,
          buidlFeeSim,
          wtgxxFeeSim,
        },
        recorded: {
          thresholdAtMost: 4,
          guard: ZERO_ADDRESS,
          moduleGuard: ZERO_ADDRESS,
          enabledModules: 0,
          pauseSim: "call succeeded",
          burnSim: "call succeeded",
          ustbOracleSim: "call succeeded",
          ustbCapSim: "call succeeded",
          buidlFeeSim: "call succeeded",
          wtgxxFeeSim: "call succeeded",
        },
        reason: "Tests whether the Ethereum frxUSD owner Safe retains zero-delay direct pause, arbitrary burn, USTB oracle/cap overwrite, and prohibitive custodian fee powers without a Safe guard or module.",
      };
    },
  },
  {
    id: "timelock-unguarded-mint-upgrade",
    label: "Ethereum 24-hour timelock is administered by the owner Safe, owns token ProxyAdmin, and can execute uncapped mint, addMinter, and proxy upgrade",
    async run(context) {
      const core = await readEthereumCore(context);
      const [mintSim, addMinterSim, upgradeSim] = await Promise.all([
        simulateCall(context, 1, core.timelock, FRXUSD, encodeFunctionData({ abi: ABI, functionName: "minter_mint", args: [PROBE, 10_000_000_000n * 10n ** 18n] })),
        simulateCall(context, 1, core.timelock, FRXUSD, encodeFunctionData({ abi: ABI, functionName: "addMinter", args: [PROBE] })),
        simulateCall(context, 1, core.timelock, core.tokenProxyAdmin, encodeFunctionData({ abi: ABI, functionName: "upgradeAndCall", args: [FRXUSD, core.tokenImpl, "0x"] })),
      ]);
      const holds =
        core.timelock === TIMELOCK_24H &&
        core.timelockAdmin === core.owner &&
        core.timelockDelay <= 86400 &&
        core.timelockIsMinter &&
        core.tokenProxyAdminOwner === core.timelock &&
        mintSim === "call succeeded" &&
        addMinterSim === "call succeeded" &&
        upgradeSim === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          timelock: core.timelock,
          timelockAdmin: core.timelockAdmin,
          timelockDelaySec: core.timelockDelay,
          timelockIsMinter: core.timelockIsMinter,
          tokenProxyAdminOwner: core.tokenProxyAdminOwner,
          mintSim,
          addMinterSim,
          upgradeSim,
        },
        recorded: {
          timelock: TIMELOCK_24H,
          timelockAdminMatchesOwner: true,
          timelockDelaySecAtMost: 86400,
          timelockIsMinter: true,
          tokenProxyAdminOwnerMatchesTimelock: true,
          mintSim: "call succeeded",
          addMinterSim: "call succeeded",
          upgradeSim: "call succeeded",
        },
        reason: "Verifies the 24-hour Compound Timelock still couples ProxyAdmin ownership and direct minter status under the same owner Safe with delay at most 86,400 seconds and no independent guardian.",
      };
    },
  },
  {
    id: "permissionless-redemption-and-allowlists",
    label: "Permissionless stablecoin custodians hold under 25% of Ethereum supply and BUIDL, WTGXX and USTB revert transfers to unwhitelisted addresses",
    async run(context) {
      const [core, balances] = await Promise.all([
        readEthereumCore(context),
        readCustodianBalances(context),
      ]);
      // USDC, USDB and AUSD all use 6 decimals; scale by 1e12 to compare with 18-decimal frxUSD totalSupply.
      const permissionlessE18 = (balances.usdc + balances.usdb + balances.ausd) * 10n ** 12n;
      const permissionlessSharePct = core.totalSupply > 0n
        ? Number((permissionlessE18 * 10_000n) / core.totalSupply) / 100
        : 0;
      const transferData = encodeFunctionData({ abi: ABI, functionName: "transfer", args: [PROBE, 1n] });
      const [wtgxxTransfer, buidlTransfer, ustbTransfer] = await Promise.all([
        simulateCall(context, 1, CUSTODIANS.wtgxx.proxy, CUSTODIANS.wtgxx.asset, transferData),
        simulateCall(context, 1, CUSTODIANS.buidl.proxy, CUSTODIANS.buidl.asset, transferData),
        simulateCall(context, 1, CUSTODIANS.ustb.proxy, CUSTODIANS.ustb.asset, transferData),
      ]);
      const holds =
        permissionlessSharePct < 25 &&
        wtgxxTransfer === "execution reverted" &&
        buidlTransfer === "execution reverted" &&
        ustbTransfer === "execution reverted";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          permissionlessSharePct,
          permissionlessUsd: Number(balances.usdc + balances.usdb + balances.ausd) / 1e6,
          wtgxxTransferToProbe: wtgxxTransfer,
          buidlTransferToProbe: buidlTransfer,
          ustbTransferToProbe: ustbTransfer,
        },
        recorded: {
          permissionlessSharePctBelow: 25,
          wtgxxTransferToProbe: "execution reverted",
          buidlTransferToProbe: "execution reverted",
          ustbTransferToProbe: "execution reverted",
        },
        reason: "Tests both legs of the on-chain redemption lockup: thin permissionless stablecoin reserves in USDC/USDB/AUSD custodians and enforced transfer allowlists on WTGXX, BUIDL and USTB.",
      };
    },
  },
  {
    id: "code-and-custodian-pins",
    label: "Ethereum token, custodian, lockbox, timelock and SuperstateOracle code pointers and active minter roster",
    async run(context) {
      const core = await readEthereumCore(context);
      const [
        frxusdImplCodeHash,
        frxusdProxyAdminCodeHash,
        timelock24hHash,
        timelock48hHash,
        lockboxImpl,
        ustbImpl,
        buidlImpl,
        usdcImpl,
        usdbImpl,
        wtgxxImpl,
        ausdImpl,
      ] = await Promise.all([
        codeHash(context, 1, core.tokenImpl),
        codeHash(context, 1, core.tokenProxyAdmin),
        codeHash(context, 1, TIMELOCK_24H),
        codeHash(context, 1, TIMELOCK_48H),
        slotAddress(context, 1, ETH_LOCKBOX, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.ustb.proxy, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.buidl.proxy, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.usdc.proxy, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.usdb.proxy, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.wtgxx.proxy, IMPL_SLOT),
        slotAddress(context, 1, CUSTODIANS.ausd.proxy, IMPL_SLOT),
      ]);
      const [
        lockboxImplHash,
        ustbImplHash,
        buidlImplHash,
        usdcImplHash,
        usdbImplHash,
        wtgxxImplHash,
        ausdImplHash,
      ] = await Promise.all([
        codeHash(context, 1, lockboxImpl),
        codeHash(context, 1, ustbImpl),
        codeHash(context, 1, buidlImpl),
        codeHash(context, 1, usdcImpl),
        codeHash(context, 1, usdbImpl),
        codeHash(context, 1, wtgxxImpl),
        codeHash(context, 1, ausdImpl),
      ]);
      const observed = {
        tokenImpl: core.tokenImpl,
        frxusdImplCodeHash,
        tokenProxyAdmin: core.tokenProxyAdmin,
        frxusdProxyAdminCodeHash,
        timelock24hHash,
        timelock48hHash,
        comptrollerTimelockAdmin: core.comptrollerTimelockAdmin,
        comptrollerTimelockDelay: core.comptrollerTimelockDelay,
        lockboxImpl,
        lockboxImplHash,
        ustbImpl,
        ustbImplHash,
        buidlImpl,
        buidlImplHash,
        usdcImpl,
        usdcImplHash,
        usdbImpl,
        usdbImplHash,
        wtgxxImpl,
        wtgxxImplHash,
        ausdImpl,
        ausdImplHash,
        ustbOracle: core.ustbOracle,
        oracleOwner: core.oracleOwner,
        oracleOwnerCodeBytes: core.oracleOwnerCodeBytes,
        activeMinters: [...core.activeMinters].sort(),
      };
      const recorded = {
        tokenImpl: PINNED_ETH_CODES.tokenImpl,
        frxusdImplCodeHash: PINNED_ETH_CODES.frxusdImplCodeHash,
        tokenProxyAdmin: PINNED_ETH_CODES.tokenProxyAdmin,
        frxusdProxyAdminCodeHash: PINNED_ETH_CODES.frxusdProxyAdminCodeHash,
        timelock24hHash: PINNED_ETH_CODES.timelock24hHash,
        timelock48hHash: PINNED_ETH_CODES.timelock48hHash,
        comptrollerTimelockAdmin: COMPTROLLER_SAFE,
        comptrollerTimelockDelay: 172800,
        lockboxImpl: PINNED_ETH_CODES.lockboxImpl,
        lockboxImplHash: PINNED_ETH_CODES.lockboxImplHash,
        ustbImpl: CUSTODIANS.ustb.impl,
        ustbImplHash: CUSTODIANS.ustb.implHash,
        buidlImpl: CUSTODIANS.buidl.impl,
        buidlImplHash: CUSTODIANS.buidl.implHash,
        usdcImpl: CUSTODIANS.usdc.impl,
        usdcImplHash: CUSTODIANS.usdc.implHash,
        usdbImpl: CUSTODIANS.usdb.impl,
        usdbImplHash: CUSTODIANS.usdb.implHash,
        wtgxxImpl: CUSTODIANS.wtgxx.impl,
        wtgxxImplHash: CUSTODIANS.wtgxx.implHash,
        ausdImpl: CUSTODIANS.ausd.impl,
        ausdImplHash: CUSTODIANS.ausd.implHash,
        ustbOracle: SUPERSTATE_ORACLE,
        oracleOwner: SUPERSTATE_ORACLE_OWNER,
        oracleOwnerCodeBytes: 0,
        activeMinters: [...PINNED_ACTIVE_MINTERS].sort(),
      };
      return compare(observed, recorded, "Any pointer, bytecode, oracle-owner or minter-roster change requires re-reading the affected contract and re-pinning the scenario.");
    },
  },
  {
    id: "safe-and-freezer-roster",
    label: "Ethereum 4-of-7 owner Safe, 3-of-5 Comptroller Safe and 1-of-6 external freezer Safe rosters and guards",
    async run(context) {
      const [core, ownerSafe, comptrollerSafe, freezerSafe] = await Promise.all([
        readEthereumCore(context),
        readSafe(context, 1, OWNER_SAFE),
        readSafe(context, 1, COMPTROLLER_SAFE),
        readSafe(context, 1, FREEZER_SAFE),
      ]);
      const observed = {
        ownerSafe,
        comptrollerSafe,
        freezerActive: core.freezerActive,
        freezerSafe,
      };
      const recorded = {
        ownerSafe: { threshold: 4, owners: OWNER_SAFE_OWNERS, modules: [], guard: ZERO_ADDRESS, moduleGuard: ZERO_ADDRESS },
        comptrollerSafe: { threshold: 3, owners: COMPTROLLER_SAFE_OWNERS, modules: [], guard: ZERO_ADDRESS, moduleGuard: ZERO_ADDRESS },
        freezerActive: true,
        freezerSafe: { threshold: 1, owners: FREEZER_SAFE_OWNERS, modules: [], guard: ZERO_ADDRESS, moduleGuard: ZERO_ADDRESS },
      };
      return compare(observed, recorded, "Tracks signer rotations, threshold edits, Safe modules/guards or external freezer changes.");
    },
  },
  {
    id: "peripheral-oft-controls",
    label: "Polygon, BSC and Arbitrum frxUSD LayerZero OFT proxy, owner Safe and Fraxtal peer bindings",
    async run(context) {
      const observed: Record<string, ScenarioCheckValue> = {};
      const recorded: Record<string, ScenarioCheckValue> = {};
      for (const spoke of PERIPHERAL_OFTS) {
        const { client, blockNumber } = requireScenarioChain(context, spoke.chainId);
        const [impl, proxyAdmin, oftOwner, peerFraxtal] = await Promise.all([
          slotAddress(context, spoke.chainId, spoke.oft, IMPL_SLOT),
          slotAddress(context, spoke.chainId, spoke.oft, ADMIN_SLOT),
          client.readContract({ address: spoke.oft, abi: ABI, functionName: "owner", blockNumber }),
          client.readContract({ address: spoke.oft, abi: ABI, functionName: "peers", args: [30255], blockNumber }),
        ]);
        const [implHash, proxyAdminOwner, safe] = await Promise.all([
          codeHash(context, spoke.chainId, impl),
          client.readContract({ address: proxyAdmin, abi: ABI, functionName: "owner", blockNumber }),
          readSafe(context, spoke.chainId, oftOwner.toLowerCase() as Address),
        ]);
        observed[spoke.name] = {
          impl,
          implHash,
          proxyAdmin,
          proxyAdminOwner: proxyAdminOwner.toLowerCase(),
          oftOwner: oftOwner.toLowerCase(),
          threshold: safe.threshold,
          ownerCount: safe.owners.length,
          modules: safe.modules.length,
          guard: safe.guard,
          fraxtalPeer: peerFraxtal.toLowerCase(),
        };
        recorded[spoke.name] = {
          impl: spoke.impl,
          implHash: spoke.implHash,
          proxyAdmin: spoke.proxyAdmin,
          proxyAdminOwner: spoke.ownerSafe,
          oftOwner: spoke.ownerSafe,
          threshold: spoke.threshold,
          ownerCount: spoke.ownerCount,
          modules: 0,
          guard: ZERO_ADDRESS,
          fraxtalPeer: spoke.fraxtalPeer,
        };
      }
      return compare(observed, recorded, "Tracks peripheral EVM OFT upgradeability, 3-of-6 chain-local Safe configuration and Fraxtal lockbox peering.");
    },
  },
  {
    id: "eth-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum native frxUSD supply" },
    label: "Ethereum frxUSD totalSupply",
    async run(context) {
      const core = await readEthereumCore(context);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Ethereum native frxUSD supply")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Ethereum supply figure is missing" };
      const observed = `${(Number(core.totalSupply / 10n ** 12n) / 1e12).toFixed(1)}M frxUSD`;
      return compare(observed, recorded, "Ethereum native frxUSD supply moves with custodian mints, redemptions and bridge flows.");
    },
  },
  {
    id: "timelock-delay",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Upgrade and minter-addition timelock delay" },
    label: "Ethereum Compound Timelock delay",
    async run(context) {
      const core = await readEthereumCore(context);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Upgrade and minter-addition timelock delay")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded timelock delay figure is missing" };
      const hours = core.timelockDelay / 3600;
      const observed = Number.isInteger(hours) ? `${hours} hours` : `${hours.toFixed(1)} hours`;
      return compare(observed, recorded);
    },
  },
  {
    id: "permissionless-custodian-cash",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Permissionless stablecoin custodian balance" },
    label: "Combined USDC, USDB and AUSD balances across Ethereum custodians",
    async run(context) {
      const balances = await readCustodianBalances(context);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Permissionless stablecoin custodian balance")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded permissionless custodian balance figure is missing" };
      const totalUsd = Number(balances.usdc + balances.usdb + balances.ausd) / 1e6;
      const observed = totalUsd >= 1_000_000 ? `$${(totalUsd / 1e6).toFixed(1)}M` : `$${totalUsd.toFixed(2)}`;
      return compare(observed, recorded, "On-chain USDC, USDB and AUSD balances in the three permissionless stablecoin custodian vaults.");
    },
  },
  {
    id: "rwa-custodian-reserves",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Allowlist-gated RWA custodian reserves" },
    label: "Combined USD value of BUIDL, WTGXX and USTB in Ethereum custodian contracts",
    async run(context) {
      const [core, balances] = await Promise.all([
        readEthereumCore(context),
        readCustodianBalances(context),
      ]);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Allowlist-gated RWA custodian reserves")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded RWA custodian reserves figure is missing" };
      const buidlUsd = Number(balances.buidl) / 1e6;
      const wtgxxUsd = Number(balances.wtgxx / 10n ** 12n) / 1e6;
      // USTB has 6 decimals; SuperstateOracle returns USD price with 6 decimals.
      const ustbUsd = (Number(balances.ustb) / 1e6) * (Number(core.ustbOraclePrice) / 1e6);
      const observed = `$${((buidlUsd + wtgxxUsd + ustbUsd) / 1e6).toFixed(1)}M`;
      return compare(observed, recorded, "Combined on-chain BUIDL ($1), WTGXX ($1) and USTB (SuperstateOracle NAV/S) held inside Ethereum custodian contracts.");
    },
  },
  {
    id: "bitgo-wtgxx-balance",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Off-contract WTGXX in BitGo Trust address" },
    label: "WTGXX balance held in Frax Inc BitGo Trust Ethereum address",
    async run(context) {
      const balances = await readCustodianBalances(context);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Off-contract WTGXX in BitGo Trust address")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded BitGo WTGXX figure is missing" };
      const observed = `${(Number(balances.bitgoWtgxx / 10n ** 12n) / 1e12).toFixed(1)}M WTGXX`;
      return compare(observed, recorded, "WTGXX held outside the on-chain redemption contract in Frax Inc's BitGo Trust Account address.");
    },
  },
  {
    id: "curve-exit-depth",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Curve crvUSD and USDT exit liquidity" },
    label: "Combined crvUSD and USDT balances in primary non-Frax Ethereum Curve pools",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Curve crvUSD and USDT exit liquidity")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Curve exit liquidity figure is missing" };
      const [crvCoin0, crvCoin1, usdtCoin0, usdtCoin1] = await Promise.all([
        client.readContract({ address: CURVE_CRVUSD_POOL, abi: ABI, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: CURVE_CRVUSD_POOL, abi: ABI, functionName: "coins", args: [1n], blockNumber }),
        client.readContract({ address: CURVE_USDT_POOL, abi: ABI, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: CURVE_USDT_POOL, abi: ABI, functionName: "coins", args: [1n], blockNumber }),
      ]);
      if (crvCoin0.toLowerCase() !== FRXUSD || crvCoin1.toLowerCase() !== CRVUSD) {
        throw new Error(`Curve frxUSD/crvUSD pool coins (${crvCoin0}, ${crvCoin1}) do not match expected frxUSD/crvUSD order`);
      }
      if (usdtCoin0.toLowerCase() !== FRXUSD || usdtCoin1.toLowerCase() !== USDT) {
        throw new Error(`Curve frxUSD/USDT pool coins (${usdtCoin0}, ${usdtCoin1}) do not match expected frxUSD/USDT order`);
      }
      const [crvUsdBal, usdtBal] = await Promise.all([
        client.readContract({ address: CURVE_CRVUSD_POOL, abi: ABI, functionName: "balances", args: [1n], blockNumber }),
        client.readContract({ address: CURVE_USDT_POOL, abi: ABI, functionName: "balances", args: [1n], blockNumber }),
      ]);
      const totalMillions = (Number(crvUsdBal / 10n ** 12n) + Number(usdtBal)) / 1e12;
      return compare(`${totalMillions.toFixed(1)}M`, recorded, "Pool balances move routinely; excludes internal Frax pairs (sfrxUSD/frxUSD and FRAX/frxUSD).");
    },
  },
  {
    id: "rwa-recover-erc20-blocked",
    kind: "observation",
    label: "Owner Safe recoverERC20 sweeps of WTGXX, BUIDL and USTB revert due to token allowlists",
    async run(context) {
      const core = await readEthereumCore(context);
      const [wtgxxSweep, buidlSweep, ustbSweep] = await Promise.all([
        simulateCall(context, 1, core.owner, CUSTODIANS.wtgxx.proxy, encodeFunctionData({ abi: ABI, functionName: "recoverERC20", args: [CUSTODIANS.wtgxx.asset, 1n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.buidl.proxy, encodeFunctionData({ abi: ABI, functionName: "recoverERC20", args: [CUSTODIANS.buidl.asset, 1n] })),
        simulateCall(context, 1, core.owner, CUSTODIANS.ustb.proxy, encodeFunctionData({ abi: ABI, functionName: "recoverERC20", args: [CUSTODIANS.ustb.asset, 1n] })),
      ]);
      return compare(
        { wtgxxSweep, buidlSweep, ustbSweep },
        { wtgxxSweep: "execution reverted", buidlSweep: "execution reverted", ustbSweep: "execution reverted" },
        "Confirms whether underlying RWA token allowlists still prevent the owner Safe from sweeping custodian reserves directly via recoverERC20.",
      );
    },
  },
  scenarioDocumentWatch(
    "frax-redemption-and-custodian-docs",
    "Frax frxUSD overview, FrxUSDCustodian contract docs, and FraxNet fiat on-ramp/off-ramp terms",
    [
      { sourceId: "docs-frxusd-overview", publisher: "Frax Finance" },
      { sourceId: "docs-frxusd-custodians", publisher: "Frax Finance" },
      { sourceId: "docs-fraxnet-fiat", publisher: "Frax Finance" },
    ],
    "Manual document review required. RPC reads cannot verify whether Frax Inc changed enshrined-custodian redemption disclaimers, Persona/Bridge.xyz/Plaid KYC requirements, ACH/wire settlement windows, or off-chain reserve custody policies.",
  ),
] satisfies readonly ScenarioCheck[];

export default checks;
