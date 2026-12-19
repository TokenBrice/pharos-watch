import { injectHtmlCsp } from "./csp-inject";
import { noindexTextNotFoundResponse, withNoindex } from "./noindex";
import { rejectIfNotOpsUiOrigin } from "./ops-origin";

export interface OpsAssetHostGateEnv {
  ASSETS: {
    fetch: typeof fetch;
  };
  OPS_UI_ORIGIN?: string;
}

export async function serveOpsAssetWithHostGate({
  request,
  env,
}: {
  request: Request;
  env: OpsAssetHostGateEnv;
}): Promise<Response> {
  const rejected = rejectIfNotOpsUiOrigin(request, env, noindexTextNotFoundResponse);
  if (rejected) {
    return rejected;
  }

  const asset = await env.ASSETS.fetch(request);
  // Outer middleware owns GET/HEAD HTML. Other methods bypass it.
  if (request.method === "GET" || request.method === "HEAD") return withNoindex(asset);
  return withNoindex(await injectHtmlCsp(asset, {
    method: request.method,
    assets: env.ASSETS,
    cspOptions: { operatorHost: true },
  }));
}
