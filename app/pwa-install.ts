/**
 * Shop-facing install control for the PWA.
 *
 * The browser only offers `beforeinstallprompt` when it can actually install.
 * This module is the only owner of that surface: it hides Chromium's infobar,
 * shows a calm Spanish control, and stays out of the way once the app is
 * already installed, the person said "Ahora no", or an upgrade notice is up.
 *
 * It never writes the ledger, IndexedDB, or the Google account key. Dismiss is
 * session-only (`sessionStorage`), so a later visit can offer install again.
 */

export const PWA_INSTALL_DISMISS_KEY = "rutbusiness.pwa-install.dismissed.v1";

export const INSTALL_TITLE = "Tenerla a mano en este teléfono";
export const INSTALL_BODY =
  "Instálala para abrirla como una app, con o sin internet. Tus datos siguen solo en este dispositivo.";
export const INSTALL_ACTION = "Instalar";
export const INSTALL_DISMISS = "Ahora no";

export type PwaInstallSnapshot = {
  canInstall: boolean;
  dismissed: boolean;
  standalone: boolean;
};

export type PwaInstallVisibility = PwaInstallSnapshot & {
  upgradeOccupiesNotice: boolean;
};

export type PwaInstallController = {
  install(): Promise<void>;
  dismiss(): void;
  dispose(): void;
};

/** The subset of Chromium's `beforeinstallprompt` event this control uses. */
export type InstallPromptEvent = Event & {
  preventDefault(): void;
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

export type InstallStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

type SubscribeOptions = {
  onState(snapshot: PwaInstallSnapshot): void;
  storage?: InstallStorage | null;
  matchMedia?: (query: string) => { matches: boolean };
  navigatorStandalone?: boolean;
  target?: EventTarget | null;
};

export function readStandalone(input: {
  matchMedia?: (query: string) => { matches: boolean };
  navigatorStandalone?: boolean;
}): boolean {
  if (input.navigatorStandalone === true) return true;
  try {
    if (input.matchMedia?.("(display-mode: standalone)").matches) return true;
    if (input.matchMedia?.("(display-mode: minimal-ui)").matches) return true;
  } catch {
    return false;
  }
  return false;
}

export function readInstallDismissed(storage: InstallStorage | null | undefined): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(PWA_INSTALL_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

function writeInstallDismissed(storage: InstallStorage | null | undefined): void {
  if (!storage) return;
  try {
    storage.setItem(PWA_INSTALL_DISMISS_KEY, "1");
  } catch {
    // Session memory still hides the control; a blocked store must not crash.
  }
}

/**
 * Visibility is a pure function so tests can pin the rules without a browser:
 * offer install only when the engine can, the person has not dismissed it,
 * the app is not already running as an installed window, and an upgrade is
 * not already occupying the notice.
 */
export function shouldShowInstallPrompt(input: PwaInstallVisibility): boolean {
  return input.canInstall && !input.dismissed && !input.standalone && !input.upgradeOccupiesNotice;
}

function isInstallPromptEvent(event: Event): event is InstallPromptEvent {
  const candidate = event as Partial<InstallPromptEvent>;
  return typeof candidate.preventDefault === "function" && typeof candidate.prompt === "function";
}

/**
 * Listens for a real install opportunity, suppresses the engine infobar, and
 * never prompts until the person presses Instalar.
 */
export function subscribePwaInstall(options: SubscribeOptions): PwaInstallController {
  const storage = options.storage ?? null;
  const target = options.target ?? (typeof window === "undefined" ? null : window);
  let deferred: InstallPromptEvent | null = null;
  let dismissed = readInstallDismissed(storage);
  let standalone = readStandalone({
    matchMedia: options.matchMedia,
    navigatorStandalone: options.navigatorStandalone,
  });
  let disposed = false;

  const publish = () => {
    if (disposed) return;
    options.onState({
      canInstall: Boolean(deferred),
      dismissed,
      standalone,
    });
  };

  const onPrompt = (event: Event) => {
    if (!isInstallPromptEvent(event)) return;
    event.preventDefault();
    deferred = event;
    publish();
  };
  const onInstalled = () => {
    deferred = null;
    standalone = true;
    publish();
  };

  target?.addEventListener("beforeinstallprompt", onPrompt);
  target?.addEventListener("appinstalled", onInstalled);
  publish();

  return {
    async install() {
      if (!deferred) return;
      const event = deferred;
      deferred = null;
      try {
        await event.prompt();
        const choice = await event.userChoice;
        if (choice.outcome !== "accepted") {
          dismissed = true;
          writeInstallDismissed(storage);
        }
      } catch {
        dismissed = true;
        writeInstallDismissed(storage);
      }
      publish();
    },
    dismiss() {
      dismissed = true;
      writeInstallDismissed(storage);
      publish();
    },
    dispose() {
      disposed = true;
      target?.removeEventListener("beforeinstallprompt", onPrompt);
      target?.removeEventListener("appinstalled", onInstalled);
    },
  };
}
