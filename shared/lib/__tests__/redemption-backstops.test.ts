import { describe, expect, it } from "vitest";
import { resolveCapacitySemantics } from "../redemption-backstop-confidence";
import {
  getRedemptionBackstopConfig,
  resolveReviewedRedemptionSettlement,
  resolveV9RedemptionRouteCostBpsAtNotional,
} from "../redemption-backstops";
import {
  resolveDefaultHolderEligibility,
  resolveRedemptionCostBpsAtNotional,
  cloneRedemptionBackstopConfig,
  resolveV9RedemptionRouteCostBpsAtNotional as resolveConfiguredRouteCostBpsAtNotional,
} from "../redemption-backstop-configs/shared";
import { getLiveReserveAdapterDefinition } from "../live-reserve-adapters";
import { TRACKED_META_BY_ID } from "../stablecoins/registry";
import { REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS } from "../../data/coverage-dispositions/redemption-coverage-dispositions";
import { RedemptionBackstopConfigSchema } from "../redemption-backstop-configs/schema";
import { resolveReviewedRedemptionSettlementDelay } from "../redemption-backstop-configs/settlement";
import { COVERAGE_AND_STABLECOIN_AUDIT_OFFCHAIN_CONFIGS as familyConfigs } from "../redemption-backstop-configs/offchain-issuer/coverage-and-stablecoin-audit";
import { resolveReviewedRouteSuspension } from "../redemption-route-suspension";

