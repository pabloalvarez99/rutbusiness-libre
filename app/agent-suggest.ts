import type { IntentKind, PaymentMethod } from "./sync-contract.ts";
import type { InferredFinancialReview } from "./financial-contract.ts";
import { inferFinancialReview } from "./financial-contract.ts";

export const AGENT_SUGGEST_VERSION = "rutbusiness.agent-suggest.v1";
export const AGENT_SUGGEST_PATH = "/api/v1/agent-suggest";
export const AGENT_SUGGEST_TIMEOUT_MS = 60_000;
export const AGENT_SUGGEST_CONTEXT_COUNT = 5;
export const MAX_SUGGEST_MESSAGE_CHARS = 1_000;

const INTENT_KINDS: IntentKind[] = ["sale", "credit", "payment", "expense"];
const PAYMENT_METHODS: PaymentMethod[] = ["efectivo", "transferencia", "otro"];
const MAX_SAFE_CLP = Number.MAX_SAFE_INTEGER;

/** What the local model proposed, already bounded by the API. It is never an executable command. */
export type AgentSuggestion = {
  spaceId: string;
  assignmentId: string;
  model: string;
  kind: IntentKind | null;
  amountClp: number | null;
  person: string | null;
  paymentMethod: PaymentMethod | null;
  confidence: number;
  explanation: string;
  capabilityGranted: boolean;
  withinCommandBudget: boolean;
  notes: string[];
};

export type SuggestOutcome =
  | { ok: true; suggestion: AgentSuggestion }
  | { ok: false; error: string };

