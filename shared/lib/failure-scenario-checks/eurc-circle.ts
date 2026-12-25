import { decodeFunctionResult, encodeFunctionData, formatUnits, keccak256, parseAbi, sha256, stringToBytes, toHex, zeroAddress } from "viem";
import type { Address } from "viem";
import {
  comparePublishedFigure,
  memoizeRead,
  readScenarioCodeBytes,
  readScenarioCodeHash,
  readScenarioStoredAddress,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioNormalizedDocumentWatch,
  scenarioRecordedExposureMatch,
  scenarioRecordedFigure,
  scenarioSourceAddress,
  scenarioSourceBlock,
  simulateScenarioCall,
  type ScenarioCheck,
  type ScenarioCheckContext,
} from "./context";

const eurcAbi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function owner() view returns (address)",
  "function masterMinter() view returns (address)",
  "function blacklister() view returns (address)",
  "function pauser() view returns (address)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address) view returns (bool)",
  "function upgradeTo(address)",
  "function updateMasterMinter(address)",
  "function pause()",
  "function blacklist(address)",
]);
const masterMinterAbi = parseAbi([
  "function owner() view returns (address)",
  "function getMinterManager() view returns (address)",
  "function configureController(address,address)",
]);
const aavePoolAbi = parseAbi([
  "function getReserveData(address asset) view returns (uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt)",
]);
const poolAbi = parseAbi([
  "function fee() view returns (uint24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);
const quoteAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const v4QuoteAbi = parseAbi([
  "function quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes)) returns (uint256,uint256)",
]);

const usdc: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const eurcv: Address = "0x5f7827fdeb7c20b443265fc2f40845b715385ff2";
const probeAccount: Address = "0x00000000000000000000000000000000000a77ac";
const implementationSlot = keccak256(toHex("org.zeppelinos.proxy.implementation"));
const adminSlot = keccak256(toHex("org.zeppelinos.proxy.admin"));
const reviewedImplementationHash = "0xcdfb7d322961af3acae7a8f7ee8b69c205b36f576cc5b077f170c7eb8ecbe3ea";
const univ3QuoteFigure = "USDC for 1M EURC, Uniswap V3 0.05%";

const publishedComparisonReason =
  "Compared at the published rounding precision; this is token inventory/quote drift, not a reserve solvency or cash-access verdict.";

const comparePublished = (amount: bigint, figure: string, decimals = 6) =>
  comparePublishedFigure(amount, figure, decimals, formatUnits, publishedComparisonReason);

// Circle reprints "As of <date>" on its disclosure page every week; stripping
// that stamp keeps routine weekly refreshes at holds while any substantive edit
// to the page text or linked reports still reads changed.
const weeklyPage = "reserve-disclosures";
const weeklyStamp = /\bAs of [A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}\b/g;

function weeklyDisclosureWatch(...args: Parameters<typeof scenarioDocumentWatch>): ScenarioCheck {
  return scenarioNormalizedDocumentWatch(
    {
      sourceId: weeklyPage,
      pattern: weeklyStamp,
      replacement: "As of <weekly date>",
      hashPrefix: "weekly-stamp-removed",
      hashText: (normalizedText) => sha256(stringToBytes(normalizedText)).slice(2),
    },
    ...args,
  );
}

function controlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `eurc:1:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context);
    const token = scenarioSourceAddress(context.record, "eurc-token");
    const implementation = await readScenarioStoredAddress(context, 1, token, implementationSlot, blockNumber);
    const proxyAdmin = await readScenarioStoredAddress(context, 1, token, adminSlot, blockNumber);
    const implementationHash = await readScenarioCodeHash(context, 1, implementation, blockNumber, keccak256);
    const owner = (await client.readContract({ address: token, abi: eurcAbi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const masterMinter = (await client.readContract({ address: token, abi: eurcAbi, functionName: "masterMinter", blockNumber })).toLowerCase() as Address;
    const pauser = (await client.readContract({ address: token, abi: eurcAbi, functionName: "pauser", blockNumber })).toLowerCase() as Address;
    const blacklister = (await client.readContract({ address: token, abi: eurcAbi, functionName: "blacklister", blockNumber })).toLowerCase() as Address;
    const masterMinterCodeHash = await readScenarioCodeHash(context, 1, masterMinter, blockNumber, keccak256);
    const masterMinterOwner = (await client.readContract({ address: masterMinter, abi: masterMinterAbi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const minterManager = (await client.readContract({ address: masterMinter, abi: masterMinterAbi, functionName: "getMinterManager", blockNumber })).toLowerCase() as Address;
    return {
      implementation,
      implementationHash,
      proxyAdmin,
      owner,
      masterMinter,
      masterMinterCodeHash,
      masterMinterOwner,
      minterManager,
      pauser,
      blacklister,
    };
  });
}

const checks: readonly ScenarioCheck[] = [
  weeklyDisclosureWatch("bank-cash-exposure", "Reserve bank cash composition and settlement access",
    [{ sourceId: "reserve-examination", publisher: "Deloitte / Circle" }, { sourceId: weeklyPage, publisher: "Circle" }],
    "The weekly \"As of\" stamp is ignored, so a routine refresh reads holds. A newly linked examination changes the page text and reads changed: open it, repoint reserve-examination at it, and check whether EURC reserves remain predominantly bank deposits."),
  scenarioDocumentWatch("mica-redemption-terms", "Circle Europe MiCA white paper, EEA terms, redemption policy and EURC terms",
    [
      { sourceId: "mica-whitepaper", publisher: "Circle France" },
      { sourceId: "eea-terms", publisher: "Circle France" },
      { sourceId: "mica-redemption", publisher: "Circle France" },
      { sourceId: "eurc-terms", publisher: "Circle" },
    ],
    "Recheck MiCA Article 55 Recovery and Redemption Plan gates, French Deposit Guarantee Scheme exclusions, SEPA retail timelines, and non-EEA redemption eligibility when any document changes."),
  weeklyDisclosureWatch("named-bank-exposure", "Named EEA reserve banks and replacement liquidity",
    [
      { sourceId: weeklyPage, publisher: "Circle" },
      { sourceId: "mica-whitepaper", publisher: "Circle France" },
      { sourceId: "quarterly-filing", publisher: "Circle / SEC" },
    ],
    "The weekly \"As of\" stamp is ignored, so a routine refresh reads holds and an edit to the page text, such as bank-level detail, reads changed. Compare the latest disclosures, white paper financial figures, and newest quarterly or annual filing with tested replacement liquidity and euro payout capacity during a joint reserve-bank outage. At each re-pin, check EDGAR for the newest 10-Q or 10-K and repoint quarterly-filing."),
  scenarioDocumentWatch("standing-backstop", "Binding standing EEA reserve-access or deposit-insurance backstop",
    [
      { sourceId: "eea-terms", publisher: "Circle France" },
      { sourceId: "mica-whitepaper", publisher: "Circle France" },
      { sourceId: "quarterly-filing", publisher: "Circle / SEC" },
    ],
    "Review the latest FDGS exclusion, MiCA white paper insolvency and capital disclosures, and Circle Group SEC filings for any binding standing commitment covering timely euro payout during a reserve-bank outage."),
  {
    id: "eurc-transfer-implementation",
    label: "EURC FiatTokenV2_2 implementation, runtime and control-plane configuration",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const expectedImplementation = scenarioSourceAddress(context.record, "eurc-implementation").toLowerCase();
      const expectedToken = scenarioSourceAddress(context.record, "eurc-token").toLowerCase();
      const current = await controlPlane(context, blockNumber);
      const baseline = await controlPlane(context, scenarioSourceBlock(context, "eurc-token"));
      if (current.implementation !== expectedImplementation) {
        return { verdict: "changed", observed: current.implementation, recorded: expectedImplementation, reason: "EURC implementation pointer changed" };
      }
      if (current.implementationHash !== reviewedImplementationHash) {
        return { verdict: "changed", observed: current.implementationHash, recorded: reviewedImplementationHash, reason: "EURC implementation runtime bytecode changed" };
      }
      if (current.minterManager !== expectedToken) {
        return { verdict: "changed", observed: current.minterManager, recorded: expectedToken, reason: "EURC MasterMinter no longer targets the recorded EURC proxy" };
      }
      const pick = (plane: Awaited<ReturnType<typeof controlPlane>>) => ({
        implementation: plane.implementation,
        implementationHash: plane.implementationHash,
        proxyAdmin: plane.proxyAdmin,
        owner: plane.owner,
        masterMinter: plane.masterMinter,
        masterMinterCodeHash: plane.masterMinterCodeHash,
        masterMinterOwner: plane.masterMinterOwner,
      });
      const observed = pick(current);
      const recorded = pick(baseline);
      return {
        verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
        observed,
        recorded,
      };
    },
  },
  ...(["blacklister", "pauser", "paused"] as const).map((functionName): ScenarioCheck => ({
    kind: "observation",
    id: `eurc-${functionName}`,
    label: `EURC ${functionName}`,
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const address = scenarioSourceAddress(context.record, "eurc-token");
      const recorded = await client.readContract({ address, abi: eurcAbi, functionName, blockNumber: scenarioSourceBlock(context, "eurc-token") });
      const observed = await client.readContract({ address, abi: eurcAbi, functionName, blockNumber });
      const normalizedRecorded = typeof recorded === "string" ? recorded.toLowerCase() : recorded;
      const normalizedObserved = typeof observed === "string" ? observed.toLowerCase() : observed;
      return { verdict: normalizedRecorded === normalizedObserved ? "holds" : "changed", observed, recorded };
    },
  })),
  {
    kind: "observation",
    id: "eurc-control-plane-codeless",
    label: "EURC proxyAdmin, owner, MasterMinter owner, pauser and blacklister code sizes and direct calls",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const plane = await controlPlane(context, blockNumber);
      const observed = {
        proxyAdminCodeBytes: await readScenarioCodeBytes(context, 1, plane.proxyAdmin, blockNumber),
        ownerCodeBytes: await readScenarioCodeBytes(context, 1, plane.owner, blockNumber),
        masterMinterOwnerCodeBytes: await readScenarioCodeBytes(context, 1, plane.masterMinterOwner, blockNumber),
        pauserCodeBytes: await readScenarioCodeBytes(context, 1, plane.pauser, blockNumber),
        blacklisterCodeBytes: await readScenarioCodeBytes(context, 1, plane.blacklister, blockNumber),
        upgradeSimulation: await simulateScenarioCall(context, 1, plane.proxyAdmin, token, encodeFunctionData({ abi: eurcAbi, functionName: "upgradeTo", args: [plane.implementation] }), blockNumber),
        updateMasterMinterSimulation: await simulateScenarioCall(context, 1, plane.owner, token, encodeFunctionData({ abi: eurcAbi, functionName: "updateMasterMinter", args: [probeAccount] }), blockNumber),
        configureControllerSimulation: await simulateScenarioCall(context, 1, plane.masterMinterOwner, plane.masterMinter, encodeFunctionData({ abi: masterMinterAbi, functionName: "configureController", args: [probeAccount, probeAccount] }), blockNumber),
        pauseSimulation: await simulateScenarioCall(context, 1, plane.pauser, token, encodeFunctionData({ abi: eurcAbi, functionName: "pause" }), blockNumber),
        blacklistSimulation: await simulateScenarioCall(context, 1, plane.blacklister, token, encodeFunctionData({ abi: eurcAbi, functionName: "blacklist", args: [probeAccount] }), blockNumber),
      };
      const recorded = {
        proxyAdminCodeBytes: 0,
        ownerCodeBytes: 0,
        masterMinterOwnerCodeBytes: 0,
        pauserCodeBytes: 0,
        blacklisterCodeBytes: 0,
        upgradeSimulation: "call succeeded",
        updateMasterMinterSimulation: "call succeeded",
        configureControllerSimulation: "call succeeded",
        pauseSimulation: "call succeeded",
        blacklistSimulation: "call succeeded",
      };
      return {
        verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
        observed,
        recorded,
        reason: "Verifies via read-only eth_call that Ethereum EURC's five chain-local control seats remain code-empty accounts with immediate execution and no on-chain delay.",
      };
    },
  },
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum token supply" },
    id: "eurc-ethereum-supply",
    label: "Ethereum EURC total supply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const amount = await client.readContract({ address: scenarioSourceAddress(context.record, "eurc-token"), abi: eurcAbi, functionName: "totalSupply", blockNumber });
      return comparePublished(amount, scenarioRecordedFigure(context, "Ethereum token supply"));
    },
  },
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Aave V3 Ethereum supplied EURC" },
    id: "eurc-aave-supply",
    label: "Aave V3 Ethereum aEthEURC total supply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const expectedAToken = scenarioSourceAddress(context.record, "aave-aeurc");
      const reserve = await client.readContract({ address: scenarioSourceAddress(context.record, "aave-pool"), abi: aavePoolAbi, functionName: "getReserveData", args: [token], blockNumber });
      const aToken = reserve[8];
      if (aToken.toLowerCase() !== expectedAToken.toLowerCase()) {
        return { verdict: "changed", observed: aToken, recorded: expectedAToken, reason: "Aave V3 EURC aToken address changed" };
      }
      const totalSupplied = await client.readContract({ address: aToken, abi: eurcAbi, functionName: "totalSupply", blockNumber });
      const verdict = comparePublished(totalSupplied, scenarioRecordedFigure(context, "Aave V3 Ethereum supplied EURC"));
      return { ...verdict, observed: { aToken, suppliedEurc: formatUnits(totalSupplied, 6) } };
    },
  },
  {
    kind: "observation",
    id: "eurc-aave-exit-controls",
    label: "Aave V3 aEthEURC blacklist state and collateral parameters",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const reserve = await client.readContract({ address: scenarioSourceAddress(context.record, "aave-pool"), abi: aavePoolAbi, functionName: "getReserveData", args: [token], blockNumber });
      const aToken = reserve[8];
      const configuration = reserve[0];
      const ltvBps = Number(configuration & 0xffffn);
      const liquidationThresholdBps = Number((configuration >> 16n) & 0xffffn);
      const blacklisted = await client.readContract({ address: token, abi: eurcAbi, functionName: "isBlacklisted", args: [aToken], blockNumber });
      const idleEurc = await client.readContract({ address: token, abi: eurcAbi, functionName: "balanceOf", args: [aToken], blockNumber });
      return {
        verdict: !blacklisted && ltvBps === 0 && liquidationThresholdBps === 7800 ? "holds" : "changed",
        observed: { aToken, blacklisted, ltvBps, liquidationThresholdBps, idleEurc: formatUnits(idleEurc, 6) },
        recorded: { blacklisted: false, ltvBps: 0, liquidationThresholdBps: 7800 },
        reason: context.record.exposure.find((entry) => entry.label === "Aave V3 Ethereum exposure")?.detail,
      };
    },
  },
  {
    kind: "figure",
    recordField: { collection: "exposure", label: "Sampled pool inventory" },
    id: "eurc-sampled-pool-inventory",
    label: "Two sampled Uniswap V3 pool EURC holdings",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const addresses = ["univ3-eurcv", "univ3-usdc"].map((id) => scenarioSourceAddress(context.record, id));
      let amount = 0n;
      const holdings: Record<string, string> = {};
      for (const address of addresses) {
        const balance = await client.readContract({ address: token, abi: eurcAbi, functionName: "balanceOf", args: [address], blockNumber });
        amount += balance;
        holdings[address] = formatUnits(balance, 6);
      }
      const figure = scenarioRecordedExposureMatch(context, "Sampled pool inventory", /hold (\d+\.\d+M) EURC/);
      const verdict = comparePublished(amount, figure);
      return { ...verdict, observed: { totalEurc: formatUnits(amount, 6), holdings } };
    },
  },
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: univ3QuoteFigure },
    id: "eurc-univ3-usdc-quote",
    label: "Uniswap V3 EURC/USDC 0.05% static 1M EURC sale quote",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const pool = scenarioSourceAddress(context.record, "univ3-usdc");
      const token0 = await client.readContract({ address: pool, abi: poolAbi, functionName: "token0", blockNumber });
      const token1 = await client.readContract({ address: pool, abi: poolAbi, functionName: "token1", blockNumber });
      if (![token0, token1].some((entry) => entry.toLowerCase() === token.toLowerCase()) || ![token0, token1].some((entry) => entry.toLowerCase() === usdc)) {
        return { verdict: "changed", observed: [token0, token1], recorded: [token, usdc], reason: "Recorded EURC/USDC pool token pair changed" };
      }
      const fee = await client.readContract({ address: pool, abi: poolAbi, functionName: "fee", blockNumber });
      const call = await client.call({
        to: scenarioSourceAddress(context.record, "uniswap-quoter"),
        data: encodeFunctionData({
          abi: quoteAbi,
          functionName: "quoteExactInputSingle",
          args: [{ tokenIn: token, tokenOut: usdc, amountIn: 1_000_000n * 10n ** 6n, fee, sqrtPriceLimitX96: 0n }],
        }),
        blockNumber,
      });
      if (!call.data) return { verdict: "unavailable", reason: "Uniswap QuoterV2 returned no quote data" };
      const data = decodeFunctionResult({ abi: quoteAbi, functionName: "quoteExactInputSingle", data: call.data });
      return comparePublished(data[0], scenarioRecordedFigure(context, univ3QuoteFigure));
    },
  },
  {
    kind: "figure",
    recordField: { collection: "exposure", label: "Static exit quotes" },
    id: "eurc-univ3-eurcv-quote",
    label: "Uniswap V3 EURC/EURCV 0.01% static 1M EURC sale quote",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const pool = scenarioSourceAddress(context.record, "univ3-eurcv");
      const token0 = await client.readContract({ address: pool, abi: poolAbi, functionName: "token0", blockNumber });
      const token1 = await client.readContract({ address: pool, abi: poolAbi, functionName: "token1", blockNumber });
      if (![token0, token1].some((entry) => entry.toLowerCase() === token.toLowerCase()) || ![token0, token1].some((entry) => entry.toLowerCase() === eurcv)) {
        return { verdict: "changed", observed: [token0, token1], recorded: [token, eurcv], reason: "Recorded EURC/EURCV pool token pair changed" };
      }
      const fee = await client.readContract({ address: pool, abi: poolAbi, functionName: "fee", blockNumber });
      const call = await client.call({
        to: scenarioSourceAddress(context.record, "uniswap-quoter"),
        data: encodeFunctionData({
          abi: quoteAbi,
          functionName: "quoteExactInputSingle",
          args: [{ tokenIn: token, tokenOut: eurcv, amountIn: 1_000_000n * 10n ** 6n, fee, sqrtPriceLimitX96: 0n }],
        }),
        blockNumber,
      });
      if (!call.data) return { verdict: "unavailable", reason: "Uniswap QuoterV2 returned no quote data" };
      const data = decodeFunctionResult({ abi: quoteAbi, functionName: "quoteExactInputSingle", data: call.data });
      return comparePublished(data[0], scenarioRecordedExposureMatch(context, "Static exit quotes", /quotes (\d+\.\d+[kM]) EURCV/), 18);
    },
  },
  {
    kind: "figure",
    recordField: { collection: "exposure", label: "Static exit quotes" },
    id: "eurc-univ4-usdc-quote",
    label: "Uniswap V4 EURC/USDC 0.03% static 250k EURC sale quote",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const call = await client.call({
        to: scenarioSourceAddress(context.record, "uniswap-v4-quoter"),
        data: encodeFunctionData({
          abi: v4QuoteAbi,
          functionName: "quoteExactInputSingle",
          args: [[[token, usdc, 300, 6, zeroAddress], true, 250_000n * 10n ** 6n, "0x"]],
        }),
        blockNumber,
      });
      if (!call.data) return { verdict: "unavailable", reason: "Uniswap V4 Quoter returned no quote data" };
      const data = decodeFunctionResult({ abi: v4QuoteAbi, functionName: "quoteExactInputSingle", data: call.data });
      return comparePublished(data[0], scenarioRecordedExposureMatch(context, "Static exit quotes", /quotes (\d+\.\d+[kM]) USDC/));
    },
  },
];

export default checks;
