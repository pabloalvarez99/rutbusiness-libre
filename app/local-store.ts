const DATABASE = "rutbusiness-local-v1";
const STATE_STORE = "state";
const OUTBOX_STORE = "outbox";
const FALLBACK_KEY = "rutbusiness.local.v1";

type DurableState = {
  activities: Array<{ id: string; spaceId: string; receipt: string }>;
};

type StoredState<T> = { key: "current"; value: T; updatedAt: string };

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STATE_STORE)) database.createObjectStore(STATE_STORE, { keyPath: "key" });
      if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
        const outbox = database.createObjectStore(OUTBOX_STORE, { keyPath: "id" });
        outbox.createIndex("spaceId", "spaceId", { unique: false });
        outbox.createIndex("status", "status", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("No se pudo abrir IndexedDB"));
    request.onblocked = () => reject(new Error("La actualización del almacenamiento local está bloqueada"));
  });
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falló una lectura local"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Falló una escritura local"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Se canceló una escritura local"));
  });
}

export async function loadLocalState<T>(): Promise<T | null> {
  if (!("indexedDB" in window)) {
    const fallback = localStorage.getItem(FALLBACK_KEY);
    return fallback ? JSON.parse(fallback) as T : null;
  }
  try {
    const database = await openDatabase();
    const transaction = database.transaction(STATE_STORE, "readonly");
    const record = await requestValue(transaction.objectStore(STATE_STORE).get("current") as IDBRequest<StoredState<T> | undefined>);
    database.close();
    return record?.value ?? null;
  } catch {
    const fallback = localStorage.getItem(FALLBACK_KEY);
    return fallback ? JSON.parse(fallback) as T : null;
  }
}

export async function persistLocalState<T extends DurableState>(state: T): Promise<void> {
  if (!("indexedDB" in window)) {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(state));
    return;
  }
  try {
    const database = await openDatabase();
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    transaction.objectStore(STATE_STORE).put({ key: "current", value: state, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    const outbox = transaction.objectStore(OUTBOX_STORE);
    for (const activity of state.activities) {
      outbox.put({
        id: activity.receipt,
        spaceId: activity.spaceId,
        status: "pending",
        kind: "ledger.activity.recorded",
        payload: activity,
        queuedAt: new Date().toISOString(),
      });
    }
    await transactionDone(transaction);
    database.close();
  } catch (error) {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(state));
    throw error;
  }
}
