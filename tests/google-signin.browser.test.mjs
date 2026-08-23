import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const STORAGE_KEY = "rutbusiness.google-account.v1";
const ACCOUNT = {
  protocolVersion: STORAGE_KEY,
  subject: "118273645012345678901",
  email: "amalia@example.cl",
  name: "Amalia Bruma",
  signedInAt: "2026-03-04T12:30:00.000Z",
};

async function waitFor(url, timeout = 20_000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch (error) { lastError = error; }
    await delay(100);
  }
  throw lastError ?? new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  #id = 0;
  #pending = new Map();

  constructor(url) { this.socket = new WebSocket(url); }
  async connect() {
    if (this.socket.readyState !== WebSocket.OPEN) await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }
  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text ?? "Browser evaluation failed");
    return response.result.value;
  }
  close() { this.socket.close(); }
}

async function waitForBrowserValue(client, expression, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await client.evaluate(expression);
    if (value) return value;
    await delay(30);
  }
  throw new Error(`Timed out waiting for browser expression: ${expression}`);
}

/** Geometry of the control a person is supposed to spot without hunting. */
const SIGN_IN_BOX = `(() => {
  const button = document.querySelector('.google-signin');
  if (!button) return null;
  const box = button.getBoundingClientRect();
  const style = getComputedStyle(button);
  const centre = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return {
    text: button.textContent.trim(),
    top: box.top, left: box.left, width: box.width, height: box.height,
    insideViewport: box.top >= 0 && box.bottom <= window.innerHeight && box.left >= 0 && box.right <= window.innerWidth,
    visible: style.visibility === 'visible' && style.display !== 'none' && Number(style.opacity) > 0.5,
    onTop: Boolean(centre && button.contains(centre)),
    insideWorkbench: Boolean(button.closest('.shell, .sidebar, .agent-studio, .report-dialog, .backup-dialog')),
  };
})()`;

