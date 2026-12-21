import { toFunctionSelector } from "viem/utils";
import { requireChainlinkLatestRoundData } from "../../lib/chainlink-round-data";
import { decodeStrictAddressWord } from "../../lib/evm-abi-codec";
import { fetchEvmStorageAtBlock } from "../../lib/evm-rpc";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeBalanceOfCallData, encodeUint256 } from "../../lib/evm-selectors";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import { ERC4626_ASSET_SELECTOR, ERC4626_CONVERT_TO_ASSETS_SELECTOR, ERC4626_TOTAL_ASSETS_SELECTOR } from "./erc4626";
import {
  addressObservation, customObservation, executeEvmObservationPlan, pinnedBlockPlan, uint256Observation,
  type AnyEvmObservationField,
} from "../../lib/reserve-observation/evm-observation-plan";
import { fetchOnchainMulticall3, requireOnchainInput, verifiedFreshnessMetadata } from "./helpers";
import { EIP1967_IMPLEMENTATION_SLOT } from "../../lib/reserve-observation/onchain-identity";
import { compositionPctFromRaw } from "./slice-math";
import type { AdapterFn } from "./types";

const KEY = "saturn-susdat";
// Saturn V2 StakedUSDat and its two recognized-value modules at Ethereum block 26613851.
const VAULT = "0xd166337499e176bbc38a1fbd113ab144e5bd2df7";
const REMOTE = "0x9cd57d3685e6868cacaa8bdcaaf52cbdebf4fa25";
const IMPLEMENTATION = "0x2b7074cf6681382b70e239063931ebe83c0f4e0a";
const USDAT = "0x23238f20b894f29041f48d88ee91131c395aaa71";
const STRCON = "0xecabe1ff8a9e1dc55899cf58dac8497ece5ae84c";
const MODULE = "0x3c0f0b502aa7c2ed85620f7f52b8efb8049b1ecf";
const MIRROR = "0xa2cf4b9410cebcdceb3cff772ac0219f6d1105c9";
const ORACLE = "0x8201ff053bb7c96c10fb9611934c14142b2702de";
const PRIMARY = "0xc353ac4b425f818ad87e228bf816e15c2173ac07";
const REFERENCE = "0x67d4ae9f265270ae123c08d2657536771d19cd91";

function identity<const L extends string>(label: L, contract: string, data: string, expected: string) {
  return addressObservation({ label, contract, data, verify: (v) => v === expected ? null : `${label} identity drift` });
}

function decimals<const L extends string>(label: L, contract: string, expected: bigint) {
  return uint256Observation({ label, contract, data: DECIMALS_SELECTOR,
    verify: (value) => value === expected ? null : `${label} unit drift` });
}

function round<const L extends string>(label: L, contract: string) {
  return customObservation({ label, contract, data: LATEST_ROUND_DATA_SELECTOR, decode: (raw) => {
    if (raw.length !== 322) throw new Error("Malformed latestRoundData");
    const result = requireChainlinkLatestRoundData(raw, label);
    const answeredInRound = BigInt(`0x${raw.slice(-64)}`);
    if (!result.roundId || answeredInRound < result.roundId || answeredInRound >= 1n << 80n) {
      throw new Error("Incomplete price round");
    }
    return result;
  } });
}

