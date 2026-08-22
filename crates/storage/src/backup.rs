use crate::{
    ConformanceFault, ConformanceFaultPoint, PersistenceError, PostgresAdmin, SqliteAdapter,
    capability_text, parse_capability,
};
use rutbusiness_application::{
    AssignmentBackupRow, BackupPersistencePort, CommandBackupRow, ConsumerAckBackupRow,
    EconomicHistoryBackupRow, GrantBackupRow, SequenceBackupRow, SpaceBackupCorpus, SpaceBackupRow,
};
use rutbusiness_contracts::{
    BACKUP_BUNDLE_V2, BackupBundleV2, BackupFileV2, CANONICALIZATION_V2, COMMAND_V2,
    EXPORT_MANIFEST_V2, ExportFileV2, ExportManifestV2, Nullable, PERSISTENCE_SCHEMA_V1,
    canonical_json_v2,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{Row, postgres::PgRow, sqlite::SqliteRow};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

const MAX_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
const MEDIA_NDJSON: &str = "application/x-ndjson";
const PATH_ASSIGNMENTS: &str = "data/assignments.ndjson";
const PATH_COMMANDS: &str = "data/commands.ndjson";
const PATH_CONSUMER_ACKS: &str = "data/consumer-acks.ndjson";
const PATH_GRANTS: &str = "data/grants.ndjson";
const PATH_HISTORY: &str = "data/history.ndjson";
const PATH_SPACE: &str = "data/space.ndjson";
const PATH_STATE: &str = "data/state.ndjson";
const EXPECTED_PATHS: [&str; 7] = [
    PATH_ASSIGNMENTS,
    PATH_COMMANDS,
    PATH_CONSUMER_ACKS,
    PATH_GRANTS,
    PATH_HISTORY,
    PATH_SPACE,
    PATH_STATE,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportMetadata {
    pub export_id: Uuid,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct ValidatedBackup {
    bundle: BackupBundleV2,
    corpus: SpaceBackupCorpus,
}

impl ValidatedBackup {
    pub const fn manifest(&self) -> &ExportManifestV2 {
        &self.bundle.manifest
    }

    pub const fn corpus(&self) -> &SpaceBackupCorpus {
        &self.corpus
    }

    pub fn into_corpus(self) -> SpaceBackupCorpus {
        self.corpus
    }
}

pub async fn export_bundle<P>(
    port: &P,
    space_id: Uuid,
    metadata: ExportMetadata,
) -> Result<Vec<u8>, PersistenceError>
where
    P: BackupPersistencePort<Error = PersistenceError>,
{
    let corpus = port.export_space(space_id).await?;
    encode_bundle(&corpus, metadata)
}

pub async fn restore_bundle<P>(port: &P, backup: &ValidatedBackup) -> Result<(), PersistenceError>
where
    P: BackupPersistencePort<Error = PersistenceError>,
{
    port.restore_space(backup.corpus()).await
}

pub fn encode_bundle(
    corpus: &SpaceBackupCorpus,
    metadata: ExportMetadata,
) -> Result<Vec<u8>, PersistenceError> {
    validate_corpus(corpus)?;
    let files = corpus_files(corpus)?;
    let total_records = files.iter().try_fold(0_u64, |total, (_, content)| {
        total
            .checked_add(record_count(content))
            .ok_or_else(|| backup_error("record count overflow"))
    })?;
    let history_count = u64::try_from(corpus.history.len())
        .map_err(|_| backup_error("history count outside u64"))?;
    let sequence_start = if history_count == 0 { 0 } else { 1 };
    let inventory = files
        .iter()
        .map(|(path, content)| ExportFileV2 {
            path: (*path).to_owned(),
            media_type: MEDIA_NDJSON.to_owned(),
            bytes: content.len().to_string(),
            records: record_count(content).to_string(),
            sha256: sha256(content.as_bytes()),
        })
        .collect();
    let mut bundle = BackupBundleV2 {
        protocol_version: BACKUP_BUNDLE_V2.to_owned(),
        manifest: ExportManifestV2 {
            protocol_version: EXPORT_MANIFEST_V2.to_owned(),
            canonicalization: CANONICALIZATION_V2.to_owned(),
            export_id: metadata.export_id.to_string(),
            account_id: corpus.space.account_id.clone(),
            space_id: corpus.space.space_id.clone(),
            created_at: metadata.created_at,
            contract_version: COMMAND_V2.to_owned(),
            schema_version: PERSISTENCE_SCHEMA_V1.to_owned(),
            sequence_start: sequence_start.to_string(),
            sequence_end: history_count.to_string(),
            next_sequence: corpus.sequence.next_sequence.clone(),
            total_records: total_records.to_string(),
            files: inventory,
            root_digest: sha256(&[]),
        },
        files: files
            .into_iter()
            .map(|(path, content)| BackupFileV2 {
                path: path.to_owned(),
                content,
            })
            .collect(),
    };
    bundle.manifest.root_digest = bundle
        .computed_root_digest()
        .map_err(|error| backup_error(error.to_string()))?;
    bundle
        .validate()
        .map_err(|error| backup_error(error.to_string()))?;
    serde_json::to_vec(&bundle).map_err(|error| backup_error(error.to_string()))
}

pub fn decode_bundle(
    bytes: &[u8],
    expected_space_id: Uuid,
) -> Result<ValidatedBackup, PersistenceError> {
    if u64::try_from(bytes.len()).map_or(true, |size| size > MAX_BUNDLE_BYTES) {
        return Err(backup_error("bundle exceeds the 512 MiB operator limit"));
    }
    let bundle: BackupBundleV2 =
        serde_json::from_slice(bytes).map_err(|error| backup_error(error.to_string()))?;
    bundle
        .validate()
        .map_err(|error| backup_error(error.to_string()))?;
    if bundle.manifest.space_id != expected_space_id.to_string() {
        return Err(backup_error("bundle belongs to a different space"));
    }
    let actual_paths = bundle
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect::<Vec<_>>();
    if actual_paths != EXPECTED_PATHS {
        return Err(backup_error(
            "unsupported or incomplete canonical file corpus",
        ));
    }

    let assignments = parse_ndjson(&bundle.files[0].content)?;
    let commands = parse_ndjson(&bundle.files[1].content)?;
    let consumer_acks = parse_ndjson(&bundle.files[2].content)?;
    let grants = parse_ndjson(&bundle.files[3].content)?;
    let history = parse_ndjson(&bundle.files[4].content)?;
    let space_rows: Vec<SpaceBackupRow> = parse_ndjson(&bundle.files[5].content)?;
    let sequence_rows: Vec<SequenceBackupRow> = parse_ndjson(&bundle.files[6].content)?;
    if space_rows.len() != 1 || sequence_rows.len() != 1 {
        return Err(backup_error(
            "space and state files require exactly one record",
        ));
    }
    let corpus = SpaceBackupCorpus {
        space: space_rows.into_iter().next().expect("length checked"),
        assignments,
        grants,
        commands,
        history,
        consumer_acks,
        sequence: sequence_rows.into_iter().next().expect("length checked"),
    };
    validate_corpus(&corpus)?;
    let history_count = corpus.history.len().to_string();
    let expected_start = if corpus.history.is_empty() { "0" } else { "1" };
    if bundle.manifest.account_id != corpus.space.account_id
        || bundle.manifest.space_id != corpus.space.space_id
        || bundle.manifest.sequence_start != expected_start
        || bundle.manifest.sequence_end != history_count
        || bundle.manifest.next_sequence != corpus.sequence.next_sequence
    {
        return Err(backup_error(
            "manifest identity or sequence boundary mismatch",
        ));
    }
    Ok(ValidatedBackup { bundle, corpus })
}

pub fn logical_corpus_digest(corpus: &SpaceBackupCorpus) -> Result<String, PersistenceError> {
    validate_corpus(corpus)?;
    let values = corpus_files(corpus)?
        .into_iter()
        .map(|(path, content)| {
            serde_json::json!({
                "content": content,
                "path": path,
                "sha256": sha256(content.as_bytes()),
            })
        })
        .collect::<Vec<_>>();
    let canonical = canonical_json_v2(&Value::Array(values))
        .map_err(|error| backup_error(error.to_string()))?;
    Ok(sha256(canonical.as_bytes()))
}

pub fn read_bundle(
    path: impl AsRef<Path>,
    expected_space_id: Uuid,
) -> Result<ValidatedBackup, PersistenceError> {
    let path = path.as_ref();
    let metadata = fs::metadata(path)?;
    if metadata.len() > MAX_BUNDLE_BYTES {
        return Err(backup_error("bundle exceeds the 512 MiB operator limit"));
    }
    decode_bundle(&fs::read(path)?, expected_space_id)
}

pub fn write_bundle_atomic(path: impl AsRef<Path>, bytes: &[u8]) -> Result<(), PersistenceError> {
    write_bundle_atomic_inner(path.as_ref(), bytes, None)
}

/// Conformance-only entry point for replaying interruption immediately before
/// or after durable publication of the final bundle name.
pub fn write_bundle_atomic_with_fault(
    path: impl AsRef<Path>,
    bytes: &[u8],
    fault: &ConformanceFault,
) -> Result<(), PersistenceError> {
    write_bundle_atomic_inner(path.as_ref(), bytes, Some(fault))
}

fn write_bundle_atomic_inner(
    destination: &Path,
    bytes: &[u8],
    fault: Option<&ConformanceFault>,
) -> Result<(), PersistenceError> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if destination.exists() {
        return Err(backup_error("output already exists; refusing to overwrite"));
    }
    let name = destination
        .file_name()
        .ok_or_else(|| backup_error("output path has no file name"))?
        .to_string_lossy();
    let temporary = parent.join(format!(".{name}.{}.tmp", Uuid::now_v7()));
    let mut cleanup = TemporaryFile::new(temporary.clone());
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    #[cfg(unix)]
    fs::set_permissions(&temporary, {
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(0o600)
    })?;
    if let Some(fault) = fault {
        fault.check(ConformanceFaultPoint::BeforeBackupFinalize)?;
    }
    fs::hard_link(&temporary, destination).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            backup_error("output already exists; refusing to overwrite")
        } else {
            PersistenceError::Io(error)
        }
    })?;
    fs::remove_file(&temporary)?;
    cleanup.disarm();
    File::open(parent)?.sync_all()?;
    if let Some(fault) = fault {
        fault.check(ConformanceFaultPoint::AfterBackupFinalize)?;
    }
    Ok(())
}

