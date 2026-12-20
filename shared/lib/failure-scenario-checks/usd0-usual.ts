import {
  concat, encodeFunctionData, keccak256, pad, parseAbi, parseAbiItem, toHex,
  type Address, type Hex,
} from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch } from "./context";

// Evidence pins (2026-12-07 finalized blocks):
// Ethereum: 26,575,648 (0x3ca99131f3f58cea1b28d47830257f3b9b6215152594963c89162d901e3f5045, 2026-12-07T03:28:23Z)
// Arbitrum: 530,980,422 (0xd421f618b975aa8ed312ded84cd1d593bfbf70dbbf78b9596375a51b9e1227b9, 2026-12-07T03:27:45Z)
// BNB Chain: 137,884,746 (0xef2d16567ce37b397a33bf8474b3238f0f8fda82d03387bdfa2dc5ca839b3016, 2026-12-07T03:42:25Z)
const ETH_PIN_BLOCK = 26575648n;

const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;
const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" as Hex;
const SENTINEL = "0x0000000000000000000000000000000000000001" as Address;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const PROBE_ACCOUNT = "0x00000000000000000000000000000000000a77ac" as Address;

const SAFE_MODULE_HEAD_SLOT = keccak256(concat([pad(SENTINEL, { size: 32 }), pad("0x1", { size: 32 })]));

// Core Ethereum contracts
const USD0 = "0x73a15fed60bf67631dc6cd7bc5b6e8da8190acf5" as Address;
const DAO_COLLATERAL = "0xde6e1f680c4816446c8d515989e2358636a38b04" as Address;
const REGISTRY_ACCESS = "0x0d374775e962c3608b8f0a4b8b10567df739bb56" as Address;
const REGISTRY_CONTRACT = "0x0594cb5ca47efe1ff25c7b8b43e221683b4db34c" as Address;
const TOKEN_MAPPING = "0x43882c864a406d55411b8c166bca604709fdf624" as Address;
const ORACLE = "0xb97e163ce6a8296f36112b042891cfe1e23c35bf" as Address;
const BUSD0 = "0x35d8949372d46b7a3d5a56006ae77b215fc69bc0" as Address;
const RT_BUSD0 = "0x82dca22b48b14de38ccf83b03330120c4b8acfe9" as Address;

// Core Ethereum Safes
const PROXY_ADMIN_SAFE = "0xaada24358620d4638a2ee8788244c6f4b197ca16" as Address;
const REGISTRY_ADMIN_SAFE = "0x6e9d65ec80d69b1f508560bc7aea5003db1f7fb7" as Address;
const TREASURY_SAFE = "0xdd82875f0840aad58a455a70b88eed9f59cec7c7" as Address;

// Operational Ethereum role holders
const MINT_SAFE_6_11 = "0x81ad394c0fa87e99ca46e1aca093bee020f203f4" as Address;
const REV_DIST_MODULE = "0x6ec631c19372d5a9345ec4aeed93ba9eb0a45f77" as Address;
const PAUSER_EOA = "0x08273169fdf5ae41cd40d41257106381e44a5cbd" as Address;
const PAUSER_SAFE_2_6 = "0xde4151ff6a449fb2e857140c8fc0a737869a88a5" as Address;
const BLACKLIST_SAFE_5_8 = "0xd327773e970c1561db68cbdcd8055200f39904f0" as Address;
const BLACKLIST_SAFE_3_9 = "0xfbae315cfb0a6c770a397bd6e597d245ba858648" as Address;

// Registered collateral tokens
const USYC = "0x136471a34f6ef19fe571effc1ca711fdb8e49f2b" as Address;
const USUAL_M = "0x4cbc25559dbbd1272ec5b64c7b5f48a2405e6470" as Address;
const EUSD0_4 = "0xd001f0a15d272542687b2677ba627f48a4333b5d" as Address;
const USTBL = "0xe4880249745eac5f1ed9d8f7df844792d560e750" as Address;
const U0R = "0xfe7c47895edb12a990b311df33b90cfea1d44c24" as Address;

// Ethereum DEX pools and bridges
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as Address;
const CURVE_USD0_USDC = "0x14100f81e33c33ecc7cdac70181fb45b6e78569f" as Address;
const UNIV3_USD0_USDC = "0x4e665157291dbcb25152ebb01061e4012f58add2" as Address;
const L1_OFT_ADAPTER = "0xe14c486b93c3b62f76f88cf8fe4b36fb672f3b26" as Address;
const CCIP_TOKEN_POOL = "0xc3d39b77032114c8884276dae0f02cdf75162782" as Address;

// Peripheral Arbitrum & BNB Chain contracts
const ARB_USD0 = "0x35f1c5cb7fb977e669fd244c567da99d8a3a6850" as Address;
const ARB_REGISTRY_ACCESS = "0x168ba269fc6cde6115f3b03c94f55831165d374f" as Address;
const ARB_ADMIN_SAFE = "0x192482bdb33b670ac7da705cef9e98c93abeec9a" as Address;
const ARB_USD0_IMPL_AT_PIN = "0x7497537f62efd47acfff3d0942127650da40c167";

const BSC_USD0 = "0x758a3e0b1f842c9306b783f8a4078c6c8c03a270" as Address;
const BSC_REGISTRY_ACCESS = "0x2ef13d2626bb115a46ebd72475c0be7f56cdf013" as Address;
const BSC_ADMIN_SAFE = "0x121342fe426cca0c4dfa3554befdf6c14ef42ebb" as Address;
const BSC_USD0_IMPL_AT_PIN = "0xfc8d2e90efa3865e6e27c01cc133f5a4075a9c9d";

// RegistryAccess role hashes
const DEFAULT_ADMIN_ROLE = "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex;
const USD0_MINT_ROLE = keccak256(toHex("USD0_MINT"));
const USD0_BURN_ROLE = keccak256(toHex("USD0_BURN"));
const BLACKLIST_ROLE = keccak256(toHex("BLACKLIST_ROLE"));
const PAUSING_CONTRACTS_ROLE = keccak256(toHex("PAUSING_CONTRACTS_ROLE"));
const CONTRACT_ORACLE_KEY = keccak256(toHex("CONTRACT_ORACLE"));

