# RutBusiness Libre

Un espacio local-first para que cualquier persona organice sus negocios, proyectos y agentes sin convertir su trabajo en un dashboard contable.

## Estado

Fases 1, 2 y 3 ejecutables, más contratos y persistencia opt-in de fase 4 (sin activar cloud):

- experiencia web/PWA móvil y accesible;
- múltiples espacios y agentes con contexto visible;
- venta, fiado, abono y gasto mediante revisión final editable, CLP entero estricto y medio de pago explícito (sin medio para fiado);
- guardado local y comando de outbox con el mismo payload económico en una sola transacción IndexedDB;
- reintento automático al volver la red y retiro de la cola solo después de validar un ACK `rutbusiness.sync.ack.v1` completo;
- reconciliación por `space_id` que denuncia divergencia y nunca mezcla actividad financiera con last-write-wins;
- Agent Studio para crear o elegir una asignación dentro de un espacio, revisar en lenguaje humano sus cuatro capacidades acotadas y confirmar revocaciones y límites;
- kernel Rust con CLP entero, ledger append-only, capacidades por `(space_id, agent_assignment_id)`, máximo entero por registro y número total de registros, todo aplicado antes de ejecutar;
- recibos auditables e idempotentes para cambios de control, aceptaciones y rechazos; memoria y actividad separadas por espacio y asignación;
- una cola local ordenada para movimientos y controles: una revocación offline llega al kernel antes de cualquier comando creado después de ella;
- API Axum versionada con estado JSON local, reemplazo atómico y `fsync` antes de responder cada ACK o rechazo durable;
- comportamiento `/api/v1` congelado por fixtures HTTP black-box, core de decisión puro y orquestación durable tras un port de aplicación;
- contratos wire v2 cerrados en `contracts/`: JSON Schema/OpenAPI, tipos estrictos Rust/TypeScript y corpus golden común para canonicalización y SHA-256. No existen rutas `/api/v2` activas en este slice;
- un port económico v2 con adapters conformes SQLite/PostgreSQL, migraciones append-only, ACK/feed atómicos y PostgreSQL con roles mínimos más `FORCE RLS` por espacio y asignación. Es una biblioteca opt-in: la PWA y `/api/v1` continúan usando el comportamiento local anterior;
- export local determinista del corpus SQL v2 y restore transaccional ensayado a SQLite/PostgreSQL vacíos, con CLI sin overwrite y bundle digest-bound;
- evolución browser-local explícita v1→v2→v3 bajo un único owner: preflight del contrato viejo, SHA-256/conteos, journal prepared/committed, transacción IndexedDB, retry acotado, fencing de pestañas y rechazo seguro de downgrade; el service worker espera readiness durable y activación/reload manual;
- **Respaldo local** secundario en la PWA: writer v2, reader v1/v2 con adapters y goldens, export manual del espacio activo y restore guardado solo en un perfil local vacío, con validación previa, preview, transacción IndexedDB y prueba de digest. No incluye custodia, upload, agenda, réplica ni cifrado;
- recorrido sintético opcional desde el estado vacío, siempre marcado **Datos ficticios / demostración**, con seed determinista aislado, venta revisada/recibo append-only, propuesta acotada, export local rotulado, salida/reanudación y reset cercado por generación. Nunca entra al drain de red ni sustituye el uso normal;
- ruta secundaria **Informes**: un informe local sobrio del ledger económico aceptado, con filtros inclusivos/clock visible, fórmulas enteras CLP, desglose, secuencia+digest, detalle y drill-down. Exporta CSV UTF-8 determinista más manifest; pendientes quedan fuera de totales. No es dashboard, estado contable, declaración tributaria, registro SII, auditoría, analítica cloud ni archivo legal.
- **Iniciar sesión con Google** como control primario del encabezado de la portada: identidad de navegador para la persona que usa el dispositivo, con client id público, perfil guardado solo en `localStorage` y cierre de sesión explícito. No la verifica ningún servidor de RutBusiness y no autoriza sincronización cloud, piloto Chile, SII ni capacidades del ledger: el workbench funciona igual sin cuenta. Detalle y límites en [`docs/google-signin.md`](docs/google-signin.md).

