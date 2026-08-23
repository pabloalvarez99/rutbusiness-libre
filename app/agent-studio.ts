import { formatClp, parseClpInput } from "./financial-contract.ts";
import type { AgentControlOutboxItem, Capability } from "./sync-contract.ts";

/** The four grants the kernel already knows; the studio never invents another. */
export const CAPABILITY_COPY: ReadonlyArray<{ id: Capability; title: string; detail: string }> = [
  { id: "record_sales", title: "Ventas", detail: "Anota lo que se vendió y se cobró." },
  { id: "record_credit", title: "Fiados", detail: "Anota quién quedó debiendo." },
  { id: "record_payments", title: "Abonos", detail: "Anota cuando alguien paga una deuda." },
  { id: "record_expenses", title: "Gastos", detail: "Anota salidas de dinero." },
];

export const DEFAULT_MAX_COMMAND_CLP = "100000";
export const DEFAULT_MAX_COMMANDS = "20";

export const STUDIO_HIRE_INTRO =
  "Un ayudante anota movimientos en este espacio, solo lo que tú le permitas y hasta el tope que le pongas.";
export const STUDIO_ADJUST_INTRO = "Decide qué puede anotar y hasta cuánto. Lo ya guardado no se borra.";
export const STUDIO_EMPTY = "Todavía no hay un ayudante en este espacio.";
export const NO_AGENT_NOTICE = "Primero contrata un ayudante para anotar.";

export const STUDIO_NAME_LABEL = "Cómo se llama";
export const STUDIO_NAME_HINT = "Un nombre que reconozcas en el mostrador.";
export const STUDIO_CAPABILITY_LEGEND = "Qué puede anotar";
export const STUDIO_BUDGET_LEGEND = "Hasta dónde puede llegar";
export const STUDIO_MAX_CLP_LABEL = "Tope por movimiento (pesos)";
export const STUDIO_MAX_CLP_HINT = "No puede anotar más que esto de una vez.";
export const STUDIO_MAX_COMMANDS_LABEL = "Cuántos movimientos puede hacer";
export const STUDIO_MAX_COMMANDS_HINT = "Cuando se acaba el número, deja de anotar hasta que tú lo subas.";
export const STUDIO_HIRE_TITLE = "Contratar un ayudante";
export const STUDIO_HIRE_ENTRY = "Contratar un ayudante";
export const STUDIO_ADJUST_ENTRY = "Ajustar ayudante";
export const STUDIO_PREVIEW_ACTION = "Revisar cómo queda";
export const STUDIO_CANCEL_ACTION = "Volver sin cambios";
export const STUDIO_CLOSE_LABEL = "Cerrar ayudante";

export type StudioMode = "hire" | "adjust";

export type StudioDraft = {
  id: string;
  name: string;
  capabilities: Capability[];
  maxCommandClp: string;
  maxCommands: string;
  mode: StudioMode;
  baseline?: {
    capabilities: Capability[];
    maxCommandClp: number;
    maxCommands: number;
  };
};

export type StudioConfirmCopy = {
  title: string;
  summary: string;
  bounds: string;
  revoke: string | null;
  action: string;
};

export type StudioDraftIssue = {
  field: "name" | "maxCommandClp" | "maxCommands";
  error: string;
};

