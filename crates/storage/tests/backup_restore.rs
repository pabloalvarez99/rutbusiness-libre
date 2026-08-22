#[allow(dead_code)]
mod support;

use rutbusiness_contracts::{CapabilityV2, IntentKindV2, PaymentMethodV2};
use rutbusiness_storage::{
    AuthenticatedContext, BACKUP_OUTPUT_FAULT_POINTS, BackupPersistencePort, ConformanceFault,
    ConformanceFaultPoint, ExportMetadata, PersistenceError, PersistencePort, RESTORE_FAULT_POINTS,
    ScopeSeed, SqliteAdapter, decode_bundle, encode_bundle, logical_corpus_digest, restore_bundle,
    write_bundle_atomic, write_bundle_atomic_with_fault,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use support::{RECORDED_AT, command_with, metadata, seed_enabled, uuid};
use uuid::Uuid;

#[cfg(feature = "postgres-tests")]
use rutbusiness_storage::{PostgresAdapter, PostgresAdmin};

const SPACE_A: u64 = 9010;
const SPACE_B: u64 = 9011;

#[derive(Clone)]
struct RepresentativeFixture {
    seeds: Vec<ScopeSeed>,
    contexts: Vec<AuthenticatedContext>,
    other_seed: ScopeSeed,
    other_context: AuthenticatedContext,
}

impl RepresentativeFixture {
    fn new() -> Self {
        let account_id = uuid(9001);
        let space_id = uuid(SPACE_A);
        let confirmer = uuid(9030);
        let specifications = [
            (
                uuid(9020),
                uuid(9040),
                "Caja Ñandú",
                CapabilityV2::RecordSales,
            ),
            (
                uuid(9021),
                uuid(9041),
                "Fiado José",
                CapabilityV2::RecordCredit,
            ),
            (
                uuid(9022),
                uuid(9042),
                "Abonos",
                CapabilityV2::RecordPayments,
            ),
            (
                uuid(9023),
                uuid(9043),
                "Gastos",
                CapabilityV2::RecordExpenses,
            ),
        ];
        let seeds = specifications
            .into_iter()
            .map(
                |(agent_assignment_id, grant_id, display_name, capability)| ScopeSeed {
                    account_id,
                    space_id,
                    agent_assignment_id,
                    display_name: display_name.to_owned(),
                    grant_id,
                    grant_version: 1,
                    capability,
                    max_command_clp: rutbusiness_contracts::MAX_SAFE_CLP_V2,
                    max_commands: 10,
                    executed_commands: 0,
                    created_at: RECORDED_AT.to_owned(),
                },
            )
            .collect::<Vec<_>>();
        let contexts = seeds
            .iter()
            .map(|seed| AuthenticatedContext {
                space_id: seed.space_id,
                agent_assignment_id: seed.agent_assignment_id,
                server_confirmer_id: confirmer,
            })
            .collect();
        let other_seed = ScopeSeed {
            account_id,
            space_id: uuid(SPACE_B),
            agent_assignment_id: uuid(9024),
            display_name: "Aislado".to_owned(),
            grant_id: uuid(9044),
            grant_version: 1,
            capability: CapabilityV2::RecordSales,
            max_command_clp: 10_000,
            max_commands: 2,
            executed_commands: 0,
            created_at: RECORDED_AT.to_owned(),
        };
        let other_context = AuthenticatedContext {
            space_id: other_seed.space_id,
            agent_assignment_id: other_seed.agent_assignment_id,
            server_confirmer_id: confirmer,
        };
        Self {
            seeds,
            contexts,
            other_seed,
            other_context,
        }
    }

    fn commands(&self) -> Vec<rutbusiness_contracts::CommandV2> {
        vec![
            command_with(
                &self.seeds[0],
                0,
                9101,
                "Venta máxima — piñón",
                "9007199254740991",
                IntentKindV2::Sale,
                None,
                Some(PaymentMethodV2::Transferencia),
            ),
            command_with(
                &self.seeds[1],
                0,
                9102,
                "Fiado a José",
                "4500",
                IntentKindV2::Credit,
                Some("José Pérez"),
                None,
            ),
            command_with(
                &self.seeds[2],
                0,
                9103,
                "Abono íntegro",
                "7000",
                IntentKindV2::Payment,
                Some("José Pérez"),
                Some(PaymentMethodV2::Otro),
            ),
            command_with(
                &self.seeds[3],
                0,
                9104,
                "Gasto de feria",
                "999",
                IntentKindV2::Expense,
                None,
                Some(PaymentMethodV2::Efectivo),
            ),
        ]
    }
}

async fn populate<P>(
    adapter: &P,
    fixture: &RepresentativeFixture,
) -> Vec<rutbusiness_contracts::CommandV2>
where
    P: PersistencePort<Error = PersistenceError>,
{
    let commands = fixture.commands();
    for (index, (context, command)) in fixture.contexts.iter().zip(&commands).enumerate() {
        let ack = adapter
            .apply(*context, command, metadata(9200 + index as u64))
            .await
            .unwrap();
        assert_eq!(ack.accepted_event.sequence, (index + 1).to_string());
        adapter
            .acknowledge(
                *context,
                uuid(9300 + index as u64),
                (index + 1) as u64,
                RECORDED_AT,
            )
            .await
            .unwrap();
    }
    let isolated = command_with(
        &fixture.other_seed,
        0,
        9199,
        "No exportar",
        "100",
        IntentKindV2::Sale,
        None,
        Some(PaymentMethodV2::Efectivo),
    );
    adapter
        .apply(fixture.other_context, &isolated, metadata(9299))
        .await
        .unwrap();
    commands
}

async fn assert_restored_conformance<P>(
    adapter: &P,
    fixture: &RepresentativeFixture,
    commands: &[rutbusiness_contracts::CommandV2],
) where
    P: PersistencePort<Error = PersistenceError>,
{
    for (index, context) in fixture.contexts.iter().enumerate() {
        let page = adapter.changes(*context, 0, 100).await.unwrap();
        assert_eq!(page.changes.len(), 1, "assignment feed isolation");
        assert_eq!(page.changes[0].sequence, (index + 1).to_string());
        assert_eq!(page.changes[0].event.command_id, commands[index].command_id);
        assert!(
            adapter
                .receipt(
                    *context,
                    Uuid::parse_str(&commands[index].command_id).unwrap()
                )
                .await
                .unwrap()
                .is_some()
        );
    }
    let replay = adapter
        .apply(fixture.contexts[0], &commands[0], metadata(9401))
        .await
        .unwrap();
    assert_eq!(replay.accepted_event.sequence, "1");

    let mut changed = commands[0].clone();
    changed.binding.operation.description = "Misma clave, carga cambiada".to_owned();
    changed.command_digest = format!("sha256:{}", "0".repeat(64));
    changed.command_digest = changed.computed_digest().unwrap();
    assert!(matches!(
        adapter
            .apply(fixture.contexts[0], &changed, metadata(9402))
            .await,
        Err(PersistenceError::IdempotencyConflict)
    ));

    let next = command_with(
        &fixture.seeds[0],
        1,
        9150,
        "Venta posterior al restore",
        "1",
        IntentKindV2::Sale,
        None,
        Some(PaymentMethodV2::Otro),
    );
    let next_ack = adapter
        .apply(fixture.contexts[0], &next, metadata(9450))
        .await
        .unwrap();
    assert_eq!(next_ack.accepted_event.sequence, "5");
    let later = adapter.changes(fixture.contexts[0], 1, 100).await.unwrap();
    assert_eq!(later.changes.len(), 1);
    assert_eq!(later.changes[0].sequence, "5");
    adapter
        .acknowledge(fixture.contexts[0], uuid(9300), 5, RECORDED_AT)
        .await
        .unwrap();
    assert!(matches!(
        adapter
            .acknowledge(fixture.contexts[0], uuid(9300), 1, RECORDED_AT)
            .await,
        Err(PersistenceError::AckRegression)
    ));
}

fn temporary_path(label: &str, extension: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "rutbusiness-{label}-{}.{}",
        Uuid::now_v7(),
        extension
    ))
}

