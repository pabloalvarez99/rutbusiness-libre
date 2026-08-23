import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_STARTERS,
  conversationEmptyCopy,
  EMPTY_SHOP_BODY,
  EMPTY_SHOP_TITLE,
  formatMessageStamp,
  isEmptyConversation,
  isEmptyShop,
  messageAuthor,
  PERSON_AUTHOR,
  SEEDED_EMPTY_TITLE,
  summarizeDraft,
  THINKING_BODY,
  threadEntries,
  UNKNOWN_AGENT_AUTHOR,
} from "../app/conversation.ts";
import type { ConversationMessage } from "../app/conversation.ts";
import { initialSuggestionState, suggestionReducer } from "../app/agent-suggest.ts";
import type { SuggestionState } from "../app/agent-suggest.ts";
import { inferFinancialReview } from "../app/financial-contract.ts";

/** Local wall-clock, so a stamp is a shop clock rather than a UTC leak. */
function atLocal(year: number, month: number, day: number, hour: number, minute: number): { date: Date; iso: string } {
  const date = new Date(year, month - 1, day, hour, minute, 0);
  return { date, iso: date.toISOString() };
}

const NOW = atLocal(2026, 8, 23, 17, 40).date;

function said(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return { id: "m1", from: "person", body: "Vendí pan", ...overrides };
}

test("every turn names an author, and the person is never stored as one", () => {
  assert.equal(messageAuthor(said(), "Mi ayudante"), PERSON_AUTHOR);
  assert.equal(messageAuthor(said({ from: "agent", authorName: "Cobranzas" }), "Mi ayudante"), "Cobranzas");
  // A turn restored from a backup may have lost its author; the current assignment answers for it.
  assert.equal(messageAuthor(said({ from: "agent" }), "Mi ayudante"), "Mi ayudante");
  assert.equal(messageAuthor(said({ from: "agent", authorName: "   " }), "  "), UNKNOWN_AGENT_AUTHOR);
});

test("a stamp reads as a clock today and carries the day once it is older", () => {
  assert.equal(formatMessageStamp(atLocal(2026, 8, 23, 17, 5).iso, NOW), "17:05");
  assert.match(formatMessageStamp(atLocal(2026, 8, 21, 9, 30).iso, NOW) ?? "", /^21 ago\.? · 09:30$/u);
  // The seeded greeting and history restored from a backup have no instant, and never invent one.
  assert.equal(formatMessageStamp(undefined, NOW), null);
  assert.equal(formatMessageStamp("no es una fecha", NOW), null);
});

test("a greeting nobody answered is still an empty conversation", () => {
  const greeting = said({ id: "welcome", from: "agent", authorName: "Mi ayudante", body: "Hola" });
  assert.equal(isEmptyConversation([greeting], 0), true);
  assert.equal(isEmptyConversation([greeting, said()], 0), false, "one answer ends the empty screen");
  assert.equal(isEmptyConversation([greeting], 1), false, "a stored movement ends it too");
  assert.equal(isEmptyShop(0, 0), true);
  assert.equal(isEmptyShop(1, 0), false, "the seeded feria is not a brand-new shop");
  const empty = conversationEmptyCopy({ hasAgent: false, spaceName: "Kiosco de la esquina" });
  const seeded = conversationEmptyCopy({ hasAgent: true, spaceName: "Feria del sábado" });
  assert.equal(empty.title, EMPTY_SHOP_TITLE);
  assert.equal(empty.body, EMPTY_SHOP_BODY);
  assert.equal(seeded.title, SEEDED_EMPTY_TITLE);
  assert.match(seeded.body, /Feria del sábado/u);
  assert.equal(CONVERSATION_STARTERS.length > 0, true);
  for (const starter of CONVERSATION_STARTERS) {
    assert.equal(starter.trim(), starter);
    const draft = inferFinancialReview(starter);
    assert.ok(draft.kind, `${starter} should name a movement`);
    assert.notEqual(draft.amount, "", `${starter} should carry one amount`);
    assert.equal(draft.amountIssue, undefined, `${starter} must not trap the person with two amounts`);
  }
});

test("while the local model reads, the thread says so without storing a turn", () => {
  const greeting = said({ id: "welcome", from: "agent", authorName: "Mi ayudante", body: "Hola" });
  const asked = said({ id: "m2", at: atLocal(2026, 8, 23, 17, 39).iso });
  const loading = suggestionReducer(initialSuggestionState, { type: "requested", message: "Vendí pan" });
  const entries = threadEntries([greeting, asked], loading, "Mi ayudante", NOW);

  assert.deepEqual(entries.map((entry) => entry.kind), ["message", "message", "thinking"]);
  assert.deepEqual(entries[2], { kind: "thinking", id: "suggest-thinking", author: "Mi ayudante", body: THINKING_BODY });
  assert.equal(entries[1].kind === "message" && entries[1].stamp, "17:39");
  assert.equal(entries[0].kind === "message" && entries[0].stamp, null);
  assert.doesNotMatch(THINKING_BODY, /http|127\.0\.0\.1|11434|fetch|JSON|[0-9]{3}\b/u);
});

test("a failed read stays a Spanish turn the person can retry, never a fetch dump", () => {
  const failed = suggestionReducer(
    suggestionReducer(initialSuggestionState, { type: "requested", message: "Vendí pan a 4.500" }),
    { type: "failed", error: "No pude hablar con el modelo local de este equipo." },
  );
  const entries = threadEntries([], failed, "Mi ayudante", NOW);
  assert.deepEqual(entries, [{
    kind: "failure",
    id: "suggest-failure",
    author: "Mi ayudante",
    body: "No pude hablar con el modelo local de este equipo.",
    // The retry re-asks about the same message, so the thread never repeats what the person said.
    retryMessage: "Vendí pan a 4.500",
  }]);
});

test("neither a review nor an idle panel leaves a pending turn in the thread", () => {
  for (const phase of ["idle", "review"] as const) {
    const state: Pick<SuggestionState, "phase" | "message" | "error"> = { phase, message: "Vendí pan", error: null };
    assert.deepEqual(threadEntries([], state, "Mi ayudante", NOW), []);
  }
});

test("a draft is scannable in one line before the form is read", () => {
  assert.equal(summarizeDraft(inferFinancialReview("Vendí tomates por 4.500 en efectivo")), "Venta · $4.500 · Efectivo");
  assert.equal(
    summarizeDraft({ kind: "credit", description: "fiado", amount: "3000", person: "Rosa", paymentMethod: null }),
    "Fiado · $3.000 · Queda fiado · Rosa",
    "a credit says it stays owed instead of naming a payment method",
  );
  assert.equal(
    summarizeDraft({ kind: null, description: "algo", amount: "", person: "", paymentMethod: null }),
    "Tipo por elegir · Monto por escribir · Medio por elegir",
    "what is missing says so instead of being guessed",
  );
  assert.equal(
    summarizeDraft({ kind: "sale", description: "venta", amount: "4.500,50", person: "", paymentMethod: "efectivo" }),
    "Venta · Monto por escribir · Efectivo",
    "a summary agrees with the CLP rules the review enforces",
  );
});
