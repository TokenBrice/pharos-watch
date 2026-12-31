import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDexDiscoveryProviders } from "@shared/lib/dex-deployment-coverage";
import {
  findBareFetchCalls,
  scanProviderResilience,
} from "../ci/check-provider-resilience.ts";
import { PROVIDER_RESILIENCE_REGISTRY } from "../lib/provider-resilience-registry.mjs";
import { withTempRepo } from "./helpers/test-state";
import {
  findFetchBodyTimeoutViolations,
  scanFetchBodyTimeouts,
  main,
} from "../ci/check-fetch-body-timeouts.ts";
import { tmpdir } from "node:os";
import { compareBaselineRatchet } from "../lib/static-guard-baseline.mjs";
import { extractCensusRows, findDexCensusProviderDrift, runDexCensusProviderDriftCheck } from "../ci/check-dex-census-provider-drift";

const validDirectFetchRegistry = [
  {
    id: "demo-direct",
    family: "demo",
    description: "Demo direct provider",
    files: ["worker/src/provider.ts"],
    tests: ["worker/src/provider.test.ts"],
    bareFetchFiles: ["worker/src/provider.ts"],
    directFetchJustification: "Demo provider owns direct fetch classification for this fixture.",
    resilience: {
      transport: "direct-fetch",
      timeout: "Uses AbortSignal.timeout().",
      body: "Cancels unused response bodies.",
      circuitSources: ["CIRCUIT_SOURCE.DEMO"],
    },
    requiredMarkers: ["AbortSignal.timeout", "cancelResponseBodyQuietly"],
  },
];

