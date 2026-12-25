import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildBridgeRouteCoverageAudit as buildAudit } from "../lib/bridge-route-coverage-audit";
import * as R from "../maintenance/refresh-bridge-outsider-reach";

const TS = "2026-07-13T00:00:00.000Z";
const D_RE = /^\d{4}-\d{2}-\d{2}$/, I_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const fx = (routes: NonNullable<NonNullable<StablecoinMeta["bridgeRouteRisk"]>["routes"]>) => ({
  id: "fx", symbol: "FX", name: "Fx", status: "active",
  contracts: [{ chain: "ethereum", address: "0xaaa", decimals: 18 }, { chain: "base", address: "0xbbb", decimals: 18 }],
  bridgeRouteRisk: {
    tier: "external-lock-mint", summary: "Reviewed fixture.", reviewedAt: "2026-07-13",
    reviewer: "Pharos", confidence: "verified", sources: [{ label: "D", url: "https://example.com" }], routes,
  },
}) as unknown as StablecoinMeta;
const un = (id: string, contractAddress: string) => ({
  id, destinationChain: id, contractAddress, protocol: "u", issuanceModel: "unknown", routeClass: "unknown",
  riskTier: "opaque-or-unknown", semantics: "unknown", scope: "unknown", reviewDisposition: "unresolved", reviewNote: "Unresolved route.",
} as const);
const rv = (id: string, contractAddress: string) => ({
  id, destinationChain: id, contractAddress, protocol: "r", issuanceModel: "bridge-representation", routeClass: "third-party",
  riskTier: "external-lock-mint", semantics: "lock-mint", scope: "global", reviewDisposition: "reviewed", observedAt: "2026-07-13",
} as const);

