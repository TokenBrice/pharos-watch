import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchXprSupply } from "../xpr-supply";

const URLS = ["https://a.test", "https://b.test"];
const info = (age = 1, chain_id = "384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0") =>
  Response.json({ chain_id, head_block_time: new Date(Date.now() - age * 1000).toISOString().slice(0, -1) });
const stats = (supply: string) => Response.json({ XMD: { supply, max_supply: "0.000000 XMD", issuer: "xmd.treasury" } });
const read = (fetcher: ReturnType<typeof vi.fn>) => {
  vi.stubGlobal("fetch", fetcher);
  return fetchXprSupply("xmd.token", "XMD", 6, new AbortController().signal, URLS);
};
afterEach(() => { vi.unstubAllGlobals(); });

describe("XPR Network supply", () => {
  it("reads the head clock first, then every digit of the supply", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(stats("9007199254740993.000001 XMD"));
    const supply = await read(fetcher);
    expect(supply.rawSupply).toBe(9007199254740993000001n);
    expect(Math.abs(supply.observedAt - Date.now() / 1000)).toBeLessThan(3);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["https://a.test/v1/chain/get_info", "https://a.test/v1/chain/get_currency_stats"]);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ code: "xmd.token", symbol: "XMD" });
  });

  it("uses the second node when the first fails and accepts an observed zero", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(stats("0.000000 XMD"));
    expect((await read(fetcher)).rawSupply).toBe(0n);
    expect(fetcher.mock.calls[2][0]).toBe("https://b.test/v1/chain/get_currency_stats");
  });

  it.each([
    ["a stale head", () => info(601), "1.000000 XMD"],
    ["another chain", () => info(1, "0".repeat(64)), "1.000000 XMD"],
    ["another precision", () => info(), "1.00 XMD"],
    ["another unit", () => info(), "1.000000 XUSDC"],
  ])("rejects %s on both nodes", async (_label, head, supply) => {
    const fetcher = vi.fn(async (url: string) => (url.endsWith("get_info") ? head() : stats(supply)));
    await expect(read(fetcher)).rejects.toThrow();
  });
});
