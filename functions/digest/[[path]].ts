import { DIGEST_DATES, isStaticDigestEdition, resolveDigestHref } from "@/lib/digest-registry";

export function resolveRetiredDigestLocation(url: URL): string | null {
  const date = /^\/digest\/(\d{4}-\d{2}-\d{2})\/?$/.exec(url.pathname)?.[1];
  if (!date || !DIGEST_DATES.has(date) || isStaticDigestEdition(date)) return null;

  const target = new URL(resolveDigestHref(date), url);
  target.search = url.search;
  return `${target.pathname}${target.search}${target.hash}`;
}

export function onRequest({ request, next }: { request: Request; next: () => Promise<Response> }) {
  if (request.method === "GET" || request.method === "HEAD") {
    const target = resolveRetiredDigestLocation(new URL(request.url));
    if (target) return Response.redirect(new URL(target, request.url).toString(), 302);
  }
  return next();
}
