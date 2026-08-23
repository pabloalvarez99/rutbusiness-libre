import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { formatClp } from "../app/financial-contract.ts";
import {
  deriveLocalLedgerReport,
} from "../app/local-report.ts";
import type {
  AcceptedLedgerRecord,
  AuthorizedReportAgent,
  LocalReportFilters,
  PendingLedgerRecord,
} from "../app/local-report.ts";
import {
  REPORT_BACK,
  REPORT_CREDIT_FORMULA,
  REPORT_EMPTY,
  REPORT_EMPTY_PENDING,
  REPORT_EMPTY_SHOP,
  REPORT_EXPORT,
  REPORT_EXPORT_BUSY,
  REPORT_EXPORT_NOTE,
  REPORT_FILTER_LEGEND,
  REPORT_INCOME_FORMULA,
  REPORT_NAV_HINT,
  REPORT_NET_FORMULA,
  REPORT_OUTFLOW_FORMULA,
  REPORT_PENDING_TITLE,
  REPORT_RECEIPT_LINK,
  REPORT_TITLE,
  reportBreakdownLines,
  reportClock,
  reportEmptyAnnouncement,
  reportEmptyCopy,
  reportEventCount,
  reportOccurredStamp,
  reportPaymentLabel,
  reportRangeCopy,
  reportReceiptHint,
  reportTotalLines,
} from "../app/local-report-view.ts";

const TECHNICAL = /contrato browser v1|RFC 4180|manifest_digest|NEXT_PUBLIC|\bkernel\b|UUID|contabilidad|declaraci[oó]n tributaria|CSV y manifest/iu;
const SPACE = "0195f000-0000-7000-8000-000000000001";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const agents: AuthorizedReportAgent[] = [{ id: AGENT, name: "Caja Ñandú" }];

function uuid(number: number): string {
  return `0195f000-0000-7000-8000-${String(number).padStart(12, "0")}`;
}

function accepted(sequence: number, patch: Partial<AcceptedLedgerRecord> = {}): AcceptedLedgerRecord {
  const kind = patch.kind ?? "sale";
  return {
    spaceId: SPACE,
    eventId: uuid(1_000 + sequence),
    receiptId: uuid(2_000 + sequence),
    idempotencyKey: uuid(3_000 + sequence),
    localActivityId: uuid(4_000 + sequence),
    sequence: String(sequence),
    occurredAt: `2026-01-${String(sequence).padStart(2, "0")}T12:00:00.000Z`,
    acceptedAt: `2026-01-${String(sequence).padStart(2, "0")}T12:00:01.000Z`,
    agentAssignmentId: AGENT,
    confirmerId: null,
    kind,
    amountClp: "4500",
    paymentMethod: kind === "credit" ? null : "efectivo",
    description: `Evento ${sequence}`,
    person: kind === "credit" || kind === "payment" ? "Ana" : null,
    compensatesEventId: null,
    synthetic: false,
    ...patch,
  };
}

function pending(ordinal: number, patch: Partial<PendingLedgerRecord> = {}): PendingLedgerRecord {
  return {
    spaceId: SPACE,
    idempotencyKey: uuid(9_000 + ordinal),
    localActivityId: uuid(8_000 + ordinal),
    enqueueOrdinal: String(ordinal),
    occurredAt: "2026-01-02T12:00:00.000Z",
    agentAssignmentId: AGENT,
    kind: "sale",
    amountClp: "1200",
    paymentMethod: "efectivo",
    description: "Venta todavía en cola",
    person: null,
    status: "queued",
    error: null,
    synthetic: false,
    ...patch,
  };
}

function filters(patch: Partial<LocalReportFilters> = {}): LocalReportFilters {
  return {
    dateStart: "2025-01-01",
    dateEnd: "2027-12-31",
    timeZone: "UTC",
    paymentMethod: "all",
    eventType: "all",
    agentAssignmentId: null,
    ...patch,
  };
}

function formatAmount(clp: string): string {
  return formatClp(BigInt(clp));
}

function sentences(text: string): string[] {
  return text.trim().split(/[.!?]+/u).map((part) => part.trim()).filter(Boolean);
}

test("the empty report is one sentence and never a table of zeros", () => {
  assert.equal(sentences(REPORT_EMPTY).length, 1);
  assert.match(REPORT_EMPTY, /movimientos aceptados/u);
  assert.doesNotMatch(REPORT_EMPTY, /\$0|totales en cero|tabla/u);
  assert.doesNotMatch(REPORT_EMPTY, TECHNICAL);
  assert.equal(reportEmptyAnnouncement(0), REPORT_EMPTY);
  assert.equal(reportEmptyAnnouncement(2), `${REPORT_EMPTY} ${REPORT_EMPTY_PENDING}`);
  assert.equal(sentences(REPORT_EMPTY_SHOP).length, 1);
  assert.equal(reportEmptyCopy({ shopEmpty: true, pendingCount: 0 }), REPORT_EMPTY_SHOP);
  assert.equal(reportEmptyCopy({ shopEmpty: false, pendingCount: 0 }), REPORT_EMPTY);
  assert.notEqual(REPORT_EMPTY_SHOP, REPORT_EMPTY);
  assert.doesNotMatch(REPORT_EMPTY_SHOP, /\$0|per[ií]odo/u);
  assert.equal(reportRangeCopy(null), null);
});

