//! `meterCompletions` of `usage/side-calls.ts` around a provider: every
//! `complete()` lands in the ledger, whatever it answered.
//!
//! The same wrapper is what lets `updateConfig` swap a provider's credentials
//! without aborting its turns: the replaced instance stays reachable for Stop.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_core::{js, Db};
use topics_server_metering::money::ledger;

use crate::api::*;

pub struct Metered {
    name: String,
    capabilities: Vec<Capability>,
    current: RwLock<Arc<dyn Provider>>,
    replaced: Mutex<Vec<Arc<dyn Provider>>>,
    db: Db,
}

impl Metered {
    pub fn new(inner: Arc<dyn Provider>, db: Db) -> Arc<Self> {
        Arc::new(Self {
            name: inner.name().to_string(),
            capabilities: inner.capabilities().to_vec(),
            current: RwLock::new(inner),
            replaced: Mutex::default(),
            db,
        })
    }

    fn inner(&self) -> Arc<dyn Provider> {
        self.current.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Future requests go to `next`; the turns in flight finish where they are.
    pub fn swap(&self, next: Arc<dyn Provider>) {
        next.start();
        let old = std::mem::replace(&mut *self.current.write().unwrap_or_else(|p| p.into_inner()), next);
        self.replaced.lock().unwrap_or_else(|p| p.into_inner()).push(old);
    }

    fn all(&self) -> Vec<Arc<dyn Provider>> {
        let mut all = self.replaced.lock().unwrap_or_else(|p| p.into_inner()).clone();
        all.push(self.inner());
        all
    }

    fn record(&self, inner: &Arc<dyn Provider>, options: &CompletionOptions, outcome: &Result<CompletionResult, ProviderError>, at: i64) {
        let asked = options.model.clone().filter(|m| !m.is_empty());
        let run_model = ledger::run_model_of(inner.completion_model(options).as_deref(), asked.as_deref(), inner.default_model().as_deref());
        let mut args = json!({
            "provider": self.name,
            "options": { "purpose": options.purpose, "sessionKey": options.session_key },
            "runModel": run_model,
            "durationMs": js::now_ms() - at,
            "at": at,
        });
        match outcome {
            Ok(result) => args["result"] = serde_json::to_value(result).unwrap_or(Value::Null),
            Err(error) => args["thrown"] = Value::from(error.0.clone()),
        }
        let call = ledger::side_call_of(&args);
        println!("{}", ledger::format_side_call_log(&call));
        let db = self.db.clone();
        // The caller resumes first: a busy database cannot delay a title.
        tokio::spawn(async move {
            if let Err(error) = db.write(move |db| ledger::record_side_call(db, &call)).await {
                eprintln!("[sidecall] not recorded: {error}");
            }
        });
    }
}

#[async_trait]
impl Provider for Metered {
    fn name(&self) -> &str {
        &self.name
    }
    fn capabilities(&self) -> &[Capability] {
        &self.capabilities
    }
    fn context_strategy(&self) -> Option<ContextStrategy> {
        self.inner().context_strategy()
    }
    fn connected(&self) -> bool {
        self.inner().connected()
    }
    fn start(&self) {
        self.inner().start()
    }
    async fn stop(&self) {
        for provider in self.all() {
            provider.stop().await;
        }
    }
    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: SendOptions) -> Result<SendOutcome, ProviderError> {
        self.inner().send_chat(session_key, message, handler, options).await
    }
    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let inner = self.inner();
        let at = js::now_ms();
        let outcome = inner.complete(messages, options.clone()).await;
        self.record(&inner, &options, &outcome, at);
        outcome
    }
    async fn stream_http(&self, messages: Vec<ChatMessage>) -> Option<Result<HttpStream, ProviderError>> {
        self.inner().stream_http(messages).await
    }
    fn register_stream_handler(&self, session_key: &str, run_id: Option<&str>, handler: Handler) {
        self.inner().register_stream_handler(session_key, run_id, handler)
    }
    fn unregister_stream_handler(&self, session_key: &str, handler: Option<&Handler>) {
        for provider in self.all() {
            provider.unregister_stream_handler(session_key, handler);
        }
    }
    async fn abort(&self, session_key: &str, run_id: Option<&str>, reason: AbortReason) -> Result<(), ProviderError> {
        let mut outcome = Ok(());
        for provider in self.all() {
            outcome = provider.abort(session_key, run_id, reason).await;
        }
        outcome
    }
    fn reattaches(&self) -> bool {
        self.inner().reattaches()
    }
    async fn reattach(&self, session_key: &str, handler: Handler, row_id: Option<&str>) -> Result<ReattachState, ProviderError> {
        self.inner().reattach(session_key, handler, row_id).await
    }
    fn adopts_woken_turns(&self) -> bool {
        self.inner().adopts_woken_turns()
    }
    fn adopt_woken_turn(&self, session_key: &str, handler: Handler, row_id: Option<&str>) -> bool {
        // The turn may be of a child a replaced instance still runs.
        self.all().iter().any(|p| p.adopt_woken_turn(session_key, handler.clone(), row_id))
    }
    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        // A replaced instance still runs its own turns.
        self.all().iter().filter_map(|p| p.is_turn_process_alive(session_key)).max()
    }
    async fn resync_stream(&self, session_key: &str) -> bool {
        self.inner().resync_stream(session_key).await
    }
    fn has_background_work(&self, session_key: &str) -> bool {
        self.all().iter().any(|p| p.has_background_work(session_key))
    }
    fn refresh_session_config(&self, session_key: &str, owed: &[String]) -> Option<ConfigRefresh> {
        self.inner().refresh_session_config(session_key, owed)
    }
    fn resumes_tool_responses(&self) -> bool {
        self.inner().resumes_tool_responses()
    }
    async fn resume_with_tool_response(&self, session_key: &str, tool_call_id: &str, response: Value) -> Result<(), ProviderError> {
        self.inner().resume_with_tool_response(session_key, tool_call_id, response).await
    }
    fn clear_pending_input(&self, session_key: &str, tool_call_id: &str) -> bool {
        self.inner().clear_pending_input(session_key, tool_call_id)
    }
    fn pending_input_since(&self, session_key: &str) -> Option<i64> {
        self.inner().pending_input_since(session_key)
    }
    async fn broker_turn_state(&self, session_key: &str, park: bool) -> Option<BrokerTurnState> {
        self.inner().broker_turn_state(session_key, park).await
    }
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.inner().reset_session(session_key).await
    }
    fn context_epoch(&self, session_key: &str) -> Option<u64> {
        self.inner().context_epoch(session_key)
    }
    async fn diagnose(&self) -> Option<Diagnostic> {
        self.inner().diagnose().await
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        self.inner().list_models().await
    }
    fn effort_tier(&self) -> Option<String> {
        self.inner().effort_tier()
    }
    fn default_model(&self) -> Option<String> {
        self.inner().default_model()
    }
    fn completion_model(&self, options: &CompletionOptions) -> Option<String> {
        self.inner().completion_model(options)
    }
    fn model_context_windows(&self) -> BTreeMap<String, f64> {
        self.inner().model_context_windows()
    }
    fn owns_session(&self, session_key: &str) -> Option<bool> {
        // As above: a replaced instance still has its own.
        self.all().iter().filter_map(|p| p.owns_session(session_key)).max()
    }
    async fn has_pending_send(&self, session_key: &str) -> bool {
        self.inner().has_pending_send(session_key).await
    }
    async fn try_diagnose(&self) -> Option<Result<Diagnostic, ProviderError>> {
        self.inner().try_diagnose().await
    }
    fn label(&self) -> Option<String> {
        self.inner().label()
    }
    fn fast_mode(&self) -> Option<Value> {
        self.inner().fast_mode()
    }
    fn languages(&self) -> Option<Value> {
        self.inner().languages()
    }
    fn declared_context_windows(&self) -> Option<Value> {
        self.inner().declared_context_windows()
    }
    fn model_info(&self, models: &[String]) -> Option<Value> {
        self.inner().model_info(models)
    }
    fn subscription(&self) -> Option<Value> {
        self.inner().subscription()
    }
    async fn refresh_subscription(&self) {
        self.inner().refresh_subscription().await
    }
}
