import { describeDenial } from "./financial-review.ts";
import {
  SYNC_HTTP_FAILURE,
  SYNC_NETWORK_FAILURE,
  SYNC_OFFLINE_NOTICE,
  SYNC_TIMEOUT_NOTICE,
} from "./sync-contract.ts";
import type { DenialReceipt } from "./sync-contract.ts";

/** The four durable sale states. Protocol names stay here; the screen never prints them. */
export type VisibleSaleStatus = "queued" | "confirmed" | "error" | "denied";

export const SALE_QUEUED =
  "Quedó anotado en este dispositivo. Se enviará cuando haya internet.";
export const SALE_CONFIRMED =
  "El servidor ya lo tiene. Eso no es un respaldo.";
export const SALE_ERROR =
  "No se pudo enviar. Sigue en este dispositivo; puedes reintentar.";
export const SALE_DENIED =
  "No se aceptó. No es un fallo de envío. Ajusta el permiso o el tope del ayudante y crea un registro nuevo.";
export const SALE_LOCAL_ONLY = "Quedó anotado solo en este dispositivo.";
export const SALE_RETRY_ACTION = "Reintentar ahora";

const SALE_ERROR_LEAK =
  /\bACK\b|protocol_version|idempotency|accepted_event|rutbusiness\.|NEXT_PUBLIC|HTTP\s*\d{3}|Failed to fetch|TypeError|[{}]|recibo remoto|evento aceptado|versión compatible|comando local tiene/iu;

const SHOP_SAFE_NOTICES = new Set([
  SYNC_OFFLINE_NOTICE,
  SYNC_NETWORK_FAILURE,
  SYNC_TIMEOUT_NOTICE,
  SYNC_HTTP_FAILURE,
  SALE_ERROR,
]);

export function saleQueuedNotice(online: boolean): string {
  return online
    ? "Quedó anotado en este dispositivo. Se enviará ahora."
    : "Quedó anotado en este dispositivo. Sin internet eso es normal; se enviará cuando vuelva.";
}

export function saleConfirmedCopy(remoteReceiptId?: string | null): string {
  const proof = remoteReceiptId?.trim() ? ` Comprobante ${remoteReceiptId.slice(-8)}.` : "";
  return `El servidor ya lo tiene.${proof} Eso no es un respaldo.`;
}

/**
 * A kernel no, never a generic send failure. Reason codes and ACK JSON stay off the screen.
 * The denied command is already terminal: this copy tells the person to create a new record.
 */
export function saleDeniedCopy(
  denial?: Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp"> | null,
): string {
  if (!denial) return SALE_DENIED;
  return `No se aceptó. No es un fallo de envío. ${describeDenial(denial)}`;
}

/** Shop Spanish for a failed send. ACK dumps, status codes and protocol names never pass through. */
export function describeSaleSyncError(detail?: string | null): string {
  const raw = detail?.trim() ?? "";
  if (!raw) return SALE_ERROR;
  if (SHOP_SAFE_NOTICES.has(raw)) return raw;
  if (SALE_ERROR_LEAK.test(raw)) return SALE_ERROR;
  return raw;
}

/** Only a failed send is retryable. Denied stays closed so the same command cannot fail open. */
export function saleRetryAction(status: VisibleSaleStatus): string | null {
  return status === "error" ? SALE_RETRY_ACTION : null;
}

export function saleStatusCopy(activity: {
  syncStatus: VisibleSaleStatus;
  syncError?: string | null;
  remoteReceiptId?: string | null;
  denialReceipt?: Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp"> | null;
}): string {
  if (activity.syncStatus === "queued") return SALE_QUEUED;
  if (activity.syncStatus === "confirmed") return saleConfirmedCopy(activity.remoteReceiptId);
  if (activity.syncStatus === "denied") return saleDeniedCopy(activity.denialReceipt);
  return describeSaleSyncError(activity.syncError);
}
