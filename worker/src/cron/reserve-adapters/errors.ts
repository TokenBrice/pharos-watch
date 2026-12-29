import { toErrorMessage } from "@shared/lib/error-utils";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError } from "./types";

export type ReserveFailureCategory =
  | "adapter-config"
  | "circuit-open"
  | "network"
  | "upstream-http"
  | "parser-drift"
  | "parse-failure"
  | "geo-restricted-egress"
  | "validation"
  | "storage-write"
  | "corroboration-mismatch"
  | "schema-shape"
  | "run-budget-exhausted"
  | "unknown";

export class ReserveAdapterError extends Error {
  constructor(readonly category: ReserveFailureCategory, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export function isTransportFailure(category: ReserveFailureCategory): boolean {
  return category === "network" || category === "upstream-http";
}

export function adapterFailureCategory(error: unknown): ReserveFailureCategory {
  if (error instanceof ReserveAdapterError) return error.category;
  if ((error instanceof RedemptionHoldBlockedError || error instanceof RedemptionHoldLimitedError)
      && error.cause instanceof ReserveAdapterError) return error.cause.category;
  return classifyFailure("adapter-exception", toErrorMessage(error));
}

// Legacy adapters still throw plain errors. Only inspect one attempt at a time.
const GEO_RESTRICTED_FINAL_URL_PATTERN = /final url https?:\/\/[^\s/)]+\/restricted(?=[\s)?#;:]|$)/;

export function jsonParseFailureCategory(message: string): ReserveFailureCategory {
  return GEO_RESTRICTED_FINAL_URL_PATTERN.test(message.toLowerCase()) ? "geo-restricted-egress" : "parse-failure";
}

export function classifyFailure(reason: string, lastError: string | null): ReserveFailureCategory {
  if (reason === "unknown-adapter") return "adapter-config";
  if (reason === "circuit-open") return "circuit-open";
  if (reason === "storage-write-timeout" || reason === "success-finalize-rejected") return "storage-write";
  if (reason === "storage-exception") return "storage-write";
  if (reason === "run-budget-exhausted") return "run-budget-exhausted";
  if (reason === "validation-failed" || reason === "fatal-warning") return "validation";

  const message = (lastError ?? "").toLowerCase();
  // Upstream IP geo-gates (e.g. MegaUSD) answer HTTP 200 by redirecting to a
  // `/restricted` page; that is a Worker egress block, not upstream payload drift.
  if (GEO_RESTRICTED_FINAL_URL_PATTERN.test(message)) return "geo-restricted-egress";
  if (message.includes("d1_error")) return "storage-write";
  if (message.includes("run-budget-exhausted")) return "run-budget-exhausted";
  if (message.includes("disagree") || message.includes("corroboration") || message.includes("does not match")) return "corroboration-mismatch";
  if (message.includes("adapter params invalid") || message.includes("adapter requires")) {
    return "adapter-config";
  }
  if (message.includes("invalid") || message.includes("malformed") || message.includes("must be an array")) return "schema-shape";
  if (message.includes("layout-changed")) return "parser-drift";
  if (message.includes("parse-failed") || message.includes("json parse failed")) return "parse-failure";
  // A dated source outside the reviewed age/future bound is an evidence
  // validation failure, not unknown parser drift.
  if (message.includes("source-date-out-of-bounds")) return "validation";
  if (message.includes("d1 write timeout") || message.includes("sqlite") || message.includes("database")) return "storage-write";
  // Adapters render transport statuses as "http-502"; accept the hyphen/slash
  // forms as well as "HTTP 502" so transport outages are not "unknown".
  if (/\bhttp[\s_/-]+[45]\d{2}\b/.test(message)) return "upstream-http";
  if (
    message.includes("fetch failed")
    || message.includes("no-response")
    || message.includes("adapter-timeout")
    || message.includes("timed out")
    || message.includes("aborted")
    || message.includes("network")
  ) {
    return "network";
  }
  return "unknown";
}
