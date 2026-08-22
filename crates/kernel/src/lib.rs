//! Deterministic domain kernel for RutBusiness.
//! Models propose actions; only this kernel can validate policy and record facts.

use serde::{Deserialize, Deserializer, Serialize, de};
use std::collections::{HashMap, HashSet};
use thiserror::Error;
use uuid::Uuid;

pub const MAX_SAFE_CLP: i64 = 9_007_199_254_740_991;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct Clp(i64);

impl Clp {
    pub fn positive(value: i64) -> Result<Self, DomainError> {
        if value <= 0 || value > MAX_SAFE_CLP {
            return Err(DomainError::InvalidAmount);
        }
        Ok(Self(value))
    }
    pub const fn value(self) -> i64 {
        self.0
    }
}

impl<'de> Deserialize<'de> for Clp {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = i64::deserialize(deserializer)?;
        Self::positive(value).map_err(de::Error::custom)
    }
}

/// Mirrors the browser's documented whole-CLP parser for shared contract fixtures.
pub fn parse_clp_input(value: &str) -> Result<Clp, DomainError> {
    let mut input = value.trim();
    if let Some(rest) = input.strip_prefix('$') {
        input = rest.trim_start();
    }
    if input.is_empty() || input.contains([',', '-', '+']) {
        return Err(DomainError::InvalidAmount);
    }
    let plain = input.bytes().all(|byte| byte.is_ascii_digit()) && !input.starts_with('0');
    let grouped = |separator: char| {
        let mut groups = input.split(separator);
        let first = groups.next().unwrap_or_default();
        !first.is_empty()
            && first.len() <= 3
            && !first.starts_with('0')
            && first.bytes().all(|byte| byte.is_ascii_digit())
            && groups
                .all(|group| group.len() == 3 && group.bytes().all(|byte| byte.is_ascii_digit()))
            && input.contains(separator)
    };
    let dotted = !input.contains(' ') && grouped('.');
    let spaced = !input.contains('.') && grouped(' ');
    if !plain && !dotted && !spaced {
        return Err(DomainError::InvalidAmount);
    }
    let digits = input.replace(['.', ' '], "");
    let amount = digits
        .parse::<i64>()
        .map_err(|_| DomainError::InvalidAmount)?;
    Clp::positive(amount)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SpaceId(pub Uuid);
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AgentAssignmentId(pub Uuid);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentKind {
    #[default]
    Sale,
    Credit,
    Payment,
    Expense,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaymentMethod {
    Efectivo,
    Transferencia,
    Otro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Green,
    Amber,
    Red,
}

impl IntentKind {
    pub const fn risk(self) -> Risk {
        Risk::Amber
    }
    pub const fn required_capability(self) -> Capability {
        match self {
            Self::Sale => Capability::RecordSales,
            Self::Credit => Capability::RecordCredit,
            Self::Payment => Capability::RecordPayments,
            Self::Expense => Capability::RecordExpenses,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    RecordSales,
    RecordCredit,
    RecordPayments,
    RecordExpenses,
}

impl Capability {
    pub const ALL: [Self; 4] = [
        Self::RecordSales,
        Self::RecordCredit,
        Self::RecordPayments,
        Self::RecordExpenses,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Budget {
    pub max_command_clp: i64,
    pub max_commands: u64,
}

impl Budget {
    pub fn new(max_command_clp: i64, max_commands: u64) -> Result<Self, DomainError> {
        if max_command_clp <= 0 || max_command_clp > MAX_SAFE_CLP || max_commands == 0 {
            return Err(DomainError::InvalidBudget);
        }
        Ok(Self {
            max_command_clp,
            max_commands,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAssignment {
    pub space_id: SpaceId,
    pub id: AgentAssignmentId,
    pub display_name: String,
    pub capabilities: HashSet<Capability>,
    pub budget: Budget,
    pub executed_commands: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryEntry {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Proposal {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub kind: IntentKind,
    pub description: String,
    pub amount: Clp,
    pub person: Option<String>,
    #[serde(default)]
    pub payment_method: Option<PaymentMethod>,
    pub risk: Risk,
}

impl Proposal {
    pub fn new(
        space_id: SpaceId,
        agent_assignment_id: AgentAssignmentId,
        kind: IntentKind,
        description: impl Into<String>,
        amount: Clp,
        person: Option<String>,
        payment_method: Option<PaymentMethod>,
    ) -> Result<Self, DomainError> {
        let description = description.into().trim().to_owned();
        if description.is_empty() {
            return Err(DomainError::MissingDescription);
        }
        if matches!(kind, IntentKind::Credit | IntentKind::Payment)
            && person
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
        {
            return Err(DomainError::MissingPerson);
        }
        validate_payment_method(kind, payment_method)?;
        Ok(Self {
            id: Uuid::now_v7(),
            space_id,
            agent_assignment_id,
            kind,
            description,
            amount,
            person,
            payment_method,
            risk: kind.risk(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfirmedCommand {
    pub idempotency_key: Uuid,
    pub proposal: Proposal,
    pub confirmed_by: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerEvent {
    pub id: Uuid,
    pub sequence: u64,
    pub space_id: SpaceId,
    #[serde(default)]
    pub agent_assignment_id: AgentAssignmentId,
    pub kind: IntentKind,
    pub amount: Clp,
    pub description: String,
    pub person: Option<String>,
    #[serde(default)]
    pub payment_method: Option<PaymentMethod>,
    pub command_key: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    pub id: Uuid,
    pub command_key: Uuid,
    pub space_id: SpaceId,
    #[serde(default)]
    pub agent_assignment_id: AgentAssignmentId,
    pub ledger_event_id: Uuid,
    #[serde(default)]
    pub kind: IntentKind,
    #[serde(default)]
    pub amount: Clp,
    #[serde(default)]
    pub payment_method: Option<PaymentMethod>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcceptedResult {
    pub event: LedgerEvent,
    pub receipt: Receipt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DenialReason {
    MissingCapability,
    CommandAmountExceeded,
    CommandBudgetExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DenialReceipt {
    pub id: Uuid,
    pub command_key: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub reason: DenialReason,
    pub message: String,
    pub required_capability: Capability,
    #[serde(default)]
    pub kind: IntentKind,
    #[serde(default)]
    pub amount: Clp,
    #[serde(default)]
    pub payment_method: Option<PaymentMethod>,
    pub max_command_clp: Option<i64>,
    pub remaining_commands: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ExecutionDecision {
    Accepted(AcceptedResult),
    Denied(DenialReceipt),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct AcceptedCommand {
    command: ConfirmedCommand,
    result: AcceptedResult,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DeniedCommand {
    command: ConfirmedCommand,
    receipt: DenialReceipt,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlCommand {
    pub idempotency_key: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub confirmed_by: Uuid,
    pub display_name: String,
    pub capabilities: HashSet<Capability>,
    pub budget: Budget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlReceipt {
    pub id: Uuid,
    pub command_key: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub granted: Vec<Capability>,
    pub revoked: Vec<Capability>,
    pub budget: Budget,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct AcceptedControl {
    command: ControlCommand,
    receipt: ControlReceipt,
}

/// Immutable authorization facts supplied by an application adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantBudgetSnapshot {
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub capabilities: HashSet<Capability>,
    pub budget: Budget,
    pub executed_commands: u64,
}

impl From<&AgentAssignment> for GrantBudgetSnapshot {
    fn from(value: &AgentAssignment) -> Self {
        Self {
            space_id: value.space_id,
            agent_assignment_id: value.id,
            capabilities: value.capabilities.clone(),
            budget: value.budget,
            executed_commands: value.executed_commands,
        }
    }
}

/// A prior durable decision is an explicit input, never an implicit lookup by the core.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PriorFinancialDecision {
    Accepted {
        command: ConfirmedCommand,
        result: AcceptedResult,
    },
    Denied {
        command: ConfirmedCommand,
        receipt: DenialReceipt,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinancialPersistenceContext {
    pub prior: Option<PriorFinancialDecision>,
}

/// IDs, sequence, time, authorization and persistence facts are all supplied.
/// The v1 result does not serialize time; accepting it here prevents a future
/// decision core from consulting a clock while preserving the frozen wire shape.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinancialDecisionInput {
    pub event_id: Uuid,
    pub receipt_id: Uuid,
    pub sequence: u64,
    pub decided_at_unix_ms: u64,
    pub authorization: Option<GrantBudgetSnapshot>,
    pub persistence: FinancialPersistenceContext,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinancialDecisionOutput {
    pub decision: ExecutionDecision,
    pub increment_executed_commands: bool,
}

/// Pure financial validation and decision. It performs no I/O, mutation, UUID
/// generation or clock access.
pub fn decide_financial(
    command: &ConfirmedCommand,
    input: &FinancialDecisionInput,
) -> Result<FinancialDecisionOutput, DomainError> {
    if let Some(prior) = &input.persistence.prior {
        return match prior {
            PriorFinancialDecision::Accepted {
                command: original,
                result,
            } if original == command => Ok(FinancialDecisionOutput {
                decision: ExecutionDecision::Accepted(result.clone()),
                increment_executed_commands: false,
            }),
            PriorFinancialDecision::Denied {
                command: original,
                receipt,
            } if original == command => Ok(FinancialDecisionOutput {
                decision: ExecutionDecision::Denied(receipt.clone()),
                increment_executed_commands: false,
            }),
            _ => Err(DomainError::IdempotencyConflict),
        };
    }

    validate_proposal(&command.proposal)?;
    let proposal = &command.proposal;
    let capability = proposal.kind.required_capability();
    let policy = input.authorization.as_ref().filter(|snapshot| {
        snapshot.space_id == proposal.space_id
            && snapshot.agent_assignment_id == proposal.agent_assignment_id
    });
    let denial = if policy.is_none_or(|item| !item.capabilities.contains(&capability)) {
        Some((
            DenialReason::MissingCapability,
            format!(
                "Concede el permiso para {} en este espacio y vuelve a intentarlo",
                capability_label(capability)
            ),
            None,
            None,
        ))
    } else {
        let policy = policy.expect("checked above");
        if proposal.amount.value() > policy.budget.max_command_clp {
            Some((
                DenialReason::CommandAmountExceeded,
                format!(
                    "El monto supera el máximo por registro de ${}. Aumenta ese límite o reduce el monto",
                    policy.budget.max_command_clp
                ),
                Some(policy.budget.max_command_clp),
                Some(
                    policy
                        .budget
                        .max_commands
                        .saturating_sub(policy.executed_commands),
                ),
            ))
        } else if policy.executed_commands >= policy.budget.max_commands {
            Some((
                DenialReason::CommandBudgetExhausted,
                "Se agotó el número de registros permitido. Aumenta el límite en Control de agentes".to_owned(),
                Some(policy.budget.max_command_clp),
                Some(0),
            ))
        } else {
            None
        }
    };

    if let Some((reason, message, max_command_clp, remaining_commands)) = denial {
        return Ok(FinancialDecisionOutput {
            decision: ExecutionDecision::Denied(DenialReceipt {
                id: input.receipt_id,
                command_key: command.idempotency_key,
                space_id: proposal.space_id,
                agent_assignment_id: proposal.agent_assignment_id,
                reason,
                message,
                required_capability: capability,
                kind: proposal.kind,
                amount: proposal.amount,
                payment_method: proposal.payment_method,
                max_command_clp,
                remaining_commands,
            }),
            increment_executed_commands: false,
        });
    }

    let event = LedgerEvent {
        id: input.event_id,
        sequence: input.sequence,
        space_id: proposal.space_id,
        agent_assignment_id: proposal.agent_assignment_id,
        kind: proposal.kind,
        amount: proposal.amount,
        description: proposal.description.clone(),
        person: proposal.person.clone(),
        payment_method: proposal.payment_method,
        command_key: command.idempotency_key,
    };
    let receipt = Receipt {
        id: input.receipt_id,
        command_key: command.idempotency_key,
        space_id: proposal.space_id,
        agent_assignment_id: proposal.agent_assignment_id,
        ledger_event_id: event.id,
        kind: proposal.kind,
        amount: proposal.amount,
        payment_method: proposal.payment_method,
    };
    let _server_time_is_an_explicit_input = input.decided_at_unix_ms;
    Ok(FinancialDecisionOutput {
        decision: ExecutionDecision::Accepted(AcceptedResult { event, receipt }),
        increment_executed_commands: true,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PriorControlDecision {
    pub command: ControlCommand,
    pub receipt: ControlReceipt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlPersistenceContext {
    pub prior: Option<PriorControlDecision>,
    pub previous_assignment: Option<AgentAssignment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlDecisionInput {
    pub receipt_id: Uuid,
    pub decided_at_unix_ms: u64,
    pub persistence: ControlPersistenceContext,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlDecisionOutput {
    pub assignment: AgentAssignment,
    pub receipt: ControlReceipt,
}

/// Pure grant/budget policy decision with prior durable state supplied explicitly.
pub fn decide_control(
    command: &ControlCommand,
    input: &ControlDecisionInput,
) -> Result<ControlDecisionOutput, DomainError> {
    if let Some(prior) = &input.persistence.prior {
        return if prior.command == *command {
            let assignment = input
                .persistence
                .previous_assignment
                .clone()
                .ok_or(DomainError::IdempotencyConflict)?;
            Ok(ControlDecisionOutput {
                assignment,
                receipt: prior.receipt.clone(),
            })
        } else {
            Err(DomainError::IdempotencyConflict)
        };
    }
    let name = command.display_name.trim();
    if name.is_empty() {
        return Err(DomainError::MissingAgentName);
    }
    Budget::new(command.budget.max_command_clp, command.budget.max_commands)?;
    let previous_capabilities = input
        .persistence
        .previous_assignment
        .as_ref()
        .map_or_else(HashSet::new, |item| item.capabilities.clone());
    let executed_commands = input
        .persistence
        .previous_assignment
        .as_ref()
        .map_or(0, |item| item.executed_commands);
    let mut granted = command
        .capabilities
        .difference(&previous_capabilities)
        .copied()
        .collect::<Vec<_>>();
    let mut revoked = previous_capabilities
        .difference(&command.capabilities)
        .copied()
        .collect::<Vec<_>>();
    granted.sort_by_key(|capability| format!("{capability:?}"));
    revoked.sort_by_key(|capability| format!("{capability:?}"));
    let receipt = ControlReceipt {
        id: input.receipt_id,
        command_key: command.idempotency_key,
        space_id: command.space_id,
        agent_assignment_id: command.agent_assignment_id,
        granted,
        revoked,
        budget: command.budget,
        message: "Permisos y límites aplicados por el kernel".to_owned(),
    };
    let _server_time_is_an_explicit_input = input.decided_at_unix_ms;
    Ok(ControlDecisionOutput {
        assignment: AgentAssignment {
            space_id: command.space_id,
            id: command.agent_assignment_id,
            display_name: name.to_owned(),
            capabilities: command.capabilities.clone(),
            budget: command.budget,
            executed_commands,
        },
        receipt,
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Engine {
    // Retained for backward-compatible phase-2 snapshots. New policy uses assignments.
    #[serde(default)]
    grants: HashSet<(SpaceId, AgentAssignmentId)>,
    #[serde(default)]
    assignments: HashMap<String, AgentAssignment>,
    #[serde(default)]
    ledger: HashMap<SpaceId, Vec<LedgerEvent>>,
    #[serde(default)]
    accepted: HashMap<Uuid, AcceptedCommand>,
    #[serde(default)]
    denied: HashMap<Uuid, DeniedCommand>,
    #[serde(default)]
    controls: HashMap<Uuid, AcceptedControl>,
    #[serde(default)]
    control_activity: HashMap<String, Vec<ControlReceipt>>,
    #[serde(default)]
    denial_activity: HashMap<String, Vec<DenialReceipt>>,
    #[serde(default)]
    memory: HashMap<String, Vec<MemoryEntry>>,
}

impl Engine {
    /// Fills fields introduced after phase 2 from each immutable original command.
    pub fn migrate_snapshot(&mut self) {
        for accepted in self.accepted.values_mut() {
            let proposal = &accepted.command.proposal;
            accepted.result.event.agent_assignment_id = proposal.agent_assignment_id;
            accepted.result.event.kind = proposal.kind;
            accepted.result.event.amount = proposal.amount;
            accepted.result.event.payment_method = proposal.payment_method;
            accepted.result.receipt.agent_assignment_id = proposal.agent_assignment_id;
            accepted.result.receipt.kind = proposal.kind;
            accepted.result.receipt.amount = proposal.amount;
            accepted.result.receipt.payment_method = proposal.payment_method;
            if let Some(events) = self.ledger.get_mut(&proposal.space_id)
                && let Some(event) = events
                    .iter_mut()
                    .find(|event| event.command_key == accepted.command.idempotency_key)
            {
                event.agent_assignment_id = proposal.agent_assignment_id;
                event.kind = proposal.kind;
                event.amount = proposal.amount;
                event.payment_method = proposal.payment_method;
            }
        }
        for denied in self.denied.values_mut() {
            let proposal = &denied.command.proposal;
            denied.receipt.kind = proposal.kind;
            denied.receipt.amount = proposal.amount;
            denied.receipt.payment_method = proposal.payment_method;
            if let Some(receipts) = self
                .denial_activity
                .get_mut(&scope_key(proposal.space_id, proposal.agent_assignment_id))
                && let Some(receipt) = receipts
                    .iter_mut()
                    .find(|receipt| receipt.command_key == denied.command.idempotency_key)
            {
                receipt.kind = proposal.kind;
                receipt.amount = proposal.amount;
                receipt.payment_method = proposal.payment_method;
            }
        }
    }

    /// Phase-2 compatibility helper: grants all four capabilities with effectively open limits.
    pub fn grant(&mut self, space: SpaceId, agent: AgentAssignmentId) {
        self.grants.insert((space, agent));
        self.assignments
            .entry(scope_key(space, agent))
            .or_insert(AgentAssignment {
                space_id: space,
                id: agent,
                display_name: "Agente".to_owned(),
                capabilities: Capability::ALL.into_iter().collect(),
                budget: Budget {
                    max_command_clp: MAX_SAFE_CLP,
                    max_commands: u64::MAX,
                },
                executed_commands: 0,
            });
    }

    pub fn configure(&mut self, command: ControlCommand) -> Result<ControlReceipt, DomainError> {
        self.configure_with_inputs(command, Uuid::now_v7(), current_unix_ms())
    }

    /// Stateful compatibility shell. New application adapters supply IDs and
    /// time here and the pure core supplies the decision.
    pub fn configure_with_inputs(
        &mut self,
        command: ControlCommand,
        receipt_id: Uuid,
        decided_at_unix_ms: u64,
    ) -> Result<ControlReceipt, DomainError> {
        let key = scope_key(command.space_id, command.agent_assignment_id);
        let prior =
            self.controls
                .get(&command.idempotency_key)
                .map(|accepted| PriorControlDecision {
                    command: accepted.command.clone(),
                    receipt: accepted.receipt.clone(),
                });
        let replay = prior.is_some();
        let output = decide_control(
            &command,
            &ControlDecisionInput {
                receipt_id,
                decided_at_unix_ms,
                persistence: ControlPersistenceContext {
                    prior,
                    previous_assignment: self.assignments.get(&key).cloned(),
                },
            },
        )?;
        if replay {
            return Ok(output.receipt);
        }
        self.assignments.insert(key.clone(), output.assignment);
        self.grants
            .remove(&(command.space_id, command.agent_assignment_id));
        self.control_activity
            .entry(key)
            .or_default()
            .push(output.receipt.clone());
        self.controls.insert(
            command.idempotency_key,
            AcceptedControl {
                command,
                receipt: output.receipt.clone(),
            },
        );
        Ok(output.receipt)
    }

    pub fn attempt(&mut self, command: ConfirmedCommand) -> Result<ExecutionDecision, DomainError> {
        self.attempt_with_inputs(command, Uuid::now_v7(), Uuid::now_v7(), current_unix_ms())
    }

    /// Stateful compatibility shell around [`decide_financial`]. The
    /// application layer owns generation of these nondeterministic inputs.
    pub fn attempt_with_inputs(
        &mut self,
        command: ConfirmedCommand,
        event_id: Uuid,
        receipt_id: Uuid,
        decided_at_unix_ms: u64,
    ) -> Result<ExecutionDecision, DomainError> {
        let proposal = &command.proposal;
        let key = scope_key(proposal.space_id, proposal.agent_assignment_id);
        let prior = self
            .accepted
            .get(&command.idempotency_key)
            .map(|accepted| PriorFinancialDecision::Accepted {
                command: accepted.command.clone(),
                result: accepted.result.clone(),
            })
            .or_else(|| {
                self.denied.get(&command.idempotency_key).map(|denied| {
                    PriorFinancialDecision::Denied {
                        command: denied.command.clone(),
                        receipt: denied.receipt.clone(),
                    }
                })
            });
        let replay = prior.is_some();
        let sequence = self.ledger.get(&proposal.space_id).map_or(1, |events| {
            u64::try_from(events.len())
                .unwrap_or(u64::MAX)
                .saturating_add(1)
        });
        let output = decide_financial(
            &command,
            &FinancialDecisionInput {
                event_id,
                receipt_id,
                sequence,
                decided_at_unix_ms,
                authorization: self.assignments.get(&key).map(GrantBudgetSnapshot::from),
                persistence: FinancialPersistenceContext { prior },
            },
        )?;
        if replay {
            return Ok(output.decision);
        }
        match &output.decision {
            ExecutionDecision::Denied(receipt) => {
                self.denial_activity
                    .entry(key)
                    .or_default()
                    .push(receipt.clone());
                self.denied.insert(
                    command.idempotency_key,
                    DeniedCommand {
                        command,
                        receipt: receipt.clone(),
                    },
                );
            }
            ExecutionDecision::Accepted(result) => {
                self.ledger
                    .entry(proposal.space_id)
                    .or_default()
                    .push(result.event.clone());
                if output.increment_executed_commands {
                    self.assignments
                        .get_mut(&key)
                        .expect("authorization snapshot came from assignment")
                        .executed_commands += 1;
                }
                self.accepted.insert(
                    command.idempotency_key,
                    AcceptedCommand {
                        command,
                        result: result.clone(),
                    },
                );
            }
        }
        Ok(output.decision)
    }

    pub fn execute(&mut self, command: ConfirmedCommand) -> Result<AcceptedResult, DomainError> {
        match self.attempt(command)? {
            ExecutionDecision::Accepted(result) => Ok(result),
            ExecutionDecision::Denied(receipt) => Err(match receipt.reason {
                DenialReason::MissingCapability => DomainError::AgentNotGranted,
                DenialReason::CommandAmountExceeded => DomainError::CommandAmountExceeded,
                DenialReason::CommandBudgetExhausted => DomainError::CommandBudgetExhausted,
            }),
        }
    }

    pub fn remember(
        &mut self,
        space: SpaceId,
        agent: AgentAssignmentId,
        text: impl Into<String>,
    ) -> Result<MemoryEntry, DomainError> {
        if !self.assignments.contains_key(&scope_key(space, agent)) {
            return Err(DomainError::AgentNotGranted);
        }
        let text = text.into().trim().to_owned();
        if text.is_empty() {
            return Err(DomainError::MissingDescription);
        }
        let entry = MemoryEntry {
            id: Uuid::now_v7(),
            space_id: space,
            agent_assignment_id: agent,
            text,
        };
        self.memory
            .entry(scope_key(space, agent))
            .or_default()
            .push(entry.clone());
        Ok(entry)
    }

    pub fn memory_for(&self, space: SpaceId, agent: AgentAssignmentId) -> &[MemoryEntry] {
        self.memory
            .get(&scope_key(space, agent))
            .map_or(&[], Vec::as_slice)
    }
    pub fn assignment(&self, space: SpaceId, agent: AgentAssignmentId) -> Option<&AgentAssignment> {
        self.assignments.get(&scope_key(space, agent))
    }
    pub fn assignments_for(&self, space: SpaceId) -> Vec<AgentAssignment> {
        self.assignments
            .values()
            .filter(|item| item.space_id == space)
            .cloned()
            .collect()
    }
    pub fn control_activity_for(
        &self,
        space: SpaceId,
        agent: AgentAssignmentId,
    ) -> &[ControlReceipt] {
        self.control_activity
            .get(&scope_key(space, agent))
            .map_or(&[], Vec::as_slice)
    }
    pub fn denial_activity_for(
        &self,
        space: SpaceId,
        agent: AgentAssignmentId,
    ) -> &[DenialReceipt] {
        self.denial_activity
            .get(&scope_key(space, agent))
            .map_or(&[], Vec::as_slice)
    }
    pub fn ledger_for(&self, space: SpaceId) -> &[LedgerEvent] {
        self.ledger.get(&space).map_or(&[], Vec::as_slice)
    }
}

fn scope_key(space: SpaceId, agent: AgentAssignmentId) -> String {
    format!("{}:{}", space.0, agent.0)
}

fn current_unix_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    u64::try_from(milliseconds).unwrap_or(u64::MAX)
}

fn validate_proposal(proposal: &Proposal) -> Result<(), DomainError> {
    if proposal.amount.value() <= 0 || proposal.amount.value() > MAX_SAFE_CLP {
        return Err(DomainError::InvalidAmount);
    }
    if proposal.description.trim().is_empty() {
        return Err(DomainError::MissingDescription);
    }
    if matches!(proposal.kind, IntentKind::Credit | IntentKind::Payment)
        && proposal
            .person
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
    {
        return Err(DomainError::MissingPerson);
    }
    validate_payment_method(proposal.kind, proposal.payment_method)?;
    if proposal.risk != proposal.kind.risk() {
        return Err(DomainError::InvalidRisk);
    }
    Ok(())
}

fn validate_payment_method(
    kind: IntentKind,
    payment_method: Option<PaymentMethod>,
) -> Result<(), DomainError> {
    if matches!(kind, IntentKind::Credit) {
        if payment_method.is_some() {
            return Err(DomainError::CreditHasPaymentMethod);
        }
    } else if payment_method.is_none() {
        return Err(DomainError::MissingPaymentMethod);
    }
    Ok(())
}

fn capability_label(capability: Capability) -> &'static str {
    match capability {
        Capability::RecordSales => "anotar ventas",
        Capability::RecordCredit => "anotar fiados",
        Capability::RecordPayments => "anotar abonos",
        Capability::RecordExpenses => "anotar gastos",
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    #[error("el monto debe ser mayor que cero")]
    InvalidAmount,
    #[error("falta describir qué pasó")]
    MissingDescription,
    #[error("fiados y abonos requieren una persona")]
    MissingPerson,
    #[error("elige un medio de pago para este movimiento")]
    MissingPaymentMethod,
    #[error("un fiado no lleva medio de pago")]
    CreditHasPaymentMethod,
    #[error("el riesgo declarado no corresponde al tipo de movimiento")]
    InvalidRisk,
    #[error("el agente no tiene el permiso necesario en este espacio")]
    AgentNotGranted,
    #[error("el monto supera el límite por registro del agente")]
    CommandAmountExceeded,
    #[error("el agente agotó su número de registros permitido")]
    CommandBudgetExhausted,
    #[error("los límites deben ser enteros mayores que cero")]
    InvalidBudget,
    #[error("el agente necesita un nombre")]
    MissingAgentName,
    #[error("la clave idempotente ya pertenece a otro comando")]
    IdempotencyConflict,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> (SpaceId, AgentAssignmentId) {
        (SpaceId(Uuid::now_v7()), AgentAssignmentId(Uuid::now_v7()))
    }
    fn sale(space: SpaceId, agent: AgentAssignmentId, amount: i64) -> Proposal {
        Proposal::new(
            space,
            agent,
            IntentKind::Sale,
            "Tres kilos de tomate",
            Clp::positive(amount).unwrap(),
            None,
            Some(PaymentMethod::Efectivo),
        )
        .unwrap()
    }
    fn control(
        space: SpaceId,
        agent: AgentAssignmentId,
        caps: &[Capability],
        max: i64,
        count: u64,
    ) -> ControlCommand {
        ControlCommand {
            idempotency_key: Uuid::now_v7(),
            space_id: space,
            agent_assignment_id: agent,
            confirmed_by: Uuid::now_v7(),
            display_name: "Mi ayudante".to_owned(),
            capabilities: caps.iter().copied().collect(),
            budget: Budget::new(max, count).unwrap(),
        }
    }
    fn command(proposal: Proposal) -> ConfirmedCommand {
        ConfirmedCommand {
            idempotency_key: Uuid::now_v7(),
            proposal,
            confirmed_by: Uuid::now_v7(),
        }
    }

    #[derive(Deserialize)]
    struct AmountFixtures {
        accepted_amounts: Vec<AcceptedAmountFixture>,
        rejected_amounts: Vec<String>,
        economic_case: EconomicFixture,
    }

    #[derive(Deserialize)]
    struct AcceptedAmountFixture {
        input: String,
        amount: i64,
    }

    #[derive(Deserialize)]
    struct EconomicFixture {
        kind: IntentKind,
        amount: i64,
        payment_method: PaymentMethod,
        mismatched_payment_method: PaymentMethod,
        expected_events_after_retry: usize,
    }

    fn contract_fixtures() -> AmountFixtures {
        serde_json::from_str(include_str!("../../../fixtures/financial-contract.json")).unwrap()
    }

    #[test]
    fn shared_clp_boundaries_match_the_browser_contract() {
        let fixtures = contract_fixtures();
        for fixture in fixtures.accepted_amounts {
            assert_eq!(
                parse_clp_input(&fixture.input).unwrap().value(),
                fixture.amount,
                "{}",
                fixture.input
            );
        }
        for input in fixtures.rejected_amounts {
            assert_eq!(
                parse_clp_input(&input),
                Err(DomainError::InvalidAmount),
                "{input}"
            );
        }
        assert!(serde_json::from_str::<Clp>("4500.5").is_err());
        assert!(serde_json::from_str::<Clp>("9007199254740992").is_err());
        assert_eq!(Clp::positive(MAX_SAFE_CLP).unwrap().value(), MAX_SAFE_CLP);
        assert_eq!(
            Clp::positive(MAX_SAFE_CLP + 1),
            Err(DomainError::InvalidAmount)
        );
    }

    #[test]
    fn pure_core_uses_only_supplied_ids_sequence_time_authorization_and_persistence() {
        let (space, agent) = ids();
        let command = command(sale(space, agent, 4_500));
        let event_id = Uuid::parse_str("0195f000-0000-7000-8000-000000008001").unwrap();
        let receipt_id = Uuid::parse_str("0195f000-0000-7000-8000-000000008002").unwrap();
        let authorization = GrantBudgetSnapshot {
            space_id: space,
            agent_assignment_id: agent,
            capabilities: HashSet::from([Capability::RecordSales]),
            budget: Budget::new(5_000, 2).unwrap(),
            executed_commands: 1,
        };
        let input = FinancialDecisionInput {
            event_id,
            receipt_id,
            sequence: 41,
            decided_at_unix_ms: 1_700_000_000_000,
            authorization: Some(authorization.clone()),
            persistence: FinancialPersistenceContext { prior: None },
        };
        let first = decide_financial(&command, &input).unwrap();
        let second = decide_financial(&command, &input).unwrap();
        assert_eq!(first, second);
        let ExecutionDecision::Accepted(result) = &first.decision else {
            panic!("expected acceptance")
        };
        assert_eq!(result.event.id, event_id);
        assert_eq!(result.event.sequence, 41);
        assert_eq!(result.receipt.id, receipt_id);

        let replay = decide_financial(
            &command,
            &FinancialDecisionInput {
                event_id: Uuid::now_v7(),
                receipt_id: Uuid::now_v7(),
                sequence: 99,
                decided_at_unix_ms: 1_800_000_000_000,
                authorization: None,
                persistence: FinancialPersistenceContext {
                    prior: Some(PriorFinancialDecision::Accepted {
                        command: command.clone(),
                        result: result.clone(),
                    }),
                },
            },
        )
        .unwrap();
        assert_eq!(replay.decision, first.decision);
        assert!(!replay.increment_executed_commands);
    }

    #[test]
    fn payment_method_is_explicit_and_a_credit_has_none() {
        let (space, agent) = ids();
        assert_eq!(
            Proposal::new(
                space,
                agent,
                IntentKind::Sale,
                "Venta",
                Clp::positive(4_500).unwrap(),
                None,
                None,
            ),
            Err(DomainError::MissingPaymentMethod)
        );
        assert!(
            Proposal::new(
                space,
                agent,
                IntentKind::Credit,
                "Fiado",
                Clp::positive(4_500).unwrap(),
                Some("Juan".to_owned()),
                None,
            )
            .is_ok()
        );
        assert_eq!(
            Proposal::new(
                space,
                agent,
                IntentKind::Credit,
                "Fiado",
                Clp::positive(4_500).unwrap(),
                Some("Juan".to_owned()),
                Some(PaymentMethod::Efectivo),
            ),
            Err(DomainError::CreditHasPaymentMethod)
        );
    }

    #[test]
    fn grants_are_capability_and_assignment_scoped_and_revocation_is_immediate() {
        let (space, agent) = ids();
        let other_agent = AgentAssignmentId(Uuid::now_v7());
        let other_space = SpaceId(Uuid::now_v7());
        let mut engine = Engine::default();
        engine
            .configure(control(space, agent, &[Capability::RecordSales], 10_000, 3))
            .unwrap();
        assert!(engine.execute(command(sale(space, agent, 1_000))).is_ok());
        assert_eq!(
            engine.execute(command(sale(space, other_agent, 1_000))),
            Err(DomainError::AgentNotGranted)
        );
        assert_eq!(
            engine.execute(command(sale(other_space, agent, 1_000))),
            Err(DomainError::AgentNotGranted)
        );
        engine
            .configure(control(space, agent, &[], 10_000, 3))
            .unwrap();
        assert_eq!(
            engine.execute(command(sale(space, agent, 1_000))),
            Err(DomainError::AgentNotGranted)
        );
        assert_eq!(engine.ledger_for(space).len(), 1);
    }

    #[test]
    fn budgets_deny_before_execution_with_stable_actionable_receipts() {
        let (space, agent) = ids();
        let mut engine = Engine::default();
        engine
            .configure(control(space, agent, &[Capability::RecordSales], 5_000, 1))
            .unwrap();
        let too_large = command(sale(space, agent, 5_001));
        let first = engine.attempt(too_large.clone()).unwrap();
        let retry = engine.attempt(too_large).unwrap();
        assert_eq!(first, retry);
        let ExecutionDecision::Denied(receipt) = first else {
            panic!("expected denial")
        };
        assert_eq!(receipt.reason, DenialReason::CommandAmountExceeded);
        assert!(receipt.message.contains("Aumenta"));
        assert!(engine.ledger_for(space).is_empty());
        engine.execute(command(sale(space, agent, 5_000))).unwrap();
        assert_eq!(
            engine.execute(command(sale(space, agent, 1))),
            Err(DomainError::CommandBudgetExhausted)
        );
        assert_eq!(engine.ledger_for(space).len(), 1);
    }

    #[test]
    fn duplicate_control_retries_are_stable_and_conflicts_do_not_mutate_policy() {
        let (space, agent) = ids();
        let mut engine = Engine::default();
        let change = control(space, agent, &[Capability::RecordSales], 9_000, 2);
        let receipt = engine.configure(change.clone()).unwrap();
        assert_eq!(engine.configure(change.clone()).unwrap(), receipt);
        let mut conflict = change;
        conflict.budget.max_commands = 99;
        assert_eq!(
            engine.configure(conflict),
            Err(DomainError::IdempotencyConflict)
        );
        assert_eq!(
            engine.assignment(space, agent).unwrap().budget.max_commands,
            2
        );
        assert_eq!(engine.control_activity_for(space, agent).len(), 1);
    }

    #[test]
    fn memory_activity_and_receipts_never_cross_either_scope_boundary() {
        let (space_a, agent_a) = ids();
        let space_b = SpaceId(Uuid::now_v7());
        let agent_b = AgentAssignmentId(Uuid::now_v7());
        let mut engine = Engine::default();
        engine
            .configure(control(
                space_a,
                agent_a,
                &[Capability::RecordSales],
                10_000,
                2,
            ))
            .unwrap();
        engine
            .configure(control(
                space_a,
                agent_b,
                &[Capability::RecordSales],
                10_000,
                2,
            ))
            .unwrap();
        engine
            .configure(control(
                space_b,
                agent_a,
                &[Capability::RecordSales],
                10_000,
                2,
            ))
            .unwrap();
        engine
            .remember(space_a, agent_a, "Prefiere efectivo")
            .unwrap();
        engine
            .execute(command(sale(space_a, agent_a, 1_000)))
            .unwrap();
        assert_eq!(engine.memory_for(space_a, agent_a).len(), 1);
        assert!(engine.memory_for(space_a, agent_b).is_empty());
        assert!(engine.memory_for(space_b, agent_a).is_empty());
        assert_eq!(engine.control_activity_for(space_a, agent_a).len(), 1);
        assert_eq!(engine.control_activity_for(space_a, agent_b).len(), 1);
        assert_eq!(engine.control_activity_for(space_b, agent_a).len(), 1);
        assert!(engine.ledger_for(space_b).is_empty());
    }

    #[test]
    fn phase_two_snapshot_missing_assignment_on_events_is_migrated_from_command() {
        let (space, agent) = ids();
        let mut engine = Engine::default();
        engine.grant(space, agent);
        let accepted_command = command(sale(space, agent, 1_000));
        let key = accepted_command.idempotency_key;
        engine.execute(accepted_command).unwrap();
        let mut snapshot = serde_json::to_value(&engine).unwrap();
        snapshot["ledger"][space.0.to_string()][0]
            .as_object_mut()
            .unwrap()
            .remove("agent_assignment_id");
        let accepted = &mut snapshot["accepted"][key.to_string()]["result"];
        accepted["event"]
            .as_object_mut()
            .unwrap()
            .remove("agent_assignment_id");
        accepted["receipt"]
            .as_object_mut()
            .unwrap()
            .remove("agent_assignment_id");
        let mut restored: Engine = serde_json::from_value(snapshot).unwrap();
        assert_eq!(
            restored.ledger_for(space)[0].agent_assignment_id.0,
            Uuid::nil()
        );
        restored.migrate_snapshot();
        assert_eq!(restored.ledger_for(space)[0].agent_assignment_id, agent);
    }

    #[test]
    fn retry_returns_exact_economic_result_and_payment_mismatch_conflicts() {
        let (space, agent) = ids();
        let mut engine = Engine::default();
        engine
            .configure(control(space, agent, &[Capability::RecordSales], 10_000, 2))
            .unwrap();
        let fixture = contract_fixtures().economic_case;
        let mut proposal = sale(space, agent, fixture.amount);
        proposal.kind = fixture.kind;
        proposal.payment_method = Some(fixture.payment_method);
        let command = command(proposal);
        let first = engine.execute(command.clone()).unwrap();
        assert_eq!(first.event.kind, fixture.kind);
        assert_eq!(first.event.amount.value(), fixture.amount);
        assert_eq!(first.event.payment_method, Some(fixture.payment_method));
        assert_eq!(first.receipt.kind, first.event.kind);
        assert_eq!(first.receipt.amount, first.event.amount);
        assert_eq!(first.receipt.payment_method, first.event.payment_method);

        let mut mismatched = command.clone();
        mismatched.proposal.payment_method = Some(fixture.mismatched_payment_method);
        assert_eq!(
            engine.execute(mismatched),
            Err(DomainError::IdempotencyConflict)
        );
        assert_eq!(engine.execute(command).unwrap(), first);
        assert_eq!(
            engine.ledger_for(space).len(),
            fixture.expected_events_after_retry
        );
        assert_eq!(
            engine.assignment(space, agent).unwrap().executed_commands,
            fixture.expected_events_after_retry as u64
        );
    }
}
