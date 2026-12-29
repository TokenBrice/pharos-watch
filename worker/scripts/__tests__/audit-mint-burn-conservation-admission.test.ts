import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { missingBridgeMatcher } from "../lib/mint-burn-bridge-coverage";
import { runAdmissionAuditCli } from "../audit-mint-burn-conservation-admission";
import { MINT_BURN_CONFIGS } from "../../src/lib/mint-burn-contracts";
import { transferMintBurn } from "../../src/lib/mint-burn-contracts-helpers";
import { conservationShardName, loadConservationReviews, renderMintBurnConservationRuntime } from "../../../scripts/maintenance/generate-mint-burn-conservation-runtime";
import type { ReviewedConservationEntry } from "../../src/lib/mint-burn-conservation";

const reviewedSidecar = loadConservationReviews<ReviewedConservationEntry>();
const snapshot = (directory: string) => JSON.stringify(loadConservationReviews<ReviewedConservationEntry>(directory));
const config = MINT_BURN_CONFIGS.find((item) => item.stablecoinId === "gusd-gemini")!;
const reviewed = reviewedSidecar.entries.find((item) => item.stablecoinId === config.stablecoinId)!;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const directories: string[] = [];
const word = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;

beforeEach(() => {
  vi.stubEnv("ALCHEMY_API_KEY", "test-only");
  vi.spyOn(process, "loadEnvFile").mockImplementation(() => undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  directories.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

interface AdmissionFixture {
  directory: string; semanticDir: string; sidecarPath: string; runtimePath: string; semanticPath: string;
  review: typeof reviewed & { configDecimals: number; semanticVerdict: string };
}

function fixture(): AdmissionFixture {
  const directory = mkdtempSync(join(tmpdir(), "pharos-conservation-cli-"));
  directories.push(directory);
  const semanticDir = join(directory, "semantic"); mkdirSync(semanticDir);
  const sidecarPath = join(directory, "reviewed"), runtimePath = join(directory, "runtime.json");
  mkdirSync(sidecarPath);
  for (const entry of reviewedSidecar.entries) {
    writeFileSync(join(sidecarPath, conservationShardName(entry)), JSON.stringify(entry));
  }
  writeFileSync(runtimePath, "runtime-sentinel");
  const review = { ...reviewed, configDecimals: config.decimals, semanticVerdict: "standard-transfer" };
  const semanticPath = join(semanticDir, `${config.stablecoinId}__${config.chain.chainId}-${config.contractAddress.toLowerCase()}.json`);
  writeFileSync(semanticPath, JSON.stringify(review));
  return { directory, semanticDir, sidecarPath, runtimePath, semanticPath, review };
}

function installRpcFixture(failingSecondWindow = false) {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(await new Request(input, init).text()) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const reply = (call: { id: number; method: string; params: unknown[] }) => {
      let result: unknown;
      if (call.method === "eth_getBlockByNumber") {
        const block = Number(call.params[0]);
        result = { number: `0x${block.toString(16)}`, timestamp: `0x${(1000 + block).toString(16)}`, hash: word(block) };
      } else if (call.method === "eth_call") {
        const pin = call.params[1] as { blockHash: string };
        result = (call.params[0] as { data: string }).data === "0x0e136b19" ? word(0) : word(failingSecondWindow && pin.blockHash === word(98) ? 101 : 100);
      } else if (call.method === "eth_getStorageAt") result = word(0);
      else if (call.method === "eth_getLogs") result = [];
      else throw new Error(`Unexpected fixture method ${call.method}`);
      return { jsonrpc: "2.0", id: call.id, result };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

async function seedJournal(f: AdmissionFixture, second = false, fail = false) {
  installRpcFixture(fail);
  const out = join(f.directory, "seed");
  const run = runAdmissionAuditCli(["--ids", config.stablecoinId, "--out", out, "--to-block", "102", "--window-blocks", "2", ...(second ? ["--second-window-to", "98"] : [])], f);
  if (fail) await expect(run).rejects.toThrow("audited window(s) not ok"); else await run;
  return join(out, "journal.jsonl");
}

async function replayFixture(second = false, fail = false) {
  const f = fixture(), journal = await seedJournal(f, second, fail);
  return { f, journal, before: snapshot(f.sidecarPath) };
}
const expectUnchanged = (f: AdmissionFixture, before: string) => {
  expect(snapshot(f.sidecarPath)).toBe(before);
  expect(readFileSync(f.runtimePath, "utf8")).toBe("runtime-sentinel");
};
const replayArgs = (f: AdmissionFixture, journal: string, extra: string[] = []) => ["--ids", config.stablecoinId, "--out", join(f.directory, "replay"), "--replay", journal, ...extra];
const draftArgs = (f: AdmissionFixture) => ["--semantic-dir", f.semanticDir, "--emit-sidecar-draft"];
const draft = (f: AdmissionFixture): ReviewedConservationEntry[] => readJson(join(f.directory, "replay", "sidecar-draft.json"));

it("requires a matcher for an external validator deployment", () => {
  const leg = MINT_BURN_CONFIGS.find((c) => c.stablecoinId === "rlusd-ripple" && c.chain.chainId === "ethereum")!;
  const coin = TRACKED_META_BY_ID.get(leg.stablecoinId)!;
  expect(missingBridgeMatcher(coin, leg)).toBeNull();
  expect(missingBridgeMatcher(coin, { ...leg, bridgeDetection: [] })).toContain(leg.contractAddress);
});

describe("conservation admission CLI journal and write boundary", () => {
  it("keeps the reviewed XAUH implementation guard without a replacement semantic file", async () => {
    const f = fixture();
    installRpcFixture();
    await expect(runAdmissionAuditCli(["--ids", "xauh-herculis", "--out", f.directory, "--to-block", "102", "--window-blocks", "2"], f)).rejects.toThrow("invariant-view-mismatch");
  });

  it("reports reviewed unsupported identities without credentials, network, or a fabricated audited range", async () => {
    const f = fixture();
    const unsupported = MINT_BURN_CONFIGS.find((item) => item.stablecoinId === "a7a5-old-vector")!;
    const network = vi.fn(() => { throw new Error("Unsupported audit reached network"); });
    vi.stubGlobal("fetch", network);
    vi.stubEnv("ALCHEMY_API_KEY", "");
    const out = join(f.directory, "unsupported");
    await expect(runAdmissionAuditCli(["--ids", unsupported.stablecoinId, "--out", out], f)).rejects.toThrow("unsupported (rebasing-supply-without-events)");
    expect(network).not.toHaveBeenCalled();
    expect(process.loadEnvFile).not.toHaveBeenCalled();
    const result = readJson(join(out, `${unsupported.chain.chainId}-${unsupported.contractAddress}.json`));
    expect([result.window, result.record.fromBlock, result.record.toBlock]).toEqual([null, null, null]);
    expect(result.record).toMatchObject({ status: "unsupported", reason: "rebasing-supply-without-events" });
    expect(result.record).not.toHaveProperty("residualRaw");
    expect(readFileSync(join(out, "journal.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("audits Ethereum USDT while reporting Tron unsupported without an Alchemy route or semantic file", async () => {
    const f = fixture(), out = join(f.directory, "usdt");
    const [ethereum, avalanche, tron] = ["ethereum", "avalanche", "tron"].map((chain) => MINT_BURN_CONFIGS.find((i) => i.stablecoinId === "usdt-tether" && i.chain.chainId === chain)!);
    for (const [cfg, semanticVerdict] of [[ethereum, "config-events"], [avalanche, "standard-transfer"]] as const) {
      const review = reviewedSidecar.entries.find((i) => i.stablecoinId === "usdt-tether" && i.chainId === cfg.chain.chainId)!;
      writeFileSync(join(f.semanticDir, `usdt-tether__${cfg.chain.chainId}-${cfg.contractAddress}.json`), JSON.stringify({ ...review, configDecimals: cfg.decimals, semanticVerdict }));
    }
    const network = installRpcFixture();
    await expect(runAdmissionAuditCli(["--ids", "usdt-tether", "--out", out, "--to-block", "102", "--window-blocks", "2", "--semantic-dir", f.semanticDir], f)).rejects.toThrow("unsupported (tron-historical-state-unavailable)");
    expect(network).toHaveBeenCalled();
    expect(network.mock.calls.every(([r]) => /^https:\/\/(?:eth|avax)-mainnet\.g\.alchemy\.com\//.test((r as Request).url))).toBe(true);
    expect(readJson(join(out, `ethereum-${ethereum.contractAddress}.json`)).record.status).toBe("ok");
    const tronResult = readJson(join(out, `tron-${tron.contractAddress}.json`));
    expect([tronResult.config.address, tronResult.window]).toEqual([tron.contractAddress, null]);
    expect(tronResult.record).toMatchObject({ status: "unsupported", reason: "tron-historical-state-unavailable", address: tron.contractAddress });
    expect(tronResult.record).not.toHaveProperty("residualRaw");
  });

  it("replays the original bytes and record without credentials, network, semantics, or implicit merge", async () => {
    const { f, journal, before } = await replayFixture();
    const network = vi.fn(() => { throw new Error("Replay reached network"); });
    vi.stubGlobal("fetch", network); vi.stubEnv("ALCHEMY_API_KEY", "");
    await runAdmissionAuditCli(replayArgs(f, journal), f);
    expect(network).not.toHaveBeenCalled();
    const bytes = readFileSync(journal, "utf8"), fn = `${config.chain.chainId}-${config.contractAddress.toLowerCase()}.json`;
    expect(readFileSync(join(f.directory, "replay", "journal.jsonl"), "utf8")).toBe(bytes);
    expect(readFileSync(join(f.directory, "replay", fn), "utf8")).toBe(readFileSync(join(f.directory, "seed", fn), "utf8"));
    expect(readJson(join(f.directory, "replay", fn)).journalSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(existsSync(join(f.directory, "replay", "sidecar-draft.json"))).toBe(false);
    expectUnchanged(f, before);
  });

  it("drafts complete passing windows without merging", async () => {
    const { f, journal, before } = await replayFixture(true);
    await runAdmissionAuditCli(replayArgs(f, journal, draftArgs(f)), f);
    expect(draft(f)).toHaveLength(1);
    expect(draft(f)[0]).toMatchObject({ disposition: "admitted", decimals: config.decimals, invariant: "transfer-supply" });
    expect(draft(f)[0].windows).toHaveLength(2);
    expectUnchanged(f, before);
  });

  it("does not admit a passing first window when the disjoint second window fails", async () => {
    const { f, journal, before } = await replayFixture(true, true);
    await expect(runAdmissionAuditCli(replayArgs(f, journal, draftArgs(f)), f)).rejects.toThrow("audited window(s) not ok");
    expect(draft(f)).toEqual([]);
    expect(snapshot(f.sidecarPath)).toBe(before);
    await expect(runAdmissionAuditCli(replayArgs(f, journal, [...draftArgs(f), "--merge-into-sidecar"]), f)).rejects.toThrow("no sidecar entries to merge");
    expect(readFileSync(f.runtimePath, "utf8")).toBe("runtime-sentinel");
  });

  it.each([
    { chainId: "wrong-chain" }, { stablecoinId: "wrong-id" },
    { address: word(999).slice(0, 42) }, { configDecimals: config.decimals + 1 },
  ])("rejects semantic identity mismatch %j before output or merge", async (mismatch) => {
    const { f, journal, before } = await replayFixture();
    writeFileSync(f.semanticPath, JSON.stringify({ ...f.review, ...mismatch }));
    await expect(runAdmissionAuditCli(replayArgs(f, journal, [...draftArgs(f), "--merge-into-sidecar"]), f)).rejects.toThrow("identity does not match the config");
    expect(existsSync(join(f.directory, "replay"))).toBe(false);
    expect(snapshot(f.sidecarPath)).toBe(before);
  });

  it("keeps unknown semantic verdicts pending even after a passing replay", async () => {
    const { f, journal } = await replayFixture();
    writeFileSync(f.semanticPath, JSON.stringify({ ...f.review, semanticVerdict: "unproven-law" }));
    await runAdmissionAuditCli(replayArgs(f, journal, draftArgs(f)), f);
    expect(draft(f)).toEqual([]);
  });

  it("retains explicit unsupported evidence without manufacturing passing windows", async () => {
    const { f, journal } = await replayFixture();
    writeFileSync(f.semanticPath, JSON.stringify({ ...f.review, semanticVerdict: "unsupported", unsupportedReason: "rebasing-supply-without-events" }));
    await expect(runAdmissionAuditCli(replayArgs(f, journal, [...draftArgs(f), "--merge-into-sidecar"]), f)).rejects.toThrow("audited window(s) not ok");
    expect(draft(f)[0]).toMatchObject({ disposition: "unsupported", unsupportedReason: "rebasing-supply-without-events", windows: [] });
    // Explicit merge precedes the aggregate audit exit; unsupported evidence is
    // a reviewed exclusion, not a claim that an audit passed.
    const merged = loadConservationReviews<ReviewedConservationEntry>(f.sidecarPath);
    expect(merged.entries.find((entry: ReviewedConservationEntry) => entry.stablecoinId === config.stablecoinId)).toMatchObject(draft(f)[0]);
    expect(readFileSync(f.runtimePath, "utf8")).toBe(renderMintBurnConservationRuntime(merged));
  });

  it("never admits or merges a failed replay with missing RPC exchanges", async () => {
    const { f, journal, before } = await replayFixture();
    const missing = join(f.directory, "missing-exchanges.jsonl");
    writeFileSync(missing, `${readFileSync(journal, "utf8").split("\n")[0]}\n`);
    const network = vi.fn(() => { throw new Error("Replay reached network"); });
    vi.stubGlobal("fetch", network);
    await expect(runAdmissionAuditCli(replayArgs(f, missing, [...draftArgs(f), "--merge-into-sidecar"]), f)).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
    expect(draft(f)).toEqual([]);
    expectUnchanged(f, before);
  });

  it("requires explicit draft intent before merge and leaves destinations untouched", async () => {
    const f = fixture();
    await expect(runAdmissionAuditCli(["--ids", config.stablecoinId, "--out", join(f.directory, "replay"), "--merge-into-sidecar"], f)).rejects.toThrow("requires --emit-sidecar-draft");
    expect(existsSync(join(f.directory, "replay"))).toBe(false);
    expect(readFileSync(f.runtimePath, "utf8")).toBe("runtime-sentinel");
  });

  it("rejects duplicate evidence under a filename that does not match the identity", () => {
    const f = fixture();
    writeFileSync(join(f.sidecarPath, "other.json"), JSON.stringify(reviewed));
    expect(() => loadConservationReviews(f.sidecarPath)).toThrow(/identity mismatch/);
  });

  it("rejects an admitted shard with missing or malformed windows before projecting runtime eligibility", () => {
    const pyusd = reviewedSidecar.entries.find((item) => item.chainId === "arbitrum" && item.stablecoinId === "pyusd-paypal")!;
    expect(pyusd.disposition).toBe("admitted");
    expect(() => renderMintBurnConservationRuntime({
      version: 1,
      entries: [{ ...pyusd, windows: [] }],
    })).toThrow(/failed admission validation.*at least one window/);
    const firstWindow = pyusd.windows![0]!;
    for (const badWindow of [
      { ...firstWindow, mintRaw: "", burnRaw: "", supplyDeltaRaw: "" },
      { ...firstWindow, fromBlockHash: "" },
      { ...firstWindow, toBlockHash: `0x${"0".repeat(64)}` },
    ]) {
      expect(() => renderMintBurnConservationRuntime({
        version: 1,
        entries: [{ ...pyusd, windows: [badWindow] }],
      })).toThrow(/failed admission validation.*at least one window/);
    }
  });

  it("explicitly replaces one identity and regenerates the byte-exact runtime projection", async () => {
    const { f, journal } = await replayFixture();
    const previous = { version: 1, entries: reviewedSidecar.entries.map((entry) => entry.stablecoinId === config.stablecoinId ? { ...entry, decimals: config.decimals + 1 } : entry) };
    writeFileSync(join(f.sidecarPath, conservationShardName(reviewed)), JSON.stringify({ ...reviewed, decimals: config.decimals + 1 }));
    await runAdmissionAuditCli(replayArgs(f, journal, [...draftArgs(f), "--merge-into-sidecar"]), f);
    const merged = loadConservationReviews<ReviewedConservationEntry>(f.sidecarPath);
    expect(merged.entries).toHaveLength(previous.entries.length);
    expect(merged.entries.filter((entry: ReviewedConservationEntry) => entry.stablecoinId === config.stablecoinId)).toEqual(draft(f));
    for (const entry of previous.entries.filter((item) => item.stablecoinId !== config.stablecoinId)) expect(merged.entries).toContainEqual(entry);
    expect(readFileSync(f.runtimePath, "utf8")).toBe(renderMintBurnConservationRuntime(merged));
  });

  it("audits and replays via DWELLIR_API_KEY without ALCHEMY_API_KEY", async () => {
    const f = fixture(), out = join(f.directory, "dw");
    vi.stubEnv("ALCHEMY_API_KEY", ""); vi.stubEnv("DWELLIR_API_KEY", "dw-key");
    const net = installRpcFixture();
    await runAdmissionAuditCli(["--ids", config.stablecoinId, "--out", out, "--to-block", "102", "--window-blocks", "2"], f);
    expect(net.mock.calls.every(([r]) => (r as Request).url.includes(".n.dwellir.com"))).toBe(true);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network"); })); vi.stubEnv("DWELLIR_API_KEY", "");
    await runAdmissionAuditCli(replayArgs(f, join(out, "journal.jsonl")), f);
    const fn = `${config.chain.chainId}-${config.contractAddress.toLowerCase()}.json`;
    expect(readFileSync(join(f.directory, "replay", fn), "utf8")).toBe(readFileSync(join(out, fn), "utf8"));
  });

  it("audits offline --candidate-specs entries and refuses --merge-into-sidecar", async () => {
    const f = fixture(), out = join(f.directory, "cand"), specsPath = join(f.directory, "candidates.json");
    const addr = "0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7", before = snapshot(f.sidecarPath);
    writeFileSync(specsPath, JSON.stringify([{ chain: "avalanche", stablecoinId: "usdt-tether", contractAddressOverride: addr, decimalsOverride: 6, dustThreshold: 10_000, startBlock: 50_000_000, events: transferMintBurn(), tier: "extended" }]));
    writeFileSync(join(f.semanticDir, `usdt-tether__avalanche-${addr}.json`), JSON.stringify({ ...f.review, chainId: "avalanche", stablecoinId: "usdt-tether", address: addr, configDecimals: 6, identity: { sourceVerified: true, externalMatches: [{ source: "test", value: addr }], onChain: { decimals: 6 } } }));
    await expect(runAdmissionAuditCli(["--candidate-specs", specsPath, "--ids", "usdt-tether", "--out", out, ...draftArgs(f), "--merge-into-sidecar"], f)).rejects.toThrow("cannot be used together");
    expectUnchanged(f, before);
    installRpcFixture();
    await runAdmissionAuditCli(["--candidate-specs", specsPath, "--ids", "usdt-tether", "--out", out, "--to-block", "102", "--window-blocks", "2", ...draftArgs(f)], f);
    expect(readJson(join(out, `avalanche-${addr}.json`)).record.status).toBe("ok");
    expect(readJson(join(out, "sidecar-draft.json"))[0]).toMatchObject({ chainId: "avalanche", stablecoinId: "usdt-tether", address: addr, disposition: "admitted" });
    expectUnchanged(f, before);
  });
});
