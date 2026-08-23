# Sugerencias conversacionales con modelo local

La **sugerencia** es una ayuda de lectura sobre la conversación que ya existe en Agent Studio. La persona escribe en español de tienda, un modelo alojado en el equipo del operador propone una ficha, y esa ficha se revisa y confirma por el camino de comandos de siempre. El modelo no es un segundo agente sin límites: no ejecuta, no guarda, no amplía permisos y no puede saltarse el kernel.

No es un chat general, un asistente con herramientas, ni una fuente de verdad contable. Tampoco acredita cumplimiento tributario ni reemplaza la revisión humana.

## Dónde corre la inferencia

- El modelo corre en el equipo del operador mediante [Ollama](https://ollama.com), no en el VPS ni en una API cloud.
- Modelo por defecto: `mistral:7b` (Q4, ~4,4 GB). Alternativa menor si el equipo no lo sostiene: `llama3.2:3b`.
- Instalación sin `sudo`: descomprimir `ollama-linux-amd64.tar.zst` sobre `$HOME/.local` y ejecutar `ollama serve`; el binario queda en `$HOME/.local/bin/ollama`.
- El servidor escucha en `127.0.0.1:11434`. No se expone a internet ni se publica en la LAN.
- Referencia medida en un i3-10105F con GTX 1050 Ti (4 GiB): ~12–17 s por sugerencia con `mistral:7b`; la GPU solo absorbe parte del modelo.

## Cuánto equipo usa una sugerencia

Un 7B Q4 no cabe entero en 4 GiB de VRAM, así que Ollama reparte el modelo entre GPU y CPU. La API pide explícitamente todo lo que este equipo puede dar, en cada petición y también al precargar:

| Opción enviada | Valor por defecto | Por qué |
| --- | --- | --- |
| `num_thread` | los hilos de hardware del equipo (8 en un i3-10105F) | la parte que corre en CPU usa todos los núcleos, no uno |
| `num_gpu` | `-1` (Ollama decide las capas) | nunca se fuerza `0`: eso apagaría la GPU. Sin tarjeta, `-1` ya resuelve a CPU |
| `num_ctx` | `2048` tokens, tope duro `4096` | la caché KV debe caber junto al modelo en 4 GiB |
| `keep_alive` | `-1` (residente) | el modelo queda cargado entre sugerencias |

Medido en este equipo con esos valores: el runner arranca con `-t 8 -c 2048`, una sugerencia ocupa ~7,3 de 8 núcleos durante ~12 s y mantiene ~2,9 GiB de VRAM. La ventana de 2048 tokens basta para el prompt acotado y baja la huella respecto de 4096.

Al arrancar, la API sondea `127.0.0.1:11434` y, si responde, precarga el modelo una vez con una petición de prompt vacío (`num_predict: 0`): así la primera persona que pulsa **Sugerir** no paga la carga de ~5 GB. La precarga corre junto al servidor, nunca lo bloquea, y si falla solo escribe una línea en español: la API sirve igual y la sugerencia arrancará en frío. Si Ollama no está encendido, el arranque lo dice y las sugerencias responden 503 en español; no hay ningún modelo cloud de reemplazo.

## Contrato

`POST /api/v1/agent-suggest` (`rutbusiness.agent-suggest.v1`), en la misma API loopback que `/api/v1/commands`.

Petición: `space_id`, `agent_assignment_id`, `user_message` y `context_count` opcional. Respuesta: `kind`, `amount_clp`, `person`, `payment_method`, `confidence`, `explanation`, más `capability_granted`, `within_command_budget`, `notes`, `model` y `requires_human_confirmation`, que siempre es `true`.

`crates/api/src/agent_suggest.rs` es el único owner del contrato de sugerencia en Rust; `app/agent-suggest.ts` lo es en el navegador. Sus límites:

- **Solo loopback.** El endpoint del modelo se rechaza al arrancar si no es `127.0.0.1`, `localhost` o `::1`. Los ajustes son `RUTBUSINESS_OLLAMA_URL`, `RUTBUSINESS_OLLAMA_MODEL`, `RUTBUSINESS_OLLAMA_TIMEOUT_MS` (60 000 ms) y los del uso de hardware: `RUTBUSINESS_OLLAMA_NUM_THREAD` (1–64), `RUTBUSINESS_OLLAMA_NUM_GPU` (≥ −1), `RUTBUSINESS_OLLAMA_NUM_CTX` (512–4096) y `RUTBUSINESS_OLLAMA_KEEP_ALIVE_SECONDS` (≥ −1). Cada uno está acotado: un valor fuera de rango es un error en español al arrancar, no una tarjeta sin memoria a mitad de jornada.
- **Contexto acotado.** Como máximo 10 movimientos previos de esa misma asignación, nunca de otro espacio o agente; el mensaje se limita a 1 000 caracteres.
- **CLP entero, tomado del mensaje.** El monto sale de lo que escribió la persona, no del modelo: con un solo monto escrito se usa ese; con varios solo se acepta uno que esté literalmente en el mensaje; en cualquier otro caso queda vacío y con nota. Un total calculado por el modelo se descarta.
- **Un fiado nunca lleva medio de pago**, aunque el modelo proponga uno.
- **Solo seis campos.** Cualquier otra clave del modelo (`command`, `execute`, `idempotency_key`, `confirmed_by`) se descarta antes de llegar al navegador; una sugerencia jamás se deserializa como comando confirmado.
- **Lectura pura.** Sugerir no escribe en el ledger, no persiste snapshot y no consume presupuesto.
- **Falla visible.** Modelo caído → 503; lento → 504; respuesta ilegible → 502. La persona escribe la ficha a mano. Sin internet, el navegador no llama a la API: muestra una frase fija y deja escribir la ficha.
- **La falla se traduce antes de mostrarse.** El mensaje de la API nombra host, puerto y error del sistema a propósito, para quien opera el equipo. `app/agent-suggest.ts` mapea cada 5xx a una frase fija en español —caído, lento, ilegible, no configurado— y nunca imprime el código de estado ni el detalle técnico. Un 4xx sí se muestra: habla de esta petición y la API ya lo escribe para la persona.

## En la conversación

El hilo se lee como un chat: cada turno nombra autor y, si hay instante, la hora local. `app/conversation.ts` es el único owner de esa presentación. La hora es solo de este dispositivo: el archivo de respaldo sigue sin ella (`docs/backup-restore.md`).

El control **Sugerir** vive junto al envío del mensaje. Mientras el modelo lee, el hilo muestra un turno de espera que no se guarda. Si el modelo o la API no responden, el mismo hilo muestra una frase fija en español con «Volver a intentar» y «Escribir la ficha a mano»; nunca un dump de red. Con la respuesta se abre la misma ficha de revisión que produce un mensaje escrito, con un resumen de una línea y la procedencia arriba: modelo, confianza y explicación, más las advertencias de permiso, tope y presupuesto que el kernel aplicará. Desde ahí la persona **acepta** (botón de guardar de siempre), **edita** cualquier campo —la ficha queda marcada como editada y la propuesta original se conserva como procedencia— o **rechaza** con «Rechazar la sugerencia».

Aceptar construye el mismo `ConfirmedCommand` que cualquier ficha revisada y lo encola por el camino existente, así que Rust vuelve a comprobar capacidad y presupuesto y puede denegarlo con recibo. `capability_granted` y `within_command_budget` solo anticipan esa decisión: no la reemplazan ni la evitan.

Sin modelo local en el equipo —cualquier navegador que no sea esta estación de trabajo— el control lo dice en una frase y no habla de API ni de servidores.

La demostración sintética no usa este camino. Ese espacio es sin red por contrato (`docs/architecture.md`), así que el control queda deshabilitado allí.

## Verificar

`cargo test --workspace` cubre el contrato HTTP contra un modelo local simulado: borrador acotado, salida con forma de comando reducida a la ficha, monto anclado al mensaje, petición inválida rechazada antes de invocar el modelo, timeout, y la prueba de que una sugerencia denegable sigue siendo denegada por el kernel al confirmarse. También verifica que la petición lleva hilos, GPU (`-1`, nunca `0`), contexto bajo el tope y `keep_alive`; que la precarga pide cargar sin generar; y que un Ollama apagado es un error en español, no un pánico. `npm test` cubre la validación del payload, el mapeo a ficha, el ciclo aceptar/editar/rechazar, el hilo (autores, hora, espera y falla) y que ninguna falla del modelo llegue a la pantalla como código de estado, host, puerto o error de red, en `tests/agent-suggest.test.ts`, `tests/conversation.test.ts` y `tests/pwa-install.test.ts`.

Ninguna de las dos suites necesita Ollama ni descarga un modelo: la inferencia real se prueba a mano con el servidor local encendido.
