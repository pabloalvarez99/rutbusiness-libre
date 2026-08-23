import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_SUGGEST_PATH,
  AGENT_SUGGEST_VERSION,
  initialSuggestionState,
  LOCAL_MODEL_OFFLINE_MESSAGE,
  requestAgentSuggestion,
  suggestionReducer,
  suggestFailureMessage,
  suggestionToDraft,
  suggestionWarnings,
  validateSuggestionPayload,
} from "../app/agent-suggest.ts";
import type { AgentSuggestion, SuggestionState } from "../app/agent-suggest.ts";

const SPACE = "0195f000-0000-7000-8000-000000000001";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const OTHER_AGENT = "0195f000-0000-7000-8000-000000000102";

function payload(overrides: Record<string, unknown> = {}) {
  return {
    protocol_version: AGENT_SUGGEST_VERSION,
    space_id: SPACE,
    agent_assignment_id: AGENT,
    model: "mistral:7b",
    kind: "sale",
    amount_clp: 2_500,
    person: "Rosa",
    payment_method: "efectivo",
    confidence: 0.92,
    explanation: "Venta de pan a Rosa",
    capability_granted: true,
    within_command_budget: true,
    requires_human_confirmation: true,
    notes: [],
    ...overrides,
  };
}

function suggestionFrom(overrides: Record<string, unknown> = {}): AgentSuggestion {
  const outcome = validateSuggestionPayload(payload(overrides), SPACE, AGENT);
  assert.equal(outcome.ok, true);
  return (outcome as { ok: true; suggestion: AgentSuggestion }).suggestion;
}

test("a well-formed suggestion keeps whole CLP and the shop Spanish explanation", () => {
  const suggestion = suggestionFrom();
  assert.equal(suggestion.kind, "sale");
  assert.equal(suggestion.amountClp, 2_500);
  assert.equal(Number.isSafeInteger(suggestion.amountClp), true);
  assert.equal(suggestion.person, "Rosa");
  assert.equal(suggestion.paymentMethod, "efectivo");
  assert.equal(suggestion.explanation, "Venta de pan a Rosa");
  assert.equal(suggestion.capabilityGranted, true);
});

test("a suggestion carries only the reviewable draft fields, never a command", () => {
  const outcome = validateSuggestionPayload(
    payload({ idempotency_key: "0195f000-0000-7000-8000-0000000009ff", confirmed_by: SPACE, command: "rm -rf /", execute: true }),
    SPACE,
    AGENT,
  );
  assert.equal(outcome.ok, true);
  const suggestion = (outcome as { ok: true; suggestion: AgentSuggestion }).suggestion;
  assert.deepEqual(Object.keys(suggestion).sort(), [
    "amountClp", "assignmentId", "capabilityGranted", "confidence", "explanation",
    "kind", "model", "notes", "paymentMethod", "person", "spaceId", "withinCommandBudget",
  ]);
  for (const forbidden of ["idempotency_key", "confirmed_by", "command", "execute"]) {
    assert.equal(forbidden in suggestion, false);
  }
});

test("a suggestion for another assignment, contract, or without human review is refused", () => {
  assert.equal(validateSuggestionPayload(payload({ agent_assignment_id: OTHER_AGENT }), SPACE, AGENT).ok, false);
  assert.equal(validateSuggestionPayload(payload({ protocol_version: "rutbusiness.agent-suggest.v9" }), SPACE, AGENT).ok, false);
  assert.equal(validateSuggestionPayload(payload({ requires_human_confirmation: false }), SPACE, AGENT).ok, false);
  assert.equal(validateSuggestionPayload(null, SPACE, AGENT).ok, false);
});

test("unusable model values fall back to an empty field the person must fill", () => {
  const suggestion = suggestionFrom({ kind: "transferir", amount_clp: 2_500.5, person: "   ", payment_method: "bitcoin", confidence: 7 });
  assert.equal(suggestion.kind, null);
  assert.equal(suggestion.amountClp, null);
  assert.equal(suggestion.person, null);
  assert.equal(suggestion.paymentMethod, null);
  assert.equal(suggestion.confidence, 1);
  assert.equal(validateSuggestionPayload(payload({ amount_clp: -4 }), SPACE, AGENT).ok, true);
  assert.equal(suggestionFrom({ amount_clp: -4 }).amountClp, null);
});

test("a credit suggestion never carries a payment method into the draft", () => {
  const suggestion = suggestionFrom({ kind: "credit", payment_method: "efectivo", person: "Juan" });
  assert.equal(suggestion.paymentMethod, null);
  const draft = suggestionToDraft(suggestion, "juan quedo debiendo 4000");
  assert.equal(draft.kind, "credit");
  assert.equal(draft.paymentMethod, null);
  assert.equal(draft.person, "Juan");
});

