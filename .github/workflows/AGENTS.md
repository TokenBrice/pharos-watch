# GitHub Actions

Read [deployment order](../../docs/deployment-process.md#ci-deploy-sequence) and [CI](../../docs/testing.md#ci-pipeline). For releases also read [core rules](../../docs/deployment-process.md#core-rules) and the affected stage.

## Pull requests

- Require independent secrets and prepare jobs. Run both Gitleaks scans with trusted base code and policy, including the merge tree. Candidate scans are additive.
- Prepare owns history, bootstrap, one frozen test plan, inline docs checks and workspace publication. Keep selection base/head separate from the tested merge. Validation and Pages depend directly on prepare. The aggregate gate accepts skipped validation only for successful inline docs-only checks and skipped Pages only when explicitly unselected. Keep mixed-PR docs required and doc-sync single-owned.
- `scripts/lib/pr-lanes.mts` owns selectors, commands, matrix timeouts and advisory budgets. Workflows own standalone timeouts. Install Firefox only for registry-selected browsers. Keep measured coverage weekly/manual.
- Offline Pages uses production public flags, clean compiler state and read-only trusted-main data replay. No browser setup, live refresh or production secrets. Fail corrupt artifacts. Explicit degraded fallback retains all gates and discloses weaker size evidence.

## Releases and monitoring

- Prepare Pages without secrets in parallel. Package, check and apply D1 before Worker deploy. Gate live refresh, build and publication on required Worker deploys. Retain allowlisted non-secret release snapshots for 14 days and preparation workspaces for one.
- Preserve unconditional acceptance probes after identity failures, Heavy identity checks, per-probe evidence and `failureKind`. Distinguish activation from operational acceptance.
- Pin third-party actions by commit and minimize permissions. Keep credentials scoped to required steps.
- Keep one red issue per nightly and weekly workflow. Include every blocking weekly leaf and exclude advisory jobs. The main-only weekly report has no dependents and labels absent inputs unavailable. Follow [workflow incidents](../../docs/runbooks/workflow-incidents.md).
