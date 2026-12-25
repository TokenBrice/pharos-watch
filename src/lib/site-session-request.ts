import { RequestFailure, requestResponse } from "@/lib/request";
import { getSiteSessionGate, SITE_SESSION_CHECK_ENABLED } from "@/lib/site-session-gate";
import { formatSchemaLikeIssues, type SchemaLike } from "@shared/lib/schema-like";
import { SITE_SESSION_HINT_HEADER } from "@shared/lib/site-session-constants";

/** POST JSON to a session-gated `/_site-data` write, renewing a rejected browser session once. */
export async function postWithSiteSession<T>(
  url: `/_site-data/${string}`,
  body: unknown,
  { signal, timeoutMs, schema }: { signal: AbortSignal; timeoutMs?: number; schema: SchemaLike<T> },
): Promise<T> {
  // Defer the session client's registration side effect until its rollout is
  // enabled, matching apiRequest's existing lazy session-gate boundary.
  const session = process.env.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK === "true"
    && SITE_SESSION_CHECK_ENABLED && process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim()
    ? getSiteSessionGate() ?? await import("@/lib/site-session-client")
    : null;
  if (session && !session.hasValidSiteSession()) await session.waitForSiteSession(signal);
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const { data } = await requestResponse(url, {
      signal, timeoutMs, allowHttpError: true,
      init: {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    }, async (response) => {
      if (response.status === 401 && response.headers.get(SITE_SESSION_HINT_HEADER) === "required") {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        throw new RequestFailure("http", url, `Request failed with status ${response.status}`, { status: response.status });
      }
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) {
        throw new RequestFailure("schema", url, `Response schema validation failed: ${formatSchemaLikeIssues(parsed.error.issues)}`);
      }
      return parsed;
    });
    if (data) return data.data;
    session?.invalidateSiteSession();
    if (!session || attempt !== 0) break;
    await session.waitForSiteSession(signal);
  }
  throw new RequestFailure("http", url, "Site session required", { status: 401 });
}
