import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(new Request("http://localhost/", { headers: { accept: "text/html" } }), {
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
  }, { waitUntil() {}, passThroughOnException() {} });
}

test("renders the RutBusiness local-first workspace", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.match(csp, /frame-ancestors 'none'/);
  // Google Identity Services is the only third-party origin, and only for
  // sign-in: ledger traffic still has nowhere but this origin to go.
  assert.match(csp, /script-src 'self' 'unsafe-inline' https:\/\/accounts\.google\.com\/gsi\//);
  assert.match(csp, /connect-src 'self' https:\/\/accounts\.google\.com\/gsi\/ https:\/\/www\.googleapis\.com\/oauth2\//);
  assert.match(csp, /frame-src 'self' https:\/\/accounts\.google\.com\/gsi\//);
  assert.match(csp, /img-src 'self' data: blob:;/);
  assert.doesNotMatch(csp, /googletagmanager|google-analytics|\*[; ]/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const html = await response.text();
  assert.match(html, /<title>RutBusiness — Tu trabajo, más simple<\/title>/i);
  assert.match(html, /Feria del sábado/);
  assert.match(html, /¿Qué quieres hacer\?/);
  assert.match(html, /Antes de guardar algo/);
  assert.match(html, /Ajustar ayudante/);
  assert.match(html, /Informes/);
  assert.match(html, /Lo ya aceptado en este espacio/);
  assert.match(html, /manifest\.webmanifest/);
  // The sign-in control is server-rendered chrome, so it is on screen before
  // hydration and cannot hide behind Agent Studio, a menu, or a later screen.
  assert.match(html, /<header class="account-bar"[^>]*aria-label="Cuenta"/);
  assert.match(html, /class="google-signin"[\s\S]*?<span>Iniciar sesión con Google<\/span>/);
  assert.ok(
    html.indexOf('class="account-bar"') < html.indexOf('<main class="shell'),
    "the account chrome must render above the workbench",
  );
  assert.doesNotMatch(html, /Cerrar sesión|account-signout/, "the server render is signed out");
  // Sign-in is off on a deployment without a public client id, and the page has
  // to say so the way a shop owner reads it: no env var, no path, no code name.
  assert.match(html, /class="account-notice info"/, "the missing-client-id notice is a calm fact, not an alarm");
  assert.match(html, /El inicio de sesión con Google todavía no está habilitado en esta versión/);
  assert.match(html, /sin cuenta/);
  assert.doesNotMatch(html, /NEXT_PUBLIC|process\.env|\.env\b|GOOGLE_CLIENT_ID/, "no configuration names reach the page");
  assert.doesNotMatch(html, /app\/[a-z-]+\.tsx?|docs\/[a-z-]+\.md/, "no source paths reach the page");
  assert.doesNotMatch(html, /Your site is taking shape|react-loading-skeleton|codex-preview/i);
});

test("offers a locally hosted suggestion the person still has to confirm", async () => {
  const html = await (await render()).text();
  assert.match(html, /Sugerir/);
  assert.match(html, /Sugerir una ficha con el modelo local de este equipo/);
  assert.match(html, /Por ejemplo, toca una frase y ajústala/);
  assert.match(html, /Vendí pan por 4\.500 en efectivo/);
  assert.match(html, /class="message-author"/);

  const [suggest, workbench] = await Promise.all([
    readFile(new URL("../app/agent-suggest.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8"),
  ]);
  // The suggestion path only ever asks for a draft; nothing here reaches the command endpoint.
  assert.match(suggest, /\/api\/v1\/agent-suggest/);
  assert.doesNotMatch(suggest, /api\/v1\/commands/);
  assert.doesNotMatch(suggest, /enqueueLocalChange|idempotency_key|confirmed_by/);
  // Accepting a suggestion re-enters the existing reviewed-command path.
  assert.match(workbench, /suggestionToDraft\(outcome\.suggestion, text\), returnFocus\)/);
  assert.match(workbench, /enqueueLocalChange/);
  assert.match(workbench, /Rechazar la sugerencia/);
  assert.match(workbench, /Leyendo…/);
  // The synthetic demo stays offline, so the control is closed there.
  assert.match(workbench, /suggestState\.phase === "loading" \|\| demoMode/);
  assert.match(workbench, /Sugerir ficha no disponible: la demostración ficticia no usa la red/);
});

test("ships a scoped PWA and no disposable starter", async () => {
  const [manifest, serviceWorker, packageJson, workbench, backupView] = await Promise.all([
    readFile(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"),
    readFile(new URL("../public/sw.js", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/local-backup-view.ts", import.meta.url), "utf8"),
  ]);
  assert.equal(JSON.parse(manifest).lang, "es-CL");
  assert.match(serviceWorker, /request\.method !== "GET"/);
  assert.match(serviceWorker, /origin !== self\.location\.origin/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
  assert.match(workbench, /saleStatusCopy\(/);
  assert.match(workbench, /saleQueuedNotice\(/);
  assert.match(workbench, /SALE_RETRY_ACTION/);
  assert.doesNotMatch(workbench, /recibo remoto/);
  assert.doesNotMatch(workbench, /Error al subir:/);
  assert.match(workbench, /describeSyncNetworkError/);
  assert.match(workbench, /SYNC_OFFLINE_NOTICE/);
  assert.match(workbench, /shouldShowInstallPrompt/);
  assert.match(workbench, /INSTALL_ACTION/);
  assert.match(workbench, /studioConfirmCopy\(studioDraft, space\.name\)/);
  assert.match(workbench, /studioIntro\(studioDraft\)/);
  assert.match(workbench, /Guardado localmente · aplicación en cola/);
  assert.match(workbench, /BACKUP_NAV_LABEL/);
  assert.match(workbench, /describeBackupFailure/);
  assert.match(backupView, /Respaldo local/);
  assert.match(backupView, /No está cifrado/);
  assert.match(backupView, /archivo de este espacio/i);
  assert.match(backupView, /No es una copia en la nube ni un respaldo automático/);
  assert.doesNotMatch(backupView, /disaster recovery|archivo legal/i);
  assert.doesNotMatch(workbench, /pendiente de respaldo|se respaldará|datos respaldados/i);
  await assert.rejects(access(new URL("../app/_sites-preview", import.meta.url)));
});
