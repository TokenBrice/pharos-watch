import type { ApiKeyEmailDeliveryPurpose, ApiKeyPlan } from "@pharos/contracts/api-keys";
import {
  API_ACCESS_TELEGRAM_HANDLE, API_ACCESS_X_HANDLE, API_KEY_EMAIL_FROM_ADDRESS, API_KEY_EMAIL_FROM_NAME,
  API_KEY_PICKUP_URL, API_REFERENCE_URL, PUBLIC_API_HOST, PUBLIC_API_KEY_HEADER,
} from "@shared/lib/public-api-contract";
import { API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC } from "@shared/lib/ops-limits";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";

const DEFINITE_REJECTIONS = new Set([
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_CONTENT_TOO_LARGE",
  "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_DELIVERY_FAILED", "E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED",
]);

interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
}

export async function sendTransactionalEmail(binding: SendEmail, { to, subject, text }: TransactionalEmail) {
  const from = { email: API_KEY_EMAIL_FROM_ADDRESS, name: API_KEY_EMAIL_FROM_NAME };
  try {
    const { messageId } = await binding.send({ from, to, subject, text });
    return { ok: true, messageId } as const;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "E_RECIPIENT_SUPPRESSED" || code === "E_RECIPIENT_NOT_ALLOWED") {
      return { ok: false, reason: "email_suppressed" } as const;
    }
    if (typeof code === "string" && (DEFINITE_REJECTIONS.has(code) || /^E_HEADER_[A-Z0-9_]{1,40}$/.test(code))) {
      return { ok: false, reason: "email_delivery_rejected", providerCode: code } as const;
    }
    return { ok: false, reason: "email_send_failed" } as const;
  }
}

const PLAN_NAMES = { free_partner: "Free partner", commercial: "Commercial", institutional: "Institutional" };
// Operator-entered key names must not break or spoof lines of the plain-text body.
const singleLine = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
const QUICKSTART_PATHS = [
  "/api/health", "/api/stablecoins", "/api/stablecoin/usdc-circle",
  "/api/depeg-events?active=true&limit=5", "/api/snapshots/index",
];

export function buildApiKeyPickupEmail(input: {
  purpose: ApiKeyEmailDeliveryPurpose;
  to: string;
  code: string;
  pickupExpiresAt: number;
  name: string;
  plan: ApiKeyPlan;
  rateLimitPerMinute: number;
  monthlyRequestQuota: number | null;
  expiresAt: number | null;
}): TransactionalEmail {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const keyName = singleLine(input.name);
  const code = input.code.replace(/(.{4})(?=.)/g, "$1-");
  const keyExpiry = input.expiresAt == null ? "no expiry"
    : new Date(input.expiresAt * 1000).toJSON() ?? `Unix time ${input.expiresAt} UTC`;
  return {
    to: input.to,
    subject: input.purpose === "issue" ? "Pick up your Pharos API key" : "Pick up your replacement Pharos API key",
    text: [
      `Key: ${keyName}`,
      `Plan: ${PLAN_NAMES[input.plan]}`,
      `Rate limit: ${input.rateLimitPerMinute}/min (fixed 60-second windows)`,
      input.monthlyRequestQuota == null
        ? "Monthly volume: unlimited"
        : `Monthly volume: ${input.monthlyRequestQuota.toLocaleString("en-US")} requests per UTC calendar month, enforced from ${iso(API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC).slice(0, 10)}.`,
      `Key expiry: ${keyExpiry}`,
      "",
      `Pickup page: ${API_KEY_PICKUP_URL}`,
      `Pickup code: ${code}`,
      `Code expires: ${iso(input.pickupExpiresAt)}`,
      "Your API key is not included in this email and will be generated and shown once when you redeem this code.",
      ...(input.purpose === "rotate" ? ["Your current key stays active until pickup."] : []),
      "",
      "Store your key in your server-side secret manager. Keep it out of browser code and public repositories.",
      "Set PHAROS_API_KEY on your server, then try these five requests with X-API-Key.",
      "",
      ...QUICKSTART_PATHS.map((path) => `curl "${PUBLIC_API_HOST}${path}" -H "${PUBLIC_API_KEY_HEADER}: $PHAROS_API_KEY"`),
      "",
      "If you receive HTTP 429, wait for the Retry-After interval.",
      `Reference: ${API_REFERENCE_URL}`,
      `Terms: ${SITE_ORIGIN}/api/terms/`,
      `Service status: ${SITE_ORIGIN}/status/`,
      `Questions or renewals: @${API_ACCESS_TELEGRAM_HANDLE} on Telegram or @${API_ACCESS_X_HANDLE} on X.`,
    ].join("\n"),
  };
}

export function buildApiKeyPickupNoticeEmail(input: {
  to: string;
  name: string;
  maskedToken: string;
  redeemedAt: number;
}): TransactionalEmail {
  return {
    to: input.to,
    subject: "Your Pharos API key was picked up",
    text: [
      "A Pharos API key pickup code sent to this address was redeemed.",
      "",
      `Key: ${singleLine(input.name)}`,
      `Masked key: ${input.maskedToken}`,
      `Picked up: ${new Date(input.redeemedAt * 1000).toISOString()} (UTC)`,
      "",
      `If this was not you, contact @${API_ACCESS_TELEGRAM_HANDLE} on Telegram or @${API_ACCESS_X_HANDLE} on X right away.`,
    ].join("\n"),
  };
}
