import { describe, expect, it } from "vitest";
import { getRedemptionBackstopConfig, resolveV9RedemptionRouteCostBpsAtNotional } from "../redemption-backstops";
import { RedemptionBackstopConfigSchema } from "../redemption-backstop-configs/schema";
import { cloneRedemptionBackstopConfig, resolveDefaultHolderEligibility } from "../redemption-backstop-configs/shared";
import { resolveCapacitySemantics } from "../redemption-backstop-confidence";

const cfg = (id: string) => getRedemptionBackstopConfig(id)!;
type C = ReturnType<typeof cfg>;
const cost1m = (c: C) => resolveV9RedemptionRouteCostBpsAtNotional(c, 1_000_000);
const parse = (c: unknown) => RedemptionBackstopConfigSchema.safeParse(c);
const parseOk = (c: C) => { const r = parse(c); expect(r.success, JSON.stringify(r.error?.issues)).toBe(true); };
const noSla = (c: C) => expect(c.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();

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
      capacityModel: { kind: "unquantified" },
      costModel: { kind: "dynamic-or-unclear", feeModelKind: "documented-variable" },
      v9RouteReviewTerms: { settlementModel: "queued", settlementDelaySec: 13_149_000, scoringDisposition: "bounded-terms-gap", missingScoringFields: ["capacity", "cost"] },
    });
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
    parseOk(c); noSla(c);
    expect(c).toMatchObject({ capacityModel: { kind: "unquantified" }, v9RouteReviewTerms: { missingScoringFields: expect.arrayContaining(["capacity", "settlement", "cost"]) } });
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
    parseOk(c);
    expect(c.capacityModel).toEqual({ kind: "unquantified" });
  });

  it("does not turn Bridge's compliance-gated processing term into completed pathUSD payout", () => {
    const c = cfg("pathusd-bridge");
    parseOk(c); noSla(c);
    expect(c).toMatchObject({ outputAssets: ["usdc-circle"], settlementModel: "days", v9RouteReviewTerms: { missingScoringFields: ["capacity", "settlement", "cost"] } });
    expect(c.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
  });
});
