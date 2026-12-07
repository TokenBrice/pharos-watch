import { decodeFunctionResult, encodeFunctionData, formatUnits, isHex, keccak256, parseAbi, sha256, stringToBytes, toHex, zeroAddress } from "viem";
import type { Address, Hex } from "viem";
import {
  memoizeRead,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckVerdict,
  type ScenarioDocument,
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
const univ3QuoteFigure = "EURCV per EURC, 1M sale at pin";

function recordedFigure(context: ScenarioCheckContext, label: string): string {
  const figure = context.record.keyFigures.find((entry) => entry.label === label)?.value;
  if (!figure) throw new Error(`Missing recorded key figure: ${label}`);
  return figure;
}

function recordedExposure(context: ScenarioCheckContext, label: string, expression: RegExp): string {
  const detail = context.record.exposure.find((entry) => entry.label === label)?.detail;
  const figure = detail?.match(expression)?.[1];
  if (!figure) throw new Error(`Cannot parse recorded exposure: ${label}`);
  return figure;
}

// Compare at the precision actually published, not to a duplicated exact pin
// balance. Integer rounding avoids floating-point loss on token base units.
function comparePublished(amount: bigint, figure: string, decimals = 6): ScenarioCheckVerdict {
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
    reason: "Compared at the published rounding precision; this is token inventory/quote drift, not a reserve solvency or cash-access verdict.",
  };
}

// Circle reprints "As of <date>" on its disclosure page every week; stripping
// that stamp keeps routine weekly refreshes at holds while any substantive edit
// to the page text or linked reports still reads changed.
const weeklyPage = "reserve-disclosures";
const weeklyStamp = /\bAs of [A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}\b/g;

function withoutWeeklyStamp(document: ScenarioDocument): ScenarioDocument {
  if (document.sourceId !== weeklyPage || !document.fingerprint || document.normalizedText === undefined) return document;
  const normalizedText = document.normalizedText.replace(weeklyStamp, "As of <weekly date>");
  return { ...document, normalizedText, fingerprint: { ...document.fingerprint, contentHash: `weekly-stamp-removed:${sha256(stringToBytes(normalizedText)).slice(2)}` } };
}

function weeklyDisclosureWatch(...args: Parameters<typeof scenarioDocumentWatch>): ScenarioCheck {
  const watch = scenarioDocumentWatch(...args);
  return {
    ...watch,
    run: (context) => watch.run(context.documentWatch ? {
      ...context,
      documentWatch: { recorded: context.documentWatch.recorded.map(withoutWeeklyStamp), fetched: context.documentWatch.fetched.map(withoutWeeklyStamp) },
    } : context),
  };
}

function baselineBlock(context: ScenarioCheckContext): bigint {
  const block = context.record.sources.find((entry) => entry.id === "eurc-token")?.block;
  if (block === undefined) throw new Error("No recorded EURC role baseline block");
  return BigInt(block);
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

async function readSlotAddress(context: ScenarioCheckContext, address: Address, slot: Hex, blockNumber: bigint, label: string): Promise<Address> {
  const { client } = requireScenarioChain(context);
  const storage = await client.getStorageAt({ address, slot, blockNumber });
  if (!storage || !/^0x0{24}[\da-f]{40}$/i.test(storage)) {
    throw new Error(`EURC ${label} slot did not return a complete address word`);
  }
  return `0x${storage.slice(-40).toLowerCase()}`;
}

async function codeBytes(context: ScenarioCheckContext, address: Address, blockNumber: bigint): Promise<number> {
  const { client } = requireScenarioChain(context);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || !isHex(code, { even: true })) {
    throw new Error(`Malformed or missing bytecode at ${address}, block ${blockNumber}`);
  }
  return (code.length - 2) / 2;
}

