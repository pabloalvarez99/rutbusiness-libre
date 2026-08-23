"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import {
  createLocalBackup,
  isLocalRecoveryTargetEmpty,
  restoreValidatedLocalBackup,
  validateLocalBackup,
} from "./local-backup";
import type { ValidatedLocalBackup } from "./local-backup";
import { inferFinancialReview, parseClpInput } from "./financial-contract";
import type { InferredFinancialReview } from "./financial-contract";
import { SyncDrainScheduler } from "./sync-scheduler";
import { LocalUpgradeError } from "./local-migrations";
import { registerPwaUpgrade } from "./pwa-upgrade";
import type { PwaUpgradeController, PwaUpgradeState } from "./pwa-upgrade";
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
type Message = { id: string; from: "person" | "agent"; body: string; authorName?: string };
type AgentChange = { id: string; spaceId: string; assignmentId: string; syncStatus: SyncState; syncError?: string; remoteReceiptId?: string };
type PersistedState = { activities: Activity[]; messages: Record<string, Message[]>; agents: Agent[]; agentChanges: AgentChange[] };
type StudioDraft = { id: string; name: string; capabilities: Capability[]; maxCommandClp: string; maxCommands: string };
type DraftField = "kind" | "description" | "amount" | "person" | "paymentMethod";
type DraftErrors = Partial<Record<DraftField, string>>;
type DraftContext = { spaceId: string; assignmentId: string; messageScope: string };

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
  [agentScopeKey(spaces[0].id, seedAgents[0].id)]: [{ id: "welcome-feria", from: "agent", authorName: "Mi ayudante", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." }],
  [agentScopeKey(spaces[0].id, seedAgents[1].id)]: [{ id: "welcome-cobros", from: "agent", authorName: "Cobranzas", body: "Solo recordaré lo que conversemos para cobranzas dentro de esta asignación." }],
  [agentScopeKey(spaces[1].id, seedAgents[2].id)]: [{ id: "welcome-taller", from: "agent", authorName: "Ayudante del taller", body: "Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller." }],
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
  const [draftContext, setDraftContext] = useState<DraftContext | null>(null);
  const [draftErrors, setDraftErrors] = useState<DraftErrors>({});
  const [saving, setSaving] = useState(false);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState("Listo para trabajar");
  const [menuOpen, setMenuOpen] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioDraft, setStudioDraft] = useState<StudioDraft | null>(null);
  const [studioConfirming, setStudioConfirming] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupCandidate, setBackupCandidate] = useState<ValidatedLocalBackup | null>(null);
  const [backupTargetEmpty, setBackupTargetEmpty] = useState<boolean | null>(null);
  const [backupConfirmed, setBackupConfirmed] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupAnnouncement, setBackupAnnouncement] = useState("");
  const [backupSucceeded, setBackupSucceeded] = useState(false);
  const [upgradeState, setUpgradeState] = useState<PwaUpgradeState>({ phase: "idle", message: "", action: null });
  const [migrationReady, setMigrationReady] = useState(false);
  const upgradeControllerRef = useRef<PwaUpgradeController | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuCloseRef = useRef<HTMLButtonElement>(null);
  const studioCloseRef = useRef<HTMLButtonElement>(null);
  const backupCloseRef = useRef<HTMLButtonElement>(null);
  const backupFileRef = useRef<HTMLInputElement>(null);
  const studioReturnFocus = useRef<HTMLElement | null>(null);
  const backupReturnFocus = useRef<HTMLElement | null>(null);
  const restoreStudioFocus = useRef(false);
  const restoreMenuFocus = useRef(false);
  const restoreBackupFocus = useRef(false);
  const proposalReturnFocus = useRef<HTMLElement | null>(null);
  const pendingProposalFocus = useRef<HTMLElement | null>(null);
  const proposalTitleRef = useRef<HTMLHeadingElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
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
    const loadAndRegister = async () => {
      try {
        const state = await loadLocalState<PersistedState>();
        if (!active) return;
        setOnline(navigator.onLine);
        applyStoredState(state);
        setMigrationReady(true);
        // Register only after the sole migration owner proved its committed
        // journal. Registration/activation never participates in data writes.
        upgradeControllerRef.current = await registerPwaUpgrade({
          onState: (next) => { if (active) setUpgradeState(next); },
        });
        if (navigator.onLine) void synchronize();
      } catch (error) {
        if (!active) return;
        const message = error instanceof Error ? error.message : "No pudimos leer los datos anteriores; no se borró nada";
        setMigrationReady(false);
        setNotice("No pudimos abrir los datos anteriores; no se borró nada.");        setUpgradeState({
          phase: "blocked",
          message: error instanceof LocalUpgradeError ? message : `${message}. Conserva este dispositivo y vuelve a intentar.`,
          action: "retry",
        });
      }
    };
    void loadAndRegister();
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
    return () => {
      active = false;
      upgradeControllerRef.current?.dispose();
      upgradeControllerRef.current = null;
      channel?.close();
      window.removeEventListener("online", connect);
      window.removeEventListener("offline", disconnect);
    };
  }, [applyStoredState, synchronize]);

  useEffect(() => {
    if (menuOpen) window.requestAnimationFrame(() => menuCloseRef.current?.focus());
    else if (restoreMenuFocus.current) {
      restoreMenuFocus.current = false;
      menuTriggerRef.current?.focus();
    }
  }, [menuOpen]);

  useEffect(() => {
    if (studioOpen) window.requestAnimationFrame(() => studioCloseRef.current?.focus());
    else if (restoreStudioFocus.current) {
      restoreStudioFocus.current = false;
      studioReturnFocus.current?.focus();
    }
  }, [studioOpen]);

  useEffect(() => {
    if (backupOpen) window.requestAnimationFrame(() => backupCloseRef.current?.focus());
    else if (restoreBackupFocus.current) {
      restoreBackupFocus.current = false;
      backupReturnFocus.current?.focus();
    }
  }, [backupOpen]);

  useEffect(() => {
    if (!draft && pendingProposalFocus.current) {
      const target = pendingProposalFocus.current;
      pendingProposalFocus.current = null;
      target.focus();
    }
  }, [draft]);

  useEffect(() => {
    if (!menuOpen && !studioOpen && !backupOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (backupOpen && !backupBusy) {
        restoreBackupFocus.current = true;
        setBackupOpen(false);
      } else if (studioOpen) {
        restoreStudioFocus.current = true;
        setStudioOpen(false);
        setStudioConfirming(false);
      } else if (menuOpen) {
        restoreMenuFocus.current = true;
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [menuOpen, studioOpen, backupOpen, backupBusy]);

  const space = spaces.find((item) => item.id === spaceId) ?? spaces[0];
  const availableAgents = agents.filter((agent) => agent.spaceId === spaceId);
  const agent = availableAgents.find((item) => item.id === agentId) ?? availableAgents[0];
  const messageScope = agentScopeKey(spaceId, agent?.id ?? agentId);
  const spaceMessages = messages[messageScope] ?? [];
  const spaceActivities = activities
    .filter((activity) => activity.spaceId === spaceId && activity.agentAssignmentId === agent?.id)
    .slice()
    .reverse();
  const pendingSync = activities.filter((activity) => activity.syncStatus === "queued" || activity.syncStatus === "error").length
    + agentChanges.filter((change) => change.syncStatus === "queued" || change.syncStatus === "error").length;
  const totalToday = activities
    .filter((item) => item.spaceId === spaceId && (item.kind === "sale" || item.kind === "payment"))
    .reduce((sum, item) => sum + item.amountClp, 0);

  function focusProposal() {
    window.requestAnimationFrame(() => proposalTitleRef.current?.focus());
  }

  function blockContextChange() {
    setNotice("No se cambió de espacio ni de agente. Guarda o cancela la ficha abierta primero.");
    setMenuOpen(false);
    focusProposal();
  }

  function closeMenu() {
    if (menuOpen) restoreMenuFocus.current = true;
    setMenuOpen(false);
  }

  function currentLocalState(): PersistedState {
    return { activities, messages, agents, agentChanges };
  }

  function openBackup(returnFocus: HTMLElement) {
    if (draft) { blockContextChange(); return; }
    backupReturnFocus.current = menuOpen ? menuTriggerRef.current : returnFocus;
    restoreMenuFocus.current = false;
    setMenuOpen(false);
    setBackupCandidate(null);
    setBackupTargetEmpty(null);
    setBackupConfirmed(false);
    setBackupError(null);
    setBackupAnnouncement("");
    setBackupSucceeded(false);
    if (backupFileRef.current) backupFileRef.current.value = "";
    setBackupOpen(true);
  }

  function closeBackup() {
    if (backupBusy) return;
    restoreBackupFocus.current = true;
    setBackupOpen(false);
  }

  async function downloadBackup() {
    if (backupBusy) return;
    setBackupBusy(true);
    setBackupError(null);
    try {
      const exported = await createLocalBackup(CONFIRMED_BY, space, currentLocalState());
      const blob = new Blob([exported.contents], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = exported.filename;
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setBackupAnnouncement(`Exportación local lista para “${space.name}”. Guarda el archivo en un lugar privado.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo crear el archivo";
      setBackupError(`${message}. No se descargó ningún archivo; tus datos locales no cambiaron.`);
      setBackupAnnouncement("No se pudo completar la exportación local.");
    } finally {
      setBackupBusy(false);
    }
  }

  async function selectBackupFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setBackupCandidate(null);
    setBackupConfirmed(false);
    setBackupSucceeded(false);
    setBackupError(null);
    setBackupTargetEmpty(null);
    if (!file) return;
    setBackupBusy(true);
    setBackupAnnouncement("Validando el archivo completo…");
    try {
      const contents = await file.text();
      const [validated, empty] = await Promise.all([
        validateLocalBackup(contents, CONFIRMED_BY, space),
        isLocalRecoveryTargetEmpty(),
      ]);
      setBackupCandidate(validated);
      setBackupTargetEmpty(empty);
      setBackupAnnouncement(empty
        ? `Archivo válido para “${validated.preview.spaceName}”. Revisa el resumen antes de confirmar.`
        : "Archivo válido, pero este perfil ya contiene datos y no se puede restaurar ni combinar.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo validar el archivo";
      setBackupError(`${message}. Elige el archivo original o crea un perfil local nuevo y vacío; no se escribió nada.`);
      setBackupAnnouncement("Archivo rechazado. No se cambió ningún dato local.");
    } finally {
      setBackupBusy(false);
    }
  }

  async function restoreBackup() {
    if (!backupCandidate || !backupConfirmed || backupTargetEmpty !== true || backupBusy) return;
    setBackupBusy(true);
    setBackupError(null);
    setBackupAnnouncement("Restaurando todo en una sola transacción local…");
    try {
      const digest = await restoreValidatedLocalBackup(backupCandidate, {
        activities: [], messages: initialMessages, agents: seedAgents, agentChanges: [],
      });
      const stored = await loadLocalState<PersistedState>();
      applyStoredState(stored);
      const firstRestoredAgent = stored?.agents.find((candidate) => candidate.spaceId === spaceId);
      if (firstRestoredAgent) setAgentId(firstRestoredAgent.id);
      setBackupSucceeded(true);
      setBackupConfirmed(false);
      setBackupTargetEmpty(false);
      setNotice("Restore local completado y recargado. El digest lógico coincide con el archivo.");
      setBackupAnnouncement(`Restore completo. Checksum lógico ${digest.slice(0, 12)} verificado; no se usó la red.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo completar el restore";
      setBackupError(`${message} Revisa que el perfil siga vacío y vuelve a elegir el archivo; no se mezcla ni reemplaza historial.`);
      setBackupAnnouncement("El restore falló. No se publicó un estado parcial.");
    } finally {
      setBackupBusy(false);
    }
  }

  function changeSpace(nextSpaceId: string) {
    if (nextSpaceId === spaceId) { closeMenu(); return; }
    if (draft) { blockContextChange(); return; }
    const firstAgent = agents.find((item) => item.spaceId === nextSpaceId);
    setSpaceId(nextSpaceId);
    if (firstAgent) setAgentId(firstAgent.id);
    closeMenu();
    setNotice("Cambiaste de espacio. Sus datos permanecen separados.");
  }

  function changeAgent(nextAgentId: string) {
    if (nextAgentId === agent?.id) { closeMenu(); return; }
    if (draft) { blockContextChange(); return; }
    setAgentId(nextAgentId);
    closeMenu();
    setNotice("Cambiaste de agente. La conversación y sus registros mantienen su asignación original.");
  }

  function propose(next: Draft, returnFocus: HTMLElement | null): boolean {
    if (draft) {
      setNotice("Ya hay una ficha abierta. Guárdala o cancélala antes de empezar otra.");
      focusProposal();
      return false;
    }
    if (!agent) {
      setNotice("Este espacio no tiene una asignación disponible.");
      return false;
    }
    proposalReturnFocus.current = returnFocus;
    setDraft(next);
    setDraftContext({ spaceId, assignmentId: agent.id, messageScope });
    setDraftErrors({});
    setNotice("Revisa la ficha antes de guardar.");
    focusProposal();
    return true;
  }

  function updateDraft(patch: Partial<Draft>, field: DraftField) {
    if (!draft) return;
    setDraft({ ...draft, ...patch });
    setDraftErrors((current) => ({ ...current, [field]: undefined }));
  }

  function finishProposal(message: string) {
    pendingProposalFocus.current = proposalReturnFocus.current ?? composerRef.current;
    setDraft(null);
    setDraftContext(null);
    setDraftErrors({});
    setNotice(message);
  }

  function cancelProposal() {
    finishProposal("Ficha cancelada. No se guardó ningún registro.");
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = composer.trim();
    if (!text || !propose(inferFinancialReview(text), composerRef.current)) return;
    setMessages((current) => ({
      ...current,
      [messageScope]: [...(current[messageScope] ?? []), { id: id(), from: "person", body: text }],
    }));
    setComposer("");
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !draftContext || saving) return;
    const amountResult = parseClpInput(draft.amount);
    const errors: DraftErrors = {};
    if (!draft.kind) errors.kind = draft.kindIssue ?? "Elige el tipo de movimiento.";
    if (!draft.description.trim()) errors.description = "Describe qué pasó.";
    if (!amountResult.ok) errors.amount = draft.amountIssue ?? amountResult.error;
    if ((draft.kind === "credit" || draft.kind === "payment") && !draft.person.trim()) {
      errors.person = draft.kind === "credit" ? "Indica quién recibió el fiado." : "Indica quién hizo el abono.";
    }
    if (draft.kind && draft.kind !== "credit" && !draft.paymentMethod) errors.paymentMethod = "Elige el medio de pago.";
    const firstError = (["kind", "description", "amount", "person", "paymentMethod"] as DraftField[]).find((field) => errors[field]);
    if (firstError) {
      setDraftErrors(errors);
      setNotice("Revisa los campos indicados en la ficha.");
      window.requestAnimationFrame(() => document.getElementById(`proposal-${firstError}`)?.focus());
      return;
    }
    if (!draft.kind || !amountResult.ok) return;
    const proposalAgent = agents.find((candidate) => candidate.id === draftContext.assignmentId && candidate.spaceId === draftContext.spaceId);
    if (!proposalAgent || draftContext.spaceId !== spaceId || proposalAgent.id !== agent?.id) {
      setNotice("La ficha sigue ligada a su agente original. Vuelve a esa asignación para guardarla.");
      focusProposal();
      return;
    }
    const amountClp = amountResult.amount;
    const paymentMethod = draft.kind === "credit" ? null : draft.paymentMethod;
    if (draft.kind !== "credit" && !paymentMethod) return;
    setSaving(true);
    const receipt = id();
    const activity: Activity = {
      id: id(),
      spaceId: draftContext.spaceId,
      agentAssignmentId: draftContext.assignmentId,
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
      [draftContext.messageScope]: [...(messages[draftContext.messageScope] ?? []), {
        id: id(),
        from: "agent" as const,
        authorName: proposalAgent.name,
        body: `${labels[draft.kind]} guardado localmente por ${formatClp(amountClp)}. Comprobante local ${receipt.slice(-8)}.`,
      }],
    };
    const command: ConfirmedCommand = {
      idempotency_key: receipt,
      proposal: {
        id: activity.id,
        space_id: draftContext.spaceId,
        agent_assignment_id: draftContext.assignmentId,
        kind: draft.kind,
        description: activity.description,
        amount: amountClp,
        person: activity.person || null,
        payment_method: paymentMethod,
        risk: "amber",
      },
      confirmed_by: CONFIRMED_BY,
    };
    try {
      const committed = await enqueueLocalChange<PersistedState>({ activities: nextActivities, messages: nextMessages, agents, agentChanges }, {
        kind: "financial",
        id: receipt,
        spaceId: draftContext.spaceId,
        assignmentId: draftContext.assignmentId,
        command,
        queuedAt: activity.createdAt,
      });
      applyStoredState(committed);
      finishProposal(
        !API_BASE
          ? "Guardado solo en este dispositivo · servidor de sincronización no configurado."
          : online
            ? "Guardado localmente · carga en cola para subir al servidor."
            : "Guardado localmente · carga en cola hasta que vuelva internet.",
      );
      if (online) void synchronize();
    } catch {
      setNotice("Error de guardado local: no se agregó el movimiento. La ficha conserva tus valores para reintentar.");
    } finally {
      setSaving(false);
    }
  }

  function openStudio(existing: Agent | null) {
    if (draft) { blockContextChange(); return; }
    studioReturnFocus.current = menuOpen ? menuTriggerRef.current : document.activeElement as HTMLElement | null;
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

  function closeStudio() {
    restoreStudioFocus.current = true;
    setStudioOpen(false);
    setStudioConfirming(false);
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
    setNotice("Revisión de permisos y límites lista para confirmar.");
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
      [newScope]: [{ id: id(), from: "agent" as const, authorName: nextAgent.name, body: `Esta conversación y mis recuerdos pertenecen solo a “${nextAgent.name}” dentro de “${space.name}”.` }],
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
      closeStudio();
      setNotice(online ? "Control guardado localmente · aplicación en cola para el servidor." : "Control guardado localmente · se aplicará en el servidor cuando vuelva internet.");
      if (online) void synchronize();
    } catch {
      setNotice("No se guardó el control. Revisa el almacenamiento local y vuelve a intentar.");
    } finally {
      setSaving(false);
    }
  }

  async function handleUpgradeAction() {
    if (upgradeState.phase === "activating") return;
    try {
      const controller = upgradeControllerRef.current;
      if (!controller) {
        setUpgradeState({ phase: "activating", message: "Reintentando la verificación local…", action: null });
        const stored = await loadLocalState<PersistedState>();
        applyStoredState(stored);
        setMigrationReady(true);
        upgradeControllerRef.current = await registerPwaUpgrade({ onState: setUpgradeState });
        return;
      }
      if (upgradeState.action === "activate") await controller.activate();
      else if (upgradeState.action === "reload") await controller.reload();
      else await controller.retry();
    } catch (error) {
      setUpgradeState({
        phase: "blocked",
        message: `${error instanceof Error ? error.message : "No se pudo continuar"}. No se recargó ni se borró nada.`,
        action: "retry",
      });
    }
  }

  const reviewAmount = draft ? parseClpInput(draft.amount) : null;
  const studioMaxAmount = studioDraft ? parseClpInput(studioDraft.maxCommandClp) : null;
  const kindFeedback = draft ? draftErrors.kind ?? draft.kindIssue : undefined;
  const amountFeedback = draft
    ? draftErrors.amount ?? draft.amountIssue ?? (draft.amount && reviewAmount && !reviewAmount.ok ? reviewAmount.error : undefined)
    : undefined;

  return (
    <main className="shell">
      {upgradeState.phase !== "idle" && (
        <section
          className={`upgrade-notice ${upgradeState.phase}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          inert={menuOpen || studioOpen || backupOpen ? true : undefined}
        >
          <span>{upgradeState.message}</span>
          {upgradeState.action && <button type="button" onClick={() => void handleUpgradeAction()}>
            {upgradeState.action === "activate" ? "Preparar actualización" : upgradeState.action === "reload" ? "Recargar cuando termine" : "Volver a intentar"}
          </button>}
        </section>
      )}
      <aside
        id="mobile-navigation"
        className={`sidebar ${menuOpen ? "open" : ""}`}
        role={menuOpen ? "dialog" : "navigation"}
        aria-modal={menuOpen ? "true" : undefined}
        aria-labelledby="sidebar-title"
        inert={!migrationReady || studioOpen || backupOpen ? true : undefined}
      >
        <div className="sidebar-top">
          <div className="brand" id="sidebar-title"><span className="brand-mark" aria-hidden="true">R</span><span>rutbusiness · espacios y agentes</span></div>
          <button ref={menuCloseRef} className="icon-button sidebar-close" type="button" aria-label="Cerrar espacios y agentes" onClick={closeMenu}>×</button>
        </div>
        <div className="space-picker"><span><small>ESPACIO ACTIVO</small><strong>{space.name}</strong></span></div>
        <div className="side-section">
          <p>ESPACIOS</p>
          {spaces.map((item) => {
            const current = item.id === spaceId;
            return (
              <button className={current ? "side-item active" : "side-item"} type="button" key={item.id} aria-current={current ? "page" : undefined} onClick={() => changeSpace(item.id)}>
                <span className="space-dot" aria-hidden="true" /> <span>{item.name}<small>{item.kind}</small></span>
              </button>
            );
          })}
        </div>
        <div className="side-section">
          <p>AGENTES EN ESTE ESPACIO</p>
          {availableAgents.map((item) => {
            const current = item.id === agent?.id;
            return (
              <button className={current ? "side-item active" : "side-item"} type="button" key={item.id} aria-current={current ? "true" : undefined} onClick={() => changeAgent(item.id)}>
                <span className="agent-avatar" aria-hidden="true">{item.name.charAt(0)}</span><span>{item.name}<small>{item.role}</small></span>
              </button>
            );
          })}
          <button className="side-item quiet" type="button" onClick={() => openStudio(null)}><span aria-hidden="true">＋</span> Crear asignación</button>
        </div>
        <div className="backup-entry">
          <button className="side-item quiet backup-path" type="button" onClick={(event) => openBackup(event.currentTarget)}>
            <span aria-hidden="true">⇩</span><span>Respaldo local<small>Exportar o restaurar manualmente</small></span>
          </button>
        </div>
        <div className="connection"><span className={online ? "status-dot" : "status-dot offline"} aria-hidden="true" />{online ? "Con internet" : "Trabajando sin internet"}<small>{pendingSync} en cola para subir</small></div>
      </aside>

      <section className="conversation" aria-labelledby="page-title" inert={!migrationReady || menuOpen || studioOpen || backupOpen ? true : undefined}>
        <header className="mobile-header">
          <button
            ref={menuTriggerRef}
            className="mobile-nav-trigger"
            type="button"
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            aria-label={`${menuOpen ? "Cerrar" : "Abrir"} espacios y agentes. Espacio ${space.name}; agente ${agent?.name ?? "sin asignación"}`}
            onClick={() => menuOpen ? closeMenu() : setMenuOpen(true)}
          >
            <span className="menu-glyph" aria-hidden="true">☰</span>
            <span className="mobile-space"><strong>{space.name}</strong><small>{agent?.name}</small></span>
          </button>
          <button className="profile" type="button" onClick={() => openStudio(agent ?? null)} aria-label={`Controlar permisos de ${agent?.name ?? "este agente"}`}>⚙</button>
        </header>

        <header className="conversation-head">
          <div><p className="eyebrow">{space.kind} · {agent?.role}</p><h1 id="page-title">{agent?.name}</h1></div>
          <div className="head-actions"><span className="privacy-note">Solo ve “{space.name}”</span><button className="control-button" type="button" onClick={() => openStudio(agent ?? null)}>Controlar permisos</button></div>
        </header>

        <div className="thread">
          {spaceMessages.map((message) => (
            <div className={`message ${message.from}`} key={message.id}>
              {message.from === "agent" && <span className="message-agent">{message.authorName ?? "Agente de esta asignación"}</span>}
              <p>{message.body}</p>
            </div>
          ))}
          {spaceActivities.map((activity) => (
            <article className={`sync-record ${activity.syncStatus}`} key={activity.id}>
              <strong>{labels[activity.kind]} · {formatClp(activity.amountClp)}</strong>
              <span>{activity.kind === "credit" ? "Sin medio de pago: queda fiado" : `Medio de pago: ${activity.paymentMethod ?? "no registrado"}`}</span>
              {activity.syncStatus === "confirmed" && <span>Confirmado por servidor · recibo remoto {activity.remoteReceiptId?.slice(-8)}. Esto no es un respaldo.</span>}
              {activity.syncStatus === "queued" && <span>Guardado localmente · carga en cola para subir al servidor</span>}
              {activity.syncStatus === "error" && <span>Error al subir: {activity.syncError ?? "no se pudo conectar"} <button type="button" onClick={() => void synchronize()}>Reintentar carga</button></span>}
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
            <form className="proposal" aria-labelledby="proposal-title" aria-describedby="proposal-boundary" aria-busy={saving} onSubmit={(event) => void confirm(event)} noValidate>
              <div className="proposal-head"><span>REVISIÓN FINAL</span><span className="risk">Requiere tu confirmación</span></div>
              <h2 ref={proposalTitleRef} id="proposal-title" tabIndex={-1}>Confirma el movimiento exacto</h2>
              <div className="proposal-grid">
                <label htmlFor="proposal-kind">Tipo de movimiento</label>
                <div className="field-control">
                  <select id="proposal-kind" value={draft.kind ?? ""} aria-invalid={Boolean(draftErrors.kind)} aria-describedby={kindFeedback ? "proposal-kind-feedback" : undefined} onChange={(event) => {
                    const kind = event.target.value === "" ? null : event.target.value as IntentKind;
                    setDraft({ ...draft, kind, kindIssue: undefined, paymentMethod: kind === "credit" ? null : draft.kind === "credit" ? null : draft.paymentMethod });
                    setDraftErrors((current) => ({ ...current, kind: undefined, paymentMethod: undefined }));
                  }}>
                    <option value="">Elige el tipo</option>
                    {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => <option key={kind} value={kind}>{labels[kind]}</option>)}
                  </select>
                  {kindFeedback && <span className={draftErrors.kind ? "field-error" : "field-hint"} id="proposal-kind-feedback">{kindFeedback}</span>}
                </div>
                <label htmlFor="proposal-description">Qué pasó</label>
                <div className="field-control">
                  <input id="proposal-description" value={draft.description} aria-invalid={Boolean(draftErrors.description)} aria-describedby={draftErrors.description ? "proposal-description-error" : undefined} onChange={(event) => updateDraft({ description: event.target.value }, "description")} />
                  {draftErrors.description && <span className="field-error" id="proposal-description-error">{draftErrors.description}</span>}
                </div>
                <label htmlFor="proposal-amount">Monto en pesos</label>
                <div className="field-control">
                  <input id="proposal-amount" inputMode="numeric" value={draft.amount} placeholder="4500, 4.500 o 4 500" aria-invalid={Boolean(draftErrors.amount)} aria-describedby={amountFeedback ? "proposal-amount-feedback" : undefined} onChange={(event) => updateDraft({ amount: event.target.value, amountIssue: undefined }, "amount")} />
                  {amountFeedback && <span className={draftErrors.amount ? "field-error" : "field-hint"} id="proposal-amount-feedback">{amountFeedback}</span>}
                </div>
                {(draft.kind === "credit" || draft.kind === "payment") && <>
                  <label htmlFor="proposal-person">Persona</label>
                  <div className="field-control">
                    <input id="proposal-person" value={draft.person} placeholder="Nombre" aria-invalid={Boolean(draftErrors.person)} aria-describedby={draftErrors.person ? "proposal-person-error" : undefined} onChange={(event) => updateDraft({ person: event.target.value }, "person")} />
                    {draftErrors.person && <span className="field-error" id="proposal-person-error">{draftErrors.person}</span>}
                  </div>
                </>}
                {draft.kind === "credit" ? <>
                  <span className="field-label">Medio de pago</span>
                  <p className="field-readonly">No corresponde: queda fiado.</p>
                </> : <>
                  <label htmlFor="proposal-paymentMethod">Medio de pago</label>
                  <div className="field-control">
                    <select id="proposal-paymentMethod" value={draft.paymentMethod ?? ""} aria-invalid={Boolean(draftErrors.paymentMethod)} aria-describedby={draftErrors.paymentMethod ? "proposal-paymentMethod-error" : undefined} onChange={(event) => updateDraft({ paymentMethod: event.target.value ? event.target.value as PaymentMethod : null }, "paymentMethod")}><option value="">Elige el medio</option><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option><option value="otro">Otro</option></select>
                    {draftErrors.paymentMethod && <span className="field-error" id="proposal-paymentMethod-error">{draftErrors.paymentMethod}</span>}
                  </div>
                </>}
              </div>
              {draft.kind && reviewAmount?.ok && <p className="review-total"><span>SE GUARDARÁ EXACTAMENTE</span><strong>{labels[draft.kind]} · {formatClp(reviewAmount.amount)}</strong></p>}
              <p className="proposal-note" id="proposal-boundary">Este es un registro interno. Al guardar queda primero en este dispositivo. Si configuraste un servidor, luego se sube y el servidor confirma que lo guardó; esa confirmación no es un respaldo. No se emite ni se envía una boleta al SII.</p>
              <div className="proposal-actions"><button className="secondary-button" type="button" onClick={cancelProposal}>Cancelar sin guardar</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Guardando en este dispositivo…" : draft.kind && reviewAmount?.ok ? `Guardar ${labels[draft.kind].toLocaleLowerCase("es-CL")} por ${formatClp(reviewAmount.amount)}` : "Completa la revisión"}</button></div>
            </form>
          )}
        </div>

        <div className="composer-zone">
          <p className="sr-only" id="quick-help">Las opciones deshabilitadas requieren permiso del agente. Mientras haya una ficha abierta, primero debes guardarla o cancelarla.</p>
          <div className="quick-actions" aria-label="Crear una ficha rápida" aria-describedby="quick-help">
            {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => {
              const allowed = agent?.capabilities.includes(requiredCapability[kind]) ?? false;
              const unavailable = !allowed || Boolean(draft);
              const reason = !allowed ? "requiere activarlo en Control de agentes" : "termina primero la ficha abierta";
              return <button key={kind} type="button" disabled={unavailable} aria-label={unavailable ? `${labels[kind]} no disponible: ${reason}` : `Crear ficha de ${labels[kind].toLocaleLowerCase("es-CL")}`} onClick={(event) => propose(emptyDraft(kind), event.currentTarget)}>＋ {labels[kind]}</button>;
            })}
          </div>
          <form className="composer" onSubmit={send}>
            <label className="sr-only" htmlFor="message">Cuéntame qué pasó</label>
            <textarea ref={composerRef} id="message" rows={1} value={composer} disabled={Boolean(draft)} aria-describedby={draft ? "proposal-in-progress" : undefined} onChange={(event) => setComposer(event.target.value)} placeholder={draft ? "Termina la ficha abierta" : "Cuéntame qué pasó…"} />
            <button className="send-button" type="submit" disabled={Boolean(draft) || !composer.trim()} aria-label="Enviar y revisar">↑</button>
          </form>
          {draft && <p className="sr-only" id="proposal-in-progress">Hay una ficha abierta. Guárdala o cancélala antes de escribir otro movimiento.</p>}
          <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{notice}</p>
          <div className="save-status"><span className={online ? "status-dot" : "status-dot offline"} aria-hidden="true" /><span className="status-copy">{notice}</span><span>{totalToday > 0 ? `${formatClp(totalToday)} recibidos en este espacio` : "Tus espacios no mezclan datos"}</span></div>
        </div>
      </section>
      {studioOpen && studioDraft && (
        <div className="studio-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeStudio(); }}>
          <section className="agent-studio" role="dialog" aria-modal="true" aria-labelledby="studio-title" aria-describedby="studio-intro">
            <header className="studio-head">
              <div><p className="eyebrow">{space.name}</p><h2 id="studio-title">Control de agentes</h2></div>
              <button ref={studioCloseRef} className="icon-button" type="button" aria-label="Cerrar Control de agentes" onClick={closeStudio}>×</button>
            </header>
            <p className="studio-intro" id="studio-intro">Esta asignación solo vive en este espacio. Tú eliges qué puede proponer; Rust comprueba permisos y límites antes de guardar cada registro.</p>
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
              <section className="control-preview">
                <strong>Confirma el alcance</strong>
                <p>“{studioDraft.name.trim()}” podrá {studioDraft.capabilities.length ? roleFor(studioDraft.capabilities).toLocaleLowerCase("es-CL") : "conversar, pero no registrar movimientos"} solo en “{space.name}”.</p>
                <p>Cada registro tendrá un máximo de {studioMaxAmount?.ok ? formatClp(studioMaxAmount.amount) : "un monto válido"}; después de {studioDraft.maxCommands} registros, el kernel negará el siguiente con un recibo.</p>
                <p className="warning-copy">Quitar una opción revoca el permiso para todo comando nuevo, incluso si el cambio ocurre después de trabajar offline.</p>
              </section>
            )}
            {agentChanges.filter((change) => change.spaceId === spaceId && change.assignmentId === studioDraft.id).slice(-2).map((change) => (
              <p className={`control-status ${change.syncStatus}`} key={change.id}>
                {change.syncStatus === "confirmed" ? `Aplicado por el servidor · recibo ${change.remoteReceiptId?.slice(-8)}. No es un respaldo.` : change.syncStatus === "error" ? `Error al aplicar en el servidor: ${change.syncError}` : "Guardado localmente · aplicación en cola para el servidor"}
              </p>
            ))}
            <footer className="studio-actions">
              <button className="secondary-button" type="button" onClick={closeStudio}>Volver sin cambios</button>
              {studioConfirming
                ? <button className="primary-button" type="button" disabled={saving} onClick={() => void applyControl()}>{saving ? "Guardando…" : "Confirmar permisos y límites"}</button>
                : <button className="primary-button" type="button" onClick={previewControl}>Revisar antes de aplicar</button>}
            </footer>
          </section>
        </div>
      )}
      {backupOpen && (
        <div className="backup-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeBackup(); }}>
          <section className="backup-dialog" role="dialog" aria-modal="true" aria-labelledby="backup-title" aria-describedby="backup-intro backup-private">
            <header className="backup-head">
              <div><p className="eyebrow">Herramienta manual · {space.name}</p><h2 id="backup-title">Respaldo local</h2></div>
              <button ref={backupCloseRef} className="icon-button" type="button" disabled={backupBusy} aria-label="Cerrar Respaldo local" onClick={closeBackup}>×</button>
            </header>
            <p className="backup-intro" id="backup-intro">Descarga una copia de este espacio o restaura una copia en un perfil local nuevo y vacío. No es respaldo automático, nube ni sincronización entre dispositivos.</p>
            <p className="private-warning" id="backup-private"><strong>Archivo privado.</strong> Contiene información de tu negocio y conversaciones locales. No está cifrado: guárdalo donde solo tú puedas acceder.</p>

            <section className="backup-step" aria-labelledby="backup-export-title">
              <div><h3 id="backup-export-title">1. Exportar este espacio</h3><p>Se crea un JSON versionado con conteos y checksums SHA-256. No se envía por internet.</p></div>
              <button className="secondary-button" type="button" disabled={backupBusy} onClick={() => void downloadBackup()}>{backupBusy ? "Preparando…" : `Descargar copia de “${space.name}”`}</button>
            </section>

            <section className="backup-step restore-step" aria-labelledby="backup-restore-title">
              <div><h3 id="backup-restore-title">2. Restaurar manualmente</h3><p>Primero validamos el archivo completo. Nada se escribe durante esta revisión.</p></div>
              <label className="backup-file" htmlFor="backup-file">Elegir archivo JSON de respaldo
                <input ref={backupFileRef} id="backup-file" type="file" accept="application/json,.json" disabled={backupBusy || backupSucceeded} onChange={(event) => void selectBackupFile(event)} />
              </label>

              {backupCandidate && (
                <section className="backup-preview" aria-labelledby="backup-preview-title">
                  <h4 id="backup-preview-title">Vista previa validada</h4>
                  <dl>
                    <div><dt>Espacio</dt><dd>{backupCandidate.preview.spaceName}</dd></div>
                    <div><dt>Fecha del archivo</dt><dd>{new Intl.DateTimeFormat("es-CL", { dateStyle: "medium", timeStyle: "short" }).format(new Date(backupCandidate.preview.createdAt))}</dd></div>
                    <div><dt>Formato</dt><dd>{backupCandidate.preview.formatVersion}</dd></div>
                    <div><dt>Checksum</dt><dd className="checksum-ok">Correcto · SHA-256 completo</dd></div>
                    <div><dt>Contenido</dt><dd>{backupCandidate.preview.counts.activities} movimientos · {backupCandidate.preview.counts.agents} agentes · {backupCandidate.preview.counts.messages} mensajes · {backupCandidate.preview.counts.outbox} en cola</dd></div>
                  </dl>
                  {backupTargetEmpty === false && !backupSucceeded && <p className="backup-blocked">Este perfil ya contiene datos. Para proteger el historial, aquí no se puede sobrescribir ni combinar. Usa un perfil local nuevo y vacío.</p>}
                  {backupTargetEmpty === true && !backupSucceeded && (
                    <label className="restore-confirm"><input type="checkbox" checked={backupConfirmed} onChange={(event) => setBackupConfirmed(event.target.checked)} />
                      <span><strong>Confirmo el restore en este perfil vacío.</strong> Entiendo que esta acción solo publica el contenido del archivo; nunca reemplaza ni combina historial existente.</span>
                    </label>
                  )}
                  {backupSucceeded && <p className="backup-success" role="status">Restore completo: el estado se recargó y su digest lógico coincide con la fuente.</p>}
                </section>
              )}
              {backupError && <p className="backup-error" role="alert">{backupError}</p>}
              <p className="sr-only" role="status" aria-atomic="true">{backupAnnouncement}</p>
            </section>

            <footer className="backup-actions">
              <button className="secondary-button" type="button" disabled={backupBusy} onClick={closeBackup}>{backupSucceeded ? "Cerrar" : "Volver sin restaurar"}</button>
              {backupCandidate && !backupSucceeded && <button className="primary-button" type="button" disabled={backupBusy || backupTargetEmpty !== true || !backupConfirmed} onClick={() => void restoreBackup()}>{backupBusy ? "Restaurando en una transacción…" : `Restaurar “${backupCandidate.preview.spaceName}” sin mezclar historial`}</button>}
            </footer>
          </section>
        </div>
      )}
      {menuOpen && <div className="backdrop" aria-hidden="true" onMouseDown={closeMenu} />}
    </main>
  );
}
