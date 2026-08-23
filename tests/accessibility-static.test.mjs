import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

function luminance(hex) {
  const channels = hex.match(/[0-9a-f]{2}/giu).map((channel) => Number.parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(foreground, background) {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test("mobile transaction source keeps durable scope and explicit accessibility semantics", async () => {
  const [workbench, css, pwaUpgrade, pwaInstall, accountBar, reportView, backupView] = await Promise.all([
    readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../app/pwa-upgrade.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/pwa-install.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/account-bar.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/local-report-view.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/local-backup-view.ts", import.meta.url), "utf8"),
  ]);

  assert.match(workbench, /aria-expanded=\{menuOpen\}/);
  assert.match(workbench, /aria-controls="mobile-navigation"/);
  assert.match(workbench, /role=\{menuOpen \? "dialog" : "navigation"\}/);
  assert.match(workbench, /inert=\{!migrationReady \|\| menuOpen \|\| studioOpen \|\| backupOpen \|\| reportOpen \? true : undefined\}/);
  assert.match(workbench, /aria-current=\{current \? "page"/);
  assert.match(workbench, /aria-current=\{current \? "true"/);
  assert.match(workbench, /activity\.agentAssignmentId === activityAgentId/);
  assert.match(workbench, /newestLedgerPage\(/);
  assert.match(workbench, /authorName: proposalAgent\.name/);
  assert.match(workbench, /blockedSpaceChangeNotice\(/);
  assert.match(workbench, />\{BACKUP_NAV_LABEL\}<small>\{demoMode \? BACKUP_NAV_HINT_DEMO : BACKUP_NAV_HINT\}/);
  assert.match(workbench, /Explorar con datos ficticios/);
  assert.match(workbench, /Salir de la demostración/);
  assert.match(workbench, /Confirmo que quiero borrar solo los datos ficticios/);
  assert.match(workbench, /evento compensatorio nuevo, nunca una mutación/);
  assert.match(workbench, /className="backup-dialog" role="dialog" aria-modal="true"/);
  assert.match(backupView, /No está cifrado/);
  assert.match(backupView, /archivo de este espacio/i);
  assert.match(backupView, /no se sube a la nube/i);
  assert.match(css, /\.restore-confirm input \{ width: 44px; height: 44px;/);
  assert.match(workbench, />Informes<small>\{REPORT_NAV_HINT\}/);
  assert.match(workbench, /className="report-dialog" role="dialog" aria-modal="true"/);
  assert.match(workbench, /informe local.*datos registrados localmente/s);
  assert.match(workbench, /No es un estado contable.*registro SII.*informe auditado.*analítica cloud.*archivo legal/s);
  assert.match(reportView, /Ingresos = ventas \+ abonos/);
  assert.match(reportView, /Movimiento neto = ingresos − salidas/);
  assert.match(reportView, /Ver comprobante e historial inmutable/);
  assert.match(reportView, /Pendientes locales, fuera de los totales/);
  assert.match(reportView, /Descargar este informe/);
  assert.match(workbench, /htmlFor="report-date-start"/);
  assert.match(workbench, /className="report-empty"/);
  assert.doesNotMatch(workbench, /Descargar CSV y manifest/);
  assert.match(workbench, /BACKUP_CONFIRM/);
  assert.match(workbench, /backupCanRestore\(/);
  assert.match(backupView, /Confirmo que este perfil está vacío/);
  assert.match(backupView, /sin pisar otro historial/);

  assert.match(workbench, /<form className="proposal" aria-labelledby="proposal-title"/);
  assert.match(workbench, /className="review-hero"/);
  assert.match(workbench, /className="review-amount"/);
  assert.match(workbench, /reviewErrors\(draft\)/);
  assert.match(workbench, /recordedReceipt\(/);
  assert.match(workbench, /saleStatusCopy\(/);
  assert.match(workbench, /saleRetryAction\(activity\.syncStatus\)/);
  assert.doesNotMatch(workbench, /Rechazado por el kernel/);
  assert.doesNotMatch(workbench, /activity\.syncError \?\?/);
  assert.match(workbench, /aria-invalid=\{Boolean\(draftErrors\.description\)\}/);
  assert.match(workbench, /proposal-description-error/);
  assert.match(workbench, /document\.getElementById\(`proposal-\$\{firstError\}`\)\?\.focus/);
  assert.match(workbench, /La ficha conserva tus valores para reintentar/);
  assert.doesNotMatch(workbench, /className="thread" aria-live/);
  assert.equal((workbench.match(/aria-live="polite"/g) ?? []).length, 5);
  assert.match(workbench, /aria-label="Páginas del historial de comprobantes"/);
  assert.match(workbench, /aria-label="Páginas del detalle cronológico"/);
  assert.match(workbench, /Cargar \{LEDGER_PAGE_SIZE\} anteriores/);
  assert.match(workbench, /aria-posinset=\{reportLedgerPage\.start \+ index\}/);
  assert.match(workbench, /ol start=\{reportLedgerPage\.start\}/);
  assert.doesNotMatch(workbench, /infinite-scroll|IntersectionObserver/);
  assert.match(workbench, /Preparar actualización/);
  assert.match(workbench, /Recargar cuando termine/);
  assert.match(pwaUpgrade, /no se hará automáticamente/);
  assert.match(pwaUpgrade, /no se borra nada/);
  assert.doesNotMatch(pwaUpgrade, /service worker se interrumpió/);
  assert.match(workbench, /shouldShowInstallPrompt/);
  assert.match(workbench, /className="install-notice"/);
  assert.match(workbench, /install-offer/);
  assert.match(css, /\.conversation\.install-offer \{/);
  assert.match(pwaInstall, /beforeinstallprompt/);
  assert.match(pwaInstall, /Ahora no/);
  assert.match(pwaInstall, /preventDefault/);
  assert.doesNotMatch(pwaInstall, /Add to Home Screen|Install app\?/);

  assert.match(workbench, /registro interno/);
  assert.match(workbench, /queda primero en este dispositivo/);
  assert.match(workbench, /luego se sube/);
  assert.match(workbench, /servidor confirma/);
  assert.match(workbench, /no es un respaldo/);
  assert.match(workbench, /No se emite ni se envía una boleta al SII/);
  assert.doesNotMatch(workbench, /Adjuntar foto|aria-label="Hablar"|Nuevo espacio|Abrir cuenta/);

  // Home chrome: one obvious sign-in control, and it never traps focus outside
  // an open workbench dialog.
  assert.match(accountBar, /className="google-signin"/);
  assert.match(accountBar, /GOOGLE_SIGN_IN_LABEL/);
  assert.match(accountBar, /inert=\{dialogOpen \? true : undefined\}/);
  assert.match(accountBar, /aria-describedby=\{shownNotice\.text \? "account-notice" : undefined\}/);
  assert.match(accountBar, /role="status" aria-live="polite"/);
  assert.match(accountBar, /aria-hidden="true" focusable="false"/);
  assert.equal((accountBar.match(/aria-live="polite"/gu) ?? []).length, 1);

  assert.match(css, /visibility: hidden; pointer-events: none; transform: translateY/);
  assert.match(css, /\.sidebar\.open \{ visibility: visible; pointer-events: auto/);
  assert.match(css, /max-height: min\(52dvh, 440px\)/);
  assert.match(css, /\.side-item\.space-item\.active \{/);
  assert.match(css, /\.space-create-actions \{/);
  assert.match(workbench, /spaceKindLabel\(item\.kind\)/);
  assert.match(workbench, /htmlFor="space-name"/);
  assert.match(workbench, /SPACE_CREATE_ENTRY/);
  assert.match(workbench, /enteredSpaceNotice\(/);
  assert.match(css, /outline: 3px solid #fff/);
  assert.match(css, /box-shadow: 0 0 0 6px #1261a0/);
  assert.match(css, /\.sync-record\.queued \{/);
  assert.match(css, /\.sync-record\.error \{/);
  assert.match(css, /\.sync-record\.denied \{/);
  assert.doesNotMatch(css, /\.sync-record\.error, \.sync-record\.denied/);
  assert.match(css, /\.review-hero \{/);
  assert.match(css, /\.proposal \.review-amount \{[^}]*min-height: 56px/s);
  assert.match(css, /\.proposal-actions \{[^}]*position: sticky; bottom: 0/s);
  assert.match(css, /\.studio-actions \{[^}]*position: sticky; bottom: 0/s);
  assert.match(css, /\.studio-intro\.hire \{/);
  assert.match(workbench, /studioIntro\(studioDraft\)/);
  assert.match(workbench, /htmlFor="studio-name"/);
  assert.match(workbench, /htmlFor="studio-max-clp"/);
  assert.match(workbench, /htmlFor="studio-max-commands"/);
  assert.match(css, /\.quick-actions button \{ min-height: 44px/);
  assert.match(css, /\.suggest-button \{ min-width: 44px; min-height: 48px/);
  assert.match(css, /\.empty-examples button \{[^}]*min-height: 44px/s);
  assert.match(css, /\.empty-state \.empty-action \{/);
  assert.match(css, /\.side-section > p\.studio-empty \{/);
  assert.match(css, /\.report-empty-action \{/);
  assert.match(workbench, /className="primary-button empty-action"/);
  assert.match(workbench, /className="studio-empty"/);
  assert.match(css, /\.message-actions button \{[^}]*min-height: 44px/s);
  assert.match(css, /\.send-button, \.icon-button \{ width: 48px; height: 48px/);
  assert.match(css, /grid-template-areas: "thread" "nav" "compose"/);
  assert.match(css, /grid-template-areas: "text text" "suggest send"/);
  assert.match(css, /\.mobile-header \{ grid-area: nav/);
  assert.match(css, /\.agent-studio, \.backup-dialog, \.report-dialog \{ max-height: calc\(100dvh - 36px\)/);
  assert.match(css, /\.agent-studio, \.backup-dialog, \.report-dialog \{ width: 100%; max-height: 100dvh/);
  assert.match(workbench, /aria-busy=\{suggestState\.phase === "loading" \? true : undefined\}/);
  assert.match(workbench, /Rechazar la sugerencia/);
  assert.match(css, /\.backup-backdrop \{ position: fixed;[^}]*overflow-y: auto/s);
  assert.match(css, /\.backup-file input \{ width: 100%; min-height: 48px/);
  assert.match(css, /\.restore-confirm \{ min-height: 58px/);
  assert.match(css, /\.report-backdrop \{ position: fixed;[^}]*overflow-y: auto/s);
  assert.match(css, /\.report-filters input, \.report-filters select \{ min-width: 0; width: 100%; min-height: 48px/);
  assert.match(css, /\.report-empty \{/);
  assert.match(css, /\.report-totals dl \{[^}]*grid-template-columns: 1fr 1fr/s);
  assert.match(css, /\.report-actions \{[^}]*position: sticky; bottom: 0/s);
  assert.match(css, /\.ledger-pagination button \{ min-height: 44px/);
  assert.match(css, /\.ledger-pagination > div \{ display: grid; grid-template-columns: 1fr/);
  assert.match(css, /\.google-signin \{ min-height: 46px/);
  assert.match(css, /\.account-signout \{ min-height: 44px/);
  assert.match(css, /\.install-notice \{/);
  assert.doesNotMatch(css, /\.install-notice \{[^}]*position: fixed/s);
  assert.match(css, /\.install-actions button \{[^}]*min-height: 44px/s);
  assert.match(css, /\.install-actions \.install-accept \{/);
  assert.match(css, /\.account-notice:empty \{ display: none; \}/);
  assert.match(css, /\.account-bar \+ \.shell \{ min-height: calc\(100dvh - var\(--account-bar\)\)/);
  assert.match(css, /\.account-bar \+ \.shell \.conversation \{ height: calc\(100dvh - var\(--account-bar\)\)/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.doesNotMatch(css, /html \{[^}]*min-width: 320px/s);
});

test("critical text and the two-tone focus indicator meet static contrast thresholds", () => {
  const textPairs = [
    ["#18231f", "#fffefb"],
    ["#46514c", "#fffefb"],
    ["#55615c", "#f5f3ed"],
    ["#ffffff", "#c94f38"],
    ["#61440b", "#ffedc6"],
    ["#b7cfc4", "#123f31"],
    ["#fffefb", "#123f31"],
    ["#123f31", "#dcecdf"],
    ["#4e3c18", "#fff9e9"],
    ["#18231f", "#edf4ed"],
    ["#18231f", "#f7f6f1"],
    ["#46514c", "#fffaf0"],
    ["#46514c", "#fff9e9"],
    ["#46514c", "#fff5f1"],
  ];
  for (const [foreground, background] of textPairs) {
    assert.ok(contrast(foreground, background) >= 4.5, `${foreground} on ${background} must be at least 4.5:1`);
  }
  assert.ok(contrast("#1261a0", "#fffefb") >= 3, "outer focus ring must contrast with light surfaces");
  assert.ok(contrast("#ffffff", "#123f31") >= 3, "inner focus ring must contrast with the sidebar");
});