struct TemporaryFile {
    path: PathBuf,
    armed: bool,
}

impl TemporaryFile {
    const fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    const fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TemporaryFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn corpus_files(
    corpus: &SpaceBackupCorpus,
) -> Result<Vec<(&'static str, String)>, PersistenceError> {
    Ok(vec![
        (PATH_ASSIGNMENTS, ndjson(&corpus.assignments)?),
        (PATH_COMMANDS, ndjson(&corpus.commands)?),
        (PATH_CONSUMER_ACKS, ndjson(&corpus.consumer_acks)?),
        (PATH_GRANTS, ndjson(&corpus.grants)?),
        (PATH_HISTORY, ndjson(&corpus.history)?),
        (PATH_SPACE, ndjson(std::slice::from_ref(&corpus.space))?),
        (PATH_STATE, ndjson(std::slice::from_ref(&corpus.sequence))?),
    ])
}

fn ndjson<T: Serialize>(rows: &[T]) -> Result<String, PersistenceError> {
    let mut output = String::new();
    for row in rows {
        let value = serde_json::to_value(row).map_err(|error| backup_error(error.to_string()))?;
        output
            .push_str(&canonical_json_v2(&value).map_err(|error| backup_error(error.to_string()))?);
        output.push('\n');
    }
    Ok(output)
}

fn parse_ndjson<T>(content: &str) -> Result<Vec<T>, PersistenceError>
where
    T: DeserializeOwned + Serialize,
{
    content
        .lines()
        .map(|line| {
            let value: Value =
                serde_json::from_str(line).map_err(|error| backup_error(error.to_string()))?;
            let canonical =
                canonical_json_v2(&value).map_err(|error| backup_error(error.to_string()))?;
            if canonical != line {
                return Err(backup_error("non-canonical record bytes"));
            }
            serde_json::from_value(value).map_err(|error| backup_error(error.to_string()))
        })
        .collect()
}

fn record_count(content: &str) -> u64 {
    content.lines().count() as u64
}

fn validate_corpus(corpus: &SpaceBackupCorpus) -> Result<(), PersistenceError> {
    let space_id = canonical_uuid(&corpus.space.space_id, "space.space_id")?;
    canonical_uuid(&corpus.space.account_id, "space.account_id")?;
    valid_timestamp(&corpus.space.created_at, "space.created_at")?;
    if corpus.sequence.space_id != corpus.space.space_id {
        return Err(backup_error("sequence state belongs to another space"));
    }

    let mut assignments = HashSet::new();
    let mut previous_assignment = "";
    for row in &corpus.assignments {
        if row.space_id != corpus.space.space_id {
            return Err(backup_error("assignment belongs to another space"));
        }
        canonical_uuid(&row.agent_assignment_id, "assignment.agent_assignment_id")?;
        valid_text(&row.display_name, "assignment.display_name", 200)?;
        valid_timestamp(&row.created_at, "assignment.created_at")?;
        if row.agent_assignment_id.as_str() <= previous_assignment
            || !assignments.insert(row.agent_assignment_id.clone())
        {
            return Err(backup_error(
                "assignments must be unique and canonically ordered",
            ));
        }
        previous_assignment = &row.agent_assignment_id;
    }

    let mut grants = HashSet::new();
    let mut active_grants = HashSet::new();
    let mut previous_grant: Option<(&str, u64, &str)> = None;
    for row in &corpus.grants {
        require_assignment(
            &row.space_id,
            &row.agent_assignment_id,
            corpus,
            &assignments,
        )?;
        canonical_uuid(&row.grant_id, "grant.grant_id")?;
        let version = canonical_u64(&row.grant_version, true, "grant.grant_version")?;
        let max_command = canonical_u64(&row.max_command_clp, true, "grant.max_command_clp")?;
        if max_command > rutbusiness_contracts::MAX_SAFE_CLP_V2 {
            return Err(backup_error(
                "grant CLP exceeds the strict contract boundary",
            ));
        }
        let maximum = canonical_u64(&row.max_commands, true, "grant.max_commands")?;
        let executed = canonical_u64(&row.executed_commands, false, "grant.executed_commands")?;
        if executed > maximum {
            return Err(backup_error("grant executed count exceeds its budget"));
        }
        valid_timestamp(&row.updated_at, "grant.updated_at")?;
        let key = (
            row.agent_assignment_id.clone(),
            row.grant_id.clone(),
            row.grant_version.clone(),
        );
        if !grants.insert(key) {
            return Err(backup_error("duplicate grant"));
        }
        if row.active && !active_grants.insert(row.agent_assignment_id.clone()) {
            return Err(backup_error("multiple active grants for one assignment"));
        }
        if let Some(previous) = previous_grant
            && (
                row.agent_assignment_id.as_str(),
                version,
                row.grant_id.as_str(),
            ) <= previous
        {
            return Err(backup_error("grants are not in canonical order"));
        }
        previous_grant = Some((&row.agent_assignment_id, version, &row.grant_id));
    }

    let mut commands_by_id = HashMap::new();
    let mut idempotency = HashSet::new();
    let mut previous_command: Option<(&str, &str)> = None;
    for row in &corpus.commands {
        require_assignment(
            &row.space_id,
            &row.agent_assignment_id,
            corpus,
            &assignments,
        )?;
        if !matches!(row.status.as_str(), "accepted" | "denied") {
            return Err(backup_error("unsupported durable command status"));
        }
        valid_timestamp(&row.created_at, "command.created_at")?;
        row.command
            .verify()
            .map_err(|error| backup_error(error.to_string()))?;
        if row.command.binding.space_id != row.space_id
            || row.command.binding.agent_assignment_id != row.agent_assignment_id
        {
            return Err(backup_error("command material is cross-scoped"));
        }
        let grant_key = (
            row.agent_assignment_id.clone(),
            row.command.binding.authorization.grant_id.clone(),
            row.command.binding.authorization.grant_version.clone(),
        );
        if !grants.contains(&grant_key) {
            return Err(backup_error("command references an absent grant"));
        }
        let command_key = (
            row.agent_assignment_id.clone(),
            row.command.command_id.clone(),
        );
        if commands_by_id.insert(command_key, row).is_some()
            || !idempotency.insert((
                row.agent_assignment_id.clone(),
                row.command.idempotency_key.clone(),
            ))
        {
            return Err(backup_error("duplicate command or idempotency key"));
        }
        if let Some(previous) = previous_command
            && (
                row.agent_assignment_id.as_str(),
                row.command.command_id.as_str(),
            ) <= previous
        {
            return Err(backup_error("commands are not in canonical order"));
        }
        previous_command = Some((&row.agent_assignment_id, &row.command.command_id));
    }

    let mut accepted = HashSet::new();
    let mut event_ids = HashSet::new();
    for (index, row) in corpus.history.iter().enumerate() {
        let expected = u64::try_from(index)
            .ok()
            .and_then(|value| value.checked_add(1))
            .ok_or_else(|| backup_error("history sequence outside u64"))?;
        if canonical_u64(&row.sequence, true, "history.sequence")? != expected
            || row.ack.accepted_event.sequence != row.sequence
            || row.ack.receipt.sequence != row.sequence
            || row.change_type != "financial_accepted"
        {
            return Err(backup_error(
                "history sequence or change binding is invalid",
            ));
        }
        valid_timestamp(&row.change_created_at, "history.change_created_at")?;
        row.ack
            .validate_for(None)
            .map_err(|error| backup_error(error.to_string()))?;
        if row.ack.binding.space_id != corpus.space.space_id {
            return Err(backup_error("history belongs to another space"));
        }
        let command_key = (
            row.ack.binding.agent_assignment_id.clone(),
            row.ack.command_id.clone(),
        );
        let command = commands_by_id
            .get(&command_key)
            .ok_or_else(|| backup_error("history references an absent command"))?;
        if command.status != "accepted" {
            return Err(backup_error("denied command has accepted history"));
        }
        row.ack
            .validate_for(Some(&command.command))
            .map_err(|error| backup_error(error.to_string()))?;
        if !accepted.insert(command_key)
            || !event_ids.insert(row.ack.accepted_event.event_id.clone())
        {
            return Err(backup_error("duplicate accepted history"));
        }
        if let Some(compensated) = &row.compensates_event_id.0 {
            canonical_uuid(compensated, "history.compensates_event_id")?;
            if !event_ids.contains(compensated) {
                return Err(backup_error("compensation must reference earlier history"));
            }
        }
    }
    for row in &corpus.commands {
        let is_accepted = accepted.contains(&(
            row.agent_assignment_id.clone(),
            row.command.command_id.clone(),
        ));
        if (row.status == "accepted") != is_accepted {
            return Err(backup_error("command status and accepted history differ"));
        }
    }

    let expected_next = u64::try_from(corpus.history.len())
        .ok()
        .and_then(|value| value.checked_add(1))
        .ok_or_else(|| backup_error("next sequence outside u64"))?;
    if canonical_u64(&corpus.sequence.next_sequence, true, "state.next_sequence")? != expected_next
    {
        return Err(backup_error("next sequence is not monotonic after history"));
    }

    let histories = corpus
        .history
        .iter()
        .map(|row| {
            (
                row.sequence.clone(),
                row.ack.binding.agent_assignment_id.clone(),
            )
        })
        .collect::<HashSet<_>>();
    let mut previous_ack: Option<(&str, &str)> = None;
    let mut ack_keys = HashSet::new();
    for row in &corpus.consumer_acks {
        require_assignment(
            &row.space_id,
            &row.agent_assignment_id,
            corpus,
            &assignments,
        )?;
        canonical_uuid(&row.consumer_id, "consumer-ack.consumer_id")?;
        canonical_u64(&row.last_sequence, true, "consumer-ack.last_sequence")?;
        valid_timestamp(&row.acknowledged_at, "consumer-ack.acknowledged_at")?;
        if !histories.contains(&(row.last_sequence.clone(), row.agent_assignment_id.clone())) {
            return Err(backup_error(
                "consumer ACK does not identify its assignment feed",
            ));
        }
        if !ack_keys.insert((row.agent_assignment_id.clone(), row.consumer_id.clone())) {
            return Err(backup_error("duplicate consumer ACK"));
        }
        if let Some(previous) = previous_ack
            && (row.agent_assignment_id.as_str(), row.consumer_id.as_str()) <= previous
        {
            return Err(backup_error("consumer ACKs are not in canonical order"));
        }
        previous_ack = Some((&row.agent_assignment_id, &row.consumer_id));
    }
    let _ = space_id;
    Ok(())
}

fn require_assignment(
    row_space: &str,
    assignment: &str,
    corpus: &SpaceBackupCorpus,
    assignments: &HashSet<String>,
) -> Result<(), PersistenceError> {
    if row_space != corpus.space.space_id || !assignments.contains(assignment) {
        return Err(backup_error(
            "record belongs to another or absent assignment",
        ));
    }
    Ok(())
}

fn canonical_uuid(value: &str, label: &str) -> Result<Uuid, PersistenceError> {
    Uuid::parse_str(value)
        .ok()
        .filter(|parsed| parsed.to_string() == value)
        .ok_or_else(|| backup_error(format!("{label}: invalid canonical UUID")))
}

fn canonical_u64(value: &str, positive: bool, label: &str) -> Result<u64, PersistenceError> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(backup_error(format!("{label}: invalid canonical decimal")));
    }
    let parsed = value
        .parse::<u64>()
        .map_err(|_| backup_error(format!("{label}: outside u64")))?;
    if positive && parsed == 0 {
        return Err(backup_error(format!("{label}: must be positive")));
    }
    Ok(parsed)
}

