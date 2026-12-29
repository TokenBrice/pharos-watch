# Documentation Index

Pharos documentation entry point. Code, schemas, registries and checked runtime data remain the source of truth; docs explain durable contracts, operator procedures, and public methodology.

## Start Here

- [../README.md](../README.md) - repository overview, local setup, and contribution/security pointers
- [../AGENTS.md](../AGENTS.md) - repository map, non-lintable invariants, Operator stop rule, and verification flow
- [process/harness-and-hooks.md](./process/harness-and-hooks.md) - agent skills layout, harness configuration, and local PreToolUse hooks
- [architecture.md](./architecture.md) - runtime boundaries, host model, and architectural decisions
- [frontend-runtime-and-seo.md](./frontend-runtime-and-seo.md) - frontend chrome/loading, runtime host and env rules, metadata/crawl ownership, Pages Function endpoints and static feeds
- [data-flow-map.md](./data-flow-map.md) - source-to-cron-to-API-to-page flow map
- [process/agent-artifacts.md](./process/agent-artifacts.md) - durable documentation versus temporary research

## Audiences

Pharos keeps four kinds of documentation:

| Audience | Content | Source of inventory |
| --- | --- | --- |
| Public readers and integrators | Methodology at `/docs/` and API reference at `/api/reference/` | [Methodology manifest](../shared/lib/public-doc-manifest.json) and [metadata](../shared/lib/public-docs.ts). The [API reader](../src/lib/api-reference-doc.ts) loads [api-reference.md](./api-reference.md) separately. |
| Maintainers | Engineering and route contracts in `docs/*.md` | [doc-ownership.json](./doc-ownership.json) and source entrypoints |
| Operators | Repeatable policies in `docs/process/` | The owning process file |
| Incident responders | Symptom-led procedures in `docs/runbooks/` and `docs/incident-response/` | The relevant status surface or feature doc |

Public and internal material can share a source file only when the public text remains useful without exposing operator-only detail. Prefer a public methodology contract plus a focused internal operations document when those audiences diverge.

## Engineering Entry Points

