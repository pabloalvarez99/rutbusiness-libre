"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  acknowledgeOutboxItem,
  enqueueLocalChange,
  listOutbox,
  loadLocalState,
  markOutboxError,
} from "./local-store";
import { drainOutbox, RECONCILE_VERSION } from "./sync-contract";
import type { ConfirmedCommand, OutboxItem } from "./sync-contract";

type IntentKind = "sale" | "credit" | "payment" | "expense";
type Space = { id: string; name: string; kind: "negocio" | "proyecto" };
type Agent = { id: string; name: string; role: string; spaceId: string };
type Draft = {
  kind: IntentKind;
  description: string;
  amount: string;
  person: string;
  paymentMethod: "efectivo" | "transferencia" | "otro";
};
type Activity = Draft & {
  id: string;
  spaceId: string;
  amountClp: number;
  createdAt: string;
  receipt: string;
  syncStatus: "queued" | "confirmed" | "error";
  syncError?: string;
  remoteEventId?: string;
  remoteReceiptId?: string;
  remoteSequence?: number;
};
type Message = { id: string; from: "person" | "agent"; body: string };
type PersistedState = { activities: Activity[]; messages: Record<string, Message[]> };

const spaces: Space[] = [
  { id: "0195f000-0000-7000-8000-000000000001", name: "Feria del sábado", kind: "negocio" },
  { id: "0195f000-0000-7000-8000-000000000002", name: "Taller de costuras", kind: "proyecto" },
];
const agents: Agent[] = [
  { id: "0195f000-0000-7000-8000-000000000101", name: "Mi ayudante", role: "Ventas y caja", spaceId: spaces[0].id },
  { id: "0195f000-0000-7000-8000-000000000102", name: "Cobranzas", role: "Fiados y abonos", spaceId: spaces[0].id },
  { id: "0195f000-0000-7000-8000-000000000103", name: "Ayudante del taller", role: "Pedidos y gastos", spaceId: spaces[1].id },
];
const CONFIRMED_BY = "0195f000-0000-7000-8000-000000000201";
const configuredApiBase = process.env.NEXT_PUBLIC_SYNC_API_URL?.trim();
const API_BASE = configuredApiBase
  ? configuredApiBase.replace(/\/+$/, "")
  : process.env.NODE_ENV === "development"
    ? "http://127.0.0.1:8080"
    : null;
