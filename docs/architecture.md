# Arquitectura

## Modelo canónico

`Account → Membership → Space → AgentAssignment → Thread / Domain data`

`BusinessProfile` y `FiscalProfile` son capacidades opcionales del espacio. Un `AgentProfile` puede reutilizarse, pero cada `AgentAssignment` crea un namespace independiente de memoria y grants.

## Slice vertical de fase 2

1. La persona revisa y confirma una ficha. El navegador crea UUID estables para propuesta, actividad y `idempotency_key`.
2. IndexedDB escribe estado visible y comando de outbox en la misma transacción `strict`. Si IndexedDB no existe, un único envelope de `localStorage` conserva ambos; un fallo de escritura no agrega la actividad a la UI.
3. Al estar online, el navegador entrega cada comando en orden. Fallas de red, timeout, respuestas no JSON y ACK inválidos conservan el item y dejan un error reintentable.
4. El kernel acepta una clave solo para el comando completo original. Una repetición idéntica devuelve el mismo evento y recibo; reutilizarla con otro payload o espacio produce conflicto.
5. La API clona el estado, ejecuta, escribe JSON temporal, hace `fsync`, renombra atómicamente y sincroniza el directorio antes de publicar `rutbusiness.sync.ack.v1`. Una falla durable no cambia el engine vivo ni produce ACK.
6. El navegador valida versión, `space_id`, clave, payload económico, evento y recibo. En una transacción marca la actividad confirmada y luego elimina el item. Una interrupción antes de completar esa transacción deja el comando reintentable.
7. `POST /api/v1/spaces/{space_id}/reconciliation` compara la secuencia de eventos confirmados del cliente con la de ese espacio. Responde `in_sync` o `diverged` y enumera faltantes/desconocidos; no descarga, fusiona ni sobrescribe actividad financiera.

## Capas actuales

- **Web/PWA:** React 19 + vinext, conversación, confirmación humana y estados locales/cola/ACK/error.
- **Runtime local:** `app/local-store.ts` y contrato puro probado en `app/sync-contract.ts`.
- **Kernel Rust:** tipos, invariantes, grants, ledger append-only, aceptación idempotente y receipts, sin dependencia HTTP.
- **API Rust:** Axum `/api/v1`, un mutex de proceso y snapshot JSON durable configurable con `RUTBUSINESS_DATA_FILE`.
- **Cloud (no implementado):** autenticación, PostgreSQL/RLS, réplica, cifrado, backups y restore pertenecen a fase 4.

## Contratos e invariantes ejecutables

- ACK: `rutbusiness.sync.ack.v1`, ligado a `space_id`, `idempotency_key`, evento aceptado y recibo.
- Reconciliación: `rutbusiness.sync.reconcile.v1`, siempre bajo un `space_id` de ruta y respuesta.
- Cada evento y recibo incluye `space_id`; grants son pares `(space_id, agent_assignment_id)`.
- Secuencia de ledger es monotónica por espacio; CLP se serializa como entero `i64`/`number` seguro y nunca float.
- Errores no escriben eventos parciales. No existe update/delete ni resolución last-write-wins en el ledger.

## Límite durable preciso

El reinicio probado abre el mismo archivo y devuelve el ACK idéntico sin duplicar el ledger. El archivo es una única copia local: no tolera pérdida/corrupción del volumen, dos procesos escritores, failover ni rollback externo del archivo. Por eso la UI dice “confirmado por servidor”, no “respaldado”. La API usa grants estáticos y CORS permisivo para este loop local; no es un límite de seguridad apto para red o piloto.

## Evolución del monorepo

- `app/`: experiencia PWA y outbox.
- `crates/kernel`: dominio puro y probado.
- `crates/api`: adaptador HTTP y persistencia acotada de fase 2.
- `crates/application`, `crates/storage-*`, `packages/contracts`: se crean solo cuando una fase posterior justifique adapters o clientes generados.
