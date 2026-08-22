//! Opt-in v2 persistence foundation.
//!
//! The existing PWA and loopback v1 JSON adapter do not depend on this crate.
//! Both database adapters implement [`PersistencePort`] and call the same strict
//! contract verification plus the same pure kernel decision mapping.

mod backup;
mod postgres;
mod sqlite;

pub use backup::{
    ExportMetadata, ValidatedBackup, decode_bundle, encode_bundle, export_bundle,
    logical_corpus_digest, read_bundle, restore_bundle, write_bundle_atomic,
    write_bundle_atomic_with_fault,
};
pub use postgres::{PostgresAdapter, PostgresAdmin};
pub use rutbusiness_application::{
    AssignmentBackupRow, AuthenticatedContext, BackupPersistencePort, CommandBackupRow,
    ConsumerAck, ConsumerAckBackupRow, DecisionMetadata, EconomicHistoryBackupRow,
    EconomicPersistencePort as PersistencePort, GrantBackupRow, SequenceBackupRow,
    SpaceBackupCorpus, SpaceBackupRow,
};
pub use sqlite::SqliteAdapter;

use rutbusiness_contracts::{
    ACK_V2, AcceptedEventV2, AckV2, AuthorizationBindingV2, CANONICALIZATION_V2, CHANGE_PAGE_V2,
    COMMAND_V2, ChangePageV2, ChangeV2, CommandV2, IntentKindV2, Nullable, PaymentMethodV2,
    ReceiptV2,
};
use rutbusiness_kernel::{
    AgentAssignmentId, Budget, Capability, Clp, ConfirmedCommand, ExecutionDecision,
    FinancialDecisionInput, FinancialPersistenceContext, GrantBudgetSnapshot, IntentKind,
    PaymentMethod, Proposal, SpaceId, decide_financial,
};
use std::{
    collections::HashSet,
    fmt,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use thiserror::Error;
use uuid::Uuid;

pub const MAX_PAGE_SIZE: u32 = 100;

/// Narrow, deterministic checkpoints used only by the storage conformance
/// suite. A scenario fails once, so reopening the adapter and replaying the
/// same command exercises the real recovery path rather than a mock database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConformanceFaultPoint {
    BeforeDomainDecision,
    AfterDomainDecision,
    BeforeIdempotencyRecord,
    AfterIdempotencyRecord,
    BeforeEconomicEvent,
    AfterEconomicEvent,
    BeforeCommandAck,
    AfterCommandAck,
    BeforeChangeFeed,
    AfterChangeFeed,
    BeforeTransactionCommit,
    AfterTransactionCommit,
    BeforeConsumerAck,
    AfterConsumerAck,
    BeforeConsumerAckCommit,
    AfterConsumerAckCommit,
    BeforeBackupFinalize,
    AfterBackupFinalize,
    BeforeRestoreCommit,
    AfterRestoreCommit,
}

impl fmt::Display for ConformanceFaultPoint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{self:?}")
    }
}

pub const ECONOMIC_FAULT_POINTS: &[ConformanceFaultPoint] = &[
    ConformanceFaultPoint::BeforeDomainDecision,
    ConformanceFaultPoint::AfterDomainDecision,
    ConformanceFaultPoint::BeforeIdempotencyRecord,
    ConformanceFaultPoint::AfterIdempotencyRecord,
    ConformanceFaultPoint::BeforeEconomicEvent,
    ConformanceFaultPoint::AfterEconomicEvent,
    ConformanceFaultPoint::BeforeCommandAck,
    ConformanceFaultPoint::AfterCommandAck,
    ConformanceFaultPoint::BeforeChangeFeed,
    ConformanceFaultPoint::AfterChangeFeed,
    ConformanceFaultPoint::BeforeTransactionCommit,
    ConformanceFaultPoint::AfterTransactionCommit,
];

pub const CONSUMER_ACK_FAULT_POINTS: &[ConformanceFaultPoint] = &[
    ConformanceFaultPoint::BeforeConsumerAck,
    ConformanceFaultPoint::AfterConsumerAck,
    ConformanceFaultPoint::BeforeConsumerAckCommit,
    ConformanceFaultPoint::AfterConsumerAckCommit,
];

pub const BACKUP_OUTPUT_FAULT_POINTS: &[ConformanceFaultPoint] = &[
    ConformanceFaultPoint::BeforeBackupFinalize,
    ConformanceFaultPoint::AfterBackupFinalize,
];

