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

  constructor(url) {
    this.socket = new WebSocket(url);
  }

  async connect() {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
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

  close() {
    this.socket.close();
  }
}

async function key(client, key, code = key) {
  const keyCode = { Tab: 9, Enter: 13, Escape: 27 }[key] ?? 0;
  const params = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await client.send("Input.dispatchKeyEvent", { type: key === "Tab" ? "rawKeyDown" : "keyDown", ...params });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

async function waitForBrowserValue(client, expression, timeout = 5_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await client.evaluate(expression);
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for browser expression: ${expression}`);
}

async function layoutHealth(client, rootSelector) {
  return client.evaluate(`(() => {
    const root = ${rootSelector ? `document.querySelector(${JSON.stringify(rootSelector)})` : "document"};
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const hitTarget = (element) => {
      if (element.matches("input[type=checkbox], input[type=radio], input[type=file]")) return element.closest("label") ?? element;
      return element;
    };
    const controls = [...root.querySelectorAll("button, input, textarea, select")].filter(visible).map((element) => {
      const rect = hitTarget(element).getBoundingClientRect();
      return { clipped: rect.left < -1 || rect.right > innerWidth + 1, small: rect.width < 44 || rect.height < 44 };
    });
    const box = (root === document ? document.documentElement : root).getBoundingClientRect();
    return {
      innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clipped: controls.some((item) => item.clipped),
      small: controls.some((item) => item.small),
      fitsViewport: box.top >= -1 && box.bottom <= innerHeight + 1,
    };
  })()`);
}

async function thumbChrome(client) {
  return client.evaluate(`(() => {
    const box = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width };
    };
    const thread = box(".thread");
    const header = box(".mobile-header");
    const composer = box(".composer-zone");
    const send = box(".send-button");
    const suggest = box(".suggest-button");
    const trigger = box(".mobile-nav-trigger");
    const confirm = box(".proposal-actions .primary-button");
    const conversation = box(".conversation");
    const inThumb = (rect) => Boolean(rect) && rect.bottom <= innerHeight + 1 && rect.top >= innerHeight * 0.42;
    return {
      header, composer, send, suggest, trigger, confirm, thread, conversation,
      sendReachable: inThumb(send),
      suggestReachable: inThumb(suggest),
      spaceReachable: inThumb(trigger),
      confirmReachable: confirm ? inThumb(confirm) : true,
      headerCoversThread: header.top < thread.bottom - 2 && header.bottom > thread.top + 2,
      composerCoversThread: composer.top < thread.bottom - 2 && composer.bottom > thread.top + 2,
      workbenchOnScreen: conversation.bottom <= innerHeight + 1,
      googleSignIn: Boolean(document.querySelector(".google-signin")),
    };
  })()`);
}

test("mobile keyboard and accessibility semantics survive real browser interaction", { timeout: 90_000 }, async (context) => {
  const appPort = 43_000 + (process.pid % 1_000);
  const chromePort = 45_000 + (process.pid % 1_000);
  const profile = await mkdtemp(join(process.cwd(), ".chrome-a11y-test-"));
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
    client.send("Page.enable"), client.send("Runtime.enable"), client.send("Accessibility.enable"), client.send("Network.enable"),
  ]);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
  await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitForBrowserValue(client, "Boolean(document.querySelector('.mobile-nav-trigger'))");
  await waitForBrowserValue(client, "document.querySelector('.conversation').inert === false");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.empty-examples'))");
  assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.empty-examples button')].map((button) => button.textContent)`), [
    "«Vendí pan por 4.500 en efectivo»",
    "«Pagué 12.000 de gas»",
    "«Rosa quedó debiendo 3.000»",
  ]);
  assert.equal(await client.evaluate("document.querySelector('.message-author').textContent"), "Mi ayudante");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.message-stamp'))"), false, "the greeting has no clock");
  assert.ok(await client.evaluate(`[...document.querySelectorAll('.empty-examples button, .suggest-button')].every((button) => {
    const rect = button.getBoundingClientRect();
    return rect.height >= 44 && rect.width >= 44;
  })`));
  await client.evaluate("document.querySelector('.empty-examples button').click(); true");
  assert.match(await client.evaluate("document.querySelector('#message').value"), /Vendí pan por 4\.500 en efectivo/);

  const closedTree = await client.send("Accessibility.getFullAXTree");
  const closedNames = closedTree.nodes.filter((node) => !node.ignored).map((node) => node.name?.value).filter(Boolean);
  assert.equal(closedNames.includes("Cerrar espacios y agentes"), false, "closed mobile navigation is absent from the accessibility tree");
  assert.deepEqual(await client.evaluate(`(() => {
    const trigger = document.querySelector('.mobile-nav-trigger');
    const sidebar = document.querySelector('.sidebar');
    return {
      expanded: trigger.getAttribute('aria-expanded'), controls: trigger.getAttribute('aria-controls'),
      sidebarVisibility: getComputedStyle(sidebar).visibility,
      currents: [...sidebar.querySelectorAll('[aria-current]')].map((item) => item.getAttribute('aria-current')),
    };
  })()`), { expanded: "false", controls: "mobile-navigation", sidebarVisibility: "hidden", currents: ["page", "true"] });

  const focusedStyle = () => client.evaluate(`(() => {
    const element = document.activeElement;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return { outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, shadow: style.boxShadow, width: rect.width, height: rect.height };
  })()`);

  await client.evaluate("document.activeElement.blur(); document.body.focus(); true");
  // The home chrome comes before the workbench, so its sign-in control is the
  // first tab stop and answers to the same focus and tap-target contract.
  await key(client, "Tab");
  assert.equal(await client.evaluate("document.activeElement.className"), "google-signin");
  const signInFocus = await focusedStyle();
  assert.equal(signInFocus.outlineWidth, "3px");
  assert.equal(signInFocus.outlineColor, "rgb(255, 255, 255)");
  assert.notEqual(signInFocus.shadow, "none");
  assert.ok(signInFocus.width >= 44 && signInFocus.height >= 44);

  await key(client, "Tab");
  assert.equal(await client.evaluate("document.activeElement.className"), "mobile-nav-trigger");
  const focusStyle = await focusedStyle();
  assert.equal(focusStyle.outlineWidth, "3px");
  assert.equal(focusStyle.outlineColor, "rgb(255, 255, 255)");
  assert.notEqual(focusStyle.shadow, "none");
  assert.ok(focusStyle.width >= 44 && focusStyle.height >= 44);

  await client.evaluate("document.activeElement.click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label') === 'Cerrar espacios y agentes'");
  assert.equal(await client.evaluate("document.activeElement.getAttribute('aria-label')"), "Cerrar espacios y agentes");
  assert.equal(await client.evaluate("document.querySelector('.conversation').inert"), true);
  const openTree = await client.send("Accessibility.getFullAXTree");
  assert.ok(openTree.nodes.some((node) => !node.ignored && node.role?.value === "dialog" && node.name?.value === "Espacios y agentes"));

  await key(client, "Escape", "Escape");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open') === false");
  await waitForBrowserValue(client, "document.activeElement.className === 'mobile-nav-trigger'");
  assert.equal(await client.evaluate("document.activeElement.className"), "mobile-nav-trigger");

  await client.evaluate("document.querySelector('.quick-actions button').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.proposal'))");
  await waitForBrowserValue(client, "document.activeElement.id === 'proposal-title'");
  assert.equal(await client.evaluate("document.activeElement.id"), "proposal-title");
  assert.equal(await client.evaluate("document.querySelector('.proposal').getAttribute('aria-labelledby')"), "proposal-title");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.review-hero'))"), true);
  assert.ok(await client.evaluate("document.querySelector('#proposal-amount').getBoundingClientRect().height") >= 44);
  assert.equal(await client.evaluate("document.querySelectorAll('.shell [aria-live]').length"), 1);
  // The home chrome keeps its own single status region, outside the workbench,
  // so the two never compete for one announcement.
  assert.equal(await client.evaluate("document.querySelectorAll('.account-bar [aria-live]').length"), 1);
  assert.equal(await client.evaluate("document.querySelector('.thread').hasAttribute('aria-live')"), false);

  await client.evaluate("document.querySelector('.proposal button[type=submit]').click(); true");
  await waitForBrowserValue(client, "document.activeElement.id === 'proposal-amount'");
  assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.proposal input[aria-invalid="true"]')].map((input) => ({
    id: input.id, describedBy: input.getAttribute('aria-describedby'), value: input.value,
  }))`), [
    { id: "proposal-amount", describedBy: "proposal-amount-feedback", value: "" },
    { id: "proposal-description", describedBy: "proposal-description-error", value: "" },
  ]);
  assert.deepEqual(await client.evaluate(`(() => {
    const select = document.querySelector('#proposal-paymentMethod');
    return { invalid: select.getAttribute('aria-invalid'), describedBy: select.getAttribute('aria-describedby') };
  })()`), { invalid: "true", describedBy: "proposal-paymentMethod-error" });

  await client.evaluate("document.querySelector('#proposal-description').focus(); true");
  await client.send("Input.insertText", { text: "Tomates del puesto" });
  await client.evaluate("document.querySelector('#proposal-amount').focus(); true");
  await client.send("Input.insertText", { text: "4500" });
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelectorAll('.side-section')[0].querySelectorAll('button')[1].click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open') === false");
  await waitForBrowserValue(client, "document.activeElement.id === 'proposal-title'");
  assert.deepEqual(await client.evaluate(`({
    space: document.querySelector('.mobile-space strong').textContent,
    description: document.querySelector('#proposal-description').value,
    amount: document.querySelector('#proposal-amount').value,
    focus: document.activeElement.id,
  })`), { space: "Feria del sábado", description: "Tomates del puesto", amount: "4500", focus: "proposal-title" });

  await client.evaluate("document.querySelector('.proposal button[type=button]').click(); true");
  await waitForBrowserValue(client, "!document.querySelector('.proposal')");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label')?.includes('Crear ficha de venta')");
  assert.match(await client.evaluate("document.activeElement.getAttribute('aria-label')"), /Crear ficha de venta/i);

  await client.evaluate("document.activeElement.click(); true");
  await waitForBrowserValue(client, "document.activeElement.id === 'proposal-title'");
  await client.evaluate("document.querySelector('#proposal-description').focus(); true");
  await client.send("Input.insertText", { text: "Tomates guardados" });
  await client.evaluate("document.querySelector('#proposal-amount').focus(); true");
  await client.send("Input.insertText", { text: "4500" });
  await client.evaluate(`(() => {
    const select = document.querySelector('#proposal-paymentMethod');
    select.value = 'efectivo';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await waitForBrowserValue(client, "document.querySelector('.review-total')?.textContent.includes('$4.500')");
  assert.match(await client.evaluate("document.querySelector('.review-total').textContent"), /Venta.*\$4\.500/s);

  // An absurd amount still reads as money on a phone: one line, tabular figures, inside the screen.
  const typeAmount = (text) => client.evaluate(`(() => {
    const input = document.querySelector('#proposal-amount');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await typeAmount("9007199254740991");
  await waitForBrowserValue(client, "document.querySelector('.review-total')?.textContent.includes('$9.007.199.254.740.991')");
  assert.deepEqual(await client.evaluate(`(() => {
    const money = document.querySelector('.review-total .money');
    const style = getComputedStyle(money);
    const rect = money.getBoundingClientRect();
    const ceiling = Number.parseFloat(getComputedStyle(document.querySelector('.review-total')).fontSize);
    return {
      lines: money.getClientRects().length,
      figures: style.fontVariantNumeric,
      wrap: style.whiteSpace,
      inside: rect.left >= -1 && rect.right <= innerWidth + 1,
      stepsDown: Number.parseFloat(style.fontSize) < ceiling * 2,
      page: document.documentElement.scrollWidth <= innerWidth,
    };
  })()`), { lines: 1, figures: "tabular-nums", wrap: "nowrap", inside: true, stepsDown: true, page: true });
  await typeAmount("4500");
  await waitForBrowserValue(client, "document.querySelector('.review-total')?.textContent.includes('$4.500')");
  await client.evaluate("document.querySelector('.proposal button[type=submit]').click(); true");
  await waitForBrowserValue(client, "!document.querySelector('.proposal')");
  await waitForBrowserValue(client, "document.activeElement.getAttribute('aria-label')?.includes('Crear ficha de venta')");
  assert.match(await client.evaluate("[...document.querySelectorAll('.message.agent .message-body')].at(-1).textContent"), /venta de \$4\.500 en efectivo/i);
  assert.match(await client.evaluate("document.querySelector('.sync-record').textContent"), /Quedó anotado en este dispositivo.*Se enviará cuando haya internet/su);
  assert.match(await client.evaluate("document.querySelector('.sync-record').className"), /\bqueued\b/);

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelectorAll('.side-section')[1].querySelectorAll('button')[1].click(); true");
  await waitForBrowserValue(client, "document.querySelector('.mobile-space small').textContent === 'Cobranzas'");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.sync-record'))"), false, "switching agents must not relabel another assignment's activity");
  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelectorAll('.side-section')[1].querySelectorAll('button')[0].click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.sync-record'))");
  assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.message')].map((message) => ({
    author: message.querySelector('.message-author').textContent,
    stamp: message.querySelector('.message-stamp')?.textContent ?? null,
  }))`).then((entries) => entries.map((entry) => ({ author: entry.author, stamped: /^[0-9]{2}:[0-9]{2}$/.test(entry.stamp ?? "") }))), [
    // The seeded greeting has no instant to show; the turn this session wrote is stamped.
    { author: "Mi ayudante", stamped: false },
    { author: "Mi ayudante", stamped: true },
  ], "every turn names its author and a turn written now shows its time");

  await client.evaluate(`(() => {
    const textarea = document.querySelector('#message');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, "Vendí pan por 4.500 en efectivo");
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await waitForBrowserValue(client, "document.querySelector('.suggest-button') && !document.querySelector('.suggest-button').disabled");
  await client.evaluate("document.querySelector('.suggest-button').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.message.failed'))");
  const failedCopy = await client.evaluate("document.querySelector('.message.failed .message-body').textContent");
  assert.match(failedCopy, /modelo (instalado en tu equipo|local)/i);
  assert.doesNotMatch(failedCopy, /http|127\.0\.0\.1|localhost|fetch|JSON|API|endpoint|\b[45]\d\d\b/);
  assert.equal(await client.evaluate("document.querySelector('.message.person .message-author').textContent"), "Tú");
  assert.equal(await client.evaluate("document.querySelector('.suggest-retry').textContent"), "Volver a intentar");
  assert.equal(await client.evaluate("document.querySelector('.suggest-by-hand').textContent"), "Escribir la ficha a mano");

  for (const width of [320, 360, 375, 390, 760, 160]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height: width === 160 ? 380 : 760, deviceScaleFactor: 1, mobile: true });
    const reflow = await client.evaluate(`(() => {
      const visible = (element) => {
        const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const controls = [...document.querySelectorAll('button,input,textarea,select')].filter(visible).map((element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, clipped: rect.left < 0 || rect.right > innerWidth + 1 };
      });
      return { innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: controls.some((item) => item.clipped), small: controls.some((item) => item.width < 44 || item.height < 44) };
    })()`);
    assert.deepEqual(reflow, { innerWidth: width, scrollWidth: width, clipped: false, small: false });
  }

  await client.evaluate("document.querySelector('.suggest-by-hand').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.proposal-summary'))");
  assert.match(await client.evaluate("document.querySelector('.proposal-summary').textContent"), /Venta · \$4\.500 · Efectivo/);
  assert.equal(await client.evaluate("document.querySelector('.proposal button[type=button]').textContent"), "Cancelar sin guardar");

  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const reviewThumb = await thumbChrome(client);
  assert.equal(reviewThumb.confirmReachable, true, "confirm stays in the thumb zone");
  assert.equal(reviewThumb.workbenchOnScreen, true, "the account bar must not push the workbench off-screen");
  assert.equal(reviewThumb.googleSignIn, true, "Google sign-in stays on screen");
  assert.ok(reviewThumb.confirm.height >= 44 && reviewThumb.confirm.width >= 44);

  await client.evaluate("document.querySelector('.proposal button[type=button]').click(); true");
  await waitForBrowserValue(client, "!document.querySelector('.proposal')");

  const homeThumb = await thumbChrome(client);
  assert.equal(homeThumb.sendReachable, true, "send stays in the thumb zone");
  assert.equal(homeThumb.suggestReachable, true, "suggest stays in the thumb zone");
  assert.equal(homeThumb.spaceReachable, true, "switching space stays in the thumb zone");
  assert.equal(homeThumb.headerCoversThread, false, "the space switcher must not cover the thread");
  assert.equal(homeThumb.composerCoversThread, false, "send and suggest must not cover the thread");
  assert.equal(homeThumb.workbenchOnScreen, true);
  assert.ok(homeThumb.send.height >= 44 && homeThumb.send.width >= 44);
  assert.ok(homeThumb.suggest.height >= 44 && homeThumb.suggest.width >= 44);
  assert.ok(homeThumb.trigger.height >= 44 && homeThumb.trigger.width >= 44);
  assert.deepEqual(await layoutHealth(client), {
    innerWidth: 390, scrollWidth: 390, clipped: false, small: false, fitsViewport: true,
  });

  await client.evaluate(`(() => {
    const event = new Event("beforeinstallprompt", { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      prompt: { value: async () => {} },
      userChoice: { value: Promise.resolve({ outcome: "dismissed" }) },
    });
    window.dispatchEvent(event);
    return true;
  })()`);
  await waitForBrowserValue(client, "Boolean(document.querySelector('.install-notice'))");
  assert.equal(await client.evaluate("document.querySelector('.install-notice strong').textContent"), "Tenerla a mano en este teléfono");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.google-signin'))"), true, "install chrome must not hide Google sign-in");
  const installHealth = await layoutHealth(client, ".install-notice");
  assert.equal(installHealth.clipped, false);
  assert.equal(installHealth.small, false);
  assert.equal(await client.evaluate("document.querySelector('.conversation').getBoundingClientRect().bottom <= innerHeight + 1"), true);
  await client.evaluate("document.querySelector('.install-actions button:last-child').click(); true");
  await waitForBrowserValue(client, "!document.querySelector('.install-notice')");

  await client.evaluate("document.querySelector('.profile').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.agent-studio'))");
  const studioHealth = await layoutHealth(client, ".agent-studio");
  assert.deepEqual(studioHealth, { innerWidth: 390, scrollWidth: 390, clipped: false, small: false, fitsViewport: true });
  await client.evaluate("document.querySelector('.agent-studio .icon-button').focus(); true");
  const studioFocus = await focusedStyle();
  assert.equal(studioFocus.outlineWidth, "3px");
  assert.equal(studioFocus.outlineColor, "rgb(255, 255, 255)");
  assert.notEqual(studioFocus.shadow, "none");
  await key(client, "Escape", "Escape");
  await waitForBrowserValue(client, "!document.querySelector('.agent-studio')");

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  const spacesHealth = await layoutHealth(client, ".sidebar");
  assert.equal(spacesHealth.clipped, false);
  assert.equal(spacesHealth.small, false);
  assert.equal(await client.evaluate(`(() => {
    const sidebar = document.querySelector('.sidebar').getBoundingClientRect();
    const thread = document.querySelector('.thread').getBoundingClientRect();
    const item = document.querySelector('.space-item').getBoundingClientRect();
    return sidebar.bottom >= innerHeight - 2 && sidebar.top > thread.top && item.height >= 44 && item.top >= innerHeight * 0.42;
  })()`), true, "space items stay in the bottom sheet thumb zone");
  await client.evaluate("document.querySelector('.backup-path').focus(); true");
  const backupEntryFocus = await focusedStyle();
  assert.equal(backupEntryFocus.outlineWidth, "3px");
  assert.notEqual(backupEntryFocus.shadow, "none");
  await client.evaluate("document.querySelector('.backup-path').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.backup-dialog'))");
  const backupHealth = await layoutHealth(client, ".backup-dialog");
  assert.deepEqual(backupHealth, { innerWidth: 390, scrollWidth: 390, clipped: false, small: false, fitsViewport: true });
  await key(client, "Escape", "Escape");
  await waitForBrowserValue(client, "!document.querySelector('.backup-dialog')");

  await client.evaluate("document.querySelector('.mobile-nav-trigger').click(); true");
  await waitForBrowserValue(client, "document.querySelector('.sidebar').classList.contains('open')");
  await client.evaluate("document.querySelector('.report-path').click(); true");
  await waitForBrowserValue(client, "Boolean(document.querySelector('.report-dialog'))");
  await waitForBrowserValue(client, "document.querySelector('.report-dialog').getAttribute('aria-busy') === 'false'");
  const reportHealth = await layoutHealth(client, ".report-dialog");
  assert.deepEqual(reportHealth, { innerWidth: 390, scrollWidth: 390, clipped: false, small: false, fitsViewport: true });
  await client.evaluate("document.querySelector('.report-dialog .icon-button').focus(); true");
  const reportFocus = await focusedStyle();
  assert.equal(reportFocus.outlineWidth, "3px");
  assert.notEqual(reportFocus.shadow, "none");
  await key(client, "Escape", "Escape");
  await waitForBrowserValue(client, "!document.querySelector('.report-dialog')");
  assert.equal(await client.evaluate("Boolean(document.querySelector('.google-signin'))"), true);

  await client.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await waitForBrowserValue(client, "document.querySelector('.status-copy').textContent.includes('Sin internet')");
  assert.match(await client.evaluate("document.querySelector('.status-copy').textContent"), /cada carga quedará en cola/i);
});
