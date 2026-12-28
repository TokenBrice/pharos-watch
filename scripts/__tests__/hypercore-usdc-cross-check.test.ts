import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import {
  BLOCK_MAX_AGE_SEC,
  compareHypercoreUsdc,
  DIVERGENCE_THRESHOLD,
  PUBLISHED_MAX_AGE_SEC,
  readPublishedHypercoreUsdc,
  renderHypercoreReport,
  runHypercoreUsdcCheck,
} from "../maintenance/check-hypercore-usdc";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }));

const NOW = 1_793_199_000;
const input = () => ({ published: 100, supply: 80, escrow: 20, publishedAt: NOW - 600, blockTimestamps: [NOW, NOW, NOW, NOW], now: NOW });
const payload = (coin: Record<string, unknown> = {}) => ({
  _meta: { updatedAt: NOW - 600 },
  peggedAssets: [{ id: "usdc-circle", supplySource: "defillama", chainCirculating: { "Hyperliquid L1": { current: 100 } }, ...coin }],
});
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
interface RpcRequest { method: string; params: unknown[] }

function mockFetch(override?: (url: string, request: RpcRequest | null) => Response | undefined) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const request = init?.body ? JSON.parse(String(init.body)) as RpcRequest : null;
    const custom = override?.(url, request);
    if (custom) return custom;
    if (!request) return jsonResponse(payload());
    const isArbitrum = url === PUBLIC_RPC_URLS.arbitrum;
    let result: unknown;
    if (request.method === "eth_chainId") result = isArbitrum ? "0xa4b1" : "0x3e7";
    else if (request.method === "eth_getBlockByNumber") result = { number: "0x100", timestamp: `0x${NOW.toString(16)}` };
    else if (request.method === "eth_call") {
      const data = (request.params[0] as { data: string }).data;
      result = data === "0x313ce567" ? word(6n) : word(isArbitrum ? 20_000_000n : 80_000_000n);
    } else throw new Error(`Unexpected method ${request.method}`);
    return jsonResponse({ jsonrpc: "2.0", id: 1, result });
  });
}

afterEach(() => vi.restoreAllMocks());

describe("HyperCore USDC comparison", () => {
  it.each([98, 100, 102])("accepts aggregate %s, including exact threshold boundaries", aggregate => {
    expect(compareHypercoreUsdc({ ...input(), supply: aggregate - 20 })).toMatchObject({ status: "healthy", ratio: aggregate / 100 });
  });

  it.each([97.999, 102.001])("reports aggregate %s outside the threshold", aggregate => {
    expect(compareHypercoreUsdc({ ...input(), supply: aggregate - 20 })).toMatchObject({ status: "divergence", reason: "aggregate-outside-threshold" });
  });

  it("retains explicit zero and the configured threshold", () => {
    expect(DIVERGENCE_THRESHOLD).toBe(0.02);
    expect(compareHypercoreUsdc({ ...input(), supply: 0, escrow: 0 })).toMatchObject({ status: "divergence", ratio: 0 });
    expect(compareHypercoreUsdc({ ...input(), supply: 100, escrow: 0 })).toMatchObject({ status: "healthy", ratio: 1 });
  });

  it.each([{ published: 0 }, { published: -1 }, { published: NaN }, { supply: -1 }, { escrow: Infinity }])("withholds invalid amounts %j", change => {
    expect(compareHypercoreUsdc({ ...input(), ...change })).toEqual({ status: "unavailable", reason: "invalid-amount" });
  });

  it("accepts inclusive freshness budgets", () => {
    expect(compareHypercoreUsdc({ ...input(), publishedAt: NOW - PUBLISHED_MAX_AGE_SEC, blockTimestamps: Array(4).fill(NOW - BLOCK_MAX_AGE_SEC) })).toMatchObject({ status: "healthy" });
  });

  it.each([0, NaN, NOW + 61, NOW - PUBLISHED_MAX_AGE_SEC - 1])("withholds published clock %s", publishedAt => {
    expect(compareHypercoreUsdc({ ...input(), publishedAt })).toEqual({ status: "unavailable", reason: "published-clock-stale-or-invalid" });
  });

  it.each([[], [NOW], [NOW, NOW, NOW, 0], [NOW, NOW, NOW, NOW + 61], [NOW, NOW, NOW, NOW - BLOCK_MAX_AGE_SEC - 1]].map(blockTimestamps => ({ blockTimestamps })))("withholds incomplete or stale block clocks %j", ({ blockTimestamps }) => {
    expect(compareHypercoreUsdc({ ...input(), blockTimestamps })).toEqual({ status: "unavailable", reason: "block-clock-stale-or-invalid" });
  });
});

