"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  acknowledgeAgentControl,
  acknowledgeDeniedOutboxItem,
  acknowledgeOutboxItem,
  enqueueLocalChange,
  installSyntheticDemo,
  listOutbox,
  loadLocalState,
  LOCAL_CHANGE_CHANNEL,
  markAgentControlError,
  markOutboxError,
  markSyntheticDemoBackupExported,
  persistLocalState,
  resetSyntheticDemo,
} from "./local-store";
import { agentScopeKey } from "./agent-scope";
import {
  initialSuggestionState,
  requestAgentSuggestion,
  suggestionReducer,
  suggestionToDraft,
  suggestionWarnings,
} from "./agent-suggest";
import {
  createLocalBackup,
  isLocalRecoveryTargetEmpty,
  restoreValidatedLocalBackup,
  validateLocalBackup,
} from "./local-backup";
import type { ValidatedLocalBackup } from "./local-backup";
import { formatClp, inferFinancialReview, intentLabels as labels, parseClpInput, paymentLabels } from "./financial-contract";
import type { InferredFinancialReview } from "./financial-contract";
import {
  describeDenial,
  firstReviewError,
  paymentLine,
  recordedReceipt,
  reviewErrors,
} from "./financial-review";
import type { ReviewErrors, ReviewField } from "./financial-review";
import {
  adjustStudioDraft,
  agentControlOutbox,
  CAPABILITY_COPY,
  hireStudioDraft,
  parseStudioLimits,
  roleFor,
  STUDIO_ADJUST_ENTRY,
  STUDIO_BUDGET_LEGEND,
  STUDIO_CANCEL_ACTION,
  STUDIO_CAPABILITY_LEGEND,
  STUDIO_CLOSE_LABEL,
  STUDIO_HIRE_ENTRY,
  STUDIO_MAX_CLP_HINT,
  STUDIO_MAX_CLP_LABEL,
  STUDIO_MAX_COMMANDS_HINT,
  STUDIO_MAX_COMMANDS_LABEL,
  STUDIO_NAME_HINT,
  STUDIO_NAME_LABEL,
  STUDIO_PREVIEW_ACTION,
  studioConfirmCopy,
  studioDraftIssue,
  studioIntro,
  studioTitle,
} from "./agent-studio";
import type { StudioDraft } from "./agent-studio";
import {
  CONVERSATION_STARTERS,
  isEmptyConversation,
  summarizeDraft,
  threadEntries,
} from "./conversation";
import type { ConversationMessage } from "./conversation";
import {
  activitiesInSpace,
  agentsInSpace,
  blockedSpaceChangeNotice,
  catalogSpaces,
  emptySpaceDraft,
  enteredSpaceNotice,
  extraSpaces,
  messagesInSpace,
  SEED_SPACES,
  SPACE_ACTIVE_EYEBROW,
  SPACE_CREATE_ACTION,
  SPACE_CREATE_CANCEL,
  SPACE_CREATE_ENTRY,
  SPACE_CREATE_INTRO,
  SPACE_EMPTY_HINT,
  SPACE_HERE_LABEL,
  SPACE_KIND_COPY,
  SPACE_KIND_LEGEND,
  SPACE_LIST_LABEL,
  SPACE_NAME_HINT,
  SPACE_NAME_LABEL,
  spaceDraftIssue,
  spaceFromDraft,
  spaceKindLabel,
  visibleSpacesFor,
} from "./spaces";
import type { Space, SpaceDraft } from "./spaces";
import { SyncDrainScheduler } from "./sync-scheduler";
import { LocalUpgradeError } from "./local-migrations";
import { beginLocalOperation } from "./local-operation";
import {
  createLocalDateProjector,
  createLocalReportCsvExport,
  prepareAuthorizedLedger,
  projectPreparedLedger,
  reportSourceFromBrowserState,
} from "./local-report";
import type { LocalLedgerReport, LocalReportRow, PreparedLocalLedger } from "./local-report";
import {
  forwardLedgerPage,
  LEDGER_PAGE_SIZE,
  newestLedgerPage,
  newestLedgerPageFor,
} from "./ledger-pagination";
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
import {
  isSyntheticDemoSpace,
  SYNTHETIC_DEMO_AGENT_ID,
  SYNTHETIC_DEMO_GUIDED_SALE,
  SYNTHETIC_DEMO_LABEL,
  SYNTHETIC_DEMO_PROFILE,
  SYNTHETIC_DEMO_SPACE,
} from "./synthetic-demo";
import type { SyntheticDemoSession } from "./synthetic-demo";
import type {
  Capability,
  ConfirmedCommand,
  DenialReceipt,
  IntentKind,
  PaymentMethod,
  SyncAck,
} from "./sync-contract";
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
type DraftField = ReviewField;
type DraftErrors = ReviewErrors;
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
type Message = ConversationMessage;
type AgentChange = { id: string; spaceId: string; assignmentId: string; syncStatus: SyncState; syncError?: string; remoteReceiptId?: string };
type PersistedState = { activities: Activity[]; messages: Record<string, Message[]>; agents: Agent[]; agentChanges: AgentChange[]; spaces?: Space[]; syntheticDemo?: SyntheticDemoSession };
type DraftContext = { spaceId: string; assignmentId: string; messageScope: string; demoProposal: boolean };

