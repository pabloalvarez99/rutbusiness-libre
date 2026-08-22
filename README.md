# RutBusiness Libre

Un espacio local-first para que cualquier persona organice sus negocios, proyectos y agentes sin convertir su trabajo en un dashboard contable.

## Estado

Fases 1 y 2 ejecutables:

- experiencia web/PWA móvil y accesible;
- múltiples espacios y agentes con contexto visible;
- venta, fiado, abono y gasto mediante preview y confirmación;
- guardado local y comando de outbox en una sola transacción IndexedDB;
- reintento automático al volver la red y retiro de la cola solo después de validar un ACK `rutbusiness.sync.ack.v1` completo;
- reconciliación por `space_id` que denuncia divergencia y nunca mezcla actividad financiera con last-write-wins;
- kernel Rust con CLP entero, ledger append-only, grants por espacio, idempotencia ligada al comando y recibos estables;
- API Axum versionada con estado JSON local, reemplazo atómico y `fsync` antes de responder el ACK.

La confirmación remota de este slice significa que la API local persistió el evento en su archivo; no significa backup cloud. No hay réplica, restore ensayado, autenticación ni almacenamiento multiusuario. El proceso puede reiniciarse conservando idempotencia si vuelve a usar el mismo `RUTBUSINESS_DATA_FILE`; perder o corromper ese único archivo queda fuera de esta fase y se muestra como error, nunca como datos respaldados.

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

La API escucha solo en `127.0.0.1:8080`. Sus grants UUID son los dos espacios y tres agentes de demostración declarados en `crates/api/src/main.rs`. `rutbusiness-api-state.json` es estado operativo local, no un backup.

## Verificar

```bash
npm run lint
npm test
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

`npm test` cubre recarga de IndexedDB, aislamiento de colas por espacio, falla de red, ACK malformado o ajeno, interrupción antes del commit local y reintento online. Rust cubre entrega duplicada, conflicto de clave, separación de ledgers, reconciliación divergente y reinicio de API usando el mismo archivo.

## Principios

- Cuenta → múltiples espacios → múltiples agentes.
- El RUT es un perfil fiscal opcional, nunca una contraseña ni raíz del modelo.
- Modelos proponen; comandos Rust deterministas ejecutan.
- Dinero sin `float`, confirmación humana y recibo auditable.
- Datos y permisos aislados por espacio.
- Core gratuito, exportable y sin monetización de datos.

Licencia prevista para el core: AGPL-3.0-or-later. Antes de distribución pública debe añadirse el texto de licencia y completar la revisión legal.
