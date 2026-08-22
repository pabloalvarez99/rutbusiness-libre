//! Application orchestration and the persistence port.
//! The kernel decides from supplied facts; this layer supplies nondeterministic
//! metadata and publishes state only after the port confirms persistence.

use rutbusiness_contracts::{
    AckV2, CapabilityV2, ChangePageV2, CommandV2, ExportManifestV2, Nullable, ReceiptV2,
};
use rutbusiness_kernel::{
    ConfirmedCommand, ControlCommand, ControlReceipt, DomainError, Engine, ExecutionDecision,
};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use uuid::Uuid;

pub trait SnapshotPort {
    type Error: std::error::Error + Send + Sync + 'static;

    /// Must return only after the candidate snapshot meets the adapter's
    /// durability contract. A failure leaves the live application state intact.
    fn persist(&mut self, candidate: &Engine) -> Result<(), Self::Error>;
}

/// Server-derived identity installed transaction-locally by a v2 adapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthenticatedContext {
    pub space_id: Uuid,
    pub agent_assignment_id: Uuid,
    pub server_confirmer_id: Uuid,
}

/// Nondeterministic facts supplied to persistence after authentication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionMetadata {
    pub event_id: Uuid,
    pub receipt_id: Uuid,
    pub recorded_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsumerAck {
    pub consumer_id: Uuid,
    pub last_sequence: u64,
    pub acknowledged_at: String,
}

/// Sole application-owned v2 economic persistence port. Implementations make
/// command, event, receipt, server ACK and change-feed publication atomic.
#[allow(async_fn_in_trait)]
pub trait EconomicPersistencePort: Send + Sync {
    type Error: std::error::Error + Send + Sync + 'static;

    async fn apply(
        &self,
        context: AuthenticatedContext,
        command: &CommandV2,
        metadata: DecisionMetadata,
    ) -> Result<AckV2, Self::Error>;

    async fn changes(
        &self,
        context: AuthenticatedContext,
        after_sequence: u64,
        limit: u32,
    ) -> Result<ChangePageV2, Self::Error>;

    async fn acknowledge(
        &self,
        context: AuthenticatedContext,
        consumer_id: Uuid,
        sequence: u64,
        acknowledged_at: &str,
    ) -> Result<ConsumerAck, Self::Error>;

    async fn consumer_ack(
        &self,
        context: AuthenticatedContext,
        consumer_id: Uuid,
    ) -> Result<Option<ConsumerAck>, Self::Error>;

    async fn receipt(
        &self,
        context: AuthenticatedContext,
        command_id: Uuid,
    ) -> Result<Option<ReceiptV2>, Self::Error>;

    async fn store_export_manifest(
        &self,
        context: AuthenticatedContext,
        manifest: &ExportManifestV2,
    ) -> Result<ExportManifestV2, Self::Error>;

    async fn export_manifest(
        &self,
        context: AuthenticatedContext,
        export_id: Uuid,
    ) -> Result<Option<ExportManifestV2>, Self::Error>;
}

