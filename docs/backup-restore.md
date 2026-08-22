# Exportación local y ensayo de restore v2

Esta es una fundación operativa **local** para el storage SQL v2 opt-in. Exporta un espacio a un archivo, valida el archivo completo y lo restaura en un destino vacío. No conecta la PWA ni `/api/v1` al storage v2 y no cubre su snapshot JSON/IndexedDB. Tampoco es backup continuo, réplica, disaster recovery, archivo tributario/legal, cifrado, firma ni custodia cloud.

## Contrato de bundle

El único formato es `rutbusiness.backup-bundle.v2`, serializado como JSON UTF-8 determinista y normalmente nombrado `*.rbbundle`. Su manifest cerrado `rutbusiness.export-manifest.v2` fija:

- canonicalización y versión de contrato `rutbusiness.command.v2`;
- esquema lógico `rutbusiness.persistence.v1`;
- `account_id`, `space_id`, ID y fecha de exportación;
- primera/última secuencia y siguiente secuencia;
- conteos totales y por archivo;
- paths relativos, ordenados y únicos;
- tamaño y SHA-256 de cada archivo lógico;
- `root_digest`, SHA-256 del bundle lógico completo salvo el propio campo autorreferente.

Los siete archivos NDJSON tienen orden y forma canónica: espacio, asignaciones, historial de grants/presupuestos, comandos/idempotencia, eventos+recibos+ACK/feed, ACKs de consumidores y siguiente secuencia. SQLite y PostgreSQL producen exactamente ese corpus aunque sus columnas físicas difieran. `logical_corpus_digest` permite comparar el contenido sin incluir ID/fecha de la operación de exportación.

Objetos desconocidos, versiones incompatibles, rutas absolutas o con `..`, archivos ausentes/duplicados/desordenados, bytes NDJSON no canónicos, conteos/tamaños/digests distintos, truncación y scope distinto fallan antes de abrir el destino. El parser tiene límite operativo de 512 MiB por bundle en esta fase.

Solo se permiten campos de dominio explícitos. No hay tablas ni campos para secretos, sesiones, credenciales o claves privadas. Los `metadata_json` físicos todavía no tienen contrato seguro: deben ser exactamente `{}` o el export falla con `UnsafeMetadata`, en vez de arriesgar serializar contenido opaco.

## Construir la herramienta

```bash
cargo build --locked -p rutbusiness-storage --bin rutbusiness-backup
backup=./target/debug/rutbusiness-backup
space_id='0195f000-0000-7000-8000-000000009010'
export_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
created_at="$(date -u +'%Y-%m-%dT%H:%M:%S.000Z')"
```

El operador entrega `export_id` y `created_at` para que una misma fuente con los mismos parámetros produzca bytes idénticos. UUID y fecha son parte del manifest auditado.

## SQLite

`--database` es una base creada por `SqliteAdapter`, no `RUTBUSINESS_DATA_FILE` de `/api/v1`.

```bash
"$backup" export sqlite \
  --database ./rutbusiness-v2.sqlite3 \
  --space "$space_id" \
  --output ./space-2026-08-22.rbbundle \
  --export-id "$export_id" \
  --created-at "$created_at"

"$backup" restore sqlite \
  --database ./restore-drill-fresh.sqlite3 \
  --input ./space-2026-08-22.rbbundle \
  --expect-space "$space_id"
```

El source debe existir. El destino de restore **no debe existir**: el CLI lo reserva con permiso `0600` solo después de validar el bundle. Si conexión/migración/restore falla, elimina ese archivo nuevo y sus sidecars WAL/SHM. La biblioteca además rechaza cualquier tabla no vacía.

## PostgreSQL opt-in

La herramienta lee la URL administrativa existente solo desde `RUTBUSINESS_POSTGRES_ADMIN_URL`; nunca acepta URLs o contraseñas en argumentos. Export/restore necesita una role de mantenimiento que pueda leer/insertar bajo `FORCE RLS` (el gate usa su superusuario efímero). El login runtime sigue separado y no gana privilegios.

