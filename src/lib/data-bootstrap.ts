export interface BootstrapBody {
  status: number;
  headers: [string, string][];
  bodyText: string | null;
}

type BootstrapOutcome = { ok: true; body: BootstrapBody } | { ok: false; error: unknown };

interface BootstrapEntry {
  url: string;
  accept: string;
  controller: AbortController;
  outcome: Promise<BootstrapOutcome>;
}

interface BootstrapRegistry {
  version: 1;
  route: string;
  expiresAt: number;
  entries: Map<string, BootstrapEntry>;
  discard: () => void;
}

declare global {
  interface Window {
    __pharosDataBootstrap?: BootstrapRegistry;
  }
}

export interface DataBootstrapConfig {
  version: 1;
  route: string;
  requests: { key: string; url: string }[];
  accept: string;
  timeoutMs: number;
  handoffMs: number;
  policy: { disabled: boolean; anyHostname: boolean; hostnames: string[]; hostnameSuffix: string };
  session?: { storageKey: string; maxLifetimeSec: number };
}

/** A recent build seed must not strand an already-started document transport. */
export function hasDataBootstrap(queryKey: readonly unknown[]): boolean {
  if (typeof window === "undefined") return false;
  const registry = window.__pharosDataBootstrap;
  return !!registry && registry.version === 1 && registry.route === window.location.pathname
    && Date.now() < registry.expiresAt && registry.entries.has(JSON.stringify(queryKey));
}

/** Claims raw transport only; validation and all QueryClient writes stay in the canonical queryFn. */
export function claimDataBootstrap(
  queryKey: readonly unknown[] | undefined,
  url: string,
  init: RequestInit | undefined,
): Promise<BootstrapBody> | undefined {
  if (typeof window === "undefined" || !queryKey) return undefined;
  const registry = window.__pharosDataBootstrap;
  if (!registry || registry.version !== 1) return undefined;
  if (registry.route !== window.location.pathname || Date.now() >= registry.expiresAt) {
    registry.discard();
    return undefined;
  }
  const key = JSON.stringify(queryKey);
  const entry = registry.entries.get(key);
  if (!entry) return undefined;
  registry.entries.delete(key);

  const headers = new Headers(init?.headers);
  // Only the exact default GET request may take a parser-started transport.
  const mismatch = entry.url !== url || (init?.method ?? "GET") !== "GET"
    || headers.get("Accept") !== entry.accept || Array.from(headers.keys()).some((name) => name !== "accept")
    || (init?.mode !== undefined && init.mode !== "cors")
    || (init?.credentials !== undefined && init.credentials !== "same-origin")
    || Object.keys(init ?? {}).some((name) => !["signal", "headers", "method", "mode", "credentials"].includes(name));
  if (mismatch) {
    entry.controller.abort(new DOMException("Bootstrap request mismatch", "AbortError"));
    return undefined;
  }

  const signal = init?.signal;
  const abort = () => entry.controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return (async () => {
    try {
      signal?.throwIfAborted();
      const outcome = await entry.outcome;
      entry.controller.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (!outcome.ok) throw outcome.error;
      return outcome.body;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  })();
}

export function discardDataBootstrap(): void {
  if (typeof window !== "undefined") window.__pharosDataBootstrap?.discard();
}
