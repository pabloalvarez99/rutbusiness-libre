# Conformidad de fallas, concurrencia y escala

Esta capa convierte cortes y carreras en regresiones reproducibles sobre los ports reales de aplicación y persistencia. No activa `/api/v2`, no conecta la PWA al storage SQL y no cambia lo que significa un ACK. Tampoco es un framework general de chaos: `ConformanceFault` es una costura estrecha, de un solo disparo, usada únicamente por estas pruebas.

## Qué se inyecta y qué se exige

Cada seed selecciona un checkpoint determinista. El error imprime `seed` y la traza mínima. Antes del commit, el drop de la transacción debe dejar cero hechos visibles; después del commit, la llamada puede fallar pero el retry debe recuperar el ACK original. La matriz cubre antes/después de:

- decisión pura de dominio;
- registro idempotente del comando;
- evento económico;
- ACK durable del comando;
- publicación de secuencia en `change_feed`;
- commit económico completo;
- persistencia y commit del ACK de consumidor;
- publicación durable del nombre final del bundle;
- commit de restore.

Después de cada corte se descarta el adapter, se abre otra conexión al mismo archivo/base y se prueba: un solo evento, mismo resultado al replay, conflicto con payload cambiado, secuencias contiguas, ACK monotónico y corpus de restore completamente presente o completamente ausente. `RUTBUSINESS_CHAOS_SEED` reduce la matriz Rust a un seed impreso, por ejemplo:

```bash
RUTBUSINESS_CHAOS_SEED=1211 cargo test -p rutbusiness-storage \
  --test sqlite_conformance sqlite_replays_every_seeded_economic_fault_without_loss_or_duplication \
  -- --nocapture

# Dentro del contenedor efímero del gate PostgreSQL:
RUTBUSINESS_CHAOS_SEED=3611 ./scripts/test-postgres.sh
```

Las pruebas concurrentes ejecutan colas FIFO independientes como pestañas sobre varios agentes y espacios. Escritores y lectores comparten el adapter real; comprueban FIFO dentro de cada cola lógica, páginas parciales con cursor creciente, replay simultáneo, ACKs concurrentes sin regresión y ausencia de datos de otro scope. PostgreSQL además lee cada tabla runtime sin `WHERE`: `FORCE RLS` debe reducir el resultado al espacio y asignación autenticados, y los inserts/updates cruzados siguen fallando.

El scheduler web usa reloj/sleep inyectables, backoff exponencial acotado y máximo de ocho pasadas por solicitud. Los tests virtuales prueban recuperación y agotamiento sin esperar tiempo real. Un timeout de reconciliación, conexión rechazada/deadline, página parcial, ACK stale o pass fallido siempre llega a un resultado finito; el trabajo no confirmado permanece en la outbox para una solicitud posterior.

## Tiers y paralelismo

Tier local reducido:

```bash
npm run conformance:local
```

Corre lint, contratos TypeScript, dinero, IndexedDB/fallback/outbox/scheduler, goldens de informe local/CSV, formato, clippy, Rust completo, SQLite chaos/restore y el reporte SQLite de 100 eventos. Las tres matrices independientes se lanzan en paralelo. Este tier **no verifica PostgreSQL** y su salida no debe presentarse como evidencia RLS.

Tier completo CI/operador:

```bash
npm run conformance:full
```

Corre en paralelo el gate web completo (build Cloudflare, build Vercel, navegador, informe offline/multitab y tests) y el gate Rust completo (format, clippy, contratos, API, SQLite, backup/restore y chaos). Después, sin competir por memoria, levanta PostgreSQL 17 efímero y ejecuta corpus, concurrencia, fallas, restore cross-engine, probes negativos RLS y reportes de escala para ambos motores. Docker/PostgreSQL ausente es error, nunca skip.

`RUTBUSINESS_CONFORMANCE_WORKERS` acepta 1–8 y también fija `CARGO_BUILD_JOBS`; el default 8 corresponde al host de 8 cores/24 GiB. PostgreSQL runtime conserva su pool 1–8 y SQLite una conexión escritora. No se ejecutan dos matrices PostgreSQL destructivas a la vez.

## Reporte y envelopes

El comando repetible reducido es:

```bash
npm run conformance:report
```

