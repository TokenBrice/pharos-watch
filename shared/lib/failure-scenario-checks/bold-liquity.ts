import { decodeFunctionResult, encodeFunctionData, formatUnits, keccak256, parseAbi, type Address } from "viem";
import {
  memoizeRead,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
} from "./context";

const ADDRESS_ABI = parseAbi([
  "function owner() view returns (address)",
  "function collateralRegistryAddress() view returns (address)",
  "function boldToken() view returns (address)",
  "function collToken() view returns (address)",
  "function troveManager() view returns (address)",
  "function borrowerOperations() view returns (address)",
  "function stabilityPool() view returns (address)",
  "function priceFeed() view returns (address)",
  "function sortedTroves() view returns (address)",
  "function collateralRegistry() view returns (address)",
  "function rateProviderAddress() view returns (address)",
  "function aggregator() view returns (address)",
]);

const UINT_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function totalCollaterals() view returns (uint256)",
  "function MCR() view returns (uint256)",
  "function CCR() view returns (uint256)",
  "function SCR() view returns (uint256)",
  "function BCR() view returns (uint256)",
  "function LIQUIDATION_PENALTY_SP() view returns (uint256)",
  "function LIQUIDATION_PENALTY_REDISTRIBUTION() view returns (uint256)",
  "function STETH_USD_DEVIATION_THRESHOLD() view returns (uint256)",
  "function RETH_ETH_DEVIATION_THRESHOLD() view returns (uint256)",
  "function shutdownTime() view returns (uint256)",
  "function getEntireBranchColl() view returns (uint256)",
  "function getEntireBranchDebt() view returns (uint256)",
  "function getTroveIdsCount() view returns (uint256)",
  "function getTotalBoldDeposits() view returns (uint256)",
  "function getCollBalance() view returns (uint256)",
  "function lastGoodPrice() view returns (uint256)",
  "function getRedemptionRateWithDecay() view returns (uint256)",
  "function stEthPerToken() view returns (uint256)",
  "function getExchangeRate() view returns (uint256)",
]);

const ABI = parseAbi([
  "function getToken(uint256) view returns (address)",
  "function getTroveManager(uint256) view returns (address)",
  "function getRedemptionRateForRedeemedAmount(uint256) view returns (uint256)",
  "function hasBeenShutDown() view returns (bool)",
  "function priceSource() view returns (uint8)",
  "function ethUsdOracle() view returns (address aggregator, uint256 stalenessThreshold, uint8 decimals)",
  "function stEthUsdOracle() view returns (address aggregator, uint256 stalenessThreshold, uint8 decimals)",
  "function rEthEthOracle() view returns (address aggregator, uint256 stalenessThreshold, uint8 decimals)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
  "function getUnbackedPortionPriceAndRedeemability() returns (uint256,uint256,bool)",
  "function balanceOf(address) view returns (uint256)",
  "function getPool(address,address,uint24) view returns (address)",
  "function coins(uint256) view returns (address)",
  "function get_dy(int128,int128,uint256) view returns (uint256)",
]);

const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_WORD = `0x${"0".repeat(64)}`;
const WAD = 10n ** 18n;
const ETH_USD_STALENESS = 86_400n;
const STETH_USD_STALENESS = 86_400n;
const RETH_ETH_STALENESS = 172_800n;
const EIP1967_SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const,
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as const,
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as const,
};

const BRANCHES = [
  {
    index: 0n,
    id: "weth",
    label: "WETH",
    tokenSource: "weth-token",
    registrySource: "weth-addresses-registry",
    troveManagerSource: "weth-trove-manager",
    borrowerOpsSource: "weth-borrower-operations",
    stabilityPoolSource: "weth-stability-pool",
    priceFeedSource: "weth-price-feed",
    sortedTrovesSource: "weth-sorted-troves",
    mcr: 11n * 10n ** 17n,
    ccr: 15n * 10n ** 17n,
    scr: 11n * 10n ** 17n,
    bcr: 1n * 10n ** 17n,
    spPenalty: 5n * 10n ** 16n,
    redistPenalty: 1n * 10n ** 17n,
  },
  {
    index: 1n,
    id: "wsteth",
    label: "wstETH",
    tokenSource: "wsteth-token",
    registrySource: "wsteth-addresses-registry",
    troveManagerSource: "wsteth-trove-manager",
    borrowerOpsSource: "wsteth-borrower-operations",
    stabilityPoolSource: "wsteth-stability-pool",
    priceFeedSource: "wsteth-price-feed",
    sortedTrovesSource: "wsteth-sorted-troves",
    mcr: 12n * 10n ** 17n,
    ccr: 16n * 10n ** 17n,
    scr: 12n * 10n ** 17n,
    bcr: 1n * 10n ** 17n,
    spPenalty: 5n * 10n ** 16n,
    redistPenalty: 2n * 10n ** 17n,
  },
  {
    index: 2n,
    id: "reth",
    label: "rETH",
    tokenSource: "reth-token",
    registrySource: "reth-addresses-registry",
    troveManagerSource: "reth-trove-manager",
    borrowerOpsSource: "reth-borrower-operations",
    stabilityPoolSource: "reth-stability-pool",
    priceFeedSource: "reth-price-feed",
    sortedTrovesSource: "reth-sorted-troves",
    mcr: 12n * 10n ** 17n,
    ccr: 16n * 10n ** 17n,
    scr: 12n * 10n ** 17n,
    bcr: 1n * 10n ** 17n,
    spPenalty: 5n * 10n ** 16n,
    redistPenalty: 2n * 10n ** 17n,
  },
] as const;

