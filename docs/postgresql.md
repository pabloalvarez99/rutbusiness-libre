# Fundación PostgreSQL opt-in

Este slice añade un adapter **de biblioteca** para persistencia v2; no cambia la API `/api/v1`, no registra `/api/v2` y no conecta la PWA a PostgreSQL. El loop local actual sigue usando el archivo indicado por `RUTBUSINESS_DATA_FILE`. Construir `PostgresAdapter` explícitamente desde un servicio futuro es la única activación disponible.

## Frontera operativa

Hay dos conexiones separadas:

- una URL de dueño/migración, usada fuera del proceso de aplicación para roles, DDL y alta de scopes;
- una URL de runtime cuyo login es `NOINHERIT`, miembro de `rutbusiness_app`. El adapter hace `SET LOCAL ROLE rutbusiness_app` y fija `rutbusiness.space_id`, `rutbusiness.agent_assignment_id` y el confirmer derivado dentro de **cada** transacción.

`rutbusiness_app` es `NOLOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOINHERIT` y `NOBYPASSRLS`. No es dueño de tablas. Todas las tablas tienen `ENABLE ROW LEVEL SECURITY` y `FORCE ROW LEVEL SECURITY`; las tablas con asignación exigen simultáneamente espacio y agente. Sin contexto, una consulta runtime ve cero filas. Un login directo a la base sigue siendo un secreto de servidor: el RLS evita cruces accidentales o consultas sin filtro, pero no reemplaza autenticación ni autoriza a un cliente público a escoger los GUC.

Los pools son acotados: runtime PostgreSQL 1–8 conexiones, adquisición 5 s, statement timeout 5 s, lock timeout 2 s, transacción ociosa 10 s y lifetime 30 min. SQLite usa una conexión escritora, WAL, `synchronous=FULL` y busy/acquire timeout de 5 s. Son límites de seguridad operativa, no tuning de throughput.

## Migrar

Ejecutar primero, como administrador de roles, y luego como dueño de esquema:

```bash
psql "$RUTBUSINESS_POSTGRES_ADMIN_URL" -v ON_ERROR_STOP=1 \
  -f crates/storage/migrations/postgres/0000_roles.sql
psql "$RUTBUSINESS_POSTGRES_ADMIN_URL" -v ON_ERROR_STOP=1 \
  -f crates/storage/migrations/postgres/0001_persistence.sql
```

Crear el login runtime con una contraseña entregada por el gestor de secretos del operador, nunca por Git:

```sql
CREATE ROLE rutbusiness_runtime LOGIN NOINHERIT
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '<secret>';
GRANT rutbusiness_app TO rutbusiness_runtime;
```

El dueño da de alta `spaces`, `agent_assignments`, `grants` y `space_sequences` mediante una herramienta administrativa que use `PostgresAdmin::provision_scope`; esa capacidad no está en `PostgresAdapter`. La migración es aditiva y no importa el snapshot v1 ni activa tráfico.

Tablas económicas, recibos, ACKs y feed se escriben en una transacción. La secuencia se asigna por espacio mediante una fila bloqueada; el feed pagina por `(space_id, agent_assignment_id, sequence)`. Un replay se serializa por scope+clave, compara el digest canónico y devuelve el JSON ACK original. Los ACK de consumidor tienen FK al feed y no pueden retroceder. Eventos, recibos, ACKs de comando y feed rechazan `UPDATE`/`DELETE`; una corrección o reversa deberá llegar como un nuevo contrato/comando y un evento compensatorio que apunte a `compensates_event_id`, nunca como una reescritura. Este slice no inventa todavía ese comando público.

## Export/restore local

El handle administrativo implementa el mismo `BackupPersistencePort` que SQLite para proyectar un espacio completo al corpus lógico único. Requiere una role de mantenimiento capaz de operar bajo `FORCE RLS`; no se entrega esa URL al runtime ni al navegador. El login `rutbusiness_runtime` no gana privilegios. Comandos, formato, destino vacío, compatibilidad y rollback: [`backup-restore.md`](backup-restore.md).

