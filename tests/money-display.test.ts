import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { formatClp, groupClpDigits, parseClpInput } from "../app/financial-contract.ts";
import { describeDenial, recordedReceipt } from "../app/financial-review.ts";
import { summarizeDraft } from "../app/conversation.ts";
import { inferFinancialReview } from "../app/financial-contract.ts";
import { agentControlOutbox, hireStudioDraft, parseStudioLimits, studioConfirmCopy } from "../app/agent-studio.ts";
import { suggestionToDraft, validateSuggestionPayload, AGENT_SUGGEST_VERSION } from "../app/agent-suggest.ts";

/** Exactly what a peso may look like on screen: `$`, dots every three digits, no cents. */
const MONEY = /^-?\$[0-9]{1,3}(?:\.[0-9]{3})*$/u;
const CENTS = /[.,][0-9]{1,2}(?![0-9])/u;

const SPACE = "0195f000-0000-7000-8000-0000000000a1";
const AGENT = "0195f000-0000-7000-8000-0000000000b1";

test("one helper gives every amount the same money shape, and never a cent", () => {
  assert.equal(formatClp(0), "$0");
  assert.equal(formatClp(999), "$999");
  assert.equal(formatClp(1_000), "$1.000");
  assert.equal(formatClp(4_500), "$4.500");
  assert.equal(formatClp(1_234_567), "$1.234.567");
  assert.equal(formatClp(-3_000), "-$3.000");
  assert.equal(formatClp(BigInt("9007199254740991")), "$9.007.199.254.740.991");
  assert.equal(groupClpDigits("1234567"), "1.234.567");

  let seed = 7;
  for (let index = 0; index < 2_000; index += 1) {
    seed = (seed * 48_271) % 2_147_483_647;
    for (const amount of [seed, -seed, seed % 1_000, Number(BigInt(seed) * 1_000_000n)]) {
      const shown = formatClp(amount);
      assert.match(shown, MONEY, String(amount));
      assert.doesNotMatch(shown, CENTS, shown);
      assert.equal(shown.includes(","), false, shown);
    }
  }
});

test("what the screen shows reads back as the same whole peso that was stored", () => {
  let seed = 31;
  for (let index = 0; index < 1_000; index += 1) {
    seed = (seed * 48_271) % 2_147_483_647;
    const stored = seed;
    const parsed = parseClpInput(formatClp(stored));
    assert.deepEqual(parsed, { ok: true, amount: stored }, formatClp(stored));
    if (parsed.ok) assert.equal(Number.isInteger(parsed.amount), true);
  }
});

test("a fraction of a peso is a bug, not something to round on screen", () => {
  assert.throws(() => formatClp(4_500.5), TypeError);
  assert.throws(() => formatClp(0.99), TypeError);
  assert.throws(() => formatClp(Number.NaN), TypeError);
  // The parser never produces one either, so the stored value stays an integer.
  for (const decimal of ["4500,5", "4500.5", "0,99", "4.500,50"]) {
    assert.equal(parseClpInput(decimal).ok, false, decimal);
  }
});

test("review, thread receipt, denial, chat summary and studio budget all print the same money", () => {
  const receipt = recordedReceipt({
    kind: "sale",
    amountClp: 1_250_000,
    person: "",
    paymentMethod: "efectivo",
    receipt: "0195f000-0000-7000-8000-0000000abcd1",
  });
  assert.match(receipt, /\$1\.250\.000/u);
  assert.doesNotMatch(receipt, /\b1250000\b/u);

  const denial = describeDenial({
    id: "0195f000-0000-7000-8000-0000000abcd2",
    reason: "command_amount_exceeded",
    kind: "sale",
    amount: 1_250_000,
    max_command_clp: 20_000,
  });
  assert.match(denial, /\$1\.250\.000/u);
  assert.match(denial, /\$20\.000/u);
  assert.doesNotMatch(denial, /\b1250000\b|\b20000\b/u);

  const summary = summarizeDraft(inferFinancialReview("Vendí un horno por 1.250.000 en transferencia"));
  assert.match(summary, /\$1\.250\.000/u);

  const draft = { ...hireStudioDraft(AGENT), name: "Cobranzas", capabilities: ["record_sales" as const], maxCommandClp: "1250000" };
  const confirm = studioConfirmCopy(draft, "Feria");
  assert.ok(confirm);
  assert.match(confirm.bounds, /\$1\.250\.000/u);
  assert.doesNotMatch(confirm.bounds, /\b1250000\b/u);
});

