use rutbusiness_contracts::{
    AuthorizationBindingV2, BudgetSnapshotV2, CANONICALIZATION_V2, COMMAND_V2, CapabilityV2,
    CommandV2, ConfirmationV2, EXPORT_MANIFEST_V2, ExportManifestV2, FinancialOperationV2,
    IntentKindV2, MaterialBindingV2, Nullable, PERSISTENCE_SCHEMA_V1, PaymentMethodV2,
};
use rutbusiness_storage::{
    AuthenticatedContext, ConformanceFault, ConformanceFaultPoint, ConsumerAck, DecisionMetadata,
    PersistenceError, PersistencePort, ScopeSeed,
};
use std::future::Future;
use uuid::Uuid;

pub const RECORDED_AT: &str = "2026-08-22T20:00:00.000Z";

pub fn seed_enabled(seed: u64) -> bool {
    std::env::var("RUTBUSINESS_CHAOS_SEED").map_or(true, |value| {
        value
            .parse::<u64>()
            .unwrap_or_else(|_| panic!("RUTBUSINESS_CHAOS_SEED must be a u64"))
            == seed
    })
}

pub fn uuid(number: u64) -> Uuid {
    Uuid::parse_str(&format!("0195f000-0000-7000-8000-{number:012}")).unwrap()
}

#[derive(Clone)]
pub struct CorpusFixture {
    pub seed_a: ScopeSeed,
    pub seed_agent_b: ScopeSeed,
    pub seed_space_b: ScopeSeed,
    pub context_a: AuthenticatedContext,
    pub context_agent_b: AuthenticatedContext,
    pub context_space_b: AuthenticatedContext,
}

impl CorpusFixture {
    pub fn new() -> Self {
        let account = uuid(1);
        let space_a = uuid(10);
        let space_b = uuid(11);
        let agent_a = uuid(20);
        let agent_b = uuid(21);
        let confirmer = uuid(30);
        let seed = |space_id: Uuid,
                    agent_assignment_id: Uuid,
                    grant_id: Uuid,
                    display_name: &str| ScopeSeed {
            account_id: account,
            space_id,
            agent_assignment_id,
            display_name: display_name.to_owned(),
            grant_id,
            grant_version: 1,
            capability: CapabilityV2::RecordSales,
            max_command_clp: 100_000,
            max_commands: 100,
            executed_commands: 0,
            created_at: RECORDED_AT.to_owned(),
        };
        Self {
            seed_a: seed(space_a, agent_a, uuid(40), "Caja A"),
            seed_agent_b: seed(space_a, agent_b, uuid(41), "Caja B"),
            seed_space_b: seed(space_b, agent_a, uuid(42), "Caja otro espacio"),
            context_a: AuthenticatedContext {
                space_id: space_a,
                agent_assignment_id: agent_a,
                server_confirmer_id: confirmer,
            },
            context_agent_b: AuthenticatedContext {
                space_id: space_a,
                agent_assignment_id: agent_b,
                server_confirmer_id: confirmer,
            },
            context_space_b: AuthenticatedContext {
                space_id: space_b,
                agent_assignment_id: agent_a,
                server_confirmer_id: confirmer,
            },
        }
    }

    pub fn seeds(&self) -> [&ScopeSeed; 3] {
        [&self.seed_a, &self.seed_agent_b, &self.seed_space_b]
    }
}

