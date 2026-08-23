import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const DEMO_SPACE = "0295f000-0000-7000-8000-00000000d001";
const DEMO_PROFILE = "0295f000-0000-7000-8000-00000000d201";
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

async function waitForDownload(directory, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const files = await readdir(directory).catch(() => []);
    const complete = files.find((file) => file.endsWith(".respaldo-local.json"));
    if (complete) return join(directory, complete);
    await delay(40);
  }
  throw new Error("Timed out waiting for synthetic backup download");
}

async function openTarget(chromePort, appPort, width = 375) {
  const target = await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  await Promise.all([
    client.send("Page.enable"), client.send("Runtime.enable"), client.send("DOM.enable"),
    client.send("Accessibility.enable"), client.send("Network.enable"),
  ]);
  await client.send("Emulation.setDeviceMetricsOverride", { width, height: 760, deviceScaleFactor: 1, mobile: true });
  await client.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger')) && Object.keys(document.querySelector('.mobile-nav-trigger')).some((key) => key.startsWith('__reactProps'))");
  await waitForBrowserValue(client, "document.querySelector('.conversation').inert === false");
  return client;
}

const localSnapshotExpression = `new Promise((resolve, reject) => {
  const request = indexedDB.open('rutbusiness-local-v1');
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction(['state', 'outbox'], 'readonly');
    const stateRequest = tx.objectStore('state').get('current');
    const outboxRequest = tx.objectStore('outbox').getAll();
    tx.oncomplete = () => {
      db.close();
      const state = stateRequest.result?.value ?? null;
      const nonDemo = state ? {
        activities: state.activities.filter((item) => item.spaceId !== '${DEMO_SPACE}'),
        agents: state.agents.filter((item) => item.spaceId !== '${DEMO_SPACE}'),
        agentChanges: state.agentChanges.filter((item) => item.spaceId !== '${DEMO_SPACE}'),
        messages: Object.fromEntries(Object.entries(state.messages).filter(([scope]) => !scope.startsWith('${DEMO_SPACE}:'))),
      } : null;
      resolve({
        demo: state?.syntheticDemo ?? null,
        demoActivities: state?.activities.filter((item) => item.spaceId === '${DEMO_SPACE}') ?? [],
        demoAgents: state?.agents.filter((item) => item.spaceId === '${DEMO_SPACE}') ?? [],
        demoOutbox: outboxRequest.result.filter((item) => item.spaceId === '${DEMO_SPACE}'),
        nonDemo,
        nonDemoOutbox: outboxRequest.result.filter((item) => item.spaceId !== '${DEMO_SPACE}'),
      });
    };
  };
})`;

async function enterFromSidebar(client) {
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.demo-resume').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.demo-walkthrough')) && !document.querySelector('.sidebar').classList.contains('open')");
  await waitForBrowserValue(client, "document.activeElement.id === 'demo-walkthrough-title'");
}

