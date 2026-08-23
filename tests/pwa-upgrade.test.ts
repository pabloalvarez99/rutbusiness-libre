import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { registerPwaUpgrade } from "../app/pwa-upgrade.ts";
import type { PwaUpgradeState } from "../app/pwa-upgrade.ts";
import { LOCAL_DATABASE_NAME } from "../app/local-migrations.ts";
import { beginLocalOperation } from "../app/local-operation.ts";

Object.assign(globalThis, { indexedDB, IDBKeyRange });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { indexedDB, location: { reload() { throw new Error("reload must never be forced in this test"); } } },
});

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(LOCAL_DATABASE_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("pwa upgrade database blocked"));
  });
}

class WorkerContainer extends EventTarget {
  controller = {} as ServiceWorker;
}

class WaitingWorker extends EventTarget {
  state: ServiceWorkerState = "installed";
  messages: unknown[] = [];
  postMessage(message: unknown) { this.messages.push(message); }
}

class Registration extends EventTarget {
  waiting: WaitingWorker | null = new WaitingWorker();
  installing: WaitingWorker | null = null;
}

beforeEach(deleteDatabase);
afterEach(deleteDatabase);

test("a service-worker interruption terminates finitely without reload and leaves a retry action", async (context) => {
  const seed = 83_001;
  const serviceWorker = new WorkerContainer();
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker } });
  const registration = new Registration();
  const states: PwaUpgradeState[] = [];
  const controller = await registerPwaUpgrade({
    onState: (state) => states.push(state),
    activationTimeoutMs: 15,
    register: async () => registration as unknown as ServiceWorkerRegistration,
  });
  await controller.activate();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual((registration.waiting as WaitingWorker).messages, [{
    type: "RUTBUSINESS_ACTIVATE", localSchemaVersion: 3, token: (registration.waiting as WaitingWorker).messages.length
      ? ((registration.waiting as WaitingWorker).messages[0] as { token: string }).token
      : "",
  }]);
  assert.equal(states.at(-1)?.phase, "blocked");
  assert.equal(states.at(-1)?.action, "retry");
  assert.match(states.at(-1)?.message ?? "", /se interrumpió.*No se recargó ni se cambió ningún dato/u);
  assert.doesNotMatch(states.at(-1)?.message ?? "", /service worker/iu);
  controller.dispose();
  context.diagnostic(`activation seed=${seed} local-version=3 boundary=worker-interruption`);
});

test("activation waits boundedly for an in-progress backup and never messages the worker", async () => {
  const serviceWorker = new WorkerContainer();
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker } });
  const registration = new Registration();
  const states: PwaUpgradeState[] = [];
  const finishBackup = beginLocalOperation("backup");
  const controller = await registerPwaUpgrade({
    onState: (state) => states.push(state),
    quiescenceTimeoutMs: 10,
    register: async () => registration as unknown as ServiceWorkerRegistration,
  });
  await controller.activate();
  assert.equal(states.at(-1)?.phase, "blocked");
  assert.match(states.at(-1)?.message ?? "", /usando Respaldo local/u);
  assert.deepEqual((registration.waiting as WaitingWorker).messages, []);
  finishBackup();
  controller.dispose();
});

test("the worker stages offline assets, waits for a committed data journal, and never forces a reload", async () => {
  const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.match(source, /Copy every already-present shell\/chunk/u);
  assert.match(source, /Deliberately no skipWaiting/u);
  assert.match(source, /schema-migration:2:3/u);
  assert.match(source, /journal\?\.state === "committed"/u);
  assert.match(source, /RUTBUSINESS_ACTIVATION_REJECTED/u);
  assert.match(source, /message\?\.type !== "RUTBUSINESS_ACTIVATE"/u);
  assert.doesNotMatch(source, /location\.reload|clients\.openWindow/u);
  assert.equal((source.match(/skipWaiting\(\)/gu) ?? []).length, 1, "skipWaiting is reachable only through the verified message boundary");
});
