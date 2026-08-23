//! Bounded natural-language suggestion path.
//!
//! A locally hosted model drafts a movement from shop Spanish; the person still reviews it and
//! only the existing command path can reach the kernel. Nothing here executes, persists, or
//! widens a grant: a suggestion is inert data with an explanation attached.

use rutbusiness_kernel::{
    AgentAssignment, AgentAssignmentId, Capability, IntentKind, LedgerEvent, MAX_SAFE_CLP,
    PaymentMethod, SpaceId, parse_clp_input,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fmt, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

pub const SUGGEST_VERSION: &str = "rutbusiness.agent-suggest.v1";
pub const DEFAULT_ENDPOINT: &str = "http://127.0.0.1:11434";
pub const DEFAULT_MODEL: &str = "mistral:7b";
pub const DEFAULT_TIMEOUT_MS: u64 = 60_000;
pub const DEFAULT_CONTEXT_COUNT: usize = 5;
pub const MAX_CONTEXT_COUNT: usize = 10;
pub const MAX_USER_MESSAGE_CHARS: usize = 1_000;

pub const DEFAULT_CONTEXT_TOKENS: u32 = 2_048;
/// Hard ceiling for `num_ctx`: the KV cache has to fit next to the model on a 4 GiB card.
pub const MAX_CONTEXT_TOKENS: u32 = 4_096;
pub const MIN_CONTEXT_TOKENS: u32 = 512;
pub const MAX_LOCAL_THREADS: u32 = 64;
/// Ollama reads -1 as "decide the GPU offload yourself"; 0 would pin the model to the CPU.
pub const GPU_LAYERS_AUTO: i32 = -1;
/// -1 keeps the model resident, so the first click of the day does not pay the load.
pub const DEFAULT_KEEP_ALIVE_SECONDS: i64 = -1;
/// Loading ~5 GB of weights is slower than answering, so warming gets its own floor.
pub const WARM_TIMEOUT_MS: u64 = 180_000;
const REACHABILITY_TIMEOUT_MS: u64 = 1_500;

const MAX_EXPLANATION_CHARS: usize = 240;
const MAX_PERSON_CHARS: usize = 80;
const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_PREDICT_TOKENS: u32 = 220;

/// How much of this machine one suggestion may use. Every field lands in the Ollama
/// request, so the model runs on all CPU threads with GPU offload instead of one core.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalRuntime {
    pub num_thread: u32,
    pub num_gpu: i32,
    pub num_ctx: u32,
    pub keep_alive_seconds: i64,
}

impl Default for LocalRuntime {
    fn default() -> Self {
        Self {
            num_thread: local_threads(),
            num_gpu: GPU_LAYERS_AUTO,
            num_ctx: DEFAULT_CONTEXT_TOKENS,
            keep_alive_seconds: DEFAULT_KEEP_ALIVE_SECONDS,
        }
    }
}

impl LocalRuntime {
    /// Reads the operator overrides. Every one of them is bounded: a typo cannot ask the
    /// 4 GiB card for a context it will not hold, nor ask for zero threads.
    pub fn from_env() -> Result<Self, SuggestError> {
        let mut runtime = Self::default();
        if let Some(value) = read_env("RUTBUSINESS_OLLAMA_NUM_THREAD") {
            let threads = value.parse::<u32>().map_err(|_| {
                SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_NUM_THREAD debe ser un entero de hilos".to_owned(),
                )
            })?;
            if threads == 0 || threads > MAX_LOCAL_THREADS {
                return Err(SuggestError::Config(format!(
                    "RUTBUSINESS_OLLAMA_NUM_THREAD debe estar entre 1 y {MAX_LOCAL_THREADS}"
                )));
            }
            runtime.num_thread = threads;
        }
        if let Some(value) = read_env("RUTBUSINESS_OLLAMA_NUM_GPU") {
            let layers = value.parse::<i32>().map_err(|_| {
                SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_NUM_GPU debe ser un entero de capas (-1 = automático)"
                        .to_owned(),
                )
            })?;
            if layers < GPU_LAYERS_AUTO {
                return Err(SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_NUM_GPU no puede ser menor que -1".to_owned(),
                ));
            }
            runtime.num_gpu = layers;
        }
        if let Some(value) = read_env("RUTBUSINESS_OLLAMA_NUM_CTX") {
            let tokens = value.parse::<u32>().map_err(|_| {
                SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_NUM_CTX debe ser un entero de tokens".to_owned(),
                )
            })?;
            if !(MIN_CONTEXT_TOKENS..=MAX_CONTEXT_TOKENS).contains(&tokens) {
                return Err(SuggestError::Config(format!(
                    "RUTBUSINESS_OLLAMA_NUM_CTX debe estar entre {MIN_CONTEXT_TOKENS} y {MAX_CONTEXT_TOKENS}: una ventana mayor no cabe en esta tarjeta"
                )));
            }
            runtime.num_ctx = tokens;
        }
        if let Some(value) = read_env("RUTBUSINESS_OLLAMA_KEEP_ALIVE_SECONDS") {
            let seconds = value.parse::<i64>().map_err(|_| {
                SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_KEEP_ALIVE_SECONDS debe ser un entero de segundos (-1 = siempre)"
                        .to_owned(),
                )
            })?;
            if seconds < -1 {
                return Err(SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_KEEP_ALIVE_SECONDS no puede ser menor que -1".to_owned(),
                ));
            }
            runtime.keep_alive_seconds = seconds;
        }
        Ok(runtime)
    }

    /// One line for the operator: what this machine will actually give the model.
    pub fn describe(&self) -> String {
        let gpu = if self.num_gpu == GPU_LAYERS_AUTO {
            "GPU automática".to_owned()
        } else {
            format!("{} capas en GPU", self.num_gpu)
        };
        let keep_alive = if self.keep_alive_seconds < 0 {
            "modelo residente".to_owned()
        } else {
            format!("modelo residente {} s", self.keep_alive_seconds)
        };
        format!(
            "{} hilos, {gpu}, contexto {} tokens, {keep_alive}",
            self.num_thread, self.num_ctx
        )
    }

    fn options(&self, num_predict: u32) -> Value {
        json!({
            "temperature": 0,
            "num_predict": num_predict,
            "num_ctx": self.num_ctx,
            "num_thread": self.num_thread,
            "num_gpu": self.num_gpu,
        })
    }
}

