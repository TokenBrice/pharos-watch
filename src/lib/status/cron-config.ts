import {
  getCronJobMeta,
  type CronGroupKey,
  type CronTriggerMode,
} from "@shared/lib/cron-jobs";

export interface StatusCronDisplayMeta {
  group: CronGroupKey;
  label: string;
  schedule: string | null;
  triggerMode: CronTriggerMode | null;
}

export function getStatusCronDisplay(job: string): StatusCronDisplayMeta {
  const definition = getCronJobMeta(job);
  return {
    group: definition?.group ?? "other",
    label: definition?.label ?? job,
    schedule: definition?.schedule ?? null,
    triggerMode: definition?.triggerMode ?? null,
  };
}
