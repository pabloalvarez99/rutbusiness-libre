import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  SALE_DENIED,
  SALE_ERROR,
  SALE_LOCAL_ONLY,
  SALE_QUEUED,
  SALE_RETRY_ACTION,
  describeSaleSyncError,
  saleConfirmedCopy,
  saleDeniedCopy,
  saleQueuedNotice,
  saleRetryAction,
  saleStatusCopy,
} from "../app/outbox-status.ts";
import { describeDenial } from "../app/financial-review.ts";
import {
  ACK_VERSION,
  SYNC_HTTP_FAILURE,
  SYNC_NETWORK_FAILURE,
  describeSyncOutcome,
} from "../app/sync-contract.ts";
import type { DenialReceipt } from "../app/sync-contract.ts";

const TECHNICAL =
  /\bACK\b|protocol_version|idempotency|accepted_event|queued|confirmed|denied|\berror\b|HTTP\s*\d{3}|NEXT_PUBLIC|Failed to fetch|TypeError|recibo remoto|missing_capability|command_amount_exceeded|command_budget_exhausted|record_sales|[{}]/iu;

const RECEIPT = "0195f000-0000-7000-8000-00000000abcd";

function denial(
  patch: Partial<Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp">> = {},
): Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp"> {
  return {
    id: "0195f000-0000-7000-8000-00000000aa01",
    reason: "missing_capability",
    kind: "sale",
    amount: 4500,
    max_command_clp: null,
    ...patch,
  };
}

test("the four visible sale states speak shop Spanish, never protocol", () => {
  const ackDump = JSON.stringify({
    protocol_version: ACK_VERSION,
    accepted_event: { id: RECEIPT },
    receipt: { id: RECEIPT },
  });
  const queued = saleStatusCopy({ syncStatus: "queued" });
  const confirmed = saleStatusCopy({ syncStatus: "confirmed", remoteReceiptId: RECEIPT });
  const denied = saleStatusCopy({ syncStatus: "denied", denialReceipt: denial() });
  const errored = saleStatusCopy({ syncStatus: "error", syncError: ackDump });

  assert.equal(queued, SALE_QUEUED);
  assert.match(queued, /este dispositivo/u);
  assert.match(queued, /internet/u);
  assert.doesNotMatch(queued, /error|fallo|falla/iu);

  assert.match(confirmed, /servidor ya lo tiene/u);
  assert.match(confirmed, /no es un respaldo/iu);
  assert.match(confirmed, /0000abcd/u);
  assert.doesNotMatch(confirmed, /recibo remoto/iu);

  assert.match(denied, /no se aceptó/iu);
  assert.match(denied, /no es un fallo de envío/iu);
  assert.match(denied, /permiso para anotar ventas/u);
  assert.match(denied, /registro nuevo/u);
  assert.doesNotMatch(denied, /error al subir|no se pudo enviar|reintentar/iu);

  assert.equal(errored, SALE_ERROR);
  assert.match(errored, /no se pudo enviar/iu);
  assert.match(errored, /este dispositivo/u);
  assert.doesNotMatch(errored, /no se aceptó/iu);

  for (const copy of [queued, confirmed, denied, errored, SALE_LOCAL_ONLY, SALE_RETRY_ACTION]) {
    assert.doesNotMatch(copy, TECHNICAL, copy);
  }
});

test("offline queued is the expected path, not a failure", () => {
  const offline = saleQueuedNotice(false);
  const online = saleQueuedNotice(true);
  assert.match(offline, /sin internet eso es normal/iu);
  assert.match(offline, /se enviará cuando vuelva/u);
  assert.doesNotMatch(offline, /error|fallo|falla/iu);
  assert.match(online, /Se enviará ahora/u);
  assert.doesNotMatch(online, TECHNICAL);
  assert.doesNotMatch(offline, TECHNICAL);
});

