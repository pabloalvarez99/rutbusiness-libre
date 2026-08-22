use rutbusiness_contracts::{
    AuthorizationBindingV2, BudgetSnapshotV2, CANONICALIZATION_V2, COMMAND_V2, CapabilityV2,
    CommandV2, ConfirmationV2, EXPORT_MANIFEST_V2, ExportManifestV2, FinancialOperationV2,
    IntentKindV2, MaterialBindingV2, Nullable, PERSISTENCE_SCHEMA_V1, PaymentMethodV2,
};
use rutbusiness_storage::{
    AuthenticatedContext, DecisionMetadata, PersistenceError, PersistencePort, ScopeSeed,
};
use std::future::Future;
use uuid::Uuid;

pub const RECORDED_AT: &str = "2026-08-22T20:00:00.000Z";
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
            max_commands: 10,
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
