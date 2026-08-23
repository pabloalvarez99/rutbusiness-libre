import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { parseClpInput } from "../app/financial-contract.ts";
import {
  adjustStudioDraft,
  agentControlOutbox,
  CAPABILITY_COPY,
  DEFAULT_MAX_COMMAND_CLP,
  DEFAULT_MAX_COMMANDS,
  hireStudioDraft,
  parseStudioLimits,
  revokedCapabilities,
  roleFor,
  STUDIO_ADJUST_ENTRY,
  STUDIO_ADJUST_INTRO,
  STUDIO_CAPABILITY_LEGEND,
  NO_AGENT_NOTICE,
  STUDIO_EMPTY,
  STUDIO_HIRE_ENTRY,
  STUDIO_HIRE_INTRO,
  STUDIO_HIRE_TITLE,
  STUDIO_MAX_CLP_LABEL,
  STUDIO_MAX_COMMANDS_LABEL,
  STUDIO_NAME_LABEL,
  studioConfirmCopy,
  studioDraftIssue,
  studioIntro,
  studioTitle,
} from "../app/agent-studio.ts";
import type { StudioDraft } from "../app/agent-studio.ts";
import type { Capability } from "../app/sync-contract.ts";

const TECHNICAL = /record_sales|record_credit|record_payments|record_expenses|\bkernel\b|\bRust\b|\bgrant\b|max_command_clp|max_commands|NEXT_PUBLIC|HTTP\s*\d{3}|asignaci[oó]n|permisos y l[ií]mites|matriz/iu;

const FOUR: Capability[] = ["record_sales", "record_credit", "record_payments", "record_expenses"];

function hire(overrides: Partial<StudioDraft> = {}): StudioDraft {
  return { ...hireStudioDraft("0195f000-0000-7000-8000-00000000aa01"), name: "María caja", capabilities: ["record_sales", "record_expenses"], ...overrides };
}

function adjust(overrides: Partial<StudioDraft> = {}): StudioDraft {
  return {
    ...adjustStudioDraft({
      id: "0195f000-0000-7000-8000-000000000102",
      name: "Cobranzas",
      capabilities: ["record_credit", "record_payments"],
      maxCommandClp: 500_000,
      maxCommands: 100,
    }),
    ...overrides,
  };
}

test("the four capabilities read as ventas, fiados, abonos and gastos", () => {
  assert.deepEqual(CAPABILITY_COPY.map((item) => item.id), FOUR);
  assert.deepEqual(CAPABILITY_COPY.map((item) => item.title), ["Ventas", "Fiados", "Abonos", "Gastos"]);
  assert.equal(roleFor(["record_sales", "record_expenses"]), "Ventas y gastos");
  assert.equal(roleFor(["record_credit", "record_payments"]), "Fiados y abonos");
  assert.equal(roleFor(FOUR), "Ventas, fiados, abonos y gastos");
  assert.equal(roleFor([]), "Sin anotar movimientos");
  for (const item of CAPABILITY_COPY) {
    assert.doesNotMatch(`${item.title} ${item.detail}`, TECHNICAL);
    assert.equal(item.detail.trim(), item.detail);
  }
});

test("an empty studio of one is one sentence and a hire action, not a missing list", () => {
  assert.equal(STUDIO_EMPTY.trim().split(/[.!?]+/u).map((part) => part.trim()).filter(Boolean).length, 1);
  assert.match(STUDIO_EMPTY, /ayudante/u);
  assert.doesNotMatch(STUDIO_EMPTY, /vac[ií]o|error|crash|asignaci[oó]n/iu);
  assert.equal(STUDIO_HIRE_ENTRY, "Contratar un ayudante");
  assert.equal(NO_AGENT_NOTICE, "Primero contrata un ayudante para anotar.");
  assert.doesNotMatch(`${STUDIO_EMPTY} ${NO_AGENT_NOTICE}`, TECHNICAL);
});

