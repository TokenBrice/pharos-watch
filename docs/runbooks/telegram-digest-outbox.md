# Telegram Digest Outbox Recovery

Use this runbook when the `telegram-digest-outbox-drain` budget-only status surface is degraded or an edition remains in `execution_unknown` / `failed_permanent`.

## Contract

`telegram_digest_outbox` stores the target channel, exact rendered chunk array,
success actions, accepted-chunk cursor, optional map caption/appendix boundary,
and the digest's authored Safety Score context before the first Bot API request.
A digest with safety content delivers while its V9 publication remains active:
routine hourly `:22` V9 refreshes sharing the same schema, methodology, policy,
and evaluation build remain deliverable within the 24-hour retry budget when
every mentioned coin retains its authored grade; V9 holds, rollbacks,
methodology/policy/schema/build drift, or a grade change on a mentioned coin
block delivery immediately. A digest authored with an explicitly unavailable
safety section may still deliver its unrelated content only when deterministic
copy checks on the model-owned text (excluding deployment appendices) find no
Safety Score, report-card, grade/rating, V9-pillar, or binding-cap claim.

Payload composition is owned by [Digest Telegram delivery](../digest-pipeline.md#telegram). Accepted photos and text chunks from an existing edition are never re-rendered or resent.

| State | Meaning | Automatic action |
|---|---|---|
| `pending` | The next photo or text effect is known not to have been accepted yet | Retried by the `*/5` digest-trigger slot after `next_attempt_at` |
| `sending` | An owner and generation hold the delivery claim. The claim alone proves neither a send attempt nor Telegram acceptance | Never taken over while its claim is live |
| `sent` | Any photo, every text chunk, and the post-send appendix actions committed | None; rows are retained for 90 days |
| `execution_unknown` | Telegram may have accepted a photo or text chunk, or acceptance could not be durably recorded | None; exact-effect operator proof is required |
| `failed_permanent` | Telegram permanently rejected the effect, retry/edition-age budget ran out, or payload/target/Safety Score identity validation failed | None; correct the cause or generate a current edition |

An expired `sending` claim becomes `execution_unknown` unless all text chunks
and media are already recorded sent (finalization-only stalls return to
`pending`). Fenced D1 transitions (`claimEdition`, `transitionClaimedDigestEdition`,
`advanceAcceptedChunk`, `advanceAcceptedMedia`, `finalizeSentEdition`) confirm
zero-row replay acknowledgements via post-write readback so D1 commit-then-timeout
retries do not freeze editions in `execution_unknown`. Pre-send abort checks run
and release the claim cleanly before crossing the transport boundary so an abort
never strands an unsent edition.

A status-less send failure is `execution_unknown` unless the transport positively proves it never left the Worker (`SendToChatResult.definitelyUnsent`: the caller had already aborted, the request could not be built, or downloading the dated map PNG failed before opening the Telegram `sendPhoto` request). Only that pre-connect case follows the ordinary retryable path back to `pending`.

Stored payload validation runs before a claim opens: an unreadable payload chunk, success-action or safety-context payload becomes `failed_permanent` with an `invalid_stored_payload:` class and never enters `sending` or `execution_unknown`.

Finalization commits the stored appendix cache writes and terminal `sent`
transition in one atomic D1 batch. The outbox is the sole Telegram authority;
historical weekly `digest_meta` delivery fields are inert and never synchronized.
Every write requires the same edition key, `sending` state, delivery owner and
generation, media state `none` or `sent`, and text cursor at the exact stored
chunk count. Success actions cannot alter this eligibility predicate; the
terminal transition is last. A stale or incomplete claim changes no appendix
or edition state. SQL failure rolls back every batch write;
post-send persistence failure retains the existing `execution_unknown` policy.
A later diagnostic changes-count exception is not a rollback mechanism.
Replaying a sent edition neither reapplies its actions nor refreshes their
timestamps, even when a newer edition is pending.

## Inspect

Check `/api/status` and locate `budgetOnlySurfaces[]` where `job == "telegram-digest-outbox-drain"`. `retainedExecutionUnknown` and `retainedFailedPermanent` count terminal rows whose `updated_at` falls within the 7-day operator-review window; they represent operator backlog, degrade that surface, and do not repeatedly trip the shared Telegram provider circuit when no send was attempted. The `retainedExecutionUnknownTotal` and `retainedFailedPermanentTotal` metadata fields report the all-time retained counts, so forensic rows older than the review window stay visible without degrading the surface.

List unresolved editions:

```bash
cd worker
npx --no-install wrangler d1 execute stablecoin-db --remote --command \
  "SELECT edition_key, digest_kind, target_chat_id, state, media_state, map_image_url, map_date, next_chunk_index, json_array_length(payload_chunks_json) AS chunk_count, delivery_generation, delivery_owner, updated_at, json_extract(safety_context_json, '\$.status') AS safety_status, json_extract(safety_context_json, '\$.identity.publicationGenerationId') AS safety_generation, attempts, last_error_class, last_status_code FROM telegram_digest_outbox WHERE state IN ('sending','execution_unknown','failed_permanent') ORDER BY updated_at DESC;"
```

Inspect and capture the exact uncertain effect and reconciliation fence without editing it:

```bash
npx --no-install wrangler d1 execute stablecoin-db --remote --command \
  "SELECT edition_key, target_chat_id, state, media_state, map_image_url, map_date, next_chunk_index, delivery_generation, delivery_owner, updated_at, payload_chunks_json, success_actions_json, safety_context_json, json_extract(payload_chunks_json, '\$[' || next_chunk_index || ']') AS next_text_chunk FROM telegram_digest_outbox WHERE edition_key = 'daily:YYYY-MM-DD';"
```

`next_chunk_index` is a **text-only** cursor. Delivery is **headline-first**: text chunks send first (`next_chunk_index` from `0` to `chunk_count - 1`), and when `media_state = 'pending'` the Safety Score map photo at `map_image_url` (downloaded by the Worker and uploaded as multipart bytes to `sendPhoto` with `disable_notification: true` and the stored map census caption, falling back to `<b>Safety Score map · {map_date}</b>`) sends silently after the final text chunk. When `next_chunk_index < chunk_count`, the candidate uncertain effect is the text chunk at `next_chunk_index`; when `next_chunk_index = chunk_count` and `media_state = 'pending'`, all text chunks are accepted and the candidate uncertain effect is the follow-up photo. Establish which request actually crossed the send boundary using the captured attempt and exact target/payload evidence; the cursor alone is not proof that a request was attempted.

## Reconcile Ambiguity

Create a D1 Time Travel bookmark and retain the inspected row, operator identity, incident reason, and exact-effect proof before any manual state change. The SQL below is a parameterized reconciliation recipe, not an installed operator endpoint or CLI. Execute only through a separately reviewed, authorized binding of the captured values; never substitute guessed state or use a broad reset.

Resolve the text and follow-up photo cases independently:

| Proven uncertain effect | Proven outcome | Required current media/cursor | Mutation and next poll |
|---|---|---|---|
| Exact text chunk at the captured index in the exact target | Accepted | `media_state` unchanged (`none` or `pending`), cursor inside array | Advance exactly one text chunk; preserve media. Next poll sends remaining text or the follow-up photo. |
| Same text chunk | Not accepted | `media_state` unchanged (`none` or `pending`), cursor inside array | Preserve cursor and media. Next poll retries that text chunk. |
| Silent follow-up photo identified by exact target, URL, map date/caption and attempt | Accepted | `pending`, cursor at `chunk_count` | Mark media `sent`; keep cursor at `chunk_count`. Next poll finalizes without resending text or photo. |
| Same photo | Not accepted | `pending`, cursor at `chunk_count` | Keep media `pending` and cursor at `chunk_count`. Next poll retries the silent photo without resending accepted text. |

Positive evidence must establish acceptance or non-acceptance of **that effect**. A missing follow-up photo does not prove an earlier text chunk was not accepted; a timeout, incomplete channel inspection, or absence of a durable checkpoint does not prove non-acceptance. If the effect or outcome remains uncertain, leave the row unchanged. A cursor at array length has no text effect to reconcile; do not advance it. Resolve finalization-only ambiguity separately.

Bind `:effect` to `text` or `photo` and `:outcome` to `accepted` or `not_accepted` only after that proof. Every `:expected_*` parameter is the corresponding value from the captured row (including exact serialized JSON and nulls); `:now` is the reconciliation Unix timestamp:

```sql
UPDATE telegram_digest_outbox
   SET state = 'pending',
       media_state = CASE
         WHEN :effect = 'photo' AND :outcome = 'accepted' THEN 'sent'
         ELSE media_state END,
       next_chunk_index = next_chunk_index + CASE
         WHEN :effect = 'text' AND :outcome = 'accepted' THEN 1
         ELSE 0 END,
       next_attempt_at = :now,
       delivery_owner = NULL,
       delivery_claim_expires_at = NULL,
       last_error_class = 'operator-confirmed-' || :effect || '-' || :outcome,
       updated_at = :now
 WHERE edition_key = :expected_edition_key
   AND state = 'execution_unknown'
   AND delivery_generation = :expected_delivery_generation
   AND delivery_owner IS :expected_delivery_owner
   AND updated_at = :expected_updated_at
   AND media_state = :expected_media_state
   AND next_chunk_index = :expected_next_chunk_index
   AND target_chat_id = :expected_target_chat_id
   AND map_image_url IS :expected_map_image_url
   AND map_date IS :expected_map_date
   AND payload_chunks_json = :expected_payload_chunks_json
   AND success_actions_json = :expected_success_actions_json
   AND safety_context_json = :expected_safety_context_json
   AND :outcome IN ('accepted', 'not_accepted')
   AND (
     (:effect = 'text'
       AND next_chunk_index >= 0
       AND next_chunk_index < json_array_length(payload_chunks_json))
     OR
     (:effect = 'photo' AND media_state = 'pending'
       AND next_chunk_index = json_array_length(payload_chunks_json)
       AND map_image_url IS NOT NULL AND map_date IS NOT NULL)
   );
```

Require exactly one changed row and authoritative post-write readback matching the selected matrix row; retain both in the incident record. Zero changes means stale state or an invalid effect/outcome, not success: stop and re-inspect/re-prove rather than weakening the fence. Do not execute both outcomes. Repeating a reconciliation with the old capture is a no-op.

After the final accepted text chunk, the next poll makes no Bot API call and commits the stored appendix actions with `sent`, subject to the normal publication-identity and delivery controls. Never set `sent` manually to bypass those actions.

## Reconcile Permanent Failure

Use `last_status_code` and `last_error_class` to classify the failure.
Daily Digest and Weekly Recap retry budgets are evaluated when a claimed edition would return to `pending` after a retryable transport failure or an unavailable Safety Score identity check or check exception. The first 12 claimed retryable attempts may return to `pending`; the 13th retryable result becomes `failed_permanent` with `retry_budget_exhausted:*`. A retryable result at least 24 hours after `digest_generated_at` becomes `failed_permanent` with `edition_age_exceeded:*`. These are not permanent Telegram rejections. Ambiguous attempted transports remain `execution_unknown` and are never made replayable by the budget. Confirmed permanent rejection does not advance the affected photo/text cursor. There is no supported operator reset for a `failed_permanent` edition.
After an external/configuration cause such as channel permissions has been
corrected, use a new reviewed edition key unless
a reviewed recovery script is first added. Such a script must require the exact
edition key, `state = 'failed_permanent'`, the captured delivery generation and
update timestamp, an allowed external-error class, unchanged payload and Safety
identity, a pre-write bookmark, a durable operator-audit row, and post-write
readback. It must return the row to `pending` without changing the chunk cursor.
An immutable payload or HTML defect always requires a new reviewed edition key;
keep the failed row as forensic evidence.

`last_error_class` beginning with `stale_safety_identity:` means the authored
Safety Score identity no longer matches the active publication, or the row
predates identity binding. Do not reset that edition as current. Preserve it
for audit and generate a newly reviewed edition against the active source.

`last_error_class` beginning with `unbound_safety_copy:` means persisted copy
contains a Safety Score or grade claim but the edition has no identified
publication. Treat it like a stale identity: preserve the row and generate a
reviewed, identity-bound edition instead of resetting it.

Terminal rows preserved for audit stop degrading the `telegram-digest-outbox-drain`
surface once their `updated_at` is older than the 7-day operator-review window
(`TELEGRAM_DIGEST_OUTBOX_TERMINAL_REVIEW_SEC` in
`worker/src/telegram/outbox/digest-outbox.ts`); they remain in the table and in the
drain summary's `retained*Total` counts. The review window bounds status
classification only — it never deletes, resets, or mutates a row.

Do not modify `payload_chunks_json`, `success_actions_json`,
`safety_context_json`, or `target_chat_id` in place. A changed edition requires
a new reviewed edition key; mutation would break exact-payload auditability.
Never reset `stale_safety_identity:*`, `unbound_safety_copy:*`, payload/HTML
defects, or target mismatches that were not actually corrected.

## Verification

After the next five-minute poll:

1. Confirm the edition is `sent` or has a later bounded `next_attempt_at`.
2. Confirm `next_chunk_index <= json_array_length(payload_chunks_json)`.
3. Confirm `telegram-digest-outbox-drain` telemetry reports the attempted outcome.
4. For daily appendices, confirm the cache pointers in `success_actions_json` advanced only after `sent`.
5. For weekly rows, confirm the `weekly:YYYY-MM-DD` outbox state is `sent`; ignore historical `daily_digest.digest_meta` delivery fields.

## Rollback

The outbox schema is part of `0000_baseline.sql`. Before restoring an older Worker, reconcile all `sending` and `execution_unknown` rows, and keep terminal rows for forensics rather than deleting them during rollback.

The outbox has no private transport circuit: bot-wide send failures use the generic `telegram-api` breaker shared with alert delivery ([bot-wide transport](./telegram-delivery.md#bot-wide-transport)).