async function simulateCall(context: ScenarioCheckContext, account: Address, to: Address, data: Hex, blockNumber: bigint): Promise<"call succeeded" | "execution reverted"> {
  const { client } = requireScenarioChain(context);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

function controlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `eurc:1:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context);
    const token = scenarioSourceAddress(context.record, "eurc-token");
    const implementation = await readSlotAddress(context, token, implementationSlot, blockNumber, "implementation");
    const proxyAdmin = await readSlotAddress(context, token, adminSlot, blockNumber, "admin");
    const code = await client.getBytecode({ address: implementation, blockNumber });
    if (!isHex(code, { even: true }) || code === "0x") {
      throw new Error("EURC implementation runtime was empty or malformed");
    }
    const implementationHash = keccak256(code);
    const owner = (await client.readContract({ address: token, abi: eurcAbi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const masterMinter = (await client.readContract({ address: token, abi: eurcAbi, functionName: "masterMinter", blockNumber })).toLowerCase() as Address;
    const pauser = (await client.readContract({ address: token, abi: eurcAbi, functionName: "pauser", blockNumber })).toLowerCase() as Address;
    const blacklister = (await client.readContract({ address: token, abi: eurcAbi, functionName: "blacklister", blockNumber })).toLowerCase() as Address;
    const masterMinterCode = await client.getBytecode({ address: masterMinter, blockNumber });
    if (!isHex(masterMinterCode, { even: true }) || masterMinterCode === "0x") {
      throw new Error("EURC MasterMinter runtime was empty or malformed");
    }
    const masterMinterOwner = (await client.readContract({ address: masterMinter, abi: masterMinterAbi, functionName: "owner", blockNumber })).toLowerCase() as Address;
    const minterManager = (await client.readContract({ address: masterMinter, abi: masterMinterAbi, functionName: "getMinterManager", blockNumber })).toLowerCase() as Address;
    return {
      implementation,
      implementationHash,
      proxyAdmin,
      owner,
      masterMinter,
      masterMinterCodeHash: keccak256(masterMinterCode),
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
      const baseline = await controlPlane(context, baselineBlock(context));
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
      const recorded = await client.readContract({ address, abi: eurcAbi, functionName, blockNumber: baselineBlock(context) });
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
        proxyAdminCodeBytes: await codeBytes(context, plane.proxyAdmin, blockNumber),
        ownerCodeBytes: await codeBytes(context, plane.owner, blockNumber),
        masterMinterOwnerCodeBytes: await codeBytes(context, plane.masterMinterOwner, blockNumber),
        pauserCodeBytes: await codeBytes(context, plane.pauser, blockNumber),
        blacklisterCodeBytes: await codeBytes(context, plane.blacklister, blockNumber),
        upgradeSimulation: await simulateCall(context, plane.proxyAdmin, token, encodeFunctionData({ abi: eurcAbi, functionName: "upgradeTo", args: [plane.implementation] }), blockNumber),
        updateMasterMinterSimulation: await simulateCall(context, plane.owner, token, encodeFunctionData({ abi: eurcAbi, functionName: "updateMasterMinter", args: [probeAccount] }), blockNumber),
        configureControllerSimulation: await simulateCall(context, plane.masterMinterOwner, plane.masterMinter, encodeFunctionData({ abi: masterMinterAbi, functionName: "configureController", args: [probeAccount, probeAccount] }), blockNumber),
        pauseSimulation: await simulateCall(context, plane.pauser, token, encodeFunctionData({ abi: eurcAbi, functionName: "pause" }), blockNumber),
        blacklistSimulation: await simulateCall(context, plane.blacklister, token, encodeFunctionData({ abi: eurcAbi, functionName: "blacklist", args: [probeAccount] }), blockNumber),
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
      return comparePublished(amount, recordedFigure(context, "Ethereum token supply"));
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
      const verdict = comparePublished(totalSupplied, recordedFigure(context, "Aave V3 Ethereum supplied EURC"));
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
      const figure = recordedExposure(context, "Sampled pool inventory", /hold (\d+\.\d+M) EURC/);
      const verdict = comparePublished(amount, figure);
      return { ...verdict, observed: { totalEurc: formatUnits(amount, 6), holdings } };
    },
  },
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: univ3QuoteFigure },
    id: "eurc-univ3-eurcv-quote",
    label: "Uniswap V3 EURC/EURCV 0.01% static 1M sale quote",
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
      // EURCV uses 18 decimals; dividing by 1,000,000 EURC gives 24 effective decimals per EURC.
      return comparePublished(data[0], recordedFigure(context, univ3QuoteFigure), 24);
    },
  },
  {
    kind: "figure",
    recordField: { collection: "exposure", label: "Static exit quotes" },
    id: "eurc-univ4-usdc-quote",
    label: "Uniswap V4 EURC/USDC 0.03% static 1M EURC sale quote",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "eurc-token");
      const call = await client.call({
        to: scenarioSourceAddress(context.record, "uniswap-v4-quoter"),
        data: encodeFunctionData({
          abi: v4QuoteAbi,
          functionName: "quoteExactInputSingle",
          args: [[[token, usdc, 300, 6, zeroAddress], true, 1_000_000n * 10n ** 6n, "0x"]],
        }),
        blockNumber,
      });
      if (!call.data) return { verdict: "unavailable", reason: "Uniswap V4 Quoter returned no quote data" };
      const data = decodeFunctionResult({ abi: v4QuoteAbi, functionName: "quoteExactInputSingle", data: call.data });
      return comparePublished(data[0], recordedExposure(context, "Static exit quotes", /quotes (\d+\.\d+M) USDC/));
    },
  },
];

export default checks;
