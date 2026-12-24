import { describe, expect, it, vi } from "vitest";
import {
  readAdminIntegerParam,
  readAdminStringParam,
  runAdminJob,
} from "../admin-job";
import { logAdminAction } from "../admin-action-audit";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

describe("admin-job helpers", () => {
  it.each([
    ["parses body payloads and computes dryRun from body or query", 200, { body: { dryRun: true, configKey: " usdc " }, dryRun: true }, async ({ body, dryRun }: { body: unknown; dryRun: boolean }) => Response.json({ body, dryRun }), "https://api.pharos.watch/api/admin?dry-run=false", JSON.stringify({ dryRun: true, configKey: " usdc " })],
    ["returns body parse errors from malformed admin JSON", 400, { error: "Invalid JSON body" }, async () => new Response("ok"), "https://api.pharos.watch/api/admin", "{"],
  ] as const)("%s", async (_title, status, expected, handler, url, body) => {
    const response = await runAdminJob(
      {
        request: new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Pharos-Admin": "1" },
          body,
        }),
        url: new URL(url),
        parseBody: true,
      },
      handler,
    );

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(expected);
  });

  it("prefers body values over query params for string and integer helpers", () => {
    const params = new URLSearchParams("configKey=usdt&chunkSize=20");
    const body = { configKey: " usdc ", chunkSize: 12 };

    expect(readAdminStringParam(body, params, "configKey")).toBe("usdc");
    expect(readAdminIntegerParam(body, params, "chunkSize")).toBe(12);
  });

  it("falls back to query params and ignores invalid integer queries", () => {
    expect(readAdminStringParam({}, new URLSearchParams("configKey= dai "), "configKey")).toBe("dai");
    expect(readAdminIntegerParam({}, new URLSearchParams("chunkSize=25"), "chunkSize")).toBe(25);
    expect(readAdminIntegerParam({}, new URLSearchParams("chunkSize=2.5"), "chunkSize")).toBeNull();
  });

});

describe("logAdminAction", () => {
  it("reports a resolved D1 write with success=false as an audit failure", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({
          run: async () => ({ success: false, meta: { changes: 0 } }),
        }),
      }),
    });

    await expect(logAdminAction(db, { action: "backfill", result: "ok" })).resolves.toBe(false);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("records actor from Cf-Access-Authenticated-User-Email header", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const req = new Request("https://ops-api.pharos.watch/api/reset-blacklist-sync", {
      method: "POST",
      headers: {
        "X-Pharos-Admin": "1",
        "Cf-Access-Authenticated-User-Email": "alice@pharos.watch",
      },
    });

    try {
      await expect(logAdminAction(db, {
        action: "reset-blacklist-sync", result: "ok", httpStatus: 200,
      }, req)).resolves.toBe(true);
      expect(sqlite.prepare("SELECT actor, action, result, http_status FROM admin_action_audit").all()).toEqual([{
        actor: "alice@pharos.watch", action: "reset-blacklist-sync", result: "ok", http_status: 200,
      }]);
    } finally {
      sqlite.close();
    }
  });

});
