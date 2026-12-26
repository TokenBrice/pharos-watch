export const RETIRED_DIGEST_DATES_PATH = "/digest/retired-dates.json";

const DIGEST_SLUG_RE = /^\/digest\/(\d{4}-\d{2}-\d{2}(?:-weekly)?)\/?$/;
// First published Pharos daily digest (2026-02-25).
const EARLIEST_DIGEST_DATE_MS = Date.UTC(2026, 1, 25);
const ONE_DAY_MS = 86_400_000;

function parseValidDigestSlug(pathname: string): { slug: string; dateMs: number } | null {
  const slug = DIGEST_SLUG_RE.exec(pathname)?.[1];
  if (!slug) return null;
  const datePart = slug.endsWith("-weekly") ? slug.slice(0, -7) : slug;
  const [year, month, day] = datePart.split("-").map(Number);
  const dateMs = Date.UTC(year, month - 1, day);
  const check = new Date(dateMs);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  return { slug, dateMs };
}

function isInRecentPublishWindow(dateMs: number, nowMs = Date.now()): boolean {
  const now = new Date(nowMs);
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const minDateMs = Math.max(EARLIEST_DIGEST_DATE_MS, todayUtcMs - 2 * ONE_DAY_MS);
  const maxDateMs = todayUtcMs + ONE_DAY_MS;
  return dateMs >= minDateMs && dateMs <= maxDateMs;
}

async function isRetiredDaily(slug: string, loadDates: () => Promise<unknown>): Promise<boolean> {
  if (slug.endsWith("-weekly")) return false;
  const dates = await loadDates().catch(() => null);
  return Array.isArray(dates) && dates.includes(slug);
}

export async function resolveRetiredDigestLocation(
  url: URL,
  loadDates: () => Promise<unknown>,
): Promise<string | null> {
  const parsed = parseValidDigestSlug(url.pathname);
  if (!parsed || !(await isRetiredDaily(parsed.slug, loadDates))) return null;
  return `/digest/${url.search}#date=${parsed.slug}`;
}

async function fetchRetiredDates(
  env: { ASSETS: { fetch: typeof fetch } },
  requestUrl: string,
): Promise<unknown> {
  const asset = await env.ASSETS.fetch(new Request(new URL(RETIRED_DIGEST_DATES_PATH, requestUrl)));
  if (asset.ok) return asset.json();
  await asset.body?.cancel();
  return null;
}

export async function onRequest({ request, env, next }: {
  request: Request;
  env: { ASSETS: { fetch: typeof fetch } };
  next: () => Promise<Response>;
}) {
  const res = await next();
  if (res.status !== 404 || (request.method !== "GET" && request.method !== "HEAD")) {
    return res;
  }

  const url = new URL(request.url);
  const parsed = parseValidDigestSlug(url.pathname);
  if (!parsed) return res;

  // Only the retirement manifest proves a daily edition has permanently moved.
  // Recent unbuilt editions can still acquire a standalone URL on the next build.
  const retired = await isRetiredDaily(parsed.slug, () => fetchRetiredDates(env, request.url));
  if (!retired && !isInRecentPublishWindow(parsed.dateMs)) return res;

  await res.body?.cancel();
  return Response.redirect(new URL(`/digest/${url.search}#date=${parsed.slug}`, url), retired ? 301 : 302);
}
