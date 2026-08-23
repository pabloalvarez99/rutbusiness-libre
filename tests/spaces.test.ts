import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { agentScopeKey } from "../app/agent-scope.ts";
import { SYNTHETIC_DEMO_SPACE } from "../app/synthetic-demo.ts";
import {
  activitiesInSpace,
  agentsInSpace,
  blockedSpaceChangeNotice,
  catalogSpaces,
  emptySpaceDraft,
  enteredSpaceNotice,
  extraSpaces,
  messagesInSpace,
  SEED_SPACES,
  SPACE_CREATE_ACTION,
  SPACE_CREATE_ENTRY,
  SPACE_CREATE_INTRO,
  SPACE_HERE_LABEL,
  SPACE_KIND_COPY,
  SPACE_KIND_LEGEND,
  SPACE_NAME_LABEL,
  spaceDraftIssue,
  spaceFromDraft,
  spaceKindLabel,
  visibleSpacesFor,
} from "../app/spaces.ts";
import type { Space } from "../app/spaces.ts";

const TECHNICAL = /space_id|agent_assignment|UUID|NEXT_PUBLIC|HTTP\s*\d{3}|\bkernel\b|\bRust\b|IndexedDB|localStorage|0195f000/iu;

const FERIA = SEED_SPACES[0];
const TALLER = SEED_SPACES[1];

function shop(overrides: Partial<Space> = {}): Space {
  return { id: "0195f000-0000-7000-8000-00000000aa01", name: "Kiosco de la esquina", kind: "negocio", ...overrides };
}

test("the switcher names the shop first and says negocio or proyecto in Spanish", () => {
  assert.equal(FERIA.name, "Feria del sábado");
  assert.equal(TALLER.name, "Taller de costuras");
  assert.equal(spaceKindLabel("negocio"), "Negocio");
  assert.equal(spaceKindLabel("proyecto"), "Proyecto");
  assert.deepEqual(SPACE_KIND_COPY.map((item) => item.label), ["Negocio", "Proyecto"]);
  assert.equal(SPACE_HERE_LABEL, "Estás aquí");
  for (const item of SPACE_KIND_COPY) {
    assert.doesNotMatch(`${item.label} ${item.hint}`, TECHNICAL);
    assert.equal(item.hint.trim(), item.hint);
  }
});

test("opening another space is a short form with a name and a kind", () => {
  const draft = emptySpaceDraft();
  assert.equal(draft.name, "");
  assert.equal(draft.kind, "negocio");
  assert.equal(spaceDraftIssue(draft)?.field, "name");
  assert.equal(spaceDraftIssue(draft)?.error, "Ponle un nombre a este espacio.");
  assert.equal(spaceDraftIssue({ name: "   ", kind: "proyecto" })?.field, "name");
  const named = { name: " Kiosco de la esquina ", kind: "negocio" as const };
  assert.equal(spaceDraftIssue(named), null);
  const created = spaceFromDraft(named, "new-id");
  assert.equal(created.name, "Kiosco de la esquina");
  assert.equal(created.kind, "negocio");
  assert.equal(created.id, "new-id");
  const sentences = SPACE_CREATE_INTRO.trim().split(/[.!?]+/u).map((part) => part.trim()).filter(Boolean);
  assert.equal(sentences.length, 2);
  assert.equal(SPACE_NAME_LABEL, "Cómo se llama");
  assert.equal(SPACE_KIND_LEGEND, "Qué es");
  assert.equal(SPACE_CREATE_ENTRY, "Abrir otro espacio");
  assert.equal(SPACE_CREATE_ACTION, "Entrar a este espacio");
  for (const copy of [SPACE_CREATE_INTRO, SPACE_CREATE_ENTRY, SPACE_CREATE_ACTION, SPACE_NAME_LABEL, enteredSpaceNotice("Feria del sábado"), blockedSpaceChangeNotice()]) {
    assert.doesNotMatch(copy, TECHNICAL);
  }
});