const seedAgents: Agent[] = [
  { id: "0195f000-0000-7000-8000-000000000101", name: "Mi ayudante", role: "Ventas y gastos", spaceId: SEED_SPACES[0].id, capabilities: ["record_sales", "record_expenses"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
  { id: "0195f000-0000-7000-8000-000000000102", name: "Cobranzas", role: "Fiados y abonos", spaceId: SEED_SPACES[0].id, capabilities: ["record_credit", "record_payments"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
  { id: "0195f000-0000-7000-8000-000000000103", name: "Ayudante del taller", role: "Ventas y gastos", spaceId: SEED_SPACES[1].id, capabilities: ["record_sales", "record_expenses"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed" },
];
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
const initialMessages: Record<string, Message[]> = {
  [agentScopeKey(SEED_SPACES[0].id, seedAgents[0].id)]: [{ id: "welcome-feria", from: "agent", authorName: "Mi ayudante", body: "Hola, María. Cuéntame qué pasó en la feria y lo ordenamos juntas." }],
  [agentScopeKey(SEED_SPACES[0].id, seedAgents[1].id)]: [{ id: "welcome-cobros", from: "agent", authorName: "Cobranzas", body: "Solo recordaré lo que conversemos para cobranzas dentro de esta asignación." }],
  [agentScopeKey(SEED_SPACES[1].id, seedAgents[2].id)]: [{ id: "welcome-taller", from: "agent", authorName: "Ayudante del taller", body: "Este espacio está separado de la feria. Aquí podemos llevar pedidos y gastos del taller." }],
};

function id() {
  return crypto.randomUUID();
}

function formatCanonicalClp(value: string) {
  return formatClp(BigInt(value));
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
  const [spaceId, setSpaceId] = useState(SEED_SPACES[0].id);
  const spaceIdRef = useRef(spaceId);
  const [spaceCatalog, setSpaceCatalog] = useState<Space[]>(() => catalogSpaces());
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [spaceDraft, setSpaceDraft] = useState<SpaceDraft | null>(null);
  const [agentId, setAgentId] = useState(seedAgents[0].id);
  const [agents, setAgents] = useState<Agent[]>(seedAgents);
  const [agentChanges, setAgentChanges] = useState<AgentChange[]>([]);
  const [messages, setMessages] = useState<Record<string, Message[]>>(initialMessages);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [syntheticDemo, setSyntheticDemo] = useState<SyntheticDemoSession | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoResetConfirming, setDemoResetConfirming] = useState(false);
  const [demoResetConfirmed, setDemoResetConfirmed] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [composer, setComposer] = useState("");
  const [suggestState, dispatchSuggest] = useReducer(suggestionReducer, initialSuggestionState);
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
  const [reportOpen, setReportOpen] = useState(false);
  const [reportPhase, setReportPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [localReport, setLocalReport] = useState<LocalLedgerReport | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportAnnouncement, setReportAnnouncement] = useState("");
  const [reportExporting, setReportExporting] = useState(false);
  const [reportDateStart, setReportDateStart] = useState("");
  const [reportDateEnd, setReportDateEnd] = useState("");
  const [reportPayment, setReportPayment] = useState<"all" | PaymentMethod | "sin_medio">("all");
  const [reportEventType, setReportEventType] = useState<"all" | IntentKind>("all");
  const [reportAgentId, setReportAgentId] = useState<string | null>(null);
  const [reportTimeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [reportPage, setReportPage] = useState(0);
  const [reportPendingPage, setReportPendingPage] = useState(0);
  const [activityPage, setActivityPage] = useState(0);
  const [receiptFocusActivityId, setReceiptFocusActivityId] = useState<string | null>(null);
  const [upgradeState, setUpgradeState] = useState<PwaUpgradeState>({ phase: "idle", message: "", action: null });
  const [migrationReady, setMigrationReady] = useState(false);
  const upgradeControllerRef = useRef<PwaUpgradeController | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuCloseRef = useRef<HTMLButtonElement>(null);
  const studioCloseRef = useRef<HTMLButtonElement>(null);
  const backupCloseRef = useRef<HTMLButtonElement>(null);
  const backupFileRef = useRef<HTMLInputElement>(null);
  const reportCloseRef = useRef<HTMLButtonElement>(null);
  const studioReturnFocus = useRef<HTMLElement | null>(null);
  const backupReturnFocus = useRef<HTMLElement | null>(null);
  const reportReturnFocus = useRef<HTMLElement | null>(null);
  const restoreStudioFocus = useRef(false);
  const restoreMenuFocus = useRef(false);
  const restoreBackupFocus = useRef(false);
  const restoreReportFocus = useRef(false);
  const proposalReturnFocus = useRef<HTMLElement | null>(null);
  const pendingProposalFocus = useRef<HTMLElement | null>(null);
  const proposalTitleRef = useRef<HTMLHeadingElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const demoTitleRef = useRef<HTMLHeadingElement>(null);
  const demoResetTitleRef = useRef<HTMLHeadingElement>(null);
  const demoEntryRef = useRef<HTMLButtonElement>(null);
  const preparedLedgerRef = useRef<{
    activities: Activity[];
    agents: Agent[];
    spaceId: string;
    demoMode: boolean;
    prepared: PreparedLocalLedger;
  } | null>(null);
  const applyStoredState = useCallback((stored: PersistedState | null) => {
    setActivities(stored?.activities ?? []);
    setMessages({ ...initialMessages, ...(stored?.messages ?? {}) });
    const byScope = new Map(seedAgents.map((candidate) => [`${candidate.spaceId}:${candidate.id}`, candidate]));
    for (const candidate of stored?.agents ?? []) byScope.set(`${candidate.spaceId}:${candidate.id}`, candidate);
    setAgents([...byScope.values()]);
    setAgentChanges(stored?.agentChanges ?? []);
    setSpaceCatalog(catalogSpaces(stored?.spaces));
    setSyntheticDemo(stored?.syntheticDemo ?? null);
  }, []);

  const runSyncPass = useCallback(async ({ renew }: { renew(): Promise<boolean> }) => {
    if (!API_BASE) return;
    setNotice("Cargando registros en cola…");
    let confirmedFinancial = 0;
    let confirmedControls = 0;
    let deniedFinancial = 0;
    let failed = 0;

    // Synthetic commands are a local evaluation transport and are never
    // eligible for either network endpoint.
    const items = (await listOutbox()).filter((item) => !isSyntheticDemoSpace(item.spaceId));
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
    for (const candidate of SEED_SPACES) {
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
    const pending = (await listOutbox()).filter((item) => !isSyntheticDemoSpace(item.spaceId)).length;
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

  useEffect(() => {
    spaceIdRef.current = spaceId;
  }, [spaceId]);

  const synchronize = useCallback(async () => {
    if (isSyntheticDemoSpace(spaceIdRef.current)) {
      setNotice("Demostración local: estos datos ficticios no se envían por red.");
      return;
    }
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
        if (!active) return;
        applyStoredState(stored);
        if (isSyntheticDemoSpace(spaceIdRef.current) && !stored?.syntheticDemo) {
          setSpaceId(SEED_SPACES[0].id);
          setAgentId(seedAgents[0].id);
          setDraft(null);
          setDraftContext(null);
          setDemoResetConfirming(false);
          setNotice("La demostración fue restablecida en otra pestaña. Los demás espacios no cambiaron.");
        }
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
    if (reportOpen) window.requestAnimationFrame(() => reportCloseRef.current?.focus());
    else if (restoreReportFocus.current) {
      restoreReportFocus.current = false;
      reportReturnFocus.current?.focus();
    }
  }, [reportOpen]);

  const syntheticDemoGeneration = syntheticDemo?.generation;
  useEffect(() => {
    if (isSyntheticDemoSpace(spaceId) && syntheticDemoGeneration) window.requestAnimationFrame(() => demoTitleRef.current?.focus());
  }, [spaceId, syntheticDemoGeneration]);

  useEffect(() => {
    if (demoResetConfirming) window.requestAnimationFrame(() => demoResetTitleRef.current?.focus());
  }, [demoResetConfirming]);

  useEffect(() => {
    if (!draft && pendingProposalFocus.current) {
      const target = pendingProposalFocus.current;
      pendingProposalFocus.current = null;
      target.focus();
    }
  }, [draft]);

  useEffect(() => {
    if (!menuOpen && !studioOpen && !backupOpen && !reportOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (reportOpen && !reportExporting) {
        restoreReportFocus.current = true;
        setReportOpen(false);
      } else if (backupOpen && !backupBusy) {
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
  }, [menuOpen, studioOpen, backupOpen, backupBusy, reportOpen, reportExporting]);

  const demoMode = isSyntheticDemoSpace(spaceId) && syntheticDemo !== null;
  const space = demoMode ? SYNTHETIC_DEMO_SPACE : spaceCatalog.find((item) => item.id === spaceId) ?? SEED_SPACES[0];
  const visibleSpaces = visibleSpacesFor(spaceCatalog, demoMode, SYNTHETIC_DEMO_SPACE);
  const availableAgents = agentsInSpace(agents, space.id);
  const agent = availableAgents.find((item) => item.id === agentId) ?? availableAgents[0];
  const messageScope = agent ? agentScopeKey(space.id, agent.id) : "";
  const spaceMessages = messagesInSpace(messages, space.id, agent?.id);
  const activityAgentId = agent?.id;
  const scopedLedger = activitiesInSpace(activities, spaceId, activityAgentId);
  const activityHistory = newestLedgerPage(
    scopedLedger,
    (activity) => activity.spaceId === spaceId && activity.agentAssignmentId === activityAgentId,
    activityPage,
  );
  const spaceActivities = activityHistory.items;
  const conversation = threadEntries(spaceMessages, suggestState, agent?.name);
  const conversationLength = conversation.length;
  const emptyConversation = isEmptyConversation(spaceMessages, activityHistory.total);
  const reportLedgerPage = useMemo(
    () => forwardLedgerPage(localReport?.rows ?? [], reportPage),
    [localReport, reportPage],
  );
  const reportPendingLedgerPage = useMemo(
    () => forwardLedgerPage(localReport?.pendingRows ?? [], reportPendingPage),
    [localReport, reportPendingPage],
  );
  const reportTimestampFormatter = useMemo(() => new Intl.DateTimeFormat("es-CL", {
    dateStyle: "medium",
    timeStyle: "long",
    timeZone: reportTimeZone,
  }), [reportTimeZone]);
  const pendingSync = useMemo(() => {
    let count = 0;
    for (const activity of activities) {
      if (!isSyntheticDemoSpace(activity.spaceId) && (activity.syncStatus === "queued" || activity.syncStatus === "error")) count += 1;
    }
    for (const change of agentChanges) {
      if (!isSyntheticDemoSpace(change.spaceId) && (change.syncStatus === "queued" || change.syncStatus === "error")) count += 1;
    }
    return count;
  }, [activities, agentChanges]);
  const guidedDemoSaleSaved = useMemo(
    () => activities.some((activity) => activity.spaceId === SYNTHETIC_DEMO_SPACE.id
      && activity.receipt === SYNTHETIC_DEMO_GUIDED_SALE.receipt),
    [activities],
  );

  useEffect(() => {
    if (!reportOpen) {
      preparedLedgerRef.current = null;
      return;
    }
    let active = true;
    const controller = new AbortController();
    void Promise.resolve().then(async () => {
      if (!active) return;
      if (!reportDateStart || !reportDateEnd) {
        setReportPhase("error");
        setLocalReport(null);
        setReportError("Elige ambas fechas inclusivas. No se calcularon ni exportaron totales.");
        setReportAnnouncement("El informe local espera dos fechas explícitas; no se muestran totales.");
        return;
      }
      setReportPhase("loading");
      setReportError(null);
      setLocalReport(null);
      setReportPage(0);
      setReportPendingPage(0);
      setReportAnnouncement("Verificando el ledger económico aceptado y sus bindings…");
      try {
        const authorizedAgents = agents
          .filter((candidate) => candidate.spaceId === spaceId)
          .map((candidate) => ({ id: candidate.id, name: candidate.name }));
        const cached = preparedLedgerRef.current;
        const reusable = cached
          && cached.activities === activities
          && cached.agents === agents
          && cached.spaceId === spaceId
          && cached.demoMode === demoMode
          ? cached.prepared
          : null;
        let prepared = reusable;
        if (!prepared) {
          const outbox = await listOutbox();
          if (!active) return;
          const source = reportSourceFromBrowserState({
            state: { activities },
            outbox,
            spaceId,
            profileId: demoMode ? SYNTHETIC_DEMO_PROFILE.id : CONFIRMED_BY,
            authorizedAgents,
            synthetic: demoMode,
          });
          prepared = await prepareAuthorizedLedger({
            spaceId,
            synthetic: demoMode,
            authorizedAgents,
            ...source,
            execution: { signal: controller.signal },
          });
          if (!active) return;
          preparedLedgerRef.current = { activities, agents, spaceId, demoMode, prepared };
        }
        const derived = await projectPreparedLedger(prepared, {
          dateStart: reportDateStart,
          dateEnd: reportDateEnd,
          timeZone: reportTimeZone,
          paymentMethod: reportPayment,
          eventType: reportEventType,
          agentAssignmentId: reportAgentId,
        }, { signal: controller.signal });
        if (!active) return;
        setLocalReport(derived);
        setReportPhase("ready");
        setReportAnnouncement(derived.rows.length > 0
          ? `Informe actualizado. Ingresos ${formatCanonicalClp(derived.totals.incomeClp)}, salidas ${formatCanonicalClp(derived.totals.outflowClp)} y movimiento neto ${formatCanonicalClp(derived.totals.netClp)} en ${derived.rows.length} eventos aceptados.`
          : derived.pendingRows.length > 0
            ? "No hay eventos aceptados con estos filtros. Los registros pendientes se muestran aparte y no entran en los totales."
            : "No hay eventos aceptados ni pendientes visibles con estos filtros.");
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
        setReportPhase("error");
        setLocalReport(null);
        const message = error instanceof Error ? error.message : "No pudimos verificar el ledger local";
        setReportError(`${message}. No se calcularon ni exportaron totales.`);
        setReportAnnouncement("El informe local no está disponible; no se muestran ceros como evidencia.");
      }
    });
    return () => { active = false; controller.abort(); };
  }, [
    reportOpen, reportDateStart, reportDateEnd, reportTimeZone, reportPayment, reportEventType, reportAgentId,
    activities, agents, spaceId, demoMode,
  ]);

  useEffect(() => {
    if (!receiptFocusActivityId || reportOpen) return;
    let cancelled = false;
    const focusTarget = (attempt: number) => {
      if (cancelled) return;
      const target = document.getElementById(`receipt-history-${receiptFocusActivityId}`);
      if (!target && attempt < 10) {
        window.setTimeout(() => focusTarget(attempt + 1), 20);
        return;
      }
      if (!target) return;
      target.scrollIntoView({ block: "center", behavior: "auto" });
      target.focus({ preventScroll: true });
      setReceiptFocusActivityId(null);
    };
    const timeout = window.setTimeout(() => focusTarget(0), 0);
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [receiptFocusActivityId, reportOpen, agentId, activities]);

  // A chat that grows below the fold stops reading like a chat, so the newest turn stays
  // visible. An open ficha owns the view instead: focusProposal already scrolled to it.
  useEffect(() => {
    const thread = threadRef.current;
    if (!thread || draft) return;
    thread.scrollTop = thread.scrollHeight;
  }, [conversationLength, draft, messageScope]);

  function focusProposal() {
    window.requestAnimationFrame(() => proposalTitleRef.current?.focus());
  }

  function blockContextChange() {
    setNotice(blockedSpaceChangeNotice());
    setMenuOpen(false);
    focusProposal();
  }

  function closeMenu() {
    if (menuOpen) restoreMenuFocus.current = true;
    setMenuOpen(false);
  }

  function currentLocalState(): PersistedState {
    const extras = extraSpaces(spaceCatalog);
    return {
      activities, messages, agents, agentChanges,
      ...(extras.length ? { spaces: extras } : {}),
      ...(syntheticDemo ? { syntheticDemo } : {}),
    };
  }

  function stateWith(overrides: Partial<PersistedState>): PersistedState {
    return { ...currentLocalState(), ...overrides };
  }

  async function enterSyntheticDemo() {
    if (demoBusy) return;
    if (draft) { blockContextChange(); return; }
    setDemoBusy(true);
    setDemoError(null);
    try {
      const stored = await installSyntheticDemo<PersistedState>();
      applyStoredState(stored);
      setSpaceId(SYNTHETIC_DEMO_SPACE.id);
      setAgentId(SYNTHETIC_DEMO_AGENT_ID);
      setMenuOpen(false);
      restoreMenuFocus.current = false;
      setDemoResetConfirming(false);
      setDemoResetConfirmed(false);
      setNotice("Entraste a Datos ficticios / demostración. No se usará la red.");
      window.requestAnimationFrame(() => demoTitleRef.current?.focus());
    } catch (error) {
      setDemoError(error instanceof Error ? error.message : "No se pudo preparar la demostración local.");
      setNotice("No se inició la demostración; los espacios existentes no cambiaron.");
    } finally {
      setDemoBusy(false);
    }
  }

  function exitSyntheticDemo() {
    if (!demoMode) return;
    setSpaceId(SEED_SPACES[0].id);
    setAgentId(seedAgents[0].id);
    setDraft(null);
    setDraftContext(null);
    setDraftErrors({});
    setDemoResetConfirming(false);
    setDemoResetConfirmed(false);
    setNotice("Saliste de la demostración. Puedes retomarla; sus datos siguen aislados y locales.");
    window.requestAnimationFrame(() => (demoEntryRef.current ?? menuTriggerRef.current)?.focus());
  }

  function reviewGuidedDemoSale(returnFocus: HTMLElement) {
    propose({
      kind: "sale",
      description: SYNTHETIC_DEMO_GUIDED_SALE.description,
      amount: String(SYNTHETIC_DEMO_GUIDED_SALE.amountClp),
      person: "",
      paymentMethod: SYNTHETIC_DEMO_GUIDED_SALE.paymentMethod,
    }, returnFocus, true);
  }

  function beginDemoReset() {
    setDemoResetConfirming(true);
    setDemoResetConfirmed(false);
    setDemoError(null);
    window.requestAnimationFrame(() => demoResetTitleRef.current?.focus());
  }

  async function confirmDemoReset() {
    if (!syntheticDemo || !demoResetConfirmed || demoBusy) return;
    setDemoBusy(true);
    setDemoError(null);
    try {
      const result = await resetSyntheticDemo<PersistedState>(syntheticDemo.generation);
      if (result === "newer-session") {
        setDemoError("Otra pestaña ya inició una demostración nueva. No se borró esa sesión; vuelve a cargar antes de restablecer.");
        setNotice("No se restableció una sesión de demostración más nueva.");
        return;
      }
      const stored = await loadLocalState<PersistedState>();
      applyStoredState(stored);
      setSpaceId(SEED_SPACES[0].id);
      setAgentId(seedAgents[0].id);
      setDraft(null);
      setDraftContext(null);
      setDemoResetConfirming(false);
      setDemoResetConfirmed(false);
      setNotice(result === "reset"
        ? "Demostración restablecida. Solo se borró el espacio ficticio; los demás espacios siguen intactos."
        : "La demostración ya estaba restablecida. Los demás espacios siguen intactos.");
      window.requestAnimationFrame(() => demoEntryRef.current?.focus());
    } catch (error) {
      setDemoError(error instanceof Error ? error.message : "No se pudo restablecer la demostración.");
      setNotice("No se completó el restablecimiento; no se aplicó un borrado parcial.");
    } finally {
      setDemoBusy(false);
    }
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

  function openReport(returnFocus: HTMLElement) {
    if (draft) { blockContextChange(); return; }
    reportReturnFocus.current = menuOpen ? menuTriggerRef.current : returnFocus;
    restoreMenuFocus.current = false;
    setMenuOpen(false);
    setReportError(null);
    setLocalReport(null);
    setReportPhase("loading");
    setReportPayment("all");
    setReportEventType("all");
    setReportAgentId(null);
    const authorized = new Set(agents.filter((candidate) => candidate.spaceId === spaceId).map((candidate) => candidate.id));
    const projectLocalDate = createLocalDateProjector(reportTimeZone);
    let firstDate: string | null = null;
    let lastDate: string | null = null;
    for (const activity of activities) {
      if (activity.spaceId !== spaceId || !authorized.has(activity.agentAssignmentId)) continue;
      try {
        const date = projectLocalDate(activity.createdAt);
        if (firstDate === null || date < firstDate) firstDate = date;
        if (lastDate === null || date > lastDate) lastDate = date;
      } catch { /* The strict report will surface a visible source error. */ }
    }
    const today = projectLocalDate(new Date().toISOString());
    setReportDateStart(firstDate ?? today);
    setReportDateEnd(lastDate ?? today);
    setReportPage(0);
    setReportPendingPage(0);
    setReportAnnouncement("Abriendo el informe local y verificando sus registros fuente…");
    setReportOpen(true);
  }

  function closeReport() {
    if (reportExporting) return;
    restoreReportFocus.current = true;
    setReportOpen(false);
  }

  function downloadLocalFile(contents: string, filename: string, type: string) {
    const blob = new Blob([contents], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function downloadLocalReport() {
    if (!localReport || localReport.rows.length === 0 || reportExporting) return;
    setReportExporting(true);
    setReportError(null);
    const finishOperation = beginLocalOperation("backup");
    try {
      const exported = await createLocalReportCsvExport(localReport, {
        includeAssignmentFields: true,
        // Browser v1 does not bind a server confirmer into accepted events.
        includeConfirmerFields: false,
      }, { yieldEvery: 250 });
      downloadLocalFile(exported.csvContents, exported.csvFilename, "text/csv;charset=utf-8");
      downloadLocalFile(exported.manifestContents, exported.manifestFilename, "application/json;charset=utf-8");
      setReportAnnouncement(`CSV y manifest descargados. Digest lógico ${localReport.logicalDigest}.`);
      setNotice(demoMode
        ? `Informe local exportado con la marca ${SYNTHETIC_DEMO_LABEL}.`
        : "Informe local y manifest exportados en este dispositivo; no se usó la red.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo crear la exportación";
      setReportError(`${message}. No se descargó un informe parcial.`);
      setReportAnnouncement("La exportación falló; los datos locales no cambiaron.");
    } finally {
      finishOperation();
      setReportExporting(false);
    }
  }

  function drillDownToReceipt(target: Pick<LocalReportRow, "agentAssignmentId" | "localActivityId">) {
    restoreReportFocus.current = false;
    const targetPage = newestLedgerPageFor(
      activities,
      (activity) => activity.spaceId === spaceId && activity.agentAssignmentId === target.agentAssignmentId,
      (activity) => activity.id === target.localActivityId,
    );
    setActivityPage(targetPage ?? 0);
    setAgentId(target.agentAssignmentId);
    setReceiptFocusActivityId(target.localActivityId);
    setReportOpen(false);
    setNotice("Mostrando el comprobante y su contexto local inmutable.");
  }

  async function downloadBackup() {
    if (backupBusy) return;
    setBackupBusy(true);
    setBackupError(null);
    try {
      const profileId = demoMode ? SYNTHETIC_DEMO_PROFILE.id : CONFIRMED_BY;
      const exported = await createLocalBackup(profileId, space, currentLocalState());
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
      if (demoMode && syntheticDemo) {
        const stored = await markSyntheticDemoBackupExported<PersistedState>(syntheticDemo.generation);
        applyStoredState(stored);
        setNotice("Respaldo local de demostración exportado sin usar la red.");
        setBackupAnnouncement(`Exportación local lista: ${SYNTHETIC_DEMO_LABEL}. El archivo quedó marcado como demostración.`);
      } else {
        setBackupAnnouncement(`Exportación local lista para “${space.name}”. Guarda el archivo en un lugar privado.`);
      }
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
        validateLocalBackup(contents, demoMode ? SYNTHETIC_DEMO_PROFILE.id : CONFIRMED_BY, space),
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
      const restoredSpace = backupCandidate.bundle.space;
      const nextCatalog = catalogSpaces(stored?.spaces, isSyntheticDemoSpace(restoredSpace.id) ? [] : [restoredSpace]);
      setSpaceCatalog(nextCatalog);
      setSpaceId(restoredSpace.id);
      const firstRestoredAgent = stored?.agents.find((candidate) => candidate.spaceId === restoredSpace.id);
      setAgentId(firstRestoredAgent?.id ?? "");
      if (extraSpaces(nextCatalog).length) {
        await persistLocalState({
          activities: stored?.activities ?? [],
          messages: stored?.messages ?? initialMessages,
          agents: stored?.agents ?? seedAgents,
          agentChanges: stored?.agentChanges ?? [],
          spaces: extraSpaces(nextCatalog),
          ...(stored?.syntheticDemo ? { syntheticDemo: stored.syntheticDemo } : {}),
        }).catch(() => undefined);
      }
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
    const nextSpace = visibleSpaces.find((item) => item.id === nextSpaceId);
    const firstAgent = agentsInSpace(agents, nextSpaceId)[0];
    dispatchSuggest({ type: "dismissed" });
    setCreatingSpace(false);
    setSpaceDraft(null);
    setSpaceId(nextSpaceId);
    setAgentId(firstAgent?.id ?? "");
    setActivityPage(0);
    closeMenu();
    setNotice(enteredSpaceNotice(nextSpace?.name ?? spaceKindLabel("negocio")));
  }

  function beginCreateSpace() {
    if (demoMode) return;
    if (draft) { blockContextChange(); return; }
    setCreatingSpace(true);
    setSpaceDraft(emptySpaceDraft());
  }

  async function confirmCreateSpace() {
    if (demoMode || !spaceDraft || saving) return;
    if (draft) { blockContextChange(); return; }
    const issue = spaceDraftIssue(spaceDraft);
    if (issue) { setNotice(issue.error); return; }
    const created = spaceFromDraft(spaceDraft, id());
    const nextCatalog = catalogSpaces(spaceCatalog, [created]);
    const extras = extraSpaces(nextCatalog);
    dispatchSuggest({ type: "dismissed" });
    setSpaceCatalog(nextCatalog);
    setSpaceId(created.id);
    setAgentId("");
    setActivityPage(0);
    setCreatingSpace(false);
    setSpaceDraft(null);
    closeMenu();
    setNotice(enteredSpaceNotice(created.name, true));
    void persistLocalState({
      activities,
      messages,
      agents,
      agentChanges,
      spaces: extras,
      ...(syntheticDemo ? { syntheticDemo } : {}),
    }).catch(() => {
      setNotice("Entraste al espacio en esta pantalla, pero no quedó guardado en el dispositivo.");
    });
  }

  function changeAgent(nextAgentId: string) {
    if (nextAgentId === agent?.id) { closeMenu(); return; }
    if (draft) { blockContextChange(); return; }
    dispatchSuggest({ type: "dismissed" });
    setAgentId(nextAgentId);
    setActivityPage(0);
    closeMenu();
    setNotice("Cambiaste de agente. La conversación y sus registros mantienen su asignación original.");
  }

  function propose(next: Draft, returnFocus: HTMLElement | null, demoProposal = false): boolean {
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
    setDraftContext({ spaceId, assignmentId: agent.id, messageScope, demoProposal });
    setDraftErrors({});
    setNotice("Revisa la ficha antes de guardar.");
    focusProposal();
    return true;
  }

  function updateDraft(patch: Partial<Draft>, field: DraftField) {
    if (!draft) return;
    setDraft({ ...draft, ...patch });
    setDraftErrors((current) => ({ ...current, [field]: undefined }));
    dispatchSuggest({ type: "edited" });
  }

  function finishProposal(message: string, outcome: "accepted" | "rejected" = "rejected") {
    pendingProposalFocus.current = proposalReturnFocus.current ?? composerRef.current;
    setDraft(null);
    setDraftContext(null);
    setDraftErrors({});
    dispatchSuggest({ type: outcome });
    setNotice(message);
  }

  function cancelProposal() {
    finishProposal("Ficha cancelada. No se guardó ningún registro.");
  }

  function sayIt(scope: string, message: Omit<Message, "id" | "at">) {
    setMessages((current) => ({
      ...current,
      [scope]: [...(current[scope] ?? []), { ...message, id: id(), at: new Date().toISOString() }],
    }));
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = composer.trim();
    if (!text) return;
    // A message written by hand replaces whatever the model was still saying about the last one.
    dispatchSuggest({ type: "dismissed" });
    if (!propose(inferFinancialReview(text), composerRef.current)) return;
    sayIt(messageScope, { from: "person", body: text });
    setComposer("");
  }

  /** Writing the ficha by hand after a failed read: the message is already in the thread. */
  function writeByHand(text: string) {
    const pending = text.trim();
    if (!pending || draft) return;
    dispatchSuggest({ type: "dismissed" });
    propose(inferFinancialReview(pending), composerRef.current);
  }

  async function askSuggestion(returnFocus: HTMLElement | null, retryOf?: string) {
    const text = (retryOf ?? composer).trim();
    if (!text || draft || suggestState.phase === "loading") return;
    if (demoMode) {
      setNotice("La demostración ficticia no usa la red ni el modelo local.");
      return;
    }
    if (!agent) {
      setNotice("Este espacio no tiene una asignación disponible.");
      return;
    }
    const scope = { spaceId, assignmentId: agent.id, messageScope };
    const agentName = agent.name;
    dispatchSuggest({ type: "requested", message: text });
    // What the person said belongs in the thread before the model answers, and a retry
    // reuses the turn that is already there instead of repeating it.
    if (!retryOf) {
      sayIt(scope.messageScope, { from: "person", body: text });
      setComposer("");
    }
    setNotice("Le estoy pidiendo una lectura al modelo local de este equipo…");
    const outcome = await requestAgentSuggestion({
      baseUrl: API_BASE,
      spaceId: scope.spaceId,
      assignmentId: scope.assignmentId,
      userMessage: text,
    });
    if (scope.spaceId !== spaceId || scope.assignmentId !== agent.id) return;
    if (!outcome.ok) {
      dispatchSuggest({ type: "failed", error: outcome.error });
      setNotice(outcome.error);
      window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".suggest-retry")?.focus());
      return;
    }
    dispatchSuggest({ type: "suggested", suggestion: outcome.suggestion });
    if (!propose(suggestionToDraft(outcome.suggestion, text), returnFocus)) {
      dispatchSuggest({ type: "rejected" });
      return;
    }
    sayIt(scope.messageScope, {
      from: "agent",
      authorName: agentName,
      body: `${outcome.suggestion.explanation} Revisa la ficha: nada se guarda hasta que tú confirmes.`,
    });
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !draftContext || saving) return;
    const errors = reviewErrors(draft);
    const firstError = firstReviewError(errors);
    if (firstError) {
      setDraftErrors(errors);
      setNotice("Revisa los campos indicados en la ficha.");
      window.requestAnimationFrame(() => document.getElementById(`proposal-${firstError}`)?.focus());
      return;
    }
    const amountResult = parseClpInput(draft.amount);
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
    const demoGeneration = isSyntheticDemoSpace(draftContext.spaceId) ? syntheticDemo?.generation : undefined;
    if (isSyntheticDemoSpace(draftContext.spaceId)) {
      if (!demoGeneration) {
        setNotice("Esta sesión ficticia ya no está activa. No se guardó el registro.");
        return;
      }
      if (!proposalAgent.capabilities.includes(requiredCapability[draft.kind])) {
        setNotice("El agente ficticio no tiene ese permiso. Sus grants quedan aislados en la demostración.");
        return;
      }
      const usedCommands = activities.filter((candidate) => candidate.spaceId === draftContext.spaceId
        && candidate.agentAssignmentId === draftContext.assignmentId).length;
      if (amountClp > proposalAgent.maxCommandClp || usedCommands >= proposalAgent.maxCommands) {
        setNotice(`La propuesta supera el límite ficticio de ${formatClp(proposalAgent.maxCommandClp)} o ${proposalAgent.maxCommands} registros. No se guardó.`);
        return;
      }
      if (draftContext.demoProposal && guidedDemoSaleSaved) {
        finishProposal("La venta guiada ya tiene un comprobante append-only; no se duplicó.");
        return;
      }
    }
    setSaving(true);
    const receipt = draftContext.demoProposal ? SYNTHETIC_DEMO_GUIDED_SALE.receipt : id();
    const activity: Activity = {
      id: draftContext.demoProposal ? SYNTHETIC_DEMO_GUIDED_SALE.activityId : id(),
      spaceId: draftContext.spaceId,
      agentAssignmentId: draftContext.assignmentId,
      kind: draft.kind,
      description: draft.description.trim(),
      amount: String(amountClp),
      amountClp,
      person: draft.person.trim(),
      paymentMethod,
      createdAt: draftContext.demoProposal ? SYNTHETIC_DEMO_GUIDED_SALE.createdAt : new Date().toISOString(),
      receipt,
      syncStatus: "queued",
    };
    const nextActivities = [...activities, activity];
    const nextMessages = {
      ...messages,
      [draftContext.messageScope]: [...(messages[draftContext.messageScope] ?? []), {
        id: id(),
        at: new Date().toISOString(),
        from: "agent" as const,
        authorName: proposalAgent.name,
        body: recordedReceipt({
          kind: draft.kind,
          amountClp,
          person: activity.person,
          paymentMethod,
          receipt,
          synthetic: Boolean(demoGeneration),
        }),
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
      confirmed_by: demoGeneration ? SYNTHETIC_DEMO_PROFILE.id : CONFIRMED_BY,
    };
    try {
      const committed = await enqueueLocalChange<PersistedState>(stateWith({
        activities: nextActivities, messages: nextMessages,
      }), {
        kind: "financial",
        id: receipt,
        spaceId: draftContext.spaceId,
        assignmentId: draftContext.assignmentId,
        command,
        queuedAt: activity.createdAt,
        ...(demoGeneration ? { demoGeneration } : {}),
      });
      setActivityPage(0);
      applyStoredState(committed);
      finishProposal(
        demoGeneration
          ? `Venta ficticia guardada exactamente por ${formatClp(amountClp)} mediante ${paymentMethod ? paymentLabels[paymentMethod] : "queda fiado"}. Comprobante append-only listo; no se usó la red.`
          : !API_BASE
            ? "Guardado solo en este dispositivo · servidor de sincronización no configurado."
            : online
              ? "Guardado localmente · carga en cola para subir al servidor."
              : "Guardado localmente · carga en cola hasta que vuelva internet.",
        "accepted",
      );
      if (online && !demoGeneration) void synchronize();
    } catch {
      setNotice("Error de guardado local: no se agregó el movimiento. La ficha conserva tus valores para reintentar.");
    } finally {
      setSaving(false);
    }
  }

  function openStudio(existing: Agent | null) {
    if (demoMode) {
      setNotice("Los permisos ficticios son de solo lectura y no aparecen en espacios normales.");
      return;
    }
    if (draft) { blockContextChange(); return; }
    studioReturnFocus.current = menuOpen ? menuTriggerRef.current : document.activeElement as HTMLElement | null;
    setStudioDraft(existing ? adjustStudioDraft(existing) : hireStudioDraft(id()));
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
    if (!studioDraft) return;
    const issue = studioDraftIssue(studioDraft);
    if (issue) { setNotice(issue.error); return; }
    setStudioConfirming(true);
    setNotice("Revisa si lo dejarías así.");
  }

  async function applyControl() {
    if (!studioDraft || !studioConfirming || saving) return;
    const limits = parseStudioLimits(studioDraft.maxCommandClp, studioDraft.maxCommands);
    if (!studioDraft.name.trim() || !limits.ok) return;
    const { maxCommandClp, maxCommands } = limits;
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
    const outbox = agentControlOutbox({
      changeId,
      spaceId,
      assignmentId: nextAgent.id,
      confirmedBy: CONFIRMED_BY,
      displayName: nextAgent.name,
      capabilities: nextAgent.capabilities,
      maxCommandClp,
      maxCommands,
      queuedAt: new Date().toISOString(),
    });
    setSaving(true);
    try {
      const committed = await enqueueLocalChange<PersistedState>(stateWith({
        messages: nextScopedMessages, agents: nextAgents, agentChanges: nextChanges,
      }), outbox);
      applyStoredState(committed);
      setAgentId(nextAgent.id);
      closeStudio();
      setNotice(online ? "Límites guardados en este dispositivo · quedan en cola para el servidor." : "Límites guardados en este dispositivo · se aplican en el servidor cuando vuelva internet.");
      if (online) void synchronize();
    } catch {
      setNotice("No se guardaron los límites. Revisa el almacenamiento local y vuelve a intentar.");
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
  const studioConfirm = studioDraft ? studioConfirmCopy(studioDraft, space.name) : null;
  const kindFeedback = draft ? draftErrors.kind ?? draft.kindIssue : undefined;
  const amountFeedback = draft
    ? draftErrors.amount ?? draft.amountIssue ?? (draft.amount && reviewAmount && !reviewAmount.ok ? reviewAmount.error : undefined)
    : undefined;

  return (
    <main className={`shell ${demoMode ? "demo-mode" : ""}`}>
      {upgradeState.phase !== "idle" && (
        <section
          className={`upgrade-notice ${upgradeState.phase}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          inert={menuOpen || studioOpen || backupOpen || reportOpen ? true : undefined}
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
        inert={!migrationReady || studioOpen || backupOpen || reportOpen ? true : undefined}
      >
        <div className="sidebar-top">
          <div className="brand" id="sidebar-title"><span className="brand-mark" aria-hidden="true">R</span><span>Espacios y agentes</span></div>
          <button ref={menuCloseRef} className="icon-button sidebar-close" type="button" aria-label="Cerrar espacios y agentes" onClick={closeMenu}>×</button>
        </div>
        <div className="space-picker">
          <span>
            <small>{SPACE_ACTIVE_EYEBROW}</small>
            <strong>{space.name}</strong>
            <em>{spaceKindLabel(space.kind)}</em>
          </span>
        </div>
        <div className="side-section space-list">
          <p>{SPACE_LIST_LABEL}</p>
          {visibleSpaces.map((item) => {
            const current = item.id === spaceId;
            return (
              <button
                className={current ? "side-item space-item active" : "side-item space-item"}
                type="button"
                key={item.id}
                aria-current={current ? "page" : undefined}
                aria-label={current ? `${item.name}, ${spaceKindLabel(item.kind).toLocaleLowerCase("es-CL")}. ${SPACE_HERE_LABEL}` : `${item.name}, ${spaceKindLabel(item.kind).toLocaleLowerCase("es-CL")}`}
                onClick={() => changeSpace(item.id)}
              >
                <span className="space-dot" aria-hidden="true" />
                <span>
                  {item.name}
                  <small>{spaceKindLabel(item.kind)}</small>
                  {current && <b className="space-here">{SPACE_HERE_LABEL}</b>}
                </span>
              </button>
            );
          })}
          {!demoMode && !creatingSpace && (
            <button className="side-item quiet space-create-entry" type="button" onClick={beginCreateSpace}>
              <span aria-hidden="true">＋</span> {SPACE_CREATE_ENTRY}
            </button>
          )}
          {!demoMode && creatingSpace && spaceDraft && (
            <div className="space-create">
              <p className="space-create-intro">{SPACE_CREATE_INTRO}</p>
              <label htmlFor="space-name">{SPACE_NAME_LABEL}
                <input
                  id="space-name"
                  type="text"
                  value={spaceDraft.name}
                  autoComplete="off"
                  placeholder="Por ejemplo, Feria del sábado"
                  aria-describedby="space-name-hint"
                  onChange={(event) => setSpaceDraft({ ...spaceDraft, name: event.target.value })}
                />
                <small id="space-name-hint">{SPACE_NAME_HINT}</small>
              </label>
              <fieldset className="space-kind">
                <legend>{SPACE_KIND_LEGEND}</legend>
                {SPACE_KIND_COPY.map((kind) => (
                  <label key={kind.id} className={spaceDraft.kind === kind.id ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="space-kind"
                      value={kind.id}
                      checked={spaceDraft.kind === kind.id}
                      onChange={() => setSpaceDraft({ ...spaceDraft, kind: kind.id })}
                    />
                    <span>{kind.label}<small>{kind.hint}</small></span>
                  </label>
                ))}
              </fieldset>
              <div className="space-create-actions">
                <button className="secondary-button" type="button" onClick={() => { setCreatingSpace(false); setSpaceDraft(null); }}>{SPACE_CREATE_CANCEL}</button>
                <button className="primary-button" type="button" disabled={saving} onClick={() => void confirmCreateSpace()}>{saving ? "Abriendo…" : SPACE_CREATE_ACTION}</button>
              </div>
            </div>
          )}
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
          {!demoMode && <button className="side-item quiet" type="button" onClick={() => openStudio(null)}><span aria-hidden="true">＋</span> {STUDIO_HIRE_ENTRY}</button>}
        </div>
        <div className="backup-entry">
          {!demoMode && syntheticDemo && <button className="side-item quiet demo-resume" type="button" onClick={() => void enterSyntheticDemo()}>
            <span aria-hidden="true">◇</span><span>Continuar demostración<small>Datos ficticios aislados</small></span>
          </button>}
          <button className="side-item quiet report-path" type="button" onClick={(event) => openReport(event.currentTarget)}>
            <span aria-hidden="true">≡</span><span>Informes<small>Informe local del ledger aceptado</small></span>
          </button>
          <button className="side-item quiet backup-path" type="button" onClick={(event) => openBackup(event.currentTarget)}>
            <span aria-hidden="true">⇩</span><span>Respaldo local<small>{demoMode ? "Exportar datos ficticios" : "Exportar o restaurar manualmente"}</small></span>
          </button>
        </div>
        <div className="connection"><span className={demoMode ? "status-dot demo" : online ? "status-dot" : "status-dot offline"} aria-hidden="true" />{demoMode ? "Demostración sin red de datos" : online ? "Con internet" : "Trabajando sin internet"}<small>{demoMode ? SYNTHETIC_DEMO_LABEL : `${pendingSync} en cola para subir`}</small></div>
      </aside>

      <section className={`conversation ${demoMode ? "demo-active" : ""}`} aria-labelledby="page-title" inert={!migrationReady || menuOpen || studioOpen || backupOpen || reportOpen ? true : undefined}>
        {demoMode && <section className="demo-bar" aria-label="Modo de demostración activo">
          <span><strong>{SYNTHETIC_DEMO_LABEL}</strong><small>Espacio local aislado · no envía datos ni acredita cumplimiento tributario</small></span>
          <button type="button" onClick={exitSyntheticDemo}>Salir de la demostración</button>
        </section>}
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
            <span className="mobile-space"><strong>{space.name}</strong><small>{agent?.name ?? spaceKindLabel(space.kind)}</small></span>
          </button>
          {demoMode
            ? <button className="profile demo-mobile-exit" type="button" onClick={exitSyntheticDemo} aria-label="Salir de la demostración">×</button>
            : <button className="profile" type="button" onClick={() => openStudio(agent ?? null)} aria-label={`${STUDIO_ADJUST_ENTRY}: ${agent?.name ?? "este ayudante"}`}>
                {/* Drawn inline: an emoji cog renders in the system colour font and reads as a placeholder. */}
                <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h9M17 17h3" />
                  <circle cx="15" cy="7" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="15" cy="17" r="2" />
                </svg>
              </button>}
        </header>

        <header className="conversation-head">
          <div><p className="eyebrow">{spaceKindLabel(space.kind)}{agent?.role ? ` · ${agent.role}` : ""}</p><h1 id="page-title">{agent?.name ?? space.name}</h1></div>
          <div className="head-actions"><span className="privacy-note">Solo ve “{space.name}”</span>{!demoMode && agent && <button className="control-button" type="button" onClick={() => openStudio(agent)}>{STUDIO_ADJUST_ENTRY}</button>}</div>
        </header>

        <div className="thread" ref={threadRef}>
          {demoMode && syntheticDemo && (
            <section className="demo-walkthrough" aria-labelledby="demo-walkthrough-title">
              <header>
                <p className="eyebrow">Recorrido opcional · {guidedDemoSaleSaved ? syntheticDemo.backupExported ? "listo para restablecer" : "comprobante listo" : "orientación"}</p>
                <h2 ref={demoTitleRef} id="demo-walkthrough-title" tabIndex={-1}>Practica un resultado, sin datos reales</h2>
                <p>Perfil: <strong>{SYNTHETIC_DEMO_PROFILE.name}</strong>. Los nombres, UUID, fechas, productos, montos, pagos y comprobantes de este espacio fueron inventados para evaluación.</p>
              </header>
              <article className="demo-agent-proposal" aria-labelledby="demo-agent-proposal-title">
                <div>
                  <h3 id="demo-agent-proposal-title">Una propuesta acotada del agente</h3>
                  <p>Registrar “{SYNTHETIC_DEMO_GUIDED_SALE.description}” por <strong>{formatClp(SYNTHETIC_DEMO_GUIDED_SALE.amountClp)}</strong> mediante <strong>transferencia</strong>.</p>
                  <p className="demo-limits">Grant aislado: solo ventas · máximo {formatClp(agent?.maxCommandClp ?? 0)} por registro · presupuesto de {agent?.maxCommands ?? 0} registros ficticios.</p>
                </div>
                {!guidedDemoSaleSaved
                  ? <button className="primary-button demo-review-sale" type="button" disabled={Boolean(draft)} onClick={(event) => reviewGuidedDemoSale(event.currentTarget)}>Revisar venta ficticia exacta</button>
                  : <span className="demo-complete" role="status">Venta revisada y guardada</span>}
              </article>
              <ol className="demo-outcomes" aria-label="Resultados del recorrido">
                <li className="complete"><strong>Orientación</strong><span>Espacio y perfil marcados como ficticios.</span></li>
                <li className={guidedDemoSaleSaved ? "complete" : "current"} aria-current={!guidedDemoSaleSaved ? "step" : undefined}><strong>Venta exacta</strong><span>Revisa CLP entero y medio de pago antes de guardar.</span></li>
                <li className={guidedDemoSaleSaved ? "complete" : "pending"}><strong>Comprobante e historial</strong><span>Observa el recibo local append-only debajo.</span></li>
                <li className={syntheticDemo.backupExported ? "complete" : guidedDemoSaleSaved ? "current" : "pending"} aria-current={guidedDemoSaleSaved && !syntheticDemo.backupExported ? "step" : undefined}><strong>Respaldo local</strong><span>Exporta un JSON rotulado; no se sube.</span></li>
                <li className="pending"><strong>Salida o reset</strong><span>Puedes salir, retomar o borrar solo este espacio.</span></li>
              </ol>
              <div className="demo-actions">
                <button className="secondary-button demo-export" type="button" disabled={!guidedDemoSaleSaved || backupBusy} onClick={(event) => openBackup(event.currentTarget)}>{syntheticDemo.backupExported ? "Exportar otra copia ficticia" : "Exportar respaldo ficticio"}</button>
                {!demoResetConfirming && <button className="secondary-button demo-reset-start" type="button" onClick={beginDemoReset}>Restablecer esta demostración</button>}
              </div>
              {demoResetConfirming && <section className="demo-reset-confirm" aria-labelledby="demo-reset-title">
                <h3 ref={demoResetTitleRef} id="demo-reset-title" tabIndex={-1}>Confirma el reset exacto</h3>
                <p>Se borrará únicamente “{SYNTHETIC_DEMO_SPACE.name}”. Ningún otro espacio, agente o registro local se tocará.</p>
                <label><input type="checkbox" checked={demoResetConfirmed} onChange={(event) => setDemoResetConfirmed(event.target.checked)} /><span>Confirmo que quiero borrar solo los datos ficticios de esta demostración.</span></label>
                <div>
                  <button className="secondary-button" type="button" disabled={demoBusy} onClick={() => { setDemoResetConfirming(false); setDemoResetConfirmed(false); setDemoError(null); }}>Cancelar reset</button>
                  <button className="primary-button demo-reset-confirm-button" type="button" disabled={!demoResetConfirmed || demoBusy} onClick={() => void confirmDemoReset()}>{demoBusy ? "Restableciendo solo la demo…" : "Borrar solo esta demostración"}</button>
                </div>
              </section>}
              {demoError && <p className="demo-error" role="alert">{demoError}</p>}
              <p className="demo-boundary">Fuera de esta demo: fiado, impuestos/SII, custodia y gobernanza. Tampoco se simulan correcciones: el contrato reserva un evento compensatorio nuevo, nunca una mutación, pero ese comando público aún no existe.</p>
            </section>
          )}
          {conversation.map((entry) => {
            if (entry.kind === "message") {
              return (
                <article className={`message ${entry.from}`} key={entry.id}>
                  <p className="message-meta">
                    <span className="message-author">{entry.author}</span>
                    {entry.stamp && <time className="message-stamp" dateTime={entry.at}>{entry.stamp}</time>}
                  </p>
                  <p className="message-body">{entry.body}</p>
                </article>
              );
            }
            if (entry.kind === "thinking") {
              return (
                <article className="message agent thinking" key={entry.id} id={entry.id} tabIndex={-1} aria-busy="true">
                  <p className="message-meta"><span className="message-author">{entry.author}</span></p>
                  <p className="message-body">
                    <span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                    {entry.body}
                  </p>
                </article>
              );
            }
            return (
              <article className="message agent failed" key={entry.id}>
                <p className="message-meta"><span className="message-author">{entry.author}</span></p>
                <p className="message-body">{entry.body}</p>
                <p className="message-actions">
                  <button className="suggest-retry" type="button" disabled={Boolean(draft)} onClick={() => void askSuggestion(composerRef.current, entry.retryMessage)}>Volver a intentar</button>
                  <button className="suggest-by-hand" type="button" disabled={Boolean(draft)} onClick={() => writeByHand(entry.retryMessage)}>Escribir la ficha a mano</button>
                </p>
              </article>
            );
          })}
          {spaceActivities.map((activity) => (
            <article id={`receipt-history-${activity.id}`} className={`sync-record ${activity.syncStatus} ${demoMode ? "demo-receipt" : ""}`} key={activity.id} tabIndex={-1} aria-label={`Comprobante e historial de ${labels[activity.kind]} por ${formatClp(activity.amountClp)}`} data-demo-receipt={demoMode ? activity.receipt : undefined}>
              <strong>{formatClp(activity.amountClp)}</strong>
              <span>{labels[activity.kind]}{activity.person ? ` · ${activity.person}` : ""} · {paymentLine(activity.kind, activity.paymentMethod)}</span>
              <span>{activity.description}</span>
              {demoMode ? <>
                <span>Fecha ficticia: {new Intl.DateTimeFormat("es-CL", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(activity.createdAt))}</span>
                <span><strong>Comprobante local demo {activity.receipt.slice(-8)}</strong> · {SYNTHETIC_DEMO_LABEL}</span>
                <span>Historial local append-only: este registro no se edita y nunca se enviará por red.</span>
              </> : <>
                {activity.syncStatus === "confirmed" && <span>Confirmado por servidor · recibo remoto {activity.remoteReceiptId?.slice(-8)}. Esto no es un respaldo.</span>}
                {activity.syncStatus === "queued" && <span>Guardado localmente · carga en cola para subir al servidor</span>}
                {activity.syncStatus === "error" && <span>Error al subir: {activity.syncError ?? "no se pudo conectar"} <button type="button" onClick={() => void synchronize()}>Reintentar carga</button></span>}
                {activity.syncStatus === "denied" && <span>{activity.denialReceipt ? describeDenial(activity.denialReceipt) : "No quedó guardado. Ajusta el permiso o el límite en Control de agentes y crea un registro nuevo."}</span>}
              </>}
            </article>
          ))}
          {activityHistory.total > LEDGER_PAGE_SIZE && <nav className="ledger-pagination activity-pagination" aria-label="Páginas del historial de comprobantes">
            <span role="status" aria-live="polite">Mostrando {activityHistory.start}–{activityHistory.end} de {activityHistory.total} comprobantes, en bloques de hasta {LEDGER_PAGE_SIZE}.</span>
            <div>
              <button className="secondary-button" type="button" disabled={activityHistory.page === 0} onClick={() => {
                setActivityPage((page) => Math.max(0, page - 1));
                setNotice("Mostrando comprobantes más recientes; el foco permanece en la paginación.");
              }}>Comprobantes más recientes</button>
              <button className="secondary-button" type="button" disabled={activityHistory.page + 1 >= activityHistory.pages} onClick={() => {
                setActivityPage((page) => Math.min(activityHistory.pages - 1, page + 1));
                setNotice(`Cargando hasta ${LEDGER_PAGE_SIZE} comprobantes anteriores; no se ocultó ni eliminó historial.`);
              }}>Cargar {LEDGER_PAGE_SIZE} anteriores</button>
            </div>
          </nav>}
          {emptyConversation && (
            <section className="empty-state">
              <span className="agent-orbit" aria-hidden="true">R</span>
              <h2>¿Qué quieres hacer?</h2>
              {availableAgents.length === 0
                ? <p>{SPACE_EMPTY_HINT}</p>
                : <p>Aquí anotas las ventas y los gastos de {space.name}. Escribe como hablas. Antes de guardar algo, siempre te mostraré lo que entendí.</p>}
              {availableAgents.length > 0 && <>
              <p className="empty-lead">Por ejemplo, toca una frase y ajústala:</p>
              <ul className="empty-examples" aria-label="Frases para empezar">
                {CONVERSATION_STARTERS.map((starter) => (
                  <li key={starter}>
                    <button type="button" disabled={Boolean(draft)} onClick={() => {
                      setComposer(starter);
                      composerRef.current?.focus();
                      setNotice("Frase de ejemplo lista en el mensaje. Edítala y envíala o pide una sugerencia.");
                    }}>«{starter}»</button>
                  </li>
                ))}
              </ul>
              </>}
              {availableAgents.length === 0 && !demoMode && (
                <button className="secondary-button" type="button" onClick={() => openStudio(null)}>{STUDIO_HIRE_ENTRY}</button>
              )}
              <button ref={demoEntryRef} className="secondary-button demo-entry" type="button" disabled={demoBusy} onClick={() => void enterSyntheticDemo()}>{demoBusy ? "Preparando datos ficticios…" : syntheticDemo ? "Continuar con datos ficticios" : "Explorar con datos ficticios"}</button>
              <small>No crea cuentas, no usa datos reales y no envía información.</small>
              {demoError && <p className="demo-error" role="alert">{demoError}</p>}
            </section>
          )}

          {draft && (
            <form className="proposal" aria-labelledby="proposal-title" aria-describedby="proposal-boundary" aria-busy={saving} onSubmit={(event) => void confirm(event)} noValidate>
              <div className="proposal-head">
                <span>{suggestState.phase === "review" ? "BORRADOR SUGERIDO" : "REVISIÓN FINAL"}</span>
                <span className="risk">Requiere tu confirmación</span>
              </div>
              <h2 ref={proposalTitleRef} id="proposal-title" tabIndex={-1}>Confirma el movimiento exacto</h2>
              <div className="review-hero">
                <label htmlFor="proposal-amount">Monto en pesos</label>
                {draft.kind && reviewAmount?.ok && <p className="review-total"><span>SE GUARDARÁ EXACTAMENTE</span><strong>{labels[draft.kind]} · {formatClp(reviewAmount.amount)}</strong></p>}
                <input id="proposal-amount" className="review-amount" inputMode="numeric" value={draft.amount} placeholder="4500, 4.500 o 4 500" aria-invalid={Boolean(draftErrors.amount)} aria-describedby={amountFeedback ? "proposal-amount-feedback" : undefined} onChange={(event) => updateDraft({ amount: event.target.value, amountIssue: undefined }, "amount")} />
                {amountFeedback && <span className={draftErrors.amount ? "field-error" : "field-hint"} id="proposal-amount-feedback">{amountFeedback}</span>}
                <p className="proposal-summary">{summarizeDraft(draft)}</p>
              </div>
              {suggestState.phase === "review" && suggestState.suggestion && (
                <section className="suggestion-note" aria-labelledby="suggestion-note-title">
                  <p className="eyebrow" id="suggestion-note-title">
                    Sugerencia del modelo local «{suggestState.suggestion.model}» · confianza {Math.round(suggestState.suggestion.confidence * 100)}%
                    {suggestState.edited ? " · editada por ti" : ""}
                  </p>
                  <p>{suggestState.suggestion.explanation}</p>
                  <p className="suggestion-choice">Puedes aceptarla, editar cualquier campo o rechazarla. Nada se guarda hasta que confirmes.</p>
                  {suggestionWarnings(suggestState.suggestion).length > 0 && (
                    <ul className="suggestion-warnings">
                      {suggestionWarnings(suggestState.suggestion).map((warning) => <li key={warning}>{warning}</li>)}
                    </ul>
                  )}
                  <p className="suggestion-boundary">El modelo solo propone. Rust vuelve a comprobar permisos y límites cuando confirmas, igual que en cualquier otra ficha.</p>
                </section>
              )}
              <div className="proposal-grid">
                <label htmlFor="proposal-kind">Tipo de movimiento</label>
                <div className="field-control">
                  <select id="proposal-kind" value={draft.kind ?? ""} aria-invalid={Boolean(draftErrors.kind)} aria-describedby={kindFeedback ? "proposal-kind-feedback" : undefined} onChange={(event) => {
                    const kind = event.target.value === "" ? null : event.target.value as IntentKind;
                    setDraft({ ...draft, kind, kindIssue: undefined, paymentMethod: kind === "credit" ? null : draft.kind === "credit" ? null : draft.paymentMethod });
                    setDraftErrors((current) => ({ ...current, kind: undefined, paymentMethod: undefined }));
                    dispatchSuggest({ type: "edited" });
                  }}>
                    <option value="">Elige el tipo</option>
                    {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => <option key={kind} value={kind} disabled={demoMode && kind !== "sale"}>{labels[kind]}{demoMode && kind !== "sale" ? " · fuera de la demo" : ""}</option>)}
                  </select>
                  {kindFeedback && <span className={draftErrors.kind ? "field-error" : "field-hint"} id="proposal-kind-feedback">{kindFeedback}</span>}
                </div>
                <label htmlFor="proposal-description">Qué pasó</label>
                <div className="field-control">
                  <input id="proposal-description" value={draft.description} aria-invalid={Boolean(draftErrors.description)} aria-describedby={draftErrors.description ? "proposal-description-error" : undefined} onChange={(event) => updateDraft({ description: event.target.value }, "description")} />
                  {draftErrors.description && <span className="field-error" id="proposal-description-error">{draftErrors.description}</span>}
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
                    <select id="proposal-paymentMethod" value={draft.paymentMethod ?? ""} aria-invalid={Boolean(draftErrors.paymentMethod)} aria-describedby={draftErrors.paymentMethod ? "proposal-paymentMethod-error" : undefined} onChange={(event) => updateDraft({ paymentMethod: event.target.value ? event.target.value as PaymentMethod : null }, "paymentMethod")}><option value="">Elige el medio</option><option value="efectivo">{paymentLabels.efectivo}</option><option value="transferencia">{paymentLabels.transferencia}</option><option value="otro">{paymentLabels.otro}</option></select>
                    {draftErrors.paymentMethod && <span className="field-error" id="proposal-paymentMethod-error">{draftErrors.paymentMethod}</span>}
                  </div>
                </>}
              </div>
              <p className="proposal-note" id="proposal-boundary">{demoMode
                ? `Esta revisión pertenece a ${SYNTHETIC_DEMO_LABEL}. Se guarda solo en el espacio ficticio local, no llama servicios externos y no acredita cumplimiento tributario.`
                : "Este es un registro interno. Al guardar queda primero en este dispositivo. Si configuraste un servidor, luego se sube y el servidor confirma que lo guardó; esa confirmación no es un respaldo. No se emite ni se envía una boleta al SII."}</p>
              <div className="proposal-actions"><button className="secondary-button" type="button" onClick={cancelProposal}>{suggestState.phase === "review" ? "Rechazar la sugerencia" : "Cancelar sin guardar"}</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Guardando en este dispositivo…" : draft.kind && reviewAmount?.ok ? `Guardar ${labels[draft.kind].toLocaleLowerCase("es-CL")} por ${formatClp(reviewAmount.amount)}` : "Completa la revisión"}</button></div>
            </form>
          )}
        </div>

        <div className="composer-zone">
          <p className="sr-only" id="quick-help">Las opciones deshabilitadas requieren permiso del agente. Mientras haya una ficha abierta, primero debes guardarla o cancelarla.</p>
          <div className="quick-actions" aria-label="Crear una ficha rápida" aria-describedby="quick-help">
            {(["sale", "credit", "payment", "expense"] as IntentKind[]).map((kind) => {
              const allowed = agent?.capabilities.includes(requiredCapability[kind]) ?? false;
              const unavailable = !allowed || Boolean(draft);
              const reason = !allowed ? demoMode ? "está fuera de esta demostración acotada" : "requiere permitirlo en este ayudante" : "termina primero la ficha abierta";
              return <button key={kind} type="button" disabled={unavailable} aria-label={unavailable ? `${labels[kind]} no disponible: ${reason}` : `Crear ficha de ${labels[kind].toLocaleLowerCase("es-CL")}`} onClick={(event) => propose(emptyDraft(kind), event.currentTarget)}>＋ {labels[kind]}</button>;
            })}
          </div>
          <form className="composer" onSubmit={send}>
            <label className="sr-only" htmlFor="message">Cuéntame qué pasó</label>
            <textarea
              ref={composerRef}
              id="message"
              rows={1}
              value={composer}
              disabled={Boolean(draft) || suggestState.phase === "loading"}
              aria-describedby={draft ? "proposal-in-progress" : undefined}
              onChange={(event) => setComposer(event.target.value)}
              placeholder={draft ? "Termina la ficha abierta" : suggestState.phase === "loading" ? "El modelo local está leyendo…" : "Cuéntame qué pasó…"}
            />
            <button
              className="suggest-button"
              type="button"
              disabled={Boolean(draft) || !composer.trim() || suggestState.phase === "loading" || demoMode}
              aria-busy={suggestState.phase === "loading" ? true : undefined}
              aria-label={demoMode
                ? "Sugerir ficha no disponible: la demostración ficticia no usa la red"
                : suggestState.phase === "loading"
                  ? "Leyendo el modelo local de este equipo"
                  : "Sugerir una ficha con el modelo local de este equipo"}
              onClick={(event) => void askSuggestion(event.currentTarget)}
            >{suggestState.phase === "loading" ? "Leyendo…" : "Sugerir"}</button>
            <button className="send-button" type="submit" disabled={Boolean(draft) || !composer.trim() || suggestState.phase === "loading"} aria-label="Enviar y revisar">↑</button>
          </form>
          {draft && <p className="sr-only" id="proposal-in-progress">Hay una ficha abierta. Guárdala o cancélala antes de escribir otro movimiento.</p>}
          <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{notice}</p>
          <div className="save-status"><span className={demoMode ? "status-dot demo" : online ? "status-dot" : "status-dot offline"} aria-hidden="true" /><span className="status-copy">{notice}</span><span>{demoMode ? SYNTHETIC_DEMO_LABEL : "Tus espacios no mezclan datos"}</span></div>
        </div>
      </section>
      {studioOpen && studioDraft && (
        <div className="studio-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeStudio(); }}>
          <section className="agent-studio" role="dialog" aria-modal="true" aria-labelledby="studio-title" aria-describedby="studio-intro">
            <header className="studio-head">
              <div><p className="eyebrow">{space.name}</p><h2 id="studio-title">{studioTitle(studioDraft)}</h2></div>
              <button ref={studioCloseRef} className="icon-button" type="button" aria-label={STUDIO_CLOSE_LABEL} onClick={closeStudio}>×</button>
            </header>
            <p className={`studio-intro ${studioDraft.mode}`} id="studio-intro">{studioIntro(studioDraft)}</p>
            <label className="studio-name" htmlFor="studio-name">{STUDIO_NAME_LABEL}
              <input id="studio-name" value={studioDraft.name} autoComplete="off" placeholder="Por ejemplo, Cobranzas" aria-describedby="studio-name-hint" onChange={(event) => { setStudioDraft({ ...studioDraft, name: event.target.value }); setStudioConfirming(false); }} />
              <small id="studio-name-hint">{STUDIO_NAME_HINT}</small>
            </label>
            <fieldset className="capability-list">
              <legend>{STUDIO_CAPABILITY_LEGEND}</legend>
              {CAPABILITY_COPY.map((capability) => (
                <label key={capability.id} htmlFor={`studio-can-${capability.title.toLocaleLowerCase("es-CL")}`}>
                  <input id={`studio-can-${capability.title.toLocaleLowerCase("es-CL")}`} type="checkbox" checked={studioDraft.capabilities.includes(capability.id)} onChange={() => toggleCapability(capability.id)} />
                  <span>{capability.title}<small>{capability.detail}</small></span>
                </label>
              ))}
            </fieldset>
            <fieldset className="budget-fields">
              <legend>{STUDIO_BUDGET_LEGEND}</legend>
              <label htmlFor="studio-max-clp">{STUDIO_MAX_CLP_LABEL}
                <input id="studio-max-clp" inputMode="numeric" value={studioDraft.maxCommandClp} aria-describedby="studio-max-clp-hint" onChange={(event) => { setStudioDraft({ ...studioDraft, maxCommandClp: event.target.value }); setStudioConfirming(false); }} />
                <small id="studio-max-clp-hint">{STUDIO_MAX_CLP_HINT}</small>
              </label>
              <label htmlFor="studio-max-commands">{STUDIO_MAX_COMMANDS_LABEL}
                <input id="studio-max-commands" inputMode="numeric" value={studioDraft.maxCommands} aria-describedby="studio-max-commands-hint" onChange={(event) => { setStudioDraft({ ...studioDraft, maxCommands: event.target.value }); setStudioConfirming(false); }} />
                <small id="studio-max-commands-hint">{STUDIO_MAX_COMMANDS_HINT}</small>
              </label>
            </fieldset>
            {studioConfirming && studioConfirm && (
              <section className="control-preview">
                <strong>{studioConfirm.title}</strong>
                <p>{studioConfirm.summary}</p>
                <p>{studioConfirm.bounds}</p>
                {studioConfirm.revoke && <p className="warning-copy">{studioConfirm.revoke}</p>}
              </section>
            )}
            {agentChanges.filter((change) => change.spaceId === spaceId && change.assignmentId === studioDraft.id).slice(-2).map((change) => (
              <p className={`control-status ${change.syncStatus}`} key={change.id}>
                {change.syncStatus === "confirmed" ? `Aplicado por el servidor · recibo ${change.remoteReceiptId?.slice(-8)}. No es un respaldo.` : change.syncStatus === "error" ? `Error al aplicar en el servidor: ${change.syncError}` : "Guardado localmente · aplicación en cola para el servidor"}
              </p>
            ))}
            <footer className="studio-actions">
              <button className="secondary-button" type="button" onClick={closeStudio}>{STUDIO_CANCEL_ACTION}</button>
              {studioConfirming && studioConfirm
                ? <button className="primary-button" type="button" disabled={saving} onClick={() => void applyControl()}>{saving ? "Guardando…" : studioConfirm.action}</button>
                : <button className="primary-button" type="button" onClick={previewControl}>{STUDIO_PREVIEW_ACTION}</button>}
            </footer>
          </section>
        </div>
      )}
      {reportOpen && (
        <div className="report-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeReport(); }}>
          <section className="report-dialog" role="dialog" aria-modal="true" aria-labelledby="report-title" aria-describedby="report-boundary report-clock" aria-busy={reportPhase === "loading" || reportExporting}>
            <header className="report-head">
              <div>
                <p className="eyebrow">Ruta secundaria · {space.name}</p>
                <h2 id="report-title">Informe local</h2>
              </div>
              <button ref={reportCloseRef} className="icon-button" type="button" disabled={reportExporting} aria-label="Cerrar Informe local" onClick={closeReport}>×</button>
            </header>
            {demoMode && <p className="report-demo-label"><strong>{SYNTHETIC_DEMO_LABEL}.</strong> Todo nombre, monto, fecha, UUID y resultado de este alcance es ficticio; la misma marca se conserva en CSV y manifest.</p>}
            <p className="report-boundary" id="report-boundary">Este <strong>informe local</strong> se basa únicamente en datos registrados localmente y en eventos económicos aceptados cuyo recibo conserva sus bindings revisados. No es un estado contable, declaración o presentación tributaria, registro SII, informe auditado, analítica cloud ni archivo legal.</p>

            <fieldset className="report-filters" disabled={reportExporting}>
              <legend>Filtros explícitos</legend>
              <label>Desde, fecha local inclusiva
                <input type="date" required value={reportDateStart} max={reportDateEnd} onChange={(event) => setReportDateStart(event.target.value)} />
              </label>
              <label>Hasta, fecha local inclusiva
                <input type="date" required value={reportDateEnd} min={reportDateStart} onChange={(event) => setReportDateEnd(event.target.value)} />
              </label>
              <label>Medio de pago
                <select value={reportPayment} onChange={(event) => setReportPayment(event.target.value as "all" | PaymentMethod | "sin_medio")}>
                  <option value="all">Todos</option>
                  <option value="efectivo">Efectivo</option>
                  <option value="transferencia">Transferencia</option>
                  <option value="otro">Otro</option>
                  <option value="sin_medio">Sin medio · fiado</option>
                </select>
              </label>
              <label>Tipo de evento
                <select value={reportEventType} onChange={(event) => setReportEventType(event.target.value as "all" | IntentKind)}>
                  <option value="all">Todos</option>
                  <option value="sale">Venta</option>
                  <option value="credit">Fiado</option>
                  <option value="payment">Abono</option>
                  <option value="expense">Gasto</option>
                </select>
              </label>
              <label>Agente autorizado
                <select value={reportAgentId ?? ""} onChange={(event) => setReportAgentId(event.target.value || null)}>
                  <option value="">Todos los visibles en este espacio</option>
                  {availableAgents.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                </select>
              </label>
            </fieldset>
            <p className="report-clock" id="report-clock">Las dos fechas son inclusivas según <strong>{reportTimeZone}</strong>, usando el reloj y la zona horaria de este dispositivo. La fecha de ocurrencia es la hora local guardada con la ficha; el contrato browser v1 no inventa una hora remota de aceptación.</p>

            {reportPhase === "loading" && <section className="report-loading" role="status"><strong>Verificando el ledger aceptado…</strong><span>Los totales permanecen ocultos hasta comprobar scope, ACK, secuencia y bindings.</span></section>}
            {reportPhase === "error" && reportError && <p className="report-error" role="alert">{reportError}</p>}

            {reportPhase === "ready" && localReport && <>
              <section className="report-provenance" aria-labelledby="report-provenance-title">
                <h3 id="report-provenance-title">Fuente reproducible</h3>
                {localReport.eventRange
                  ? <p>Secuencia visible <strong>{localReport.eventRange.firstSequence}–{localReport.eventRange.lastSequence}</strong> · {localReport.eventRange.acceptedEvents} evento{localReport.eventRange.acceptedEvents === "1" ? "" : "s"} aceptado{localReport.eventRange.acceptedEvents === "1" ? "" : "s"} en orden de ledger.</p>
                  : <p>No hay eventos aceptados con estos filtros. No se presentan totales en cero como si fueran evidencia.</p>}
                <dl>
                  <div><dt>Digest lógico del informe</dt><dd><code>{localReport.logicalDigest}</code></dd></div>
                  <div><dt>Digest del ledger visible</dt><dd><code>{localReport.sourceLedgerDigest}</code></dd></div>
                </dl>
              </section>

              {localReport.rows.length > 0 && <>
                <section className="report-totals" aria-labelledby="report-totals-title">
                  <h3 id="report-totals-title">Movimientos del período</h3>
                  <dl>
                    <div><dt>Ingresos = ventas + abonos</dt><dd>{formatCanonicalClp(localReport.totals.incomeClp)}</dd></div>
                    <div><dt>Salidas = gastos</dt><dd>{formatCanonicalClp(localReport.totals.outflowClp)}</dd></div>
                    <div><dt>Movimiento neto = ingresos − salidas</dt><dd>{formatCanonicalClp(localReport.totals.netClp)}</dd></div>
                    {localReport.totals.creditClp !== "0" && <div><dt>Fiados, sin movimiento de caja y fuera del neto</dt><dd>{formatCanonicalClp(localReport.totals.creditClp)}</dd></div>}
                  </dl>
                </section>

                <section className="report-breakdown" aria-labelledby="report-breakdown-title">
                  <h3 id="report-breakdown-title">Desglose por medio de pago</h3>
                  <ul>{localReport.paymentBreakdown.map((entry) => <li key={entry.paymentMethod}>
                    <strong>{entry.paymentMethod === "sin_medio" ? "Sin medio · fiado" : entry.paymentMethod}</strong>
                    <span>{entry.acceptedEvents} evento{entry.acceptedEvents === "1" ? "" : "s"} · ingresos {formatCanonicalClp(entry.incomeClp)} · salidas {formatCanonicalClp(entry.outflowClp)} · neto {formatCanonicalClp(entry.netClp)}{entry.creditClp !== "0" ? ` · fiado ${formatCanonicalClp(entry.creditClp)}` : ""}</span>
                  </li>)}</ul>
                </section>

                <section className="report-ledger" aria-labelledby="report-ledger-title">
                  <h3 id="report-ledger-title">Detalle cronológico del ledger</h3>
                  <p>El orden estable es la secuencia aceptada; una hora idéntica nunca se desempata por UUID.</p>
                  <ol start={reportLedgerPage.start}>{reportLedgerPage.items.map((row, index) => {
                    const correctionTarget = row.correctionTargetLocalActivityId
                      ? activities.find((activity) => activity.id === row.correctionTargetLocalActivityId && activity.spaceId === spaceId)
                      : undefined;
                    return <li
                      className="report-ledger-row"
                      key={row.eventId}
                      aria-posinset={reportLedgerPage.start + index}
                      aria-setsize={reportLedgerPage.total}
                    >
                      <header><strong>Secuencia {row.sequence} · {labels[row.kind]} · {formatCanonicalClp(row.amountClp)}</strong><span>{row.movement === "income" ? "Entrada" : row.movement === "outflow" ? "Salida" : "Sin movimiento de caja"}</span></header>
                      <p>{row.description}</p>
                      <dl>
                        <div><dt>Ocurrencia local</dt><dd>{reportTimestampFormatter.format(new Date(row.occurredAt))}</dd></div>
                        <div><dt>Medio</dt><dd>{row.paymentMethod ?? "Sin medio: fiado"}</dd></div>
                        <div><dt>Asignación autorizada</dt><dd>{row.agentName} · <code>{row.agentAssignmentId}</code></dd></div>
                        <div><dt>Evento</dt><dd><code>{row.eventId}</code></dd></div>
                        <div><dt>Recibo</dt><dd><code>{row.receiptId}</code></dd></div>
                        {row.person && <div><dt>Persona revisada</dt><dd>{row.person}</dd></div>}
                      </dl>
                      {row.compensatesEventId && <p className="correction-link">Evento compensatorio: apunta al evento <code>{row.compensatesEventId}</code>, secuencia {row.correctionTargetSequence}. El registro original permanece intacto.
                        {correctionTarget && <button type="button" onClick={() => drillDownToReceipt({ agentAssignmentId: correctionTarget.agentAssignmentId, localActivityId: correctionTarget.id })}>Ver historial compensado</button>}
                      </p>}
                      <button className="receipt-link" type="button" onClick={() => drillDownToReceipt(row)}>Ver comprobante e historial inmutable</button>
                    </li>;
                  })}</ol>
                  {reportLedgerPage.total > LEDGER_PAGE_SIZE && <nav className="ledger-pagination report-pagination" aria-label="Páginas del detalle cronológico">
                    <span role="status" aria-live="polite">Eventos {reportLedgerPage.start}–{reportLedgerPage.end} de {reportLedgerPage.total}. Página {reportLedgerPage.page + 1} de {reportLedgerPage.pages}.</span>
                    <div>
                      <button className="secondary-button" type="button" disabled={reportLedgerPage.page === 0} onClick={() => {
                        const page = Math.max(0, reportLedgerPage.page - 1);
                        setReportPage(page);
                        const next = forwardLedgerPage(localReport.rows, page);
                        setReportAnnouncement(`Detalle actualizado: eventos ${next.start} a ${next.end} de ${next.total}.`);
                      }}>Página anterior</button>
                      <button className="secondary-button" type="button" disabled={reportLedgerPage.page + 1 >= reportLedgerPage.pages} onClick={() => {
                        const page = Math.min(reportLedgerPage.pages - 1, reportLedgerPage.page + 1);
                        setReportPage(page);
                        const next = forwardLedgerPage(localReport.rows, page);
                        setReportAnnouncement(`Detalle actualizado: eventos ${next.start} a ${next.end} de ${next.total}.`);
                      }}>Página siguiente</button>
                    </div>
                  </nav>}
                </section>
              </>}

              <section className="report-corrections" aria-labelledby="report-corrections-title">
                <h3 id="report-corrections-title">Correcciones y reversas</h3>
                {localReport.rows.some((row) => row.compensatesEventId)
                  ? <p>Las relaciones se muestran en cada fila como eventos compensatorios nuevos; ningún evento fuente se cambia o elimina.</p>
                  : <p>Este alcance no contiene relaciones de compensación visibles. El contrato browser v1 actual no ofrece un comando público de corrección o reversa, por lo que el informe no inventa una traza ni muta historia.</p>}
              </section>

              {localReport.pendingRows.length > 0 && <section className="report-pending" aria-labelledby="report-pending-title">
                <h3 id="report-pending-title">Pendientes locales, fuera de los totales</h3>
                <p>Estos comandos conservan su orden FIFO, pero todavía no son eventos aceptados. Permisos y presupuestos serán decididos por el kernel; no se exportan como ledger.</p>
                <ol start={reportPendingLedgerPage.start}>{reportPendingLedgerPage.items.map((row, index) => <li
                  key={row.idempotencyKey}
                  aria-posinset={reportPendingLedgerPage.start + index}
                  aria-setsize={reportPendingLedgerPage.total}
                >
                  <strong>Orden local {row.enqueueOrdinal} · {labels[row.kind]} · {formatCanonicalClp(row.amountClp)}</strong>
                  <span>{row.status === "error" ? `Error de carga: ${row.error}` : "En cola local"} · {row.agentName}</span>
                  <button type="button" onClick={() => drillDownToReceipt(row)}>Ver ficha y comprobante local</button>
                </li>)}</ol>
                {reportPendingLedgerPage.total > LEDGER_PAGE_SIZE && <nav className="ledger-pagination report-pagination" aria-label="Páginas de comandos locales pendientes">
                  <span role="status" aria-live="polite">Pendientes {reportPendingLedgerPage.start}–{reportPendingLedgerPage.end} de {reportPendingLedgerPage.total}.</span>
                  <div>
                    <button className="secondary-button" type="button" disabled={reportPendingLedgerPage.page === 0} onClick={() => setReportPendingPage((page) => Math.max(0, page - 1))}>Pendientes anteriores</button>
                    <button className="secondary-button" type="button" disabled={reportPendingLedgerPage.page + 1 >= reportPendingLedgerPage.pages} onClick={() => setReportPendingPage((page) => Math.min(reportPendingLedgerPage.pages - 1, page + 1))}>Pendientes siguientes</button>
                  </div>
                </nav>}
              </section>}

              <footer className="report-actions">
                <p>El CSV usa UTF-8, columnas fijas, CLP decimal canónico, orden de secuencia, escape RFC 4180 y neutralización de fórmulas. El manifest compañero fija filtros, fórmulas y digests. No incluye conversaciones, memoria privada, credenciales, secretos ni propuestas ajenas.</p>
                <div>
                  <button className="secondary-button" type="button" disabled={reportExporting} onClick={closeReport}>Volver a registrar movimientos</button>
                  {localReport.rows.length > 0 && <button className="primary-button" type="button" disabled={reportExporting} onClick={() => void downloadLocalReport()}>{reportExporting ? "Creando CSV y manifest…" : "Descargar CSV y manifest"}</button>}
                </div>
              </footer>
            </>}
            <p className="sr-only" role="status" aria-atomic="true">{reportAnnouncement}</p>
          </section>
        </div>
      )}
      {backupOpen && (
        <div className="backup-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeBackup(); }}>
          <section className="backup-dialog" role="dialog" aria-modal="true" aria-labelledby="backup-title" aria-describedby="backup-intro backup-private">
            <header className="backup-head">
              <div><p className="eyebrow">Herramienta manual · {space.name}</p><h2 id="backup-title">{demoMode ? `Respaldo local · ${SYNTHETIC_DEMO_LABEL}` : "Respaldo local"}</h2></div>
              <button ref={backupCloseRef} className="icon-button" type="button" disabled={backupBusy} aria-label="Cerrar Respaldo local" onClick={closeBackup}>×</button>
            </header>
            <p className="backup-intro" id="backup-intro">{demoMode
              ? "Descarga una copia local del recorrido. El JSON y su metadata dicen Datos ficticios / demostración; no se restaura como un espacio real."
              : "Descarga una copia de este espacio o restaura una copia en un perfil local nuevo y vacío. No es respaldo automático, nube ni sincronización entre dispositivos."}</p>
            <p className="private-warning" id="backup-private">{demoMode
              ? <><strong>{SYNTHETIC_DEMO_LABEL}.</strong> No contiene un negocio, dinero, personas ni credenciales reales. Aun así, el archivo queda solo bajo tu control local.</>
              : <><strong>Archivo privado.</strong> Contiene información de tu negocio y conversaciones locales. No está cifrado: guárdalo donde solo tú puedas acceder.</>}</p>

            <section className="backup-step" aria-labelledby="backup-export-title">
              <div><h3 id="backup-export-title">{demoMode ? "Exportar esta demostración" : "1. Exportar este espacio"}</h3><p>Se crea un JSON versionado con conteos y checksums SHA-256. No se envía por internet.</p></div>
              <button className="secondary-button" type="button" disabled={backupBusy} onClick={() => void downloadBackup()}>{backupBusy ? "Preparando…" : `Descargar copia de “${space.name}”`}</button>
            </section>

            {!demoMode && <section className="backup-step restore-step" aria-labelledby="backup-restore-title">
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
            </section>}
            {demoMode && <p className="sr-only" role="status" aria-atomic="true">{backupAnnouncement}</p>}

            <footer className="backup-actions">
              <button className="secondary-button" type="button" disabled={backupBusy} onClick={closeBackup}>{demoMode ? "Volver al recorrido" : backupSucceeded ? "Cerrar" : "Volver sin restaurar"}</button>
              {backupCandidate && !backupSucceeded && <button className="primary-button" type="button" disabled={backupBusy || backupTargetEmpty !== true || !backupConfirmed} onClick={() => void restoreBackup()}>{backupBusy ? "Restaurando en una transacción…" : `Restaurar “${backupCandidate.preview.spaceName}” sin mezclar historial`}</button>}
            </footer>
          </section>
        </div>
      )}
      {menuOpen && <div className="backdrop" aria-hidden="true" onMouseDown={closeMenu} />}
    </main>
  );
}
