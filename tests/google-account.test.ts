import assert from "node:assert/strict";
import test from "node:test";
import {
  clearGoogleAccount,
  GOOGLE_ACCOUNT_PROTOCOL,
  GOOGLE_ACCOUNT_SCOPES,
  GOOGLE_ACCOUNT_STORAGE_KEY,
  GOOGLE_CANCELLED_MESSAGE,
  GOOGLE_CLIENT_ID_ENV,
  GOOGLE_OFFLINE_MESSAGE,
  GOOGLE_PROFILE_ERROR_MESSAGE,
  GOOGLE_SIGN_IN_LABEL,
  GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE,
  GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE,
  GOOGLE_SIGN_OUT_LABEL,
  googleAccountInitial,
  googleAccountLabel,
  normalizeGoogleProfile,
  parseStoredGoogleAccount,
  readGoogleAccount,
  readGoogleClientId,
  requestGoogleAccount,
  writeGoogleAccount,
} from "../app/google-account.ts";
import type { GoogleAccountStorage } from "../app/google-account.ts";

const CLIENT_ID = "1084417291837-b3n0examplea1b2c3d4e5f6g7h8.apps.googleusercontent.com";
const SIGNED_IN_AT = "2026-03-04T12:30:00.000Z";

function memoryStorage(seed: Record<string, string> = {}): GoogleAccountStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function hostileStorage(): GoogleAccountStorage {
  return {
    getItem() { throw new DOMException("blocked", "SecurityError"); },
    setItem() { throw new DOMException("quota", "QuotaExceededError"); },
    removeItem() { throw new DOMException("blocked", "SecurityError"); },
  };
}

test("the sign-in labels stay in Spanish", () => {
  assert.equal(GOOGLE_SIGN_IN_LABEL, "Iniciar sesión con Google");
  assert.equal(GOOGLE_SIGN_OUT_LABEL, "Cerrar sesión");
  assert.equal(GOOGLE_ACCOUNT_SCOPES, "openid email profile");
});

test("a missing or implausible client id is reported, never invented", () => {
  for (const raw of [undefined, null, "", "   "]) {
    const status = readGoogleClientId(raw);
    assert.equal(status.ok, false);
    assert.equal(status.ok === false && status.reason, "missing");
    assert.equal(status.ok === false && status.message, GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE);
  }
  for (const raw of ["pon-tu-client-id-aqui", "1084417291837", ".apps.googleusercontent.com"]) {
    const status = readGoogleClientId(raw);
    assert.equal(status.ok, false);
    assert.equal(status.ok === false && status.reason, "malformed");
    assert.equal(status.ok === false && status.message, GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE);
  }
  assert.deepEqual(readGoogleClientId(`  ${CLIENT_ID}  `), { ok: true, clientId: CLIENT_ID });
});

test("what a person reads about sign-in never names the deployment's configuration", () => {
  // The env var still has a name in code and in docs/google-signin.md; it just
  // has no business on a shop owner's screen.
  assert.equal(GOOGLE_CLIENT_ID_ENV, "NEXT_PUBLIC_GOOGLE_CLIENT_ID");
  const internals = /NEXT_PUBLIC|_ENV\b|process\.env|\.env|apps\.googleusercontent\.com|client[ _-]?id|variable de entorno|[/\\][a-z0-9.-]+\.(ts|tsx|js|json|md)/iu;
  for (const message of [GOOGLE_SIGN_IN_UNAVAILABLE_MESSAGE, GOOGLE_SIGN_IN_MISCONFIGURED_MESSAGE]) {
    assert.doesNotMatch(message, internals, `no internals in: ${message}`);
    // It still has to say the two things that matter: sign-in is off here, the app is not.
    assert.match(message, /Google/u);
    assert.match(message, /sin cuenta/iu);
  }
});

