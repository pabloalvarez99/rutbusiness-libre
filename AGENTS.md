# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- The executable offline-sync and browser-local upgrade contracts and durability limits are in `docs/architecture.md`; upgrade recovery/rollback and backup compatibility are in `docs/backup-restore.md`. Keep UI and roadmap claims within those limits.
- `contracts/` is the sole v2 wire owner; keep Rust/TypeScript validation and `contracts/fixtures/canonicalization.v2.json` in lockstep. `/api/v2` is not active.
- Run the complete cross-runtime gate in `README.md#verificar`; `npm test` includes real IndexedDB outbox/reload tests and Rust includes the frozen v1 HTTP fixture.
- PostgreSQL is an opt-in v2 storage foundation, not an API backend. Its roles, migration/rollback contract, and mandatory containerized RLS gate are in `docs/postgresql.md`; `cargo test --workspace` alone proves only SQLite conformance.
- PWA IndexedDB and SQL v2 use distinct, non-interchangeable local backup transports under the shared logical rules in `docs/backup-restore.md`; neither covers the server v1 JSON snapshot.
- Seed replay, bounded local/full tiers, PostgreSQL non-skip rules, and performance report envelopes are authoritative in `docs/conformance.md`; full evidence requires `npm run conformance:full`.
- The optional synthetic walkthrough owns one reserved browser-local scope in `app/synthetic-demo.ts`; its no-network, generation-fenced exact reset, export-only label, and unsupported-domain limits are authoritative in `docs/architecture.md` and `docs/backup-restore.md`.
- `app/local-report.ts` is the sole browser-local report/CSV owner; accepted-only formulas, scope-before-validation, fixed columns, digest semantics, pending exclusions, and claims are authoritative in `docs/local-reports.md`. `app/local-report-view.ts` owns the shop-facing Informes presentation: one-sentence empty state, scannable filters/clock/totals, amount-first rows, and the export button. Large-history UI uses explicit 50-row pages in `app/ledger-pagination.ts`; synthetic scale fixtures and differential envelopes live in `tests/large-ledger-fixtures.ts` and `docs/conformance.md`.
- `app/google-account.ts` owns the home-chrome Google sign-in: one `localStorage` key, no client secret, no server verification, and it authorizes nothing in the ledger, cloud, or SII. Its scope, OAuth flow, env var, and the third-party CSP allowance in `worker/index.ts` are authoritative in `docs/google-signin.md`.
- User-facing copy never prints configuration: no env var names, `NEXT_PUBLIC_*`, source paths, or status codes reach the screen. A missing client id and a failed local model each have fixed Spanish copy in `app/google-account.ts` and `app/agent-suggest.ts`; the technical detail stays in the API message and in the docs. `npm test` enforces this in `tests/google-account.test.ts`, `tests/agent-suggest.test.ts`, `tests/rendered-html.test.mjs`, and `tests/google-signin.browser.test.mjs`.

- Conversational suggestions run on a locally hosted Ollama model only; `crates/api/src/agent_suggest.rs` and `app/agent-suggest.ts` are the sole owners of `POST /api/v1/agent-suggest`. Loopback-only inference, bounded context, message-anchored CLP, the six draft fields, the per-request hardware options (threads/GPU/context cap/`keep_alive`) with their env overrides, the startup preload, and the kernel boundary are authoritative in `docs/agent-suggest.md`. A suggestion never executes: accepting one re-enters the existing command path. `app/conversation.ts` owns the chat-thread presentation (authors, local-only timestamps, thinking/failure, draft summary); timestamps are not part of the backup file shape in `docs/backup-restore.md`.
- `app/financial-review.ts` owns the editable final review copy: strict whole-CLP, explicit payment except fiado, the amount-first hierarchy, the thread receipt after confirm, and shop-owner Spanish for invalid money, a missing payment method, and kernel denials. Accepting still builds the existing confirmed command; capability and budget semantics stay in the kernel.
- `app/agent-studio.ts` owns hiring a bounded assistant: a human name, the four capabilities in shop Spanish (ventas, fiados, abonos, gastos), two integer limits as understandable bounds, and confirm/revoke copy a shop owner would say yes to. Grants and revokes still write the existing agent-control outbox snapshot; capability and budget semantics stay in the kernel.
- `app/spaces.ts` owns the shop-like space switcher: names first, kind as Negocio/Proyecto, local create (name and kind only), and visible conversation/agents/ledger by `space_id`. Isolation stays absolute; there is no global inbox. Kernel `space_id` isolation is unchanged.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