fn cleanup_sqlite(path: &Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{}-wal", path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", path.display()));
}

#[tokio::test]
async fn sqlite_backup_restore_drill_is_deterministic_strict_and_monotonic() {
    let fixture = RepresentativeFixture::new();
    let source_path = temporary_path("backup-source", "sqlite3");
    let restored_path = temporary_path("backup-restored", "sqlite3");
    let occupied_path = temporary_path("backup-occupied", "sqlite3");
    let source = SqliteAdapter::connect(&source_path).await.unwrap();
    for seed in fixture.seeds.iter().chain([&fixture.other_seed]) {
        source.provision_scope(seed).await.unwrap();
    }
    let commands = populate(&source, &fixture).await;
    let source_corpus = source.export_space(uuid(SPACE_A)).await.unwrap();
    assert_eq!(source_corpus.assignments.len(), 4);
    assert_eq!(source_corpus.grants.len(), 4);
    assert_eq!(source_corpus.history.len(), 4);
    assert!(
        source_corpus
            .history
            .iter()
            .all(|row| row.ack.binding.space_id == uuid(SPACE_A).to_string())
    );
    let source_digest = logical_corpus_digest(&source_corpus).unwrap();
    let source_url = format!("sqlite://{}", source_path.display());
    let inspection_pool = sqlx::SqlitePool::connect(&source_url).await.unwrap();
    sqlx::query(
        "UPDATE spaces SET metadata_json='{\"private_key\":\"must-not-export\"}' WHERE space_id=?",
    )
    .bind(uuid(SPACE_A).to_string())
    .execute(&inspection_pool)
    .await
    .unwrap();
    assert!(matches!(
        source.export_space(uuid(SPACE_A)).await,
        Err(PersistenceError::UnsafeMetadata)
    ));
    sqlx::query("UPDATE spaces SET metadata_json='{}' WHERE space_id=?")
        .bind(uuid(SPACE_A).to_string())
        .execute(&inspection_pool)
        .await
        .unwrap();
    inspection_pool.close().await;
    let metadata = ExportMetadata {
        export_id: uuid(9500),
        created_at: RECORDED_AT.to_owned(),
    };
    let bytes = encode_bundle(&source_corpus, metadata.clone()).unwrap();
    assert_eq!(bytes, encode_bundle(&source_corpus, metadata).unwrap());
    let backup = decode_bundle(&bytes, uuid(SPACE_A)).unwrap();

    for (index, expected_point) in RESTORE_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 5_200 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, RESTORE_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        let interrupted_path = temporary_path("restore-fault", "sqlite3");
        let interrupted = SqliteAdapter::connect(&interrupted_path)
            .await
            .unwrap()
            .with_conformance_fault(fault.clone());
        let error = restore_bundle(&interrupted, &backup)
            .await
            .expect_err("restore checkpoint must interrupt the call");
        assert!(matches!(
            error,
            PersistenceError::InjectedFault { seed: actual, trace }
                if actual == seed && trace == fault.point()
        ));
        eprintln!("conformance seed={seed} trace={}", fault.point());
        interrupted.close().await;

        let recovered = SqliteAdapter::connect(&interrupted_path).await.unwrap();
        if fault.point() == ConformanceFaultPoint::AfterRestoreCommit {
            assert_eq!(
                logical_corpus_digest(&recovered.export_space(uuid(SPACE_A)).await.unwrap())
                    .unwrap(),
                source_digest
            );
        } else {
            assert!(matches!(
                recovered.export_space(uuid(SPACE_A)).await,
                Err(PersistenceError::NotFound)
            ));
            restore_bundle(&recovered, &backup).await.unwrap();
            assert_eq!(
                logical_corpus_digest(&recovered.export_space(uuid(SPACE_A)).await.unwrap())
                    .unwrap(),
                source_digest
            );
        }
        recovered.close().await;
        cleanup_sqlite(&interrupted_path);
    }

    let restored = SqliteAdapter::connect(&restored_path).await.unwrap();
    restore_bundle(&restored, &backup).await.unwrap();
    let restored_corpus = restored.export_space(uuid(SPACE_A)).await.unwrap();
    assert_eq!(
        logical_corpus_digest(&restored_corpus).unwrap(),
        source_digest
    );
    assert_restored_conformance(&restored, &fixture, &commands).await;

    let occupied = SqliteAdapter::connect(&occupied_path).await.unwrap();
    occupied.provision_scope(&fixture.other_seed).await.unwrap();
    assert!(matches!(
        restore_bundle(&occupied, &backup).await,
        Err(PersistenceError::DestinationNotEmpty)
    ));
    assert!(
        occupied
            .export_space(fixture.other_seed.space_id)
            .await
            .is_ok()
    );

    assert_corruption_rejected(&bytes);
    assert_atomic_output(&bytes);
    assert_interrupted_atomic_output(&bytes);

    source.close().await;
    restored.close().await;
    occupied.close().await;
    for path in [&source_path, &restored_path, &occupied_path] {
        cleanup_sqlite(path);
    }
}

