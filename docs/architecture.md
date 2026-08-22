# Arquitectura

## Modelo canónico

`Account → Membership → Space → AgentAssignment → Thread / Domain data`

`BusinessProfile` y `FiscalProfile` son capacidades opcionales del espacio. Un `AgentProfile` puede reutilizarse, pero cada `AgentAssignment` crea un namespace independiente de memoria y grants.

## Fundación offline de fase 2

1. La persona edita y confirma en la ficha final el tipo, monto CLP canónico y medio de pago. Solo se aceptan enteros inequívocos (`4500`, `4.500`, `4 500`); un fiado lleva `payment_method: null` y los demás movimientos requieren una elección explícita. El navegador crea UUID estables para propuesta, actividad y `idempotency_key`.
2. IndexedDB escribe ese payload económico exacto en la actividad visible y el comando de outbox en la misma transacción `strict`. Si IndexedDB no existe, un único envelope de `localStorage` conserva ambos; un fallo de escritura no agrega la actividad a la UI.
3. Al estar online, el navegador entrega cada comando en orden. Fallas de red, timeout, respuestas no JSON y ACK inválidos conservan el item y dejan un error reintentable.
4. El kernel acepta una clave solo para el comando completo original. Una repetición idéntica devuelve el mismo evento y recibo; reutilizarla con otro payload o espacio produce conflicto.
5. La API clona el estado, ejecuta, escribe JSON temporal, hace `fsync`, renombra atómicamente y sincroniza el directorio antes de publicar `rutbusiness.sync.ack.v1`. Una falla durable no cambia el engine vivo ni produce ACK.
6. El navegador valida versión, `space_id`, clave y la tupla económica completa (`kind`, `amount`, `payment_method`) tanto en evento como en recibo. En una transacción guarda ambos, marca la actividad confirmada y luego elimina el item. Una interrupción antes de completar esa transacción deja el comando reintentable.
7. `POST /api/v1/spaces/{space_id}/reconciliation` compara la secuencia y la tupla económica de cada evento confirmado del cliente con la de ese espacio. Responde `in_sync` o `diverged` y enumera faltantes/desconocidos; no descarga, fusiona ni sobrescribe actividad financiera.

## Loop humano de fase 3: Control de agentes

1. Agent Studio opera sobre una asignación elegida en el espacio activo. Crear y editar usan un UUID estable generado por el cliente; nombre, capacidades y dos presupuestos enteros se muestran antes de confirmar.
2. El navegador escribe política visible, actividad de control y comando en la misma transacción de la outbox. Movimientos y controles comparten un orden durable por `queuedAt`: si una revocación se confirma offline, la API la recibe antes que un movimiento creado después. Una falla detiene el drenaje para preservar ese orden.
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
