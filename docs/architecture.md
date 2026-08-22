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

## Capas actuales

- **Web/PWA:** React 19 + vinext, conversación namespaced, Agent Studio, preview/confirmación y estados local/cola/ACK/rechazo/error.
- **Runtime local:** `app/local-store.ts` y contrato puro probado en `app/sync-contract.ts`.
- **Kernel Rust:** tipos, invariantes, grants, ledger append-only, aceptación idempotente y receipts, sin dependencia HTTP.
- **API Rust:** Axum `/api/v1`, un mutex de proceso y snapshot JSON durable configurable con `RUTBUSINESS_DATA_FILE`.
- **Cloud (no implementado):** autenticación, PostgreSQL/RLS, réplica, cifrado, backups y restore pertenecen a fase 4.

## Contratos e invariantes ejecutables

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

- `app/`: experiencia PWA y outbox.
- `crates/kernel`: dominio puro y probado.
- `crates/api`: adaptador HTTP y persistencia acotada de fase 2.
- `crates/application`, `crates/storage-*`, `packages/contracts`: se crean solo cuando una fase posterior justifique adapters o clientes generados.
