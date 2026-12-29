import type { ChainlinkNavYieldConfig } from "./yield-config-registry";

export type { ChainlinkNavYieldConfig };

/** Chain, oracle address and age bound stay owned by each coin's `chainlink-nav` or `superstate-liquidity` reserve config. */
export const CHAINLINK_NAV_YIELD_CONFIGS: readonly ChainlinkNavYieldConfig[] = [
  { stablecoinId: "eutbl-spiko", cadence: "business-day", returnDenomination: "EUR", venueProtocol: "spiko" },
  { stablecoinId: "jaaa-janus-henderson-anemoy", cadence: "business-day", venueProtocol: "centrifuge" },
  { stablecoinId: "jtrsy-anemoy", cadence: "business-day", venueProtocol: "centrifuge" },
  { stablecoinId: "mf-one-midas", cadence: "business-day", venueProtocol: "midas-rwa" },
  { stablecoinId: "mglobal-midas-fasanara", cadence: "monthly-epoch", venueProtocol: "midas-rwa" },
  { stablecoinId: "mglo-midas-fasanara", cadence: "monthly-epoch", venueProtocol: "midas-rwa" },
  { stablecoinId: "tbill-openeden", cadence: "business-day", venueProtocol: "openeden-tbill" },
  { stablecoinId: "ustb-superstate", cadence: "business-day", venueProtocol: "invesco-ustb" },
  { stablecoinId: "ustbl-spiko", cadence: "business-day", venueProtocol: "spiko" },
];

/**
 * Operator-approved Chainlink NAV headline feeds (#2936, 2026-12-29).
 * Every enabled coin carries its matching business-day or monthly-epoch
 * `onchain:<id>` freshness entry in `shared/lib/yield-source-cadence.ts`.
 */
export const CHAINLINK_NAV_YIELD_ENABLED_IDS: ReadonlySet<string> = new Set([
  "eutbl-spiko",
  "jaaa-janus-henderson-anemoy",
  "jtrsy-anemoy",
  "mf-one-midas",
  "mglobal-midas-fasanara",
  "mglo-midas-fasanara",
  "tbill-openeden",
  "ustb-superstate",
  "ustbl-spiko",
]);
