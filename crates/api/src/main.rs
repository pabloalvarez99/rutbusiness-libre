use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use rutbusiness_kernel::{ConfirmedCommand, Engine, Receipt};
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone, Default)]
struct AppState {
    engine: Arc<Mutex<Engine>>,
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/v1/commands", post(execute))
        .with_state(AppState::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:8080")
        .await
        .expect("bind API");
    println!(
        "RutBusiness API listening on {}",
        listener.local_addr().expect("local address")
    );
    axum::serve(listener, app).await.expect("serve API");
}

async fn health() -> Json<Health> {
    Json(Health {
        status: "ok",
        service: "rutbusiness-api",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn execute(
    State(state): State<AppState>,
    Json(command): Json<ConfirmedCommand>,
) -> Result<Json<Receipt>, ApiError> {
    state
        .engine
        .lock()
        .await
        .execute(command)
        .map(Json)
        .map_err(|error| ApiError(error.to_string()))
}

struct ApiError(String);
impl IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": self.0 })),
        )
            .into_response()
    }
}
