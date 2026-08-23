const CACHE = "rutbusiness-shell-v3";
const SHELL = ["/", "/manifest.webmanifest", "/favicon.svg"];
const DATABASE = "rutbusiness-local-v1";
const DATABASE_VERSION = 3;
const META_STORE = "meta";

async function cachedAcrossVersions(request) {
  for (const name of await caches.keys()) {
    const response = await caches.open(name).then((cache) => cache.match(request));
    if (response) return response;
  }
  return undefined;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const target = await caches.open(CACHE);
    // Copy every already-present shell/chunk before asking for the network. A
    // downloaded update can therefore finish staging offline when its assets
    // were fetched by the page or an earlier worker.
    for (const name of await caches.keys()) {
      if (name === CACHE) continue;
      const source = await caches.open(name);
      for (const request of await source.keys()) {
        if (!await target.match(request)) {
          const response = await source.match(request);
          if (response) await target.put(request, response);
        }
      }
    }
    for (const path of SHELL) {
      const request = new Request(new URL(path, self.location.origin), { cache: "reload" });
      try {
        const response = await fetch(request);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await target.put(request, response);
      } catch {
        // Offline is valid only when this exact request was already staged.
        const cached = await cachedAcrossVersions(request);
        if (!cached) throw new Error(`No se pudo preparar ${path} sin red`);
        await target.put(request, cached);
      }
    }
    // A navigation response owns the hashed client assets required to boot.
    // Stage every referenced same-origin Next asset before install succeeds;
    // activation can never publish HTML whose scripts are absent offline.
    const shellResponse = await target.match("/");
    const shellHtml = shellResponse ? await shellResponse.clone().text() : "";
    const assets = [...shellHtml.matchAll(/(?:src|href)=["'](\/_next\/[^"']+)["']/gu)].map((match) => match[1]);
    for (const path of new Set(assets)) {
      const request = new Request(new URL(path, self.location.origin), { cache: "reload" });
      try {
        const response = await fetch(request);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await target.put(request, response);
      } catch {
        const cached = await cachedAcrossVersions(request);
        if (!cached) throw new Error(`Falta el asset offline ${path}`);
        await target.put(request, cached);
      }
    }
    // Deliberately no skipWaiting: a person activates only after the data
    // journal is durable and every cooperating tab is quiescent.
  })());
});

function localDataReady() {
  return new Promise((resolve) => {
    const request = indexedDB.open(DATABASE);
    request.onupgradeneeded = () => {
      request.transaction?.abort();
      resolve(false);
    };
    request.onerror = () => resolve(false);
    request.onsuccess = () => {
      const database = request.result;
      if (database.version !== DATABASE_VERSION || !database.objectStoreNames.contains(META_STORE)) {
        database.close();
        resolve(false);
        return;
      }
      const transaction = database.transaction(META_STORE, "readonly");
      const store = transaction.objectStore(META_STORE);
      const schemaRequest = store.get("local-schema");
      const journalRequest = store.get("schema-migration:2:3");
      transaction.oncomplete = () => {
        const schema = schemaRequest.result;
        const journal = journalRequest.result;
        database.close();
        resolve(Boolean(
          schema?.version === DATABASE_VERSION
          && typeof schema.logical_digest === "string"
          && journal?.state === "committed"
          && journal.before?.digest === journal.after?.digest,
        ));
      };
      transaction.onerror = () => { database.close(); resolve(false); };
      transaction.onabort = () => { database.close(); resolve(false); };
    };
  });
}

async function tellClients(message) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) client.postMessage(message);
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (message?.type !== "RUTBUSINESS_ACTIVATE") return;
  event.waitUntil((async () => {
    if (message.localSchemaVersion !== DATABASE_VERSION || !await localDataReady()) {
      await tellClients({
        type: "RUTBUSINESS_ACTIVATION_REJECTED",
        reason: "El almacenamiento local todavía no tiene un journal comprometido. No se activó ni recargó nada.",
      });
      return;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    if (!await localDataReady()) throw new Error("El esquema local no está listo; se conserva el worker anterior");
    await Promise.all((await caches.keys()).filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
    await tellClients({ type: "RUTBUSINESS_ACTIVATED", localSchemaVersion: DATABASE_VERSION });
  })());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).then((response) => {
      if (response.ok) event.waitUntil(caches.open(CACHE).then((cache) => cache.put("/", response.clone())));
      return response;
    }).catch(() => caches.match("/")));
    return;
  }

  if (!["style", "script", "font", "image"].includes(event.request.destination)) return;
  event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request).then((response) => {
    if (response.ok) event.waitUntil(caches.open(CACHE).then((cache) => cache.put(event.request, response.clone())));
    return response;
  })));
});