// Bounded secondary-venue census matching the reviewed exit-depth probe. Not a global census.
const PAIRS = [
  { label: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as const },
  { label: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7" as const },
  { label: "WETH", address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as const },
] as const;

function sourcePin(context: ScenarioCheckContext, sourceId: string): bigint {
  const block = context.record.sources.find((entry) => entry.id === sourceId)?.block;
  if (block == null) throw new Error(`No recorded source block for ${sourceId}`);
  return BigInt(block);
}

function sourceAddr(context: ScenarioCheckContext, sourceId: string): Address {
  return scenarioSourceAddress(context.record, sourceId).toLowerCase() as Address;
}

async function addressValue(
  context: ScenarioCheckContext,
  sourceId: string,
  functionName: typeof ADDRESS_ABI[number]["name"],
  blockNumber = requireScenarioChain(context).blockNumber,
): Promise<Address> {
  const { client } = requireScenarioChain(context);
  return (await client.readContract({
    address: scenarioSourceAddress(context.record, sourceId),
    abi: ADDRESS_ABI,
    functionName,
    blockNumber,
  })).toLowerCase() as Address;
}

async function uintValue(
  context: ScenarioCheckContext,
  sourceId: string,
  functionName: typeof UINT_ABI[number]["name"],
  blockNumber = requireScenarioChain(context).blockNumber,
): Promise<bigint> {
  const { client } = requireScenarioChain(context);
  return client.readContract({
    address: scenarioSourceAddress(context.record, sourceId),
    abi: UINT_ABI,
    functionName,
    blockNumber,
  });
}

async function runtime(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<`0x${string}`> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `bold-runtime:1:${sourceId}:${blockNumber}`, async () => {
    const code = await client.getBytecode({ address: scenarioSourceAddress(context.record, sourceId), blockNumber });
    if (typeof code !== "string" || code === "0x" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
      throw new Error(`No valid runtime bytecode for ${sourceId} at ${blockNumber}`);
    }
    return keccak256(code as `0x${string}`);
  });
}

async function reviewedRuntimes(context: ScenarioCheckContext, sources: readonly string[]) {
  const { blockNumber } = requireScenarioChain(context);
  const recorded: Record<string, ScenarioCheckValue> = {};
  const observed: Record<string, ScenarioCheckValue> = {};
  for (const id of sources) {
    recorded[id] = await runtime(context, id, sourcePin(context, id));
    observed[id] = await runtime(context, id, blockNumber);
  }
  return { recorded, observed, unchanged: JSON.stringify(recorded) === JSON.stringify(observed) };
}

async function strictStorageWord(
  context: ScenarioCheckContext,
  sourceId: string,
  slot: `0x${string}`,
  blockNumber: bigint,
): Promise<`0x${string}`> {
  const { client } = requireScenarioChain(context);
  const raw = await client.getStorageAt({ address: scenarioSourceAddress(context.record, sourceId), slot, blockNumber });
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`Storage word unavailable or malformed for ${sourceId} slot ${slot} at ${blockNumber}`);
  }
  return raw.toLowerCase() as `0x${string}`;
}

function fixedPercent(value: bigint, decimals: 1 | 2): string {
  const scale = decimals === 1 ? 1_000n : 10_000n;
  const rounded = (value * scale + WAD / 2n) / WAD;
  const div = decimals === 1 ? 10n : 100n;
  const whole = rounded / div;
  const frac = (rounded % div).toString().padStart(decimals, "0");
  return `${whole}.${frac}`;
}

function fixedMillions(value: bigint): string {
  const unit = 10n ** 24n;
  const rounded = (value * 100n + unit / 2n) / unit;
  const whole = rounded / 100n;
  const frac = (rounded % 100n).toString().padStart(2, "0");
  return `${whole}.${frac}`;
}

interface BranchState {
  id: string;
  label: string;
  collateral: bigint;
  debt: bigint;
  troves: bigint;
  spDeposits: bigint;
  spColl: bigint;
  lastGoodPrice: bigint;
  livePrice: bigint;
  outsideDebt: bigint;
  redeemable: boolean;
  collUsdLive: bigint;
  tcrLive: bigint;
  spCoverage: bigint;
}

interface SystemState {
  supply: bigint;
  totalDebt: bigint;
  totalSpDeposits: bigint;
  totalOutsideDebt: bigint;
  totalCollUsdLive: bigint;
  aggregateTcrLive: bigint;
  aggregateSpCoverage: bigint;
  baseRedemptionRate: bigint;
  redemptionRate5m: bigint;
  branches: BranchState[];
}

function readUnbackedPortion(
  context: ScenarioCheckContext,
  troveManagerSource: string,
  blockNumber: bigint,
): Promise<readonly [bigint, bigint, boolean]> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `bold-unbacked:1:${troveManagerSource}:${blockNumber}`, async () => {
    const data = encodeFunctionData({ abi: ABI, functionName: "getUnbackedPortionPriceAndRedeemability" });
    const response = await client.call({
      to: scenarioSourceAddress(context.record, troveManagerSource),
      data,
      blockNumber,
    });
    if (!response.data || response.data === "0x") {
      throw new Error(`Empty call result from getUnbackedPortionPriceAndRedeemability on ${troveManagerSource}`);
    }
    return decodeFunctionResult({
      abi: ABI,
      functionName: "getUnbackedPortionPriceAndRedeemability",
      data: response.data,
    });
  });
}