fn assert_corruption_rejected(bytes: &[u8]) {
    let target = uuid(SPACE_A);
    assert!(
        decode_bundle(&bytes[..bytes.len() / 2], target).is_err(),
        "partial write"
    );
    assert!(decode_bundle(bytes, uuid(SPACE_B)).is_err(), "wrong space");

    let original: Value = serde_json::from_slice(bytes).unwrap();
    let mut cases = Vec::new();

    let mut digest_mismatch = original.clone();
    digest_mismatch["files"][0]["content"] = Value::String("{}\n".to_owned());
    cases.push(("digest mismatch", digest_mismatch));

    let mut unsupported = original.clone();
    unsupported["manifest"]["schema_version"] =
        Value::String("rutbusiness.persistence.v99".to_owned());
    cases.push(("unsupported version", unsupported));

    let mut duplicate = original.clone();
    let duplicate_file = duplicate["files"][0].clone();
    duplicate["files"]
        .as_array_mut()
        .unwrap()
        .push(duplicate_file);
    cases.push(("duplicate entry", duplicate));

    let mut unordered = original.clone();
    unordered["files"].as_array_mut().unwrap().reverse();
    cases.push(("ordering", unordered));

    let mut traversal = original.clone();
    traversal["manifest"]["files"][0]["path"] = Value::String("../secret".to_owned());
    traversal["files"][0]["path"] = Value::String("../secret".to_owned());
    cases.push(("traversal", traversal));

    let mut unknown = original;
    unknown["required_future_field"] = Value::Bool(true);
    cases.push(("unknown required field", unknown));

    for (name, value) in cases {
        let candidate = serde_json::to_vec(&value).unwrap();
        assert!(decode_bundle(&candidate, target).is_err(), "{name}");
    }
}

