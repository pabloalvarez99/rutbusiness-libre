# Informes locales del ledger aceptado

**Informes** es una ruta secundaria de lectura de la PWA. La ficha y confirmación de movimientos sigue siendo el flujo principal. No hay dashboard, tarjetas de métricas, gráficos, contadores en vivo ni analítica remota.

Un **informe local** se basa en datos registrados localmente y únicamente incorpora a sus totales eventos económicos aceptados con un ACK y recibo materialmente ligados. No es un estado contable, declaración o presentación tributaria, registro SII, informe auditado, analítica cloud ni archivo legal. Tampoco acredita que los datos locales estén completos fuera del alcance visible.

## Fuente y aritmética

`app/local-report.ts` es el único owner de la proyección, fórmula, digest y CSV browser-local. Para el contrato browser v1:

- un movimiento `confirmed` entra solo si conserva evento, recibo, secuencia, IDs y bindings completos y `validateAck` los liga al tipo, CLP, descripción, persona y medio revisados;
- `queued` y `error` se muestran aparte en ordinal FIFO cuando todavía conservan su comando revisado; nunca entran en totales ni CSV;
- `denied` no es un evento económico aceptado y tampoco es un pendiente sin resolver;
- la hora de ocurrencia es `createdAt`, guardada localmente con la ficha. V1 no contiene una hora remota de aceptación, `server_confirmer_id` ni `compensates_event_id`, así que esos campos no se inventan;
- los registros aceptados se ordenan por secuencia. Hora o UUID nunca desempatan el ledger;
- cada CLP fuente es un decimal canónico positivo hasta `9007199254740991`; sumas y restas usan `BigInt`, no `float` ni acumulación `number`.

Fórmulas fijas:

```text
ingresos_clp = suma(sale) + suma(payment)
salidas_clp  = suma(expense)
neto_clp     = ingresos_clp - salidas_clp
fiado_clp    = suma(credit), sin movimiento de caja y fuera del neto
```

Un futuro adapter puede entregar una relación de compensación solo como otro evento aceptado que apunta a uno anterior. La relación se traza, pero ambos hechos permanecen intactos y cada evento participa según su propio tipo aceptado. La PWA v1 no ofrece hoy el comando público de corrección/reversa.

## Alcance, grants y filtros

La derivación recibe el espacio activo y una lista cerrada de asignaciones autorizadas. Filtra por ese scope **antes** de validar, contar, digerir u ordenar: datos de otro espacio o asignación no pueden cambiar errores, opciones, conteos, rango, digest, tiempo de trabajo o filas exportadas. El filtro de agente solo ofrece esa lista. La aceptación fuente ya representa la decisión de capacidad y presupuesto del kernel; una política posterior no reinterpreta historia aceptada. Un pendiente se rotula como no decidido y no se presenta como ingreso/salida.

Los filtros son:

- fecha local inicial y final, ambas inclusivas;
- zona IANA mostrada, tomada del reloj/zona del dispositivo y mantenida estable mientras está abierto el informe;
- medio `efectivo`, `transferencia`, `otro` o `sin_medio`;
- tipo `sale`, `credit`, `payment` o `expense`;
- asignación autorizada.

La fecha se obtiene formateando el instante UTC de ocurrencia en esa zona IANA; no se construyen límites aproximados de 24 horas. Si el ledger visible está incompleto o un binding falla, toda la derivación falla y oculta totales/export. Un espacio que nunca anotó dice en una sola frase que aún no hay movimientos; un período o filtro sin filas aceptadas dice que no hay movimientos aceptados en ese período. Ninguno presenta una tabla ni ceros como prueba de disponibilidad. La copia y el layout que una persona lee están en `app/local-report-view.ts`; las fórmulas, el digest y el CSV no salen de `app/local-report.ts`.

Cada resultado muestra el rango de secuencia filtrado, un SHA-256 del ledger aceptado visible y otro del informe (fuente + filtros + filas + fórmulas). Cambiar orden de entrada con la misma secuencia no cambia el resultado; cambiar un hecho fuente o filtro sí cambia el digest.

## CSV y manifest compañero