function readString(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

/** Accepts only the six draft fields; anything else the model emitted is dropped here. */
export function validateSuggestionPayload(value: unknown, spaceId: string, assignmentId: string): SuggestOutcome {
  if (!value || typeof value !== "object") return { ok: false, error: "El modelo local no devolvió una sugerencia." };
  const payload = value as Record<string, unknown>;
  if (payload.protocol_version !== AGENT_SUGGEST_VERSION) {
    return { ok: false, error: "La sugerencia usa una versión de contrato que esta app no conoce." };
  }
  if (payload.space_id !== spaceId || payload.agent_assignment_id !== assignmentId) {
    return { ok: false, error: "La sugerencia no corresponde a esta asignación." };
  }
  if (payload.requires_human_confirmation !== true) {
    return { ok: false, error: "Solo se aceptan sugerencias que requieren tu confirmación." };
  }
  const kind = INTENT_KINDS.find((candidate) => candidate === payload.kind) ?? null;
  const rawAmount = payload.amount_clp;
  const amountClp = typeof rawAmount === "number" && Number.isSafeInteger(rawAmount) && rawAmount > 0 && rawAmount <= MAX_SAFE_CLP
    ? rawAmount
    : null;
  const paymentMethod = kind === "credit"
    ? null
    : PAYMENT_METHODS.find((candidate) => candidate === payload.payment_method) ?? null;
  const confidence = typeof payload.confidence === "number" && Number.isFinite(payload.confidence)
    ? Math.min(1, Math.max(0, payload.confidence))
    : 0;
  const notes = Array.isArray(payload.notes)
    ? payload.notes.filter((note): note is string => typeof note === "string").map((note) => note.slice(0, 240))
    : [];
  return {
    ok: true,
    suggestion: {
      spaceId,
      assignmentId,
      model: readString(payload.model, 120) ?? "modelo local",
      kind,
      amountClp,
      person: readString(payload.person, 80),
      paymentMethod,
      confidence,
      explanation: readString(payload.explanation, 240) ?? "El modelo local no explicó su lectura.",
      capabilityGranted: payload.capability_granted === true,
      withinCommandBudget: payload.within_command_budget === true,
      notes,
    },
  };
}

/**
 * Turns a suggestion into the same review draft a typed message produces, so accepting it
 * takes the existing command path and the kernel still decides.
 */
export function suggestionToDraft(suggestion: AgentSuggestion, userMessage: string): InferredFinancialReview {
  const typed = inferFinancialReview(userMessage);
  const kind = suggestion.kind;
  return {
    kind,
    kindIssue: kind ? undefined : suggestion.explanation || typed.kindIssue,
    description: userMessage.trim() || typed.description,
    amount: suggestion.amountClp === null ? "" : String(suggestion.amountClp),
    amountIssue: suggestion.amountClp === null
      ? "El modelo no fijó un monto en pesos enteros. Escríbelo tú."
      : undefined,
    // The review form only shows Persona for a credit or a payment, and nothing unreviewed
    // may reach the ledger, so a name read from any other movement is dropped here.
    person: kind === "credit" || kind === "payment" ? suggestion.person ?? "" : "",
    paymentMethod: kind === "credit" ? null : suggestion.paymentMethod,
  };
}

/** Everything the person must read before accepting, in Spanish, warnings first. */
export function suggestionWarnings(suggestion: AgentSuggestion): string[] {
  const warnings = [...suggestion.notes];
  // The API already names the missing capability; only add the generic line when it did not.
  if (suggestion.kind && !suggestion.capabilityGranted && !warnings.some((note) => note.includes("no tiene «"))) {
    warnings.push("Esta asignación no tiene ese permiso: el kernel rechazará el registro.");
  }
  if (suggestion.confidence < 0.6) {
    warnings.push("El modelo local no está seguro. Revisa cada campo antes de guardar.");
  }
  return warnings;
}

/** What the suggestion panel shows while a person decides. */
export type SuggestionState = {
  phase: "idle" | "loading" | "review" | "error";
  suggestion: AgentSuggestion | null;
  /** The draft exactly as the model proposed it, kept for provenance once the person edits. */
  suggestedDraft: InferredFinancialReview | null;
  message: string;
  edited: boolean;
  error: string | null;
};

export const initialSuggestionState: SuggestionState = {
  phase: "idle",
  suggestion: null,
  suggestedDraft: null,
  message: "",
  edited: false,
  error: null,
};

export type SuggestionAction =
  | { type: "requested"; message: string }
  | { type: "suggested"; suggestion: AgentSuggestion }
  | { type: "failed"; error: string }
  | { type: "edited" }
  | { type: "accepted" }
  | { type: "rejected" }
  | { type: "dismissed" };

/** The lifecycle a person drives: ask, then edit, accept, or reject. Nothing here executes. */
export function suggestionReducer(state: SuggestionState, action: SuggestionAction): SuggestionState {
  switch (action.type) {
    case "requested":
      return { ...initialSuggestionState, phase: "loading", message: action.message.trim() };
    case "suggested":
      return {
        phase: "review",
        suggestion: action.suggestion,
        suggestedDraft: suggestionToDraft(action.suggestion, state.message),
        message: state.message,
        edited: false,
        error: null,
      };
    case "failed":
      return { ...initialSuggestionState, phase: "error", message: state.message, error: action.error };
    case "edited":
      // The proposal stays visible as provenance; what gets saved is now the person's own draft.
      return state.phase === "review" ? { ...state, edited: true } : state;
    // "dismissed" leaves the panel empty too: a stalled read belongs to the message that
    // asked for it, never to whatever the person types or opens next.
    case "accepted":
    case "rejected":
    case "dismissed":
      return { ...initialSuggestionState };
    default:
      return state;
  }
}

/**
 * What a failed suggestion says to the person. A stalled model, a refused
 * connection or a half-written answer are things that happen; none of them may
 * reach the screen as a status code, a host and port, or a fetch error.
 */
export const LOCAL_MODEL_DOWN_MESSAGE =
  "No pude hablar con el modelo local de este equipo. Revisa que esté encendido o escribe la ficha a mano.";
export const LOCAL_MODEL_SLOW_MESSAGE = "El modelo local tardó demasiado. Escribe la ficha a mano.";
export const LOCAL_MODEL_UNREADABLE_MESSAGE =
  "El modelo local respondió algo que no se pudo leer. Escribe la ficha a mano.";
export const LOCAL_MODEL_ABSENT_MESSAGE =
  "Las sugerencias funcionan con el modelo instalado en tu equipo, y aquí no está disponible. Escribe la ficha a mano.";
export const LOCAL_MODEL_OFFLINE_MESSAGE =
  "Sin internet no puedo pedir una lectura al modelo. Escribe la ficha a mano; se guarda en este dispositivo.";

/**
 * A 5xx is about the model, so it gets fixed copy. A 4xx is about this request,
 * and the API already writes those in Spanish for the person who sent it.
 */
export function suggestFailureMessage(status: number, payload: unknown): string {
  if (status >= 500) {
    if (status === 504) return LOCAL_MODEL_SLOW_MESSAGE;
    if (status === 502) return LOCAL_MODEL_UNREADABLE_MESSAGE;
    if (status === 503) return LOCAL_MODEL_DOWN_MESSAGE;
    return LOCAL_MODEL_ABSENT_MESSAGE;
  }
  const detail = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
    ? (payload as { error: string }).error.trim()
    : "";
  return detail ? `No pude sugerir una ficha: ${detail}` : "No pude sugerir una ficha con lo que escribiste.";
}

export type SuggestRequestInput = {
  baseUrl: string | null;
  spaceId: string;
  assignmentId: string;
  userMessage: string;
  contextCount?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** When false, do not fetch: the person can still write the ficha by hand. */
  online?: boolean;
};

/** Asks the local API for a draft. It never posts a command and never retries silently. */
export async function requestAgentSuggestion(input: SuggestRequestInput): Promise<SuggestOutcome> {
  const message = input.userMessage.trim();
  if (!message) return { ok: false, error: "Escribe lo que pasó antes de pedir una sugerencia." };
  if (message.length > MAX_SUGGEST_MESSAGE_CHARS) {
    return { ok: false, error: `El mensaje supera ${MAX_SUGGEST_MESSAGE_CHARS} caracteres; resume lo que pasó.` };
  }
  if (!input.baseUrl) {
    return { ok: false, error: LOCAL_MODEL_ABSENT_MESSAGE };
  }
  if (input.online === false) {
    return { ok: false, error: LOCAL_MODEL_OFFLINE_MESSAGE };
  }
  const call = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? AGENT_SUGGEST_TIMEOUT_MS);
  try {
    const response = await call(`${input.baseUrl}${AGENT_SUGGEST_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        space_id: input.spaceId,
        agent_assignment_id: input.assignmentId,
        user_message: message,
        context_count: input.contextCount ?? AGENT_SUGGEST_CONTEXT_COUNT,
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, error: suggestFailureMessage(response.status, payload) };
    return validateSuggestionPayload(payload, input.spaceId, input.assignmentId);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { ok: false, error: LOCAL_MODEL_SLOW_MESSAGE };
    }
    return { ok: false, error: LOCAL_MODEL_DOWN_MESSAGE };
  } finally {
    clearTimeout(timer);
  }
}