// Pinned Safe owner rosters at Ethereum block 26,575,648 (sorted lowercase)
const PROXY_ADMIN_OWNERS_AT_PIN = [
  "0x118d6dcf55a0dfbc3d1052fbd41a483f8a6a68b3",
  "0x1f7f8786d8699cc4d722aeaed5797a6d8a6815d5",
  "0x23f3967415290fbf7ec6768f562128cdbd351bee",
  "0x3b9eaf01facee23846cea722a92e853bee064d69",
  "0x533c0b7959eb6f042e19ca40700a7af22f69e2d8",
  "0x6bc737ad5213ea26a3a1bb73431598af2167cdbd",
  "0x8d08338c592cf18c586c43d6b567cb938614f6b8",
  "0x91c5da0cefc781545b6b9ad0438d1a944b6ddc52",
  "0xd09c7955c38b9acdc293e006bd5d0c059a57699a",
  "0xd0f657d3cebb51ceea20dfb3af6213fa1cecd5a7",
  "0xda1a7e2d400f09292f22d02343e9bf8445eaa71c",
  "0xdf758f044e3761ad52e1b96e1a468f03f565334b",
  "0xeb6927e3599d1ee873b348efc99e81b36179cdaf",
  "0xebc9b8f11da82cc17ffec763de7eb1daa735bb3c",
  "0xfe45baf0f18c207152a807c1b05926583cfe2e4b",
];

const REGISTRY_ADMIN_OWNERS_AT_PIN = [
  "0x118d6dcf55a0dfbc3d1052fbd41a483f8a6a68b3",
  "0x1f7f8786d8699cc4d722aeaed5797a6d8a6815d5",
  "0x23f3967415290fbf7ec6768f562128cdbd351bee",
  "0x2881eddf8635e6dde17d971ff05f934b67aa9ad1",
  "0x3b9eaf01facee23846cea722a92e853bee064d69",
  "0x533c0b7959eb6f042e19ca40700a7af22f69e2d8",
  "0x6bc737ad5213ea26a3a1bb73431598af2167cdbd",
  "0x72e581d9ac8e98e7732d6e656636db0c61702fc0",
  "0x75a10a47f4fbd2e1255c35be123e30b38abc2798",
  "0x8d08338c592cf18c586c43d6b567cb938614f6b8",
  "0x91c5da0cefc781545b6b9ad0438d1a944b6ddc52",
  "0xd0f657d3cebb51ceea20dfb3af6213fa1cecd5a7",
  "0xda1a7e2d400f09292f22d02343e9bf8445eaa71c",
  "0xebc9b8f11da82cc17ffec763de7eb1daa735bb3c",
  "0xfe45baf0f18c207152a807c1b05926583cfe2e4b",
];

const TREASURY_OWNERS_AT_PIN = [
  "0x0bb03bdf016c9f99aae32fb2da303e79a9e6fec7",
  "0x118d6dcf55a0dfbc3d1052fbd41a483f8a6a68b3",
  "0x1f7f8786d8699cc4d722aeaed5797a6d8a6815d5",
  "0x2881eddf8635e6dde17d971ff05f934b67aa9ad1",
  "0x3b9eaf01facee23846cea722a92e853bee064d69",
  "0x533c0b7959eb6f042e19ca40700a7af22f69e2d8",
  "0x6bc737ad5213ea26a3a1bb73431598af2167cdbd",
  "0x72e581d9ac8e98e7732d6e656636db0c61702fc0",
  "0x8d08338c592cf18c586c43d6b567cb938614f6b8",
  "0x91c5da0cefc781545b6b9ad0438d1a944b6ddc52",
  "0xd09c7955c38b9acdc293e006bd5d0c059a57699a",
  "0xd0f657d3cebb51ceea20dfb3af6213fa1cecd5a7",
  "0xda1a7e2d400f09292f22d02343e9bf8445eaa71c",
  "0xebc9b8f11da82cc17ffec763de7eb1daa735bb3c",
  "0xfe45baf0f18c207152a807c1b05926583cfe2e4b",
];