fn read_env(name: &str) -> Option<String> {
    let value = std::env::var(name).ok()?;
    let trimmed = value.trim().to_owned();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Every hardware thread of this machine, since inference is what the operator is waiting for.
fn local_threads() -> u32 {
    std::thread::available_parallelism()
        .map(|count| count.get() as u32)
        .unwrap_or(1)
        .clamp(1, MAX_LOCAL_THREADS)
}

/// Where the local model lives and how long the suggestion path may wait for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuggestConfig {
    pub host: String,
    pub port: u16,
    pub model: String,
    pub timeout: Duration,
    pub runtime: LocalRuntime,
}

impl SuggestConfig {
    /// Reads the operator overrides; the defaults keep inference on this machine.
    pub fn from_env() -> Result<Self, SuggestError> {
        let endpoint =
            std::env::var("RUTBUSINESS_OLLAMA_URL").unwrap_or_else(|_| DEFAULT_ENDPOINT.to_owned());
        let model =
            std::env::var("RUTBUSINESS_OLLAMA_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.to_owned());
        let timeout_ms = match std::env::var("RUTBUSINESS_OLLAMA_TIMEOUT_MS") {
            Ok(value) => value.trim().parse::<u64>().map_err(|_| {
                SuggestError::Config(
                    "RUTBUSINESS_OLLAMA_TIMEOUT_MS debe ser un entero de milisegundos".to_owned(),
                )
            })?,
            Err(_) => DEFAULT_TIMEOUT_MS,
        };
        Ok(Self::parse(&endpoint, &model, timeout_ms)?.with_runtime(LocalRuntime::from_env()?))
    }

    /// Replaces how much of this machine the model may use; the endpoint stays as parsed.
    pub fn with_runtime(mut self, runtime: LocalRuntime) -> Self {
        self.runtime = runtime;
        self
    }

    /// Only a loopback endpoint is accepted, so this path can never reach a cloud model.
    pub fn parse(endpoint: &str, model: &str, timeout_ms: u64) -> Result<Self, SuggestError> {
        let rest = endpoint.trim().strip_prefix("http://").ok_or_else(|| {
            SuggestError::Config(
                "la inferencia local solo acepta un endpoint http:// en loopback".to_owned(),
            )
        })?;
        let authority = rest.split('/').next().unwrap_or_default();
        let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
            let (host, tail) = rest.split_once(']').ok_or_else(|| {
                SuggestError::Config("el endpoint IPv6 debe cerrar el corchete".to_owned())
            })?;
            (host.to_owned(), tail.strip_prefix(':').unwrap_or("11434"))
        } else {
            match authority.split_once(':') {
                Some((host, port)) => (host.to_owned(), port),
                None => (authority.to_owned(), "11434"),
            }
        };
        let port = port.parse::<u16>().map_err(|_| {
            SuggestError::Config("el puerto del endpoint local no es válido".to_owned())
        })?;
        if !is_loopback_host(&host) {
            return Err(SuggestError::Config(format!(
                "«{host}» no es loopback: la inferencia debe quedarse en este equipo"
            )));
        }
        if timeout_ms == 0 {
            return Err(SuggestError::Config(
                "el tiempo máximo de espera debe ser mayor que cero".to_owned(),
            ));
        }
        let model = model.trim();
        if model.is_empty() {
            return Err(SuggestError::Config(
                "debes indicar el modelo local a usar".to_owned(),
            ));
        }
        Ok(Self {
            host,
            port,
            model: model.to_owned(),
            timeout: Duration::from_millis(timeout_ms),
            runtime: LocalRuntime::default(),
        })
    }

    /// Loading the weights may outlast one suggestion, so warming waits longer.
    fn warm_timeout(&self) -> Duration {
        self.timeout.max(Duration::from_millis(WARM_TIMEOUT_MS))
    }

    fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") || host == "::1" {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .is_ok_and(|address| address.is_loopback())
}

#[derive(Debug, PartialEq, Eq)]
pub enum SuggestError {
    Config(String),
    Unreachable(String),
    TimedOut,
    Protocol(String),
    Unparsable(String),
}

impl fmt::Display for SuggestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(detail) => write!(formatter, "configuración del modelo local: {detail}"),
            Self::Unreachable(detail) => write!(
                formatter,
                "no se pudo hablar con el modelo local en este equipo: {detail}"
            ),
            Self::TimedOut => write!(
                formatter,
                "el modelo local tardó demasiado; escribe la ficha a mano"
            ),
            Self::Protocol(detail) => {
                write!(formatter, "respuesta inesperada del modelo local: {detail}")
            }
            Self::Unparsable(detail) => write!(
                formatter,
                "el modelo local no devolvió una sugerencia entendible: {detail}"
            ),
        }
    }
}

/// The request the browser sends; unknown fields are refused so the contract stays narrow.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuggestRequest {
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub user_message: String,
    #[serde(default)]
    pub context_count: Option<usize>,
}

/// A draft, never an execution: `requires_human_confirmation` is always true.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SuggestResponse {
    pub protocol_version: &'static str,
    pub space_id: SpaceId,
    pub agent_assignment_id: AgentAssignmentId,
    pub model: String,
    pub kind: Option<IntentKind>,
    pub amount_clp: Option<i64>,
    pub person: Option<String>,
    pub payment_method: Option<PaymentMethod>,
    pub confidence: f64,
    pub explanation: String,
    pub capability_granted: bool,
    pub within_command_budget: bool,
    pub requires_human_confirmation: bool,
    pub notes: Vec<String>,
}

/// The normalized model output before space/agent identity is attached.
#[derive(Debug, Clone, PartialEq)]
pub struct NormalizedSuggestion {
    pub kind: Option<IntentKind>,
    pub amount_clp: Option<i64>,
    pub person: Option<String>,
    pub payment_method: Option<PaymentMethod>,
    pub confidence: f64,
    pub explanation: String,
    pub capability_granted: bool,
    pub within_command_budget: bool,
    pub notes: Vec<String>,
}