describe("getRedemptionBackstopConfig", () => {
  it.each(["dllr-sovryn", "xusd-babelfish"])("keeps %s conversions suspended", (id) => {
    expect(getRedemptionBackstopConfig(id)).toMatchObject({
      routeStatus: "suspended",
      routeSuspension: { routeId: `redemption:${id}:basket-redeem`, reviewedAt: "2026-11-12" },
    });
  });

  it("keeps Solomon's composite path unconfigured with its sourced disposition", () => {
    const id = "usdv-solomon-v2";
    expect(getRedemptionBackstopConfig(id)).toBeNull();
    const review = REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS.filter((row) => row.id === id);
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ disposition: "defer", reasonCode: "issuer-terms-missing", reviewedDate: "2026-10-11" });
    expect(review[0]!.evidenceUrls).toContain("https://raw.githubusercontent.com/SolomonLabs/chancery/main/spec/04_Settlement_Pathways_and_Permissions.md");
    expect(review[0]!.evidenceNeeded).toMatch(/capacity|liquidity/);
    expect(review[0]!.evidenceNeeded).toMatch(/fees|deductions/);
    expect(review[0]!.evidenceNeeded).toMatch(/settlement|completion/);
  });

  it("tracks Initia's USDC.inj output with capacity unquantified", () => {
    expect(getRedemptionBackstopConfig("iusd-initia")).toMatchObject({
      outputAssets: ["usdc-circle"],
      v9RouteReviewTerms: { scoringDisposition: "bounded-terms-gap", missingScoringFields: ["capacity"] },
    });
    expect(REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS.some(({ id }) => id === "iusd-initia")).toBe(false);
  });

  it.each([
    ["rcusd-r25", "issuer-api", "verified-customer"],
    ["mantrausd-mantra", "issuer-api", "whitelisted-primary"],
    ["usdm-moneta", "manual", "whitelisted-primary"],
    ["usdrf-realfi", "manual", "whitelisted-primary"],
  ] as const)("keeps %s documentary access separate from executable capacity and complete costs", (id, access, eligibility) => {
    const config = getRedemptionBackstopConfig(id)!;
    expect(config.accessModel).toBe(access);
    expect(config.holderEligibility).toBe(eligibility);
    expect(config.capacityModel).toEqual({ kind: "unquantified" });
    expect(config.v9RouteReviewTerms?.scoringDisposition).toBe("bounded-terms-gap");
    expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(expect.arrayContaining(["capacity", "cost", "settlement"]));
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    expect(config.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
    for (const notional of [1_000, 1_000_000, 25_000_000]) {
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBeNull();
    }
  });

  it("withholds BRZ's unrevalidated historical 1% fee and full-supply terms", () => {
    const config = getRedemptionBackstopConfig("brz-transfero")!;
    expect(config.capacityModel).toEqual({ kind: "unquantified" });
    expect(config.costModel).toMatchObject({
      kind: "dynamic-or-unclear",
      confidence: "undisclosed-reviewed",
      feeModelKind: "undisclosed-reviewed",
    });
    expect(config.costModel).not.toHaveProperty("feeBps");
    expect(config.v9RouteReviewTerms).toMatchObject({
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "cost", "settlement"],
      reviewedAt: "2026-10-14",
    });
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBeNull();
  });

  it("records ZARU legal entitlement as eventual-only with all executable terms withheld", () => {
    const config = getRedemptionBackstopConfig("zaru-blocktower")!;
    expect(config.capacityModel).toEqual({ kind: "supply-full", confidence: "documented-bound", basis: "issuer-term-redemption" });
    expect(resolveCapacitySemantics(config.capacityModel)).toBe("eventual-only");
    expect(config.holderEligibility).toBe("whitelisted-primary");
    expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(["capacity", "settlement", "cost"]);
    expect(config.outputAssets).toBeUndefined();
  });

  it.each(["kau-kinesis", "kag-kinesis"])(
    "prices %s's published 0.45%% + $100 schedule as an additive flat at every cost-scenario notional",
    (stablecoinId) => {
      const config = getRedemptionBackstopConfig(stablecoinId)!;
      // $1,000: $4.50 + $100 = 1,045 bps; $10,000: $45 + $100 = 145 bps;
      // $1,000,000: $4,500 + $100 = 46 bps.
      expect(resolveRedemptionCostBpsAtNotional(config.costModel, 1_000)).toBeCloseTo(1_045, 6);
      expect(resolveRedemptionCostBpsAtNotional(config.costModel, 10_000)).toBeCloseTo(145, 6);
      expect(resolveRedemptionCostBpsAtNotional(config.costModel, 1_000_000)).toBeCloseTo(46, 6);
    },
  );

  it.each(["frax-frax", "mai-qidao"])("keeps the explicitly unmodeled %s route absent", (id) => {
    expect(getRedemptionBackstopConfig(id)).toBeNull();
  });

  it("declares River satUSD's complete 11-chain on-chain collateral output set", () => {
    const config = getRedemptionBackstopConfig("satusd-river")!;
    expect(config.outputAssetType).toBe("mixed-collateral");
    expect(config.unresolvedOutputDisposition).toBeUndefined();
    expect(config.outputAssets).toHaveLength(22);
    expect(new Set(config.outputAssets).size).toBe(22);
    expect(config.outputAssets).toEqual(
      expect.arrayContaining([
        "asset:weth", "asset:eth", "asset:wbtc", "asset:weeth", "asset:unibtc",
        "asset:lbtc", "asset:enzobtc", "asset:clbtc", "asset:cbbtc", "asset:btcb",
        "asset:wbnb", "asset:solvbtc", "asset:bfbtc", "asset:tbtc", "asset:xsolvbtc",
        "asset:fbtc", "asset:stbtc", "asset:ubtc", "asset:hemibtc", "asset:ibtc",
        "asset:wstbtc", "asset:xbtc",
      ]),
    );
  });

  it("keeps Lido earnUSD queue terms without invented capacity, settlement or fee bounds", () => {
    const config = getRedemptionBackstopConfig("earnusd-lido");
    expect(config?.outputAssets).toEqual(["usdc-circle"]);
    expect(resolveCapacitySemantics(config!.capacityModel)).toBe("eventual-only");
    expect(config?.settlementModel).toBe("queued");
    expect(config?.v9RouteReviewTerms?.missingScoringFields).toEqual(["capacity", "settlement", "cost"]);
    expect(config?.v9RouteReviewTerms).not.toHaveProperty("settlementDelaySec");
    expect(config?.costModel).toMatchObject({ confidence: "formula", feeModelKind: "formula" });
    expect(config?.costModel).not.toHaveProperty("feeBps");
    expect(config?.costModel).not.toHaveProperty("feeBpsMax");
  });

  it.each([
    { id: "usdm-monetrix", missingScoringFields: ["capacity", "settlement"], protocolFeeBps: 0 },
    { id: "susdat-saturn", missingScoringFields: ["capacity", "settlement", "cost"], protocolFeeBps: null },
  ])(
    "keeps $id queue capacity and completion unproven while preserving reviewed protocol fees",
    ({ id, missingScoringFields, protocolFeeBps }) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(resolveCapacitySemantics(config.capacityModel)).toBe("eventual-only");
      expect(config.capacityModel).not.toHaveProperty("fallbackRatio");
      expect(config.capacityModel).not.toHaveProperty("ratio");
      expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(missingScoringFields);
      expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
      for (const notional of [1_000, 1_000_000, 25_000_000]) {
        expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBe(protocolFeeBps);
      }
      expect(config.costModel).not.toHaveProperty("feeBpsMax");
      expect(config.v9RouteCostTerms?.publishedFeeSchedule).toBeUndefined();
      if (id === "usdm-monetrix") {
        expect(config.costModel).toMatchObject({
          kind: "fee-bps", feeBps: 0, confidence: "fixed",
          feeDescription: expect.stringContaining("network gas separate"),
        });
      }
    },
  );

  it("does not turn migrated USDat backing into USDC redemption capacity or a cost bound", () => {
    const config = getRedemptionBackstopConfig("usdat-saturn")!;
    expect(resolveCapacitySemantics(config.capacityModel)).toBe("eventual-only");
    expect(config.outputAssets).toEqual(["usdc-circle"]);
    expect(config.accessModel).toBe("permissionless-onchain");
    expect(config.holderEligibility ?? resolveDefaultHolderEligibility(config)).toBe("unknown");
    expect(config.capacityModel).not.toHaveProperty("ratio");
    expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(["capacity", "settlement", "cost"]);
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBeNull();
  });

  it.each(["susdai-usd-ai", "reusd-re-protocol"])(
    "keeps %s variable pricing and conditional queue terms unbounded at every tested notional",
    (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(["cost", "settlement"]);
      expect(config.settlementModel).toBe("queued");
      expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
      for (const notional of [1_000, 1_000_000, 25_000_000]) {
        expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBeNull();
      }
    },
  );

  it("does not promote Maple FAQ timing into a guaranteed completion bound", () => {
    const config = getRedemptionBackstopConfig("syrupusdc-maple")!;
    expect(config.settlementModel).toBe("queued");
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    expect(config.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBe(0);
  });

  it("does not expose a cash redemption route for non-refundable JPYC Prepaid v1", () => {
    expect(getRedemptionBackstopConfig("jpyc-jpyc-v1")).toBeNull();
  });

  it("retires JuiceDollar's operational route without treating shutdown as a live suspended channel", () => {
    expect(getRedemptionBackstopConfig("jusd-juicedollar")).toBeNull();
  });

  it("leaves eEARN withdrawal costs unavailable until an admitted validator quote arrives", () => {
    const config = getRedemptionBackstopConfig("eearn-ember")!;
    expect(config.v9RouteReviewTerms?.settlementModel).toBe("queued");
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    for (const notional of [1_000, 1_000_000, 25_000_000]) {
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBeNull();
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional, 5)).toBe(5);
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional, 0)).toBe(0);
    }
  });

  it.each([
    ["apxusd-apyx", "usdc-circle"],
    ["usx-solstice", "usdg-paxos"],
    ["usda-avalon", "usdt-tether"],
  ])("does not invent a %s cost ceiling from payout identity or processing terms", (id, output) => {
    const config = getRedemptionBackstopConfig(id)!;
    expect(config.outputAssets).toEqual([output]);
    for (const notional of [1_000, 1_000_000, 25_000_000]) {
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBeNull();
    }
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    if (id !== "usx-solstice") {
      expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(expect.arrayContaining(["cost", "settlement"]));
    }
  });

  it.each([
    ["stkgho-umbrella-aave", "immediate-bounded"],
    ["usdrif-rif", "eventual-only"],
    ["susd1plus-lorenzo", "eventual-only"],
    ["witry-brix", "eventual-only"],
  ] as const)("resolves %s capacity as %s", (id, expected) => {
    const config = getRedemptionBackstopConfig(id);
    expect(config).not.toBeNull();
    expect(resolveCapacitySemantics(config!.capacityModel)).toBe(expected);
  });
});

