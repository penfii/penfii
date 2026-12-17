The two migration files that development builds between v0.6.0 and the v0.6.1 release had in place of
`database/migrations/0009_after_v0_6_0.sql`, byte for byte (commit 16f240e). They are not migrations of this
build: `tests/integration/migrations.rs` applies them to make the history such a build recorded, and checks
that `admin-cli migrate` turns it into the consolidated 0009 (and keeps the rows). Never edit them: their
SHA-384 checksums are the ones `server/crates/core/src/migrate.rs` (`SPLIT_0009`) recognises.