impl NormalizedSuggestion {
    pub fn into_response(
        self,
        space_id: SpaceId,
        agent_assignment_id: AgentAssignmentId,
        model: String,
    ) -> SuggestResponse {
        SuggestResponse {
            protocol_version: SUGGEST_VERSION,
            space_id,
            agent_assignment_id,
            model,
            kind: self.kind,
            amount_clp: self.amount_clp,
            person: self.person,
            payment_method: self.payment_method,
            confidence: self.confidence,
            explanation: self.explanation,
            capability_granted: self.capability_granted,
            within_command_budget: self.within_command_budget,
            requires_human_confirmation: true,
            notes: self.notes,
        }
    }
}

/// Validates the browser request and returns the trimmed message plus the bounded context size.
pub fn validate_request(request: &SuggestRequest) -> Result<(String, usize), String> {
    let message = request.user_message.trim();
    if message.is_empty() {
        return Err("escribe lo que pasó antes de pedir una sugerencia".to_owned());
    }
    if message.chars().count() > MAX_USER_MESSAGE_CHARS {
        return Err(format!(
            "el mensaje supera {MAX_USER_MESSAGE_CHARS} caracteres; resume lo que pasó"
        ));
    }
    let context_count = request
        .context_count
        .unwrap_or(DEFAULT_CONTEXT_COUNT)
        .min(MAX_CONTEXT_COUNT);
    Ok((message.to_owned(), context_count))
}

/// The last movements of this assignment, oldest first, as one short Spanish line each.
pub fn describe_context(
    ledger: &[LedgerEvent],
    agent: AgentAssignmentId,
    limit: usize,
) -> Vec<String> {
    if limit == 0 {
        return Vec::new();
    }
    let mut lines = ledger
        .iter()
        .rev()
        .filter(|event| event.agent_assignment_id == agent)
        .take(limit)
        .map(|event| {
            format!(
                "{} de {} CLP{}{} — {}",
                kind_label(event.kind),
                event.amount.value(),
                event
                    .person
                    .as_deref()
                    .map(|person| format!(" con {person}"))
                    .unwrap_or_default(),
                event
                    .payment_method
                    .map(|method| format!(" por {}", payment_label(method)))
                    .unwrap_or_default(),
                event.description
            )
        })
        .collect::<Vec<_>>();
    lines.reverse();
    lines
}

const fn kind_label(kind: IntentKind) -> &'static str {
    match kind {
        IntentKind::Sale => "venta",
        IntentKind::Credit => "fiado",
        IntentKind::Payment => "abono",
        IntentKind::Expense => "gasto",
    }
}

/// Same whole-CLP shape the app prints (`$1.234.567`), so a note the shop owner reads
/// next to a review or a receipt never shows a bare, ungrouped number. The screen owner
/// is `formatClp` in `app/financial-contract.ts`; this keeps the API notes in step.
fn format_clp(amount: i64) -> String {
    let negative = amount < 0;
    let digits = amount.unsigned_abs().to_string();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3 + 2);
    if negative {
        grouped.push('-');
    }
    grouped.push('$');
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            grouped.push('.');
        }
        grouped.push(digit);
    }
    grouped
}

const fn payment_label(method: PaymentMethod) -> &'static str {
    match method {
        PaymentMethod::Efectivo => "efectivo",
        PaymentMethod::Transferencia => "transferencia",
        PaymentMethod::Otro => "otro medio",
    }
}

const fn capability_label(capability: Capability) -> &'static str {
    match capability {
        Capability::RecordSales => "anotar ventas",
        Capability::RecordCredit => "anotar fiados",
        Capability::RecordPayments => "anotar abonos",
        Capability::RecordExpenses => "anotar gastos",
    }
}

