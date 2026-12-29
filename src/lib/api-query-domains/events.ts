import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createLazySchema } from "@shared/lib/schema-like";
import type { BlacklistResponse, BlacklistSummaryResponse } from "@shared/types/blacklist";
import type { TapeEventsResponse } from "@shared/types/tape-event";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_BLACKLIST, CRON_TAPE } from "@/lib/cron-intervals";

type BlacklistEventsDescriptorInput = {
  queryKey: readonly unknown[];
  path: string;
};

type TapeEventsResponseBody = Omit<TapeEventsResponse, "_meta">;

type TapeEventsDescriptorInput = {
  queryKey: readonly unknown[];
  path: string;
};

export const TAPE_EVENTS_RESPONSE_BODY_SCHEMA = createLazySchema<TapeEventsResponseBody>(async () =>
  (await import("@shared/types/tape-event")).TapeEventsResponseSchema.omit({ _meta: true }),
);

export const EVENTS_API_QUERY_DESCRIPTORS = {
  latestEvents: defineParameterizedApiQuery(
    "meta",
    TAPE_EVENTS_RESPONSE_BODY_SCHEMA,
    ({ queryKey, path }: TapeEventsDescriptorInput) => ({ queryKey, path, producerIntervalMs: CRON_TAPE }),
  ),
  blacklistSummary: defineApiQuery(
    {
      queryKey: ["blacklist-summary"] as const,
      path: API_PATHS.blacklistSummary(),
      producerIntervalMs: CRON_BLACKLIST,
    },
    "meta",
    createLazySchema<BlacklistSummaryResponse>(
      async () => (await import("@shared/types/blacklist")).BlacklistSummaryResponseSchema,
    ),
  ),
  blacklistEvents: defineParameterizedApiQuery(
    "meta",
    createLazySchema<BlacklistResponse>(async () => (await import("@shared/types/blacklist")).BlacklistResponseSchema),
    ({ queryKey, path }: BlacklistEventsDescriptorInput) => ({
      queryKey,
      path,
      producerIntervalMs: CRON_BLACKLIST,
    }),
  ),
} as const;