describe("provider resilience checker", () => {
  type Registry = NonNullable<Parameters<typeof scanProviderResilience>[0]>["registry"];

  function scan(cwd: string, registry: Registry = []) {
    return scanProviderResilience({
      cwd, registry, requiredFamilies: registry.length ? ["demo"] : [], directFetchRoots: ["worker/src"],
    }).violations;
  }

  function scanRegistered(source: string, registry: Registry = validDirectFetchRegistry) {
    return withTempRepo("pharos-provider-resilience", {
      "worker/src/provider.ts": source,
      "worker/src/provider.test.ts": "export {};",
    }, (cwd) => scan(cwd, registry));
  }

  it.each([
    ["fetch(url);", 1],
    ["const request = fetch; request(url);", 1],
    ["const request = fetch; let copy; copy = request; copy(url);", 1],
    ["let request = fetch; const copy = request; request = local; copy(url); request(url);", 1],
    ["const request = fetch; function run(request) { request(url); } request(url);", 1],
    ["function run(fetch) { const request = fetch; request(url); }", 0],
    ["import { fetch } from './adapter'; const request = fetch; request(url);", 0],
    ["const adapter = { fetch(url) {} }; adapter.fetch(url);", 0],
    ["declare function fetch(): Promise<Response>;\nfetch(url);", 1],
    ["// fetch(url)\nconst note = 'fetch(url)'; const pattern = /fetch\\(/;", 0],
  ] as const)("discovers global fetch aliases without confusing local or inert syntax: %s", (source, count) => {
    expect(findBareFetchCalls(source)).toHaveLength(count);
  });

  it("keeps circuit-source enforcement without duplicated required markers", () => {
    for (const entry of PROVIDER_RESILIENCE_REGISTRY) {
      for (const circuitSource of entry.resilience.circuitSources) {
        if (circuitSource.startsWith("CIRCUIT_SOURCE.")) {
          expect(entry.requiredMarkers, entry.id).not.toContain(circuitSource);
        }
      }
    }
    const dwellirLive = PROVIDER_RESILIENCE_REGISTRY.find((entry) => entry.id === "dwellir-live-rpc")!;
    expect(dwellirLive.resilience.circuitSources).toContain("CIRCUIT_SOURCE.DWELLIR_EVM");

    const violations = scanRegistered("fetch(url); AbortSignal.timeout; cancelResponseBodyQuietly;");
    expect(violations.map((v) => v.kind)).toEqual(["missing-circuit-source-marker"]);
  });

  it.each(["fetch", "request"])("passes a registered direct %s provider with resilience coverage", (callee) => {
    expect(scanRegistered(`
        const marker = "CIRCUIT_SOURCE.DEMO";
        const request = fetch;
        async function cancelResponseBodyQuietly(res: Response) { await res.body?.cancel(); }
        export async function run() {
          const res = await ${callee}("https://example.test", { signal: AbortSignal.timeout(1000) });
          await cancelResponseBodyQuietly(res);
        }
      `)).toEqual([]);
  });

  it.each(["fetch", "request"])("fails when a registered fetchWithRetry surface adds bare %s", (callee) => {
    const violations = scanRegistered(`
        import { fetchWithRetry } from "./fetch-retry";
        const request = fetch;
        export async function run() {
          await ${callee}("https://example.test", { signal: AbortSignal.timeout(1000) });
          await fetchWithRetry("https://example.test");
        }
      `, [{
      id: "demo-wrapper",
      family: "demo",
      description: "Demo wrapper provider",
      files: ["worker/src/provider.ts"],
      tests: ["worker/src/provider.test.ts"],
      resilience: {
        transport: "fetchWithRetry",
        timeout: "Uses fetchWithRetry.",
        body: "Uses fetchWithRetry.",
        circuitSources: [],
      },
      requiredMarkers: ["fetchWithRetry"],
    }]);
    expect(violations.map((v) => v.kind)).toContain("direct-fetch-not-allowed");
  });

  it("rejects moving a direct fetch to another file in the same registry entry", () => {
    const other = "worker/src/other.ts";
    const entry = validDirectFetchRegistry[0]!;
    withTempRepo("provider", {
      "worker/src/provider.ts": "CIRCUIT_SOURCE.DEMO; AbortSignal.timeout; cancelResponseBodyQuietly;",
      "worker/src/provider.test.ts": "",
      [other]: "fetch(url);",
    }, (cwd) => {
      expect(scan(cwd, [{ ...entry, files: [...entry.files, other] }])).toMatchObject([
        { kind: "stale-fetch-grant", file: entry.files[0] },
        { kind: "direct-fetch-not-allowed", file: other },
      ]);
      expect(scan(cwd, [{ ...entry, bareFetchFiles: [other] }]).map((v) => v.kind))
        .toEqual(["invalid-fetch-grant", "unregistered-direct-fetch"]);
    });
  });

  it("still scans a bare fetch spelled with a unicode escape", () => {
    withTempRepo("pharos-provider-resilience", {
      "worker/src/escaped.ts": "export async function run() { return \\u0066etch(url); }",
    }, (cwd) => {
      expect(scan(cwd).map((violation) => violation.kind)).toContain("unregistered-direct-fetch");
    });
  });

  // One shared program resolves `fetch` in every scanned module to a global
  // augmentation declared elsewhere, so symbol presence must not read as a local
  // shadow. The per-file checker never sees the augmentation and always finds
  // the call; the scan has to agree.
  it("keeps finding bare fetch when another scanned module augments the global", () => {
    const files = {
      "worker/src/global-fetch.d.ts": "declare global { var fetch: (input: string) => Promise<Response>; }\nexport {};\n",
      "worker/src/one.ts": 'export async function one() { return fetch("https://example.test/one"); }',
      "worker/src/two.ts": 'export async function two() { return fetch("https://example.test/two"); }',
    };
    withTempRepo("pharos-provider-resilience", files, (cwd) => {
      for (const file of ["worker/src/one.ts", "worker/src/two.ts"]) {
        expect(findBareFetchCalls(readFileSync(join(cwd, file), "utf8"), file)).toHaveLength(1);
      }
      expect(scan(cwd)
        .map((violation) => `${violation.kind}:${violation.file}:${violation.line}`)
        .sort()).toEqual([
        "unregistered-direct-fetch:worker/src/one.ts:1",
        "unregistered-direct-fetch:worker/src/two.ts:1",
      ]);
    });
  });

  it.each(["fetch", "request"])("fails when a new direct %s file is not registered", (callee) => {
    withTempRepo("pharos-provider-resilience", {
      "worker/src/unregistered.ts": `
        const request = fetch;
        export async function run() {
          return ${callee}("https://example.test", { signal: AbortSignal.timeout(1000) });
        }
      `,
    }, (cwd) => {
      expect(scan(cwd).map((violation) => violation.kind)).toContain("unregistered-direct-fetch");
    });
  });
});

