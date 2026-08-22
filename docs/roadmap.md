# Roadmap por evidencia

1. **Constitución y slice local — implementado:** dos espacios, agentes separados, venta/fiado/abono/gasto con preview y comprobante local.
2. **Offline real — implementado:** commit atómico estado+outbox, clave estable, ACK v1 validado, retry sin doble evento, persistencia API a disco antes del ACK, reinicio con el mismo archivo, reconciliación divergente por espacio y UI explícita. Las pruebas de recarga, offline/online, red/timeout, ACK inválido, interrupción, duplicado y reinicio son parte de los comandos de verificación. “Confirmado por servidor” no significa backup cloud.
3. **Control de agentes — implementado:** Agent Studio móvil para crear/seleccionar una asignación por espacio, explicar cuatro capacidades, previsualizar y confirmar grants/revocaciones y dos presupuestos enteros. Kernel y API aplican scope compuesto, máximo CLP por registro y total de registros antes de ejecutar; cambios y rechazos tienen recibos idempotentes durables. La outbox mixta preserva orden offline, y memoria/actividad/recibos están aislados por espacio y asignación con pruebas de cruce y recarga.
4. **Cloud seguro — no iniciado:** passkeys, autorización, Postgres/RLS, sincronización multi-dispositivo, cifrado, exportación, backup y restore ensayado. Sustituirá el archivo único y los grants demo; hasta entonces no hay backup ni servicio multiusuario.
5. **Piloto Chile:** pruebas con feriantes y personas mayores; rutas tributarias explicables y handoff e-Boleta SII.
6. **Nodo soberano:** adapter local bajo el mismo contrato y suite de conformidad.

Cada fase debe entregar un loop humano completo. No se avanza si hay datos mezclados, estados offline ambiguos, mocks presentados como operaciones reales o restores sin probar.
