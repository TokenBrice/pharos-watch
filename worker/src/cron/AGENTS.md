# Scheduled dispatch

- Check the [growth gate](../../../docs/process/cron-trigger-policy.md#current-growth-gate) for work, fetch pressure, CPU or topology changes. Follow the [new work procedure](../../../docs/process/cron-trigger-policy.md#process-for-new-scheduled-work) before adding jobs and [publication rules](../../../docs/worker-infrastructure.md#cron-job-ownership) for producers.
- `shared/lib/cron-jobs.ts` owns schedules and capacity. `shared/lib/scheduled-runner-registry.ts` owns slot topology and Worker placement. Regenerate both Wrangler cron arrays with `npm run generate:wrangler-crons`.
- Preserve ownership, heartbeat, takeover, lease cleanup and terminal fencing through cancellation and abandonment. Dispatch starts in `worker/src/handlers/scheduled.ts`. Fencing and cleanup live in `worker/src/lib/scheduled-slot-fence.ts` and `worker/src/lib/scheduled-slot-reconciliation.ts`.
- Run `npm run check:cron-sync`, `npm run check:cron-connections`, `npm run check:fetch-body-timeouts` and `npm run validate:worker-scheduled-smoke`.
