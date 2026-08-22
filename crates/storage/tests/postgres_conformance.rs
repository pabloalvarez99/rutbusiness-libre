#![cfg(feature = "postgres-tests")]

mod support;

use rutbusiness_storage::{
    AuthenticatedContext, CONSUMER_ACK_FAULT_POINTS, ConformanceFault, ECONOMIC_FAULT_POINTS,
    PersistencePort, PostgresAdapter, PostgresAdmin,
};
use sqlx::{PgPool, Postgres, Row, Transaction};
use support::{
    CorpusFixture, RECORDED_AT, command, metadata, run_concurrent_scope_conformance,
    run_conformance, run_consumer_ack_fault_recovery, run_economic_fault_recovery, seed_enabled,
    uuid,
};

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
    let expected_unfiltered_counts = [
        ("spaces", 1_i64),
        ("agent_assignments", 1),
        ("grants", 1),
        ("space_sequences", 1),
        ("commands", 2),
        ("economic_events", 2),
        ("receipts", 2),
        ("command_acks", 2),
        ("change_feed", 2),
        ("consumer_acks", 1),
        ("exports", 1),
    ];
    for (table, expected) in expected_unfiltered_counts {
        let visible: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM rutbusiness.{table}"))
            .fetch_one(&mut *actor_a)
            .await
            .unwrap();
        assert_eq!(
            visible, expected,
            "unfiltered {table} read disclosed another space or agent"
        );
    }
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

    for (index, expected_point) in ECONOMIC_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 3_600 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, ECONOMIC_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        admin.reset_for_conformance().await.unwrap();
        admin.provision_scope(&fixture.seed_a).await.unwrap();
        let faulted = PostgresAdapter::connect(&runtime_url)
            .await
            .unwrap()
            .with_conformance_fault(fault.clone());
        let reopen_url = runtime_url.clone();
        run_economic_fault_recovery(faulted, &fixture, &fault, move || async move {
            PostgresAdapter::connect(&reopen_url).await.unwrap()
        })
        .await;
    }

    for (index, expected_point) in CONSUMER_ACK_FAULT_POINTS.iter().copied().enumerate() {
        let seed = 4_000 + index as u64;
        if !seed_enabled(seed) {
            continue;
        }
        let fault = ConformanceFault::replay(seed, CONSUMER_ACK_FAULT_POINTS);
        assert_eq!(fault.point(), expected_point);
        admin.reset_for_conformance().await.unwrap();
        admin.provision_scope(&fixture.seed_a).await.unwrap();
        let setup = PostgresAdapter::connect(&runtime_url).await.unwrap();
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
        let faulted = PostgresAdapter::connect(&runtime_url)
            .await
            .unwrap()
            .with_conformance_fault(fault.clone());
        let reopen_url = runtime_url.clone();
        run_consumer_ack_fault_recovery(faulted, &fixture, &fault, move || async move {
            PostgresAdapter::connect(&reopen_url).await.unwrap()
        })
        .await;
    }

    admin.reset_for_conformance().await.unwrap();
    for seed in fixture.seeds() {
        admin.provision_scope(seed).await.unwrap();
    }
    let concurrent = PostgresAdapter::connect(&runtime_url).await.unwrap();
    run_concurrent_scope_conformance(concurrent.clone(), &fixture).await;
    concurrent.close().await;

    if seed_enabled(4_500) {
        let refused = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            PostgresAdapter::connect("postgres://nobody:invalid@127.0.0.1:9/rutbusiness"),
        )
        .await;
        assert!(
            !matches!(refused, Ok(Ok(_))),
            "connection failure must not be reported as a connection"
        );
        let trace = if refused.is_err() {
            "ConnectionDeadline"
        } else {
            "ConnectionRefused"
        };
        eprintln!("conformance seed=4500 trace={trace}");
    }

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
