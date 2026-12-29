import { describe, expect, it } from "vitest";
import { CRON_INTERVALS } from "../cron-jobs";
import {
  CHAINLINK_NAV_BUSINESS_DAY_SOURCE_KEYS,
  CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS,
  getYieldSourceProducerCadenceMs,
  isMonthlyEpochYieldSource,
  isSupplementalOnchainSource,
  MONTHLY_EPOCH_MAX_SPACING_SEC,
  MONTHLY_EPOCH_MIN_SPACING_SEC,
} from "../yield-source-cadence";

const DAY_MS = 86_400_000;

describe("getYieldSourceProducerCadenceMs", () => {
  it("resolves each source class to its producer cadence", () => {
    expect(getYieldSourceProducerCadenceMs("defillama", "defillama:pool")).toBe(CRON_INTERVALS["sync-yield-data"] * 1000);
    expect(getYieldSourceProducerCadenceMs("onchain", "erc4626:vault")).toBe(CRON_INTERVALS["sync-yield-data"] * 1000);
    expect(getYieldSourceProducerCadenceMs("protocol-api", "protocol-api:ethena")).toBe(
      CRON_INTERVALS["sync-yield-supplemental"] * 1000,
    );
    expect(getYieldSourceProducerCadenceMs("onchain", "compound-v3:usdc")).toBe(
      CRON_INTERVALS["sync-yield-supplemental"] * 1000,
    );
    expect(getYieldSourceProducerCadenceMs("onchain", "sparklend-onchain:ethereum:0xabc")).toBe(
      CRON_INTERVALS["sync-yield-supplemental"] * 1000,
    );
    expect(getYieldSourceProducerCadenceMs("onchain", "hyperlend-onchain:hyperevm:0xabc")).toBe(
      CRON_INTERVALS["sync-yield-supplemental"] * 1000,
    );
    expect(getYieldSourceProducerCadenceMs("protocol-api", "protocol-api:pendle:abc")).toBe(DAY_MS);
    expect(getYieldSourceProducerCadenceMs("protocol-api", "protocol-api:hashnote-usyc")).toBe(DAY_MS);
    expect(getYieldSourceProducerCadenceMs("onchain", "onchain:earnusd-lido")).toBe(DAY_MS);
    expect(getYieldSourceProducerCadenceMs("onchain", "onchain:ustb-superstate")).toBe(DAY_MS);
    expect(getYieldSourceProducerCadenceMs("onchain", "onchain:aa-falconx-mev-capital")).toBe(30 * DAY_MS);
    expect(getYieldSourceProducerCadenceMs("onchain", "linked-variant:aa-falconx-mev-capital:onchain:aa-falconx-mev-capital")).toBe(30 * DAY_MS);
    expect(getYieldSourceProducerCadenceMs("price-derived")).toBe(DAY_MS);
    expect(getYieldSourceProducerCadenceMs("rate-derived")).toBe(DAY_MS);
    expect(CHAINLINK_NAV_BUSINESS_DAY_SOURCE_KEYS.has("onchain:ustb-superstate")).toBe(true);
    expect(CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS.has("onchain:aa-falconx-mev-capital")).toBe(true);
    expect(isMonthlyEpochYieldSource("onchain", "onchain:aa-falconx-mev-capital")).toBe(true);
    expect(isMonthlyEpochYieldSource("onchain", "linked-variant:aa-falconx-mev-capital:onchain:aa-falconx-mev-capital")).toBe(true);
    expect(isMonthlyEpochYieldSource("onchain", "onchain:ustb-superstate")).toBe(false);
    expect(MONTHLY_EPOCH_MIN_SPACING_SEC).toBe(15 * 86_400);
    expect(MONTHLY_EPOCH_MAX_SPACING_SEC).toBe(45 * 86_400);
    expect(isSupplementalOnchainSource("sparklend-onchain:ethereum:0x123")).toBe(true);
    expect(isSupplementalOnchainSource("hyperlend-onchain:hyperevm:0x123")).toBe(true);
  });
});
