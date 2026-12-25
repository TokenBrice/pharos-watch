import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildBridgeRouteCoverageAudit } from "../lib/bridge-route-coverage-audit";
import * as reach from "../maintenance/refresh-bridge-outsider-reach";
import fixture from "./fixtures/bridge-outsider-reach-rpc-cases.json";

const { audit: data, runtime: rt, cases } = fixture;
const CLEAN = { invalidEvidenceProfiles: 0, coverageTheaterProfiles: 0 };
const auditOf = (coins: readonly StablecoinMeta[]) => buildBridgeRouteCoverageAudit(coins, data.timestamp);
const makeCoin = (routes: unknown[]) => ({ ...data.coin, bridgeRouteRisk: { ...data.coin.bridgeRouteRisk, routes } }) as unknown as StablecoinMeta;
const auditRoutes = (routes: unknown[]) => auditOf([makeCoin(routes)]);

describe("bridge-route coverage audit", () => {
  it("reports complete and unresolved coverage", () => {
    const { summary } = auditOf(ACTIVE_STABLECOINS);
    expect(summary).toMatchObject({
      missingProfiles: 0, incompleteRouteProfiles: 0, ...CLEAN,
      reviewedProfiles: summary.applicableMultiDeploymentCoins, routes: summary.reviewedRoutes + summary.unresolvedRoutes,
    });
  });

  it("validates reviewed deployments and evidence", () => {
    let checked = 0;
    for (const coin of ACTIVE_STABLECOINS) {
      for (const route of coin.bridgeRouteRisk?.routes ?? []) {
        if (route.reviewDisposition !== "reviewed") continue;
        checked += 1;
        const label = `${coin.id}/${route.id}`;
        expect([
          coin.contracts?.some((c) => c.chain === route.destinationChain && c.address.toLowerCase() === route.contractAddress.toLowerCase()),
          route.sources!.length > 0 && route.sources!.every((s) => /\S/.test(s.label) && s.url.startsWith("https://")),
          route.observedAt != null ? /^\d{4}-\d{2}-\d{2}$|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(route.observedAt) : Number.isInteger(route.observedBlock) && route.observedBlock! > 0,
          Boolean(route.controllerChain) === Boolean(route.controllerAddress),
        ], label).toEqual([true, true, true, true]);
        expect([route.scope, route.routeClass, route.issuanceModel, route.semantics], label).not.toContain("unknown");
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("keeps unresolved routes honest without evidence", () => {
    const coin = makeCoin(data.unresolvedRoutes);
    expect(auditOf([coin]).summary).toMatchObject({ unresolvedRoutes: 2, ...CLEAN });
    for (const route of coin.bridgeRouteRisk!.routes!) {
      expect(route.sources ?? route.observedAt ?? route.observedBlock ?? route.controllerChain ?? route.controllerAddress).toBeUndefined();
    }
  });

  it("rejects all-global and mislabeled native routes", () => {
    expect(auditRoutes(data.allGlobalRoutes).summary).toMatchObject({ completeRouteProfiles: 0, invalidEvidenceProfiles: 1, coverageTheaterProfiles: 1 });
    const bad = auditRoutes(data.mislabeledNativeRoutes);
    expect(bad.invalidEvidenceProfiles[0]?.reasons.join(" ")).toMatch(/native deployment is mislabeled.*native-mint semantics conflict/);
    expect(bad.summary.unresolvedRouteProfiles).toBe(1);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("refresh-bridge-outsider-reach", () => {
  const { applyVerifiedUpdatesToRiskReviewFiles: apply, discoverOutsiderReachRecords: discover } = reach;
  const records = discover();

  it("parses CLI args and maps every record", () => {
    expect(reach.parseRefreshCliArgs(["--execute", "--days", "100"])).toMatchObject({ mode: "execute", days: 100 });
    expect(() => reach.parseRefreshCliArgs(["--dry-run", "--execute"])).toThrow(/together/);
    expect(records.length > 0 && records.every((rec) => reach.classifyOutsiderReachVerifier(rec) !== null)).toBe(true);
  });

  it("fails closed on verifier error paths", async () => {
    for (const item of cases) {
      const tags: unknown[] = [], { chain } = item;
      const record = records.find((rec) => rec.control.id === item.controlId && rec.reach.routeRef.startsWith(chain))!;
      const calls: Record<string, unknown> = { ...rt.defaultCalls, ...item.calls };
      vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
        if (item.throwMessage) throw new Error(item.throwMessage);
        const reply = ({ id, method, params }: { id: number; method: string; params: [{ data?: string }?] }) => {
          const val = method === "eth_getBlockByNumber" ? (tags.push(params[0]), item.blockMissing ? null : rt.block)
            : method === "eth_getCode" ? "0x6001" : method === "eth_call" ? (calls[params[0]?.data ?? ""] ?? calls[(params[0]?.data ?? "").slice(0, 10)] ?? "0x")
            : ((item.methods ?? {}) as Record<string, unknown>)[method] ?? null;
          return { jsonrpc: "2.0", id, ...(val && typeof val === "object" && "error" in val ? val : { result: val }) };
        };
        const body = JSON.parse(String(init?.body));
        return Response.json(Array.isArray(body) ? body.map(reply) : reply(body));
      });
      const res = await reach.verifyOutsiderReachRecord(record, reach.createVerificationRuntime({
        ...rt, endpointsOverride: { [chain]: [{ label: chain, url: rt.rpcUrl, headers: rt.headers }] },
      }));
      expect(res, item.label).toMatchObject({ status: item.expectedStatus, proposedRecord: null });
      expect(res.reason).toContain(item.reason ?? "");
      if (item.blockMissing) expect(tags).toEqual(["finalized"]);
      if (item.throwMessage) expect(res.reason).not.toMatch(/secret-999|hdr-999|user:pass/);
    }
  });

  it("honors default receive-library timeouts on Solana", () => {
    for (const { custom, fallback, floor, review } of fixture.solanaReceiveLibraries) {
      const got = reach.resolveSolanaReceiveLibrary(custom === null ? null : Buffer.from(custom, "hex"), Buffer.from(fallback, "hex"), floor);
      expect(got.review ?? "").toContain(review);
      expect(got.review === null).toBe(review === "");
    }
  });

  it("applies verified updates atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "r-"));
    try {
      const raw = readFileSync(records[0]!.filePath, "utf8"), file = join(dir, "a.json");
      writeFileSync(file, raw); writeFileSync(join(dir, "b.json"), raw);
      const [a, b] = discover(dir);
      const upd = (rec: (typeof records)[number], block?: number) =>
        ({ status: block ? "verified" : "drift-exceeds-tolerance", proposedRecord: block ? { ...rec.reach, observedBlock: block } : null }) as reach.VerificationResult;
      expect(() => apply([a!, b!], [upd(a!, 26800000), upd(b!, -1)])).toThrow();
      let n = 0;
      expect(() => apply([a!, b!], [upd(a!, 26800000), upd(b!, 26800000)], (from, to) => {
        if (++n === 2) throw new Error("EIO");
        renameSync(from, to);
      })).toThrow("EIO");
      expect([readdirSync(dir), n]).toEqual([["a.json", "b.json"], 3]);
      expect([apply([a!], [upd(a!)]).size, readFileSync(file, "utf8") === raw, apply([a!], [upd(a!, 26800000)]).size]).toEqual([0, true, 1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