export const fetchSaturnSusdatReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const { chain } = requireOnchainInput(config.inputs.primary, KEY);
  const deployments = { ethereum: VAULT, bsc: REMOTE, monad: REMOTE, xlayer: REMOTE };
  if (coin.id !== "susdat-saturn" || chain !== "ethereum" || coin.contracts?.length !== Object.keys(deployments).length ||
      Object.entries(deployments).some(([network, token]) => !coin.contracts?.some((c) =>
        c.chain === network && c.address.toLowerCase() === token && c.decimals === 18))) {
    throw new Error(`${KEY}: unreviewed vault deployment roster`);
  }

  const pin = await pinnedBlockPlan({ chain, signal, ctx, requireHash: true });
  const { number, timestamp, blockHash: stateBlockHash } = pin.observedBlock;
  if (!stateBlockHash || !Number.isSafeInteger(timestamp) || timestamp <= 0) throw new Error(`${KEY}: invalid block pin`);
  const slot = await runAdapterIo(pin.ctx, `${KEY}:implementation`, () =>
    fetchEvmStorageAtBlock(chain, VAULT, EIP1967_IMPLEMENTATION_SLOT, number, {
      signal, stateBlockHash, chainRpcs: pin.ctx.chainRpcs, timeoutMs: 10_000,
    }), { signal });
  if (decodeStrictAddressWord(slot) !== IMPLEMENTATION) throw new Error(`${KEY}: implementation unavailable or changed`);

  const observe = <const Fields extends readonly AnyEvmObservationField[]>(fields: Fields) =>
    executeEvmObservationPlan({
      adapterKey: KEY, fields,
      read: (calls) => fetchOnchainMulticall3({ chain, calls, stateBlockHash, signal, ctx: pin.ctx }),
    });
  const balance = encodeBalanceOfCallData(VAULT);
  const recognized = toFunctionSelector("recognizedValue()");
  const { values: v } = await observe([
    identity("asset", VAULT, ERC4626_ASSET_SELECTOR, USDAT),
    identity("module", VAULT, toFunctionSelector("strconModule()"), MODULE),
    identity("mirror", VAULT, toFunctionSelector("strcMirrorModule()"), MIRROR),
    identity("moduleVault", MODULE, toFunctionSelector("VAULT()"), VAULT),
    identity("note", MODULE, ERC4626_ASSET_SELECTOR, STRCON),
    identity("oracle", MODULE, toFunctionSelector("oracle()"), ORACLE),
    identity("oracleNote", ORACLE, toFunctionSelector("STRCON()"), STRCON),
    identity("primary", ORACLE, toFunctionSelector("primaryFeed()"), PRIMARY),
    identity("reference", ORACLE, toFunctionSelector("referenceFeed()"), REFERENCE),
    decimals("shareDecimals", VAULT, 18n), decimals("noteDecimals", STRCON, 18n),
    decimals("usdatDecimals", USDAT, 6n), decimals("oracleDecimals", ORACLE, 8n),
    decimals("primaryDecimals", PRIMARY, 8n), decimals("referenceDecimals", REFERENCE, 8n),
    round("price", PRIMARY), round("crossCheck", REFERENCE),
    uint256Observation({ label: "supply", contract: VAULT, data: TOTAL_SUPPLY_SELECTOR }),
    uint256Observation({ label: "nav", contract: VAULT, data: ERC4626_TOTAL_ASSETS_SELECTOR }),
    uint256Observation({ label: "cash", contract: USDAT, data: balance }),
    uint256Observation({ label: "recorded", contract: VAULT, data: toFunctionSelector("usdatBalance()") }),
    uint256Observation({ label: "unvested", contract: VAULT, data: toFunctionSelector("getUnvestedSurplus()") }),
    uint256Observation({ label: "notes", contract: STRCON, data: balance }),
    uint256Observation({ label: "accountedNotes", contract: MODULE, data: toFunctionSelector("balance()") }),
    uint256Observation({ label: "notePrice", contract: MODULE, data: toFunctionSelector("getPrice()") }),
    uint256Observation({ label: "noteValue", contract: MODULE, data: recognized }),
    uint256Observation({ label: "legacy", contract: MIRROR, data: recognized }),
  ]);
  if (v.price.updatedAt > timestamp || v.crossCheck.updatedAt > timestamp || v.notePrice !== v.price.answer ||
      v.notes !== v.accountedNotes || v.notes * v.notePrice / 10n ** 20n !== v.noteValue || v.legacy !== 0n) {
    throw new Error(`${KEY}: STRCon price, custody or module accounting mismatch`);
  }
  // Unswept vested surplus already belongs to shares. Donations and unvested cash do not.
  const vestedCash = v.cash - v.unvested;
  if (!v.supply || !v.nav || vestedCash < v.recorded || vestedCash + v.noteValue !== v.nav) {
    throw new Error(`${KEY}: incomplete vault accounting`);
  }
  // All issued shares include pending requests and CCIP escrow. Processed requests burn shares
  // and move USDat to the queue. Neither remote receipts nor queue cash are additional vault assets.
  const { values: { claim } } = await observe([uint256Observation({
    label: "claim", contract: VAULT, data: `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(v.supply)}`,
  })]);
  // ERC4626Upgradeable applies one virtual asset and 10^12 virtual shares, rounding down.
  if (!claim || claim !== v.supply * (v.nav + 1n) / (v.supply + 10n ** 12n) || v.nav - claim > 1n) {
    throw new Error(`${KEY}: full-supply conversion mismatch`);
  }

  return {
    slices: [
      { sourceKey: "saturn-susdat:strcon", name: "STRCon note tracking Strategy Stretch Preferred (STRC)",
        pct: compositionPctFromRaw(v.noteValue, v.nav, KEY), risk: "high" as const, assetClass: "tokenized-security" as const },
      { sourceKey: "saturn-susdat:usdat", name: "USDat cash buffer held by the Saturn sUSDat vault",
        pct: compositionPctFromRaw(vestedCash, v.nav, KEY), risk: "low" as const, assetClass: "stablecoin" as const,
        coinId: "usdat-saturn", depType: "collateral" as const },
    ].filter((row) => row.pct > 0),
    metadata: {
      ...verifiedFreshnessMetadata(Math.min(timestamp, v.price.updatedAt, v.crossCheck.updatedAt)),
      newestSourceTimestamp: timestamp,
      observedBlock: pin.observedBlock,
      details: {
        proofKind: "saturn-susdat-v2-vault", vault: VAULT, implementation: IMPLEMENTATION,
        freshnessSource: "oldest-strcon-price-round", primaryFeed: PRIMARY, referenceFeed: REFERENCE,
        shareSupplyRaw: v.supply.toString(), convertedSupplyRaw: claim.toString(), totalAssetsRaw: v.nav.toString(),
        usdatBalanceRaw: v.cash.toString(), recordedUsdatRaw: v.recorded.toString(), unvestedRaw: v.unvested.toString(),
        strconBalanceRaw: v.notes.toString(), strconPriceRaw: v.notePrice.toString(), recognizedValueRaw: v.noteValue.toString(),
        mirrorValueRaw: v.legacy.toString(), primaryUpdatedAt: v.price.updatedAt, referenceUpdatedAt: v.crossCheck.updatedAt,
      },
    },
  };
};
