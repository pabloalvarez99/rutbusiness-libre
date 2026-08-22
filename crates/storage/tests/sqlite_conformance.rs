mod support;

use rutbusiness_storage::SqliteAdapter;
use sqlx::Executor;
use support::{CorpusFixture, run_conformance};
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
