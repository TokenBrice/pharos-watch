import { describe, expect, it } from "vitest";
import { buildContentSecurityPolicy, buildStaticContentSecurityPolicy, isTelegramMiniAppPath } from "../site-csp";

it.each(["", "/", "/settings"])("matches Mini App suffix %s", (suffix) => {
  expect(isTelegramMiniAppPath("/pharoswatchbot/app" + suffix)).toBe(true);
});
it.each(["/", "/pharoswatchbot", "/pharoswatchbot/other"])("excludes %s", (path) => {
  expect(isTelegramMiniAppPath(path)).toBe(false);
});

describe("buildStaticContentSecurityPolicy", () => {
  it.each([
    { telegramMiniApp: false, path: "https://www.googletagmanager.com/gtag/js" },
    { telegramMiniApp: true, path: "https://telegram.org/js/telegram-web-app.js" },
  ])("authorizes only the intended scripts with the matching nonce ($telegramMiniApp)", ({ telegramMiniApp, path }) => {
    const nonce = "dGVzdC1ub25jZQ==";
    const directives = new Map(buildContentSecurityPolicy(nonce, { telegramMiniApp })
      .split("; ").map((directive) => {
        const [name, ...sources] = directive.split(" ");
        return [name, sources] as const;
      }));
    expect(directives.get("script-src")).toEqual(["'self'", `'nonce-${nonce}'`, path, "https://challenges.cloudflare.com/turnstile/v0/api.js"]);
    expect(directives.get("frame-src")).toEqual(["https://challenges.cloudflare.com"]);
    const fallback = buildStaticContentSecurityPolicy({ telegramMiniApp });
    expect(fallback).toContain(`script-src 'self' ${path} https://challenges.cloudflare.com/turnstile/v0/api.js;`);
    expect(fallback).toContain("frame-src https://challenges.cloudflare.com;");
    expect(fallback).not.toMatch(/nonce-|unsafe-eval|script-src[^;]*unsafe-inline/);
    const google = telegramMiniApp ? [] : [
      "https://www.google-analytics.com", "https://*.google-analytics.com",
      "https://analytics.google.com", "https://*.analytics.google.com",
      "https://www.googletagmanager.com", "https://*.googletagmanager.com",
    ];
    expect(directives.get("img-src")).toEqual([
      "'self'", "https://coin-images.coingecko.com", ...google, "https://pbs.twimg.com", "https://abs.twimg.com", "data:",
    ]);
    expect(directives.get("connect-src")).toEqual(["'self'", "https://api.pharos.watch", ...google]);
    expect(directives.get("frame-ancestors")).toEqual(
      telegramMiniApp ? ["https://telegram.org", "https://*.telegram.org"] : ["'none'"],
    );
  });
});
