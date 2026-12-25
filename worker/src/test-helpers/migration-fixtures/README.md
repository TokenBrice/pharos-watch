# Migration fixtures

Immutable copies of migrations absorbed into the `0000_baseline.sql` squash on
2026-07-30, retained solely so test schemas can apply the exact historical DDL
they pin against. Each retained historical fixture must be pinned by a named
test reference. For current-schema tests, prefer `createLatestSchemaSqlite()`.
These files are frozen history: never edit them, and never add copies of active
migrations here. They are stored as byte-identical gzip (`.sql.gz`); read them
with `readGzipTextFixture`.
