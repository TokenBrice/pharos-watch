export const CHAINLINK_L2_SEQUENCER_UPTIME_FEEDS: Readonly<Partial<Record<string, string>>> = {
  arbitrum: "0xFdB631F5EE196F0ed6FAa767959853A9F217697D",
  base: "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433",
};
export const CHAINLINK_L2_SEQUENCER_GRACE_PERIOD_SEC = 3600;
export const CHAINLINK_MARKET_FRESH_MAX_AGE_SEC = 1800;
export const CHAINLINK_MARKET_HEARTBEAT_GRACE_SEC = 300;
export { CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC } from "../types/price";
export const CHAINLINK_MARKET_BLOCK_MAX_AGE_SEC = 300;

export interface ChainlinkMarketFeedConfig {
  stablecoinId: string;
  chainId: string;
  proxyAddress: string;
  decimals: number;
  heartbeatSec: number;
  deviationBps: number;
}

function feed(
  stablecoinId: string,
  chainId: string,
  proxyAddress: string,
  decimals: number,
  heartbeatSec: number,
  deviationBps: number,
): ChainlinkMarketFeedConfig {
  return { stablecoinId, chainId, proxyAddress, decimals, heartbeatSec, deviationBps };
}

// Chainlink Reference Data Directory, 2026-12-27. One token/USD proxy per asset.
// FRAX.OLD is Legacy Frax Dollar, OPENUSD is Open USD and MUSD is MetaMask USD.
export const CHAINLINK_MARKET_FEEDS: readonly ChainlinkMarketFeedConfig[] = [
  feed("usdc-circle", "polygon", "0xfE4A8cc5b5B2366C1B58Bea3858e81843581b2F7", 8, 27, 0.5),
  feed("usdt-tether", "polygon", "0x0A6513e40db6EB1b165753AD52E80663aeA50545", 8, 27, 0.5),
  feed("dai-makerdao", "polygon", "0x4746DeC9e833A82EC7C2C1356372CcF2cfcD2F3D", 8, 27, 1),
  feed("paxg-paxos", "polygon", "0x0f6914d8e7e1214CDb3A4C6fbf729b75C69DF608", 8, 27, 5),
  feed("tusd-trueusd", "bsc", "0xa3334A9762090E827413A7495AfeCE76F41dFc06", 8, 900, 30),
  feed("lisusd-lista", "bsc", "0x3f5fc2cb37dA3B351F7EF968d72bE2eC3e1da08e", 8, 86400, 50),
  feed("usd1-world-liberty-financial", "arbitrum", "0xcAc0138592090762385CCB7bb94C9401F734Eb30", 8, 1755, 30),
  feed("usdai-usd-ai", "arbitrum", "0xF3d6b05E69918d71807Ab005791daCcEC5de8C78", 8, 86400, 50),
  feed("eurc-circle", "base", "0x9867186e52d2F1C2c565CDA6E747101Fa56501e0", 8, 3600, 10),
  feed("usde-ethena", "base", "0x790181e93e9F4Eedb5b864860C12e4d2CffFe73B", 8, 3600, 10),
  feed("usat-tether", "avalanche", "0x427BACc4ca846F510fDa2A2450d029DCF281625b", 8, 86400, 50),
  feed("frax-frax", "ethereum", "0xB9E1E3A9feFf48998E45Fa90847ed4D467E8BcfD", 8, 3600, 100),
  feed("pyusd-paypal", "ethereum", "0x8f1dF6D7F2db73eECE86a18b4381F4707b918FB1", 8, 86400, 30),
  feed("rlusd-ripple", "ethereum", "0x26C46B7aD0012cA71F2298ada567dC9Af14E7f2A", 8, 86400, 30),
  feed("usdg-paxos", "ethereum", "0x14f0737d6b705259e521EA6E9E3506AC78dBd311", 8, 86400, 25),
  feed("ausd-agora", "ethereum", "0xB00341502DfEA6Ced8A5786b4059d29dA5E4D1FD", 18, 86400, 50),
  feed("crvusd-curve", "ethereum", "0xEEf0C605546958c1f899b6fB336C20671f9cD49F", 8, 86400, 50),
  feed("usdtb-ethena", "ethereum", "0x66704DAD467A7cA508B3be15865D9B9F3E186c90", 8, 86400, 50),
  feed("usdf-falcon", "ethereum", "0xb177857a1799aA5F7fEb5799Fdf12CbE8fdF78B1", 8, 86400, 50),
  feed("frxusd-frax", "ethereum", "0x9B4a96210bc8D9D55b1908B465D8B0de68B7fF83", 8, 86400, 50),
  feed("gho-aave", "ethereum", "0x3f12643D3f6f874d39C2a4c9f2Cd6f2DbAC877FC", 8, 86400, 50),
  feed("lusd-liquity", "ethereum", "0x3D7aE7E594f2f2091Ad8798313450130d0Aba3a0", 8, 86400, 100),
  feed("usds-sky", "ethereum", "0xfF30586cD0F29eD462364C7e81375FC0C71219b1", 8, 82800, 30),
  feed("ousd-open-standard", "ethereum", "0xaf0311CCc42d22D2624fEC8024119cb71bBc7418", 8, 86400, 50),
  feed("dola-inverse-finance", "ethereum", "0xE33592594f72Cc7ec8a05788be8E8455746C3a32", 8, 86400, 50),
  feed("fdusd-first-digital", "ethereum", "0xfAA9147190c2C2cc5B8387B4f49016bDB3380572", 8, 86400, 30),
  feed("musd-metamask", "ethereum", "0xc90E3460424fb8ea79775089E9053113FEE34Ed0", 8, 86400, 50),
  feed("u-united-stables", "ethereum", "0xF6351B2dCF0110E76c71C1d319Af2f410454B6f3", 18, 86400, 50),
  feed("usd0-usual", "ethereum", "0x7e891DEbD8FA0A4Cf6BE58Ddff5a8ca174FebDCB", 8, 86400, 50),
  feed("usdp-paxos", "ethereum", "0x09023c0DA49Aaf8fc3fA3ADF34C6A7016D38D5e3", 8, 86400, 100),
];

export const CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY = "oracle:chainlink-polygon-usdc";
export const CHAINLINK_MARKET_FEED_BY_ID = new Map(CHAINLINK_MARKET_FEEDS.map(feed => [feed.stablecoinId, feed]));

function proxyKey(feed: ChainlinkMarketFeedConfig): string {
  return `oracle:chainlink:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
}

export function chainlinkMarketUpstreamKey(feed: ChainlinkMarketFeedConfig): string {
  return feed.chainId === "polygon" && feed.stablecoinId === "usdc-circle"
    ? CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY : proxyKey(feed);
}

const oracleKeys = new Set([CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY, ...CHAINLINK_MARKET_FEEDS.map(proxyKey)]);

export function isCanonicalChainlinkOracleKey(key: unknown): key is string {
  return typeof key === "string" && oracleKeys.has(key);
}