describe("bridge-route coverage audit", () => {
  it("reports honest coverage and valid reviewed routes", () => {
    const { summary: s } = buildAudit(ACTIVE_STABLECOINS, TS);
    expect(s).toMatchObject({ missingProfiles: 0, incompleteRouteProfiles: 0, invalidEvidenceProfiles: 0, coverageTheaterProfiles: 0 });
    expect(s.reviewedProfiles).toBe(s.applicableMultiDeploymentCoins);
    expect(s.reviewedRoutes + s.unresolvedRoutes).toBe(s.routes);
    const rows = ACTIVE_STABLECOINS.flatMap((c) => (c.bridgeRouteRisk?.routes ?? []).filter((r) => r.reviewDisposition === "reviewed").map((r) => ({ c, r })));
    expect(rows.length).toBeGreaterThan(0);
    for (const { c, r } of rows) {
      const k = `${c.id}/${r.id}`;
      expect(c.contracts?.some((x) => x.chain === r.destinationChain && x.address.toLowerCase() === r.contractAddress.toLowerCase()), k).toBe(true);
      expect([r.scope, r.routeClass, r.issuanceModel, r.semantics], k).not.toContain("unknown");
      expect(r.sources?.length, k).toBeGreaterThan(0);
      expect(r.sources!.every((x) => x.label.trim().length > 0 && /^https:\/\//.test(x.url)), k).toBe(true);
      expect(r.observedAt != null ? D_RE.test(r.observedAt) || I_RE.test(r.observedAt) : Number.isInteger(r.observedBlock) && r.observedBlock! > 0, k).toBe(true);
      expect(Boolean(r.controllerChain), k).toBe(Boolean(r.controllerAddress));
    }
  });

  it("handles unresolved, all-global, and mislabeled native routes", () => {
    const u = fx([un("ethereum", "0xaaa"), un("base", "0xbbb")]);
    expect(buildAudit([u], TS).summary).toMatchObject({ unresolvedRoutes: 2, invalidEvidenceProfiles: 0, coverageTheaterProfiles: 0 });
    for (const r of u.bridgeRouteRisk!.routes!) expect([r.sources, r.observedAt, r.observedBlock, r.controllerChain, r.controllerAddress]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(buildAudit([fx([rv("ethereum", "0xaaa"), rv("base", "0xbbb")])], TS).summary).toMatchObject({ completeRouteProfiles: 0, invalidEvidenceProfiles: 1, coverageTheaterProfiles: 1 });
    const m = buildAudit([fx([{ ...rv("ethereum", "0xaaa"), routeClass: "native", riskTier: "issuer-native-burn-mint", semantics: "native-mint", scope: "canonical", sources: [{ label: "D", url: "https://example.com" }] }, un("base", "0xbbb")])], TS);
    expect(m.invalidEvidenceProfiles[0]?.reasons).toEqual(expect.arrayContaining([expect.stringContaining("native deployment is mislabeled"), expect.stringContaining("native-mint semantics conflict")]));
    expect(m.summary.unresolvedRouteProfiles).toBe(1);
  });
});

describe("refresh-bridge-outsider-reach", () => {
  it("validates CLI, math, decoders, discovery, and writes", () => {
    const { parseRefreshCliArgs: parse, computeRelativeDriftPct: drift, applyVerifiedUpdatesToRiskReviewFiles: apply, base58Decode: b58d } = R;
    expect(parse([])).toMatchObject({ mode: "dry-run", days: 30, escrowDriftPct: 25, mintLimitDriftPct: 1, json: false });
    expect(parse(["--execute", "--days", "100", "--asset", "ausd-agora", "--json"])).toMatchObject({ mode: "execute", days: 100, assets: ["ausd-agora"], json: true });
    expect(parse(["--help"]).help).toBe(true);
    expect(() => parse(["--dry-run", "--execute"])).toThrow(/together/);
    expect(() => parse(["--bogus"])).toThrow();
    expect(R.computeExpiryMetrics("2026-12-24", Date.parse("2027-03-01T00:00:00Z"))).toEqual({ expiresAtIso: "2027-03-24", daysUntilExpiry: 23 });
    expect([drift(100, 100), drift(100, 125), drift(0, 10)]).toEqual([0, 25, 100]);
    expect(R.decodeNttTrimmedAmount((100_000_000_000_000n << 8n) | 8n)).toMatchObject({ decimals: 8, tokens: 1e6 });
    expect(() => R.decodeNttTrimmedAmount(35n)).toThrow(/Invalid/);
    const eid = Buffer.alloc(4); eid.writeUInt32BE(30101);
    expect(R.findSolanaPda([Buffer.from("Peer"), b58d("CdxPHbQjNbxyaDBjA92Bbka3YFC9t3JVyQ2cA1mSbNBR"), eid], "paxosVkYuJBKUQoZGAidRA47Qt4uidqG5fAt5kmr1nR")).toBe("BnmsbNKrwmNWhrX1kmDMExxTGGKefPwZUkyHHw13HTCQ");
    const dvn = "4HxXbLv37XrivKukEbofybpHr7C8HUGJzd4B5T9USpGh", buf = Buffer.alloc(60);
    buf.writeBigUInt64LE(15n, 9); buf[17] = 1; buf.writeUInt32LE(1, 20); b58d(dvn).copy(buf, 24);
    expect(R.decodeSolanaUlnReceiveConfig(buf)).toMatchObject({ confirmations: 15n, optionalDvnThreshold: 0, requiredDvns: [dvn] });
    expect(R.base58Encode(b58d(dvn))).toBe(dvn);
    expect(() => R.decodeSolanaUlnReceiveConfig(Buffer.alloc(10))).toThrow(/short/);
    const c = { escrow: 0, "mint-limit": 0, "issuer-signature": 0 };
    for (const r of R.discoverOutsiderReachRecords()) c[r.reach.kind] += 1;
    expect(c).toEqual({ escrow: 14, "mint-limit": 18, "issuer-signature": 40 });
    expect(R.updateEvidenceText("b 100: 1,000.00", 100, 200, 1000, 1050.25)).toBe("b 200: 1,050.25");
    const dir = mkdtempSync(join(tmpdir(), "p-"));
    try {
      const s = readFileSync("shared/data/stablecoins/domains/risk-review/apxusd-apyx.json", "utf8"), f = join(dir, "a.json");
      writeFileSync(f, s);
      const [rec] = R.discoverOutsiderReachRecords(dir);
      const mk = (o: Partial<R.VerificationResult>) => ({ status: "drift-exceeds-tolerance", proposedRecord: null, ...o }) as R.VerificationResult;
      expect(apply([rec!], [mk({})]).size).toBe(0);
      expect(readFileSync(f, "utf8")).toBe(s);
      expect(apply([rec!], [mk({ status: "verified", proposedRecord: { ...rec!.reach, observedAt: "2026-12-25", observedBlock: 26709329 } })]).size).toBe(1);
      expect(JSON.parse(readFileSync(f, "utf8")).bridgeRouteRisk.controls[rec!.controlIndex].outsiderReach[0].observedBlock).toBe(26709329);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