describe("Published HyperCore bucket admission", () => {
  it("reads the current USD bucket without price multiplication and keeps its source clock", () => {
    expect(readPublishedHypercoreUsdc(payload({ price: 0.5 }))).toMatchObject({ amount: 100, observedAt: NOW - 600, clock: "_meta.updatedAt", bucket: "Hyperliquid L1" });
    expect(readPublishedHypercoreUsdc(payload({ supplyObservedAt: NOW - 1200 }))).toMatchObject({ observedAt: NOW - 1200 });
  });

  it.each([
    { chainCirculating: { "Hyperliquid L1": { current: null } } },
    { chainCirculating: { "Hyperliquid L1": { current: 100 }, hyperliquid: { current: 100 } } },
    { chainCirculating: { "Hyperliquid L1": { current: 100 }, HyperEVM: { current: 0 } } },
    { supplyRestored: true }, { supplyUnavailableReason: "failed" }, { supplySource: "coingecko" }, { supplyObservedAt: null },
  ])("rejects incomplete or changed evidence %j", coin => {
    expect(() => readPublishedHypercoreUsdc(payload(coin))).toThrow();
  });

  it("rejects missing clocks, missing coin and duplicate coin identities", () => {
    expect(() => readPublishedHypercoreUsdc({ ...payload(), _meta: {} })).toThrow("published-clock-unavailable");
    expect(() => readPublishedHypercoreUsdc({ ...payload(), peggedAssets: [] })).toThrow("published-usdc-missing");
    const data = payload();
    data.peggedAssets.push(data.peggedAssets[0]);
    expect(() => readPublishedHypercoreUsdc(data)).toThrow("published-usdc-missing");
  });

  it.each([
    { generationAt: NOW + 3600, supplyObservedAt: NOW },
    { generationAt: NOW, supplyObservedAt: NOW + 3600 },
  ])("rejects a future source clock instead of hiding it with the other clock", ({ generationAt, supplyObservedAt }) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    expect(() => readPublishedHypercoreUsdc({ ...payload({ supplyObservedAt }), _meta: { updatedAt: generationAt } })).toThrow();
  });
});