test("the home page opens on a visible Google sign-in button and swaps to the signed-in chrome", { timeout: 80_000 }, async (context) => {
  const appPort = 53_000 + (process.pid % 500);
  const chromePort = 54_000 + (process.pid % 500);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-signin-test-"));
  const app = spawn(join(process.cwd(), "node_modules/.bin/vinext"), ["start", "--port", String(appPort)], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
  });
  const chrome = spawn("/usr/bin/google-chrome-stable", [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    `--remote-debugging-port=${chromePort}`, `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const clients = [];
  context.after(async () => {
    for (const client of clients) client.close();
    const chromeExited = chrome.exitCode === null ? once(chrome, "exit") : Promise.resolve();
    const appExited = app.exitCode === null ? once(app, "exit") : Promise.resolve();
    chrome.kill("SIGTERM"); app.kill("SIGTERM");
    await Promise.all([chromeExited, appExited]);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await Promise.all([
    waitFor(`http://127.0.0.1:${appPort}/`),
    waitFor(`http://127.0.0.1:${chromePort}/json/version`),
  ]);

  const target = await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
  const client = new CdpClient(target.webSocketDebuggerUrl);
  clients.push(client);
  await client.connect();
  await Promise.all([client.send("Page.enable"), client.send("Runtime.enable"), client.send("Accessibility.enable")]);

  const load = async () => {
    await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
    await waitForBrowserValue(client, "Boolean(document.querySelector('.account-bar')) && Boolean(document.querySelector('.mobile-nav-trigger'))");
    // Hydration has to settle before the stored profile can replace the
    // signed-out server render, and before the chrome publishes its height.
    await waitForBrowserValue(client, "document.querySelector('.conversation').inert === false");
    await waitForBrowserValue(client, "document.documentElement.style.getPropertyValue('--account-bar') !== ''");
  };

  for (const [width, height, label] of [[1280, 900, "desktop"], [375, 760, "mobile"]]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    await load();

    const box = await client.evaluate(SIGN_IN_BOX);
    assert.ok(box, `${label}: the sign-in button must exist on first load`);
    assert.equal(box.text, "Iniciar sesión con Google", `${label}: Spanish label`);
    assert.equal(box.insideViewport, true, `${label}: visible without scrolling`);
    assert.equal(box.visible, true, `${label}: not hidden`);
    assert.equal(box.onTop, true, `${label}: nothing covers it`);
    assert.equal(box.insideWorkbench, false, `${label}: it is page chrome, not a workbench screen`);
    assert.ok(box.top < 120, `${label}: it sits in the top chrome, got top=${box.top}`);
    assert.ok(box.height >= 44 && box.width >= 44, `${label}: it stays a comfortable tap target`);
    // Nothing is hidden behind Agent Studio, the menu, or a later screen.
    assert.equal(await client.evaluate("document.querySelector('.sidebar').classList.contains('open')"), false);
    assert.equal(await client.evaluate("Boolean(document.querySelector('.agent-studio'))"), false);
    // Signed out: no identity and no sign-out control anywhere.
    assert.equal(await client.evaluate("Boolean(document.querySelector('.account-signout'))"), false, `${label}: signed out shows no sign-out`);
    assert.equal(await client.evaluate("Boolean(document.querySelector('.account-identity'))"), false, `${label}: signed out shows no profile`);
    // The workbench underneath is still the usable app.
    assert.equal(await client.evaluate("document.querySelector('.conversation').inert"), false, `${label}: workbench stays usable`);
    assert.equal(
      await client.evaluate("document.querySelector('.conversation').getBoundingClientRect().bottom <= window.innerHeight + 1"),
      true,
      `${label}: the chrome must not push the workbench off-screen`,
    );
    // Without a public client id the bar explains itself in shop Spanish. It is
    // a calm fact, not an alarm, and it never prints the deployment's config.
    const noticeText = await client.evaluate("document.querySelector('.account-notice').innerText.trim()");
    assert.match(noticeText, /El inicio de sesión con Google/u, `${label}: the notice speaks to the person`);
    assert.match(noticeText, /sin cuenta/u, `${label}: it says the app still works`);
    assert.equal(
      await client.evaluate("document.querySelector('.account-notice').classList.contains('info')"),
      true,
      `${label}: a deployment without sign-in is not an error state`,
    );
    assert.doesNotMatch(
      await client.evaluate("document.body.innerText"),
      /NEXT_PUBLIC|process\.env|GOOGLE_CLIENT_ID|\.tsx?\b|apps\.googleusercontent\.com/u,
      `${label}: no env var, code name or source path is visible anywhere on the first screen`,
    );
    // The notice belongs to the button and must not steal its place at the top.
    assert.equal(
      await client.evaluate("document.querySelector('.google-signin').getBoundingClientRect().top < document.querySelector('.account-notice').getBoundingClientRect().top"),
      true,
      `${label}: the button stays above its own explanation`,
    );
  }

  // A person who signed in before still sees themselves after a reload.
  await client.evaluate(`localStorage.setItem(${JSON.stringify(STORAGE_KEY)}, ${JSON.stringify(JSON.stringify(ACCOUNT))}); true`);
  await load();
  await waitForBrowserValue(client, "Boolean(document.querySelector('.account-identity'))");
  assert.equal(await client.evaluate("document.querySelector('.account-who strong').textContent"), ACCOUNT.name);
  assert.equal(await client.evaluate("document.querySelector('.account-who small').textContent"), ACCOUNT.email);
  assert.equal(await client.evaluate("document.querySelector('.account-signout').textContent"), "Cerrar sesión");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.google-signin'))"), false, "signed in hides the sign-in button");
  assert.equal(await client.evaluate("document.querySelector('.conversation').inert"), false, "the workbench stays usable signed in");
  // Signed in there is nothing left to explain, so the chrome is one clean row.
  assert.equal(await client.evaluate("document.querySelector('.account-notice').innerText.trim()"), "");
  assert.equal(
    await client.evaluate("getComputedStyle(document.querySelector('.account-notice')).display"),
    "none",
    "an empty notice must not leave a gap under the identity",
  );

  const tree = await client.send("Accessibility.getFullAXTree");
  assert.ok(
    tree.nodes.some((node) => !node.ignored && node.role?.value === "button" && node.name?.value === "Cerrar sesión"),
    "the sign-out control is exposed to assistive technology",
  );

  // Signing out clears the stored profile and returns focus to the sign-in button.
  await client.evaluate("document.querySelector('.account-signout').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.google-signin'))");
  assert.equal(await client.evaluate(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)})`), null);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.account-identity'))"), false);
  await waitForBrowserValue(client, "document.activeElement === document.querySelector('.google-signin')");
  assert.match(await client.evaluate("document.querySelector('.account-notice').textContent"), /Cerraste la sesión/u);

  // Sign-out survives the reload too.
  await load();
  assert.equal(await client.evaluate("Boolean(document.querySelector('.google-signin'))"), true);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.account-identity'))"), false);

  // A modal workbench dialog keeps focus: the chrome outside it goes inert.
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.report-path').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.report-dialog'))");
  await waitForBrowserValue(client, "document.querySelector('.account-bar').inert === true");
});
