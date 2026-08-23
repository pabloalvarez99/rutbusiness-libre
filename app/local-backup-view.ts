import { LEGACY_LOCAL_BACKUP_VERSION } from "./local-backup.ts";
import type { LocalBackupPreview } from "./local-backup.ts";

/** Shop-facing Respaldo local copy. Validation, digest and restore stay in `local-backup.ts`. */

export const BACKUP_NAV_LABEL = "Respaldo local";
export const BACKUP_NAV_HINT = "Archivo de este espacio, no de la nube";
export const BACKUP_NAV_HINT_DEMO = "Exportar datos ficticios";
export const BACKUP_TITLE = "Respaldo local";
export const BACKUP_CLOSE_LABEL = "Cerrar Respaldo local";
export const BACKUP_PRIVATE_LEAD = "Archivo privado.";
export const BACKUP_PRIVATE =
  "Contiene información de tu negocio y conversaciones locales. No está cifrado: guárdalo donde solo tú puedas acceder.";
export const BACKUP_INTRO =
  "Guarda un archivo de este espacio en este dispositivo. No es una copia en la nube ni un respaldo automático.";
export const BACKUP_INTRO_DEMO =
  "Descarga una copia local del recorrido. El JSON y su metadata dicen Datos ficticios / demostración; no se restaura como un espacio real.";
export const BACKUP_PRIVATE_DEMO_LEAD = "Datos ficticios / demostración.";
export const BACKUP_PRIVATE_DEMO =
  "No contiene un negocio, dinero, personas ni credenciales reales. Aun así, el archivo queda solo bajo tu control local.";
export const BACKUP_EXPORT_TITLE = "Guardar un archivo de este espacio";
export const BACKUP_EXPORT_TITLE_DEMO = "Exportar esta demostración";
export const BACKUP_EXPORT_HINT =
  "Queda un archivo de este espacio en este teléfono o computador. No se sube a la nube.";
export const BACKUP_EXPORT_BUSY = "Preparando el archivo…";
export const BACKUP_RESTORE_TITLE = "Traer una copia a un perfil vacío";
export const BACKUP_RESTORE_HINT =
  "Primero verás qué hay en el archivo. Si este perfil ya tiene datos, no se pisan.";
export const BACKUP_EMPTY_TARGET =
  "Si tienes una copia, elige el archivo; solo se trae a un perfil vacío.";

export function backupRestoreHint(spaceEmpty: boolean): string {
  return spaceEmpty ? BACKUP_EMPTY_TARGET : BACKUP_RESTORE_HINT;
}

export const BACKUP_FILE_LABEL = "Elegir el archivo de este espacio";
export const BACKUP_PREVIEW_TITLE = "Esto es lo que hay en el archivo";
export const BACKUP_CHECKSUM_OK = "El archivo está completo y no fue alterado";
export const BACKUP_BLOCKED =
  "Este perfil ya tiene datos. Para no pisarlos, abre un perfil vacío en este navegador.";
export const BACKUP_CONFIRM =
  "Confirmo que este perfil está vacío y quiero traer exactamente lo del archivo, sin pisar otro historial.";
export const BACKUP_SUCCESS = "Listo. La copia de este espacio quedó en este perfil. No se pisó ningún historial.";
export const BACKUP_BACK = "Volver sin cambiar nada";
export const BACKUP_BACK_DONE = "Cerrar";
export const BACKUP_BACK_DEMO = "Volver al recorrido";
export const BACKUP_RESTORE_BUSY = "Trayendo la copia…";
export const BACKUP_RESTORE_NOTICE = "Copia de este espacio lista en este perfil. No se usó internet.";
export const BACKUP_EXPORT_NOTICE_DEMO = "Respaldo local de demostración exportado sin usar la red.";

export type BackupFailureKind = "corrupt" | "wrong-version" | "not-empty" | "wrong-space" | "unverified" | "generic";
export type BackupFailurePhase = "export" | "validate" | "restore";

export type BackupPreviewLine = { label: string; value: string };

const FAILURE_COPY: Record<BackupFailureKind, string> = {
  corrupt: "Este archivo está dañado o incompleto. Elige el original. No se escribió nada.",
  "wrong-version": "Esta app no puede leer esta versión del archivo. No se escribió nada.",
  "not-empty": "Este perfil ya tiene datos. Para no pisarlos, usa un perfil vacío. No se escribió nada.",
  "wrong-space": "Este archivo es de otro espacio. Entra a ese espacio antes de restaurar. No se escribió nada.",
  unverified: "La copia no quedó bien comprobada. No sigas anotando y conserva el archivo original.",
  generic: "Este archivo no es un respaldo válido de este espacio. No se escribió nada.",
};

