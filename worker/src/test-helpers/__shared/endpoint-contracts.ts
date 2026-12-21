import { describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import { mockD1, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";

export interface StablecoinParameterContractDescriptor {
  name: string;
  path: string;
  invoke: (db: D1Database, url: URL) => Promise<Response>;
  missingParameterError?: string;
  unknownStablecoin?: string;
  cases?: readonly StablecoinParameterContractCase[];
}

export type StablecoinParameterContractCase =
  | {
      kind: "missing";
      name?: string;
      error?: string;
    }
  | {
      kind: "unknown";
      name?: string;
      stablecoin?: string;
      error?: string;
      query?: string;
    };

export interface UnauthorizedEndpointContractDescriptor {
  name: string;
  invoke: () => Promise<Response>;
  status?: number | readonly number[];
  body?: unknown;
}

export function registerStablecoinParameterContract(
  descriptor: StablecoinParameterContractDescriptor,
): void {
  const requestedCases = descriptor.cases ?? [
    { kind: "missing", error: descriptor.missingParameterError },
    { kind: "unknown", stablecoin: descriptor.unknownStablecoin },
  ];
  const cases = requestedCases.map((contractCase) => contractCase.kind === "missing"
    ? {
        name: contractCase.name ?? "returns 400 when the stablecoin parameter is missing",
        url: `https://x${descriptor.path}`,
        status: 400,
        body: { error: contractCase.error ?? descriptor.missingParameterError ?? "Missing ?stablecoin= parameter" },
      }
    : {
        name: contractCase.name ?? "returns 404 when the stablecoin is unknown",
        url: `https://x${descriptor.path}?stablecoin=${encodeURIComponent(contractCase.stablecoin ?? descriptor.unknownStablecoin ?? "unknown-fixture")}${contractCase.query ? `&${contractCase.query}` : ""}`,
        status: 404,
        body: { error: contractCase.error ?? "Unknown stablecoin" },
      });

  describe(`${descriptor.name} stablecoin parameter contract`, () => {
    it.each(cases)("$name", async ({ url, status, body }) => {
      const db: MockD1Database = mockD1([]);
      const response = await descriptor.invoke(db, new URL(url));

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
      expect(db.getHistory()).toEqual([]);
    });
  });
}

export function registerUnauthorizedEndpointContract(
  descriptor: UnauthorizedEndpointContractDescriptor,
): void {
  describe(`${descriptor.name} authorization contract`, () => {
    it("requires admin auth", async () => {
      const response = await descriptor.invoke();
      const expectedStatuses = typeof descriptor.status === "number"
        ? [descriptor.status]
        : descriptor.status ?? [401];

      expect(expectedStatuses).toContain(response.status);
      if (descriptor.body !== undefined) {
        expect(await response.json()).toEqual(descriptor.body);
      }
    });
  });
}

export interface CachedEndpointRefusal {
  /** Exact JSON body; omit when the suite does not pin the refusal copy. */
  body?: unknown;
  /** Full D1 fixture; defaults to one cache-key read returning no row (or throwing). */
  tables?: readonly MockTableConfig[];
  /** HTTP status of the refusal; defaults to 503. */
  status?: number;
  /** Expected Cache-Control. Defaults to "no-store"; `null` leaves it unasserted. */
  cacheControl?: string | null;
}

export interface CachedEndpointContractDescriptor {
  name: string;
  invoke: (db: D1Database) => Promise<Response>;
  /** Cache miss: the cache read returns no row. Defaults to an unpinned 503; `false` skips. */
  miss?: CachedEndpointRefusal | false;
  /** Failed read: the cache read throws. Defaults to an unpinned 503; `false` skips. */
  failedRead?: CachedEndpointRefusal | false;
  /** Served hit: exact response headers plus an optional Zod body check. */
  served?: {
    db: () => D1Database;
    headers?: Record<string, string | null>;
    schema?: ZodType<unknown>;
  };
}

const cacheKeyRead = (throwError?: Error): MockTableConfig => ({
  match: "FROM cache WHERE key", rows: [], first: null, ...(throwError ? { throwError } : {}),
});

export function registerCachedEndpointContract(descriptor: CachedEndpointContractDescriptor): void {
  describe(`${descriptor.name} cached endpoint contract`, () => {
    for (const failedRead of [false, true]) {
      const refusal = (failedRead ? descriptor.failedRead : descriptor.miss) ?? {};
      if (refusal === false) continue;
      const status = refusal.status ?? 503;
      it(`returns ${status} when the cache ${failedRead ? "read throws" : "is missing"}`, async () => {
        const db = mockD1([...(refusal.tables ?? [cacheKeyRead(failedRead ? new Error("D1 read failed") : undefined)])]);
        const quiet = failedRead ? vi.spyOn(console, "error").mockImplementation(() => undefined) : null;
        try {
          const response = await descriptor.invoke(db);
          expect(response.status).toBe(status);
          if (refusal.cacheControl !== null) expect(response.headers.get("Cache-Control")).toBe(refusal.cacheControl ?? "no-store");
          if (refusal.body !== undefined) expect(await response.json()).toEqual(refusal.body);
        } finally {
          quiet?.mockRestore();
        }
      });
    }
    const { served } = descriptor;
    if (served) {
      it("serves a cached hit with the pinned freshness headers", async () => {
        const response = await descriptor.invoke(served.db());
        expect(response.status).toBe(200);
        for (const [name, value] of Object.entries(served.headers ?? {})) {
          expect(response.headers.get(name), name).toBe(value);
        }
        if (served.schema) expect(served.schema.safeParse(await response.json()).success).toBe(true);
      });
    }
  });
}
