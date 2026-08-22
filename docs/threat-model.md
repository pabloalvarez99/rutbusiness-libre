# Modelo de amenazas inicial

## Activos

Datos económicos, identidades, archivos del cuaderno, memoria de agentes, grants, recibos, credenciales y perfiles fiscales.

## Fronteras y controles

- **Fuga entre espacios:** scope obligatorio en IDs, grants compuestos, RLS y pruebas negativas.
- **Agente sobreactuando:** tools estrechas, preview expirable, confirmación humana, límites monetarios y recibo.
- **Prompt injection en adjuntos:** contenido no confiable nunca concede tools ni cambia políticas.
- **Duplicación offline:** outbox durable, clave idempotente estable y ACK explícito; nunca last-write-wins para dinero.
- **Pérdida del teléfono:** cifrado local, passkeys, dispositivos revocables y recuperación separada.
- **XSS/service worker:** CSP en despliegue, sin HTML arbitrario, cache same-origin y versiones de cache revocables.
- **RUT como contraseña:** prohibido; el RUT solo identifica un perfil fiscal opcional.
- **Normativa obsoleta:** reglas con fuente oficial, `valid_from`, revisión y handoff humano.

## Gates antes de piloto

Pruebas de aislamiento, restore real, exportación completa, rotación de sesiones, borrado de claves, auditoría sin PII y revisión de Ley 21.719/SII con asesor competente.