test("a full period shows exact CLP totals with the accepted-only formulas", async () => {
  const result = await deriveLocalLedgerReport({
    spaceId: SPACE,
    synthetic: false,
    authorizedAgents: agents,
    accepted: [
      accepted(1, { kind: "sale", amountClp: "4500" }),
      accepted(2, { kind: "expense", amountClp: "1500", paymentMethod: "transferencia" }),
    ],
    pending: [pending(1)],
    filters: filters(),
  });

  const lines = reportTotalLines(result.totals, formatAmount);
  assert.deepEqual(lines.map((line) => line.label), [
    REPORT_INCOME_FORMULA,
    REPORT_OUTFLOW_FORMULA,
    REPORT_NET_FORMULA,
  ]);
  assert.deepEqual(lines.map((line) => line.amount), ["$4.500", "$1.500", "$3.000"]);
  assert.equal(lines.some((line) => line.amount.includes("1.200") || line.amount.includes("1200")), false);
  assert.equal(result.pendingRows[0].amountClp, "1200");
  assert.match(REPORT_PENDING_TITLE, /fuera de los totales/u);
  assert.equal(reportRangeCopy(result.eventRange), "Secuencia visible 1–2 · 2 movimientos aceptados.");
  assert.match(reportClock("America/Santiago"), /inclusivas.*reloj.*zona horaria.*America\/Santiago/u);
  assert.doesNotMatch(reportClock("America/Santiago"), TECHNICAL);
});

test("pending sales stay out of the accepted totals and payment breakdown", async () => {
  const result = await deriveLocalLedgerReport({
    spaceId: SPACE,
    synthetic: false,
    authorizedAgents: agents,
    accepted: [accepted(1, { kind: "sale", amountClp: "4500" })],
    pending: [pending(1, { amountClp: "9999", description: "No debe entrar" })],
    filters: filters(),
  });

  assert.deepEqual(result.totals, { incomeClp: "4500", outflowClp: "0", netClp: "4500", creditClp: "0" });
  const totals = reportTotalLines(result.totals, formatAmount);
  assert.deepEqual(totals.map((line) => line.amount), ["$4.500", "$0", "$4.500"]);
  assert.equal(totals.some((line) => line.amount.includes("9.999")), false);
  const efectivo = result.paymentBreakdown.find((entry) => entry.paymentMethod === "efectivo");
  assert.ok(efectivo);
  assert.deepEqual(
    reportBreakdownLines(efectivo, formatAmount).map((line) => line.amount),
    ["$4.500", "$0", "$4.500"],
  );
  assert.equal(result.rows.some((row) => row.amountClp === "9999"), false);
  assert.equal(result.pendingRows[0].amountClp, "9999");
});

test("filter, clock and export copy read as a report a person would download", () => {
  assert.equal(REPORT_TITLE, "Informe local");
  assert.equal(REPORT_NAV_HINT, "Lo ya aceptado en este espacio");
  assert.equal(REPORT_FILTER_LEGEND, "Período");
  assert.equal(REPORT_EXPORT, "Descargar este informe");
  assert.equal(REPORT_EXPORT_BUSY, "Preparando la descarga…");
  assert.match(REPORT_EXPORT_NOTE, /CSV/u);
  assert.doesNotMatch(REPORT_EXPORT, /manifest/iu);
  assert.doesNotMatch(`${REPORT_EXPORT} ${REPORT_EXPORT_NOTE} ${REPORT_BACK}`, TECHNICAL);
  assert.equal(reportPaymentLabel("efectivo"), "Efectivo");
  assert.equal(reportPaymentLabel("otro"), "Otro medio");
  assert.equal(reportPaymentLabel(null), "Sin medio · fiado");
  assert.equal(reportEventCount("1"), "1 movimiento");
  assert.equal(reportEventCount("12"), "12 movimientos");
  assert.equal(reportReceiptHint("0195f000-0000-7000-8000-00000000abcd"), "Comprobante 0000abcd");
  assert.match(reportOccurredStamp("2026-01-01T12:00:00.000Z", "UTC"), /ene/iu);
  for (const label of [REPORT_INCOME_FORMULA, REPORT_OUTFLOW_FORMULA, REPORT_NET_FORMULA, REPORT_CREDIT_FORMULA, REPORT_RECEIPT_LINK]) {
    assert.doesNotMatch(label, TECHNICAL);
  }
});

test("the workbench paints the shop-facing report, not a UUID dump", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /reportEmptyCopy\(/);
  assert.match(workbench, /REPORT_EXPORT/);
  assert.match(workbench, /reportClock\(/);
  assert.match(workbench, /reportTotalLines\(/);
  assert.match(workbench, /className="report-empty"/);
  assert.match(workbench, /htmlFor="report-date-start"/);
  assert.match(workbench, /htmlFor="report-date-end"/);
  assert.match(workbench, /htmlFor="report-payment"/);
  assert.doesNotMatch(workbench, /Descargar CSV y manifest/);
  assert.doesNotMatch(workbench, /contrato browser v1/);
  assert.doesNotMatch(workbench, /No se presentan totales en cero/);
  assert.doesNotMatch(workbench, /row\.eventId/);
  assert.doesNotMatch(workbench, /row\.agentAssignmentId/);
});