```bash
export RUTBUSINESS_POSTGRES_ADMIN_URL='postgres://...'

"$backup" export postgres \
  --space "$space_id" \
  --output ./space-2026-08-22.rbbundle \
  --export-id "$export_id" \
  --created-at "$created_at"

# Usar otra base/esquema rutbusiness recién migrado y vacío:
export RUTBUSINESS_POSTGRES_ADMIN_URL='postgres://...destino-vacio...'
"$backup" restore postgres \
  --input ./space-2026-08-22.rbbundle \
  --expect-space "$space_id"
```

El operador debe aplicar antes `0000_roles.sql` y `0001_persistence.sql` de [`postgresql.md`](postgresql.md) sobre el destino nuevo. El CLI no migra ni corrige un destino: después de validar el archivo abre una transacción serializable y comprueba que todas las tablas del esquema están vacías. No existe flag de overwrite, merge o cambio de espacio.

## Escritura atómica y permisos

El export escribe un temporal `.<nombre>.<uuid>.tmp` en el mismo directorio, aplica `0600`, hace `fsync`, crea el nombre final mediante hard-link sin reemplazo, elimina el temporal y sincroniza el directorio. Un nombre final existente siempre falla. El guard de cleanup intenta borrar el temporal ante cualquier error o interrupción manejada; después de un corte abrupto el operador puede borrar únicamente temporales con ese patrón tras comprobar que no hay proceso activo.

## Gate y restore drill

```bash
cargo test --workspace
./scripts/test-postgres.sh
```

El test SQLite exporta montos hasta `9007199254740991`, Unicode NFC, los tres medios de pago, fiado sin medio y cuatro asignaciones/grants; mantiene otro espacio fuera del bundle. Restaura a SQLite vacío, compara digest lógico y comprueba replay, conflicto por payload cambiado, feed/ACK monotónicos y rechazo de destino ocupado. También cubre corrupción, truncación, scope/versión incorrectos, duplicados, orden y traversal.

El gate PostgreSQL ejecuta el mismo drill: exporta PostgreSQL, restaura PostgreSQL y SQLite desde el único corpus, compara digests y repite las pruebas de idempotencia/reconciliación. Después corre sus probes `FORCE RLS`; no se puede afirmar soporte PostgreSQL omitiendo el contenedor.

La matriz de interrupción falla determinísticamente antes y después de publicar el nombre final del bundle y antes/después del commit de restore. Antes del límite no queda output ni fila parcial; después, una reapertura valida el bundle/corpus completo aunque la llamada original haya devuelto error. Los seeds y comandos de replay están en [`conformance.md`](conformance.md).

## Compatibilidad y rollback

- Reader actual: solo bundle v2 + contrato command v2 + persistence schema v1.
- Writer actual: exactamente esas versiones; no hay negociación ni migración silenciosa.
- Un bundle futuro incompatible debe fallar cerrado. Conservar el binario/commit que lo creó junto con una copia verificada hasta diseñar una migración explícita.
- Export es de solo lectura. Para revertir una activación, dejar de invocar el CLI y continuar con la fuente original.
- Restore fallido revierte todas las filas. En SQLite el CLI borra el archivo nuevo; en PostgreSQL queda el esquema vacío que el operador migró antes y no debe hacerse `DROP` durante un incidente.
- Para deshacer un restore exitoso, detener cualquier consumidor nuevo y volver a apuntarlo a la fuente original intacta. No borrar, truncar, importar encima ni “desrestaurar” eventos. Para repetir el drill, crear otro destino vacío.

Un bundle verificado sigue siendo una sola copia local sin cifrar. El operador decide almacenamiento, acceso físico, retención y copias; este proyecto no aloja, sube, agenda ni custodia nada.
