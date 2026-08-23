import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  createLocalReportCsvExport,
  deriveLocalLedgerReport,
  prepareAuthorizedLedger,
  projectPreparedLedger,
  reportSourceFromBrowserState,
} from "../app/local-report.ts";
import { createLocalBackup, restoreValidatedLocalBackup, validateLocalBackup } from "../app/local-backup.ts";
import { listOutbox, loadLocalState } from "../app/local-store.ts";
import { forwardLedgerPage, newestLedgerPage } from "../app/ledger-pagination.ts";
import {
  LARGE_LEDGER_AGENTS,
  LARGE_LEDGER_HIDDEN_AGENT,
  LARGE_LEDGER_PROFILE,
  LARGE_LEDGER_SMALL_ACCEPTED,
  LARGE_LEDGER_SPACE,
  LARGE_LEDGER_STRESS_ACCEPTED,
  LARGE_LEDGER_TEN_K_ACCEPTED,
  buildBrowserScaleFixture,
  buildDomainScaleFixture,
  expectedLargeLedgerTotals,
  largeLedgerFilters,
} from "./large-ledger-fixtures.ts";
import type { BrowserPersistedState } from "../app/local-backup.ts";

const DATABASE = "rutbusiness-local-v1";
Object.assign(globalThis, { indexedDB, IDBKeyRange });
Object.defineProperty(globalThis, "window", { configurable: true, value: { indexedDB } });

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB quedó bloqueado"));
  });
}

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

function canonicalText(value: unknown): string {
  return JSON.stringify(value);
}

const sizes = [
  { name: "small", accepted: LARGE_LEDGER_SMALL_ACCEPTED, csv: true },
  { name: "10k", accepted: LARGE_LEDGER_TEN_K_ACCEPTED, csv: true },
  { name: "stress-25k", accepted: LARGE_LEDGER_STRESS_ACCEPTED, csv: false },
] as const;

test("scale fixtures stay synthetic, cover distributions, and match an independent CLP oracle", { timeout: 180_000 }, async () => {
  for (const size of sizes) {
    const started = Date.now();
    const before = rssMb();
    const fixture = buildDomainScaleFixture(size.accepted);
    assert.ok(fixture.accepted.every((record) => record.synthetic));
    assert.ok(fixture.pending.every((record) => record.synthetic));
    assert.equal(new Set(fixture.accepted.map((record) => record.occurredAt)).size < fixture.accepted.length, true);
    assert.ok(fixture.accepted.some((record) => record.description.includes("東京")));
    assert.ok(fixture.accepted.some((record) => record.compensatesEventId));
    assert.equal(new Set(fixture.accepted.map((record) => record.idempotencyKey)).size, size.accepted);
    const mixed = [...fixture.shuffled, ...fixture.hidden];
    const reference = await deriveLocalLedgerReport({
      spaceId: LARGE_LEDGER_SPACE.id,
      synthetic: true,
      authorizedAgents: LARGE_LEDGER_AGENTS,
      accepted: mixed,
      pending: fixture.pending,
      filters: largeLedgerFilters(),
      execution: { yieldEvery: 0 },
    });
    const optimized = await deriveLocalLedgerReport({
      spaceId: LARGE_LEDGER_SPACE.id,
      synthetic: true,
      authorizedAgents: LARGE_LEDGER_AGENTS,
      accepted: mixed,
      pending: fixture.pending,
      filters: largeLedgerFilters(),
      execution: { yieldEvery: 250 },
    });
    assert.deepEqual(reference.totals, expectedLargeLedgerTotals(size.accepted));
    assert.equal(reference.rows.length, size.accepted);
    assert.equal(reference.rows[0].sequence, "1");
    assert.equal(reference.rows.at(-1)?.sequence, String(size.accepted));
    assert.equal(reference.pendingRows.length, 8);
    assert.equal(canonicalText(reference).includes(LARGE_LEDGER_HIDDEN_AGENT), false);
    assert.equal(reference.sourceLedgerDigest, optimized.sourceLedgerDigest);
    assert.equal(reference.logicalDigest, optimized.logicalDigest);
    assert.deepEqual(reference.rows.map((row) => row.eventId), optimized.rows.map((row) => row.eventId));
    if (size.csv) {
      const csvReference = await createLocalReportCsvExport(reference, { includeAssignmentFields: true, includeConfirmerFields: true }, { yieldEvery: 0 });
      const csvOptimized = await createLocalReportCsvExport(optimized, { includeAssignmentFields: true, includeConfirmerFields: true }, { yieldEvery: 250 });
      assert.equal(csvReference.csvContents, csvOptimized.csvContents);
      assert.equal(csvReference.manifest.csv.sha256, csvOptimized.manifest.csv.sha256);
      assert.match(csvReference.csvFilename, /datos-ficticios-demostracion/u);
    }
    const elapsed = Date.now() - started;
    const after = rssMb();
    assert.ok(elapsed < 180_000, `${size.name} derivation exceeded the generous envelope (${elapsed}ms)`);
    assert.ok(after - before < 2048, `${size.name} RSS grew ${after - before} MiB`);
  }
});

