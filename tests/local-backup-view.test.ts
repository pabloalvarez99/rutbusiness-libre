import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  LEGACY_LOCAL_BACKUP_VERSION,
  LOCAL_BACKUP_VERSION,
  validateLocalBackup,
} from "../app/local-backup.ts";
import type { LocalBackupPreview } from "../app/local-backup.ts";
import type { BackupFailureKind } from "../app/local-backup-view.ts";
import {
  BACKUP_BACK,
  BACKUP_BLOCKED,
  BACKUP_CONFIRM,
  BACKUP_EXPORT_HINT,
  BACKUP_EXPORT_TITLE,
  BACKUP_FILE_LABEL,
  BACKUP_INTRO,
  BACKUP_INTRO_DEMO,
  BACKUP_NAV_HINT,
  BACKUP_NAV_HINT_DEMO,
  BACKUP_NAV_LABEL,
  BACKUP_PREVIEW_TITLE,
  BACKUP_PRIVATE,
  BACKUP_EMPTY_TARGET,
  BACKUP_RESTORE_HINT,
  BACKUP_RESTORE_TITLE,
  backupRestoreHint,
  BACKUP_SUCCESS,
  BACKUP_TITLE,
  backupCanRestore,
  backupCloseAction,
  backupExportAction,
  backupExportAnnouncement,
  backupFormatLabel,
  backupPreviewAnnouncement,
  backupPreviewLines,
  backupRestoreAction,
  backupTitle,
  classifyBackupFailure,
  describeBackupFailure,
} from "../app/local-backup-view.ts";

const TECHNICAL =
  /SHA-256|digest l[oó]gico|checksum|transacci[oó]n|IndexedDB|NEXT_PUBLIC|\bkernel\b|HTTP\s*\d{3}|UUID|disaster recovery|archivo legal|rutbusiness\.pwa-local-backup\.v[0-9]|sections\.|protocol_version/iu;
const SHOP_COPY = [
  BACKUP_NAV_LABEL, BACKUP_NAV_HINT, BACKUP_NAV_HINT_DEMO, BACKUP_TITLE, BACKUP_INTRO, BACKUP_INTRO_DEMO,
  BACKUP_PRIVATE, BACKUP_EXPORT_TITLE, BACKUP_EXPORT_HINT, BACKUP_RESTORE_TITLE, BACKUP_RESTORE_HINT, BACKUP_EMPTY_TARGET,
  BACKUP_FILE_LABEL, BACKUP_PREVIEW_TITLE, BACKUP_BLOCKED, BACKUP_CONFIRM, BACKUP_SUCCESS, BACKUP_BACK,
].join("\n");

function preview(patch: Partial<LocalBackupPreview> = {}): LocalBackupPreview {
  return {
    spaceName: "Feria del sábado",
    createdAt: "2026-02-03T04:05:06.000Z",
    formatVersion: LOCAL_BACKUP_VERSION,
    checksum: "correcto",
    counts: { activities: 2, agents: 2, agent_changes: 0, memory_threads: 1, messages: 3, outbox: 1 },
    ...patch,
  };
}

test("export copy names a local file of this space, not a cloud backup", () => {
  assert.equal(BACKUP_NAV_LABEL, "Respaldo local");
  assert.match(BACKUP_NAV_HINT, /archivo de este espacio/iu);
  assert.match(BACKUP_NAV_HINT, /no de la nube/iu);
  assert.match(BACKUP_INTRO, /este dispositivo/u);
  assert.match(BACKUP_INTRO, /nube/u);
  assert.match(BACKUP_EXPORT_HINT, /archivo de este espacio/u);
  assert.match(BACKUP_EXPORT_HINT, /no se sube a la nube/iu);
  assert.equal(backupExportAction("Feria del sábado"), "Descargar copia de “Feria del sábado”");
  assert.doesNotMatch(SHOP_COPY, /nube autom[aá]tica|r[eé]plica|custodia|disaster recovery|archivo legal/iu);
  assert.doesNotMatch(SHOP_COPY, TECHNICAL);
});

test("restore copy previews before write and never offers a silent overwrite", () => {
  assert.match(BACKUP_RESTORE_HINT, /primero verás qué hay/iu);
  assert.match(BACKUP_RESTORE_HINT, /no se pisan/u);
  assert.equal(backupRestoreHint(true), BACKUP_EMPTY_TARGET);
  assert.equal(backupRestoreHint(false), BACKUP_RESTORE_HINT);
  assert.match(BACKUP_EMPTY_TARGET, /elige el archivo/u);
  assert.match(BACKUP_EMPTY_TARGET, /perfil vac[ií]o/u);
  assert.doesNotMatch(BACKUP_EMPTY_TARGET, TECHNICAL);
  assert.match(BACKUP_BLOCKED, /ya tiene datos/u);
  assert.match(BACKUP_BLOCKED, /perfil vacío/u);
  assert.match(BACKUP_CONFIRM, /perfil está vacío/u);
  assert.match(BACKUP_CONFIRM, /sin pisar/u);
  assert.match(BACKUP_SUCCESS, /no se pisó/iu);
  assert.equal(backupCanRestore({ targetEmpty: true, confirmed: true, succeeded: false, busy: false }), true);
  assert.equal(backupCanRestore({ targetEmpty: false, confirmed: true, succeeded: false, busy: false }), false);
  assert.equal(backupCanRestore({ targetEmpty: true, confirmed: false, succeeded: false, busy: false }), false);
  assert.equal(backupCanRestore({ targetEmpty: true, confirmed: true, succeeded: true, busy: false }), false);
  assert.equal(backupCanRestore({ targetEmpty: null, confirmed: true, succeeded: false, busy: false }), false);
  assert.equal(backupRestoreAction("Feria del sábado"), "Traer “Feria del sábado” a este perfil vacío");
});

