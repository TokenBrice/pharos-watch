# Worker runtime

- Read Env bindings only inside request or scheduled contexts. Never import frontend modules. Use [shared schemas](../shared/AGENTS.md) and derived types for wire contracts.
- For pipeline changes use the routed section of `docs/data-flow-map.md`. Preserve null with an availability reason at scoring, filtering, publication, history and delta boundaries. For D1 normalization and identity checks follow `loadBlacklistCurrentBalanceMap()` in `worker/src/lib/blacklist-current-balances.ts`.
- For schedule, dispatch or fence changes read [cron scheduling](../docs/worker-infrastructure.md#cron-scheduling). For deploys check [deployment order](../docs/deployment-process.md#ci-deploy-sequence) and `worker/migrations/MANIFEST.md`.
- For Safety Score check the [model](../docs/report-cards.md#v10-model), [comparison criteria](../docs/process/safety-score-equivalence-harness.md#when-to-use-it) and [production input](../docs/process/safety-score-curation-expiry-sweep.md#1-capture-the-current-production-input). For DEX follow the routed discovery contract.
- Run `npm run typecheck:worker` and suites in the owning unit's test directory. Wrangler configuration changes require `npm run check:worker-config`.
