use crate::{
    AuthenticatedContext, ConformanceFault, ConformanceFaultPoint, ConsumerAck, DecisionMetadata,
    DurableGrant, PersistenceError, PersistencePort, ScopeSeed, capability_text, decide_ack,
    kind_text, page_from_acks, parse_capability, parse_stored_ack, parse_stored_receipt, parse_u64,
    payment_text, preflight,
};
use rutbusiness_contracts::{AckV2, ChangePageV2, CommandV2, ExportManifestV2, ReceiptV2};
use serde_json::Value;
use sqlx::{
    ConnectOptions, PgPool, Postgres, Row, Transaction,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{str::FromStr, time::Duration};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct PostgresAdapter {
    pool: PgPool,
    conformance_fault: Option<ConformanceFault>,
}

impl PostgresAdapter {
    /// Connects with a NOINHERIT login that is a member of `rutbusiness_app`.
    /// Every operation still has to `SET LOCAL ROLE` and install authenticated
    /// scope; pooled session state is never trusted.
    pub async fn connect(database_url: &str) -> Result<Self, PersistenceError> {
        let options = PgConnectOptions::from_str(database_url)?.disable_statement_logging();
        let pool = PgPoolOptions::new()
            .min_connections(1)
            .max_connections(8)
            .acquire_timeout(Duration::from_secs(5))
            .idle_timeout(Duration::from_secs(60))
            .max_lifetime(Duration::from_secs(30 * 60))
            .after_connect(|connection, _| {
                Box::pin(async move {
                    sqlx::query("SET statement_timeout = '5s'")
                        .execute(&mut *connection)
                        .await?;
                    sqlx::query("SET lock_timeout = '2s'")
                        .execute(&mut *connection)
                        .await?;
                    sqlx::query("SET idle_in_transaction_session_timeout = '10s'")
                        .execute(&mut *connection)
                        .await?;
                    Ok(())
                })
            })
            .connect_with(options)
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

    fn checkpoint(&self, point: ConformanceFaultPoint) -> Result<(), PersistenceError> {
        if let Some(fault) = &self.conformance_fault {
            fault.check(point)?;
        }
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    async fn scoped_transaction(
        &self,
        context: AuthenticatedContext,
    ) -> Result<Transaction<'_, Postgres>, PersistenceError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET LOCAL ROLE rutbusiness_app")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT set_config('rutbusiness.space_id', $1, true),
                    set_config('rutbusiness.agent_assignment_id', $2, true),
                    set_config('rutbusiness.server_confirmer_id', $3, true)",
        )
        .bind(context.space_id.to_string())
        .bind(context.agent_assignment_id.to_string())
        .bind(context.server_confirmer_id.to_string())
        .execute(&mut *tx)
        .await?;
        Ok(tx)
    }
}

/// Owner-only migration/provisioning handle. Never put its URL in the API
/// process; the runtime adapter accepts only the least-privilege login URL.
#[derive(Debug, Clone)]
pub struct PostgresAdmin {
    pub(crate) pool: PgPool,
    pub(crate) conformance_fault: Option<ConformanceFault>,
}

impl PostgresAdmin {
    pub async fn connect(database_admin_url: &str) -> Result<Self, PersistenceError> {
        let options = PgConnectOptions::from_str(database_admin_url)?.disable_statement_logging();
        let pool = PgPoolOptions::new()
            .min_connections(0)
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(10))
            .idle_timeout(Duration::from_secs(30))
            .connect_with(options)
            .await?;
        Ok(Self {
            pool,
            conformance_fault: None,
        })
    }

    /// Installs a one-shot deterministic restore fault for conformance drills.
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

    pub async fn migrate(&self) -> Result<(), PersistenceError> {
        let role_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rutbusiness_app')",
        )
        .fetch_one(&self.pool)
        .await?;
        if !role_exists {
            return Err(PersistenceError::Contract(
                "rutbusiness_app role is missing; run migrations/postgres/0000_roles.sql as a role administrator"
                    .to_owned(),
            ));
        }
        sqlx::raw_sql(include_str!("../migrations/postgres/0001_persistence.sql"))
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn provision_scope(&self, seed: &ScopeSeed) -> Result<(), PersistenceError> {
        validate_seed(seed)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO rutbusiness.spaces(space_id, account_id, created_at, metadata_json)
             VALUES($1, $2, $3::timestamptz, '{}'::jsonb) ON CONFLICT(space_id) DO NOTHING",
        )
        .bind(seed.space_id)
        .bind(seed.account_id)
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO rutbusiness.agent_assignments(space_id, agent_assignment_id, display_name, created_at, metadata_json)
             VALUES($1, $2, $3, $4::timestamptz, '{}'::jsonb)
             ON CONFLICT(space_id, agent_assignment_id) DO NOTHING",
        )
        .bind(seed.space_id)
        .bind(seed.agent_assignment_id)
        .bind(&seed.display_name)
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE rutbusiness.grants SET active=false, updated_at=$1::timestamptz
             WHERE space_id=$2 AND agent_assignment_id=$3 AND active=true",
        )
        .bind(&seed.created_at)
        .bind(seed.space_id)
        .bind(seed.agent_assignment_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO rutbusiness.grants(space_id, agent_assignment_id, grant_id, grant_version,
              capability, max_command_clp, max_commands, executed_commands, active, updated_at)
             VALUES($1, $2, $3, $4::numeric, $5, $6, $7::numeric, $8::numeric, true, $9::timestamptz)
             ON CONFLICT(space_id, agent_assignment_id, grant_id, grant_version) DO UPDATE SET
               capability=excluded.capability, max_command_clp=excluded.max_command_clp,
               max_commands=excluded.max_commands, executed_commands=excluded.executed_commands,
               active=true, updated_at=excluded.updated_at",
        )
        .bind(seed.space_id)
        .bind(seed.agent_assignment_id)
        .bind(seed.grant_id)
        .bind(seed.grant_version.to_string())
        .bind(capability_text(seed.capability))
        .bind(i64::try_from(seed.max_command_clp).map_err(|_| PersistenceError::StorageBoundary)?)
        .bind(seed.max_commands.to_string())
        .bind(seed.executed_commands.to_string())
        .bind(&seed.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO rutbusiness.space_sequences(space_id, next_sequence) VALUES($1, 1)
             ON CONFLICT(space_id) DO NOTHING",
        )
        .bind(seed.space_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Destructive test/report helper. Callers must target an explicitly
    /// disposable database; production activation never invokes it.
    pub async fn reset_for_conformance(&self) -> Result<(), PersistenceError> {
        sqlx::raw_sql("TRUNCATE TABLE rutbusiness.spaces CASCADE;")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }
}