function systemState(context: ScenarioCheckContext, blockNumber: bigint): Promise<SystemState> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `bold-system:1:${blockNumber}`, async () => {
    const supply = await uintValue(context, "bold-token", "totalSupply", blockNumber);
    const baseRedemptionRate = await uintValue(context, "collateral-registry", "getRedemptionRateWithDecay", blockNumber);
    const redemptionRate5m = await client.readContract({
      address: scenarioSourceAddress(context.record, "collateral-registry"),
      abi: ABI,
      functionName: "getRedemptionRateForRedeemedAmount",
      args: [5_000_000n * WAD],
      blockNumber,
    });
    let totalDebt = 0n;
    let totalSpDeposits = 0n;
    let totalOutsideDebt = 0n;
    let totalCollUsdLive = 0n;
    const branches: BranchState[] = [];
    for (const branch of BRANCHES) {
      const [collateral, debt, troves, spDeposits, spColl, lastGoodPrice, unbackedTuple] = await Promise.all([
        uintValue(context, branch.troveManagerSource, "getEntireBranchColl", blockNumber),
        uintValue(context, branch.troveManagerSource, "getEntireBranchDebt", blockNumber),
        uintValue(context, branch.troveManagerSource, "getTroveIdsCount", blockNumber),
        uintValue(context, branch.stabilityPoolSource, "getTotalBoldDeposits", blockNumber),
        uintValue(context, branch.stabilityPoolSource, "getCollBalance", blockNumber),
        uintValue(context, branch.priceFeedSource, "lastGoodPrice", blockNumber),
        readUnbackedPortion(context, branch.troveManagerSource, blockNumber),
      ]);
      const [outsideDebt, livePrice, redeemable] = unbackedTuple;
      if (debt === 0n) throw new Error(`Zero branch debt on ${branch.label}; cannot compute collateral or Stability Pool ratios`);
      const collUsdLive = collateral * livePrice / WAD;
      const tcrLive = collateral * livePrice / debt;
      const spCoverage = spDeposits * WAD / debt;
      totalDebt += debt;
      totalSpDeposits += spDeposits;
      totalOutsideDebt += redeemable ? outsideDebt : 0n;
      totalCollUsdLive += collUsdLive;
      branches.push({
        id: branch.id,
        label: branch.label,
        collateral,
        debt,
        troves,
        spDeposits,
        spColl,
        lastGoodPrice,
        livePrice,
        outsideDebt,
        redeemable,
        collUsdLive,
        tcrLive,
        spCoverage,
      });
    }
    if (totalDebt === 0n) throw new Error("Zero aggregate branch debt across all Liquity V2 branches");
    return {
      supply,
      totalDebt,
      totalSpDeposits,
      totalOutsideDebt,
      totalCollUsdLive,
      aggregateTcrLive: totalCollUsdLive * WAD / totalDebt,
      aggregateSpCoverage: totalSpDeposits * WAD / totalDebt,
      baseRedemptionRate,
      redemptionRate5m,
      branches,
    };
  });
}

interface Venue {
  label: string;
  address: Address;
  balance: bigint;
}

function venues(context: ScenarioCheckContext, blockNumber: bigint): Promise<Venue[]> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `bold-venues:1:${blockNumber}`, async () => {
    const bold = scenarioSourceAddress(context.record, "bold-token");
    const found: Venue[] = [];
    const add = async (label: string, address: Address) => {
      const lower = address.toLowerCase() as Address;
      if (lower === ZERO || found.some((entry) => entry.address === lower)) return;
      const balance = await client.readContract({ address: bold, abi: ABI, functionName: "balanceOf", args: [address], blockNumber });
      found.push({ label, address: lower, balance });
    };
    await add("Curve BOLD/USDC", scenarioSourceAddress(context.record, "curve-bold-usdc"));
    await add("Curve BOLD/LUSD", scenarioSourceAddress(context.record, "curve-bold-lusd"));
    for (const pair of PAIRS) {
      for (const fee of [100, 500, 3000, 10000]) {
        const pool = await client.readContract({
          address: scenarioSourceAddress(context.record, "uniswap-v3-factory"),
          abi: ABI,
          functionName: "getPool",
          args: [bold, pair.address, fee],
          blockNumber,
        });
        await add(`Uniswap v3 BOLD/${pair.label} fee ${fee}`, pool);
      }
    }
    return found;
  });
}

