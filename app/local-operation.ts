export type LocalOperationKind = "transaction" | "backup" | "restore" | "activation";

type OperationMessage = {
  protocol: "rutbusiness.local-operation.v1";
  tabId: string;
  type: "start" | "finish" | "quiesce" | "resume";
  operation?: LocalOperationKind;
  token?: string;
  expiresAt: number;
};

const CHANNEL = "rutbusiness.local-operation.v1";
const REMOTE_TTL_MS = 30_000;
const tabId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `tab-${Math.random()}`;
let active = 0;
let quiesced = false;
const remote = new Map<string, number>();
const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function broadcast(message: Omit<OperationMessage, "protocol" | "tabId" | "expiresAt">): void {
  if (!channel) return;
  channel.postMessage({
    protocol: "rutbusiness.local-operation.v1",
    tabId,
    expiresAt: Date.now() + REMOTE_TTL_MS,
    ...message,
  } satisfies OperationMessage);
}

function pruneRemote(now = Date.now()): void {
  for (const [key, expiresAt] of remote) if (expiresAt <= now) remote.delete(key);
}

if (typeof window !== "undefined" && "BroadcastChannel" in window) {
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const message = event.data as Partial<OperationMessage>;
    if (message.protocol !== "rutbusiness.local-operation.v1" || message.tabId === tabId || typeof message.tabId !== "string") return;
    if (message.type === "start" && typeof message.expiresAt === "number") remote.set(message.tabId, message.expiresAt);
    if (message.type === "finish") remote.delete(message.tabId);
    if (message.type === "quiesce") {
      quiesced = true;
      notify();
    }
    if (message.type === "resume") {
      quiesced = false;
      notify();
    }
    pruneRemote();
    notify();
  };
}

/**
 * Marks a browser-local critical section. The counter is deliberately process
 * local while BroadcastChannel advertises only busy/idle to sibling tabs; no
 * domain data crosses the channel.
 */
export function beginLocalOperation(kind: LocalOperationKind): () => void {
  if (quiesced && kind !== "activation") {
    throw new Error("La actualización local está lista. Recarga esta pestaña antes de guardar nuevos cambios.");
  }
  active += 1;
  if (active === 1) broadcast({ type: "start", operation: kind });
  notify();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    active = Math.max(0, active - 1);
    if (active === 0) broadcast({ type: "finish", operation: kind });
    notify();
  };
}

export function isLocalOperationBusy(): boolean {
  pruneRemote();
  return active > 0 || remote.size > 0;
}

export function subscribeLocalOperations(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function waitForLocalOperationsToFinish(timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isLocalOperationBusy()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/** Stops new-code tabs from starting writes while a waiting worker activates. */
export function quiesceLocalOperations(token: string): () => void {
  quiesced = true;
  broadcast({ type: "quiesce", token });
  notify();
  return () => {
    quiesced = false;
    broadcast({ type: "resume", token });
    notify();
  };
}

export function localOperationsAreQuiesced(): boolean {
  return quiesced;
}