/// Canonical, storage-independent corpus used by local backup/export and
/// restore. Every field is explicitly allowlisted; opaque metadata, sessions,
/// credentials, secrets, and key material are not part of this boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpaceBackupRow {
    pub account_id: String,
    pub space_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssignmentBackupRow {
    pub space_id: String,
    pub agent_assignment_id: String,
    pub display_name: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantBackupRow {
    pub space_id: String,
    pub agent_assignment_id: String,
    pub grant_id: String,
    pub grant_version: String,
    pub capability: CapabilityV2,
    pub max_command_clp: String,
    pub max_commands: String,
    pub executed_commands: String,
    pub active: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandBackupRow {
    pub space_id: String,
    pub agent_assignment_id: String,
    pub status: String,
    pub created_at: String,
    pub command: CommandV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EconomicHistoryBackupRow {
    pub sequence: String,
    pub change_type: String,
    pub change_created_at: String,
    pub compensates_event_id: Nullable<String>,
    pub ack: AckV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConsumerAckBackupRow {
    pub space_id: String,
    pub agent_assignment_id: String,
    pub consumer_id: String,
    pub last_sequence: String,
    pub acknowledged_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SequenceBackupRow {
    pub space_id: String,
    pub next_sequence: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceBackupCorpus {
    pub space: SpaceBackupRow,
    pub assignments: Vec<AssignmentBackupRow>,
    pub grants: Vec<GrantBackupRow>,
    pub commands: Vec<CommandBackupRow>,
    pub history: Vec<EconomicHistoryBackupRow>,
    pub consumer_acks: Vec<ConsumerAckBackupRow>,
    pub sequence: SequenceBackupRow,
}

/// Owner/maintenance persistence boundary for one-space export and
/// transactional restore. Restore implementations must reject every non-empty
/// destination; no overwrite or cross-space merge mode exists.
#[allow(async_fn_in_trait)]
pub trait BackupPersistencePort: Send + Sync {
    type Error: std::error::Error + Send + Sync + 'static;

    async fn export_space(&self, space_id: Uuid) -> Result<SpaceBackupCorpus, Self::Error>;
    async fn restore_space(&self, corpus: &SpaceBackupCorpus) -> Result<(), Self::Error>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FinancialDecisionMetadata {
    pub event_id: Uuid,
    pub receipt_id: Uuid,
    pub decided_at_unix_ms: u64,
}

impl FinancialDecisionMetadata {
    pub fn now() -> Self {
        Self {
            event_id: Uuid::now_v7(),
            receipt_id: Uuid::now_v7(),
            decided_at_unix_ms: unix_ms(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ControlDecisionMetadata {
    pub receipt_id: Uuid,
    pub decided_at_unix_ms: u64,
}

impl ControlDecisionMetadata {
    pub fn now() -> Self {
        Self {
            receipt_id: Uuid::now_v7(),
            decided_at_unix_ms: unix_ms(),
        }
    }
}

#[derive(Debug, Error)]
pub enum ApplicationError<E>
where
    E: std::error::Error + 'static,
{
    #[error(transparent)]
    Domain(#[from] DomainError),
    #[error("persistence port rejected candidate state: {0}")]
    Persistence(E),
}

#[derive(Debug)]
pub struct Application<P: SnapshotPort> {
    engine: Engine,
    port: P,
}

impl<P: SnapshotPort> Application<P> {
    pub const fn new(engine: Engine, port: P) -> Self {
        Self { engine, port }
    }

    pub const fn engine(&self) -> &Engine {
        &self.engine
    }

    pub fn execute(
        &mut self,
        command: ConfirmedCommand,
    ) -> Result<ExecutionDecision, ApplicationError<P::Error>> {
        self.execute_with_metadata(command, FinancialDecisionMetadata::now())
    }

    pub fn execute_with_metadata(
        &mut self,
        command: ConfirmedCommand,
        metadata: FinancialDecisionMetadata,
    ) -> Result<ExecutionDecision, ApplicationError<P::Error>> {
        let mut candidate = self.engine.clone();
        let decision = candidate.attempt_with_inputs(
            command,
            metadata.event_id,
            metadata.receipt_id,
            metadata.decided_at_unix_ms,
        )?;
        self.port
            .persist(&candidate)
            .map_err(ApplicationError::Persistence)?;
        self.engine = candidate;
        Ok(decision)
    }

    pub fn configure(
        &mut self,
        command: ControlCommand,
    ) -> Result<ControlReceipt, ApplicationError<P::Error>> {
        self.configure_with_metadata(command, ControlDecisionMetadata::now())
    }

    pub fn configure_with_metadata(
        &mut self,
        command: ControlCommand,
        metadata: ControlDecisionMetadata,
    ) -> Result<ControlReceipt, ApplicationError<P::Error>> {
        let mut candidate = self.engine.clone();
        let receipt = candidate.configure_with_inputs(
            command,
            metadata.receipt_id,
            metadata.decided_at_unix_ms,
        )?;
        self.port
            .persist(&candidate)
            .map_err(ApplicationError::Persistence)?;
        self.engine = candidate;
        Ok(receipt)
    }

    pub fn into_parts(self) -> (Engine, P) {
        (self.engine, self.port)
    }
}

fn unix_ms() -> u64 {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    u64::try_from(milliseconds).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rutbusiness_kernel::{
        AgentAssignmentId, Budget, Capability, Clp, ConfirmedCommand, ControlCommand, IntentKind,
        PaymentMethod, Proposal, SpaceId,
    };
    use std::{collections::HashSet, io};

    #[derive(Debug, Default)]
    struct RecordingPort {
        fail: bool,
        snapshots: Vec<Engine>,
    }

    impl SnapshotPort for RecordingPort {
        type Error = io::Error;

        fn persist(&mut self, candidate: &Engine) -> Result<(), Self::Error> {
            if self.fail {
                return Err(io::Error::other("injected durability failure"));
            }
            self.snapshots.push(candidate.clone());
            Ok(())
        }
    }

    fn fixtures() -> (SpaceId, AgentAssignmentId, ControlCommand, ConfirmedCommand) {
        let space = SpaceId(Uuid::parse_str("0195f000-0000-7000-8000-000000007001").unwrap());
        let agent =
            AgentAssignmentId(Uuid::parse_str("0195f000-0000-7000-8000-000000007002").unwrap());
        let control = ControlCommand {
            idempotency_key: Uuid::parse_str("0195f000-0000-7000-8000-000000007003").unwrap(),
            space_id: space,
            agent_assignment_id: agent,
            confirmed_by: Uuid::parse_str("0195f000-0000-7000-8000-000000007004").unwrap(),
            display_name: "Caja".to_owned(),
            capabilities: HashSet::from([Capability::RecordSales]),
            budget: Budget::new(5_000, 2).unwrap(),
        };
        let proposal = Proposal::new(
            space,
            agent,
            IntentKind::Sale,
            "Tomates",
            Clp::positive(4_500).unwrap(),
            None,
            Some(PaymentMethod::Efectivo),
        )
        .unwrap();
        let command = ConfirmedCommand {
            idempotency_key: Uuid::parse_str("0195f000-0000-7000-8000-000000007005").unwrap(),
            proposal,
            confirmed_by: Uuid::parse_str("0195f000-0000-7000-8000-000000007004").unwrap(),
        };
        (space, agent, control, command)
    }

    #[test]
    fn application_supplies_metadata_and_commits_only_after_the_port() {
        let (space, _, control, command) = fixtures();
        let mut application = Application::new(Engine::default(), RecordingPort::default());
        application
            .configure_with_metadata(
                control,
                ControlDecisionMetadata {
                    receipt_id: Uuid::parse_str("0195f000-0000-7000-8000-000000007006").unwrap(),
                    decided_at_unix_ms: 1_700_000_000_000,
                },
            )
            .unwrap();
        let decision = application
            .execute_with_metadata(
                command,
                FinancialDecisionMetadata {
                    event_id: Uuid::parse_str("0195f000-0000-7000-8000-000000007007").unwrap(),
                    receipt_id: Uuid::parse_str("0195f000-0000-7000-8000-000000007008").unwrap(),
                    decided_at_unix_ms: 1_700_000_000_001,
                },
            )
            .unwrap();
        let ExecutionDecision::Accepted(result) = decision else {
            panic!("expected acceptance")
        };
        assert_eq!(result.event.sequence, 1);
        assert_eq!(
            result.event.id.to_string(),
            "0195f000-0000-7000-8000-000000007007"
        );
        assert_eq!(application.engine().ledger_for(space).len(), 1);
        assert_eq!(application.port.snapshots.len(), 2);
    }

    #[test]
    fn persistence_failure_never_publishes_a_financial_decision() {
        let (space, _, control, command) = fixtures();
        let mut application = Application::new(Engine::default(), RecordingPort::default());
        application.configure(control).unwrap();
        application.port.fail = true;
        assert!(matches!(
            application.execute(command),
            Err(ApplicationError::Persistence(_))
        ));
        assert!(application.engine().ledger_for(space).is_empty());
    }
}
