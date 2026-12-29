# Curated Failure Scenarios

The dossier's **How does X break?** section, together with the `/learn/scenarios/` hub and matching holding links on `/portfolio/`, presents a curated, hypothetical failure chain, not a simulator, a prediction, an observed compromise, or a Safety Score input. Its editorial source is `data/failure-scenarios.json`, keyed by tracked catalog ID. Structural schemas and their inferred public types live in `shared/types/failure-scenarios.ts`, without a runtime catalog dependency. `shared/lib/failure-scenarios.ts` strengthens them with tracked-ID and EVM-address admission, cross-record reference checks, content identity, and publication selection. `src/lib/failure-scenario-index.ts` selects approved records (`allowDrafts: false`) in canonical catalog order for `/learn/scenarios/` and `/portfolio/`. Structural parsing alone never authorizes publication.

The lifecycle is **draft → verify → one-time maintainer approval → monthly re-verification**. Approval binds the exact content; the monthly `scenario-verification` skill reports changes to the recorded facts for a maintainer decision, rather than renewing approval automatically.

## Draft and verification

1. Author or revise a record with `review.status: "draft"`. Agents may research and edit drafts, but **must never write approval stamps or run the approval command**. Tentative approval in a note does not publish anything.
2. Verify every relevant permission path, source, deployment, and falsifier. Give each falsifier a stable, unique `id` within its record so later checks can compare the same condition, and an `effect`: `invalidates` for a condition that, once true, breaks the failure path (a guard appears, a timelock is added, the authority moves behind a vote), or `re-pin` for drift in a recorded fact that leaves the path standing but outdates the record (a signer rotates, a code hash or pointer changes, a watched document is revised). Write an `invalidates` condition as the specific change that would stop the path, never as "anything differs from the pin"; a fact that ordinary operations move, such as a sitting governance hat or a balance, belongs in a figure, not a falsifier. Pin chain, block, and observation date; distinguish on-chain state, documented behavior, inference, and unverified claims. Keep the hypothetical premise explicit and retain qualifications where permissions or downstream consequences remain unresolved.
3. Run `npm run check:failure-scenarios` and the focused behavior tests (`npx vitest run shared/lib/__tests__/failure-scenarios.test.ts`). The check accepts drafts but rejects malformed records, unknown tracked IDs, key/ID mismatches, duplicate stage/source/falsifier IDs, dangling source references, and missing or reversed window boundaries. Nested objects reject unknown fields. Observation dates accept valid ISO calendar dates or offset-aware ISO timestamps; `reviewedAt` requires an offset-aware ISO timestamp. Contract targets require 20-byte hex EVM addresses, and sources require HTTP(S) URLs.
4. Ask the maintainer to review the **exact content**, including evidence limits and falsifiers. A draft is only previewable in development with the unmistakable **Draft — not approved** marker. Production static export never ships drafts.

Alternative entry routes use the optional `branchPoint`: at least two uniquely identified branches, each with at least one stage, inserted after a non-final trunk stage named by `afterStageId`. Branch stages rejoin at the following trunk stage; they are alternatives, not actions executed one after another. Stage IDs must be unique across the trunk and every branch. Required `keyFigures` carry value, label, evidence status, and source IDs; their references and all branch-stage references resolve against the scenario's sources.

The dossier footer marks the premise as hypothetical and defers evidence strength to each claim's authored label. On-chain observations never upgrade unrelated documented, inferred, or unverified mechanics, including off-chain reserve access and redemption gates.

Window endpoints may name trunk or branch stages. For deterministic ordering validation, the flattened order is the trunk prefix through `afterStageId`, then every branch's stages in authored branch order, then the remaining trunk. This ordering is a reference-validation convention, not an assertion that alternative branches happen sequentially. Missing endpoints and windows running backward in that order are rejected.

A `re-pin` falsifier can never carry `status: "met"`: the schema rejects it. A fired re-pin trigger is resolved by revising and re-approving the record, and does not withhold publication in the meantime.

## One-time maintainer approval

Render a plain-language domain approval brief and canonical `contentSha256` fingerprint for the operator:

```bash
npm run scenarios:approve -- --render-brief --coin crvusd-curve
```

After explicit operator signoff quoting that fingerprint, record the content-bound approval (or run interactively in a TTY):

```bash
npm run scenarios:approve -- --record-approval --coin crvusd-curve --approved-by "<maintainer>" --content-sha256 "<sha256>" --approval-url "<github-permalink>"
```

`scripts/maintenance/approve-failure-scenario.ts` validates the entire source file, refuses any scenario with a `met` falsifier, validates any `--approval-url` as a GitHub issue, PR, or comment permalink, and aborts if the canonical SHA-256 digest changed between review and recording. Agents never self-approve without explicit operator authorization bound to that exact `contentSha256`. Document baseline refreshes via `npm run verify:failure-scenarios -- --coin <id> --refresh-documents --source-id <ids> --expect-fingerprint <id=sha256>` are scoped exclusively to reviewed source IDs and verified fingerprints.

