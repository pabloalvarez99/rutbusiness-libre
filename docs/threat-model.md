# Modelo de amenazas inicial

## Activos

Datos económicos, identidades, archivos del cuaderno, memoria de agentes, grants, recibos, credenciales y perfiles fiscales.

## Fronteras y controles implementados en fases 2 y 3

- **Duplicación/replay:** la clave idempotente se liga al comando completo. Un retry idéntico recibe exactamente el mismo evento/recibo; una clave reutilizada con otro payload o espacio recibe `409` y no escribe.
- **ACK falso, viejo, duplicado o cruzado:** el cliente valida versión, espacio, clave, payload financiero, punteros evento/recibo y UUID antes de retirar la cola. La validación y el retiro vuelven a ocurrir dentro de la transacción local; un ACK repetido es no-op y un error tardío no puede degradar un confirmado ni dejar `error` sin outbox.
- **Corte durante upload:** la API persiste y sincroniza a disco antes del ACK. Si la respuesta se pierde, el outbox repite; si el commit local se interrumpe, el item permanece. La aceptación idempotente impide un segundo evento monetario.
- **Fuga entre espacios o asignaciones:** eventos y recibos económicos llevan ambos IDs; capacidades, memoria, actividad de control y rechazos usan `(space_id, agent_assignment_id)`. La conversación local usa la misma clave compuesta. Pruebas negativas cruzan cada dimensión de forma independiente.
- **Divergencia:** cliente y API rechazan estructura inválida, secuencia no creciente y duplicados; luego comparan por espacio y reportan faltantes/desconocidos consistentes. La conciliación tiene timeout, es de solo lectura y no hace last-write-wins, merge silencioso, edición ni borrado de ledger.
- **Falla de persistencia API:** el engine vivo solo se reemplaza después de archivo temporal + `fsync` + rename + `fsync` del directorio. Sin commit durable no hay ACK.
- **Fundación SQL opt-in:** el port v2 acopla comando, contador de presupuesto, evento append-only, recibo, ACK y feed en una transacción. PostgreSQL usa una role runtime sin privilegios heredados; cada transacción hace `SET LOCAL ROLE` y contexto autenticado. `FORCE RLS` en todas las tablas impide cruces de espacio/agente aun sin `WHERE`, y triggers rechazan mutación/borrado económico. El corpus compartido cubre replay, orden, scope, ACK y reinicio en SQLite/PostgreSQL; probes PostgreSQL cruzan lecturas y escrituras raw.
- **Bundles/restore locales:** SQL mantiene paths/objetos cerrados, tamaño/conteo/SHA-256 y root digest con destino vacío, transacción y publicación `0600`+`fsync` sin reemplazo. La PWA usa forma cerrada por espacio, conteos, SHA-256 por sección, digest lógico/checksum completo, preview y confirmación; valida scope, IDs, economía, revisión, ACK/secuencias/FIFO e idempotencia antes de una única transacción IndexedDB. Ambos allowlistan dominio y no ofrecen merge/overwrite; sus transportes no son intercambiables. Límites: [`backup-restore.md`](backup-restore.md).
- **Cortes y carreras reproducibles:** seeds de conformidad interrumpen cada límite durable SQL/bundle y reabren el destino real. Antes del commit exigen ausencia total; después del commit exigen replay del ACK original sin duplicar. Escritores/lectores concurrentes prueban FIFO por cola, paginación, ACK y RLS sin filtros; scheduler, backoff y conexión tienen finales acotados. Alcance y límites: [`conformance.md`](conformance.md).
- **Agente sobreactuando:** proposal visible y confirmación humana siguen obligatorios. El kernel deriva la capacidad requerida, exige el grant compuesto y comprueba máximo CLP por registro y contador total antes de tocar el ledger.
- **Concurrencia local y revocación fuera de orden:** enqueues stale de dos pestañas se serializan mediante read-modify-write y reciben un ordinal monotónico durable, independiente de reloj/UUID. Un lease cercado deja un solo dueño por perfil, permite takeover y registra pedidos pendientes. Controles y movimientos comparten el FIFO; el drenaje se detiene en la primera falla para que ningún comando adelante una revocación.
- **Rechazo ambiguo o repetido:** permisos ausentes y presupuestos excedidos producen recibos durablemente auditables. Están ligados a comando, espacio y asignación; retries devuelven el mismo rechazo y no consumen presupuesto.
- **Cambio de política engañoso:** Agent Studio exige preview/confirmación, guarda el cambio y su comando atómicamente, y distingue “en cola” de “aplicado por servidor”. La UI deshabilita accesos revocados, pero la autoridad siempre es Rust.

## Riesgos abiertos y límites honestos

- El snapshot JSON v1 del servidor sigue siendo una sola copia fuera de los bundles SQL/PWA. El JSON manual de la PWA solo cubre el espacio browser-local elegido. Borrado, corrupción o rollback externos no están tolerados. Tanto `.rbbundle` como `.respaldo-local.json` son copias locales sin cifrar: no aportan por sí solos retención, réplica ni recuperación ante pérdida simultánea.
- La API local no autentica personas/dispositivos y usa CORS permisivo. Las asignaciones demo ya tienen políticas mutables y durables, pero cualquiera con acceso al loopback podría cambiarlas. Exponer la API a una red rompería el modelo de confianza. El adapter PostgreSQL no está conectado a esa API ni hace segura su exposición.
- `localStorage` solo se usa como envelope coherente cuando el navegador no ofrece IndexedDB; tiene garantías de cuota/durabilidad inferiores. Un error de escritura se presenta como error y no como guardado.
- La reconciliación detecta pero deliberadamente no repara divergencia financiera. Reparación/importación requiere una decisión humana y un comando append-only futuro.
- **Prompt injection en adjuntos:** contenido no confiable nunca debe conceder tools ni cambiar políticas (adjuntos aún no ejecutan acciones).
- **Pérdida del teléfono, XSS y sesión:** cifrado local, passkeys, dispositivos revocables, CSP completa y recuperación siguen pendientes.
- **RUT como contraseña:** prohibido; el RUT solo identifica un perfil fiscal opcional.

## Gates antes de piloto

Autenticación y autorización reales, CSP de despliegue, rotación de sesiones, cifrado/custodia, réplica y recuperación operativa del producto completo (incluidos IndexedDB y v1), borrado de claves, auditoría sin PII y revisión de Ley 21.719/SII con asesor competente. RLS y el restore drill SQL v2 son evidencia parcial, no sustituyen esos gates.