test("a name is only carried into a draft whose review form shows it", () => {
  // Persona is only reviewable for a credit or a payment; nothing unreviewed reaches the ledger.
  assert.equal(suggestionToDraft(suggestionFrom({ kind: "sale", person: "Rosa" }), "vendi pan a 2500").person, "");
  assert.equal(suggestionToDraft(suggestionFrom({ kind: "expense", person: "Rosa" }), "pague 2500 de gas").person, "");
  assert.equal(suggestionToDraft(suggestionFrom({ kind: "credit", person: "Juan" }), "juan debe 2500").person, "Juan");
  assert.equal(suggestionToDraft(suggestionFrom({ kind: "payment", person: "Juan" }), "juan abono 2500").person, "Juan");
});

test("the draft mirrors the typed-message review, with the amount as whole pesos", () => {
  const draft = suggestionToDraft(suggestionFrom(), "vendi 3 panes a 2.500 en efectivo a Rosa");
  assert.equal(draft.amount, "2500");
  assert.equal(draft.person, "");
  assert.equal(draft.description, "vendi 3 panes a 2.500 en efectivo a Rosa");
  assert.equal(draft.amountIssue, undefined);
  assert.equal(draft.kindIssue, undefined);

  const unsure = suggestionToDraft(suggestionFrom({ kind: null, amount_clp: null, explanation: "No entendí el tipo" }), "algo pasó");
  assert.equal(unsure.kind, null);
  assert.equal(unsure.amount, "");
  assert.equal(unsure.kindIssue, "No entendí el tipo");
  assert.match(unsure.amountIssue ?? "", /monto/u);
});

test("warnings surface every reason the kernel would refuse the draft", () => {
  const denied = suggestionFrom({
    capability_granted: false,
    within_command_budget: false,
    confidence: 0.4,
    notes: ["El monto supera el tope de 5000 CLP por registro; el kernel lo rechazará."],
  });
  const warnings = suggestionWarnings(denied);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /supera el tope/u);
  assert.match(warnings[1], /kernel rechazará/u);
  assert.match(warnings[2], /no está seguro/u);
  assert.deepEqual(suggestionWarnings(suggestionFrom()), []);
});

test("the person can accept, edit, or reject the suggested draft", () => {
  const suggestion = suggestionFrom();
  const loading = suggestionReducer(initialSuggestionState, { type: "requested", message: "  vendi pan  " });
  assert.equal(loading.phase, "loading");
  assert.equal(loading.message, "vendi pan");

  const review = suggestionReducer(loading, { type: "suggested", suggestion });
  assert.equal(review.phase, "review");
  assert.equal(review.edited, false);
  assert.equal(review.suggestedDraft?.amount, "2500");

  const edited = suggestionReducer(review, { type: "edited" });
  assert.equal(edited.edited, true);
  assert.equal(edited.phase, "review");
  assert.deepEqual(edited.suggestedDraft, review.suggestedDraft, "la propuesta original queda como procedencia");

  assert.deepEqual(suggestionReducer(edited, { type: "accepted" }), initialSuggestionState);
  assert.deepEqual(suggestionReducer(review, { type: "rejected" }), initialSuggestionState);
  assert.deepEqual(suggestionReducer(loading, { type: "dismissed" }), initialSuggestionState, "leaving the message clears a stalled read");

  const failed = suggestionReducer(loading, { type: "failed", error: "sin modelo local" });
  assert.equal(failed.phase, "error");
  assert.equal(failed.suggestion, null);
  assert.equal(failed.error, "sin modelo local");
  assert.deepEqual(suggestionReducer(failed, { type: "dismissed" }), initialSuggestionState);
});

test("editing outside a review never invents a draft", () => {
  for (const state of [initialSuggestionState, { ...initialSuggestionState, phase: "loading" } as SuggestionState]) {
    assert.deepEqual(suggestionReducer(state, { type: "edited" }), state);
  }
});