// Pinned Ethereum proxies, ProxyAdmins, implementations and runtime bytecode hashes
const PINNED_PROXIES = [
  {
    name: "USD0",
    proxy: USD0,
    admin: "0xc15091d3478296fd522b2807a9541578910dcc41",
    owner: PROXY_ADMIN_SAFE,
    impl: "0xae12f6f805842e6dafe71a6d2b41b28ba5fc821e",
    codeHash: "0x162399d6e7dd3a8b13b0ee29f40351d4249cc8c1015202cc48e73d168c692c87",
  },
  {
    name: "DaoCollateral",
    proxy: DAO_COLLATERAL,
    admin: "0xc6b60cbcec7d9f98fdcdef6b9a611a955d7fefd4",
    owner: PROXY_ADMIN_SAFE,
    impl: "0x0eec861d49f15f585d6bb4301fc4f89bce22af4e",
    codeHash: "0xf77170f594584e6d833056834a7a06c2aedfb129da9ae97b143a569d1b1de48a",
  },
  {
    name: "RegistryAccess",
    proxy: REGISTRY_ACCESS,
    admin: "0x77c5d652423dab9b271c47d3d69bf56819327af7",
    owner: PROXY_ADMIN_SAFE,
    impl: "0x7d355d14b8de1210ac69ebe3aebcc5e002cdf63b",
    codeHash: "0xa322412a394a2e1990405719d3441ba061f2e2d7d25835bdaeb27b5631cbcdca",
  },
  {
    name: "RegistryContract",
    proxy: REGISTRY_CONTRACT,
    admin: "0x5032c19821020f47abc8a75633d536e98cdfb5ec",
    owner: PROXY_ADMIN_SAFE,
    impl: "0x81221180b4b2fc01975817d4b7e1f4adadcf8388",
    codeHash: "0x0b177b02589c45ef0715974e118310f6dd46a7a9f8cf1644582deafc78170db4",
  },
  {
    name: "TokenMapping",
    proxy: TOKEN_MAPPING,
    admin: "0xe78aab16a75641f629c69acbee0e58ac18e21340",
    owner: PROXY_ADMIN_SAFE,
    impl: "0x334b18e5e81657efa2057f80e19b8e81f0e5783c",
    codeHash: "0xde24d95ce61c86c530261cb2310b4b04bb6ea6e86f2eda0a365865856a731df2",
  },
  {
    name: "ClassicalOracle",
    proxy: ORACLE,
    admin: "0xa28d5e20a56b1d5d15adf61e8d3025068eab33e3",
    owner: PROXY_ADMIN_SAFE,
    impl: "0xdec568b8b19ba18af4f48863ef096a383c0ed8fd",
    codeHash: "0x3ff3fc8f97efb6350a9c712b119c949b04820cd004827251422cbdb666240b36",
  },
  {
    name: "bUSD0",
    proxy: BUSD0,
    admin: "0x65a7042460932a8e7b6aa9c765c2bae5f4535c22",
    owner: PROXY_ADMIN_SAFE,
    impl: "0x9f2bd21bf8012fce0d5845537c1deff3a89bc85b",
    codeHash: "0x20b5e206b474539c6e2e8deaa20df10a0892c89249bb8a8240a3730f18477c95",
  },
  {
    name: "UsualM",
    proxy: USUAL_M,
    admin: "0xb2333b1b224a0211d6b92daeb356c2c0f04e4d1a",
    owner: REGISTRY_ADMIN_SAFE,
    impl: "0xcdee8792f28e5c0713dc12c2bab8905ce24d44c1",
    codeHash: "0x83d50889a0e1ebca4011d92d8081f5f6115bd974c9ded9c8e50d850d7b688ecc",
  },
] as const;

const abi = parseAbi([
  "function owner() view returns (address)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function defaultAdmin() view returns (address)",
  "function defaultAdminDelay() view returns (uint48)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function setContract(bytes32 name, address contractAddress)",
  "function upgradeAndCall(address proxy, address implementation, bytes data)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
  "function pause()",
  "function paused() view returns (bool)",
  "function blacklist(address account)",
  "function redeemFee() view returns (uint256)",
  "function isCBROn() view returns (bool)",
  "function isRedeemPaused() view returns (bool)",
  "function pauseRedeem()",
  "function getAllUsd0Rwa() view returns (address[])",
  "function getPrice(address token) view returns (uint256)",
  "function getEndTime() view returns (uint256)",
  "function getFloorPrice() view returns (uint256)",
  "function emergencyWithdraw(address safeAccount)",
  "function unwrap(address recipient, uint256 amount) returns (uint256)",
  "function coins(uint256 i) view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function balances(uint256 i) view returns (uint256)",
]);

const roleEvents = [
  parseAbiItem("event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"),
  parseAbiItem("event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)"),
];

class ScenarioReadUnavailableError extends Error {
  override name = "ScenarioReadUnavailableError";
}

function verdict(
  holds: boolean,
  observed: ScenarioCheckValue,
  recorded: ScenarioCheckValue,
  reason?: string,
) {
  return holds
    ? { verdict: "holds" as const, observed, recorded, reason }
    : { verdict: "changed" as const, observed, recorded, reason };
}

function storageWord(raw: Hex | undefined, address: Address, slot: Hex): Hex {
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new ScenarioReadUnavailableError(`Storage word unavailable at ${address} slot ${slot}: expected 32-byte hex`);
  }
  return raw;
}

function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; message?: string; cause?: unknown };
    if (
      entry.name === "ExecutionRevertedError"
      || entry.code === 3
      || /execution reverted/i.test(entry.details ?? "")
      || /execution reverted/i.test(entry.message ?? "")
    ) {
      return true;
    }
    current = entry.cause;
  }
  return false;
}

async function storedAddress(
  context: ScenarioCheckContext, chainId: number, address: Address, slot: Hex,
): Promise<Address> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `usd0:${chainId}:${blockNumber}:slot:${address}:${slot}`, async () => {
    const raw = storageWord(await client.getStorageAt({ address, slot, blockNumber }), address, slot);
    return `0x${raw.slice(-40).toLowerCase()}` as Address;
  });
}

async function codeHash(context: ScenarioCheckContext, chainId: number, address: Address): Promise<Hex> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `usd0:${chainId}:${blockNumber}:codehash:${address}`, async () => {
    const code = await client.getBytecode({ address, blockNumber });
    if (!code || code === "0x" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new ScenarioReadUnavailableError(`Runtime bytecode unavailable at ${address} on chain ${chainId}`);
    }
    return keccak256(code);
  });
}

async function codeBytes(context: ScenarioCheckContext, chainId: number, address: Address): Promise<number> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `usd0:${chainId}:${blockNumber}:codebytes:${address}`, async () => {
    // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
    const code = await client.getBytecode({ address, blockNumber });
    if (code === undefined || code === "0x") return 0;
    if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new ScenarioReadUnavailableError(`Malformed or missing bytecode at ${address} on chain ${chainId}`);
    }
    return (code.length - 2) / 2;
  });
}

async function simulate(
  context: ScenarioCheckContext, chainId: number, account: Address, to: Address, data: Hex,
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

async function safeState(context: ScenarioCheckContext, chainId: number, address: Address) {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `usd0:${chainId}:${blockNumber}:safe:${address}`, async () => {
    const [threshold, owners, guard, moduleHeadRaw] = await Promise.all([
      client.readContract({ address, abi, functionName: "getThreshold", blockNumber }),
      client.readContract({ address, abi, functionName: "getOwners", blockNumber }),
      storedAddress(context, chainId, address, SAFE_GUARD_SLOT),
      client.getStorageAt({ address, slot: SAFE_MODULE_HEAD_SLOT, blockNumber }),
    ]);
    const moduleHead = BigInt(storageWord(moduleHeadRaw, address, SAFE_MODULE_HEAD_SLOT));
    return {
      threshold: Number(threshold),
      owners: owners.map((owner) => owner.toLowerCase()).sort(),
      guard,
      moduleHead: moduleHead === 0n || moduleHead === BigInt(SENTINEL) ? "none" : "present",
    };
  });
}