fn valid_text(value: &str, label: &str, maximum: usize) -> Result<(), PersistenceError> {
    if value.is_empty()
        || value.trim() != value
        || value.nfc().collect::<String>() != value
        || value.chars().count() > maximum
    {
        return Err(backup_error(format!("{label}: invalid canonical text")));
    }
    Ok(())
}

fn valid_timestamp(value: &str, label: &str) -> Result<(), PersistenceError> {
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
        return Err(backup_error(format!("{label}: invalid UTC timestamp")));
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
        return Err(backup_error(format!("{label}: invalid UTC timestamp")));
    }
    Ok(())
}

fn sha256(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn backup_error(message: impl Into<String>) -> PersistenceError {
    PersistenceError::Backup(message.into())
}

fn ensure_empty_metadata(value: &Value) -> Result<(), PersistenceError> {
    if value.as_object().is_some_and(serde_json::Map::is_empty) {
        Ok(())
    } else {
        Err(PersistenceError::UnsafeMetadata)
    }
}

fn sqlite_text(row: &SqliteRow, column: &str) -> Result<String, PersistenceError> {
    Ok(row.try_get(column)?)
}

fn postgres_text(row: &PgRow, column: &str) -> Result<String, PersistenceError> {
    Ok(row.try_get(column)?)
}

impl BackupPersistencePort for SqliteAdapter {
    type Error = PersistenceError;

    async fn export_space(&self, space_id: Uuid) -> Result<SpaceBackupCorpus, PersistenceError> {
        let scope = space_id.to_string();
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query(
            "SELECT account_id, created_at, metadata_json FROM spaces WHERE space_id=?",
        )
        .bind(&scope)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(PersistenceError::NotFound)?;
        let metadata: Value = serde_json::from_str(&sqlite_text(&row, "metadata_json")?)
            .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
        ensure_empty_metadata(&metadata)?;
        let space = SpaceBackupRow {
            account_id: sqlite_text(&row, "account_id")?,
            space_id: scope.clone(),
            created_at: sqlite_text(&row, "created_at")?,
        };

        let assignment_rows = sqlx::query(
            "SELECT agent_assignment_id, display_name, created_at, metadata_json
             FROM agent_assignments WHERE space_id=? ORDER BY agent_assignment_id",
        )
        .bind(&scope)
        .fetch_all(&mut *tx)
        .await?;
        let mut assignments = Vec::with_capacity(assignment_rows.len());
        for row in assignment_rows {
            let metadata: Value = serde_json::from_str(&sqlite_text(&row, "metadata_json")?)
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            ensure_empty_metadata(&metadata)?;
            assignments.push(AssignmentBackupRow {
                space_id: scope.clone(),
                agent_assignment_id: sqlite_text(&row, "agent_assignment_id")?,
                display_name: sqlite_text(&row, "display_name")?,
                created_at: sqlite_text(&row, "created_at")?,
            });
        }

        let grant_rows = sqlx::query(
            "SELECT agent_assignment_id, grant_id, grant_version, capability,
                    max_command_clp, max_commands, executed_commands, active, updated_at
             FROM grants WHERE space_id=?
             ORDER BY agent_assignment_id, length(grant_version), grant_version, grant_id",
        )
        .bind(&scope)
        .fetch_all(&mut *tx)
        .await?;
        let grants = grant_rows
            .into_iter()
            .map(|row| {
                Ok(GrantBackupRow {
                    space_id: scope.clone(),
                    agent_assignment_id: sqlite_text(&row, "agent_assignment_id")?,
                    grant_id: sqlite_text(&row, "grant_id")?,
                    grant_version: sqlite_text(&row, "grant_version")?,
                    capability: parse_capability(&sqlite_text(&row, "capability")?)?,
                    max_command_clp: u64::try_from(row.try_get::<i64, _>("max_command_clp")?)
                        .map_err(|_| PersistenceError::StorageBoundary)?
                        .to_string(),
                    max_commands: sqlite_text(&row, "max_commands")?,
                    executed_commands: sqlite_text(&row, "executed_commands")?,
                    active: row.try_get::<i64, _>("active")? == 1,
                    updated_at: sqlite_text(&row, "updated_at")?,
                })
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;

        let command_rows = sqlx::query(
            "SELECT agent_assignment_id, command_id, idempotency_key, command_digest,
                    command_json, status, created_at
             FROM commands WHERE space_id=? ORDER BY agent_assignment_id, command_id",
        )
        .bind(&scope)
        .fetch_all(&mut *tx)
        .await?;
        let mut commands = Vec::with_capacity(command_rows.len());
        for row in command_rows {
            let command: rutbusiness_contracts::CommandV2 =
                serde_json::from_str(&sqlite_text(&row, "command_json")?)
                    .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if command.command_id != sqlite_text(&row, "command_id")?
                || command.idempotency_key != sqlite_text(&row, "idempotency_key")?
                || command.command_digest != sqlite_text(&row, "command_digest")?
            {
                return Err(PersistenceError::CorruptStoredContract(
                    "command row disagrees with command JSON".to_owned(),
                ));
            }
            commands.push(CommandBackupRow {
                space_id: scope.clone(),
                agent_assignment_id: sqlite_text(&row, "agent_assignment_id")?,
                status: sqlite_text(&row, "status")?,
                created_at: sqlite_text(&row, "created_at")?,
                command,
            });
        }

        let history_rows = sqlx::query(
            "SELECT f.sequence, f.change_type, f.created_at AS change_created_at,
                    f.event_id, f.receipt_id, f.command_id, e.compensates_event_id, a.ack_json
             FROM change_feed f
             JOIN economic_events e ON e.space_id=f.space_id AND e.agent_assignment_id=f.agent_assignment_id AND e.event_id=f.event_id
             JOIN command_acks a ON a.space_id=f.space_id AND a.agent_assignment_id=f.agent_assignment_id AND a.command_id=f.command_id
             WHERE f.space_id=? ORDER BY f.sequence",
        )
        .bind(&scope)
        .fetch_all(&mut *tx)
        .await?;
        let mut history = Vec::with_capacity(history_rows.len());
        for row in history_rows {
            let ack: rutbusiness_contracts::AckV2 =
                serde_json::from_str(&sqlite_text(&row, "ack_json")?)
                    .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if ack.accepted_event.event_id != sqlite_text(&row, "event_id")?
                || ack.receipt.receipt_id != sqlite_text(&row, "receipt_id")?
                || ack.command_id != sqlite_text(&row, "command_id")?
            {
                return Err(PersistenceError::CorruptStoredContract(
                    "change feed disagrees with ACK JSON".to_owned(),
                ));
            }
            history.push(EconomicHistoryBackupRow {
                sequence: u64::try_from(row.try_get::<i64, _>("sequence")?)
                    .map_err(|_| PersistenceError::StorageBoundary)?
                    .to_string(),
                change_type: sqlite_text(&row, "change_type")?,
                change_created_at: sqlite_text(&row, "change_created_at")?,
                compensates_event_id: Nullable(row.try_get("compensates_event_id")?),
                ack,
            });
        }
        let physical_counts = sqlx::query(
            "SELECT (SELECT count(*) FROM economic_events WHERE space_id=?) AS events,
                    (SELECT count(*) FROM receipts WHERE space_id=?) AS receipts,
                    (SELECT count(*) FROM command_acks WHERE space_id=?) AS acks,
                    (SELECT count(*) FROM change_feed WHERE space_id=?) AS feed",
        )
        .bind(&scope)
        .bind(&scope)
        .bind(&scope)
        .bind(&scope)
        .fetch_one(&mut *tx)
        .await?;
        let history_count =
            i64::try_from(history.len()).map_err(|_| PersistenceError::StorageBoundary)?;
        if ["events", "receipts", "acks", "feed"]
            .into_iter()
            .any(|column| physical_counts.get::<i64, _>(column) != history_count)
        {
            return Err(PersistenceError::CorruptStoredContract(
                "economic history tables are not one-to-one".to_owned(),
            ));
        }

        let ack_rows = sqlx::query(
            "SELECT agent_assignment_id, consumer_id, last_sequence, acknowledged_at
             FROM consumer_acks WHERE space_id=? ORDER BY agent_assignment_id, consumer_id",
        )
        .bind(&scope)
        .fetch_all(&mut *tx)
        .await?;
        let consumer_acks = ack_rows
            .into_iter()
            .map(|row| {
                Ok(ConsumerAckBackupRow {
                    space_id: scope.clone(),
                    agent_assignment_id: sqlite_text(&row, "agent_assignment_id")?,
                    consumer_id: sqlite_text(&row, "consumer_id")?,
                    last_sequence: u64::try_from(row.try_get::<i64, _>("last_sequence")?)
                        .map_err(|_| PersistenceError::StorageBoundary)?
                        .to_string(),
                    acknowledged_at: sqlite_text(&row, "acknowledged_at")?,
                })
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;
        let next_sequence: i64 =
            sqlx::query_scalar("SELECT next_sequence FROM space_sequences WHERE space_id=?")
                .bind(&scope)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        let corpus = SpaceBackupCorpus {
            space,
            assignments,
            grants,
            commands,
            history,
            consumer_acks,
            sequence: SequenceBackupRow {
                space_id: scope,
                next_sequence: u64::try_from(next_sequence)
                    .map_err(|_| PersistenceError::StorageBoundary)?
                    .to_string(),
            },
        };
        validate_corpus(&corpus)?;
        Ok(corpus)
    }

    async fn restore_space(&self, corpus: &SpaceBackupCorpus) -> Result<(), PersistenceError> {
        validate_corpus(corpus)?;
        let mut tx = self.pool.begin().await?;
        let occupied: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM spaces) OR EXISTS(SELECT 1 FROM agent_assignments)
                 OR EXISTS(SELECT 1 FROM grants) OR EXISTS(SELECT 1 FROM commands)
                 OR EXISTS(SELECT 1 FROM economic_events) OR EXISTS(SELECT 1 FROM receipts)
                 OR EXISTS(SELECT 1 FROM command_acks) OR EXISTS(SELECT 1 FROM change_feed)
                 OR EXISTS(SELECT 1 FROM consumer_acks) OR EXISTS(SELECT 1 FROM exports)",
        )
        .fetch_one(&mut *tx)
        .await?;
        if occupied != 0 {
            return Err(PersistenceError::DestinationNotEmpty);
        }
        sqlx::query(
            "INSERT INTO spaces(space_id, account_id, created_at, metadata_json) VALUES(?,?,?,'{}')",
        )
        .bind(&corpus.space.space_id)
        .bind(&corpus.space.account_id)
        .bind(&corpus.space.created_at)
        .execute(&mut *tx)
        .await?;
        for row in &corpus.assignments {
            sqlx::query(
                "INSERT INTO agent_assignments(space_id, agent_assignment_id, display_name, created_at, metadata_json)
                 VALUES(?,?,?,?, '{}')",
            )
            .bind(&row.space_id)
            .bind(&row.agent_assignment_id)
            .bind(&row.display_name)
            .bind(&row.created_at)
            .execute(&mut *tx)
            .await?;
        }
        for row in &corpus.grants {
            sqlx::query(
                "INSERT INTO grants(space_id, agent_assignment_id, grant_id, grant_version, capability,
                  max_command_clp, max_commands, executed_commands, active, updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?)",
            )
            .bind(&row.space_id)
            .bind(&row.agent_assignment_id)
            .bind(&row.grant_id)
            .bind(&row.grant_version)
            .bind(capability_text(row.capability))
            .bind(
                i64::try_from(canonical_u64(
                    &row.max_command_clp,
                    true,
                    "grant.max_command_clp",
                )?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
            )
            .bind(&row.max_commands)
            .bind(&row.executed_commands)
            .bind(i64::from(row.active))
            .bind(&row.updated_at)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("INSERT INTO space_sequences(space_id, next_sequence) VALUES(?,?)")
            .bind(&corpus.sequence.space_id)
            .bind(
                i64::try_from(canonical_u64(
                    &corpus.sequence.next_sequence,
                    true,
                    "state.next_sequence",
                )?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
            )
            .execute(&mut *tx)
            .await?;
        for row in &corpus.commands {
            let command = &row.command;
            sqlx::query(
                "INSERT INTO commands(space_id, agent_assignment_id, command_id, idempotency_key,
                  command_digest, grant_id, grant_version, review_id, reviewed_at, command_json, status, created_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            )
            .bind(&row.space_id)
            .bind(&row.agent_assignment_id)
            .bind(&command.command_id)
            .bind(&command.idempotency_key)
            .bind(&command.command_digest)
            .bind(&command.binding.authorization.grant_id)
            .bind(&command.binding.authorization.grant_version)
            .bind(&command.confirmation.review_id)
            .bind(&command.confirmation.reviewed_at)
            .bind(serde_json::to_string(command).map_err(|error| backup_error(error.to_string()))?)
            .bind(&row.status)
            .bind(&row.created_at)
            .execute(&mut *tx)
            .await?;
        }
        for row in &corpus.history {
            insert_sqlite_history(&mut tx, row).await?;
        }
        for row in &corpus.consumer_acks {
            sqlx::query(
                "INSERT INTO consumer_acks(space_id, agent_assignment_id, consumer_id, last_sequence, acknowledged_at)
                 VALUES(?,?,?,?,?)",
            )
            .bind(&row.space_id)
            .bind(&row.agent_assignment_id)
            .bind(&row.consumer_id)
            .bind(
                i64::try_from(canonical_u64(
                    &row.last_sequence,
                    true,
                    "consumer-ack.last_sequence",
                )?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
            )
            .bind(&row.acknowledged_at)
            .execute(&mut *tx)
            .await?;
        }
        self.checkpoint(ConformanceFaultPoint::BeforeRestoreCommit)?;
        tx.commit().await?;
        self.checkpoint(ConformanceFaultPoint::AfterRestoreCommit)?;
        Ok(())
    }
}

async fn insert_sqlite_history(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    row: &EconomicHistoryBackupRow,
) -> Result<(), PersistenceError> {
    let ack = &row.ack;
    let event = &ack.accepted_event;
    let receipt = &ack.receipt;
    let binding = &ack.binding;
    let operation = &binding.operation;
    let authorization = &binding.authorization;
    let sequence = i64::try_from(canonical_u64(&row.sequence, true, "history.sequence")?)
        .map_err(|_| PersistenceError::StorageBoundary)?;
    let review = sqlx::query(
        "SELECT review_id, reviewed_at FROM commands
         WHERE space_id=? AND agent_assignment_id=? AND command_id=?",
    )
    .bind(&binding.space_id)
    .bind(&binding.agent_assignment_id)
    .bind(&event.command_id)
    .fetch_one(&mut **tx)
    .await?;
    let review_id: String = review.try_get("review_id")?;
    let reviewed_at: String = review.try_get("reviewed_at")?;
    sqlx::query(
        "INSERT INTO economic_events(space_id, agent_assignment_id, event_id, sequence,
          command_id, idempotency_key, command_digest, proposal_id, grant_id, grant_version,
          capability, budget_max_command_clp, budget_max_commands, budget_executed_commands,
          kind, amount_clp, description, person, payment_method, review_id, reviewed_at,
          server_confirmer_id, recorded_at, compensates_event_id)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&binding.space_id)
    .bind(&binding.agent_assignment_id)
    .bind(&event.event_id)
    .bind(sequence)
    .bind(&event.command_id)
    .bind(&event.idempotency_key)
    .bind(&event.command_digest)
    .bind(&operation.proposal_id)
    .bind(&authorization.grant_id)
    .bind(&authorization.grant_version)
    .bind(capability_text(authorization.capability))
    .bind(
        i64::try_from(canonical_u64(
            &authorization.budget.max_command_clp,
            true,
            "history.budget.max_command_clp",
        )?)
        .map_err(|_| PersistenceError::StorageBoundary)?,
    )
    .bind(&authorization.budget.max_commands)
    .bind(&authorization.budget.executed_commands)
    .bind(crate::kind_text(operation.kind))
    .bind(
        i64::try_from(canonical_u64(
            &operation.amount_clp,
            true,
            "history.amount_clp",
        )?)
        .map_err(|_| PersistenceError::StorageBoundary)?,
    )
    .bind(&operation.description)
    .bind(operation.person.0.as_deref())
    .bind(crate::payment_text(operation.payment_method.0))
    .bind(review_id)
    .bind(reviewed_at)
    .bind(&event.server_confirmer_id)
    .bind(&event.recorded_at)
    .bind(row.compensates_event_id.0.as_deref())
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO receipts(space_id, agent_assignment_id, receipt_id, event_id, sequence,
          command_id, command_digest, receipt_json, recorded_at) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .bind(&binding.space_id)
    .bind(&binding.agent_assignment_id)
    .bind(&receipt.receipt_id)
    .bind(&receipt.event_id)
    .bind(sequence)
    .bind(&receipt.command_id)
    .bind(&receipt.command_digest)
    .bind(serde_json::to_string(receipt).map_err(|error| backup_error(error.to_string()))?)
    .bind(&receipt.recorded_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO command_acks(space_id, agent_assignment_id, command_id, idempotency_key,
          command_digest, sequence, ack_json, created_at) VALUES(?,?,?,?,?,?,?,?)",
    )
    .bind(&binding.space_id)
    .bind(&binding.agent_assignment_id)
    .bind(&ack.command_id)
    .bind(&ack.idempotency_key)
    .bind(&ack.command_digest)
    .bind(sequence)
    .bind(serde_json::to_string(ack).map_err(|error| backup_error(error.to_string()))?)
    .bind(&event.recorded_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO change_feed(space_id, agent_assignment_id, sequence, change_type,
          event_id, receipt_id, command_id, created_at) VALUES(?,?,?,?,?,?,?,?)",
    )
    .bind(&binding.space_id)
    .bind(&binding.agent_assignment_id)
    .bind(sequence)
    .bind(&row.change_type)
    .bind(&event.event_id)
    .bind(&receipt.receipt_id)
    .bind(&ack.command_id)
    .bind(&row.change_created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

impl BackupPersistencePort for PostgresAdmin {
    type Error = PersistenceError;

    async fn export_space(&self, space_id: Uuid) -> Result<SpaceBackupCorpus, PersistenceError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE")
            .execute(&mut *tx)
            .await?;
        let row = sqlx::query(
            "SELECT account_id::text AS account_id,
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    metadata_json
             FROM rutbusiness.spaces WHERE space_id=$1",
        )
        .bind(space_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(PersistenceError::NotFound)?;
        ensure_empty_metadata(&row.try_get::<Value, _>("metadata_json")?)?;
        let space = SpaceBackupRow {
            account_id: postgres_text(&row, "account_id")?,
            space_id: space_id.to_string(),
            created_at: postgres_text(&row, "created_at")?,
        };
        let assignment_rows = sqlx::query(
            "SELECT agent_assignment_id::text AS agent_assignment_id, display_name,
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
                    metadata_json
             FROM rutbusiness.agent_assignments WHERE space_id=$1 ORDER BY agent_assignment_id",
        )
        .bind(space_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut assignments = Vec::with_capacity(assignment_rows.len());
        for row in assignment_rows {
            ensure_empty_metadata(&row.try_get::<Value, _>("metadata_json")?)?;
            assignments.push(AssignmentBackupRow {
                space_id: space_id.to_string(),
                agent_assignment_id: postgres_text(&row, "agent_assignment_id")?,
                display_name: postgres_text(&row, "display_name")?,
                created_at: postgres_text(&row, "created_at")?,
            });
        }
        let grant_rows = sqlx::query(
            "SELECT agent_assignment_id::text AS agent_assignment_id, grant_id::text AS grant_id,
                    grant_version::text AS grant_version, capability, max_command_clp,
                    max_commands::text AS max_commands, executed_commands::text AS executed_commands,
                    active, to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
             FROM rutbusiness.grants WHERE space_id=$1
             ORDER BY agent_assignment_id, grant_version, grant_id",
        )
        .bind(space_id)
        .fetch_all(&mut *tx)
        .await?;
        let grants = grant_rows
            .into_iter()
            .map(|row| {
                Ok(GrantBackupRow {
                    space_id: space_id.to_string(),
                    agent_assignment_id: postgres_text(&row, "agent_assignment_id")?,
                    grant_id: postgres_text(&row, "grant_id")?,
                    grant_version: postgres_text(&row, "grant_version")?,
                    capability: parse_capability(&postgres_text(&row, "capability")?)?,
                    max_command_clp: u64::try_from(row.try_get::<i64, _>("max_command_clp")?)
                        .map_err(|_| PersistenceError::StorageBoundary)?
                        .to_string(),
                    max_commands: postgres_text(&row, "max_commands")?,
                    executed_commands: postgres_text(&row, "executed_commands")?,
                    active: row.try_get("active")?,
                    updated_at: postgres_text(&row, "updated_at")?,
                })
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;
        let command_rows = sqlx::query(
            "SELECT agent_assignment_id::text AS agent_assignment_id, command_id::text AS command_id,
                    idempotency_key::text AS idempotency_key, command_digest, command_json, status,
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at
             FROM rutbusiness.commands WHERE space_id=$1 ORDER BY agent_assignment_id, command_id",
        )
        .bind(space_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut commands = Vec::with_capacity(command_rows.len());
        for row in command_rows {
            let command: rutbusiness_contracts::CommandV2 =
                serde_json::from_value(row.try_get("command_json")?)
                    .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if command.command_id != postgres_text(&row, "command_id")?
                || command.idempotency_key != postgres_text(&row, "idempotency_key")?
                || command.command_digest != postgres_text(&row, "command_digest")?
            {
                return Err(PersistenceError::CorruptStoredContract(
                    "command row disagrees with command JSON".to_owned(),
                ));
            }
            commands.push(CommandBackupRow {
                space_id: space_id.to_string(),
                agent_assignment_id: postgres_text(&row, "agent_assignment_id")?,
                status: postgres_text(&row, "status")?,
                created_at: postgres_text(&row, "created_at")?,
                command,
            });
        }
        let history_rows = sqlx::query(
            "SELECT f.sequence, f.change_type,
                    to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS change_created_at,
                    f.event_id::text AS event_id, f.receipt_id::text AS receipt_id,
                    f.command_id::text AS command_id, e.compensates_event_id::text AS compensates_event_id,
                    a.ack_json
             FROM rutbusiness.change_feed f
             JOIN rutbusiness.economic_events e ON e.space_id=f.space_id AND e.agent_assignment_id=f.agent_assignment_id AND e.event_id=f.event_id
             JOIN rutbusiness.command_acks a ON a.space_id=f.space_id AND a.agent_assignment_id=f.agent_assignment_id AND a.command_id=f.command_id
             WHERE f.space_id=$1 ORDER BY f.sequence",
        )
        .bind(space_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut history = Vec::with_capacity(history_rows.len());
        for row in history_rows {
            let ack: rutbusiness_contracts::AckV2 =
                serde_json::from_value(row.try_get("ack_json")?)
                    .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if ack.accepted_event.event_id != postgres_text(&row, "event_id")?
                || ack.receipt.receipt_id != postgres_text(&row, "receipt_id")?
                || ack.command_id != postgres_text(&row, "command_id")?
            {
                return Err(PersistenceError::CorruptStoredContract(
                    "change feed disagrees with ACK JSON".to_owned(),
                ));
            }
            history.push(EconomicHistoryBackupRow {
                sequence: u64::try_from(row.try_get::<i64, _>("sequence")?)
                    .map_err(|_| PersistenceError::StorageBoundary)?
                    .to_string(),
                change_type: postgres_text(&row, "change_type")?,
                change_created_at: postgres_text(&row, "change_created_at")?,
                compensates_event_id: Nullable(row.try_get("compensates_event_id")?),
                ack,
            });
        }
        let physical_counts = sqlx::query(
            "SELECT (SELECT count(*) FROM rutbusiness.economic_events WHERE space_id=$1)::bigint AS events,
                    (SELECT count(*) FROM rutbusiness.receipts WHERE space_id=$1)::bigint AS receipts,
                    (SELECT count(*) FROM rutbusiness.command_acks WHERE space_id=$1)::bigint AS acks,
                    (SELECT count(*) FROM rutbusiness.change_feed WHERE space_id=$1)::bigint AS feed",
        )
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await?;
        let history_count =
            i64::try_from(history.len()).map_err(|_| PersistenceError::StorageBoundary)?;
        if ["events", "receipts", "acks", "feed"]
            .into_iter()
            .any(|column| physical_counts.get::<i64, _>(column) != history_count)
        {
            return Err(PersistenceError::CorruptStoredContract(
                "economic history tables are not one-to-one".to_owned(),
            ));
        }
        let ack_rows = sqlx::query(
            "SELECT agent_assignment_id::text AS agent_assignment_id, consumer_id::text AS consumer_id,
                    last_sequence,
                    to_char(acknowledged_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS acknowledged_at
             FROM rutbusiness.consumer_acks WHERE space_id=$1 ORDER BY agent_assignment_id, consumer_id",
        )
        .bind(space_id)
        .fetch_all(&mut *tx)
        .await?;
        let consumer_acks = ack_rows
            .into_iter()
            .map(|row| {
                Ok(ConsumerAckBackupRow {
                    space_id: space_id.to_string(),
                    agent_assignment_id: postgres_text(&row, "agent_assignment_id")?,
                    consumer_id: postgres_text(&row, "consumer_id")?,
                    last_sequence: u64::try_from(row.try_get::<i64, _>("last_sequence")?)
                        .map_err(|_| PersistenceError::StorageBoundary)?
                        .to_string(),
                    acknowledged_at: postgres_text(&row, "acknowledged_at")?,
                })
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;
        let next_sequence: i64 = sqlx::query_scalar(
            "SELECT next_sequence FROM rutbusiness.space_sequences WHERE space_id=$1",
        )
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        let corpus = SpaceBackupCorpus {
            space,
            assignments,
            grants,
            commands,
            history,
            consumer_acks,
            sequence: SequenceBackupRow {
                space_id: space_id.to_string(),
                next_sequence: u64::try_from(next_sequence)
                    .map_err(|_| PersistenceError::StorageBoundary)?
                    .to_string(),
            },
        };
        validate_corpus(&corpus)?;
        Ok(corpus)
    }

    async fn restore_space(&self, corpus: &SpaceBackupCorpus) -> Result<(), PersistenceError> {
        validate_corpus(corpus)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
            .execute(&mut *tx)
            .await?;
        let occupied: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM rutbusiness.spaces)
                 OR EXISTS(SELECT 1 FROM rutbusiness.agent_assignments)
                 OR EXISTS(SELECT 1 FROM rutbusiness.grants)
                 OR EXISTS(SELECT 1 FROM rutbusiness.commands)
                 OR EXISTS(SELECT 1 FROM rutbusiness.economic_events)
                 OR EXISTS(SELECT 1 FROM rutbusiness.receipts)
                 OR EXISTS(SELECT 1 FROM rutbusiness.command_acks)
                 OR EXISTS(SELECT 1 FROM rutbusiness.change_feed)
                 OR EXISTS(SELECT 1 FROM rutbusiness.consumer_acks)
                 OR EXISTS(SELECT 1 FROM rutbusiness.exports)",
        )
        .fetch_one(&mut *tx)
        .await?;
        if occupied {
            return Err(PersistenceError::DestinationNotEmpty);
        }
        let space_id = canonical_uuid(&corpus.space.space_id, "space.space_id")?;
        let account_id = canonical_uuid(&corpus.space.account_id, "space.account_id")?;
        sqlx::query(
            "INSERT INTO rutbusiness.spaces(space_id, account_id, created_at, metadata_json)
             VALUES($1,$2,$3::timestamptz,'{}'::jsonb)",
        )
        .bind(space_id)
        .bind(account_id)
        .bind(&corpus.space.created_at)
        .execute(&mut *tx)
        .await?;
        for row in &corpus.assignments {
            sqlx::query(
                "INSERT INTO rutbusiness.agent_assignments(space_id, agent_assignment_id, display_name, created_at, metadata_json)
                 VALUES($1,$2,$3,$4::timestamptz,'{}'::jsonb)",
            )
            .bind(space_id)
            .bind(canonical_uuid(&row.agent_assignment_id, "assignment.agent_assignment_id")?)
            .bind(&row.display_name)
            .bind(&row.created_at)
            .execute(&mut *tx)
            .await?;
        }
        for row in &corpus.grants {
            sqlx::query(
                "INSERT INTO rutbusiness.grants(space_id, agent_assignment_id, grant_id, grant_version,
                  capability, max_command_clp, max_commands, executed_commands, active, updated_at)
                 VALUES($1,$2,$3,$4::numeric,$5,$6,$7::numeric,$8::numeric,$9,$10::timestamptz)",
            )
            .bind(space_id)
            .bind(canonical_uuid(&row.agent_assignment_id, "grant.agent_assignment_id")?)
            .bind(canonical_uuid(&row.grant_id, "grant.grant_id")?)
            .bind(&row.grant_version)
            .bind(capability_text(row.capability))
            .bind(i64::try_from(canonical_u64(&row.max_command_clp, true, "grant.max_command_clp")?)
                .map_err(|_| PersistenceError::StorageBoundary)?)
            .bind(&row.max_commands)
            .bind(&row.executed_commands)
            .bind(row.active)
            .bind(&row.updated_at)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO rutbusiness.space_sequences(space_id, next_sequence) VALUES($1,$2)",
        )
        .bind(space_id)
        .bind(
            i64::try_from(canonical_u64(
                &corpus.sequence.next_sequence,
                true,
                "state.next_sequence",
            )?)
            .map_err(|_| PersistenceError::StorageBoundary)?,
        )
        .execute(&mut *tx)
        .await?;
        for row in &corpus.commands {
            let command = &row.command;
            sqlx::query(
                "INSERT INTO rutbusiness.commands(space_id, agent_assignment_id, command_id,
                  idempotency_key, command_digest, grant_id, grant_version, review_id, reviewed_at,
                  command_json, status, created_at)
                 VALUES($1,$2,$3,$4,$5,$6,$7::numeric,$8,$9::timestamptz,$10,$11,$12::timestamptz)",
            )
            .bind(space_id)
            .bind(canonical_uuid(
                &row.agent_assignment_id,
                "command.agent_assignment_id",
            )?)
            .bind(canonical_uuid(&command.command_id, "command.command_id")?)
            .bind(canonical_uuid(
                &command.idempotency_key,
                "command.idempotency_key",
            )?)
            .bind(&command.command_digest)
            .bind(canonical_uuid(
                &command.binding.authorization.grant_id,
                "command.grant_id",
            )?)
            .bind(&command.binding.authorization.grant_version)
            .bind(canonical_uuid(
                &command.confirmation.review_id,
                "command.review_id",
            )?)
            .bind(&command.confirmation.reviewed_at)
            .bind(serde_json::to_value(command).map_err(|error| backup_error(error.to_string()))?)
            .bind(&row.status)
            .bind(&row.created_at)
            .execute(&mut *tx)
            .await?;
        }
        for row in &corpus.history {
            insert_postgres_history(&mut tx, row).await?;
        }
        for row in &corpus.consumer_acks {
            sqlx::query(
                "INSERT INTO rutbusiness.consumer_acks(space_id, agent_assignment_id, consumer_id,
                  last_sequence, acknowledged_at) VALUES($1,$2,$3,$4,$5::timestamptz)",
            )
            .bind(space_id)
            .bind(canonical_uuid(
                &row.agent_assignment_id,
                "consumer-ack.agent_assignment_id",
            )?)
            .bind(canonical_uuid(
                &row.consumer_id,
                "consumer-ack.consumer_id",
            )?)
            .bind(
                i64::try_from(canonical_u64(
                    &row.last_sequence,
                    true,
                    "consumer-ack.last_sequence",
                )?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
            )
            .bind(&row.acknowledged_at)
            .execute(&mut *tx)
            .await?;
        }
        self.checkpoint(ConformanceFaultPoint::BeforeRestoreCommit)?;
        tx.commit().await?;
        self.checkpoint(ConformanceFaultPoint::AfterRestoreCommit)?;
        Ok(())
    }
}

async fn insert_postgres_history(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    row: &EconomicHistoryBackupRow,
) -> Result<(), PersistenceError> {
    let ack = &row.ack;
    let event = &ack.accepted_event;
    let receipt = &ack.receipt;
    let binding = &ack.binding;
    let operation = &binding.operation;
    let authorization = &binding.authorization;
    let sequence = i64::try_from(canonical_u64(&row.sequence, true, "history.sequence")?)
        .map_err(|_| PersistenceError::StorageBoundary)?;
    sqlx::query(
        "INSERT INTO rutbusiness.economic_events(space_id, agent_assignment_id, event_id, sequence,
          command_id, idempotency_key, command_digest, proposal_id, grant_id, grant_version,
          capability, budget_max_command_clp, budget_max_commands, budget_executed_commands,
          kind, amount_clp, description, person, payment_method, review_id, reviewed_at,
          server_confirmer_id, recorded_at, compensates_event_id)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::numeric,$11,$12,$13::numeric,$14::numeric,
                $15,$16,$17,$18,$19,c.review_id,c.reviewed_at,$20,$21::timestamptz,$22
         FROM rutbusiness.commands c WHERE c.space_id=$1 AND c.agent_assignment_id=$2 AND c.command_id=$5",
    )
    .bind(canonical_uuid(&binding.space_id, "history.space_id")?)
    .bind(canonical_uuid(&binding.agent_assignment_id, "history.agent_assignment_id")?)
    .bind(canonical_uuid(&event.event_id, "history.event_id")?)
    .bind(sequence)
    .bind(canonical_uuid(&event.command_id, "history.command_id")?)
    .bind(canonical_uuid(&event.idempotency_key, "history.idempotency_key")?)
    .bind(&event.command_digest)
    .bind(canonical_uuid(&operation.proposal_id, "history.proposal_id")?)
    .bind(canonical_uuid(&authorization.grant_id, "history.grant_id")?)
    .bind(&authorization.grant_version)
    .bind(capability_text(authorization.capability))
    .bind(i64::try_from(canonical_u64(&authorization.budget.max_command_clp, true, "history.budget.max_command_clp")?)
        .map_err(|_| PersistenceError::StorageBoundary)?)
    .bind(&authorization.budget.max_commands)
    .bind(&authorization.budget.executed_commands)
    .bind(crate::kind_text(operation.kind))
    .bind(i64::try_from(canonical_u64(&operation.amount_clp, true, "history.amount_clp")?)
        .map_err(|_| PersistenceError::StorageBoundary)?)
    .bind(&operation.description)
    .bind(operation.person.0.as_deref())
    .bind(crate::payment_text(operation.payment_method.0))
    .bind(canonical_uuid(&event.server_confirmer_id, "history.server_confirmer_id")?)
    .bind(&event.recorded_at)
    .bind(
        row.compensates_event_id
            .0
            .as_deref()
            .map(|value| canonical_uuid(value, "history.compensates_event_id"))
            .transpose()?,
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO rutbusiness.receipts(space_id, agent_assignment_id, receipt_id, event_id,
          sequence, command_id, command_digest, receipt_json, recorded_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)",
    )
    .bind(canonical_uuid(&binding.space_id, "history.space_id")?)
    .bind(canonical_uuid(
        &binding.agent_assignment_id,
        "history.agent_assignment_id",
    )?)
    .bind(canonical_uuid(&receipt.receipt_id, "history.receipt_id")?)
    .bind(canonical_uuid(&receipt.event_id, "history.event_id")?)
    .bind(sequence)
    .bind(canonical_uuid(&receipt.command_id, "history.command_id")?)
    .bind(&receipt.command_digest)
    .bind(serde_json::to_value(receipt).map_err(|error| backup_error(error.to_string()))?)
    .bind(&receipt.recorded_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO rutbusiness.command_acks(space_id, agent_assignment_id, command_id,
          idempotency_key, command_digest, sequence, ack_json, created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)",
    )
    .bind(canonical_uuid(&binding.space_id, "history.space_id")?)
    .bind(canonical_uuid(
        &binding.agent_assignment_id,
        "history.agent_assignment_id",
    )?)
    .bind(canonical_uuid(&ack.command_id, "history.command_id")?)
    .bind(canonical_uuid(
        &ack.idempotency_key,
        "history.idempotency_key",
    )?)
    .bind(&ack.command_digest)
    .bind(sequence)
    .bind(serde_json::to_value(ack).map_err(|error| backup_error(error.to_string()))?)
    .bind(&event.recorded_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO rutbusiness.change_feed(space_id, agent_assignment_id, sequence, change_type,
          event_id, receipt_id, command_id, created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)",
    )
    .bind(canonical_uuid(&binding.space_id, "history.space_id")?)
    .bind(canonical_uuid(
        &binding.agent_assignment_id,
        "history.agent_assignment_id",
    )?)
    .bind(sequence)
    .bind(&row.change_type)
    .bind(canonical_uuid(&event.event_id, "history.event_id")?)
    .bind(canonical_uuid(&receipt.receipt_id, "history.receipt_id")?)
    .bind(canonical_uuid(&ack.command_id, "history.command_id")?)
    .bind(&row.change_created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
