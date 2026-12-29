import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { dispatchTestRoute } from "../../test-helpers/__shared/routes";

function fallbackAdminRequest(path: string): Request {
  return new Request(`https://ops-api.pharos.watch${path}`);
}

export function handleApiKeys(
  db: D1Database,
  trustedAdmin = false,
  request: Request = fallbackAdminRequest(API_PATHS.apiKeys()),
  apiKeyHashPepper?: string,
): Promise<Response> {
  return dispatchTestRoute({ db, trustedAdmin, request, apiKeyHashPepper });
}

export function handleApiKeyUpdate(
  db: D1Database,
  id: number,
  trustedAdmin = false,
  request: Request = fallbackAdminRequest(API_PATHS.apiKeyUpdate(id)),
): Promise<Response> {
  return dispatchTestRoute({ db, trustedAdmin, request });
}

export function handleApiKeyRotate(
  db: D1Database,
  id: number,
  trustedAdmin = false,
  request: Request = fallbackAdminRequest(API_PATHS.apiKeyRotate(id)),
  apiKeyHashPepper?: string,
): Promise<Response> {
  return dispatchTestRoute({ db, trustedAdmin, request, apiKeyHashPepper });
}

export function handleCredentialLifecycleSummary(
  db: D1Database,
  trustedAdmin = false,
  request: Request = fallbackAdminRequest(API_PATHS.credentialLifecycleSummary()),
): Promise<Response> {
  return dispatchTestRoute({ db, trustedAdmin, request });
}