function venueEvidence(entries: Venue[]): ScenarioCheckValue {
  return entries.map((entry) => ({
    label: entry.label,
    address: entry.address,
    balanceBold: formatUnits(entry.balance, 18),
    atLeast500000Bold: entry.balance >= 500_000n * WAD,
  }));
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "immutable-core-no-governance",
    label: "Immutable BoldToken, CollateralRegistry and three-branch ownership and EIP-1967 posture",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const boldOwner = await addressValue(context, "bold-token", "owner");
      const boldRegistry = await addressValue(context, "bold-token", "collateralRegistryAddress");
      const crBold = await addressValue(context, "collateral-registry", "boldToken");
      const totalColls = await uintValue(context, "collateral-registry", "totalCollaterals");
      const registryOwners: Record<string, string> = {};
      const registeredTokens: Record<string, string> = {};
      const registeredTms: Record<string, string> = {};
      const expectedTokens: Record<string, string> = {};
      const expectedTms: Record<string, string> = {};
      const crAddress = scenarioSourceAddress(context.record, "collateral-registry");
      for (const branch of BRANCHES) {
        registryOwners[branch.id] = await addressValue(context, branch.registrySource, "owner");
        registeredTokens[branch.id] = (await client.readContract({
          address: crAddress,
          abi: ABI,
          functionName: "getToken",
          args: [branch.index],
          blockNumber,
        })).toLowerCase();
        registeredTms[branch.id] = (await client.readContract({
          address: crAddress,
          abi: ABI,
          functionName: "getTroveManager",
          args: [branch.index],
          blockNumber,
        })).toLowerCase();
        expectedTokens[branch.id] = sourceAddr(context, branch.tokenSource);
        expectedTms[branch.id] = sourceAddr(context, branch.troveManagerSource);
      }
      const coreSources = [
        "bold-token",
        "collateral-registry",
        ...BRANCHES.flatMap((b) => [b.registrySource, b.troveManagerSource, b.borrowerOpsSource, b.stabilityPoolSource, b.priceFeedSource]),
      ];
      const proxySlots: Record<string, Record<string, string>> = {};
      let allZeroSlots = true;
      for (const sourceId of coreSources) {
        const [implementation, admin, beacon] = await Promise.all([
          strictStorageWord(context, sourceId, EIP1967_SLOTS.implementation, blockNumber),
          strictStorageWord(context, sourceId, EIP1967_SLOTS.admin, blockNumber),
          strictStorageWord(context, sourceId, EIP1967_SLOTS.beacon, blockNumber),
        ]);
        proxySlots[sourceId] = { implementation, admin, beacon };
        if (implementation !== ZERO_WORD || admin !== ZERO_WORD || beacon !== ZERO_WORD) allZeroSlots = false;
      }
      const coreRuntimes = await reviewedRuntimes(context, ["bold-token", "collateral-registry", ...BRANCHES.map((b) => b.registrySource)]);
      const holds =
        boldOwner === ZERO &&
        boldRegistry === sourceAddr(context, "collateral-registry") &&
        crBold === sourceAddr(context, "bold-token") &&
        totalColls === 3n &&
        Object.values(registryOwners).every((owner) => owner === ZERO) &&
        JSON.stringify(registeredTokens) === JSON.stringify(expectedTokens) &&
        JSON.stringify(registeredTms) === JSON.stringify(expectedTms) &&
        allZeroSlots &&
        coreRuntimes.unchanged;
      return {
        verdict: holds ? "holds" : "changed",
        recorded: {
          boldOwner: ZERO,
          boldRegistry: sourceAddr(context, "collateral-registry"),
          crBold: sourceAddr(context, "bold-token"),
          totalCollaterals: "3",
          registryOwners: { weth: ZERO, wsteth: ZERO, reth: ZERO },
          registeredTokens: expectedTokens,
          registeredTroveManagers: expectedTms,
          allEip1967SlotsZero: true,
          runtimeHashes: coreRuntimes.recorded,
        },
        observed: {
          boldOwner,
          boldRegistry,
          crBold,
          totalCollaterals: totalColls.toString(),
          registryOwners,
          registeredTokens,
          registeredTroveManagers: registeredTms,
          allEip1967SlotsZero: allZeroSlots,
          runtimeHashes: coreRuntimes.observed,
        },
        reason: "Verifies renounced ownership on BoldToken and all three branch AddressesRegistries, zero EIP-1967 proxy slots across core contracts, immutable token/registry runtimes, and exact three-branch ETH/LST registration.",
      };
    },
  },
  {
    id: "shared-eth-oracle-no-usd-fallback",
    label: "Shared Chainlink ETH/USD oracle binding, 24h staleness threshold and immutable PriceFeed runtimes",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const expectedEthUsd = sourceAddr(context, "chainlink-eth-usd");
      const observedOracles: Record<string, ScenarioCheckValue> = {};
      const recordedOracles: Record<string, ScenarioCheckValue> = {};
      let allMatch = true;
      for (const branch of BRANCHES) {
        const [aggregator, stalenessThreshold, decimals] = await client.readContract({
          address: scenarioSourceAddress(context.record, branch.priceFeedSource),
          abi: ABI,
          functionName: "ethUsdOracle",
          blockNumber,
        });
        const boundFeed = await addressValue(context, branch.registrySource, "priceFeed");
        const aggLower = aggregator.toLowerCase();
        observedOracles[branch.id] = {
          priceFeed: boundFeed,
          ethUsdAggregatorProxy: aggLower,
          stalenessThresholdSeconds: stalenessThreshold.toString(),
          decimals,
        };
        recordedOracles[branch.id] = {
          priceFeed: sourceAddr(context, branch.priceFeedSource),
          ethUsdAggregatorProxy: expectedEthUsd,
          stalenessThresholdSeconds: ETH_USD_STALENESS.toString(),
          decimals: 8,
        };
        if (
          boundFeed !== sourceAddr(context, branch.priceFeedSource) ||
          aggLower !== expectedEthUsd ||
          stalenessThreshold !== ETH_USD_STALENESS ||
          decimals !== 8
        ) {
          allMatch = false;
        }
      }
      const codes = await reviewedRuntimes(context, BRANCHES.map((b) => b.priceFeedSource));
      return {
        verdict: allMatch && codes.unchanged ? "holds" : "changed",
        recorded: { branches: recordedOracles, runtimeHashes: codes.recorded },
        observed: { branches: observedOracles, runtimeHashes: codes.observed },
        reason: "All three branch PriceFeeds bind the same Chainlink ETH/USD proxy with an 86,400-second staleness threshold and immutable shutdown-on-failure bytecode with no independent live USD fallback.",
      };
    },
  },
  {
    id: "shutdown-and-liquidation-boundaries",
    label: "Deployed branch MCR/CCR/SCR, liquidation penalties, and core liquidation/redemption bindings",
    async run(context) {
      const recordedParams: Record<string, ScenarioCheckValue> = {};
      const observedParams: Record<string, ScenarioCheckValue> = {};
      let allMatch = true;
      for (const branch of BRANCHES) {
        const [mcr, ccr, scr, bcr, spPenalty, redistPenalty, tmCcr, tmSp, tmBo, tmSt, regSp, regBo, regSt, regCr] = await Promise.all([
          uintValue(context, branch.registrySource, "MCR"),
          uintValue(context, branch.registrySource, "CCR"),
          uintValue(context, branch.registrySource, "SCR"),
          uintValue(context, branch.registrySource, "BCR"),
          uintValue(context, branch.registrySource, "LIQUIDATION_PENALTY_SP"),
          uintValue(context, branch.registrySource, "LIQUIDATION_PENALTY_REDISTRIBUTION"),
          uintValue(context, branch.troveManagerSource, "CCR"),
          addressValue(context, branch.troveManagerSource, "stabilityPool"),
          addressValue(context, branch.troveManagerSource, "borrowerOperations"),
          addressValue(context, branch.troveManagerSource, "sortedTroves"),
          addressValue(context, branch.registrySource, "stabilityPool"),
          addressValue(context, branch.registrySource, "borrowerOperations"),
          addressValue(context, branch.registrySource, "sortedTroves"),
          addressValue(context, branch.registrySource, "collateralRegistry"),
        ]);
        const expected = {
          mcrWad: branch.mcr.toString(),
          ccrWad: branch.ccr.toString(),
          scrWad: branch.scr.toString(),
          bcrWad: branch.bcr.toString(),
          spPenaltyWad: branch.spPenalty.toString(),
          redistPenaltyWad: branch.redistPenalty.toString(),
          tmCcrWad: branch.ccr.toString(),
          stabilityPool: sourceAddr(context, branch.stabilityPoolSource),
          borrowerOperations: sourceAddr(context, branch.borrowerOpsSource),
          sortedTroves: sourceAddr(context, branch.sortedTrovesSource),
          collateralRegistry: sourceAddr(context, "collateral-registry"),
        };
        const actual = {
          mcrWad: mcr.toString(),
          ccrWad: ccr.toString(),
          scrWad: scr.toString(),
          bcrWad: bcr.toString(),
          spPenaltyWad: spPenalty.toString(),
          redistPenaltyWad: redistPenalty.toString(),
          tmCcrWad: tmCcr.toString(),
          stabilityPool: tmSp,
          borrowerOperations: tmBo,
          sortedTroves: tmSt,
          collateralRegistry: regCr,
        };
        recordedParams[branch.id] = expected;
        observedParams[branch.id] = actual;
        if (
          JSON.stringify(actual) !== JSON.stringify(expected) ||
          regSp !== expected.stabilityPool ||
          regBo !== expected.borrowerOperations ||
          regSt !== expected.sortedTroves
        ) {
          allMatch = false;
        }
      }
      const runtimes = await reviewedRuntimes(context, [
        "collateral-registry",
        ...BRANCHES.flatMap((b) => [b.troveManagerSource, b.borrowerOpsSource, b.stabilityPoolSource]),
      ]);
      return {
        verdict: allMatch && runtimes.unchanged ? "holds" : "changed",
        recorded: { branches: recordedParams, runtimeHashes: runtimes.recorded },
        observed: { branches: observedParams, runtimeHashes: runtimes.observed },
        reason: "Verifies deployed branch shutdown thresholds (110% WETH, 120% wstETH/rETH), Stability Pool offset and redistribution penalties (5% SP, 10%/20% redistribution), and immutable liquidation/redemption bindings.",
      };
    },
  },
  {
    id: "oracle-aggregators-and-lst-feeds",
    label: "Underlying Chainlink aggregators, LST market feed thresholds and canonical rate providers",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const [ethAgg, stEthAgg, rEthAgg, stEthOracle, rEthOracle, wstEthRateProvider, rEthRateProvider, stEthDev, rEthDev] = await Promise.all([
        addressValue(context, "chainlink-eth-usd", "aggregator"),
        addressValue(context, "chainlink-steth-usd", "aggregator"),
        addressValue(context, "chainlink-reth-eth", "aggregator"),
        client.readContract({ address: scenarioSourceAddress(context.record, "wsteth-price-feed"), abi: ABI, functionName: "stEthUsdOracle", blockNumber }),
        client.readContract({ address: scenarioSourceAddress(context.record, "reth-price-feed"), abi: ABI, functionName: "rEthEthOracle", blockNumber }),
        addressValue(context, "wsteth-price-feed", "rateProviderAddress"),
        addressValue(context, "reth-price-feed", "rateProviderAddress"),
        uintValue(context, "wsteth-price-feed", "STETH_USD_DEVIATION_THRESHOLD"),
        uintValue(context, "reth-price-feed", "RETH_ETH_DEVIATION_THRESHOLD"),
      ]);
      const recorded = {
        ethUsdAggregator: sourceAddr(context, "chainlink-eth-usd-aggregator"),
        stEthUsdAggregator: sourceAddr(context, "chainlink-steth-usd-aggregator"),
        rEthEthAggregator: sourceAddr(context, "chainlink-reth-eth-aggregator"),
        stEthUsdProxy: sourceAddr(context, "chainlink-steth-usd"),
        stEthUsdStalenessSeconds: STETH_USD_STALENESS.toString(),
        stEthUsdDecimals: 8,
        wstEthRateProvider: sourceAddr(context, "wsteth-token"),
        stEthDeviationThresholdWad: (1n * 10n ** 16n).toString(),
        rEthEthProxy: sourceAddr(context, "chainlink-reth-eth"),
        rEthEthStalenessSeconds: RETH_ETH_STALENESS.toString(),
        rEthEthDecimals: 18,
        rEthRateProvider: sourceAddr(context, "reth-token"),
        rEthDeviationThresholdWad: (2n * 10n ** 16n).toString(),
      };
      const observed = {
        ethUsdAggregator: ethAgg,
        stEthUsdAggregator: stEthAgg,
        rEthEthAggregator: rEthAgg,
        stEthUsdProxy: stEthOracle[0].toLowerCase(),
        stEthUsdStalenessSeconds: stEthOracle[1].toString(),
        stEthUsdDecimals: stEthOracle[2],
        wstEthRateProvider,
        stEthDeviationThresholdWad: stEthDev.toString(),
        rEthEthProxy: rEthOracle[0].toLowerCase(),
        rEthEthStalenessSeconds: rEthOracle[1].toString(),
        rEthEthDecimals: rEthOracle[2],
        rEthRateProvider,
        rEthDeviationThresholdWad: rEthDev.toString(),
      };
      return {
        verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Tracks underlying Chainlink aggregator upgrades and LST secondary feed / canonical rate bindings; drift requires re-pinning without invalidating the immutable Liquity V2 failure architecture.",
      };
    },
  },
  {
    id: "exit-venue-runtimes",
    label: "Reviewed Curve BOLD pool and Uniswap v3 factory runtimes",
    async run(context) {
      const codes = await reviewedRuntimes(context, ["curve-bold-usdc", "curve-bold-lusd", "uniswap-v3-factory"]);
      return {
        verdict: codes.unchanged ? "holds" : "changed",
        recorded: { runtimeHashes: codes.recorded },
        observed: { runtimeHashes: codes.observed },
        reason: "Tracks runtime identity of Curve BOLD/USDC, Curve BOLD/LUSD, and the Uniswap v3 factory behind the bounded secondary-exit census.",
      };
    },
  },
  scenarioDocumentWatch(
    "liquity-v2-docs-baseline",
    "Liquity V2 borrowing/liquidation, redemption/delegation and risk-disclosure docs",
    [
      { sourceId: "liquity-v2-borrowing-docs", publisher: "Liquity" },
      { sourceId: "liquity-v2-redemptions-docs", publisher: "Liquity" },
      { sourceId: "liquity-v2-risk-disclosure", publisher: "Liquity" },
    ],
    "Confirm Liquity V2 shutdown, Stability Pool redistribution, and outside-debt redemption descriptions remain consistent with deployed contracts.",
  ),
  {
    id: "oracle-and-branch-live-state",
    kind: "observation",
    label: "Live Chainlink feed freshness, LST canonical rates, PriceFeed mode and branch shutdown status",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const timestamp = (await client.getBlock({ blockNumber })).timestamp;
      const [ethRound, stEthRound, rEthRound, wstEthRate, rEthRate] = await Promise.all([
        client.readContract({ address: scenarioSourceAddress(context.record, "chainlink-eth-usd"), abi: ABI, functionName: "latestRoundData", blockNumber }),
        client.readContract({ address: scenarioSourceAddress(context.record, "chainlink-steth-usd"), abi: ABI, functionName: "latestRoundData", blockNumber }),
        client.readContract({ address: scenarioSourceAddress(context.record, "chainlink-reth-eth"), abi: ABI, functionName: "latestRoundData", blockNumber }),
        uintValue(context, "wsteth-token", "stEthPerToken", blockNumber),
        uintValue(context, "reth-token", "getExchangeRate", blockNumber),
      ]);
      const validFeed = (round: readonly [bigint, bigint, bigint, bigint, bigint], threshold: bigint) =>
        round[1] > 0n && round[3] > 0n && round[3] <= timestamp && timestamp - round[3] < threshold;
      const branchStatus: Record<string, ScenarioCheckValue> = {};
      let allLive = true;
      for (const branch of BRANCHES) {
        const [priceSource, shutdownTime, boShut] = await Promise.all([
          client.readContract({ address: scenarioSourceAddress(context.record, branch.priceFeedSource), abi: ABI, functionName: "priceSource", blockNumber }),
          uintValue(context, branch.troveManagerSource, "shutdownTime", blockNumber),
          client.readContract({ address: scenarioSourceAddress(context.record, branch.borrowerOpsSource), abi: ABI, functionName: "hasBeenShutDown", blockNumber }),
        ]);
        const branchOk = priceSource === 0 && shutdownTime === 0n && !boShut;
        if (!branchOk) allLive = false;
        branchStatus[branch.id] = { priceSource, shutdownTime: shutdownTime.toString(), hasBeenShutDown: boShut };
      }
      const ethOk = validFeed(ethRound, ETH_USD_STALENESS);
      const stEthOk = validFeed(stEthRound, STETH_USD_STALENESS);
      const rEthOk = validFeed(rEthRound, RETH_ETH_STALENESS);
      const ratesOk = wstEthRate > 0n && rEthRate > 0n;
      const healthy = allLive && ethOk && stEthOk && rEthOk && ratesOk;
      return {
        verdict: healthy ? "holds" : "changed",
        recorded: { allBranchesPrimaryAndOpen: true, ethUsdValid: true, stEthUsdValid: true, rEthEthValid: true, canonicalRatesPositive: true },
        observed: {
          blockTimestamp: timestamp.toString(),
          ethUsd: { valid: ethOk, answer: ethRound[1].toString(), updatedAt: ethRound[3].toString(), ageSeconds: (timestamp - ethRound[3]).toString() },
          stEthUsd: { valid: stEthOk, answer: stEthRound[1].toString(), updatedAt: stEthRound[3].toString(), ageSeconds: (timestamp - stEthRound[3]).toString() },
          rEthEth: { valid: rEthOk, answer: rEthRound[1].toString(), updatedAt: rEthRound[3].toString(), ageSeconds: (timestamp - rEthRound[3]).toString() },
          wstEthCanonicalRate: formatUnits(wstEthRate, 18),
          rEthCanonicalRate: formatUnits(rEthRate, 18),
          branches: branchStatus,
        },
        reason: "Informational live snapshot of oracle freshness (strictly less than deployed staleness threshold, matching MainnetPriceFeedBase._isValidChainlinkPrice), positive LST canonical rates, primary PriceSource, and open branch status.",
      };
    },
  },
  {
    id: "aggregate-collateral-ratio",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Aggregate collateral ratio" },
    label: "Live aggregate collateral ratio across WETH, wstETH and rETH branches",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const published = context.record.keyFigures.find((entry) => entry.label === "Aggregate collateral ratio")!.value;
      const observedPct = `${fixedPercent(current.aggregateTcrLive, 1)}%`;
      return {
        verdict: observedPct === published ? "holds" : "changed",
        recorded: published,
        observed: {
          aggregateCollateralRatioPercent: observedPct,
          totalCollateralUsd: formatUnits(current.totalCollUsdLive, 18),
          totalBranchDebtBold: formatUnits(current.totalDebt, 18),
        },
        reason: "Computed at live branch oracle prices from getUnbackedPortionPriceAndRedeemability across all three branches. Collateral ratio drift is informational.",
      };
    },
  },
  {
    id: "stability-pool-coverage-ratio",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Debt covered by Stability Pools" },
    label: "Aggregate Stability Pool BOLD deposits as a share of total branch debt",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const published = context.record.keyFigures.find((entry) => entry.label === "Debt covered by Stability Pools")!.value;
      const observedPct = `${fixedPercent(current.aggregateSpCoverage, 1)}%`;
      return {
        verdict: observedPct === published ? "holds" : "changed",
        recorded: published,
        observed: {
          stabilityPoolCoveragePercent: observedPct,
          totalStabilityPoolDepositsBold: formatUnits(current.totalSpDeposits, 18),
          totalBranchDebtBold: formatUnits(current.totalDebt, 18),
        },
        reason: "Sum of all three branch Stability Pool deposits divided by aggregate branch debt. Drift is informational.",
      };
    },
  },
  {
    id: "redemption-fee-5m",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Redemption fee for 5M BOLD" },
    label: "Single-transaction redemption fee rate for 5,000,000 BOLD",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const published = context.record.keyFigures.find((entry) => entry.label === "Redemption fee for 5M BOLD")!.value;
      const observedPct = `${fixedPercent(current.redemptionRate5m, 2)}%`;
      return {
        verdict: observedPct === published ? "holds" : "changed",
        recorded: published,
        observed: {
          redemptionFee5mPercent: observedPct,
          baselineDecayedFeePercent: `${fixedPercent(current.baseRedemptionRate, 2)}%`,
          totalSupplyBold: formatUnits(current.supply, 18),
        },
        reason: "Read directly from CollateralRegistry.getRedemptionRateForRedeemedAmount(5,000,000e18). Reflects REDEMPTION_BETA = 1 escalation against current BOLD supply.",
      };
    },
  },
  {
    id: "outside-debt-total",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Outside debt guiding redemptions" },
    label: "Total outside debt above Stability Pools across redeemable branches",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const published = context.record.keyFigures.find((entry) => entry.label === "Outside debt guiding redemptions")!.value;
      const observedText = `${fixedMillions(current.totalOutsideDebt)}M BOLD`;
      return {
        verdict: observedText === published ? "holds" : "changed",
        recorded: published,
        observed: {
          outsideDebtFormatted: observedText,
          outsideDebtBold: formatUnits(current.totalOutsideDebt, 18),
          outsideDebtSharePercent: `${fixedPercent(current.totalOutsideDebt * WAD / current.totalDebt, 1)}%`,
        },
        reason: "Sum of per-branch unbackedPortion across redeemable branches, which sets both branch redemption weights and single-call redemption truncation.",
      };
    },
  },
  {
    id: "system-debt",
    kind: "figure",
    recordField: { collection: "exposure", label: "BOLD supply and branch debt" },
    label: "BOLD totalSupply and per-branch entire debt",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const pin = sourcePin(context, "bold-token");
      const previous = await systemState(context, pin);
      const summarize = (state: SystemState): ScenarioCheckValue => ({
        supplyBold: formatUnits(state.supply, 18),
        totalBranchDebtBold: formatUnits(state.totalDebt, 18),
        branches: Object.fromEntries(state.branches.map((b) => [b.id, formatUnits(b.debt, 18)])),
      });
      const prevSummary = summarize(previous);
      const currSummary = summarize(current);
      return {
        verdict: JSON.stringify(currSummary) === JSON.stringify(prevSummary) ? "holds" : "changed",
        recorded: { published: context.record.exposure.find((entry) => entry.label === "BOLD supply and branch debt")!.detail, sourceBlock: pin.toString(), ...(prevSummary as Record<string, ScenarioCheckValue>) },
        observed: currSummary,
        reason: "Outstanding BOLD supply and per-branch debt drift with ordinary borrowing and continuous interest accrual; informational only.",
      };
    },
  },
  {
    id: "branch-collateral",
    kind: "figure",
    recordField: { collection: "exposure", label: "Collateral across three branches" },
    label: "Per-branch collateral balances, Trove counts, live prices and collateral ratios",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const pin = sourcePin(context, "weth-trove-manager");
      const previous = await systemState(context, pin);
      const summarize = (state: SystemState): ScenarioCheckValue => ({
        totalCollateralUsd: formatUnits(state.totalCollUsdLive, 18),
        aggregateTcrPercent: fixedPercent(state.aggregateTcrLive, 1),
        branches: Object.fromEntries(state.branches.map((b) => [b.id, {
          collateral: formatUnits(b.collateral, 18),
          troves: b.troves.toString(),
          livePriceUsd: formatUnits(b.livePrice, 18),
          lastGoodPriceUsd: formatUnits(b.lastGoodPrice, 18),
          tcrPercent: fixedPercent(b.tcrLive, 1),
        }])),
      });
      const prevSummary = summarize(previous);
      const currSummary = summarize(current);
      return {
        verdict: JSON.stringify(currSummary) === JSON.stringify(prevSummary) ? "holds" : "changed",
        recorded: { published: context.record.exposure.find((entry) => entry.label === "Collateral across three branches")!.detail, sourceBlock: pin.toString(), ...(prevSummary as Record<string, ScenarioCheckValue>) },
        observed: currSummary,
        reason: "Per-branch collateral, Trove counts, and oracle prices move with market activity; informational only.",
      };
    },
  },
  {
    id: "stability-pool-depth",
    kind: "figure",
    recordField: { collection: "exposure", label: "Stability Pools and outside debt" },
    label: "Per-branch Stability Pool deposits, coverage ratios and outside-debt redemption weights",
    async run(context) {
      const current = await systemState(context, requireScenarioChain(context).blockNumber);
      const pin = sourcePin(context, "weth-stability-pool");
      const previous = await systemState(context, pin);
      const summarize = (state: SystemState): ScenarioCheckValue => ({
        totalSpDepositsBold: formatUnits(state.totalSpDeposits, 18),
        totalOutsideDebtBold: formatUnits(state.totalOutsideDebt, 18),
        aggregateCoveragePercent: fixedPercent(state.aggregateSpCoverage, 1),
        branches: Object.fromEntries(state.branches.map((b) => [b.id, {
          spDepositsBold: formatUnits(b.spDeposits, 18),
          spCollateral: formatUnits(b.spColl, 18),
          coveragePercent: fixedPercent(b.spCoverage, 1),
          outsideDebtBold: formatUnits(b.outsideDebt, 18),
          outsideWeightPercent: state.totalOutsideDebt > 0n ? fixedPercent(b.outsideDebt * WAD / state.totalOutsideDebt, 1) : "0.0",
          redeemable: b.redeemable,
        }])),
      });
      const prevSummary = summarize(previous);
      const currSummary = summarize(current);
      return {
        verdict: JSON.stringify(currSummary) === JSON.stringify(prevSummary) ? "holds" : "changed",
        recorded: { published: context.record.exposure.find((entry) => entry.label === "Stability Pools and outside debt")!.detail, sourceBlock: pin.toString(), ...(prevSummary as Record<string, ScenarioCheckValue>) },
        observed: currSummary,
        reason: "Stability Pool deposits and outside-debt weights shift with deposits, withdrawals, borrowing, and redemptions; informational only.",
      };
    },
  },
  {
    id: "measured-exit",
    kind: "figure",
    recordField: { collection: "exposure", label: "Measured DEX exit" },
    label: "Bounded Curve BOLD pools, Uniswap v3 pair/fee census and static Curve quotes",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = sourcePin(context, "curve-bold-usdc");
      const current = await venues(context, blockNumber);
      const previous = await venues(context, pin);
      const boldAddr = sourceAddr(context, "bold-token");
      const usdcAddr = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
      const lusdAddr = "0x5f98805a4e8be255a32880fdec7f6728c6568ba0";
      const boldUsdcPool = scenarioSourceAddress(context.record, "curve-bold-usdc");
      const boldLusdPool = scenarioSourceAddress(context.record, "curve-bold-lusd");
      const quotes = async (block: bigint) => {
        const [u0, u1, l0, l1] = await Promise.all([
          client.readContract({ address: boldUsdcPool, abi: ABI, functionName: "coins", args: [0n], blockNumber: block }),
          client.readContract({ address: boldUsdcPool, abi: ABI, functionName: "coins", args: [1n], blockNumber: block }),
          client.readContract({ address: boldLusdPool, abi: ABI, functionName: "coins", args: [0n], blockNumber: block }),
          client.readContract({ address: boldLusdPool, abi: ABI, functionName: "coins", args: [1n], blockNumber: block }),
        ]);
        if (u0.toLowerCase() !== boldAddr || u1.toLowerCase() !== usdcAddr) {
          throw new Error(`Curve BOLD/USDC pool coins (${u0}, ${u1}) do not match expected BOLD/USDC order`);
        }
        if (l0.toLowerCase() !== boldAddr || l1.toLowerCase() !== lusdAddr) {
          throw new Error(`Curve BOLD/LUSD pool coins (${l0}, ${l1}) do not match expected BOLD/LUSD order`);
        }
        return {
          oneMillionBoldQuoteUsdc: formatUnits(await client.readContract({
            address: boldUsdcPool,
            abi: ABI,
            functionName: "get_dy",
            args: [0n, 1n, 1_000_000n * WAD],
            blockNumber: block,
          }), 6),
          fiveMillionBoldQuoteUsdc: formatUnits(await client.readContract({
            address: boldUsdcPool,
            abi: ABI,
            functionName: "get_dy",
            args: [0n, 1n, 5_000_000n * WAD],
            blockNumber: block,
          }), 6),
          hundredThousandBoldQuoteLusd: formatUnits(await client.readContract({
            address: boldLusdPool,
            abi: ABI,
            functionName: "get_dy",
            args: [0n, 1n, 100_000n * WAD],
            blockNumber: block,
          }), 18),
        };
      };
      const recordedQuotes = await quotes(pin);
      const currentQuotes = await quotes(blockNumber);
      return {
        verdict: JSON.stringify(venueEvidence(current)) === JSON.stringify(venueEvidence(previous)) &&
          JSON.stringify(currentQuotes) === JSON.stringify(recordedQuotes) ? "holds" : "changed",
        recorded: {
          published: context.record.exposure.find((entry) => entry.label === "Measured DEX exit")!.detail,
          sourceBlock: pin.toString(),
          venues: venueEvidence(previous),
          ...recordedQuotes,
        },
        observed: { venues: venueEvidence(current), ...currentQuotes, staticPoolAssumption: true },
        reason: "Pinned static-pool quotes only: no arbitrage replenishment, multi-hop routing, or execution guarantee. Bounded census covers Curve BOLD/USDC, Curve BOLD/LUSD, and twelve Uniswap v3 pair/fee slots; balances and quotes are informational.",
      };
    },
  },
];

export default checks;
