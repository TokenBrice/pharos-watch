# Migration fixtures

Immutable copies of migrations absorbed into `0000_baseline.sql` on July 30, 2026
are retained solely so test schemas can apply the exact historical DDL
they pin against. Each retained historical fixture must be pinned by a named
test reference. For current-schema tests, prefer `createLatestSchemaSqlite()`.
These files are frozen history: never edit them, and never add copies of active
migrations here. They are stored as byte-identical gzip (`.sql.gz`); read them
with `readGzipTextFixture`.

The #2408 fixtures use the same byte-preservation and named-reference rules.
The 0266, 0272 and 0315 copies live under `worker/src/lib/__tests__/fixtures/`
and 0322 lives under `worker/src/cron/blacklist/__tests__/fixtures/`.
