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

test("switching spaces walks into another shop without mixing conversation, agents or ledger", { timeout: 80_000 }, async (context) => {
  const appPort = 42_000 + (process.pid % 1_000);
  const chromePort = 56_000 + (process.pid % 1_000);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-spaces-test-"));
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
  await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger'))");

  assert.match(await client.evaluate("document.querySelector('.message-body').textContent"), /Hola, María.*feria/u);
  assert.equal(await client.evaluate("document.querySelector('.mobile-space strong').textContent"), "Feria del sábado");
  assert.equal(await client.evaluate("document.querySelector('.empty-state h2')?.textContent"), "¿Qué quieres hacer?");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.empty-action'))"), false, "seeded feria is not the empty-shop hire screen");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.studio-empty'))"), false);
  assert.equal(await client.evaluate("Boolean(document.querySelector('.demo-bar'))"), false);

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");

  const layout = await client.evaluate(`(() => {
    const conversation = document.querySelector('.conversation').getBoundingClientRect();
    const thread = document.querySelector('.thread').getBoundingClientRect();
    const sidebar = document.querySelector('.sidebar').getBoundingClientRect();
    const header = document.querySelector('.mobile-header').getBoundingClientRect();
    const shops = [...document.querySelectorAll('.space-item')].map((item) => {
      const box = item.getBoundingClientRect();
      return {
        name: item.querySelector('span:last-child').childNodes[0].textContent.trim(),
        kind: item.querySelector('small').textContent,
        here: item.querySelector('.space-here')?.textContent ?? null,
        current: item.getAttribute('aria-current'),
        height: box.height,
        uuid: /[0-9a-f]{8}-[0-9a-f]{4}/iu.test(item.textContent),
      };
    });
    return {
      shops,
      conversationVisible: header.height > 0 && thread.top < sidebar.top,
      sheetFromBottom: sidebar.bottom >= innerHeight - 2 && sidebar.top > 200,
      create: document.querySelector('.space-create-entry')?.textContent.replace(/\\s+/g, ' ').trim() ?? null,
      developer: /space_id|UUID|0195f000|NEXT_PUBLIC/iu.test(document.querySelector('.space-list').innerText),
    };
  })()`);
  assert.deepEqual(layout.shops, [
    { name: "Feria del sábado", kind: "Negocio", here: "Estás aquí", current: "page", height: layout.shops[0].height, uuid: false },
    { name: "Taller de costuras", kind: "Proyecto", here: null, current: null, height: layout.shops[1].height, uuid: false },
  ]);
  assert.ok(layout.shops.every((shop) => shop.height >= 44));
  assert.equal(layout.conversationVisible, true, "the sheet must leave the conversation on screen");
  assert.equal(layout.sheetFromBottom, true, "the switcher sits in the thumb zone");
  assert.match(layout.create, /Abrir otro espacio/u);
  assert.equal(layout.developer, false);

  await client.evaluate(`[...document.querySelectorAll('.space-item')].find((item) => item.textContent.includes('Taller de costuras')).click(); true`);
  await waitForBrowserValue(client, "document.querySelector('.mobile-space strong')?.textContent === 'Taller de costuras'");
  await waitForBrowserValue(client, "document.querySelector('.conversation')?.inert === false");

  const taller = await client.evaluate(`({
    space: document.querySelector('.mobile-space strong').textContent,
    kind: document.querySelector('.mobile-space small').textContent,
    talk: [...document.querySelectorAll('.message-body')].map((item) => item.textContent),
    agents: [...document.querySelectorAll('.side-section')[1].querySelectorAll('.side-item:not(.quiet)')].map((item) => item.querySelector('span:last-child')?.childNodes[0]?.textContent?.trim()),
    ledger: Boolean(document.querySelector('.sync-record')),
    notice: document.querySelector('.status-copy').textContent,
  })`);
  assert.equal(taller.space, "Taller de costuras");
  assert.equal(taller.kind, "Ayudante del taller");
  assert.deepEqual(taller.talk, ["Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller."]);
  assert.equal(taller.talk.some((line) => /Hola, María|qué pasó en la feria/u.test(line)), false);
  assert.deepEqual(taller.agents, ["Ayudante del taller"]);
  assert.equal(taller.ledger, false);
  assert.match(taller.notice, /Entraste a “Taller de costuras”/u);
  assert.doesNotMatch(taller.notice, /space_id|UUID|0195f000/u);

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.space-create-entry').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('#space-name'))");
  const form = await client.evaluate(`({
    intro: document.querySelector('.space-create-intro').textContent,
    nameLabel: document.querySelector('label[for="space-name"]').childNodes[0].textContent.trim(),
    kinds: [...document.querySelectorAll('.space-kind label')].map((label) => label.innerText.replace(/\\s+/g, ' ').trim()),
    developer: /space_id|UUID|0195f000|NEXT_PUBLIC|kernel/iu.test(document.querySelector('.space-create').innerText),
  })`);
  assert.match(form.intro, /no se mezcla/u);
  assert.equal(form.nameLabel, "Cómo se llama");
  assert.match(form.kinds[0], /^Negocio/u);
  assert.match(form.kinds[1], /^Proyecto/u);
  assert.equal(form.developer, false);

  await client.evaluate(`(() => {
    const input = document.querySelector('#space-name');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    input._valueTracker?.setValue('');
    setter.call(input, 'Kiosco de la esquina');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  await waitForBrowserValue(client, "document.querySelector('#space-name')?.value === 'Kiosco de la esquina'");
  await client.evaluate("document.querySelector('.space-create-actions .primary-button').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.mobile-space strong')?.textContent === 'Kiosco de la esquina'");

  const kiosco = await client.evaluate(`({
    space: document.querySelector('.mobile-space strong').textContent,
    kind: document.querySelector('.mobile-space small').textContent,
    title: document.querySelector('.empty-state h2')?.textContent ?? '',
    talk: [...document.querySelectorAll('.message-body')].map((item) => item.textContent),
    empty: document.querySelector('.empty-state')?.textContent ?? '',
    hire: document.querySelector('.empty-action')?.textContent ?? '',
    demo: document.querySelector('.demo-entry')?.textContent ?? '',
    demoBar: Boolean(document.querySelector('.demo-bar')),
    composer: document.querySelector('#message')?.getAttribute('placeholder') ?? '',
    composerDisabled: document.querySelector('#message')?.disabled ?? null,
    agents: [...document.querySelectorAll('.side-section')[1]?.querySelectorAll('.side-item') ?? []].map((item) => item.textContent.replace(/\\s+/g, ' ').trim()),
    studioEmpty: document.querySelector('.studio-empty')?.textContent ?? '',
    notice: document.querySelector('.status-copy').textContent,
  })`);
  assert.equal(kiosco.space, "Kiosco de la esquina");
  assert.equal(kiosco.kind, "Negocio");
  assert.deepEqual(kiosco.talk, []);
  assert.equal(kiosco.title, "Este espacio está listo");
  assert.match(kiosco.empty, /Contrata un ayudante para empezar a anotar ventas y gastos/u);
  assert.doesNotMatch(kiosco.empty, /¿Qué quieres hacer\?|Este espacio está vacío|Hola, María/u);
  assert.equal(kiosco.hire, "Contratar un ayudante");
  assert.match(kiosco.demo, /Explorar con datos ficticios/u);
  assert.equal(kiosco.demoBar, false, "the fictitious demo stays opt-in");
  assert.match(kiosco.composer, /contrata un ayudante/iu);
  assert.equal(kiosco.composerDisabled, true);
  assert.equal(kiosco.talk.some((line) => /María|feria|taller/iu.test(line)), false);
  assert.equal(kiosco.agents.some((name) => /Mi ayudante|Cobranzas|Ayudante del taller/u.test(name)), false);
  assert.match(kiosco.studioEmpty, /Todavía no hay un ayudante/u);
  assert.match(kiosco.notice, /Entraste a “Kiosco de la esquina”/u);

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.report-path').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.report-dialog')?.getAttribute('aria-busy') === 'false'");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.report-empty'))");
  const emptyReport = await client.evaluate(`({
    sentence: document.querySelector('.report-empty')?.textContent ?? '',
    action: document.querySelector('.report-empty-action')?.textContent ?? '',
    totals: Boolean(document.querySelector('.report-totals')),
  })`);
  assert.equal(emptyReport.sentence, "Aún no hay movimientos anotados en este espacio.");
  assert.equal(emptyReport.action, "Volver a registrar movimientos");
  assert.equal(emptyReport.totals, false);
  await client.evaluate("document.querySelector('.report-empty-action').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.report-dialog') === null");

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.backup-path').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-dialog'))");
  const emptyBackup = await client.evaluate(`({
    restore: document.querySelector('#backup-restore-title')?.nextElementSibling?.textContent ?? '',
    file: Boolean(document.querySelector('#backup-file')),
    exportBtn: document.querySelector('.backup-export .primary-button')?.textContent ?? '',
  })`);
  assert.match(emptyBackup.restore, /elige el archivo/u);
  assert.match(emptyBackup.restore, /perfil vac[ií]o/u);
  assert.equal(emptyBackup.file, true);
  assert.match(emptyBackup.exportBtn, /Descargar copia/u);
  await client.evaluate("document.querySelector('[aria-label=\"Cerrar Respaldo local\"]').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.backup-dialog') === null");

  await client.evaluate("document.querySelector('.empty-action').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.agent-studio'))");
  const emptyStudio = await client.evaluate(`({
    title: document.querySelector('#studio-title')?.textContent ?? '',
    intro: document.querySelector('#studio-intro')?.textContent ?? '',
  })`);
  assert.equal(emptyStudio.title, "Contratar un ayudante");
  assert.match(emptyStudio.intro, /Un ayudante anota movimientos/u);
});
