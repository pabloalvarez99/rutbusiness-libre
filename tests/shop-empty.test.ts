import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  conversationEmptyCopy,
  EMPTY_SHOP_BODY,
  EMPTY_SHOP_TITLE,
  isEmptyConversation,
  isEmptyShop,
  SEEDED_EMPTY_TITLE,
} from "../app/conversation.ts";
import type { ConversationMessage } from "../app/conversation.ts";
import {
  NO_AGENT_NOTICE,
  STUDIO_EMPTY,
  STUDIO_HIRE_ENTRY,
  STUDIO_HIRE_INTRO,
} from "../app/agent-studio.ts";
import {
  BACKUP_EMPTY_TARGET,
  BACKUP_RESTORE_HINT,
  backupRestoreHint,
} from "../app/local-backup-view.ts";
import {
  REPORT_BACK,
  REPORT_EMPTY,
  REPORT_EMPTY_SHOP,
  reportEmptyCopy,
} from "../app/local-report-view.ts";
import { SEED_SPACES } from "../app/spaces.ts";

const TECHNICAL =
  /space_id|agent_assignment|UUID|NEXT_PUBLIC|HTTP\s*\d{3}|\bkernel\b|\bRust\b|IndexedDB|asignaci[oó]n|0195f000|crash|undefined|null\b/iu;

function sentences(text: string): string[] {
  return text.trim().split(/[.!?]+/u).map((part) => part.trim()).filter(Boolean);
}

function greeting(): ConversationMessage {
  return { id: "welcome-feria", from: "agent", authorName: "Mi ayudante", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." };
}

test("a brand-new shop is not the seeded feria greeting", () => {
  const empty = conversationEmptyCopy({ hasAgent: false, spaceName: "Kiosco de la esquina" });
  const seeded = conversationEmptyCopy({ hasAgent: true, spaceName: SEED_SPACES[0].name });

  assert.equal(isEmptyShop(0, 0), true);
  assert.equal(isEmptyShop(2, 0), false, "seeded assistants are not an empty shop");
  assert.equal(isEmptyShop(0, 1), false, "a stored movement is not an empty shop");
  assert.equal(isEmptyConversation([greeting()], 0), true);
  assert.equal(isEmptyConversation([], 0), true);

  assert.equal(empty.title, EMPTY_SHOP_TITLE);
  assert.equal(empty.body, EMPTY_SHOP_BODY);
  assert.equal(sentences(empty.body).length, 1);
  assert.match(empty.body, /ayudante/u);
  assert.doesNotMatch(empty.body, /vac[ií]o|roto|falta|error|crash/iu);
  assert.equal(empty.title, "Este espacio está listo");
  assert.notEqual(empty.title, seeded.title);
  assert.equal(seeded.title, SEEDED_EMPTY_TITLE);
  assert.match(seeded.body, /Feria del sábado/u);
  assert.doesNotMatch(seeded.body, /Contrata un ayudante/u);
  assert.doesNotMatch(`${empty.title} ${empty.body} ${seeded.title} ${seeded.body}`, TECHNICAL);
});

test("empty informes, backup target and studio-of-one each have one calm sentence and one next action", () => {
  assert.equal(sentences(REPORT_EMPTY_SHOP).length, 1);
  assert.equal(reportEmptyCopy({ shopEmpty: true, pendingCount: 0 }), REPORT_EMPTY_SHOP);
  assert.equal(reportEmptyCopy({ shopEmpty: true, pendingCount: 2 }), REPORT_EMPTY_SHOP, "a never-used shop is not a pending-filter miss");
  assert.equal(reportEmptyCopy({ shopEmpty: false, pendingCount: 0 }), REPORT_EMPTY);
  assert.match(reportEmptyCopy({ shopEmpty: false, pendingCount: 1 }), /pendientes/u);
  assert.notEqual(REPORT_EMPTY_SHOP, REPORT_EMPTY);
  assert.equal(REPORT_BACK, "Volver a registrar movimientos");

  assert.equal(sentences(BACKUP_EMPTY_TARGET).length, 1);
  assert.equal(backupRestoreHint(true), BACKUP_EMPTY_TARGET);
  assert.equal(backupRestoreHint(false), BACKUP_RESTORE_HINT);
  assert.match(BACKUP_EMPTY_TARGET, /archivo/u);
  assert.match(BACKUP_EMPTY_TARGET, /perfil vac[ií]o/u);

  assert.equal(sentences(STUDIO_EMPTY).length, 1);
  assert.equal(STUDIO_HIRE_ENTRY, "Contratar un ayudante");
  assert.equal(sentences(STUDIO_HIRE_INTRO).length, 1);
  assert.equal(NO_AGENT_NOTICE, "Primero contrata un ayudante para anotar.");
  assert.doesNotMatch(NO_AGENT_NOTICE, /asignaci[oó]n/u);

  for (const copy of [
    REPORT_EMPTY_SHOP, REPORT_EMPTY, REPORT_BACK, BACKUP_EMPTY_TARGET, BACKUP_RESTORE_HINT,
    STUDIO_EMPTY, STUDIO_HIRE_ENTRY, STUDIO_HIRE_INTRO, NO_AGENT_NOTICE, EMPTY_SHOP_BODY,
  ]) {
    assert.doesNotMatch(copy, TECHNICAL);
    assert.equal(copy.trim(), copy);
  }
});

test("the workbench paints those empty states and keeps the fictitious demo opt-in", async () => {
  const workbench = await readFile(new URL("../app/workbench.tsx", import.meta.url), "utf8");
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(workbench, /conversationEmptyCopy\(/);
  assert.match(workbench, /className="primary-button empty-action"/);
  assert.match(workbench, /\{STUDIO_HIRE_ENTRY\}/);
  assert.match(workbench, /className="studio-empty"/);
  assert.match(workbench, /backupRestoreHint\(shopLedgerEmpty\)/);
  assert.match(workbench, /reportEmptyCopy\(\{ shopEmpty: shopLedgerEmpty/);
  assert.match(workbench, /className="report-empty"/);
  assert.match(workbench, /className="secondary-button report-empty-action"/);
  assert.match(workbench, /Explorar con datos ficticios/);
  assert.match(workbench, /No crea cuentas, no usa datos reales y no envía información/);
  assert.match(workbench, /onClick=\{\(\) => void enterSyntheticDemo\(\)\}/);
  assert.doesNotMatch(workbench, /void enterSyntheticDemo\(\);/);
  assert.doesNotMatch(workbench, /Este espacio no tiene una asignaci[oó]n disponible/);
  assert.match(workbench, /NO_AGENT_NOTICE/);
  assert.match(css, /\.empty-state \.empty-action \{/);
  assert.match(css, /\.side-section > p\.studio-empty \{/);
  assert.match(css, /\.report-empty-action \{/);
  assert.doesNotMatch(workbench, /onboarding|paywall|cuenta premium/iu);
});
