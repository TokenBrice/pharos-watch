import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findBareFetchCalls,
  scanProviderResilience,
} from "../ci/check-provider-resilience.ts";
import { PROVIDER_RESILIENCE_REGISTRY } from "../lib/provider-resilience-registry.mjs";
import { withTempRepo } from "./helpers/test-state";
import {
  findFetchBodyTimeoutViolations,
  main,
  scanFetchBodyTimeouts,
} from "../ci/check-fetch-body-timeouts.ts";
import { tmpdir } from "node:os";
import { extractCensusRows, findDexCensusProviderDrift, runDexCensusProviderDriftCheck } from "../ci/check-dex-census-provider-drift";

const validDirectFetchRegistry = [
  {
    id: "demo-direct",
    family: "demo",
    description: "Demo direct provider",
    files: ["worker/src/provider.ts"],
    tests: ["worker/src/provider.test.ts"],
    allowBareFetch: true,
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
    const parityTrial = PROVIDER_RESILIENCE_REGISTRY.find((entry) => entry.id === "rpc-provider-parity-trial")!;
    expect(parityTrial.requiredMarkers).toContain("CIRCUIT_SOURCE.DWELLIR_EVM");

    withTempRepo("pharos-provider-resilience", {
      "worker/src/provider.ts": "AbortSignal.timeout; cancelResponseBodyQuietly;",
      "worker/src/provider.test.ts": "export {};",
    }, (cwd) => {
      const report = scanProviderResilience({
        cwd,
        registry: validDirectFetchRegistry,
        requiredFamilies: ["demo"],
        directFetchRoots: ["worker/src"],
      });
      expect(report.violations.map((violation) => violation.kind)).toEqual(["missing-circuit-source-marker"]);
    });
  });

  it.each(["fetch", "request"])("passes a registered direct %s provider with resilience coverage", (callee) => {
    withTempRepo("pharos-provider-resilience", {
      "worker/src/provider.ts": `
        const marker = "CIRCUIT_SOURCE.DEMO";
        const request = fetch;
        async function cancelResponseBodyQuietly(res: Response) { await res.body?.cancel(); }
        export async function run() {
          const res = await ${callee}("https://example.test", { signal: AbortSignal.timeout(1000) });
          await cancelResponseBodyQuietly(res);
        }
      `,
      "worker/src/provider.test.ts": "export {};",
    }, (cwd) => {
      const report = scanProviderResilience({
        cwd,
        registry: validDirectFetchRegistry,
        requiredFamilies: ["demo"],
        directFetchRoots: ["worker/src"],
      });

      expect(report.violations).toEqual([]);
    });
  });

  it.each(["fetch", "request"])("fails when a registered fetchWithRetry surface adds bare %s", (callee) => {
    withTempRepo("pharos-provider-resilience", {
      "worker/src/provider.ts": `
        import { fetchWithRetry } from "./fetch-retry";
        const request = fetch;
        export async function run() {
          await ${callee}("https://example.test", { signal: AbortSignal.timeout(1000) });
          await fetchWithRetry("https://example.test");
        }
      `,
      "worker/src/provider.test.ts": "export {};",
    }, (cwd) => {
      const report = scanProviderResilience({
        cwd,
        registry: [{
          id: "demo-wrapper",
          family: "demo",
          description: "Demo wrapper provider",
          files: ["worker/src/provider.ts"],
          tests: ["worker/src/provider.test.ts"],
          allowBareFetch: false,
          resilience: {
            transport: "fetchWithRetry",
            timeout: "Uses fetchWithRetry.",
            body: "Uses fetchWithRetry.",
            circuitSources: [],
          },
          requiredMarkers: ["fetchWithRetry"],
        }],
        requiredFamilies: ["demo"],
        directFetchRoots: ["worker/src"],
      });

      expect(report.violations.map((violation) => violation.kind)).toContain("direct-fetch-not-allowed");
    });
  });

  it("still scans a bare fetch spelled with a unicode escape", () => {
    withTempRepo("pharos-provider-resilience", {
      "worker/src/escaped.ts": "export async function run() { return \\u0066etch(url); }",
    }, (cwd) => {
      const report = scanProviderResilience({
        cwd,
        registry: [],
        requiredFamilies: [],
        directFetchRoots: ["worker/src"],
      });

      expect(report.violations.map((violation) => violation.kind)).toContain("unregistered-direct-fetch");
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
      const report = scanProviderResilience({
        cwd,
        registry: [],
        requiredFamilies: [],
        directFetchRoots: ["worker/src"],
      });

      expect(report.violations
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
      const report = scanProviderResilience({
        cwd,
        registry: [],
        requiredFamilies: [],
        directFetchRoots: ["worker/src"],
      });

      expect(report.violations.map((violation) => violation.kind)).toContain("unregistered-direct-fetch");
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

  it("detects qualified and aliased fetchWithRetry calls", () => {
    const violations = findFetchBodyTimeoutViolations(`
      export async function run(dependencies) {
        const retryFetch = fetchWithRetry;
        const first = await dependencies.fetchWithRetry("https://example.test/first");
        const second = await retryFetch("https://example.test/second");
        await first.text();
        return await second.json();
      }
    `);

    expect(violations.map((violation) => violation.variable)).toEqual(["first", "second"]);
    expect(violations.map((violation) => violation.method)).toEqual(["text", "json"]);
  });

  it("detects later same-line body reads after unrelated json/text calls", () => {
    const violations = findFetchBodyTimeoutViolations(`
      import { fetchWithRetry } from "../lib/fetch-retry";
      export async function run(cache) {
        const res = await fetchWithRetry("https://example.test");
        return cache.json(await res.text());
      }
    `);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      variable: "res",
      method: "text",
      fetchLine: 4,
      bodyLine: 5,
    });
  });

  it("detects body reads from destructured Promise.all fetchWithRetry responses", () => {
    const violations = findFetchBodyTimeoutViolations(`
      import { fetchWithRetry } from "../lib/fetch-retry";
      export async function run() {
        const [marketChartRes, coinRes] = await Promise.all([
          fetchWithRetry("https://example.test/market"),
          dependencies.fetchWithRetry("https://example.test/coin"),
        ]);
        if (!marketChartRes?.ok) return null;
        await marketChartRes.json();
        return coinRes ? await coinRes.text() : null;
      }
    `);

    expect(violations).toHaveLength(2);
    expect(violations.map((violation) => violation.variable)).toEqual(["marketChartRes", "coinRes"]);
    expect(violations.map((violation) => violation.method)).toEqual(["json", "text"]);
  });

  it("preserves omitted Promise.all slots", () => {
    const violations = findFetchBodyTimeoutViolations(`
      async function run() {
        const [, res] = await Promise.all([other(), fetchWithRetry(url)]);
        return res.json();
      }
    `);
    expect(violations.map(({ variable, method }) => ({ variable, method }))).toEqual([
      { variable: "res", method: "json" },
    ]);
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

  it("reports every raw body read without a debt allowlist", () => {
    withTempRepo("pharos-fetch-body-timeouts", {
      "worker/src/cron/provider.ts": `
        import { fetchWithRetry } from "../lib/fetch-retry";
        export async function run() {
          const res = await fetchWithRetry("https://example.test");
          if (!res?.ok) return null;
          return await res.text();
        }
      `,
      "worker/src/g.ts": `import { fetchJsonWithRetry as getBody, type JsonRequestExecutor } from "./lib/json-request";
import { getChainObservationRequests as reqs } from "./lib/chain-observation-context";
function f<T>(e: JsonRequestExecutor){fetchJsonX<T>();fetchJsonX<unknown>();fetchJsonWithSchema<S>();x.fetchJsonY<A>();getBody<{\n  balance: number;\n}>();reqs(c).get<A>();reqs(c).post<unknown>();e.post<B>();}`,
    }, (cwd) => {
      expect(scanFetchBodyTimeouts({ cwd })).toEqual([
        expect.objectContaining({
          file: "worker/src/cron/provider.ts",
          variable: "res",
          method: "text",
        }),
      ]);
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(main()).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("worker/src/cron/provider.ts:6 res.text() after fetchWithRetry at line 4"),
        );
        expect(errorSpy.mock.calls.flat().filter((l) => String(l).includes("g.ts"))).toEqual([
          "  - worker/src/g.ts:3 fetchJsonY<A>",
          "  - worker/src/g.ts:3 getBody<{ balance: number; }>",
          "  - worker/src/g.ts:5 jsonRequestExecutor.get<A>",
          "  - worker/src/g.ts:5 jsonRequestExecutor.post<B>",
        ]);
      } finally {
        cwdSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  it("still scans a fetchWithRetry alias spelled with a unicode escape", () => {
    withTempRepo("pharos-fetch-body-timeouts", {
      "worker/src/cron/provider.ts": [
        "export async function run() {",
        "  const res = await \\u0066etchWithRetry(url);",
        "  return res.text();",
        "}",
      ].join("\n"),
    }, (cwd) => {
      expect(scanFetchBodyTimeouts({ cwd })).toEqual([
        expect.objectContaining({ file: "worker/src/cron/provider.ts", variable: "res", method: "text" }),
      ]);
    });
  });

  it("passes when response bodies use the timeout-safe helpers", () => {
    withTempRepo("pharos-fetch-body-timeouts", {
      "worker/src/cron/provider.ts": "export async function run() { return fetchJsonWithRetry(url); }",
    }, (cwd) => {
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(scanFetchBodyTimeouts({ cwd })).toEqual([]);
        expect(main()).toBe(0);
        expect(logSpy).toHaveBeenCalledWith("Fetch body timeout check passed (no raw body reads after fetchWithRetry).");
      } finally {
        cwdSpy.mockRestore();
        logSpy.mockRestore();
      }
    });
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
      expect(findDexCensusProviderDrift(extractCensusRows(payload))).toEqual({ scannedRowCount: 0, trackedRowCount: 0, drift: [] });
    }
  });

  it("preserves attribution and orphan exclusion across raw and nested Wrangler inputs", () => {
    const populated = { ...censusRow, provider_set_json: '["curve"]' };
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