fn assert_atomic_output(bytes: &[u8]) {
    let directory = temporary_path("bundle-dir", "tmp");
    std::fs::create_dir(&directory).unwrap();
    let output = directory.join("space.rbbundle");
    write_bundle_atomic(&output, bytes).unwrap();
    assert_eq!(std::fs::read(&output).unwrap(), bytes);
    assert!(write_bundle_atomic(&output, b"replacement").is_err());
    assert_eq!(std::fs::read(&output).unwrap(), bytes);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&output).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        std::fs::read_dir(&directory).unwrap().count(),
        1,
        "temporary files cleaned"
    );
    std::fs::remove_dir_all(directory).unwrap();
}

fn assert_interrupted_atomic_output(bytes: &[u8]) {
    for (index, expected_point) in BACKUP_OUTPUT_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 5_000 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, BACKUP_OUTPUT_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        let directory = temporary_path("bundle-fault-dir", "tmp");
        std::fs::create_dir(&directory).unwrap();
        let output = directory.join("space.rbbundle");
        let error = write_bundle_atomic_with_fault(&output, bytes, &fault)
            .expect_err("backup finalization checkpoint must interrupt the call");
        assert!(matches!(
            error,
            PersistenceError::InjectedFault { seed: actual, trace }
                if actual == seed && trace == fault.point()
        ));
        eprintln!("conformance seed={seed} trace={}", fault.point());
        if fault.point() == ConformanceFaultPoint::AfterBackupFinalize {
            assert_eq!(std::fs::read(&output).unwrap(), bytes);
            assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
        } else {
            assert!(!output.exists());
            assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
}

#[cfg(feature = "postgres-tests")]
#[tokio::test]
async fn postgres_and_sqlite_share_one_restore_corpus_and_digest() {
    let admin_url = std::env::var("RUTBUSINESS_POSTGRES_ADMIN_URL").expect("admin URL");
    let runtime_url = std::env::var("RUTBUSINESS_POSTGRES_URL").expect("runtime URL");
    let fixture = RepresentativeFixture::new();
    let admin = PostgresAdmin::connect(&admin_url).await.unwrap();
    admin.migrate().await.unwrap();
    admin.reset_for_conformance().await.unwrap();
    for seed in fixture.seeds.iter().chain([&fixture.other_seed]) {
        admin.provision_scope(seed).await.unwrap();
    }
    let source_runtime = PostgresAdapter::connect(&runtime_url).await.unwrap();
    let commands = populate(&source_runtime, &fixture).await;
    let source_corpus = admin.export_space(uuid(SPACE_A)).await.unwrap();
    let expected_digest = logical_corpus_digest(&source_corpus).unwrap();
    let bytes = encode_bundle(
        &source_corpus,
        ExportMetadata {
            export_id: uuid(9550),
            created_at: RECORDED_AT.to_owned(),
        },
    )
    .unwrap();
    let backup = decode_bundle(&bytes, uuid(SPACE_A)).unwrap();
    source_runtime.close().await;

    for (index, expected_point) in RESTORE_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 5_600 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, RESTORE_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        admin.reset_for_conformance().await.unwrap();
        let fault_admin = admin.clone().with_conformance_fault(fault.clone());
        let error = restore_bundle(&fault_admin, &backup)
            .await
            .expect_err("PostgreSQL restore checkpoint must interrupt the call");
        assert!(matches!(
            error,
            PersistenceError::InjectedFault { seed: actual, trace }
                if actual == seed && trace == fault.point()
        ));
        eprintln!("conformance seed={seed} trace={}", fault.point());
        if fault.point() == ConformanceFaultPoint::AfterRestoreCommit {
            assert_eq!(
                logical_corpus_digest(&admin.export_space(uuid(SPACE_A)).await.unwrap()).unwrap(),
                expected_digest
            );
        } else {
            assert!(matches!(
                admin.export_space(uuid(SPACE_A)).await,
                Err(PersistenceError::NotFound)
            ));
            restore_bundle(&admin, &backup).await.unwrap();
            assert_eq!(
                logical_corpus_digest(&admin.export_space(uuid(SPACE_A)).await.unwrap()).unwrap(),
                expected_digest
            );
        }
    }

    admin.reset_for_conformance().await.unwrap();
    restore_bundle(&admin, &backup).await.unwrap();
    let postgres_restored = admin.export_space(uuid(SPACE_A)).await.unwrap();
    assert_eq!(
        logical_corpus_digest(&postgres_restored).unwrap(),
        expected_digest
    );
    let restored_runtime = PostgresAdapter::connect(&runtime_url).await.unwrap();
    assert_restored_conformance(&restored_runtime, &fixture, &commands).await;
    restored_runtime.close().await;

    let sqlite_path = temporary_path("postgres-to-sqlite", "sqlite3");
    let sqlite = SqliteAdapter::connect(&sqlite_path).await.unwrap();
    restore_bundle(&sqlite, &backup).await.unwrap();
    assert_eq!(
        logical_corpus_digest(&sqlite.export_space(uuid(SPACE_A)).await.unwrap()).unwrap(),
        expected_digest
    );
    assert_restored_conformance(&sqlite, &fixture, &commands).await;
    sqlite.close().await;
    cleanup_sqlite(&sqlite_path);
    admin.close().await;
}