pub const RESTORE_FAULT_POINTS: &[ConformanceFaultPoint] = &[
    ConformanceFaultPoint::BeforeRestoreCommit,
    ConformanceFaultPoint::AfterRestoreCommit,
];

/// One seed selects one checkpoint from a named matrix. The error contains the
/// seed and the single checkpoint trace needed to replay a failure.
#[derive(Debug, Clone)]
pub struct ConformanceFault {
    seed: u64,
    point: ConformanceFaultPoint,
    armed: Arc<AtomicBool>,
}

impl ConformanceFault {
    pub fn replay(seed: u64, matrix: &[ConformanceFaultPoint]) -> Self {
        assert!(
            !matrix.is_empty(),
            "a conformance fault matrix cannot be empty"
        );
        let index = usize::try_from(seed % matrix.len() as u64).expect("matrix index fits usize");
        Self {
            seed,
            point: matrix[index],
            armed: Arc::new(AtomicBool::new(true)),
        }
    }

    pub const fn seed(&self) -> u64 {
        self.seed
    }

    pub const fn point(&self) -> ConformanceFaultPoint {
        self.point
    }

    fn check(&self, point: ConformanceFaultPoint) -> Result<(), PersistenceError> {
        if point == self.point && self.armed.swap(false, Ordering::SeqCst) {
            return Err(PersistenceError::InjectedFault {
                seed: self.seed,
                trace: point,
            });
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeSeed {
    pub account_id: Uuid,
    pub space_id: Uuid,
    pub agent_assignment_id: Uuid,
    pub display_name: String,
    pub grant_id: Uuid,
    pub grant_version: u64,
    pub capability: rutbusiness_contracts::CapabilityV2,
    pub max_command_clp: u64,
    pub max_commands: u64,
    pub executed_commands: u64,
    pub created_at: String,
}

#[derive(Debug, Error)]
pub enum PersistenceError {
    #[error("strict v2 contract rejected the command: {0}")]
    Contract(String),
    #[error("authenticated context does not match the command scope")]
    IsolationViolation,
    #[error("the reviewed authorization binding is stale or does not match the durable grant")]
    AuthorizationBinding,
    #[error("the idempotency key already belongs to a different command digest")]
    IdempotencyConflict,
    #[error("requested durable record was not found in this authenticated scope")]
    NotFound,
    #[error("consumer ACKs may not move backwards")]
    AckRegression,
    #[error("storage value is outside this adapter's durable sequence boundary")]
    StorageBoundary,
    #[error("database operation failed: {0}")]
    Database(#[from] sqlx::Error),
    #[error("stored JSON violates the v2 contract: {0}")]
    CorruptStoredContract(String),
    #[error("backup bundle rejected: {0}")]
    Backup(String),
    #[error("restore destination must be fresh and empty")]
    DestinationNotEmpty,
    #[error("opaque metadata is non-empty; refusing to risk exporting secrets")]
    UnsafeMetadata,
    #[error("operator file operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("domain kernel rejected the command: {0}")]
    Domain(String),
    #[error("injected conformance fault; seed={seed}; trace={trace}")]
    InjectedFault {
        seed: u64,
        trace: ConformanceFaultPoint,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct DurableGrant {
    pub grant_id: Uuid,
    pub grant_version: u64,
    pub capability: rutbusiness_contracts::CapabilityV2,
    pub max_command_clp: u64,
    pub max_commands: u64,
    pub executed_commands: u64,
}

pub(crate) fn preflight(
    context: AuthenticatedContext,
    command: &CommandV2,
) -> Result<(), PersistenceError> {
    command
        .verify()
        .map_err(|error| PersistenceError::Contract(error.to_string()))?;
    if command.binding.space_id != context.space_id.to_string()
        || command.binding.agent_assignment_id != context.agent_assignment_id.to_string()
    {
        return Err(PersistenceError::IsolationViolation);
    }
    Ok(())
}

pub(crate) fn decide_ack(
    context: AuthenticatedContext,
    command: &CommandV2,
    metadata: &DecisionMetadata,
    sequence: u64,
    grant: &DurableGrant,
) -> Result<AckV2, PersistenceError> {
    verify_grant_binding(&command.binding.authorization, grant)?;
    let kind = kernel_kind(command.binding.operation.kind);
    let payment_method = command
        .binding
        .operation
        .payment_method
        .0
        .map(kernel_payment_method);
    let proposal = Proposal {
        id: parse_uuid(&command.binding.operation.proposal_id)?,
        space_id: SpaceId(context.space_id),
        agent_assignment_id: AgentAssignmentId(context.agent_assignment_id),
        kind,
        description: command.binding.operation.description.clone(),
        amount: Clp::positive(parse_u64(&command.binding.operation.amount_clp)? as i64)
            .map_err(|error| PersistenceError::Domain(error.to_string()))?,
        person: command.binding.operation.person.0.clone(),
        payment_method,
        risk: kind.risk(),
    };
    let domain_command = ConfirmedCommand {
        idempotency_key: parse_uuid(&command.idempotency_key)?,
        proposal,
        confirmed_by: context.server_confirmer_id,
    };
    let output = decide_financial(
        &domain_command,
        &FinancialDecisionInput {
            event_id: metadata.event_id,
            receipt_id: metadata.receipt_id,
            sequence,
            decided_at_unix_ms: 0,
            authorization: Some(GrantBudgetSnapshot {
                space_id: SpaceId(context.space_id),
                agent_assignment_id: AgentAssignmentId(context.agent_assignment_id),
                capabilities: HashSet::from([kernel_capability(grant.capability)]),
                budget: Budget::new(grant.max_command_clp as i64, grant.max_commands)
                    .map_err(|error| PersistenceError::Domain(error.to_string()))?,
                executed_commands: grant.executed_commands,
            }),
            persistence: FinancialPersistenceContext { prior: None },
        },
    )
    .map_err(|error| PersistenceError::Domain(error.to_string()))?;
    let ExecutionDecision::Accepted(_) = output.decision else {
        return Err(PersistenceError::AuthorizationBinding);
    };

    let event = AcceptedEventV2 {
        event_id: metadata.event_id.to_string(),
        sequence: sequence.to_string(),
        recorded_at: metadata.recorded_at.clone(),
        server_confirmer_id: context.server_confirmer_id.to_string(),
        command_id: command.command_id.clone(),
        idempotency_key: command.idempotency_key.clone(),
        command_digest: command.command_digest.clone(),
        binding: command.binding.clone(),
    };
    let receipt = ReceiptV2 {
        receipt_id: metadata.receipt_id.to_string(),
        event_id: event.event_id.clone(),
        sequence: event.sequence.clone(),
        recorded_at: event.recorded_at.clone(),
        server_confirmer_id: event.server_confirmer_id.clone(),
        command_id: event.command_id.clone(),
        idempotency_key: event.idempotency_key.clone(),
        command_digest: event.command_digest.clone(),
        binding: event.binding.clone(),
    };
    let ack = AckV2 {
        protocol_version: ACK_V2.to_owned(),
        command_protocol_version: COMMAND_V2.to_owned(),
        canonicalization: CANONICALIZATION_V2.to_owned(),
        command_id: command.command_id.clone(),
        idempotency_key: command.idempotency_key.clone(),
        command_digest: command.command_digest.clone(),
        binding: command.binding.clone(),
        server_confirmer_id: context.server_confirmer_id.to_string(),
        accepted_event: event,
        receipt,
    };
    ack.validate_for(Some(command))
        .map_err(|error| PersistenceError::Contract(error.to_string()))?;
    Ok(ack)
}

pub(crate) fn page_from_acks(
    context: AuthenticatedContext,
    after_sequence: u64,
    limit: u32,
    mut rows: Vec<(u64, AckV2)>,
) -> Result<ChangePageV2, PersistenceError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE) as usize;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next = has_more.then(|| {
        rows.last()
            .expect("non-empty over-limit page")
            .0
            .to_string()
    });
    let changes = rows
        .into_iter()
        .map(|(sequence, ack)| ChangeV2 {
            change_type: "financial_accepted".to_owned(),
            sequence: sequence.to_string(),
            event: ack.accepted_event,
            receipt: ack.receipt,
        })
        .collect();
    let page = ChangePageV2 {
        protocol_version: CHANGE_PAGE_V2.to_owned(),
        space_id: context.space_id.to_string(),
        from_sequence: after_sequence.to_string(),
        next_cursor: Nullable(next),
        has_more,
        changes,
    };
    page.validate()
        .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
    Ok(page)
}

pub(crate) fn parse_stored_ack(json: &str) -> Result<AckV2, PersistenceError> {
    let ack: AckV2 = serde_json::from_str(json)
        .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
    ack.validate_for(None)
        .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
    Ok(ack)
}

pub(crate) fn parse_stored_receipt(json: &str) -> Result<ReceiptV2, PersistenceError> {
    // Receipt validation is intentionally exercised through its enclosing ACK;
    // every receipt row has an immutable command ACK in the same transaction.
    serde_json::from_str(json)
        .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))
}

pub(crate) fn parse_u64(value: &str) -> Result<u64, PersistenceError> {
    value
        .parse::<u64>()
        .map_err(|_| PersistenceError::CorruptStoredContract("invalid durable decimal".to_owned()))
}

fn parse_uuid(value: &str) -> Result<Uuid, PersistenceError> {
    Uuid::parse_str(value)
        .map_err(|_| PersistenceError::CorruptStoredContract("invalid durable UUID".to_owned()))
}

fn verify_grant_binding(
    binding: &AuthorizationBindingV2,
    grant: &DurableGrant,
) -> Result<(), PersistenceError> {
    let expected = (
        grant.grant_id.to_string(),
        grant.grant_version.to_string(),
        grant.capability,
        grant.max_command_clp.to_string(),
        grant.max_commands.to_string(),
        grant.executed_commands.to_string(),
    );
    let actual = (
        binding.grant_id.clone(),
        binding.grant_version.clone(),
        binding.capability,
        binding.budget.max_command_clp.clone(),
        binding.budget.max_commands.clone(),
        binding.budget.executed_commands.clone(),
    );
    if expected != actual {
        return Err(PersistenceError::AuthorizationBinding);
    }
    Ok(())
}

fn kernel_kind(value: IntentKindV2) -> IntentKind {
    match value {
        IntentKindV2::Sale => IntentKind::Sale,
        IntentKindV2::Credit => IntentKind::Credit,
        IntentKindV2::Payment => IntentKind::Payment,
        IntentKindV2::Expense => IntentKind::Expense,
    }
}

fn kernel_payment_method(value: PaymentMethodV2) -> PaymentMethod {
    match value {
        PaymentMethodV2::Efectivo => PaymentMethod::Efectivo,
        PaymentMethodV2::Transferencia => PaymentMethod::Transferencia,
        PaymentMethodV2::Otro => PaymentMethod::Otro,
    }
}

fn kernel_capability(value: rutbusiness_contracts::CapabilityV2) -> Capability {
    match value {
        rutbusiness_contracts::CapabilityV2::RecordSales => Capability::RecordSales,
        rutbusiness_contracts::CapabilityV2::RecordCredit => Capability::RecordCredit,
        rutbusiness_contracts::CapabilityV2::RecordPayments => Capability::RecordPayments,
        rutbusiness_contracts::CapabilityV2::RecordExpenses => Capability::RecordExpenses,
    }
}

pub(crate) fn capability_text(value: rutbusiness_contracts::CapabilityV2) -> &'static str {
    match value {
        rutbusiness_contracts::CapabilityV2::RecordSales => "record_sales",
        rutbusiness_contracts::CapabilityV2::RecordCredit => "record_credit",
        rutbusiness_contracts::CapabilityV2::RecordPayments => "record_payments",
        rutbusiness_contracts::CapabilityV2::RecordExpenses => "record_expenses",
    }
}

pub(crate) fn parse_capability(
    value: &str,
) -> Result<rutbusiness_contracts::CapabilityV2, PersistenceError> {
    match value {
        "record_sales" => Ok(rutbusiness_contracts::CapabilityV2::RecordSales),
        "record_credit" => Ok(rutbusiness_contracts::CapabilityV2::RecordCredit),
        "record_payments" => Ok(rutbusiness_contracts::CapabilityV2::RecordPayments),
        "record_expenses" => Ok(rutbusiness_contracts::CapabilityV2::RecordExpenses),
        _ => Err(PersistenceError::CorruptStoredContract(
            "invalid durable capability".to_owned(),
        )),
    }
}

pub(crate) fn kind_text(value: IntentKindV2) -> &'static str {
    match value {
        IntentKindV2::Sale => "sale",
        IntentKindV2::Credit => "credit",
        IntentKindV2::Payment => "payment",
        IntentKindV2::Expense => "expense",
    }
}

pub(crate) fn payment_text(value: Option<PaymentMethodV2>) -> Option<&'static str> {
    value.map(|item| match item {
        PaymentMethodV2::Efectivo => "efectivo",
        PaymentMethodV2::Transferencia => "transferencia",
        PaymentMethodV2::Otro => "otro",
    })
}
