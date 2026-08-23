/**
 * Google sign-in for the PWA home chrome.
 *
 * Scope and limits, deliberately narrow:
 *
 * - This is a browser-only identity for the person using the device. The
 *   profile is read from Google with a public OAuth client id and kept in
 *   `localStorage`; nothing is verified by a RutBusiness server, because no
 *   RutBusiness account service exists yet.
 * - It therefore authorizes nothing: it does not unlock cloud sync, the Chile
 *   pilot, SII, remote accounts, or any capability in the ledger contract. The
 *   offline-first workbench keeps working signed out exactly as before.
 * - It never touches the reserved browser-local scopes (IndexedDB ledger,
 *   outbox, synthetic demo). Signing out clears only this key.
 * - Only a public client id ever reaches the browser. A client *secret* must
 *   never be shipped here, which is why the implicit token flow is used and no
 *   authorization code is exchanged.
 */

export const GOOGLE_ACCOUNT_PROTOCOL = "rutbusiness.google-account.v1";
export const GOOGLE_ACCOUNT_STORAGE_KEY = "rutbusiness.google-account.v1";
export const GOOGLE_IDENTITY_SCRIPT_URL = "https://accounts.google.com/gsi/client";
export const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
export const GOOGLE_ACCOUNT_SCOPES = "openid email profile";
export const GOOGLE_CLIENT_ID_ENV = "NEXT_PUBLIC_GOOGLE_CLIENT_ID";
const GOOGLE_CLIENT_ID_SUFFIX = ".apps.googleusercontent.com";

export type GoogleAccount = {
  protocolVersion: typeof GOOGLE_ACCOUNT_PROTOCOL;
  /** Google's stable subject id (`sub`). Not a RutBusiness identity. */
  subject: string;
  email: string;
  name: string | null;
  signedInAt: string;
};

export type GoogleClientIdStatus =
  | { ok: true; clientId: string }
  | { ok: false; reason: "missing" | "malformed"; message: string };

/** Minimal `localStorage` surface, so callers and tests can supply their own. */
export type GoogleAccountStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export const GOOGLE_SIGN_IN_LABEL = "Iniciar sesión con Google";
export const GOOGLE_SIGN_OUT_LABEL = "Cerrar sesión";

/**
 * Copy written for whoever is behind the counter, not for whoever deploys this.
 * Nombres de variables de entorno, rutas y detalles de configuración viven en
 * `docs/google-signin.md` y nunca se imprimen en la interfaz.
 */
export const GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE =
  "El inicio de sesión con Google todavía no está habilitado en esta versión. Puedes usar RutBusiness completo sin cuenta: tus datos quedan guardados en este dispositivo.";
export const GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE =
  "El inicio de sesión con Google no está disponible en esta versión. Puedes usar RutBusiness completo sin cuenta: tus datos quedan guardados en este dispositivo.";

/**
 * Resolve the public client id. A missing or implausible value is reported as
 * a state to render, never replaced by a guessed id.
 */
export function readGoogleClientId(raw: string | null | undefined): GoogleClientIdStatus {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, reason: "missing", message: GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE };
  if (!value.endsWith(GOOGLE_CLIENT_ID_SUFFIX) || value.length <= GOOGLE_CLIENT_ID_SUFFIX.length) {
    return { ok: false, reason: "malformed", message: GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE };
  }
  return { ok: true, clientId: value };
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Build a stored account from Google's OpenID `userinfo` payload. */
export function normalizeGoogleProfile(raw: unknown, signedInAt: string): GoogleAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const profile = raw as Record<string, unknown>;
  const subject = trimmedString(profile.sub);
  const email = trimmedString(profile.email);
  if (!subject || !email) return null;
  const name = trimmedString(profile.name) || trimmedString(profile.given_name);
  const moment = trimmedString(signedInAt);
  if (!moment || Number.isNaN(Date.parse(moment))) return null;
  return {
    protocolVersion: GOOGLE_ACCOUNT_PROTOCOL,
    subject,
    email,
    name: name || null,
    signedInAt: moment,
  };
}

/** Accept only a record this exact version wrote; anything else is discarded. */
export function parseStoredGoogleAccount(raw: string | null): GoogleAccount | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.protocolVersion !== GOOGLE_ACCOUNT_PROTOCOL) return null;
  const subject = trimmedString(record.subject);
  const email = trimmedString(record.email);
  const signedInAt = trimmedString(record.signedInAt);
  if (!subject || !email || !signedInAt || Number.isNaN(Date.parse(signedInAt))) return null;
  const name = trimmedString(record.name);
  return { protocolVersion: GOOGLE_ACCOUNT_PROTOCOL, subject, email, name: name || null, signedInAt };
}

export function readGoogleAccount(storage: GoogleAccountStorage | null | undefined): GoogleAccount | null {
  if (!storage) return null;
  try {
    return parseStoredGoogleAccount(storage.getItem(GOOGLE_ACCOUNT_STORAGE_KEY));
  } catch {
    // A blocked or full storage means "not signed in", never a crashed page.
    return null;
  }
}

export function writeGoogleAccount(storage: GoogleAccountStorage | null | undefined, account: GoogleAccount): boolean {
  if (!storage) return false;
  try {
    storage.setItem(GOOGLE_ACCOUNT_STORAGE_KEY, JSON.stringify(account));
    return true;
  } catch {
    return false;
  }
}

