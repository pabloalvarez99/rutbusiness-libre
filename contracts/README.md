# Contratos de transporte

Este directorio es el **único dueño** del contrato wire v2. La API actual no registra rutas `/api/v2`: esto es una fundación de contrato y conformidad, no un despliegue cloud.

- `schema/contracts.v2.schema.json`: JSON Schema 2020-12, con objetos cerrados.
- `openapi.v2.json`: superficie futura marcada explícitamente como no implementada.
- `src/types.ts`: tipos y validadores TypeScript estrictos.
- `rust`: tipos Rust `serde(deny_unknown_fields)` y validación semántica.
- `fixtures/canonicalization.v2.json`: corpus golden de comandos que ambos runtimes aceptan/rechazan y digieren igual.
- `fixtures/backup-bundle.v2.json`: envelope golden con digest raíz idéntico en Rust/TypeScript.
- `../fixtures/contracts/v1-api-golden.json`: caracterización black-box separada del adaptador v1 congelado.

## Reglas v2 fijadas

1. Cada documento lleva un ID de protocolo completo. Versiones o miembros desconocidos fallan; no se ignoran ni se reinterpretan.
2. UUIDs se escriben en minúsculas y forma canónica. CLP es un string decimal positivo, sin signo, separadores, ceros iniciales ni fracción, con máximo `9007199254740991`. Secuencias y contadores son strings decimales `u64` canónicos.
3. `command.v2` no acepta `confirmed_by`. El adaptador futuro deberá obtener al confirmer de su contexto autenticado y entregarlo al core; `confirmation` solo identifica la revisión de cliente.
4. `binding` incluye espacio, asignación, grant y versión, capacidad, snapshot completo de presupuesto y toda la operación económica. Esos miembros, los IDs, la revisión y ambos IDs de protocolo forman el digest. Solo `command_digest` queda fuera de su propio material.
5. Reusar una clave con digest distinto es `idempotency_conflict`; un retry solo es idéntico si el digest es idéntico. ACK, evento y recibo repiten el digest y el binding completo.
6. `rutbusiness.canonical-json.v1` admite en material solo objetos, listas, booleanos, null y strings NFC válidos. Los esquemas wire no usan números JSON. Los miembros de objetos se ordenan por nombre ASCII, no hay espacios y se usa el escape JSON mínimo producido por `JSON.stringify`/`serde_json`; el SHA-256 se calcula sobre esos bytes UTF-8 y se representa `sha256:<hex-minúscula>`.
7. La identidad de confirmer y el tiempo de registro en ACK son valores de servidor. El core puro recibe ambos como entradas; no consulta reloj, UUID, red ni almacenamiento.
8. Páginas de cambios son crecientes y conciliación es de solo lectura. `rutbusiness.backup-bundle.v2` + manifest fijan scope/versiones/secuencias/conteos/orden/tamaños y SHA-256; la implementación local SQL está en `crates/storage` y `docs/backup-restore.md`. El contrato no constituye réplica, autenticación, custodia cloud ni disaster recovery.

Retryability estable: solo `persistence_unavailable`, `temporarily_unavailable` e `internal_error` llevan `retryable: true`; todos los demás códigos definidos llevan `false`.

Regenerar el corpus tras un cambio explícito de contrato:

```bash
node --experimental-strip-types contracts/scripts/generate-golden-fixtures.mjs
npm test
cargo test --workspace
```
