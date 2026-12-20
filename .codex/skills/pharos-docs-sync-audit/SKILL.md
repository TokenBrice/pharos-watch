---
name: pharos-docs-sync-audit
description: Audit Pharos docs and agent guidance against source. Use for doc-sync or link failures, code changes, methodology, routing, skills and corpus audits. Not for changelogs or copy polish.
---

# Pharos Docs Sync Audit

## Trigger And Exclusions

Use for source-backed docs verification/repair and agent guidance/skill routing. Not for prose polish without evidence, weekly changelog entries, or coin summaries. Code and checked runtime data are truth; existing docs are hypotheses. Semantic auditors do not repeat CI-owned mechanical checks.

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** audits docs against source, fixes factual drift and maintains routing and skills.
- **Cross-model review:** ADR and architecture memos and ownership-registry restructures.
- **Operator:** methodology meaning and public-doc copy beyond factual sync.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema. The parent integrates and owns every remote mutation.

## Classify The Operation

Select targeted failing doc check, code-change documentation update, broad semantic audit, methodology/version/timeline work, or agent/skill maintenance. Route likely source paths through `docs/doc-ownership.json`; inspect the matched source/local imports. Use `npm run agent:route -- --file <path>` (or `-- --staged`) when assessing a change contract.

## Mandatory Core

- [Route A Task](../../../docs/process/agent-start-here.md#2-route-a-task), `docs/doc-ownership.json`, and [Documentation Rules](../../../docs/README.md#documentation-rules); read only the selected family/anchors, not all background docs.
- [Source Of Truth](../../../docs/process/agent-artifacts.md#source-of-truth): `/docs/` and `README.md` are the verified corpus, not committed planning archives. Durable process guidance belongs in existing verified docs.
- Make source-backed, smallest-scope corrections; remove stale claims, not caveats around false prose. Preserve generated marker blocks; edit the owning source/generator, never literal generated values.
- If an edit falsifies or narrows a named ADR, amend that ADR in the same change per [Architectural decisions](../../../docs/process/agent-artifacts.md#architectural-decisions).
- Docs at or above 400 lines or 50 KB need a top `> **Agent navigation**` block. Use matched section/offset reads, especially for `docs/api-reference.md`.
- CI owns source-path citations, internal links, methodology/doc sync, and generated API artifacts. Hand-written API prose remains in semantic scope. Structural proof is not semantic truth.

## Branch Reads And Actions

- **Targeted check failure:** read the failing command in [Testing commands](../../../docs/testing.md#commands), [script validation index](../../../docs/scripts.md#validation-command-index), its implementation and affected owner sections. For generated failures, read [failure playbook](../../../docs/testing.md#generated-artifact-failure-playbook) and registry entries.
- **Code-change docs:** read routed owner anchors and sources for each claim: routes/pages (`src/app/**`, `src/components/**`, `src/lib/page-metadata.ts`); API (`shared/lib/api-endpoints/**`, `worker/src/routes/**`, `worker/src/api/**`); cron (`shared/lib/cron-jobs.ts`, `shared/lib/scheduled-runner-registry.ts`, `worker/src/cron/**`); stablecoins (`shared/data/stablecoins/coins/*.json`, `shared/lib/stablecoins/schema.ts`); scripts/CI (`package.json`, `scripts/**`, `.github/workflows/**`); scoring (`shared/lib/**`, methodology changelogs and route sections). Use existing feature/process owners; update architecture only for structural changes and top-level guidance only when its contract changes.
- **Methodology/version** — Apply [ADR-3](../../../docs/architecture.md#adr-3) and its [applications](../../../docs/process/architecture-appendix.md#adr-3-applications) for numeric ordering, the four targets and regeneration. A policy change can require a version even when scores stay unchanged. Correcting prose about unchanged behavior needs no bump or history entry.
- **Agent/skill maintenance** — Follow [Agent Skills](../../../docs/process/agent-artifacts.md#agent-skills). Edit canonical bodies only. After adding or removing a skill or companion, repair symlinks with `node scripts/maintenance/sync-agent-skills.mjs --write`. Verify flags and behavior against the implementation. For routing changes, compare `agent:route` on the intended path, a nearby unrelated path and a mixed batch. Check that owners, hints and mandatory reads still fit each task.
- **Broad audit/delegated review:** read the [scalable-corpus contract](references/scalable-corpus.md) for inventory, partition, verifier schema, skeptic adjudication and remediation; delegation follows the bounded no-write reviewer rules in [Harness Configuration](../../../docs/process/agent-artifacts.md#harness-configuration). Without delegation, run discovery and skeptical reopening sequentially and disclose non-independent review. Parent owns de-duplication, final edits and validation.

## Checks Owned By The Verifier

The assigned verifier runs relevant gates after writers finish; semantic reviewers return source evidence, not mechanical CI findings.

- Run `npm run check:verified-doc-links` and `npm run check:doc-sync` for docs and guidance. For skills, also run `npm run check:agent-skills`.
- For routed docs, ownership or guidance, run `npx vitest run scripts/__tests__/doc-ownership-registry.test.ts scripts/__tests__/pharos-change-contract.test.ts --maxWorkers=3 --reporter=default` to see advisory budget warnings. The [docs PR lane](../../../scripts/lib/pr-lanes.mts) runs links, doc sync and the combined router suites. Skill parity runs separately.
- Generated API: `npm run check:generated-artifacts -- --only=api-reference,openapi,postman`; generated doc blocks and views: `npm run check:generated-artifacts -- --only=doc-contracts,runbook-index,cron-doc-view,lane-freshness-matrix`. Broader generated work uses the registry-owned checks.
- Start with the failing gate. If PR readiness is requested, follow [Pre-push readiness](../../../docs/testing.md#pre-push-readiness), never a focused check/base override as readiness proof.

## Completion Evidence

Report docs changed, source files used as truth, actual verifier checks/outcomes or assigned checks, coverage/skips and independence for broad audits, unresolved questions, and intentionally omitted broader validation. Keep evidence in ignored scratch, not a new product-doc archive.
