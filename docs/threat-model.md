# Modelo de amenazas inicial

## Activos

Datos económicos, identidades, archivos del cuaderno, memoria de agentes, grants, recibos, credenciales y perfiles fiscales.

## Fronteras y controles implementados en fase 2

- **Duplicación/replay:** la clave idempotente se liga al comando completo. Un retry idéntico recibe exactamente el mismo evento/recibo; una clave reutilizada con otro payload o espacio recibe `409` y no escribe.
- **ACK falso, viejo o cruzado:** el cliente valida versión, espacio, clave, payload financiero, punteros evento/recibo y UUID antes de retirar la cola. La validación y el retiro vuelven a ocurrir dentro de la transacción local.
- **Corte durante upload:** la API persiste y sincroniza a disco antes del ACK. Si la respuesta se pierde, el outbox repite; si el commit local se interrumpe, el item permanece. La aceptación idempotente impide un segundo evento monetario.
- **Fuga entre espacios:** eventos, recibos, índices de outbox, endpoint de reconciliación y grants tienen scope de espacio. Pruebas negativas verifican que cola, ledger y grant de un espacio no crucen al otro.
- **Divergencia:** se compara la secuencia confirmada por espacio y se reportan faltantes/desconocidos. No hay last-write-wins, merge silencioso, edición ni borrado de ledger.
- **Falla de persistencia API:** el engine vivo solo se reemplaza después de archivo temporal + `fsync` + rename + `fsync` del directorio. Sin commit durable no hay ACK.
- **Agente sobreactuando:** proposal visible, confirmación humana, grant compuesto, monto CLP positivo y recibo son obligatorios.

## Riesgos abiertos y límites honestos

- El snapshot es una sola copia local. Borrado, corrupción, rollback del volumen o dos procesos escribiendo el mismo archivo no están tolerados ni se llaman backup.
- La API local no autentica personas/dispositivos, usa grants demo estáticos y CORS permisivo. Debe permanecer en loopback; exponerla a una red rompería el modelo de confianza.
- `localStorage` solo se usa como envelope coherente cuando el navegador no ofrece IndexedDB; tiene garantías de cuota/durabilidad inferiores. Un error de escritura se presenta como error y no como guardado.
- La reconciliación detecta pero deliberadamente no repara divergencia financiera. Reparación/importación requiere una decisión humana y un comando append-only futuro.
- **Prompt injection en adjuntos:** contenido no confiable nunca debe conceder tools ni cambiar políticas (adjuntos aún no ejecutan acciones).
- **Pérdida del teléfono, XSS y sesión:** cifrado local, passkeys, dispositivos revocables, CSP completa y recuperación siguen pendientes.
- **RUT como contraseña:** prohibido; el RUT solo identifica un perfil fiscal opcional.

## Gates antes de piloto

Autenticación y autorización reales, RLS, cifrado, CSP de despliegue, rotación de sesiones, exportación completa, backup y restore ensayados, borrado de claves, auditoría sin PII y revisión de Ley 21.719/SII con asesor competente.
