import { describe, expect, it } from "vitest";
import { buildStaticContentSecurityPolicy, isTelegramMiniAppPath, parseReleaseSaltManifest } from "../site-csp";

it.each(["", "/", "/settings"])("matches Mini App suffix %s", (suffix) => {
  expect(isTelegramMiniAppPath("/pharoswatchbot/app" + suffix)).toBe(true);
});
it.each(["/", "/pharoswatchbot", "/pharoswatchbot/other"])("excludes %s", (path) => {
  expect(isTelegramMiniAppPath(path)).toBe(false);
});

describe("buildStaticContentSecurityPolicy", () => {
  it.each([
    [{}, "https://www.googletagmanager.com/gtag/js"],
    [{ telegramMiniApp: true }, "https://telegram.org/js/telegram-web-app.js"],
    [{ operatorHost: true }, ""],
  ] as const)("pins static scripts for %j", (options, path) => {
    const policy = buildStaticContentSecurityPolicy(options);
    const directives = new Map(policy.split("; ").map((directive) => {
      const [name, ...sources] = directive.split(" ");
      return [name, sources] as const;
    }));
    const sources = [path, "https://challenges.cloudflare.com/turnstile/v0/api.js"].filter(Boolean);
    expect(directives.get("script-src")).toEqual(["'self'", ...sources]);
    expect(directives.get("frame-src")).toEqual(["https://challenges.cloudflare.com"]);
    expect(policy).not.toMatch(/nonce-|unsafe-eval|script-src[^;]*unsafe-inline/);
    const google = Object.keys(options).length ? [] : [
      "https://www.google-analytics.com", "https://*.google-analytics.com",
      "https://analytics.google.com", "https://*.analytics.google.com",
      "https://www.googletagmanager.com", "https://*.googletagmanager.com",
    ];
    expect(directives.get("img-src")).toEqual([
      "'self'", "https://coin-images.coingecko.com", ...google, "https://pbs.twimg.com", "https://abs.twimg.com", "data:",
    ]);
    expect(directives.get("connect-src")).toEqual(["'self'", "https://api.pharos.watch", ...google]);
    expect(directives.get("frame-ancestors")).toEqual(
      "telegramMiniApp" in options ? ["https://telegram.org", "https://*.telegram.org"] : ["'none'"],
    );
  });
});

describe("parseReleaseSaltManifest", () => {
  it("accepts canonical v2 hex manifest and rejects malformed inputs", () => {
    const salt = "0123456789abcdef0123";
    expect(parseReleaseSaltManifest(`{"v":2,"releaseSalt":"${salt}"}`)).toEqual({ v: 2, releaseSalt: salt });
    for (const bad of ["{", `{"v":1,"releaseSalt":"${salt}"}`, `{"v":2,"releaseSalt":"../evil"}`, `{"v":2,"releaseSalt":"${salt}","x":1}`, `{"v":2, "releaseSalt":"${salt}"}`]) {
      expect(() => parseReleaseSaltManifest(bad)).toThrow();
    }
  });
});
