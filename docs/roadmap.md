# Roadmap por evidencia

1. **Constitución y slice local — implementado:** dos espacios, agentes separados, venta/fiado/abono/gasto con preview y recibo.
2. **Offline real — en progreso:** IndexedDB transaccional y outbox implementadas; faltan ACK cloud, reconciliación y pruebas de cortes/reinicios sin pérdida ni duplicación.
3. **Control de agentes:** Agent Studio mínimo, grants revocables, budgets y memoria namespaced.
4. **Cloud seguro:** passkeys, Postgres/RLS, sincronización, exportación, backup y restore ensayado.
5. **Piloto Chile:** pruebas con feriantes y personas mayores; rutas tributarias explicables y handoff e-Boleta SII.
6. **Nodo soberano:** adapter local bajo el mismo contrato y suite de conformidad.

Cada fase debe entregar un loop humano completo. No se avanza si hay datos mezclados, estados offline ambiguos, mocks presentados como operaciones reales o restores sin probar.
