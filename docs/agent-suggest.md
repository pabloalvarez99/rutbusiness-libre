# Sugerencias conversacionales con modelo local

La **sugerencia** es una ayuda de lectura sobre la conversación que ya existe en Agent Studio. La persona escribe en español de tienda, un modelo alojado en el equipo del operador propone una ficha, y esa ficha se revisa y confirma por el camino de comandos de siempre. El modelo no es un segundo agente sin límites: no ejecuta, no guarda, no amplía permisos y no puede saltarse el kernel.

No es un chat general, un asistente con herramientas, ni una fuente de verdad contable. Tampoco acredita cumplimiento tributario ni reemplaza la revisión humana.

## Dónde corre la inferencia

- El modelo corre en el equipo del operador mediante [Ollama](https://ollama.com), no en el VPS ni en una API cloud.
- Modelo por defecto: `mistral:7b` (Q4, ~4,4 GB). Alternativa menor si el equipo no lo sostiene: `llama3.2:3b`.
- Instalación sin `sudo`: descomprimir `ollama-linux-amd64.tar.zst` sobre `$HOME/.local` y ejecutar `ollama serve`; el binario queda en `$HOME/.local/bin/ollama`.
- El servidor escucha en `127.0.0.1:11434`. No se expone a internet ni se publica en la LAN.
- Referencia medida en un i3-10105F con GTX 1050 Ti (4 GiB): ~12–17 s por sugerencia con `mistral:7b`; la GPU solo absorbe parte del modelo.

## Contrato

`POST /api/v1/agent-suggest` (`rutbusiness.agent-suggest.v1`), en la misma API loopback que `/api/v1/commands`.

Petición: `space_id`, `agent_assignment_id`, `user_message` y `context_count` opcional. Respuesta: `kind`, `amount_clp`, `person`, `payment_method`, `confidence`, `explanation`, más `capability_granted`, `within_command_budget`, `notes`, `model` y `requires_human_confirmation`, que siempre es `true`.

`crates/api/src/agent_suggest.rs` es el único owner del contrato de sugerencia en Rust; `app/agent-suggest.ts` lo es en el navegador. Sus límites:

- **Solo loopback.** El endpoint del modelo se rechaza al arrancar si no es `127.0.0.1`, `localhost` o `::1`. `RUTBUSINESS_OLLAMA_URL`, `RUTBUSINESS_OLLAMA_MODEL` y `RUTBUSINESS_OLLAMA_TIMEOUT_MS` (por defecto 60 000 ms) son los únicos ajustes.
- **Contexto acotado.** Como máximo 10 movimientos previos de esa misma asignación, nunca de otro espacio o agente; el mensaje se limita a 1 000 caracteres.
- **CLP entero, tomado del mensaje.** El monto sale de lo que escribió la persona, no del modelo: con un solo monto escrito se usa ese; con varios solo se acepta uno que esté literalmente en el mensaje; en cualquier otro caso queda vacío y con nota. Un total calculado por el modelo se descarta.
- **Un fiado nunca lleva medio de pago**, aunque el modelo proponga uno.
- **Solo seis campos.** Cualquier otra clave del modelo (`command`, `execute`, `idempotency_key`, `confirmed_by`) se descarta antes de llegar al navegador; una sugerencia jamás se deserializa como comando confirmado.
- **Lectura pura.** Sugerir no escribe en el ledger, no persiste snapshot y no consume presupuesto.
- **Falla visible.** Modelo caído → 503; lento → 504; respuesta ilegible → 502. La persona escribe la ficha a mano.

## En la conversación

El control **Sugerir** vive junto al envío del mensaje. Con la respuesta se abre la misma ficha de revisión que produce un mensaje escrito, con la procedencia arriba: modelo, confianza y explicación, más las advertencias de permiso, tope y presupuesto que el kernel aplicará. Desde ahí la persona **acepta** (botón de guardar de siempre), **edita** cualquier campo —la ficha queda marcada como editada y la propuesta original se conserva como procedencia— o **rechaza** con «Cancelar sin guardar».

Aceptar construye el mismo `ConfirmedCommand` que cualquier ficha revisada y lo encola por el camino existente, así que Rust vuelve a comprobar capacidad y presupuesto y puede denegarlo con recibo. `capability_granted` y `within_command_budget` solo anticipan esa decisión: no la reemplazan ni la evitan.

La demostración sintética no usa este camino. Ese espacio es sin red por contrato (`docs/architecture.md`), así que el control queda deshabilitado allí.

## Verificar

`cargo test --workspace` cubre el contrato HTTP contra un modelo local simulado: borrador acotado, salida con forma de comando reducida a la ficha, monto anclado al mensaje, petición inválida rechazada antes de invocar el modelo, timeout, y la prueba de que una sugerencia denegable sigue siendo denegada por el kernel al confirmarse. `npm test` cubre la validación del payload, el mapeo a ficha y el ciclo aceptar/editar/rechazar en `tests/agent-suggest.test.ts`.

Ninguna de las dos suites necesita Ollama ni descarga un modelo: la inferencia real se prueba a mano con el servidor local encendido.
