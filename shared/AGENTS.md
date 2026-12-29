# Shared code

Keep `shared/lib/` runtime-neutral and compatible with both [TypeScript targets](../docs/architecture.md#typescript-target-constraints). Never import frontend or Worker-only modules.

- Define each wire shape and vocabulary once. Import the schema and derive types with `z.output<typeof Schema>`. [ADR-2](../docs/architecture.md#adr-2) freezes the source-only contracts workspace at three topics. It depends only on Zod. Put cross-domain schemas and vocabularies in `shared/types/`; place feature-local schemas and adapter config tables under `shared/lib/<feature>/` (e.g., zero-Zod metadata in `shared/lib/live-reserve-adapter-metadata.ts` and sharded params in `shared/lib/live-reserve-params/`).
- Compose existing validators from `shared/types/safety-schema-primitives.ts`, `shared/lib/evm-address.ts` and `shared/lib/stablecoin-id.ts`. Preserve `shared/types/status.ts` as the frontend/Worker compatibility barrel (status domain modules import lower-level siblings directly, never the barrel).
- Derive lists from registries. Test unavoidable explicit mappings against every registry entry.
- For taxonomy read [classification](../docs/classification.md#classification-entry) and the affected section. For scoring use [methodology editing](../docs/methodology-page.md#methodology-editing-entry). Version exports live in `shared/lib/methodology-versions/`, structured history in `shared/data/methodology-changelogs/`.
- Use [schedule authorities](../docs/process/cron-trigger-policy.md#source-of-truth) for cadence and dispatch changes. Run focused suites in `shared/lib/__tests__/` for touched logic.
