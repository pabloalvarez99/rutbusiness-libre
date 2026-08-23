import { ensureLocalStorageReady, LOCAL_DATABASE_VERSION } from "./local-migrations.ts";
import {
  beginLocalOperation,
  quiesceLocalOperations,
  waitForLocalOperationsToFinish,
} from "./local-operation.ts";

export type PwaUpgradePhase = "idle" | "attention" | "activating" | "reload-ready" | "blocked";
export type PwaUpgradeState = {
  phase: PwaUpgradePhase;
  message: string;
  action: "activate" | "reload" | "retry" | null;
};
export type PwaUpgradeController = {
  activate(): Promise<void>;
  reload(): Promise<void>;
  retry(): Promise<void>;
  dispose(): void;
};

type RegisterOptions = {
  onState(state: PwaUpgradeState): void;
  activationTimeoutMs?: number;
  quiescenceTimeoutMs?: number;
  register?: () => Promise<ServiceWorkerRegistration>;
};

const idle: PwaUpgradeState = { phase: "idle", message: "", action: null };

/** Shop-facing upgrade copy. The worker protocol stays in this file and in `public/sw.js`. */
export const PWA_UPGRADE_ATTENTION =
  "Hay una actualización lista. Tus datos siguen solo en este dispositivo y no se borra nada. Termina cualquier ficha o respaldo y elige cuándo prepararla.";
export const PWA_UPGRADE_ACTIVATING = "Comprobando que tus datos locales estén bien antes de cambiar de versión…";
export const PWA_UPGRADE_RELOAD_READY =
  "La actualización está preparada y los datos locales fueron verificados. Recarga cuando termines; no se hará automáticamente.";
export const PWA_UPGRADE_INTERRUPTED =
  "La actualización se interrumpió antes de confirmar. No se recargó ni se cambió ningún dato; vuelve a intentar.";
export const PWA_UPGRADE_BUSY_BACKUP =
  "Otra pestaña está guardando una ficha o usando Respaldo local. Termina allí o ciérrala y vuelve a intentar.";
export const PWA_UPGRADE_BUSY_WRITE =
  "Otra pestaña todavía está escribiendo. Tus datos siguen intactos; ciérrala y reintenta.";
export const PWA_UPGRADE_REJECTED =
  "No se activó la actualización. Tus datos no cambiaron; vuelve a intentarlo.";
export const PWA_UPGRADE_RELOAD_BUSY =
  "Termina la ficha o el respaldo antes de recargar. Nada se forzará.";

/**
 * Coordinates the worker only after the local migration owner has proved a
 * committed journal. Waiting workers never force activation or reload.
 */