describe("reviewed queue-redeem capacity models", () => {
  it("does not publish USDCx's collateral-only escrow read as live-direct capacity", () => {
    const stablecoinId = "usdcx-movement";
    const config = getRedemptionBackstopConfig(stablecoinId)!;
    const meta = TRACKED_META_BY_ID.get(stablecoinId)!;
    const adapter = meta.liveReservesConfig
      ? getLiveReserveAdapterDefinition(meta.liveReservesConfig.adapter)
      : null;

    expect(adapter?.redemptionTelemetry.capacity).toBe("direct");
    expect(config.capacityModel).toEqual({ kind: "unquantified" });
    expect(resolveReviewedRedemptionSettlement(config, 1_793_318_400)).toBe("queued");
    expect(meta.liveReservesConfig?.params?.settlementDelaySec).toBeUndefined();
  });
});

const cfg = (id: string) => getRedemptionBackstopConfig(id)!;
type C = ReturnType<typeof cfg>;
const cost1m = (c: C) => resolveV9RedemptionRouteCostBpsAtNotional(c, 1_000_000);
const parse = (c: unknown) => RedemptionBackstopConfigSchema.safeParse(c);
const parseOk = (c: C) => { const r = parse(c); expect(r.success, JSON.stringify(r.error?.issues)).toBe(true); };
const noSla = (c: C) => expect(c.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
const unq = (c: C) => expect(c.capacityModel).toEqual({ kind: "unquantified" });

describe("wave-3 redemption handoff uptake", () => {
  it.each([
    { kind: "unquantified", amountUsd: 0 },
    { kind: "unquantified", fallbackRatio: 0.1 },
    { kind: "unquantified", eventualCapacityModel: "supply-full" },
    { kind: "unquantified", confidence: "documented-bound" },
  ])("rejects fabricated quantity/confidence in an unquantified route (%j)", (capacityModel) => {
    expect(parse({ ...cfg("susdat-saturn"), capacityModel }).success).toBe(false);
  });

  it.each(["xgld-unitas", "susdat-saturn", "susdx-axis", "witry-brix"])("does not turn %s cooldown or servicing into a completion SLA or static capacity", (id) => {
    const c = cfg(id);
    expect(c.settlementModel).toBe("queued"); noSla(c);
    expect(resolveCapacitySemantics(c.capacityModel)).toBe("eventual-only");
    expect(c.capacityModel).not.toHaveProperty("fallbackRatio");
    expect(c.capacityModel).not.toHaveProperty("eventualCapacityModel");
  });

  it("bounds native HBD-to-HIVE conversion settlement without inventing all-in USD payout cost", () => {
    const c = cfg("hbd-hive");
    expect(c).toMatchObject({
      costModel: { kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula" },
      outputAssets: ["asset:hive"],
      v9RouteReviewTerms: { settlementDelaySec: 302_400, scoringDisposition: "bounded-terms-gap", missingScoringFields: ["cost"] },
    });
    expect(cost1m(c)).toBeNull();
  });

  it("keeps XGLD's XAUt collateral fee separate from physical delivery or USD par", () => {
    const c = cfg("xgld-unitas");
    expect(c).toMatchObject({ outputAssets: ["xaut-tether"], holderEligibility: "whitelisted-primary" });
    expect(c.physicalCommodityDelivery).toBeUndefined();
    expect(cost1m(c)).toBe(10);
  });

  it.each(["dllr-sovryn", "srusde-strata", "gldy-streamex"])("retains %s alternatives unresolved without equal-weight basket or final SLA", (id) => {
    const c = cfg(id);
    expect(c.outputAssets).toBeUndefined(); noSla(c);
    expect(c.unresolvedOutputDisposition).toBe("reviewed-external");
    expect(c.outputAssetType).not.toBe("stable-basket");
    expect(c.unresolvedOutputAssetKeys!.length).toBeGreaterThan(1);
  });

  it("allows the srUSDe any-holder cohort without relaxing branch-specific output or fee terms", () => {
    const c = cfg("srusde-strata");
    expect(c).toMatchObject({ accessModel: "permissionless-onchain", settlementModel: "queued", totalScoreCap: 65, capacityModel: { requiredOutputAssetKeys: ["usde-ethena", "susde-ethena"] } });
    expect(c.holderEligibility ?? resolveDefaultHolderEligibility(c)).toBe("any-holder");
    expect(cost1m(c)).toBe(2.5);
    expect(parse({ ...c, capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] } }).success).toBe(false);
  });

  it("models alUSD's V3 Transmuter term queue as a bounded-term MYT receipt route without static capacity", () => {
    const c = cfg("alusd-alchemix");
    expect(c).toMatchObject({
      accessModel: "permissionless-onchain",
      unresolvedOutputAssetKeys: ["asset:ethereum:mixusdc", "asset:optimism:mixusdc", "asset:arbitrum:mixusdc"],
      unresolvedOutputDisposition: "reviewed-external", outputAssetType: "nav", settlementModel: "queued",
      costModel: { kind: "dynamic-or-unclear", feeModelKind: "documented-variable" },
      v9RouteReviewTerms: { settlementModel: "queued", settlementDelaySec: 13_149_000, scoringDisposition: "bounded-terms-gap", missingScoringFields: ["capacity", "cost"] },
    });
    unq(c);
    expect(c.outputAssets).toBeUndefined();
    expect(resolveCapacitySemantics(c.capacityModel)).toBe("eventual-only");
    expect(cost1m(c)).toBeNull();
  });

  it.each([["m-m0"], ["wm-m0", "wm-m0"]])("rejects an incompatible output-bound capacity certificate (%j)", (...requiredOutputAssetKeys) => {
    expect(parse({ ...cfg("usdr-rise"), capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys } }).success).toBe(false);
  });

  it("clones the output-bound capacity certificate instead of sharing its mutable key list", () => {
    const original = cfg("usdr-rise"), cloned = cloneRedemptionBackstopConfig(original);
    if (cloned.capacityModel.kind !== "reserve-sync-metadata") throw new Error("Expected live route");
    cloned.capacityModel.requiredOutputAssetKeys![0] = "m-m0";
    expect(original.capacityModel).toMatchObject({ requiredOutputAssetKeys: ["wm-m0"] });
  });
});

