import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import collections from "../logo-variants.generated.json";
import { compactLogoVariants, resolveCompactLogoSrc, resolveCompactLogoSrcSet } from "../logo-variants";

const registry = Object.fromEntries(Object.entries(collections).flatMap(([prefix, { sources }]) =>
  sources.map((name) => [`${prefix}/${name}`, compactLogoVariants(`${prefix}/${name}`)!])));

describe("resolveCompactLogoSrc", () => {
  it("maps only existing public source assets with canonical compact naming and validates rendered WebPs when present", () => {
    const entries = Object.entries(collections);
    expect(entries.length).toBeGreaterThan(0);
    for (const [prefix, { sizes, sources }] of entries) {
      expect(sources.length).toBeGreaterThan(0);
      expect(sources.filter((name) => !existsSync(`public${prefix}/${name}`))).toEqual([]);
      const compactDir = `public${prefix}/compact`;
      const checkRendered = existsSync(compactDir) && readdirSync(compactDir).length > 0;
      for (const name of sources) {
        const variants = compactLogoVariants(`${prefix}/${name}`);
        expect(variants).toBeDefined();
        expect(Object.keys(variants!).map(Number).sort((a, b) => a - b)).toEqual([...sizes].sort((a, b) => a - b));
        const base = name.slice(0, name.lastIndexOf("."));
        for (const size of sizes) {
          const expectedPath = `${prefix}/compact/${base}${size === 100 ? "-100" : ""}.webp`;
          expect(variants![size as 32 | 56 | 100]).toBe(expectedPath);
          if (checkRendered) expect(existsSync(`public${expectedPath}`), expectedPath).toBe(true);
        }
      }
    }
  });

  it("selects small and header variants by rendered diameter, retaining originals for larger slots", () => {
    const [src, sizes] = Object.entries(registry).find(([src]) => src.startsWith("/logos/"))!;
    expect(resolveCompactLogoSrc(src, 24)).toBe(sizes[32]);
    expect(resolveCompactLogoSrc(src, 25)).toBe(sizes[100]);
    expect(resolveCompactLogoSrc(src, 50)).toBe(sizes[100]);
    expect(resolveCompactLogoSrc(src, 51)).toBe(src);
  });

  it("uses the 56px chain derivative through a 28px slot", () => {
    const [src, sizes] = Object.entries(registry).find(([src]) => src.startsWith("/chains/"))!;
    expect(resolveCompactLogoSrc(src, 20)).toBe(sizes[56]);
    expect(resolveCompactLogoSrc(src, 28)).toBe(sizes[56]);
    expect(resolveCompactLogoSrc(src, 29)).toBe(sizes[100]);
    expect(resolveCompactLogoSrc(src, 48)).toBe(sizes[100]);
    expect(resolveCompactLogoSrc(src, 51)).toBe(src);
  });

  it("preserves absent, vector and unregistered sources", () => {
    expect(resolveCompactLogoSrc(undefined, 20)).toBeUndefined();
    expect(resolveCompactLogoSrc("/logos/vector.svg", 20)).toBe("/logos/vector.svg");
    expect(resolveCompactLogoSrc("/logos/new.png", 20)).toBe("/logos/new.png");
  });
});

describe("resolveCompactLogoSrcSet", () => {
  it("keeps the 50 CSS-pixel header sharp at DPR 3 by retaining the original above 100 pixels", () => {
    const [src, sizes] = Object.entries(registry).find(([src]) => src.startsWith("/logos/"))!;
    expect(resolveCompactLogoSrcSet(src, 50)).toBe(`${sizes[100]} 1x, ${sizes[100]} 2x, ${src} 3x`);
  });

  it("selects each candidate from rendered size times density, including small logos", () => {
    const [src, sizes] = Object.entries(registry).find(([src]) => src.startsWith("/logos/"))!;
    expect(resolveCompactLogoSrcSet(src, 18)).toBe(`${sizes[32]} 1x, ${sizes[100]} 2x, ${sizes[100]} 3x`);
    expect(resolveCompactLogoSrcSet("/logos/vector.svg", 50)).toBeUndefined();
    expect(resolveCompactLogoSrcSet(undefined, 50)).toBeUndefined();
  });
});
