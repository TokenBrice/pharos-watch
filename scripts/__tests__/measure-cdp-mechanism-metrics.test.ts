import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCaptureBody } from "../lib/mechanism-measurement/capture-summary";
import { fetchBlockByNumber } from "../lib/mechanism-measurement/core";
import { redactRpcUrlForEvidence } from "../lib/mechanism-measurement/rpc-provenance";
import { captureFixture, cleanupCaptures, remote } from "./measure-cdp-mechanism-metrics.test-support";

afterEach(() => {
  cleanupCaptures();
  vi.unstubAllGlobals();
});

describe("redactRpcUrlForEvidence", () => {
  it("keeps only the RPC origin for evidence and logs", () => {
    expect(redactRpcUrlForEvidence("https://user:pass@example.com/v3/SECRET?apiKey=PRIVATE#fragment")).toBe(
      "https://example.com",
    );
    expect(redactRpcUrlForEvidence("https://ethereum-rpc.publicnode.com")).toBe("https://ethereum-rpc.publicnode.com");
    expect(redactRpcUrlForEvidence("not a url")).toBe("[invalid-rpc-url]");
  });
});

describe("fetchBlockByNumber", () => {
  it("rejects an RPC header for a different block before evidence can be recorded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        number: "0x65",
        hash: `0x${"ab".repeat(32)}`,
        timestamp: "0x1",
      },
    })));
    await expect(fetchBlockByNumber("https://rpc.example.test", 100)).rejects.toThrow(
      "RPC response was labelled as block 101",
    );
  });
});

describe("capture resolution", () => {
  it("resolves opaque cached bytes without contacting R2", async () => {
    const capture = captureFixture();
    writeFileSync(capture.cachePath, capture.body);
    const get = vi.fn(async () => { throw new Error("offline"); });
    expect(await resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(get) })).toEqual(capture.body);
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects tampered cache bytes rather than falling through to R2", async () => {
    const capture = captureFixture();
    writeFileSync(capture.cachePath, "tampered");
    const get = vi.fn(async () => capture.body);
    await expect(resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(get) })).rejects.toThrow(/integrity mismatch/);
    expect(get).not.toHaveBeenCalled();
  });

  it("prefers pinned data and persists it for a subsequent offline read", async () => {
    const capture = captureFixture();
    const get = vi.fn(async (key: string) => key.startsWith("pinned/") ? capture.body : Buffer.from("wrong ordinary data"));
    expect(await resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(get) })).toEqual(capture.body);
    expect(get.mock.calls.map(([key]) => key)).toEqual([capture.r2Key.replace("captures/", "pinned/")]);
    expect(readFileSync(capture.cachePath)).toEqual(capture.body);
    const offline = remote(async () => { throw new Error("offline"); });
    expect(await resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: offline })).toEqual(capture.body);
  });

  it("falls through missing pinned data to gzip ordinary data and rejects total absence", async () => {
    const capture = captureFixture();
    const get = vi.fn(async (key: string) => key.startsWith("pinned/") ? null : gzipSync(capture.body));
    expect(await resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(get) })).toEqual(capture.body);
    expect(get.mock.calls.map(([key]) => key)).toEqual([capture.r2Key.replace("captures/", "pinned/"), capture.r2Key]);
    rmSync(capture.cachePath);
    await expect(resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(async () => null) })).rejects.toThrow(
      "capture " + capture.sha256 + " expired: non-replayable",
    );
  });

  it("rejects remote corruption without writing cache", async () => {
    const capture = captureFixture();
    await expect(resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(async () => gzipSync(Buffer.from("tampered"))) })).rejects.toThrow(/integrity mismatch/);
    expect(existsSync(capture.cachePath)).toBe(false);
  });

  it("prefers the local artifact over corrupt cache and remote storage", async () => {
    const capture = captureFixture();
    writeFileSync(capture.bodyPath, "local artifact");
    writeFileSync(capture.cachePath, "corrupt cache");
    const get = vi.fn(async () => { throw new Error("offline"); });
    expect(await resolveCaptureBody(capture.bodyPath, { ...capture, r2Client: remote(get) })).toEqual(Buffer.from("local artifact"));
    expect(get).not.toHaveBeenCalled();
  });
});
