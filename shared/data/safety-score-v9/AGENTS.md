# Safety Score V9 evidence

Route the affected source through `npm run agent:route` for the procedures in `docs/doc-ownership.json`. Policy lives in `shared/data/safety-score-v9/methodology-policy-candidate-v1.json`.

- Author incident reviews, evidence gaps and mechanism overlays in their per-asset directories. Keep shared observations and provider reviews in the global shard. Preserve `_order` on replacement. Run `node --import tsx scripts/maintenance/v9-evidence-upsert.ts --help` for scoped updates and `node --import tsx scripts/build-data/build-safety-score-v9-sharded-registries.ts` before rebuilding derived inputs. Never edit the three compiled aggregates.
- Never fabricate, extrapolate or date-bump evidence. Share only identical observations, never scopes, dates, windows or conclusions. URL equality alone proves nothing. Keep file-local observation tables immutable. Add a record and rebind only intended ordered source or searched-surface refs.
- Match incident reviews to exact authored control, contributor and deployment identities. New lanes or contributors need explicit coverage. Reserve wildcards for routes without authored IDs. Retire obsolete reviews with reviewer, time and reason, preserving provenance. Only retired rows may retain legacy digests.
- Provider and issuer reviews witness lane closure. Neither closes a control alone. List all covered asset/route pairs and incidents once per provider, even when the incident list is empty. Issuer reviews name bridge routes only. Keep rail and provider keys on routes. Join certificates at evaluation by subject deployment and screening set.
- A disclosed verifier compromise blocks every covered lane absent a point-in-time exemption. Never drop incidents on renewal.
- Replace active gaps by full `v9EvidenceCauseScopeKey`. Appending a duplicate quarantines the asset. Global gate failure holds accepted ratings. See `worker/src/lib/safety-score-v9/publication-assessment.ts`.
- Protocol journals cannot publish or auto-import overlays. Strict replay requires original bytes (raw V2 or pinned normalized V1). Access graphs are diagnostics. Nullable supply and private peg scenarios cannot change scoring.

For scope changes run the incident key migration and `npm run check:incident-review-keys`. Rebuild incident runtime before `npm run generate:safety-score-v9-evaluation-build`. Prove representation-only changes preserve expanded payloads, runtime bytes and evidence digests. Use the replay, diff and movers checks for scoring comparisons.
