import { describe, expect, it, vi } from "vitest";
import { diffSitemaps, planPing, sendBatches } from "../ci/indexnow-ping.mjs";

const O = "https://pharos.watch/";
const sm = (rows: Record<string, string>) =>
  `<urlset>${Object.entries(rows).map(([u, d]) => `<url><loc>${u.startsWith("http") ? u : O + u}</loc><lastmod>${d}</lastmod></url>`).join("")}</urlset>`;

describe("indexnow-ping", () => {
  const prev = sm({ a: "1", b: "1", c: "1" });
  it("returns new, removed and lastmod-changed canonical URLs only", () => {
    expect(diffSitemaps(prev, sm({ a: "1", b: "2", d: "1", "https://evil.test/x": "1" })).sort()).toEqual(["b", "c", "d"].map((u) => O + u));
  });
  it("skips incomplete or unchanged sitemaps", () => {
    const cut = sm({ a: "1", b: "2" }).slice(0, -12);
    for (const current of ["", sm({ "https://evil.test/x": "1" }), cut]) expect(planPing(prev, current).skip).toMatch(/current sitemap is incomplete/);
    for (const previous of ["", cut]) expect(planPing(previous, prev).skip).toMatch(/no complete previous/);
    expect(planPing(prev, prev).skip).toMatch(/no sitemap changes/);
    expect(planPing(prev, sm({ a: "1", b: "2", c: "1" })).batches).toEqual([[`${O}b`]]);
  });
  it("splits large diffs into bounded batches instead of dropping them", () => {
    const plan = planPing(prev, sm({ a: "2", b: "2", c: "2", d: "1", e: "1" }), 2);
    expect(plan.batches?.map((batch: string[]) => batch.length)).toEqual([2, 2, 1]);
    expect(plan.batches?.flat()).toEqual(plan.urls);
  });
  it("retries 429/5xx and resends the remainder next run", async () => {
    const statuses = [200, 429, 200, 503, 503, 503, 503];
    const fetchImpl = vi.fn(async () => new Response("", { status: statuses.shift() }));
    const result = await sendBatches([["a"], ["b"], [`${O}c`]], "k", { fetchImpl, wait: async () => {}, log: () => {} });
    expect([result.sent, result.remaining, fetchImpl.mock.calls.length]).toEqual([2, [`${O}c`], 7]);
    expect(result.error).toMatch(/batch 3\/3 after 2 URLs were accepted: HTTP 503/);
    expect(planPing(prev, prev, 500, [...result.remaining, "https://evil.test/x"]).batches).toEqual([[`${O}c`]]);
  });
});
