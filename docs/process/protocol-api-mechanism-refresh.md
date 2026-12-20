# Protocol API Mechanism Refresh

The protocol API producer captures first-party mechanism evidence for `usde-ethena` and `usdf-falcon`. Hosted refresh has retired, including manual dispatch. The [manual CLI](#manual-use) remains available. Capture has no authority to update Safety Score overlays, fact sets, evaluation identities or scores. Economic facts require human review.

## Artifact Contract

The producer writes append-only Artifact V2 files under `shared/data/safety-score-v9/mechanism-measurements/<assetId>/`. Each artifact preserves the exact response bytes, selected response headers, source observation times, strict normalized payloads, metric derivations, and blockers.

The one frozen USDe V1 artifact predates the raw-byte contract and remains immutable. Strict replay verifies its original normalized bytes against the exact SHA-256 and designated path, while explicitly reporting raw-source replay unavailable. A matching Git summary is metadata recognition only, not proof that original bytes were read or preserved. Every subsequent Artifact V2 file in the two target directories must pass raw-byte replay. Other mechanism evidence in the broader root belongs to its producer. No new V1 captures are admitted; the legacy exception has no score authority.

Observation hashes bind the source ID, URL, observation time, and raw-body hash. Selected response headers are preserved as first-capture transport metadata but do not enter the observation hash. The artifact `snapshotId` binds the ordered observation hashes to the schema, family, and asset. Capture time is excluded from that identity, so retrying an unchanged snapshot is an idempotent no-op. A conflicting snapshot or an attempt to replace existing evidence fails closed.

Numeric source values and derived ratios use canonical decimal strings and fixed-point arithmetic. Metrics distinguish `measured`, `documented-only`, `unavailable`, and `not-applicable`; qualitative claims never become quantitative ratios. Offline replay starts from the recorded raw bytes, verifies their hashes, reparses the source schemas, recomputes every derivation and identity, and requires byte-identical canonical output. Latest selection compares the full target-ordered vector of source observation times; two different snapshots with the same vector are ambiguous and fail closed.

Exact-body resolution, archive credentials, V2/V1 availability reporting and preservation claims follow [Replay and expiry](./safety-score-v9-readiness.md#replay-and-expiry); do not treat a recognized summary or unavailable body as a passed replay.

Live capture consumes each response body once, then requires a successful HTTP response, a JSON media type, and an object- or array-shaped body before schema parsing. Every response emits bounded transport provenance: source ID, query-free configured and final URLs, status, redirect state, normalized media type, byte length, body SHA-256, a coarse body class, and selected length-bounded edge headers. Response bytes, decoded text, query strings, cookies, authorization material, and arbitrary headers are never logged. Edge diagnostics remain capture logs only and do not enter Artifact V2 transport headers or evidence identity.

Transport diagnostics also carry a machine-readable `reason`: `http-error` for unsuccessful HTTP status, `non-json-media-type` for missing or non-JSON media type, `unexpected-body-class` for a body that is neither object- nor array-shaped, or `null` when the transport gate accepts the response. HTTP status takes precedence over media type, which takes precedence over body shape. A redirect to restricted HTML remains a failed capture even when the final status is 200; schema and freshness validation still run only after transport acceptance.

## Target Semantics

### Ethena USDe

USDe combines Ethena's collateralization-status and proof-of-reserves observations. Collateralization observations may be at most 12 hours old, PoR observations at most 10 days old, and timestamps may not be more than 5 minutes in the future. The collateralization timestamp accepts ISO UTC (`YYYY-MM-DDTHH:mm:ss[.fraction]Z`) and the legacy `YYYY-MM-DD HH:mm:ss[.fraction] UTC` form needed to replay retained captures. Both normalize by truncating sub-millisecond precision, reject invalid calendar dates, and retain the same freshness limits.

The producer measures collateralization, reserve excess, and the dedicated Reserve Fund share. Delta-neutral and overcollateralized statements remain dated qualitative claims. Quantitative hedge coverage, exchange-margin headroom, funding-basis stress, and executable unwind capacity remain unavailable. Direct score adoption stays blocked; measured collateral/fund facts can inform confirmatory or adverse human curation, never substitute excess collateral for exchange margin or custody allocation for hedge notional.

#### Restricted-access source investigation

The configured collateralization endpoint can redirect to `https://ethena.fi/restricted`, including an HTTP 200 HTML response. A restricted page is not mechanism evidence. Permitted-region JSON access does not establish scheduled-runner access; timestamp-format support does not clear this boundary.

No equivalent supported replacement retrieval contract is established. The documented [public API](https://docs.ethena.fi/api-documentation/overview) is whitelisted mint/redeem infrastructure, not a public reserves interface. [Dashboard documentation](https://docs.ethena.fi/backing-custody-and-security/real-time-dashboards) warns that Copper/Ceffu deposit addresses do not represent full backing. Partial balances, token supply or qualitative PoR descriptions cannot substitute for total backing and the separate Reserve Fund.

Keep source configuration and fail-closed validation until an official access/retrieval contract covers the required fields. Never invent a URL, bypass restrictions, infer complete backing from partial balances or add blind retries.

### Falcon USDf

USDf uses `https://api.falcon.finance/api/v1/transparency`, with a maximum source age of 36 hours and the common 5-minute future tolerance. Asset-allocation cells may arrive as quoted decimals or exact JSON number tokens; both forms normalize to nonnegative canonical decimal strings without `Number` coercion. The asset rows must reconcile to top-level TVL within `max($0.01, TVL * 1e-9)` using exact decimal arithmetic.

The separately published `reserves` total has unresolved scope, is never admitted as backing, and is reported only as the `publishedReservesToAssetRows` and `publishedReservesToSupply` reconciliations for scope diagnosis. The insurance fund is measured separately as dedicated loss absorption and is not added to collateral TVL. An empty `venues` object means venue evidence was not published; it does not establish zero exposure. Hedge coverage, exchange-margin headroom, funding stress, and executable unwind capacity remain unavailable, so direct score adoption is blocked.

## Automation

There is no scheduled or dispatch workflow. Ethena requires permitted-region access. For Falcon, resolve any closed-unmerged branch history (including PR #1464) with the owner before restarting work.

Use trusted current `main` for verification. The [branch verifier](../../scripts/ci/verify-mechanism-refresh-diff.ts) checks the target branch and PR history. Branch validation or preparation may remove a previously merged automation branch after verifying ownership, which requires authenticated branch-write and PR-read access. Stop on ambiguous history. Preserve existing snapshots and verify only append-only target changes. Never expose archive credentials to unreviewed branch code.

## Manual Use

Live capture requires an explicit allowlisted target. Collect Ethena only from a provider-permitted region.

```bash
npx tsx scripts/maintenance/measure-protocol-api-mechanism-metrics.ts --asset usde-ethena
npx tsx scripts/maintenance/measure-protocol-api-mechanism-metrics.ts --asset usdf-falcon
```

Replay one artifact or validate all committed and newly captured artifacts:

```bash
npx tsx scripts/maintenance/measure-protocol-api-mechanism-metrics.ts --replay <artifact.json>
npx tsx scripts/maintenance/measure-protocol-api-mechanism-metrics.ts --replay-all
```

Live options, explicit replay paths, and `--replay-all` are mutually exclusive. Unknown or duplicate targets fail before network or filesystem work.

### Accepting a manual Ethena refresh

Use this procedure for Ethena. For Falcon, select `usdf-falcon` throughout.

1. Start from trusted current `main` and inspect the target refresh branch/history with `GITHUB_REPOSITORY=TokenBrice/pharos-watch node --import tsx scripts/ci/verify-mechanism-refresh-diff.ts --asset usde-ethena --stage validate-branch`. Resolve any ownership refusal explicitly; never overwrite unowned history.
2. From a permitted region, run `npx tsx scripts/maintenance/measure-protocol-api-mechanism-metrics.ts --asset usde-ethena`. The default output directory is the reviewed evidence root; `--out-dir <path>` is available for an exploratory capture but does not include that directory in `--replay-all`. Both configured endpoints must pass transport, schema, freshness, and deterministic derivation checks without bypassing provider restrictions.
3. Run `npx vitest run scripts/__tests__/measure-protocol-api-mechanism-metrics.test.ts`, replay the exact new artifact with `--replay <artifact.json>`, and run `--replay-all` against the evidence root. Supply the documented archive credentials when original bytes require signed R2 reads. Unavailable or corrupt evidence blocks acceptance.
4. Review the local diff for new target `*-protocol-api.json` artifacts only; existing artifacts, summaries, overlays, and score identities must remain unchanged. An identical source snapshot is a no-op, not a reason to rewrite retained evidence.
5. Use the branch ownership and append-only PR process under [Automation](#automation). On the prepared refresh branch, commit only accepted new target artifacts and run `node --import tsx scripts/ci/verify-mechanism-refresh-diff.ts --asset usde-ethena --stage verify-diff` against `origin/main` before submission. Open or update a normally checked, human-reviewed, non-auto-merge PR that records snapshot identity, measured/unavailable metrics, adoption blockers, and expected effect. Normal pre-push readiness still applies; passing producer checks grants no direct score authority.
