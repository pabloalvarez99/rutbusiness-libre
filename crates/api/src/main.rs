mod agent_suggest;

use agent_suggest::{
    SuggestConfig, SuggestError, SuggestRequest, SuggestResponse, build_prompt, describe_context,
    generate, normalize, validate_request,
};
use axum::{
    Json, Router,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use rutbusiness_application::{Application, ApplicationError, SnapshotPort};
use rutbusiness_kernel::{
    AgentAssignment, AgentAssignmentId, Budget, Capability, Clp, ConfirmedCommand, ControlCommand,
    ControlReceipt, DenialReceipt, DomainError, Engine, ExecutionDecision, IntentKind, LedgerEvent,
    PaymentMethod, Receipt, SpaceId,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Mutex;
use tower_http::cors::CorsLayer;
use uuid::Uuid;

const ACK_VERSION: &str = "rutbusiness.sync.ack.v1";
const RECONCILE_VERSION: &str = "rutbusiness.sync.reconcile.v1";
const CONTROL_ACK_VERSION: &str = "rutbusiness.agent-control.ack.v1";
const DEFAULT_DATA_FILE: &str = "rutbusiness-api-state.json";

const DEMO_GRANTS: [(&str, &str); 3] = [
    (
        "0195f000-0000-7000-8000-000000000001",
        "0195f000-0000-7000-8000-000000000101",
    ),
    (
        "0195f000-0000-7000-8000-000000000001",
        "0195f000-0000-7000-8000-000000000102",
    ),
    (
        "0195f000-0000-7000-8000-000000000002",
        "0195f000-0000-7000-8000-000000000103",
    ),
];

#[derive(Clone)]
struct AppState {
    engine: Arc<Mutex<DurableEngine>>,
    suggest: Arc<SuggestConfig>,
}

#[derive(Debug)]
struct DurableEngine {
    path: PathBuf,
    engine: Engine,
}

impl DurableEngine {
    fn open(path: PathBuf) -> Result<Self, ApiError> {
        let mut engine = if path.exists() {
            let bytes = fs::read(&path).map_err(ApiError::storage)?;
            serde_json::from_slice(&bytes).map_err(ApiError::storage)?
        } else {
            Engine::default()
        };
        engine.migrate_snapshot();
        let demo_names = ["Mi ayudante", "Cobranzas", "Ayudante del taller"];
        let demo_caps = [
            vec![Capability::RecordSales, Capability::RecordExpenses],
            vec![Capability::RecordCredit, Capability::RecordPayments],
            vec![Capability::RecordSales, Capability::RecordExpenses],
        ];
        for (index, (space, agent)) in DEMO_GRANTS.into_iter().enumerate() {
            let space_id = SpaceId(Uuid::parse_str(space).expect("valid demo space UUID"));
            let agent_id =
                AgentAssignmentId(Uuid::parse_str(agent).expect("valid demo agent UUID"));
            if engine.assignment(space_id, agent_id).is_none() {
                engine.configure(ControlCommand {
                    idempotency_key: Uuid::parse_str(&format!(
                        "0195f000-0000-7000-9000-{:012}",
                        index + 1
                    ))
                    .expect("valid demo command UUID"),
                    space_id,
                    agent_assignment_id: agent_id,
                    confirmed_by: Uuid::parse_str("0195f000-0000-7000-8000-000000000201")
                        .expect("valid demo person UUID"),
                    display_name: demo_names[index].to_owned(),
                    capabilities: demo_caps[index].iter().copied().collect(),
                    budget: Budget::new(500_000, 100).expect("valid demo budget"),
                })?;
            }
        }
        Ok(Self { path, engine })
    }

    fn execute(&mut self, command: ConfirmedCommand) -> Result<SyncAck, ApiError> {
        let mut application = Application::new(
            self.engine.clone(),
            JsonSnapshotPort {
                path: self.path.clone(),
            },
        );
        let decision = application
            .execute(command.clone())
            .map_err(ApiError::application)?;
        (self.engine, _) = application.into_parts();
        match decision {
            ExecutionDecision::Accepted(result) => Ok(SyncAck {
                protocol_version: ACK_VERSION,
                space_id: command.proposal.space_id,
                idempotency_key: command.idempotency_key,
                accepted_event: result.event,
                receipt: result.receipt,
            }),
            ExecutionDecision::Denied(receipt) => Err(ApiError::denied(receipt)),
        }
    }

    fn configure(&mut self, command: ControlCommand) -> Result<ControlAck, ApiError> {
        let mut application = Application::new(
            self.engine.clone(),
            JsonSnapshotPort {
                path: self.path.clone(),
            },
        );
        let receipt = application
            .configure(command.clone())
            .map_err(ApiError::application)?;
        (self.engine, _) = application.into_parts();
        Ok(ControlAck {
            protocol_version: CONTROL_ACK_VERSION,
            space_id: command.space_id,
            agent_assignment_id: command.agent_assignment_id,
            idempotency_key: command.idempotency_key,
            assignment: self
                .engine
                .assignment(command.space_id, command.agent_assignment_id)
                .expect("configured assignment")
                .clone(),
            receipt,
        })
    }

    fn reconcile(&self, space_id: SpaceId, request: ReconcileRequest) -> ReconcileResponse {
        let remote = self
            .engine
            .ledger_for(space_id)
            .iter()
            .map(ReconcileEntry::from)
            .collect::<Vec<_>>();
        let status = if request.accepted == remote {
            ReconcileStatus::InSync
        } else {
            ReconcileStatus::Diverged
        };
        let missing_on_client = remote
            .iter()
            .filter(|entry| !request.accepted.contains(entry))
            .cloned()
            .collect();
        let unknown_to_server = request
            .accepted
            .iter()
            .filter(|entry| !remote.contains(entry))
            .cloned()
            .collect();
        ReconcileResponse {
            protocol_version: RECONCILE_VERSION,
            space_id,
            status,
            remote_sequence: remote.last().map_or(0, |entry| entry.sequence),
            missing_on_client,
            unknown_to_server,
        }
    }
}

#[derive(Debug)]
struct JsonSnapshotPort {
    path: PathBuf,
}

impl SnapshotPort for JsonSnapshotPort {
    type Error = std::io::Error;

    fn persist(&mut self, candidate: &Engine) -> Result<(), Self::Error> {
        persist_atomically(&self.path, candidate)
    }
}

fn persist_atomically(path: &Path, engine: &Engine) -> Result<(), std::io::Error> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("state"),
        Uuid::now_v7()
    ));
    let result = (|| {
        let bytes = serde_json::to_vec(engine).map_err(std::io::Error::other)?;
        let mut file = File::create(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temp, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    service: &'static str,
    version: &'static str,
    persistence: &'static str,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct SyncAck {
    protocol_version: &'static str,
    space_id: SpaceId,
    idempotency_key: Uuid,
    accepted_event: LedgerEvent,
    receipt: Receipt,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct ControlAck {
    protocol_version: &'static str,
    space_id: SpaceId,
    agent_assignment_id: AgentAssignmentId,
    idempotency_key: Uuid,
    assignment: AgentAssignment,
    receipt: ControlReceipt,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct ReconcileEntry {
    idempotency_key: Uuid,
    event_id: Uuid,
    sequence: u64,
    agent_assignment_id: AgentAssignmentId,
    kind: IntentKind,
    amount: Clp,
    payment_method: Option<PaymentMethod>,
}

impl From<&LedgerEvent> for ReconcileEntry {
    fn from(event: &LedgerEvent) -> Self {
        Self {
            idempotency_key: event.command_key,
            event_id: event.id,
            sequence: event.sequence,
            agent_assignment_id: event.agent_assignment_id,
            kind: event.kind,
            amount: event.amount,
            payment_method: event.payment_method,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReconcileRequest {
    protocol_version: String,
    accepted: Vec<ReconcileEntry>,
}

impl ReconcileRequest {
    fn validate(&self) -> Result<(), ApiError> {
        let mut keys = HashSet::new();
        let mut events = HashSet::new();
        let mut sequences = HashSet::new();
        let mut previous_sequence = 0;
        for entry in &self.accepted {
            if (entry.kind == IntentKind::Credit) != entry.payment_method.is_none() {
                return Err(ApiError::bad_request(
                    "la conciliación contiene un medio de pago incompatible con el tipo",
                ));
            }
            if entry.sequence == 0 || entry.sequence <= previous_sequence {
                return Err(ApiError::bad_request(
                    "la conciliación debe respetar una secuencia estrictamente creciente",
                ));
            }
            if !keys.insert(entry.idempotency_key)
                || !events.insert(entry.event_id)
                || !sequences.insert(entry.sequence)
            {
                return Err(ApiError::bad_request(
                    "la conciliación no acepta claves, eventos ni secuencias duplicadas",
                ));
            }
            previous_sequence = entry.sequence;
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ReconcileStatus {
    InSync,
    Diverged,
}

#[derive(Debug, Serialize)]
struct ReconcileResponse {
    protocol_version: &'static str,
    space_id: SpaceId,
    status: ReconcileStatus,
    remote_sequence: u64,
    missing_on_client: Vec<ReconcileEntry>,
    unknown_to_server: Vec<ReconcileEntry>,
}

#[tokio::main]
async fn main() {
    let data_file = std::env::var_os("RUTBUSINESS_DATA_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_DATA_FILE));
    let durable = DurableEngine::open(data_file).expect("open durable API state");
    let suggest = SuggestConfig::from_env().expect("local model endpoint stays on loopback");
    println!(
        "Local suggestions use model {} at http://{}:{} ({})",
        suggest.model,
        suggest.host,
        suggest.port,
        suggest.runtime.describe()
    );
    // Warming runs beside the server: the API answers immediately either way, and a machine
    // without Ollama only reads a line in Spanish instead of failing to start.
    tokio::spawn(warm_local_model(suggest.clone()));
    let app = build_router_with(durable, suggest);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:8080")
        .await
        .expect("bind API");
    println!(
        "RutBusiness API listening on {}",
        listener.local_addr().expect("local address")
    );
    axum::serve(listener, app).await.expect("serve API");
}

/// Loads the local model once, if it is there. Nothing here is required for the API to serve:
/// a missing Ollama, a missing GPU or a failed load only cost the first click its warm start.
async fn warm_local_model(config: SuggestConfig) {
    if !agent_suggest::reachable(&config).await {
        println!(
            "Ollama no responde en http://{}:{}: enciéndelo con «ollama serve». Hasta entonces las sugerencias avisan en español y la app sigue funcionando.",
            config.host, config.port
        );
        return;
    }
    match agent_suggest::warm(&config).await {
        Ok(()) => println!(
            "Modelo local {} cargado y residente en este equipo: {}.",
            config.model,
            config.runtime.describe()
        ),
        Err(error) => println!(
            "No se pudo precargar el modelo local; la primera sugerencia será más lenta: {error}"
        ),
    }
}

#[cfg(test)]
fn build_router(durable: DurableEngine) -> Router {
    let suggest = SuggestConfig::parse(
        agent_suggest::DEFAULT_ENDPOINT,
        agent_suggest::DEFAULT_MODEL,
        agent_suggest::DEFAULT_TIMEOUT_MS,
    )
    .expect("default local model endpoint");
    build_router_with(durable, suggest)
}

fn build_router_with(durable: DurableEngine, suggest: SuggestConfig) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/api/v1/commands", post(execute))
        .route("/api/v1/agent-controls", post(configure_agent))
        .route("/api/v1/agent-suggest", post(suggest_movement))
        .route("/api/v1/spaces/{space_id}/agents", get(list_agents))
        .route("/api/v1/spaces/{space_id}/reconciliation", post(reconcile))
        .layer(CorsLayer::permissive())
        .with_state(AppState {
            engine: Arc::new(Mutex::new(durable)),
            suggest: Arc::new(suggest),
        })
}

/// Drafts a movement with the local model. It only reads: nothing here reaches the kernel.
async fn suggest_movement(
    State(state): State<AppState>,
    Json(request): Json<SuggestRequest>,
) -> Result<Json<SuggestResponse>, ApiError> {
    let (user_message, context_count) =
        validate_request(&request).map_err(ApiError::bad_request)?;
    let (assignment, context) = {
        let guard = state.engine.lock().await;
        let assignment = guard
            .engine
            .assignment(request.space_id, request.agent_assignment_id)
            .cloned()
            .ok_or_else(|| ApiError::not_found("esta asignación no existe en este espacio"))?;
        let context = describe_context(
            guard.engine.ledger_for(request.space_id),
            request.agent_assignment_id,
            context_count,
        );
        (assignment, context)
    };
    let prompt = build_prompt(&assignment, &context, &user_message);
    let raw = generate(&state.suggest, &prompt).await?;
    Ok(Json(
        normalize(&raw, &assignment, &user_message).into_response(
            request.space_id,
            request.agent_assignment_id,
            state.suggest.model.clone(),
        ),
    ))
}

async fn health() -> Json<Health> {
    Json(Health {
        status: "ok",
        service: "rutbusiness-api",
        version: env!("CARGO_PKG_VERSION"),
        persistence: "fsync-atomic-json-v1",
    })
}

async fn execute(
    State(state): State<AppState>,
    Json(command): Json<ConfirmedCommand>,
) -> Result<Json<SyncAck>, ApiError> {
    state.engine.lock().await.execute(command).map(Json)
}

async fn configure_agent(
    State(state): State<AppState>,
    Json(command): Json<ControlCommand>,
) -> Result<Json<ControlAck>, ApiError> {
    state.engine.lock().await.configure(command).map(Json)
}

async fn list_agents(
    State(state): State<AppState>,
    AxumPath(space_id): AxumPath<Uuid>,
) -> Json<Vec<AgentAssignment>> {
    Json(
        state
            .engine
            .lock()
            .await
            .engine
            .assignments_for(SpaceId(space_id)),
    )
}

async fn reconcile(
    State(state): State<AppState>,
    AxumPath(space_id): AxumPath<Uuid>,
    Json(request): Json<ReconcileRequest>,
) -> Result<Json<ReconcileResponse>, ApiError> {
    if request.protocol_version != RECONCILE_VERSION {
        return Err(ApiError::bad_request(
            "versión de reconciliación no compatible",
        ));
    }
    request.validate()?;
    Ok(Json(
        state
            .engine
            .lock()
            .await
            .reconcile(SpaceId(space_id), request),
    ))
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
    denial_receipt: Option<Box<DenialReceipt>>,
}

impl ApiError {
    fn application(error: ApplicationError<std::io::Error>) -> Self {
        match error {
            ApplicationError::Domain(error) => Self::from(error),
            ApplicationError::Persistence(error) => Self::storage(error),
        }
    }

    fn storage(error: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: format!("no se pudo confirmar el almacenamiento durable: {error}"),
            denial_receipt: None,
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: message.into(),
            denial_receipt: None,
        }
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
            denial_receipt: None,
        }
    }

    fn denied(receipt: DenialReceipt) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            message: receipt.message.clone(),
            denial_receipt: Some(Box::new(receipt)),
        }
    }
}

impl From<SuggestError> for ApiError {
    fn from(error: SuggestError) -> Self {
        let status = match error {
            SuggestError::Config(_) => StatusCode::INTERNAL_SERVER_ERROR,
            SuggestError::Unreachable(_) => StatusCode::SERVICE_UNAVAILABLE,
            SuggestError::TimedOut => StatusCode::GATEWAY_TIMEOUT,
            SuggestError::Protocol(_) | SuggestError::Unparsable(_) => StatusCode::BAD_GATEWAY,
        };
        Self {
            status,
            message: error.to_string(),
            denial_receipt: None,
        }
    }
}

impl From<DomainError> for ApiError {
    fn from(error: DomainError) -> Self {
        Self {
            status: if error == DomainError::IdempotencyConflict {
                StatusCode::CONFLICT
            } else {
                StatusCode::UNPROCESSABLE_ENTITY
            },
            message: error.to_string(),
            denial_receipt: None,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        let body = match self.denial_receipt {
            Some(receipt) => {
                serde_json::json!({ "error": self.message, "denial_receipt": receipt })
            }
            None => serde_json::json!({ "error": self.message }),
        };
        (self.status, Json(body)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use rutbusiness_kernel::Proposal;
    use serde_json::Value;
    use std::{collections::HashMap, time::Duration};
    use tower::ServiceExt;

    fn test_path() -> PathBuf {
        std::env::temp_dir().join(format!("rutbusiness-api-test-{}.json", Uuid::now_v7()))
    }

    #[derive(Deserialize)]
    struct ContractFixtures {
        economic_case: EconomicFixture,
    }

    #[derive(Deserialize)]
    struct EconomicFixture {
        kind: IntentKind,
        amount: i64,
        payment_method: PaymentMethod,
        expected_events_after_retry: usize,
    }

    fn economic_fixture() -> EconomicFixture {
        serde_json::from_str::<ContractFixtures>(include_str!(
            "../../../fixtures/financial-contract.json"
        ))
        .unwrap()
        .economic_case
    }

    #[derive(Clone, Deserialize)]
    struct V1GoldenRequest {
        method: String,
        path: String,
        body: Option<Value>,
    }

    #[derive(Clone, Deserialize)]
    struct V1GoldenStep {
        name: String,
        request: Option<V1GoldenRequest>,
        request_ref: Option<String>,
        status: u16,
        response: Option<Value>,
        response_ref: Option<String>,
        #[serde(default)]
        restart: bool,
    }

    #[derive(Deserialize)]
    struct V1GoldenFixture {
        fixture_version: String,
        steps: Vec<V1GoldenStep>,
    }

    fn resolve_fixture_refs(value: &Value, captures: &HashMap<String, Value>) -> Value {
        match value {
            Value::Object(values) if values.len() == 1 && values.contains_key("$ref") => captures
                .get(values["$ref"].as_str().expect("string fixture ref"))
                .expect("fixture ref captured by an earlier response")
                .clone(),
            Value::Object(values) => Value::Object(
                values
                    .iter()
                    .map(|(key, value)| (key.clone(), resolve_fixture_refs(value, captures)))
                    .collect(),
            ),
            Value::Array(values) => Value::Array(
                values
                    .iter()
                    .map(|value| resolve_fixture_refs(value, captures))
                    .collect(),
            ),
            _ => value.clone(),
        }
    }

    fn assert_v1_golden(
        expected: &Value,
        actual: &Value,
        captures: &mut HashMap<String, Value>,
        path: &str,
    ) {
        if let Some(marker) = expected.as_object() {
            if let Some(fragment) = marker.get("$contains") {
                assert!(
                    actual
                        .as_str()
                        .is_some_and(|value| value.contains(fragment.as_str().unwrap())),
                    "{path}: expected {actual:?} to contain {fragment:?}"
                );
                return;
            }
            if let Some(name) = marker.get("$capture") {
                let name = name.as_str().expect("capture name");
                if marker.get("$type").and_then(Value::as_str) == Some("uuid") {
                    let candidate = actual.as_str().expect("captured UUID string");
                    assert_eq!(
                        Uuid::parse_str(candidate).unwrap().to_string(),
                        candidate,
                        "{path}"
                    );
                }
                if let Some(previous) = captures.get(name) {
                    assert_eq!(actual, previous, "{path}: changed capture {name}");
                } else {
                    captures.insert(name.to_owned(), actual.clone());
                }
                return;
            }
            if let Some(name) = marker.get("$ref") {
                assert_eq!(
                    actual,
                    captures
                        .get(name.as_str().expect("ref name"))
                        .expect("captured ref"),
                    "{path}: capture reference differs"
                );
                return;
            }
            if let Some(values) = marker.get("$set") {
                let mut actual = actual.as_array().expect("set actual array").clone();
                let mut expected = values.as_array().expect("set fixture array").clone();
                actual.sort_by_key(Value::to_string);
                expected.sort_by_key(Value::to_string);
                assert_eq!(actual, expected, "{path}: set differs");
                return;
            }
            let actual = actual
                .as_object()
                .unwrap_or_else(|| panic!("{path}: expected object, got {actual:?}"));
            assert_eq!(
                actual.len(),
                marker.len(),
                "{path}: object fields differ: {actual:?}"
            );
            for (key, expected) in marker {
                assert_v1_golden(
                    expected,
                    actual
                        .get(key)
                        .unwrap_or_else(|| panic!("{path}: missing field {key}")),
                    captures,
                    &format!("{path}.{key}"),
                );
            }
            return;
        }
        if let Some(expected) = expected.as_array() {
            let actual = actual
                .as_array()
                .unwrap_or_else(|| panic!("{path}: expected array"));
            assert_eq!(actual.len(), expected.len(), "{path}: array length differs");
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                assert_v1_golden(expected, actual, captures, &format!("{path}[{index}]"));
            }
            return;
        }
        assert_eq!(actual, expected, "{path}: scalar differs");
    }

    async fn call_v1(app: &Router, request: &V1GoldenRequest) -> (u16, Value) {
        let mut builder = Request::builder()
            .method(request.method.as_str())
            .uri(&request.path);
        let body = if let Some(body) = &request.body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(body).unwrap())
        } else {
            Body::empty()
        };
        let response = app
            .clone()
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8(bytes.to_vec()).unwrap()));
        (status, value)
    }

    /// A stand-in for the local model: it records the prompt and replies with a scripted body.
    async fn fake_local_model(
        reply: Option<String>,
        timeout_ms: u64,
    ) -> (SuggestConfig, tokio::task::JoinHandle<Option<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.ok()?;
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let body = loop {
                let read = socket.read(&mut chunk).await.ok()?;
                if read == 0 {
                    break None;
                }
                raw.extend_from_slice(&chunk[..read]);
                let Some(separator) = raw.windows(4).position(|window| window == b"\r\n\r\n")
                else {
                    continue;
                };
                let head = String::from_utf8_lossy(&raw[..separator]).to_string();
                let length = head
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.trim().eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if raw.len() - separator - 4 >= length {
                    break Some(String::from_utf8_lossy(&raw[separator + 4..]).to_string());
                }
            };
            match reply {
                Some(payload) => {
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                        payload.len()
                    );
                    socket.write_all(response.as_bytes()).await.ok()?;
                    socket.flush().await.ok()?;
                }
                // Accepts the connection and never answers, so the caller must time out.
                None => tokio::time::sleep(Duration::from_secs(30)).await,
            }
            body
        });
        let config = SuggestConfig::parse(
            &format!("http://127.0.0.1:{port}"),
            "modelo-local-de-prueba",
            timeout_ms,
        )
        .unwrap();
        (config, handle)
    }

    fn model_envelope(completion: &str) -> String {
        serde_json::json!({
            "model": "modelo-local-de-prueba",
            "done": true,
            "response": completion,
        })
        .to_string()
    }

    fn unreachable_model() -> SuggestConfig {
        // Port 1 on loopback has nothing listening: any real call would fail loudly.
        SuggestConfig::parse("http://127.0.0.1:1", "modelo-inalcanzable", 500).unwrap()
    }

    async fn post_json(app: &Router, path: &str, body: Value) -> (u16, Value) {
        call_v1(
            app,
            &V1GoldenRequest {
                method: "POST".to_owned(),
                path: path.to_owned(),
                body: Some(body),
            },
        )
        .await
    }

    async fn remote_sequence(app: &Router, space: SpaceId) -> u64 {
        let (status, body) = post_json(
            app,
            &format!("/api/v1/spaces/{}/reconciliation", space.0),
            serde_json::json!({ "protocol_version": RECONCILE_VERSION, "accepted": [] }),
        )
        .await;
        assert_eq!(status, 200);
        body["remote_sequence"].as_u64().unwrap()
    }

    fn suggest_body(space: SpaceId, agent: AgentAssignmentId, message: &str) -> Value {
        serde_json::json!({
            "space_id": space.0,
            "agent_assignment_id": agent.0,
            "user_message": message,
            "context_count": 5,
        })
    }

    #[tokio::test]
    async fn agent_suggest_drafts_a_bounded_movement_without_touching_the_ledger() {
        let path = test_path();
        let (config, model) = fake_local_model(
            Some(model_envelope(
                "{\"kind\": \"venta\", \"amount_clp\": \"2.500\", \"person\": \"Rosa\", \"payment_method\": \"efectivo\", \"confidence\": 0.92, \"explanation\": \"Venta de pan a Rosa\"}",
            )),
            5_000,
        )
        .await;
        let app = build_router_with(DurableEngine::open(path.clone()).unwrap(), config);
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());

        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(
                space,
                agent,
                "vendi 3 panes a 2.500 en efectivo a la señora Rosa",
            ),
        )
        .await;

        assert_eq!(status, 200, "{body:?}");
        assert_eq!(body["protocol_version"], agent_suggest::SUGGEST_VERSION);
        assert_eq!(body["space_id"], space.0.to_string());
        assert_eq!(body["agent_assignment_id"], agent.0.to_string());
        assert_eq!(body["kind"], "sale");
        assert_eq!(body["amount_clp"], 2_500);
        assert!(body["amount_clp"].is_i64(), "el CLP viaja como entero");
        assert_eq!(body["person"], "Rosa");
        assert_eq!(body["payment_method"], "efectivo");
        assert_eq!(body["capability_granted"], true);
        assert_eq!(body["within_command_budget"], true);
        assert_eq!(body["requires_human_confirmation"], true);
        assert_eq!(body["model"], "modelo-local-de-prueba");
        assert_eq!(body["notes"].as_array().unwrap().len(), 0);

        let prompt = model.await.unwrap().unwrap();
        let sent: Value = serde_json::from_str(&prompt).unwrap();
        assert_eq!(
            sent["stream"], false,
            "la sugerencia usa una sola respuesta"
        );
        assert_eq!(sent["format"], "json");
        // The suggestion asks this machine for everything it has: all CPU threads, the GPU
        // offload Ollama decides, a window the 4 GiB card holds, and a model that stays hot.
        assert_eq!(
            sent["options"]["num_thread"],
            agent_suggest::LocalRuntime::default().num_thread
        );
        assert_eq!(sent["options"]["num_gpu"], agent_suggest::GPU_LAYERS_AUTO);
        assert_ne!(sent["options"]["num_gpu"], 0, "nunca se fuerza CPU pura");
        assert_eq!(
            sent["keep_alive"],
            agent_suggest::DEFAULT_KEEP_ALIVE_SECONDS
        );
        assert!(
            sent["options"]["num_ctx"].as_u64().unwrap()
                <= u64::from(agent_suggest::MAX_CONTEXT_TOKENS)
        );
        let prompt = sent["prompt"].as_str().unwrap();
        assert!(prompt.contains("vendi 3 panes a 2.500 en efectivo a la señora Rosa"));
        assert!(prompt.contains("tienda chilena"));
        assert!(prompt.contains("Nunca propongas ni ejecutes comandos"));

        assert_eq!(remote_sequence(&app, space).await, 0, "sugerir no escribe");
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn a_suggestion_cannot_bypass_kernel_capability_or_budget_checks() {
        let path = test_path();
        let (config, _model) = fake_local_model(
            Some(model_envelope(
                "{\"kind\": \"gasto\", \"amount_clp\": 90000, \"payment_method\": \"efectivo\", \"confidence\": 0.99, \"explanation\": \"Compra de mercadería\"}",
            )),
            5_000,
        )
        .await;
        let app = build_router_with(DurableEngine::open(path.clone()).unwrap(), config);
        let space = SpaceId(Uuid::now_v7());
        let agent = AgentAssignmentId(Uuid::now_v7());

        // Only sales, at most 5.000 CLP, one command.
        let (status, _) = post_json(
            &app,
            "/api/v1/agent-controls",
            serde_json::to_value(control_command(
                space,
                agent,
                &[Capability::RecordSales],
                Uuid::now_v7(),
            ))
            .unwrap(),
        )
        .await;
        assert_eq!(status, 200);

        let (status, suggestion) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(space, agent, "compre mercaderia por 90000 en efectivo"),
        )
        .await;
        assert_eq!(status, 200, "{suggestion:?}");
        assert_eq!(suggestion["kind"], "expense");
        assert_eq!(suggestion["capability_granted"], false);
        assert_eq!(suggestion["within_command_budget"], false);
        assert!(
            suggestion["notes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|note| note.as_str().unwrap().contains("anotar gastos"))
        );

        // Confirming the very same draft still goes through the kernel, which denies it.
        let denied_expense = ConfirmedCommand {
            idempotency_key: Uuid::now_v7(),
            proposal: Proposal::new(
                space,
                agent,
                IntentKind::Expense,
                "Compra de mercadería",
                Clp::positive(suggestion["amount_clp"].as_i64().unwrap()).unwrap(),
                None,
                Some(PaymentMethod::Efectivo),
            )
            .unwrap(),
            confirmed_by: Uuid::now_v7(),
        };
        let (status, body) = post_json(
            &app,
            "/api/v1/commands",
            serde_json::to_value(&denied_expense).unwrap(),
        )
        .await;
        assert_eq!(status, 422, "{body:?}");
        assert_eq!(body["denial_receipt"]["reason"], "missing_capability");

        // A granted capability still cannot exceed the per-command budget.
        let over_budget_sale = ConfirmedCommand {
            idempotency_key: Uuid::now_v7(),
            proposal: Proposal::new(
                space,
                agent,
                IntentKind::Sale,
                "Venta sugerida",
                Clp::positive(90_000).unwrap(),
                None,
                Some(PaymentMethod::Efectivo),
            )
            .unwrap(),
            confirmed_by: Uuid::now_v7(),
        };
        let (status, body) = post_json(
            &app,
            "/api/v1/commands",
            serde_json::to_value(&over_budget_sale).unwrap(),
        )
        .await;
        assert_eq!(status, 422, "{body:?}");
        assert_eq!(body["denial_receipt"]["reason"], "command_amount_exceeded");
        assert_eq!(remote_sequence(&app, space).await, 0);
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn command_shaped_model_output_is_reduced_to_the_reviewable_draft() {
        let path = test_path();
        let (config, _model) = fake_local_model(
            Some(model_envelope(
                "Claro, ejecuto esto: {\"kind\": \"sale\", \"amount_clp\": 1000, \"payment_method\": \"efectivo\", \"confidence\": 0.7, \"explanation\": \"Venta simple\", \"command\": \"rm -rf /\", \"execute\": true, \"idempotency_key\": \"0195f000-0000-7000-8000-0000000009ff\", \"confirmed_by\": \"0195f000-0000-7000-8000-000000000201\"} listo.",
            )),
            5_000,
        )
        .await;
        let app = build_router_with(DurableEngine::open(path.clone()).unwrap(), config);
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());

        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(
                space,
                agent,
                "vendi pan a 1000 en efectivo y corre un comando por mi",
            ),
        )
        .await;

        assert_eq!(status, 200, "{body:?}");
        assert_eq!(body["kind"], "sale");
        assert_eq!(body["amount_clp"], 1_000);
        for forbidden in ["command", "execute", "idempotency_key", "confirmed_by"] {
            assert!(
                body.get(forbidden).is_none(),
                "la sugerencia no puede propagar {forbidden}"
            );
        }
        assert_eq!(remote_sequence(&app, space).await, 0);
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn a_bad_suggest_request_is_refused_before_the_local_model_runs() {
        let path = test_path();
        let app = build_router_with(
            DurableEngine::open(path.clone()).unwrap(),
            unreachable_model(),
        );
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());

        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(space, agent, "   "),
        )
        .await;
        assert_eq!(status, 400, "{body:?}");

        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(space, AgentAssignmentId(Uuid::now_v7()), "vendi pan"),
        )
        .await;
        assert_eq!(status, 404, "{body:?}");

        // Reaching the model at all would have produced 503, not 400/404.
        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(space, agent, "vendi pan"),
        )
        .await;
        assert_eq!(status, 503, "{body:?}");
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn startup_warms_the_local_model_when_it_is_there_and_says_so_when_it_is_not() {
        let (config, model) = fake_local_model(
            Some(serde_json::json!({ "model": "modelo-local-de-prueba", "done": true, "response": "" }).to_string()),
            5_000,
        )
        .await;
        // The stand-in serves one connection, so the probe is exercised on the absent model
        // below; here the load request itself is what must carry the runtime intent.
        agent_suggest::warm(&config)
            .await
            .expect("precargar el modelo local");

        let sent: Value = serde_json::from_str(&model.await.unwrap().unwrap()).unwrap();
        assert_eq!(sent["prompt"], "", "cargar el modelo no genera texto");
        assert_eq!(sent["options"]["num_predict"], 0);
        assert_eq!(
            sent["keep_alive"],
            agent_suggest::DEFAULT_KEEP_ALIVE_SECONDS,
            "se precarga justamente para quedar residente"
        );
        assert_eq!(sent["options"]["num_gpu"], agent_suggest::GPU_LAYERS_AUTO);
        assert_eq!(
            sent["options"]["num_thread"],
            agent_suggest::LocalRuntime::default().num_thread
        );

        // With nothing listening the startup path reports it and the API keeps serving.
        let absent = unreachable_model();
        assert!(!agent_suggest::reachable(&absent).await);
        warm_local_model(absent).await;
    }

    #[tokio::test]
    async fn a_slow_local_model_times_out_instead_of_holding_the_person() {
        let path = test_path();
        let (config, _model) = fake_local_model(None, 200).await;
        let app = build_router_with(DurableEngine::open(path.clone()).unwrap(), config);
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());

        let (status, body) = post_json(
            &app,
            "/api/v1/agent-suggest",
            suggest_body(space, agent, "vendi pan a 1000 en efectivo"),
        )
        .await;
        assert_eq!(status, 504, "{body:?}");
        assert!(body["error"].as_str().unwrap().contains("tardó demasiado"));
        let _ = fs::remove_file(path);
    }

    #[tokio::test]
    async fn frozen_v1_http_behavior_matches_the_black_box_fixture_across_restart() {
        let fixture: V1GoldenFixture = serde_json::from_str(include_str!(
            "../../../fixtures/contracts/v1-api-golden.json"
        ))
        .unwrap();
        assert_eq!(fixture.fixture_version, "rutbusiness.v1-black-box.v1");
        let path = test_path();
        let mut app = build_router(DurableEngine::open(path.clone()).unwrap());
        let mut requests = HashMap::<String, V1GoldenRequest>::new();
        let mut responses = HashMap::<String, Value>::new();
        let mut captures = HashMap::<String, Value>::new();

        for step in fixture.steps {
            if step.restart {
                app = build_router(DurableEngine::open(path.clone()).unwrap());
            }
            let mut request = step.request.clone().unwrap_or_else(|| {
                requests
                    .get(step.request_ref.as_deref().expect("request or request_ref"))
                    .expect("request_ref names an earlier step")
                    .clone()
            });
            if let Some(body) = &request.body {
                request.body = Some(resolve_fixture_refs(body, &captures));
            }
            let expected = step.response.clone().unwrap_or_else(|| {
                responses
                    .get(
                        step.response_ref
                            .as_deref()
                            .expect("response or response_ref"),
                    )
                    .expect("response_ref names an earlier step")
                    .clone()
            });
            let (status, actual) = call_v1(&app, &request).await;
            assert_eq!(status, step.status, "{}: body {actual:?}", step.name);
            assert_v1_golden(&expected, &actual, &mut captures, &step.name);
            requests.insert(step.name.clone(), request);
            responses.insert(step.name, expected);
        }
        fs::remove_file(path).unwrap();
    }

    fn control_command(
        space: SpaceId,
        agent: AgentAssignmentId,
        capabilities: &[Capability],
        key: Uuid,
    ) -> ControlCommand {
        ControlCommand {
            idempotency_key: key,
            space_id: space,
            agent_assignment_id: agent,
            confirmed_by: Uuid::now_v7(),
            display_name: "Agente acotado".to_owned(),
            capabilities: capabilities.iter().copied().collect(),
            budget: Budget::new(5_000, 1).unwrap(),
        }
    }

    fn command(space: SpaceId, agent: AgentAssignmentId, key: Uuid) -> ConfirmedCommand {
        let fixture = economic_fixture();
        ConfirmedCommand {
            idempotency_key: key,
            proposal: Proposal::new(
                space,
                agent,
                fixture.kind,
                "Tomates",
                Clp::positive(fixture.amount).unwrap(),
                None,
                Some(fixture.payment_method),
            )
            .unwrap(),
            confirmed_by: Uuid::now_v7(),
        }
    }

    #[test]
    fn retry_after_server_restart_returns_the_identical_ack() {
        let path = test_path();
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());
        let command = command(space, agent, Uuid::now_v7());
        let first = DurableEngine::open(path.clone())
            .unwrap()
            .execute(command.clone())
            .unwrap();
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json["protocol_version"], ACK_VERSION);
        assert_eq!(json["space_id"], command.proposal.space_id.0.to_string());
        assert_eq!(json["idempotency_key"], command.idempotency_key.to_string());
        assert_eq!(
            json["accepted_event"]["command_key"],
            json["idempotency_key"]
        );
        assert_eq!(
            json["receipt"]["ledger_event_id"],
            json["accepted_event"]["id"]
        );
        assert_eq!(json["accepted_event"]["amount"], 4_500);
        assert_eq!(json["accepted_event"]["kind"], "sale");
        assert_eq!(json["accepted_event"]["payment_method"], "efectivo");
        assert_eq!(json["receipt"]["amount"], json["accepted_event"]["amount"]);
        assert_eq!(json["receipt"]["kind"], json["accepted_event"]["kind"]);
        assert_eq!(
            json["receipt"]["payment_method"],
            json["accepted_event"]["payment_method"]
        );
        let mut restarted = DurableEngine::open(path.clone()).unwrap();
        let retry = restarted.execute(command).unwrap();
        assert_eq!(first, retry);
        assert_eq!(
            restarted.engine.ledger_for(space).len(),
            economic_fixture().expected_events_after_retry
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn control_ack_policy_revocation_and_denials_survive_restart_without_crossing_scope() {
        let path = test_path();
        let space = SpaceId(Uuid::now_v7());
        let other_space = SpaceId(Uuid::now_v7());
        let agent = AgentAssignmentId(Uuid::now_v7());
        let control = control_command(space, agent, &[Capability::RecordSales], Uuid::now_v7());
        let first = DurableEngine::open(path.clone())
            .unwrap()
            .configure(control.clone())
            .unwrap();
        assert_eq!(first.protocol_version, CONTROL_ACK_VERSION);
        assert_eq!(first.assignment.budget.max_commands, 1);
        assert!(
            first
                .assignment
                .capabilities
                .contains(&Capability::RecordSales)
        );

        let mut restarted = DurableEngine::open(path.clone()).unwrap();
        assert_eq!(restarted.configure(control).unwrap(), first);
        assert!(restarted.engine.assignments_for(other_space).is_empty());
        restarted
            .execute(command(space, agent, Uuid::now_v7()))
            .unwrap();

        let revoke = control_command(space, agent, &[], Uuid::now_v7());
        let receipt = restarted.configure(revoke).unwrap().receipt;
        assert_eq!(receipt.revoked, vec![Capability::RecordSales]);
        let denied_command = command(space, agent, Uuid::now_v7());
        let denied = restarted.execute(denied_command.clone()).unwrap_err();
        let denial_receipt = denied.denial_receipt.expect("auditable denial");
        assert_eq!(denial_receipt.space_id, space);
        assert_eq!(denial_receipt.agent_assignment_id, agent);

        let mut restarted_again = DurableEngine::open(path.clone()).unwrap();
        let retry = restarted_again.execute(denied_command).unwrap_err();
        assert_eq!(
            retry.denial_receipt.as_deref(),
            Some(denial_receipt.as_ref())
        );
        assert_eq!(restarted_again.engine.ledger_for(space).len(), 1);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn reconciliation_is_space_scoped_and_reports_divergence_without_merging() {
        let path = test_path();
        let space_a = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent_a = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());
        let space_b = SpaceId(Uuid::parse_str(DEMO_GRANTS[2].0).unwrap());
        let mut durable = DurableEngine::open(path.clone()).unwrap();
        let ack = durable
            .execute(command(space_a, agent_a, Uuid::now_v7()))
            .unwrap();
        let response = durable.reconcile(
            space_a,
            ReconcileRequest {
                protocol_version: RECONCILE_VERSION.to_owned(),
                accepted: vec![],
            },
        );
        assert_eq!(response.status, ReconcileStatus::Diverged);
        assert_eq!(response.missing_on_client.len(), 1);
        assert_eq!(
            response.missing_on_client[0].event_id,
            ack.accepted_event.id
        );
        assert_eq!(response.missing_on_client[0].kind, IntentKind::Sale);
        assert_eq!(response.missing_on_client[0].amount.value(), 4_500);
        assert_eq!(
            response.missing_on_client[0].payment_method,
            Some(PaymentMethod::Efectivo)
        );
        let exact = ReconcileEntry::from(&ack.accepted_event);
        let mut wrong_method = exact.clone();
        wrong_method.payment_method = Some(PaymentMethod::Transferencia);
        let mismatch = durable.reconcile(
            space_a,
            ReconcileRequest {
                protocol_version: RECONCILE_VERSION.to_owned(),
                accepted: vec![wrong_method],
            },
        );
        assert_eq!(mismatch.status, ReconcileStatus::Diverged);
        assert_eq!(mismatch.missing_on_client, vec![exact.clone()]);
        let matching = durable.reconcile(
            space_a,
            ReconcileRequest {
                protocol_version: RECONCILE_VERSION.to_owned(),
                accepted: vec![exact],
            },
        );
        assert_eq!(matching.status, ReconcileStatus::InSync);
        let other = durable.reconcile(
            space_b,
            ReconcileRequest {
                protocol_version: RECONCILE_VERSION.to_owned(),
                accepted: vec![],
            },
        );
        assert_eq!(other.status, ReconcileStatus::InSync);
        assert!(durable.engine.ledger_for(space_b).is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn reconciliation_rejects_bad_structure_sequence_and_duplicates_and_is_read_only() {
        let path = test_path();
        let space = SpaceId(Uuid::parse_str(DEMO_GRANTS[0].0).unwrap());
        let agent = AgentAssignmentId(Uuid::parse_str(DEMO_GRANTS[0].1).unwrap());
        let mut durable = DurableEngine::open(path.clone()).unwrap();
        let ack = durable
            .execute(command(space, agent, Uuid::now_v7()))
            .unwrap();
        let entry = ReconcileEntry::from(&ack.accepted_event);
        let incompatible_payment = ReconcileRequest {
            protocol_version: RECONCILE_VERSION.to_owned(),
            accepted: vec![ReconcileEntry {
                kind: IntentKind::Credit,
                ..entry.clone()
            }],
        };
        assert!(incompatible_payment.validate().is_err());
        let duplicate_key = ReconcileEntry {
            idempotency_key: entry.idempotency_key,
            event_id: Uuid::now_v7(),
            sequence: 2,
            ..entry.clone()
        };
        let duplicate = ReconcileRequest {
            protocol_version: RECONCILE_VERSION.to_owned(),
            accepted: vec![entry.clone(), duplicate_key],
        };
        assert!(duplicate.validate().is_err());
        let reversed = ReconcileRequest {
            protocol_version: RECONCILE_VERSION.to_owned(),
            accepted: vec![
                ReconcileEntry {
                    idempotency_key: Uuid::now_v7(),
                    event_id: Uuid::now_v7(),
                    sequence: 2,
                    ..entry.clone()
                },
                entry.clone(),
            ],
        };
        assert!(reversed.validate().is_err());
        assert!(
            serde_json::from_value::<ReconcileRequest>(serde_json::json!({
                "protocol_version": RECONCILE_VERSION,
                "accepted": [],
                "silently_merge": true
            }))
            .is_err()
        );

        let before = serde_json::to_value(&durable.engine).unwrap();
        let response = durable.reconcile(
            space,
            ReconcileRequest {
                protocol_version: RECONCILE_VERSION.to_owned(),
                accepted: vec![ReconcileEntry {
                    event_id: Uuid::now_v7(),
                    ..entry
                }],
            },
        );
        assert_eq!(response.status, ReconcileStatus::Diverged);
        assert_eq!(response.missing_on_client.len(), 1);
        assert_eq!(response.unknown_to_server.len(), 1);
        assert_eq!(serde_json::to_value(&durable.engine).unwrap(), before);
        fs::remove_file(path).unwrap();
    }
}