test("an empty hire screen is one sentence on why you would add an assistant", () => {
  const draft = hireStudioDraft("new-id");
  assert.equal(draft.mode, "hire");
  assert.equal(draft.name, "");
  assert.deepEqual(draft.capabilities, []);
  assert.equal(draft.maxCommandClp, DEFAULT_MAX_COMMAND_CLP);
  assert.equal(draft.maxCommands, DEFAULT_MAX_COMMANDS);
  assert.equal(studioTitle(draft), STUDIO_HIRE_TITLE);
  assert.equal(studioIntro(draft), STUDIO_HIRE_INTRO);
  const sentences = STUDIO_HIRE_INTRO.trim().split(/[.!?]+/u).map((part) => part.trim()).filter(Boolean);
  assert.equal(sentences.length, 1);
  assert.match(STUDIO_HIRE_INTRO, /ayudante/u);
  assert.match(STUDIO_HIRE_INTRO, /espacio/u);
  assert.doesNotMatch(STUDIO_HIRE_INTRO, TECHNICAL);
  assert.equal(studioDraftIssue(draft)?.field, "name");
  assert.equal(studioDraftIssue(draft)?.error, "Ponle un nombre a este ayudante.");
});

test("hiring and adjusting speak in human labels, not a permissions matrix", () => {
  assert.equal(STUDIO_NAME_LABEL, "Cómo se llama");
  assert.equal(STUDIO_CAPABILITY_LEGEND, "Qué puede anotar");
  assert.equal(STUDIO_MAX_CLP_LABEL, "Tope por movimiento (pesos)");
  assert.equal(STUDIO_MAX_COMMANDS_LABEL, "Cuántos movimientos puede hacer");
  assert.equal(STUDIO_HIRE_ENTRY, "Contratar un ayudante");
  assert.equal(STUDIO_ADJUST_ENTRY, "Ajustar ayudante");
  const named = hire();
  const confirm = studioConfirmCopy(named, "Feria del sábado");
  assert.equal(confirm.title, "¿Lo contratas con estos límites?");
  assert.match(confirm.summary, /María caja/u);
  assert.match(confirm.summary, /anotar ventas y gastos/u);
  assert.match(confirm.summary, /Feria del sábado/u);
  assert.match(confirm.bounds, /\$100\.000/u);
  assert.match(confirm.bounds, /20 movimientos/u);
  assert.match(confirm.bounds, /recibo/u);
  assert.equal(confirm.revoke, null);
  assert.equal(confirm.action, "Sí, contratarlo así");
  assert.equal(studioIntro(adjust()), STUDIO_ADJUST_INTRO);
  for (const copy of [confirm.title, confirm.summary, confirm.bounds, confirm.action, STUDIO_ADJUST_INTRO, STUDIO_HIRE_INTRO]) {
    assert.doesNotMatch(copy, TECHNICAL);
  }
});

test("revoking or lowering a limit is something a shop owner would say yes to", () => {
  const revoked = adjust({ capabilities: ["record_payments"] });
  const revokeCopy = studioConfirmCopy(revoked, "Feria del sábado");
  assert.deepEqual(revokedCapabilities(revoked), ["record_credit"]);
  assert.equal(revokeCopy.title, "¿Le quitas eso?");
  assert.match(revokeCopy.summary, /anotar abonos/u);
  assert.equal(revokeCopy.revoke, "Le quitas anotar fiados. Lo ya guardado se queda.");
  assert.equal(revokeCopy.action, "Sí, quitarle eso");
  assert.doesNotMatch(`${revokeCopy.title} ${revokeCopy.summary} ${revokeCopy.revoke} ${revokeCopy.action}`, TECHNICAL);

  const lowered = adjust({ maxCommandClp: "20000", maxCommands: "10" });
  const limitCopy = studioConfirmCopy(lowered, "Feria del sábado");
  assert.equal(limitCopy.title, "¿Bajas estos límites?");
  assert.match(limitCopy.bounds, /\$20\.000/u);
  assert.match(limitCopy.bounds, /10 movimientos/u);
  assert.equal(limitCopy.revoke, null);
  assert.equal(limitCopy.action, "Sí, con estos límites");
  assert.doesNotMatch(`${limitCopy.title} ${limitCopy.bounds} ${limitCopy.action}`, TECHNICAL);
});