La confirmación remota de `/api/v1` significa que la API local persistió el evento en su archivo; no significa backup cloud. `RUTBUSINESS_DATA_FILE`, el bundle SQL v2 y el JSON de la PWA son transportes distintos y no se importan entre sí. El JSON PWA cubre los hechos browser-locales allowlisted del espacio; no cubre el archivo del servidor. El proceso v1 puede reiniciarse conservando idempotencia si vuelve a usar su mismo archivo. Estas copias manuales locales no son backup continuo, disaster recovery ni archivo legal/tributario, y no están cifradas.

## Ejecutar el loop completo

```bash
npm install
RUTBUSINESS_DATA_FILE=./rutbusiness-api-state.json cargo run -p rutbusiness-api
```

En otra terminal:

```bash
NEXT_PUBLIC_SYNC_API_URL=http://127.0.0.1:8080 npm run dev
curl http://127.0.0.1:8080/health
```

Para habilitar el botón de Google agrega `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (client id **web** público, terminado en `.apps.googleusercontent.com`, con este origen entre los orígenes JavaScript autorizados). Sin la variable el botón se muestra igual y explica en pantalla qué falta. El client *secret* no se usa y no debe llegar al bundle del navegador; ver [`docs/google-signin.md`](docs/google-signin.md).

La API escucha solo en `127.0.0.1:8080`. Los dos espacios y tres asignaciones iniciales se declaran en `crates/api/src/main.rs`; después, sus políticas se cambian mediante `/api/v1/agent-controls` y quedan en el snapshot durable. `rutbusiness-api-state.json` es estado operativo local, no un backup.

El proyecto soporta Node `>=22.13`. Las versiones de Cloudflare/Vite y Wrangler están fijadas a la línea verificada que instala el binario precompilado de `sharp`; no se desactivan scripts de instalación.

## Verificar

```bash
npm run lint
npm test
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
# Gate separado, destructivo solo sobre su contenedor efímero:
# incluye RLS y drill PostgreSQL → PostgreSQL/SQLite.
./scripts/test-postgres.sh