describe("HyperCore live-read orchestration (offline)", () => {
  it("uses eleven reads, latest calls, verified decimals, and records bracket clocks", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const fetchImpl = mockFetch();
    const report = await runHypercoreUsdcCheck("test-key", fetchImpl as typeof fetch);
    expect(report).toMatchObject({ status: "healthy", ratio: 1, failures: [], hyperevm: { amount: 80, decimals: 6, before: { number: 256, timestamp: NOW }, after: { number: 256, timestamp: NOW } }, arbitrum: { amount: 20, decimals: 6 } });
    expect(fetchImpl).toHaveBeenCalledTimes(11);
    const metadata = JSON.parse(readFileSync("shared/data/stablecoins/coins/usdc-circle.json", "utf8")) as {
      contracts: Array<{ chain: string; address: string; decimals: number }>;
    };
    const hyperevm = metadata.contracts.find(contract => contract.chain === "hyperevm");
    const arbitrum = metadata.contracts.find(contract => contract.chain === "arbitrum");
    expect(hyperevm?.decimals).toBe(6);
    expect(arbitrum?.decimals).toBe(6);
    const calls: unknown[][] = [];
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("X-API-Key")).toBe(url.startsWith("https://api.pharos.watch/") ? "test-key" : null);
      if (init?.body) {
        const request = JSON.parse(String(init.body)) as RpcRequest;
        if (request.method === "eth_call") calls.push(request.params);
      }
    }
    expect(calls).toEqual([
      [{ to: hyperevm?.address, data: "0x313ce567" }, "latest"],
      [{ to: hyperevm?.address, data: "0x18160ddd" }, "latest"],
      [{ to: arbitrum?.address, data: "0x313ce567" }, "latest"],
      [{ to: arbitrum?.address, data: "0x70a082310000000000000000000000002df1c51e09aecf9cacb7bc98cb1742757f163df7" }, "latest"],
    ]);
    const body = renderHypercoreReport(report, "https://github.com/example/repo/actions/runs/1");
    expect(body).toContain("Due: 2026-10-28");
    expect(body).toContain("## Check");
    expect(body).toContain("https://github.com/example/repo/actions/runs/1");
    expect(body).toContain('"ratio": 1');
    expect(body).toContain("does not isolate HyperCore");
  });

  it("retries the entire HyperEVM read on the reviewed fallback and names failed provenance", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const fetchImpl = mockFetch(url => url === SUPPLY_RPC_DEFAULTS.hyperevm.rpcUrl ? new Response("unavailable", { status: 503 }) : undefined);
    const report = await runHypercoreUsdcCheck("test-key", fetchImpl as typeof fetch);
    expect(report).toMatchObject({ status: "healthy", hyperevm: { rpc: SUPPLY_RPC_DEFAULTS.hyperevm.fallbackRpcUrl, failedAttempts: [expect.stringContaining("http-503")] } });
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });

  it.each(["decimals", "rpc-error", "http-error", "malformed-word"])("withholds divergence on %s", async failure => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const fetchImpl = mockFetch((url, request) => {
      if (url !== PUBLIC_RPC_URLS.arbitrum || request?.method !== "eth_call") return;
      if (failure === "http-error") return new Response("unavailable", { status: 503 });
      if (failure === "rpc-error") return jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unavailable" } });
      if (failure === "malformed-word") return jsonResponse({ jsonrpc: "2.0", id: 1, result: "0x" });
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: word(18n) });
    });
    const report = await runHypercoreUsdcCheck("test-key", fetchImpl as typeof fetch);
    expect(report).toMatchObject({ status: "unavailable", reason: "required-read-failed", arbitrum: null });
    expect(report.failures).toHaveLength(1);
    expect(report).not.toHaveProperty("ratio");
  });

  it("withholds stale upstream evidence even when the observed aggregate would diverge", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const fetchImpl = mockFetch((_url, request) => !request ? jsonResponse({ ...payload({ chainCirculating: { "Hyperliquid L1": { current: 1 } } }), _meta: { updatedAt: NOW - PUBLISHED_MAX_AGE_SEC - 1 } }) : undefined);
    expect(await runHypercoreUsdcCheck("test-key", fetchImpl as typeof fetch)).toMatchObject({ status: "unavailable", reason: "published-clock-stale-or-invalid" });
  });
});

describe("HyperCore workflow issue lifecycle (offline)", () => {
  it("classifies healthy/divergence/unavailable verdicts in production-canaries and delegates reconciliation to incident job", () => {
    const workflow = parseYaml(readFileSync(".github/workflows/production-canaries.yml", "utf8")) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string; uses?: string; if?: string; with?: Record<string, string> }> }>;
    };
    const signalSteps = workflow.jobs.signals.steps;
    const classify = signalSteps.find(step => step.name === "Classify HyperCore USDC cross-check verdict")?.run;
    const reconcile = workflow.jobs.incident.steps.find(step => step.name === "Reconcile HyperCore USDC divergence issue");
    expect(classify).toBeTypeOf("string");
    expect(reconcile).toMatchObject({
      uses: "$/.github/actions/upsert-incident-issue",
      with: {
        key: "hypercore-usdc-cross-check",
        label: "ops:followup",
        outcome: "${{ needs.signals.outputs.hypercore_outcome }}",
      },
    });
    expect(reconcile?.if).toContain("needs.signals.outputs.hypercore_outcome == 'success' || needs.signals.outputs.hypercore_outcome == 'failure'");
    const dir = mkdtempSync(join(tmpdir(), "hypercore-issue-test-"));
    const signalsDir = join(dir, "signals");
    const out = join(dir, "gh.out");
    const summary = join(dir, "summary.md");
    try {
      spawnSync("mkdir", ["-p", signalsDir]);
      writeFileSync(join(signalsDir, "hypercore-usdc.md"), "report\n");
      for (const [status, expectedOutcome, expectedBodyReady] of [
        ["healthy", "success", "true"],
        ["divergence", "failure", "true"],
        ["unavailable", "unavailable", "false"],
      ] as const) {
        writeFileSync(join(signalsDir, "hypercore-usdc.json"), JSON.stringify({ status }));
        writeFileSync(out, "");
        writeFileSync(summary, "");
        const result = spawnSync("bash", ["-c", classify!], {
          encoding: "utf8",
          env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
        });
        expect(result.status, result.stderr).toBe(0);
        const output = readFileSync(out, "utf8");
        expect(output).toContain(`outcome=${expectedOutcome}\n`);
        expect(output).toContain(`body_ready=${expectedBodyReady}\n`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
