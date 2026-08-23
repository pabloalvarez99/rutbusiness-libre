import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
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

test("hiring and limiting an assistant stays readable and writes the existing control path", { timeout: 80_000 }, async (context) => {
  const appPort = 41_000 + (process.pid % 1_000);
  const chromePort = 55_000 + (process.pid % 1_000);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-studio-test-"));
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
  await Promise.all([client.send("Page.enable"), client.send("Runtime.enable")]);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
  await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitForBrowserValue(client, "document.querySelector('.conversation')?.inert === false");

  await client.evaluate("document.querySelector('.profile').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.agent-studio'))");
  const adjust = await client.evaluate(`(() => {
    const studio = document.querySelector('.agent-studio');
    const box = studio.getBoundingClientRect();
    return {
      title: document.querySelector('#studio-title').textContent,
      intro: document.querySelector('#studio-intro').textContent,
      capabilities: [...studio.querySelectorAll('.capability-list label')].map((label) => label.innerText.replace(/\\s+/g, ' ').trim()),
      maxClp: document.querySelector('label[for="studio-max-clp"]').innerText,
      maxCommands: document.querySelector('label[for="studio-max-commands"]').innerText,
      overflow: box.width > 375 + 1,
      tapOk: [...studio.querySelectorAll('input, button, .capability-list label')].every((el) => el.getBoundingClientRect().height >= 24),
    };
  })()`);
  assert.equal(adjust.title, "Mi ayudante");
  assert.match(adjust.intro, /Decide qué puede anotar y hasta cuánto/u);
  assert.equal(adjust.capabilities.length, 4);
  assert.match(adjust.capabilities[0], /^Ventas/u);
  assert.match(adjust.capabilities[1], /^Fiados/u);
  assert.match(adjust.capabilities[2], /^Abonos/u);
  assert.match(adjust.capabilities[3], /^Gastos/u);
  assert.match(adjust.maxClp, /Tope por movimiento/u);
  assert.match(adjust.maxCommands, /Cuántos movimientos puede hacer/u);
  assert.equal(adjust.overflow, false);
  assert.doesNotMatch(JSON.stringify(adjust), /record_sales|kernel|max_command_clp|asignaci/iu);

  await client.evaluate("document.querySelector('#studio-can-gastos').click(); true");
  await client.evaluate(`[...document.querySelectorAll('.studio-actions .primary-button')].find((button) => button.textContent.includes('Revisar')).click(); true`);
  await waitForBrowserValue(client, "Boolean(document.querySelector('.control-preview'))");
  const revoke = await client.evaluate(`(() => {
    const preview = document.querySelector('.control-preview');
    return { title: preview.querySelector('strong').textContent, text: preview.innerText, action: document.querySelector('.studio-actions .primary-button').textContent };
  })()`);
  assert.equal(revoke.title, "¿Le quitas eso?");
  assert.match(revoke.text, /Le quitas anotar gastos/u);
  assert.match(revoke.text, /Lo ya guardado se queda/u);
  assert.equal(revoke.action, "Sí, quitarle eso");
  assert.doesNotMatch(revoke.text, /kernel|grant|record_sales/iu);

  await client.evaluate("document.querySelector('.studio-actions .secondary-button').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.agent-studio') === null");

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate(`[...document.querySelectorAll('.side-item')].find((button) => button.textContent.includes('Contratar un ayudante')).click(); true`);
  await waitForBrowserValue(client, "document.querySelector('#studio-title')?.textContent === 'Contratar un ayudante'");
  const hire = await client.evaluate(`({
    intro: document.querySelector('#studio-intro').textContent,
    name: document.querySelector('#studio-name').value,
    checked: [...document.querySelectorAll('.capability-list input:checked')].length,
  })`);
  assert.equal(hire.intro, "Un ayudante anota movimientos en este espacio, solo lo que tú le permitas y hasta el tope que le pongas.");
  assert.equal(hire.name, "");
  assert.equal(hire.checked, 0);

  await client.evaluate(`(() => {
    const input = document.querySelector('#studio-name');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Caja de la feria');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#studio-can-ventas').click();
    return input.value;
  })()`);
  await client.evaluate(`[...document.querySelectorAll('.studio-actions .primary-button')].find((button) => button.textContent.includes('Revisar')).click(); true`);
  await waitForBrowserValue(client, "document.querySelector('.control-preview strong')?.textContent === '¿Lo contratas con estos límites?'");
  await client.evaluate("document.querySelector('.studio-actions .primary-button').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.agent-studio') === null");
  await waitForBrowserValue(client, "document.querySelector('#page-title')?.textContent === 'Caja de la feria'");

  const queued = await waitForBrowserValue(client, `new Promise((resolve, reject) => {
    const open = indexedDB.open('rutbusiness-local-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(['outbox'], 'readonly');
      const request = tx.objectStore('outbox').getAll();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const controls = request.result.filter((item) => item.kind === 'agent_control');
        resolve(controls.at(-1) ?? null);
      };
    };
  })`);
  assert.equal(queued.kind, "agent_control");
  assert.equal(queued.command.display_name, "Caja de la feria");
  assert.deepEqual(queued.command.capabilities, ["record_sales"]);
  assert.equal(queued.command.budget.max_command_clp, 100_000);
  assert.equal(queued.command.budget.max_commands, 20);
  assert.equal("granted" in queued.command, false);
  assert.equal("revoked" in queued.command, false);
});
