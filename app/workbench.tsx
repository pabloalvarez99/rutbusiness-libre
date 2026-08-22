"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  acknowledgeAgentControl,
  acknowledgeDeniedOutboxItem,
  acknowledgeOutboxItem,
  enqueueLocalChange,
  listOutbox,
  loadLocalState,
  LOCAL_CHANGE_CHANNEL,
  markAgentControlError,
  markOutboxError,
} from "./local-store";
import { agentScopeKey } from "./agent-scope";
import { inferFinancialReview, parseClpInput } from "./financial-contract";
import type { InferredFinancialReview } from "./financial-contract";
import { SyncDrainScheduler } from "./sync-scheduler";
import {
  describeSyncOutcome,
  fetchJsonWithTimeout,
  RECONCILE_VERSION,
  validateAck,
  validateControlAck,
  validateDenialReceipt,
  validateReconciliation,
} from "./sync-contract";
import type {
  AgentControlOutboxItem,
  Capability,
  ConfirmedCommand,
  DenialReceipt,
  IntentKind,
  PaymentMethod,
  SyncAck,
} from "./sync-contract";
type Space = { id: string; name: string; kind: "negocio" | "proyecto" };
type SyncState = "queued" | "confirmed" | "error" | "denied";
type Agent = {
  id: string;
  name: string;
  role: string;
  spaceId: string;
  capabilities: Capability[];
  maxCommandClp: number;
  maxCommands: number;
  syncStatus: SyncState;
  syncError?: string;
  remoteReceiptId?: string;
  pendingChangeId?: string;
};
type Draft = InferredFinancialReview;
type Activity = {
  id: string;
  spaceId: string;
  agentAssignmentId: string;
  kind: IntentKind;
  description: string;
  amount: string;
  amountClp: number;
  person: string;
  paymentMethod: PaymentMethod | null;
  createdAt: string;
  receipt: string;
  syncStatus: SyncState;
  syncError?: string;
  remoteEventId?: string;
  remoteReceiptId?: string;
  remoteSequence?: number;
  remoteEvent?: SyncAck["accepted_event"];
  remoteReceipt?: SyncAck["receipt"];
  denialReceipt?: DenialReceipt;
};
type Message = { id: string; from: "person" | "agent"; body: string };
type AgentChange = { id: string; spaceId: string; assignmentId: string; syncStatus: SyncState; syncError?: string; remoteReceiptId?: string };
type PersistedState = { activities: Activity[]; messages: Record<string, Message[]>; agents: Agent[]; agentChanges: AgentChange[] };
type StudioDraft = { id: string; name: string; capabilities: Capability[]; maxCommandClp: string; maxCommands: string };

