import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import type {
  DailyDigestResponse,
  DigestArchiveResponse,
  DigestPromoResponse,
  DigestSnapshotResponse,
} from "@shared/types/digest";
import { defineApiQuery, defineParameterizedStaticApiQuery } from "@/lib/api-query-contract";
import { CRON_DAILY_DIGEST } from "@/lib/cron-intervals";

export const DIGEST_API_QUERY_DESCRIPTORS = {
  dailyDigest: defineApiQuery(
    {
      queryKey: ["daily-digest"] as const,
      path: API_PATHS.dailyDigest(),
      producerIntervalMs: CRON_DAILY_DIGEST,
    },
    "plain",
    createLazySchema<DailyDigestResponse>(async () => (await import("@shared/types/digest")).DailyDigestResponseSchema),
  ),
  digestArchive: defineApiQuery(
    {
      queryKey: ["digest-archive"] as const,
      // Complete history: the default page is capped at 365 rows with no total,
      // which cannot support a whole-archive trigger record.
      path: `${API_PATHS.digestArchive()}?history=all`,
      producerIntervalMs: CRON_DAILY_DIGEST,
    },
    "meta",
    createLazySchema<DigestArchiveResponse>(async () => (await import("@shared/types/digest")).DigestArchiveResponseSchema),
  ),
  digestPromo: defineApiQuery(
    {
      queryKey: ["digest-promo"] as const,
      path: API_PATHS.digestPromo(),
      producerIntervalMs: CRON_DAILY_DIGEST,
    },
    "plain",
    // Keep digest validators out of the eager client bundle, like archive reads.
    createLazySchema<DigestPromoResponse>(
      async () => (await import("@shared/types/digest")).DigestPromoResponseSchema,
    ),
  ),
  digestSnapshot: defineParameterizedStaticApiQuery(
    createLazySchema<DigestSnapshotResponse>(
      async () => (await import("@shared/types/digest")).DigestSnapshotResponseSchema,
    ),
    (date: string) => ({
      queryKey: ["digest-snapshot", date] as const,
      path: API_PATHS.digestSnapshot(date),
    }),
  ),
} as const;
