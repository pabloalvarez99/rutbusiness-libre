# Arquitectura

## Modelo canónico

`Account → Membership → Space → AgentAssignment → Thread / Domain data`

`BusinessProfile` y `FiscalProfile` son capacidades opcionales del espacio. Un `AgentProfile` puede reutilizarse, pero cada `AgentAssignment` crea un namespace independiente de memoria y grants.

## Fundación offline de fase 2

1. La persona edita y confirma en la ficha final el tipo, monto CLP canónico y medio de pago. Solo se aceptan enteros inequívocos (`4500`, `4.500`, `4 500`); un fiado lleva `payment_method: null` y los demás movimientos requieren una elección explícita. El navegador crea UUID estables para propuesta, actividad e `idempotency_key`; el almacenamiento asigna aparte un ordinal monotónico. Los UUID nunca ordenan el ledger.
2. IndexedDB hace read-modify-write del payload económico exacto, registros visibles, comando y contador ordinal en una transacción `strict`: una pestaña con estado viejo agrega su actividad en vez de reemplazar la de otra. Si IndexedDB no existe, un envelope de `localStorage` conserva los mismos hechos y usa Web Locks cuando están disponibles; mantiene garantías de cuota/durabilidad inferiores.
3. Al estar online, un solo dueño cercado por perfil drena el ordinal FIFO. Un lease durable permite takeover tras recarga/crash y un bit pendiente vuelve a ejecutar si llega un enqueue o pedido durante el drenaje. Cada fetch, incluida conciliación, vence a los 10 segundos; fallas conservan el item, detienen el FIFO y liberan al scheduler.
4. El kernel acepta una clave solo para el comando completo original. Una repetición idéntica devuelve el mismo evento y recibo; reutilizarla con otro payload o espacio produce conflicto.
5. La API clona el estado, ejecuta, escribe JSON temporal, hace `fsync`, renombra atómicamente y sincroniza el directorio antes de publicar `rutbusiness.sync.ack.v1`. Una falla durable no cambia el engine vivo ni produce ACK.
6. El navegador valida versión, `space_id`, clave y la tupla económica completa (`kind`, `amount`, `payment_method`) tanto en evento como en recibo. En una transacción guarda ambos, confirma y elimina el item. ACKs duplicados son idempotentes; un error tardío solo marca si el comando sigue en outbox y nunca degrada una confirmación.
7. `POST /api/v1/spaces/{space_id}/reconciliation` valida estructura, orden creciente, duplicados y consistencia económica antes de comparar secuencia, asignación, tipo, monto y medio de pago por espacio. El cliente valida además `status`, faltantes y desconocidos. Responde `in_sync` o `diverged`; es de solo lectura y no descarga, fusiona ni sobrescribe actividad financiera.

## Loop humano de fase 3: Control de agentes

1. Agent Studio opera sobre una asignación elegida en el espacio activo. Crear y editar usan un UUID estable generado por el cliente; nombre, capacidades y dos presupuestos enteros se muestran antes de confirmar.
2. El navegador escribe política visible, actividad de control, comando y ordinal en la misma transacción de la outbox. Movimientos y controles comparten ese orden durable: si una revocación se confirma offline, la API la recibe antes que un movimiento encolado después. Relojes y UUID no deciden el orden; una falla detiene el drenaje.
3. `POST /api/v1/agent-controls` revalida nombre y presupuestos, calcula grants/revocaciones contra la política anterior y persiste el snapshot antes del ACK `rutbusiness.agent-control.ack.v1`. Un retry idéntico devuelve el mismo recibo; reutilizar su clave con otra política es conflicto.
4. Para ejecutar, el kernel deriva una de cuatro capacidades desde el movimiento y busca exactamente `(space_id, agent_assignment_id)`. Luego comprueba `max_command_clp` y `max_commands`; ambos son enteros positivos. Solo una aceptación incrementa el contador.
5. Falta de capacidad, monto excesivo o contador agotado produce un recibo de rechazo durable, estable al retry y accionable. El cliente valida todo el scope, lo guarda junto al movimiento y retira solo ese comando; corregir la política requiere crear un comando nuevo, no reinterpretar el rechazado.
6. Conversación/memoria local usa la clave compuesta `space_id:agent_assignment_id`. El kernel mantiene namespaces equivalentes para memoria, cambios y rechazos. Los endpoints de lista exponen asignaciones solo bajo el espacio de ruta.

Esta fase no ejecuta un modelo ni herramientas generales: el agente propone en la conversación y código determinista aplica una de las cuatro operaciones existentes.

## Fundación de contrato y persistencia de fase 4 (implementada, no desplegada)

`contracts/` es el único dueño wire v2. Su JSON Schema 2020-12 y OpenAPI 3.1, tipos/validadores TypeScript y crate Rust comparten `contracts/fixtures/canonicalization.v2.json`. Ese corpus fija aceptación/rechazo, Unicode NFC, UUID canónico, límites numéricos, cambio de un solo campo, bytes canónicos y SHA-256.