test("prepared projection equals the combined owner and survives abort without dropping source facts", async () => {
  const fixture = buildDomainScaleFixture(LARGE_LEDGER_SMALL_ACCEPTED);
  await assert.rejects(deriveLocalLedgerReport({
    spaceId: LARGE_LEDGER_SPACE.id,
    synthetic: true,
    authorizedAgents: LARGE_LEDGER_AGENTS,
    accepted: [...fixture.accepted, ...fixture.accepted],
    pending: fixture.pending,
    filters: largeLedgerFilters(),
    execution: { yieldEvery: 0 },
  }), /duplicadas/u);
  const input = {
    spaceId: LARGE_LEDGER_SPACE.id,
    synthetic: true,
    authorizedAgents: LARGE_LEDGER_AGENTS,
    accepted: fixture.accepted,
    pending: fixture.pending,
    filters: largeLedgerFilters({ eventType: "sale" as const }),
  };
  const combined = await deriveLocalLedgerReport({ ...input, execution: { yieldEvery: 0 } });
  const prepared = await prepareAuthorizedLedger({ ...input, execution: { yieldEvery: 1 } });
  const projected = await projectPreparedLedger(prepared, input.filters, { yieldEvery: 1 });
  assert.equal(projected.logicalDigest, combined.logicalDigest);
  assert.equal(projected.sourceLedgerDigest, combined.sourceLedgerDigest);
  assert.ok(projected.rows.every((row) => row.kind === "sale"));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(deriveLocalLedgerReport({
    ...input,
    execution: { signal: controller.signal, yieldEvery: 1 },
  }), { name: "AbortError" });
  const afterAbort = await deriveLocalLedgerReport({ ...input, execution: { yieldEvery: 0 } });
  assert.equal(afterAbort.logicalDigest, combined.logicalDigest);
});

test("bounded pages never render the full 10k history", () => {
  const fixture = buildDomainScaleFixture(LARGE_LEDGER_TEN_K_ACCEPTED);
  const reportPage = forwardLedgerPage(fixture.accepted, 0);
  assert.equal(reportPage.items.length, 50);
  assert.equal(reportPage.total, LARGE_LEDGER_TEN_K_ACCEPTED);
  const history = newestLedgerPage(fixture.accepted, () => true, 0);
  assert.equal(history.items.length, 50);
  assert.equal(history.items[0].sequence, String(LARGE_LEDGER_TEN_K_ACCEPTED));
});

test("browser source, backup logical digest, and restore stay exact at 10k confirmed events", { timeout: 180_000 }, async () => {
  await deleteDatabase();
  const fixture = buildBrowserScaleFixture(LARGE_LEDGER_TEN_K_ACCEPTED, false);
  const authorizedAgents = fixture.state.agents.map((agent) => ({ id: agent.id, name: agent.name }));
  const source = reportSourceFromBrowserState({
    state: fixture.state,
    outbox: fixture.outbox,
    spaceId: LARGE_LEDGER_SPACE.id,
    profileId: LARGE_LEDGER_PROFILE,
    authorizedAgents,
    synthetic: true,
  });
  const before = await deriveLocalLedgerReport({
    spaceId: LARGE_LEDGER_SPACE.id,
    synthetic: true,
    authorizedAgents,
    ...source,
    filters: largeLedgerFilters(),
    execution: { yieldEvery: 0 },
  });
  assert.deepEqual(before.totals, expectedLargeLedgerTotals(LARGE_LEDGER_TEN_K_ACCEPTED));
  const exported = await createLocalBackup(LARGE_LEDGER_PROFILE, LARGE_LEDGER_SPACE, fixture.state, "2026-08-23T12:00:00.000Z");
  assert.equal(exported.bundle.counts.activities, LARGE_LEDGER_TEN_K_ACCEPTED);
  const validated = await validateLocalBackup(exported.contents, LARGE_LEDGER_PROFILE, LARGE_LEDGER_SPACE);
  assert.equal(validated.bundle.logical_digest, exported.bundle.logical_digest);
  await restoreValidatedLocalBackup(validated, {
    activities: [],
    agents: [],
    agentChanges: [],
    messages: {},
  });
  const restored = await loadLocalState<BrowserPersistedState>();
  assert.ok(restored);
  const restoredSource = reportSourceFromBrowserState({
    state: restored,
    outbox: await listOutbox(),
    spaceId: LARGE_LEDGER_SPACE.id,
    profileId: LARGE_LEDGER_PROFILE,
    authorizedAgents,
    synthetic: true,
  });
  const after = await deriveLocalLedgerReport({
    spaceId: LARGE_LEDGER_SPACE.id,
    synthetic: true,
    authorizedAgents,
    ...restoredSource,
    filters: largeLedgerFilters(),
    execution: { yieldEvery: 250 },
  });
  assert.equal(after.sourceLedgerDigest, before.sourceLedgerDigest);
  assert.equal(after.logicalDigest, before.logicalDigest);
});

afterEach(async () => {
  await deleteDatabase().catch(() => undefined);
});
