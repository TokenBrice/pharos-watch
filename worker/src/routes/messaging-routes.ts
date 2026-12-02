import { defineLazyStaticRoute, type StaticRouteDefinition } from "./shared";

export const MESSAGING_STATIC_ROUTES = [
  defineLazyStaticRoute("feedback", () =>
    import("../api/feedback").then(
      ({ handleFeedback }) =>
        ({ db, request, feedbackEnv, execCtx }) =>
          handleFeedback(db, request, feedbackEnv, execCtx),
    ),
  ),
  defineLazyStaticRoute("donor-key-claim", () =>
    import("../api/donor-key-claims").then(
      ({ handleDonorKeyClaim }) =>
        ({ db, request, apiKeyHashPepper, donorKeyClaimRateLimit }) =>
          handleDonorKeyClaim(db, request, { rateLimiter: donorKeyClaimRateLimit, pepper: apiKeyHashPepper }),
    ),
  ),
  defineLazyStaticRoute("key-pickup-redeem", () =>
    import("../api/api-key-pickup").then(({ handleApiKeyPickupRedeem }) => handleApiKeyPickupRedeem),
  ),
  defineLazyStaticRoute("telegram-mini-app-session", () =>
    import("../telegram/mini-app/telegram-mini-app").then(
      ({ handleTelegramMiniAppSession }) =>
        ({ db, request, telegramBotToken, telegramBotTokenPrevious, execCtx }) =>
          handleTelegramMiniAppSession(db, request, telegramBotToken, telegramBotTokenPrevious, execCtx),
    ),
  ),
  defineLazyStaticRoute("telegram-mini-app-mutation", () =>
    import("../telegram/mini-app/telegram-mini-app").then(
      ({ handleTelegramMiniAppMutation }) =>
        ({ db, request, telegramBotToken, telegramBotTokenPrevious, execCtx }) =>
          handleTelegramMiniAppMutation(db, request, telegramBotToken, telegramBotTokenPrevious, execCtx),
    ),
  ),
  defineLazyStaticRoute("telegram-webhook", () =>
    import("../telegram/webhook/telegram-webhook").then(
      ({ handleTelegramWebhook }) =>
        ({
          db,
          request,
          telegramWebhookSecret,
          telegramBotToken,
          telegramWebhookSecretPrevious,
        }) =>
          handleTelegramWebhook(
            db,
            request,
            telegramWebhookSecret,
            telegramBotToken,
            telegramWebhookSecretPrevious,
          ),
    ),
  ),
] as const satisfies readonly StaticRouteDefinition[];