const EXPORT_FAILURE = "No se pudo guardar el archivo. Tus datos locales no cambiaron.";
const RESTORE_FAILURE =
  "No se pudo traer la copia. Revisa que el perfil siga vacío y vuelve a elegir el archivo. No se pisó ningún historial.";

export function backupTitle(demoMode: boolean, demoLabel: string): string {
  return demoMode ? `${BACKUP_TITLE} · ${demoLabel}` : BACKUP_TITLE;
}

export function backupEyebrow(spaceName: string): string {
  return `Este espacio · ${spaceName}`;
}

export function backupExportAction(spaceName: string): string {
  return `Descargar copia de “${spaceName}”`;
}

export function backupRestoreAction(spaceName: string): string {
  return `Traer “${spaceName}” a este perfil vacío`;
}

export function backupCloseAction(demoMode: boolean, succeeded: boolean): string {
  if (demoMode) return BACKUP_BACK_DEMO;
  return succeeded ? BACKUP_BACK_DONE : BACKUP_BACK;
}

export function backupFormatLabel(formatVersion: string): string {
  if (formatVersion === LEGACY_LOCAL_BACKUP_VERSION) return "Copia anterior; esta app la entiende";
  return "Copia que esta app entiende";
}

export function backupPreviewDate(iso: string): string {
  return new Intl.DateTimeFormat("es-CL", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

export function backupPreviewCounts(counts: LocalBackupPreview["counts"]): string {
  return `${counts.activities} movimientos · ${counts.agents} agentes · ${counts.messages} mensajes · ${counts.outbox} en cola`;
}

export function backupPreviewLines(preview: LocalBackupPreview): BackupPreviewLine[] {
  return [
    { label: "Espacio", value: preview.spaceName },
    { label: "Fecha del archivo", value: backupPreviewDate(preview.createdAt) },
    { label: "Qué es", value: backupFormatLabel(preview.formatVersion) },
    { label: "Integridad", value: BACKUP_CHECKSUM_OK },
    { label: "Contenido", value: backupPreviewCounts(preview.counts) },
  ];
}

export function backupCanRestore(state: {
  targetEmpty: boolean | null;
  confirmed: boolean;
  succeeded: boolean;
  busy: boolean;
}): boolean {
  return state.targetEmpty === true && state.confirmed && !state.succeeded && !state.busy;
}

export function classifyBackupFailure(error: unknown): BackupFailureKind {
  const text = error instanceof Error ? error.message : String(error);
  if (/ya contiene datos/u.test(text)) return "not-empty";
  if (/versión del formato|pareja versión\/esquema/u.test(text)) return "wrong-version";
  if (/otro perfil|otro espacio|identidad visible del espacio/u.test(text)) return "wrong-space";
  if (/comprobación lógica no coincidió/u.test(text)) return "unverified";
  if (/truncado|mal formado|checksum|digest lógico|no es válido/u.test(text)) return "corrupt";
  return "generic";
}

export function describeBackupFailure(error: unknown, phase: BackupFailurePhase): string {
  if (phase === "export") return EXPORT_FAILURE;
  const kind = classifyBackupFailure(error);
  if (phase === "restore" && kind === "generic") return RESTORE_FAILURE;
  return FAILURE_COPY[kind];
}

export function backupExportAnnouncement(spaceName: string, demoLabel: string | null): string {
  if (demoLabel) return `Copia local lista: ${demoLabel}. El archivo quedó marcado como demostración.`;
  return `Copia de “${spaceName}” lista en este dispositivo. Guárdala donde solo tú la veas.`;
}

export function backupValidatingAnnouncement(): string {
  return "Revisando el archivo completo, sin escribir nada…";
}

export function backupPreviewAnnouncement(spaceName: string, empty: boolean): string {
  return empty
    ? `Archivo válido de “${spaceName}”. Revisa el resumen antes de traerlo aquí.`
    : "Archivo válido, pero este perfil ya tiene datos y no se puede pisar ni combinar.";
}

export function backupRejectedAnnouncement(): string {
  return "Archivo rechazado. No se cambió ningún dato local.";
}

export function backupRestoreBusyAnnouncement(): string {
  return "Trayendo la copia a este perfil vacío…";
}

export function backupRestoreDoneAnnouncement(): string {
  return "Copia lista en este perfil. No se usó internet.";
}

export function backupRestoreFailedAnnouncement(): string {
  return "No se trajo la copia. No quedó un estado a medias.";
}

export function backupExportFailedAnnouncement(): string {
  return "No se pudo guardar el archivo local.";
}