test("denied is a kernel no and never offers retry of the same command", () => {
  const missing = saleDeniedCopy(denial());
  const exceeded = saleDeniedCopy(denial({
    id: "0195f000-0000-7000-8000-00000000aa02",
    reason: "command_amount_exceeded",
    kind: "expense",
    amount: 50_000,
    max_command_clp: 20_000,
  }));
  const exhausted = saleDeniedCopy(denial({
    id: "0195f000-0000-7000-8000-00000000aa03",
    reason: "command_budget_exhausted",
    kind: "payment",
    amount: 3000,
  }));
  const fallback = saleDeniedCopy(null);
  assert.equal(fallback, SALE_DENIED);
  assert.equal(missing.includes(describeDenial(denial())), true);
  for (const copy of [missing, exceeded, exhausted, fallback]) {
    assert.match(copy, /no se aceptó/iu);
    assert.match(copy, /no es un fallo de envío/iu);
    assert.doesNotMatch(copy, TECHNICAL, copy);
    assert.doesNotMatch(copy, /reintentar/iu);
  }
  assert.equal(saleRetryAction("denied"), null);
  assert.equal(saleRetryAction("queued"), null);
  assert.equal(saleRetryAction("confirmed"), null);
  assert.equal(saleRetryAction("error"), SALE_RETRY_ACTION);
  assert.match(SALE_RETRY_ACTION, /reintentar ahora/iu);
  assert.doesNotMatch(SALE_RETRY_ACTION, /ACK|JSON|carga/u);
});

test("ACK JSON and protocol errors never reach the sale record", () => {
  const ackDump = JSON.stringify({
    protocol_version: ACK_VERSION,
    space_id: "0195f000-0000-7000-8000-000000000001",
    idempotency_key: RECEIPT,
    accepted_event: { kind: "sale", amount: 4500 },
  });
  assert.equal(describeSaleSyncError(ackDump), SALE_ERROR);
  assert.equal(describeSaleSyncError("ACK sin versión compatible"), SALE_ERROR);
  assert.equal(describeSaleSyncError("ACK no corresponde al registro en cola"), SALE_ERROR);
  assert.equal(describeSaleSyncError("El evento aceptado no coincide con el registro local"), SALE_ERROR);
  assert.equal(describeSaleSyncError("El recibo remoto no coincide con el evento aceptado"), SALE_ERROR);
  assert.equal(describeSaleSyncError("HTTP 502"), SALE_ERROR);
  assert.equal(describeSaleSyncError(SYNC_NETWORK_FAILURE), SYNC_NETWORK_FAILURE);
  assert.equal(describeSaleSyncError(SYNC_HTTP_FAILURE), SYNC_HTTP_FAILURE);
  assert.equal(describeSaleSyncError(null), SALE_ERROR);
  assert.equal(saleConfirmedCopy(RECEIPT).includes(ackDump), false);
});

test("mixed drain notices keep a denial distinct from a send failure", () => {
  const notice = describeSyncOutcome({
    confirmedFinancial: 1,
    confirmedControls: 0,
    deniedFinancial: 1,
    pending: 0,
    failed: 0,
    reconciliationDiverged: false,
    reconciliationFailed: false,
  });
  assert.match(notice, /confirmado por el servidor/u);
  assert.match(notice, /1 movimiento no se aceptó/u);
  assert.match(notice, /no es un fallo de envío/u);
  assert.doesNotMatch(notice, /rechazado.*recibo/u);
});

test("the workbench renders the four states from the copy owner", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /saleStatusCopy\(/);
  assert.match(workbench, /saleRetryAction\(activity\.syncStatus\)/);
  assert.match(workbench, /SALE_RETRY_ACTION/);
  assert.match(workbench, /saleQueuedNotice\(/);
  assert.match(workbench, /describeSaleSyncError\(/);
  assert.doesNotMatch(workbench, /Error al subir:/);
  assert.doesNotMatch(workbench, /Reintentar carga/);
  assert.doesNotMatch(workbench, /recibo remoto/);
  assert.doesNotMatch(workbench, /activity\.syncError \?\?/);
});
