import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import { defineApiQuery } from "@/lib/api-query-contract";
import { CRON_15MIN } from "@/lib/cron-intervals";

export const HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR = defineApiQuery(
  { queryKey: ["homepage-snapshot"] as const, path: API_PATHS.homepageSnapshot(), producerIntervalMs: CRON_15MIN },
  "plain",
  createLazySchema(async () => (await import("@shared/types/homepage")).HomepageSnapshotSchema),
);
