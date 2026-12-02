import type { EndpointDependency } from "@shared/lib/api-endpoints";
import { isEnvFlagEnabled } from "@shared/lib/request-attribution";
import { buildChainRpcs } from "../lib/chain-registry";
import { normalizeCgApiKey } from "../lib/coingecko";
import type { Env } from "../lib/env";
import type { FullRouteContext } from "./shared";
import { normalizeWorkerCanaryMode } from "../lib/worker-canary-mode";

type RouteDependencyHydrator = (routeCtx: FullRouteContext, env: Env) => void;

export const ROUTE_DEPENDENCY_HYDRATORS = {
  apiKeyHashPepper(routeCtx, env) {
    routeCtx.apiKeyHashPepper = env.API_KEY_HASH_PEPPER;
  },
  cloudflareD1StatusConfig(routeCtx, env) {
    routeCtx.cloudflareD1StatusBindings = {
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_D1_STATUS_API_TOKEN: env.CLOUDFLARE_D1_STATUS_API_TOKEN,
      CLOUDFLARE_D1_DATABASE_ID: env.CLOUDFLARE_D1_DATABASE_ID,
    };
  },
  chainRpcs(routeCtx, env) {
    routeCtx.chainRpcs = buildChainRpcs(env.ALCHEMY_API_KEY, env.DRPC_API_KEY);
  },
  coingeckoApiKey(routeCtx, env) {
    routeCtx.coingeckoApiKey = normalizeCgApiKey(env.COINGECKO_API_KEY);
  },
  // Read-only env subset for the Dwellir trial report route. This deliberately
  // does not touch chainRpcs: routes never enable Dwellir on the request path.
  dwellirBudgetEnv(routeCtx, env) {
    routeCtx.dwellirBudgetEnv = {
      DWELLIR_API_KEY: env.DWELLIR_API_KEY,
      DWELLIR_MAX_CREDITS_PER_MONTH: env.DWELLIR_MAX_CREDITS_PER_MONTH,
      DWELLIR_ROUTING_DISABLED_CHAINS: env.DWELLIR_ROUTING_DISABLED_CHAINS,
    };
  },
  donorKeyClaimRateLimit(routeCtx, env) {
    routeCtx.donorKeyClaimRateLimit = env.DONOR_KEY_CLAIM_RATE_LIMIT;
  },
  keyPickupRateLimit(routeCtx, env) {
    routeCtx.keyPickupRateLimit = env.KEY_PICKUP_RATE_LIMIT;
  },
  emailSender(routeCtx, env) {
    routeCtx.emailSender = env.SEND_EMAIL;
    routeCtx.emailDeliveryDisabled = isEnvFlagEnabled(env, "API_KEY_EMAIL_DELIVERY_DISABLED");
  },
  feedbackEnv(routeCtx, env) {
    routeCtx.feedbackEnv = {
      GITHUB_PAT: env.GITHUB_PAT,
      FEEDBACK_IP_SALT: env.FEEDBACK_IP_SALT,
      FEEDBACK_PREAUTH_RATE_LIMIT: env.FEEDBACK_PREAUTH_RATE_LIMIT,
    };
  },
  workerStatusConfig(routeCtx, env) {
    routeCtx.workerCanaryMode = normalizeWorkerCanaryMode(env.WORKER_CANARY_MODE);
  },
  workerVersion(routeCtx, env) {
    routeCtx.workerVersion = env.CF_VERSION_METADATA?.tag || env.CF_VERSION_METADATA?.id || null;
    routeCtx.workerVersionId = env.CF_VERSION_METADATA?.id || null;
  },
  telegram(routeCtx, env) {
    routeCtx.telegramWebhookSecret = env.TELEGRAM_WEBHOOK_SECRET;
    routeCtx.telegramWebhookSecretPrevious = env.TELEGRAM_WEBHOOK_SECRET_PREVIOUS;
    routeCtx.telegramBotToken = env.TELEGRAM_BOT_TOKEN;
    routeCtx.telegramBotTokenPrevious = env.TELEGRAM_BOT_TOKEN_PREVIOUS;
  },
  // The `satisfies Record<EndpointDependency, …>` above is the coverage proof:
  // a declared dependency without a hydrator fails to typecheck.
} satisfies Record<EndpointDependency, RouteDependencyHydrator>;
