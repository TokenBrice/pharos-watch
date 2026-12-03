import { describe, expect, it, vi } from "vitest";
import {
  onRequest,
  resolveLegacyStablecoinRedirect,
  resolveMissingYieldWorkbenchRedirect,
} from "../stablecoin/[[path]]";

function makeContext(request: Request) {
  const assetsFetch = vi.fn(async () => new Response("asset", { status: 200 }));
  return {
    request,
    env: {
      ASSETS: {
        fetch: assetsFetch,
      },
    },
    assetsFetch,
  };
}

describe("stablecoin legacy redirects", () => {
  it.each([
    ["cg-syrupusdc", "/stablecoin/syrupusdc-maple/"],
    ["185", "/cemetery/"],
    ["usp-pareto-credit", "/stablecoins/usd/"],
    ["mmxn-moneta-digital", "/stablecoins/mxn/"],
    ["341", "/stablecoins/usd/"],
    ["359", "/stablecoins/"],
    ["xai-silo-finance", "/cemetery/#xai-silo-finance"],
  ])("resolves reviewed legacy alias %s without depending on asset redirects", async (alias, destination) => {
    const ctx = makeContext(new Request(`https://pharos.watch/stablecoin/${alias}/?utm_source=google`, { method: "HEAD" }));
    ctx.assetsFetch.mockImplementation(async () => new Response("missing", { status: 404 }));
    const response = await onRequest(ctx);
    expect(response.status).toBe(301);
    const [path, hash] = destination.split("#");
    expect(response.headers.get("Location")).toBe(
      `https://pharos.watch${path}?utm_source=google${hash ? `#${hash}` : ""}`,
    );
    expect(ctx.assetsFetch).not.toHaveBeenCalled();
  });

  it("preserves query strings on numeric redirects", async () => {
    const ctx = makeContext(new Request("https://pharos.watch/stablecoin/343/?utm_source=google"));

    const response = await onRequest(ctx);

    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(
      "https://pharos.watch/stablecoin/usat-tether/?utm_source=google",
    );
  });

  it("passes canonical stablecoin routes through to static assets", async () => {
    const request = new Request("https://pharos.watch/stablecoin/usat-tether/");
    const ctx = makeContext(request);

    const response = await onRequest(ctx);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("asset");
    expect(ctx.assetsFetch).toHaveBeenCalledWith(request);
  });

  it.each(["999999"])("passes unreviewed numeric stablecoin %s through to static 404 handling", async (id) => {
    const request = new Request(`https://pharos.watch/stablecoin/${id}/`);
    const ctx = makeContext(request);
    ctx.assetsFetch.mockResolvedValueOnce(new Response("not found", { status: 404 }));

    const response = await onRequest(ctx);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
    expect(response.headers.has("Location")).toBe(false);

    expect(ctx.assetsFetch).toHaveBeenCalledWith(request);
  });

  it("does not build redirects from malformed generated target IDs", () => {
    expect(
      resolveLegacyStablecoinRedirect(
        new URL("https://pharos.watch/stablecoin/343/?utm_source=google"),
        {
          "343": "../admin",
        },
      ),
    ).toBeNull();
    expect(
      resolveLegacyStablecoinRedirect(new URL("https://pharos.watch/stablecoin/344/"), {
        "344": "https://evil.example/stablecoin/usdc-circle",
      }),
    ).toBeNull();
  });

  it("redirects a known missing yield workbench to the shared workbench with its sources", async () => {
    const request = new Request("https://pharos.watch/stablecoin/usdc-circle/yield/?sources=pool-a,pool-b");
    const assetsFetch = vi.fn(async () => new Response("missing", { status: 404 }));
    const response = await onRequest({
      request,
      env: { ASSETS: { fetch: assetsFetch } },
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://pharos.watch/yield/coin/?sources=pool-a%2Cpool-b&id=usdc-circle",
    );
  });

  it.each([
    ["/stablecoin/343/", 200],
    ["/stablecoin/usdc-circle/yield/", 404],
  ])("preserves the asset response for POST %s", async (path, status) => {
    const request = new Request(`https://pharos.watch${path}`, { method: "POST" });
    const ctx = makeContext(request);
    ctx.assetsFetch.mockResolvedValueOnce(new Response("asset post", { status }));
    const response = await onRequest(ctx);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("asset post");
    expect(response.headers.has("Location")).toBe(false);
    expect(ctx.assetsFetch).toHaveBeenCalledWith(request);
  });

  it("waits for discarded asset stream cancellation before returning the redirect", async () => {
    let finishCancellation!: () => void;
    const cancellation = new Promise<void>((resolve) => { finishCancellation = resolve; });
    const cancel = vi.fn(() => cancellation);
    const ctx = makeContext(new Request("https://pharos.watch/stablecoin/usdc-circle/yield/"));
    ctx.assetsFetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 404 }));
    let settled = false;
    const pending = onRequest(ctx).then((response) => {
      settled = true;
      return response;
    });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(cancel).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
    } finally {
      finishCancellation();
    }
    expect((await pending).status).toBe(302);
  });

  it("preserves an available yield workbench response", async () => {
    const ctx = makeContext(new Request("https://pharos.watch/stablecoin/usdc-circle/yield/"));
    ctx.assetsFetch.mockResolvedValueOnce(new Response("workbench", {
      status: 200,
      headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=60" },
    }));
    const response = await onRequest(ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("workbench");
    expect(response.headers.get("Content-Type")).toBe("text/html");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(response.headers.has("Location")).toBe(false);
  });

  it.each([
    ["msUSD-metronome", 301, "/stablecoin/msusd-metronome/"],
    ["Missing-coin", 404, null],
  ])("canonicalizes only known mixed-case IDs (%s)", async (id, status, destination) => {
    const ctx = makeContext(new Request(`https://pharos.watch/stablecoin/${id}/?ref=search`, { method: "HEAD" }));
    ctx.assetsFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const response = await onRequest(ctx);
    expect(response.status).toBe(status);
    expect(response.headers.get("Location")).toBe(destination ? `https://pharos.watch${destination}?ref=search` : null);
  });

  it("binds the workbench ID and preserves the section target", () => {
    expect(resolveMissingYieldWorkbenchRedirect(
      new URL("https://pharos.watch/stablecoin/usdc-circle/yield/?id=wrong#warning-signals"),
      404,
    )).toBe("https://pharos.watch/yield/coin/?id=usdc-circle#warning-signals");
  });

  it("keeps unknown or available yield routes on static asset handling", () => {
    const known = new Set(["usdc-circle"]);
    expect(
      resolveMissingYieldWorkbenchRedirect(
        new URL("https://pharos.watch/stablecoin/usdc-circle/yield/"),
        200,
        known,
      ),
    ).toBeNull();
    expect(
      resolveMissingYieldWorkbenchRedirect(
        new URL("https://pharos.watch/stablecoin/not-tracked/yield/"),
        404,
        known,
      ),
    ).toBeNull();
  });
});
