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

## Demostración sintética opcional

`app/synthetic-demo.ts` reserva un único UUID de espacio/perfil y un seed fijo, rotulado **Datos ficticios / demostración**. Solo se instala por la entrada secundaria del estado vacío; los espacios normales siguen siendo la ruta principal. Usa la revisión CLP/medio de pago y la outbox append-only existentes, pero `app/workbench.tsx` excluye defensivamente ese scope de todo drain, conciliación y fetch. El perfil demo, su agente/grant/presupuesto, conversación, productos, fechas, recibos y comandos no se reutilizan en otro scope.

Install/resume y reset son transacciones exactas de `app/local-store.ts`. Un registro lifecycle con generación cerca las pestañas: reset elimina solo agentes, memoria, actividades y outbox del UUID reservado; una escritura stale posterior falla, y un reset stale no puede borrar una sesión nueva. El tombstone no es una ruta genérica de borrado. Export usa el transporte PWA existente con el perfil demo y el nombre de espacio rotulado; restore de ese archivo no se ofrece como espacio real. Fiado, correcciones, impuestos/SII, custodia y gobernanza quedan fuera; no se inventa el comando público compensatorio que aún falta.

El guion de investigación sin telemetría ni datos personales está en [`synthetic-evaluation.md`](synthetic-evaluation.md).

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

## Evolución browser-local y ciclo de la PWA

`app/local-migrations.ts` es el único dueño de versión browser-local. El nombre físico histórico sigue siendo `rutbusiness-local-v1`; el número monotónico actual es IndexedDB 3. Su inventario es explícito:

- v1: stores `state` (un snapshot visible completo) y `outbox` (comandos económicos/control con idempotencia);
- v2: añade `meta`, ordinal FIFO y coordinadores `drain:<profile>` con fence/pending del scheduler;
- v3: conserva esos hechos, normaliza todo FIFO legado y añade `local-schema` más el journal `schema-migration:2:3`.

El paso v1→v2 y el paso v2→v3 están codificados en orden, no descubiertos por un framework. Antes de tocar la forma, el owner valida el contrato viejo completo y calcula un SHA-256 canónico con conteos de estado, economía/ACK, agentes/cambios/grants/presupuestos, memoria, outbox, scheduler y metadata allowlisted de backup. v2→v3 publica primero un checkpoint `prepared`; el `versionchange` vuelve a calcularlo y transforma outbox+ordinal+journal `committed` en una sola transacción. Abort, excepción, cuota y crash dejan v2 y su checkpoint reintentable; pérdida de respuesta posterior al commit se reconoce al reabrir. Una versión futura falla como downgrade, sin reescritura.

El fallback `localStorage` mantiene el envelope compatible `rutbusiness.local.v2`: estado, outbox, ordinal y coordinadores. Bajo su Web Lock histórico, el mismo owner valida y publica un journal separado prepared→committed; nunca reescribe el envelope económico durante esa evolución. Sigue teniendo garantías de cuota/durabilidad inferiores a IndexedDB.

Cada conexión nueva cierra en `versionchange`; la autoridad durable y el versionchange serializan pestañas. Una pestaña con bundle viejo queda cercada por su apertura explícita de v2 después del commit. Un bloqueo espera un límite finito y pide en español cerrar otras pestañas; no elimina nada. Operaciones locales y backup/restore publican busy/idle por `BroadcastChannel`, sin datos de dominio.

`public/sw.js` copia primero assets ya cacheados a `rutbusiness-shell-v3`, por lo que un update descargado puede terminar offline. No usa `skipWaiting` en install. El cliente solo ofrece activación manual después del journal comprometido y de quiescer operaciones; el worker relee ese journal antes de aceptar el único mensaje de activación. Reload también es manual. Una ficha, transacción o backup en curso bloquea ambas; no hay auto-update forzado. El aviso accesible no roba foco, refluye en móvil y hereda reduced-motion. Si el navegador puede instalar (`beforeinstallprompt`), `app/pwa-install.ts` ofrece un control propio en español —no la infobar de Chromium—, descartable, oculto en modo standalone y mientras el aviso de actualización está activo. Google, sugerencia y sync dicen en español cuando hace falta red; el workbench local sigue funcionando.

## Informes locales del ledger aceptado

`app/local-report.ts` posee la única proyección browser-local de informe y CSV. Recibe un espacio y asignaciones autorizadas, descarta otros scopes antes de validar o contar y convierte en fuente económica solo actividades `confirmed` con ACK/recibo v1 completo y materialmente ligado. Pendientes `queued/error` se verifican contra su comando+ordinal FIFO y se muestran fuera de totales/export. La secuencia aceptada ordena el detalle; ocurrencia usa la fecha local guardada con la ficha bajo la zona IANA visible. V1 no inventa `recorded_at`, confirmer ni compensación.

La aritmética usa decimal canónico+`BigInt`: ingreso=`sale+payment`, salida=`expense`, neto=ingreso−salida y `credit` queda como fiado sin caja. Dos SHA-256 distinguen ledger visible e informe filtrado. CSV/manifest tienen allowlist, orden fijo, UTF-8/CRLF, escape RFC 4180 y neutralización de fórmulas. La clasificación sintética cruza UI, filas, nombre y manifest. El detalle y el historial de comprobantes se paginan en bloques de 50; no hay dashboard ni virtualización. Es una vista secundaria local, no backup/restauración ni claim contable/tributario/SII/cloud/legal. Contrato, paginación y fixtures de escala: [`local-reports.md`](local-reports.md).

## Respaldo local de la PWA

`app/local-backup.ts` adapta el modelo browser existente —estado visible, outbox y ordinal durable de `app/local-store.ts`— a `rutbusiness.pwa-local-backup.v2`; no crea otro store ni un wire API. El bundle por espacio usa forma cerrada, CLP decimal-string, orden explícito, conteos, SHA-256 por sección, digest lógico y checksum completo. Allowlista actividad/propuestas, recibos/ACK/rechazos, idempotencia/FIFO, asignaciones/controles/presupuestos y memoria; excluye leases, caches, UI, sesión y credenciales. El reader conserva un adapter explícito para v1/schema local v2; fixtures golden de ambas versiones viven en `fixtures/pwa-backup/`. `app/local-backup-view.ts` es el dueño de la presentación: un archivo local de este espacio, no una copia en la nube; preview antes de escribir; fallos en español llano.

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
- **Runtime local:** owner único `app/local-migrations.ts`, operaciones coordinadas en `app/local-operation.ts`, `app/local-store.ts`, adapter cerrado `app/local-backup.ts`, presentación de Respaldo local en `app/local-backup-view.ts` y contrato v1 puro probado en `app/sync-contract.ts`.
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

- `app/`: experiencia PWA, outbox v1 y migración local explícita/journaled; nunca migración silenciosa destructiva.
- `contracts/`: contrato v2 cerrado, schemas, tipos y fixtures golden; única fuente wire.
- `crates/kernel`: decisión pura más aggregate v1 compatible para snapshots existentes.
- `crates/application`: orquestación candidata→port→publicación.
- `crates/api`: adapter HTTP v1 y port JSON local de durabilidad acotada.
- `crates/storage`: dos adapters conformes del port económico de aplicación; migraciones y gate RLS viven junto al adapter, sin activar `/api/v2`.
