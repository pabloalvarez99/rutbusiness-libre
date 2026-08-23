import type { IntentKind, PaymentMethod } from "./sync-contract.ts";

/**
 * One place formats whole CLP for the screen, so a review, a receipt, an informe, a
 * budget and a chat line all agree: `$` first, dots every three digits, never a cent.
 * It is built by hand instead of asking `Intl` so the shape cannot drift with the
 * runtime's locale data, and so a non-integer can never be rounded into a peso quietly.
 */
export function formatClp(value: number | bigint): string {
  if (typeof value === "number" && !Number.isInteger(value)) {
    throw new TypeError("CLP en pantalla debe ser un entero de pesos");
  }
  const negative = value < 0;
  const digits = (negative ? -value : value).toString();
  return `${negative ? "-" : ""}$${groupClpDigits(digits)}`;
}

/** Dots every three digits, the same grouping `parseClpInput` reads back. */
export function groupClpDigits(digits: string): string {
  let grouped = "";
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) grouped += ".";
    grouped += digits[index];
  }
  return grouped;
}

export const intentLabels: Record<IntentKind, string> = {
  sale: "Venta",
  credit: "Fiado",
  payment: "Abono",
  expense: "Gasto",
};

export const paymentLabels: Record<PaymentMethod, string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  otro: "Otro medio",
};

export type ClpParseResult =
  | { ok: true; amount: number }
  | { ok: false; error: string };

const CLP_FORMS = "Escribe el monto como 4500, 4.500 o 4 500.";

/** Parses only unambiguous whole-CLP forms; punctuation is never discarded generically. */
export function parseClpInput(value: string): ClpParseResult {
  let input = value.trim();
  if (!input) return { ok: false, error: "Escribe un monto en pesos." };
  if (input.startsWith("$")) input = input.slice(1).trimStart();
  if (!input) return { ok: false, error: "Escribe un monto en pesos." };
  if (input.includes("-") || input.includes("+")) {
    return { ok: false, error: input.includes("-") ? "El monto no puede ser negativo." : CLP_FORMS };
  }
  if (input.includes(",")) return { ok: false, error: "Usa pesos enteros sin comas ni decimales." };

  const plain = /^[1-9][0-9]*$/u.test(input);
  const dotted = /^[1-9][0-9]{0,2}(?:\.[0-9]{3})+$/u.test(input);
  const spaced = /^[1-9][0-9]{0,2}(?: [0-9]{3})+$/u.test(input);
  if (!plain && !dotted && !spaced) {
    if (/^0+(?:[ .]0+)*$/u.test(input)) return { ok: false, error: "El monto debe ser mayor que cero." };
    return { ok: false, error: CLP_FORMS };
  }

  const canonicalDigits = plain ? input : input.split(dotted ? "." : " ").join("");
  const amount = Number(canonicalDigits);
  if (!Number.isSafeInteger(amount)) return { ok: false, error: "El monto es demasiado grande para guardarlo con seguridad." };
  return { ok: true, amount };
}

export type InferredFinancialReview = {
  kind: IntentKind | null;
  kindIssue?: string;
  description: string;
  amount: string;
  amountIssue?: string;
  person: string;
  paymentMethod: PaymentMethod | null;
};

function normalizeSpanish(value: string): string {
  return value.toLocaleLowerCase("es-CL").normalize("NFD").replace(/[\u0300-\u036f]/gu, "");
}

/** Conservative assistance: uncertain intent is left for the person to choose in review. */
export function inferFinancialReview(text: string): InferredFinancialReview {
  const description = text.trim();
  const normalized = normalizeSpanish(description);
  const negated = /\b(?:no|nunca|tampoco|ni)\b/u.test(normalized);
  const paidDebt = /\bpago\b[^.?!]*(?:debe|deuda)/u.test(normalized);
  const signals = new Set<IntentKind>();

  if (/\b(?:venta|vendi|vendio|cobre|cobro por)\b/u.test(normalized)) signals.add("sale");
  if (/\b(?:fiad|quedo debiendo|queda debiendo)\w*\b/u.test(normalized) || (!paidDebt && /\bdebe\b/u.test(normalized))) signals.add("credit");
  if (paidDebt || /\b(?:abono|abono|abonar|pago de)\b/u.test(normalized)) signals.add("payment");
  if (/\b(?:gasto|gaste|compre|pague)\w*\b/u.test(normalized)) signals.add("expense");

  const kind: IntentKind | null = signals.size === 1 && !negated ? [...signals][0] : null;
  let kindIssue: string | undefined;
  if (negated) kindIssue = "La frase contiene una negación. Elige tú el tipo de movimiento.";
  else if (signals.size > 1) kindIssue = "La frase puede significar más de un tipo. Elige el movimiento correcto.";
  else if (signals.size === 0) kindIssue = "No pude determinar el tipo. Elígelo antes de guardar.";

  const amountMatches = [...description.matchAll(/(?:\$\s*)?[+-]?[0-9]+(?:(?:[.,][0-9]+)|(?: [0-9]{3}))*/gu)]
    .map((match) => match[0].replace(/^\$\s*/u, "").trim());
  const amount = amountMatches.length === 1 ? amountMatches[0] : "";
  const amountIssue = amountMatches.length > 1
    ? "Encontré más de un monto. Escribe en la ficha el monto exacto que quieres guardar."
    : undefined;

  let paymentMethod: PaymentMethod | null = null;
  if (kind !== "credit") {
    if (/\btransfer/u.test(normalized)) paymentMethod = "transferencia";
    else if (/\b(?:efectivo|contado)\b/u.test(normalized)) paymentMethod = "efectivo";
    else if (/\b(?:tarjeta|cheque|otro medio)\b/u.test(normalized)) paymentMethod = "otro";
  }

  // A credit never carries a payment method, including after conservative inference.
  if (kind === "credit") paymentMethod = null;
  return { kind, kindIssue, description, amount, amountIssue, person: "", paymentMethod };
}