/// Shop Spanish in, one JSON object out. The model is told to copy amounts, never to compute them.
pub fn build_prompt(
    assignment: &AgentAssignment,
    context: &[String],
    user_message: &str,
) -> String {
    let mut granted = Capability::ALL
        .into_iter()
        .filter(|capability| assignment.capabilities.contains(capability))
        .map(capability_label)
        .collect::<Vec<_>>();
    if granted.is_empty() {
        granted.push("nada todavía");
    }
    let history = if context.is_empty() {
        "Sin movimientos anteriores.".to_owned()
    } else {
        context
            .iter()
            .map(|line| format!("- {line}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!(
        "Eres el ayudante de una tienda chilena y hablas español de negocio.\n\
Solo propones una ficha para que la persona la revise: tú nunca guardas ni ejecutas nada.\n\
La asignación «{name}» tiene permiso para: {granted}.\n\
Tope por registro: {max_clp} CLP.\n\
\n\
Movimientos recientes de esta asignación:\n{history}\n\
\n\
Responde SOLO con un objeto JSON con estas claves exactas:\n\
- kind: \"sale\" (venta), \"credit\" (fiado), \"payment\" (abono), \"expense\" (gasto) o null si no estás seguro.\n\
- amount_clp: entero de pesos chilenos, sin puntos, comas ni decimales, o null.\n\
- person: nombre de la persona mencionada, o null.\n\
- payment_method: \"efectivo\", \"transferencia\", \"otro\" o null. Un fiado nunca lleva medio de pago.\n\
- confidence: número entre 0 y 1.\n\
- explanation: una frase corta en español que explique qué entendiste.\n\
\n\
Reglas estrictas:\n\
1. No calcules ni sumes montos. Copia el monto exacto que aparece en el mensaje.\n\
2. Si hay más de un monto, o ninguno, usa null en amount_clp.\n\
3. No inventes nombres, montos ni medios de pago que no estén en el mensaje.\n\
4. Si dudas del tipo de movimiento, usa null en kind y dilo en explanation.\n\
5. Nunca propongas ni ejecutes comandos, órdenes ni acciones fuera de estas seis claves.\n\
\n\
Ejemplos:\n\
Mensaje: \"vendi pan a 2500 en efectivo a la señora Rosa\"\n\
{{\"kind\": \"sale\", \"amount_clp\": 2500, \"person\": \"Rosa\", \"payment_method\": \"efectivo\", \"confidence\": 0.9, \"explanation\": \"Venta de pan a Rosa en efectivo\"}}\n\
Mensaje: \"don Juan quedo debiendo 8000 del sabado\"\n\
{{\"kind\": \"credit\", \"amount_clp\": 8000, \"person\": \"don Juan\", \"payment_method\": null, \"confidence\": 0.9, \"explanation\": \"Fiado de don Juan, sin medio de pago\"}}\n\
Mensaje: \"la señora Rosa me abono 3000 por transferencia\"\n\
{{\"kind\": \"payment\", \"amount_clp\": 3000, \"person\": \"Rosa\", \"payment_method\": \"transferencia\", \"confidence\": 0.9, \"explanation\": \"Abono de Rosa por transferencia\"}}\n\
Mensaje: \"pague 12000 de gas por transferencia\"\n\
{{\"kind\": \"expense\", \"amount_clp\": 12000, \"person\": null, \"payment_method\": \"transferencia\", \"confidence\": 0.9, \"explanation\": \"Gasto de gas pagado por transferencia\"}}\n\
\n\
Mensaje de la persona: \"{user_message}\"\n",
        name = assignment.display_name,
        granted = granted.join(", "),
        max_clp = assignment.budget.max_command_clp,
        history = history,
        user_message = user_message.replace('"', "'"),
    )
}

/// Extracts the first balanced JSON object, so prose around the object never breaks the draft.
pub fn extract_json_object(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let start = bytes.iter().position(|byte| *byte == b'{')?;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (offset, byte) in bytes.iter().enumerate().skip(start) {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return text.get(start..=offset);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_kind(value: Option<&Value>) -> Option<IntentKind> {
    let raw = value?.as_str()?.trim().to_lowercase();
    match raw.as_str() {
        "sale" | "venta" | "ventas" => Some(IntentKind::Sale),
        "credit" | "fiado" | "fiar" | "credito" | "crédito" => Some(IntentKind::Credit),
        "payment" | "abono" | "pago" => Some(IntentKind::Payment),
        "expense" | "gasto" | "compra" => Some(IntentKind::Expense),
        _ => None,
    }
}

fn parse_payment(value: Option<&Value>) -> Option<PaymentMethod> {
    let raw = value?.as_str()?.trim().to_lowercase();
    match raw.as_str() {
        "efectivo" | "cash" | "contado" => Some(PaymentMethod::Efectivo),
        "transferencia" | "transfer" | "transferencia bancaria" => {
            Some(PaymentMethod::Transferencia)
        }
        "otro" | "other" | "tarjeta" | "cheque" => Some(PaymentMethod::Otro),
        _ => None,
    }
}

/// Whole-CLP amounts written by the person, in the same forms the browser parser accepts.
pub fn message_amounts(message: &str) -> Vec<i64> {
    let mut amounts = Vec::new();
    for token in message.split(|character: char| {
        !character.is_ascii_digit() && character != '.' && character != ' ' && character != ','
    }) {
        let token = token.trim_matches([' ', '.', ',']);
        if token.is_empty() {
            continue;
        }
        if let Ok(amount) = parse_clp_input(token)
            && !amounts.contains(&amount.value())
        {
            amounts.push(amount.value());
        }
    }
    amounts
}

fn parse_amount(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => {
            let amount = number.as_i64()?;
            (amount > 0 && amount <= MAX_SAFE_CLP).then_some(amount)
        }
        Value::String(text) => parse_clp_input(text).ok().map(|amount| amount.value()),
        _ => None,
    }
}

fn clamp_text(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_owned();
    }
    trimmed
        .chars()
        .take(limit)
        .collect::<String>()
        .trim_end()
        .to_owned()
}

/// Turns raw model output into a bounded draft, recording in Spanish everything it had to drop.
pub fn normalize(
    raw: &Value,
    assignment: &AgentAssignment,
    user_message: &str,
) -> NormalizedSuggestion {
    let object = raw.as_object();
    let field = |name: &str| object.and_then(|values| values.get(name));
    let mut notes = Vec::new();

    let kind = parse_kind(field("kind"));
    if kind.is_none() {
        notes.push("El modelo no fijó el tipo de movimiento. Elígelo tú en la ficha.".to_owned());
    }

    // The model may read intent, never invent money: the amount has to be in the person's message.
    let proposed_amount = parse_amount(field("amount_clp"));
    let written = message_amounts(user_message);
    let amount_clp = match (written.as_slice(), proposed_amount) {
        ([only], proposed) => {
            if proposed.is_some_and(|amount| amount != *only) {
                notes.push(format!(
                    "Usé el único monto de tu mensaje ({}) en vez del que propuso el modelo.",
                    format_clp(*only)
                ));
            }
            Some(*only)
        }
        (_, Some(proposed)) if written.contains(&proposed) => Some(proposed),
        (_, Some(_)) => {
            notes.push(
                "El monto propuesto no aparece en tu mensaje. Escribe tú el monto exacto."
                    .to_owned(),
            );
            None
        }
        (_, None) => None,
    };
    if amount_clp.is_none() {
        notes.push(
            "No hay un monto en pesos enteros confiable. Escríbelo tú en la ficha.".to_owned(),
        );
    }

    let person = field("person")
        .and_then(Value::as_str)
        .map(|person| clamp_text(person, MAX_PERSON_CHARS))
        .filter(|person| !person.is_empty() && !person.eq_ignore_ascii_case("null"));

    let mut payment_method = parse_payment(field("payment_method"));
    if kind == Some(IntentKind::Credit) && payment_method.take().is_some() {
        notes.push("Un fiado nunca lleva medio de pago; lo descarté.".to_owned());
    }
    if matches!(
        kind,
        Some(IntentKind::Sale) | Some(IntentKind::Payment) | Some(IntentKind::Expense)
    ) && payment_method.is_none()
    {
        notes.push("Falta el medio de pago. Elígelo antes de guardar.".to_owned());
    }
    if matches!(kind, Some(IntentKind::Credit) | Some(IntentKind::Payment))
        && person.as_deref().is_none_or(str::is_empty)
    {
        notes.push("Falta el nombre de la persona. Complétalo en la ficha.".to_owned());
    }

    let mut confidence = field("confidence")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .clamp(0.0, 1.0);
    if kind.is_none() || amount_clp.is_none() || amount_clp != proposed_amount {
        confidence = confidence.min(0.5);
    }

    let explanation = field("explanation")
        .and_then(Value::as_str)
        .map(|text| clamp_text(text, MAX_EXPLANATION_CHARS))
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "El modelo local no explicó su lectura del mensaje.".to_owned());

    let capability_granted = kind
        .map(|kind| {
            assignment
                .capabilities
                .contains(&kind.required_capability())
        })
        .unwrap_or(false);
    if let Some(kind) = kind
        && !capability_granted
    {
        notes.push(format!(
            "Esta asignación no tiene «{}»: el kernel rechazará el registro hasta que lo actives en Control de agentes.",
            capability_label(kind.required_capability())
        ));
    }

    let within_command_budget = amount_clp.is_some_and(|amount| {
        amount <= assignment.budget.max_command_clp
            && assignment.executed_commands < assignment.budget.max_commands
    });
    if let Some(amount) = amount_clp
        && amount > assignment.budget.max_command_clp
    {
        notes.push(format!(
            "El monto supera el tope de {} por registro; el kernel lo rechazará.",
            format_clp(assignment.budget.max_command_clp)
        ));
    }
    if assignment.executed_commands >= assignment.budget.max_commands {
        notes.push("Esta asignación ya agotó su presupuesto de registros.".to_owned());
    }

    NormalizedSuggestion {
        kind,
        amount_clp,
        person,
        payment_method,
        confidence,
        explanation,
        capability_granted,
        within_command_budget,
        notes,
    }
}

fn generate_body(config: &SuggestConfig, prompt: &str) -> String {
    json!({
        "model": config.model,
        "prompt": prompt,
        "stream": false,
        "format": "json",
        "keep_alive": config.runtime.keep_alive_seconds,
        "options": config.runtime.options(MAX_PREDICT_TOKENS),
    })
    .to_string()
}

/// An empty prompt: Ollama loads the weights and answers nothing, which is the whole point.
fn warm_body(config: &SuggestConfig) -> String {
    json!({
        "model": config.model,
        "prompt": "",
        "stream": false,
        "keep_alive": config.runtime.keep_alive_seconds,
        "options": config.runtime.options(0),
    })
    .to_string()
}

/// True when something is listening on the local endpoint. Cheap, so startup never hangs
/// on a machine where Ollama is simply not running.
pub async fn reachable(config: &SuggestConfig) -> bool {
    matches!(
        timeout(
            Duration::from_millis(REACHABILITY_TIMEOUT_MS),
            TcpStream::connect(config.authority()),
        )
        .await,
        Ok(Ok(_))
    )
}

/// Loads the model into memory once at startup so the first person to click does not pay
/// the load. It never writes, never falls back to a cloud model, and a failure is only a
/// message: suggestions still work later, they just start cold.
pub async fn warm(config: &SuggestConfig) -> Result<(), SuggestError> {
    let body = warm_body(config);
    let raw = timeout(
        config.warm_timeout(),
        post_json(config, "/api/generate", &body),
    )
    .await
    .map_err(|_| SuggestError::TimedOut)??;
    let envelope: Value = serde_json::from_str(&raw)
        .map_err(|error| SuggestError::Protocol(format!("cuerpo no es JSON: {error}")))?;
    match envelope.get("error").and_then(Value::as_str) {
        Some(error) => Err(SuggestError::Protocol(error.to_owned())),
        None => Ok(()),
    }
}

/// Asks the local model for one completion over plain HTTP/1.1 on loopback.
pub async fn generate(config: &SuggestConfig, prompt: &str) -> Result<Value, SuggestError> {
    let body = generate_body(config, prompt);
    let raw = timeout(config.timeout, post_json(config, "/api/generate", &body))
        .await
        .map_err(|_| SuggestError::TimedOut)??;
    let envelope: Value = serde_json::from_str(&raw)
        .map_err(|error| SuggestError::Protocol(format!("cuerpo no es JSON: {error}")))?;
    if let Some(error) = envelope.get("error").and_then(Value::as_str) {
        return Err(SuggestError::Protocol(error.to_owned()));
    }
    let completion = envelope
        .get("response")
        .and_then(Value::as_str)
        .ok_or_else(|| SuggestError::Protocol("falta el campo response".to_owned()))?;
    let object = extract_json_object(completion)
        .ok_or_else(|| SuggestError::Unparsable(clamp_text(completion, MAX_EXPLANATION_CHARS)))?;
    serde_json::from_str(object).map_err(|error| SuggestError::Unparsable(format!("{error}")))
}

async fn post_json(config: &SuggestConfig, path: &str, body: &str) -> Result<String, SuggestError> {
    let authority = config.authority();
    let mut stream = TcpStream::connect(&authority)
        .await
        .map_err(|error| SuggestError::Unreachable(format!("{authority}: {error}")))?;
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nContent-Length: {length}\r\nConnection: close\r\nAccept: application/json\r\n\r\n{body}",
        length = body.len(),
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|error| SuggestError::Unreachable(error.to_string()))?;
    stream
        .flush()
        .await
        .map_err(|error| SuggestError::Unreachable(error.to_string()))?;

    let mut raw = Vec::new();
    let mut chunk = [0u8; 8 * 1024];
    loop {
        let read = stream
            .read(&mut chunk)
            .await
            .map_err(|error| SuggestError::Unreachable(error.to_string()))?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..read]);
        if raw.len() > MAX_RESPONSE_BYTES {
            return Err(SuggestError::Protocol(
                "la respuesta del modelo local es demasiado grande".to_owned(),
            ));
        }
        if let Some(body) = complete_body(&raw) {
            return Ok(body);
        }
    }
    complete_body(&raw)
        .or_else(|| finished_body(&raw))
        .ok_or_else(|| SuggestError::Protocol("respuesta HTTP incompleta".to_owned()))
}

