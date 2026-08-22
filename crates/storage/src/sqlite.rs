use crate::{
    AuthenticatedContext, ConformanceFault, ConformanceFaultPoint, ConsumerAck, DecisionMetadata,
    DurableGrant, PersistenceError, PersistencePort, ScopeSeed, capability_text, decide_ack,
    kind_text, page_from_acks, parse_capability, parse_stored_ack, parse_stored_receipt, parse_u64,
    payment_text, preflight,
};
use rutbusiness_contracts::{AckV2, ChangePageV2, CommandV2, ExportManifestV2, ReceiptV2};
use sqlx::{
    ConnectOptions, Row, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use std::{path::Path, str::FromStr, time::Duration};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct SqliteAdapter {
    pub(crate) pool: SqlitePool,
    pub(crate) conformance_fault: Option<ConformanceFault>,
}

impl SqliteAdapter {
    pub async fn connect(path: impl AsRef<Path>) -> Result<Self, PersistenceError> {
        let options = SqliteConnectOptions::from_str(&format!(
            "sqlite://{}",
            path.as_ref().to_string_lossy()
        ))?
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Full)
        .busy_timeout(Duration::from_secs(5))
        .disable_statement_logging();
        // One writer is deliberate for the local adapter. It makes the
        // read/decision/append transaction serial without a process-global lock.
        let pool = SqlitePoolOptions::new()
            .min_connections(1)
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(5))
            .idle_timeout(Duration::from_secs(60))
            .connect_with(options)
            .await?;
        sqlx::raw_sql(include_str!("../migrations/sqlite/0001_persistence.sql"))
            .execute(&pool)
            .await?;
        Ok(Self {
            pool,
            conformance_fault: None,
        })
    }

    /// Installs a one-shot deterministic fault for a conformance scenario.
    /// Normal application construction never calls this method.
    pub fn with_conformance_fault(mut self, fault: ConformanceFault) -> Self {
        self.conformance_fault = Some(fault);
        self
    }

    pub(crate) fn checkpoint(&self, point: ConformanceFaultPoint) -> Result<(), PersistenceError> {
        if let Some(fault) = &self.conformance_fault {
            fault.check(point)?;
        }
        Ok(())
    }

    /// Local-only provisioning. PostgreSQL deliberately separates this owner
    /// operation into [`crate::PostgresAdmin`].
    pub async fn provision_scope(&self, seed: &ScopeSeed) -> Result<(), PersistenceError> {
        validate_seed(seed)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO spaces(space_id, account_id, created_at, metadata_json) VALUES(?, ?, ?, '{}')
             ON CONFLICT(space_id) DO NOTHING",
        )
        .bind(seed.space_id.to_string())
        .bind(seed.account_id.to_string())
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO agent_assignments(space_id, agent_assignment_id, display_name, created_at, metadata_json)
             VALUES(?, ?, ?, ?, '{}') ON CONFLICT(space_id, agent_assignment_id) DO NOTHING",
        )
        .bind(seed.space_id.to_string())
        .bind(seed.agent_assignment_id.to_string())
        .bind(&seed.display_name)
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE grants SET active=0, updated_at=?
             WHERE space_id=? AND agent_assignment_id=? AND active=1",
        )
        .bind(&seed.created_at)
        .bind(seed.space_id.to_string())
        .bind(seed.agent_assignment_id.to_string())
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO grants(space_id, agent_assignment_id, grant_id, grant_version, capability,
              max_command_clp, max_commands, executed_commands, active, updated_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(space_id, agent_assignment_id, grant_id, grant_version) DO UPDATE SET
               capability=excluded.capability, max_command_clp=excluded.max_command_clp,
               max_commands=excluded.max_commands, executed_commands=excluded.executed_commands,
               active=1, updated_at=excluded.updated_at",
        )
        .bind(seed.space_id.to_string())
        .bind(seed.agent_assignment_id.to_string())
        .bind(seed.grant_id.to_string())
        .bind(seed.grant_version.to_string())
        .bind(capability_text(seed.capability))
        .bind(i64::try_from(seed.max_command_clp).map_err(|_| PersistenceError::StorageBoundary)?)
        .bind(seed.max_commands.to_string())
        .bind(seed.executed_commands.to_string())
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO space_sequences(space_id, next_sequence) VALUES(?, 1)
             ON CONFLICT(space_id) DO NOTHING",
        )
        .bind(seed.space_id.to_string())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }
}

impl PersistencePort for SqliteAdapter {
    type Error = PersistenceError;

