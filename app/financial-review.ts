import { formatClp, intentLabels, parseClpInput, paymentLabels } from "./financial-contract.ts";
import type { InferredFinancialReview } from "./financial-contract.ts";
import type { DenialReceipt, IntentKind, PaymentMethod } from "./sync-contract.ts";

/** The editable final review: amount first, then the facts a person checks before money moves. */
export type ReviewField = "amount" | "kind" | "description" | "person" | "paymentMethod";
export type ReviewErrors = Partial<Record<ReviewField, string>>;

export const REVIEW_FIELD_ORDER: ReviewField[] = ["amount", "kind", "description", "person", "paymentMethod"];

/** Same rules the confirm path applies: whole CLP, explicit payment except fiado, a person on fiado and abono. */
export function reviewErrors(draft: InferredFinancialReview): ReviewErrors {
  const amountResult = parseClpInput(draft.amount);
  const errors: ReviewErrors = {};
  if (!amountResult.ok) errors.amount = draft.amountIssue ?? amountResult.error;
  if (!draft.kind) errors.kind = draft.kindIssue ?? "Elige el tipo de movimiento.";
  if (!draft.description.trim()) errors.description = "Describe qué pasó.";
  if ((draft.kind === "credit" || draft.kind === "payment") && !draft.person.trim()) {
    errors.person = draft.kind === "credit" ? "Indica quién recibió el fiado." : "Indica quién hizo el abono.";
  }
  if (draft.kind && draft.kind !== "credit" && !draft.paymentMethod) errors.paymentMethod = "Elige el medio de pago.";
  return errors;
}

export function firstReviewError(errors: ReviewErrors): ReviewField | undefined {
  return REVIEW_FIELD_ORDER.find((field) => errors[field]);
}

export function paymentLine(kind: IntentKind, paymentMethod: PaymentMethod | null): string {
  if (kind === "credit") return "Sin medio de pago: queda fiado";
  return paymentMethod ? `Medio de pago: ${paymentLabels[paymentMethod]}` : "Medio de pago: no registrado";
}

function paymentPhrase(kind: IntentKind, paymentMethod: PaymentMethod | null): string {
  if (kind === "credit") return ". Queda fiado";
  if (paymentMethod === "efectivo") return " en efectivo";
  if (paymentMethod === "transferencia") return " por transferencia";
  if (paymentMethod === "otro") return " por otro medio";
  return "";
}

function personPhrase(kind: IntentKind, person: string): string {
  const name = person.trim();
  if (!name) return "";
  if (kind === "credit") return ` a ${name}`;
  if (kind === "payment") return ` de ${name}`;
  return "";
}

/**
 * The thread line after confirm: what was recorded, never a generic ok.
 * The last eight characters of the local receipt identify the comprobante without dumping the UUID.
 */
export function recordedReceipt(entry: {
  kind: IntentKind;
  amountClp: number;
  person: string;
  paymentMethod: PaymentMethod | null;
  receipt: string;
  synthetic?: boolean;
}): string {
  const feminine = entry.kind === "sale";
  const noun = intentLabels[entry.kind].toLocaleLowerCase("es-CL");
  const fictive = entry.synthetic ? (feminine ? " ficticia" : " ficticio") : "";
  const proof = entry.synthetic
    ? `Comprobante demo ${entry.receipt.slice(-8)}; no se usó la red.`
    : `Comprobante local ${entry.receipt.slice(-8)}.`;
  return `Dejé anotad${feminine ? "a" : "o"} ${feminine ? "una" : "un"} ${noun}${fictive} de ${formatClp(entry.amountClp)}${personPhrase(entry.kind, entry.person)}${paymentPhrase(entry.kind, entry.paymentMethod)}. ${proof}`;
}

function capabilityAction(kind: IntentKind): string {
  switch (kind) {
    case "sale":
      return "anotar ventas";
    case "credit":
      return "anotar fiados";
    case "payment":
      return "anotar abonos";
    case "expense":
      return "anotar gastos";
  }
}

/**
 * A kernel denial in Spanish a shop owner can act on. Reason codes, capability ids
 * and JSON never reach the screen; capability and budget semantics stay with the kernel.
 */
export function describeDenial(denial: Pick<DenialReceipt, "id" | "reason" | "kind" | "amount" | "max_command_clp">): string {
  const kindLabel = intentLabels[denial.kind].toLocaleLowerCase("es-CL");
  let action: string;
  if (denial.reason === "missing_capability") {
    action = `Esta asignación no tiene permiso para ${capabilityAction(denial.kind)}. Abre Control de agentes, concédelo y crea un registro nuevo.`;
  } else if (denial.reason === "command_amount_exceeded") {
    const cap = denial.max_command_clp != null ? ` de ${formatClp(denial.max_command_clp)}` : "";
    action = `El monto ${formatClp(denial.amount)} supera el máximo${cap} por registro. Aumenta ese límite o guarda un monto menor, y crea un registro nuevo.`;
  } else {
    action = "Se agotó el número de registros permitido para esta asignación. Aumenta el límite en Control de agentes y crea un registro nuevo.";
  }
  return `No quedó guardado este ${kindLabel}. ${action} Recibo de rechazo ${denial.id.slice(-8)}.`;
}
