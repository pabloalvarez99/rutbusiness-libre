# Exportación local y restore guardado

Hay dos adaptadores locales con el mismo contrato lógico estricto —scope cerrado, dinero canónico, conteos, SHA-256, validación completa y destino vacío— pero transportes honestamente distintos:

- la PWA escribe su estado browser-local como `rutbusiness.pwa-local-backup.v2` desde **Respaldo local** y lee además v1 mediante un adapter explícito;
- el storage SQL v2 opt-in usa `rutbusiness.backup-bundle.v2` y el CLI de este documento.

No son byte-idénticos ni importables entre sí: la PWA conserva conversaciones, propuestas revisadas, outbox y estado ACK v1 que no existen en el corpus SQL v2; SQL conserva historia/grants/feed v2 que la PWA no inventa. Ninguno es backup continuo, réplica, disaster recovery, archivo tributario/legal, cifrado, firma ni custodia cloud.

El CSV+manifest de **Informes** tampoco es un tercer backup: es una vista allowlisted y filtrada de eventos aceptados, sin outbox, políticas, memoria ni material suficiente para restore. No se importa. Su contrato está en [`local-reports.md`](local-reports.md).

## PWA: exportación y restore manual

La única entrada secundaria **Respaldo local** vive junto a espacios/agentes, no en un dashboard. La copia que ve la persona está en `app/local-backup-view.ts`: un control para guardar un archivo de este espacio en este dispositivo (no una copia en la nube) y un restore que muestra el resumen antes de escribir. Un archivo dañado, una versión que esta app no lee o un perfil que ya tiene datos se dicen en español llano; nunca hay overwrite silencioso. El writer sigue exportando el espacio activo a JSON determinista con campos cerrados, versión/canonicalización/esquema, CLP decimal-string, orden local/FIFO explícito, conteos, SHA-256 por sección, digest lógico y checksum de todo el archivo. Incluye actividades y propuestas confirmadas, medio de pago, recibos/ACK/rechazos, idempotencia/outbox y ordinal, asignaciones/políticas/cambios de control, presupuestos y memoria local del espacio. Solo usa esos campos de dominio: excluye leases de sync, caches, estado de modal/composer, sesiones, credenciales y secretos de aplicación.

El navegador crea primero un `Blob` completo y descarga un nombre seguro `rutbusiness-<espacio>-<fecha>.respaldo-local.json`. El archivo contiene datos privados del negocio y **no está cifrado**. No se sube, agenda ni custodia.

Restore lee y valida el archivo entero antes de escribir: forma/versiones/scope, nombres sin traversal, IDs únicos, dinero/medios/revisiones, ACK/secuencias/FIFO, idempotencia ligada al payload, conteos y todos los digests. La vista previa muestra espacio, fecha, si esta app entiende el archivo, integridad y conteos, sin nombres de protocolo; luego exige confirmar que el perfil está vacío. La transacción IndexedDB (o el único envelope fallback) solo publica estado+outbox+ordinal si el perfil local está genuinamente vacío. Un perfil ocupado siempre falla: no hay overwrite ni merge. Tras commit relee el adapter y compara el digest lógico con la fuente. Todo funciona sin red.

Un error de archivo o de escritura deja los hechos previos intactos y se informa en español llano (archivo dañado, versión ilegible, perfil no vacío). Para repetir un restore, usar otro perfil/navegador local vacío; borrar datos existentes no forma parte de este flujo.

La demostración sintética reutiliza solo el **export** por espacio. Su `space.name` y la UI contienen literalmente `Datos ficticios / demostración`, su `profile_id` es el perfil reservado y el bundle incluye únicamente actividad, agente, memoria y outbox de ese UUID. El reader permite la barra solo dentro de esa frase fija y mantiene el rechazo de cualquier otra barra, `..` o nombre tipo ruta. La UI demo no ofrece restore: su operación reversible soportada es el reset transaccional exacto del scope demo, no borrar un perfil ni mezclarlo con un espacio real.

## Compatibilidad PWA y fixtures golden

La matriz es cerrada y vive en `LOCAL_BACKUP_COMPATIBILITY`:

- reader actual acepta `rutbusiness.pwa-local-backup.v1` únicamente con `rutbusiness.pwa-local-state.v2`; lo valida bajo sus digests originales y adapta en memoria al esquema actual antes de abrir la transacción;
- reader/writer actual usa `rutbusiness.pwa-local-backup.v2` únicamente con `rutbusiness.pwa-local-state.v3`;
- cualquier versión futura, versión saltada o pareja protocolo/esquema cruzada falla antes de mutar;
- el reader v1 anterior exige literalmente protocolo v1, por lo que encuentra un v2 y lo rechaza antes de restore: no intenta importar secciones parcialmente.

`fixtures/pwa-backup/rutbusiness.pwa-local-backup.v1.json` y `rutbusiness.pwa-local-backup.v2.json` son los goldens de todas las versiones soportadas. El test restaura v1, vuelve a exportar v2 y prueba equivalencia del digest lógico adaptado.

## Recuperación segura de una actualización PWA

1. Antes de activar cuando sea posible, descarga una copia local verificada de cada espacio y conserva los archivos originales privados. El writer pasa por el mismo reader estricto antes de ofrecer la descarga; una verificación adicional puede hacerse seleccionando el archivo hasta ver checksum correcto, sin confirmar restore.
2. Termina la ficha o backup abierto. Si aparece el aviso de pestaña stale, cierra solo las otras pestañas de RutBusiness y pulsa **Volver a intentar**. No borres datos del sitio, IndexedDB, localStorage ni caches para “desbloquear”.
3. Si la activación o reload se interrumpe, abre de nuevo la versión actual y deja que el journal determine `not-started`, `prepared` reintentable o `committed`. Reintenta hacia adelante; no despliegues un cliente anterior para escribir sobre schema v3.
4. Si preflight denuncia corrupción, deja de registrar movimientos en ese perfil y conserva el perfil/directorio del navegador completo y los backups originales. No uses DevTools para editar filas ni elimines la base. Recupera con código actual restaurando un backup verificado en un perfil/navegador local nuevo y vacío.
5. Si hace falta retirar visualmente un release, se puede volver a servir el asset anterior, pero ese cliente debe permanecer sin escribir si rechaza la versión local nueva. El rollback de datos soportado es volver a una fuente local intacta o restaurar un archivo verificado en destino vacío; nunca downgrade rewriting, overwrite, merge, database deletion ni rollback automático.

Los caches del service worker no contienen la historia económica autoritativa. Eliminarlos tampoco es un procedimiento de recuperación de datos y puede empeorar la operación offline. Un backup manual sigue siendo una sola copia local sin cifrar, no nube.

## SQL v2: contrato de bundle

El único formato SQL es `rutbusiness.backup-bundle.v2`, serializado como JSON UTF-8 determinista y normalmente nombrado `*.rbbundle`. Su manifest cerrado `rutbusiness.export-manifest.v2` fija:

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
