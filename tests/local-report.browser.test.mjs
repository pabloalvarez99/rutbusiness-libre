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
  assert.match(await first.evaluate("document.querySelector('#report-clock').textContent"), /inclusivas.*reloj.*zona horaria/su);
  assert.match(await first.evaluate("document.querySelector('.report-empty').textContent"), /^No hay movimientos aceptados en este período\.$/u);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.report-totals'))"), false);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.report-ledger'))"), false);
  assert.match(await first.evaluate("document.querySelector('.report-pending').textContent"), /fuera de los totales.*\$4\.500.*Orden local 1.*Venta/su);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.report-actions .primary-button'))"), false, "pending commands cannot be exported as accepted ledger");
  assert.match(await first.evaluate("document.querySelector('.report-dialog .sr-only[role=status]').textContent"), /No hay movimientos aceptados.*pendientes/su);
  const tree = await first.send("Accessibility.getFullAXTree");
  assert.ok(tree.nodes.some((node) => !node.ignored && node.role?.value === "dialog" && node.name?.value === "Informe local"));

  const second = await newClient();
  await second.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await createQueuedSale(second, "Venta offline pestaña dos", "1200");
  await waitForBrowserValue(first, "document.querySelectorAll('.report-pending li').length === 2");
  assert.deepEqual(await first.evaluate("[...document.querySelectorAll('.report-pending li')].map((node) => node.textContent.match(/Orden local (\\d+)/)[1])"), ["1", "2"]);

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
  assert.equal(await first.evaluate("document.querySelector('.report-totals').textContent.includes('1.200') || document.querySelector('.report-totals').textContent.includes('1200')"), false, "pending amounts stay out of accepted totals");
  assert.match(await first.evaluate("document.querySelector('.report-provenance').textContent"), /Secuencia visible 1–1.*1 movimiento aceptado.*sha256:/su);
  assert.deepEqual(await first.evaluate("[...document.querySelectorAll('.report-pending li')].map((node) => node.textContent.match(/Orden local (\\d+)/)[1])"), ["2"]);
  assert.match(await first.evaluate("document.querySelector('.report-actions .primary-button').textContent"), /Descargar este informe/u);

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

