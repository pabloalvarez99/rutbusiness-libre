import { writeFile } from "node:fs/promises";
import {
  COMMAND_V2,
  CANONICALIZATION_V2,
  canonicalJsonV2,
  commandDigestMaterial,
  computeCommandDigestV2,
  parseCommandV2,
} from "../src/types.ts";

const clone = (value) => structuredClone(value);
const baseline = {
  protocol_version: COMMAND_V2,
  canonicalization: CANONICALIZATION_V2,
  command_id: "0195f000-0000-7000-8000-000000001001",
  idempotency_key: "0195f000-0000-7000-8000-000000001002",
  binding: {
    space_id: "0195f000-0000-7000-8000-000000001003",
    agent_assignment_id: "0195f000-0000-7000-8000-000000001004",
    authorization: {
      grant_id: "0195f000-0000-7000-8000-000000001005",
      grant_version: "7",
      capability: "record_sales",
      budget: { max_command_clp: "500000", max_commands: "100", executed_commands: "4" },
    },
    operation: {
      type: "record_financial",
      proposal_id: "0195f000-0000-7000-8000-000000001006",
      kind: "sale",
      description: "Venta de tomates",
      amount_clp: "4500",
      person: null,
      payment_method: "efectivo",
    },
  },
  confirmation: {
    review_id: "0195f000-0000-7000-8000-000000001007",
    reviewed_at: "2026-02-03T14:05:06.007Z",
  },
  command_digest: "sha256:" + "0".repeat(64),
};

async function signed(value) {
  const command = parseCommandV2(value);
  command.command_digest = await computeCommandDigestV2(command);
  return command;
}

const valid = [];
valid.push(["baseline", await signed(clone(baseline))]);
const unicode = clone(baseline);
unicode.command_id = "0195f000-0000-7000-8000-000000001011";
unicode.idempotency_key = "0195f000-0000-7000-8000-000000001012";
unicode.binding.operation.proposal_id = "0195f000-0000-7000-8000-000000001013";
unicode.confirmation.review_id = "0195f000-0000-7000-8000-000000001014";
unicode.binding.operation.description = "Café ☕ — venta de piñón 👩🏽‍🌾";
unicode.binding.operation.person = "Zoë Ñanculef";
valid.push(["unicode-nfc-and-supplementary-scalars", await signed(unicode)]);
const maximum = clone(baseline);
maximum.command_id = "0195f000-0000-7000-8000-000000001021";
maximum.idempotency_key = "0195f000-0000-7000-8000-000000001022";
maximum.binding.operation.proposal_id = "0195f000-0000-7000-8000-000000001023";
maximum.confirmation.review_id = "0195f000-0000-7000-8000-000000001024";
maximum.binding.operation.amount_clp = "9007199254740991";
maximum.binding.authorization.budget.max_command_clp = "9007199254740991";
maximum.binding.authorization.budget.max_commands = "18446744073709551615";
maximum.binding.authorization.budget.executed_commands = "18446744073709551614";
maximum.binding.authorization.grant_version = "18446744073709551615";
valid.push(["clp-and-u64-maximum-boundaries", await signed(maximum)]);
const credit = clone(baseline);
credit.command_id = "0195f000-0000-7000-8000-000000001031";
credit.idempotency_key = "0195f000-0000-7000-8000-000000001032";
credit.binding.operation.proposal_id = "0195f000-0000-7000-8000-000000001033";
credit.confirmation.review_id = "0195f000-0000-7000-8000-000000001034";
credit.binding.operation.kind = "credit";
credit.binding.operation.person = "José";
credit.binding.operation.payment_method = null;
credit.binding.authorization.capability = "record_credit";
credit.binding.operation.amount_clp = "1";
valid.push(["credit-null-payment-and-minimum-clp", await signed(credit)]);

const baseSigned = valid[0][1];
const invalid = [];
function rejected(name, mutate) {
  const command = clone(baseSigned);
  mutate(command);
  invalid.push([name, command]);
}
rejected("digest-mismatch", (value) => { value.command_digest = "sha256:" + "f".repeat(64); });
rejected("unknown-command-field", (value) => { value.surprise = true; });
rejected("unknown-protocol-version", (value) => { value.protocol_version = "rutbusiness.command.v3"; });
rejected("server-confirmer-injected-by-client", (value) => { value.confirmed_by = "0195f000-0000-7000-8000-000000009999"; });
rejected("money-is-json-number", (value) => { value.binding.operation.amount_clp = 4500; });
rejected("money-leading-zero", (value) => { value.binding.operation.amount_clp = "04500"; });
rejected("money-over-safe-clp", (value) => { value.binding.operation.amount_clp = "9007199254740992"; value.binding.authorization.budget.max_command_clp = "9007199254740992"; });
rejected("money-decimal-point", (value) => { value.binding.operation.amount_clp = "4500.0"; });
rejected("nfd-unicode-description", (value) => { value.binding.operation.description = "Cafe\u0301"; });
rejected("uppercase-uuid", (value) => { value.command_id = "0195F000-0000-7000-8000-000000001001"; });
rejected("sale-with-null-payment", (value) => { value.binding.operation.payment_method = null; });
rejected("credit-capability-mismatch", (value) => { value.binding.operation.kind = "credit"; value.binding.operation.person = "Ana"; value.binding.operation.payment_method = null; });
rejected("budget-exhausted", (value) => { value.binding.authorization.budget.executed_commands = "100"; });
rejected("unknown-economic-field", (value) => { value.binding.operation.tax = "19"; });
rejected("u64-over-boundary", (value) => { value.binding.authorization.grant_version = "18446744073709551616"; });

const amountChanged = clone(baseSigned);
amountChanged.binding.operation.amount_clp = "4501";
const signedAmountChanged = await signed(amountChanged);
const paymentChanged = clone(baseSigned);
paymentChanged.binding.operation.payment_method = "transferencia";
const signedPaymentChanged = await signed(paymentChanged);

const cases = [];
for (const [name, command] of valid) {
  cases.push({
    name,
    valid: true,
    command,
    canonical: canonicalJsonV2(commandDigestMaterial(command)),
    digest: command.command_digest,
  });
}
for (const [name, command] of invalid) cases.push({ name, valid: false, command, canonical: null, digest: null });

const output = {
  protocol: COMMAND_V2,
  canonicalization: CANONICALIZATION_V2,
  cases,
  idempotency_changes: [
    {
      name: "same-key-changed-amount",
      original: baseSigned,
      changed: signedAmountChanged,
      original_digest: baseSigned.command_digest,
      changed_digest: signedAmountChanged.command_digest,
    },
    {
      name: "same-key-changed-payment-method",
      original: baseSigned,
      changed: signedPaymentChanged,
      original_digest: baseSigned.command_digest,
      changed_digest: signedPaymentChanged.command_digest,
    },
  ],
};

await writeFile(new URL("../fixtures/canonicalization.v2.json", import.meta.url), `${JSON.stringify(output, null, 2)}\n`);