test("budget math stays the two positive integers the kernel already checks", () => {
  assert.deepEqual(parseStudioLimits("100000", "20"), { ok: true, maxCommandClp: 100_000, maxCommands: 20 });
  assert.deepEqual(parseStudioLimits("4.500", "1"), { ok: true, maxCommandClp: 4_500, maxCommands: 1 });
  assert.deepEqual(parseClpInput("4.500"), { ok: true, amount: 4_500 });
  assert.equal(parseStudioLimits("0", "20").ok, false);
  assert.equal(parseStudioLimits("100000", "0").ok, false);
  assert.equal(parseStudioLimits("100000", "01").ok, false);
  assert.equal(parseStudioLimits("100000", "1.5").ok, false);
  assert.equal(parseStudioLimits("100000", "-2").ok, false);
  const clp = parseStudioLimits("4.500,50", "20");
  assert.equal(clp.ok, false);
  if (!clp.ok) {
    assert.equal(clp.field, "maxCommandClp");
    assert.match(clp.error, /Tope por movimiento/u);
    assert.match(clp.error, /pesos enteros/u);
  }
});

test("grants and revokes still write the existing agent-control snapshot", () => {
  const remaining: Capability[] = ["record_payments"];
  const outbox = agentControlOutbox({
    changeId: "change-1",
    spaceId: "space-1",
    assignmentId: "agent-1",
    confirmedBy: "0195f000-0000-7000-8000-000000000201",
    displayName: "Cobranzas",
    capabilities: remaining,
    maxCommandClp: 20_000,
    maxCommands: 10,
    queuedAt: "2026-08-23T17:40:00.000Z",
  });
  assert.equal(outbox.kind, "agent_control");
  assert.equal(outbox.id, "change-1");
  assert.equal(outbox.spaceId, "space-1");
  assert.equal(outbox.assignmentId, "agent-1");
  assert.deepEqual(outbox.command, {
    idempotency_key: "change-1",
    space_id: "space-1",
    agent_assignment_id: "agent-1",
    confirmed_by: "0195f000-0000-7000-8000-000000000201",
    display_name: "Cobranzas",
    capabilities: remaining,
    budget: { max_command_clp: 20_000, max_commands: 10 },
  });
  assert.equal("granted" in outbox.command, false);
  assert.equal("revoked" in outbox.command, false);
  const empty = agentControlOutbox({
    changeId: "change-2",
    spaceId: "space-1",
    assignmentId: "agent-2",
    confirmedBy: "0195f000-0000-7000-8000-000000000201",
    displayName: "Solo conversa",
    capabilities: [],
    maxCommandClp: 100_000,
    maxCommands: 20,
    queuedAt: "2026-08-23T17:40:00.000Z",
  });
  assert.deepEqual(empty.command.capabilities, []);
  assert.equal(empty.command.budget.max_command_clp, 100_000);
  assert.equal(empty.command.budget.max_commands, 20);
});

test("the workbench still confirms, then enqueues the existing control path", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /agentControlOutbox\(/);
  assert.match(workbench, /enqueueLocalChange<PersistedState>\(stateWith\(\{/);
  assert.match(workbench, /messages: nextScopedMessages, agents: nextAgents, agentChanges: nextChanges/);
  assert.match(workbench, /if \(!studioDraft \|\| !studioConfirming \|\| saving\) return;/);
  assert.match(workbench, /studioDraftIssue\(studioDraft\)/);
  assert.match(workbench, /studioConfirmCopy\(studioDraft, space\.name\)/);
  assert.match(workbench, /CAPABILITY_COPY\.map/);
  assert.match(workbench, /hireStudioDraft\(id\(\)\)/);
  assert.match(workbench, /adjustStudioDraft\(existing\)/);
  assert.doesNotMatch(workbench, /Rust comprueba permisos y l[ií]mites/);
  assert.doesNotMatch(workbench, /Confirma el alcance/);
  assert.doesNotMatch(workbench, /el kernel negará/);
  assert.doesNotMatch(workbench, /Confirmar permisos y l[ií]mites/);
  assert.doesNotMatch(workbench, /Crear asignaci[oó]n/);
  assert.match(workbench, /STUDIO_HIRE_ENTRY/);
  assert.match(workbench, /STUDIO_ADJUST_ENTRY/);
});