# Tier reducido y gate completo reproducibles (máximo 8 workers):
npm run conformance:local
npm run conformance:full
```

`conformance:local` declara explícitamente que no verifica PostgreSQL. `conformance:full` ejecuta web/Rust independientes en paralelo y luego, sin competir por memoria, el contenedor PostgreSQL/RLS obligatorio y los reportes de escala SQLite/PostgreSQL; una base ausente es fallo, no skip. Seeds, replay, escalas, métricas y envelopes generosos: [`docs/conformance.md`](docs/conformance.md).

`npm test` cubre migraciones IndexedDB/localStorage con seeds y fallas en cada límite, carreras multi-tab, cuota/corrupción/downgrade, interrupción del service worker y compatibilidad golden v1/v2 del backup. También cubre fixtures CLP compartidos con Rust, el corpus golden v2 de aceptación/rechazo/digest, formas rechazadas, intención ambigua, medio de pago, recarga de IndexedDB, enqueues simultáneos con barrera, ordinal FIFO con UUID invertidos en IndexedDB/fallback, ACK/error duplicado, pedido durante drenaje, fencing/takeover, timeout de conciliación, resultados mixtos, aislamiento por espacio/asignación y memoria namespaced. También prueba round-trip/corrupción/tampering/rollback del respaldo PWA, su diálogo móvil accesible y operación sin red; los goldens de informe cubren CLP grande, fórmulas exactas, bindings alterados, compensaciones, FIFO/timezone/scope, CSV hostil, offline/multitab y equivalencia tras restore; construye Nitro/Vercel y verifica SSR, enrutamiento y assets críticos. Rust repite el corpus v2 y cubre el fixture HTTP v1, decisiones puras con IDs/secuencia/tiempo/autorización/persistencia suministrados, grants/revocación, presupuestos, recibos estables, retry duplicado, aislamiento, reconciliación estructural de solo lectura y reinicio con el mismo archivo. El crate de storage ejecuta siempre corpus y restore drill SQLite; `./scripts/test-postgres.sh` repite con PostgreSQL 17 efímero, compara el corpus lógico entre motores y ejecuta las pruebas negativas de roles/`FORCE RLS`. No se considera verificado PostgreSQL si se omite ese comando.

- Fallas reproducibles, concurrencia, tiers y reporte de escala: [`docs/conformance.md`](docs/conformance.md).
- Operación, formato, compatibilidad y recuperación/rollback sin borrado de upgrades y export/restore: [`docs/backup-restore.md`](docs/backup-restore.md).
- Guion/checklist de evaluación sintética sin telemetría ni datos personales: [`docs/synthetic-evaluation.md`](docs/synthetic-evaluation.md).
- Fuente, fórmulas, filtros, columnas CSV, digest, paginación acotada y fixtures sintéticos de escala: [`docs/local-reports.md`](docs/local-reports.md).
- Activación, roles, migración, límites, prueba y rollback PostgreSQL: [`docs/postgresql.md`](docs/postgresql.md).
- Modelo local, contrato de sugerencia, límites y frontera con el kernel: [`docs/agent-suggest.md`](docs/agent-suggest.md).

## Desplegar la web en Vercel

La forma soportada más pequeña es vinext con su adaptador Nitro oficial. Vercel sirve los assets estáticos primero y envía las rutas de aplicación a una única función SSR. El worker de Cloudflare y los comandos locales no cambian.

```bash
vercel link
# Solo si existe una API Rust separada y alcanzable desde el navegador:
vercel env add NEXT_PUBLIC_SYNC_API_URL preview
vercel env add NEXT_PUBLIC_SYNC_API_URL production
vercel env add NEXT_PUBLIC_GOOGLE_CLIENT_ID preview
vercel env add NEXT_PUBLIC_GOOGLE_CLIENT_ID production

vercel deploy                 # preview
curl -I https://URL-DEL-PREVIEW/
curl -I https://URL-DEL-PREVIEW/manifest.webmanifest
curl -I https://URL-DEL-PREVIEW/sw.js
vercel deploy --prod          # después de verificar el preview
```

`NEXT_PUBLIC_SYNC_API_URL` se incorpora al bundle web al construir y debe ser el origen HTTPS absoluto, sin ruta final, de un servicio que implemente `POST /api/v1/commands`, `POST /api/v1/agent-controls` y `POST /api/v1/spaces/{space_id}/reconciliation`, permita CORS desde el dominio web y conserve su `RUTBUSINESS_DATA_FILE`. La API actual escucha en loopback, así que alojarla por separado exige un host persistente con TLS/reverse proxy hacia ese proceso. Aun con políticas durables mantiene un único archivo sin autenticación ni réplica; el CLI SQL v2 no restaura ese archivo. No es un backup cloud ni un límite de seguridad apto para producción.

Si no existe ese servicio, no configures la variable. La PWA sigue funcionando local-first y muestra explícitamente que los registros quedan solo en el dispositivo, en vez de intentar silenciosamente el localhost de quien la visita. `.vercel`, `.env*`, tokens e identificadores de cuenta permanecen fuera de Git.

## Principios

- Cuenta → múltiples espacios → múltiples agentes.
- El RUT es un perfil fiscal opcional, nunca una contraseña ni raíz del modelo.
- Modelos proponen; comandos Rust deterministas ejecutan.
- Dinero sin `float`, confirmación humana y recibo auditable.
- Datos y permisos aislados por espacio.
- Core gratuito, exportable y sin monetización de datos.

Licencia prevista para el core: AGPL-3.0-or-later. Antes de distribución pública debe añadirse el texto de licencia y completar la revisión legal.
