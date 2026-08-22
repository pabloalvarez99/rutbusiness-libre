# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- The executable offline-sync contract and its durability limits are documented in `docs/architecture.md`; keep UI and roadmap claims within those limits.
- `contracts/` is the sole v2 wire owner; keep Rust/TypeScript validation and `contracts/fixtures/canonicalization.v2.json` in lockstep. `/api/v2` is not active.
- Run the complete cross-runtime gate in `README.md#verificar`; `npm test` includes real IndexedDB outbox/reload tests and Rust includes the frozen v1 HTTP fixture.
- PostgreSQL is an opt-in v2 storage foundation, not an API backend. Its roles, migration/rollback contract, and mandatory containerized RLS gate are in `docs/postgresql.md`; `cargo test --workspace` alone proves only SQLite conformance.
- The one SQL v2 bundle/restore contract, operator commands, compatibility limits, and rollback are in `docs/backup-restore.md`; it deliberately excludes PWA IndexedDB and the v1 JSON snapshot.
- Seed replay, bounded local/full tiers, PostgreSQL non-skip rules, and performance report envelopes are authoritative in `docs/conformance.md`; full evidence requires `npm run conformance:full`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
