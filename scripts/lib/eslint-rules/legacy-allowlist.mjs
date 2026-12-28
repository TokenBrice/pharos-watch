// Upper-bound legacy counts for blocking hard rules. Remove entries as sites are migrated.
export const legacy = {
  "no-unbounded-worker-fanout": {
    "worker/src/api/status.ts": 1,
    "worker/src/cron/sync-fx-rates-sources.ts": 1,
    "worker/src/cron/sync-stablecoins/supplemental-assets/gold.ts": 1,
    "worker/src/cron/sync-stablecoins/supplemental-assets/onchain-supply.ts": 1,
    "worker/src/cron/yield-sync/sources-optional-royco.ts": 1,
    "worker/src/cron/yield-sync/sources-optional-vaults.ts": 3,
    "worker/src/cron/yield-sync/sources-rpc.ts": 1,
    "worker/src/handlers/scheduled/slot-groups.ts": 1,
    "worker/src/lib/api-freshness.ts": 1,
    "worker/src/lib/backfill-fx.ts": 1,
    "worker/src/lib/depeg-resolver-incident-store.ts": 1,
    "worker/src/lib/live-reserves/store-overview.ts": 1,
    "worker/src/lib/publication-contract.ts": 1,
    "worker/src/lib/safety-score-v9/deployment-supply-census-evm.ts": 2,
    "worker/src/lib/safety-score-v9/transfer-materiality-observer.ts": 1,
    "worker/src/lib/status/derived-data.ts": 1,
    "worker/src/telegram/delivery/telegram.ts": 1,
    "worker/src/telegram/mini-app/telegram-mini-app-rate-limit.ts": 1
  },
  "no-bare-details": {
    "src/app/api/api-disclosure.tsx": 1,
    "src/components/disclosure-panel.tsx": 1,
    "src/components/stablecoin-detail/module-disclosure.tsx": 1,
    "src/components/status/lazy-details.tsx": 1
  },
  "no-raw-table": {
    "src/components/chart-primitives/data-table.tsx": 1,
    "src/components/compliance/regime-hub-sections.tsx": 1,
    "src/components/table/table-element.tsx": 1
  },
  "no-math-random": {
    "src/components/feedback-modal.tsx": 1
  }
};