describe("fetch body timeout guardrail", () => {
  it.each(["json", "text"])("detects %s body reads beyond 80 source lines", (method) => {
    const violations = findFetchBodyTimeoutViolations([
      "async function run() {",
      "  const res = await fetchWithRetry(url);",
      ...Array.from({ length: 81 }, () => "  // unrelated processing"),
      `  return res.${method}();`,
      "}",
    ].join("\n"));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ variable: "res", method, fetchLine: 2, bodyLine: 84 });
  });

  it.each([
    ["conditional replacement", "let res = await fetchWithRetry(u);\nif (cache) res = new Response();\nres.text();", ["res.text@1:3"]],
    ["qualified and aliased calls", "const retryFetch = fetchWithRetry;\nconst first = await deps.fetchWithRetry(u);\nconst second = await retryFetch(u);\nawait first.text();\nawait second.json();",
      ["first.text@2:4", "second.json@3:5"]],
    ["later same-line reads after unrelated json/text calls", "const res = await fetchWithRetry(u);\ncache.json(await res.text());", ["res.text@1:2"]],
    ["destructured Promise.all responses", "const [a, b] = await Promise.all([\nfetchWithRetry(u),\ndeps.fetchWithRetry(u),\n]);\nawait a.json();\nb ? await b.text() : null;",
      ["a.json@1:5", "b.text@1:6"]],
    ["omitted Promise.all slots", "const [, res] = await Promise.all([other(), fetchWithRetry(u)]);\nres.json();", ["res.json@1:2"]],
  ] as const)("detects %s", (_name, body, expected) => {
    expect(findFetchBodyTimeoutViolations(body).map((v) => `${v.variable}.${v.method}@${v.fetchLine}:${v.bodyLine}`)).toEqual(expected);
  });

  it("scans Node scripts, accepting only a deadline that survives the final options spread", () => {
    const read = (init: string) => `export async function run() { const response = await fetch(url, ${init}); return response.json(); }`;
    withTempRepo("fetch-deadlines", {
      "scripts/lib/example.mjs": read("{}"),
      "worker/scripts/example.ts": read("{ signal: AbortSignal.timeout(20), ...opts }"),
      "scripts/safe.ts": read("{ ...opts, signal: AbortSignal.timeout(20) }"),
      "worker/src/still-guarded.ts": read("{ signal: AbortSignal.timeout(20) }"),
    }, cwd => {
      expect(scanFetchBodyTimeouts({ cwd }).map(item => item.file).sort()).toEqual([
        "scripts/lib/example.mjs", "worker/scripts/example.ts", "worker/src/still-guarded.ts",
      ]);
    });
  });

  it.each(["json", "text"])("detects %s reads through copied and reassigned alias chains", (method) => {
    const violations = findFetchBodyTimeoutViolations([
      "async function run() {",
      "  let res = await fetchWithRetry(url);",
      "  const copy = res;",
      "  let chain; chain = copy; chain = chain;",
      "  res = otherResponse;",
      `  await copy.${method}();`,
      `  await chain.${method}();`,
      "  chain = otherResponse;",
      `  await chain.${method}();`,
      `  await res.${method}();`,
      `  { const copy = otherResponse; await copy.${method}(); }`,
      "}",
    ].join("\n"));
    expect(violations.map(({ variable, fetchLine, bodyLine }) => ({ variable, fetchLine, bodyLine }))).toEqual([
      { variable: "copy", fetchLine: 2, bodyLine: 6 },
      { variable: "chain", fetchLine: 2, bodyLine: 7 },
    ]);
  });

  const runMain = (files: Record<string, string>) => withTempRepo("pharos-g4", files, (cwd) => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    try { return [main(), err.mock.calls.flat().map(String).filter((l) => l.startsWith("  - "))]; } finally { vi.restoreAllMocks(); }
  });
  it("reports every raw body read, including unicode-escaped aliases", () => {
    expect(runMain({
      "worker/src/cron/provider.ts": "const res = await fetchWithRetry(u);\nif (!res?.ok) throw e;\nres.text();",
      "worker/src/lib/u.ts": "const res = await \\u0066etchWithRetry(u);\nres.text();",
      "worker/src/g.ts": `import {\n  fetchJsonWithRetry as getBody,\n  type JsonRequestExecutor,\n} from "./lib/json-request";
import { getChainObservationRequests as reqs } from "./lib/chain-observation-context";
function f<T>(e: JsonRequestExecutor, { get: load, post: save }: JsonRequestExecutor, cache: LocalCache<JsonRequestExecutor>){fetchJsonX<T>();fetchJsonX<unknown>();fetchJsonWithSchema<S>();x.fetchJsonY<A>();getBody<{\n  balance: number;\n}>();reqs(c).get<A>();reqs(c).post<unknown>();e.post<B>();load<C>();save<D>();cache.get<"get">();}`,
    })).toEqual([1, [
      "  - worker/src/g.ts:6 fetchJsonY<A>",
      "  - worker/src/g.ts:6 getBody<{ balance: number; }>",
      "  - worker/src/g.ts:8 jsonRequestExecutor.get<A>",
      "  - worker/src/g.ts:8 jsonRequestExecutor.post<B>",
      "  - worker/src/g.ts:8 load<C>",
      "  - worker/src/g.ts:8 save<D>",
      "  - worker/src/cron/provider.ts:3 res.text() after fetchWithRetry at line 1",
      "  - worker/src/lib/u.ts:2 res.text() after fetchWithRetry at line 1",
    ]]);
  });
  it("rejects concrete JSON.parse assertions", () => {
    const ok = "const f = <T>(r: string) => [fetchJsonWithRetry(r), JSON.parse(r) as unknown, JSON.parse(r) as T];\nconst local = (JSON: { parse: (s: string) => unknown }, r: string) => JSON.parse(r) as A;\n";
    expect(runMain({ "worker/src/cron/p.ts": ok })).toEqual([0, []]);
    expect(runMain({ "worker/src/cron/p.ts": `${ok}const a = JSON.parse(r) as A, b = <B>JSON.parse(r), c = (JSON.parse(r) as unknown) as C, d = globalThis.JSON["parse"](r)! as D, e = (JSON.parse)(r) as E;` }))
      .toEqual([1, ["A", "B", "C", "D", "E"].map((t) => `  - worker/src/cron/p.ts:3 JSON.parse(...) as ${t}`)]);
  });
  it("rejects baseline growth while allowing seeding new guard sections and retiring removed keys", () => {
    const empty: Record<string, Record<string, number>> = {};
    const base = { schemaVersion: 1 as const, guards: { "g1-fail-open-reads": empty } };
    const doc = (n: number, seeded = false) => ({ schemaVersion: 1 as const, guards: {
      ...base.guards,
      "g3-sql-d1-safety": seeded ? { "worker/src/a.ts": { "d1-heavy-table-scan": n } } : empty,
    } });
    expect(compareBaselineRatchet(base, doc(1, true))).toEqual([]);
    expect(compareBaselineRatchet(doc(1, true), doc(2, true))).toHaveLength(1);
    expect(compareBaselineRatchet(doc(2, true), doc(1, true))).toEqual([]);
    expect(compareBaselineRatchet(doc(1, true), base)).toEqual([]);
  });
});

