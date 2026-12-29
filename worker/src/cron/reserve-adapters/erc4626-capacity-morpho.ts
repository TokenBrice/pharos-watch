import {
  morphoRateLimitCacheKey, parseMorphoRateLimitBackoff, persistMorphoRateLimitBackoff, type MorphoRateLimitBackoff,
} from "../../lib/morpho-rate-limit";
import type { AdapterContext } from "./types";

// Reserve probes share a run flag and a durable window across continuations.
const morphoRateLimitedRuns = new WeakMap<object, boolean>();
const morphoRateLimitLoadPromises = new WeakMap<object, Promise<boolean | null>>();
const morphoDirectoryFailureRuns = new WeakMap<object, Map<string, string>>();

function rateLimitScope(ctx?: AdapterContext): object | null {
  return ctx?.requestCache ?? ctx ?? null;
}

export function isMorphoRateLimitedSync(ctx?: AdapterContext): boolean {
  const scope = rateLimitScope(ctx);
  return scope != null && morphoRateLimitedRuns.get(scope) === true;
}

export async function checkMorphoRateLimited(ctx?: AdapterContext): Promise<boolean | null> {
  const scope = rateLimitScope(ctx);
  if (scope == null) return false;
  const cached = morphoRateLimitedRuns.get(scope);
  if (cached !== undefined) return cached;
  const db = ctx?.db;
  if (!db) return false;
  let pending = morphoRateLimitLoadPromises.get(scope);
  if (!pending) {
    pending = (async () => {
      try {
        const row = await db
          .prepare("SELECT value FROM cache WHERE key = ?")
          .bind(morphoRateLimitCacheKey("reserve-adapter"))
          .first<{ value: string }>();
        const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
        const active = parseMorphoRateLimitBackoff(row?.value, nowSec, "reserve-adapter") != null;
        // Never downgrade a flag that was tripped while the D1 read was in flight.
        if (morphoRateLimitedRuns.get(scope) === true) return true;
        morphoRateLimitedRuns.set(scope, active);
        return active;
      } catch {
        return null;
      }
    })();
    morphoRateLimitLoadPromises.set(scope, pending);
  }
  return pending;
}

export function noteMorphoThrottle(ctx?: AdapterContext) {
  const scope = rateLimitScope(ctx);
  if (scope != null) morphoRateLimitedRuns.set(scope, true);
}

export async function markMorphoRateLimited(
  ctx: AdapterContext | undefined,
  backoff: MorphoRateLimitBackoff,
  recordedAtSec: number,
  options?: { nonBlocking?: boolean },
): Promise<void> {
  noteMorphoThrottle(ctx);
  const db = ctx?.db;
  if (!db) return;
  const writePromise = persistMorphoRateLimitBackoff(db, backoff, recordedAtSec, "reserve-adapter").catch(() => {
    // Best-effort continuation persistence; in-memory scope flag is already tripped.
  });
  if (options?.nonBlocking) {
    if (ctx?.waitUntil) {
      ctx.waitUntil(writePromise);
    }
    return;
  }
  await writePromise;
}

export function getCachedDirectoryFailure(cacheKey: string, ctx?: AdapterContext): string | null {
  const scope = rateLimitScope(ctx);
  if (scope == null) return null;
  return morphoDirectoryFailureRuns.get(scope)?.get(cacheKey) ?? null;
}

export function recordDirectoryFailure(cacheKey: string, detail: string, ctx?: AdapterContext): void {
  const scope = rateLimitScope(ctx);
  if (scope == null) return;
  let failures = morphoDirectoryFailureRuns.get(scope);
  if (!failures) {
    failures = new Map();
    morphoDirectoryFailureRuns.set(scope, failures);
  }
  failures.set(cacheKey, detail);
}