Esto es export local y restore drill, no réplica, backup continuo ni custodia. No cubre el archivo `/api/v1` ni IndexedDB.

## Verificar PostgreSQL/RLS

El gate no se omite silenciosamente ni apunta a una base compartida. Levanta PostgreSQL 17 en `127.0.0.1:55432`, crea roles efímeros, ejecuta el mismo corpus y drill usados por SQLite, restaura PostgreSQL→PostgreSQL/SQLite y destruye contenedor/volumen al terminar:

```bash
./scripts/test-postgres.sh
# Gate integral, con matrices web/Rust paralelas y reporte full en ambos motores:
npm run conformance:full
```

El segundo comando falla si Docker/PostgreSQL no está disponible; no convierte esa ausencia en skip. Seeds, concurrencia, límites de workers y evidencia de escala se documentan en [`conformance.md`](conformance.md).

Para una instancia desechable ya disponible:

```bash
export RUTBUSINESS_POSTGRES_ADMIN_URL='postgres://...'
export RUTBUSINESS_POSTGRES_URL='postgres://...'
cargo test -p rutbusiness-storage --features postgres-tests \
  --test postgres_conformance -- --nocapture
```

No usar esta prueba contra datos reales: trunca el esquema `rutbusiness`. `cargo test --workspace` ejecuta siempre el corpus SQLite; la seguridad PostgreSQL es el gate separado anterior y cualquier CI que afirme soporte PostgreSQL debe ejecutarlo.

Las pruebas PostgreSQL comprueban además que la role no tiene bypass, que cada tabla conserva `FORCE RLS`, que lecturas sin `WHERE` solo ven el actor exacto, que escrituras cruzadas por espacio o agente afectan cero filas o fallan `WITH CHECK`, que el contexto `SET LOCAL` no sobrevive a la transacción y que ni el dueño puede mutar historia sin disparar el trigger.

## Índices y evidencia

Solo se añaden índices para consultas ejercitadas por el corpus/adapter:

- replay: `(space_id, agent_assignment_id, idempotency_key, command_digest)`;
- paginación/reconciliación: `(space_id, agent_assignment_id, sequence)` en eventos y feed;
- recibo por comando y asignaciones por espacio;
- exports por scope y fecha, para la forma de manifest ya congelada.

Los `PRIMARY KEY`/`UNIQUE` cubren secuencia por espacio, IDs y FKs. No se desactiva RLS para planes de consulta; antes de otro índice debe existir un `EXPLAIN (ANALYZE, BUFFERS)` sobre una consulta real y volumen representativo.

La escala browser-local de 10k/25k no añade índices SQL. `EXPLAIN QUERY PLAN` sobre el schema SQLite append-only ya elige índices existentes:

- `change_feed ... sequence>? ORDER BY sequence` → covering `change_feed_scope_page`;
- `economic_events` por `(space_id, agent_assignment_id)` → covering `economic_events_scope_order`;
- replay por clave → unique `commands` `(space_id, agent_assignment_id, idempotency_key)`.

Un índice extra copiaría cada append sin un plan que lo pida. PostgreSQL conserva los mismos predicados bajo `FORCE RLS`.

## Rollback

Como ningún endpoint usa este adapter, el rollback seguro de activación es dejar de construir `PostgresAdapter` y volver a desplegar el consumidor anterior; la PWA y `/api/v1` no cambian. No borrar tablas ni bajar migraciones durante un incidente. Conservar la base, revocar el login runtime si corresponde y diagnosticar desde una copia. Un rollback de esquema es una operación destructiva que requiere export/backup verificado y aprobación del dueño de datos; no hay script automático de `DROP`.

Esta fundación no aporta autenticación UX, passkeys, KMS/cifrado, réplica, custodia/agenda, exposición de red ni disaster recovery. El export/restore local SQL no convierte un ACK ni un bundle aislado en backup cloud.