function joinSpanish(parts: string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} y ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`;
}

function capabilityTitles(ids: Capability[]): string[] {
  return CAPABILITY_COPY.filter((item) => ids.includes(item.id)).map((item) => item.title);
}

function anotarPhrase(ids: Capability[]): string {
  const nouns = capabilityTitles(ids).map((title) => title.toLocaleLowerCase("es-CL"));
  return nouns.length === 0 ? "" : `anotar ${joinSpanish(nouns)}`;
}

/** Sidebar role: the same four nouns, never a capability id. */
export function roleFor(capabilities: Capability[]): string {
  const titles = capabilityTitles(capabilities);
  if (titles.length === 0) return "Sin anotar movimientos";
  const [first, ...rest] = titles;
  return joinSpanish([first, ...rest.map((title) => title.toLocaleLowerCase("es-CL"))]);
}

export function studioTitle(draft: StudioDraft): string {
  if (draft.mode === "hire") return STUDIO_HIRE_TITLE;
  return draft.name.trim() || STUDIO_ADJUST_ENTRY;
}

export function studioIntro(draft: StudioDraft): string {
  return draft.mode === "hire" ? STUDIO_HIRE_INTRO : STUDIO_ADJUST_INTRO;
}

export function hireStudioDraft(id: string): StudioDraft {
  return {
    id,
    name: "",
    capabilities: [],
    maxCommandClp: DEFAULT_MAX_COMMAND_CLP,
    maxCommands: DEFAULT_MAX_COMMANDS,
    mode: "hire",
  };
}

export function adjustStudioDraft(agent: {
  id: string;
  name: string;
  capabilities: Capability[];
  maxCommandClp: number;
  maxCommands: number;
}): StudioDraft {
  return {
    id: agent.id,
    name: agent.name,
    capabilities: [...agent.capabilities],
    maxCommandClp: String(agent.maxCommandClp),
    maxCommands: String(agent.maxCommands),
    mode: "adjust",
    baseline: {
      capabilities: [...agent.capabilities],
      maxCommandClp: agent.maxCommandClp,
      maxCommands: agent.maxCommands,
    },
  };
}

/**
 * Same two integers the kernel already checks: whole CLP per movement, a positive
 * count of movements. Copy changes; the numbers do not.
 */
export function parseStudioLimits(maxCommandClp: string, maxCommands: string):
  | { ok: true; maxCommandClp: number; maxCommands: number }
  | { ok: false; field: "maxCommandClp" | "maxCommands"; error: string } {
  const maxCommandResult = parseClpInput(maxCommandClp);
  if (!maxCommandResult.ok) {
    return { ok: false, field: "maxCommandClp", error: `Tope por movimiento: ${maxCommandResult.error}` };
  }
  const parsed = /^[1-9][0-9]*$/u.test(maxCommands) ? Number(maxCommands) : 0;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return {
      ok: false,
      field: "maxCommands",
      error: "Escribe cuántos movimientos puede hacer, en un número entero mayor que cero.",
    };
  }
  return { ok: true, maxCommandClp: maxCommandResult.amount, maxCommands: parsed };
}

export function studioDraftIssue(draft: StudioDraft): StudioDraftIssue | null {
  if (!draft.name.trim()) return { field: "name", error: "Ponle un nombre a este ayudante." };
  const limits = parseStudioLimits(draft.maxCommandClp, draft.maxCommands);
  if (!limits.ok) return { field: limits.field, error: limits.error };
  return null;
}

export function revokedCapabilities(draft: StudioDraft): Capability[] {
  if (!draft.baseline) return [];
  return draft.baseline.capabilities.filter((capability) => !draft.capabilities.includes(capability));
}

function limitsTightened(draft: StudioDraft, maxCommandClp: number, maxCommands: number): boolean {
  if (!draft.baseline) return false;
  return maxCommandClp < draft.baseline.maxCommandClp || maxCommands < draft.baseline.maxCommands;
}

/**
 * Language a shop owner would say yes to. The kernel receipt after apply stays
 * the durable proof; this text never replaces it.
 */
export function studioConfirmCopy(draft: StudioDraft, spaceName: string): StudioConfirmCopy {
  const limits = parseStudioLimits(draft.maxCommandClp, draft.maxCommands);
  const amount = limits.ok ? formatClp(limits.maxCommandClp) : "un tope válido";
  const count = limits.ok ? String(limits.maxCommands) : draft.maxCommands;
  const name = draft.name.trim() || "este ayudante";
  const canAnotar = anotarPhrase(draft.capabilities);
  const summary = canAnotar
    ? `“${name}” podrá ${canAnotar} en “${spaceName}”.`
    : `“${name}” podrá conversar en “${spaceName}”, pero no anotar movimientos.`;
  const bounds = `Cada movimiento, hasta ${amount}. En total, ${count} movimientos. Si se pasa, no se guarda y queda un recibo.`;
  const revoked = revokedCapabilities(draft);
  const revokePhrase = anotarPhrase(revoked);
  const revoke = revokePhrase ? `Le quitas ${revokePhrase}. Lo ya guardado se queda.` : null;
  const tightened = limits.ok && limitsTightened(draft, limits.maxCommandClp, limits.maxCommands);

  if (draft.mode === "hire") {
    return { title: "¿Lo contratas con estos límites?", summary, bounds, revoke: null, action: "Sí, contratarlo así" };
  }
  if (revoke) {
    return {
      title: "¿Le quitas eso?",
      summary,
      bounds,
      revoke,
      action: tightened ? "Sí, dejarlo así" : "Sí, quitarle eso",
    };
  }
  if (tightened) {
    return { title: "¿Bajas estos límites?", summary, bounds, revoke: null, action: "Sí, con estos límites" };
  }
  return { title: "¿Lo dejas así?", summary, bounds, revoke: null, action: "Sí, dejarlo así" };
}

/** Full policy snapshot the existing agent-control path already expects. */
export function agentControlOutbox(input: {
  changeId: string;
  spaceId: string;
  assignmentId: string;
  confirmedBy: string;
  displayName: string;
  capabilities: Capability[];
  maxCommandClp: number;
  maxCommands: number;
  queuedAt: string;
}): AgentControlOutboxItem {
  return {
    kind: "agent_control",
    id: input.changeId,
    spaceId: input.spaceId,
    assignmentId: input.assignmentId,
    queuedAt: input.queuedAt,
    command: {
      idempotency_key: input.changeId,
      space_id: input.spaceId,
      agent_assignment_id: input.assignmentId,
      confirmed_by: input.confirmedBy,
      display_name: input.displayName,
      capabilities: input.capabilities,
      budget: { max_command_clp: input.maxCommandClp, max_commands: input.maxCommands },
    },
  };
}
