import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cloudflareKv, selectD1Statement } from "../lib/cloudflare-api";
import { readEnvKey } from "../lib/env-local";
import { jsonRpcCall, JsonRpcError } from "../lib/json-rpc-client";
import { fetchMaintenanceJson } from "../lib/maintenance-api";
import { markdownValue } from "../lib/markdown-report";
import { withTempRepo } from "./helpers/test-state";

const access = { token: "secret-fixture", accountId: "a".repeat(32), namespace: "b".repeat(32) };
const databaseId = "01234567-89ab-cdef-0123-456789abcdef";

describe("Cloudflare transport", () => {
  it("validates targets and rejects D1 mutations before making a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => cloudflareKv({ ...access, accountId: "../", fetchImpl })).toThrow();
    for (const sql of [
      "DELETE FROM cache",
      "SELECT 1; DROP TABLE cache",
      "WITH x AS (SELECT 1) UPDATE cache SET value = 1",
      "SELECT 1 -- don't\n; DELETE FROM cache WHERE x = '1'",
      "SELECT 1 /* don't */; DELETE FROM cache WHERE x = '1'",
      "SELECT 'unterminated; DELETE FROM cache",
      "SELECT 1 /* unterminated",
      'SELECT "--"; DELETE FROM cache',
      "SELECT `--`; DELETE FROM cache",
      "SELECT [--]; DELETE FROM cache",
      'SELECT "unterminated',
      "SELECT `unterminated",
      "SELECT [unterminated",
      "WITH x AS (SELECT 1) REPLACE INTO cache VALUES ('a', 'b')",
      "SELECT 1; VACUUM",
      "SELECT 1; BEGIN",
    ]) {
      await expect(selectD1Statement({ ...access, databaseId, fetchImpl }, sql)).rejects.toThrow("SELECT");
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    // Read-only scalar SQLite REPLACE(...) calls and strings containing keywords remain allowed.
    fetchImpl.mockResolvedValueOnce(Response.json({ success: true, result: [{ success: true, results: [{ v: "b" }] }] }));
    const result = await selectD1Statement(
      { ...access, databaseId, fetchImpl },
      "SELECT REPLACE(key, 'a', 'b') AS v FROM cache WHERE key = 'DELETE -- ok'",
    );
    expect(result.results).toEqual([{ v: "b" }]);
  });

  it("preserves binary KV bytes, requires write receipts and distinguishes a missing required key", async () => {
    const bytes = new Uint8Array([0, 128, 255]);
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(bytes))
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ success: false }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockRejectedValueOnce(new Error(access.token));
    const kv = cloudflareKv({ ...access, fetchImpl });
    expect(await kv.get("a/b")).toEqual(Buffer.from(bytes));
    await kv.put("a/b", bytes);
    await expect(kv.delete("a/b")).rejects.toThrow("acknowledged");
    expect(await kv.getOptional("a/b")).toBeNull();
    await expect(kv.get("a/b")).rejects.toThrow("404");
    await expect(kv.get("a/b")).rejects.toThrow(/^Cloudflare request failed$/);
    expect(fetchImpl.mock.calls[1][1]?.body).toEqual(bytes);
    expect(fetchImpl.mock.calls[2][1]?.method).toBe("DELETE");
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(String(url)).toMatch(/\/values\/a%2Fb$/);
      expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
    }
  });
});

describe("JSON-RPC transport", () => {
  it.each([{ id: 2, result: 1 }, { id: 1 }, { id: 1, result: null, error: null }, { id: 1, error: {} }])(
    "rejects invalid envelopes %j", async reply => {
      const fetchImpl = async () => Response.json({ jsonrpc: "2.0", ...reply });
      await expect(jsonRpcCall("https://fixture.invalid", "eth_call", [], { fetchImpl })).rejects.toThrow(/invalid JSON-RPC/);
    },
  );
  it("distinguishes a null result from a revert and drains failed requests", async () => {
    const failed = new Response("retry", { status: 429 });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: null }))
      .mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }))
      .mockResolvedValueOnce(failed);
    const call = () => jsonRpcCall("https://fixture.invalid", "eth_call", [], { fetchImpl });
    expect(await call()).toBeNull();
    await expect(call()).rejects.toBeInstanceOf(JsonRpcError);
    await expect(call()).rejects.toThrow("HTTP 429");
    expect(failed.bodyUsed).toBe(true);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
  });
});

it("pins both the base and final credential destination", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  for (const path of ["//example.com/collect", "https://api.pharos.watch.example/collect", "https://user@api.pharos.watch/"]) {
    await expect(fetchMaintenanceJson(path, access.token, { fetchImpl })).rejects.toThrow(/trusted API/);
  }
  await expect(fetchMaintenanceJson("/api/yield-rankings", access.token, { baseUrl: "https://example.com", fetchImpl })).rejects.toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
  fetchImpl.mockResolvedValueOnce(Response.json({ ok: true }));
  await fetchMaintenanceJson("/api/fixture", access.token, { allowLocalFixture: true, baseUrl: "http://127.0.0.1", fetchImpl });
  expect(fetchImpl.mock.calls[0][1]?.headers).not.toHaveProperty("X-API-Key");
});

it("reads one local value without mutating the environment", () => {
  withTempRepo("local-env", {}, root => {
    writeFileSync(join(root, ".env.local"), 'PHAROS_FIXTURE_VALUE="a#b"\n');
    expect(readEnvKey("PHAROS_FIXTURE_VALUE", root)).toBe("a#b");
    expect(process.env.PHAROS_FIXTURE_VALUE).toBeUndefined();
  });
});

it("keeps pipes escaped even after a literal backslash", () => {
  expect(markdownValue("a\\|b\r\nc")).toBe("a\\\\\\|b c");
});
