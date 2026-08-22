//! Deterministic domain kernel for RutBusiness.
//! Models propose actions; only this kernel can validate and record economic facts.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Clp(i64);

impl Clp {
    pub fn positive(value: i64) -> Result<Self, DomainError> {
        if value <= 0 {
            return Err(DomainError::InvalidAmount);
        }
        Ok(Self(value))
    }
    pub const fn value(self) -> i64 {
        self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SpaceId(pub Uuid);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AgentAssignmentId(pub Uuid);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentKind {
    Sale,
    Credit,
    Payment,
    Expense,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Green,
    Amber,
    Red,
}

impl IntentKind {
    pub const fn risk(self) -> Risk {
        match self {
            Self::Sale | Self::Credit | Self::Payment | Self::Expense => Risk::Amber,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Proposal {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub kind: IntentKind,
    pub description: String,
    pub amount: Clp,
    pub person: Option<String>,
    pub risk: Risk,
}

impl Proposal {
    pub fn new(
        space_id: SpaceId,
        agent_assignment_id: AgentAssignmentId,
        kind: IntentKind,
        description: impl Into<String>,
        amount: Clp,
        person: Option<String>,
    ) -> Result<Self, DomainError> {
        let description = description.into().trim().to_owned();
        if description.is_empty() {
            return Err(DomainError::MissingDescription);
        }
        if matches!(kind, IntentKind::Credit | IntentKind::Payment)
            && person
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
        {
            return Err(DomainError::MissingPerson);
        }
        Ok(Self {
            id: Uuid::now_v7(),
            space_id,
            agent_assignment_id,
            kind,
            description,
            amount,
            person,
            risk: kind.risk(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfirmedCommand {
    pub idempotency_key: Uuid,
    pub proposal: Proposal,
    pub confirmed_by: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerEvent {
    pub id: Uuid,
    pub sequence: u64,
    pub space_id: SpaceId,
    pub kind: IntentKind,
    pub amount: Clp,
    pub description: String,
    pub person: Option<String>,
    pub command_key: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    pub id: Uuid,
    pub command_key: Uuid,
    pub space_id: SpaceId,
    pub ledger_event_id: Uuid,
    pub duplicate: bool,
}

#[derive(Debug, Default)]
pub struct Engine {
    grants: HashSet<(SpaceId, AgentAssignmentId)>,
    ledger: HashMap<SpaceId, Vec<LedgerEvent>>,
    receipts: HashMap<Uuid, Receipt>,
}

impl Engine {
    pub fn grant(&mut self, space: SpaceId, agent: AgentAssignmentId) {
        self.grants.insert((space, agent));
    }

    pub fn execute(&mut self, command: ConfirmedCommand) -> Result<Receipt, DomainError> {
        if let Some(receipt) = self.receipts.get(&command.idempotency_key) {
            let mut duplicate = receipt.clone();
            duplicate.duplicate = true;
            return Ok(duplicate);
        }
        let proposal = command.proposal;
        if !self
            .grants
            .contains(&(proposal.space_id, proposal.agent_assignment_id))
        {
            return Err(DomainError::AgentNotGranted);
        }
        let events = self.ledger.entry(proposal.space_id).or_default();
        let event = LedgerEvent {
            id: Uuid::now_v7(),
            sequence: events.len() as u64 + 1,
            space_id: proposal.space_id,
            kind: proposal.kind,
            amount: proposal.amount,
            description: proposal.description,
            person: proposal.person,
            command_key: command.idempotency_key,
        };
        let receipt = Receipt {
            id: Uuid::now_v7(),
            command_key: command.idempotency_key,
            space_id: proposal.space_id,
            ledger_event_id: event.id,
            duplicate: false,
        };
        events.push(event);
        self.receipts
            .insert(command.idempotency_key, receipt.clone());
        Ok(receipt)
    }

    pub fn ledger_for(&self, space: SpaceId) -> &[LedgerEvent] {
        self.ledger.get(&space).map_or(&[], Vec::as_slice)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    #[error("el monto debe ser mayor que cero")]
    InvalidAmount,
    #[error("falta describir qué pasó")]
    MissingDescription,
    #[error("fiados y abonos requieren una persona")]
    MissingPerson,
    #[error("el agente no tiene permiso en este espacio")]
    AgentNotGranted,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> (SpaceId, AgentAssignmentId) {
        (SpaceId(Uuid::now_v7()), AgentAssignmentId(Uuid::now_v7()))
    }
    fn sale(space: SpaceId, agent: AgentAssignmentId) -> Proposal {
        Proposal::new(
            space,
            agent,
            IntentKind::Sale,
            "Tres kilos de tomate",
            Clp::positive(6_000).unwrap(),
            None,
        )
        .unwrap()
    }

    #[test]
    fn clp_rejects_zero_and_negative_values() {
        assert_eq!(Clp::positive(0), Err(DomainError::InvalidAmount));
        assert_eq!(Clp::positive(-1), Err(DomainError::InvalidAmount));
    }

    #[test]
    fn credit_requires_a_person() {
        let (space, agent) = ids();
        assert_eq!(
            Proposal::new(
                space,
                agent,
                IntentKind::Credit,
                "Pan fiado",
                Clp::positive(2_000).unwrap(),
                None
            ),
            Err(DomainError::MissingPerson)
        );
    }

    #[test]
    fn retry_is_idempotent_and_does_not_duplicate_money() {
        let (space, agent) = ids();
        let mut engine = Engine::default();
        engine.grant(space, agent);
        let command = ConfirmedCommand {
            idempotency_key: Uuid::now_v7(),
            proposal: sale(space, agent),
            confirmed_by: Uuid::now_v7(),
        };
        let first = engine.execute(command.clone()).unwrap();
        let retry = engine.execute(command).unwrap();
        assert!(!first.duplicate);
        assert!(retry.duplicate);
        assert_eq!(first.ledger_event_id, retry.ledger_event_id);
        assert_eq!(engine.ledger_for(space).len(), 1);
    }

    #[test]
    fn agent_grant_never_crosses_space_boundary() {
        let (space_a, agent) = ids();
        let space_b = SpaceId(Uuid::now_v7());
        let mut engine = Engine::default();
        engine.grant(space_a, agent);
        let command = ConfirmedCommand {
            idempotency_key: Uuid::now_v7(),
            proposal: sale(space_b, agent),
            confirmed_by: Uuid::now_v7(),
        };
        assert_eq!(engine.execute(command), Err(DomainError::AgentNotGranted));
        assert!(engine.ledger_for(space_a).is_empty());
        assert!(engine.ledger_for(space_b).is_empty());
    }

    #[test]
    fn ledgers_are_isolated_and_sequenced_per_space() {
        let (space_a, agent_a) = ids();
        let (space_b, agent_b) = ids();
        let mut engine = Engine::default();
        engine.grant(space_a, agent_a);
        engine.grant(space_b, agent_b);
        for (space, agent) in [(space_a, agent_a), (space_b, agent_b), (space_a, agent_a)] {
            engine
                .execute(ConfirmedCommand {
                    idempotency_key: Uuid::now_v7(),
                    proposal: sale(space, agent),
                    confirmed_by: Uuid::now_v7(),
                })
                .unwrap();
        }
        assert_eq!(
            engine
                .ledger_for(space_a)
                .iter()
                .map(|event| event.sequence)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(
            engine
                .ledger_for(space_b)
                .iter()
                .map(|event| event.sequence)
                .collect::<Vec<_>>(),
            vec![1]
        );
    }
}