async function ethUsd0Supply(context: ScenarioCheckContext) {
  const { client, blockNumber } = requireScenarioChain(context, 1);
  return memoizeRead(context, `usd0:1:${blockNumber}:totalSupply`, () =>
    client.readContract({ address: USD0, abi, functionName: "totalSupply", blockNumber }));
}

async function collateralBook(context: ScenarioCheckContext) {
  const { client, blockNumber } = requireScenarioChain(context, 1);
  return memoizeRead(context, `usd0:1:${blockNumber}:collateral-book`, async () => {
    const tokens = await client.readContract({
      address: TOKEN_MAPPING, abi, functionName: "getAllUsd0Rwa", blockNumber,
    });
    const rows = await Promise.all(tokens.map(async (token) => {
      const address = token.toLowerCase() as Address;
      const [decimals, balance, price, allowance] = await Promise.all([
        client.readContract({ address, abi, functionName: "decimals", blockNumber }),
        client.readContract({ address, abi, functionName: "balanceOf", args: [TREASURY_SAFE], blockNumber }),
        client.readContract({ address: ORACLE, abi, functionName: "getPrice", args: [address], blockNumber }),
        client.readContract({ address, abi, functionName: "allowance", args: [TREASURY_SAFE, DAO_COLLATERAL], blockNumber }),
      ]);
      const valueWad = (balance * price) / 10n ** BigInt(decimals);
      const redeemableUnits = allowance < balance ? allowance : balance;
      const redeemableWad = (redeemableUnits * price) / 10n ** BigInt(decimals);
      return { address, decimals, balance, price, allowance, valueWad, redeemableWad };
    }));
    const totalBookWad = rows.reduce((sum, row) => sum + row.valueWad, 0n);
    const selfRefWad = rows
      .filter((row) => row.address === U0R || row.address === EUSD0_4)
      .reduce((sum, row) => sum + row.valueWad, 0n);
    const externalWad = totalBookWad - selfRefWad;
    return { rows, totalBookWad, selfRefWad, externalWad };
  });
}