Use [AGENTS.md](../AGENTS.md) and the nearest scoped `AGENTS.md` for repository rules, and the [Audiences](#audiences) table above to locate documentation. Optional `npm run agent:route -- --file <path>` lists matching checks, declared tests, and runbooks.

Route-specific contracts use descriptive filenames such as `homepage.md`, `*-page.md`, `stablecoin-detail-page.md` (with `stablecoin-detail-*.md` companions), and `status-dashboard.md`. Find the owning route doc from Agent Start Here or with:

```bash
rg -n '/route-name/|src/app/route-name' docs
```

## Cross-Cutting Contracts

- [api-reference.md](./api-reference.md) - public integration routes, schemas, authentication, and cache policy, rendered at `/api/reference/`; [api-reference-admin.md](./api-reference-admin.md) is the internal operator-route companion and is not published through `/docs/`
- [One-shot historical backfills](./runbooks/one-shot-backfills.md#operator-contract) - operator-only CLI rebuilds, atomic-import availability consent, interrupted-run reconciliation and receipt cleanup
- [pharos-urn.md](./pharos-urn.md) - stable citation identifiers and JSON-LD integration
- [telegram-architecture.md](./telegram-architecture.md) - Telegram seam index; routes ingress/storage to Architecture, commands/dispatch/delivery to Alerts, and client/auth/state to the Mini App contract
- [pricing-pipeline.md](./pricing-pipeline.md), [supply-snapshot.md](./supply-snapshot.md), [stability-index.md](./stability-index.md), [depeg-detection.md](./depeg-detection.md), and [blacklist-tracker.md](./blacklist-tracker.md) - authoritative data-pipeline feature contracts; [data-flow-map.md](./data-flow-map.md) remains the routing diagram
- [design-language.md](./design-language.md#context) - design context and reusable UI rules; [design-tokens.md](./design-tokens.md) owns implementation tokens
- [live-reserves.md](./live-reserves.md#registry-defined-adapter-classes) and [yield-intelligence.md](./yield-intelligence.md#engineering-contract) - reserve evidence admission and yield publication contracts
- [testing.md](./testing.md) - testing and linting hub (with companions [testing-ci-pipeline.md](./testing-ci-pipeline.md), [testing-harnesses.md](./testing-harnesses.md), and [testing-guards-and-lint.md](./testing-guards-and-lint.md))

## Stale Output Diagnosis

Start with the producing job and the affected publication, not a successful deploy or a healthy-looking latest attempt. Choose the symptom owner from the complete [Runbook Index](#runbook-index). For reserve snapshot versus latest-attempt semantics, use the [Live Reserve API Contract](./live-reserves.md#api-contract).

Follow [Monitoring Without Model Polling](./deployment-process.md#monitoring-without-model-polling) for `ops:watch-worker-cron` / `ops:night-watch-worker`: capture the affected generation, job, activation and observation window. A single snapshot or watcher exit zero does not certify the next execution or publication health. Remote D1 inspection uses read-only `SELECT` with `--command`, never `--file`; see [Remote D1 Inspection](./worker-infrastructure.md#remote-d1-inspection) for the import-lock hazard.

## Runbook Index

<!-- GENERATED-START: runbook-index -->
<!-- Generated by scripts/maintenance/generate-runbook-index.ts from docs/doc-ownership.json. Do not edit by hand. -->

Complete coverage of `docs/runbooks/` and `docs/incident-response/`. Labels and applicability are curated in existing ownership references, not inferred from filenames. **Symptom** pages diagnose an observed failure; **procedure** pages guide an operator task; **reference** pages provide queries or configuration. Follow each page's prerequisites, authority and stop conditions before acting.

| Applicability | Runbook |
| --- | --- |
| symptom | [Blacklist gap checks](./runbooks/blacklist-sync.md#first-checks) |
| symptom | [Blocked digest edition](./runbooks/blocked-digest-edition.md) |
| symptom | [Scheduled delivery stall](./runbooks/cron-delivery-stall.md) |
| symptom | [Cron slot abandonment](./runbooks/cron-slot-abandonment.md#first-checks) |
| symptom | [D1 connectivity, capacity and telemetry pressure](./runbooks/db-connectivity.md) |
| symptom | [Mint/burn integrity diagnosis](./runbooks/mint-burn-integrity.md) |
| symptom | [Stablecoin cache or publication failure](./runbooks/stablecoins-cache.md) |
| symptom | [Telegram delivery, backlog, presets and broadcasts](./runbooks/telegram-delivery.md) |
| symptom | [Telegram digest outbox recovery](./runbooks/telegram-digest-outbox.md) |
| symptom | [Telegram Mini App auth and BotFather operations](./runbooks/telegram-mini-app-operations.md) |
| symptom | [Telegram webhook ingress, retries, secrets and admin gate](./runbooks/telegram-webhook.md) |
| symptom | [Workflow failure triage](./runbooks/workflow-incidents.md) |
| symptom | [Yield benchmark fallback or stale state](./runbooks/yield-benchmark-fallback-stale.md) |
| symptom | [Yield rankings stale or missing](./runbooks/yield-rankings-stale-or-missing.md) |
| symptom | [Yield supplemental snapshot failure](./runbooks/yield-supplemental-snapshot.md) |
| procedure | [Safe Browsing flag response](./incident-response/safe-browsing-flag.md) |
| procedure | [Dated-source scheduled renewal boundaries](./runbooks/dated-source-age-caps.md#scheduled-boundaries) |
| procedure | [Reviewed depeg artifact removal](./runbooks/depeg-artifact-removal.md) |
| procedure | [Depeg lifecycle review](./runbooks/depeg-lifecycle-review.md) |
| procedure | [Dependency coverage audit commands](./runbooks/dependency-network.md#scope-and-commands) |
| procedure | [Lease and circuit-breaker recovery](./runbooks/lease-and-breaker-recovery.md) |
| procedure | [One-shot historical backfill contract](./runbooks/one-shot-backfills.md#operator-contract) |
| procedure | [Partner API key issuance](./runbooks/partner-key-issuance.md) |
| procedure | [Scoped review renewal](./runbooks/review-renewal.md) |
| procedure | [Yield history cleanup and writer pause](./runbooks/yield-history-cleanup-writer-pause.md) |
| reference | [Yield health and deterministic all-fail cooldown diagnostics](./runbooks/yield-health.md) |

<!-- GENERATED-END: runbook-index -->

Repeatable operating policies live under `docs/process/`; use `rg` across `docs/process/` or check [Harness and Hooks](./process/harness-and-hooks.md) for skills and hooks.

## Methodology History

Versioned methodology history is authored once under `shared/data/methodology-changelogs/`. Lane metadata lives in `shared/lib/methodology-versions/metadata.mts`, and the generated registry in `shared/lib/methodology-versions/registry.generated.ts` powers public changelog routes and Markdown exports. ADR-3 in [architecture.md](./architecture.md#adr-3) owns the list of what a methodology change must update, including `npm run methodology:sync`.

Historical Markdown timeline files are intentionally not maintained.

## Documentation Rules

- **R1 — Keep contracts timeless.** Put dated history in changelogs, immutable git pins or sidecars.
- **R2 — State semantics, not copies.** Generated blocks are the only sanctioned copies of source-owned values.
- **R3 — Give each contract one authority.** Keep one owning document per runtime or pipeline contract and link instead of duplicating.
- **R4 — Keep public docs self-contained.** Link only to public-manifest sources or absolute URLs.
- **R5 — State status and acceptance once.** Link every other mention to that authority.
- `check:verified-doc-links` checks new version headings and “Since” notes outside changelogs and appendices (R1), new internal links and paths in raw public docs (R4), local links/anchors, and inline path citations. Use `--audit-public` to list all R4 findings.
- Explain durable behavior and non-obvious invariants. Skip obvious component trees and implementation order. Link to or generate volatile inventories.
- At 50 KiB or 400 lines, add a top `Agent navigation` block with live headings for section reads. Public HTML hides it and Markdown keeps it. Keep [API reference](./api-reference.md) near 1,500 lines.
- Keep temporary audits, calibration captures, screenshots, and handoffs under ignored `/agents/` paths.
- Put repeatable operating policy in `docs/process/` and incident remediation in `docs/runbooks/`.
- Label each incident page in [doc-ownership.json](./doc-ownership.json) (`runbooks`) with applicability (`symptom`, `procedure` or `reference`). Run `node --import tsx scripts/maintenance/generate-runbook-index.ts` to regenerate the index above.
- Add a new document only when no existing owner can hold the durable material cleanly.

## Validation

Use the checks relevant to the change:

```bash
npm run check:verified-doc-links
npm run check:doc-sync
```

Generated API and public artifacts have their own checks in `package.json` and `scripts/lib/automation-registry.mjs`.