`rutbusiness.command.v2` usa objetos cerrados e IDs explícitos. CLP, secuencias y presupuestos cruzan el wire como strings decimales canónicos; espacio, asignación, grant/version, capacidad, snapshot de presupuesto y toda la economía forman el material del digest. No acepta identidad de confirmer: un adapter futuro deberá derivarla de autorización de servidor. ACK/evento/recibo repiten el binding completo. Errores llevan código estable y retryability fija; páginas, conciliación y el bundle/manifest de exportación son formas estrictas.

`crates/application` posee el único `EconomicPersistencePort` v2 y `crates/storage` aporta dos adapters. Ambos verifican `CommandV2` y convierten sus hechos al mismo `decide_financial` puro; no hay validación económica por motor. SQLite es el corpus local durable de la fundación. PostgreSQL solo se construye de forma explícita y separa URL de dueño de URL runtime. Cada transacción runtime hace `SET LOCAL ROLE rutbusiness_app` y fija contexto autenticado de espacio/asignación; todas sus tablas usan `ENABLE` + `FORCE ROW LEVEL SECURITY`, y la role no posee tablas ni puede hacer bypass.

Comando, incremento de presupuesto, evento, recibo, ACK durable y fila de feed se confirman juntos. La secuencia se bloquea e incrementa por espacio; el cursor usa esa secuencia, no tiempo ni UUID. Replays concurrentes se serializan por scope+clave y devuelven el ACK original si el digest coincide; otro digest falla. Eventos, recibos, ACKs y feed rechazan update/delete. `compensates_event_id` reserva la relación append-only, pero ningún wire command público de corrección/reversa se inventa en este slice. ACKs de consumidor apuntan por FK a una fila existente y solo avanzan.

No se registran rutas `/api/v2`. No hay autenticación, sync multi-dispositivo ni servicio cloud detrás del OpenAPI. `/api/v1` y la PWA conservan sus números CLP v1 y su semántica de cola; `fixtures/contracts/v1-api-golden.json` congela por HTTP sus cuatro comandos, control, ACKs, errores, grants, presupuestos, medios de pago, dinero, idempotencia, recibos, conciliación y reinicio. Operación de los transportes locales en `docs/backup-restore.md` y `docs/postgresql.md`.

## Respaldo local de la PWA

`app/local-backup.ts` adapta el modelo browser existente —estado visible, outbox y ordinal durable de `app/local-store.ts`— a `rutbusiness.pwa-local-backup.v1`; no crea otro store ni un wire API. El bundle por espacio usa forma cerrada, CLP decimal-string, orden explícito, conteos, SHA-256 por sección, digest lógico y checksum completo. Allowlista actividad/propuestas, recibos/ACK/rechazos, idempotencia/FIFO, asignaciones/controles/presupuestos y memoria; excluye leases, caches, UI, sesión y credenciales.

El reader valida todo y el scope antes de mutar. Restore exige un perfil lógico vacío y publica state+outbox+ordinal en una sola transacción IndexedDB (un envelope en fallback); no existe overwrite/merge. Luego relee por el mismo adapter y exige el digest lógico fuente. Esta operación manual y offline no cubre `RUTBUSINESS_DATA_FILE`, SQL, cifrado, cloud, agenda ni DR. El transporte no es byte-idéntico al bundle SQL porque sus dominios v1/v2 difieren; comparten las invariantes lógicas de scope, canonicalización, integridad y destino vacío.

## Export/restore local del corpus SQL v2

`BackupPersistencePort`, propiedad de aplicación, proyecta SQLite y el handle administrativo PostgreSQL al mismo corpus allowlisted por espacio. Incluye asignaciones, historial completo de grants/presupuestos, comandos e idempotencia, eventos/recibos/ACK/feed, ACKs de consumidores y siguiente secuencia. El export rechaza metadata opaca no vacía para no serializar secretos por accidente.

`rutbusiness.backup-bundle.v2` usa siete archivos NDJSON canónicos y un manifest cerrado con scope, versiones, límites de secuencia, conteos, orden, tamaños y SHA-256 por archivo; `root_digest` cubre todo salvo sí mismo. Restore valida contrato, corpus y scope completos antes de tocar un destino, exige todas las tablas vacías y luego inserta todo en una transacción. No existe overwrite, merge cross-space ni reinterpretación de idempotencia. El drill común compara digest lógico SQLite/PostgreSQL y continúa secuencia/ACK después del restore.

Es una herramienta local bajo credenciales del operador. No aporta réplica, agenda, upload, cifrado, firma, retención ni garantías de disaster recovery o archivo legal.

## Capa de conformidad de fallas y concurrencia