function pct(numerator: bigint, denominator: bigint, digits: number): number {
  const scale = 10n ** BigInt(digits);
  const rounded = (numerator * 100n * scale + denominator / 2n) / denominator;
  return Number(rounded) / Number(scale);
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "shared-quorum-overlap",
    label: "Shared signers across the three 8-of-15 Usual Safes exceed quorum with zero guard and immediate execution",
    async run(context) {
      const [paSafe, raSafe, trSafe] = await Promise.all([
        safeState(context, 1, PROXY_ADMIN_SAFE),
        safeState(context, 1, REGISTRY_ADMIN_SAFE),
        safeState(context, 1, TREASURY_SAFE),
      ]);
      const raSet = new Set(raSafe.owners);
      const trSet = new Set(trSafe.owners);
      const sharedAllThree = paSafe.owners.filter((owner) => raSet.has(owner) && trSet.has(owner));
      const maxThreshold = Math.max(paSafe.threshold, raSafe.threshold, trSafe.threshold);
      const allUnguarded = paSafe.guard === ZERO_ADDRESS && raSafe.guard === ZERO_ADDRESS && trSafe.guard === ZERO_ADDRESS;

      const usd0ProxyAdmin = await storedAddress(context, 1, USD0, EIP1967_ADMIN_SLOT);
      const usd0Impl = await storedAddress(context, 1, USD0, EIP1967_IMPL_SLOT);

      const [upgradeSim, grantMintSim, swapOracleSim, emergencyWithdrawSim] = await Promise.all([
        simulate(
          context, 1, PROXY_ADMIN_SAFE, usd0ProxyAdmin,
          encodeFunctionData({ abi, functionName: "upgradeAndCall", args: [USD0, usd0Impl, "0x"] }),
        ),
        simulate(
          context, 1, REGISTRY_ADMIN_SAFE, REGISTRY_ACCESS,
          encodeFunctionData({ abi, functionName: "grantRole", args: [USD0_MINT_ROLE, PROBE_ACCOUNT] }),
        ),
        simulate(
          context, 1, REGISTRY_ADMIN_SAFE, REGISTRY_CONTRACT,
          encodeFunctionData({ abi, functionName: "setContract", args: [CONTRACT_ORACLE_KEY, PROBE_ACCOUNT] }),
        ),
        simulate(
          context, 1, REGISTRY_ADMIN_SAFE, BUSD0,
          encodeFunctionData({ abi, functionName: "emergencyWithdraw", args: [PROBE_ACCOUNT] }),
        ),
      ]);

      const holds = sharedAllThree.length >= maxThreshold
        && allUnguarded
        && upgradeSim === "call succeeded"
        && grantMintSim === "call succeeded"
        && swapOracleSim === "call succeeded"
        && emergencyWithdrawSim === "call succeeded";

      return verdict(
        holds,
        {
          sharedOwnersAcrossAllThree: sharedAllThree.length,
          maxThreshold,
          allGuardsZero: allUnguarded,
          upgradeSimulation: upgradeSim,
          grantMintSimulation: grantMintSim,
          swapOracleSimulation: swapOracleSim,
          busd0EmergencyWithdrawSimulation: emergencyWithdrawSim,
        },
        {
          sharedOwnersAcrossAllThree: 11,
          maxThreshold: 8,
          allGuardsZero: true,
          upgradeSimulation: "call succeeded",
          grantMintSimulation: "call succeeded",
          swapOracleSimulation: "call succeeded",
          busd0EmergencyWithdrawSimulation: "call succeeded",
        },
        "As long as shared signers across the three unguarded Safes meet quorum and zero-delay upgrade, role-grant, oracle-swap and emergencyWithdraw calls succeed, one 8-signer set controls the entire USD0 stack.",
      );
    },
  },
  {
    id: "self-referential-reserve-dominance",
    label: "Self-referential bUSD0 lending dominates the Treasury book while direct external redemptions stay gated",
    async run(context) {
      const [book, supply] = await Promise.all([collateralBook(context), ethUsd0Supply(context)]);
      if (book.totalBookWad <= 0n || supply <= 0n) {
        return { verdict: "unavailable", reason: "Collateral book or USD0 supply read returned zero" };
      }
      const selfRefSharePct = pct(book.selfRefWad, book.totalBookWad, 2);
      const externalSharePct = pct(book.externalWad, book.totalBookWad, 2);

      const [usycTransferSim, ustblTransferSim, usualMUnwrapSim] = await Promise.all([
        simulate(
          context, 1, TREASURY_SAFE, USYC,
          encodeFunctionData({ abi, functionName: "transfer", args: [PROBE_ACCOUNT, 1000n] }),
        ),
        simulate(
          context, 1, TREASURY_SAFE, USTBL,
          encodeFunctionData({ abi, functionName: "transfer", args: [PROBE_ACCOUNT, 1000n] }),
        ),
        simulate(
          context, 1, PROBE_ACCOUNT, USUAL_M,
          encodeFunctionData({ abi, functionName: "unwrap", args: [PROBE_ACCOUNT, 1000n] }),
        ),
      ]);

      const gated = new Set<Address>([U0R, EUSD0_4, USYC, USTBL, USUAL_M]);
      const unrestrictedApprovedWad = book.rows
        .filter((row) => !gated.has(row.address))
        .reduce((sum, row) => sum + row.redeemableWad, 0n);
      const unrestrictedApprovedSharePct = pct(unrestrictedApprovedWad, supply, 2);

      const holds = selfRefSharePct >= 50
        && usycTransferSim === "execution reverted"
        && ustblTransferSim === "execution reverted"
        && usualMUnwrapSim === "execution reverted"
        && unrestrictedApprovedSharePct < 50;

      return verdict(
        holds,
        {
          selfRefSharePct,
          externalSharePct,
          usycUnlistedTransfer: usycTransferSim,
          ustblUnlistedTransfer: ustblTransferSim,
          usualMUnlistedUnwrap: usualMUnwrapSim,
          unrestrictedApprovedShareOfSupplyPct: unrestrictedApprovedSharePct,
        },
        {
          selfRefSharePct: 85.61,
          externalSharePct: 14.39,
          usycUnlistedTransfer: "execution reverted",
          ustblUnlistedTransfer: "execution reverted",
          usualMUnlistedUnwrap: "execution reverted",
          unrestrictedApprovedShareOfSupplyPct: 0,
        },
        "Tests that U0R and eUSD0-4 remain at least half of the Treasury collateral book and that USYC, USTBL and UsualM remain transfer-gated or unwrap-gated for non-whitelisted holders.",
      );
    },
  },
  {
    id: "busd0-maturity-and-exit-gate",
    label: "Majority of Ethereum USD0 remains locked in bUSD0 before maturity with thin rt-bUSD0 and below-par floor exit",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const [supply, lockedUsd0, busd0Supply, rtSupply, endTime, floorPrice, block] = await Promise.all([
        ethUsd0Supply(context),
        client.readContract({ address: USD0, abi, functionName: "balanceOf", args: [BUSD0], blockNumber }),
        client.readContract({ address: BUSD0, abi, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: RT_BUSD0, abi, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: BUSD0, abi, functionName: "getEndTime", blockNumber }),
        client.readContract({ address: BUSD0, abi, functionName: "getFloorPrice", blockNumber }),
        client.getBlock({ blockNumber }),
      ]);
      if (supply <= 0n || busd0Supply <= 0n) {
        return { verdict: "unavailable", reason: "USD0 or bUSD0 supply read returned zero" };
      }
      const lockedSharePct = pct(lockedUsd0, supply, 2);
      const rtCoveragePct = pct(rtSupply, busd0Supply, 3);
      const floorPriceNum = Number(floorPrice) / 1e18;
      const beforeMaturity = endTime > block.timestamp;

      const holds = lockedSharePct >= 50 && beforeMaturity && rtCoveragePct < 50 && floorPrice < 10n ** 18n;
      return verdict(
        holds,
        {
          lockedSharePct,
          beforeMaturity,
          endTime: Number(endTime),
          rtCoveragePct,
          floorPrice: floorPriceNum,
        },
        {
          lockedSharePct: 90.11,
          beforeMaturity: true,
          endTime: 1844335800,
          rtCoveragePct: 0.163,
          floorPrice: 0.92,
        },
        "Tests that over half of Ethereum USD0 stays locked inside bUSD0 prior to maturity, with limited rt-bUSD0 early-exit supply and a below-par governance floor.",
      );
    },
  },
  {
    id: "core-proxy-and-code-pins",
    label: "Core Ethereum proxy implementations, runtime bytecode hashes, ProxyAdmins and owners",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const observedEntries: Record<string, ScenarioCheckValue> = {};
      const recordedEntries: Record<string, ScenarioCheckValue> = {};
      let allMatch = true;
      for (const item of PINNED_PROXIES) {
        const [impl, admin] = await Promise.all([
          storedAddress(context, 1, item.proxy, EIP1967_IMPL_SLOT),
          storedAddress(context, 1, item.proxy, EIP1967_ADMIN_SLOT),
        ]);
        const [implCodeHash, owner] = await Promise.all([
          codeHash(context, 1, impl),
          client.readContract({ address: admin, abi, functionName: "owner", blockNumber }),
        ]);
        const obs = { impl, admin, owner: owner.toLowerCase(), codeHash: implCodeHash };
        const rec = { impl: item.impl, admin: item.admin, owner: item.owner, codeHash: item.codeHash };
        observedEntries[item.name] = obs;
        recordedEntries[item.name] = rec;
        if (
          obs.impl !== rec.impl || obs.admin !== rec.admin
          || obs.owner !== rec.owner || obs.codeHash !== rec.codeHash
        ) {
          allMatch = false;
        }
      }
      return verdict(allMatch, observedEntries, recordedEntries,
        "Any implementation, bytecode hash, ProxyAdmin or owner change requires fresh source review and re-pinning.");
    },
  },
  {
    id: "safe-and-role-roster-drift",
    label: "Three 8-of-15 Safe rosters and Ethereum RegistryAccess core role holders",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      if (blockNumber < ETH_PIN_BLOCK) {
        throw new ScenarioReadUnavailableError(`Block ${blockNumber} precedes Ethereum pin ${ETH_PIN_BLOCK}`);
      }
      const [paSafe, raSafe, trSafe, defaultAdmin, defaultAdminDelay] = await Promise.all([
        safeState(context, 1, PROXY_ADMIN_SAFE),
        safeState(context, 1, REGISTRY_ADMIN_SAFE),
        safeState(context, 1, TREASURY_SAFE),
        client.readContract({ address: REGISTRY_ACCESS, abi, functionName: "defaultAdmin", blockNumber }),
        client.readContract({ address: REGISTRY_ACCESS, abi, functionName: "defaultAdminDelay", blockNumber }),
      ]);

      const expectedRoles: { name: string; role: Hex; holders: Address[] }[] = [
        { name: "DEFAULT_ADMIN_ROLE", role: DEFAULT_ADMIN_ROLE, holders: [REGISTRY_ADMIN_SAFE] },
        { name: "USD0_MINT", role: USD0_MINT_ROLE, holders: [DAO_COLLATERAL, MINT_SAFE_6_11, REV_DIST_MODULE] },
        { name: "USD0_BURN", role: USD0_BURN_ROLE, holders: [DAO_COLLATERAL] },
        { name: "BLACKLIST_ROLE", role: BLACKLIST_ROLE, holders: [BLACKLIST_SAFE_5_8, BLACKLIST_SAFE_3_9] },
        { name: "PAUSING_CONTRACTS_ROLE", role: PAUSING_CONTRACTS_ROLE, holders: [REGISTRY_ADMIN_SAFE, PAUSER_EOA, PAUSER_SAFE_2_6] },
      ];

      const roleChecks: Record<string, boolean> = {};
      for (const entry of expectedRoles) {
        const results = await Promise.all(entry.holders.map((account) =>
          client.readContract({
            address: REGISTRY_ACCESS, abi, functionName: "hasRole", args: [entry.role, account], blockNumber,
          })));
        roleChecks[entry.name] = results.every(Boolean);
      }

      const watchedRoles = new Set<string>(expectedRoles.map((entry) => entry.role.toLowerCase()));
      let postPinRoleEvents = 0;
      for (let fromBlock = ETH_PIN_BLOCK + 1n; fromBlock <= blockNumber; fromBlock += 10_000n) {
        const toBlock = fromBlock + 9_999n < blockNumber ? fromBlock + 9_999n : blockNumber;
        const logs = await client.getLogs({
          address: REGISTRY_ACCESS, events: roleEvents, fromBlock, toBlock, strict: true,
        });
        const sortedLogs = [...logs].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
        for (const log of sortedLogs) {
          if (log.removed) throw new ScenarioReadUnavailableError(`Removed role log observed at block ${log.blockNumber}`);
          if (watchedRoles.has((log.args.role ?? "").toLowerCase())) postPinRoleEvents++;
        }
      }

      const observed = {
        proxyAdminSafe: paSafe,
        registryAdminSafe: raSafe,
        treasurySafe: trSafe,
        defaultAdmin: defaultAdmin.toLowerCase(),
        defaultAdminDelay: Number(defaultAdminDelay),
        roleChecks,
        postPinRoleEvents,
      };
      const recorded = {
        proxyAdminSafe: { threshold: 8, owners: PROXY_ADMIN_OWNERS_AT_PIN, guard: ZERO_ADDRESS, moduleHead: "none" },
        registryAdminSafe: { threshold: 8, owners: REGISTRY_ADMIN_OWNERS_AT_PIN, guard: ZERO_ADDRESS, moduleHead: "none" },
        treasurySafe: { threshold: 8, owners: TREASURY_OWNERS_AT_PIN, guard: ZERO_ADDRESS, moduleHead: "none" },
        defaultAdmin: REGISTRY_ADMIN_SAFE,
        defaultAdminDelay: 1,
        roleChecks: {
          DEFAULT_ADMIN_ROLE: true,
          USD0_MINT: true,
          USD0_BURN: true,
          BLACKLIST_ROLE: true,
          PAUSING_CONTRACTS_ROLE: true,
        },
        postPinRoleEvents: 0,
      };

      const holds = JSON.stringify(observed) === JSON.stringify(recorded);
      return verdict(holds, observed, recorded,
        "Signer rotation, Safe guard/module edits or RegistryAccess role changes require fresh review and re-pinning.");
    },
  },
  {
    id: "peripheral-chain-controls",
    label: "Arbitrum and BNB Chain USD0 implementations and chain-local RegistryAccess admin Safes",
    async run(context) {
      const arb = requireScenarioChain(context, 42161);
      const bsc = requireScenarioChain(context, 56);
      const [arbImpl, arbAdmin, arbSafe, bscImpl, bscAdmin, bscSafe] = await Promise.all([
        storedAddress(context, 42161, ARB_USD0, EIP1967_IMPL_SLOT),
        arb.client.readContract({
          address: ARB_REGISTRY_ACCESS, abi, functionName: "defaultAdmin", blockNumber: arb.blockNumber,
        }),
        safeState(context, 42161, ARB_ADMIN_SAFE),
        storedAddress(context, 56, BSC_USD0, EIP1967_IMPL_SLOT),
        bsc.client.readContract({
          address: BSC_REGISTRY_ACCESS, abi, functionName: "defaultAdmin", blockNumber: bsc.blockNumber,
        }),
        safeState(context, 56, BSC_ADMIN_SAFE),
      ]);
      const observed = {
        arbitrum: {
          impl: arbImpl,
          defaultAdmin: arbAdmin.toLowerCase(),
          threshold: arbSafe.threshold,
          ownerCount: arbSafe.owners.length,
          guard: arbSafe.guard,
          moduleHead: arbSafe.moduleHead,
        },
        bsc: {
          impl: bscImpl,
          defaultAdmin: bscAdmin.toLowerCase(),
          threshold: bscSafe.threshold,
          ownerCount: bscSafe.owners.length,
          guard: bscSafe.guard,
          moduleHead: bscSafe.moduleHead,
        },
      };
      const recorded = {
        arbitrum: {
          impl: ARB_USD0_IMPL_AT_PIN,
          defaultAdmin: ARB_ADMIN_SAFE,
          threshold: 5,
          ownerCount: 9,
          guard: ZERO_ADDRESS,
          moduleHead: "none",
        },
        bsc: {
          impl: BSC_USD0_IMPL_AT_PIN,
          defaultAdmin: BSC_ADMIN_SAFE,
          threshold: 4,
          ownerCount: 9,
          guard: ZERO_ADDRESS,
          moduleHead: "none",
        },
      };
      return verdict(JSON.stringify(observed) === JSON.stringify(recorded), observed, recorded,
        "Peripheral chain upgrades or admin-Safe changes require re-pinning.");
    },
  },
  {
    id: "eth-usd0-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum native USD0 supply" },
    label: "Ethereum USD0 totalSupply",
    async run(context) {
      const recorded = context.record.keyFigures.find((entry) => entry.label === "Ethereum native USD0 supply")?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded Ethereum USD0 supply figure is missing" };
      const supply = await ethUsd0Supply(context);
      const observed = `${(Number(supply / 10n ** 16n) / 1e8).toFixed(2)}M USD0`;
      return verdict(observed === recorded, { value: observed, rawWei: supply.toString() }, { value: recorded });
    },
  },
  {
    id: "self-referential-share",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Self-referential bUSD0 lending share of Treasury book" },
    label: "U0R plus Euler eUSD0-4 share of Treasury collateral book",
    async run(context) {
      const recorded = context.record.keyFigures.find(
        (entry) => entry.label === "Self-referential bUSD0 lending share of Treasury book",
      )?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded self-referential share figure is missing" };
      const book = await collateralBook(context);
      if (book.totalBookWad <= 0n) return { verdict: "unavailable", reason: "Collateral book total returned zero" };
      const observed = `${pct(book.selfRefWad, book.totalBookWad, 2).toFixed(2)}%`;
      return verdict(observed === recorded, { value: observed }, { value: recorded });
    },
  },
  {
    id: "busd0-locked-share",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum USD0 locked in bUSD0 until June 11, 2028" },
    label: "Share of Ethereum USD0 supply locked in bUSD0",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find(
        (entry) => entry.label === "Ethereum USD0 locked in bUSD0 until June 11, 2028",
      )?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded bUSD0 locked share figure is missing" };
      const [supply, locked] = await Promise.all([
        ethUsd0Supply(context),
        client.readContract({ address: USD0, abi, functionName: "balanceOf", args: [BUSD0], blockNumber }),
      ]);
      if (supply <= 0n) return { verdict: "unavailable", reason: "USD0 supply returned zero" };
      const observed = `${pct(locked, supply, 2).toFixed(2)}%`;
      return verdict(observed === recorded, { value: observed }, { value: recorded });
    },
  },
  {
    id: "dex-usdc-exit-depth",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Combined USDC depth in Curve and Uniswap v3 USD0/USDC pools" },
    label: "Curve USD0/USDC plus Uniswap v3 USD0/USDC pool USDC balances",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const recorded = context.record.keyFigures.find(
        (entry) => entry.label === "Combined USDC depth in Curve and Uniswap v3 USD0/USDC pools",
      )?.value;
      if (!recorded) return { verdict: "unavailable", reason: "Recorded DEX USDC depth figure is missing" };
      const [curveCoin0, curveCoin1, uniToken0, uniToken1] = await Promise.all([
        client.readContract({ address: CURVE_USD0_USDC, abi, functionName: "coins", args: [0n], blockNumber }),
        client.readContract({ address: CURVE_USD0_USDC, abi, functionName: "coins", args: [1n], blockNumber }),
        client.readContract({ address: UNIV3_USD0_USDC, abi, functionName: "token0", blockNumber }),
        client.readContract({ address: UNIV3_USD0_USDC, abi, functionName: "token1", blockNumber }),
      ]);
      if (curveCoin0.toLowerCase() !== USD0 || curveCoin1.toLowerCase() !== USDC) {
        throw new Error(`Curve USD0/USDC pool coins (${curveCoin0}, ${curveCoin1}) do not match expected USD0/USDC order`);
      }
      const uniPair = new Set([uniToken0.toLowerCase(), uniToken1.toLowerCase()]);
      if (!uniPair.has(USD0) || !uniPair.has(USDC)) {
        throw new Error(`Uniswap v3 USD0/USDC pool tokens (${uniToken0}, ${uniToken1}) do not match USD0/USDC`);
      }
      const [curveUsdc, uniUsdc] = await Promise.all([
        client.readContract({ address: CURVE_USD0_USDC, abi, functionName: "balances", args: [1n], blockNumber }),
        client.readContract({ address: USDC, abi, functionName: "balanceOf", args: [UNIV3_USD0_USDC], blockNumber }),
      ]);
      const combinedUsdc = Number(curveUsdc + uniUsdc) / 1e6;
      const observed = `$${(combinedUsdc / 1e6).toFixed(2)}M`;
      return verdict(
        observed === recorded,
        {
          value: observed,
          curveUsdc: (Number(curveUsdc) / 1e6).toFixed(2),
          uniswapV3Usdc: (Number(uniUsdc) / 1e6).toFixed(2),
        },
        { value: recorded },
        "Pool balances move continuously; refresh when depth changes materially.",
      );
    },
  },
  {
    id: "operational-role-controls",
    kind: "observation",
    label: "Lower-threshold operational controls (6-of-11 minter Safe, EOA pauser, 3-of-9 blacklist Safe, DaoCollateral state)",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const [
        mintSafe, pauserBytes, blSafe, redeemFee, isCBROn, usd0Paused, redeemPaused,
        pauseSim, pauseRedeemSim, blacklistSim, unboundedMintSim,
      ] = await Promise.all([
        safeState(context, 1, MINT_SAFE_6_11),
        codeBytes(context, 1, PAUSER_EOA),
        safeState(context, 1, BLACKLIST_SAFE_3_9),
        client.readContract({ address: DAO_COLLATERAL, abi, functionName: "redeemFee", blockNumber }),
        client.readContract({ address: DAO_COLLATERAL, abi, functionName: "isCBROn", blockNumber }),
        client.readContract({ address: USD0, abi, functionName: "paused", blockNumber }),
        client.readContract({ address: DAO_COLLATERAL, abi, functionName: "isRedeemPaused", blockNumber }),
        simulate(context, 1, PAUSER_EOA, USD0, encodeFunctionData({ abi, functionName: "pause" })),
        simulate(context, 1, PAUSER_EOA, DAO_COLLATERAL, encodeFunctionData({ abi, functionName: "pauseRedeem" })),
        simulate(context, 1, BLACKLIST_SAFE_3_9, USD0, encodeFunctionData({ abi, functionName: "blacklist", args: [PROBE_ACCOUNT] })),
        simulate(context, 1, MINT_SAFE_6_11, USD0, encodeFunctionData({ abi, functionName: "mint", args: [PROBE_ACCOUNT, 10_000_000_000n * 10n ** 18n] })),
      ]);
      const observed = {
        mintSafeThreshold: `${mintSafe.threshold}/${mintSafe.owners.length}`,
        unboundedMintFrom6of11: unboundedMintSim,
        pauserEoaCodeBytes: pauserBytes,
        pauserEoaPauseUsd0: pauseSim,
        pauserEoaPauseRedeem: pauseRedeemSim,
        blacklistSafeThreshold: `${blSafe.threshold}/${blSafe.owners.length}`,
        blacklistSimulation: blacklistSim,
        redeemFeeBps: Number(redeemFee),
        isCBROn,
        usd0Paused,
        redeemPaused,
      };
      const recorded = {
        mintSafeThreshold: "6/11",
        unboundedMintFrom6of11: "execution reverted",
        pauserEoaCodeBytes: 0,
        pauserEoaPauseUsd0: "call succeeded",
        pauserEoaPauseRedeem: "call succeeded",
        blacklistSafeThreshold: "3/9",
        blacklistSimulation: "call succeeded",
        redeemFeeBps: 5,
        isCBROn: false,
        usd0Paused: false,
        redeemPaused: false,
      };
      return verdict(JSON.stringify(observed) === JSON.stringify(recorded), observed, recorded,
        "Contextual check on lower-threshold operational roles and DaoCollateral's AmountExceedBacking invariant.");
    },
  },
  {
    id: "peripheral-bridge-inventory",
    kind: "observation",
    label: "Peripheral Arbitrum and BNB Chain supply and Ethereum bridge lock balances",
    async run(context) {
      const eth = requireScenarioChain(context, 1);
      const arb = requireScenarioChain(context, 42161);
      const bsc = requireScenarioChain(context, 56);
      const [oftLocked, ccipLocked, arbSupply, bscSupply] = await Promise.all([
        eth.client.readContract({ address: USD0, abi, functionName: "balanceOf", args: [L1_OFT_ADAPTER], blockNumber: eth.blockNumber }),
        eth.client.readContract({ address: USD0, abi, functionName: "balanceOf", args: [CCIP_TOKEN_POOL], blockNumber: eth.blockNumber }),
        arb.client.readContract({ address: ARB_USD0, abi, functionName: "totalSupply", blockNumber: arb.blockNumber }),
        bsc.client.readContract({ address: BSC_USD0, abi, functionName: "totalSupply", blockNumber: bsc.blockNumber }),
      ]);
      const observed = {
        ethereumOftLockedUsd0: (Number(oftLocked) / 1e18).toFixed(2),
        ethereumCcipLockedUsd0: (Number(ccipLocked) / 1e18).toFixed(2),
        arbitrumSupplyUsd0: (Number(arbSupply) / 1e18).toFixed(2),
        bscSupplyUsd0: (Number(bscSupply) / 1e18).toFixed(2),
      };
      const recorded = {
        ethereumOftLockedUsd0: "1157.81",
        ethereumCcipLockedUsd0: "6.50",
        arbitrumSupplyUsd0: "1000.36",
        bscSupplyUsd0: "0.00",
      };
      return verdict(JSON.stringify(observed) === JSON.stringify(recorded), observed, recorded,
        "Bridge inventory moves with cross-chain transfers; peripheral supply stays negligible compared with Ethereum.");
    },
  },
  scenarioDocumentWatch(
    "usual-product-and-collateral-docs",
    "Usual USD0, bUSD0, UZR, DaoCollateral and RWA collateral factsheets plus Circle USYC overview",
    [
      { sourceId: "usual-flow-arch", publisher: "Usual" },
      { sourceId: "usual-busd0-fs", publisher: "Usual" },
      { sourceId: "usual-uzr-fs", publisher: "Usual" },
      { sourceId: "usual-daocol-tech", publisher: "Usual" },
      { sourceId: "usual-usyc-fs", publisher: "Usual" },
      { sourceId: "usual-ustbl-fs", publisher: "Usual" },
      { sourceId: "usual-m0-fs", publisher: "Usual" },
      { sourceId: "circle-usyc-overview", publisher: "Circle" },
    ],
    "Review any revision to Usual's USD0 redemption rules, Counter Bank Run terms, bUSD0 maturity or floor-exit disclosures, UZR fixed-oracle lending terms, or USYC, Spiko USTBL and M0 collateral factsheets.",
  ),
];

export default checks;