test("synthetic first-session walkthrough stays offline, accessible, isolated, resumable, exportable, and race-safe", { timeout: 90_000 }, async (context) => {
  const appPort = 49_000 + (process.pid % 400);
  const chromePort = 49_500 + (process.pid % 400);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-synthetic-demo-test-"));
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
  const first = await openTarget(chromePort, appPort);
  clients.push(first);
  await first.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true });

  assert.match(await first.evaluate("document.querySelector('.empty-state').textContent"), /Explorar con datos ficticios.*No crea cuentas/su);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.demo-bar'))"), false, "normal empty-first use remains primary");
  await first.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await first.evaluate("document.querySelector('.demo-entry').click(); true");
  await waitForBrowserValue(first, "Boolean(document.querySelector('.demo-walkthrough'))");
  await waitForBrowserValue(first, "document.activeElement.id === 'demo-walkthrough-title'");

  assert.match(await first.evaluate("document.querySelector('.demo-bar').textContent"), /Datos ficticios \/ demostración.*no envía datos.*cumplimiento tributario/su);
  assert.match(await first.evaluate("document.querySelector('.demo-walkthrough').textContent"), /Amalia Bruma.*2 cuadernos Nube Sur.*\$12\.400.*transferencia.*máximo \$20\.000.*4 registros/su);
  assert.deepEqual(await first.evaluate(`([...document.querySelectorAll('.quick-actions button')].map((button) => ({ text: button.textContent.trim(), disabled: button.disabled })))`), [
    { text: "＋ Venta", disabled: false },
    { text: "＋ Fiado", disabled: true },
    { text: "＋ Abono", disabled: true },
    { text: "＋ Gasto", disabled: true },
  ]);
  assert.match(await first.evaluate("document.querySelector('.demo-receipt').textContent"), /\$6\.750.*efectivo.*15.01.2025.*d401.*append-only.*nunca se enviará/isu);
  assert.deepEqual(await first.evaluate(`([...document.querySelectorAll('.space-item')].map((item) => ({
    name: item.querySelector('span:last-child').childNodes[0].textContent.trim(),
    kind: item.querySelector('small').textContent,
    here: item.querySelector('.space-here')?.textContent ?? null,
  })))`), [{
    name: "Almacén Luciérnaga · Datos ficticios / demostración",
    kind: "Negocio",
    here: "Estás aquí",
  }], "the demo profile does not list normal spaces beside synthetic data");
  const axTree = await first.send("Accessibility.getFullAXTree");
  assert.ok(axTree.nodes.some((node) => !node.ignored && node.name?.value === "Practica un resultado, sin datos reales"));
  assert.match(await first.evaluate("document.querySelector('.status-copy').textContent"), /Demostración|datos ficticios/iu);

  await first.evaluate("document.querySelector('.demo-review-sale').click(); true");
  await waitForBrowserValue(first, "document.activeElement.id === 'proposal-title'");
  assert.deepEqual(await first.evaluate(`({
    kind: document.querySelector('#proposal-kind').value,
    description: document.querySelector('#proposal-description').value,
    amount: document.querySelector('#proposal-amount').value,
    payment: document.querySelector('#proposal-paymentMethod').value,
    exact: document.querySelector('.review-total').textContent,
  })`), {
    kind: "sale", description: "2 cuadernos Nube Sur (producto ficticio)", amount: "12400",
    payment: "transferencia", exact: "SE GUARDARÁ EXACTAMENTEVenta · $12.400",
  });
  await first.evaluate("document.querySelector('.proposal button[type=submit]').click(); true");
  await waitForBrowserValue(first, "document.querySelectorAll('.demo-receipt').length === 2");
  assert.match(await first.evaluate("document.querySelector('.status-copy').textContent"), /exactamente.*\$12\.400.*transferencia.*no se usó la red/isu);
  const storedReview = await first.evaluate(localSnapshotExpression);
  const guided = storedReview.demoActivities.find((entry) => entry.receipt.endsWith("d402"));
  const guidedCommand = storedReview.demoOutbox.find((entry) => entry.id.endsWith("d402"));
  assert.deepEqual({ amount: guided.amountClp, payment: guided.paymentMethod, description: guided.description }, {
    amount: guidedCommand.command.proposal.amount,
    payment: guidedCommand.command.proposal.payment_method,
    description: guidedCommand.command.proposal.description,
  });
  assert.equal(guidedCommand.command.confirmed_by, DEMO_PROFILE);

  await first.evaluate("document.querySelector('.demo-export').click(); true");
  await waitForBrowserValue(first, "document.activeElement.getAttribute('aria-label') === 'Cerrar Respaldo local'");
  assert.match(await first.evaluate("document.querySelector('.backup-dialog').textContent"), /Respaldo local.*Datos ficticios \/ demostración.*metadata.*no se restaura/su);
  await first.evaluate("document.querySelector('.backup-step button').click(); true");
  const downloaded = await waitForDownload(downloads);
  await waitForBrowserValue(first, "document.querySelector('.backup-dialog .sr-only[role=status]').textContent.includes('Datos ficticios / demostración')");
  const bundle = JSON.parse(await readFile(downloaded, "utf8"));
  assert.match(bundle.space.name, /Datos ficticios \/ demostración/u);
  assert.equal(bundle.profile_id, DEMO_PROFILE);
  assert.deepEqual(bundle.sections.activities.map((entry) => [entry.amount_clp, entry.payment_method]), [["6750", "efectivo"], ["12400", "transferencia"]]);
  assert.equal(bundle.sections.agents.length, 1);
  assert.deepEqual(bundle.sections.agents[0].capabilities, ["record_sales"]);
  await first.evaluate("document.querySelector('.backup-actions .secondary-button').click(); true");
  await waitForBrowserValue(first, "!document.querySelector('.backup-dialog')");

  // Demo layout remains operable under narrow reflow and reduced motion.
  for (const width of [320, 200]) {
    await first.send("Emulation.setDeviceMetricsOverride", { width, height: 680, deviceScaleFactor: 1, mobile: true });
    const reflow = await first.evaluate(`(() => {
      const visible = (element) => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
      const controls = [...document.querySelectorAll('.demo-bar button,.demo-walkthrough button,.demo-walkthrough input')].filter(visible).map((element) => { const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height, clipped: rect.left < -1 || rect.right > innerWidth + 1 }; });
      return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: controls.some((item) => item.clipped), small: controls.some((item) => item.width < 44 || item.height < 44), transition: getComputedStyle(document.querySelector('.sidebar')).transitionDuration };
    })()`);
    assert.equal(reflow.width, width);
    assert.equal(reflow.scrollWidth, width);
    assert.equal(reflow.clipped, false);
    assert.equal(reflow.small, false);
    assert.ok(Number.parseFloat(reflow.transition) <= 0.01, `reduced-motion transition was ${reflow.transition}`);
  }
  await first.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });

  await first.evaluate("document.querySelector('.demo-bar button').click(); true");
  await waitForBrowserValue(first, "!document.querySelector('.demo-bar')");
  await waitForBrowserValue(first, "document.activeElement.classList.contains('demo-entry')");
  assert.match(await first.evaluate("document.querySelector('.demo-entry').textContent"), /Continuar con datos ficticios/u);
  assert.equal(await first.evaluate("Boolean(document.querySelector('.demo-receipt'))"), false, "demo history never appears in a normal space");

  // Create one ordinary local fact, then resume through the secondary sidebar path.
  await first.evaluate("document.querySelector('.quick-actions button').click(); true");
  await waitForBrowserValue(first, "document.activeElement.id === 'proposal-title'");
  await first.evaluate("document.querySelector('#proposal-description').focus(); true");
  await first.send("Input.insertText", { text: "Registro local que debe sobrevivir" });
  await first.evaluate("document.querySelector('#proposal-amount').focus(); true");
  await first.send("Input.insertText", { text: "9900" });
  await first.evaluate(`(() => { const payment = document.querySelector('#proposal-paymentMethod'); payment.value = 'efectivo'; payment.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await waitForBrowserValue(first, "document.querySelector('.review-total')?.textContent.includes('$9.900')");
  await first.evaluate("document.querySelector('.proposal button[type=submit]').click(); true");
  await waitForBrowserValue(first, "document.querySelector('.sync-record')?.textContent.includes('$9.900')");
  await enterFromSidebar(first);
  assert.equal(await first.evaluate("document.querySelectorAll('.demo-receipt').length"), 2, "exit/resume preserves deterministic progress");
  const beforeReset = await first.evaluate(localSnapshotExpression);
  assert.equal(beforeReset.nonDemo.activities.some((entry) => entry.amountClp === 9_900), true);

  const second = await openTarget(chromePort, appPort);
  clients.push(second);
  await second.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await enterFromSidebar(second);
  await second.evaluate("document.querySelector('.quick-actions button').click(); true");
  await waitForBrowserValue(second, "document.activeElement.id === 'proposal-title'");
  await second.evaluate("document.querySelector('#proposal-description').focus(); true");
  await second.send("Input.insertText", { text: "Venta ficticia en pestaña antigua" });
  await second.evaluate("document.querySelector('#proposal-amount').focus(); true");
  await second.send("Input.insertText", { text: "1300" });
  await second.evaluate(`(() => { const payment = document.querySelector('#proposal-paymentMethod'); payment.value = 'efectivo'; payment.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await waitForBrowserValue(second, "document.querySelector('.review-total')?.textContent.includes('$1.300')");

  await first.send("Page.bringToFront");
  await first.evaluate("document.querySelector('.demo-reset-start').click(); true");
  await waitForBrowserValue(first, "document.activeElement.id === 'demo-reset-title'");
  await first.evaluate("document.querySelector('.demo-reset-confirm input').click(); true");
  await Promise.all([
    first.evaluate("document.querySelector('.demo-reset-confirm-button').click(); true"),
    second.evaluate("document.querySelector('.proposal button[type=submit]').click(); true"),
  ]);
  await waitForBrowserValue(first, "!document.querySelector('.demo-bar')");
  await waitForBrowserValue(second, "!document.querySelector('.demo-bar')");
  const afterReset = await first.evaluate(localSnapshotExpression);
  assert.equal(afterReset.demo, null);
  assert.deepEqual(afterReset.demoActivities, []);
  assert.deepEqual(afterReset.demoAgents, []);
  assert.deepEqual(afterReset.demoOutbox, []);
  assert.deepEqual(afterReset.nonDemo, beforeReset.nonDemo, "reset leaves every non-demo domain fact untouched");
  assert.deepEqual(afterReset.nonDemoOutbox, beforeReset.nonDemoOutbox, "reset leaves the ordinary outbox untouched");
  assert.match(await first.evaluate("document.querySelector('.status-copy').textContent"), /(?:solo se borró el espacio ficticio.*demás espacios.*intactos|restablecida en otra pestaña.*demás espacios no cambiaron)/isu);

  for (const client of [first, second]) {
    const apiResources = await client.evaluate("performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.includes('/api/'))");
    assert.deepEqual(apiResources, [], "the offline synthetic flow makes no API request");
  }
});