export function clearGoogleAccount(storage: GoogleAccountStorage | null | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(GOOGLE_ACCOUNT_STORAGE_KEY);
  } catch {
    // Nothing else to clean up: this key is the whole signed-in state.
  }
}

/** What the chrome shows as the person's name. */
export function googleAccountLabel(account: GoogleAccount): string {
  return account.name ?? account.email;
}

export function googleAccountInitial(account: GoogleAccount): string {
  const source = googleAccountLabel(account);
  return (source.trim().charAt(0) || "?").toUpperCase();
}

type GoogleTokenResponse = {
  access_token?: string;
  error?: string;
  error_description?: string;
};

type GoogleTokenClient = { requestAccessToken(): void };

type GoogleIdentityNamespace = {
  accounts: {
    oauth2: {
      initTokenClient(config: {
        client_id: string;
        scope: string;
        callback: (response: GoogleTokenResponse) => void;
        error_callback?: (error: { type?: string; message?: string }) => void;
      }): GoogleTokenClient;
    };
  };
};

declare global {
  interface Window {
    google?: GoogleIdentityNamespace;
  }
}

export const GOOGLE_OFFLINE_MESSAGE =
  "Sin internet no se puede iniciar sesión con Google. Puedes seguir trabajando sin cuenta y volver a intentarlo después.";
export const GOOGLE_SCRIPT_ERROR_MESSAGE =
  "No se pudo cargar Google. Revisa tu conexión o los bloqueadores del navegador y vuelve a intentar.";
export const GOOGLE_CANCELLED_MESSAGE = "No se completó el inicio de sesión con Google. No se guardó ninguna cuenta.";
export const GOOGLE_PROFILE_ERROR_MESSAGE = "Google no entregó un perfil utilizable. No se guardó ninguna cuenta.";

let identityScriptLoad: Promise<GoogleIdentityNamespace> | null = null;

/** Inject the Google Identity Services script once per document. */
export function loadGoogleIdentityServices(): Promise<GoogleIdentityNamespace> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error(GOOGLE_SCRIPT_ERROR_MESSAGE));
  }
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google);
  if (identityScriptLoad) return identityScriptLoad;

  identityScriptLoad = new Promise<GoogleIdentityNamespace>((resolve, reject) => {
    const fail = () => {
      identityScriptLoad = null;
      reject(new Error(GOOGLE_SCRIPT_ERROR_MESSAGE));
    };
    const settle = () => {
      const namespace = window.google;
      if (namespace?.accounts?.oauth2) resolve(namespace);
      else fail();
    };
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${GOOGLE_IDENTITY_SCRIPT_URL}"]`);
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", settle, { once: true });
    script.addEventListener("error", fail, { once: true });
    if (!existing) {
      script.src = GOOGLE_IDENTITY_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      document.head.append(script);
    }
  });
  return identityScriptLoad;
}

export type RequestGoogleAccountOptions = {
  clientId: string;
  now?: () => string;
  loadIdentity?: () => Promise<GoogleIdentityNamespace>;
  fetchProfile?: (accessToken: string) => Promise<unknown>;
};

async function fetchGoogleProfile(accessToken: string): Promise<unknown> {
  const response = await fetch(GOOGLE_USERINFO_URL, {
    headers: { authorization: `Bearer ${accessToken}` },
    credentials: "omit",
  });
  if (!response.ok) throw new Error(GOOGLE_PROFILE_ERROR_MESSAGE);
  return response.json();
}

/**
 * Run the implicit token flow from a user gesture and return the profile to
 * store. Rejects with a message already written for the person reading it.
 */
export async function requestGoogleAccount(options: RequestGoogleAccountOptions): Promise<GoogleAccount> {
  const loadIdentity = options.loadIdentity ?? loadGoogleIdentityServices;
  const fetchProfile = options.fetchProfile ?? fetchGoogleProfile;
  const now = options.now ?? (() => new Date().toISOString());

  try {
    const identity = await loadIdentity();
    const token = await new Promise<string>((resolve, reject) => {
      const client = identity.accounts.oauth2.initTokenClient({
        client_id: options.clientId,
        scope: GOOGLE_ACCOUNT_SCOPES,
        callback: (response) => {
          if (response.access_token) resolve(response.access_token);
          else reject(new Error(GOOGLE_CANCELLED_MESSAGE));
        },
        error_callback: () => reject(new Error(GOOGLE_CANCELLED_MESSAGE)),
      });
      client.requestAccessToken();
    });

    const account = normalizeGoogleProfile(await fetchProfile(token), now());
    if (!account) throw new Error(GOOGLE_PROFILE_ERROR_MESSAGE);
    return account;
  } catch (error) {
    if (error instanceof Error) {
      if (
        error.message === GOOGLE_CANCELLED_MESSAGE
        || error.message === GOOGLE_PROFILE_ERROR_MESSAGE
        || error.message === GOOGLE_OFFLINE_MESSAGE
        || error.message === GOOGLE_SCRIPT_ERROR_MESSAGE
      ) {
        throw error;
      }
      if (error.name === "TypeError" || /Failed to fetch|NetworkError|Load failed/i.test(error.message)) {
        throw new Error(GOOGLE_OFFLINE_MESSAGE);
      }
    }
    throw new Error(GOOGLE_SCRIPT_ERROR_MESSAGE);
  }
}