describe("PKT-12 bounded holder conversion terms", () => {
  it.each(["usda-avalon", "uusd-youves", "susd-solayer", "usd-dinari"])("does not promote %s conversion rights into full-supply capacity", (id) => {
    const c = cfg(id);
    parseOk(c); noSla(c); unq(c);
    expect(c.v9RouteReviewTerms?.missingScoringFields).toEqual(expect.arrayContaining(["capacity", "settlement", "cost"]));
    expect(c.v9RouteCostTerms?.publishedFeeSchedule).toBeUndefined();
  });

  it("retains Avalon's USDT payout without inventing conversion fees", () => {
    const c = cfg("usda-avalon");
    expect(c).toMatchObject({ outputAssets: ["usdt-tether"], holderEligibility: "unknown", costModel: { kind: "dynamic-or-unclear" } });
    expect(cost1m(c)).toBeNull();
  });

  it("retains Youves' collateral conversion haircut rather than treating it as par", () => {
    expect(cfg("uusd-youves")).toMatchObject({ outputAssetType: "mixed-collateral", outputAssets: ["asset:xtz", "asset:tzbtc", "asset:sirs", "asset:usdt"], costModel: { kind: "fee-bps", feeBps: 625 }, settlementModel: "days" });
  });

  it("keeps Solayer's QLP-dependent USDC payout non-atomic and eligibility unresolved", () => {
    const c = cfg("susd-solayer");
    expect(c).toMatchObject({ outputAssets: ["usdc-circle"], settlementModel: "queued", holderEligibility: "unknown", costModel: { kind: "dynamic-or-unclear" } });
    expect(cost1m(c)).toBeNull();
  });

  it.each(["wars-argentine-peso", "hyusd-hylo"])("keeps %s's explicitly unmeasured capacity unquantified", (id) => {
    const c = cfg(id);
    parseOk(c); unq(c);
  });

  it("does not turn Bridge's compliance-gated processing term into completed pathUSD payout", () => {
    const c = cfg("pathusd-bridge");
    parseOk(c); noSla(c);
    expect(c).toMatchObject({ outputAssets: ["usdc-circle"], settlementModel: "days", v9RouteReviewTerms: { missingScoringFields: ["capacity", "settlement", "cost"] } });
    expect(c.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
  });
});

const clock = Date.parse("2026-11-07T12:00:00Z") / 1000;
const spikoIds = ["ustbl-spiko", "eutbl-spiko"];
const midasIds = ["mf-one-midas", "mglobal-midas-fasanara"];

/**
 * `reviewedAt` is curated review metadata, not a scoring input, so pin the
 * documented review-age budget (`redemption-backstop-confidence.ts`, 365 days)
 * instead of the literal date a re-review would change.
 */
function expectReviewDateWithinBudget(reviewedAt: string | undefined, id: string): void {
  expect(reviewedAt, id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const reviewedAtSec = Date.parse(`${reviewedAt}T00:00:00Z`) / 1000;
  expect(reviewedAtSec, id).toBeLessThanOrEqual(clock);
  expect(clock - reviewedAtSec, id).toBeLessThanOrEqual(365 * 86_400);
}

describe("reviewed Spiko and major-issuer route boundaries", () => {
  it("does not expose an operational route for account-only BFUSD", () => {
    expect(getRedemptionBackstopConfig("bfusd-binance")).toBeNull();
  });

  it.each(spikoIds)("keeps %s eventual-only rather than promoting NAV or account eligibility to liquidity", (id) => {
    const config = getRedemptionBackstopConfig(id)!;
    expect(config.capacityModel).toEqual({ kind: "supply-full", confidence: "documented-bound" });
    expect(resolveCapacitySemantics(config.capacityModel)).toBe("eventual-only");
    expect(config.outputAssetType).toBe("nav");
    expect(config.settlementModel).toBe("days");
    expect(resolveReviewedRedemptionSettlementDelay(config.v9RouteReviewTerms, clock)).toBeUndefined();
  });

  it.each(["eutbl-spiko", "ustbl-spiko"])(
    "retains %s zero fund exit fees but explicitly withholds completed settlement", (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(resolveRedemptionCostBpsAtNotional(config.costModel, 100_000)).toBe(0);
      expect(config.v9RouteReviewTerms).toMatchObject({
        settlementModel: "days", scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["settlement"],
      });
      expectReviewDateWithinBudget(config.v9RouteReviewTerms?.reviewedAt, id);
      expect(config.v9RouteReviewTerms).not.toHaveProperty("settlementDelaySec");
      expect(config.v9RouteReviewTerms).not.toHaveProperty("businessDayTerms");
    },
  );

  it.each(["rlusd-ripple", "tusd-trueusd", "usdgo-osl", "ylds-figure"])(
    "retains %s issuer-only zero fee without a completion scalar", (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(resolveRedemptionCostBpsAtNotional(config.costModel, 100_000)).toBe(0);
      expect(config.costModel).toMatchObject({ kind: "fee-bps", feeBps: 0, confidence: "fixed" });
      expect(resolveReviewedRedemptionSettlementDelay(config.v9RouteReviewTerms, clock)).toBeUndefined();
    },
  );

  it.each(["tusd-trueusd", "sofid-sofi", "usat-tether"])(
    "keeps %s completed-payout and all-in cost gaps independently of issuer fee", (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(config.settlementModel).toBe("days");
      expect(config.v9RouteReviewTerms).toMatchObject({
        scoringDisposition: "bounded-terms-gap",
      });
      expectReviewDateWithinBudget(config.v9RouteReviewTerms?.reviewedAt, id);
      expect(config.v9RouteReviewTerms!.missingScoringFields).toEqual(expect.arrayContaining(["cost", "settlement"]));
      expect(config.v9RouteReviewTerms).not.toHaveProperty("settlementDelaySec");
    },
  );

  it.each(["sofid-sofi", "usat-tether"])("does not turn %s fee authority or an omitted schedule into numeric fee zero", (id) => {
    const config = getRedemptionBackstopConfig(id)!;
    expect(resolveRedemptionCostBpsAtNotional(config.costModel, 100_000)).toBeNull();
    expect(config.costModel).not.toHaveProperty("feeBps");
    expect(config.costModel).not.toHaveProperty("feeBpsMax");
  });

  it.each([["usdc-circle", 5], ["eurc-circle", 10]] as const)("retains %s conservative tier ceiling without assuming an allowance or credit", (id, feeBpsMax) => {
    const config = getRedemptionBackstopConfig(id)!;
    expect(config.v9RouteCostTerms).toEqual({ feeBpsMax });
    expect(resolveConfiguredRouteCostBpsAtNotional(config, 100_000)).toBe(feeBpsMax);
    expect(config.costModel.kind).not.toBe("fee-bps");
    expect(resolveReviewedRedemptionSettlementDelay(config.v9RouteReviewTerms, clock)).toBeUndefined();
  });

  it.each([...midasIds, ...spikoIds])("isolates %s docs, costs, notes and review arrays from every other family row", (id) => {
    const row = familyConfigs[id]!;
    const original = structuredClone(row);
    const otherIds = [...midasIds, ...spikoIds].filter((other) => other !== id);
    const before = JSON.stringify(otherIds.map((other) => familyConfigs[other]));
    try {
      row.docs![0]!.supports!.push("fees");
      row.costModel.feeDescription = "mutated fee";
      row.notes!.push("mutated note");
      row.v9RouteReviewTerms?.missingScoringFields?.push("cost");
      row.v9RouteReviewTerms?.docs?.[0]?.supports?.push("fees");
      row.v9RouteReviewTerms?.businessDayTerms?.conditions.push("mutated calendar condition");
      expect(JSON.stringify(otherIds.map((other) => familyConfigs[other]))).toBe(before);
    } finally {
      Object.assign(row, original);
    }
  });
});

const reviewedClock = Date.UTC(2026, 9, 8) / 1_000;

describe("tokenized issuer route evidence boundaries", () => {
  it.each(["kgst-kyrgyz-som", "wbrl-ripio", "wclp-ripio", "wcop-ripio", "wmxn-ripio", "wpen-ripio", "hlusd-hela"])(
    "does not infer %s capacity from backing or outstanding supply",
    (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(config.capacityModel).toEqual({ kind: "unquantified" });
      expect(config.holderEligibility).toBe("unknown");
      expect(config.settlementModel).toBe("days");
      expect(config.v9RouteReviewTerms?.missingScoringFields).toEqual(["capacity", "settlement", "cost"]);
      expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
      expect(config.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
      if (id !== "hlusd-hela") expect(config.routeStatus).toBe("unknown");
    },
  );

  it("retains HLUSD's manual alternatives and OTC fee without inventing a sell minimum", () => {
    const config = getRedemptionBackstopConfig("hlusd-hela")!;
    expect(config).toMatchObject({ accessModel: "manual", executionModel: "opaque", outputAssets: ["usdc-circle", "usdt-tether"] });
    expect(config.costModel.kind).toBe("fee-bps");
    if (config.costModel.kind !== "fee-bps") throw new Error("Expected HLUSD's fixed OTC fee");
    expect(config.costModel.feeBps).toBe(100);
    expect(config.v9RouteReviewTerms?.minRedeemUsd).toBeUndefined();
  });

  it("keeps USYC eventual-only without a holder-scoped executable measurement", () => {
    const config = getRedemptionBackstopConfig("usyc-hashnote")!;
    expect(config.capacityModel.kind).toBe("supply-full");
    expect(resolveCapacitySemantics(config.capacityModel)).toBe("eventual-only");
    expect(config.outputAssets).toEqual(["usdc-circle"]);
    expect(config.costModel.feeBpsMax).toBe(3);
    expect(config.capacityModel).not.toHaveProperty("amountUsd");
    expect(config.capacityModel).not.toHaveProperty("fallbackRatio");
  });

  it("admits EURR's exact reviewed suspension only after the review day and at its route identity", () => {
    const config = getRedemptionBackstopConfig("eurr-stablr")!;
    expect(RedemptionBackstopConfigSchema.safeParse(config).success).toBe(true);
    expect(config.routeStatus).toBe("suspended");
    expect(resolveReviewedRouteSuspension(config, "redemption:eurr-stablr:offchain-issuer", reviewedClock - 86_400)).toBeUndefined();
    expect(resolveReviewedRouteSuspension(config, "redemption:eurr-stablr:offchain-issuer", reviewedClock)).toBeDefined();
    expect(resolveReviewedRouteSuspension(config, "redemption:eurr-stablr:offchain-issuer", reviewedClock - 1)).toBeUndefined();
    expect(resolveReviewedRouteSuspension(config, "redemption:usdr-stablr:offchain-issuer", reviewedClock)).toBeUndefined();
  });

  it("admits USDR's exact reviewed suspension only after the review day and at its route identity", () => {
    const config = getRedemptionBackstopConfig("usdr-stablr")!;
    expect(RedemptionBackstopConfigSchema.safeParse(config).success).toBe(true);
    expect(config.routeStatus).toBe("suspended");
    expect(config.routeSuspension).toMatchObject({
      routeId: "redemption:usdr-stablr:offchain-issuer",
      suspendedAt: "2026-08-25",
      reviewedAt: "2026-10-30",
    });
    // The issuer's August 25, 2026 recovery update owns the as-of date.
    expect(config.routeSuspension?.sources[0]?.quote).toContain(
      "minting and redemption of EURR and USDR remain temporarily suspended",
    );
    const reviewedClockSec = Date.UTC(2026, 9, 30) / 1_000 + 86_400;
    expect(resolveReviewedRouteSuspension(config, "redemption:usdr-stablr:offchain-issuer", reviewedClockSec - 1)).toBeUndefined();
    expect(resolveReviewedRouteSuspension(config, "redemption:usdr-stablr:offchain-issuer", reviewedClockSec)).toBeDefined();
    expect(resolveReviewedRouteSuspension(config, "redemption:eurr-stablr:offchain-issuer", reviewedClockSec)).toBeUndefined();
  });

  it("does not convert EURCV acknowledgement or conditional month-end into payout duration", () => {
    const config = getRedemptionBackstopConfig("eurcv-societe-generale-forge")!;
    expect(config.settlementModel).toBe("days");
    expect(config.costModel.confidence).toBe("undisclosed-reviewed");
    expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
    expect(config.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBeNull();
  });
});
