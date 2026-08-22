mod support;

use rutbusiness_storage::{
    CONSUMER_ACK_FAULT_POINTS, ConformanceFault, ECONOMIC_FAULT_POINTS, PersistencePort,
    SqliteAdapter,
};
use sqlx::Executor;
use support::{
    CorpusFixture, RECORDED_AT, command, metadata, run_concurrent_scope_conformance,
    run_conformance, run_consumer_ack_fault_recovery, run_economic_fault_recovery, seed_enabled,
    uuid,
};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_runs_the_shared_persistence_conformance_corpus() {
    let path = std::env::temp_dir().join(format!(
        "rutbusiness-storage-conformance-{}.sqlite3",
        Uuid::now_v7()
    ));
    let fixture = CorpusFixture::new();
    let adapter = SqliteAdapter::connect(&path).await.unwrap();
    for seed in fixture.seeds() {
        adapter.provision_scope(seed).await.unwrap();
    }
    let reopen_path = path.clone();
    run_conformance(adapter, &fixture, move || async move {
        SqliteAdapter::connect(reopen_path).await.unwrap()
    })
    .await;

    let url = format!("sqlite://{}", path.to_string_lossy());
    let pool = sqlx::SqlitePool::connect(&url).await.unwrap();
    let mutation = pool
        .execute("UPDATE economic_events SET description='rewrite'")
        .await;
    assert!(mutation.is_err(), "economic events must reject UPDATE");
    pool.close().await;
    std::fs::remove_file(&path).unwrap();
    let _ = std::fs::remove_file(path.with_extension("sqlite3-wal"));
    let _ = std::fs::remove_file(path.with_extension("sqlite3-shm"));
}

#[tokio::test]
async fn sqlite_replays_every_seeded_economic_fault_without_loss_or_duplication() {
    for (index, expected_point) in ECONOMIC_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 1_200 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, ECONOMIC_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        let path = temporary_path("economic-fault", seed);
        cleanup(&path);
        let fixture = CorpusFixture::new();
        let adapter = SqliteAdapter::connect(&path).await.unwrap();
        adapter.provision_scope(&fixture.seed_a).await.unwrap();
        let reopen_path = path.clone();
        run_economic_fault_recovery(
            adapter.with_conformance_fault(fault.clone()),
            &fixture,
            &fault,
            move || async move { SqliteAdapter::connect(reopen_path).await.unwrap() },
        )
        .await;
        cleanup(&path);
    }
}

#[tokio::test]
async fn sqlite_consumer_ack_faults_are_atomic_and_never_regress() {
    for (index, expected_point) in CONSUMER_ACK_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 2_000 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, CONSUMER_ACK_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        let path = temporary_path("consumer-ack-fault", seed);
        cleanup(&path);
        let fixture = CorpusFixture::new();
        let setup = SqliteAdapter::connect(&path).await.unwrap();
        setup.provision_scope(&fixture.seed_a).await.unwrap();
        setup
            .apply(
                fixture.context_a,
                &command(&fixture.seed_a, 0, 60, "Primera para ACK"),
                metadata(60),
            )
            .await
            .unwrap();
        setup
            .apply(
                fixture.context_a,
                &command(&fixture.seed_a, 1, 61, "Segunda para ACK"),
                metadata(61),
            )
            .await
            .unwrap();
        setup
            .acknowledge(fixture.context_a, uuid(760), 1, RECORDED_AT)
            .await
            .unwrap();
        setup.close().await;

        let faulted = SqliteAdapter::connect(&path)
            .await
            .unwrap()
            .with_conformance_fault(fault.clone());
        let reopen_path = path.clone();
        run_consumer_ack_fault_recovery(faulted, &fixture, &fault, move || async move {
            SqliteAdapter::connect(reopen_path).await.unwrap()
        })
        .await;
        cleanup(&path);
    }
}

#[tokio::test]
async fn sqlite_concurrent_tabs_agents_and_spaces_keep_fifo_and_monotonic_pages() {
    let path = temporary_path("concurrent", 3_000);
    cleanup(&path);
    let fixture = CorpusFixture::new();
    let adapter = SqliteAdapter::connect(&path).await.unwrap();
    for seed in fixture.seeds() {
        adapter.provision_scope(seed).await.unwrap();
    }
    run_concurrent_scope_conformance(adapter.clone(), &fixture).await;
    adapter.close().await;
    cleanup(&path);
}

fn temporary_path(label: &str, seed: u64) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("rutbusiness-{label}-{seed}.sqlite3"))
}

fn cleanup(path: &std::path::Path) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{}-wal", path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", path.display()));
}