test("large local history paginates receipts and report rows without an infinite-scroll trap", { timeout: 90_000 }, async (context) => {
  const appPort = 51_500 + (process.pid % 400);
  const chromePort = 52_500 + (process.pid % 400);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-ledger-page-test-"));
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
  await Promise.all([client.send("Page.enable"), client.send("Runtime.enable"), client.send("Network.enable")]);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
  await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger')) && document.querySelector('.conversation').inert === false");
  await client.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });

  await client.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open('rutbusiness-local-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(['state'], 'readwrite');
      const request = transaction.objectStore('state').get('current');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const stored = request.result ?? { key: 'current', value: { activities: [], messages: {}, agents: [], agentChanges: [] } };
        const spaceId = '0195f000-0000-7000-8000-000000000001';
        const agentId = '0195f000-0000-7000-8000-000000000101';
        const hex = (value) => value.toString(16).padStart(12, '0');
        stored.value.activities = Array.from({ length: 120 }, (_, index) => {
          const sequence = index + 1;
          const receipt = '0195f000-0000-7000-8000-' + hex(0xc10000000000 + sequence);
          const eventId = '0195f000-0000-7000-8000-' + hex(0xc20000000000 + sequence);
          const receiptId = '0195f000-0000-7000-8000-' + hex(0xc30000000000 + sequence);
          const activityId = '0195f000-0000-7000-8000-' + hex(0xc40000000000 + sequence);
          const event = {
            id: eventId, sequence, space_id: spaceId, agent_assignment_id: agentId,
            kind: 'sale', amount: 1000 + sequence, description: 'Venta paginada ' + sequence,
            person: null, payment_method: 'efectivo', command_key: receipt,
          };
          return {
            id: activityId, spaceId, agentAssignmentId: agentId, kind: 'sale',
            description: event.description, amount: String(event.amount), amountClp: event.amount,
            person: '', paymentMethod: 'efectivo', createdAt: '2026-07-01T12:00:00.000Z',
            receipt, syncStatus: 'confirmed', remoteEventId: eventId, remoteReceiptId: receiptId,
            remoteSequence: sequence, remoteEvent: event,
            remoteReceipt: { id: receiptId, command_key: receipt, space_id: spaceId, agent_assignment_id: agentId, ledger_event_id: eventId, kind: 'sale', amount: event.amount, payment_method: 'efectivo' },
          };
        });
        transaction.objectStore('state').put({ ...stored, value: stored.value, updatedAt: new Date().toISOString() });
      };
      transaction.oncomplete = () => {
        database.close();
        const channel = new BroadcastChannel('rutbusiness.local-change.v1');
        channel.postMessage({ type: 'state' }); channel.close(); resolve(true);
      };
      transaction.onerror = () => reject(transaction.error);
    };
  })`);
  await waitForBrowserValue(client, "document.querySelectorAll('.sync-record').length === 50", 15_000);
  assert.match(await client.evaluate("document.querySelector('.activity-pagination').textContent"), /Mostrando 1–50 de 120 comprobantes/u);
  assert.equal(await client.evaluate(`(() => {
    const button = document.querySelector('.activity-pagination button:last-child');
    button.focus();
    button.click();
    return document.activeElement === button;
  })()`), true);
  await waitForBrowserValue(client, "document.querySelector('.activity-pagination').textContent.includes('51–100')");
  assert.equal(await client.evaluate("document.querySelectorAll('.sync-record').length"), 50);
  assert.equal(await client.evaluate("document.activeElement.closest('.activity-pagination') !== null"), true);

  await openReport(client);
  await waitForBrowserValue(client, "document.querySelectorAll('.report-ledger-row').length === 50");
  assert.match(await client.evaluate("document.querySelector('.report-pagination').textContent"), /Eventos 1–50 de 120/u);
  const pagination = await client.evaluate(`(() => {
    const buttons = [...document.querySelectorAll('.report-pagination button')];
    return buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return { height: rect.height, width: rect.width, disabled: button.disabled, text: button.textContent };
    });
  })()`);
  assert.equal(pagination[0].disabled, true);
  assert.ok(pagination.every((button) => button.height >= 44 && button.width >= 44));
  await client.evaluate("document.querySelector('.report-pagination button:last-child').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.report-pagination').textContent.includes('51–100')");
  assert.match(await client.evaluate("document.querySelector('.report-dialog .sr-only[role=status]').textContent"), /eventos 51 a 100 de 120/u);
  assert.equal(await client.evaluate("document.querySelector('ol[start]').getAttribute('start')"), "51");

  await client.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 680, deviceScaleFactor: 2, mobile: true });
  const zoomed = await client.evaluate(`(() => {
    const buttons = [...document.querySelectorAll('.report-pagination button')].map((button) => {
      const rect = button.getBoundingClientRect();
      return { height: rect.height, clipped: rect.left < -1 || rect.right > innerWidth + 1 };
    });
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, small: buttons.some((item) => item.height < 44), clipped: buttons.some((item) => item.clipped) };
  })()`);
  assert.deepEqual(zoomed, { scrollWidth: 320, innerWidth: 320, small: false, clipped: false });

  await client.evaluate("document.querySelector('.report-ledger-row .receipt-link').click(); true");
  await waitForBrowserValue(client, "!document.querySelector('.report-dialog')");
  await waitForBrowserValue(client, "document.activeElement.id?.startsWith('receipt-history-')");
  assert.match(await client.evaluate("document.activeElement.getAttribute('aria-label')"), /Venta por.*1\.051/u);
  assert.match(await client.evaluate("document.activeElement.textContent"), /Venta paginada 51/u);
  assert.match(await client.evaluate("document.querySelector('.activity-pagination').textContent"), /51–100 de 120/u);
});
