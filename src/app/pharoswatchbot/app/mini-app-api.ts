import { SchemaValidationError, apiRequest } from "@/lib/api";
import {
  TELEGRAM_MINI_APP_CATALOG_VERSION,
  TELEGRAM_MINI_APP_CATALOG_VERSION_PARAM,
  TELEGRAM_MINI_APP_CONTRACT_VERSION,
  TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM,
  TelegramMiniAppContextResponseSchema,
  TelegramMiniAppErrorResponseSchema,
  TelegramMiniAppBulkWatchlistResponseSchema,
  TelegramMiniAppResponseSchema,
  TelegramMiniAppSnapshotSchema,
  TelegramMiniAppStateSchema as SharedTelegramMiniAppStateSchema,
  telegramMiniAppStateRevision,
  type TelegramMiniAppBulkApplyResult,
  type TelegramMiniAppContextRequest,
  type TelegramMiniAppContextResponse,
  type TelegramMiniAppMutableState,
  type TelegramMiniAppResponse,
  type TelegramMiniAppBulkWatchlistResponse,
  type TelegramMiniAppState,
} from "@shared/lib/telegram-mini-app-contract";
import { TELEGRAM_MINI_APP_CATALOG } from "@shared/lib/telegram-mini-app-catalog";
import { formatSchemaLikeIssues } from "@shared/lib/schema-like";
import type { ZodType } from "zod";
import { isMiniAppErrorCode, MiniAppRequestError, type MiniAppErrorCode } from "./error-messages";

export const TelegramMiniAppStateSchema = SharedTelegramMiniAppStateSchema;

export interface TelegramMiniAppClientSnapshot {
  state: TelegramMiniAppState;
  stateRevision: string;
  /** Envelope-level Worker clock (outside `state` so `stateRevision` stays deterministic). */
  serverNowSec?: number;
  /** True when the Worker returned a matching Contract v10 compact snapshot. */
  supportsV10?: boolean;
  undo?: TelegramMiniAppBulkWatchlistResponse["result"]["undo"];
  bulkResult?: TelegramMiniAppBulkApplyResult;
}

function parseRetryAfterSec(value: unknown): number | null {
  const parsed = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(60 * 60, Math.ceil(parsed));
}

interface VersionedMiniAppResponse {
  contractVersion: string;
  catalogVersion: string;
}

