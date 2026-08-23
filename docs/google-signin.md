# Inicio de sesión con Google en la PWA

El botón **Iniciar sesión con Google** es el control primario del encabezado de la portada (`app/account-bar.tsx`, montado por `app/page.tsx` sobre el workbench). Se renderiza en el servidor, así que aparece en la primera pantalla antes de la hidratación y nunca queda detrás de Agent Studio, del menú móvil ni de una pantalla posterior.

## Qué es y qué no es

Esto es una **identidad de navegador para la persona que usa el dispositivo**, y nada más:

- el perfil se obtiene de Google con un client id público y queda en `localStorage`; **ningún servidor de RutBusiness lo verifica**, porque todavía no existe un servicio de cuentas;
- por lo tanto **no autoriza nada**: no activa sincronización cloud, piloto Chile, SII, cuentas remotas de fase 4 ni ninguna capacidad del contrato del ledger. Las capacidades siguen viviendo en `(space_id, agent_assignment_id)` y las aplica el kernel Rust;
- el workbench offline-first funciona igual sin cuenta. Cerrar sesión no borra ni oculta datos locales;
- no es el header auth del Apps SDK de ChatGPT (`app/chatgpt-auth.ts`), que es un mecanismo distinto y sigue vigente por su cuenta.

## Contrato browser-local

`app/google-account.ts` es el único owner del flujo y del registro guardado.

- Clave única `rutbusiness.google-account.v1` en `localStorage`. No toca los scopes reservados (IndexedDB del ledger, outbox, demostración sintética) y cerrar sesión elimina solo esa clave.
- Registro guardado: `protocolVersion`, `subject` (el `sub` de Google), `email`, `name | null`, `signedInAt`. No se guarda el token de acceso, la foto ni los scopes.
- Solo se acepta un registro escrito por esta misma versión. JSON inválido, `protocolVersion` ajeno o campos vacíos se descartan y la sesión queda cerrada, nunca a medias.
- Un `localStorage` bloqueado o lleno degrada a "sin sesión": la página no falla, y si el registro no se pudo guardar se dice explícitamente que la sesión no sobrevivirá a la recarga.
- La sesión sobrevive a la recarga hasta que la persona cierre sesión, y un cierre de sesión en otra pestaña se refleja aquí por el evento `storage`.

## Flujo OAuth

Se usa Google Identity Services con el flujo implícito de token (`initTokenClient`, scopes `openid email profile`) disparado por el clic, y luego `GET https://www.googleapis.com/oauth2/v3/userinfo`.

Se eligió ese flujo justamente porque **no requiere un client secret**: un secret nunca puede viajar en el bundle del navegador. El flujo de authorization code (`initCodeClient`) exigiría intercambiarlo en un servidor que este slice no tiene.

## Configuración

- `NEXT_PUBLIC_GOOGLE_CLIENT_ID`: client id **web** público del proyecto Google Cloud, terminado en `.apps.googleusercontent.com`. Es público por diseño; el client secret no se usa aquí y no debe agregarse.
- Los orígenes JavaScript autorizados del client id deben incluir el origen desde el que se sirve la PWA.
- Si falta o es implausible, el botón se muestra igual y el encabezado explica en español que el inicio de sesión todavía no está habilitado en esta versión y que el resto de RutBusiness funciona sin cuenta. **No se inventa un client id ni se oculta el control.**
- **El nombre de la variable vive en este documento, no en la pantalla.** La copia del encabezado se escribe para quien atiende el negocio: nunca imprime `NEXT_PUBLIC_*`, rutas de archivos ni nombres de configuración. `GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE` y `GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE` en `app/google-account.ts` son la copia autoritativa.
- Sin internet el botón responde con un mensaje explícito en vez de intentar cargar Google.

## CSP

`worker/index.ts` habilita el único origen de terceros del proyecto y solo para esto:

```text
script-src  … https://accounts.google.com/gsi/
style-src   … https://accounts.google.com/gsi/style
connect-src 'self' https://accounts.google.com/gsi/ https://www.googleapis.com/oauth2/
frame-src   'self' https://accounts.google.com/gsi/
```

`img-src` no cambia: la marca de Google va en SVG inline y no se guarda la foto de perfil. El tráfico del ledger sigue sin tener a dónde ir fuera de este origen.

## Accesibilidad y layout

- El encabezado publica su altura real en `--account-bar` con un `ResizeObserver`; el shell, el sidebar y la conversación se dimensionan con `calc(100dvh - var(--account-bar))`, de modo que el chrome nunca empuja al workbench fuera de la pantalla.
- Mientras un diálogo del workbench está abierto (`[aria-modal="true"]`), el encabezado se marca `inert` para no romper el foco del modal.
- Los avisos viven en una región `role="status" aria-live="polite"` dentro del encabezado, con dos pesos: `info` para un hecho tranquilo de este despliegue (sin sesión posible aquí, sesión cerrada) y `alert` en ámbar para algo que falló (sin internet, popup cancelado, storage que no guardó). Un aviso vacío no deja hueco: el encabezado con sesión es una sola fila.
- El aviso se muestra debajo del botón y nunca antes que él, para que el control siga siendo lo primero de la página.

## Pruebas

- `tests/google-account.test.ts`: client id ausente/implausible, la copia sin nombres de configuración, normalización del perfil, registros corruptos o de otra versión, storage bloqueado, cancelación del popup, ausencia de secret en el bundle y de otros scopes de storage.
- `tests/google-signin.browser.test.mjs`: botón visible y sin tapar en desktop y móvil al primer load, el aviso `info` bajo el botón y sin ningún nombre de configuración visible en la primera pantalla, chrome sin sesión vs. con sesión, cierre de sesión con foco devuelto, persistencia tras recarga y `inert` con un diálogo abierto.
- `tests/rendered-html.test.mjs`: el botón viene en el HTML del servidor, antes del workbench, el HTML servido no contiene `NEXT_PUBLIC` ni rutas de código, y la CSP publicada.
