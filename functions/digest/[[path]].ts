export const RETIRED_DIGEST_DATES_PATH = "/digest/retired-dates.json";

export async function resolveRetiredDigestLocation(
  url: URL,
  loadDates: () => Promise<unknown>,
): Promise<string | null> {
  const date = /^\/digest\/(\d{4}-\d{2}-\d{2})\/?$/.exec(url.pathname)?.[1];
  if (!date) return null;
  const dates = await loadDates().catch(() => null);
  return Array.isArray(dates) && dates.includes(date) ? `/digest/${url.search}#date=${date}` : null;
}

export async function onRequest({ request, env, next }: {
  request: Request;
  env: { ASSETS: { fetch: typeof fetch } };
  next: () => Promise<Response>;
}) {
  if (request.method === "GET" || request.method === "HEAD") {
    const target = await resolveRetiredDigestLocation(new URL(request.url), async () => {
      const asset = await env.ASSETS.fetch(new Request(new URL(RETIRED_DIGEST_DATES_PATH, request.url)));
      if (asset.ok) return asset.json();
      await asset.body?.cancel();
      return null;
    });
    if (target) return Response.redirect(new URL(target, request.url).toString(), 302);
  }
  return next();
}
