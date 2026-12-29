import { cloneResponse } from "@shared/lib/http-response";
import { applyDocumentSecurityHeaders, setOuterCdnNoStore } from "./document-security";
import { isHtmlResponse } from "./proxy-utils";
import { noindexTextNotFoundResponse, NOINDEX_HEADER_VALUE } from "./noindex";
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
  return cloneResponse(asset, {
    mutateHeaders(headers) {
      headers.set("X-Robots-Tag", NOINDEX_HEADER_VALUE);
      // Outer middleware owns GET/HEAD HTML. Other methods bypass it.
      if (request.method === "GET" || request.method === "HEAD" || !isHtmlResponse(asset) || asset.status === 304) return;
      applyDocumentSecurityHeaders(headers, { cspOptions: { operatorHost: true }, format: "html" });
      setOuterCdnNoStore(headers);
      headers.set("Cache-Control", asset.status >= 400 ? "no-store" : "private, no-store");
    },
  });
}