const censusRow = {
  stablecoin_id: "usdc-circle", chain: "ethereum", contract_address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  outcome: "unsupported", reason: "no-providers", observed_at: 1_800_000_000, provider_set_json: "[]",
};

describe("DEX census provider drift input admission", () => {
  it("rejects failed, unknown and mixed query envelopes instead of reporting clean empty coverage", () => {
    for (const payload of [{}, null, { success: false, results: [] },
      { success: true, results: [], errors: [{ message: "query failed" }] },
      { result: [{ success: true, results: [censusRow] }, { success: false, results: [] }] }]) {
      expect(() => extractCensusRows(payload)).toThrow(/d1-/);
    }
  });

  it("rejects malformed rows and provider JSON in raw arrays and admitted wrappers", () => {
    for (const badRow of [null, {}, { ...censusRow, stablecoin_id: "" }, { ...censusRow, observed_at: "1800000000" },
      { ...censusRow, outcome: null }, { ...censusRow, provider_set_json: "invalid" },
      { ...censusRow, provider_set_json: '["curve",1]' }]) {
      expect(() => extractCensusRows([badRow])).toThrow(/dex-census-/);
      expect(() => extractCensusRows({ success: true, results: [censusRow, badRow] })).toThrow(/dex-census-/);
    }
  });

  it("accepts explicit empty results and the documented direct empty row array", () => {
    for (const payload of [[], { success: true, results: [] }, { result: [{ success: true, results: [] }] }]) {
      expect(findDexCensusProviderDrift(extractCensusRows(payload))).toEqual({ scannedRowCount: 0, trackedRowCount: 0, drift: [], pending: [] });
    }
  });

  it("preserves attribution and orphan exclusion across raw and nested Wrangler inputs", () => {
    const populated = { ...censusRow, provider_set_json: JSON.stringify(getDexDiscoveryProviders("ethereum", censusRow.contract_address)) };
    const orphan = { ...censusRow, stablecoin_id: "orphan" };
    const tracked = new Set([`usdc-circle|ethereum:${censusRow.contract_address}`]);
    const rows = [censusRow, populated, orphan];
    for (const payload of [rows, { result: [{ results: rows.slice(0, 1) }, { results: rows.slice(1) }] }]) {
      const report = findDexCensusProviderDrift(extractCensusRows(payload), tracked);
      expect(report).toMatchObject({ scannedRowCount: 3, trackedRowCount: 2, drift: [{
        stablecoinId: "usdc-circle", chain: "ethereum", address: censusRow.contract_address,
        liveProviders: expect.arrayContaining(["curve", "dexscreener"]),
      }] });
      expect(report.drift).toHaveLength(1);
    }
  });

  it("flags a persisted provider the live registry no longer resolves for the deployment", () => {
    const tracked = new Set([`usdc-circle|ethereum:${censusRow.contract_address}`]);
    const report = findDexCensusProviderDrift(extractCensusRows([
      { ...censusRow, provider_set_json: '["horizon"]' },
    ]), tracked);

    expect(report).toMatchObject({ scannedRowCount: 1, trackedRowCount: 1 });
    expect(report.drift).toHaveLength(1);
    expect(report.drift[0]).toMatchObject({
      persistedProviders: ["horizon"],
      liveProviders: expect.arrayContaining(["curve"]),
    });
    expect(report.drift[0]?.liveProviders).not.toContain("horizon");
  });

  it.each([
    ["fraxtal", '["curve"]', "2026-12-29T11:00:00Z"],
    ["ton", '["dexscreener"]', "2026-12-29T11:00:00Z"],
    ["monad", '["coingecko","geckoterminal","dexscreener"]', "2026-11-28T00:12:49Z"],
    ["plasma", '["coingecko","geckoterminal","dexscreener"]', "2026-12-21T23:01:17Z"],
  ])("allows only the reviewed %s additions until expiry", (chain, providers, observedAt) => {
    const tracked = new Set([`usdc-circle|${chain}:${censusRow.contract_address}`]);
    const row = { ...censusRow, chain, observed_at: Date.parse(observedAt) / 1000 };
    const report = (provider_set_json: string, now: string) => findDexCensusProviderDrift(
      extractCensusRows([{ ...row, provider_set_json }]), tracked, Date.parse(now));
    expect(report(providers, "2026-12-30").pending).toHaveLength(1);
    expect(report(providers, "2027-01-11").pending).toHaveLength(1);
    expect(report(providers, "2027-01-24T23:59:59Z").pending).toHaveLength(1);
    expect(report(providers, "2027-01-25T00:00:00Z").drift).toHaveLength(1);
    expect(report("[]", "2026-12-30").drift).toHaveLength(1);
  });

  it("allows only valid provider sets observed before a reviewed provider addition", () => {
    const tracked = new Set([`usdc-circle|plasma:${censusRow.contract_address}`]);
    const addedAt = Date.parse("2026-12-21T23:01:18Z") / 1000;
    const row = { ...censusRow, chain: "plasma", outcome: "verified_no_pools", observed_at: addedAt - 1,
      provider_set_json: '["coingecko","geckoterminal","dexscreener"]' };
    const isPending = (overrides: Record<string, unknown> = {}) => {
      const report = findDexCensusProviderDrift(extractCensusRows([{ ...row, ...overrides }]), tracked, Date.parse("2027-01-11"));
      expect(report.drift.length + report.pending.length).toBe(1);
      return report.pending.length === 1;
    };
    expect(isPending()).toBe(true);
    for (const observed_at of [addedAt, addedAt - 0.5, 0, -1, null]) expect(isPending({ observed_at })).toBe(false);
    for (const providers of [[], ["coingecko", "coingecko", "geckoterminal", "dexscreener"], ["coingecko", "geckoterminal", "dexscreener", "horizon"]]) {
      expect(isPending({ provider_set_json: JSON.stringify(providers) })).toBe(false);
    }
  });

  it("reports zero-row CLI coverage but fails invalid input before emitting evaluation output", () => {
    const dir = mkdtempSync(join(tmpdir(), "dex-census-admission-"));
    const path = join(dir, "rows.json");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      writeFileSync(path, JSON.stringify({ success: true, results: [] }));
      expect(runDexCensusProviderDriftCheck(["--rows", path])).toBe(0);
      expect(stdout.mock.calls.map(([text]) => String(text)).join("")).toContain("Census coverage: 0 rows, 0 tracked deployments.");
      stdout.mockClear();
      writeFileSync(path, JSON.stringify({ success: false, results: [] }));
      expect(() => runDexCensusProviderDriftCheck(["--rows", path])).toThrow("d1-query-failed");
      expect(stdout).not.toHaveBeenCalled();
    } finally { stdout.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });
});