pub fn command(
    seed: &ScopeSeed,
    executed_commands: u64,
    number: u64,
    description: &str,
) -> CommandV2 {
    command_with(
        seed,
        executed_commands,
        number,
        description,
        "4500",
        IntentKindV2::Sale,
        None,
        Some(PaymentMethodV2::Efectivo),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn command_with(
    seed: &ScopeSeed,
    executed_commands: u64,
    number: u64,
    description: &str,
    amount_clp: &str,
    kind: IntentKindV2,
    person: Option<&str>,
    payment_method: Option<PaymentMethodV2>,
) -> CommandV2 {
    let mut command = CommandV2 {
        protocol_version: COMMAND_V2.to_owned(),
        canonicalization: CANONICALIZATION_V2.to_owned(),
        command_id: uuid(100 + number).to_string(),
        idempotency_key: uuid(200 + number).to_string(),
        binding: MaterialBindingV2 {
            space_id: seed.space_id.to_string(),
            agent_assignment_id: seed.agent_assignment_id.to_string(),
            authorization: AuthorizationBindingV2 {
                grant_id: seed.grant_id.to_string(),
                grant_version: seed.grant_version.to_string(),
                capability: seed.capability,
                budget: BudgetSnapshotV2 {
                    max_command_clp: seed.max_command_clp.to_string(),
                    max_commands: seed.max_commands.to_string(),
                    executed_commands: executed_commands.to_string(),
                },
            },
            operation: FinancialOperationV2 {
                operation_type: "record_financial".to_owned(),
                proposal_id: uuid(300 + number).to_string(),
                kind,
                description: description.to_owned(),
                amount_clp: amount_clp.to_owned(),
                person: Nullable(person.map(str::to_owned)),
                payment_method: Nullable(payment_method),
            },
        },
        confirmation: ConfirmationV2 {
            review_id: uuid(400 + number).to_string(),
            reviewed_at: "2026-08-22T19:59:00.000Z".to_owned(),
        },
        command_digest: format!("sha256:{}", "0".repeat(64)),
    };
    command.command_digest = command.computed_digest().unwrap();
    command.verify().unwrap();
    command
}

pub fn metadata(number: u64) -> DecisionMetadata {
    DecisionMetadata {
        event_id: uuid(500 + number),
        receipt_id: uuid(600 + number),
        recorded_at: RECORDED_AT.to_owned(),
    }
}

pub async fn run_economic_fault_recovery<P, R, RFut>(
    adapter: P,
    fixture: &CorpusFixture,
    fault: &ConformanceFault,
    reopen: R,
) where
    P: PersistencePort<Error = PersistenceError>,
    R: FnOnce() -> RFut,
    RFut: Future<Output = P>,
{
    let candidate = command(&fixture.seed_a, 0, 50, "Venta bajo interrupción");
    let facts = metadata(50);
    let failure = adapter
        .apply(fixture.context_a, &candidate, facts.clone())
        .await
        .expect_err("the selected fault checkpoint must fire");
    assert_injected(failure, fault);
    drop(adapter);

    let reopened = reopen().await;
    let before_retry = reopened.changes(fixture.context_a, 0, 100).await.unwrap();
    let committed_before_response = fault.point() == ConformanceFaultPoint::AfterTransactionCommit;
    assert_eq!(
        before_retry.changes.len(),
        usize::from(committed_before_response),
        "seed={} trace={}: a transaction is either wholly visible or absent",
        fault.seed(),
        fault.point()
    );

    let recovered = reopened
        .apply(fixture.context_a, &candidate, facts)
        .await
        .unwrap_or_else(|error| {
            panic!(
                "seed={} trace={}: replay did not reconcile: {error}",
                fault.seed(),
                fault.point()
            )
        });
    assert_eq!(recovered.accepted_event.sequence, "1");
    assert_eq!(recovered.accepted_event.event_id, uuid(550).to_string());
    assert_eq!(
        reopened
            .apply(fixture.context_a, &candidate, metadata(999))
            .await
            .unwrap(),
        recovered,
        "seed={} trace={}: identical replay changed its result",
        fault.seed(),
        fault.point()
    );

    let mut changed = candidate.clone();
    changed.binding.operation.description = "Reuso con carga distinta".to_owned();
    changed.command_digest = format!("sha256:{}", "0".repeat(64));
    changed.command_digest = changed.computed_digest().unwrap();
    assert!(matches!(
        reopened
            .apply(fixture.context_a, &changed, metadata(998))
            .await,
        Err(PersistenceError::IdempotencyConflict)
    ));
    let final_page = reopened.changes(fixture.context_a, 0, 100).await.unwrap();
    assert_eq!(final_page.changes.len(), 1);
    assert_eq!(final_page.changes[0].event.command_id, candidate.command_id);
    assert!(
        reopened
            .receipt(
                fixture.context_a,
                Uuid::parse_str(&candidate.command_id).unwrap()
            )
            .await
            .unwrap()
            .is_some()
    );
}

pub async fn run_consumer_ack_fault_recovery<P, R, RFut>(
    adapter: P,
    fixture: &CorpusFixture,
    fault: &ConformanceFault,
    reopen: R,
) where
    P: PersistencePort<Error = PersistenceError>,
    R: FnOnce() -> RFut,
    RFut: Future<Output = P>,
{
    // The caller populated sequences 1 and 2 and persisted ACK 1 before
    // installing this fault, so the selected checkpoint targets ACK 2.
    let consumer = uuid(760);
    let failure = adapter
        .acknowledge(fixture.context_a, consumer, 2, RECORDED_AT)
        .await
        .expect_err("the selected consumer ACK fault must fire");
    assert_injected(failure, fault);
    drop(adapter);

    let reopened = reopen().await;
    let expected = if fault.point() == ConformanceFaultPoint::AfterConsumerAckCommit {
        2
    } else {
        1
    };
    assert_eq!(
        reopened
            .consumer_ack(fixture.context_a, consumer)
            .await
            .unwrap()
            .map(|ack| ack.last_sequence),
        Some(expected),
        "seed={} trace={}",
        fault.seed(),
        fault.point()
    );
    assert_eq!(
        reopened
            .acknowledge(fixture.context_a, consumer, 2, RECORDED_AT)
            .await
            .unwrap(),
        ConsumerAck {
            consumer_id: consumer,
            last_sequence: 2,
            acknowledged_at: RECORDED_AT.to_owned(),
        }
    );
    assert!(matches!(
        reopened
            .acknowledge(fixture.context_a, consumer, 1, RECORDED_AT)
            .await,
        Err(PersistenceError::AckRegression)
    ));
}

pub async fn run_concurrent_scope_conformance<P>(adapter: P, fixture: &CorpusFixture)
where
    P: PersistencePort<Error = PersistenceError> + Clone,
{
    async fn write_fifo<P: PersistencePort<Error = PersistenceError>>(
        adapter: &P,
        context: AuthenticatedContext,
        seed: &ScopeSeed,
        base: u64,
    ) -> Vec<rutbusiness_contracts::AckV2> {
        let mut accepted = Vec::new();
        for ordinal in 0..6_u64 {
            let candidate = command(
                seed,
                ordinal,
                base + ordinal,
                &format!("cola-{base}-ordinal-{ordinal}"),
            );
            accepted.push(
                adapter
                    .apply(context, &candidate, metadata(base + ordinal))
                    .await
                    .unwrap(),
            );
            tokio::task::yield_now().await;
        }
        accepted
    }

    async fn read_while_writing<P: PersistencePort<Error = PersistenceError>>(
        adapter: &P,
        contexts: &[AuthenticatedContext],
    ) {
        for _ in 0..32 {
            for context in contexts {
                let page = adapter.changes(*context, 0, 2).await.unwrap();
                let mut previous = 0;
                for change in page.changes {
                    let sequence = change.sequence.parse::<u64>().unwrap();
                    assert!(sequence > previous, "reader page regressed");
                    assert_eq!(change.event.binding.space_id, context.space_id.to_string());
                    assert_eq!(
                        change.event.binding.agent_assignment_id,
                        context.agent_assignment_id.to_string()
                    );
                    previous = sequence;
                }
            }
            tokio::task::yield_now().await;
        }
    }

    let writer_a = adapter.clone();
    let writer_agent_b = adapter.clone();
    let writer_space_b = adapter.clone();
    let reader = adapter.clone();
    let contexts = [
        fixture.context_a,
        fixture.context_agent_b,
        fixture.context_space_b,
    ];
    let (queue_a, queue_agent_b, queue_space_b, ()) = tokio::join!(
        write_fifo(&writer_a, fixture.context_a, &fixture.seed_a, 1000),
        write_fifo(
            &writer_agent_b,
            fixture.context_agent_b,
            &fixture.seed_agent_b,
            1100
        ),
        write_fifo(
            &writer_space_b,
            fixture.context_space_b,
            &fixture.seed_space_b,
            1200
        ),
        read_while_writing(&reader, &contexts),
    );

    for queue in [&queue_a, &queue_agent_b, &queue_space_b] {
        let sequences = queue
            .iter()
            .map(|ack| ack.accepted_event.sequence.parse::<u64>().unwrap())
            .collect::<Vec<_>>();
        assert!(
            sequences.windows(2).all(|pair| pair[0] < pair[1]),
            "each logical queue must remain FIFO"
        );
    }

    let page_a = collect_pages(&adapter, fixture.context_a, 2).await;
    let page_agent_b = collect_pages(&adapter, fixture.context_agent_b, 2).await;
    let page_space_b = collect_pages(&adapter, fixture.context_space_b, 2).await;
    assert_eq!(page_a.len(), 6);
    assert_eq!(page_agent_b.len(), 6);
    assert_eq!(page_space_b.len(), 6);
    assert!(page_a.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(page_agent_b.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(page_space_b, (1..=6).collect::<Vec<_>>());

    let same = command(&fixture.seed_a, 6, 1300, "retry simultáneo");
    let (left, right) = tokio::join!(
        adapter.apply(fixture.context_a, &same, metadata(1300)),
        adapter.apply(fixture.context_a, &same, metadata(1301)),
    );
    assert_eq!(left.unwrap(), right.unwrap());

    let consumer = uuid(770);
    let newest = *page_a.last().unwrap();
    let oldest = page_a[0];
    adapter
        .acknowledge(fixture.context_a, consumer, oldest, RECORDED_AT)
        .await
        .unwrap();
    let (advance, stale) = tokio::join!(
        adapter.acknowledge(fixture.context_a, consumer, newest, RECORDED_AT),
        adapter.acknowledge(fixture.context_a, consumer, oldest, RECORDED_AT),
    );
    assert!(advance.is_ok());
    assert!(stale.is_ok() || matches!(stale, Err(PersistenceError::AckRegression)));
    assert_eq!(
        adapter
            .consumer_ack(fixture.context_a, consumer)
            .await
            .unwrap()
            .unwrap()
            .last_sequence,
        newest
    );
}

async fn collect_pages<P: PersistencePort<Error = PersistenceError>>(
    adapter: &P,
    context: AuthenticatedContext,
    limit: u32,
) -> Vec<u64> {
    let mut cursor = 0;
    let mut collected = Vec::new();
    loop {
        let page = adapter.changes(context, cursor, limit).await.unwrap();
        for change in page.changes {
            let sequence = change.sequence.parse::<u64>().unwrap();
            assert!(sequence > cursor, "pagination cursor regressed");
            cursor = sequence;
            collected.push(sequence);
        }
        if !page.has_more {
            assert!(page.next_cursor.0.is_none());
            break;
        }
        assert_eq!(
            page.next_cursor
                .0
                .as_deref()
                .and_then(|value| value.parse::<u64>().ok()),
            Some(cursor)
        );
    }
    collected
}

fn assert_injected(error: PersistenceError, fault: &ConformanceFault) {
    assert!(
        matches!(
            error,
            PersistenceError::InjectedFault { seed, trace }
                if seed == fault.seed() && trace == fault.point()
        ),
        "seed={} trace={}: unexpected result {error}",
        fault.seed(),
        fault.point()
    );
    eprintln!("conformance seed={} trace={}", fault.seed(), fault.point());
}

pub async fn run_conformance<P, R, RFut>(adapter: P, fixture: &CorpusFixture, reopen: R)
where
    P: PersistencePort<Error = PersistenceError>,
    R: FnOnce() -> RFut,
    RFut: Future<Output = P>,
{
    let first_command = command(&fixture.seed_a, 0, 1, "Venta inicial");
    let first = adapter
        .apply(fixture.context_a, &first_command, metadata(1))
        .await
        .unwrap();
    assert_eq!(first.accepted_event.sequence, "1");
    assert_eq!(first.binding, first_command.binding);

    let replay = adapter
        .apply(fixture.context_a, &first_command, metadata(91))
        .await
        .unwrap();
    assert_eq!(
        replay, first,
        "replay must return the original durable result"
    );

    let mut changed = first_command.clone();
    changed.binding.operation.description = "Carga cambiada".to_owned();
    changed.command_digest = format!("sha256:{}", "0".repeat(64));
    changed.command_digest = changed.computed_digest().unwrap();
    assert!(matches!(
        adapter
            .apply(fixture.context_a, &changed, metadata(92))
            .await,
        Err(PersistenceError::IdempotencyConflict)
    ));
    assert!(matches!(
        adapter
            .apply(fixture.context_agent_b, &first_command, metadata(93))
            .await,
        Err(PersistenceError::IsolationViolation)
    ));

    let agent_b_command = command(&fixture.seed_agent_b, 0, 2, "Venta agente B");
    let agent_b = adapter
        .apply(fixture.context_agent_b, &agent_b_command, metadata(2))
        .await
        .unwrap();
    assert_eq!(agent_b.accepted_event.sequence, "2");
    let space_b_command = command(&fixture.seed_space_b, 0, 3, "Venta espacio B");
    let space_b = adapter
        .apply(fixture.context_space_b, &space_b_command, metadata(3))
        .await
        .unwrap();
    assert_eq!(space_b.accepted_event.sequence, "1");

    let a_page = adapter.changes(fixture.context_a, 0, 100).await.unwrap();
    assert_eq!(a_page.changes.len(), 1);
    assert_eq!(a_page.changes[0].event.command_id, first_command.command_id);
    let agent_b_page = adapter
        .changes(fixture.context_agent_b, 0, 100)
        .await
        .unwrap();
    assert_eq!(agent_b_page.changes.len(), 1);
    assert_eq!(
        agent_b_page.changes[0].event.command_id,
        agent_b_command.command_id
    );
    let space_b_page = adapter
        .changes(fixture.context_space_b, 0, 100)
        .await
        .unwrap();
    assert_eq!(space_b_page.changes.len(), 1);
    assert_eq!(
        space_b_page.changes[0].event.command_id,
        space_b_command.command_id
    );
    assert!(
        adapter
            .receipt(
                fixture.context_agent_b,
                Uuid::parse_str(&first_command.command_id).unwrap()
            )
            .await
            .unwrap()
            .is_none()
    );

    let export = ExportManifestV2 {
        protocol_version: EXPORT_MANIFEST_V2.to_owned(),
        canonicalization: CANONICALIZATION_V2.to_owned(),
        export_id: uuid(800).to_string(),
        account_id: fixture.seed_a.account_id.to_string(),
        space_id: fixture.seed_a.space_id.to_string(),
        created_at: RECORDED_AT.to_owned(),
        contract_version: COMMAND_V2.to_owned(),
        schema_version: PERSISTENCE_SCHEMA_V1.to_owned(),
        sequence_start: "0".to_owned(),
        sequence_end: "0".to_owned(),
        next_sequence: "1".to_owned(),
        total_records: "0".to_owned(),
        files: vec![],
        root_digest: format!("sha256:{}", "a".repeat(64)),
    };
    assert_eq!(
        adapter
            .store_export_manifest(fixture.context_a, &export)
            .await
            .unwrap(),
        export
    );
    assert!(
        adapter
            .export_manifest(fixture.context_agent_b, uuid(800))
            .await
            .unwrap()
            .is_none()
    );
    let mut changed_export = export.clone();
    changed_export.root_digest = format!("sha256:{}", "b".repeat(64));
    assert!(matches!(
        adapter
            .store_export_manifest(fixture.context_a, &changed_export)
            .await,
        Err(PersistenceError::IdempotencyConflict)
    ));

    let consumer = uuid(700);
    let accepted = adapter
        .acknowledge(fixture.context_a, consumer, 1, RECORDED_AT)
        .await
        .unwrap();
    assert_eq!(accepted.last_sequence, 1);
    drop(adapter);

    let reopened = reopen().await;
    assert_eq!(
        reopened
            .consumer_ack(fixture.context_a, consumer)
            .await
            .unwrap(),
        Some(accepted)
    );
    assert_eq!(
        reopened
            .apply(fixture.context_a, &first_command, metadata(94))
            .await
            .unwrap(),
        first
    );
    assert!(
        reopened
            .receipt(
                fixture.context_a,
                Uuid::parse_str(&first_command.command_id).unwrap()
            )
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        reopened
            .export_manifest(fixture.context_a, uuid(800))
            .await
            .unwrap(),
        Some(export)
    );

    let second_command = command(&fixture.seed_a, 1, 4, "Segunda venta");
    let second = reopened
        .apply(fixture.context_a, &second_command, metadata(4))
        .await
        .unwrap();
    assert_eq!(second.accepted_event.sequence, "3");
    let first_page = reopened.changes(fixture.context_a, 0, 1).await.unwrap();
    assert_eq!(first_page.changes.len(), 1);
    assert!(first_page.has_more);
    assert_eq!(first_page.next_cursor.0.as_deref(), Some("1"));
    let second_page = reopened.changes(fixture.context_a, 1, 1).await.unwrap();
    assert_eq!(second_page.changes.len(), 1);
    assert_eq!(second_page.changes[0].sequence, "3");
    assert!(!second_page.has_more);
    reopened
        .acknowledge(fixture.context_a, consumer, 3, RECORDED_AT)
        .await
        .unwrap();
    assert!(matches!(
        reopened
            .acknowledge(fixture.context_a, consumer, 1, RECORDED_AT)
            .await,
        Err(PersistenceError::AckRegression)
    ));
}