El tier completo ejecuta internamente el mismo binario para SQLite y PostgreSQL sobre 8 espacios, 32 agentes, 3.200 eventos y 8 workers. Mide throughput total, p50/p95/p99/máximo, `VmHWM`, conexiones, crecimiento de base, crecimiento WAL/sidecars y tamaño del bundle de un espacio. El reporte PostgreSQL exige `RUTBUSINESS_CONFORMANCE_ALLOW_RESET=1` además de las dos URLs y solo se usa contra la base desechable del script.

Evidencia del host de referencia (2026-08-22, Linux x86_64, i3-10105F de 8 CPU, 24 GiB, Node 26.7, Rust 1.98):

- SQLite full: 3.200 eventos en 5,27 s, 607 eventos/s, p99 15,7 ms, máximo 18,8 ms, HWM 30,4 MiB, crecimiento 33,6 MB, sidecars 4,4 MB, una conexión y bundle 1,85 MB.
- PostgreSQL full: 3.200 eventos en 6,82 s, 469 eventos/s, p99 24,4 ms, máximo 159,2 ms, HWM 27,9 MiB, crecimiento 19,3 MB, WAL 22,9 MB, 12 conexiones totales de prueba/administración/runtime y el mismo bundle de 1,85 MB. El pool runtime continúa limitado a ocho; el conteo de reporte incluye handles de operador y medición.

No hay piso de throughput: eso sería comparar hardware, no invariantes. Los envelopes son deliberadamente generosos y operativos: p99 15 s, HWM 2 GiB, 256 KiB de crecimiento de base por evento más 32 MiB, 256 KiB WAL por evento más 64 MiB, 128 KiB de bundle por evento más 8 MiB y hasta 12 conexiones totales del drill. Buscan detectar runaway, timeout roto, conexión sin límite o crecimiento de orden equivocado, no premiar microsegundos. Si fallan, se investiga la regresión; no se debilita una invariante ni se baja la escala para obtener verde.

## Ledger browser-local grande

Los fixtures sintéticos viven en `tests/large-ledger-fixtures.ts` (24, 10.000 y 25.000 eventos aceptados, más 8 pendientes). Cubren venta/gasto/fiado/abono, medios, timestamps idénticos, Unicode, recibos, idempotencia, compensaciones append-only y un scope oculto que no puede alterar digests. No se cargan en la PWA de producción.

Evidencia de este host (2026-08-23, Linux x86_64, i3-10105F de 8 CPU, 24 GiB, Chromium headless, Node 26):

- Antes de paginar el detalle: 10.000 eventos sintéticos pintaban ~290k nodos DOM, 9,8 s hasta el informe útil y una long task de 1,7 s. No se volvió a serializar el grafo CDP (`Runtime.getProperties`); esa API revienta en esta escala.
- Node, mismo fixture: derivación de referencia 271 ms y CSV 57 ms a 10k; con `yieldEvery: 250`, 376 ms y 95 ms y los mismos 4.175.671 bytes de CSV. Preparar el ledger cuesta 122 ms; reaplicar un filtro de tipo reusa esa preparación en 66 ms. Restore PWA del transporte local a 10k conservó el digest lógico.
- 25.000 eventos de dominio: 571 ms de derivación, 139 ms de CSV, ~105 MiB RSS extra. 50.000 duplicaría ese RSS sin una interacción de usuario nueva, así que no es fixture comprometido.
- Después en UI: el hilo visible muestra 50 comprobantes o 50 filas de informe por página; el DOM del detalle queda acotado a esa ventana. Referencia y lotes deben emitir los mismos totales CLP, orden, CSV y digests. El abort de un filtro no borra la outbox.

Estos números describen el camino sintético medido; no son umbrales de microsegundos ni una afirmación sobre datos reales. SQL v2 sigue usando los índices ya documentados en [`postgresql.md`](postgresql.md); no se añadió ninguno para esta escala browser-local.

## Límites honestos

La evidencia aplica al storage SQL v2 opt-in y a la outbox v1 probada por separado. No simula pérdida/corrupción del volumen, failover, dos procesos sobre el snapshot JSON v1, réplica ni disaster recovery. Los bundles siguen siendo exports locales sin cifrado/custodia. Ningún checkpoint añade endpoint, telemetría, servicio externo o claim cloud.