test("only a usable Google profile becomes an account", () => {
  const account = normalizeGoogleProfile(
    { sub: " 118273645012345678901 ", email: " amalia@example.cl ", name: " Amalia Bruma ", picture: "https://example/x.png" },
    SIGNED_IN_AT,
  );
  assert.deepEqual(account, {
    protocolVersion: GOOGLE_ACCOUNT_PROTOCOL,
    subject: "118273645012345678901",
    email: "amalia@example.cl",
    name: "Amalia Bruma",
    signedInAt: SIGNED_IN_AT,
  });
  // Nothing beyond identity is retained: no token, no photo, no scopes.
  assert.deepEqual(Object.keys(account ?? {}).sort(), ["email", "name", "protocolVersion", "signedInAt", "subject"]);

  assert.equal(normalizeGoogleProfile({ sub: "1" }, SIGNED_IN_AT), null);
  assert.equal(normalizeGoogleProfile({ email: "a@b.cl" }, SIGNED_IN_AT), null);
  assert.equal(normalizeGoogleProfile(null, SIGNED_IN_AT), null);
  assert.equal(normalizeGoogleProfile("amalia", SIGNED_IN_AT), null);
  assert.equal(normalizeGoogleProfile({ sub: "1", email: "a@b.cl" }, "ayer"), null);
  assert.equal(normalizeGoogleProfile({ sub: "1", email: "a@b.cl", given_name: "Ana" }, SIGNED_IN_AT)?.name, "Ana");
  assert.equal(normalizeGoogleProfile({ sub: "1", email: "a@b.cl" }, SIGNED_IN_AT)?.name, null);
});

test("stored records survive a reload and foreign or corrupt records never sign anyone in", () => {
  const account = normalizeGoogleProfile({ sub: "42", email: "amalia@example.cl", name: "Amalia" }, SIGNED_IN_AT);
  assert.ok(account);
  const storage = memoryStorage();
  assert.equal(writeGoogleAccount(storage, account), true);
  assert.equal(storage.map.size, 1, "sign-in writes exactly one key and touches no ledger scope");
  assert.deepEqual(readGoogleAccount(storage), account, "a reload still shows the same person");

  for (const raw of [
    "not json",
    "null",
    '"amalia"',
    JSON.stringify({ ...account, protocolVersion: "rutbusiness.google-account.v9" }),
    JSON.stringify({ ...account, subject: "" }),
    JSON.stringify({ ...account, email: "  " }),
    JSON.stringify({ ...account, signedInAt: "cuando sea" }),
  ]) {
    assert.equal(parseStoredGoogleAccount(raw), null, raw);
  }
  assert.equal(parseStoredGoogleAccount(null), null);

  clearGoogleAccount(storage);
  assert.equal(readGoogleAccount(storage), null);
  assert.equal(storage.map.size, 0);
});

test("blocked or full storage degrades to signed out instead of throwing", () => {
  const storage = hostileStorage();
  const account = normalizeGoogleProfile({ sub: "42", email: "a@b.cl" }, SIGNED_IN_AT);
  assert.ok(account);
  assert.equal(readGoogleAccount(storage), null);
  assert.equal(writeGoogleAccount(storage, account), false);
  assert.doesNotThrow(() => clearGoogleAccount(storage));
  assert.equal(readGoogleAccount(null), null);
  assert.equal(writeGoogleAccount(undefined, account), false);
});

test("the chrome labels a person by name, then email", () => {
  const named = parseStoredGoogleAccount(JSON.stringify({
    protocolVersion: GOOGLE_ACCOUNT_PROTOCOL, subject: "1", email: "amalia@example.cl", name: "amalia bruma", signedInAt: SIGNED_IN_AT,
  }));
  const anonymous = parseStoredGoogleAccount(JSON.stringify({
    protocolVersion: GOOGLE_ACCOUNT_PROTOCOL, subject: "1", email: "amalia@example.cl", name: null, signedInAt: SIGNED_IN_AT,
  }));
  assert.ok(named && anonymous);
  assert.equal(googleAccountLabel(named), "amalia bruma");
  assert.equal(googleAccountInitial(named), "A");
  assert.equal(googleAccountLabel(anonymous), "amalia@example.cl");
  assert.equal(googleAccountInitial(anonymous), "A");
});

test("the token flow asks Google with the public client id and returns only the profile", async () => {
  const seen: { clientId?: string; scope?: string; token?: string } = {};
  const account = await requestGoogleAccount({
    clientId: CLIENT_ID,
    now: () => SIGNED_IN_AT,
    loadIdentity: async () => ({
      accounts: {
        oauth2: {
          initTokenClient(config) {
            seen.clientId = config.client_id;
            seen.scope = config.scope;
            return { requestAccessToken: () => config.callback({ access_token: "ya29.token" }) };
          },
        },
      },
    }),
    fetchProfile: async (token) => {
      seen.token = token;
      return { sub: "42", email: "amalia@example.cl", name: "Amalia" };
    },
  });

  assert.equal(seen.clientId, CLIENT_ID);
  assert.equal(seen.scope, GOOGLE_ACCOUNT_SCOPES);
  assert.equal(seen.token, "ya29.token");
  assert.equal(account.email, "amalia@example.cl");
  assert.equal(account.signedInAt, SIGNED_IN_AT);
  assert.equal(GOOGLE_ACCOUNT_STORAGE_KEY, GOOGLE_ACCOUNT_PROTOCOL);
});