    async fn apply(
        &self,
        context: AuthenticatedContext,
        command: &CommandV2,
        metadata: DecisionMetadata,
    ) -> Result<AckV2, PersistenceError> {
        preflight(context, command)?;
        let mut tx = self.pool.begin().await?;
        let scope_space = context.space_id.to_string();
        let scope_agent = context.agent_assignment_id.to_string();

        if let Some(row) = sqlx::query(
            "SELECT c.command_digest, a.ack_json
             FROM commands c JOIN command_acks a
               ON a.space_id=c.space_id AND a.agent_assignment_id=c.agent_assignment_id
              AND a.command_id=c.command_id
             WHERE c.space_id=? AND c.agent_assignment_id=? AND c.idempotency_key=?",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(&command.idempotency_key)
        .fetch_optional(&mut *tx)
        .await?
        {
            let digest: String = row.try_get("command_digest")?;
            if digest != command.command_digest {
                return Err(PersistenceError::IdempotencyConflict);
            }
            let json: String = row.try_get("ack_json")?;
            let ack = parse_stored_ack(&json)?;
            ack.validate_for(Some(command))
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            tx.commit().await?;
            return Ok(ack);
        }

        let row = sqlx::query(
            "SELECT grant_id, grant_version, capability, max_command_clp, max_commands, executed_commands
             FROM grants WHERE space_id=? AND agent_assignment_id=? AND active=1",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(PersistenceError::AuthorizationBinding)?;
        let grant = DurableGrant {
            grant_id: Uuid::parse_str(row.try_get::<String, _>("grant_id")?.as_str())
                .map_err(|_| PersistenceError::AuthorizationBinding)?,
            grant_version: parse_u64(&row.try_get::<String, _>("grant_version")?)?,
            capability: parse_capability(&row.try_get::<String, _>("capability")?)?,
            max_command_clp: u64::try_from(row.try_get::<i64, _>("max_command_clp")?)
                .map_err(|_| PersistenceError::AuthorizationBinding)?,
            max_commands: parse_u64(&row.try_get::<String, _>("max_commands")?)?,
            executed_commands: parse_u64(&row.try_get::<String, _>("executed_commands")?)?,
        };
        let sequence_row = sqlx::query(
            "UPDATE space_sequences SET next_sequence=next_sequence+1 WHERE space_id=?
             RETURNING next_sequence-1 AS sequence",
        )
        .bind(&scope_space)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(PersistenceError::AuthorizationBinding)?;
        let sequence = u64::try_from(sequence_row.try_get::<i64, _>("sequence")?)
            .map_err(|_| PersistenceError::StorageBoundary)?;
        self.checkpoint(ConformanceFaultPoint::BeforeDomainDecision)?;
        let ack = decide_ack(context, command, &metadata, sequence, &grant)?;
        self.checkpoint(ConformanceFaultPoint::AfterDomainDecision)?;
        let operation = &command.binding.operation;
        let authorization = &command.binding.authorization;
        let command_json = serde_json::to_string(command)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let receipt_json = serde_json::to_string(&ack.receipt)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let ack_json = serde_json::to_string(&ack)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let sequence_i64 =
            i64::try_from(sequence).map_err(|_| PersistenceError::StorageBoundary)?;

        self.checkpoint(ConformanceFaultPoint::BeforeIdempotencyRecord)?;
        sqlx::query(
            "INSERT INTO commands(space_id, agent_assignment_id, command_id, idempotency_key,
              command_digest, grant_id, grant_version, review_id, reviewed_at, command_json, status, created_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?)",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(&command.command_id)
        .bind(&command.idempotency_key)
        .bind(&command.command_digest)
        .bind(&authorization.grant_id)
        .bind(&authorization.grant_version)
        .bind(&command.confirmation.review_id)
        .bind(&command.confirmation.reviewed_at)
        .bind(command_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterIdempotencyRecord)?;
        sqlx::query(
            "UPDATE grants SET executed_commands=?, updated_at=?
             WHERE space_id=? AND agent_assignment_id=? AND active=1 AND executed_commands=?",
        )
        .bind(grant.executed_commands.saturating_add(1).to_string())
        .bind(&metadata.recorded_at)
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(grant.executed_commands.to_string())
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::BeforeEconomicEvent)?;
        sqlx::query(
            "INSERT INTO economic_events(space_id, agent_assignment_id, event_id, sequence,
              command_id, idempotency_key, command_digest, proposal_id, grant_id, grant_version,
              capability, budget_max_command_clp, budget_max_commands, budget_executed_commands,
              kind, amount_clp, description, person, payment_method, review_id, reviewed_at,
              server_confirmer_id, recorded_at, compensates_event_id)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(metadata.event_id.to_string())
        .bind(sequence_i64)
        .bind(&command.command_id)
        .bind(&command.idempotency_key)
        .bind(&command.command_digest)
        .bind(&operation.proposal_id)
        .bind(&authorization.grant_id)
        .bind(&authorization.grant_version)
        .bind(capability_text(authorization.capability))
        .bind(
            i64::try_from(parse_u64(&authorization.budget.max_command_clp)?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
        )
        .bind(&authorization.budget.max_commands)
        .bind(&authorization.budget.executed_commands)
        .bind(kind_text(operation.kind))
        .bind(
            i64::try_from(parse_u64(&operation.amount_clp)?)
                .map_err(|_| PersistenceError::StorageBoundary)?,
        )
        .bind(&operation.description)
        .bind(operation.person.0.as_deref())
        .bind(payment_text(operation.payment_method.0))
        .bind(&command.confirmation.review_id)
        .bind(&command.confirmation.reviewed_at)
        .bind(context.server_confirmer_id.to_string())
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterEconomicEvent)?;
        sqlx::query(
            "INSERT INTO receipts(space_id, agent_assignment_id, receipt_id, event_id, sequence,
              command_id, command_digest, receipt_json, recorded_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(metadata.receipt_id.to_string())
        .bind(metadata.event_id.to_string())
        .bind(sequence_i64)
        .bind(&command.command_id)
        .bind(&command.command_digest)
        .bind(receipt_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::BeforeCommandAck)?;
        sqlx::query(
            "INSERT INTO command_acks(space_id, agent_assignment_id, command_id, idempotency_key,
              command_digest, sequence, ack_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(&command.command_id)
        .bind(&command.idempotency_key)
        .bind(&command.command_digest)
        .bind(sequence_i64)
        .bind(ack_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterCommandAck)?;
        self.checkpoint(ConformanceFaultPoint::BeforeChangeFeed)?;
        sqlx::query(
            "INSERT INTO change_feed(space_id, agent_assignment_id, sequence, change_type,
              event_id, receipt_id, command_id, created_at)
             VALUES(?, ?, ?, 'financial_accepted', ?, ?, ?, ?)",
        )
        .bind(&scope_space)
        .bind(&scope_agent)
        .bind(sequence_i64)
        .bind(metadata.event_id.to_string())
        .bind(metadata.receipt_id.to_string())
        .bind(&command.command_id)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterChangeFeed)?;
        self.checkpoint(ConformanceFaultPoint::BeforeTransactionCommit)?;
        tx.commit().await?;
        self.checkpoint(ConformanceFaultPoint::AfterTransactionCommit)?;
        Ok(ack)
    }

    async fn changes(
        &self,
        context: AuthenticatedContext,
        after_sequence: u64,
        limit: u32,
    ) -> Result<ChangePageV2, PersistenceError> {
        let after = i64::try_from(after_sequence).map_err(|_| PersistenceError::StorageBoundary)?;
        let fetch = i64::from(limit.clamp(1, crate::MAX_PAGE_SIZE)) + 1;
        let rows = sqlx::query(
            "SELECT f.sequence, a.ack_json FROM change_feed f JOIN command_acks a
               ON a.space_id=f.space_id AND a.agent_assignment_id=f.agent_assignment_id
              AND a.command_id=f.command_id
             WHERE f.space_id=? AND f.agent_assignment_id=? AND f.sequence>?
             ORDER BY f.sequence ASC LIMIT ?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(after)
        .bind(fetch)
        .fetch_all(&self.pool)
        .await?;
        let rows = rows
            .into_iter()
            .map(|row| {
                let sequence = u64::try_from(row.try_get::<i64, _>("sequence")?)
                    .map_err(|_| PersistenceError::StorageBoundary)?;
                let ack = parse_stored_ack(&row.try_get::<String, _>("ack_json")?)?;
                Ok((sequence, ack))
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;
        page_from_acks(context, after_sequence, limit, rows)
    }

    async fn acknowledge(
        &self,
        context: AuthenticatedContext,
        consumer_id: Uuid,
        sequence: u64,
        acknowledged_at: &str,
    ) -> Result<ConsumerAck, PersistenceError> {
        let sequence_i64 =
            i64::try_from(sequence).map_err(|_| PersistenceError::StorageBoundary)?;
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query(
            "SELECT last_sequence FROM consumer_acks WHERE space_id=? AND agent_assignment_id=? AND consumer_id=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(consumer_id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        if current.is_some_and(|row| row.get::<i64, _>("last_sequence") > sequence_i64) {
            return Err(PersistenceError::AckRegression);
        }
        let exists: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM change_feed WHERE space_id=? AND agent_assignment_id=? AND sequence=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(sequence_i64)
        .fetch_one(&mut *tx)
        .await?;
        if exists != 1 {
            return Err(PersistenceError::NotFound);
        }
        self.checkpoint(ConformanceFaultPoint::BeforeConsumerAck)?;
        sqlx::query(
            "INSERT INTO consumer_acks(space_id, agent_assignment_id, consumer_id, last_sequence, acknowledged_at)
             VALUES(?, ?, ?, ?, ?) ON CONFLICT(space_id, agent_assignment_id, consumer_id)
             DO UPDATE SET last_sequence=excluded.last_sequence, acknowledged_at=excluded.acknowledged_at",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(consumer_id.to_string())
        .bind(sequence_i64)
        .bind(acknowledged_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterConsumerAck)?;
        self.checkpoint(ConformanceFaultPoint::BeforeConsumerAckCommit)?;
        tx.commit().await?;
        self.checkpoint(ConformanceFaultPoint::AfterConsumerAckCommit)?;
        Ok(ConsumerAck {
            consumer_id,
            last_sequence: sequence,
            acknowledged_at: acknowledged_at.to_owned(),
        })
    }

    async fn consumer_ack(
        &self,
        context: AuthenticatedContext,
        consumer_id: Uuid,
    ) -> Result<Option<ConsumerAck>, PersistenceError> {
        let row = sqlx::query(
            "SELECT last_sequence, acknowledged_at FROM consumer_acks
             WHERE space_id=? AND agent_assignment_id=? AND consumer_id=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(consumer_id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| {
            Ok(ConsumerAck {
                consumer_id,
                last_sequence: u64::try_from(row.try_get::<i64, _>("last_sequence")?)
                    .map_err(|_| PersistenceError::StorageBoundary)?,
                acknowledged_at: row.try_get("acknowledged_at")?,
            })
        })
        .transpose()
    }

    async fn receipt(
        &self,
        context: AuthenticatedContext,
        command_id: Uuid,
    ) -> Result<Option<ReceiptV2>, PersistenceError> {
        let json = sqlx::query_scalar::<_, String>(
            "SELECT receipt_json FROM receipts WHERE space_id=? AND agent_assignment_id=? AND command_id=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(command_id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        json.map(|value| parse_stored_receipt(&value)).transpose()
    }

    async fn store_export_manifest(
        &self,
        context: AuthenticatedContext,
        manifest: &ExportManifestV2,
    ) -> Result<ExportManifestV2, PersistenceError> {
        manifest
            .validate()
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let mut tx = self.pool.begin().await?;
        let account_id =
            sqlx::query_scalar::<_, String>("SELECT account_id FROM spaces WHERE space_id=?")
                .bind(context.space_id.to_string())
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(PersistenceError::IsolationViolation)?;
        if account_id != manifest.account_id {
            return Err(PersistenceError::IsolationViolation);
        }
        if let Some(json) = sqlx::query_scalar::<_, String>(
            "SELECT manifest_json FROM exports WHERE space_id=? AND agent_assignment_id=? AND export_id=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(&manifest.export_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            let stored: ExportManifestV2 = serde_json::from_str(&json)
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if &stored != manifest {
                return Err(PersistenceError::IdempotencyConflict);
            }
            tx.commit().await?;
            return Ok(stored);
        }
        let json = serde_json::to_string(manifest)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        sqlx::query(
            "INSERT INTO exports(space_id, agent_assignment_id, export_id, account_id,
              root_digest, manifest_json, status, created_at)
             VALUES(?, ?, ?, ?, ?, ?, 'complete', ?)",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(&manifest.export_id)
        .bind(&manifest.account_id)
        .bind(&manifest.root_digest)
        .bind(json)
        .bind(&manifest.created_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(manifest.clone())
    }

    async fn export_manifest(
        &self,
        context: AuthenticatedContext,
        export_id: Uuid,
    ) -> Result<Option<ExportManifestV2>, PersistenceError> {
        let json = sqlx::query_scalar::<_, String>(
            "SELECT manifest_json FROM exports WHERE space_id=? AND agent_assignment_id=? AND export_id=?",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(export_id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        json.map(|value| {
            let manifest: ExportManifestV2 = serde_json::from_str(&value)
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            manifest
                .validate()
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            Ok(manifest)
        })
        .transpose()
    }
}

fn validate_seed(seed: &ScopeSeed) -> Result<(), PersistenceError> {
    if seed.display_name.trim().is_empty()
        || seed.max_command_clp == 0
        || seed.max_command_clp > rutbusiness_contracts::MAX_SAFE_CLP_V2
        || seed.max_commands == 0
        || seed.executed_commands > seed.max_commands
        || seed.grant_version == 0
    {
        return Err(PersistenceError::AuthorizationBinding);
    }
    Ok(())
}
