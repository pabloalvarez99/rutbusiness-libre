# Arquitectura

## Modelo canónico

`Account → Membership → Space → AgentAssignment → Thread / Domain data`

`BusinessProfile` y `FiscalProfile` son capacidades opcionales del espacio. Un `AgentProfile` puede reutilizarse, pero cada `AgentAssignment` crea un namespace independiente de memoria y grants.

## Capas

- **Web/PWA:** React 19 + vinext, local-first, conversación y fichas de confirmación.
- **Runtime local:** IndexedDB transaccional con stores separados para estado y outbox; fallback explícito a almacenamiento local si el navegador bloquea IndexedDB. El respaldo cloud sigue pendiente y se declara con honestidad.
- **Contratos:** JSON/OpenAPI versionado; ningún agente accede directamente a tablas.
- **Kernel Rust:** tipos, invariantes, proposals, policy, ledger y receipts sin dependencia HTTP.
- **API Rust:** Axum stateless, `/api/v1`, preparada para adapters de almacenamiento.
- **Cloud:** PostgreSQL con RLS por `space_id`, cifrado y auditoría.
- **Nodo soberano:** adapter SQLite/Postgres local que ejecuta el mismo kernel.

## Invariantes del primer slice

- Cada evento y recibo incluye `space_id`.
- Grants son pares `(space_id, agent_assignment_id)`.
- Secuencia de ledger es monotónica por espacio.
- `idempotency_key` devuelve el mismo evento ante reintentos.
- Los errores no escriben eventos parciales.

## Evolución del monorepo

- `app/`: experiencia PWA.
- `crates/kernel`: dominio puro y probado.
- `crates/api`: adaptador HTTP Axum.
- `crates/application`: casos de uso cuando el primer slice lo justifique.
- `crates/storage-*`: adapters y contract tests.
- `packages/contracts`: clientes generados.
