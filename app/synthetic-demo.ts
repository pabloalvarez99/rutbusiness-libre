import type { Capability, FinancialOutboxItem, PaymentMethod } from "./sync-contract.ts";

export const SYNTHETIC_DEMO_VERSION = "rutbusiness.synthetic-demo.v1";
export const SYNTHETIC_DEMO_LABEL = "Datos ficticios / demostración";
export const SYNTHETIC_DEMO_SPACE = Object.freeze({
  id: "0295f000-0000-7000-8000-00000000d001",
  name: `Almacén Luciérnaga · ${SYNTHETIC_DEMO_LABEL}`,
  kind: "negocio" as const,
});
export const SYNTHETIC_DEMO_PROFILE = Object.freeze({
  id: "0295f000-0000-7000-8000-00000000d201",
  name: "Amalia Bruma (persona ficticia)",
});
export const SYNTHETIC_DEMO_AGENT_ID = "0295f000-0000-7000-8000-00000000d101";
export const SYNTHETIC_DEMO_LIFECYCLE_KEY = `synthetic-demo:${SYNTHETIC_DEMO_SPACE.id}`;
export const SYNTHETIC_DEMO_SEED_FINGERPRINT = "luciernaga-cl-v1-2025-01-15";

export const SYNTHETIC_DEMO_GUIDED_SALE = Object.freeze({
  activityId: "0295f000-0000-7000-8000-00000000d302",
  receipt: "0295f000-0000-7000-8000-00000000d402",
  description: "2 cuadernos Nube Sur (producto ficticio)",
  amountClp: 12_400,
  paymentMethod: "transferencia" as PaymentMethod,
  createdAt: "2025-01-16T15:20:00.000Z",
});

export type SyntheticDemoSession = {
  protocolVersion: typeof SYNTHETIC_DEMO_VERSION;
  generation: number;
  seedFingerprint: typeof SYNTHETIC_DEMO_SEED_FINGERPRINT;
  backupExported: boolean;
};

export type SyntheticDemoAgent = {
  id: string;
  name: string;
  role: string;
  spaceId: string;
  capabilities: Capability[];
  maxCommandClp: number;
  maxCommands: number;
  syncStatus: "confirmed";
};

export type SyntheticDemoActivity = {
  id: string;
  spaceId: string;
  agentAssignmentId: string;
  kind: "sale";
  description: string;
  amount: string;
  amountClp: number;
  person: "";
  paymentMethod: PaymentMethod;
  createdAt: string;
  receipt: string;
  syncStatus: "queued";
};

export type SyntheticDemoMessage = {
  id: string;
  from: "person" | "agent";
  body: string;
  authorName?: string;
};

export type SyntheticDemoSeed = {
  session: SyntheticDemoSession;
  agent: SyntheticDemoAgent;
  activity: SyntheticDemoActivity;
  messages: SyntheticDemoMessage[];
  outbox: FinancialOutboxItem;
};

export type SyntheticDemoHostState = {
  activities: Array<{ spaceId: string }>;
  agents: Array<{ spaceId: string }>;
  agentChanges: Array<{ spaceId: string }>;
  messages: Record<string, unknown[]>;
  syntheticDemo?: SyntheticDemoSession;
};

export function isSyntheticDemoSpace(spaceId: string): boolean {
  return spaceId === SYNTHETIC_DEMO_SPACE.id;
}

export function isSyntheticDemoSession(value: unknown): value is SyntheticDemoSession {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SyntheticDemoSession>;
  return candidate.protocolVersion === SYNTHETIC_DEMO_VERSION
    && Number.isSafeInteger(candidate.generation)
    && Number(candidate.generation) > 0
    && candidate.seedFingerprint === SYNTHETIC_DEMO_SEED_FINGERPRINT
    && typeof candidate.backupExported === "boolean";
}

export function createSyntheticDemoSeed(generation: number): SyntheticDemoSeed {
  if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error("La generación de demostración no es válida");
  const activity: SyntheticDemoActivity = {
    id: "0295f000-0000-7000-8000-00000000d301",
    spaceId: SYNTHETIC_DEMO_SPACE.id,
    agentAssignmentId: SYNTHETIC_DEMO_AGENT_ID,
    kind: "sale",
    description: "3 libretas Brisa de Papel (producto ficticio)",
    amount: "6750",
    amountClp: 6_750,
    person: "",
    paymentMethod: "efectivo",
    createdAt: "2025-01-15T14:30:00.000Z",
    receipt: "0295f000-0000-7000-8000-00000000d401",
    syncStatus: "queued",
  };
  const agent: SyntheticDemoAgent = {
    id: SYNTHETIC_DEMO_AGENT_ID,
    name: "Asistente Queltehue (ficticio)",
    role: "Ventas ficticias acotadas",
    spaceId: SYNTHETIC_DEMO_SPACE.id,
    capabilities: ["record_sales"],
    maxCommandClp: 20_000,
    maxCommands: 4,
    syncStatus: "confirmed",
  };
  const messages: SyntheticDemoMessage[] = [
    {
      id: "demo-welcome-agent",
      from: "agent",
      authorName: agent.name,
      body: "Este espacio está aislado y contiene solo datos inventados. Puedes salir cuando quieras.",
    },
    {
      id: "demo-question-person",
      from: "person",
      body: "Quiero practicar una venta sin usar información real.",
    },
    {
      id: "demo-proposal-agent",
      from: "agent",
      authorName: agent.name,
      body: "Propuesta acotada: revisar una venta ficticia de 2 cuadernos Nube Sur por $12.400 mediante transferencia. Solo puedo proponer ventas de hasta $20.000 en este espacio.",
    },
  ];
  const outbox: FinancialOutboxItem = {
    kind: "financial",
    id: activity.receipt,
    spaceId: SYNTHETIC_DEMO_SPACE.id,
    assignmentId: SYNTHETIC_DEMO_AGENT_ID,
    queuedAt: activity.createdAt,
    demoGeneration: generation,
    command: {
      idempotency_key: activity.receipt,
      confirmed_by: SYNTHETIC_DEMO_PROFILE.id,
      proposal: {
        id: activity.id,
        space_id: SYNTHETIC_DEMO_SPACE.id,
        agent_assignment_id: SYNTHETIC_DEMO_AGENT_ID,
        kind: activity.kind,
        description: activity.description,
        amount: activity.amountClp,
        person: null,
        payment_method: activity.paymentMethod,
        risk: "amber",
      },
    },
  };
  return {
    session: {
      protocolVersion: SYNTHETIC_DEMO_VERSION,
      generation,
      seedFingerprint: SYNTHETIC_DEMO_SEED_FINGERPRINT,
      backupExported: false,
    },
    agent,
    activity,
    messages,
    outbox,
  };
}

/** Removes only the reserved synthetic scope. No caller can choose another scope. */
export function withoutSyntheticDemoScope<T extends SyntheticDemoHostState>(state: T): T {
  const prefix = `${SYNTHETIC_DEMO_SPACE.id}:`;
  const messages = Object.fromEntries(Object.entries(state.messages).filter(([scope]) => !scope.startsWith(prefix)));
  const cleaned = {
    ...state,
    activities: state.activities.filter((entry) => !isSyntheticDemoSpace(entry.spaceId)),
    agents: state.agents.filter((entry) => !isSyntheticDemoSpace(entry.spaceId)),
    agentChanges: state.agentChanges.filter((entry) => !isSyntheticDemoSpace(entry.spaceId)),
    messages,
  };
  delete cleaned.syntheticDemo;
  return cleaned as T;
}