The script replaces the selected record's `review` with `status: "approved"`, `reviewedBy`, `reviewedAt`, `contentSha256`, and optional `approvalUrl`. This is a one-time approval of that exact content. The dossier footer prints it as `Content approved <date>`, separate from the evidence pin's date, chain and block. Approval remains valid while its content is unchanged, its reviewed date is not in the future, and none of its falsifiers is met. Any content edit requires fresh verification, exact-content review, and maintainer re-approval; approval is never written or renewed by an agent.

## Content binding and fail-closed publication

The digest is SHA-256 of UTF-8 canonical JSON for the complete record **minus `review`**. Object keys are sorted recursively; array order remains meaningful. The implementation reuses `shared/lib/stable-json.ts` and `shared/lib/sha256.ts`, which are synchronous and runtime-neutral: no Node-only crypto import, WebCrypto availability, asynchronous server API, or new hash dependency is required.

`selectFailureScenario` returns a record only after validating its schema and key/ID consistency. Production publication additionally requires all of the following:

- approved status and a content-matching hash;
- a `reviewedAt` that is not in the future;
- no falsifier with `status: "met"`.

Malformed, edited, future-dated, or falsified approvals return no scenario, no dossier navigation pill, and no `/learn/scenarios/` or `/portfolio/` entry. Preview permission does not rescue an invalid approved record, and `/learn/scenarios/` and `/portfolio/` never include drafts even in development. A met falsifier also suppresses a draft preview. Unverified falsifiers remain visibly qualified evidence gaps; they are not silently treated as verified negative findings.

`npm run check:failure-scenarios` uses the same publication conditions for every approved record and exits nonzero on any violation. Its focused registration in `docs/doc-ownership.json` selects this gate and the behavior tests for scenario data/logic changes without adding unrelated release gates; the PR static-check plan (`selectPrBaselineChecks`) also runs it in CI when `data/failure-scenarios.json`, `shared/lib/failure-scenarios.ts` or `shared/types/failure-scenarios.ts` changes.

## Monthly re-verification and falsifier suspension

Run the `scenario-verification` skill monthly to re-read the facts behind each note and report drift against its recorded falsifier conditions. Preserve falsifier IDs across checks. The report should distinguish a changed path-breaking condition, a due re-pin, a met condition, an unchanged condition, and an unverified read, with the chain, block, observation date, and evidence needed for the maintainer to assess the finding. A failed or unavailable read is not evidence that a condition remains unmet.

The verifier selects checks and required chains from `scripts/lib/failure-scenario-checks/index.ts`; `SUPPORTED_CHAINS` in `scripts/maintenance/verify-failure-scenarios.ts` lists the chains it can pin (Ethereum, BNB Chain, Polygon, Arbitrum), and an unregistered chain fails closed. Only a changed `invalidates` falsifier or an unchecked falsifier fails the run; a changed `re-pin` trigger is reported as due without failing it. Coin checks and verifier helper/type consumers import `failure-scenario-checks/context.ts` directly; that module has no runtime imports or dependency on the registry or coin modules. DAI, USDS and sUSDS also import `sky-helpers.ts` for shared governance and collateral checks. The context memo is per coin per pinned run (including rejected reads), and document watches remain advisory human-review evidence.

Cap's on-chain checks require complete 32-byte Safe storage words: missing, empty, malformed or short reads are unavailable, while an explicitly read zero word remains an observation; Safe owner, guard and module drift is a configuration re-pin. The Yearn checks read the CapToken USDC fractional-reserve pointer and authenticate the complete reviewed EIP-1167 minimal-proxy runtime and target (a valid but different runtime is changed; absent or malformed bytecode is unavailable). Role bit 512 (WITHDRAW_LIMIT_MANAGER) and bits 1, 64 and 128 (strategy and debt management) are separate path conditions. The lending re-pin watches the Delegation, EigenAgentManager, Lender and cUSD vault implementation pointers. Operator lending reports the rounded USDC principal share of Ethereum cUSD supply as a figure, with USDC scaled from six to eighteen decimals. These advisory outcomes request maintainer review; they never edit scenario content, evidence pins, approval stamps or hashes.

The routine reports findings; it does not approve notes or silently edit the approved content. The maintainer decides whether to keep an unchanged note, revise and re-approve it, or retire it. Any content change, including a source, evidence pin, ordering, or falsifier status change, invalidates the existing hash. Return edited content to draft, verify it, and obtain maintainer re-approval; never manually patch the digest. Even an updated evidence pin requires re-approval because it is part of the content.

When a `re-pin` trigger fires, the path still stands: keep the record published, then revise the drifted facts, re-pin, verify and obtain maintainer re-approval at the next review. Before releasing the revision, confirm the change did not also satisfy an `invalidates` condition.

When an `invalidates` falsifier becomes met, record that finding immediately and withdraw the record to draft or retire it. Publication selection suppresses it even if an otherwise matching approval stamp exists; the CI gate fails until the approved record is withdrawn to draft or revised and re-approved by the maintainer.

Because the site is a static export, selection runs at build time, not on every page view. A local data flip does not change an already deployed export: a withheld record only drops from the dossier, `/learn/scenarios/`, and `/portfolio/` at the next rebuild and redeploy. Rebuild and redeploy promptly to remove the record after a finding. Deployment remains a separate maintainer-owned workflow.
