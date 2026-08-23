import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  INSTALL_ACTION,
  INSTALL_BODY,
  INSTALL_DISMISS,
  INSTALL_TITLE,
  PWA_INSTALL_DISMISS_KEY,
  readInstallDismissed,
  readStandalone,
  shouldShowInstallPrompt,
  subscribePwaInstall,
} from "../app/pwa-install.ts";
import type { InstallStorage, PwaInstallSnapshot } from "../app/pwa-install.ts";
import {
  GOOGLE_OFFLINE_MESSAGE,
  GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE,
} from "../app/google-account.ts";
import {
  LOCAL_MODEL_ABSENT_MESSAGE,
  LOCAL_MODEL_DOWN_MESSAGE,
  LOCAL_MODEL_OFFLINE_MESSAGE,
  requestAgentSuggestion,
} from "../app/agent-suggest.ts";
import {
  describeSyncHttpFailure,
  describeSyncNetworkError,
  SYNC_HTTP_FAILURE,
  SYNC_NETWORK_FAILURE,
  SYNC_OFFLINE_NOTICE,
  SYNC_TIMEOUT_NOTICE,
} from "../app/sync-contract.ts";
import {
  PWA_UPGRADE_ATTENTION,
  PWA_UPGRADE_INTERRUPTED,
  PWA_UPGRADE_RELOAD_READY,
} from "../app/pwa-upgrade.ts";

const SHOP_LEAK = /Add to Home Screen|Install app\?|infobar|Chromium|PWA|service worker|NEXT_PUBLIC|Failed to fetch|TypeError|https?:\/\/|localhost|127\.0\.0\.1|\b\d{3}\b/iu;

function memoryStorage(seed: Record<string, string> = {}): InstallStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
}

class FakePrompt extends Event {
  prevented = false;
  promptCalls = 0;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
  constructor(outcome: "accepted" | "dismissed" = "accepted") {
    super("beforeinstallprompt", { cancelable: true });
    this.userChoice = Promise.resolve({ outcome });
  }
  preventDefault(): void {
    this.prevented = true;
    super.preventDefault();
  }
  async prompt(): Promise<void> {
    this.promptCalls += 1;
  }
}

test("the install control is Spanish, calm, and not a Chromium infobar clone", () => {
  for (const copy of [INSTALL_TITLE, INSTALL_BODY, INSTALL_ACTION, INSTALL_DISMISS]) {
    assert.doesNotMatch(copy, SHOP_LEAK, copy);
  }
  assert.match(INSTALL_TITLE, /teléfono/u);
  assert.match(INSTALL_BODY, /internet/u);
  assert.match(INSTALL_BODY, /este dispositivo/u);
  assert.equal(INSTALL_ACTION, "Instalar");
  assert.equal(INSTALL_DISMISS, "Ahora no");
});

test("install prompt visibility requires a real opportunity and stays out of the way otherwise", () => {
  const ready = { canInstall: true, dismissed: false, standalone: false, upgradeOccupiesNotice: false };
  assert.equal(shouldShowInstallPrompt(ready), true);
  assert.equal(shouldShowInstallPrompt({ ...ready, canInstall: false }), false, "no engine event, no control");
  assert.equal(shouldShowInstallPrompt({ ...ready, dismissed: true }), false, "Ahora no hides it for the session");
  assert.equal(shouldShowInstallPrompt({ ...ready, standalone: true }), false, "already installed");
  assert.equal(shouldShowInstallPrompt({ ...ready, upgradeOccupiesNotice: true }), false, "upgrade notice wins");
  assert.equal(shouldShowInstallPrompt({
    canInstall: true, dismissed: true, standalone: true, upgradeOccupiesNotice: true,
  }), false);
});