Los adapters SQL admiten una costura explícita `ConformanceFault` de un solo disparo; la construcción normal no la instala. Seeds fijos interrumpen decisión, comando idempotente, evento, ACK, feed, commit, ACK de consumidor, finalización de bundle y commit de restore. Cada caso descarta la conexión y reabre el mismo destino para distinguir rollback completo de respuesta perdida después de commit. La matriz compartida exige replay idéntico, conflicto de payload, una sola historia, secuencia/ACK crecientes y restore todo-o-nada.

Escritores/lectores concurrentes representan colas de pestañas en varios agentes y espacios. El orden exigido es FIFO por cola lógica y cursor monotónico; no se promete un orden global entre colas simultáneas. PostgreSQL repite lecturas sin filtros bajo contexto runtime para que RLS, no un `WHERE` de aplicación, sea la evidencia de aislamiento. Scheduler, timeout y backoff tienen límites finitos. Tiers, seeds y escalas medibles viven en [`conformance.md`](conformance.md); no amplían los límites durables ni activan cloud.

## Capas actuales

- **Web/PWA:** React 19 + vinext, conversación namespaced, Agent Studio, preview/confirmación y estados local/cola/ACK/rechazo/error.
- **Runtime local:** `app/local-store.ts`, adapter cerrado `app/local-backup.ts` y contrato v1 puro probado en `app/sync-contract.ts`.
- **Contratos:** `contracts/`, dueño de formas wire v2 y conformidad cross-runtime; no es un endpoint.
- **Kernel Rust:** invariantes y decisiones puras. Recibe IDs, secuencia, tiempo, snapshot de autorización/grant/presupuesto y contexto de persistencia; no consulta HTTP, reloj, UUID, red ni disco al decidir.
- **Aplicación Rust:** `crates/application`, genera metadatos y publica una copia candidata solo después de que `SnapshotPort` confirma persistencia.
- **API Rust:** adapter Axum `/api/v1`, loopback, mutex de proceso y port de snapshot JSON durable configurable con `RUTBUSINESS_DATA_FILE`.
- **Persistencia v2 opt-in:** ports económico y backup en `crates/application`; adapters SQLite y PostgreSQL/RLS, migraciones, CLI local y costuras acotadas de conformidad en `crates/storage`. No está conectado a rutas HTTP ni a IndexedDB/v1.
- **Cloud (no implementado):** autenticación, exposición de servicio, réplica, cifrado, custodia/agenda de backups y disaster recovery siguen fuera de este slice.

## Contratos e invariantes ejecutables v1

- ACK: `rutbusiness.sync.ack.v1`, ligado a `space_id`, `idempotency_key`; evento y recibo repiten exactamente tipo, CLP entero y medio de pago del comando.
- Reconciliación: `rutbusiness.sync.reconcile.v1`, compara también asignación, tipo, CLP entero y medio de pago, siempre bajo un `space_id` de ruta y respuesta.
- Cada evento y recibo incluye `space_id` y `agent_assignment_id`; capacidades, memoria y auditoría usan el par compuesto.
- Las capacidades ejecutables son exactamente ventas, fiados, abonos y gastos. Venta, abono y gasto requieren `efectivo`, `transferencia` u `otro`; fiado requiere ausencia de medio. Los presupuestos son máximo CLP por comando y número total de comandos aceptados; no hay floats, periodos implícitos ni reloj de política.
- Revocar afecta todo comando nuevo que el kernel evalúe después del cambio. Un retry conserva su decisión original por idempotencia.
- Secuencia de ledger es monotónica por espacio; CLP se serializa como entero `i64`/`number` seguro y nunca float.
- Errores no escriben eventos parciales. No existe update/delete ni resolución last-write-wins en el ledger.

## Límite durable preciso

El reinicio probado abre el mismo archivo y devuelve el ACK idéntico sin duplicar el ledger. El archivo es una única copia local: no tolera pérdida/corrupción del volumen, dos procesos escritores, failover ni rollback externo del archivo. Por eso la UI dice “confirmado por servidor”, no “respaldado”. La API siembra asignaciones demo y permite cambiar su política, pero aún usa CORS permisivo y no autentica a la persona para este loop local; no es un límite de seguridad apto para red o piloto.

## Evolución del monorepo

- `app/`: experiencia PWA y outbox v1 sin migración silenciosa.
- `contracts/`: contrato v2 cerrado, schemas, tipos y fixtures golden; única fuente wire.
- `crates/kernel`: decisión pura más aggregate v1 compatible para snapshots existentes.
- `crates/application`: orquestación candidata→port→publicación.
- `crates/api`: adapter HTTP v1 y port JSON local de durabilidad acotada.
- `crates/storage`: dos adapters conformes del port económico de aplicación; migraciones y gate RLS viven junto al adapter, sin activar `/api/v2`.
