# RutBusiness Libre

Un espacio local-first para que cualquier persona organice sus negocios, proyectos y agentes sin convertir su trabajo en un dashboard contable.

## Estado

Primer slice ejecutable:

- experiencia web/PWA móvil y accesible;
- múltiples espacios y agentes con contexto visible;
- venta, fiado, abono y gasto mediante preview y confirmación;
- IndexedDB transaccional, outbox durable, fallback local y estado de respaldo honesto;
- kernel Rust con CLP entero, ledger append-only, grants por espacio, idempotencia y recibos;
- API Axum versionada;
- constitución, arquitectura, threat model y roadmap en `docs/`.

La sincronización cloud aún no está implementada. “Pendiente de respaldo” significa exactamente eso; la interfaz no presenta un mock como respaldo real.

## Ejecutar

```bash
npm install
npm run dev
```

En otra terminal:

```bash
cargo run -p rutbusiness-api
curl http://127.0.0.1:8080/health
```

## Verificar

```bash
npm run lint
npm test
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Principios

- Cuenta → múltiples espacios → múltiples agentes.
- El RUT es un perfil fiscal opcional, nunca una contraseña ni raíz del modelo.
- Modelos proponen; comandos Rust deterministas ejecutan.
- Dinero sin `float`, confirmación humana y recibo auditable.
- Datos y permisos aislados por espacio.
- Core gratuito, exportable y sin monetización de datos.

Licencia prevista para el core: AGPL-3.0-or-later. Antes de distribución pública debe añadirse el texto de licencia y completar la revisión legal.
