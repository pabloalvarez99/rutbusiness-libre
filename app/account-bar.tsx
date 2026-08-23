"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  clearGoogleAccount,
  GOOGLE_ACCOUNT_STORAGE_KEY,
  GOOGLE_CANCELLED_MESSAGE,
  GOOGLE_OFFLINE_MESSAGE,
  GOOGLE_SIGN_IN_LABEL,
  GOOGLE_SIGN_OUT_LABEL,
  googleAccountInitial,
  googleAccountLabel,
  parseStoredGoogleAccount,
  readGoogleClientId,
  requestGoogleAccount,
  writeGoogleAccount,
} from "./google-account";
import type { GoogleAccount } from "./google-account";

const clientIdStatus = readGoogleClientId(process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID);
/** Shown until someone signs in, because it explains why they cannot. */
const CONFIG_MESSAGE = clientIdStatus.ok ? "" : clientIdStatus.message;
const STORAGE_ERROR_MESSAGE =
  "Se inició sesión, pero el navegador no permitió guardarla. Al recargar tendrás que entrar otra vez.";
const SIGNED_OUT_MESSAGE = "Cerraste la sesión de Google en este dispositivo. Tus datos locales siguen aquí.";

/**
 * Two weights of notice, so a deployment without sign-in reads as a calm fact
 * and a failed attempt reads as something that went wrong. Everything a person
 * sees here is plain Spanish: no configuration names ever reach the screen.
 */
type Notice = { text: string; tone: "info" | "alert" };
const NO_NOTICE: Notice = { text: "", tone: "info" };
const CONFIG_NOTICE: Notice = { text: CONFIG_MESSAGE, tone: "info" };

/**
 * The signed-in profile lives in `localStorage`, outside React. Reading it
 * through a cached snapshot keeps the server render signed out, restores the
 * session on reload, and mirrors a sign-out made in another tab.
 */
const accountListeners = new Set<() => void>();
let cachedRaw: string | null = null;
let cachedAccount: GoogleAccount | null = null;
let cachePrimed = false;

function notifyAccountChange() {
  for (const listener of accountListeners) listener();
}

function accountSnapshot(): GoogleAccount | null {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(GOOGLE_ACCOUNT_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (!cachePrimed || raw !== cachedRaw) {
    cachedRaw = raw;
    cachedAccount = parseStoredGoogleAccount(raw);
    cachePrimed = true;
  }
  return cachedAccount;
}

function subscribeToAccount(listener: () => void): () => void {
  accountListeners.add(listener);
  window.addEventListener("storage", notifyAccountChange);
  return () => {
    accountListeners.delete(listener);
    if (accountListeners.size === 0) window.removeEventListener("storage", notifyAccountChange);
  };
}

/**
 * A workbench dialog owns the whole screen while it is open. This chrome lives
 * outside that subtree, so it takes itself out of the tab order rather than
 * letting focus escape the modal.
 */
function subscribeToDialogs(listener: () => void): () => void {
  const observer = new MutationObserver(listener);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-modal"] });
  return () => observer.disconnect();
}

function dialogSnapshot(): boolean {
  return Boolean(document.querySelector('[aria-modal="true"]'));
}

/** Google's four-colour mark, inlined so the strict CSP needs no image host. */
function GoogleMark() {
  return (
    <svg className="google-mark" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false">
      <path fill="#4285f4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
      <path fill="#34a853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
      <path fill="#fbbc05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33Z" />
      <path fill="#ea4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
    </svg>
  );
}

export function AccountBar() {
  const account = useSyncExternalStore(subscribeToAccount, accountSnapshot, () => null);
  const dialogOpen = useSyncExternalStore(subscribeToDialogs, dialogSnapshot, () => false);
  const [signingIn, setSigningIn] = useState(false);
  const [notice, setNotice] = useState<Notice>(NO_NOTICE);
  const signInRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLElement>(null);

  // The workbench sizes itself against the viewport, so it has to know how tall
  // this chrome actually is once a notice or a long name wraps into it.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const publishHeight = () => document.documentElement.style.setProperty("--account-bar", `${bar.offsetHeight}px`);
    publishHeight();
    const observer = new ResizeObserver(publishHeight);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--account-bar");
    };
  }, []);

  const signIn = useCallback(async () => {
    if (signingIn) return;
    if (!clientIdStatus.ok) {
      setNotice(CONFIG_NOTICE);
      return;
    }
    if (navigator.onLine === false) {
      setNotice({ text: GOOGLE_OFFLINE_MESSAGE, tone: "alert" });
      return;
    }
    setSigningIn(true);
    setNotice(NO_NOTICE);
    try {
      const next = await requestGoogleAccount({ clientId: clientIdStatus.clientId });
      const stored = writeGoogleAccount(window.localStorage, next);
      notifyAccountChange();
      if (!stored) {
        // Nothing was persisted, so nothing may claim a restored session.
        setNotice({ text: STORAGE_ERROR_MESSAGE, tone: "alert" });
      }
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : GOOGLE_CANCELLED_MESSAGE, tone: "alert" });
    } finally {
      setSigningIn(false);
    }
  }, [signingIn]);

  const signOut = useCallback(() => {
    clearGoogleAccount(window.localStorage);
    notifyAccountChange();
    setNotice({ text: SIGNED_OUT_MESSAGE, tone: "info" });
    window.requestAnimationFrame(() => signInRef.current?.focus());
  }, []);

  const shownNotice = notice.text ? notice : account ? NO_NOTICE : CONFIG_NOTICE;

  return (
    <header ref={barRef} className="account-bar" aria-label="Cuenta" inert={dialogOpen ? true : undefined}>
      <div className="account-bar-row">
        <p className="account-brand">
          <span className="account-brand-mark" aria-hidden="true">R</span>
          <span>RutBusiness <small>Libre</small></span>
        </p>
        {account ? (
          <div className="account-identity">
            <span className="account-avatar" aria-hidden="true">{googleAccountInitial(account)}</span>
            <span className="account-who">
              <strong>{googleAccountLabel(account)}</strong>
              <small>{account.email}</small>
            </span>
            <button className="account-signout" type="button" onClick={signOut}>{GOOGLE_SIGN_OUT_LABEL}</button>
          </div>
        ) : (
          <button
            ref={signInRef}
            className="google-signin"
            type="button"
            onClick={() => void signIn()}
            aria-busy={signingIn}
            aria-describedby={shownNotice.text ? "account-notice" : undefined}
          >
            <GoogleMark />
            <span>{signingIn ? "Conectando con Google…" : GOOGLE_SIGN_IN_LABEL}</span>
          </button>
        )}
      </div>
      <p className={`account-notice ${shownNotice.tone}`} id="account-notice" role="status" aria-live="polite">{shownNotice.text}</p>
    </header>
  );
}
