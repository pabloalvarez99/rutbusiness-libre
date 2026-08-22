use rutbusiness_contracts::{
    AuthorizationBindingV2, BudgetSnapshotV2, CANONICALIZATION_V2, COMMAND_V2, CapabilityV2,
    CommandV2, ConfirmationV2, FinancialOperationV2, IntentKindV2, MaterialBindingV2, Nullable,
    PaymentMethodV2,
};
use rutbusiness_storage::{
    AuthenticatedContext, BackupPersistencePort, DecisionMetadata, ExportMetadata, PersistencePort,
    PostgresAdapter, PostgresAdmin, ScopeSeed, SqliteAdapter, encode_bundle,
};
use serde::Serialize;
use sqlx::Row;
use std::{
    env,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::task::JoinSet;
use uuid::Uuid;

const RECORDED_AT: &str = "2026-08-22T20:00:00.000Z";
const POSTGRES_ADMIN_ENV: &str = "RUTBUSINESS_POSTGRES_ADMIN_URL";
const POSTGRES_RUNTIME_ENV: &str = "RUTBUSINESS_POSTGRES_URL";

#[derive(Clone, Copy)]
struct Scale {
    spaces: usize,
    agents_per_space: usize,
    events_per_agent: usize,
    workers: usize,
}

impl Scale {
    fn named(name: &str) -> Result<Self, String> {
        match name {
            "local" => Ok(Self {
                spaces: 2,
                agents_per_space: 2,
                events_per_agent: 25,
                workers: 4,
            }),
            "full" => Ok(Self {
                spaces: 8,
                agents_per_space: 4,
                events_per_agent: 100,
                workers: 8,
            }),
            _ => Err("tier must be local or full".to_owned()),
        }
    }

    const fn events(self) -> usize {
        self.spaces * self.agents_per_space * self.events_per_agent
    }
}

#[derive(Clone)]
enum ReportAdapter {
    Sqlite(SqliteAdapter),
    Postgres(PostgresAdapter),
}

impl ReportAdapter {
    async fn apply(
        &self,
        context: AuthenticatedContext,
        command: &CommandV2,
        metadata: DecisionMetadata,
    ) -> Result<rutbusiness_contracts::AckV2, rutbusiness_storage::PersistenceError> {
        match self {
            Self::Sqlite(adapter) => adapter.apply(context, command, metadata).await,
            Self::Postgres(adapter) => adapter.apply(context, command, metadata).await,
        }
    }

    async fn changes(
        &self,
        context: AuthenticatedContext,
        after: u64,
        limit: u32,
    ) -> Result<rutbusiness_contracts::ChangePageV2, rutbusiness_storage::PersistenceError> {
        match self {
            Self::Sqlite(adapter) => adapter.changes(context, after, limit).await,
            Self::Postgres(adapter) => adapter.changes(context, after, limit).await,
        }
    }
}

#[derive(Clone)]
struct QueueFixture {
    seed: ScopeSeed,
    context: AuthenticatedContext,
    queue_number: usize,
}

#[derive(Serialize)]
struct Latencies {
    p50_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    max_ms: f64,
}

#[derive(Serialize)]
struct Envelope {
    tail_latency_limit_ms: u64,
    peak_memory_limit_bytes: u64,
    database_growth_per_event_limit_bytes: u64,
    wal_growth_per_event_limit_bytes: u64,
    bundle_per_event_limit_bytes: u64,
    connection_limit: u64,
    passed: bool,
}

#[derive(Serialize)]
struct Report {
    schema: &'static str,
    tier: String,
    backend: String,
    spaces: usize,
    agents: usize,
    events: usize,
    workers: usize,
    elapsed_ms: u128,
    throughput_events_per_second: f64,
    latency: Latencies,
    peak_memory_bytes: u64,
    database_growth_bytes: u64,
    wal_growth_bytes: u64,
    database_connections: u64,
    bundle_bytes: u64,
    envelope: Envelope,
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("rutbusiness-conformance-report: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let tier_name = args
        .next()
        .ok_or("usage: rutbusiness-conformance-report TIER BACKEND")?;
    let backend = args
        .next()
        .ok_or("usage: rutbusiness-conformance-report TIER BACKEND")?;
    if args.next().is_some() {
        return Err("usage: rutbusiness-conformance-report TIER BACKEND".into());
    }
    let scale = Scale::named(&tier_name)?;
    let report = match backend.as_str() {
        "sqlite" => report_sqlite(&tier_name, scale).await?,
        "postgres" => report_postgres(&tier_name, scale).await?,
        _ => return Err("backend must be sqlite or postgres".into()),
    };
    println!("{}", serde_json::to_string_pretty(&report)?);
    if !report.envelope.passed {
        return Err(
            "generous evidence envelope exceeded; inspect the report, do not lower an invariant"
                .into(),
        );
    }
    Ok(())
}

async fn report_sqlite(tier: &str, scale: Scale) -> Result<Report, Box<dyn std::error::Error>> {
    let path = env::temp_dir().join(format!(
        "rutbusiness-conformance-report-{}-{}.sqlite3",
        std::process::id(),
        tier
    ));
    cleanup_sqlite(&path);
    let adapter = SqliteAdapter::connect(&path).await?;
    let queues = fixtures(scale);
    for queue in &queues {
        adapter.provision_scope(&queue.seed).await?;
    }
    let database_before = sqlite_bytes(&path);
    let measurements = run_workload(ReportAdapter::Sqlite(adapter.clone()), queues, scale).await?;
    let corpus = adapter.export_space(uuid(1_000_000)).await?;
    let bundle_bytes = encode_bundle(
        &corpus,
        ExportMetadata {
            export_id: uuid(90_000_001),
            created_at: RECORDED_AT.to_owned(),
        },
    )?
    .len() as u64;
    let database_after = sqlite_bytes(&path);
    let report = finish_report(
        tier,
        "sqlite",
        scale,
        measurements,
        StorageMeasurements {
            database_growth_bytes: database_after.saturating_sub(database_before),
            wal_growth_bytes: sqlite_sidecar_bytes(&path),
            database_connections: 1,
            bundle_bytes,
        },
    );
    adapter.close().await;
    cleanup_sqlite(&path);
    Ok(report)
}

async fn report_postgres(tier: &str, scale: Scale) -> Result<Report, Box<dyn std::error::Error>> {
    if env::var("RUTBUSINESS_CONFORMANCE_ALLOW_RESET").as_deref() != Ok("1") {
        return Err("PostgreSQL report is destructive and requires RUTBUSINESS_CONFORMANCE_ALLOW_RESET=1 on a disposable database".into());
    }
    let admin_url = env::var(POSTGRES_ADMIN_ENV)
        .map_err(|_| format!("{POSTGRES_ADMIN_ENV} is required for the PostgreSQL report"))?;
    let runtime_url = env::var(POSTGRES_RUNTIME_ENV)
        .map_err(|_| format!("{POSTGRES_RUNTIME_ENV} is required for the PostgreSQL report"))?;
    let admin = PostgresAdmin::connect(&admin_url).await?;
    admin.migrate().await?;
    admin.reset_for_conformance().await?;
    let metrics = sqlx::PgPool::connect(&admin_url).await?;
    let queues = fixtures(scale);
    for queue in &queues {
        admin.provision_scope(&queue.seed).await?;
    }
    let database_before: i64 = sqlx::query_scalar("SELECT pg_database_size(current_database())")
        .fetch_one(&metrics)
        .await?;
    let wal_before: String = sqlx::query_scalar("SELECT pg_current_wal_lsn()::text")
        .fetch_one(&metrics)
        .await?;
    let adapter = PostgresAdapter::connect(&runtime_url).await?;
    let measurements =
        run_workload(ReportAdapter::Postgres(adapter.clone()), queues, scale).await?;
    let corpus = admin.export_space(uuid(1_000_000)).await?;
    let bundle_bytes = encode_bundle(
        &corpus,
        ExportMetadata {
            export_id: uuid(90_000_002),
            created_at: RECORDED_AT.to_owned(),
        },
    )?
    .len() as u64;
    let database_after: i64 = sqlx::query_scalar("SELECT pg_database_size(current_database())")
        .fetch_one(&metrics)
        .await?;
    let wal_after: String = sqlx::query_scalar("SELECT pg_current_wal_lsn()::text")
        .fetch_one(&metrics)
        .await?;
    let wal_growth: f64 =
        sqlx::query_scalar("SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::double precision")
            .bind(&wal_after)
            .bind(&wal_before)
            .fetch_one(&metrics)
            .await?;
    let connection_row = sqlx::query(
        "SELECT count(*)::bigint AS connections FROM pg_stat_activity
         WHERE datname=current_database() AND usename IN ('rutbusiness_runtime', current_user)",
    )
    .fetch_one(&metrics)
    .await?;
    let connections = u64::try_from(connection_row.get::<i64, _>("connections"))?;
    let report = finish_report(
        tier,
        "postgres",
        scale,
        measurements,
        StorageMeasurements {
            database_growth_bytes: u64::try_from(database_after.saturating_sub(database_before))?,
            wal_growth_bytes: wal_growth.max(0.0) as u64,
            database_connections: connections,
            bundle_bytes,
        },
    );
    adapter.close().await;
    admin.reset_for_conformance().await?;
    metrics.close().await;
    admin.close().await;
    Ok(report)
}

struct Measurements {
    elapsed: Duration,
    latencies: Vec<Duration>,
}

struct StorageMeasurements {
    database_growth_bytes: u64,
    wal_growth_bytes: u64,
    database_connections: u64,
    bundle_bytes: u64,
}

async fn run_workload(
    adapter: ReportAdapter,
    queues: Vec<QueueFixture>,
    scale: Scale,
) -> Result<Measurements, Box<dyn std::error::Error>> {
    let queues = Arc::new(queues);
    let next = Arc::new(AtomicUsize::new(0));
    let started = Instant::now();
    let mut workers = JoinSet::new();
    for _ in 0..scale.workers.min(queues.len()) {
        let adapter = adapter.clone();
        let queues = Arc::clone(&queues);
        let next = Arc::clone(&next);
        workers.spawn(async move {
            let mut latencies = Vec::new();
            loop {
                let index = next.fetch_add(1, Ordering::SeqCst);
                let Some(queue) = queues.get(index) else {
                    break;
                };
                for ordinal in 0..scale.events_per_agent {
                    let number = queue.queue_number * scale.events_per_agent + ordinal;
                    let command = command(queue, ordinal, number);
                    let metadata = DecisionMetadata {
                        event_id: uuid(50_000_000 + number as u64),
                        receipt_id: uuid(60_000_000 + number as u64),
                        recorded_at: RECORDED_AT.to_owned(),
                    };
                    let operation_started = Instant::now();
                    let ack = adapter.apply(queue.context, &command, metadata).await?;
                    latencies.push(operation_started.elapsed());
                    if ack.binding != command.binding {
                        return Err(rutbusiness_storage::PersistenceError::Contract(
                            "report ACK binding mismatch".to_owned(),
                        ));
                    }
                }
            }
            Ok::<_, rutbusiness_storage::PersistenceError>(latencies)
        });
    }
    let mut latencies = Vec::with_capacity(scale.events());
    while let Some(worker) = workers.join_next().await {
        latencies.extend(worker??);
    }
    let elapsed = started.elapsed();
    if latencies.len() != scale.events() {
        return Err("workload did not durably accept its complete fixture".into());
    }

    for queue in queues.iter() {
        let mut cursor = 0_u64;
        let mut seen = 0_usize;
        loop {
            let page = adapter.changes(queue.context, cursor, 37).await?;
            for change in page.changes {
                let sequence = change.sequence.parse::<u64>()?;
                if sequence <= cursor
                    || change.event.binding.space_id != queue.context.space_id.to_string()
                    || change.event.binding.agent_assignment_id
                        != queue.context.agent_assignment_id.to_string()
                {
                    return Err("report pagination lost monotonic scope isolation".into());
                }
                cursor = sequence;
                seen += 1;
            }
            if !page.has_more {
                break;
            }
        }
        if seen != scale.events_per_agent {
            return Err("report fixture queue count mismatch".into());
        }
    }
    Ok(Measurements { elapsed, latencies })
}

fn finish_report(
    tier: &str,
    backend: &str,
    scale: Scale,
    mut measurements: Measurements,
    storage: StorageMeasurements,
) -> Report {
    measurements.latencies.sort_unstable();
    let latency = Latencies {
        p50_ms: percentile_ms(&measurements.latencies, 50),
        p95_ms: percentile_ms(&measurements.latencies, 95),
        p99_ms: percentile_ms(&measurements.latencies, 99),
        max_ms: measurements
            .latencies
            .last()
            .copied()
            .unwrap_or_default()
            .as_secs_f64()
            * 1_000.0,
    };
    let peak_memory_bytes = peak_memory_bytes();
    let events = scale.events() as u64;
    let tail_limit = 15_000_u64;
    let memory_limit = 2 * 1024 * 1024 * 1024_u64;
    let database_per_event = 256 * 1024_u64;
    let wal_per_event = 256 * 1024_u64;
    let bundle_per_event = 128 * 1024_u64;
    let connection_limit = 12_u64;
    let passed = latency.p99_ms <= tail_limit as f64
        && (peak_memory_bytes == 0 || peak_memory_bytes <= memory_limit)
        && storage.database_growth_bytes <= events * database_per_event + 32 * 1024 * 1024
        && storage.wal_growth_bytes <= events * wal_per_event + 64 * 1024 * 1024
        && storage.bundle_bytes <= events * bundle_per_event + 8 * 1024 * 1024
        && storage.database_connections <= connection_limit;
    Report {
        schema: "rutbusiness.conformance-report.v1",
        tier: tier.to_owned(),
        backend: backend.to_owned(),
        spaces: scale.spaces,
        agents: scale.spaces * scale.agents_per_space,
        events: scale.events(),
        workers: scale.workers,
        elapsed_ms: measurements.elapsed.as_millis(),
        throughput_events_per_second: scale.events() as f64 / measurements.elapsed.as_secs_f64(),
        latency,
        peak_memory_bytes,
        database_growth_bytes: storage.database_growth_bytes,
        wal_growth_bytes: storage.wal_growth_bytes,
        database_connections: storage.database_connections,
        bundle_bytes: storage.bundle_bytes,
        envelope: Envelope {
            tail_latency_limit_ms: tail_limit,
            peak_memory_limit_bytes: memory_limit,
            database_growth_per_event_limit_bytes: database_per_event,
            wal_growth_per_event_limit_bytes: wal_per_event,
            bundle_per_event_limit_bytes: bundle_per_event,
            connection_limit,
            passed,
        },
    }
}

fn fixtures(scale: Scale) -> Vec<QueueFixture> {
    let account_id = uuid(900_000);
    let confirmer = uuid(4_000_000);
    let mut queues = Vec::new();
    for space in 0..scale.spaces {
        let space_id = uuid(1_000_000 + space as u64);
        for agent in 0..scale.agents_per_space {
            let queue_number = space * scale.agents_per_space + agent;
            let agent_assignment_id = uuid(2_000_000 + queue_number as u64);
            queues.push(QueueFixture {
                seed: ScopeSeed {
                    account_id,
                    space_id,
                    agent_assignment_id,
                    display_name: format!("Caja realista {space}-{agent}"),
                    grant_id: uuid(3_000_000 + queue_number as u64),
                    grant_version: 1,
                    capability: CapabilityV2::RecordSales,
                    max_command_clp: 1_000_000,
                    max_commands: scale.events_per_agent as u64 + 1,
                    executed_commands: 0,
                    created_at: RECORDED_AT.to_owned(),
                },
                context: AuthenticatedContext {
                    space_id,
                    agent_assignment_id,
                    server_confirmer_id: confirmer,
                },
                queue_number,
            });
        }
    }
    queues
}

fn command(queue: &QueueFixture, ordinal: usize, number: usize) -> CommandV2 {
    let mut command = CommandV2 {
        protocol_version: COMMAND_V2.to_owned(),
        canonicalization: CANONICALIZATION_V2.to_owned(),
        command_id: uuid(10_000_000 + number as u64).to_string(),
        idempotency_key: uuid(20_000_000 + number as u64).to_string(),
        binding: MaterialBindingV2 {
            space_id: queue.seed.space_id.to_string(),
            agent_assignment_id: queue.seed.agent_assignment_id.to_string(),
            authorization: AuthorizationBindingV2 {
                grant_id: queue.seed.grant_id.to_string(),
                grant_version: "1".to_owned(),
                capability: CapabilityV2::RecordSales,
                budget: BudgetSnapshotV2 {
                    max_command_clp: queue.seed.max_command_clp.to_string(),
                    max_commands: queue.seed.max_commands.to_string(),
                    executed_commands: ordinal.to_string(),
                },
            },
            operation: FinancialOperationV2 {
                operation_type: "record_financial".to_owned(),
                proposal_id: uuid(30_000_000 + number as u64).to_string(),
                kind: IntentKindV2::Sale,
                description: format!("Venta de feria realista número {number} — piñón"),
                amount_clp: (1_000 + number as u64 % 500_000).to_string(),
                person: Nullable(None),
                payment_method: Nullable(Some(PaymentMethodV2::Transferencia)),
            },
        },
        confirmation: ConfirmationV2 {
            review_id: uuid(40_000_000 + number as u64).to_string(),
            reviewed_at: "2026-08-22T19:59:00.000Z".to_owned(),
        },
        command_digest: format!("sha256:{}", "0".repeat(64)),
    };
    command.command_digest = command
        .computed_digest()
        .expect("report command canonicalizes");
    command.verify().expect("report command satisfies v2");
    command
}

fn percentile_ms(values: &[Duration], percentile: usize) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let index = ((values.len() - 1) * percentile) / 100;
    values[index].as_secs_f64() * 1_000.0
}

fn uuid(number: u64) -> Uuid {
    Uuid::parse_str(&format!("0195f000-0000-7000-8000-{number:012}"))
        .expect("deterministic report UUID")
}

fn sqlite_bytes(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |metadata| metadata.len()) + sqlite_sidecar_bytes(path)
}

fn sqlite_sidecar_bytes(path: &Path) -> u64 {
    [
        format!("{}-wal", path.display()),
        format!("{}-shm", path.display()),
    ]
    .into_iter()
    .map(PathBuf::from)
    .filter_map(|sidecar| std::fs::metadata(sidecar).ok())
    .map(|metadata| metadata.len())
    .sum()
}

fn cleanup_sqlite(path: &Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{}-wal", path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", path.display()));
}

fn peak_memory_bytes() -> u64 {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return 0;
    };
    status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .and_then(|value| value.split_whitespace().next())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0)
        .saturating_mul(1024)
}
