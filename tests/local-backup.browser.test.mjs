import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(url, timeout = 20_000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch (error) {
      lastError = error;
    }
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

async function waitForDownload(directory, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const files = await readdir(directory).catch(() => []);
    const complete = files.find((file) => file.endsWith(".respaldo-local.json"));
    if (complete) return join(directory, complete);
    await delay(40);
  }
  throw new Error("Timed out waiting for local backup download");
}

async function pressEscape(client) {
  const params = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await client.send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

test("local backup dialog exports and guarded-restores offline with keyboard, announcements, and mobile reflow", { timeout: 70_000 }, async (context) => {
  const appPort = 47_000 + (process.pid % 700);
  const chromePort = 48_000 + (process.pid % 700);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-backup-test-"));
  const downloads = join(profile, "downloads");
  const app = spawn(join(process.cwd(), "node_modules/.bin/vinext"), ["start", "--port", String(appPort)], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
  });
  const chrome = spawn("/usr/bin/google-chrome-stable", [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    `--remote-debugging-port=${chromePort}`, `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let client;
  context.after(async () => {
    client?.close();
    const chromeExited = chrome.exitCode === null ? once(chrome, "exit") : Promise.resolve();
    const appExited = app.exitCode === null ? once(app, "exit") : Promise.resolve();
    chrome.kill("SIGTERM");
    app.kill("SIGTERM");
    await Promise.all([chromeExited, appExited]);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await Promise.all([
    waitFor(`http://127.0.0.1:${appPort}/`),
    waitFor(`http://127.0.0.1:${chromePort}/json/version`),
  ]);
  const target = await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
  client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  await Promise.all([
    client.send("Page.enable"), client.send("Runtime.enable"), client.send("DOM.enable"),
    client.send("Accessibility.enable"), client.send("Network.enable"),
    client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true }),
  ]);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 680, deviceScaleFactor: 1, mobile: true });
  await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger')) && Object.keys(document.querySelector('.mobile-nav-trigger')).some((key) => key.startsWith('__reactProps'))");
  await client.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  assert.match(await client.evaluate("document.querySelector('.backup-path').textContent"), /Respaldo local.*archivo de este espacio.*no de la nube/isu);
  await client.evaluate("document.querySelector('.backup-path').click(); true");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label') === 'Cerrar Respaldo local'");
  assert.equal(await client.evaluate("document.querySelector('.conversation').inert && document.querySelector('.sidebar').inert"), true);
  assert.match(await client.evaluate("document.querySelector('#backup-intro').textContent"), /archivo de este espacio.*nube/isu);
  assert.match(await client.evaluate("document.querySelector('#backup-private').textContent"), /información.*negocio.*No está cifrado/su);
  const tree = await client.send("Accessibility.getFullAXTree");
  assert.ok(tree.nodes.some((node) => !node.ignored && node.role?.value === "dialog" && node.name?.value === "Respaldo local"));

  await client.evaluate("[...document.querySelectorAll('.backup-step button')][0].click(); true");
  const downloaded = await waitForDownload(downloads);
  await waitForBrowserValue(client, "document.querySelector('.backup-dialog .sr-only[role=status]').textContent.includes('lista en este dispositivo')");

  const { writeFile } = await import("node:fs/promises");
  const corrupt = join(downloads, "roto.respaldo-local.json");
  await writeFile(corrupt, "{");
  const documentNode = await client.send("DOM.getDocument", { depth: -1 });
  const inputNode = await client.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "#backup-file" });
  await client.send("DOM.setFileInputFiles", { nodeId: inputNode.nodeId, files: [corrupt] });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-error'))");
  assert.match(await client.evaluate("document.querySelector('.backup-error').textContent"), /dañado o incompleto.*No se escribió nada/u);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.backup-preview'))"), false);

  await client.send("DOM.setFileInputFiles", { nodeId: inputNode.nodeId, files: [downloaded] });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-preview'))");
  assert.match(await client.evaluate("document.querySelector('.backup-preview').textContent"), /Feria del sábado.*completo y no fue alterado.*2 agentes/su);
  assert.doesNotMatch(await client.evaluate("document.querySelector('.backup-preview').textContent"), /rutbusiness\.pwa-local-backup|SHA-256/u);
  assert.equal(await client.evaluate("document.querySelector('.backup-actions .primary-button').disabled"), true);
  assert.match(await client.evaluate("document.querySelector('.backup-dialog .sr-only[role=status]').textContent"), /Archivo válido.*Revisa el resumen/su);

  for (const width of [320, 240]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height: 680, deviceScaleFactor: 1, mobile: true });
    const previewReflow = await client.evaluate(`(() => {
      const visible = (element) => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
      const controls = [...document.querySelectorAll('.backup-dialog button,.backup-dialog input')].filter(visible).map((element) => {
        const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height, clipped: rect.left < -1 || rect.right > innerWidth + 1 };
      });
      return { innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: controls.some((item) => item.clipped), small: controls.some((item) => item.width < 44 || item.height < 44) };
    })()`);
    assert.deepEqual(previewReflow, { innerWidth: width, scrollWidth: width, clipped: false, small: false });
  }

  await client.evaluate(`(() => {
    const checkbox = document.querySelector('.restore-confirm input'); checkbox.click(); return checkbox.checked;
  })()`);
  await waitForBrowserValue(client, "document.querySelector('.backup-actions .primary-button').disabled === false");
  assert.match(await client.evaluate("document.querySelector('.backup-actions .primary-button').textContent"), /perfil vacío/u);
  await client.evaluate("document.querySelector('.backup-actions .primary-button').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-success'))");
  assert.match(await client.evaluate("document.querySelector('.backup-success').textContent"), /no se pisó ningún historial/iu);
  assert.match(await client.evaluate("document.querySelector('.backup-dialog .sr-only[role=status]').textContent"), /Copia lista en este perfil.*no se usó internet/isu);

  await pressEscape(client);
  await waitForBrowserValue(client, "!document.querySelector('.backup-dialog')");
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.backup-path').click(); true");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label') === 'Cerrar Respaldo local'");
  const occupiedDocument = await client.send("DOM.getDocument", { depth: -1 });
  const occupiedInput = await client.send("DOM.querySelector", { nodeId: occupiedDocument.root.nodeId, selector: "#backup-file" });
  await client.send("DOM.setFileInputFiles", { nodeId: occupiedInput.nodeId, files: [downloaded] });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-blocked'))");
  assert.match(await client.evaluate("document.querySelector('.backup-blocked').textContent"), /ya tiene datos.*perfil vacío/u);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.backup-actions .primary-button'))"), false);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.restore-confirm'))"), false);

  for (const width of [320, 240, 160]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height: width === 160 ? 420 : 680, deviceScaleFactor: 1, mobile: true });
    const reflow = await client.evaluate(`(() => {
      const visible = (element) => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
      const controls = [...document.querySelectorAll('.backup-dialog button,.backup-dialog input')].filter(visible).map((element) => {
        const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height, clipped: rect.left < -1 || rect.right > innerWidth + 1 };
      });
      return { innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: controls.some((item) => item.clipped), small: controls.some((item) => item.width < 44 || item.height < 44) };
    })()`);
    assert.deepEqual(reflow, { innerWidth: width, scrollWidth: width, clipped: false, small: false });
  }

  await pressEscape(client);
  await waitForBrowserValue(client, "!document.querySelector('.backup-dialog')");
  await waitForBrowserValue(client, "document.activeElement.className === 'mobile-nav-trigger'");
  assert.equal(await client.evaluate("document.activeElement.className"), "mobile-nav-trigger");
});