function appendMiniAppVersions(path: string): string {
  const query = new URLSearchParams({
    [TELEGRAM_MINI_APP_CONTRACT_VERSION_PARAM]: TELEGRAM_MINI_APP_CONTRACT_VERSION,
    [TELEGRAM_MINI_APP_CATALOG_VERSION_PARAM]: TELEGRAM_MINI_APP_CATALOG_VERSION,
  });
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${query}`;
}

function assertMiniAppVersions(response: VersionedMiniAppResponse): void {
  if (response.contractVersion !== TELEGRAM_MINI_APP_CONTRACT_VERSION) {
    throw new MiniAppRequestError(409, "contract-version-mismatch", null, {
      contractVersion: response.contractVersion,
      catalogVersion: response.catalogVersion,
    });
  }
  if (response.catalogVersion !== TELEGRAM_MINI_APP_CATALOG_VERSION) {
    throw new MiniAppRequestError(409, "catalog-version-mismatch", null, {
      contractVersion: response.contractVersion,
      catalogVersion: response.catalogVersion,
    });
  }
}

export async function postMiniAppJson<T>(path: string, body: unknown, schema: ZodType<T>): Promise<T> {
  return apiRequest(path, (response) => readMiniAppResponse(path, response, schema), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readMiniAppResponse<T>(path: string, response: Response, schema: ZodType<T>): Promise<T> {
  if (!response.ok) {
    let code: MiniAppErrorCode | null = null;
    let retryAfterSec: number | null = null;
    let contractVersion: string | null = null;
    let catalogVersion: string | null = null;
    try {
      const payload: unknown = await response.json();
      const parsed = TelegramMiniAppErrorResponseSchema.safeParse(payload);
      if (parsed.success) {
        code = parsed.data.code;
        retryAfterSec = parseRetryAfterSec(parsed.data.retryAfterSec);
        contractVersion = parsed.data.contractVersion ?? null;
        catalogVersion = parsed.data.catalogVersion ?? null;
      } else if (payload && typeof payload === "object") {
        const loose = payload as { code?: unknown; retryAfterSec?: unknown };
        if (isMiniAppErrorCode(loose.code)) code = loose.code;
        retryAfterSec = parseRetryAfterSec(loose.retryAfterSec);
      }
    } catch {
      // Body was not JSON or was empty. Status still selects the fallback copy.
    }
    retryAfterSec ??= parseRetryAfterSec(response.headers?.get?.("Retry-After"));
    throw new MiniAppRequestError(response.status, code, retryAfterSec, {
      contractVersion,
      catalogVersion,
    });
  }

  const payload: unknown = await response.json();
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new SchemaValidationError(path, formatSchemaLikeIssues(result.error.issues));
  }
  return result.data;
}

/**
 * State transport v1 admits the versioned compact envelope and the unversioned
 * full-catalog state. This boundary version is independent of the DTO contract.
 * Retire the full-catalog decoder only after the producer stops serving requests
 * without version parameters and retained clients no longer need that shape.
 */
const MINI_APP_STATE_TRANSPORT_V1 = {
  schema: TelegramMiniAppResponseSchema,
  hydrate(response: TelegramMiniAppResponse): TelegramMiniAppClientSnapshot {
    const compact = TelegramMiniAppSnapshotSchema.safeParse(response);
    if (!compact.success) {
      // The current producer still serves this shape to unversioned clients.
      const legacy = SharedTelegramMiniAppStateSchema.parse(response);
      const { catalog: _catalog, ...mutableState } = legacy;
      return {
        state: legacy,
        stateRevision: telegramMiniAppStateRevision(mutableState as TelegramMiniAppMutableState),
        supportsV10: false,
      };
    }
    const snapshot = compact.data;
    assertMiniAppVersions(snapshot);
    return {
      state: {
        ...snapshot.state,
        catalog: TELEGRAM_MINI_APP_CATALOG as unknown as TelegramMiniAppState["catalog"],
      },
      stateRevision: snapshot.stateRevision,
      serverNowSec: snapshot.serverNowSec,
      supportsV10: true,
      ...(snapshot.undo ? { undo: snapshot.undo } : {}),
      ...(snapshot.bulkResult ? { bulkResult: snapshot.bulkResult } : {}),
    };
  },
};

export async function postMiniAppSnapshot(path: string, body: unknown): Promise<TelegramMiniAppClientSnapshot> {
  const response = await postMiniAppJson(appendMiniAppVersions(path), body, MINI_APP_STATE_TRANSPORT_V1.schema);
  return MINI_APP_STATE_TRANSPORT_V1.hydrate(response);
}

export async function postVersionedMiniAppJson<T extends VersionedMiniAppResponse>(
  path: string,
  body: unknown,
  schema: ZodType<T>,
): Promise<T> {
  const response = await postMiniAppJson(appendMiniAppVersions(path), body, schema);
  assertMiniAppVersions(response);
  return response;
}

/**
 * Contract v10 on-demand scoped live risk context on `POST /api/telegram-mini-app/session`.
 * Never mutates client preferences `state` or `stateRevision`.
 */
export async function postMiniAppContext(
  path: string,
  body: { initData: string; contextRequest: TelegramMiniAppContextRequest },
): Promise<TelegramMiniAppContextResponse> {
  return postVersionedMiniAppJson(path, body, TelegramMiniAppContextResponseSchema);
}

/**
 * Server-side bulk selection previews use the same versioned, signed Mini App
 * transport as mutations but intentionally return a preview, not state.
 */
export async function postMiniAppBulkWatchlistPreview(
  path: string,
  body: unknown,
): Promise<TelegramMiniAppBulkWatchlistResponse> {
  return postVersionedMiniAppJson(path, body, TelegramMiniAppBulkWatchlistResponseSchema);
}


const VERSION_REFRESH_STORAGE_KEY = "pharos-mini-app-version-refresh";

interface VersionRefreshStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function refreshMiniAppBundleOnce(
  versions: { contractVersion?: string | null; catalogVersion?: string | null },
  dependencies: { storage?: VersionRefreshStorage | null; refresh?: () => void } = {},
): boolean {
  const target = `${versions.contractVersion ?? "unknown"}:${versions.catalogVersion ?? "unknown"}`;
  let storage = dependencies.storage;
  if (storage === undefined && typeof window !== "undefined") {
    try {
      storage = window.sessionStorage;
    } catch {
      return false;
    }
  }
  if (!storage) return false;
  const refresh = dependencies.refresh ?? (() => window.location.reload());

  try {
    if (storage.getItem(VERSION_REFRESH_STORAGE_KEY) === target) return false;
    storage.setItem(VERSION_REFRESH_STORAGE_KEY, target);
  } catch {
    return false;
  }
  refresh();
  return true;
}

export function isMiniAppVersionMismatch(error: unknown): error is MiniAppRequestError {
  return (
    error instanceof MiniAppRequestError &&
    (error.code === "contract-version-mismatch" || error.code === "catalog-version-mismatch")
  );
}

/** Handle a 409 version mismatch by reloading once, or invoking `onUpdateRequired` if already retried. */
export function refreshForVersionMismatch(
  error: unknown,
  onUpdateRequired: () => void,
  refreshOnce: typeof refreshMiniAppBundleOnce = refreshMiniAppBundleOnce,
): boolean {
  if (!isMiniAppVersionMismatch(error)) return false;
  if (!refreshOnce({
    contractVersion: error.serverContractVersion,
    catalogVersion: error.serverCatalogVersion,
  })) {
    onUpdateRequired();
  }
  return true;
}
