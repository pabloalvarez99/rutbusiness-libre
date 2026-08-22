"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { loadLocalState, persistLocalState } from "./local-store";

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
type Activity = Draft & { id: string; spaceId: string; amountClp: number; createdAt: string; receipt: string };
type Message = { id: string; from: "person" | "agent"; body: string };
type PersistedState = { activities: Activity[]; messages: Record<string, Message[]>; pendingSync: number };

const spaces: Space[] = [
  { id: "feria", name: "Feria del sábado", kind: "negocio" },
  { id: "costuras", name: "Taller de costuras", kind: "proyecto" },
];
const agents: Agent[] = [
  { id: "ayudante-feria", name: "Mi ayudante", role: "Ventas y caja", spaceId: "feria" },
  { id: "cobranzas", name: "Cobranzas", role: "Fiados y abonos", spaceId: "feria" },
  { id: "ayudante-taller", name: "Ayudante del taller", role: "Pedidos y gastos", spaceId: "costuras" },
];
const labels: Record<IntentKind, string> = {
  sale: "Venta",
  credit: "Fiado",
  payment: "Abono",
  expense: "Gasto",
};
const initialMessages: Record<string, Message[]> = {
  feria: [{ id: "welcome-feria", from: "agent", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." }],
  costuras: [{ id: "welcome-taller", from: "agent", body: "Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller." }],
};

function id(prefix: string) {
  return `${prefix}-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Date.now()}`;
}

function parseClp(value: string) {
  const digits = value.replace(/[^0-9]/g, "");
  return digits ? Number.parseInt(digits, 10) : 0;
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
  const [pendingSync, setPendingSync] = useState(0);
  const [composer, setComposer] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState("Listo para trabajar");
  const [menuOpen, setMenuOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    let active = true;
    void loadLocalState<PersistedState>().then((state) => {
      if (!active) return;
      setOnline(navigator.onLine);
      if (state) {
        setActivities(state.activities ?? []);
        setMessages({ ...initialMessages, ...(state.messages ?? {}) });
        setPendingSync(state.pendingSync ?? 0);
      }
      setHydrated(true);
    }).catch(() => {
      if (!active) return;
      setNotice("No pudimos leer los datos anteriores; no se borró nada");
      setHydrated(true);
    });
    const connect = () => { setOnline(true); setNotice("Volvió internet. Tus registros siguen guardados aquí."); };
    const disconnect = () => { setOnline(false); setNotice("Sin internet. Puedes seguir trabajando."); };
    window.addEventListener("online", connect);
    window.addEventListener("offline", disconnect);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    return () => {
      active = false;
      window.removeEventListener("online", connect);
      window.removeEventListener("offline", disconnect);
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const state: PersistedState = { activities, messages, pendingSync };
    void persistLocalState(state).catch(() => setNotice("Guardado de emergencia activo; revisaremos el almacenamiento"));
  }, [activities, hydrated, messages, pendingSync]);

  const space = spaces.find((item) => item.id === spaceId) ?? spaces[0];
  const availableAgents = agents.filter((agent) => agent.spaceId === spaceId);
  const agent = availableAgents.find((item) => item.id === agentId) ?? availableAgents[0];
  const spaceMessages = messages[spaceId] ?? [];
  const spaceActivities = activities.filter((activity) => activity.spaceId === spaceId).slice().reverse();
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
      [spaceId]: [...(current[spaceId] ?? []), { id: id("message"), from: "person", body: text }],
    }));
    propose(inferDraft(text));
    setComposer("");
  }

  function confirm() {
    if (!draft) return;
    const amountClp = parseClp(draft.amount);
    if (!draft.description.trim() || amountClp <= 0) {
      setNotice("Falta una descripción y un monto mayor que cero");
      return;
    }
    if ((draft.kind === "credit" || draft.kind === "payment") && !draft.person.trim()) {
      setNotice("Indica quién recibió el fiado o hizo el abono");
      return;
    }
    const receipt = id("recibo");
    const activity: Activity = { ...draft, id: id("movimiento"), spaceId, amountClp, createdAt: new Date().toISOString(), receipt };
    setActivities((current) => [...current, activity]);
    setPendingSync((count) => count + 1);
    setMessages((current) => ({
      ...current,
      [spaceId]: [...(current[spaceId] ?? []), {
        id: id("message"),
        from: "agent",
        body: `${labels[draft.kind]} guardado en este teléfono por ${formatClp(amountClp)}. Recibo ${receipt.slice(-8)}.`,
      }],
    }));
    setDraft(null);
    setNotice(online ? "Guardado aquí · pendiente de respaldo" : "Guardado aquí · se respaldará cuando vuelva internet");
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
        <div className="connection"><span className={online ? "status-dot" : "status-dot offline"} />{online ? "Con internet" : "Trabajando sin internet"}<small>{pendingSync} por respaldar</small></div>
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
              <div className="proposal-actions"><button className="secondary-button" onClick={() => setDraft(null)}>Cancelar</button><button className="primary-button" onClick={confirm}>Guardar {labels[draft.kind].toLocaleLowerCase("es-CL")}</button></div>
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