test("standalone display, including iOS, never offers install", () => {
  assert.equal(readStandalone({}), false);
  assert.equal(readStandalone({ navigatorStandalone: true }), true);
  assert.equal(readStandalone({ matchMedia: (query) => ({ matches: query.includes("standalone") }) }), true);
  assert.equal(readStandalone({ matchMedia: (query) => ({ matches: query.includes("minimal-ui") }) }), true);
  assert.equal(readStandalone({ matchMedia: () => ({ matches: false }) }), false);
});

test("beforeinstallprompt is captured, the engine infobar is suppressed, and dismiss persists in the session", async () => {
  const target = new EventTarget();
  const storage = memoryStorage();
  const states: PwaInstallSnapshot[] = [];
  const controller = subscribePwaInstall({
    onState: (state) => states.push(state),
    storage,
    target,
    matchMedia: () => ({ matches: false }),
  });
  assert.deepEqual(states.at(-1), { canInstall: false, dismissed: false, standalone: false });
  assert.equal(shouldShowInstallPrompt({ ...states.at(-1)!, upgradeOccupiesNotice: false }), false);

  const prompt = new FakePrompt("dismissed");
  target.dispatchEvent(prompt);
  assert.equal(prompt.prevented, true, "preventDefault hides Chromium's infobar");
  assert.equal(states.at(-1)?.canInstall, true);
  assert.equal(shouldShowInstallPrompt({ ...states.at(-1)!, upgradeOccupiesNotice: false }), true);

  controller.dismiss();
  assert.equal(states.at(-1)?.dismissed, true);
  assert.equal(storage.map.get(PWA_INSTALL_DISMISS_KEY), "1");
  assert.equal(shouldShowInstallPrompt({ ...states.at(-1)!, upgradeOccupiesNotice: false }), false);
  assert.equal(readInstallDismissed(storage), true);
  controller.dispose();
});

test("Instalar only prompts after a gesture, and a declined native sheet stays dismissed", async () => {
  const target = new EventTarget();
  const storage = memoryStorage();
  const states: PwaInstallSnapshot[] = [];
  const controller = subscribePwaInstall({
    onState: (state) => states.push(state),
    storage,
    target,
    matchMedia: () => ({ matches: false }),
  });
  const prompt = new FakePrompt("dismissed");
  target.dispatchEvent(prompt);
  assert.equal(prompt.promptCalls, 0);
  await controller.install();
  assert.equal(prompt.promptCalls, 1);
  assert.equal(states.at(-1)?.canInstall, false);
  assert.equal(states.at(-1)?.dismissed, true);
  assert.equal(storage.map.get(PWA_INSTALL_DISMISS_KEY), "1");
  controller.dispose();
});

test("an accepted install and appinstalled both hide the control", async () => {
  const target = new EventTarget();
  const states: PwaInstallSnapshot[] = [];
  const controller = subscribePwaInstall({
    onState: (state) => states.push(state),
    target,
    matchMedia: () => ({ matches: false }),
  });
  const prompt = new FakePrompt("accepted");
  target.dispatchEvent(prompt);
  await controller.install();
  assert.equal(states.at(-1)?.canInstall, false);
  assert.equal(states.at(-1)?.dismissed, false);

  const again = subscribePwaInstall({
    onState: (state) => states.push(state),
    target,
    matchMedia: () => ({ matches: false }),
  });
  const waiting = new FakePrompt("accepted");
  target.dispatchEvent(waiting);
  target.dispatchEvent(new Event("appinstalled"));
  assert.equal(states.at(-1)?.standalone, true);
  assert.equal(shouldShowInstallPrompt({ ...states.at(-1)!, upgradeOccupiesNotice: false }), false);
  again.dispose();
  controller.dispose();
});

test("a stored session dismiss is restored before any prompt", () => {
  const states: PwaInstallSnapshot[] = [];
  const controller = subscribePwaInstall({
    onState: (state) => states.push(state),
    storage: memoryStorage({ [PWA_INSTALL_DISMISS_KEY]: "1" }),
    target: new EventTarget(),
    matchMedia: () => ({ matches: false }),
  });
  assert.equal(states.at(-1)?.dismissed, true);
  controller.dispose();
});