test("accepting a suggestion cannot skip the review the kernel depends on", () => {
  const suggestion = suggestionFrom({ capability_granted: false, within_command_budget: false, notes: ["El kernel lo rechazará."] });
  const draft = suggestionToDraft(suggestion, "compre mercaderia por 2500");
  // The draft is inert text: the amount still has to survive the shared CLP parser, and the
  // command is only ever built by the existing confirm path from these reviewed fields.
  assert.equal(typeof draft.amount, "string");
  assert.equal("idempotency_key" in draft, false);
  assert.equal("confirmed_by" in draft, false);
  assert.deepEqual(Object.keys(draft).sort(), ["amount", "amountIssue", "description", "kind", "kindIssue", "paymentMethod", "person"]);
  assert.equal(suggestionWarnings(suggestion).length > 0, true, "un rechazo previsible se muestra antes de confirmar");
  // Accepting and rejecting only clear the panel. Nothing here becomes a command.
  assert.deepEqual(suggestionReducer({
    phase: "review",
    suggestion,
    suggestedDraft: draft,
    message: "compre mercaderia por 2500",
    edited: false,
    error: null,
  }, { type: "accepted" }), initialSuggestionState);
});

test("the request stays on the local API and asks for a bounded context", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const outcome = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "  vendi pan a 2500 en efectivo  ",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(payload()), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://127.0.0.1:8080${AGENT_SUGGEST_PATH}`);
  assert.equal(calls[0].init.method, "POST");
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body, {
    space_id: SPACE,
    agent_assignment_id: AGENT,
    user_message: "vendi pan a 2500 en efectivo",
    context_count: 5,
  });
});

test("a refused, unreachable, or slow local model leaves the person writing by hand", async () => {
  const denied = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "vendi pan",
    fetchImpl: async () => new Response(JSON.stringify({ error: "no se pudo hablar con el modelo local" }), { status: 503 }),
  });
  assert.equal(denied.ok, false);
  assert.match((denied as { error: string }).error, /modelo local/u);

  const slow = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "vendi pan",
    timeoutMs: 10,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    }),
  });
  assert.equal(slow.ok, false);
  assert.match((slow as { error: string }).error, /tardó demasiado/u);

  const offline = await requestAgentSuggestion({
    baseUrl: null,
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "vendi pan",
    fetchImpl: async () => { throw new Error("no debería llamarse"); },
  });
  assert.equal(offline.ok, false);

  const empty = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "   ",
    fetchImpl: async () => { throw new Error("no debería llamarse"); },
  });
  assert.equal(empty.ok, false);
});

test("a broken local model reads as Spanish, never as a status code or a socket error", async () => {
  // What the API says about itself is technical on purpose: it names the host,
  // the port and the OS error. None of that belongs on a shop owner's screen.
  const leaky = "no se pudo hablar con el modelo local en este equipo: 127.0.0.1:11434: Connection refused (os error 111)";
  const internals = /\d{2,5}|127\.0\.0\.1|localhost|os error|fetch|http|Error:|undefined|null/u;

  for (const [status, expected] of [[500, /no están disponibles|no está disponible/u], [502, /no se pudo leer/u], [503, /Revisa que esté encendido/u], [504, /tardó demasiado/u]] as const) {
    const outcome = await requestAgentSuggestion({
      baseUrl: "http://127.0.0.1:8080",
      spaceId: SPACE,
      assignmentId: AGENT,
      userMessage: "vendi pan",
      fetchImpl: async () => new Response(JSON.stringify({ error: leaky }), { status }),
    });
    assert.equal(outcome.ok, false);
    const message = (outcome as { error: string }).error;
    assert.doesNotMatch(message, internals, `${status} leaked internals: ${message}`);
    assert.match(message, expected);
    assert.match(message, /a mano|Escribe la ficha/u, `${status} must say what to do instead`);
  }

  // A 4xx is about this request, and the API writes those for the person already.
  assert.equal(
    suggestFailureMessage(422, { error: "esta asignación no existe en este espacio" }),
    "No pude sugerir una ficha: esta asignación no existe en este espacio",
  );
  assert.equal(suggestFailureMessage(400, null), "No pude sugerir una ficha con lo que escribiste.");

  // No local model at all, which is every browser that is not this workstation.
  const absent = await requestAgentSuggestion({
    baseUrl: null,
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "vendi pan",
    fetchImpl: async () => { throw new Error("no debería llamarse"); },
  });
  assert.doesNotMatch((absent as { error: string }).error, /API|endpoint|servidor/u);
  assert.match((absent as { error: string }).error, /modelo instalado en tu equipo/u);

  const offline = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: SPACE,
    assignmentId: AGENT,
    userMessage: "vendi pan",
    online: false,
    fetchImpl: async () => { throw new Error("Failed to fetch"); },
  });
  assert.equal((offline as { error: string }).error, LOCAL_MODEL_OFFLINE_MESSAGE);
  assert.doesNotMatch(LOCAL_MODEL_OFFLINE_MESSAGE, internals);
  assert.match(LOCAL_MODEL_OFFLINE_MESSAGE, /a mano/u);
});
