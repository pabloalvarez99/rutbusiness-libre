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
      message: "Hay una actualización lista. Tus datos siguen solo en este dispositivo. Termina cualquier ficha o respaldo y elige cuándo prepararla.",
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
      message: "La actualización está preparada y los datos locales fueron verificados. Recarga cuando termines; no se hará automáticamente.",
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
        message: message.reason ?? "No se activó la actualización. Tus datos no cambiaron; vuelve a intentarlo.",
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
        message: "Otra pestaña está guardando una ficha o usando Respaldo local. Termina allí o ciérrala y vuelve a intentar.",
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
      options.onState({ phase: "blocked", message: "Otra pestaña todavía está escribiendo. Tus datos siguen intactos; ciérrala y reintenta.", action: "retry" });
      return;
    }
    const finishActivation = beginLocalOperation("activation");
    try {
      activationRequested = true;
      options.onState({ phase: "activating", message: "Verificando el almacenamiento local antes de activar…", action: null });
      registration.waiting.postMessage({ type: "RUTBUSINESS_ACTIVATE", localSchemaVersion: LOCAL_DATABASE_VERSION, token });
      activationTimer = setTimeout(() => {
        finishActivation();
        activationRequested = false;
        releaseQuiescence?.();
        releaseQuiescence = null;
        options.onState({
          phase: "blocked",
          message: "El service worker se interrumpió antes de confirmar. No se recargó ni se cambió ningún dato; vuelve a intentar.",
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
      options.onState({ phase: "blocked", message: "Termina la ficha o el respaldo antes de recargar. Nada se forzará.", action: "reload" });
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
