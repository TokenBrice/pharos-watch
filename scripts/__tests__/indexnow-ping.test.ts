import { describe, expect, it } from "vitest";
import { diffSitemaps, planPing } from "../ci/indexnow-ping.mjs";

const O = "https://pharos.watch/";
const sm = (rows: Record<string, string>) =>
  `<urlset>${Object.entries(rows).map(([u, d]) => `<url><loc>${u.startsWith("http") ? u : O + u}</loc><lastmod>${d}</lastmod></url>`).join("")}</urlset>`;

describe("indexnow-ping", () => {
  const prev = sm({ a: "1", b: "1", c: "1" });
  it("returns new, removed and lastmod-changed canonical URLs only", () => {
    expect(diffSitemaps(prev, sm({ a: "1", b: "2", d: "1", "https://evil.test/x": "1" })).sort()).toEqual(["b", "c", "d"].map((u) => O + u));
  });
  it("skips without a canonical current or previous sitemap, or without changes", () => {
    expect(planPing(prev, "").skip).toMatch(/current sitemap has no canonical/);
    expect(planPing(prev, sm({ "https://evil.test/x": "1" })).skip).toMatch(/current sitemap has no canonical/);
    expect(planPing("", prev).skip).toMatch(/no previous/);
    expect(planPing(prev, prev).skip).toMatch(/no sitemap changes/);
    expect(planPing(prev, sm({ a: "1", b: "2", c: "1" })).batches).toEqual([[`${O}b`]]);
  });
  it("splits large diffs into bounded batches instead of dropping them", () => {
    const plan = planPing(prev, sm({ a: "2", b: "2", c: "2", d: "1", e: "1" }), 2);
    expect(plan.batches?.map((batch: string[]) => batch.length)).toEqual([2, 2, 1]);
    expect(plan.batches?.flat()).toEqual(plan.urls);
  });
});
