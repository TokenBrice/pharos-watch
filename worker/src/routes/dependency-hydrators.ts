import type { EndpointDependency } from "@shared/lib/api-endpoints/definitions";
import { isEnvFlagEnabled } from "@shared/lib/request-attribution";
import { buildChainRpcs } from "../lib/chain-registry";
import { normalizeCgApiKey } from "../lib/coingecko";
import type { CloudflareD1StatusBindings, Env } from "../lib/env";
import type { FeedbackEnv } from "../api/feedback";
import { normalizeWorkerCanaryMode } from "../lib/worker-canary-mode";

export const ROUTE_DEPENDENCY_HYDRATORS = {
  apiKeyHashPepper: (env) => ({ apiKeyHashPepper: env.API_KEY_HASH_PEPPER }),
  cloudflareD1StatusConfig(env) {
    const cloudflareD1StatusBindings: CloudflareD1StatusBindings = {
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_D1_STATUS_API_TOKEN: env.CLOUDFLARE_D1_STATUS_API_TOKEN,
      CLOUDFLARE_D1_DATABASE_ID: env.CLOUDFLARE_D1_DATABASE_ID,
    };
    return { cloudflareD1StatusBindings };
  },
  chainRpcs: (env) => ({ chainRpcs: buildChainRpcs(env.ALCHEMY_API_KEY, env.DRPC_API_KEY) }),
  coingeckoApiKey: (env) => ({ coingeckoApiKey: normalizeCgApiKey(env.COINGECKO_API_KEY) }),
  donorKeyClaimRateLimit: (env) => ({ donorKeyClaimRateLimit: env.DONOR_KEY_CLAIM_RATE_LIMIT }),
  keyPickupRateLimit: (env) => ({ keyPickupRateLimit: env.KEY_PICKUP_RATE_LIMIT }),
  emailSender: (env) => ({
    emailSender: env.SEND_EMAIL,
    emailDeliveryDisabled: isEnvFlagEnabled(env, "API_KEY_EMAIL_DELIVERY_DISABLED"),
  }),
  feedbackEnv(env) {
    const feedbackEnv: FeedbackEnv = {
      GITHUB_PAT: env.GITHUB_PAT,
      FEEDBACK_IP_SALT: env.FEEDBACK_IP_SALT,
      FEEDBACK_PREAUTH_RATE_LIMIT: env.FEEDBACK_PREAUTH_RATE_LIMIT,
    };
    return { feedbackEnv };
  },
  workerStatusConfig: (env) => ({ workerCanaryMode: normalizeWorkerCanaryMode(env.WORKER_CANARY_MODE) }),
  workerVersion: (env) => ({
    workerVersion: env.CF_VERSION_METADATA?.tag || env.CF_VERSION_METADATA?.id || null,
    workerVersionId: env.CF_VERSION_METADATA?.id || null,
  }),
  telegram: (env) => ({
    telegramWebhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
    telegramWebhookSecretPrevious: env.TELEGRAM_WEBHOOK_SECRET_PREVIOUS,
    telegramBotToken: env.TELEGRAM_BOT_TOKEN,
    telegramBotTokenPrevious: env.TELEGRAM_BOT_TOKEN_PREVIOUS,
  }),
} satisfies Record<EndpointDependency, (env: Env) => object>;