export async function registerPwaUpgrade(options: RegisterOptions): Promise<PwaUpgradeController> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    options.onState(idle);
    return { activate: async () => undefined, reload: async () => undefined, retry: async () => undefined, dispose: () => undefined };
  }
  const register = options.register ?? (() => navigator.serviceWorker.register("/sw.js"));
  const registration = await register();
  const activationTimeoutMs = options.activationTimeoutMs ?? 5_000;
  const quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? 4_000;
  let disposed = false;
  let releaseQuiescence: (() => void) | null = null;
  let activationTimer: ReturnType<typeof setTimeout> | null = null;
  let activationRequested = false;

  const publishWaiting = () => {
    if (disposed || !registration.waiting || !navigator.serviceWorker.controller) return;
    options.onState({
      phase: "attention",
      message: PWA_UPGRADE_ATTENTION,
      action: "activate",
    });
  };
  const installed = () => {
    if (registration.installing?.state === "installed") publishWaiting();
  };
  const updateFound = () => registration.installing?.addEventListener("statechange", installed);
  registration.addEventListener("updatefound", updateFound);
  publishWaiting();

  const activated = () => {
    if (activationTimer) clearTimeout(activationTimer);
    activationTimer = null;
    options.onState({
      phase: "reload-ready",
      message: PWA_UPGRADE_RELOAD_READY,
      action: "reload",
    });
  };
  const workerMessage = (event: MessageEvent<unknown>) => {
    const message = event.data as { type?: string; reason?: string };
    if (message?.type === "RUTBUSINESS_ACTIVATED" && activationRequested) activated();
    if (message?.type === "RUTBUSINESS_ACTIVATION_REJECTED" && activationRequested) {
      activationRequested = false;
      if (activationTimer) clearTimeout(activationTimer);
      activationTimer = null;
      releaseQuiescence?.();
      releaseQuiescence = null;
      options.onState({
        phase: "blocked",
        message: message.reason ?? PWA_UPGRADE_REJECTED,
        action: "retry",
      });
    }
  };
  const controllerChanged = () => { if (activationRequested) activated(); };
  navigator.serviceWorker.addEventListener("message", workerMessage);
  navigator.serviceWorker.addEventListener("controllerchange", controllerChanged);

  const activate = async () => {
    if (!registration.waiting) {
      activated();
      return;
    }
    if (!await waitForLocalOperationsToFinish(quiescenceTimeoutMs)) {
      options.onState({
        phase: "blocked",
        message: PWA_UPGRADE_BUSY_BACKUP,
        action: "retry",
      });
      return;
    }
    const database = await ensureLocalStorageReady();
    database.close();
    const token = crypto.randomUUID();
    releaseQuiescence = quiesceLocalOperations(token);
    // Give sibling new-code tabs a bounded turn to publish an operation that
    // started immediately before receiving quiesce.
    await new Promise((resolve) => setTimeout(resolve, 75));
    if (!await waitForLocalOperationsToFinish(1_000)) {
      releaseQuiescence();
      releaseQuiescence = null;
      options.onState({ phase: "blocked", message: PWA_UPGRADE_BUSY_WRITE, action: "retry" });
      return;
    }
    const finishActivation = beginLocalOperation("activation");
    try {
      activationRequested = true;
      options.onState({ phase: "activating", message: PWA_UPGRADE_ACTIVATING, action: null });
      registration.waiting.postMessage({ type: "RUTBUSINESS_ACTIVATE", localSchemaVersion: LOCAL_DATABASE_VERSION, token });
      activationTimer = setTimeout(() => {
        finishActivation();
        activationRequested = false;
        releaseQuiescence?.();
        releaseQuiescence = null;
        options.onState({
          phase: "blocked",
          message: PWA_UPGRADE_INTERRUPTED,
          action: "retry",
        });
      }, activationTimeoutMs);
      const clearOnResult = (event: MessageEvent<unknown>) => {
        const message = event.data as { type?: string };
        if (message?.type !== "RUTBUSINESS_ACTIVATED" && message?.type !== "RUTBUSINESS_ACTIVATION_REJECTED") return;
        finishActivation();
        navigator.serviceWorker.removeEventListener("message", clearOnResult);
      };
      navigator.serviceWorker.addEventListener("message", clearOnResult);
    } catch (error) {
      finishActivation();
      releaseQuiescence?.();
      releaseQuiescence = null;
      throw error;
    }
  };

  const reload = async () => {
    if (!await waitForLocalOperationsToFinish(quiescenceTimeoutMs)) {
      options.onState({ phase: "blocked", message: PWA_UPGRADE_RELOAD_BUSY, action: "reload" });
      return;
    }
    const database = await ensureLocalStorageReady();
    database.close();
    window.location.reload();
  };

  const retry = async () => {
    releaseQuiescence?.();
    releaseQuiescence = null;
    if (registration.waiting) await activate();
    else if (navigator.serviceWorker.controller) activated();
    else options.onState(idle);
  };

  return {
    activate,
    reload,
    retry,
    dispose: () => {
      disposed = true;
      if (activationTimer) clearTimeout(activationTimer);
      releaseQuiescence?.();
      registration.removeEventListener("updatefound", updateFound);
      navigator.serviceWorker.removeEventListener("message", workerMessage);
      navigator.serviceWorker.removeEventListener("controllerchange", controllerChanged);
    },
  };
}
