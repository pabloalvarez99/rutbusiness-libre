import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inferFinancialReview, parseClpInput } from "../app/financial-contract.ts";
import type { IntentKind, PaymentMethod } from "../app/sync-contract.ts";

type Fixture = {
  accepted_amounts: Array<{ input: string; amount: number }>;
  rejected_amounts: string[];
  intent_cases: Array<{
    text: string;
    kind: IntentKind | null;
    amount: string;
    payment_method?: PaymentMethod | null;
    multiple_amounts?: boolean;
  }>;
};

const fixture = JSON.parse(readFileSync(new URL("../fixtures/financial-contract.json", import.meta.url), "utf8")) as Fixture;

test("shared CLP fixtures accept only exact documented whole-peso forms", () => {
  for (const example of fixture.accepted_amounts) {
    assert.deepEqual(parseClpInput(example.input), { ok: true, amount: example.amount }, example.input);
  }
  for (const input of fixture.rejected_amounts) {
    const result = parseClpInput(input);
    assert.equal(result.ok, false, `se debía rechazar: ${JSON.stringify(input)}`);
    if (!result.ok) assert.match(result.error, /[áéíóúñ]|monto|pesos|entero|Escribe/u);
  }
});

test("generated CLP forms retain the same integer instead of stripping punctuation", () => {
  let seed = 17;
  for (let index = 0; index < 500; index += 1) {
    seed = (seed * 48_271) % 2_147_483_647;
    const amount = seed + 1;
    const grouped = new Intl.NumberFormat("es-CL", { useGrouping: true }).format(amount);
    for (const input of [String(amount), grouped, grouped.replaceAll(".", " ")]) {
      assert.deepEqual(parseClpInput(input), { ok: true, amount }, input);
    }
    for (const malformed of [`-${amount}`, `${amount},5`, `${grouped}.00`]) {
      assert.equal(parseClpInput(malformed).ok, false, malformed);
    }
  }
});

test("intent fixtures choose clear phrases and stop on ambiguity", () => {
  for (const example of fixture.intent_cases) {
    const inferred = inferFinancialReview(example.text);
    assert.equal(inferred.kind, example.kind, example.text);
    assert.equal(inferred.amount, example.amount, example.text);
    if ("payment_method" in example) assert.equal(inferred.paymentMethod, example.payment_method, example.text);
    if (example.multiple_amounts) assert.match(inferred.amountIssue ?? "", /más de un monto/u);
    if (example.kind === null) assert.match(inferred.kindIssue ?? "", /Elige|Elígelo/u);
  }
});

test("a fiado never acquires a cash default", () => {
  const inferred = inferFinancialReview("Quedó fiado por 4.500 en efectivo");
  assert.equal(inferred.kind, "credit");
  assert.equal(inferred.paymentMethod, null);
});
