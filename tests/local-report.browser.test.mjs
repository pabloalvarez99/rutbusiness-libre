import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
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

async function createQueuedSale(client, description, amount) {
  await client.evaluate("document.querySelector('.quick-actions button').click(); true");
  await waitForBrowserValue(client, "document.activeElement.id === 'proposal-title'");
  await client.evaluate("document.querySelector('#proposal-description').focus(); true");
  await client.send("Input.insertText", { text: description });
  await client.evaluate("document.querySelector('#proposal-amount').focus(); true");
  await client.send("Input.insertText", { text: amount });
  await client.evaluate(`(() => {
    const select = document.querySelector('#proposal-paymentMethod');
    select.value = 'efectivo';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await waitForBrowserValue(client, `document.querySelector('.review-total')?.textContent.includes('${Number(amount).toLocaleString("es-CL")}')`);
  await client.evaluate("document.querySelector('.proposal button[type=submit]').click(); true");
  await waitForBrowserValue(client, `document.querySelector('.sync-record')?.textContent.includes(${JSON.stringify(description)})`);
}

async function waitForReportDownloads(directory, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const files = await readdir(directory).catch(() => []);
    const csv = files.find((file) => file.endsWith(".csv"));
    const manifest = files.find((file) => file.endsWith(".manifest.json"));
    if (csv && manifest) return { csv: join(directory, csv), manifest: join(directory, manifest) };
    await delay(40);
  }
  throw new Error("Timed out waiting for report CSV and manifest");
}

async function openReport(client) {
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.report-path').click(); true");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label') === 'Cerrar Informe local'");
  await waitForBrowserValue(client, "document.querySelector('.report-dialog').getAttribute('aria-busy') === 'false'");
}

test("Informe local works offline, updates across tabs, reflows, announces, and drills into immutable history", { timeout: 80_000 }, async (context) => {
  const appPort = 51_000 + (process.pid % 500);
  const chromePort = 52_000 + (process.pid % 500);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-report-test-"));
  const downloads = join(profile, "downloads");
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
  const newClient = async () => {
    const target = await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
    const client = new CdpClient(target.webSocketDebuggerUrl);
    clients.push(client);
    await client.connect();
    await Promise.all([client.send("Page.enable"), client.send("Runtime.enable"), client.send("Accessibility.enable"), client.send("Network.enable")]);
    await client.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
    await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
    await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger')) && document.querySelector('.conversation').inert === false");
    return client;
  };

  const first = await newClient();
  await first.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await createQueuedSale(first, "Venta offline uno", "4500");
  await openReport(first);

  assert.equal(await first.evaluate("document.querySelector('.conversation').inert && document.querySelector('.sidebar').inert"), true);
  assert.match(await first.evaluate("document.querySelector('#report-boundary').textContent"), /informe local.*datos registrados localmente.*No es un estado contable.*registro SII.*informe auditado.*analítica cloud.*archivo legal/su);
  assert.match(await first.evaluate("document.querySelector('#report-clock').textContent"), /inclusivas.*reloj.*zona horaria.*contrato browser v1/su);
  assert.match(await first.evaluate("document.querySelector('.report-provenance').textContent"), /No hay eventos aceptados.*No se presentan totales en cero/su);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.report-totals'))"), false);
  assert.match(await first.evaluate("document.querySelector('.report-pending').textContent"), /fuera de los totales.*Orden local 1.*Venta.*4\.500/su);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.report-actions .primary-button'))"), false, "pending commands cannot be exported as accepted ledger");
  assert.match(await first.evaluate("document.querySelector('.report-dialog .sr-only[role=status]').textContent"), /No hay eventos aceptados.*pendientes/su);
  const tree = await first.send("Accessibility.getFullAXTree");
  assert.ok(tree.nodes.some((node) => !node.ignored && node.role?.value === "dialog" && node.name?.value === "Informe local"));

  const second = await newClient();
  await second.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await createQueuedSale(second, "Venta offline pestaña dos", "1200");
  await waitForBrowserValue(first, "document.querySelectorAll('.report-pending li').length === 2");
  assert.deepEqual(await first.evaluate("[...document.querySelectorAll('.report-pending li strong')].map((node) => node.textContent.match(/Orden local (\\d+)/)[1])"), ["1", "2"]);

  // Simulate the local ACK commit atomically, then exercise the same
  // BroadcastChannel refresh used by another real tab.
  await second.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open('rutbusiness-local-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(['state', 'outbox'], 'readwrite');
      const stateStore = transaction.objectStore('state');
      const request = stateStore.get('current');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const stored = request.result;
        const activity = stored.value.activities.find((item) => item.description === 'Venta offline uno');
        const event = {
          id: '0195f000-0000-7000-8000-000000005501', sequence: 1,
          space_id: activity.spaceId, agent_assignment_id: activity.agentAssignmentId,
          kind: activity.kind, amount: activity.amountClp, description: activity.description,
          person: null, payment_method: activity.paymentMethod, command_key: activity.receipt,
        };
        const receipt = {
          id: '0195f000-0000-7000-8000-000000005601', command_key: activity.receipt,
          space_id: activity.spaceId, agent_assignment_id: activity.agentAssignmentId,
          ledger_event_id: event.id, kind: activity.kind, amount: activity.amountClp,
          payment_method: activity.paymentMethod,
        };
        Object.assign(activity, {
          syncStatus: 'confirmed', remoteEventId: event.id, remoteReceiptId: receipt.id,
          remoteSequence: event.sequence, remoteEvent: event, remoteReceipt: receipt,
        });
        stateStore.put({ ...stored, value: stored.value, updatedAt: new Date().toISOString() });
        transaction.objectStore('outbox').delete(activity.receipt);
      };
      transaction.oncomplete = () => {
        database.close();
        const channel = new BroadcastChannel('rutbusiness.local-change.v1');
        channel.postMessage({ type: 'state' }); channel.close(); resolve(true);
      };
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    };
  })`);
  await waitForBrowserValue(first, "Boolean(document.querySelector('.report-totals')) && document.querySelectorAll('.report-pending li').length === 1");
  assert.match(await first.evaluate("document.querySelector('.report-totals').textContent"), /Ingresos = ventas \+ abonos.*\$4\.500.*Salidas = gastos.*\$0.*Movimiento neto.*\$4\.500/su);
  assert.match(await first.evaluate("document.querySelector('.report-provenance').textContent"), /Secuencia visible 1–1.*1 evento aceptado.*sha256:/su);
  assert.deepEqual(await first.evaluate("[...document.querySelectorAll('.report-pending li strong')].map((node) => node.textContent.match(/Orden local (\\d+)/)[1])"), ["2"]);

  await first.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true });
  await first.evaluate("document.querySelector('.report-actions .primary-button').click(); true");
  const downloaded = await waitForReportDownloads(downloads);
  const [csv, manifestText] = await Promise.all([readFile(downloaded.csv, "utf8"), readFile(downloaded.manifest, "utf8")]);
  const manifest = JSON.parse(manifestText);
  assert.match(csv, /^report_version,synthetic_data,space_id,sequence,/u);
  assert.match(csv, /rutbusiness\.local-ledger-report\.v1,false,.*?,1,0195f000-0000-7000-8000-000000005501,/u);
  assert.equal(csv.includes("Venta offline pestaña dos"), false, "pending rows stay out of accepted CSV");
  assert.equal(manifest.synthetic_data, false);
  assert.match(manifest.manifest_digest, /^sha256:[0-9a-f]{64}$/u);
  const controls = await first.evaluate(`(() => [...document.querySelectorAll('.report-dialog button,.report-dialog input,.report-dialog select')].filter((element) => {
    const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  }).map((element) => { const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height }; }))()`);
  assert.ok(controls.every((control) => control.width >= 44 && control.height >= 44));

  await first.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-reduced-motion", value: "reduce" },
  ] });
  assert.ok(Number.parseFloat(await first.evaluate("getComputedStyle(document.querySelector('.sidebar')).transitionDuration")) <= 0.00001);

  for (const width of [320, 200, 160]) {
    await first.send("Emulation.setDeviceMetricsOverride", { width, height: width === 160 ? 420 : 680, deviceScaleFactor: 1, mobile: true });
    const reflow = await first.evaluate(`(() => {
      const controls = [...document.querySelectorAll('.report-dialog button,.report-dialog input,.report-dialog select')].filter((element) => {
        const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      }).map((element) => { const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height, clipped: rect.left < -1 || rect.right > innerWidth + 1 }; });
      return { innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: controls.some((item) => item.clipped), small: controls.some((item) => item.width < 44 || item.height < 44) };
    })()`);
    assert.deepEqual(reflow, { innerWidth: width, scrollWidth: width, clipped: false, small: false });
  }

  await first.evaluate("document.querySelector('.report-ledger-row .receipt-link').click(); true");
  await waitForBrowserValue(first, "!document.querySelector('.report-dialog')");
  await waitForBrowserValue(first, "document.activeElement.id?.startsWith('receipt-history-')");
  assert.match(await first.evaluate("document.activeElement.getAttribute('aria-label')"), /Comprobante e historial de Venta por.*4\.500/u);
});
