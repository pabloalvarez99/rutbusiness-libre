#![cfg(feature = "postgres-tests")]

mod support;

use rutbusiness_storage::{AuthenticatedContext, PostgresAdapter, PostgresAdmin};
use sqlx::{PgPool, Postgres, Row, Transaction};
use support::{CorpusFixture, RECORDED_AT, run_conformance, uuid};

const ADMIN_ENV: &str = "RUTBUSINESS_POSTGRES_ADMIN_URL";
const RUNTIME_ENV: &str = "RUTBUSINESS_POSTGRES_URL";

#[tokio::test]
async fn postgres_runs_shared_corpus_and_forced_rls_negative_probes() {
    let admin_url = std::env::var(ADMIN_ENV).unwrap_or_else(|_| {
        panic!(
            "{ADMIN_ENV} is required; run ./scripts/test-postgres.sh for the non-skippable RLS gate"
        )
    });
    let runtime_url = std::env::var(RUNTIME_ENV).unwrap_or_else(|_| {
        panic!("{RUNTIME_ENV} is required; run ./scripts/test-postgres.sh for the non-skippable RLS gate")
    });
    let fixture = CorpusFixture::new();
    let admin = PostgresAdmin::connect(&admin_url).await.unwrap();
    admin.migrate().await.unwrap();
    admin.reset_for_conformance().await.unwrap();
    for seed in fixture.seeds() {
        admin.provision_scope(seed).await.unwrap();
    }
    let adapter = PostgresAdapter::connect(&runtime_url).await.unwrap();
    let reopen_url = runtime_url.clone();
    run_conformance(adapter, &fixture, move || async move {
        PostgresAdapter::connect(&reopen_url).await.unwrap()
    })
    .await;

    let admin_pool = PgPool::connect(&admin_url).await.unwrap();
    let role = sqlx::query(
        "SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin, rolinherit
         FROM pg_roles WHERE rolname='rutbusiness_app'",
    )
    .fetch_one(&admin_pool)
    .await
    .unwrap();
    for column in [
        "rolsuper",
        "rolcreaterole",
        "rolcreatedb",
        "rolbypassrls",
        "rolcanlogin",
        "rolinherit",
    ] {
        assert!(
            !role.get::<bool, _>(column),
            "rutbusiness_app must keep {column}=false"
        );
    }
    let table_counts = sqlx::query(
        "SELECT count(*)::bigint AS all_tables,
                count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity)::bigint AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='rutbusiness' AND c.relkind='r'",
    )
    .fetch_one(&admin_pool)
    .await
    .unwrap();
    assert_eq!(
        table_counts.get::<i64, _>("all_tables"),
        table_counts.get::<i64, _>("forced")
    );
    assert!(table_counts.get::<i64, _>("forced") >= 11);

    let runtime_pool = PgPool::connect(&runtime_url).await.unwrap();
    let mut no_context = runtime_pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE rutbusiness_app")
        .execute(&mut *no_context)
        .await
        .unwrap();
    let invisible: i64 = sqlx::query_scalar("SELECT count(*) FROM rutbusiness.economic_events")
        .fetch_one(&mut *no_context)
        .await
        .unwrap();
    assert_eq!(
        invisible, 0,
        "a pooled transaction without context sees no rows"
    );
    no_context.commit().await.unwrap();

    let mut actor_a = scoped(&runtime_pool, fixture.context_a).await;
    let own_events: i64 = sqlx::query_scalar("SELECT count(*) FROM rutbusiness.economic_events")
        .fetch_one(&mut *actor_a)
        .await
        .unwrap();
    assert_eq!(
        own_events, 2,
        "unfiltered read must still expose only the exact actor scope"
    );
    let cross_agent_update = sqlx::query(
        "UPDATE rutbusiness.grants SET executed_commands=executed_commands
         WHERE agent_assignment_id=$1",
    )
    .bind(fixture.context_agent_b.agent_assignment_id)
    .execute(&mut *actor_a)
    .await
    .unwrap();
    assert_eq!(
        cross_agent_update.rows_affected(),
        0,
        "RLS must suppress a cross-agent write"
    );
    let cross_space_update = sqlx::query(
        "UPDATE rutbusiness.grants SET executed_commands=executed_commands WHERE space_id=$1",
    )
    .bind(fixture.context_space_b.space_id)
    .execute(&mut *actor_a)
    .await
    .unwrap();
    assert_eq!(
        cross_space_update.rows_affected(),
        0,
        "RLS must suppress a cross-space write"
    );
    actor_a.commit().await.unwrap();

    let mut actor_b = scoped(&runtime_pool, fixture.context_agent_b).await;
    let agent_b_events: i64 =
        sqlx::query_scalar("SELECT count(*) FROM rutbusiness.economic_events")
            .fetch_one(&mut *actor_b)
            .await
            .unwrap();
    assert_eq!(agent_b_events, 1);
    actor_b.commit().await.unwrap();

    assert_cross_scope_insert_fails(
        &runtime_pool,
        fixture.context_a,
        fixture.context_agent_b,
        2,
        uuid(990),
    )
    .await;
    assert_cross_scope_insert_fails(
        &runtime_pool,
        fixture.context_a,
        fixture.context_space_b,
        1,
        uuid(991),
    )
    .await;

    let append_only = sqlx::query("UPDATE rutbusiness.economic_events SET description='rewrite'")
        .execute(&admin_pool)
        .await;
    assert!(
        append_only.is_err(),
        "owner access must still hit the append-only trigger"
    );

    runtime_pool.close().await;
    admin_pool.close().await;
    admin.close().await;
}

async fn scoped<'a>(pool: &'a PgPool, context: AuthenticatedContext) -> Transaction<'a, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE rutbusiness_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "SELECT set_config('rutbusiness.space_id',$1,true),
                set_config('rutbusiness.agent_assignment_id',$2,true),
                set_config('rutbusiness.server_confirmer_id',$3,true)",
    )
    .bind(context.space_id.to_string())
    .bind(context.agent_assignment_id.to_string())
    .bind(context.server_confirmer_id.to_string())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx
}

async fn assert_cross_scope_insert_fails(
    pool: &PgPool,
    authenticated: AuthenticatedContext,
    target: AuthenticatedContext,
    target_sequence: i64,
    consumer_id: uuid::Uuid,
) {
    let mut tx = scoped(pool, authenticated).await;
    let result = sqlx::query(
        "INSERT INTO rutbusiness.consumer_acks(space_id, agent_assignment_id, consumer_id,
          last_sequence, acknowledged_at) VALUES($1,$2,$3,$4,$5::timestamptz)",
    )
    .bind(target.space_id)
    .bind(target.agent_assignment_id)
    .bind(consumer_id)
    .bind(target_sequence)
    .bind(RECORDED_AT)
    .execute(&mut *tx)
    .await;
    assert!(
        result.is_err(),
        "cross-scope INSERT must fail its RLS WITH CHECK"
    );
}