test("formatted money is for the screen only: what is stored stays an integer", () => {
  const limits = parseStudioLimits("1.250.000", "40");
  assert.deepEqual(limits, { ok: true, maxCommandClp: 1_250_000, maxCommands: 40 });
  if (!limits.ok) return;
  const outbox = agentControlOutbox({
    changeId: "0195f000-0000-7000-8000-0000000abcd3",
    spaceId: SPACE,
    assignmentId: AGENT,
    confirmedBy: "0195f000-0000-7000-8000-0000000abcd4",
    displayName: "Cobranzas",
    capabilities: ["record_sales"],
    maxCommandClp: limits.maxCommandClp,
    maxCommands: limits.maxCommands,
    queuedAt: "2026-08-23T12:00:00.000Z",
  });
  assert.equal(outbox.command.budget.max_command_clp, 1_250_000);
  assert.equal(Number.isInteger(outbox.command.budget.max_command_clp), true);
  assert.equal(JSON.stringify(outbox).includes("$"), false);
  assert.equal(JSON.stringify(outbox).includes("1.250.000"), false);

  const suggestion = validateSuggestionPayload({
    protocol_version: AGENT_SUGGEST_VERSION,
    space_id: SPACE,
    agent_assignment_id: AGENT,
    requires_human_confirmation: true,
    kind: "sale",
    amount_clp: 1_250_000,
  }, SPACE, AGENT);
  assert.equal(suggestion.ok, true);
  if (!suggestion.ok) return;
  const suggestedDraft = suggestionToDraft(suggestion.suggestion, "vendí un horno por 1.250.000");
  // The editable field carries digits the parser reads; the money shape belongs to the display.
  assert.match(suggestedDraft.amount, /^[0-9]+$/u);
  assert.deepEqual(parseClpInput(suggestedDraft.amount), { ok: true, amount: 1_250_000 });
  assert.match(formatClp(1_250_000), MONEY);
});

test("a long amount keeps tabular figures and never breaks in the middle on a phone", async () => {
  const [css, workbench] = await Promise.all([
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8"),
  ]);

  const money = css.match(/^\.money \{[^}]*\}$/mu)?.[0] ?? "";
  assert.match(money, /font-variant-numeric: tabular-nums/u);
  assert.match(money, /white-space: nowrap/u);
  assert.match(money, /overflow-wrap: normal/u);
  assert.match(money, /word-break: keep-all/u);
  // A long amount steps its own size down instead of overflowing the viewport.
  assert.match(css, /--money-chars/u);
  assert.match(css, /\.money-display,/u);

  // Money-bearing surfaces must not break a word at any character: that cuts a number in half.
  // Informes keeps `anywhere` so its filter grid can still shrink to 160px; every amount
  // inside it is a `.money` element, which opts back out of breaking inside the number.
  for (const selector of [".message-body", ".sync-record", ".review-hero", ".proposal-summary", ".status-copy", ".agent-studio", ".demo-walkthrough"]) {
    const rule = css.match(new RegExp(`^\\${selector} \\{[^}]*\\}$`, "mu"))?.[0] ?? "";
    assert.notEqual(rule, "", selector);
    assert.doesNotMatch(rule, /overflow-wrap: anywhere/u, selector);
  }

  // Every standalone amount on screen renders through the shared component.
  assert.match(workbench, /function Money\(/u);
  for (const amount of [
    "<strong><Money>{formatClp(activity.amountClp)}</Money></strong>",
    "<strong><Money>{formatCanonicalClp(row.amountClp)}</Money></strong>",
    "<dd><Money>{line.amount}</Money></dd>",
    "<Money>{formatClp(reviewAmount.amount)}</Money>",
  ]) {
    assert.ok(workbench.includes(amount), amount);
  }
  assert.equal(/<strong>\{format(Clp|CanonicalClp)\(/u.test(workbench), false);
});
