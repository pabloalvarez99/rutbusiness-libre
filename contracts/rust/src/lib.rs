//! Strict, transport-only v2 contracts.
//!
//! This crate owns wire parsing and canonical digests. It does not activate an
//! endpoint, authorize a person, persist data, or make a domain decision.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use thiserror::Error;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

pub const COMMAND_V2: &str = "rutbusiness.command.v2";
pub const ACK_V2: &str = "rutbusiness.sync.ack.v2";
pub const ERROR_V2: &str = "rutbusiness.error.v2";
pub const CHANGE_PAGE_V2: &str = "rutbusiness.changes.page.v2";
pub const RECONCILIATION_REQUEST_V2: &str = "rutbusiness.reconciliation.request.v2";
pub const RECONCILIATION_V2: &str = "rutbusiness.reconciliation.v2";
pub const EXPORT_MANIFEST_V2: &str = "rutbusiness.export-manifest.v2";
pub const BACKUP_BUNDLE_V2: &str = "rutbusiness.backup-bundle.v2";
pub const PERSISTENCE_SCHEMA_V1: &str = "rutbusiness.persistence.v1";
pub const CANONICALIZATION_V2: &str = "rutbusiness.canonical-json.v1";
pub const MAX_SAFE_CLP_V2: u64 = 9_007_199_254_740_991;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("{0}")]
pub struct ContractError(pub String);

fn invalid(label: &str, message: &str) -> ContractError {
    ContractError(format!("{label}: {message}"))
}

/// A required JSON member whose value may be null. Unlike `Option<T>`, a
/// missing member does not deserialize successfully.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct Nullable<T>(pub Option<T>);

