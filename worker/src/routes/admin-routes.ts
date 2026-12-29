import { defineLazyStaticRoute, type StaticRouteDefinition } from "./shared";

export const ADMIN_STATIC_ROUTES = [
  defineLazyStaticRoute(
    "backfill-dews",
    () => import("../api/backfill-dews").then(({ handleBackfillDEWS }) => handleBackfillDEWS),
  ),
  defineLazyStaticRoute("remediate-blacklist-amount-gaps", () =>
    import("../api/remediate-blacklist-amount-gaps").then(
      ({ handleRemediateBlacklistAmountGapsTrusted }) => handleRemediateBlacklistAmountGapsTrusted,
    ),
  ),
  defineLazyStaticRoute("admin-telegram-broadcast", () =>
    import("../telegram/admin/admin-telegram-broadcast").then(({ handleAdminTelegramBroadcast }) => handleAdminTelegramBroadcast),
  ),
  defineLazyStaticRoute("status", () => import("../api/status").then(({ handleStatus }) => handleStatus)),
  defineLazyStaticRoute("status-history", () =>
    import("../api/status-history").then(({ handleStatusHistoryRoute }) => handleStatusHistoryRoute),
  ),
  defineLazyStaticRoute("status-cron-detail", () =>
    import("../api/status-cron-detail").then(({ handleStatusCronDetailRoute }) => handleStatusCronDetailRoute),
  ),
  defineLazyStaticRoute("reserve-attempt-history", () =>
    import("../api/reserve-attempt-history").then(({ handleReserveAttemptHistoryRoute }) => handleReserveAttemptHistoryRoute),
  ),
  defineLazyStaticRoute("request-source-stats", () =>
    import("../api/request-source-stats").then(({ handleRequestSourceStats }) => handleRequestSourceStats),
  ),
  defineLazyStaticRoute("api-keys", () =>
    import("../api/api-keys").then(({ handleApiKeysRoute }) => handleApiKeysRoute),
  ),
  defineLazyStaticRoute("api-key-email-deliveries", () =>
    import("../api/api-key-email-deliveries").then(({ handleApiKeyEmailDeliveriesRoute }) => handleApiKeyEmailDeliveriesRoute),
  ),
  defineLazyStaticRoute("api-key-email-delivery-revoke", () =>
    import("../api/api-key-email-deliveries").then(({ handleApiKeyEmailDeliveryRevokeRoute }) => handleApiKeyEmailDeliveryRevokeRoute),
  ),
  defineLazyStaticRoute("credential-lifecycle-summary", () =>
    import("../api/api-keys").then(
      ({ handleCredentialLifecycleSummaryRoute }) => handleCredentialLifecycleSummaryRoute,
    ),
  ),
  defineLazyStaticRoute("api-key-audit-log", () =>
    import("../api/api-key-audit-log").then(({ handleApiKeyAuditLog }) => handleApiKeyAuditLog),
  ),
  defineLazyStaticRoute("trigger-digest", () =>
    import("../api/admin-actions").then(({ handleTriggerDigest }) => handleTriggerDigest),
  ),
  defineLazyStaticRoute("trigger-yield-coverage-audit", () =>
    import("../handlers/scheduled/yield-coverage-audit-manual").then(({ handleTriggerYieldCoverageAudit }) => handleTriggerYieldCoverageAudit),
  ),
  defineLazyStaticRoute("admin-action-log", () =>
    import("../api/admin-action-log").then(({ handleAdminActionLog }) => handleAdminActionLog),
  ),
  defineLazyStaticRoute("reset-blacklist-sync", () =>
    import("../api/admin-actions").then(({ handleResetBlacklistSync }) => handleResetBlacklistSync),
  ),
  defineLazyStaticRoute("debug-sync-state", () =>
    import("../api/admin-actions").then(({ handleDebugSyncState }) => handleDebugSyncState),
  ),
] as const satisfies readonly StaticRouteDefinition[];