test("Google, suggest, and sync say they need the network in Spanish, never as a failed fetch", async () => {
  for (const copy of [
    GOOGLE_OFFLINE_MESSAGE,
    LOCAL_MODEL_OFFLINE_MESSAGE,
    SYNC_OFFLINE_NOTICE,
    SYNC_NETWORK_FAILURE,
    describeSyncNetworkError(new TypeError("Failed to fetch")),
    describeSyncNetworkError(new Error("Load failed")),
    describeSyncHttpFailure({ error: "HTTP 502" }),
    describeSyncHttpFailure(null),
  ]) {
    assert.doesNotMatch(copy, SHOP_LEAK, copy);
    assert.match(copy, /internet|conexión|servidor|Google|modelo|cola/u);
  }
  assert.match(GOOGLE_OFFLINE_MESSAGE, /sin cuenta/u);
  assert.match(LOCAL_MODEL_OFFLINE_MESSAGE, /a mano/u);
  assert.match(SYNC_OFFLINE_NOTICE, /Sin internet/u);
  assert.match(SYNC_OFFLINE_NOTICE, /cola/u);
  assert.equal(describeSyncNetworkError(new TypeError("Failed to fetch")), SYNC_NETWORK_FAILURE);
  assert.equal(describeSyncNetworkError(new Error("HTTP 503")), SYNC_HTTP_FAILURE);
  assert.equal(describeSyncNetworkError(new Error("Tiempo de espera agotado al contactar el servidor")), SYNC_TIMEOUT_NOTICE);
  assert.equal(describeSyncHttpFailure({ error: "el comando no es válido en este espacio" }), "el comando no es válido en este espacio");
  assert.equal(describeSyncHttpFailure({ error: "HTTP 500" }), SYNC_HTTP_FAILURE);

  const offlineSuggest = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: "0195f000-0000-7000-8000-000000000001",
    assignmentId: "0195f000-0000-7000-8000-000000000101",
    userMessage: "vendi pan",
    online: false,
    fetchImpl: async () => { throw new Error("Failed to fetch"); },
  });
  assert.equal(offlineSuggest.ok, false);
  assert.equal((offlineSuggest as { error: string }).error, LOCAL_MODEL_OFFLINE_MESSAGE);

  const down = await requestAgentSuggestion({
    baseUrl: "http://127.0.0.1:8080",
    spaceId: "0195f000-0000-7000-8000-000000000001",
    assignmentId: "0195f000-0000-7000-8000-000000000101",
    userMessage: "vendi pan",
    online: true,
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
  });
  assert.equal(down.ok, false);
  assert.equal((down as { error: string }).error, LOCAL_MODEL_DOWN_MESSAGE);
  assert.notEqual(LOCAL_MODEL_OFFLINE_MESSAGE, LOCAL_MODEL_ABSENT_MESSAGE);
  assert.notEqual(GOOGLE_OFFLINE_MESSAGE, GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE);
});

test("upgrade copy is shop Spanish and still promises no surprise reload or data loss", async () => {
  for (const copy of [PWA_UPGRADE_ATTENTION, PWA_UPGRADE_RELOAD_READY, PWA_UPGRADE_INTERRUPTED]) {
    assert.doesNotMatch(copy, /service worker|skipWaiting|IndexedDB|schema/iu, copy);
  }
  assert.match(PWA_UPGRADE_ATTENTION, /no se borra nada/u);
  assert.match(PWA_UPGRADE_RELOAD_READY, /no se hará automáticamente/u);
  assert.match(PWA_UPGRADE_INTERRUPTED, /No se recargó ni se cambió ningún dato/u);
  const worker = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.equal((worker.match(/skipWaiting\(\)/gu) ?? []).length, 1);
  assert.match(worker, /Deliberately no skipWaiting/u);
});