impl PersistencePort for PostgresAdapter {
    type Error = PersistenceError;

    async fn apply(
        &self,
        context: AuthenticatedContext,
        command: &CommandV2,
        metadata: DecisionMetadata,
    ) -> Result<AckV2, PersistenceError> {
        preflight(context, command)?;
        let mut tx = self.scoped_transaction(context).await?;
        // Serializes concurrent reuse without widening row visibility.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!(
                "{}:{}:{}",
                context.space_id, context.agent_assignment_id, command.idempotency_key
            ))
            .execute(&mut *tx)
            .await?;

        // Scope columns are deliberately absent here: FORCE RLS is the boundary,
        // while the idempotency key remains the evidence-backed lookup index.
        if let Some(row) = sqlx::query(
            "SELECT c.command_digest, a.ack_json FROM rutbusiness.commands c
             JOIN rutbusiness.command_acks a ON a.command_id=c.command_id
             WHERE c.idempotency_key=$1",
        )
        .bind(
            Uuid::parse_str(&command.idempotency_key)
                .map_err(|_| PersistenceError::IsolationViolation)?,
        )
        .fetch_optional(&mut *tx)
        .await?
        {
            let digest: String = row.try_get("command_digest")?;
            if digest != command.command_digest {
                return Err(PersistenceError::IdempotencyConflict);
            }
            let json: Value = row.try_get("ack_json")?;
            let ack = parse_stored_ack(&json.to_string())?;
            ack.validate_for(Some(command))
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            tx.commit().await?;
            return Ok(ack);
        }

        let row = sqlx::query(
            "SELECT grant_id, grant_version::text AS grant_version, capability, max_command_clp,
                    max_commands::text AS max_commands, executed_commands::text AS executed_commands
             FROM rutbusiness.grants WHERE active=true FOR UPDATE",
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(PersistenceError::AuthorizationBinding)?;
        let grant = DurableGrant {
            grant_id: row.try_get("grant_id")?,
            grant_version: parse_u64(&row.try_get::<String, _>("grant_version")?)?,
            capability: parse_capability(&row.try_get::<String, _>("capability")?)?,
            max_command_clp: u64::try_from(row.try_get::<i64, _>("max_command_clp")?)
                .map_err(|_| PersistenceError::AuthorizationBinding)?,
            max_commands: parse_u64(&row.try_get::<String, _>("max_commands")?)?,
            executed_commands: parse_u64(&row.try_get::<String, _>("executed_commands")?)?,
        };
        let sequence_row = sqlx::query(
            "UPDATE rutbusiness.space_sequences SET next_sequence=next_sequence+1
             RETURNING next_sequence-1 AS sequence",
        )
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
        let command_json = serde_json::to_value(command)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let receipt_json = serde_json::to_value(&ack.receipt)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let ack_json = serde_json::to_value(&ack)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let sequence_i64 =
            i64::try_from(sequence).map_err(|_| PersistenceError::StorageBoundary)?;
        let command_id = Uuid::parse_str(&command.command_id)
            .map_err(|_| PersistenceError::IsolationViolation)?;
        let idempotency_key = Uuid::parse_str(&command.idempotency_key)
            .map_err(|_| PersistenceError::IsolationViolation)?;
        let grant_id = Uuid::parse_str(&authorization.grant_id)
            .map_err(|_| PersistenceError::AuthorizationBinding)?;
        let proposal_id = Uuid::parse_str(&operation.proposal_id)
            .map_err(|_| PersistenceError::Contract("proposal UUID".to_owned()))?;
        let review_id = Uuid::parse_str(&command.confirmation.review_id)
            .map_err(|_| PersistenceError::Contract("review UUID".to_owned()))?;

        self.checkpoint(ConformanceFaultPoint::BeforeIdempotencyRecord)?;
        sqlx::query(
            "INSERT INTO rutbusiness.commands(space_id, agent_assignment_id, command_id, idempotency_key,
              command_digest, grant_id, grant_version, review_id, reviewed_at, command_json, status, created_at)
             VALUES($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9::timestamptz, $10,
                    'accepted', $11::timestamptz)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(command_id)
        .bind(idempotency_key)
        .bind(&command.command_digest)
        .bind(grant_id)
        .bind(&authorization.grant_version)
        .bind(review_id)
        .bind(&command.confirmation.reviewed_at)
        .bind(command_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterIdempotencyRecord)?;
        let updated = sqlx::query(
            "UPDATE rutbusiness.grants SET executed_commands=executed_commands+1,
              updated_at=$1::timestamptz WHERE active=true AND executed_commands=$2::numeric",
        )
        .bind(&metadata.recorded_at)
        .bind(grant.executed_commands.to_string())
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(PersistenceError::AuthorizationBinding);
        }
        self.checkpoint(ConformanceFaultPoint::BeforeEconomicEvent)?;
        sqlx::query(
            "INSERT INTO rutbusiness.economic_events(space_id, agent_assignment_id, event_id, sequence,
              command_id, idempotency_key, command_digest, proposal_id, grant_id, grant_version,
              capability, budget_max_command_clp, budget_max_commands, budget_executed_commands,
              kind, amount_clp, description, person, payment_method, review_id, reviewed_at,
              server_confirmer_id, recorded_at, compensates_event_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::numeric,$11,$12,$13::numeric,$14::numeric,
                    $15,$16,$17,$18,$19,$20,$21::timestamptz,$22,$23::timestamptz,NULL)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(metadata.event_id)
        .bind(sequence_i64)
        .bind(command_id)
        .bind(idempotency_key)
        .bind(&command.command_digest)
        .bind(proposal_id)
        .bind(grant_id)
        .bind(&authorization.grant_version)
        .bind(capability_text(authorization.capability))
        .bind(i64::try_from(parse_u64(&authorization.budget.max_command_clp)?)
            .map_err(|_| PersistenceError::StorageBoundary)?)
        .bind(&authorization.budget.max_commands)
        .bind(&authorization.budget.executed_commands)
        .bind(kind_text(operation.kind))
        .bind(i64::try_from(parse_u64(&operation.amount_clp)?)
            .map_err(|_| PersistenceError::StorageBoundary)?)
        .bind(&operation.description)
        .bind(operation.person.0.as_deref())
        .bind(payment_text(operation.payment_method.0))
        .bind(review_id)
        .bind(&command.confirmation.reviewed_at)
        .bind(context.server_confirmer_id)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterEconomicEvent)?;
        sqlx::query(
            "INSERT INTO rutbusiness.receipts(space_id, agent_assignment_id, receipt_id, event_id,
              sequence, command_id, command_digest, receipt_json, recorded_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(metadata.receipt_id)
        .bind(metadata.event_id)
        .bind(sequence_i64)
        .bind(command_id)
        .bind(&command.command_digest)
        .bind(receipt_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::BeforeCommandAck)?;
        sqlx::query(
            "INSERT INTO rutbusiness.command_acks(space_id, agent_assignment_id, command_id,
              idempotency_key, command_digest, sequence, ack_json, created_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(command_id)
        .bind(idempotency_key)
        .bind(&command.command_digest)
        .bind(sequence_i64)
        .bind(ack_json)
        .bind(&metadata.recorded_at)
        .execute(&mut *tx)
        .await?;
        self.checkpoint(ConformanceFaultPoint::AfterCommandAck)?;
        self.checkpoint(ConformanceFaultPoint::BeforeChangeFeed)?;
        sqlx::query(
            "INSERT INTO rutbusiness.change_feed(space_id, agent_assignment_id, sequence,
              change_type, event_id, receipt_id, command_id, created_at)
             VALUES($1,$2,$3,'financial_accepted',$4,$5,$6,$7::timestamptz)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(sequence_i64)
        .bind(metadata.event_id)
        .bind(metadata.receipt_id)
        .bind(command_id)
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
        let mut tx = self.scoped_transaction(context).await?;
        let rows = sqlx::query(
            "SELECT f.sequence, a.ack_json FROM rutbusiness.change_feed f
             JOIN rutbusiness.command_acks a ON a.command_id=f.command_id
             WHERE f.sequence>$1 ORDER BY f.sequence ASC LIMIT $2",
        )
        .bind(after)
        .bind(fetch)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        let rows = rows
            .into_iter()
            .map(|row| {
                let sequence = u64::try_from(row.try_get::<i64, _>("sequence")?)
                    .map_err(|_| PersistenceError::StorageBoundary)?;
                let json: Value = row.try_get("ack_json")?;
                Ok((sequence, parse_stored_ack(&json.to_string())?))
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
        let mut tx = self.scoped_transaction(context).await?;
        let current = sqlx::query_scalar::<_, i64>(
            "SELECT last_sequence FROM rutbusiness.consumer_acks WHERE consumer_id=$1 FOR UPDATE",
        )
        .bind(consumer_id)
        .fetch_optional(&mut *tx)
        .await?;
        if current.is_some_and(|value| value > sequence_i64) {
            return Err(PersistenceError::AckRegression);
        }
        let exists: i64 =
            sqlx::query_scalar("SELECT count(*) FROM rutbusiness.change_feed WHERE sequence=$1")
                .bind(sequence_i64)
                .fetch_one(&mut *tx)
                .await?;
        if exists != 1 {
            return Err(PersistenceError::NotFound);
        }
        self.checkpoint(ConformanceFaultPoint::BeforeConsumerAck)?;
        sqlx::query(
            "INSERT INTO rutbusiness.consumer_acks(space_id, agent_assignment_id, consumer_id,
              last_sequence, acknowledged_at) VALUES($1,$2,$3,$4,$5::timestamptz)
             ON CONFLICT(space_id, agent_assignment_id, consumer_id) DO UPDATE SET
              last_sequence=excluded.last_sequence, acknowledged_at=excluded.acknowledged_at",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(consumer_id)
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
        let mut tx = self.scoped_transaction(context).await?;
        let row = sqlx::query(
            "SELECT last_sequence, to_char(acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS acknowledged_at
             FROM rutbusiness.consumer_acks WHERE consumer_id=$1",
        )
        .bind(consumer_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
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
        let mut tx = self.scoped_transaction(context).await?;
        let json = sqlx::query_scalar::<_, Value>(
            "SELECT receipt_json FROM rutbusiness.receipts WHERE command_id=$1",
        )
        .bind(command_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        json.map(|value| parse_stored_receipt(&value.to_string()))
            .transpose()
    }

    async fn store_export_manifest(
        &self,
        context: AuthenticatedContext,
        manifest: &ExportManifestV2,
    ) -> Result<ExportManifestV2, PersistenceError> {
        manifest
            .validate()
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        let mut tx = self.scoped_transaction(context).await?;
        let account_id = sqlx::query_scalar::<_, Uuid>("SELECT account_id FROM rutbusiness.spaces")
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(PersistenceError::IsolationViolation)?;
        if account_id.to_string() != manifest.account_id {
            return Err(PersistenceError::IsolationViolation);
        }
        let export_id = Uuid::parse_str(&manifest.export_id)
            .map_err(|_| PersistenceError::Contract("export UUID".to_owned()))?;
        if let Some(json) = sqlx::query_scalar::<_, Value>(
            "SELECT manifest_json FROM rutbusiness.exports WHERE export_id=$1",
        )
        .bind(export_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            let stored: ExportManifestV2 = serde_json::from_value(json)
                .map_err(|error| PersistenceError::CorruptStoredContract(error.to_string()))?;
            if &stored != manifest {
                return Err(PersistenceError::IdempotencyConflict);
            }
            tx.commit().await?;
            return Ok(stored);
        }
        let json = serde_json::to_value(manifest)
            .map_err(|error| PersistenceError::Contract(error.to_string()))?;
        sqlx::query(
            "INSERT INTO rutbusiness.exports(space_id, agent_assignment_id, export_id, account_id,
              root_digest, manifest_json, status, created_at)
             VALUES($1,$2,$3,$4,$5,$6,'complete',$7::timestamptz)",
        )
        .bind(context.space_id)
        .bind(context.agent_assignment_id)
        .bind(export_id)
        .bind(account_id)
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
        let mut tx = self.scoped_transaction(context).await?;
        let json = sqlx::query_scalar::<_, Value>(
            "SELECT manifest_json FROM rutbusiness.exports WHERE export_id=$1",
        )
        .bind(export_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        json.map(|value| {
            let manifest: ExportManifestV2 = serde_json::from_value(value)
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