const labels: Record<IntentKind, string> = {
  sale: "Venta",
  credit: "Fiado",
  payment: "Abono",
  expense: "Gasto",
};
const initialMessages: Record<string, Message[]> = {
  [spaces[0].id]: [{ id: "welcome-feria", from: "agent", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." }],
  [spaces[1].id]: [{ id: "welcome-taller", from: "agent", body: "Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller." }],
};

function id() {
  return crypto.randomUUID();
}

function parseClp(value: string) {
  const digits = value.replace(/[^0-9]/g, "");
  const amount = digits ? Number.parseInt(digits, 10) : 0;
  return Number.isSafeInteger(amount) ? amount : 0;
}

function formatClp(value: number) {
  return new Intl.NumberFormat("es-CL", { style: "currency", currency: "CLP", maximumFractionDigits: 0 }).format(value);
}

function inferDraft(text: string): Draft {
  const normalized = text.toLocaleLowerCase("es-CL");
  const kind: IntentKind = /fiad|debe|anota/.test(normalized)
    ? "credit"
    : /abon|pagó|pago de/.test(normalized)
      ? "payment"
      : /gast|compré|pagué/.test(normalized)
        ? "expense"
        : "sale";
  const numericValues = [...text.matchAll(/(?:\$\s*)?(\d[\d.]*)/gu)].map((match) => match[1]);
  const numeric = numericValues.length === 1 ? numericValues[0] : "";
  const paymentMethod = /transfer/.test(normalized) ? "transferencia" : "efectivo";
  return { kind, description: text.trim(), amount: numeric, person: "", paymentMethod };
}

function emptyDraft(kind: IntentKind): Draft {
  return { kind, description: "", amount: "", person: "", paymentMethod: "efectivo" };
}

export function Workbench() {
  const [spaceId, setSpaceId] = useState(spaces[0].id);
  const [agentId, setAgentId] = useState(agents[0].id);
  const [messages, setMessages] = useState<Record<string, Message[]>>(initialMessages);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [composer, setComposer] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState("Listo para trabajar");
  const [menuOpen, setMenuOpen] = useState(false);
  const syncing = useRef(false);

  const synchronize = useCallback(async () => {
    if (!API_BASE) {
      setNotice("Sin servidor de sincronización configurado. Tus registros están guardados solo en este dispositivo.");
      return;
    }
    if (syncing.current || !navigator.onLine) return;
    syncing.current = true;
    setNotice("Cargando registros en cola…");
    try {
      const items = await listOutbox();
      const result = await drainOutbox(items, {
        send: async (item: OutboxItem) => {
          const controller = new AbortController();
          const timeout = window.setTimeout(() => controller.abort(), 10_000);
          try {
            const response = await fetch(`${API_BASE}/api/v1/commands`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(item.command),
              signal: controller.signal,
            });
            const body: unknown = await response.json().catch(() => null);
            if (!response.ok) {
              const detail = body && typeof body === "object" && "error" in body ? String(body.error) : `HTTP ${response.status}`;
              throw new Error(detail);
            }
            return body;
          } finally {
            window.clearTimeout(timeout);
          }
        },
        acknowledge: (item, ack) => acknowledgeOutboxItem<PersistedState>(item, ack),
        fail: (item, message) => markOutboxError<PersistedState>(item, message),
      });
      const stored = await loadLocalState<PersistedState>();
      if (stored) {
        setActivities(stored.activities);
        setMessages({ ...initialMessages, ...stored.messages });
      }
      let diverged = false;
      for (const candidate of spaces) {
        const accepted = (stored?.activities ?? [])
          .filter((activity) => activity.spaceId === candidate.id && activity.syncStatus === "confirmed")
          .sort((left, right) => (left.remoteSequence ?? 0) - (right.remoteSequence ?? 0))
          .map((activity) => ({
            idempotency_key: activity.receipt,
            event_id: activity.remoteEventId,
            sequence: activity.remoteSequence,
          }));
        const response = await fetch(`${API_BASE}/api/v1/spaces/${candidate.id}/reconciliation`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: RECONCILE_VERSION, accepted }),
        });
        const reconciliation: unknown = await response.json().catch(() => null);
        if (!response.ok || !reconciliation || typeof reconciliation !== "object") throw new Error("No pudimos verificar la conciliación remota");
        const record = reconciliation as Record<string, unknown>;
        if (record.protocol_version !== RECONCILE_VERSION || record.space_id !== candidate.id) throw new Error("La conciliación respondió para otro espacio");
        if (record.status === "diverged") diverged = true;
        else if (record.status !== "in_sync") throw new Error("Estado de conciliación desconocido");
      }
      if (diverged) setNotice("Error de sincronización: los registros locales y remotos difieren. No se mezcló ni reemplazó dinero; revisa este espacio.");
      else if (result.confirmed > 0) setNotice(`${result.confirmed} registro${result.confirmed === 1 ? "" : "s"} confirmado${result.confirmed === 1 ? "" : "s"} por el servidor`);
      else if (result.failed > 0) setNotice("Error de sincronización. Tus registros siguen en cola; toca Reintentar.");
      else setNotice("Todo lo cargado está confirmado por el servidor");
    } catch (error) {
      setNotice(`Error de sincronización: ${error instanceof Error ? error.message : "intenta nuevamente"}. Los registros siguen guardados localmente.`);
    } finally {
      syncing.current = false;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void loadLocalState<PersistedState>().then((state) => {
      if (!active) return;
      setOnline(navigator.onLine);
      if (state) {
        setActivities(state.activities ?? []);
        setMessages({ ...initialMessages, ...(state.messages ?? {}) });
      }
      if (navigator.onLine) void synchronize();
    }).catch(() => {
      if (!active) return;
      setNotice("No pudimos leer los datos anteriores; no se borró nada");
    });
    const connect = () => { setOnline(true); setNotice("Volvió internet. Reintentando la carga en cola…"); void synchronize(); };
    const disconnect = () => { setOnline(false); setNotice("Sin internet. Puedes seguir trabajando; cada carga quedará en cola."); };
    window.addEventListener("online", connect);
    window.addEventListener("offline", disconnect);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    return () => {
      active = false;
      window.removeEventListener("online", connect);
      window.removeEventListener("offline", disconnect);
    };
  }, [synchronize]);


  const space = spaces.find((item) => item.id === spaceId) ?? spaces[0];
  const availableAgents = agents.filter((agent) => agent.spaceId === spaceId);
  const agent = availableAgents.find((item) => item.id === agentId) ?? availableAgents[0];
  const spaceMessages = messages[spaceId] ?? [];
  const spaceActivities = activities.filter((activity) => activity.spaceId === spaceId).slice().reverse();
  const pendingSync = activities.filter((activity) => activity.syncStatus !== "confirmed").length;
  const totalToday = useMemo(
    () => spaceActivities.filter((item) => item.kind === "sale" || item.kind === "payment").reduce((sum, item) => sum + item.amountClp, 0),
    [spaceActivities],
  );

  function changeSpace(nextSpaceId: string) {
    const firstAgent = agents.find((item) => item.spaceId === nextSpaceId);
    setSpaceId(nextSpaceId);
    if (firstAgent) setAgentId(firstAgent.id);
    setDraft(null);
    setMenuOpen(false);
    setNotice("Cambiaste de espacio. Sus datos permanecen separados.");
  }

  function propose(next: Draft) {
    setDraft(next);
    setNotice("Revisa la ficha antes de guardar");
  }

  function send(event: FormEvent) {
    event.preventDefault();
    const text = composer.trim();
    if (!text) return;
    setMessages((current) => ({
      ...current,
      [spaceId]: [...(current[spaceId] ?? []), { id: id(), from: "person", body: text }],
    }));
    propose(inferDraft(text));
    setComposer("");
  }

  async function confirm() {
    if (!draft || !agent || saving) return;
    const amountClp = parseClp(draft.amount);
    if (!draft.description.trim() || amountClp <= 0) {
      setNotice("Falta una descripción y un monto mayor que cero");
      return;
    }
    if ((draft.kind === "credit" || draft.kind === "payment") && !draft.person.trim()) {
      setNotice("Indica quién recibió el fiado o hizo el abono");
      return;
    }
    setSaving(true);
    const receipt = id();
    const activity: Activity = {
      ...draft,
      id: id(),
      spaceId,
      amountClp,
      createdAt: new Date().toISOString(),
      receipt,
      syncStatus: "queued",
    };
    const nextActivities = [...activities, activity];
    const nextMessages = {
      ...messages,
      [spaceId]: [...(messages[spaceId] ?? []), {
        id: id(),
        from: "agent" as const,
        body: `${labels[draft.kind]} guardado localmente por ${formatClp(amountClp)}. Comprobante local ${receipt.slice(-8)}.`,
      }],
    };
    const command: ConfirmedCommand = {
      idempotency_key: receipt,
      proposal: {
        id: activity.id,
        space_id: spaceId,
        agent_assignment_id: agent.id,
        kind: draft.kind,
        description: draft.description.trim(),
        amount: amountClp,
        person: draft.person.trim() || null,
        risk: "amber",
      },
      confirmed_by: CONFIRMED_BY,
    };
    try {
      await enqueueLocalChange<PersistedState>({ activities: nextActivities, messages: nextMessages }, {
        id: receipt,
        spaceId,
        command,
        queuedAt: activity.createdAt,
      });
      setActivities(nextActivities);
      setMessages(nextMessages);
      setDraft(null);
      setNotice(
        !API_BASE
          ? "Guardado solo en este dispositivo · servidor de sincronización no configurado"
          : online
            ? "Guardado localmente · carga en cola"
            : "Guardado localmente · carga en cola hasta que vuelva internet",
      );
      if (online) void synchronize();
    } catch {
      setNotice("Error de guardado local: no se agregó el movimiento. Revisa el almacenamiento y vuelve a intentar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="shell">
      <aside className={`sidebar ${menuOpen ? "open" : ""}`} aria-label="Espacios y agentes">
        <div className="brand"><span className="brand-mark">R</span><span>rutbusiness</span></div>
        <button className="space-picker" type="button" onClick={() => setMenuOpen(false)}>
          <span><small>ESPACIO ACTIVO</small><strong>{space.name}</strong></span><span aria-hidden="true">⌄</span>
        </button>
        <div className="side-section">
          <p>ESPACIOS</p>
          {spaces.map((item) => (
            <button className={item.id === spaceId ? "side-item active" : "side-item"} key={item.id} onClick={() => changeSpace(item.id)}>
              <span className="space-dot" /> <span>{item.name}<small>{item.kind}</small></span>
            </button>
          ))}
          <button className="side-item quiet" type="button"><span aria-hidden="true">＋</span> Nuevo espacio</button>
        </div>
        <div className="side-section">
          <p>AGENTES EN ESTE ESPACIO</p>
          {availableAgents.map((item) => (
            <button className={item.id === agent?.id ? "side-item active" : "side-item"} key={item.id} onClick={() => { setAgentId(item.id); setMenuOpen(false); }}>
              <span className="agent-avatar">{item.name.charAt(0)}</span><span>{item.name}<small>{item.role}</small></span>
            </button>
          ))}
          <button className="side-item quiet" type="button"><span aria-hidden="true">＋</span> Crear agente</button>
        </div>
        <div className="connection"><span className={online ? "status-dot" : "status-dot offline"} />{online ? "Con internet" : "Trabajando sin internet"}<small>{pendingSync} en cola de carga</small></div>
      </aside>

      <section className="conversation" aria-labelledby="page-title">
        <header className="mobile-header">
          <button className="icon-button" onClick={() => setMenuOpen(!menuOpen)} aria-label="Abrir espacios y agentes">☰</button>
          <button className="mobile-space" onClick={() => setMenuOpen(!menuOpen)}><strong>{space.name}</strong><small>{agent?.name}</small></button>
          <button className="profile" aria-label="Abrir cuenta de María">MP</button>
        </header>

        <header className="conversation-head">
          <div><p className="eyebrow">{space.kind} · {agent?.role}</p><h1 id="page-title">{agent?.name}</h1></div>
          <div className="head-actions"><span className="privacy-note">Solo ve “{space.name}”</span><button className="profile" aria-label="Abrir cuenta de María">MP</button></div>
        </header>

        <div className="thread" aria-live="polite">
          {spaceMessages.map((message) => (
            <div className={`message ${message.from}`} key={message.id}>
              {message.from === "agent" && <span className="message-agent">{agent?.name}</span>}
              <p>{message.body}</p>
            </div>
          ))}
          {spaceActivities.map((activity) => (
            <article className={`sync-record ${activity.syncStatus}`} key={activity.id}>
              <strong>{labels[activity.kind]} · {formatClp(activity.amountClp)}</strong>
              {activity.syncStatus === "confirmed" && <span>Confirmado por servidor · recibo remoto {activity.remoteReceiptId?.slice(-8)}</span>}
              {activity.syncStatus === "queued" && <span>Guardado localmente · carga en cola</span>}
              {activity.syncStatus === "error" && <span>Error de sincronización: {activity.syncError ?? "no se pudo cargar"} <button type="button" onClick={() => void synchronize()}>Reintentar</button></span>}
            </article>
          ))}
          {spaceActivities.length === 0 && spaceMessages.length === 1 && (
            <section className="empty-state">
              <span className="agent-orbit" aria-hidden="true">R</span>
              <h2>¿Qué quieres hacer?</h2>
              <p>Escribe como hablas. Antes de guardar algo, siempre te mostraré lo que entendí.</p>
            </section>
          )}

          {draft && (
            <section className="proposal" aria-labelledby="proposal-title">
              <div className="proposal-head"><span>ENTENDÍ ESTO</span><span className="risk">Requiere tu confirmación</span></div>
              <h2 id="proposal-title">{labels[draft.kind]}</h2>
              <div className="proposal-grid">
                <label>Qué pasó<input value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
                <label>Monto en pesos<input inputMode="numeric" value={draft.amount} placeholder="$ 0" onChange={(event) => setDraft({ ...draft, amount: event.target.value })} /></label>
                {(draft.kind === "credit" || draft.kind === "payment") && <label>Persona<input value={draft.person} placeholder="Nombre" onChange={(event) => setDraft({ ...draft, person: event.target.value })} /></label>}
                <label>Medio<select value={draft.paymentMethod} onChange={(event) => setDraft({ ...draft, paymentMethod: event.target.value as Draft["paymentMethod"] })}><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option><option value="otro">Otro</option></select></label>
              </div>
              <p className="proposal-note">Esto es un registro interno; no es una boleta tributaria.</p>
              <div className="proposal-actions"><button className="secondary-button" onClick={() => setDraft(null)}>Cancelar</button><button className="primary-button" disabled={saving} onClick={confirm}>{saving ? "Guardando localmente…" : `Guardar ${labels[draft.kind].toLocaleLowerCase("es-CL")}`}</button></div>
            </section>
          )}
        </div>

        <div className="composer-zone">
          <div className="quick-actions" aria-label="Acciones rápidas">
            {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => <button key={kind} onClick={() => propose(emptyDraft(kind))}>＋ {labels[kind]}</button>)}
          </div>
          <form className="composer" onSubmit={send}>
            <button type="button" className="composer-icon" aria-label="Adjuntar foto del cuaderno">＋</button>
            <label className="sr-only" htmlFor="message">Cuéntame qué pasó</label>
            <textarea id="message" rows={1} value={composer} onChange={(event) => setComposer(event.target.value)} placeholder="Cuéntame qué pasó…" />
            <button type="button" className="composer-icon" aria-label="Hablar">◉</button>
            <button className="send-button" type="submit" aria-label="Enviar">↑</button>
          </form>
          <div className="save-status" role="status"><span className={online ? "status-dot" : "status-dot offline"} />{notice}<span>{totalToday > 0 ? `${formatClp(totalToday)} recibidos en este espacio` : "Tus espacios no mezclan datos"}</span></div>
        </div>
      </section>
      {menuOpen && <button className="backdrop" aria-label="Cerrar menú" onClick={() => setMenuOpen(false)} />}
    </main>
  );
}