La exportación descarga dos archivos locales deterministas: `*.csv` y `*.manifest.json`. No usa red. El CSV es UTF-8 sin BOM, termina cada fila con CRLF, aplica escape RFC 4180 y ante texto que comienza con prefijo de fórmula (`=`, `+`, `-`, `@`, tab o retorno) antepone un apóstrofo. CLP y secuencias permanecen strings decimales canónicos.

Orden fijo de columnas:

1. `report_version`
2. `synthetic_data`
3. `space_id`
4. `sequence`
5. `event_id`
6. `receipt_id`
7. `idempotency_key`
8. `local_activity_id`
9. `event_type`
10. `movement`
11. `amount_clp`
12. `payment_method`
13. `occurred_at`
14. `accepted_at`
15. `agent_assignment_id`
16. `agent_name`
17. `confirmer_id`
18. `description`
19. `person`
20. `compensates_event_id`

Asignación/nombre se emiten solo para asignaciones del scope autorizado. `confirmer_id` queda vacío en el adapter v1 porque el evento aceptado actual no lo expone; no se rellena con identidad inferida. El manifest fija protocolo, clasificación sintética, espacio, filtros/clock, rango, fórmulas, totales, orden de columnas, conteo de filas, SHA-256 del CSV, digest del ledger y digest lógico del informe. Su propio `manifest_digest` cubre el manifest sin ese campo.

La allowlist no incluye conversaciones, memoria de agentes, errores ajenos al ledger, credenciales, sesiones, secretos, claves ni propuestas no aceptadas. CSV/manifest son una vista local y no sustituyen el JSON de **Respaldo local**, los bundles SQL v2 ni `RUTBUSINESS_DATA_FILE`; no se restauran.

## Demostración, accesibilidad y actualización

Todo informe derivado para el scope reservado conserva `synthetic_data: true`, el nombre de archivo `datos-ficticios-demostracion` y la advertencia visible **Datos ficticios / demostración**. Sus comandos locales todavía pendientes permanecen fuera de totales/CSV: la marca ficticia no autoriza presentarlos como aceptados.

El diálogo usa foco inicial/retorno, Escape, fondo inerte, controles de al menos 44 px, reflow estrecho/zoom, colores de sistema bajo forced-colors y reduced-motion. Los cambios de filtro anuncian concisamente resultado o error. Cada fila enlaza al comprobante/historial inmutable existente y mueve el foco allí sin animación.

Historiales grandes no virtualizan ni hacen scroll infinito. El detalle del informe, los pendientes y los comprobantes visibles usan páginas explícitas de 50 filas (`app/ledger-pagination.ts`) con botones, estado `aria-live` y `aria-posinset`/`aria-setsize`. El drill-down abre la página que contiene el comprobante y restaura el foco. Un abort de filtro cancela solo trabajo obsoleto; no descarta comandos pendientes.

La derivación se parte en preparación autorizada (validación, orden, digest de fuente) y proyección de filtros. Cambiar un filtro reutiliza la preparación. En el navegador se cede cada 250 registros; `yieldEvery: 0` conserva el camino de referencia síncrono usado por los goldens. Totales, orden, CSV y digests deben coincidir entre ambos.

La generación de archivos participa en `beginLocalOperation`, de modo que una activación PWA espera a que termine. BroadcastChannel vuelve a leer estado tras cambios de otra pestaña y recalcula con el mismo owner. Operación offline y equivalencia después de backup/restore están en las pruebas browser/domain.

## Verificación

```bash
node --experimental-strip-types --test tests/local-report.test.ts tests/ledger-pagination.test.ts tests/large-ledger.test.ts
node --test tests/local-report.browser.test.mjs
npm test
npm run conformance:full
```

El corpus cubre totales exactos y frontera CLP, bindings revisados alterados, compensaciones, timestamps idénticos/secuencia FIFO, bordes de zona, scopes no autorizados, CSV con comas/comillas/saltos/Unicode/fórmulas, offline, dos pestañas y equivalencia lógica tras backup/restore. Los fixtures sintéticos de escala (24, 10.000 y 25.000 eventos) comparan el camino de referencia con el de lotes/yield, un oráculo CLP independiente, CSV/digest y restore del transporte PWA; todos marcan `synthetic_data`. El gate completo conserva contratos, migraciones, chaos, SQLite y PostgreSQL/RLS según [`conformance.md`](conformance.md).