test("preview lines stay shop-readable and hide protocol versions", () => {
  const lines = backupPreviewLines(preview());
  assert.deepEqual(lines.map((line) => line.label), ["Espacio", "Fecha del archivo", "Qué es", "Integridad", "Contenido"]);
  assert.equal(lines[0]?.value, "Feria del sábado");
  assert.match(lines[2]?.value ?? "", /esta app entiende/u);
  assert.match(lines[3]?.value ?? "", /completo y no fue alterado/u);
  assert.match(lines[4]?.value ?? "", /2 movimientos · 2 agentes · 3 mensajes · 1 en cola/u);
  assert.equal(backupFormatLabel(LEGACY_LOCAL_BACKUP_VERSION), "Copia anterior; esta app la entiende");
  for (const line of lines) assert.doesNotMatch(`${line.label} ${line.value}`, TECHNICAL);
});

test("failures from the kernel read as corrupt, wrong version, or not empty", async () => {
  const truncated = await validateLocalBackup("{", "0195f000-0000-7000-8000-000000000201", "0195f000-0000-7000-8000-000000000001").catch((error) => error);
  assert.ok(truncated instanceof Error);
  assert.match(truncated.message, /truncado o mal formado/u);
  assert.equal(classifyBackupFailure(truncated), "corrupt");
  assert.equal(describeBackupFailure(truncated, "validate"), "Este archivo está dañado o incompleto. Elige el original. No se escribió nada.");

  const cases: Array<[Error, BackupFailureKind, string]> = [
    [new Error("El archivo de respaldo no es válido: el checksum completo no coincide; el archivo pudo truncarse o cambiar"), "corrupt", "dañado o incompleto"],
    [new Error("El archivo de respaldo no es válido: la versión del formato no es compatible con esta aplicación; no se importó nada"), "wrong-version", "no puede leer esta versión"],
    [new Error("El archivo de respaldo no es válido: la pareja versión/esquema fue omitida o no es compatible; no se importó nada"), "wrong-version", "no puede leer esta versión"],
    [new Error("Este perfil local ya contiene datos. El restore solo funciona en un perfil nuevo y vacío; no mezcla ni reemplaza historial."), "not-empty", "ya tiene datos"],
    [new Error("El archivo de respaldo no es válido: pertenece a otro espacio; cambia al espacio indicado antes de restaurar"), "wrong-space", "otro espacio"],
    [new Error("El restore terminó, pero la comprobación lógica no coincidió. No sigas trabajando y conserva el archivo original."), "unverified", "no quedó bien comprobada"],
  ];
  for (const [error, kind, phrase] of cases) {
    assert.equal(classifyBackupFailure(error), kind, error.message);
    const message = describeBackupFailure(error, kind === "not-empty" || kind === "unverified" ? "restore" : "validate");
    assert.match(message, new RegExp(phrase, "u"));
    assert.doesNotMatch(message, TECHNICAL);
    assert.doesNotMatch(message, /sections\.|checksum completo|digest|Restore /u);
  }
  assert.equal(describeBackupFailure(new Error("el JSON está truncado o mal formado"), "export"), "No se pudo guardar el archivo. Tus datos locales no cambiaron.");
  assert.match(describeBackupFailure(new Error("disco lleno"), "restore"), /no se pisó ningún historial/iu);
});

test("demo copy keeps the fictional label and still refuses restore", () => {
  assert.match(BACKUP_INTRO_DEMO, /Datos ficticios \/ demostración/u);
  assert.match(BACKUP_INTRO_DEMO, /no se restaura/u);
  assert.equal(backupTitle(true, "Datos ficticios / demostración"), "Respaldo local · Datos ficticios / demostración");
  assert.equal(backupCloseAction(true, false), "Volver al recorrido");
  assert.match(backupExportAnnouncement("Feria", "Datos ficticios / demostración"), /Datos ficticios \/ demostración/u);
});

test("announcements never dump a digest or invite overwrite", () => {
  assert.match(backupPreviewAnnouncement("Feria del sábado", true), /Archivo válido.*Revisa el resumen/u);
  assert.match(backupPreviewAnnouncement("Feria del sábado", false), /ya tiene datos.*no se puede pisar/u);
  assert.doesNotMatch(backupPreviewAnnouncement("Feria del sábado", true), TECHNICAL);
  assert.doesNotMatch(backupExportAnnouncement("Feria del sábado", null), TECHNICAL);
});

test("the workbench paints the shop-facing backup dialog, not kernel jargon", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /BACKUP_NAV_LABEL/);
  assert.match(workbench, /BACKUP_NAV_HINT/);
  assert.match(workbench, /backupExportAction\(/);
  assert.match(workbench, /backupPreviewLines\(/);
  assert.match(workbench, /describeBackupFailure\(/);
  assert.match(workbench, /backupCanRestore\(/);
  assert.match(workbench, /backupRestoreHint\(/);
  assert.match(workbench, /className="backup-dialog" role="dialog" aria-modal="true"/);
  assert.doesNotMatch(workbench, /digest lógico/);
  assert.doesNotMatch(workbench, /SHA-256/);
  assert.doesNotMatch(workbench, /Confirmo el restore/);
  assert.doesNotMatch(workbench, /Restaurando en una transacción/);
  assert.doesNotMatch(workbench, /JSON versionado/);
  assert.doesNotMatch(workbench, /Exportar o restaurar manualmente/);
});