test("a created space is a new isolated shop, never a merge or a demo alias", () => {
  const created = shop();
  const catalog = catalogSpaces([], [created]);
  assert.deepEqual(catalog.map((item) => item.name), ["Feria del sábado", "Taller de costuras", "Kiosco de la esquina"]);
  assert.deepEqual(extraSpaces(catalog).map((item) => item.name), ["Kiosco de la esquina"]);
  assert.equal(catalogSpaces([{ id: SYNTHETIC_DEMO_SPACE.id, name: "No", kind: "negocio" }]).some((item) => item.id === SYNTHETIC_DEMO_SPACE.id), false);
  assert.equal(catalogSpaces([{ id: FERIA.id, name: "  ", kind: "negocio" }])[0].name, FERIA.name, "an empty stored name does not rename the feria");
  assert.deepEqual(visibleSpacesFor(catalog, true, SYNTHETIC_DEMO_SPACE).map((item) => item.id), [SYNTHETIC_DEMO_SPACE.id]);
  assert.equal(visibleSpacesFor(catalog, false, SYNTHETIC_DEMO_SPACE).some((item) => item.id === SYNTHETIC_DEMO_SPACE.id), false);
});

test("switching spaces changes conversation, agents and ledger scope with no bleed", () => {
  const feriaAgent = { id: "a-feria", spaceId: FERIA.id };
  const tallerAgent = { id: "a-taller", spaceId: TALLER.id };
  const kiosco = shop();
  const agents = [feriaAgent, tallerAgent, { id: "a-kiosco", spaceId: kiosco.id }];
  const activities = [
    { id: "1", spaceId: FERIA.id, agentAssignmentId: feriaAgent.id, description: "Pan de la feria" },
    { id: "2", spaceId: TALLER.id, agentAssignmentId: tallerAgent.id, description: "Hilo del taller" },
    { id: "3", spaceId: kiosco.id, agentAssignmentId: "a-kiosco", description: "Bebida del kiosco" },
  ];
  const messages = {
    [agentScopeKey(FERIA.id, feriaAgent.id)]: [{ body: "Hola, feria" }],
    [agentScopeKey(TALLER.id, tallerAgent.id)]: [{ body: "Hola, taller" }],
    [agentScopeKey(kiosco.id, "a-kiosco")]: [{ body: "Hola, kiosco" }],
  };

  assert.deepEqual(agentsInSpace(agents, FERIA.id).map((item) => item.id), ["a-feria"]);
  assert.deepEqual(agentsInSpace(agents, TALLER.id).map((item) => item.id), ["a-taller"]);
  assert.deepEqual(activitiesInSpace(activities, FERIA.id, feriaAgent.id).map((item) => item.description), ["Pan de la feria"]);
  assert.deepEqual(activitiesInSpace(activities, TALLER.id, tallerAgent.id).map((item) => item.description), ["Hilo del taller"]);
  assert.deepEqual(messagesInSpace(messages, FERIA.id, feriaAgent.id).map((item) => item.body), ["Hola, feria"]);
  assert.deepEqual(messagesInSpace(messages, TALLER.id, tallerAgent.id).map((item) => item.body), ["Hola, taller"]);
  assert.deepEqual(activitiesInSpace(activities, kiosco.id, feriaAgent.id), [], "feria ledger never appears inside the kiosco");
  assert.deepEqual(messagesInSpace(messages, kiosco.id, feriaAgent.id), [], "feria talk never appears inside the kiosco");
  assert.deepEqual(messagesInSpace(messages, kiosco.id, undefined), []);
});

test("the workbench uses the shop copy and keeps kernel space_id isolation", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /spaceKindLabel\(item\.kind\)/);
  assert.match(workbench, /SPACE_CREATE_ENTRY/);
  assert.match(workbench, /enteredSpaceNotice\(/);
  assert.match(workbench, /catalogSpaces\(/);
  assert.match(workbench, /agentsInSpace\(/);
  assert.match(workbench, /activitiesInSpace\(/);
  assert.match(workbench, /messagesInSpace\(/);
  assert.match(workbench, /visibleSpacesFor\(/);
  assert.match(workbench, /spaceFromDraft\(/);
  assert.match(workbench, /persistLocalState/);
  assert.match(workbench, /activity\.spaceId === spaceId && activity\.agentAssignmentId === activityAgentId/);
  assert.doesNotMatch(workbench, /Nuevo espacio|space UUID|space_id visible/u);
  assert.doesNotMatch(workbench, /global inbox|bandeja global|merge spaces/iu);
});
