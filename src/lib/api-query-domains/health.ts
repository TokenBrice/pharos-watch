import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { createLazySchema } from "@shared/lib/schema-like";
import type { UsdsStatusResponse } from "@shared/types/stability";
import type {
  HealthResponse,
  PublicStatusHistoryResponse,
  PublicStatusHistoryWindow,
} from "@shared/types/status/public-health";
import type { TelegramPulse } from "@shared/types/status/telegram";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_1MIN, CRON_TELEGRAM_PULSE, CRON_USDS_STATUS } from "@/lib/cron-intervals";

const PUBLIC_HEALTH_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.publicHealth.producerIntervalSec * 1000;

export const HEALTH_API_QUERY_DESCRIPTORS = {
  health: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.publicHealth.queryKey,
      path: DATA_SURFACE_DESCRIPTORS.publicHealth.apiPath,
      producerIntervalMs: PUBLIC_HEALTH_PRODUCER_INTERVAL_MS,
    },
    "plain",
    createLazySchema<HealthResponse>(
      async () => (await import("@shared/types/status/public-health")).HealthResponseSchema,
    ),
  ),
  publicStatusHistory: defineParameterizedApiQuery(
    "plain",
    createLazySchema<PublicStatusHistoryResponse>(
      async () => (await import("@shared/types/status/public-health")).PublicStatusHistoryResponseSchema,
    ),
    (window: PublicStatusHistoryWindow) => ({
      queryKey: ["public-status-history", window] as const,
      path: API_PATHS.publicStatusHistory({ window, limit: 200 }),
      producerIntervalMs: CRON_1MIN,
    }),
  ),
  usdsStatus: defineApiQuery(
    {
      queryKey: ["usds-status"] as const,
      path: API_PATHS.usdsStatus(),
      // `sync-usds-status` runs daily (0 8 * * *); the `usdsStatus` freshness lane
      // already declares that cadence.
      producerIntervalMs: CRON_USDS_STATUS,
    },
    "plain",
    createLazySchema<UsdsStatusResponse>(
      async () => (await import("@shared/types/stability")).UsdsStatusResponseSchema,
    ),
  ),
  telegramPulse: defineApiQuery(
    {
      queryKey: ["telegram-pulse"] as const,
      path: API_PATHS.telegramPulse(),
      producerIntervalMs: CRON_TELEGRAM_PULSE,
    },
    "plain",
    createLazySchema<TelegramPulse>(async () => (await import("@shared/types/status/telegram")).TelegramPulseSchema),
  ),
} as const;
