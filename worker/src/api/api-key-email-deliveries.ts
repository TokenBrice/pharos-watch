import {
  ApiKeyEmailDeliveryCreateRequestSchema,
  ApiKeyEmailDeliveryRevokeRequestSchema,
} from "@pharos/contracts/api-keys";
import { API_KEY_EMAIL_DELIVERY_OPEN } from "@shared/lib/public-api-contract";
import { requireApiKeyPepper } from "../lib/api-key-core";
import {
  createIssueEmailDelivery,
  createRotateEmailDelivery,
  listApiKeyEmailDeliveries,
  revokeApiKeyEmailDelivery,
} from "../lib/api-key-email-deliveries";
import { parseRequestJsonWithSchema } from "../lib/api-json-body";
import { runIdempotentAction } from "../lib/idempotency";
import { adminJsonResponse, makeAdminRoute, makeIdempotentAdminRoute, type AdminRouteContext } from "../lib/route-wrappers";
import type { RouteContextFor } from "../routes/shared";

type DeliveryRouteContext = AdminRouteContext &
  Pick<RouteContextFor<["apiKeyHashPepper", "emailSender"]>, "apiKeyHashPepper" | "emailSender" | "emailDeliveryDisabled">;

const operatorEmail = (request: Request) => request.headers.get("Cf-Access-Authenticated-User-Email")?.trim() || "internal";

export const handleApiKeyEmailDeliveriesRoute = makeAdminRoute<DeliveryRouteContext>(
  "api-key-email-deliveries",
  async ({ db, request, emailSender, emailDeliveryDisabled, apiKeyHashPepper }) => {
    if (request.method === "GET") return adminJsonResponse(await listApiKeyEmailDeliveries(db));

    let preExecutionResponse: Response | null = null;
    const markPreExecution = (response: Response): Response => {
      preExecutionResponse = response;
      return response;
    };
    return runIdempotentAction(db, "api-key-email-delivery-create", request, async () => {
      if (!API_KEY_EMAIL_DELIVERY_OPEN || emailDeliveryDisabled) {
        return markPreExecution(adminJsonResponse(
          { error: "Email delivery is paused.", reason: "delivery_paused" }, { status: 403 },
        ));
      }
      if (!emailSender || requireApiKeyPepper(apiKeyHashPepper) instanceof Response) {
        return markPreExecution(adminJsonResponse(
          { error: "Email delivery is temporarily unavailable.", reason: "email_delivery_unavailable" }, { status: 503 },
        ));
      }

      const input = await parseRequestJsonWithSchema(request, ApiKeyEmailDeliveryCreateRequestSchema);
      if (input instanceof Response) return input;
      const context = { db, emailSender, operator: operatorEmail(request), markPreExecution };
      return input.purpose === "issue"
        ? createIssueEmailDelivery(context, input)
        : createRotateEmailDelivery(context, input);
    }, {
      isExecutionOutcomeUnknown: (response) => response.headers.get("X-Execution-Certainty")?.trim().toLowerCase() === "unknown",
      isPreExecutionRetryable: (response) => response === preExecutionResponse,
    });
  },
);

export const handleApiKeyEmailDeliveryRevokeRoute = makeIdempotentAdminRoute(
  "api-key-email-delivery-revoke",
  "api-key-email-delivery-revoke",
  async ({ db, request }) => {
    const input = await parseRequestJsonWithSchema(request, ApiKeyEmailDeliveryRevokeRequestSchema);
    if (input instanceof Response) return input;
    if (!await revokeApiKeyEmailDelivery(db, input.deliveryId, operatorEmail(request))) {
      return adminJsonResponse({ error: "Delivery is unavailable for revocation.", reason: "delivery_not_revocable" }, { status: 409 });
    }
    return adminJsonResponse({ ok: true });
  },
);
