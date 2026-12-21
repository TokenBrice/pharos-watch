import type { Env } from "../../lib/env";
import { mockD1 } from "@shared/test-utils/mock-d1";

function createRateLimit(): RateLimit {
  return {
    limit: async () => ({ success: true }),
  };
}

/** Build a complete Worker environment with isolated, fail-closed test bindings. */
export function createWorkerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: mockD1(),
    TELEGRAM_MINI_APP_SESSION_PREAUTH_RATE_LIMIT: createRateLimit(),
    TELEGRAM_MINI_APP_MUTATION_PREAUTH_RATE_LIMIT: createRateLimit(),
    TELEGRAM_MINI_APP_SESSION_SOURCE_RATE_LIMIT: createRateLimit(),
    TELEGRAM_MINI_APP_MUTATION_SOURCE_RATE_LIMIT: createRateLimit(),
    DONOR_KEY_CLAIM_RATE_LIMIT: createRateLimit(),
    KEY_PICKUP_RATE_LIMIT: createRateLimit(),
    SEND_EMAIL: { send: async () => ({ messageId: "test-message" }) },
    SAFETY_GRADES_RATE_LIMIT: createRateLimit(),
    OG_IMAGE_RATE_LIMIT: createRateLimit(),
    FEEDBACK_PREAUTH_RATE_LIMIT: createRateLimit(),
    SITE_API_SHARED_SECRET: "test-site-secret",
    // The site-session gate fails closed; suites that are not about sessions observe.
    SITE_SESSION_ENFORCEMENT: "observe",
    CF_VERSION_METADATA: {
      id: "test-worker-version",
      tag: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    },
    CORS_ORIGIN: "https://pharos.watch",
    ...overrides,
  };
}

export { makeExecutionContext as createExecutionContext } from "./auth";