impl<'de, T> Deserialize<'de> for Nullable<T>
where
    T: Deserialize<'de>,
{
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(deserializer).map(Self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentKindV2 {
    Sale,
    Credit,
    Payment,
    Expense,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaymentMethodV2 {
    Efectivo,
    Transferencia,
    Otro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityV2 {
    RecordSales,
    RecordCredit,
    RecordPayments,
    RecordExpenses,
}

impl IntentKindV2 {
    pub const fn required_capability(self) -> CapabilityV2 {
        match self {
            Self::Sale => CapabilityV2::RecordSales,
            Self::Credit => CapabilityV2::RecordCredit,
            Self::Payment => CapabilityV2::RecordPayments,
            Self::Expense => CapabilityV2::RecordExpenses,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BudgetSnapshotV2 {
    pub max_command_clp: String,
    pub max_commands: String,
    pub executed_commands: String,
}

impl BudgetSnapshotV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        parse_clp(&self.max_command_clp, &format!("{label}.max_command_clp"))?;
        let maximum = parse_u64(&self.max_commands, &format!("{label}.max_commands"), true)?;
        let executed = parse_u64(
            &self.executed_commands,
            &format!("{label}.executed_commands"),
            false,
        )?;
        if executed > maximum {
            return Err(invalid(label, "executed commands exceed snapshot limit"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorizationBindingV2 {
    pub grant_id: String,
    pub grant_version: String,
    pub capability: CapabilityV2,
    pub budget: BudgetSnapshotV2,
}

impl AuthorizationBindingV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        validate_uuid(&self.grant_id, &format!("{label}.grant_id"))?;
        parse_u64(&self.grant_version, &format!("{label}.grant_version"), true)?;
        self.budget.validate(&format!("{label}.budget"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialOperationV2 {
    #[serde(rename = "type")]
    pub operation_type: String,
    pub proposal_id: String,
    pub kind: IntentKindV2,
    pub description: String,
    pub amount_clp: String,
    pub person: Nullable<String>,
    pub payment_method: Nullable<PaymentMethodV2>,
}

impl FinancialOperationV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        if self.operation_type != "record_financial" {
            return Err(invalid(&format!("{label}.type"), "unsupported operation"));
        }
        validate_uuid(&self.proposal_id, &format!("{label}.proposal_id"))?;
        validate_text(&self.description, &format!("{label}.description"), 500)?;
        parse_clp(&self.amount_clp, &format!("{label}.amount_clp"))?;
        if let Some(person) = &self.person.0 {
            validate_text(person, &format!("{label}.person"), 200)?;
        }
        if matches!(self.kind, IntentKindV2::Credit | IntentKindV2::Payment)
            && self.person.0.is_none()
        {
            return Err(invalid(
                &format!("{label}.person"),
                "credit and payment require a person",
            ));
        }
        if (self.kind == IntentKindV2::Credit) != self.payment_method.0.is_none() {
            return Err(invalid(
                &format!("{label}.payment_method"),
                "payment method is incompatible with kind",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MaterialBindingV2 {
    pub space_id: String,
    pub agent_assignment_id: String,
    pub authorization: AuthorizationBindingV2,
    pub operation: FinancialOperationV2,
}

impl MaterialBindingV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        validate_uuid(&self.space_id, &format!("{label}.space_id"))?;
        validate_uuid(
            &self.agent_assignment_id,
            &format!("{label}.agent_assignment_id"),
        )?;
        self.authorization
            .validate(&format!("{label}.authorization"))?;
        self.operation.validate(&format!("{label}.operation"))?;
        if self.authorization.capability != self.operation.kind.required_capability() {
            return Err(invalid(label, "capability is not the operation capability"));
        }
        let amount = parse_clp(
            &self.operation.amount_clp,
            &format!("{label}.operation.amount_clp"),
        )?;
        let maximum = parse_clp(
            &self.authorization.budget.max_command_clp,
            &format!("{label}.authorization.budget.max_command_clp"),
        )?;
        if amount > maximum {
            return Err(invalid(label, "amount exceeds bound budget snapshot"));
        }
        if self.authorization.budget.executed_commands == self.authorization.budget.max_commands {
            return Err(invalid(label, "bound budget snapshot is exhausted"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfirmationV2 {
    pub review_id: String,
    pub reviewed_at: String,
}

impl ConfirmationV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        validate_uuid(&self.review_id, &format!("{label}.review_id"))?;
        validate_timestamp(&self.reviewed_at, &format!("{label}.reviewed_at"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandV2 {
    pub protocol_version: String,
    pub canonicalization: String,
    pub command_id: String,
    pub idempotency_key: String,
    pub binding: MaterialBindingV2,
    pub confirmation: ConfirmationV2,
    pub command_digest: String,
}

impl CommandV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != COMMAND_V2 {
            return Err(invalid(
                "command.v2.protocol_version",
                "unsupported protocol",
            ));
        }
        if self.canonicalization != CANONICALIZATION_V2 {
            return Err(invalid(
                "command.v2.canonicalization",
                "unsupported canonicalization",
            ));
        }
        validate_uuid(&self.command_id, "command.v2.command_id")?;
        validate_uuid(&self.idempotency_key, "command.v2.idempotency_key")?;
        self.binding.validate("command.v2.binding")?;
        self.confirmation.validate("command.v2.confirmation")?;
        validate_digest(&self.command_digest, "command.v2.command_digest")
    }

    pub fn digest_material_json(&self) -> Result<String, ContractError> {
        self.validate()?;
        let mut value = serde_json::to_value(self)
            .map_err(|error| invalid("command.v2", &error.to_string()))?;
        value
            .as_object_mut()
            .expect("command serializes as an object")
            .remove("command_digest");
        canonical_json_v2(&value)
    }

    pub fn computed_digest(&self) -> Result<String, ContractError> {
        let material = self.digest_material_json()?;
        let hash = Sha256::digest(material.as_bytes());
        Ok(format!("sha256:{hash:x}"))
    }

    pub fn verify(&self) -> Result<(), ContractError> {
        let expected = self.computed_digest()?;
        if self.command_digest != expected {
            return Err(invalid("command.v2.command_digest", "digest mismatch"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptedEventV2 {
    pub event_id: String,
    pub sequence: String,
    pub recorded_at: String,
    pub server_confirmer_id: String,
    pub command_id: String,
    pub idempotency_key: String,
    pub command_digest: String,
    pub binding: MaterialBindingV2,
}

impl AcceptedEventV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        validate_uuid(&self.event_id, &format!("{label}.event_id"))?;
        parse_u64(&self.sequence, &format!("{label}.sequence"), true)?;
        validate_timestamp(&self.recorded_at, &format!("{label}.recorded_at"))?;
        validate_uuid(
            &self.server_confirmer_id,
            &format!("{label}.server_confirmer_id"),
        )?;
        validate_uuid(&self.command_id, &format!("{label}.command_id"))?;
        validate_uuid(&self.idempotency_key, &format!("{label}.idempotency_key"))?;
        validate_digest(&self.command_digest, &format!("{label}.command_digest"))?;
        self.binding.validate(&format!("{label}.binding"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReceiptV2 {
    pub receipt_id: String,
    pub event_id: String,
    pub sequence: String,
    pub recorded_at: String,
    pub server_confirmer_id: String,
    pub command_id: String,
    pub idempotency_key: String,
    pub command_digest: String,
    pub binding: MaterialBindingV2,
}

impl ReceiptV2 {
    fn validate(&self, label: &str) -> Result<(), ContractError> {
        validate_uuid(&self.receipt_id, &format!("{label}.receipt_id"))?;
        AcceptedEventV2 {
            event_id: self.event_id.clone(),
            sequence: self.sequence.clone(),
            recorded_at: self.recorded_at.clone(),
            server_confirmer_id: self.server_confirmer_id.clone(),
            command_id: self.command_id.clone(),
            idempotency_key: self.idempotency_key.clone(),
            command_digest: self.command_digest.clone(),
            binding: self.binding.clone(),
        }
        .validate(label)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AckV2 {
    pub protocol_version: String,
    pub command_protocol_version: String,
    pub canonicalization: String,
    pub command_id: String,
    pub idempotency_key: String,
    pub command_digest: String,
    pub binding: MaterialBindingV2,
    pub server_confirmer_id: String,
    pub accepted_event: AcceptedEventV2,
    pub receipt: ReceiptV2,
}

impl AckV2 {
    pub fn validate_for(&self, command: Option<&CommandV2>) -> Result<(), ContractError> {
        if self.protocol_version != ACK_V2
            || self.command_protocol_version != COMMAND_V2
            || self.canonicalization != CANONICALIZATION_V2
        {
            return Err(invalid("ack.v2", "unsupported protocol"));
        }
        validate_uuid(&self.command_id, "ack.v2.command_id")?;
        validate_uuid(&self.idempotency_key, "ack.v2.idempotency_key")?;
        validate_digest(&self.command_digest, "ack.v2.command_digest")?;
        self.binding.validate("ack.v2.binding")?;
        validate_uuid(&self.server_confirmer_id, "ack.v2.server_confirmer_id")?;
        self.accepted_event.validate("ack.v2.accepted_event")?;
        self.receipt.validate("ack.v2.receipt")?;
        let event = &self.accepted_event;
        let receipt = &self.receipt;
        if event.command_id != self.command_id
            || receipt.command_id != self.command_id
            || event.idempotency_key != self.idempotency_key
            || receipt.idempotency_key != self.idempotency_key
            || event.command_digest != self.command_digest
            || receipt.command_digest != self.command_digest
            || event.server_confirmer_id != self.server_confirmer_id
            || receipt.server_confirmer_id != self.server_confirmer_id
            || event.binding != self.binding
            || receipt.binding != self.binding
        {
            return Err(invalid(
                "ack.v2",
                "event or receipt is not materially bound",
            ));
        }
        if receipt.event_id != event.event_id
            || receipt.sequence != event.sequence
            || receipt.recorded_at != event.recorded_at
        {
            return Err(invalid(
                "ack.v2",
                "receipt does not identify the accepted event",
            ));
        }
        if let Some(command) = command
            && (self.command_id != command.command_id
                || self.idempotency_key != command.idempotency_key
                || self.command_digest != command.command_digest
                || self.binding != command.binding)
        {
            return Err(invalid("ack.v2", "ACK belongs to another command"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCodeV2 {
    UnknownProtocol,
    UnknownField,
    InvalidUuid,
    MalformedMoney,
    InvalidCommandDigest,
    IdempotencyConflict,
    ValidationFailed,
    AuthorizationDenied,
    CapabilityDenied,
    BudgetExceeded,
    BudgetExhausted,
    PersistenceUnavailable,
    TemporarilyUnavailable,
    InternalError,
}

impl ErrorCodeV2 {
    pub const fn retryable(self) -> bool {
        matches!(
            self,
            Self::PersistenceUnavailable | Self::TemporarilyUnavailable | Self::InternalError
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorV2 {
    pub protocol_version: String,
    pub request_protocol_version: Nullable<String>,
    pub command_id: Nullable<String>,
    pub idempotency_key: Nullable<String>,
    pub code: ErrorCodeV2,
    pub retryable: bool,
    pub message: String,
}

impl ErrorV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != ERROR_V2 || self.retryable != self.code.retryable() {
            return Err(invalid("error.v2", "protocol or retryability mismatch"));
        }
        if let Some(value) = &self.command_id.0 {
            validate_uuid(value, "error.v2.command_id")?;
        }
        if let Some(value) = &self.idempotency_key.0 {
            validate_uuid(value, "error.v2.idempotency_key")?;
        }
        validate_text(&self.message, "error.v2.message", 500)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReconcileEntryV2 {
    pub sequence: String,
    pub event_id: String,
    pub command_id: String,
    pub command_digest: String,
}

fn validate_reconcile_entries(
    entries: &[ReconcileEntryV2],
    label: &str,
) -> Result<(), ContractError> {
    let mut previous = 0;
    let mut events = HashSet::new();
    let mut commands = HashSet::new();
    for entry in entries {
        let sequence = parse_u64(&entry.sequence, &format!("{label}.sequence"), true)?;
        validate_uuid(&entry.event_id, &format!("{label}.event_id"))?;
        validate_uuid(&entry.command_id, &format!("{label}.command_id"))?;
        validate_digest(&entry.command_digest, &format!("{label}.command_digest"))?;
        if sequence <= previous
            || !events.insert(&entry.event_id)
            || !commands.insert(&entry.command_id)
        {
            return Err(invalid(
                label,
                "sequence and IDs must be unique and increasing",
            ));
        }
        previous = sequence;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReconciliationRequestV2 {
    pub protocol_version: String,
    pub space_id: String,
    pub accepted: Vec<ReconcileEntryV2>,
}

impl ReconciliationRequestV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != RECONCILIATION_REQUEST_V2 {
            return Err(invalid("reconciliation-request.v2", "unsupported protocol"));
        }
        validate_uuid(&self.space_id, "reconciliation-request.v2.space_id")?;
        validate_reconcile_entries(&self.accepted, "reconciliation-request.v2.accepted")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReconciliationStatusV2 {
    InSync,
    Diverged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReconciliationV2 {
    pub protocol_version: String,
    pub space_id: String,
    pub status: ReconciliationStatusV2,
    pub remote_sequence: String,
    pub missing_on_client: Vec<ReconcileEntryV2>,
    pub unknown_to_server: Vec<ReconcileEntryV2>,
}

impl ReconciliationV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != RECONCILIATION_V2 {
            return Err(invalid("reconciliation.v2", "unsupported protocol"));
        }
        validate_uuid(&self.space_id, "reconciliation.v2.space_id")?;
        parse_u64(
            &self.remote_sequence,
            "reconciliation.v2.remote_sequence",
            false,
        )?;
        validate_reconcile_entries(
            &self.missing_on_client,
            "reconciliation.v2.missing_on_client",
        )?;
        validate_reconcile_entries(
            &self.unknown_to_server,
            "reconciliation.v2.unknown_to_server",
        )?;
        let empty = self.missing_on_client.is_empty() && self.unknown_to_server.is_empty();
        if empty != (self.status == ReconciliationStatusV2::InSync) {
            return Err(invalid(
                "reconciliation.v2",
                "status contradicts differences",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeV2 {
    pub change_type: String,
    pub sequence: String,
    pub event: AcceptedEventV2,
    pub receipt: ReceiptV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangePageV2 {
    pub protocol_version: String,
    pub space_id: String,
    pub from_sequence: String,
    pub next_cursor: Nullable<String>,
    pub has_more: bool,
    pub changes: Vec<ChangeV2>,
}

impl ChangePageV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != CHANGE_PAGE_V2 {
            return Err(invalid("change-page.v2", "unsupported protocol"));
        }
        validate_uuid(&self.space_id, "change-page.v2.space_id")?;
        let mut previous = parse_u64(&self.from_sequence, "change-page.v2.from_sequence", false)?;
        for change in &self.changes {
            if change.change_type != "financial_accepted" {
                return Err(invalid("change-page.v2.change_type", "unsupported change"));
            }
            let sequence = parse_u64(&change.sequence, "change-page.v2.sequence", true)?;
            change.event.validate("change-page.v2.event")?;
            change.receipt.validate("change-page.v2.receipt")?;
            if sequence <= previous
                || change.event.sequence != change.sequence
                || change.receipt.sequence != change.sequence
                || change.receipt.event_id != change.event.event_id
            {
                return Err(invalid(
                    "change-page.v2",
                    "non-increasing or unbound change",
                ));
            }
            previous = sequence;
        }
        if self.has_more != self.next_cursor.0.is_some() {
            return Err(invalid("change-page.v2", "cursor contradicts has_more"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportFileV2 {
    pub path: String,
    pub media_type: String,
    pub bytes: String,
    pub records: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportManifestV2 {
    pub protocol_version: String,
    pub canonicalization: String,
    pub export_id: String,
    pub account_id: String,
    pub space_id: String,
    pub created_at: String,
    pub contract_version: String,
    pub schema_version: String,
    pub sequence_start: String,
    pub sequence_end: String,
    pub next_sequence: String,
    pub total_records: String,
    pub files: Vec<ExportFileV2>,
    pub root_digest: String,
}

impl ExportManifestV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != EXPORT_MANIFEST_V2
            || self.canonicalization != CANONICALIZATION_V2
            || self.contract_version != COMMAND_V2
            || self.schema_version != PERSISTENCE_SCHEMA_V1
        {
            return Err(invalid("export-manifest.v2", "unsupported protocol"));
        }
        validate_uuid(&self.export_id, "export-manifest.v2.export_id")?;
        validate_uuid(&self.account_id, "export-manifest.v2.account_id")?;
        validate_uuid(&self.space_id, "export-manifest.v2.space_id")?;
        validate_timestamp(&self.created_at, "export-manifest.v2.created_at")?;
        validate_digest(&self.root_digest, "export-manifest.v2.root_digest")?;
        let start = parse_u64(
            &self.sequence_start,
            "export-manifest.v2.sequence_start",
            false,
        )?;
        let end = parse_u64(&self.sequence_end, "export-manifest.v2.sequence_end", false)?;
        let next = parse_u64(
            &self.next_sequence,
            "export-manifest.v2.next_sequence",
            true,
        )?;
        if (start == 0) != (end == 0) || start > end || end.checked_add(1) != Some(next) {
            return Err(invalid("export-manifest.v2", "invalid sequence boundaries"));
        }
        let total = parse_u64(
            &self.total_records,
            "export-manifest.v2.total_records",
            false,
        )?;
        let mut counted = 0_u64;
        let mut previous = "";
        for file in &self.files {
            if !safe_path(&file.path) || file.path.as_str() <= previous {
                return Err(invalid(
                    "export-manifest.v2.files",
                    "paths must be safe, unique, and sorted",
                ));
            }
            if !valid_media_type(&file.media_type) {
                return Err(invalid("export-manifest.v2.files", "invalid media type"));
            }
            parse_u64(&file.bytes, "export-manifest.v2.files.bytes", false)?;
            counted = counted
                .checked_add(parse_u64(
                    &file.records,
                    "export-manifest.v2.files.records",
                    false,
                )?)
                .ok_or_else(|| invalid("export-manifest.v2.files", "record count overflow"))?;
            validate_digest(&file.sha256, "export-manifest.v2.files.sha256")?;
            previous = &file.path;
        }
        if counted != total {
            return Err(invalid(
                "export-manifest.v2.total_records",
                "does not equal file record counts",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupFileV2 {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupBundleV2 {
    pub protocol_version: String,
    pub manifest: ExportManifestV2,
    pub files: Vec<BackupFileV2>,
}

impl BackupBundleV2 {
    pub fn computed_root_digest(&self) -> Result<String, ContractError> {
        let mut material = serde_json::to_value(self)
            .map_err(|error| invalid("backup-bundle.v2", &error.to_string()))?;
        material
            .as_object_mut()
            .and_then(|bundle| bundle.get_mut("manifest"))
            .and_then(Value::as_object_mut)
            .expect("bundle manifest serializes as an object")
            .remove("root_digest");
        let canonical = canonical_json_v2(&material)?;
        Ok(format!("sha256:{:x}", Sha256::digest(canonical.as_bytes())))
    }

    pub fn validate(&self) -> Result<(), ContractError> {
        if self.protocol_version != BACKUP_BUNDLE_V2 {
            return Err(invalid("backup-bundle.v2", "unsupported protocol"));
        }
        self.manifest.validate()?;
        if self.files.len() != self.manifest.files.len() {
            return Err(invalid(
                "backup-bundle.v2.files",
                "file inventory length mismatch",
            ));
        }
        for (file, inventory) in self.files.iter().zip(&self.manifest.files) {
            if file.path != inventory.path || !safe_path(&file.path) {
                return Err(invalid(
                    "backup-bundle.v2.files",
                    "file inventory order or path mismatch",
                ));
            }
            if (!file.content.is_empty() && !file.content.ends_with('\n'))
                || file.content.contains('\r')
                || file.content.lines().any(str::is_empty)
            {
                return Err(invalid(
                    "backup-bundle.v2.files",
                    "files must be canonical LF-delimited records",
                ));
            }
            let bytes = file.content.len() as u64;
            let records = file.content.lines().count() as u64;
            let digest = format!("sha256:{:x}", Sha256::digest(file.content.as_bytes()));
            if inventory.bytes != bytes.to_string()
                || inventory.records != records.to_string()
                || inventory.sha256 != digest
            {
                return Err(invalid(
                    "backup-bundle.v2.files",
                    "file length, record count, or digest mismatch",
                ));
            }
        }
        if self.computed_root_digest()? != self.manifest.root_digest {
            return Err(invalid("backup-bundle.v2.root_digest", "digest mismatch"));
        }
        Ok(())
    }
}

/// Canonical JSON used by command digests. Protocol structures contain no JSON
/// numbers; strings are validated before this function is used for a command.
pub fn canonical_json_v2(value: &Value) -> Result<String, ContractError> {
    match value {
        Value::Null => Ok("null".to_owned()),
        Value::Bool(value) => Ok(value.to_string()),
        Value::String(value) => serde_json::to_string(value)
            .map_err(|error| invalid("canonical-json", &error.to_string())),
        Value::Array(values) => {
            let children = values
                .iter()
                .map(canonical_json_v2)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(format!("[{}]", children.join(",")))
        }
        Value::Object(values) => {
            let mut entries = values.iter().collect::<Vec<_>>();
            entries.sort_by_key(|(key, _)| *key);
            let children = entries
                .into_iter()
                .map(|(key, value)| {
                    Ok(format!(
                        "{}:{}",
                        serde_json::to_string(key)
                            .map_err(|error| invalid("canonical-json", &error.to_string()))?,
                        canonical_json_v2(value)?
                    ))
                })
                .collect::<Result<Vec<_>, ContractError>>()?;
            Ok(format!("{{{}}}", children.join(",")))
        }
        Value::Number(_) => Err(invalid(
            "canonical-json",
            "JSON numbers are forbidden in v2 protocol material",
        )),
    }
}

fn parse_u64(value: &str, label: &str, positive: bool) -> Result<u64, ContractError> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid(label, "invalid canonical decimal"));
    }
    let parsed = value
        .parse::<u64>()
        .map_err(|_| invalid(label, "decimal outside u64 boundary"))?;
    if positive && parsed == 0 {
        return Err(invalid(label, "decimal must be positive"));
    }
    Ok(parsed)
}

fn parse_clp(value: &str, label: &str) -> Result<u64, ContractError> {
    let parsed = parse_u64(value, label, true)?;
    if parsed > MAX_SAFE_CLP_V2 {
        return Err(invalid(label, "malformed canonical CLP"));
    }
    Ok(parsed)
}

fn validate_uuid(value: &str, label: &str) -> Result<(), ContractError> {
    let bytes = value.as_bytes();
    let shape = bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes.iter().enumerate().all(|(index, byte)| {
            matches!(index, 8 | 13 | 18 | 23)
                || byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
        })
        && matches!(bytes[14], b'1'..=b'8')
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b');
    if !shape
        || Uuid::parse_str(value)
            .ok()
            .is_none_or(|parsed| parsed.to_string() != value)
    {
        return Err(invalid(label, "invalid canonical UUID"));
    }
    Ok(())
}

fn validate_digest(value: &str, label: &str) -> Result<(), ContractError> {
    if value.len() != 71
        || !value.starts_with("sha256:")
        || !value[7..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(invalid(label, "invalid sha256 digest"));
    }
    Ok(())
}

fn validate_text(value: &str, label: &str, maximum: usize) -> Result<(), ContractError> {
    if value.is_empty()
        || value.trim() != value
        || value.nfc().collect::<String>() != value
        || value.chars().count() > maximum
    {
        return Err(invalid(label, "text must be non-empty, trimmed NFC"));
    }
    Ok(())
}

fn validate_timestamp(value: &str, label: &str) -> Result<(), ContractError> {
    let bytes = value.as_bytes();
    let valid_shape = bytes.len() == 24
        && matches!(bytes[4], b'-')
        && matches!(bytes[7], b'-')
        && matches!(bytes[10], b'T')
        && matches!(bytes[13], b':')
        && matches!(bytes[16], b':')
        && matches!(bytes[19], b'.')
        && matches!(bytes[23], b'Z')
        && bytes.iter().enumerate().all(|(index, byte)| {
            matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 23) || byte.is_ascii_digit()
        });
    if !valid_shape {
        return Err(invalid(label, "timestamp must be UTC with milliseconds"));
    }
    let number = |range: std::ops::Range<usize>| {
        value[range]
            .parse::<u32>()
            .expect("timestamp shape checked")
    };
    let year = number(0..4);
    let month = number(5..7);
    let day = number(8..10);
    let hour = number(11..13);
    let minute = number(14..16);
    let second = number(17..19);
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    if year == 0 || day == 0 || day > days || hour > 23 || minute > 59 || second > 59 {
        return Err(invalid(label, "invalid timestamp"));
    }
    Ok(())
}

fn safe_path(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('/')
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-/".contains(&byte)
        })
        && !value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        && value
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

fn valid_media_type(value: &str) -> bool {
    let mut parts = value.split('/');
    let valid = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".+-".contains(&byte)
            })
    };
    parts.next().is_some_and(valid) && parts.next().is_some_and(valid) && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct GoldenCorpus {
        cases: Vec<GoldenCase>,
        idempotency_changes: Vec<IdempotencyChange>,
    }

    #[derive(Deserialize)]
    struct GoldenCase {
        name: String,
        valid: bool,
        command: Value,
        canonical: Option<String>,
        digest: Option<String>,
    }

    #[derive(Deserialize)]
    struct IdempotencyChange {
        name: String,
        original: Value,
        changed: Value,
        original_digest: String,
        changed_digest: String,
    }

    fn corpus() -> GoldenCorpus {
        serde_json::from_str(include_str!("../../fixtures/canonicalization.v2.json"))
            .expect("valid fixture JSON")
    }

    fn parse_and_verify(value: Value) -> Result<CommandV2, String> {
        let command: CommandV2 =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        command.verify().map_err(|error| error.to_string())?;
        Ok(command)
    }

    #[test]
    fn rust_accepts_and_rejects_the_shared_command_corpus() {
        for case in corpus().cases {
            let parsed = parse_and_verify(case.command);
            assert_eq!(parsed.is_ok(), case.valid, "{}: {parsed:?}", case.name);
            if let Ok(command) = parsed {
                assert_eq!(
                    command.digest_material_json().unwrap(),
                    case.canonical.expect("valid case canonical")
                );
                assert_eq!(
                    command.computed_digest().unwrap(),
                    case.digest.expect("valid case digest")
                );
            }
        }
    }

    #[test]
    fn changing_one_material_field_changes_the_idempotency_digest() {
        for fixture in corpus().idempotency_changes {
            let original: CommandV2 = serde_json::from_value(fixture.original).unwrap();
            let changed: CommandV2 = serde_json::from_value(fixture.changed).unwrap();
            assert_eq!(
                original.computed_digest().unwrap(),
                fixture.original_digest,
                "{}",
                fixture.name
            );
            assert_eq!(
                changed.computed_digest().unwrap(),
                fixture.changed_digest,
                "{}",
                fixture.name
            );
            assert_ne!(
                fixture.original_digest, fixture.changed_digest,
                "{}",
                fixture.name
            );
            original.verify().unwrap();
            changed.verify().unwrap();
        }
    }

    #[test]
    fn backup_bundle_digest_covers_the_strict_ordered_inventory() {
        let mut bundle: BackupBundleV2 =
            serde_json::from_str(include_str!("../../fixtures/backup-bundle.v2.json")).unwrap();
        bundle.validate().unwrap();
        assert_eq!(
            bundle.computed_root_digest().unwrap(),
            "sha256:ccf8a11033480b49e8e8ce6e891eb976f4406d74ce8cc52888ce0207df502ef7"
        );
        bundle.files[0].content = "{}\n".to_owned();
        assert!(bundle.validate().is_err());
    }

    #[test]
    fn all_foundation_wire_types_deny_unknown_fields() {
        let error = serde_json::json!({
            "protocol_version": ERROR_V2,
            "request_protocol_version": COMMAND_V2,
            "command_id": null,
            "idempotency_key": null,
            "code": "persistence_unavailable",
            "retryable": true,
            "message": "No se pudo guardar",
            "extra": true
        });
        assert!(serde_json::from_value::<ErrorV2>(error).is_err());
    }
}
