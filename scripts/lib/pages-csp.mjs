import { assert, sleep } from "./smoke-runtime.mjs";

function getCspDirective(csp, directiveName) {
  return (csp ?? "")
    .split(";")
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith(`${directiveName} `)) ?? "";
}

function getScriptTagType(scriptTag) {
  const match = scriptTag.match(/\btype=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").split(";", 1)[0].trim().toLowerCase();
}

function getExecutableInlineScriptTags(html) {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/gi)]
    .map((match) => match[0])
    .filter((tag) => {
      const type = getScriptTagType(tag);
      return type !== "application/ld+json" && type !== "application/json";
    });
}

function getExternalizedInlineScriptPaths(html) {
  const paths = [];
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    const pathname = raw.split(/[?#]/, 1)[0];
    if (pathname.startsWith("/_next/static/inline/") && pathname.endsWith(".js")) {
      paths.push(pathname);
    }
  }
  return paths;
}

export function assertStaticCspHtml(response, body, label, { requireExternalized = false } = {}) {
  const scriptSrc = getCspDirective(response.headers.get("Content-Security-Policy"), "script-src");
  assert(scriptSrc.includes("'self'"), `${label} CSP script-src is missing 'self'`);
  assert(!scriptSrc.includes("'unsafe-inline'"), `${label} CSP script-src still permits unsafe inline scripts`);
  assert(!scriptSrc.includes("'unsafe-eval'"), `${label} CSP script-src still permits unsafe-eval`);
  assert(!/(?:^|\s)'nonce-/i.test(scriptSrc), `${label} CSP script-src must not include a nonce`);

  const inlineScripts = getExecutableInlineScriptTags(body);
  assert(
    inlineScripts.length === 0,
    `${label} has ${inlineScripts.length} executable inline script(s)`,
  );

  const externalizedPaths = getExternalizedInlineScriptPaths(body);
  if (requireExternalized) {
    assert(
      externalizedPaths.length > 0,
      `${label} has no externalized /_next/static/inline/*.js script to verify`,
    );
  }
  return externalizedPaths[0] ?? null;
}

// Probe the same immutable deployment as the verified release marker. Redirects
// could otherwise send the probe to an older deployment on the public host.
// Retry transient 404/5xx on 200-expected routes, transient 5xx on any route,
// and pre-propagation headerless 404s on /404 right after Cloudflare Pages
// upload completes, as patiently as the release marker step: in run 51619748950
// all six attempts (3 s apart) answered 404, and in runs 52264401626,
// 52267947198, and 52269833583 /404 momentarily served a Cloudflare 404 without
// Content-Security-Policy before propagation settled.
export async function verifyPagesDeploymentCsp(
  origin,
  fetchImpl = fetch,
  { attempts = 24, delayMs = 5_000, sleepImpl = sleep } = {},
) {
  assert(Number.isInteger(attempts) && attempts >= 1, `verifyPagesDeploymentCsp requires positive integer attempts, got ${attempts}`);
  const routes = [["/", 200], ["/404", 404], ["/stablecoin/usdt-tether/", 200]];
  const assets = await Promise.all(routes.map(async ([path, status]) => {
    const url = new URL(path, origin);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      const body = await response.text();
      const cspHeader = response.headers.get("Content-Security-Policy");
      const retryableStatus =
        response.status >= 500
        || (status === 200 && response.status === 404)
        || (status === 404 && response.status === 404 && !cspHeader?.trim());
      if (retryableStatus && attempt < attempts) {
        console.log(
          `[pages-csp] waiting ${url} (${attempt}/${attempts}): HTTP ${response.status}, content-type=${response.headers.get("content-type") ?? "(missing)"}, csp=${cspHeader?.trim() ? "present" : "missing"}`,
        );
        await sleepImpl(delayMs);
        continue;
      }
      assert(response.status === status, `${url} expected HTTP ${status}, got ${response.status}`);
      assert(/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? ""), `${url} expected HTML`);
      const foundAsset = assertStaticCspHtml(response, body, url.href, { requireExternalized: true });
      console.log(`[pages-csp] OK ${url} (HTTP ${status})`);
      return foundAsset;
    }
  }));
  const inlineAssetPath = assets.find(Boolean);
  assert(inlineAssetPath, `${origin} produced no externalized /_next/static/inline/*.js asset to probe`);
  const assetUrl = new URL(inlineAssetPath, origin);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const response = await fetchImpl(assetUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    const retryableStatus = response.status === 404 || response.status >= 500;
    if (retryableStatus && attempt < attempts) {
      console.log(
        `[pages-csp] waiting ${assetUrl} (${attempt}/${attempts}): HTTP ${response.status}, content-type=${response.headers.get("content-type") ?? "(missing)"}`,
      );
      await sleepImpl(delayMs);
      continue;
    }
    assert(response.status === 200, `${assetUrl} expected HTTP 200, got ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    assert(
      /^(?:application|text)\/(?:x-)?javascript(?:;|$)/i.test(contentType),
      `${assetUrl} expected JavaScript content-type, got "${contentType}"`,
    );
    console.log(`[pages-csp] OK ${assetUrl} (HTTP 200)`);
    break;
  }
}
