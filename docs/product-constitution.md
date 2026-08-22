# Constitución de producto

## Norte

RutBusiness es un lugar tranquilo donde una persona reúne sus negocios, proyectos y agentes y conversa para hacer avanzar su trabajo. La complejidad del ERP existe, pero no domina la experiencia.

## Reglas no negociables

1. Una cuenta puede administrar múltiples espacios y cada espacio múltiples agentes.
2. El RUT es un dato fiscal opcional; no autentica, no es secreto y no define la topología.
3. Cada asignación de agente tiene memoria, herramientas y permisos aislados por espacio.
4. Un modelo puede interpretar y proponer; solo comandos deterministas validan y modifican datos.
5. Toda mutación económica sigue intención → propuesta → vista previa → confirmación → comando → recibo.
6. CLP se representa como entero; nunca como `float`.
7. El trabajo local no depende de red. La sincronización usa outbox durable e idempotencia.
8. El core es gratuito, exportable y no tiene kill-switch ni monetización de datos.
9. Una venta interna no se denomina boleta. Acciones tributarias requieren contexto, fuente y confirmación reforzada.
10. La experiencia debe funcionar desde 320 px, con zoom 200 %, teclado, lector de pantalla y movimiento reducido.

## Regla de poda

Una pieza solo entra a la superficie principal si ayuda a expresar una intención, revisar una propuesta, autorizar una acción o comprobar el resultado.