test("a failed fetch while signing in is Spanish, never Failed to fetch", async () => {
  const identity = async () => ({
    accounts: {
      oauth2: {
        initTokenClient(config: { callback: (response: { access_token?: string }) => void }) {
          return { requestAccessToken: () => config.callback({ access_token: "ya29.token" }) };
        },
      },
    },
  });
  await assert.rejects(
    requestGoogleAccount({
      clientId: CLIENT_ID,
      loadIdentity: identity,
      fetchProfile: async () => { throw new TypeError("Failed to fetch"); },
    }),
    new RegExp(GOOGLE_OFFLINE_MESSAGE),
  );
  assert.doesNotMatch(GOOGLE_OFFLINE_MESSAGE, /Failed to fetch|TypeError|http|NEXT_PUBLIC/iu);
  assert.match(GOOGLE_OFFLINE_MESSAGE, /sin cuenta/u);
});

test("a cancelled popup or an unusable profile signs nobody in", async () => {
  const identity = (behaviour: "deny" | "error" | "ok") => async () => ({
    accounts: {
      oauth2: {
        initTokenClient(config: Parameters<Awaited<ReturnType<ReturnType<typeof identity>>>["accounts"]["oauth2"]["initTokenClient"]>[0]) {
          return {
            requestAccessToken: () => {
              if (behaviour === "deny") config.callback({ error: "access_denied" });
              else if (behaviour === "error") config.error_callback?.({ type: "popup_closed" });
              else config.callback({ access_token: "ya29.token" });
            },
          };
        },
      },
    },
  });

  await assert.rejects(
    requestGoogleAccount({ clientId: CLIENT_ID, loadIdentity: identity("deny"), fetchProfile: async () => ({}) }),
    new RegExp(GOOGLE_CANCELLED_MESSAGE),
  );
  await assert.rejects(
    requestGoogleAccount({ clientId: CLIENT_ID, loadIdentity: identity("error"), fetchProfile: async () => ({}) }),
    new RegExp(GOOGLE_CANCELLED_MESSAGE),
  );
  await assert.rejects(
    requestGoogleAccount({ clientId: CLIENT_ID, loadIdentity: identity("ok"), fetchProfile: async () => ({ sub: "42" }) }),
    new RegExp(GOOGLE_PROFILE_ERROR_MESSAGE),
  );
});

test("the browser bundle carries no secret and no other storage scope", async () => {
  const read = async (name: string) =>
    (await import("node:fs/promises")).readFile(new URL(`../app/${name}`, import.meta.url), "utf8");
  const source = await read("google-account.ts");
  const bar = await read("account-bar.tsx");

  for (const file of [source, bar]) {
    assert.doesNotMatch(file, /client_secret|clientSecret/, "a client secret must never ship in the browser bundle");
    assert.doesNotMatch(file, /initCodeClient/, "the code flow would require a secret exchange");
  }
  // Sign-in owns exactly one browser-local key and never reaches the ledger,
  // outbox, or synthetic-demo scopes.
  assert.deepEqual(
    [...source.matchAll(/\.(?:getItem|setItem|removeItem)\(\s*([A-Za-z_."'-]+)/gu)].map((match) => match[1]),
    ["GOOGLE_ACCOUNT_STORAGE_KEY", "GOOGLE_ACCOUNT_STORAGE_KEY", "GOOGLE_ACCOUNT_STORAGE_KEY"],
  );
  assert.deepEqual(
    [...bar.matchAll(/\.(?:getItem|setItem|removeItem)\(\s*([A-Za-z_."'-]+)/gu)].map((match) => match[1]),
    ["GOOGLE_ACCOUNT_STORAGE_KEY"],
  );
  assert.equal(/indexedDB|rutbusiness-local-v1|synthetic/iu.test(bar), false);
});