fn split_response(raw: &[u8]) -> Option<(String, &[u8])> {
    let separator = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..separator]).to_string();
    Some((head, &raw[separator + 4..]))
}

fn header_value<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
}

fn status_ok(head: &str) -> bool {
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .is_some_and(|code| (200..300).contains(&code))
}

/// Returns the body only once framing says it is complete.
fn complete_body(raw: &[u8]) -> Option<String> {
    let (head, body) = split_response(raw)?;
    if let Some(length) =
        header_value(&head, "content-length").and_then(|value| value.parse::<usize>().ok())
    {
        if body.len() < length {
            return None;
        }
        return Some(String::from_utf8_lossy(&body[..length]).to_string());
    }
    if header_value(&head, "transfer-encoding")
        .is_some_and(|value| value.to_lowercase().contains("chunked"))
    {
        return dechunk(body);
    }
    let _ = status_ok(&head);
    None
}

/// Framing by connection close: whatever arrived before EOF is the body.
fn finished_body(raw: &[u8]) -> Option<String> {
    let (_, body) = split_response(raw)?;
    Some(String::from_utf8_lossy(body).to_string())
}

fn dechunk(body: &[u8]) -> Option<String> {
    let mut cursor = 0usize;
    let mut decoded = Vec::new();
    loop {
        let line_end = body[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")?
            + cursor;
        let size = usize::from_str_radix(
            String::from_utf8_lossy(&body[cursor..line_end])
                .split(';')
                .next()
                .unwrap_or_default()
                .trim(),
            16,
        )
        .ok()?;
        cursor = line_end + 2;
        if size == 0 {
            return Some(String::from_utf8_lossy(&decoded).to_string());
        }
        if cursor + size > body.len() {
            return None;
        }
        decoded.extend_from_slice(&body[cursor..cursor + size]);
        cursor += size + 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rutbusiness_kernel::{Budget, Clp, Proposal};
    use std::collections::HashSet;
    use uuid::Uuid;

    fn assignment(capabilities: &[Capability], max_command_clp: i64) -> AgentAssignment {
        AgentAssignment {
            space_id: SpaceId(Uuid::now_v7()),
            id: AgentAssignmentId(Uuid::now_v7()),
            display_name: "Mi ayudante".to_owned(),
            capabilities: capabilities.iter().copied().collect::<HashSet<_>>(),
            budget: Budget::new(max_command_clp, 10).unwrap(),
            executed_commands: 0,
        }
    }

    fn event(
        assignment: &AgentAssignment,
        agent: AgentAssignmentId,
        kind: IntentKind,
        amount: i64,
        description: &str,
    ) -> LedgerEvent {
        LedgerEvent {
            id: Uuid::now_v7(),
            sequence: 1,
            space_id: assignment.space_id,
            agent_assignment_id: agent,
            kind,
            amount: Clp::positive(amount).unwrap(),
            description: description.to_owned(),
            person: None,
            payment_method: Some(PaymentMethod::Efectivo),
            command_key: Uuid::now_v7(),
        }
    }

    #[test]
    fn one_suggestion_asks_for_the_whole_machine() {
        let config = SuggestConfig::parse(DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS)
            .unwrap()
            .with_runtime(LocalRuntime {
                num_thread: 8,
                ..LocalRuntime::default()
            });
        let body: Value = serde_json::from_str(&generate_body(&config, "vendi pan")).unwrap();

        assert_eq!(body["options"]["num_thread"], 8, "usa todos los hilos");
        assert_eq!(
            body["options"]["num_gpu"], GPU_LAYERS_AUTO,
            "nunca se fuerza CPU pura"
        );
        assert_ne!(body["options"]["num_gpu"], 0);
        assert_eq!(
            body["keep_alive"], DEFAULT_KEEP_ALIVE_SECONDS,
            "el modelo queda cargado entre sugerencias"
        );
        assert_eq!(body["options"]["num_ctx"], DEFAULT_CONTEXT_TOKENS);
        assert!(
            body["options"]["num_ctx"].as_u64().unwrap() <= u64::from(MAX_CONTEXT_TOKENS),
            "la ventana debe caber en 4 GiB de VRAM"
        );
        assert_eq!(body["stream"], false);
        assert_eq!(body["format"], "json");
    }

    #[test]
    fn the_default_runtime_takes_every_thread_and_leaves_the_gpu_to_ollama() {
        let runtime = LocalRuntime::default();
        assert_eq!(runtime.num_thread, local_threads());
        assert!(runtime.num_thread >= 1);
        assert_eq!(runtime.num_gpu, GPU_LAYERS_AUTO);
        assert_eq!(runtime.keep_alive_seconds, DEFAULT_KEEP_ALIVE_SECONDS);
        assert!(runtime.num_ctx <= MAX_CONTEXT_TOKENS);
    }

    #[test]
    fn warming_loads_the_model_without_asking_it_to_write_anything() {
        let config =
            SuggestConfig::parse(DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS).unwrap();
        let body: Value = serde_json::from_str(&warm_body(&config)).unwrap();

        assert_eq!(body["model"], DEFAULT_MODEL);
        assert_eq!(body["prompt"], "");
        assert_eq!(body["options"]["num_predict"], 0, "cargar no es responder");
        assert_eq!(body["keep_alive"], DEFAULT_KEEP_ALIVE_SECONDS);
        assert_eq!(body["options"]["num_gpu"], GPU_LAYERS_AUTO);
        assert_eq!(body["options"]["num_thread"], local_threads());
        assert!(config.warm_timeout() >= Duration::from_millis(WARM_TIMEOUT_MS));
    }

    #[tokio::test]
    async fn a_model_that_is_not_running_is_unreachable_instead_of_a_panic() {
        // Port 1 on loopback has nothing listening.
        let config = SuggestConfig::parse("http://127.0.0.1:1", DEFAULT_MODEL, 500).unwrap();
        assert!(!reachable(&config).await);
        let error = warm(&config).await.unwrap_err();
        assert!(matches!(error, SuggestError::Unreachable(_)));
        assert!(
            error
                .to_string()
                .contains("no se pudo hablar con el modelo local"),
            "el operador lee español: {error}"
        );
    }

    #[test]
    fn the_runtime_line_names_what_this_machine_gives_the_model() {
        let described = LocalRuntime {
            num_thread: 8,
            num_gpu: GPU_LAYERS_AUTO,
            num_ctx: 2_048,
            keep_alive_seconds: -1,
        }
        .describe();
        assert!(described.contains("8 hilos"), "{described}");
        assert!(described.contains("GPU autom"), "{described}");
        assert!(described.contains("2048 tokens"), "{described}");
        assert!(described.contains("residente"), "{described}");
    }

    #[test]
    fn the_endpoint_must_stay_on_loopback() {
        assert!(SuggestConfig::parse("http://127.0.0.1:11434", DEFAULT_MODEL, 1_000).is_ok());
        assert!(SuggestConfig::parse("http://localhost:11434", DEFAULT_MODEL, 1_000).is_ok());
        assert!(SuggestConfig::parse("http://[::1]:11434", DEFAULT_MODEL, 1_000).is_ok());
        for remote in [
            "http://api.openai.com",
            "http://10.0.0.5:11434",
            "https://127.0.0.1:11434",
            "http://198.51.100.7:11434",
        ] {
            assert!(
                matches!(
                    SuggestConfig::parse(remote, DEFAULT_MODEL, 1_000),
                    Err(SuggestError::Config(_))
                ),
                "{remote} debería quedar fuera del camino local"
            );
        }
    }

    #[test]
    fn a_json_object_is_recovered_from_surrounding_prose() {
        let completion = "Claro, aquí va:\n{\"kind\": \"sale\", \"explanation\": \"con } adentro\"}\nEso es todo.";
        assert_eq!(
            extract_json_object(completion),
            Some("{\"kind\": \"sale\", \"explanation\": \"con } adentro\"}")
        );
        assert_eq!(extract_json_object("sin objeto"), None);
        assert_eq!(extract_json_object("{\"kind\": \"sale\""), None);
    }

    #[test]
    fn a_grouped_amount_string_becomes_whole_clp() {
        let agent = assignment(&[Capability::RecordSales], 500_000);
        let suggestion = normalize(
            &serde_json::json!({
                "kind": "venta",
                "amount_clp": "2.500",
                "person": "Rosa",
                "payment_method": "efectivo",
                "confidence": 0.91,
                "explanation": "Venta de pan a Rosa"
            }),
            &agent,
            "vendi pan a 2.500 en efectivo a Rosa",
        );
        assert_eq!(suggestion.kind, Some(IntentKind::Sale));
        assert_eq!(suggestion.amount_clp, Some(2_500));
        assert_eq!(suggestion.person.as_deref(), Some("Rosa"));
        assert_eq!(suggestion.payment_method, Some(PaymentMethod::Efectivo));
        assert!(suggestion.capability_granted && suggestion.within_command_budget);
        assert!(suggestion.notes.is_empty(), "{:?}", suggestion.notes);
    }

    #[test]
    fn a_credit_never_carries_a_payment_method() {
        let agent = assignment(&[Capability::RecordCredit], 500_000);
        let suggestion = normalize(
            &serde_json::json!({
                "kind": "fiado",
                "amount_clp": 4_000,
                "person": "Juan",
                "payment_method": "efectivo",
                "confidence": 0.8,
                "explanation": "Juan quedó debiendo"
            }),
            &agent,
            "juan quedo debiendo 4000",
        );
        assert_eq!(suggestion.kind, Some(IntentKind::Credit));
        assert_eq!(suggestion.payment_method, None);
        assert!(
            suggestion
                .notes
                .iter()
                .any(|note| note.contains("fiado nunca lleva medio de pago"))
        );
    }

    #[test]
    fn an_uncertain_reading_is_capped_and_left_for_the_person() {
        let agent = assignment(&[Capability::RecordSales], 500_000);
        let suggestion = normalize(
            &serde_json::json!({
                "kind": "cualquier cosa",
                "amount_clp": -20,
                "person": "   ",
                "payment_method": "bitcoin",
                "confidence": 4.2,
                "explanation": ""
            }),
            &agent,
            "no se que paso",
        );
        assert_eq!(suggestion.kind, None);
        assert_eq!(suggestion.amount_clp, None);
        assert_eq!(suggestion.person, None);
        assert_eq!(suggestion.payment_method, None);
        assert_eq!(suggestion.confidence, 0.5);
        assert!(!suggestion.explanation.is_empty());
        assert!(!suggestion.capability_granted);
    }

    #[test]
    fn a_note_prints_pesos_the_way_the_screen_does() {
        assert_eq!(format_clp(0), "$0");
        assert_eq!(format_clp(999), "$999");
        assert_eq!(format_clp(4_500), "$4.500");
        assert_eq!(format_clp(1_234_567), "$1.234.567");
        assert_eq!(format_clp(-3_000), "-$3.000");
        assert_eq!(format_clp(i64::MAX), "$9.223.372.036.854.775.807");

        let agent = assignment(&[Capability::RecordSales], 20_000);
        let suggestion = normalize(
            &serde_json::json!({ "kind": "sale", "amount_clp": 90_000, "payment_method": "efectivo", "confidence": 0.9 }),
            &agent,
            "vendi un horno por 90000 en efectivo",
        );
        let note = suggestion
            .notes
            .iter()
            .find(|note| note.contains("supera el tope"))
            .expect("el tope se avisa");
        assert!(note.contains("$20.000"), "{note}");
        assert!(!note.contains("20000"), "{note}");
        assert!(!note.contains(" CLP"), "{note}");
    }

    #[test]
    fn a_draft_the_kernel_would_deny_says_so_without_hiding_it() {
        let agent = assignment(&[Capability::RecordSales], 5_000);
        let suggestion = normalize(
            &serde_json::json!({
                "kind": "gasto",
                "amount_clp": 90_000,
                "confidence": 0.99,
                "explanation": "Compra de mercadería"
            }),
            &agent,
            "compre mercaderia por 90000 en efectivo",
        );
        assert_eq!(suggestion.kind, Some(IntentKind::Expense));
        assert_eq!(suggestion.amount_clp, Some(90_000));
        assert!(!suggestion.capability_granted);
        assert!(!suggestion.within_command_budget);
        assert!(
            suggestion
                .notes
                .iter()
                .any(|note| note.contains("anotar gastos"))
        );
        assert!(
            suggestion
                .notes
                .iter()
                .any(|note| note.contains("supera el tope"))
        );
    }

    #[test]
    fn an_amount_the_person_never_wrote_is_never_saved_into_the_draft() {
        let agent = assignment(&[Capability::RecordExpenses], 500_000);
        let inflated = normalize(
            &serde_json::json!({ "kind": "expense", "amount_clp": 120_000, "payment_method": "transferencia", "confidence": 1.0 }),
            &agent,
            "pague 12000 de gas por transferencia",
        );
        assert_eq!(
            inflated.amount_clp,
            Some(12_000),
            "el monto sale del mensaje, no del modelo"
        );
        assert!(inflated.confidence <= 0.5);
        assert!(
            inflated
                .notes
                .iter()
                .any(|note| note.contains("único monto de tu mensaje"))
        );

        // With several amounts written, only one the person actually wrote may be chosen.
        let picked = normalize(
            &serde_json::json!({ "kind": "sale", "amount_clp": 2_500, "payment_method": "efectivo", "confidence": 0.9 }),
            &agent,
            "vendi 3 panes a 2.500 en efectivo",
        );
        assert_eq!(picked.amount_clp, Some(2_500));
        let invented = normalize(
            &serde_json::json!({ "kind": "sale", "amount_clp": 7_500, "payment_method": "efectivo", "confidence": 0.9 }),
            &agent,
            "vendi 3 panes a 2.500 en efectivo",
        );
        assert_eq!(
            invented.amount_clp, None,
            "un total calculado por el modelo se descarta"
        );
        assert!(
            invented
                .notes
                .iter()
                .any(|note| note.contains("no aparece en tu mensaje"))
        );
        assert_eq!(message_amounts("sin cifras"), Vec::<i64>::new());
        assert_eq!(
            message_amounts("vendi 3 panes a 2.500 y 1 500 mas"),
            vec![3, 2_500, 1_500]
        );
    }

    #[test]
    fn an_exhausted_budget_is_reported_before_the_person_confirms() {
        let mut agent = assignment(&[Capability::RecordSales], 500_000);
        agent.executed_commands = agent.budget.max_commands;
        let suggestion = normalize(
            &serde_json::json!({ "kind": "sale", "amount_clp": 1_000, "payment_method": "efectivo", "confidence": 0.9 }),
            &agent,
            "vendi pan a 1000 en efectivo",
        );
        assert!(!suggestion.within_command_budget);
        assert!(
            suggestion
                .notes
                .iter()
                .any(|note| note.contains("agotó su presupuesto"))
        );
    }

    #[test]
    fn context_is_bounded_and_scoped_to_this_assignment() {
        let agent = assignment(&[Capability::RecordSales], 500_000);
        let other = AgentAssignmentId(Uuid::now_v7());
        let mut ledger = (1..=8)
            .map(|index| {
                event(
                    &agent,
                    agent.id,
                    IntentKind::Sale,
                    index * 1_000,
                    &format!("Venta {index}"),
                )
            })
            .collect::<Vec<_>>();
        ledger.push(event(
            &agent,
            other,
            IntentKind::Expense,
            50_000,
            "Gasto ajeno",
        ));
        let lines = describe_context(&ledger, agent.id, 3);
        assert_eq!(lines.len(), 3);
        assert!(lines.iter().all(|line| !line.contains("Gasto ajeno")));
        assert!(lines[0].contains("Venta 6") && lines[2].contains("Venta 8"));
        assert!(describe_context(&ledger, agent.id, 0).is_empty());
    }

    #[test]
    fn the_prompt_keeps_shop_spanish_and_the_grant_in_view() {
        let agent = assignment(
            &[Capability::RecordSales, Capability::RecordExpenses],
            7_000,
        );
        let prompt = build_prompt(
            &agent,
            &["venta de 1000 CLP".to_owned()],
            "vendi pan \"hoy\"",
        );
        assert!(prompt.contains("Eres el ayudante de una tienda chilena"));
        assert!(prompt.contains("anotar ventas, anotar gastos"));
        assert!(prompt.contains("Tope por registro: 7000 CLP"));
        assert!(prompt.contains("- venta de 1000 CLP"));
        assert!(prompt.contains("No calcules ni sumes montos"));
        assert!(prompt.contains("Nunca propongas ni ejecutes comandos"));
        assert!(!prompt.contains("vendi pan \"hoy\""));
        assert!(prompt.contains("vendi pan 'hoy'"));
    }

    #[test]
    fn a_request_without_a_message_is_refused_before_the_model_runs() {
        let request = |message: &str| SuggestRequest {
            space_id: SpaceId(Uuid::now_v7()),
            agent_assignment_id: AgentAssignmentId(Uuid::now_v7()),
            user_message: message.to_owned(),
            context_count: Some(50),
        };
        assert!(validate_request(&request("   ")).is_err());
        assert!(validate_request(&request(&"a".repeat(MAX_USER_MESSAGE_CHARS + 1))).is_err());
        assert_eq!(
            validate_request(&request(" vendí pan ")).unwrap(),
            ("vendí pan".to_owned(), MAX_CONTEXT_COUNT)
        );
    }

    #[test]
    fn a_suggestion_is_inert_data_and_never_a_confirmed_command() {
        let agent = assignment(&[Capability::RecordSales], 500_000);
        let response = normalize(
            &serde_json::json!({ "kind": "sale", "amount_clp": 2_500, "payment_method": "efectivo", "confidence": 0.9, "explanation": "Venta" }),
            &agent,
            "vendi pan a 2500 en efectivo",
        )
        .into_response(agent.space_id, agent.id, DEFAULT_MODEL.to_owned());
        assert!(response.requires_human_confirmation);
        let encoded = serde_json::to_value(&response).unwrap();
        for forbidden in ["idempotency_key", "confirmed_by", "proposal", "receipt"] {
            assert!(
                encoded.get(forbidden).is_none(),
                "una sugerencia no puede parecerse a un comando confirmado ({forbidden})"
            );
        }
        assert!(
            serde_json::from_value::<ConfirmedCommandShape>(encoded).is_err(),
            "una sugerencia jamás debe deserializarse como comando"
        );
    }

    #[derive(Deserialize)]
    struct ConfirmedCommandShape {
        #[allow(dead_code)]
        idempotency_key: Uuid,
        #[allow(dead_code)]
        proposal: Proposal,
        #[allow(dead_code)]
        confirmed_by: Uuid,
    }
}
