import {
  hasSiteSessionSigningKey,
  readSiteSessionCookie,
  SITE_SESSION_HINT_HEADER,
  verifySiteSessionToken,
} from "@shared/lib/site-session-token";
import { jsonError } from "./proxy-utils";

export interface SiteSessionAdmissionEnv {
  SITE_SESSION_ENFORCEMENT?: string;
  SITE_SESSION_SIGNING_KEY?: string;
  SITE_SESSION_SIGNING_KEY_PREVIOUS?: string;
}

/**
 * Local browser-session check for Pages-owned writes. The cookie is scoped to
 * `/_site-data`, so a write must live under that path to be admitted.
 */
export async function rejectWithoutSiteSession(request: Request, env: SiteSessionAdmissionEnv): Promise<Response | null> {
  // Fail closed: only the explicit observe mode skips the session check.
  if (env.SITE_SESSION_ENFORCEMENT === "observe") return null;
  if (!hasSiteSessionSigningKey(env.SITE_SESSION_SIGNING_KEY)) return jsonError(503, "Site session is not configured");
  const session = await verifySiteSessionToken({
    token: readSiteSessionCookie(request.headers.get("Cookie")),
    keys: [env.SITE_SESSION_SIGNING_KEY, env.SITE_SESSION_SIGNING_KEY_PREVIOUS],
    nowSec: Math.floor(Date.now() / 1000),
  });
  return session.ok ? null : jsonError(401, "Site session required", { [SITE_SESSION_HINT_HEADER]: "required" });
}
