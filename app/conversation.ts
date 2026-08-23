import { formatClp, intentLabels, parseClpInput, paymentLabels } from "./financial-contract.ts";
import type { InferredFinancialReview } from "./financial-contract.ts";
import type { SuggestionState } from "./agent-suggest.ts";

/**
 * One turn of the conversation. `at` is absent on the seeded greeting, which has no
 * instant, and on history restored from a local backup, whose frozen file shape carries
 * author but not time (`docs/backup-restore.md`). Anything read here must survive that.
 */
export type ConversationMessage = {
  id: string;
  from: "person" | "agent";
  body: string;
  authorName?: string;
  at?: string;
};

export const PERSON_AUTHOR = "Tú";
export const UNKNOWN_AGENT_AUTHOR = "Agente de esta asignación";

/** The person is never stored as an author name; only the assignment writes one down. */
export function messageAuthor(message: ConversationMessage, agentName?: string | null): string {
  if (message.from === "person") return PERSON_AUTHOR;
  return message.authorName?.trim() || agentName?.trim() || UNKNOWN_AGENT_AUTHOR;
}

const clock = new Intl.DateTimeFormat("es-CL", { hour: "2-digit", minute: "2-digit", hour12: false });
const calendar = new Intl.DateTimeFormat("es-CL", { day: "numeric", month: "short" });

/**
 * Today reads as a clock; anything older carries its day, so a thread scanned weeks later
 * still says when something was said. A message without an instant simply shows no stamp.
 */
export function formatMessageStamp(at: string | undefined, now: Date = new Date()): string | null {
  if (!at) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const sameDay = when.getFullYear() === now.getFullYear()
    && when.getMonth() === now.getMonth()
    && when.getDate() === now.getDate();
  return sameDay ? clock.format(when) : `${calendar.format(when)} · ${clock.format(when)}`;
}

/** A greeting the person never answered is still an empty conversation. */
export function isEmptyConversation(messages: ConversationMessage[], activityCount: number): boolean {
  return activityCount === 0 && !messages.some((message) => message.from === "person");
}

/**
 * A brand-new shop: no hired assistant and no movements. Seeded greetings
 * and the optional fictitious demo are not this state.
 */
export function isEmptyShop(agentCount: number, activityCount: number): boolean {
  return agentCount === 0 && activityCount === 0;
}

export const EMPTY_SHOP_TITLE = "Este espacio está listo";
export const EMPTY_SHOP_BODY = "Contrata un ayudante para empezar a anotar ventas y gastos.";
export const SEEDED_EMPTY_TITLE = "¿Qué quieres hacer?";
export const SEEDED_EMPTY_LEAD = "Por ejemplo, toca una frase y ajústala:";

export function conversationEmptyCopy(input: { hasAgent: boolean; spaceName: string }): { title: string; body: string } {
  if (!input.hasAgent) return { title: EMPTY_SHOP_TITLE, body: EMPTY_SHOP_BODY };
  return {
    title: SEEDED_EMPTY_TITLE,
    body: `Aquí anotas las ventas y los gastos de ${input.spaceName}. Escribe como hablas. Antes de guardar algo, siempre te mostraré lo que entendí.`,
  };
}

/** What the person can say first, so the opening screen is a prompt and not a blank well. */
export const CONVERSATION_STARTERS = [
  "Vendí pan por 4.500 en efectivo",
  "Pagué 12.000 de gas",
  "Rosa quedó debiendo 3.000",
];

export const THINKING_BODY = "Estoy leyendo lo que escribiste con el modelo de este equipo…";

/**
 * The thread as it is drawn: the stored turns, plus the two states a local model puts on
 * screen while nothing has been stored yet. Neither of those is a message: they are never
 * persisted, never exported and never part of the assignment's memory.
 */
export type ThreadEntry =
  | { kind: "message"; id: string; from: "person" | "agent"; author: string; body: string; at?: string; stamp: string | null }
  | { kind: "thinking"; id: string; author: string; body: string }
  | { kind: "failure"; id: string; author: string; body: string; retryMessage: string };

export function threadEntries(
  messages: ConversationMessage[],
  suggest: Pick<SuggestionState, "phase" | "message" | "error">,
  agentName?: string | null,
  now: Date = new Date(),
): ThreadEntry[] {
  const entries: ThreadEntry[] = messages.map((message) => ({
    kind: "message" as const,
    id: message.id,
    from: message.from,
    author: messageAuthor(message, agentName),
    body: message.body,
    ...(message.at ? { at: message.at } : {}),
    stamp: formatMessageStamp(message.at, now),
  }));
  const author = agentName?.trim() || UNKNOWN_AGENT_AUTHOR;
  if (suggest.phase === "loading") {
    entries.push({ kind: "thinking", id: "suggest-thinking", author, body: THINKING_BODY });
  }
  if (suggest.phase === "error" && suggest.error) {
    entries.push({ kind: "failure", id: "suggest-failure", author, body: suggest.error, retryMessage: suggest.message });
  }
  return entries;
}

/**
 * The one line that makes a draft scannable before reading the form: what would be stored,
 * for how much, how it was paid and to whom. Missing pieces say so instead of guessing.
 */
export function summarizeDraft(draft: InferredFinancialReview): string {
  const amount = parseClpInput(draft.amount);
  const parts = [
    draft.kind ? intentLabels[draft.kind] : "Tipo por elegir",
    amount.ok ? formatClp(amount.amount) : "Monto por escribir",
  ];
  if (draft.kind === "credit") parts.push("Queda fiado");
  else if (draft.paymentMethod) parts.push(paymentLabels[draft.paymentMethod]);
  else parts.push("Medio por elegir");
  if ((draft.kind === "credit" || draft.kind === "payment") && draft.person.trim()) parts.push(draft.person.trim());
  return parts.join(" · ");
}
