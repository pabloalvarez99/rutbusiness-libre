import { intentLabels, paymentLabels } from "./financial-contract.ts";
import type { IntentKind, PaymentMethod } from "./sync-contract.ts";
import type { LocalPaymentBreakdown, LocalReportTotals, ReportMovement } from "./local-report.ts";

/** Shop-facing Informes copy. Formulas, digest and CSV stay in `local-report.ts`. */

export const REPORT_NAV_HINT = "Lo ya aceptado en este espacio";
export const REPORT_TITLE = "Informe local";
export const REPORT_CLOSE_LABEL = "Cerrar Informe local";
export const REPORT_FILTER_LEGEND = "Período";
export const REPORT_DATE_START_LABEL = "Desde";
export const REPORT_DATE_END_LABEL = "Hasta";
export const REPORT_PAYMENT_LABEL = "Medio de pago";
export const REPORT_TYPE_LABEL = "Tipo";
export const REPORT_AGENT_LABEL = "Quién anotó";
export const REPORT_AGENT_ALL = "Todos en este espacio";
export const REPORT_EMPTY = "No hay movimientos aceptados en este período.";
export const REPORT_EMPTY_SHOP = "Aún no hay movimientos anotados en este espacio.";
export const REPORT_EMPTY_PENDING = "Los pendientes quedan fuera de los totales.";
export const REPORT_EXPORT = "Descargar este informe";
export const REPORT_EXPORT_BUSY = "Preparando la descarga…";
export const REPORT_EXPORT_NOTE =
  "Se guarda un CSV de los movimientos aceptados en este dispositivo. No incluye pendientes, conversaciones ni datos privados.";
export const REPORT_BACK = "Volver a registrar movimientos";
export const REPORT_INCOME_FORMULA = "Ingresos = ventas + abonos";
export const REPORT_OUTFLOW_FORMULA = "Salidas = gastos";
export const REPORT_NET_FORMULA = "Movimiento neto = ingresos − salidas";
export const REPORT_CREDIT_FORMULA = "Fiados, sin movimiento de caja y fuera del neto";
export const REPORT_PENDING_TITLE = "Pendientes locales, fuera de los totales";
export const REPORT_RECEIPT_LINK = "Ver comprobante e historial inmutable";

export type ReportTotalLine = {
  key: "income" | "outflow" | "net" | "credit";
  label: string;
  amount: string;
};

export function reportClock(timeZone: string): string {
  return `Las dos fechas son inclusivas según el reloj y la zona horaria de este dispositivo: ${timeZone}.`;
}

export function reportEmptyAnnouncement(pendingCount: number): string {
  return pendingCount > 0 ? `${REPORT_EMPTY} ${REPORT_EMPTY_PENDING}` : REPORT_EMPTY;
}

/** A shop that never recorded anything is not the same as an empty filter. */
export function reportEmptyCopy(input: { shopEmpty: boolean; pendingCount: number }): string {
  if (input.shopEmpty) return REPORT_EMPTY_SHOP;
  return reportEmptyAnnouncement(input.pendingCount);
}

export function reportTotalLines(
  totals: LocalReportTotals,
  formatAmount: (clp: string) => string,
): ReportTotalLine[] {
  const lines: ReportTotalLine[] = [
    { key: "income", label: REPORT_INCOME_FORMULA, amount: formatAmount(totals.incomeClp) },
    { key: "outflow", label: REPORT_OUTFLOW_FORMULA, amount: formatAmount(totals.outflowClp) },
    { key: "net", label: REPORT_NET_FORMULA, amount: formatAmount(totals.netClp) },
  ];
  if (totals.creditClp !== "0") {
    lines.push({ key: "credit", label: REPORT_CREDIT_FORMULA, amount: formatAmount(totals.creditClp) });
  }
  return lines;
}

export function reportPaymentLabel(method: PaymentMethod | "sin_medio" | null): string {
  if (!method || method === "sin_medio") return "Sin medio · fiado";
  return paymentLabels[method];
}

export function reportMovementLabel(movement: ReportMovement): string {
  if (movement === "income") return "Entrada";
  if (movement === "outflow") return "Salida";
  return "Sin movimiento de caja";
}

export function reportKindLabel(kind: IntentKind): string {
  return intentLabels[kind];
}

export function reportEventCount(count: string): string {
  return count === "1" ? "1 movimiento" : `${count} movimientos`;
}

export function reportRangeCopy(
  range: { firstSequence: string; lastSequence: string; acceptedEvents: string } | null,
): string | null {
  if (!range) return null;
  return `Secuencia visible ${range.firstSequence}–${range.lastSequence} · ${reportEventCount(range.acceptedEvents)} aceptado${range.acceptedEvents === "1" ? "" : "s"}.`;
}

export function reportOccurredStamp(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("es-CL", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).format(new Date(iso));
}

export function reportReceiptHint(receiptId: string): string {
  return `Comprobante ${receiptId.slice(-8)}`;
}

export function reportBreakdownLines(
  entry: LocalPaymentBreakdown,
  formatAmount: (clp: string) => string,
): Array<{ label: string; amount: string }> {
  const lines = [
    { label: "Ingresos", amount: formatAmount(entry.incomeClp) },
    { label: "Salidas", amount: formatAmount(entry.outflowClp) },
    { label: "Neto", amount: formatAmount(entry.netClp) },
  ];
  if (entry.creditClp !== "0") lines.push({ label: "Fiado", amount: formatAmount(entry.creditClp) });
  return lines;
}