const spaces: Space[] = [
  { id: "0195f000-0000-7000-8000-000000000001", name: "Feria del sábado", kind: "negocio" },
  { id: "0195f000-0000-7000-8000-000000000002", name: "Taller de costuras", kind: "proyecto" },
];
const seedAgents: Agent[] = [
  { id: "0195f000-0000-7000-8000-000000000101", name: "Mi ayudante", role: "Ventas y gastos", spaceId: spaces[0].id, capabilities: ["record_sales", "record_expenses"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
  { id: "0195f000-0000-7000-8000-000000000102", name: "Cobranzas", role: "Fiados y abonos", spaceId: spaces[0].id, capabilities: ["record_credit", "record_payments"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
  { id: "0195f000-0000-7000-8000-000000000103", name: "Ayudante del taller", role: "Ventas y gastos", spaceId: spaces[1].id, capabilities: ["record_sales", "record_expenses"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
];
const capabilityCopy: Array<{ id: Capability; title: string; detail: string }> = [
  { id: "record_sales", title: "Anotar ventas", detail: "Puede guardar ventas confirmadas por ti." },
  { id: "record_credit", title: "Anotar fiados", detail: "Puede registrar quién queda debiendo." },
  { id: "record_payments", title: "Anotar abonos", detail: "Puede descontar pagos de una persona." },
  { id: "record_expenses", title: "Anotar gastos", detail: "Puede guardar salidas de dinero confirmadas." },
];
function roleFor(capabilities: Capability[]) {
  if (capabilities.length === 0) return "Sin permisos para registrar";
  return capabilityCopy.filter((item) => capabilities.includes(item.id)).map((item) => item.title.replace("Anotar ", "")).join(" y ");
}
const CONFIRMED_BY = "0195f000-0000-7000-8000-000000000201";
const configuredApiBase = process.env.NEXT_PUBLIC_SYNC_API_URL?.trim();
const API_BASE = configuredApiBase
  ? configuredApiBase.replace(/\/+$/, "")
  : process.env.NODE_ENV === "development"
    ? "http://127.0.0.1:8080"
    : null;
const requiredCapability: Record<IntentKind, Capability> = {
  sale: "record_sales", credit: "record_credit", payment: "record_payments", expense: "record_expenses",
};
const labels: Record<IntentKind, string> = {
  sale: "Venta",
  credit: "Fiado",
  payment: "Abono",
  expense: "Gasto",
};
const initialMessages: Record<string, Message[]> = {
  [agentScopeKey(spaces[0].id, seedAgents[0].id)]: [{ id: "welcome-feria", from: "agent", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." }],
  [agentScopeKey(spaces[0].id, seedAgents[1].id)]: [{ id: "welcome-cobros", from: "agent", body: "Solo recordaré lo que conversemos para cobranzas dentro de esta asignación." }],
  [agentScopeKey(spaces[1].id, seedAgents[2].id)]: [{ id: "welcome-taller", from: "agent", body: "Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller." }],
};

function id() {
  return crypto.randomUUID();
}

function formatClp(value: number) {
  return new Intl.NumberFormat("es-CL", { style: "currency", currency: "CLP", maximumFractionDigits: 0 }).format(value);
}

function emptyDraft(kind: IntentKind): Draft {
  return {
    kind,
    description: "",
    amount: "",
    person: "",
    paymentMethod: null,
  };
}

export function Workbench() {
  const [spaceId, setSpaceId] = useState(spaces[0].id);
  const [agentId, setAgentId] = useState(seedAgents[0].id);
  const [agents, setAgents] = useState<Agent[]>(seedAgents);
  const [agentChanges, setAgentChanges] = useState<AgentChange[]>([]);
  const [messages, setMessages] = useState<Record<string, Message[]>>(initialMessages);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [composer, setComposer] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState("Listo para trabajar");
  const [menuOpen, setMenuOpen] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioDraft, setStudioDraft] = useState<StudioDraft | null>(null);
  const [studioConfirming, setStudioConfirming] = useState(false);
  const applyStoredState = useCallback((stored: PersistedState | null) => {
    if (!stored) return;
    setActivities(stored.activities ?? []);
    setMessages({ ...initialMessages, ...(stored.messages ?? {}) });
    setAgents(stored.agents ?? seedAgents);
    setAgentChanges(stored.agentChanges ?? []);
  }, []);

  const runSyncPass = useCallback(async ({ renew }: { renew(): Promise<boolean> }) => {
    if (!API_BASE) return;
    setNotice("Cargando registros en cola…");
    let confirmedFinancial = 0;
    let confirmedControls = 0;
    let deniedFinancial = 0;
    let failed = 0;

    const items = await listOutbox();
    // One ordinal stream matters: a revocation must reach Rust before a later movement.
    for (const item of items) {
      if (!await renew()) {
        setNotice("Otra pestaña retomó la sincronización. Los cambios siguen protegidos en la cola local.");
        return;
      }
      try {
        const control = item.kind === "agent_control";
        const { response, body } = await fetchJsonWithTimeout(
          `${API_BASE}${control ? "/api/v1/agent-controls" : "/api/v1/commands"}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(item.command),
          },
          10_000,
        );
        // A suspended tab may resume after a newer owner took over. Its network
        // result is safe server-side but fenced from changing local state.
        if (!await renew()) {
          setNotice("Otra pestaña retomó la sincronización. Este resultado se verificará por idempotencia.");
          return;
        }
        if (control) {
          if (!response.ok) {
            const detail = body && typeof body === "object" && "error" in body ? String(body.error) : `HTTP ${response.status}`;
            throw new Error(detail);
          }
          if (await acknowledgeAgentControl<PersistedState>(item, validateControlAck(item, body))) confirmedControls += 1;
        } else if (!response.ok && body && typeof body === "object" && "denial_receipt" in body) {
          const receipt = validateDenialReceipt(item, body.denial_receipt);
          if (await acknowledgeDeniedOutboxItem<PersistedState>(item, receipt)) deniedFinancial += 1;
        } else {
          if (!response.ok) {
            const detail = body && typeof body === "object" && "error" in body ? String(body.error) : `HTTP ${response.status}`;
            throw new Error(detail);
          }
          if (await acknowledgeOutboxItem<PersistedState>(item, validateAck(item, body))) confirmedFinancial += 1;
        }
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : "No se pudo sincronizar";
        if (item.kind === "agent_control") await markAgentControlError<PersistedState>(item, message).catch(() => undefined);
        else await markOutboxError<PersistedState>(item, message).catch(() => undefined);
        break;
      }
    }

    const stored = await loadLocalState<PersistedState>();
    applyStoredState(stored);
    let reconciliationDiverged = false;
    let reconciliationFailed = false;
    for (const candidate of spaces) {
      const accepted = (stored?.activities ?? [])
        .filter((activity) => activity.spaceId === candidate.id && activity.syncStatus === "confirmed")
        .sort((left, right) => (left.remoteSequence ?? 0) - (right.remoteSequence ?? 0))
        .map((activity) => ({
          idempotency_key: activity.receipt,
          event_id: activity.remoteEventId,
          sequence: activity.remoteSequence,
          agent_assignment_id: activity.agentAssignmentId,
          kind: activity.kind,
          amount: activity.amountClp,
          payment_method: activity.paymentMethod ?? null,
        }));
      try {
        if (!await renew()) return;
        const { response, body } = await fetchJsonWithTimeout(
          `${API_BASE}/api/v1/spaces/${candidate.id}/reconciliation`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ protocol_version: RECONCILE_VERSION, accepted }),
          },
          10_000,
        );
        if (!await renew()) return;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const checked = validateReconciliation(candidate.id, accepted, body);
        if (checked.status === "diverged") reconciliationDiverged = true;
      } catch {
        reconciliationFailed = true;
      }
    }
    const pending = (await listOutbox()).length;
    setNotice(describeSyncOutcome({
      confirmedFinancial,
      confirmedControls,
      deniedFinancial,
      pending,
      failed,
      reconciliationDiverged,
      reconciliationFailed,
    }));
  }, [applyStoredState]);

  const scheduler = useMemo(() => new SyncDrainScheduler({
    profileId: CONFIRMED_BY,
    runPass: runSyncPass,
  }), [runSyncPass]);

  const synchronize = useCallback(async () => {
    if (!API_BASE) {
      setNotice("Sin servidor de sincronización configurado. Tus registros están guardados solo en este dispositivo.");
      return;
    }
    if (!navigator.onLine) return;
    await scheduler.request().catch((error) => {
      setNotice(`Error de sincronización: ${error instanceof Error ? error.message : "intenta nuevamente"}. La cola local permanece durable.`);
    });
  }, [scheduler]);

  useEffect(() => {
    let active = true;
    void loadLocalState<PersistedState>().then((state) => {
      if (!active) return;
      setOnline(navigator.onLine);
      applyStoredState(state);
      if (navigator.onLine) void synchronize();
    }).catch(() => {
      if (!active) return;
      setNotice("No pudimos leer los datos anteriores; no se borró nada");
    });
    const connect = () => { setOnline(true); setNotice("Volvió internet. Reintentando la carga en cola…"); void synchronize(); };
    const disconnect = () => { setOnline(false); setNotice("Sin internet. Puedes seguir trabajando; cada carga quedará en cola."); };
    window.addEventListener("online", connect);
    window.addEventListener("offline", disconnect);
    const channel = "BroadcastChannel" in window ? new BroadcastChannel(LOCAL_CHANGE_CHANNEL) : null;
    if (channel) channel.onmessage = (event: MessageEvent<unknown>) => {
      void loadLocalState<PersistedState>().then((stored) => {
        if (active) applyStoredState(stored);
      });
      const message = event.data;
      if (navigator.onLine && message && typeof message === "object" && "type" in message && message.type === "enqueue") void synchronize();
    };
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    return () => {
      active = false;
      channel?.close();
      window.removeEventListener("online", connect);
      window.removeEventListener("offline", disconnect);
    };
  }, [applyStoredState, synchronize]);


  const space = spaces.find((item) => item.id === spaceId) ?? spaces[0];
  const availableAgents = agents.filter((agent) => agent.spaceId === spaceId);
  const agent = availableAgents.find((item) => item.id === agentId) ?? availableAgents[0];
  const messageScope = agentScopeKey(spaceId, agent?.id ?? agentId);
  const spaceMessages = messages[messageScope] ?? [];
  const spaceActivities = activities.filter((activity) => activity.spaceId === spaceId).slice().reverse();
  const pendingSync = activities.filter((activity) => activity.syncStatus === "queued" || activity.syncStatus === "error").length
    + agentChanges.filter((change) => change.syncStatus === "queued" || change.syncStatus === "error").length;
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
      [messageScope]: [...(current[messageScope] ?? []), { id: id(), from: "person", body: text }],
    }));
    propose(inferFinancialReview(text));
    setComposer("");
  }

  async function confirm() {
    if (!draft || !agent || saving) return;
    if (!draft.kind) {
      setNotice("Elige el tipo de movimiento antes de guardar");
      return;
    }
    const amountResult = parseClpInput(draft.amount);
    if (!draft.description.trim()) {
      setNotice("Describe qué pasó antes de guardar");
      return;
    }
    if (!amountResult.ok) {
      setNotice(amountResult.error);
      return;
    }
    if ((draft.kind === "credit" || draft.kind === "payment") && !draft.person.trim()) {
      setNotice("Indica quién recibió el fiado o hizo el abono");
      return;
    }
    if (draft.kind !== "credit" && !draft.paymentMethod) {
      setNotice("Elige el medio de pago antes de guardar");
      return;
    }
    const amountClp = amountResult.amount;
    const paymentMethod = draft.kind === "credit" ? null : draft.paymentMethod;
    setSaving(true);
    const receipt = id();
    const activity: Activity = {
      id: id(),
      spaceId,
      agentAssignmentId: agent.id,
      kind: draft.kind,
      description: draft.description.trim(),
      amount: String(amountClp),
      amountClp,
      person: draft.person.trim(),
      paymentMethod,
      createdAt: new Date().toISOString(),
      receipt,
      syncStatus: "queued",
    };
    const nextActivities = [...activities, activity];
    const nextMessages = {
      ...messages,
      [messageScope]: [...(messages[messageScope] ?? []), {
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
        payment_method: paymentMethod,
        risk: "amber",
      },
      confirmed_by: CONFIRMED_BY,
    };
    try {
      const committed = await enqueueLocalChange<PersistedState>({ activities: nextActivities, messages: nextMessages, agents, agentChanges }, {
        kind: "financial",
        id: receipt,
        spaceId,
        assignmentId: agent.id,
        command,
        queuedAt: activity.createdAt,
      });
      applyStoredState(committed);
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

  function openStudio(existing: Agent | null) {
    const selected = existing;
    setStudioDraft(selected ? {
      id: selected.id,
      name: selected.name,
      capabilities: [...selected.capabilities],
      maxCommandClp: String(selected.maxCommandClp),
      maxCommands: String(selected.maxCommands),
    } : {
      id: id(), name: "", capabilities: [], maxCommandClp: "100000", maxCommands: "20",
    });
    setStudioConfirming(false);
    setStudioOpen(true);
    setMenuOpen(false);
  }

  function toggleCapability(capability: Capability) {
    if (!studioDraft) return;
    setStudioDraft({
      ...studioDraft,
      capabilities: studioDraft.capabilities.includes(capability)
        ? studioDraft.capabilities.filter((item) => item !== capability)
        : [...studioDraft.capabilities, capability],
    });
    setStudioConfirming(false);
  }

  function previewControl() {
    if (!studioDraft?.name.trim()) { setNotice("Ponle un nombre a esta asignación"); return; }
    const maxCommandResult = parseClpInput(studioDraft.maxCommandClp);
    const maxCommands = /^[1-9][0-9]*$/u.test(studioDraft.maxCommands) ? Number(studioDraft.maxCommands) : 0;
    if (!maxCommandResult.ok) { setNotice(`Máximo por registro: ${maxCommandResult.error}`); return; }
    if (!Number.isSafeInteger(maxCommands) || maxCommands <= 0) {
      setNotice("El número total de registros debe ser un entero mayor que cero");
      return;
    }
    setStudioConfirming(true);
  }

  async function applyControl() {
    if (!studioDraft || !studioConfirming || saving) return;
    const maxCommandResult = parseClpInput(studioDraft.maxCommandClp);
    const maxCommands = Number(studioDraft.maxCommands);
    if (!maxCommandResult.ok || !Number.isSafeInteger(maxCommands) || maxCommands <= 0) return;
    const maxCommandClp = maxCommandResult.amount;
    const changeId = id();
    const nextAgent: Agent = {
      id: studioDraft.id,
      name: studioDraft.name.trim(),
      role: roleFor(studioDraft.capabilities),
      spaceId,
      capabilities: studioDraft.capabilities,
      maxCommandClp,
      maxCommands,
      syncStatus: "queued",
      pendingChangeId: changeId,
    };
    const nextAgents = [...agents.filter((item) => !(item.id === nextAgent.id && item.spaceId === spaceId)), nextAgent];
    const change: AgentChange = { id: changeId, spaceId, assignmentId: nextAgent.id, syncStatus: "queued" };
    const nextChanges = [...agentChanges, change];
    const newScope = agentScopeKey(spaceId, nextAgent.id);
    const nextScopedMessages = messages[newScope] ? messages : {
      ...messages,
      [newScope]: [{ id: id(), from: "agent" as const, body: `Esta conversación y mis recuerdos pertenecen solo a “${nextAgent.name}” dentro de “${space.name}”.` }],
    };
    const outbox: AgentControlOutboxItem = {
      kind: "agent_control",
      id: changeId,
      spaceId,
      assignmentId: nextAgent.id,
      queuedAt: new Date().toISOString(),
      command: {
        idempotency_key: changeId,
        space_id: spaceId,
        agent_assignment_id: nextAgent.id,
        confirmed_by: CONFIRMED_BY,
        display_name: nextAgent.name,
        capabilities: nextAgent.capabilities,
        budget: { max_command_clp: maxCommandClp, max_commands: maxCommands },
      },
    };
    setSaving(true);
    try {
      const committed = await enqueueLocalChange<PersistedState>({ activities, messages: nextScopedMessages, agents: nextAgents, agentChanges: nextChanges }, outbox);
      applyStoredState(committed);
      setAgentId(nextAgent.id);
      setStudioOpen(false);
      setStudioConfirming(false);
      setNotice(online ? "Control guardado localmente · aplicación en cola" : "Control guardado localmente · se aplicará cuando vuelva internet");
      if (online) void synchronize();
    } catch {
      setNotice("No se guardó el control. Revisa el almacenamiento local y vuelve a intentar.");
    } finally {
      setSaving(false);
    }
  }

  const reviewAmount = draft ? parseClpInput(draft.amount) : null;
  const studioMaxAmount = studioDraft ? parseClpInput(studioDraft.maxCommandClp) : null;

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
          <button className="side-item quiet" type="button" onClick={() => openStudio(null)}><span aria-hidden="true">＋</span> Crear asignación</button>
        </div>
        <div className="connection"><span className={online ? "status-dot" : "status-dot offline"} />{online ? "Con internet" : "Trabajando sin internet"}<small>{pendingSync} en cola de carga</small></div>
      </aside>

      <section className="conversation" aria-labelledby="page-title">
        <header className="mobile-header">
          <button className="icon-button" onClick={() => setMenuOpen(!menuOpen)} aria-label="Abrir espacios y agentes">☰</button>
          <button className="mobile-space" onClick={() => setMenuOpen(!menuOpen)}><strong>{space.name}</strong><small>{agent?.name}</small></button>
          <button className="profile" type="button" onClick={() => openStudio(agent ?? null)} aria-label="Controlar permisos del agente">⚙</button>
        </header>

        <header className="conversation-head">
          <div><p className="eyebrow">{space.kind} · {agent?.role}</p><h1 id="page-title">{agent?.name}</h1></div>
          <div className="head-actions"><span className="privacy-note">Solo ve “{space.name}”</span><button className="control-button" type="button" onClick={() => openStudio(agent ?? null)}>Controlar permisos</button><button className="profile" aria-label="Abrir cuenta de María">MP</button></div>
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
              <span>{activity.kind === "credit" ? "Sin medio de pago (fiado)" : `Medio: ${activity.paymentMethod ?? "no registrado"}`}</span>
              {activity.syncStatus === "confirmed" && <span>Confirmado por servidor · recibo remoto {activity.remoteReceiptId?.slice(-8)}</span>}
              {activity.syncStatus === "queued" && <span>Guardado localmente · carga en cola</span>}
              {activity.syncStatus === "error" && <span>Error de sincronización: {activity.syncError ?? "no se pudo cargar"} <button type="button" onClick={() => void synchronize()}>Reintentar</button></span>}
              {activity.syncStatus === "denied" && <span>Rechazado por el kernel · {activity.syncError} · recibo {activity.denialReceipt?.id.slice(-8)}. Ajusta el control y crea un registro nuevo.</span>}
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
              <div className="proposal-head"><span>REVISIÓN FINAL</span><span className="risk">Requiere tu confirmación</span></div>
              <h2 id="proposal-title">Confirma el movimiento exacto</h2>
              <div className="proposal-grid">
                <label>Tipo de movimiento
                  <select value={draft.kind ?? ""} onChange={(event) => {
                    const kind = event.target.value === "" ? null : event.target.value as IntentKind;
                    setDraft({ ...draft, kind, kindIssue: undefined, paymentMethod: kind === "credit" ? null : draft.kind === "credit" ? null : draft.paymentMethod });
                  }}>
                    <option value="">Elige el tipo</option>
                    {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => <option key={kind} value={kind}>{labels[kind]}</option>)}
                  </select>
                  {(!draft.kind || draft.kindIssue) && <small className="field-error">{draft.kindIssue ?? "Elige el tipo de movimiento."}</small>}
                </label>
                <label>Qué pasó<input value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
                <label>Monto en pesos
                  <input inputMode="numeric" value={draft.amount} placeholder="4500, 4.500 o 4 500" onChange={(event) => setDraft({ ...draft, amount: event.target.value, amountIssue: undefined })} />
                  {(draft.amountIssue || (reviewAmount && !reviewAmount.ok)) && <small className="field-error">{draft.amountIssue ?? (reviewAmount && !reviewAmount.ok ? reviewAmount.error : "")}</small>}
                </label>
                {(draft.kind === "credit" || draft.kind === "payment") && <label>Persona<input value={draft.person} placeholder="Nombre" onChange={(event) => setDraft({ ...draft, person: event.target.value })} /></label>}
                {draft.kind === "credit"
                  ? <p className="field-readonly"><strong>Medio de pago</strong><span>No corresponde: queda fiado.</span></p>
                  : <label>Medio de pago<select value={draft.paymentMethod ?? ""} onChange={(event) => setDraft({ ...draft, paymentMethod: event.target.value as PaymentMethod })}><option value="">Elige el medio</option><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option><option value="otro">Otro</option></select>{!draft.paymentMethod && <small className="field-error">Elige el medio de pago.</small>}</label>}
              </div>
              {draft.kind && reviewAmount?.ok && <p className="review-total"><span>SE GUARDARÁ EXACTAMENTE</span><strong>{labels[draft.kind]} · {formatClp(reviewAmount.amount)}</strong></p>}
              <p className="proposal-note">Esto es un registro interno; no es una boleta tributaria.</p>
              <div className="proposal-actions"><button className="secondary-button" onClick={() => setDraft(null)}>Cancelar</button><button className="primary-button" disabled={saving} onClick={confirm}>{saving ? "Guardando localmente…" : draft.kind && reviewAmount?.ok ? `Guardar ${labels[draft.kind].toLocaleLowerCase("es-CL")} por ${formatClp(reviewAmount.amount)}` : "Completa la revisión"}</button></div>
            </section>
          )}
        </div>

        <div className="composer-zone">
          <div className="quick-actions" aria-label="Acciones rápidas">
            {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => {
              const allowed = agent?.capabilities.includes(requiredCapability[kind]) ?? false;
              return <button key={kind} disabled={!allowed} title={allowed ? undefined : "Actívalo en Control de agentes"} onClick={() => propose(emptyDraft(kind))}>＋ {labels[kind]}</button>;
            })}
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
      {studioOpen && studioDraft && (
        <div className="studio-backdrop" role="presentation">
          <section className="agent-studio" role="dialog" aria-modal="true" aria-labelledby="studio-title">
            <header className="studio-head">
              <div><p className="eyebrow">{space.name}</p><h2 id="studio-title">Control de agentes</h2></div>
              <button className="icon-button" type="button" aria-label="Cerrar Control de agentes" onClick={() => setStudioOpen(false)}>×</button>
            </header>
            <p className="studio-intro">Esta asignación solo vive en este espacio. Tú eliges qué puede proponer; Rust comprueba permisos y límites antes de guardar cada registro.</p>
            <label className="studio-name">Nombre de esta asignación<input value={studioDraft.name} onChange={(event) => { setStudioDraft({ ...studioDraft, name: event.target.value }); setStudioConfirming(false); }} /></label>
            <fieldset className="capability-list">
              <legend>¿Qué puede registrar?</legend>
              {capabilityCopy.map((capability) => (
                <label key={capability.id}>
                  <input type="checkbox" aria-label={capability.title} checked={studioDraft.capabilities.includes(capability.id)} onChange={() => toggleCapability(capability.id)} />
                  <span><strong>{capability.title}</strong><small>{capability.detail}</small></span>
                </label>
              ))}
            </fieldset>
            <fieldset className="budget-fields">
              <legend>Límites claros</legend>
              <label>Máximo por cada registro (pesos)<input inputMode="numeric" value={studioDraft.maxCommandClp} onChange={(event) => { setStudioDraft({ ...studioDraft, maxCommandClp: event.target.value }); setStudioConfirming(false); }} /></label>
              <label>Número total de registros<input inputMode="numeric" value={studioDraft.maxCommands} onChange={(event) => { setStudioDraft({ ...studioDraft, maxCommands: event.target.value }); setStudioConfirming(false); }} /></label>
            </fieldset>
            {studioConfirming && (
              <section className="control-preview" aria-live="polite">
                <strong>Confirma el alcance</strong>
                <p>“{studioDraft.name.trim()}” podrá {studioDraft.capabilities.length ? roleFor(studioDraft.capabilities).toLocaleLowerCase("es-CL") : "conversar, pero no registrar movimientos"} solo en “{space.name}”.</p>
                <p>Cada registro tendrá un máximo de {studioMaxAmount?.ok ? formatClp(studioMaxAmount.amount) : "un monto válido"}; después de {studioDraft.maxCommands} registros, el kernel negará el siguiente con un recibo.</p>
                <p className="warning-copy">Quitar una opción revoca el permiso para todo comando nuevo, incluso si el cambio ocurre después de trabajar offline.</p>
              </section>
            )}
            {agentChanges.filter((change) => change.spaceId === spaceId && change.assignmentId === studioDraft.id).slice(-2).map((change) => (
              <p className={`control-status ${change.syncStatus}`} key={change.id}>
                {change.syncStatus === "confirmed" ? `Aplicado por servidor · recibo ${change.remoteReceiptId?.slice(-8)}` : change.syncStatus === "error" ? `Error al aplicar: ${change.syncError}` : "Guardado localmente · aplicación en cola"}
              </p>
            ))}
            <footer className="studio-actions">
              <button className="secondary-button" type="button" onClick={() => setStudioOpen(false)}>Volver sin cambios</button>
              {studioConfirming
                ? <button className="primary-button" type="button" disabled={saving} onClick={() => void applyControl()}>{saving ? "Guardando…" : "Confirmar permisos y límites"}</button>
                : <button className="primary-button" type="button" onClick={previewControl}>Revisar antes de aplicar</button>}
            </footer>
          </section>
        </div>
      )}
      {menuOpen && <button className="backdrop" aria-label="Cerrar menú" onClick={() => setMenuOpen(false)} />}
    </main>
  );
}
