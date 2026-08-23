import assert from "node:assert/strict";
import test from "node:test";
import { inferFinancialReview } from "../app/financial-contract.ts";
import type { InferredFinancialReview } from "../app/financial-contract.ts";
import {
  describeDenial,
  firstReviewError,
  paymentLine,
  recordedReceipt,
  reviewErrors,
} from "../app/financial-review.ts";
import type { DenialReceipt } from "../app/sync-contract.ts";

const TECHNICAL = /[{}]|missing_capability|command_amount_exceeded|command_budget_exhausted|record_sales|record_credit|record_payments|record_expenses|\bkernel\b|HTTP\s*\d{3}|NEXT_PUBLIC|"reason"|"status"/u;

function draft(overrides: Partial<InferredFinancialReview> = {}): InferredFinancialReview {
  return {
    kind: "sale",
    description: "Tomates del puesto",
    amount: "4500",
    person: "",
    paymentMethod: "efectivo",
    ...overrides,
  };
}

test("the review accepts a complete sale and keeps CLP as a whole peso", () => {
  const errors = reviewErrors(draft({ amount: "4.500" }));
  assert.deepEqual(errors, {});
  assert.equal(firstReviewError(errors), undefined);
  assert.equal(reviewErrors(draft({ amount: "4.500,50" })).amount, "Usa pesos enteros sin comas ni decimales.");
  assert.equal(reviewErrors(draft({ amount: "-4500" })).amount, "El monto no puede ser negativo.");
  assert.match(reviewErrors(draft({ amount: "" })).amount ?? "", /Escribe un monto/u);
});

test("a sale, abono and gasto require an explicit payment method; a fiado never does", () => {
  assert.equal(reviewErrors(draft({ paymentMethod: null })).paymentMethod, "Elige el medio de pago.");
  assert.equal(reviewErrors(draft({ kind: "expense", paymentMethod: null })).paymentMethod, "Elige el medio de pago.");
  assert.equal(reviewErrors(draft({ kind: "payment", person: "Rosa", paymentMethod: null })).paymentMethod, "Elige el medio de pago.");
  assert.equal(reviewErrors(draft({ kind: "credit", person: "Rosa", paymentMethod: null })).paymentMethod, undefined);
  assert.equal(paymentLine("credit", null), "Sin medio de pago: queda fiado");
  assert.equal(paymentLine("sale", "efectivo"), "Medio de pago: Efectivo");
});

test("review UI states name the first missing fact in the amount-first order", () => {
  const emptySale = reviewErrors(draft({ description: "", amount: "", paymentMethod: null }));
  assert.equal(firstReviewError(emptySale), "amount");
  assert.equal(emptySale.description, "Describe qué pasó.");
  assert.equal(emptySale.paymentMethod, "Elige el medio de pago.");
  assert.equal(emptySale.person, undefined);

  const fiado = reviewErrors(draft({ kind: "credit", amount: "3000", person: "", paymentMethod: null }));
  assert.equal(firstReviewError(fiado), "person");
  assert.equal(fiado.person, "Indica quién recibió el fiado.");
  assert.equal(fiado.paymentMethod, undefined);

  const abono = reviewErrors(draft({ kind: "payment", amount: "3000", person: "", paymentMethod: "transferencia" }));
  assert.equal(abono.person, "Indica quién hizo el abono.");

  const inferred = inferFinancialReview("algo pasó");
  const unknown = reviewErrors(inferred);
  assert.equal(firstReviewError(unknown), "amount");
  assert.match(unknown.kind ?? "", /Elígelo|Elige/u);
});

test("the receipt in the thread says what was recorded, not a generic ok", () => {
  const receipt = "0195f000-0000-7000-8000-00000000abcd";
  assert.equal(
    recordedReceipt({ kind: "sale", amountClp: 4500, person: "", paymentMethod: "efectivo", receipt }),
    "Dejé anotada una venta de $4.500 en efectivo. Comprobante local 0000abcd.",
  );
  assert.equal(
    recordedReceipt({ kind: "credit", amountClp: 3000, person: "Rosa", paymentMethod: null, receipt }),
    "Dejé anotado un fiado de $3.000 a Rosa. Queda fiado. Comprobante local 0000abcd.",
  );
  assert.equal(
    recordedReceipt({ kind: "payment", amountClp: 12_000, person: "Rosa", paymentMethod: "transferencia", receipt }),
    "Dejé anotado un abono de $12.000 de Rosa por transferencia. Comprobante local 0000abcd.",
  );
  assert.equal(
    recordedReceipt({ kind: "expense", amountClp: 8000, person: "", paymentMethod: "otro", receipt }),
    "Dejé anotado un gasto de $8.000 por otro medio. Comprobante local 0000abcd.",
  );
  assert.equal(
    recordedReceipt({
      kind: "sale", amountClp: 12_400, person: "", paymentMethod: "transferencia", receipt, synthetic: true,
    }),
    "Dejé anotada una venta ficticia de $12.400 por transferencia. Comprobante demo 0000abcd; no se usó la red.",
  );
  assert.doesNotMatch(recordedReceipt({
    kind: "sale", amountClp: 4500, person: "", paymentMethod: "efectivo", receipt,
  }), /\bok\b|JSON/u);
});

test("kernel denials surface in Spanish a shop owner can act on, never as JSON", () => {
  const jsonDump = JSON.stringify({
    reason: "missing_capability",
    error: { code: "record_sales", status: 403 },
  });
  const cases: Array<Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp"> & { message: string }> = [
    {
      id: "0195f000-0000-7000-8000-00000000aa01",
      reason: "missing_capability",
      kind: "sale",
      amount: 4500,
      max_command_clp: null,
      message: jsonDump,
    },
    {
      id: "0195f000-0000-7000-8000-00000000aa02",
      reason: "command_amount_exceeded",
      kind: "expense",
      amount: 50_000,
      max_command_clp: 20_000,
      message: "El monto supera el máximo por registro de $20000. Aumenta ese límite o reduce el monto",
    },
    {
      id: "0195f000-0000-7000-8000-00000000aa03",
      reason: "command_budget_exhausted",
      kind: "payment",
      amount: 3000,
      max_command_clp: 500_000,
      message: jsonDump,
    },
  ];
  const [missing, exceeded, exhausted] = cases.map(describeDenial);
  assert.match(missing, /no tiene permiso para anotar ventas/u);
  assert.match(missing, /Control de agentes/u);
  assert.match(missing, /registro nuevo/u);
  assert.match(missing, /aa01/u);
  assert.match(exceeded, /\$50\.000/u);
  assert.match(exceeded, /\$20\.000/u);
  assert.match(exceeded, /monto menor/u);
  assert.match(exhausted, /número de registros/u);
  assert.match(exhausted, /Control de agentes/u);
  for (const copy of [missing, exceeded, exhausted]) {
    assert.doesNotMatch(copy, TECHNICAL);
    assert.doesNotMatch(copy, /\{"reason"/u);
    assert.equal(copy.includes(jsonDump), false);
  }
});
